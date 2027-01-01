import { accountKey } from './account.ts';
import { mathSpans } from './mathText.ts';
import type { StudyPrefsBinding } from './studyPrefs.ts';

export const HIGHLIGHTS_KEY = 'xunye:highlights:v1';
export const HIGHLIGHT_LIMIT = 60;
const CONTEXT = 16;

export interface HighlightScope {
  packId: string;
  nodeId: string;
  surface: 'source' | 'lesson';
}

export interface HighlightAnchor {
  quote: string;
  prefix: string;
  suffix: string;
  /** 仅当两侧上下文也完全相同时使用。不会单独凭旧偏移落笔。 */
  hint?: number;
}
export interface HighlightRecord extends HighlightAnchor { id: string }
export interface ResolvedHighlight { start: number; end: number; ids: string[] }

const splitsPair = (s: string, i: number) =>
  /[\uD800-\uDBFF]/.test(s[i - 1] ?? '') && /[\uDC00-\uDFFF]/.test(s[i] ?? '');

export function createHighlightAnchor(text: string, start: number, end: number): HighlightAnchor | null {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > text.length ||
      start >= end || splitsPair(text, start) || splitsPair(text, end)) return null;
  const quote = text.slice(start, end);
  if (!quote.trim()) return null;
  // DOM 的起止位置是 UTF-16 下标，截取上下文时按 Unicode 码点计数。
  const prefix = [...text.slice(Math.max(0, start - CONTEXT * 2), start)].slice(-CONTEXT).join('');
  const suffix = [...text.slice(end, end + CONTEXT * 2)].slice(0, CONTEXT).join('');
  const block = prefix + quote + suffix;
  const repeated = text.indexOf(block) !== text.lastIndexOf(block);
  return { quote, prefix, suffix, ...(repeated ? { hint: start } : {}) };
}

export function validAnchor(a: HighlightAnchor): boolean {
  return !!a && typeof a.quote === 'string' && !!a.quote.trim() &&
    typeof a.prefix === 'string' && [...a.prefix].length <= CONTEXT &&
    typeof a.suffix === 'string' && [...a.suffix].length <= CONTEXT &&
    (a.hint === undefined || (Number.isSafeInteger(a.hint) && a.hint >= 0));
}

function locate(text: string, { quote, prefix, suffix, hint }: HighlightAnchor): number {
  const block = prefix + quote + suffix;
  const match = text.indexOf(block);
  if (match >= 0) {
    if (text.indexOf(block, match + 1) < 0) return match + prefix.length;
    return hint !== undefined && hint >= prefix.length && text.startsWith(block, hint - prefix.length) ? hint : -1;
  }
  // 原文局部修订：比较紧挨选区的相同字数。并列时不猜，也不删除原记录。
  let best = -1, score = -1;
  for (let i = text.indexOf(quote); i >= 0; i = text.indexOf(quote, i + 1)) {
    let left = 0, right = 0;
    while (left < prefix.length && prefix[prefix.length - 1 - left] === text[i - 1 - left]) left++;
    while (right < suffix.length && suffix[right] === text[i + quote.length + right]) right++;
    if (left + right > score) {
      score = left + right;
      best = i;
    } else if (left + right === score) best = -1;
  }
  return best;
}

/** 半开区间。相交笔迹共用一个撤销动作，相邻笔迹保持独立。 */
export function resolveHighlights(fullText: string, records: readonly HighlightRecord[]): ResolvedHighlight[] {
  const ranges: ResolvedHighlight[] = [];
  for (const record of records) {
    if (!validAnchor(record) || !record.id) continue;
    let {quote}=record;
    let start=locate(fullText,record);
    // 旧版曾把带边缘空格的行内式当作普通字串。只尝试同一条式子去掉边缘空格后的精确定位。
    // 同文并列时保留原摘录，不猜位置，不以旧下标覆盖新版内容。
    if(start<0&&quote.includes('$')&&!fullText.includes(quote)){
      for(const span of mathSpans(quote).reverse()){
        if(span.display||quote[span.start]!=='$')continue;
        quote=quote.slice(0,span.start)+'$'+span.tex+'$'+quote.slice(span.end);
      }
      if(quote!==record.quote)start=locate(fullText,{...record,quote,hint:undefined});
    }
    if (start >= 0) ranges.push({ start, end: start + quote.length, ids: [record.id] });
  }
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: ResolvedHighlight[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range.start < last.end) {
      last.end = Math.max(last.end, range.end);
      last.ids.push(...range.ids);
    } else merged.push(range);
  }
  return merged;
}

