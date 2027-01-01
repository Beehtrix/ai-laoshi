// R2-5 统一来源锚点：按学习本 / 来源 / 修订 / 原字符区间定位原句、表格行列与 PDF 页框
import { parseCsv } from './calc.ts';
import { expandMathRange, mathSpans } from './mathText.ts';
import type {
  Chunk,
  Doc,
  PageBox,
  ReaderBlock,
  SourceAnchorRef,
} from './types.ts';

export type SourceAnchorFailureReason =
  | 'invalid'
  | 'notebook_mismatch'
  | 'source_not_found'
  | 'revision_mismatch'
  | 'range_invalid'
  | 'quote_mismatch';

export interface SourceRevisionIdentity {
  sourceId: string;
  revisionId: string;
  revisionNo: number;
}

export interface SourceTableTarget {
  header: boolean;
  csvRow: number;
  col: number;
  rowNumber: number;
  colNumber: number;
  columnName: string;
  value: string;
  blockIndex: number;
  cellStart: number;
  cellEnd: number;
}

export interface SourcePageTarget {
  pageNo: number;
  pageWidth: number;
  pageHeight: number;
  pageBox: PageBox;
}

export interface SourceAnchorResolution {
  ok: boolean;
  reason?: SourceAnchorFailureReason;
  message?: string;
  doc?: Doc;
  anchor?: SourceAnchorRef;
  revision?: SourceRevisionIdentity;
  kind?: 'sentence' | 'heading' | 'table' | 'pdf';
  range?: { start: number; end: number };
  quote?: string;
  locator?: string;
  blockIndices?: number[];
  paragraphNo?: number | null;
  page?: SourcePageTarget;
  table?: SourceTableTarget;
}

export interface SourceAnchorContext {
  notebookId: string;
  docs: Doc[];
  // 旧档兼容：调用方若已知保存时修订序号，须与当前版同时核对，防止同 revisionId 的旧版/新版互认
  expectedRevisionNo?: number;
}

export interface CsvTableModel {
  headers: string[];
  rows: string[][];
}

export interface CsvCellSegment {
  csvRow: number;
  col: number;
  header: boolean;
  blockIndex: number;
  blockStart: number;
  segmentStart: number;
  segmentEnd: number;
  displayStart: number;
  displayEnd: number;
  displayText: string;
  globalStart: number;
  globalEnd: number;
  columnName: string;
  value: string;
}

export interface SourceSearchMatch {
  start: number;
  end: number;
  blockIndex: number;
  locator: string;
  table?: { csvRow: number; col: number };
}

const FAILURE_MESSAGES: Record<SourceAnchorFailureReason, string> = {
  invalid: '锚点参数不完整，无法定位原文',
  notebook_mismatch: '这条定位属于其他学习本，未打开原文',
  source_not_found: '来源资料不在当前学习本，未打开原文',
  revision_mismatch: '资料修订版本不一致，未定位原文',
  range_invalid: '原文定位区间无效，未定位原文',
  quote_mismatch: '原文与定位区间不一致，未定位原文',
};

function failure(reason: SourceAnchorFailureReason, message?: string): SourceAnchorResolution {
  return { ok: false, reason, message: message ?? FAILURE_MESSAGES[reason] };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.trunc(value) === value;
}

// 资料修订归档原因：旧答角标只对“来源已更新并保留上一版本”的归档回读原修订
export const SOURCE_REVISION_UPDATE_REASON = 'source_revision_update';

// 内容指纹：用于判重与旧数据缺少修订标识时的稳定回退，不再单独充当每次真实修订的身份
export function revisionIdForText(sourceId: string, readerText: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const source = `${sourceId}\u0000${readerText.length}\u0000${readerText}`;
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b);
  }
  const a = (h1 >>> 0).toString(16).padStart(8, '0');
  const b = (h2 >>> 0).toString(16).padStart(8, '0');
  return `rev-${a}${b}`;
}

// 旧版同名更新遗留的内容哈希形态修订标识（rev- + 16 位十六进制）
export function isContentHashRevisionId(value: string | undefined): boolean {
  return typeof value === 'string' && /^rev-[0-9a-f]{16}$/.test(value);
}

