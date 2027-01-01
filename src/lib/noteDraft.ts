// 笔记草稿防丢、延迟写回、编辑器模式决策、元信息块识别与外部插入 IME 排队纯逻辑（V2.6.1 D1–D3）
import type { NoteEntry, NoteSourceRef } from './types.ts';

export const NOTE_FLUSH_DELAY_MS = 600;
export const NOTE_LIVE_CHAR_LIMIT = 50_000;
export const NOTE_EDITOR_PREF_KEY = 'xunye:note-editor';

// D3 阶段起在桌面鼠标设备上默认开启 live；手机与粗指针触控设备默认保持 plain
export const DEFAULT_LIVE_ON_DESKTOP = true;

export type NoteEditorMode = 'live' | 'plain';

export type NoteFlushReason =
  | 'debounce'
  | 'blur'
  | 'switch-note'
  | 'switch-panel'
  | 'page-hide'
  | 'external-write'
  | 'unmount';

export interface NoteDraftCommit {
  noteId: string;
  body: string;
  snapshot: boolean;
  reason: NoteFlushReason;
}

export interface NoteDraftControllerOptions {
  noteId: string;
  initialBody: string;
  delayMs?: number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
  onCommit: (commit: NoteDraftCommit) => void;
}

export interface NoteDraftController {
  getNoteId: () => string;
  getBaseBody: () => string;
  getDraft: () => string;
  isDirty: () => boolean;
  onFocus: () => void;
  onEdit: (nextBody: string) => string;
  flush: (reason: NoteFlushReason) => boolean;
  onBlur: () => boolean;
  switchNote: (nextNoteId: string, nextBody: string) => void;
  syncExternal: (nextBody: string) => boolean;
  dispose: () => void;
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function hasCrlf(text: string): boolean {
  return /\r/.test(text);
}

export function shouldAutoFallbackToPlain(body: string): boolean {
  return body.length > NOTE_LIVE_CHAR_LIMIT;
}

export function createNoteDraftController(options: NoteDraftControllerOptions): NoteDraftController {
  const delayMs = options.delayMs ?? NOTE_FLUSH_DELAY_MS;
  const schedule = options.schedule ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const cancel = options.cancel ?? ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));

  let noteId = options.noteId;
  let baseBody = options.initialBody;
  let draft = options.initialBody;
  let dirty = false;
  let sessionSnapshotted = false;
  let timer: unknown = null;

  const clearTimer = () => {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  };

  const flush = (reason: NoteFlushReason): boolean => {
    clearTimer();
    if (!dirty) return false;
    dirty = false;
    if (draft === baseBody) return false;
    const snapshot = !sessionSnapshotted;
    sessionSnapshotted = true;
    baseBody = draft;
    options.onCommit({ noteId, body: draft, snapshot, reason });
    return true;
  };

  const onEdit = (nextBody: string): string => {
    const normalized = normalizeLineEndings(nextBody);
    draft = normalized;
    dirty = true;
    clearTimer();
    timer = schedule(() => {
      timer = null;
      flush('debounce');
    }, delayMs);
    return normalized;
  };

  const onFocus = () => {
    if (!dirty) sessionSnapshotted = false;
  };

  const onBlur = (): boolean => {
    const committed = flush('blur');
    sessionSnapshotted = false;
    return committed;
  };

  const switchNote = (nextNoteId: string, nextBody: string) => {
    if (nextNoteId === noteId) return;
    flush('switch-note');
    noteId = nextNoteId;
    baseBody = nextBody;
    draft = nextBody;
    dirty = false;
    sessionSnapshotted = false;
  };

  const syncExternal = (nextBody: string): boolean => {
    if (!dirty && nextBody === baseBody) return false;
    if (dirty && nextBody === baseBody) return false;
    clearTimer();
    baseBody = nextBody;
    draft = nextBody;
    dirty = false;
    return true;
  };

  const dispose = () => {
    flush('unmount');
    clearTimer();
  };

  return {
    getNoteId: () => noteId,
    getBaseBody: () => baseBody,
    getDraft: () => draft,
    isDirty: () => dirty,
    onFocus,
    onEdit,
    flush,
    onBlur,
    switchNote,
    syncExternal,
    dispose,
  };
}