// JSON 元组不依赖课包或节点编号的字符集，也不会与原型键冲突。
function bucket({ packId, nodeId, surface }: HighlightScope, book?: StudyPrefsBinding): string {
  return JSON.stringify(book ? [nodeId, surface] : [packId, nodeId, surface]);
}
function validScope({ packId, nodeId, surface }: HighlightScope, book?: StudyPrefsBinding): boolean {
  return (!book || book.packId === packId) && !!packId?.trim() && !!nodeId?.trim() && (surface === 'source' || surface === 'lesson');
}
type Entries = Record<string, HighlightRecord[]>;
function entries(book?: StudyPrefsBinding): Entries {
  if (book) return { ...book.prefs?.highlights };
  const raw = globalThis.localStorage.getItem(accountKey(HIGHLIGHTS_KEY));
  const values = raw === null ? {} : JSON.parse(raw);
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw Error('高亮存档异常');
  return values;
}
function rows(all: Entries, key: string): HighlightRecord[] {
  const list = Object.hasOwn(all, key) ? all[key] : [];
  if (!Array.isArray(list) || !list.every(r => validAnchor(r) && typeof r.id === 'string' && r.id)) {
    throw Error('高亮记录异常');
  }
  return list;
}
export function readHighlights(scope: HighlightScope, book?: StudyPrefsBinding): HighlightRecord[] {
  try {
    return validScope(scope, book) ? rows(entries(book), bucket(scope, book)) : [];
  } catch {
    return [];
  }
}

const listeners = new Set<(key: string) => void>();
export function subscribeHighlights(scope: HighlightScope, notify: () => void): () => void {
  const key = bucket(scope);
  const local = (changed: string) => { if (changed === key) notify(); };
  const remote = (event: StorageEvent) => {
    if (event.key === accountKey(HIGHLIGHTS_KEY) || event.key === null) notify();
  };
  listeners.add(local);
  if (typeof window !== 'undefined') window.addEventListener('storage', remote);
  return () => {
    listeners.delete(local);
    if (typeof window !== 'undefined') window.removeEventListener('storage', remote);
  };
}

function write(all: Entries, key: string, list: HighlightRecord[], book?: StudyPrefsBinding) {
  if (list.length) all[key] = list;
  else delete all[key];
  if (book) return book.change({ highlights: all });
  if (Object.keys(all).length) globalThis.localStorage.setItem(accountKey(HIGHLIGHTS_KEY), JSON.stringify(all));
  else globalThis.localStorage.removeItem(accountKey(HIGHLIGHTS_KEY));
  for (const listener of listeners) listener(key);
}

export type HighlightResult = 'added' | 'duplicate' | 'full' | 'invalid' | 'unavailable';

export function addHighlight(scope: HighlightScope, anchor: HighlightAnchor, book?: StudyPrefsBinding): HighlightResult {
  if (!validScope(scope, book) || !validAnchor(anchor)) return 'invalid';
  try {
    const all = entries(book), key = bucket(scope, book);
    const list = rows(all, key);
    const { quote, prefix, suffix, hint } = anchor;
    if (list.some(r => r.quote === quote && r.prefix === prefix && r.suffix === suffix && r.hint === hint)) {
      return 'duplicate';
    }
    const other = bucket({ ...scope, surface: scope.surface === 'source' ? 'lesson' : 'source' }, book);
    if (list.length + rows(all, other).length >= HIGHLIGHT_LIMIT) return 'full';
    write(all, key, [...list, { id: crypto.randomUUID(), quote, prefix, suffix, hint }], book);
    return 'added';
  } catch {
    return 'unavailable';
  }
}

function discard(scope: HighlightScope, ids?: readonly string[], book?: StudyPrefsBinding): boolean {
  if (!validScope(scope, book)) return false;
  try {
    const all = entries(book), key = bucket(scope, book);
    const list = rows(all, key);
    const next = ids ? list.filter(r => !ids.includes(r.id)) : [];
    if (next.length !== list.length) write(all, key, next, book);
    return true;
  } catch {
    return false;
  }
}

export function removeHighlight(scope: HighlightScope, id: string | readonly string[], book?: StudyPrefsBinding): boolean {
  return discard(scope, typeof id === 'string' ? [id] : id, book);
}

export function clearHighlights(scope: HighlightScope, book?: StudyPrefsBinding): boolean {
  return discard(scope, undefined, book);
}

// 划词与回放共用同一条文本流。KaTeX 的 MathML 和可见字形都不进入文本流。
type Part = { node: Text | HTMLElement; start: number; end: number };
const excluded = 'script,style,noscript,textarea,select,button,input,svg,math,.katex,.katex-display,' +
  '[hidden],[aria-hidden="true"],[contenteditable]:not([contenteditable="false"]),.cite-wrap,.grounded-label,.selection-bar';

