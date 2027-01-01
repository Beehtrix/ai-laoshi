// R4-2 证据驱动对照表：按资料对齐共有维度，明确区分零、缺失与冲突
// 只做本地确定性抽取与受控文本比对；不联网、不执行生成脚本、不把缺失补成零
import { uid } from './provenance.ts';
import { createSourceAnchor, quoteLocator, sourceRevisionOf } from './sourceAnchor.ts';
import type {
  Chunk,
  Citation,
  CompareArtifact,
  CompareCellStatus,
  CompareDimensionCell,
  CompareDimensionColumn,
  CompareDimensionRow,
  CompareDimensionTable,
  Doc,
} from './types.ts';

interface LineSpan {
  text: string;
  start: number;
  end: number;
}

interface EvidenceRef {
  doc: Doc;
  chunk: Chunk;
  quote: string;
  start: number;
  end: number;
}

interface RawFact {
  rowId: string;
  docId: string;
  docTitle: string;
  rowLabel: string;
  period?: string;
  dimension: string;
  rawValue: string;
  quote: string;
  chunk: Chunk;
  doc: Doc;
  start: number;
  end: number;
}

interface ClassifiedValue {
  status: 'value' | 'zero' | 'missing';
  text: string | null;
  numeric: number | null;
  unit: string | null;
  comparable: boolean;
  normalized: string | null;
  isZero: boolean;
}

interface CellDraft {
  status: CompareCellStatus;
  text: string | null;
  rawValue: string | null;
  numeric: number | null;
  unit: string | null;
  comparable: boolean;
  normalized: string | null;
  isZero: boolean;
  withinConflict: boolean;
  conflictWith: string[];
  note?: string;
  refs: EvidenceRef[];
  custom?: boolean;
}

const MISSING_TOKENS = /^(?:缺失|未提及|未记录|未提供|未找到|无数据|暂无|暂无数据|空白|空值|—|–|-|--|N\/A|NA|n\/a)$/i;
const UNIT_PATTERN = '%|条|人|例|次|个|份|页|天|小时|分|元|万|件|户';
const ZERO_PATTERN = new RegExp(`^(?:[0０]+(?:\\.0+)?\\s*(?:${UNIT_PATTERN})?|零\\s*(?:${UNIT_PATTERN})?)$`);
const NUMBER_PATTERN = new RegExp(`^([-+]?\\d+(?:\\.\\d+)?)\\s*(${UNIT_PATTERN})?$`);
const FRACTION_PATTERN = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/;
export const MAX_COMPARE_DOCS = 4;
export const MAX_COMPARE_ITEMS = 12;

// 兼容旧管道中遗留的 YAML 行。新资料的 meta 从不参与抽取。
export const META_FIELD = /^(?:课程名?|章节|类型|导航|tags?|aliases|created|updated)$/i;