// 全局活跃草稿写回注册表：外部写入笔记、切栏、切本或持久化前统一同步 flush
type DraftFlusher = (reason: NoteFlushReason) => void;
const activeFlushers = new Map<string, DraftFlusher>();

export function registerNoteDraftFlusher(id: string, flush: DraftFlusher): () => void {
  activeFlushers.set(id, flush);
  return () => {
    if (activeFlushers.get(id) === flush) activeFlushers.delete(id);
  };
}

export function flushAllNoteDrafts(reason: NoteFlushReason = 'external-write'): void {
  for (const flush of Array.from(activeFlushers.values())) {
    flush(reason);
  }
}

// —— 编辑器模式读写与桌面鼠标判定 ——

export function isDesktopMouseDevice(env?: {
  innerWidth?: number;
  matchMedia?: (query: string) => { matches: boolean };
}): boolean {
  const width = env?.innerWidth ?? (typeof window !== 'undefined' ? window.innerWidth : 0);
  const mm =
    env?.matchMedia ??
    (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia.bind(window)
      : null);
  if (width > 0 && width < 870) return false;
  if (!mm) return width >= 870;
  if (mm('(pointer: coarse)').matches && !mm('(any-pointer: fine)').matches) return false;
  return mm('(pointer: fine)').matches;
}

export function readNoteEditorPref(): NoteEditorMode | null {
  try {
    const raw = localStorage.getItem(NOTE_EDITOR_PREF_KEY);
    return raw === 'live' || raw === 'plain' ? raw : null;
  } catch {
    return null;
  }
}

export function writeNoteEditorPref(mode: NoteEditorMode): void {
  try {
    localStorage.setItem(NOTE_EDITOR_PREF_KEY, mode);
  } catch {
    // 忽略隐私模式或存储受限
  }
}

export interface NoteEditorModeResolution {
  requested: NoteEditorMode;
  effective: NoteEditorMode;
  fallbackReason: 'too-long' | 'load-failed' | null;
  notice: string | null;
}

export function resolveNoteEditorMode(input: {
  stored: NoteEditorMode | null;
  bodyLength: number;
  loadFailed?: boolean;
  isDesktop?: boolean;
  desktopDefaultLive?: boolean;
}): NoteEditorModeResolution {
  const desktopDefault = input.desktopDefaultLive ?? DEFAULT_LIVE_ON_DESKTOP;
  const desktop = input.isDesktop ?? isDesktopMouseDevice();
  const requested: NoteEditorMode =
    input.stored === 'live' || input.stored === 'plain'
      ? input.stored
      : desktopDefault && desktop
        ? 'live'
        : 'plain';

  if (requested === 'plain') {
    return { requested, effective: 'plain', fallbackReason: null, notice: null };
  }
  if (input.bodyLength > NOTE_LIVE_CHAR_LIMIT) {
    return {
      requested,
      effective: 'plain',
      fallbackReason: 'too-long',
      notice: '笔记较长，已切换为普通编辑',
    };
  }
  if (input.loadFailed) {
    return {
      requested,
      effective: 'plain',
      fallbackReason: 'load-failed',
      notice: '编辑器没加载出来，先用普通编辑',
    };
  }
  return { requested, effective: 'live', fallbackReason: null, notice: null };
}

// —— 元信息 / 出处原子小标签识别（按首行与来源行识别，非整块死匹配） ——

export interface NoteMetaPill {
  kind: 'ai' | 'source' | 'quote';
  from: number;
  to: number;
  lineNo: number;
  label: string;
  edited?: boolean;
  sourceCount?: number;
  sourceRefs?: NoteSourceRef[];
  rawSourceTitles?: string[];
}

interface LineSpan {
  from: number;
  to: number;
  text: string;
  lineNo: number;
}