// 每次真实修订的独立标识：附加递增修订序号，改回旧值也不会与旧修订碰撞
export function revisionIdForRevision(sourceId: string, readerText: string, revisionNo: number): string {
  const no =
    typeof revisionNo === 'number' && Number.isFinite(revisionNo) && revisionNo > 0
      ? Math.floor(revisionNo)
      : 1;
  return `${revisionIdForText(sourceId, readerText)}-r${no}`;
}

export function normalizeKnownRevisionNo(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

// 旧档兼容：同时核对修订标识与已知修订序号；缺省修订序号时退化为仅核对修订标识
export function revisionMatchesKnown(
  doc: Doc,
  revisionId: string | undefined,
  revisionNo?: number,
): boolean {
  if (!isNonEmptyString(revisionId)) return false;
  const revision = sourceRevisionOf(doc);
  if (revision.revisionId !== revisionId) return false;
  const knownNo = normalizeKnownRevisionNo(revisionNo);
  return knownNo === undefined || revision.revisionNo === knownNo;
}

export function sourceRevisionOf(doc: Doc): SourceRevisionIdentity {
  const revisionId =
    isNonEmptyString(doc.revisionId)
      ? doc.revisionId
      : revisionIdForText(doc.id, doc.readerText);
  const revisionNo =
    typeof doc.revisionNo === 'number' && Number.isFinite(doc.revisionNo) && doc.revisionNo > 0
      ? Math.floor(doc.revisionNo)
      : 1;
  return { sourceId: doc.id, revisionId, revisionNo };
}

// 阅读器和保存入口使用同一套源码区间。代码块中的美元符号保持普通字符。
export function expandSourceMath(doc: Doc, start: number, end: number) {
  if (doc.type !== 'md' && doc.type !== 'txt') return { start, end };
  for (const block of doc.blocks ?? []) {
    if (block.start >= end) break;
    if (block.end <= start || block.code || (block.start >= start && block.end <= end)) continue;
    ({ start, end } = expandMathRange(mathSpans(block.text, block.start), start, end));
  }
  return { start, end };
}

export function createSourceAnchor(
  doc: Doc,
  notebookId: string,
  start: number,
  end: number,
): SourceAnchorRef | null {
  if (!isNonEmptyString(notebookId)) return null;
  if (!isInteger(start) || !isInteger(end)) return null;
  if (start < 0 || end <= start || end > doc.readerText.length) return null;
  ({ start, end } = expandSourceMath(doc, start, end));
  const revision = sourceRevisionOf(doc);
  return {
    notebookId,
    sourceId: revision.sourceId,
    revisionId: revision.revisionId,
    start,
    end,
    quote: doc.readerText.slice(start, end),
  };
}

export function anchorForChunk(
  doc: Doc,
  notebookId: string,
  chunk: { start: number; end: number },
): SourceAnchorRef | null {
  return createSourceAnchor(doc, notebookId, chunk.start, chunk.end);
}

// —— 原句展开：只在包含锚点的原段落内按句末标点向两侧扩展 ——
const HARD_TERMINATORS = new Set(['。', '！', '？', '；', '!', '?', ';']);
const CLOSERS = new Set(['”', '’', '」', '』', '）', ')', '】', ']', '》', '"', "'", '｝', '}']);

function isTerminatorAt(text: string, index: number): boolean {
  const ch = text[index];
  if (!ch) return false;
  if (HARD_TERMINATORS.has(ch)) return true;
  if (ch === '.') {
    const prev = text[index - 1] ?? '';
    const next = text[index + 1] ?? '';
    if (/\d/.test(prev) && /\d/.test(next)) return false;
    if (next && !/[\s”’」』）】》"']/.test(next)) return false;
    return true;
  }
  return false;
}

function endAfterTerminator(text: string, termIndex: number): number {
  let end = termIndex + 1;
  while (end < text.length && CLOSERS.has(text[end])) end++;
  return end;
}

function sentenceStartFor(text: string, pos: number): number {
  let i = Math.min(Math.max(pos, 0), text.length) - 1;
  while (i >= 0) {
    if (isTerminatorAt(text, i)) {
      let start = endAfterTerminator(text, i);
      while (start < pos && /\s/.test(text[start] ?? '')) start++;
      return Math.min(start, pos);
    }
    i--;
  }
  return 0;
}

function sentenceEndFor(text: string, pos: number): number {
  const clamped = Math.min(Math.max(pos, 0), text.length);
  let k = clamped - 1;
  while (k >= 0 && (CLOSERS.has(text[k]) || /\s/.test(text[k]))) k--;
  if (k >= 0 && isTerminatorAt(text, k)) {
    return endAfterTerminator(text, k);
  }
  for (let i = clamped; i < text.length; i++) {
    if (isTerminatorAt(text, i)) return endAfterTerminator(text, i);
  }
  return text.length;
}

export function expandToSentence(
  text: string,
  localStart: number,
  localEnd: number,
): { start: number; end: number } {
  const len = text.length;
  const s = Math.min(Math.max(localStart, 0), len);
  const e = Math.min(Math.max(localEnd, s), len);
  const start = sentenceStartFor(text, s);
  const end = sentenceEndFor(text, e);
  return { start: Math.min(start, s), end: Math.max(end, e) };
}

// —— 表格（CSV）模型、行列与单元格映射 ——
export function csvRowBlockIndices(doc: Doc): number[] {
  const indices: number[] = [];
  doc.blocks.forEach((block, index) => {
    if (block.type === 'p') indices.push(index);
  });
  return indices;
}

export function csvTableOf(doc: Doc): CsvTableModel | null {
  if (doc.type !== 'csv') return null;
  if (doc.rawText && doc.rawText.trim()) {
    const parsed = parseCsv(doc.rawText);
    if (parsed.headers.length > 0) return { headers: parsed.headers, rows: parsed.rows };
  }
  const rowBlocks = csvRowBlockIndices(doc).map((index) => doc.blocks[index]);
  if (rowBlocks.length === 0) return null;
  const headers = rowBlocks[0].text.split(' ｜ ').map((cell) => cell.trim());
  if (headers.length === 0) return null;
  const rows = rowBlocks.slice(1).map((block) => {
    const parts = block.text.split(' · ');
    return headers.map((header, col) => {
      const part = parts[col] ?? '';
      const prefix = `${header} `;
      return part.startsWith(prefix) ? part.slice(prefix.length) : part;
    });
  });
  return { headers, rows };
}

interface RowLayoutCell {
  col: number;
  start: number;
  end: number;
  displayStart: number;
  displayEnd: number;
  displayText: string;
  value: string;
  columnName: string;
}

interface RowLayout {
  csvRow: number;
  blockIndex: number;
  matches: boolean;
  cells: RowLayoutCell[];
}

function buildRowLayout(doc: Doc, table: CsvTableModel, csvRow: number): RowLayout | null {
  const rowBlocks = csvRowBlockIndices(doc);
  const blockIndex = rowBlocks[csvRow];
  if (blockIndex === undefined) return null;
  const block = doc.blocks[blockIndex];
  const headers = table.headers;
  const cells: RowLayoutCell[] = [];
  let expected = '';
  if (csvRow === 0) {
    expected = headers.join(' ｜ ');
    let offset = 0;
    for (let col = 0; col < headers.length; col++) {
      const text = headers[col];
      const start = offset;
      const end = start + text.length;
      cells.push({
        col,
        start,
        end,
        displayStart: start,
        displayEnd: end,
        displayText: text,
        value: text,
        columnName: text,
      });
      offset = end + 3;
    }
  } else {
    const row = table.rows[csvRow - 1] ?? [];
    expected = headers
      .map((header, col) => `${header} ${row[col] ?? ''}`)
      .join(' · ');
    let offset = 0;
    for (let col = 0; col < headers.length; col++) {
      const header = headers[col];
      const value = row[col] ?? '';
      const segment = `${header} ${value}`;
      const start = offset;
      const end = start + segment.length;
      const displayStart = start + header.length + 1;
      cells.push({
        col,
        start,
        end,
        displayStart,
        displayEnd: end,
        displayText: value,
        value,
        columnName: header,
      });
      offset = end + 3;
    }
  }
  return { csvRow, blockIndex, matches: block.text === expected, cells };
}

export function csvCellSegment(
  doc: Doc,
  table: CsvTableModel,
  csvRow: number,
  col: number,
): CsvCellSegment | null {
  if (csvRow < 0 || csvRow > table.rows.length) return null;
  if (col < 0 || col >= table.headers.length) return null;
  const layout = buildRowLayout(doc, table, csvRow);
  if (!layout || !layout.matches) return null;
  const cell = layout.cells[col];
  if (!cell) return null;
  const block = doc.blocks[layout.blockIndex];
  const header = csvRow === 0;
  return {
    csvRow,
    col,
    header,
    blockIndex: layout.blockIndex,
    blockStart: block.start,
    segmentStart: block.start + cell.start,
    segmentEnd: block.start + cell.end,
    displayStart: block.start + cell.displayStart,
    displayEnd: block.start + cell.displayEnd,
    displayText: cell.displayText,
    globalStart: block.start + cell.displayStart,
    globalEnd: block.start + cell.displayEnd,
    columnName: cell.columnName,
    value: cell.value,
  };
}

export function tableLocator(csvRow: number, col: number, columnName: string, header: boolean): string {
  const suffix = header ? `表头：${columnName}` : columnName;
  return `第 ${csvRow + 1} 行 · 第 ${col + 1} 列${suffix ? `（${suffix}）` : ''}`;
}

function localIndexToCol(layout: RowLayout, localIndex: number): number {
  for (const cell of layout.cells) {
    if (localIndex >= cell.start && localIndex < cell.end) return cell.col;
  }
  let pick = 0;
  for (const cell of layout.cells) {
    if (cell.start <= localIndex) pick = cell.col;
  }
  return pick;
}

function resolveTableAnchor(
  doc: Doc,
  anchor: SourceAnchorRef,
  start: number,
  end: number,
  revision: SourceRevisionIdentity,
): SourceAnchorResolution | null {
  const table = csvTableOf(doc);
  if (!table || table.headers.length === 0) return null;
  const rowBlocks = csvRowBlockIndices(doc);
  const anchorBlock = doc.blocks.findIndex(
    (block) => block.start <= start && start < block.end,
  );
  const fallbackBlock = doc.blocks.findIndex((block) => block.end > start && block.start < end);
  let blockIndex = anchorBlock >= 0 ? anchorBlock : fallbackBlock;
  if (blockIndex < 0) return null;
  const csvRow = rowBlocks.indexOf(blockIndex);
  if (csvRow < 0) return null;
  const layout = buildRowLayout(doc, table, csvRow);
  if (!layout || !layout.matches) return null;
  const block = doc.blocks[blockIndex];
  const localStart = Math.min(Math.max(start - block.start, 0), block.text.length);
  const col = localIndexToCol(layout, localStart);
  const cell = layout.cells[col];
  if (!cell) return null;
  const header = csvRow === 0;
  const hasDisplay = cell.displayEnd > cell.displayStart;
  const range = hasDisplay
    ? { start: block.start + cell.displayStart, end: block.start + cell.displayEnd }
    : { start: block.start + cell.start, end: block.start + cell.end };
  if (range.end <= range.start) return null;
  const quote = hasDisplay ? cell.displayText : doc.readerText.slice(range.start, range.end);
  return {
    ok: true,
    doc,
    anchor,
    revision,
    kind: 'table',
    range,
    quote,
    locator: tableLocator(csvRow, col, cell.columnName, header),
    blockIndices: [blockIndex],
    paragraphNo: csvRow + 1,
    table: {
      header,
      csvRow,
      col,
      rowNumber: csvRow + 1,
      colNumber: col + 1,
      columnName: cell.columnName,
      value: cell.value,
      blockIndex,
      cellStart: range.start,
      cellEnd: range.end,
    },
  };
}

// —— 段落定位与可读位置 ——
export function paragraphNumberAt(doc: Doc, blockIndex: number): number | null {
  const block = doc.blocks[blockIndex];
  if (!block || block.type !== 'p') return null;
  let count = 0;
  for (let i = 0; i <= blockIndex; i++) {
    if (doc.blocks[i]?.type === 'p') count += 1;
  }
  return count;
}

export function locatorForBlockIndex(doc: Doc, blockIndex: number): string {
  const block = doc.blocks[blockIndex];
  if (!block) return '位置未定义';
  if (block.type === 'h') return '章节标题';
  const paragraphNo = paragraphNumberAt(doc, blockIndex) ?? 1;
  if (doc.type === 'pdf' && block.loc) {
    return `第 ${block.loc.pageNo} 页 · 第 ${paragraphNo} 段`;
  }
  return `第 ${paragraphNo} 段`;
}

export function defaultDocLocator(doc: Doc): string {
  const firstP = doc.blocks.findIndex((block) => block.type === 'p');
  if (firstP < 0) return doc.blocks.length > 0 ? '章节标题' : '暂无正文';
  if (doc.type === 'csv') {
    const table = csvTableOf(doc);
    const name = table?.headers[0] ?? '';
    return tableLocator(0, 0, name, true);
  }
  return locatorForBlockIndex(doc, firstP);
}

// 检索命中所在文件位置：表格落到行、PDF 落到页段、其余落到段
export function locatorForChunk(
  doc: Doc,
  chunk: { start: number; end: number; order?: number },
): string {
  const start = Number.isFinite(chunk.start) ? chunk.start : 0;
  const end = Number.isFinite(chunk.end) ? chunk.end : doc.readerText.length;
  if (doc.type === 'csv') {
    const rowBlocks = csvRowBlockIndices(doc);
    let firstRow = -1;
    let lastRow = -1;
    rowBlocks.forEach((blockIndex, csvRow) => {
      const block = doc.blocks[blockIndex];
      if (!block || block.end <= start || block.start >= end) return;
      if (firstRow < 0) firstRow = csvRow;
      lastRow = csvRow;
    });
    if (firstRow >= 0) {
      if (firstRow === lastRow) {
        return firstRow === 0 ? '表头 · 第 1 行' : `第 ${firstRow + 1} 行`;
      }
      return `第 ${firstRow + 1}–${lastRow + 1} 行`;
    }
  }
  let firstBlock = -1;
  let lastBlock = -1;
  doc.blocks.forEach((block, index) => {
    if (block.end <= start || block.start >= end) return;
    if (firstBlock < 0) firstBlock = index;
    lastBlock = index;
  });
  if (firstBlock >= 0) {
    const first = doc.blocks[firstBlock];
    const last = doc.blocks[lastBlock];
    const startPara = paragraphNumberAt(doc, firstBlock);
    const endPara = paragraphNumberAt(doc, lastBlock);
    if (doc.type === 'pdf' && first.loc) {
      const pageNo = first.loc.pageNo;
      if (startPara !== null) {
        if (last.loc && last.loc.pageNo !== pageNo && endPara !== null) {
          return `第 ${pageNo} 页第 ${startPara} 段 – 第 ${last.loc.pageNo} 页第 ${endPara} 段`;
        }
        return `第 ${pageNo} 页 · 第 ${startPara}${endPara !== null && endPara !== startPara ? `–${endPara}` : ''} 段`;
      }
      return `第 ${pageNo} 页`;
    }
    if (startPara !== null) {
      if (endPara !== null && endPara !== startPara) return `第 ${startPara}–${endPara} 段`;
      return `第 ${startPara} 段`;
    }
    return '章节标题';
  }
  if (typeof chunk.order === 'number' && chunk.order >= 0) return `第 ${chunk.order + 1} 个检索块`;
  return '位置未定义';
}

// 引句优先按字符位置回到自然段。缺少段落结构的旧资料只标检索块。
export function quoteLocator(doc: Doc, chunk: Pick<Chunk, 'start' | 'end' | 'text' | 'order'>, quote?: string): string {
  if (!doc.blocks?.length) return `第 ${chunk.order + 1} 个检索块`;
  const offset = quote ? doc.readerText.slice(chunk.start, chunk.end).indexOf(quote) : -1;
  return locatorForChunk(doc, offset < 0 || !quote ? chunk : {
    start: chunk.start + offset, end: chunk.start + offset + quote.length, order: chunk.order,
  });
}

function resolveTextAnchor(
  doc: Doc,
  anchor: SourceAnchorRef,
  start: number,
  end: number,
  revision: SourceRevisionIdentity,
): SourceAnchorResolution {
  const blocks = doc.blocks;
  let first = -1;
  let last = -1;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.end > start && block.start < end) {
      if (first < 0) first = i;
      last = i;
    }
  }
  if (first < 0) return failure('range_invalid', '原文定位区间没有落在正文中');
  const firstBlock: ReaderBlock = blocks[first];
  const lastBlock: ReaderBlock = blocks[last];
  let rangeStart: number;
  let rangeEnd: number;
  const spans = !firstBlock.code && (doc.type === 'md' || doc.type === 'txt')
    ? mathSpans(firstBlock.text, firstBlock.start) : [];
  if (first === last && (firstBlock.table || firstBlock.code ||
    spans.some(span => start >= span.start && end <= span.end))) {
    const expanded = expandMathRange(spans, start, end);
    rangeStart = expanded.start;
    rangeEnd = expanded.end;
  } else if (first === last) {
    const localStart = Math.min(Math.max(start - firstBlock.start, 0), firstBlock.text.length);
    const localEnd = Math.min(Math.max(end - firstBlock.start, 0), firstBlock.text.length);
    const expanded = expandToSentence(firstBlock.text, localStart, localEnd);
    rangeStart = firstBlock.start + expanded.start;
    rangeEnd = firstBlock.start + expanded.end;
  } else {
    const left = expandToSentence(
      firstBlock.text,
      Math.min(Math.max(start - firstBlock.start, 0), firstBlock.text.length),
      firstBlock.text.length,
    );
    const right = expandToSentence(
      lastBlock.text,
      0,
      Math.min(Math.max(end - lastBlock.start, 0), lastBlock.text.length),
    );
    rangeStart = firstBlock.start + left.start;
    rangeEnd = lastBlock.start + right.end;
  }
  ({ start: rangeStart, end: rangeEnd } = expandSourceMath(doc, rangeStart, rangeEnd));
  if (rangeEnd <= rangeStart) return failure('range_invalid');

  const blockIndices: number[] = [];
  for (let i = first; i <= last; i++) blockIndices.push(i);
  const single = first === last;
  const pageLoc = doc.type === 'pdf' && firstBlock.loc ? firstBlock.loc : undefined;
  let kind: SourceAnchorResolution['kind'] = 'sentence';
  if (single && firstBlock.type === 'h') kind = 'heading';
  if (pageLoc) kind = 'pdf';
  const paragraphNo = paragraphNumberAt(doc, first);
  const locator = locatorForBlockIndex(doc, first);
  const page: SourcePageTarget | undefined = pageLoc
    ? {
        pageNo: pageLoc.pageNo,
        pageWidth: pageLoc.pageWidth,
        pageHeight: pageLoc.pageHeight,
        pageBox: { ...pageLoc.pageBox },
      }
    : undefined;
  return {
    ok: true,
    doc,
    anchor,
    revision,
    kind,
    range: { start: rangeStart, end: rangeEnd },
    quote: doc.readerText.slice(rangeStart, rangeEnd),
    locator,
    blockIndices,
    paragraphNo,
    ...(page ? { page } : {}),
  };
}

export function resolveSourceAnchor(
  anchor: SourceAnchorRef,
  context: SourceAnchorContext,
): SourceAnchorResolution {
  if (
    !anchor ||
    !isNonEmptyString(anchor.notebookId) ||
    !isNonEmptyString(anchor.sourceId) ||
    !isNonEmptyString(anchor.revisionId) ||
    !isInteger(anchor.start) ||
    !isInteger(anchor.end)
  ) {
    return failure('invalid');
  }
  if (anchor.notebookId !== context.notebookId) return failure('notebook_mismatch');
  const doc = context.docs.find((item) => item.id === anchor.sourceId);
  if (!doc) return failure('source_not_found');
  const revision = sourceRevisionOf(doc);
  if (anchor.revisionId !== revision.revisionId) return failure('revision_mismatch');
  const expectedRevisionNo = normalizeKnownRevisionNo(context.expectedRevisionNo);
  if (expectedRevisionNo !== undefined && revision.revisionNo !== expectedRevisionNo) {
    return failure('revision_mismatch');
  }
  if (anchor.start < 0 || anchor.end <= anchor.start || anchor.end > doc.readerText.length) {
    return failure('range_invalid');
  }
  const slice = doc.readerText.slice(anchor.start, anchor.end);
  if (anchor.quote !== undefined && anchor.quote !== slice) return failure('quote_mismatch');
  const normalized: SourceAnchorRef = {
    notebookId: anchor.notebookId,
    sourceId: anchor.sourceId,
    revisionId: anchor.revisionId,
    start: anchor.start,
    end: anchor.end,
    quote: slice,
  };
  if (doc.type === 'csv') {
    const tableResolution = resolveTableAnchor(
      doc,
      normalized,
      anchor.start,
      anchor.end,
      revision,
    );
    if (tableResolution) return tableResolution;
  }
  return resolveTextAnchor(doc, normalized, anchor.start, anchor.end, revision);
}

// —— 原文内搜索：只在原始正文字符偏移上匹配，避免按相似数字跳错位置 ——
function findOccurrences(haystack: string, needle: string): { index: number; length: number }[] {
  if (!needle) return [];
  const lowerNeedle = needle.toLowerCase();
  const lowerHay = haystack.toLowerCase();
  const sameLength = lowerHay.length === haystack.length;
  const searchIn = sameLength ? lowerHay : haystack;
  const searchFor = sameLength ? lowerNeedle : needle;
  const out: { index: number; length: number }[] = [];
  let from = 0;
  while (from <= searchIn.length - searchFor.length) {
    const index = searchIn.indexOf(searchFor, from);
    if (index < 0) break;
    out.push({ index, length: needle.length });
    from = index + Math.max(1, needle.length);
  }
  return out;
}

export function searchSourceText(
  doc: Doc,
  rawQuery: string,
  limit = 300,
): SourceSearchMatch[] {
  const query = rawQuery.trim();
  if (!query) return [];
  const matches: SourceSearchMatch[] = [];
  if (doc.type === 'csv') {
    const table = csvTableOf(doc);
    if (table && table.headers.length > 0) {
      const rowBlocks = csvRowBlockIndices(doc);
      for (let csvRow = 0; csvRow < rowBlocks.length; csvRow++) {
        const layout = buildRowLayout(doc, table, csvRow);
        if (!layout) continue;
        const block = doc.blocks[layout.blockIndex];
        if (!layout.matches) {
          for (const hit of findOccurrences(block.text, query)) {
            matches.push({
              start: block.start + hit.index,
              end: block.start + hit.index + hit.length,
              blockIndex: layout.blockIndex,
              locator: `第 ${csvRow + 1} 行`,
              table: { csvRow, col: 0 },
            });
            if (matches.length >= limit) return matches;
          }
          continue;
        }
        for (const cell of layout.cells) {
          if (cell.displayEnd <= cell.displayStart) continue;
          for (const hit of findOccurrences(cell.displayText, query)) {
            matches.push({
              start: block.start + cell.displayStart + hit.index,
              end: block.start + cell.displayStart + hit.index + hit.length,
              blockIndex: layout.blockIndex,
              locator: tableLocator(csvRow, cell.col, cell.columnName, csvRow === 0),
              table: { csvRow, col: cell.col },
            });
            if (matches.length >= limit) return matches;
          }
        }
      }
      return matches;
    }
  }
  for (let blockIndex = 0; blockIndex < doc.blocks.length; blockIndex++) {
    const block = doc.blocks[blockIndex];
    const spans = block.code ? [] : mathSpans(block.text, block.start);
    for (const hit of findOccurrences(block.text, query)) {
      const position = block.start + hit.index;
      const { start, end } = expandMathRange(spans, position, position + hit.length);
      const last = matches.at(-1);
      if (last?.start === start && last.end === end) continue;
      matches.push({
        start, end,
        blockIndex,
        locator: locatorForBlockIndex(doc, blockIndex),
      });
      if (matches.length >= limit) return matches;
    }
  }
  return matches;
}