export function classifyCompareValue(rawInput: string): ClassifiedValue {
  const raw = (rawInput ?? '').trim();
  if (!raw || MISSING_TOKENS.test(raw)) {
    return {
      status: 'missing',
      text: null,
      numeric: null,
      unit: null,
      comparable: false,
      normalized: null,
      isZero: false,
    };
  }
  if (ZERO_PATTERN.test(raw)) {
    const unitMatch = new RegExp(`(${UNIT_PATTERN})`).exec(raw);
    return {
      status: 'zero',
      text: raw,
      numeric: 0,
      unit: unitMatch ? unitMatch[1] : null,
      comparable: true,
      normalized: 'num:0',
      isZero: true,
    };
  }
  const cleanNum = raw.replace(/,/g, '');
  const numberMatch = NUMBER_PATTERN.exec(cleanNum);
  if (numberMatch) {
    const numeric = Number(numberMatch[1]);
    if (Number.isFinite(numeric)) {
      if (numeric === 0) {
        return {
          status: 'zero',
          text: raw,
          numeric: 0,
          unit: numberMatch[2] ?? null,
          comparable: true,
          normalized: 'num:0',
          isZero: true,
        };
      }
      return {
        status: 'value',
        text: raw,
        numeric,
        unit: numberMatch[2] ?? null,
        comparable: true,
        normalized: `num:${numeric}`,
        isZero: false,
      };
    }
  }
  const fractionMatch = FRACTION_PATTERN.exec(raw);
  if (fractionMatch) {
    const numerator = Number(fractionMatch[1]);
    const denominator = Number(fractionMatch[2]);
    const numeric = denominator !== 0 ? numerator / denominator : null;
    return {
      status: 'value',
      text: raw,
      numeric,
      unit: null,
      comparable: true,
      normalized: `frac:${numerator}/${denominator}`,
      isZero: numerator === 0,
    };
  }
  // 两句简短定义即便字面不同，也不能仅凭措辞判为冲突。
  const binary = /^(?:是|否|允许|不允许|通过|未通过|有|无|yes|no|true|false)$/i.test(raw);
  return {
    status: 'value',
    text: raw,
    numeric: null,
    unit: null,
    comparable: binary,
    normalized: binary ? `text:${raw.replace(/\s+/g, '').toLowerCase()}` : null,
    isZero: false,
  };
}

function lineSpansFromChunk(doc: Doc, chunk: Chunk): LineSpan[] {
  const slice = doc.readerText.slice(chunk.start, chunk.end);
  const lines = chunk.text.split('\n');
  const spans: LineSpan[] = [];
  let cursor = 0;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let local = slice.indexOf(trimmed, cursor);
    if (local < 0) local = slice.indexOf(trimmed);
    if (local < 0) local = 0;
    const start = chunk.start + local;
    const end = Math.min(doc.readerText.length, start + trimmed.length);
    spans.push({ text: trimmed, start, end });
    if (local >= 0) cursor = local + trimmed.length;
  }
  return spans;
}

function splitTableLine(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (trimmed.includes(' ｜ ')) {
    const cells = trimmed.split(' ｜ ').map((cell) => cell.trim());
    return cells.length >= 2 ? cells : null;
  }
  if (trimmed.startsWith('|') && trimmed.split('|').length >= 3) {
    const cells = trimmed
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((cell) => cell.trim());
    return cells.length >= 2 ? cells : null;
  }
  return null;
}

function isSeparatorRow(cells: string[]): boolean {
  return cells.every((cell) => /^:?-{2,}:?$/.test(cell.trim()) || cell.trim() === '');
}

function cleanDimensionLabel(label: string): string {
  return label.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim().replace(/[：:]+$/, '');
}