const AI_HEADER_RE = /^【生成内容\s*·\s*[^】]+】$/;
const SOURCE_LINE_RE = /^来源：(.+)$/;
const QUOTE_HEADER_RE = /^【(?:原文引文|原文摘录)】.+$/;
const ANY_META_HEADER_RE = /^【(?:生成内容\s*·|原文引文|原文摘录|假设推演|受控计算)/;

function splitLineSpans(doc: string): LineSpan[] {
  const lines: LineSpan[] = [];
  let start = 0;
  let lineNo = 1;
  for (let i = 0; i <= doc.length; i++) {
    if (i === doc.length || doc[i] === '\n') {
      const end = i > start && doc[i - 1] === '\r' ? i - 1 : i;
      lines.push({ from: start, to: end, text: doc.slice(start, end), lineNo });
      lineNo += 1;
      start = i + 1;
    }
  }
  return lines;
}

function extractBookTitles(text: string): string[] {
  const titles: string[] = [];
  const re = /《([^》]+)》/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m[1]) titles.push(m[1]);
  }
  return titles;
}

function countRawSources(rest: string): number {
  const parts = rest
    .split('、')
    .map((s) => s.trim())
    .filter(Boolean);
  return Math.max(1, parts.length);
}

function expectedGeneratedBody(entry: NoteEntry): string {
  const parts: string[] = [];
  if (entry.prompt) parts.push(`问题：${entry.prompt}`);
  parts.push(entry.text);
  return normalizeLineEndings(parts.join('\n'));
}

function findRefsByTitles(entries: NoteEntry[], titles: string[]): NoteSourceRef[] {
  if (!titles.length) return [];
  const found: NoteSourceRef[] = [];
  const seen = new Set<string>();
  for (const title of titles) {
    for (const entry of entries) {
      for (const ref of entry.sourceRefs ?? []) {
        if (ref.docTitle !== title) continue;
        const key = `${ref.notebookId}::${ref.sourceId}::${ref.revisionId}::${ref.quote}`;
        if (seen.has(key)) continue;
        seen.add(key);
        found.push(ref);
        break;
      }
    }
  }
  return found;
}

interface RawAiBlock {
  headerIndex: number;
  sourceIndex: number | null;
  bodyText: string;
  docSliceAfterHeader: string;
  rawSourceTitles: string[];
  rawSourceCount: number;
}