function textFlow(root: HTMLElement) {
  const parts: Part[] = [];
  let text = '';
  function visit(node: Node) {
    let value: string;
    if (node instanceof Text) value = node.data;
    else if (node instanceof HTMLElement) {
      if (node.matches(excluded + ',[data-xunye-hl-surface]')) return;
      if (!node.matches('.math-unit')) {
        for (const child of node.childNodes) visit(child);
        return;
      }
      value = node.dataset.mathSource || node.querySelector('annotation')?.textContent || '\uFFFC';
    } else return;
    if (value) {
      parts.push({ node, start: text.length, end: text.length + value.length });
      text += value;
    }
  }
  if (!root.closest(excluded + ',.math-unit')) {
    for (const child of root.childNodes) visit(child);
  }
  return { text, parts };
}

/** 只接受同一阅读面内的选区。即使端点落在字形内部，也只截取一整个公式。 */
export function captureDomHighlight(root: HTMLElement, range: Range, records: readonly HighlightRecord[] = []) {
  if (range.collapsed || !root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const { text, parts } = textFlow(root);
  let start = -1, end = -1;
  for (const part of parts) {
    const { node } = part;
    if (!range.intersectsNode(node)) continue;
    const from = node instanceof Text && node === range.startContainer ? part.start + range.startOffset : part.start;
    const to = node instanceof Text && node === range.endContainer ? part.start + range.endOffset : part.end;
    if (from >= to) continue;
    if (start < 0) start = from;
    end = to;
  }
  const anchor = createHighlightAnchor(text, start, end);
  if (!anchor) return null;
  const existing = resolveHighlights(text, records).find(r => r.start <= start && r.end >= end);
  return { anchor, ids: existing?.ids ?? [] };
}

const cleanups = new WeakMap<HTMLElement, () => void>();

/** 在静态阅读面上绘制并返回清理函数。重绘、卸载时还原原始 Text 与公式对象。 */
export function applyDomHighlights(
  root: HTMLElement, records: readonly HighlightRecord[], onRemove?: (ids: string[]) => void,
): () => void {
  cleanups.get(root)?.();
  if (!records.length) return () => {};
  const { text, parts } = textFlow(root);
  const ranges = resolveHighlights(text, records);
  const undo: (() => void)[] = [];
  const focusable = new Set<string>();
  const doc = root.ownerDocument;

  function mark({ ids }: ResolvedHighlight) {
    const el = doc.createElement('mark');
    el.className = 'xunye-hl';
    el.dataset.hlId = ids[0];
    if (onRemove) {
      el.setAttribute('role', 'button');
      el.setAttribute('aria-description', '按回车或空格取消高亮');
      if (!focusable.has(ids[0])) el.tabIndex = 0;
      focusable.add(ids[0]);
      el.onclick = () => {
        // 从已有高亮开始拖选时浏览器也会发送 click，不能意外撤销。
        if (!doc.getSelection()?.isCollapsed) return;
        onRemove(ids);
      };
      el.onkeydown = event => {
        if (event.target !== el || (event.key !== 'Enter' && event.key !== ' ')) return;
        event.preventDefault();
        onRemove(ids);
      };
    }
    return el;
  }

  for (const { node, start, end } of parts) {
    const hits = ranges.filter(r => r.start < end && r.end > start);
    if (!hits.length) continue;
    if (!(node instanceof Text)) {
      const wrapper = mark(hits[0]);
      node.before(wrapper);
      wrapper.append(node);
      undo.push(() => { if (node.parentNode === wrapper) wrapper.replaceWith(node); });
      continue;
    }
    const pieces: (Text | HTMLElement)[] = [];
    let cursor = start;
    for (const hit of hits) {
      const from = Math.max(start, hit.start), to = Math.min(end, hit.end);
      if (cursor < from) pieces.push(doc.createTextNode(text.slice(cursor, from)));
      const wrapper = mark(hit);
      wrapper.textContent = text.slice(from, to);
      pieces.push(wrapper);
      cursor = to;
    }
    if (cursor < end) pieces.push(doc.createTextNode(text.slice(cursor, end)));
    node.replaceWith(...pieces);
    undo.push(() => {
      pieces[0].replaceWith(node);
      for (const piece of pieces.slice(1)) piece.remove();
    });
  }
  function cleanup() {
    if (cleanups.get(root) !== cleanup) return;
    cleanups.delete(root);
    for (const restore of undo) restore();
  }
  cleanups.set(root, cleanup);
  return cleanup;
}