function parseFactsFromDoc(doc: Doc, docChunks: Chunk[]): RawFact[] {
  const facts: RawFact[] = [];
  const pushFact = (
    rowId: string,
    rowLabel: string,
    period: string | undefined,
    dimension: string,
    rawValue: string,
    span: LineSpan,
    chunk: Chunk,
  ) => {
    const dim = cleanDimensionLabel(dimension);
    if (!dim || dim.length > 24 || META_FIELD.test(dim) || Object.hasOwn(doc.meta ?? {}, dim)) return;
    if (/^(?:合计|总计|total)$/i.test(dim)) return;
    facts.push({
      rowId,
      docId: doc.id,
      docTitle: doc.title,
      rowLabel,
      ...(period ? { period } : {}),
      dimension: dim,
      rawValue: rawValue.trim(),
      quote: span.text,
      chunk,
      doc,
      start: span.start,
      end: span.end,
    });
  };

  for (const chunk of docChunks) {
    const spans = lineSpansFromChunk(doc, chunk);
    let i = 0;
    while (i < spans.length) {
      const firstCells = splitTableLine(spans[i].text);
      if (!firstCells) {
        // 非表格行：行首“维度：值”
        const span = spans[i];
        const stripped = span.text.replace(/^(?:[-*•]\s+|\d+[.、)]\s*)/, '').trim();
        const colonMatch = /^([^：:。！？\n]{2,18})[：:]\s*(.+)$/.exec(stripped);
        if (colonMatch && !stripped.includes('::')) {
          const label = cleanDimensionLabel(colonMatch[1]);
          const rawValue = colonMatch[2].trim();
          const reject =
            !label ||
            label.length > 12 ||
            /[（(]/.test(label) ||
            /^(?:第|先|再|最后|然后|如果|若|当|注意|说明|提示|例如|比如|步骤|做法|方法)/.test(label);
          if (!reject && rawValue) {
            const firstSentence = (rawValue.match(/^[^。！？]*[。！？]?/)?.[0] ?? rawValue)
              .trim()
              .replace(/[。；]+$/, '');
            pushFact(
              doc.id,
              doc.title,
              undefined,
              label,
              firstSentence || rawValue,
              span,
              chunk,
            );
          }
        }
        // 行内分母/指标口径：不依赖行首冒号
        for (const match of stripped.matchAll(
          /([\u4e00-\u9fa5A-Za-z]{2,10})的分母\s*(?:是|为|＝|=)\s*([^，。；,;\n]+)/g,
        )) {
          pushFact(
            doc.id,
            doc.title,
            undefined,
            `${match[1]}的分母`,
            match[2].trim(),
            span,
            chunk,
          );
        }
        for (const match of stripped.matchAll(
          /(命中率|召回率|覆盖率|准确率|精确率|漏报率|误报率)\s*(?:为|是|＝|=)\s*([^，。；,;\n]+)/g,
        )) {
          pushFact(doc.id, doc.title, undefined, match[1], match[2].trim(), span, chunk);
        }
        i++;
        continue;
      }

      // 连续的表格行组成一张表（首行为表头）
      const tableSpans: Array<{ span: LineSpan; cells: string[] }> = [
        { span: spans[i], cells: firstCells },
      ];
      let j = i + 1;
      while (j < spans.length) {
        const cells = splitTableLine(spans[j].text);
        if (!cells || cells.length !== firstCells.length) break;
        tableSpans.push({ span: spans[j], cells });
        j++;
      }
      if (tableSpans.length >= 2) {
        const header = tableSpans[0].cells;
        const dataRows = tableSpans.slice(1).filter((row) => !isSeparatorRow(row.cells));
        for (const row of dataRows) {
          const dimension = cleanDimensionLabel(row.cells[0] ?? '');
          if (!dimension || /^(?:合计|总计|total)$/i.test(dimension)) continue;
          // 一张表的一行是一条证据。不同时间或口径的值放在同一格，不能互判冲突。
          const values = row.cells.slice(1).map((value, index) => ({
            label: header[index + 1], value: value.trim(),
          }));
          const present = values.filter(v => classifyCompareValue(v.value).status !== 'missing');
          const rawValue = new Set(present.map(v => v.value)).size > 1
            ? values.map(v => [v.label, v.value || '缺失'].join('：')).join('；')
            : (present[0]?.value ?? values[0]?.value ?? '');
          pushFact(doc.id, doc.title, undefined, dimension, rawValue, row.span, chunk);
        }
      }
      i = j;
    }
  }
  return facts;
}

