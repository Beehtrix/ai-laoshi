// CodeMirror 6 桌面实时预览笔记编辑器（V2.6.1 D2）：
// - 仅依赖 @codemirror/state / @codemirror/view / @codemirror/commands
// - 懒加载导入，与 KaTeX 样式同步就绪，首屏零膨胀
// - 跨行公式装饰放在 StateField；元信息/出处小标签放在 atomicRanges StateField，永不露源码
// - 中文 IME 组字期间仅 map 已有装饰不重算，外部插入排队至上屏后单事务落尾且不进撤销栈
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import {
  Annotation,
  EditorSelection,
  EditorState,
  RangeSet,
  StateEffect,
  StateField,
  Transaction,
  type Range,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  WidgetType,
  keymap,
  placeholder,
  type DecorationSet,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, redo, undo } from '@codemirror/commands';
import { mathSpans } from '../lib/mathText';
import {
  computeExternalDocChange,
  createExternalAppendQueue,
  normalizeLineEndings,
  parseNoteMetaBlocks,
  type NoteMetaPill,
} from '../lib/noteDraft';
import type { NoteEntry, NoteSourceRef } from '../lib/types';
import { loadRenderer } from './MathText';

type KatexLike = typeof import('katex')['default'];

let cachedKatex: KatexLike | null = null;

export function primeLiveNoteKatex(katex: KatexLike | null) {
  if (katex) cachedKatex = katex;
}

function ensureKatex(onReady: (k: KatexLike) => void) {
  if (cachedKatex) return;
  void loadRenderer()
    .then((k) => {
      cachedKatex = k;
      onReady(k);
    })
    .catch(() => {
      // KaTeX 加载失败时自动保留公式源码，不阻断编辑
    });
}

export type LiveFormatAction = 'undo' | 'redo' | 'heading' | '**' | '*' | 'list' | '$';

export interface LiveNotePosition {
  selStart: number;
  selEnd: number;
  scrollTop: number;
}

export interface LiveNoteHandle {
  focus: () => void;
  applyFormat: (action: LiveFormatAction) => void;
  capturePosition: () => LiveNotePosition | null;
  restorePosition: (pos: LiveNotePosition) => void;
  scrollToQuote: (quote: string) => void;
  isComposing: () => boolean;
}

export interface LiveNoteExternalSync {
  seq: number;
  body: string;
}

export interface LiveNoteProps {
  noteId: string;
  initialValue: string;
  externalSync: LiveNoteExternalSync;
  entries: NoteEntry[];
  placeholderText?: string;
  onLocalEdit: (nextBody: string) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onOpenSource?: (ref: NoteSourceRef) => void;
  onUnresolvedSource?: (pill: NoteMetaPill) => void;
}

const externalAnnotation = Annotation.define<boolean>();
const setComposingEffect = StateEffect.define<boolean>();
const setEntriesEffect = StateEffect.define<NoteEntry[]>();
const setKatexEffect = StateEffect.define<KatexLike | null>();
const setAppendedHighlightEffect = StateEffect.define<{ from: number; to: number } | null>();
const setLocatedEffect = StateEffect.define<{ from: number; to: number } | null>();

function touchesSelection(state: EditorState, from: number, to: number): boolean {
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) return true;
  }
  return false;
}

class MathWidget extends WidgetType {
  constructor(
    private readonly source: string,
    private readonly tex: string,
    private readonly display: boolean,
    private readonly katex: KatexLike | null,
    private readonly rangeFrom: number,
    private readonly block: boolean = display,
  ) {
    super();
  }