export function parseNoteMetaBlocks(doc: string, entries: NoteEntry[] = []): NoteMetaPill[] {
  if (!doc) return [];
  const lines = splitLineSpans(doc);
  const aiBlocks: RawAiBlock[] = [];
  const consumedSourceLines = new Set<number>();
  const quoteLines: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].text;
    if (AI_HEADER_RE.test(text)) {
      let sourceIndex: number | null = null;
      let endBodyIndex = lines.length - 1;
      for (let j = i + 1; j < lines.length; j++) {
        const probe = lines[j].text;
        if (ANY_META_HEADER_RE.test(probe)) {
          endBodyIndex = j - 1;
          break;
        }
        if (SOURCE_LINE_RE.test(probe)) {
          sourceIndex = j;
          endBodyIndex = j - 1;
          consumedSourceLines.add(j);
          break;
        }
      }
      while (endBodyIndex > i && lines[endBodyIndex].text.trim() === '') {
        endBodyIndex -= 1;
      }
      const bodyLines = lines.slice(i + 1, endBodyIndex + 1).map((l) => l.text);
      const bodyText = normalizeLineEndings(bodyLines.join('\n'));
      const afterHeaderFrom = i + 1 < lines.length ? lines[i + 1].from : doc.length;
      const afterHeaderTo = endBodyIndex >= i + 1 ? lines[endBodyIndex].to : afterHeaderFrom;
      const docSliceAfterHeader = normalizeLineEndings(doc.slice(afterHeaderFrom, afterHeaderTo));
      const sourceMatch = sourceIndex !== null ? lines[sourceIndex].text.match(SOURCE_LINE_RE) : null;
      const rawRest = sourceMatch?.[1] ?? '';
      aiBlocks.push({
        headerIndex: i,
        sourceIndex,
        bodyText,
        docSliceAfterHeader,
        rawSourceTitles: sourceMatch ? extractBookTitles(rawRest) : [],
        rawSourceCount: sourceMatch ? countRawSources(rawRest) : 0,
      });
      if (sourceIndex !== null) i = sourceIndex;
    } else if (QUOTE_HEADER_RE.test(text)) {
      quoteLines.push(i);
    }
  }

  // 将识别出的 AI 块与 note.entries 中的 generated 条目配对，精准判断学生是否改过该段文字
  const generatedEntries = entries.filter((e) => e.kind === 'generated');
  const usedEntryIndices = new Set<number>();
  const blockMatches = new Map<number, { entry: NoteEntry; edited: boolean }>();

  const matchesExactBody = (block: RawAiBlock, expected: string): boolean => {
    if (block.sourceIndex !== null) {
      return block.bodyText === expected;
    }
    if (block.docSliceAfterHeader === expected) return true;
    if (block.docSliceAfterHeader.startsWith(expected)) {
      const rest = block.docSliceAfterHeader.slice(expected.length);
      if (rest === '' || rest.startsWith('\n\n')) return true;
    }
    return false;
  };

  // 第 1 轮：精确未改写匹配
  for (let b = 0; b < aiBlocks.length; b++) {
    const block = aiBlocks[b];
    const wantSource = block.sourceIndex !== null;
    let foundIdx = -1;
    for (let e = 0; e < generatedEntries.length; e++) {
      if (usedEntryIndices.has(e)) continue;
      const entry = generatedEntries[e];
      if (!matchesExactBody(block, expectedGeneratedBody(entry))) continue;
      const hasRefs = Boolean(entry.sourceRefs?.length);
      if (foundIdx === -1 || hasRefs === wantSource) {
        foundIdx = e;
        if (hasRefs === wantSource) break;
      }
    }
    if (foundIdx >= 0) {
      usedEntryIndices.add(foundIdx);
      blockMatches.set(b, { entry: generatedEntries[foundIdx], edited: false });
    }
  }

  // 第 2 轮：未完全匹配的块按来源重合度/顺序配对剩余 generated 条目 -> 标为「AI 整理 · 你改过」
  for (let b = 0; b < aiBlocks.length; b++) {
    if (blockMatches.has(b)) continue;
    const block = aiBlocks[b];
    let bestIdx = -1;
    let bestScore = -1;
    for (let e = 0; e < generatedEntries.length; e++) {
      if (usedEntryIndices.has(e)) continue;
      const entry = generatedEntries[e];
      let score = 0;
      const refTitles = new Set((entry.sourceRefs ?? []).map((r) => r.docTitle));
      if (block.rawSourceTitles.length > 0 && block.rawSourceTitles.some((t) => refTitles.has(t))) {
        score += 4;
      }
      if ((block.sourceIndex !== null) === Boolean(entry.sourceRefs?.length)) {
        score += 2;
      }
      if (score > bestScore) {
        bestScore = score;
        bestIdx = e;
      }
    }
    if (bestIdx >= 0) {
      usedEntryIndices.add(bestIdx);
      const entry = generatedEntries[bestIdx];
      const edited = !matchesExactBody(block, expectedGeneratedBody(entry));
      blockMatches.set(b, { entry, edited });
    }
  }

  const pills: NoteMetaPill[] = [];

  for (let b = 0; b < aiBlocks.length; b++) {
    const block = aiBlocks[b];
    const headerLine = lines[block.headerIndex];
    const matched = blockMatches.get(b);
    const edited = matched ? matched.edited : false;
    pills.push({
      kind: 'ai',
      from: headerLine.from,
      to: headerLine.to,
      lineNo: headerLine.lineNo,
      label: edited ? 'AI 整理 · 你改过' : 'AI 整理',
      edited,
    });
    if (block.sourceIndex !== null) {
      const srcLine = lines[block.sourceIndex];
      const refs =
        matched?.entry.sourceRefs && matched.entry.sourceRefs.length > 0
          ? matched.entry.sourceRefs
          : findRefsByTitles(entries, block.rawSourceTitles);
      const count = refs.length > 0 ? refs.length : block.rawSourceCount;
      pills.push({
        kind: 'source',
        from: srcLine.from,
        to: srcLine.to,
        lineNo: srcLine.lineNo,
        label: `${count} 处出处`,
        sourceCount: count,
        ...(refs.length > 0 ? { sourceRefs: refs } : {}),
        rawSourceTitles: block.rawSourceTitles,
      });
    }
  }

  // 独立未归属 AI 块的来源行
  for (let i = 0; i < lines.length; i++) {
    if (consumedSourceLines.has(i)) continue;
    const m = lines[i].text.match(SOURCE_LINE_RE);
    if (!m) continue;
    const rawTitles = extractBookTitles(m[1]);
    const refs = findRefsByTitles(entries, rawTitles);
    const count = refs.length > 0 ? refs.length : countRawSources(m[1]);
    pills.push({
      kind: 'source',
      from: lines[i].from,
      to: lines[i].to,
      lineNo: lines[i].lineNo,
      label: `${count} 处出处`,
      sourceCount: count,
      ...(refs.length > 0 ? { sourceRefs: refs } : {}),
      rawSourceTitles: rawTitles,
    });
  }

  // 原文引文 / 原文摘录行
  const citationEntries = entries.filter((e) => e.kind === 'citation');
  for (const lineIdx of quoteLines) {
    const line = lines[lineIdx];
    const rawTitles = extractBookTitles(line.text);
    const nextText = lineIdx + 1 < lines.length ? lines[lineIdx + 1].text.trim() : '';
    const matchedCitation =
      citationEntries.find((e) => nextText && e.text.trim() === nextText) ??
      citationEntries.find((e) =>
        rawTitles.length > 0 && (e.sourceRefs ?? []).some((r) => rawTitles.includes(r.docTitle)),
      );
    const refs =
      matchedCitation?.sourceRefs && matchedCitation.sourceRefs.length > 0
        ? matchedCitation.sourceRefs
        : findRefsByTitles(entries, rawTitles);
    pills.push({
      kind: 'quote',
      from: line.from,
      to: line.to,
      lineNo: line.lineNo,
      label: '原文摘录',
      ...(refs.length > 0 ? { sourceRefs: refs } : {}),
      rawSourceTitles: rawTitles,
    });
  }

  pills.sort((a, b) => a.from - b.from);
  return pills;
}