function classifyDraftsForCell(facts: RawFact[]): CellDraft {
  const seen = new Set<string>();
  const uniqueFacts = facts.filter((fact) => {
    const key = `${fact.rawValue}|${fact.quote}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const refs: EvidenceRef[] = uniqueFacts.map((fact) => ({
    doc: fact.doc,
    chunk: fact.chunk,
    quote: fact.quote,
    start: fact.start,
    end: fact.end,
  }));
  const classified = uniqueFacts.map((fact) => ({
    fact,
    cls: classifyCompareValue(fact.rawValue),
  }));
  const nonMissing = classified.filter((item) => item.cls.status !== 'missing');
  const missing = classified.filter((item) => item.cls.status === 'missing');
  if (nonMissing.length === 0) {
    return {
      status: 'missing',
      text: null,
      rawValue: missing[0]?.fact.rawValue ?? '',
      numeric: null,
      unit: null,
      comparable: false,
      normalized: null,
      isZero: false,
      withinConflict: false,
      conflictWith: [],
      note: missing.length > 0 ? '原文明确标为缺失，不按 0 计' : '缺失：原文未提供该字段，不补零',
      refs,
    };
  }
  if (nonMissing.length === 1) {
    const { cls, fact } = nonMissing[0];
    return {
      status: cls.status,
      text: cls.status === 'missing' ? null : fact.rawValue.trim() || cls.text,
      rawValue: fact.rawValue.trim(),
      numeric: cls.numeric,
      unit: cls.unit,
      comparable: cls.comparable,
      normalized: cls.normalized,
      isZero: cls.isZero,
      withinConflict: false,
      conflictWith: [],
      ...(missing.length > 0 ? { note: '同一来源另有缺失标记，已保留有效值证据' } : {}),
      refs,
    };
  }
  const comparable = nonMissing.every((item) => item.cls.comparable && item.cls.normalized !== null);
  const signatures = new Set(nonMissing.map((item) => item.cls.normalized));
  const units = new Set(nonMissing.map((item) => item.cls.unit).filter((u): u is string => Boolean(u)));
  if (comparable && (signatures.size > 1 || units.size > 1)) {
    const values = Array.from(new Set(nonMissing.map((item) => item.fact.rawValue.trim())));
    return {
      status: 'conflict',
      text: values.join(' ／ '),
      rawValue: values.join(' ／ '),
      numeric: null,
      unit: null,
      comparable: false,
      normalized: null,
      isZero: false,
      withinConflict: true,
      conflictWith: [`同一来源《${nonMissing[0].fact.docTitle}》存在不一致原文`],
      note: `同一来源出现 ${values.length} 个不一致取值`,
      refs,
    };
  }
  // 多条互不矛盾的事实：若都是可比较值且签名一致（如多处重复 44.7%），保留数值与单位
  const merged = Array.from(new Set(nonMissing.map((item) => item.fact.rawValue.trim())));
  if (comparable && signatures.size <= 1 && units.size <= 1) {
    const first = nonMissing[0].cls;
    return {
      status: nonMissing.every((item) => item.cls.status === 'zero') ? 'zero' : first.status,
      text: merged.join('；'),
      rawValue: merged.join('；'),
      numeric: first.numeric,
      unit: first.unit,
      comparable: true,
      normalized: first.normalized,
      isZero: nonMissing.every((item) => item.cls.isZero),
      withinConflict: false,
      conflictWith: [],
      note: '同一取值有多处原文证据',
      refs,
    };
  }
  // 多条互不矛盾的文字事实（如分行列举的“输入”）合并保留，不伪造数值
  return {
    status: nonMissing.every((item) => item.cls.status === 'zero') ? 'zero' : 'value',
    text: merged.join('；'),
    rawValue: merged.join('；'),
    numeric: null,
    unit: null,
    comparable: false,
    normalized: null,
    isZero: nonMissing.every((item) => item.cls.isZero),
    withinConflict: false,
    conflictWith: [],
    refs,
  };
}

function applyCrossConflicts(
  rows: CompareDimensionRow[],
  columnCount: number,
  drafts: CellDraft[][],
): void {
  for (let c = 0; c < columnCount; c++) {
    const candidates = rows
      .map((row, r) => ({ row, cell: drafts[r]?.[c] }))
      .filter(
        (item): item is { row: CompareDimensionRow; cell: CellDraft } =>
          Boolean(item.cell) &&
          item.cell!.status !== 'missing' &&
          !item.cell!.withinConflict &&
          item.cell!.comparable &&
          item.cell!.normalized !== null,
      );
    if (candidates.length < 2) continue;
    const signatures = new Set(candidates.map((item) => item.cell.normalized));
    const units = new Set(
      candidates
        .map((item) => item.cell.unit)
        .filter((unit): unit is string => Boolean(unit)),
    );
    if (signatures.size <= 1 && units.size <= 1) continue;
    for (const item of candidates) {
      const others = candidates
        .filter((other) => other.row.id !== item.row.id)
        .map((other) => other.row.label);
      item.cell.status = 'conflict';
      item.cell.conflictWith = others;
      item.cell.note = `与${others.map((label) => `《${label}》`).join('、')}的取值不一致`;
    }
  }
}

function buildCitation(
  index: number,
  ref: EvidenceRef,
  notebookId?: string,
): Citation {
  const anchor =
    notebookId && ref.end > ref.start && ref.end <= ref.doc.readerText.length
      ? createSourceAnchor(ref.doc, notebookId, ref.start, ref.end) ?? undefined
      : undefined;
  const revision = sourceRevisionOf(ref.doc);
  const locator = `${quoteLocator(ref.doc, ref.chunk, ref.quote)} · ${ref.chunk.heading}`;
  return {
    index,
    chunkId: ref.chunk.id,
    docId: ref.doc.id,
    docTitle: ref.doc.title,
    heading: ref.chunk.heading,
    text: ref.quote,
    docType: ref.doc.type,
    revisionNo: revision.revisionNo,
    locator,
    snapshot: {
      docId: ref.doc.id,
      chunkId: ref.chunk.id,
      docTitle: ref.doc.title,
      docType: ref.doc.type,
      heading: ref.chunk.heading,
      revisionId: revision.revisionId,
      revisionNo: revision.revisionNo,
      locator,
      quote: ref.quote,
    },
    ...(anchor ? { anchor } : {}),
  };
}

function toFinalCell(
  draft: CellDraft,
  row: CompareDimensionRow,
  citeState: { next: number },
  notebookId?: string,
): CompareDimensionCell {
  const citations = draft.refs.map((ref) => buildCitation(citeState.next++, ref, notebookId));
  return {
    status: draft.status,
    text: draft.text,
    rawValue: draft.rawValue,
    numeric: draft.numeric,
    unit: draft.unit,
    citations,
    sourceDocId: row.docId,
    sourceDocTitle: row.docTitle,
    ...(draft.conflictWith.length > 0 ? { conflictWith: draft.conflictWith } : {}),
    ...(draft.isZero ? { isZero: true } : {}),
    ...(draft.custom ? { custom: true } : {}),
    ...(draft.note ? { note: draft.note } : {}),
  };
}

export function buildDimensionTable(
  docs: Doc[],
  chunks: Chunk[],
  checkedDocIds: string[],
  notebookId?: string,
  previous?: CompareArtifact | null,
): CompareDimensionTable | null {
  const scope = new Set(checkedDocIds);
  const activeDocs = docs.filter((doc) => scope.has(doc.id) && doc.type !== 'csv').slice(0, MAX_COMPARE_DOCS);
  if (activeDocs.length < 2) return null;
  const scopedChunks = chunks.filter((chunk) => scope.has(chunk.docId));
  const rawFacts: RawFact[] = [];
  for (const doc of activeDocs) {
    const docChunks = scopedChunks
      .filter((chunk) => chunk.docId === doc.id)
      .sort((a, b) => a.order - b.order || a.start - b.start);
    if (docChunks.length === 0) continue;
    rawFacts.push(...parseFactsFromDoc(doc, docChunks));
  }
  if (rawFacts.length === 0) return null;

  const coverage = new Map<string, Set<string>>();
  for (const fact of rawFacts) {
    const ids = coverage.get(fact.dimension) ?? new Set<string>();
    ids.add(fact.docId);
    coverage.set(fact.dimension, ids);
  }
  const reserve = previous?.dimensions?.columns.filter(c => c.custom).length ?? 0;
  const shared = new Set([...coverage]
    .filter(([, ids]) => ids.size >= 2)
    .sort((a, b) => b[1].size - a[1].size)
    .slice(0, Math.max(1, MAX_COMPARE_ITEMS - reserve))
    .map(([label]) => label));
  const rowMap = new Map<string, CompareDimensionRow>();
  const columnMap = new Map<string, CompareDimensionColumn>();
  const factMap = new Map<string, RawFact[]>();
  for (const fact of rawFacts) {
    if (!shared.has(fact.dimension)) continue;
    if (!rowMap.has(fact.rowId)) {
      rowMap.set(fact.rowId, {
        id: fact.rowId,
        docId: fact.docId,
        docTitle: fact.docTitle,
        label: fact.rowLabel,
        ...(fact.period ? { period: fact.period } : {}),
      });
    }
    if (!columnMap.has(fact.dimension)) {
      columnMap.set(fact.dimension, {
        id: `dim:${fact.dimension}`,
        label: fact.dimension,
      });
    }
    const key = `${fact.rowId}::${fact.dimension}`;
    const list = factMap.get(key) ?? [];
    list.push(fact);
    factMap.set(key, list);
  }
  const rows = Array.from(rowMap.values());
  const columns = Array.from(columnMap.values());
  if (rows.length === 0 || columns.length === 0) return null;

  const drafts: CellDraft[][] = rows.map((row) =>
    columns.map((column) => {
      const facts = factMap.get(`${row.id}::${column.label}`);
      if (!facts || facts.length === 0) {
        return {
          status: 'missing' as const,
          text: null,
          rawValue: null,
          numeric: null,
          unit: null,
          comparable: false,
          normalized: null,
          isZero: false,
          withinConflict: false,
          conflictWith: [],
          note: '缺失：原文未提供该字段，不补零',
          refs: [],
        };
      }
      return classifyDraftsForCell(facts);
    }),
  );
  applyCrossConflicts(rows, columns.length, drafts);

  const citeState = { next: 1 };
  const cells: CompareDimensionCell[][] = rows.map((row, r) =>
    columns.map((_, c) => toFinalCell(drafts[r][c], row, citeState, notebookId)),
  );
  let table: CompareDimensionTable = { columns, rows, cells };
  if (previous?.dimensions) {
    table = restoreCustomColumns(table, previous);
  }
  return table;
}

function rebuildCustomColumn(
  table: CompareDimensionTable,
  columnIndex: number,
  rawByRowId: Record<string, string>,
): CompareDimensionTable {
  const rows = table.rows;
  const column = table.columns[columnIndex];
  const cellsForColumn: CompareDimensionCell[] = rows.map((row) => {
    const raw = rawByRowId[row.id] ?? '';
    const cls = classifyCompareValue(raw);
    return {
      status: cls.status,
      text: cls.status === 'missing' ? null : raw.trim(),
      rawValue: raw.trim(),
      numeric: cls.numeric,
      unit: cls.unit,
      citations: [],
      sourceDocId: row.docId,
      sourceDocTitle: row.docTitle,
      ...(cls.isZero ? { isZero: true } : {}),
      custom: true,
      note: '自定义列（手写，非原文证据）',
    };
  });
  // 自定义列同样执行零/缺失/冲突区分，缺失不补零
  const classified = rows.map((row) => ({
    row,
    cell: cellsForColumn.find((_, idx) => rows[idx].id === row.id)!,
    cls: classifyCompareValue(rawByRowId[row.id] ?? ''),
  }));
  const candidates = classified.filter(
    (item) => item.cell.status !== 'missing' && item.cls.comparable && item.cls.normalized !== null,
  );
  if (candidates.length >= 2) {
    const signatures = new Set(candidates.map((item) => item.cls.normalized));
    const units = new Set(
      candidates.map((item) => item.cls.unit).filter((unit): unit is string => Boolean(unit)),
    );
    if (signatures.size > 1 || units.size > 1) {
      for (const item of candidates) {
        const others = candidates
          .filter((other) => other.row.id !== item.row.id)
          .map((other) => other.row.label);
        item.cell.status = 'conflict';
        item.cell.conflictWith = others;
        item.cell.note = `与${others.map((label) => `《${label}》`).join('、')}的取值不一致`;
      }
    }
  }
  const cells = table.cells.map((rowCells, r) => {
    const nextRow = [...rowCells];
    nextRow[columnIndex] = cellsForColumn[r];
    return nextRow;
  });
  void column;
  return { ...table, cells };
}

export function addCustomCompareColumn(
  table: CompareDimensionTable,
  labelInput: string,
  id?: string,
): { table: CompareDimensionTable; columnId: string } {
  const label = labelInput.trim().slice(0, 24);
  const columnId = id ?? uid('cmpcol');
  if (!label || table.columns.length >= MAX_COMPARE_ITEMS) return { table, columnId };
  const column: CompareDimensionColumn = { id: columnId, label, custom: true };
  const columns = [...table.columns, column];
  const cells = table.cells.map((rowCells, r) => [
    ...rowCells,
    {
      status: 'missing' as const,
      text: null,
      rawValue: '',
      numeric: null,
      unit: null,
      citations: [],
      sourceDocId: table.rows[r].docId,
      sourceDocTitle: table.rows[r].docTitle,
      custom: true,
      note: '自定义列（手写，非原文证据）',
    },
  ]);
  return { table: { ...table, columns, cells }, columnId };
}

export function updateCustomCompareCell(
  table: CompareDimensionTable,
  columnId: string,
  rowId: string,
  rawText: string,
): CompareDimensionTable {
  const columnIndex = table.columns.findIndex((col) => col.id === columnId && col.custom);
  if (columnIndex < 0) return table;
  if (!table.rows.some((row) => row.id === rowId)) return table;
  const rawByRowId: Record<string, string> = {};
  for (let r = 0; r < table.rows.length; r++) {
    const row = table.rows[r];
    rawByRowId[row.id] = row.id === rowId ? rawText : table.cells[r][columnIndex].rawValue ?? '';
  }
  return rebuildCustomColumn(table, columnIndex, rawByRowId);
}

export function removeCustomCompareColumn(
  table: CompareDimensionTable,
  columnId: string,
): CompareDimensionTable {
  const columnIndex = table.columns.findIndex((col) => col.id === columnId && col.custom);
  if (columnIndex < 0) return table;
  return {
    ...table,
    columns: table.columns.filter((_, idx) => idx !== columnIndex),
    cells: table.cells.map((rowCells) => rowCells.filter((_, idx) => idx !== columnIndex)),
  };
}

export function restoreCustomColumns(
  table: CompareDimensionTable,
  previous: CompareArtifact,
): CompareDimensionTable {
  const prevDims = previous.dimensions;
  if (!prevDims) return table;
  let next = table;
  prevDims.columns.forEach((col, oldColIndex) => {
    if (!col.custom) return;
    if (next.columns.some((existing) => existing.id === col.id)) return;
    const valuesByRowId: Record<string, string> = {};
    for (let r = 0; r < prevDims.rows.length; r++) {
      const oldRow = prevDims.rows[r];
      const oldCell = prevDims.cells[r]?.[oldColIndex];
      valuesByRowId[oldRow.id] = oldCell?.rawValue ?? oldCell?.text ?? '';
    }
    const added = addCustomCompareColumn(next, col.label, col.id);
    let expanded = added.table;
    for (const row of expanded.rows) {
      const raw = valuesByRowId[row.id] ?? '';
      expanded = updateCustomCompareCell(expanded, added.columnId, row.id, raw);
    }
    next = expanded;
  });
  return next;
}

export function countDimensionCitations(table: CompareDimensionTable | null | undefined): number {
  if (!table) return 0;
  let count = 0;
  for (const row of table.cells) {
    for (const cell of row) count += cell.citations.length;
  }
  return count;
}

export function toggleCompareClosedBookState(
  compare: CompareArtifact | null,
  closed: boolean,
): CompareArtifact | null {
  if (!compare) return compare;
  return { ...compare, closedBook: closed };
}