  eq(other: MathWidget): boolean {
    return (
      other.source === this.source &&
      other.tex === this.tex &&
      other.display === this.display &&
      other.block === this.block &&
      other.katex === this.katex &&
      other.rangeFrom === this.rangeFrom
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement(this.block ? 'div' : 'span');
    el.className = this.display
      ? 'cm-live-math cm-live-math-display math-unit math-display'
      : 'cm-live-math cm-live-math-inline math-unit';
    el.dataset.mathSource = this.source;
    el.dataset.mathStart = String(this.rangeFrom);
    el.dataset.mathEnd = String(this.rangeFrom + this.source.length);
    if (this.katex) {
      try {
        this.katex.render(this.tex, el, {
          displayMode: this.display,
          trust: false,
          throwOnError: false,
          strict: 'ignore',
          maxSize: 20,
          maxExpand: 1000,
          errorColor: 'currentColor',
        });
        if (el.querySelector('.katex-error, [mathcolor="currentColor"]')) {
          el.textContent = this.source;
          el.dataset.mathState = 'source';
        } else {
          el.dataset.mathState = 'rendered';
        }
      } catch {
        el.textContent = this.source;
        el.dataset.mathState = 'source';
      }
    } else {
      el.textContent = this.source;
      el.dataset.mathState = 'source';
    }
    el.addEventListener('mousedown', (event) => {
      event.preventDefault();
      const targetPos = Math.min(this.rangeFrom + 1, view.state.doc.length);
      view.dispatch({
        selection: EditorSelection.cursor(targetPos),
      });
      view.focus();
    });
    return el;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class BulletWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-live-bullet';
    span.textContent = '• ';
    span.setAttribute('aria-hidden', 'true');
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class MetaPillWidget extends WidgetType {
  constructor(
    private readonly pill: NoteMetaPill,
    private readonly onOpen: (pill: NoteMetaPill) => void,
  ) {
    super();
  }

  eq(other: MetaPillWidget): boolean {
    return (
      other.pill.kind === this.pill.kind &&
      other.pill.label === this.pill.label &&
      other.pill.edited === this.pill.edited &&
      other.pill.sourceCount === this.pill.sourceCount &&
      other.pill.from === this.pill.from &&
      other.pill.to === this.pill.to
    );
  }

  toDOM(): HTMLElement {
    const clickable =
      this.pill.kind === 'source' ||
      (this.pill.kind === 'quote' && Boolean(this.pill.sourceRefs?.length));
    const el = document.createElement(clickable ? 'button' : 'span');
    if (el instanceof HTMLButtonElement) el.type = 'button';
    el.className = `cm-meta-pill cm-meta-pill--${this.pill.kind}${this.pill.edited ? ' is-edited' : ''}`;
    el.dataset.metaPill = this.pill.kind;
    if (this.pill.kind === 'ai') {
      el.dataset.aiEdited = this.pill.edited ? 'true' : 'false';
    }
    if (this.pill.kind === 'source' && this.pill.sourceCount) {
      el.dataset.sourceCount = String(this.pill.sourceCount);
      el.title = '查看原出处';
    }
    el.setAttribute('contenteditable', 'false');
    el.textContent = this.pill.label;
    if (clickable) {
      el.addEventListener('mousedown', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      el.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.onOpen(this.pill);
      });
    }
    return el;
  }

  ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click';
  }
}

function buildMetaPillDecorations(
  state: EditorState,
  entries: NoteEntry[],
  onOpen: (pill: NoteMetaPill) => void,
): DecorationSet {
  const pills = parseNoteMetaBlocks(state.doc.toString(), entries);
  if (pills.length === 0) return Decoration.none;
  const decos: Range<Decoration>[] = [];
  for (const pill of pills) {
    if (pill.to <= pill.from || pill.to > state.doc.length) continue;
    decos.push(
      Decoration.replace({
        widget: new MetaPillWidget(pill, onOpen),
      }).range(pill.from, pill.to),
    );
  }
  return RangeSet.of(decos, true);
}

function buildLivePreviewDecorations(
  state: EditorState,
  entries: NoteEntry[],
  katex: KatexLike | null,
): DecorationSet {
  const doc = state.doc;
  const docText = doc.toString();
  if (!docText) return Decoration.none;

  const decos: Range<Decoration>[] = [];
  const metaPills = parseNoteMetaBlocks(docText, entries);
  const metaLineNumbers = new Set<number>(metaPills.map((p) => p.lineNo));

  // 1) 公式装饰（行内与跨行独立公式均放进 StateField，禁止 ViewPlugin 跨行替换）
  const spans = mathSpans(docText);
  const blockMathLines = new Set<number>();
  const activeMathRanges: Array<{ start: number; end: number }> = [];

  for (const span of spans) {
    const startLine = doc.lineAt(span.start);
    const endLine = doc.lineAt(span.end);
    let hitsMeta = false;
    for (let ln = startLine.number; ln <= endLine.number; ln++) {
      if (metaLineNumbers.has(ln)) {
        hitsMeta = true;
        break;
      }
    }
    if (hitsMeta) continue;

    const fullLineDisplay =
      span.display &&
      docText.slice(startLine.from, span.start).trim() === '' &&
      docText.slice(span.end, endLine.to).trim() === '';

    const rangeFrom = fullLineDisplay ? startLine.from : span.start;
    const rangeTo = fullLineDisplay ? endLine.to : span.end;
    activeMathRanges.push({ start: rangeFrom, end: rangeTo });

    if (fullLineDisplay) {
      for (let ln = startLine.number; ln <= endLine.number; ln++) {
        blockMathLines.add(ln);
      }
    }

    if (touchesSelection(state, rangeFrom, rangeTo)) {
      decos.push(Decoration.mark({ class: 'cm-live-math-source' }).range(span.start, span.end));
    } else {
      decos.push(
        Decoration.replace({
          widget: new MathWidget(
            docText.slice(span.start, span.end),
            span.tex,
            span.display,
            katex,
            span.start,
            fullLineDisplay,
          ),
          block: fullLineDisplay,
        }).range(rangeFrom, rangeTo),
      );
    }
  }

  const overlapsMath = (from: number, to: number) =>
    activeMathRanges.some((r) => r.start < to && r.end > from);

  // 2) 标题、粗体、无序/有序列表（不支持的语法如斜体、表格、图片原样保留）
  for (let ln = 1; ln <= doc.lines; ln++) {
    if (metaLineNumbers.has(ln) || blockMathLines.has(ln)) continue;
    const line = doc.line(ln);
    const text = line.text;
    if (!text) continue;

    const lineTouched = touchesSelection(state, line.from, line.to);
    let contentOffset = 0;

    const headingMatch = text.match(/^(#{1,4})([ \t]+)(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const prefixLen = headingMatch[1].length + headingMatch[2].length;
      contentOffset = prefixLen;
      decos.push(Decoration.line({ class: `cm-live-heading cm-live-h${level}` }).range(line.from));
      if (!overlapsMath(line.from, line.from + prefixLen)) {
        if (lineTouched) {
          decos.push(
            Decoration.mark({ class: 'cm-live-syntax' }).range(line.from, line.from + prefixLen),
          );
        } else {
          decos.push(Decoration.replace({}).range(line.from, line.from + prefixLen));
        }
      }
    } else {
      const ulMatch = text.match(/^([ \t]*)([-*+])([ \t]+)(.*)$/);
      if (ulMatch) {
        const indentLen = ulMatch[1].length;
        const markerFrom = line.from + indentLen;
        const markerTo = markerFrom + ulMatch[2].length + ulMatch[3].length;
        contentOffset = indentLen + ulMatch[2].length + ulMatch[3].length;
        decos.push(Decoration.line({ class: 'cm-live-list cm-live-ul' }).range(line.from));
        if (!overlapsMath(markerFrom, markerTo)) {
          if (lineTouched) {
            decos.push(Decoration.mark({ class: 'cm-live-syntax' }).range(markerFrom, markerTo));
          } else {
            decos.push(
              Decoration.replace({ widget: new BulletWidget() }).range(markerFrom, markerTo),
            );
          }
        }
      } else {
        const olMatch = text.match(/^([ \t]*)(\d+\.)([ \t]+)(.*)$/);
        if (olMatch) {
          const indentLen = olMatch[1].length;
          const markerFrom = line.from + indentLen;
          const markerTo = markerFrom + olMatch[2].length + olMatch[3].length;
          contentOffset = indentLen + olMatch[2].length + olMatch[3].length;
          decos.push(Decoration.line({ class: 'cm-live-list cm-live-ol' }).range(line.from));
          if (!overlapsMath(markerFrom, markerTo)) {
            decos.push(
              Decoration.mark({
                class: lineTouched ? 'cm-live-syntax' : 'cm-live-ol-num',
              }).range(markerFrom, markerTo),
            );
          }
        }
      }
    }

    // 粗体 **...**（单处碰触只露该处星号）
    const bodySlice = text.slice(contentOffset);
    if (bodySlice.includes('**')) {
      const boldRe = /\*\*([^*\n]+?)\*\*/g;
      let m: RegExpExecArray | null;
      while ((m = boldRe.exec(bodySlice))) {
        const fullFrom = line.from + contentOffset + m.index;
        const fullTo = fullFrom + m[0].length;
        if (overlapsMath(fullFrom, fullTo)) continue;
        const innerFrom = fullFrom + 2;
        const innerTo = fullTo - 2;
        if (innerTo <= innerFrom) continue;
        decos.push(Decoration.mark({ class: 'cm-live-bold' }).range(innerFrom, innerTo));
        if (touchesSelection(state, fullFrom, fullTo)) {
          decos.push(Decoration.mark({ class: 'cm-live-syntax' }).range(fullFrom, innerFrom));
          decos.push(Decoration.mark({ class: 'cm-live-syntax' }).range(innerTo, fullTo));
        } else {
          decos.push(Decoration.replace({}).range(fullFrom, innerFrom));
          decos.push(Decoration.replace({}).range(innerTo, fullTo));
        }
      }
    }
  }

  return RangeSet.of(decos, true);
}

function buildLineRangeHighlight(
  state: EditorState,
  range: { from: number; to: number } | null,
  className: string,
): DecorationSet {
  if (!range || range.to <= range.from) return Decoration.none;
  const max = state.doc.length;
  const from = Math.min(Math.max(0, range.from), max);
  const to = Math.min(Math.max(from, range.to), max);
  if (to <= from) return Decoration.none;
  const startLine = state.doc.lineAt(from).number;
  const endLine = state.doc.lineAt(Math.max(from, to - 1)).number;
  const decos: Range<Decoration>[] = [];
  for (let ln = startLine; ln <= endLine; ln++) {
    decos.push(Decoration.line({ class: className }).range(state.doc.line(ln).from));
  }
  return RangeSet.of(decos, true);
}

export const LiveNote = forwardRef<LiveNoteHandle, LiveNoteProps>(function LiveNote(
  {
    noteId,
    initialValue,
    externalSync,
    entries,
    placeholderText = '写下你的想法…',
    onLocalEdit,
    onFocus,
    onBlur,
    onOpenSource,
    onUnresolvedSource,
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const lastSyncedDocRef = useRef<string>(normalizeLineEndings(initialValue));
  const lastExternalSeqRef = useRef<number>(externalSync.seq);
  const compositionGenRef = useRef<number>(0);
  const appendQueueRef = useRef(createExternalAppendQueue());
  const highlightTimerRef = useRef<number>(0);
  const locateTimerRef = useRef<number>(0);

  const callbacksRef = useRef({
    onLocalEdit,
    onFocus,
    onBlur,
    onOpenSource,
    onUnresolvedSource,
  });
  callbacksRef.current = {
    onLocalEdit,
    onFocus,
    onBlur,
    onOpenSource,
    onUnresolvedSource,
  };

  const handleOpenMeta = (pill: NoteMetaPill) => {
    const primary = pill.sourceRefs?.[0];
    if (primary) {
      callbacksRef.current.onOpenSource?.(primary);
    } else {
      callbacksRef.current.onUnresolvedSource?.(pill);
    }
  };

  const applyAppendedHighlight = (view: EditorView, from: number, to: number) => {
    window.clearTimeout(highlightTimerRef.current);
    const trimmedFrom = Math.min(from + (view.state.doc.sliceString(from, from + 2) === '\n\n' ? 2 : 0), to);
    view.dispatch({
      effects: setAppendedHighlightEffect.of({ from: trimmedFrom, to }),
      annotations: externalAnnotation.of(true),
    });
    highlightTimerRef.current = window.setTimeout(() => {
      if (viewRef.current === view) {
        view.dispatch({
          effects: setAppendedHighlightEffect.of(null),
          annotations: externalAnnotation.of(true),
        });
      }
    }, 850);
  };

  const drainQueuedAppends = (view: EditorView) => {
    const queued = appendQueueRef.current.drain();
    if (!queued) return;
    const docLen = view.state.doc.length;
    const prevSelection = view.state.selection;
    const prevScrollTop = view.scrollDOM.scrollTop;
    const inserted = docLen > 0 && !queued.startsWith('\n') ? `\n\n${queued}` : queued;
    view.dispatch({
      changes: { from: docLen, to: docLen, insert: inserted },
      selection: prevSelection,
      annotations: [Transaction.addToHistory.of(false), externalAnnotation.of(true)],
      scrollIntoView: false,
    });
    view.scrollDOM.scrollTop = prevScrollTop;
    const newDoc = view.state.doc.toString();
    lastSyncedDocRef.current = newDoc;
    applyAppendedHighlight(view, docLen, newDoc.length);
    callbacksRef.current.onLocalEdit(newDoc);
  };

  // 按 noteId 独立创建 EditorView（切换笔记时重置撤销栈，不串历史）
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const initialDoc = normalizeLineEndings(initialValue);
    lastSyncedDocRef.current = initialDoc;
    lastExternalSeqRef.current = externalSync.seq;
    compositionGenRef.current += 1;
    appendQueueRef.current.clear();
    appendQueueRef.current.setComposing(false);

    const composingField = StateField.define<boolean>({
      create: () => false,
      update(val, tr) {
        for (const eff of tr.effects) {
          if (eff.is(setComposingEffect)) return eff.value;
        }
        return val;
      },
    });

    const entriesField = StateField.define<NoteEntry[]>({
      create: () => entries,
      update(val, tr) {
        for (const eff of tr.effects) {
          if (eff.is(setEntriesEffect)) return eff.value;
        }
        return val;
      },
    });

    const katexField = StateField.define<KatexLike | null>({
      create: () => cachedKatex,
      update(val, tr) {
        for (const eff of tr.effects) {
          if (eff.is(setKatexEffect)) return eff.value;
        }
        return val;
      },
    });

    const metaPillField = StateField.define<DecorationSet>({
      create(state) {
        return buildMetaPillDecorations(state, state.field(entriesField), handleOpenMeta);
      },
      update(deco, tr) {
        const composingNow = tr.state.field(composingField);
        const wasComposing = tr.startState.field(composingField);
        if (composingNow) {
          return deco.map(tr.changes);
        }
        const entriesChanged = tr.effects.some((e) => e.is(setEntriesEffect));
        if (tr.docChanged || entriesChanged || (wasComposing && !composingNow)) {
          return buildMetaPillDecorations(tr.state, tr.state.field(entriesField), handleOpenMeta);
        }
        return deco;
      },
      provide: (f) => [
        EditorView.decorations.from(f),
        EditorView.atomicRanges.of((view) => view.state.field(f)),
      ],
    });

    const livePreviewField = StateField.define<DecorationSet>({
      create(state) {
        return buildLivePreviewDecorations(
          state,
          state.field(entriesField),
          state.field(katexField),
        );
      },
      update(deco, tr) {
        const composingNow = tr.state.field(composingField);
        const wasComposing = tr.startState.field(composingField);
        if (composingNow) {
          return deco.map(tr.changes);
        }
        const katexChanged = tr.effects.some((e) => e.is(setKatexEffect));
        const entriesChanged = tr.effects.some((e) => e.is(setEntriesEffect));
        if (
          tr.docChanged ||
          tr.selection ||
          katexChanged ||
          entriesChanged ||
          (wasComposing && !composingNow)
        ) {
          return buildLivePreviewDecorations(
            tr.state,
            tr.state.field(entriesField),
            tr.state.field(katexField),
          );
        }
        return deco;
      },
      provide: (f) => EditorView.decorations.from(f),
    });

    const highlightField = StateField.define<DecorationSet>({
      create: () => Decoration.none,
      update(deco, tr) {
        let next = deco.map(tr.changes);
        for (const eff of tr.effects) {
          if (eff.is(setAppendedHighlightEffect)) {
            next = buildLineRangeHighlight(tr.state, eff.value, 'cm-live-appended');
          }
        }
        return next;
      },
      provide: (f) => EditorView.decorations.from(f),
    });

    const locateField = StateField.define<DecorationSet>({
      create: () => Decoration.none,
      update(deco, tr) {
        let next = deco.map(tr.changes);
        for (const eff of tr.effects) {
          if (eff.is(setLocatedEffect)) {
            if (!eff.value || eff.value.to <= eff.value.from) {
              next = Decoration.none;
            } else {
              const from = Math.min(Math.max(0, eff.value.from), tr.state.doc.length);
              const to = Math.min(Math.max(from, eff.value.to), tr.state.doc.length);
              next =
                to > from
                  ? RangeSet.of([Decoration.mark({ class: 'cm-live-located' }).range(from, to)])
                  : Decoration.none;
            }
          }
        }
        return next;
      },
      provide: (f) => EditorView.decorations.from(f),
    });

    const state = EditorState.create({
      doc: initialDoc,
      extensions: [
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.lineWrapping,
        placeholder(placeholderText),
        EditorView.contentAttributes.of({
          'aria-label': '笔记正文',
          'data-live-note-content': 'true',
          spellcheck: 'false',
        }),
        composingField,
        entriesField,
        katexField,
        metaPillField,
        livePreviewField,
        highlightField,
        locateField,
        EditorView.domEventHandlers({
          compositionstart(_event, view) {
            compositionGenRef.current += 1;
            appendQueueRef.current.setComposing(true);
            view.dispatch({
              effects: setComposingEffect.of(true),
              annotations: externalAnnotation.of(true),
            });
            return false;
          },
          compositionend(_event, view) {
            const gen = compositionGenRef.current;
            appendQueueRef.current.setComposing(false);
            // 等浏览器把上屏文本提交到 CM6 文档后再统一重算装饰并落盘排队外部插入
            requestAnimationFrame(() => {
              if (viewRef.current !== view || compositionGenRef.current !== gen) return;
              view.dispatch({
                effects: setComposingEffect.of(false),
                annotations: externalAnnotation.of(true),
              });
              const cur = view.state.doc.toString();
              if (cur !== lastSyncedDocRef.current) {
                lastSyncedDocRef.current = cur;
                callbacksRef.current.onLocalEdit(cur);
              }
              drainQueuedAppends(view);
            });
            return false;
          },
          focus() {
            callbacksRef.current.onFocus?.();
            return false;
          },
          blur() {
            callbacksRef.current.onBlur?.();
            return false;
          },
        }),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          if (update.transactions.every((tr) => tr.annotation(externalAnnotation))) return;
          if (update.view.composing || appendQueueRef.current.isComposing()) return;
          const next = update.state.doc.toString();
          lastSyncedDocRef.current = next;
          callbacksRef.current.onLocalEdit(next);
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    if (
      initialDoc.length > 0 &&
      entries.length === 1 &&
      entries[0].kind !== 'handwritten' &&
      Date.now() - entries[0].createdAt < 1500
    ) {
      applyAppendedHighlight(view, 0, initialDoc.length);
    }

    ensureKatex((k) => {
      if (viewRef.current === view) {
        view.dispatch({
          effects: setKatexEffect.of(k),
          annotations: externalAnnotation.of(true),
        });
      }
    });

    return () => {
      window.clearTimeout(highlightTimerRef.current);
      window.clearTimeout(locateTimerRef.current);
      view.destroy();
      if (viewRef.current === view) viewRef.current = null;
    };
  }, [noteId]);

  // 同步 entries 变更（用于实时识别「AI 整理」与「AI 整理 · 你改过」及最新出处引用）
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: setEntriesEffect.of(entries),
      annotations: externalAnnotation.of(true),
    });
  }, [entries]);

  // 仅响应真正的外部正文变更（划选记进笔记、撤销删段、恢复旧版），不响应本地输入回显：
  // 1) 若正在 IME 组字中，外部追加先排队待上屏后再单事务插入文末
  // 2) 非组字态追加：单事务落尾、不进撤销栈、保持光标与滚动不动、新段轻亮 850ms
  useEffect(() => {
    if (externalSync.seq === lastExternalSeqRef.current) return;
    lastExternalSeqRef.current = externalSync.seq;
    const view = viewRef.current;
    if (!view) return;
    const normalizedValue = normalizeLineEndings(externalSync.body);
    const currentDoc = view.state.doc.toString();
    if (normalizedValue === currentDoc) {
      lastSyncedDocRef.current = normalizedValue;
      return;
    }

    const isComposingNow = view.composing || appendQueueRef.current.isComposing();
    if (isComposingNow) {
      const base = lastSyncedDocRef.current;
      const suffix =
        normalizedValue.startsWith(base) && normalizedValue.length > base.length
          ? normalizedValue.slice(base.length)
          : '';
      if (suffix) {
        lastSyncedDocRef.current = normalizedValue;
        appendQueueRef.current.enqueueOrApply(suffix);
      }
      return;
    }

    const change = computeExternalDocChange(currentDoc, normalizedValue);
    if (change.kind === 'noop') return;

    const prevSelection = view.state.selection;
    const prevScrollTop = view.scrollDOM.scrollTop;
    const maxLen = normalizedValue.length;
    const clampedSelection =
      change.kind === 'append'
        ? prevSelection
        : EditorSelection.create(
            prevSelection.ranges.map((r) =>
              EditorSelection.range(Math.min(r.anchor, maxLen), Math.min(r.head, maxLen)),
            ),
            prevSelection.mainIndex,
          );

    view.dispatch({
      changes:
        change.kind === 'append'
          ? { from: change.from, to: change.from, insert: change.insert }
          : { from: change.from, to: change.to, insert: change.insert },
      selection: clampedSelection,
      annotations: [Transaction.addToHistory.of(false), externalAnnotation.of(true)],
      scrollIntoView: false,
    });
    view.scrollDOM.scrollTop = prevScrollTop;
    lastSyncedDocRef.current = normalizedValue;

    if (change.kind === 'append') {
      applyAppendedHighlight(view, change.from, maxLen);
    }
  }, [externalSync]);

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        viewRef.current?.focus();
      },
      isComposing() {
        return Boolean(viewRef.current?.composing || appendQueueRef.current.isComposing());
      },
      capturePosition() {
        const view = viewRef.current;
        if (!view) return null;
        const main = view.state.selection.main;
        return {
          selStart: main.anchor,
          selEnd: main.head,
          scrollTop: view.scrollDOM.scrollTop,
        };
      },
      restorePosition(pos) {
        const view = viewRef.current;
        if (!view) return;
        const len = view.state.doc.length;
        const anchor = Math.min(Math.max(0, pos.selStart), len);
        const head = Math.min(Math.max(0, pos.selEnd), len);
        view.dispatch({
          selection: EditorSelection.range(anchor, head),
          scrollIntoView: false,
        });
        view.contentDOM.focus({ preventScroll: true });
        const restoreScroll = () => {
          if (viewRef.current === view) view.scrollDOM.scrollTop = pos.scrollTop;
        };
        restoreScroll();
        requestAnimationFrame(() => {
          restoreScroll();
          requestAnimationFrame(restoreScroll);
        });
      },
      scrollToQuote(quote) {
        const view = viewRef.current;
        if (!view || !quote) return;
        const text = view.state.doc.toString();
        const idx = text.indexOf(quote);
        if (idx < 0) return;
        const to = idx + quote.length;
        window.clearTimeout(locateTimerRef.current);
        view.dispatch({
          effects: [
            setLocatedEffect.of({ from: idx, to }),
            EditorView.scrollIntoView(idx, { y: 'center' }),
          ],
          annotations: externalAnnotation.of(true),
        });
        locateTimerRef.current = window.setTimeout(() => {
          if (viewRef.current === view) {
            view.dispatch({
              effects: setLocatedEffect.of(null),
              annotations: externalAnnotation.of(true),
            });
          }
        }, 2400);
      },
      applyFormat(action) {
        const view = viewRef.current;
        if (!view) return;
        view.focus();
        if (action === 'undo') {
          undo(view);
          return;
        }
        if (action === 'redo') {
          redo(view);
          return;
        }
        const { from, to } = view.state.selection.main;
        if (action === 'heading' || action === 'list') {
          const prefix = action === 'heading' ? '## ' : '- ';
          const startLine = view.state.doc.lineAt(from);
          const endLine = view.state.doc.lineAt(to);
          const changes: Array<{ from: number; to: number; insert: string }> = [];
          for (let ln = startLine.number; ln <= endLine.number; ln++) {
            const line = view.state.doc.line(ln);
            const nextText = line.text.startsWith(prefix)
              ? line.text.slice(prefix.length)
              : prefix + line.text.replace(/^#{1,4}\s+/, '');
            changes.push({ from: line.from, to: line.to, insert: nextText });
          }
          view.dispatch({ changes });
          return;
        }
        const selected = view.state.sliceDoc(from, to);
        const inserted = `${action}${selected}${action}`;
        view.dispatch({
          changes: { from, to, insert: inserted },
          selection: EditorSelection.range(
            from + action.length,
            from + action.length + selected.length,
          ),
        });
      },
    }),
    [],
  );

  return (
    <div
      ref={hostRef}
      className="live-note-host t-body"
      data-live-note="true"
      data-note-id={noteId}
    />
  );
});

export default LiveNote;