// —— 外部文档变更比对与中文 IME 组字期排队缓冲 ——

export type ExternalDocChange =
  | { kind: 'noop' }
  | { kind: 'append'; from: number; insert: string }
  | { kind: 'replace'; from: number; to: number; insert: string };

export function computeExternalDocChange(currentDoc: string, nextDoc: string): ExternalDocChange {
  const normalizedNext = normalizeLineEndings(nextDoc);
  if (normalizedNext === currentDoc) return { kind: 'noop' };
  if (normalizedNext.startsWith(currentDoc) && normalizedNext.length > currentDoc.length) {
    return {
      kind: 'append',
      from: currentDoc.length,
      insert: normalizedNext.slice(currentDoc.length),
    };
  }
  return {
    kind: 'replace',
    from: 0,
    to: currentDoc.length,
    insert: normalizedNext,
  };
}

export interface ExternalAppendQueue {
  isComposing: () => boolean;
  setComposing: (active: boolean) => void;
  enqueueOrApply: (insert: string) => string | null;
  drain: () => string | null;
  pendingCount: () => number;
  clear: () => void;
}

export function createExternalAppendQueue(): ExternalAppendQueue {
  let composing = false;
  let pending: string[] = [];

  return {
    isComposing: () => composing,
    setComposing: (active: boolean) => {
      composing = active;
    },
    enqueueOrApply: (insert: string) => {
      if (!insert) return null;
      if (composing) {
        pending.push(insert);
        return null;
      }
      return insert;
    },
    drain: () => {
      if (composing || pending.length === 0) return null;
      const combined = pending.join('');
      pending = [];
      return combined;
    },
    pendingCount: () => pending.length,
    clear: () => {
      pending = [];
    },
  };
}
