// R4-1 受控可信计算器：把百格从检索统计推进为资料推演
// 仅做确定性整数/有理数推演；不联网、不执行任何生成脚本、不回写原文
import type {
  Doc,
  FreqDeducePersisted,
  FreqDeduceSnapshot,
  GridCellCategory,
  NoteSourceRef,
  QaTurn,
  WorkspaceState,
} from './types.ts';
import {
  csvCellSegment,
  csvTableOf,
  revisionMatchesKnown,
  sourceRevisionOf,
  tableLocator,
} from './sourceAnchor.ts';

export const FREQ_DEDUCE_CALC_VERSION = 'xunye-freq-deduce/1.0.0';
export const FREQ_DEDUCE_ROUNDING_RULE = '只在末步四舍五入至一位小数';
export const FREQ_DEDUCE_TOTAL_CELLS = 100;

export type FreqOutcome = 'problem' | 'ok';

export interface FreqAnchorCell {
  header: boolean;
  csvRow: number;
  col: number;
  rowNumber: number;
  colNumber: number;
  columnName: string;
  value: string;
}

export interface FreqObservation {
  id: string;
  sourceDocId: string;
  levelValue: number;
  levelLabel: string;
  levelColumn: string;
  outcome: FreqOutcome;
  outcomeLabel: string;
  count: number;
  unit: string;
  rows: number[];
  locator: string;
  quote: string;
  anchorRange: { start: number; end: number } | null;
  // R4 收尾：CSV 频数表精确到含表头的行列坐标与真实格值（0 值同样保留）
  anchorCell?: FreqAnchorCell | null;
}

export interface FreqLevel {
  value: number;
  label: string;
  problem: number;
  ok: number;
}

export interface FreqSource {
  docId: string;
  docTitle: string;
  docType: Doc['type'];
  revisionId: string;
  revisionNo?: number;
  kind: 'grid_csv' | 'freq_table';
  levelColumn: string;
  unit: string;
  total: number;
  levels: FreqLevel[];
  observations: FreqObservation[];
  baseline: number;
  baselineSource: string;
}

export type FreqExtractResult =
  | { status: 'ready'; source: FreqSource }
  | {
      status: 'refused';
      docId: string;
      docTitle: string;
      missing: string[];
      message: string;
    }
  | { status: 'none' };

export type FreqDeduceScan = FreqExtractResult;

export interface FreqMetrics {
  threshold: number;
  total: number;
  unit: string;
  hit: number;
  fp: number;
  missed: number;
  trueNeg: number;
  unreminded: number;
  alertTotal: number;
  problemTotal: number;
  precisionNum: number;
  precisionDen: number;
  recallNum: number;
  recallDen: number;
  precision: number | null;
  recall: number | null;
  precisionText: string;
  recallText: string;
  cellCounts: { hit: number; fp: number; unreminded: number };
  cellCategories: GridCellCategory[];
  apportioned: boolean;
}

export interface FreqLimits {
  min: number;
  max: number;
  step: number;
  offThreshold: number;
  countUnit: string;
}

export interface FreqManifest {
  parameterLabel: string;
  levelColumn: string;
  currentValue: number;
  currentValueText: string;
  min: number;
  max: number;
  step: number;
  offThreshold: number;
  countUnit: string;
  premises: string[];
  baselineSource: string;
  roundingRule: string;
  calculatorVersion: string;
}

export interface FreqDeduceView {
  source: FreqSource;
  threshold: number;
  baseline: number;
  isHypothesis: boolean;
  conditionText: string;
  original: FreqMetrics;
  active: FreqMetrics;
  limits: FreqLimits;
  manifest: FreqManifest;
  formulas: string[];
  narration: string;
  sameValueNotes: string[];
  grid: {
    totalCells: number;
    counts: { hit: number; fp: number; unreminded: number };
    categories: GridCellCategory[];
    apportioned: boolean;
  };
}

interface CsvRecordRow {
  csvRow: number;
  sourceLineNo: number;
  id: string;
  score: number;
  isProblem: boolean;
  alert: boolean;
  quote: string;
  humanized: string;
}

interface TableRow {
  lineNo: number;
  cells: string[];
  rawLine: string;
  csvRow?: number;
}

interface TableTotal {
  problem: number;
  ok: number;
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function parseBoolCell(raw: string | undefined): boolean | null {
  const s = (raw ?? '').trim().toLowerCase();
  if (s === '是' || s === 'yes' || s === 'true' || s === '1') return true;
  if (s === '否' || s === 'no' || s === 'false' || s === '0') return false;
  return null;
}

function parseCountCell(raw: string | undefined): number | null {
  const s = (raw ?? '').trim().replace(/,/g, '');
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseLevelCell(raw: string | undefined): number | null {
  const s = (raw ?? '').trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function formatNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(6)));
}

function sameNumber(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-9;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function computeStep(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length <= 1) return 1;
  if (sorted.every((v) => Number.isInteger(v))) {
    let g = 0;
    for (let i = 1; i < sorted.length; i++) {
      g = gcd(g, sorted[i] - sorted[i - 1]);
    }
    return g > 0 ? g : 1;
  }
  let minDiff = Infinity;
  for (let i = 1; i < sorted.length; i++) {
    const d = sorted[i] - sorted[i - 1];
    if (d > 0 && d < minDiff) minDiff = d;
  }
  return Number.isFinite(minDiff) && minDiff > 0 ? Number(minDiff.toFixed(6)) : 1;
}

// 只在末步舍入至一位小数：用整数商与余数判定四舍五入，不做中间浮点舍入
export function formatExactPercent(num: number, den: number): string | null {
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num < 0) return null;
  const scaled = num * 1000;
  const quotient = Math.floor(scaled / den);
  const remainder = scaled - quotient * den;
  const tenths = remainder * 2 >= den ? quotient + 1 : quotient;
  const whole = Math.floor(tenths / 10);
  const fractional = tenths % 10;
  return `${whole}.${fractional}%`;
}

// 总格恒 100：按最大余数法分配 100 格，整数运算，不做中间舍入
export function allocateHundredCells(
  hit: number,
  fp: number,
  unreminded: number,
): { hit: number; fp: number; unreminded: number; categories: GridCellCategory[] } {
  const total = hit + fp + unreminded;
  if (!Number.isSafeInteger(total) || total <= 0) {
    return { hit: 0, fp: 0, unreminded: 0, categories: [] };
  }
  const entries: Array<{ key: GridCellCategory; count: number; base: number; rem: number }> = [
    { key: 'hit', count: hit, base: 0, rem: 0 },
    { key: 'fp', count: fp, base: 0, rem: 0 },
    { key: 'unreminded', count: unreminded, base: 0, rem: 0 },
  ];
  let baseSum = 0;
  for (const entry of entries) {
    const numerator = entry.count * FREQ_DEDUCE_TOTAL_CELLS;
    entry.base = Math.floor(numerator / total);
    entry.rem = numerator - entry.base * total;
    baseSum += entry.base;
  }
  let remaining = FREQ_DEDUCE_TOTAL_CELLS - baseSum;
  const order = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => b.entry.rem - a.entry.rem || a.index - b.index);
  for (const item of order) {
    if (remaining <= 0) break;
    if (item.entry.rem > 0) {
      item.entry.base += 1;
      remaining -= 1;
    }
  }
  // 极端情况下余数分配仍不足 100 时，按固定顺序补齐，保证总格恒为 100
  let fillIndex = 0;
  while (remaining > 0) {
    entries[fillIndex % entries.length].base += 1;
    remaining -= 1;
    fillIndex += 1;
  }
  const categories: GridCellCategory[] = [];
  for (const entry of entries) {
    for (let i = 0; i < entry.base; i++) categories.push(entry.key);
  }
  return {
    hit: entries[0].base,
    fp: entries[1].base,
    unreminded: entries[2].base,
    categories,
  };
}

function locateRange(doc: Doc, needle: string): { start: number; end: number } | null {
  const quote = needle.trim();
  if (!quote) return null;
  const text = doc.readerText ?? '';
  let idx = text.indexOf(quote);
  if (idx < 0) {
    const compact = quote.replace(/\s+/g, ' ');
    idx = text.indexOf(compact);
    if (idx < 0) return null;
    return { start: idx, end: idx + compact.length };
  }
  return { start: idx, end: idx + quote.length };
}

function formatRowsLocator(rows: number[]): string {
  if (rows.length === 0) return '无对应行';
  const shown = rows.slice(0, 8).join('、');
  return rows.length > 8 ? `${shown} 等 ${rows.length} 行` : `${shown} 行`;
}

function makeRefusal(doc: Doc, missing: string[], detail?: string): FreqExtractResult {
  const uniqueMissing = Array.from(new Set(missing.filter(Boolean)));
  const listText = uniqueMissing.join('、');
  const message = detail
    ? `缺字段拒算：所选原文《${doc.title}》${detail}，未生成百格图与比例。`
    : `缺字段拒算：所选原文《${doc.title}》缺少${listText}，未生成百格图与比例。`;
  return {
    status: 'refused',
    docId: doc.id,
    docTitle: doc.title,
    missing: uniqueMissing,
    message,
  };
}

function splitHeaderUnit(header: string): { name: string; unit: string | null } {
  const raw = header.trim();
  const m = /^(.*?)[（(]([^）)]+)[）)]\s*$/.exec(raw);
  if (m && m[1].trim()) return { name: m[1].trim(), unit: m[2].trim() };
  return { name: raw, unit: null };
}

function findHeaderIndex(headers: Array<{ name: string; unit: string | null }>, pattern: RegExp): number {
  return headers.findIndex((h) => pattern.test(h.name.trim()));
}

function conditionTextFor(source: FreqSource, threshold: number): string {
  const limits = getFreqLimits(source);
  if (threshold >= limits.offThreshold) return '关闭规则提醒（不提醒任何记录）';
  return `${source.levelColumn} ≥ ${formatNumber(threshold)} 才提醒`;
}

export function describeFreqCondition(source: FreqSource, threshold: number): string {
  return conditionTextFor(source, threshold);
}

function buildGridSource(doc: Doc, text: string): FreqExtractResult {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const rawLines = normalized.split('\n');
  const nonEmpty = rawLines
    .map((line, index) => ({ line, lineNo: index + 1 }))
    .filter((item) => item.line.trim().length > 0);
  if (nonEmpty.length === 0) return { status: 'none' };
  const header = splitCsvLine(nonEmpty[0].line).map((h) => h.trim());
  const idxId = header.findIndex((h) => h === '编号' || h.toLowerCase() === 'id');
  const idxScore = header.findIndex((h) => h === '风险分');
  const idxProblem = header.findIndex((h) => h === '真实问题');
  const idxAlert = header.findIndex((h) => h === '规则提醒');
  const idxBatch = header.findIndex((h) => h === '批次');

  if (!looksLikeGridCsvHeader(header)) return { status: 'none' };

  const missing: string[] = [];
  if (idxId < 0) missing.push('必需列“编号”（或 id）');
  if (idxScore < 0) missing.push('必需列“风险分”');
  if (idxProblem < 0) missing.push('必需列“真实问题”');
  if (idxAlert < 0) missing.push('必需列“规则提醒”');
  if (missing.length > 0) return makeRefusal(doc, missing);

  if (nonEmpty.length <= 1) {
    return makeRefusal(doc, ['观测记录行'], '只有表头、没有任何观测记录');
  }

  const records: CsvRecordRow[] = [];
  const dataLines = nonEmpty.slice(1);
  for (let i = 0; i < dataLines.length; i++) {
    const { line, lineNo } = dataLines[i];
    const cells = splitCsvLine(line);
    const csvRow = i + 1;
    const idCell = (cells[idxId] ?? '').trim();
    if (!idCell) {
      return makeRefusal(doc, [`第 ${lineNo} 行的“编号”字段`]);
    }
    const score = parseLevelCell(cells[idxScore]);
    if (score === null) {
      return makeRefusal(doc, [`第 ${lineNo} 行有效数字的“风险分”字段`]);
    }
    const isProblem = parseBoolCell(cells[idxProblem]);
    if (isProblem === null) {
      return makeRefusal(doc, [`第 ${lineNo} 行可识别的“真实问题”字段（应为 是/否）`]);
    }
    const alert = parseBoolCell(cells[idxAlert]);
    if (alert === null) {
      return makeRefusal(doc, [`第 ${lineNo} 行可识别的“规则提醒”字段（应为 是/否）`]);
    }
    const cellsForReader = cells.slice(0, header.length);
    while (cellsForReader.length < header.length) cellsForReader.push('');
    const humanized = header.map((h, idx) => `${h} ${cellsForReader[idx] ?? ''}`).join(' · ');
    records.push({
      csvRow,
      sourceLineNo: lineNo,
      id: idCell,
      score,
      isProblem,
      alert,
      quote: line.trim(),
      humanized,
    });
  }
  if (records.length === 0) {
    return makeRefusal(doc, ['互斥观测记录行'], '没有任何可汇总的观测记录');
  }

  const sortedValues = Array.from(new Set(records.map((r) => r.score))).sort((a, b) => a - b);
  const step = computeStep(sortedValues);
  const maxLevel = sortedValues[sortedValues.length - 1];
  const offThreshold = Number((maxLevel + step).toFixed(6));

  const candidates = [...sortedValues, offThreshold];
  let baseline: number | null = null;
  for (const candidate of candidates) {
    if (records.every((r) => r.alert === (r.score >= candidate))) {
      baseline = candidate;
      break;
    }
  }
  if (baseline === null) {
    return makeRefusal(
      doc,
      ['与“规则提醒”列完全一致的单一风险分阈值（原始基准）'],
      '的“规则提醒”列无法由单一阈值复算',
    );
  }

  const headerRange =
    locateRange(doc, header.join(' ｜ ')) ?? locateRange(doc, nonEmpty[0].line.trim());
  const levels: FreqLevel[] = sortedValues.map((value) => ({
    value,
    label: formatNumber(value),
    problem: records.filter((r) => r.score === value && r.isProblem).length,
    ok: records.filter((r) => r.score === value && !r.isProblem).length,
  }));
  const unit = '条';
  const observations: FreqObservation[] = [];
  for (const level of levels) {
    for (const outcome of ['problem', 'ok'] as const) {
      const outcomeLabel = outcome === 'problem' ? '真实问题' : '非真实问题';
      const matching = records.filter(
        (r) =>
          r.score === level.value && (outcome === 'problem' ? r.isProblem : !r.isProblem),
      );
      const rows = matching.map((r) => r.csvRow);
      const first = matching[0];
      if (first) {
        const anchor =
          locateRange(doc, first.humanized) ??
          locateRange(doc, first.quote) ??
          headerRange;
        observations.push({
          id: `${doc.id}:${level.value}:${outcome}`,
          sourceDocId: doc.id,
          levelValue: level.value,
          levelLabel: level.label,
          levelColumn: '风险分',
          outcome,
          outcomeLabel,
          count: matching.length,
          unit,
          rows,
          locator: `《${doc.title}》表格第 ${formatRowsLocator(rows)}（共 ${matching.length} 行）`,
          quote: first.quote,
          anchorRange: anchor,
        });
      } else {
        observations.push({
          id: `${doc.id}:${level.value}:${outcome}`,
          sourceDocId: doc.id,
          levelValue: level.value,
          levelLabel: level.label,
          levelColumn: '风险分',
          outcome,
          outcomeLabel,
          count: 0,
          unit,
          rows: [],
          locator: `逐行核对《${doc.title}》全部 ${records.length} 条记录：无“风险分 ${level.label} · ${outcomeLabel}”记录`,
          quote: '',
          anchorRange: headerRange,
        });
      }
    }
  }

  const baselineCondition =
    baseline >= offThreshold
      ? '关闭规则提醒（不提醒任何记录）'
      : `风险分 ≥ ${formatNumber(baseline)} 才提醒`;
  const revision = sourceRevisionOf(doc);
  const source: FreqSource = {
    docId: doc.id,
    docTitle: doc.title,
    docType: doc.type,
    revisionId: revision.revisionId,
    revisionNo: revision.revisionNo,
    kind: 'grid_csv',
    levelColumn: '风险分',
    unit,
    total: records.length,
    levels,
    observations,
    baseline,
    baselineSource: `“规则提醒”列复算（${baselineCondition}）`,
  };
  return { status: 'ready', source };
}

function validateFrequencyTable(
  doc: Doc,
  rawHeaders: string[],
  rows: TableRow[],
  headerLine: TableRow,
): FreqExtractResult {
  const parsedHeaders = rawHeaders.map(splitHeaderUnit);
  const levelIndex = findHeaderIndex(parsedHeaders, /^(风险分|等级|层级|档位|分数|分值|得分|score|level)$/i);
  const problemIndex = findHeaderIndex(parsedHeaders, /^(真实问题|有问题|问题数|阳性)$/);
  const okIndex = findHeaderIndex(parsedHeaders, /^(非真实问题|非问题|无问题|正常|阴性)$/);
  const alertIndex = findHeaderIndex(parsedHeaders, /^(规则提醒|规则是否提醒|提醒)$/);
  const unitIndex = findHeaderIndex(parsedHeaders, /^单位$/);

  const missing: string[] = [];
  if (levelIndex < 0) missing.push('“风险分/等级”分层列');
  if (problemIndex < 0) missing.push('“真实问题”频数列');
  if (okIndex < 0) missing.push('“非真实问题”频数列');
  if (missing.length > 0) return makeRefusal(doc, missing);

  const levelColumn = parsedHeaders[levelIndex].name;
  let unit: string | null = null;
  const problemHeaderUnit = parsedHeaders[problemIndex].unit;
  const okHeaderUnit = parsedHeaders[okIndex].unit;
  if (problemHeaderUnit && okHeaderUnit && problemHeaderUnit !== okHeaderUnit) {
    return makeRefusal(
      doc,
      ['两个频数列一致的单位'],
      `“真实问题”单位为 ${problemHeaderUnit}、“非真实问题”单位为 ${okHeaderUnit}`,
    );
  }
  unit = problemHeaderUnit ?? okHeaderUnit ?? null;

  interface ParsedRow {
    lineNo: number;
    value: number;
    problem: number;
    ok: number;
    alert: boolean | null;
    rawLine: string;
    csvRow?: number;
  }
  const parsedRows: ParsedRow[] = [];
  let statedTotal: TableTotal | null = null;
  const seenLevels = new Set<number>();

  for (const row of rows) {
    if (row.cells.every((c) => c.trim() === '')) continue;
    const levelRaw = (row.cells[levelIndex] ?? '').trim();
    const isTotalRow = /^(合计|总计|total)$/i.test(levelRaw);
    const problemRaw = row.cells[problemIndex];
    const okRaw = row.cells[okIndex];
    if (isTotalRow) {
      const problem = parseCountCell(problemRaw);
      const ok = parseCountCell(okRaw);
      if (problem === null || ok === null) {
        return makeRefusal(doc, [`第 ${row.lineNo} 行可解析的合计频数`]);
      }
      statedTotal = { problem, ok };
      continue;
    }
    if (!levelRaw) {
      return makeRefusal(doc, [`第 ${row.lineNo} 行的“${levelColumn}”分层值`]);
    }
    const levelValue = parseLevelCell(levelRaw);
    if (levelValue === null) {
      return makeRefusal(
        doc,
        [`第 ${row.lineNo} 行可数值化的“${levelColumn}”分层值`],
        `第 ${row.lineNo} 行的“${levelColumn}”值“${levelRaw}”不是有效数字`,
      );
    }
    if (seenLevels.has(levelValue)) {
      return makeRefusal(
        doc,
        ['互斥的分层频数'],
        `的第 ${row.lineNo} 行分层值 ${levelRaw} 重复出现，观测频数不互斥`,
      );
    }
    seenLevels.add(levelValue);
    const problem = parseCountCell(problemRaw);
    if (problem === null) {
      return makeRefusal(doc, [`第 ${row.lineNo} 行“真实问题”频数`]);
    }
    const ok = parseCountCell(okRaw);
    if (ok === null) {
      return makeRefusal(doc, [`第 ${row.lineNo} 行“非真实问题”频数`]);
    }
    let alert: boolean | null = null;
    if (alertIndex >= 0) {
      alert = parseBoolCell(row.cells[alertIndex]);
      if (alert === null) {
        return makeRefusal(doc, [`第 ${row.lineNo} 行可识别的“规则提醒”字段（应为 是/否）`]);
      }
    }
    if (unitIndex >= 0) {
      const rowUnit = (row.cells[unitIndex] ?? '').trim();
      if (!rowUnit) {
        return makeRefusal(doc, [`第 ${row.lineNo} 行的单位`]);
      }
      if (unit && rowUnit !== unit) {
        return makeRefusal(
          doc,
          ['一致的频数单位'],
          `表头单位 ${unit} 与第 ${row.lineNo} 行单位 ${rowUnit} 不一致`,
        );
      }
      if (!unit) unit = rowUnit;
    }
    parsedRows.push({
      lineNo: row.lineNo,
      value: levelValue,
      problem,
      ok,
      alert,
      rawLine: row.rawLine.trim(),
      ...(row.csvRow !== undefined ? { csvRow: row.csvRow } : {}),
    });
  }

  if (parsedRows.length === 0) {
    return makeRefusal(doc, ['至少一行分层互斥观测频数']);
  }
  if (!unit) {
    return makeRefusal(doc, ['频数列单位（如“条/人”，写在表头括号内或“单位”列）']);
  }

  const problemSum = parsedRows.reduce((sum, row) => sum + row.problem, 0);
  const okSum = parsedRows.reduce((sum, row) => sum + row.ok, 0);
  const total = problemSum + okSum;
  if (total <= 0) {
    return makeRefusal(doc, ['大于 0 的互斥观测频数合计'], '的频数合计为 0，条件未定义');
  }
  if (statedTotal && (statedTotal.problem !== problemSum || statedTotal.ok !== okSum)) {
    return makeRefusal(
      doc,
      ['与分层频数一致的合计行'],
      `的合计行（${statedTotal.problem} + ${statedTotal.ok}）与分层求和（${problemSum} + ${okSum}）不一致`,
    );
  }

  const sortedRows = [...parsedRows].sort((a, b) => a.value - b.value);
  const values = sortedRows.map((row) => row.value);
  const step = computeStep(values);
  const minLevel = values[0];
  const maxLevel = values[values.length - 1];
  const offThreshold = Number((maxLevel + step).toFixed(6));

  let baseline: number | null = null;
  let baselineSource = '';
  if (alertIndex >= 0) {
    const alerted = sortedRows.filter((row) => row.alert === true).map((row) => row.value);
    const unalerted = sortedRows.filter((row) => row.alert === false).map((row) => row.value);
    const maxUnalerted = unalerted.length > 0 ? Math.max(...unalerted) : -Infinity;
    const minAlerted = alerted.length > 0 ? Math.min(...alerted) : Infinity;
    if (alerted.length > 0 && unalerted.length > 0 && maxUnalerted > minAlerted) {
      return makeRefusal(
        doc,
        ['与单一阈值一致的“规则提醒”列'],
        '的“规则提醒”列不是按单一阈值划分的',
      );
    }
    if (alerted.length > 0) baseline = minAlerted;
    else baseline = offThreshold;
    baselineSource = '“规则提醒”列复算';
  } else {
    const combined = doc.readerText ?? '';
    const patterns = [
      new RegExp(
        `(?:${levelColumn}|风险分|阈值|门槛|分数)[^。\\n]{0,12}?(?:≥|>=|大于等于|达到|不低于)\\s*(\\d+(?:\\.\\d+)?)[^。\\n]{0,8}?提醒`,
      ),
      new RegExp(`${levelColumn}\\s*(?:≥|>=)\\s*(\\d+(?:\\.\\d+)?)`),
    ];
    for (const pattern of patterns) {
      const match = pattern.exec(combined);
      if (match) {
        baseline = Number(match[1]);
        baselineSource = '原文说明复算';
        break;
      }
    }
    if (baseline === null) {
      return makeRefusal(doc, ['原始提醒规则（“规则提醒”列或“风险分 ≥ N 才提醒”说明）']);
    }
  }
  if (baseline < minLevel || baseline > offThreshold) {
    return makeRefusal(
      doc,
      ['落在观测分层可选范围内的原始阈值'],
      `的原始阈值 ${baseline} 超出 ${minLevel}–${offThreshold} 的可选范围`,
    );
  }

  const levels: FreqLevel[] = sortedRows.map((row) => ({
    value: row.value,
    label: formatNumber(row.value),
    problem: row.problem,
    ok: row.ok,
  }));
  const rowByValue = new Map(sortedRows.map((row) => [row.value, row]));
  const csvTable = doc.type === 'csv' ? csvTableOf(doc) : null;
  const headerRange =
    locateRange(doc, headerLine.rawLine.trim()) ?? locateRange(doc, rawHeaders.join(' | '));
  const observations: FreqObservation[] = [];
  for (const level of levels) {
    const tableRow = rowByValue.get(level.value)!;
    const rowRange = locateRange(doc, tableRow.rawLine) ?? headerRange;
    for (const outcome of ['problem', 'ok'] as const) {
      const outcomeLabel = outcome === 'problem' ? '真实问题' : '非真实问题';
      const count = outcome === 'problem' ? level.problem : level.ok;
      const col = outcome === 'problem' ? problemIndex : okIndex;
      let anchorCell: FreqAnchorCell | null = null;
      let cellRange: { start: number; end: number } | null = rowRange;
      let locator =
        count > 0
          ? `《${doc.title}》第 ${tableRow.lineNo} 行（${levelColumn} ${level.label} · ${outcomeLabel} ${count} ${unit}）`
          : `逐行核对《${doc.title}》第 ${tableRow.lineNo} 行：${levelColumn} ${level.label} · ${outcomeLabel} 为 0 ${unit}`;
      let quote = count > 0 ? tableRow.rawLine : '';
      if (csvTable && tableRow.csvRow !== undefined) {
        const segment = csvCellSegment(doc, csvTable, tableRow.csvRow, col);
        if (segment) {
          const displayStart = segment.displayEnd > segment.displayStart ? segment.displayStart : segment.segmentStart;
          const displayEnd = segment.displayEnd > segment.displayStart ? segment.displayEnd : segment.segmentEnd;
          const columnName = segment.columnName || rawHeaders[col] || outcomeLabel;
          anchorCell = {
            header: false,
            csvRow: tableRow.csvRow,
            col,
            rowNumber: tableRow.csvRow + 1,
            colNumber: col + 1,
            columnName,
            value: segment.value,
          };
          cellRange = { start: displayStart, end: displayEnd };
          locator = tableLocator(tableRow.csvRow, col, columnName, false);
          quote = segment.displayText || doc.readerText.slice(displayStart, displayEnd);
        }
      }
      observations.push({
        id: `${doc.id}:${level.value}:${outcome}`,
        sourceDocId: doc.id,
        levelValue: level.value,
        levelLabel: level.label,
        levelColumn,
        outcome,
        outcomeLabel,
        count,
        unit,
        rows: [tableRow.lineNo],
        locator,
        quote,
        anchorRange: cellRange,
        anchorCell,
      });
    }
  }

  const revision = sourceRevisionOf(doc);
  const source: FreqSource = {
    docId: doc.id,
    docTitle: doc.title,
    docType: doc.type,
    revisionId: revision.revisionId,
    revisionNo: revision.revisionNo,
    kind: 'freq_table',
    levelColumn,
    unit,
    total,
    levels,
    observations,
    baseline,
    baselineSource,
  };
  return { status: 'ready', source };
}

function parseMarkdownTables(text: string): Array<{ header: TableRow; rows: TableRow[] }> {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const tables: Array<{ header: TableRow; rows: TableRow[] }> = [];
  const isPipeRow = (line: string): boolean =>
    /^\s*\|/.test(line) && line.split('|').length >= 3;
  let i = 0;
  while (i < lines.length - 1) {
    const line = lines[i];
    const next = lines[i + 1];
    const isSeparator = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(next);
    if (!isPipeRow(line) || !isSeparator) {
      i++;
      continue;
    }
    const splitPipeRow = (raw: string): string[] => {
      const trimmed = raw.trim().replace(/^\|/, '').replace(/\|$/, '');
      return trimmed.split('|').map((c) => c.trim());
    };
    const header: TableRow = {
      lineNo: i + 1,
      cells: splitPipeRow(line),
      rawLine: line,
    };
    const rows: TableRow[] = [];
    let j = i + 2;
    while (j < lines.length && isPipeRow(lines[j])) {
      rows.push({ lineNo: j + 1, cells: splitPipeRow(lines[j]), rawLine: lines[j] });
      j++;
    }
    tables.push({ header, rows });
    i = j;
  }
  return tables;
}

function tableLooksRelevant(headers: string[]): boolean {
  const joined = headers.join(' ');
  return (
    /(风险分|等级|层级|档位|分数|分值|得分|score|level)/i.test(joined) &&
    /(真实问题|非真实问题|命中|误报|漏提醒|未提醒|频数)/.test(joined)
  );
}

function proseFrequencyAttempt(text: string): boolean {
  const words = ['命中', '误报', '漏提醒', '未提醒'];
  const hits = words.filter((word) =>
    new RegExp(`${word}\\s*(?:为|是|：|:)?\\s*\\d+(?:\\.\\d+)?\\s*(?:条|人|例|次|份|个)`).test(text),
  );
  return hits.length >= 2;
}

function isGridHeaderKeyword(header: string): boolean {
  const trimmed = header.trim();
  const lower = trimmed.toLowerCase();
  return (
    trimmed === '编号' ||
    trimmed === '风险分' ||
    trimmed === '真实问题' ||
    trimmed === '规则提醒' ||
    trimmed === '批次' ||
    lower === 'id'
  );
}

function looksLikeGridCsvHeader(header: string[]): boolean {
  const hitCount = header.filter(isGridHeaderKeyword).length;
  if (hitCount < 2) return false;
  const hasGenericOutcomeHint = header.some((h) => /非真实问题/.test(h) || /[（(].+[）)]/.test(h));
  return !hasGenericOutcomeHint;
}

export function extractFreqDeduceSource(doc: Doc): FreqExtractResult {
  const text = doc.type === 'csv' ? (doc.rawText ?? doc.readerText ?? '') : (doc.readerText ?? '');
  if (!text.trim()) return { status: 'none' };

  if (doc.type === 'csv') {
    const firstLine = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n').find((l) => l.trim());
    const header = firstLine ? splitCsvLine(firstLine).map((h) => h.trim()) : [];
    if (looksLikeGridCsvHeader(header)) {
      return buildGridSource(doc, text);
    }
    const lines = text
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line, index) => ({ line, lineNo: index + 1 }))
      .filter((item) => item.line.trim().length > 0);
    if (lines.length < 2) return { status: 'none' };
    const rawHeaders = splitCsvLine(lines[0].line).map((h) => h.trim());
    if (!tableLooksRelevant(rawHeaders)) return { status: 'none' };
    const rows: TableRow[] = lines.slice(1).map((item, index) => ({
      lineNo: item.lineNo,
      cells: splitCsvLine(item.line),
      rawLine: item.line,
      csvRow: index + 1,
    }));
    return validateFrequencyTable(
      doc,
      rawHeaders,
      rows,
      { lineNo: lines[0].lineNo, cells: rawHeaders, rawLine: lines[0].line, csvRow: 0 },
    );
  }

  const tables = parseMarkdownTables(text);
  for (const table of tables) {
    const headers = table.header.cells;
    if (!tableLooksRelevant(headers)) continue;
    return validateFrequencyTable(doc, headers, table.rows, table.header);
  }
  if (proseFrequencyAttempt(text)) {
    return makeRefusal(
      doc,
      ['按风险分/等级分层的互斥观测频数表（每层含真实问题、非真实问题频数与单位）'],
      '只有汇总结论、没有可改单条件的互斥观测频数表',
    );
  }
  return { status: 'none' };
}

export function scanFreqDeduceSource(docs: Doc[], checkedDocIds: string[]): FreqDeduceScan {
  let firstRefused: FreqExtractResult | null = null;
  for (const id of checkedDocIds) {
    const doc = docs.find((d) => d.id === id);
    if (!doc) continue;
    const result = extractFreqDeduceSource(doc);
    if (result.status === 'ready') return result;
    if (result.status === 'refused' && !firstRefused) firstRefused = result;
  }
  return firstRefused ?? { status: 'none' };
}

export function getFreqLimits(source: FreqSource): FreqLimits {
  const values = source.levels.map((l) => l.value).sort((a, b) => a - b);
  const min = values[0] ?? 0;
  const maxLevel = values[values.length - 1] ?? 0;
  const step = computeStep(values);
  const offThreshold = Number((maxLevel + step).toFixed(6));
  return { min, max: offThreshold, step, offThreshold, countUnit: source.unit };
}

export function computeFreqMetrics(source: FreqSource, threshold: number): FreqMetrics {
  let hit = 0;
  let fp = 0;
  let missed = 0;
  let trueNeg = 0;
  for (const level of source.levels) {
    if (level.value >= threshold) {
      hit += level.problem;
      fp += level.ok;
    } else {
      missed += level.problem;
      trueNeg += level.ok;
    }
  }
  const alertTotal = hit + fp;
  const problemTotal = hit + missed;
  const unreminded = missed + trueNeg;
  const total = hit + fp + unreminded;
  const precisionText = formatExactPercent(hit, alertTotal) ?? '条件未定义';
  const recallText = formatExactPercent(hit, problemTotal) ?? '条件未定义';
  const allocation = allocateHundredCells(hit, fp, unreminded);
  return {
    threshold,
    total,
    unit: source.unit,
    hit,
    fp,
    missed,
    trueNeg,
    unreminded,
    alertTotal,
    problemTotal,
    precisionNum: hit,
    precisionDen: alertTotal,
    recallNum: hit,
    recallDen: problemTotal,
    precision: alertTotal === 0 ? null : hit / alertTotal,
    recall: problemTotal === 0 ? null : hit / problemTotal,
    precisionText,
    recallText,
    cellCounts: {
      hit: allocation.hit,
      fp: allocation.fp,
      unreminded: allocation.unreminded,
    },
    cellCategories: allocation.categories,
    apportioned: total !== FREQ_DEDUCE_TOTAL_CELLS,
  };
}

function ratioFormula(
  label: string,
  numeratorLabel: string,
  numerator: number,
  denominatorLabel: string,
  denominator: number,
  unit: string,
): string {
  if (denominator === 0) {
    return `${label} = ${numeratorLabel} ${numerator} ${unit} ÷ ${denominatorLabel} 0 ${unit}（分母为 0，条件未定义）`;
  }
  return `${label} = ${numeratorLabel} ${numerator} ${unit} ÷ ${denominatorLabel} ${denominator} ${unit} = ${formatExactPercent(numerator, denominator)}`;
}

function sameValueDifferentDenominatorNotes(
  active: FreqMetrics,
  original: FreqMetrics,
  isHypothesis: boolean,
): string[] {
  const notes: string[] = [];
  if (
    active.precision !== null &&
    active.recall !== null &&
    active.precisionText === active.recallText &&
    active.precisionDen !== active.recallDen
  ) {
    notes.push(
      `命中率与召回率显示值同为 ${active.precisionText}，但分母不同：命中率分母为提醒总数 ${active.precisionDen}，召回率分母为真实问题总数 ${active.recallDen}，数值相同不等于口径相同。`,
    );
  }
  if (isHypothesis) {
    if (
      active.precision !== null &&
      original.precision !== null &&
      active.precisionText === original.precisionText &&
      active.precisionDen !== original.precisionDen
    ) {
      notes.push(
        `命中率推演值与原始值同为 ${active.precisionText}，但分母不同：原始 ${original.precisionNum} ÷ ${original.precisionDen}，推演 ${active.precisionNum} ÷ ${active.precisionDen}。`,
      );
    }
    if (
      active.recall !== null &&
      original.recall !== null &&
      active.recallText === original.recallText &&
      active.recallDen !== original.recallDen
    ) {
      notes.push(
        `召回率推演值与原始值同为 ${active.recallText}，但分母不同：原始 ${original.recallNum} ÷ ${original.recallDen}，推演 ${active.recallNum} ÷ ${active.recallDen}。`,
      );
    }
  }
  return notes;
}

function buildNarration(
  stateLabel: string,
  conditionText: string,
  metrics: FreqMetrics,
  apportioned: boolean,
): string {
  const unit = metrics.unit;
  const precisionPart =
    metrics.precisionDen === 0
      ? `条件未定义（命中 ${metrics.hit} ${unit} ÷ 提醒总数 0 ${unit}，分母为 0）`
      : `${metrics.precisionText}（命中 ${metrics.hit} ${unit} ÷ 提醒总数 ${metrics.alertTotal} ${unit}）`;
  const recallPart =
    metrics.recallDen === 0
      ? `条件未定义（命中 ${metrics.hit} ${unit} ÷ 真实问题总数 0 ${unit}，分母为 0）`
      : `${metrics.recallText}（命中 ${metrics.hit} ${unit} ÷ 真实问题总数 ${metrics.problemTotal} ${unit}）`;
  const apportionNote = apportioned
    ? `（由 ${metrics.total} ${unit}互斥观测按最大余数法折算，每格代表 1%）`
    : '';
  return `${stateLabel}（${conditionText}）：总观测 ${metrics.total} ${unit}；命中 ${metrics.hit} ${unit}，误报 ${metrics.fp} ${unit}，未提醒 ${metrics.unreminded} ${unit}（其中漏提醒 ${metrics.missed} ${unit}）；命中率：${precisionPart}，召回率：${recallPart}；百格 ${metrics.cellCounts.hit} 格命中、${metrics.cellCounts.fp} 格误报、${metrics.cellCounts.unreminded} 格未提醒，合计 ${FREQ_DEDUCE_TOTAL_CELLS} 格${apportionNote}。`;
}

export function buildFreqDeduceView(source: FreqSource, threshold: number): FreqDeduceView {
  const limits = getFreqLimits(source);
  const safeThreshold = Math.min(Math.max(threshold, limits.min), limits.max);
  const baseline = source.baseline;
  const isHypothesis = !sameNumber(safeThreshold, baseline);
  const original = computeFreqMetrics(source, baseline);
  const active = computeFreqMetrics(source, safeThreshold);
  const conditionText = conditionTextFor(source, safeThreshold);
  const stateLabel = isHypothesis ? '假设推演' : '原始记录';
  const formulas = [
    ratioFormula('命中率', '命中', active.hit, '提醒总数', active.alertTotal, active.unit),
    ratioFormula('召回率', '命中', active.hit, '真实问题总数', active.problemTotal, active.unit),
    `百格核算 = 命中 ${active.cellCounts.hit} 格 + 误报 ${active.cellCounts.fp} 格 + 未提醒 ${active.cellCounts.unreminded} 格 = ${FREQ_DEDUCE_TOTAL_CELLS} 格${
      active.apportioned
        ? `（由 ${active.total} ${active.unit}互斥观测按最大余数法折算）`
        : ''
    }`,
  ];
  const premises = [
    `所选原文《${source.docTitle}》的 ${source.total} ${source.unit}互斥观测频数不变（${source.levels.length} 个${source.levelColumn}分层 × 真实问题/非真实问题）`,
    `每个频数的单位（${source.unit}）与原文出处不变，原文与原始记录不回写`,
    `只改动“提醒阈值”这一个条件；推演值单独存放，可一键复原`,
  ];
  const manifest: FreqManifest = {
    parameterLabel: `提醒阈值（${source.levelColumn} ≥ 阈值才提醒）`,
    levelColumn: source.levelColumn,
    currentValue: safeThreshold,
    currentValueText: conditionText,
    min: limits.min,
    max: limits.max,
    step: limits.step,
    offThreshold: limits.offThreshold,
    countUnit: source.unit,
    premises,
    baselineSource: source.baselineSource,
    roundingRule: FREQ_DEDUCE_ROUNDING_RULE,
    calculatorVersion: FREQ_DEDUCE_CALC_VERSION,
  };
  return {
    source,
    threshold: safeThreshold,
    baseline,
    isHypothesis,
    conditionText,
    original,
    active,
    limits,
    manifest,
    formulas,
    narration: buildNarration(stateLabel, conditionText, active, active.apportioned),
    sameValueNotes: sameValueDifferentDenominatorNotes(active, original, isHypothesis),
    grid: {
      totalCells: FREQ_DEDUCE_TOTAL_CELLS,
      counts: active.cellCounts,
      categories: active.cellCategories,
      apportioned: active.apportioned,
    },
  };
}

export function snapshotFromFreqMetrics(
  source: FreqSource,
  metrics: FreqMetrics,
  capturedAt: number,
): FreqDeduceSnapshot {
  return {
    sourceDocId: source.docId,
    sourceDocTitle: source.docTitle,
    sourceRevisionId: source.revisionId,
    calculatorVersion: FREQ_DEDUCE_CALC_VERSION,
    levelColumn: source.levelColumn,
    unit: source.unit,
    total: metrics.total,
    threshold: metrics.threshold,
    hit: metrics.hit,
    fp: metrics.fp,
    missed: metrics.missed,
    trueNeg: metrics.trueNeg,
    unreminded: metrics.unreminded,
    alertTotal: metrics.alertTotal,
    problemTotal: metrics.problemTotal,
    precision: metrics.precisionText,
    recall: metrics.recallText,
    capturedAt,
  };
}

function sameSnapshotValues(a: FreqDeduceSnapshot, b: FreqDeduceSnapshot): boolean {
  return (
    a.sourceDocId === b.sourceDocId &&
    a.sourceRevisionId === b.sourceRevisionId &&
    a.calculatorVersion === b.calculatorVersion &&
    a.levelColumn === b.levelColumn &&
    a.unit === b.unit &&
    a.total === b.total &&
    a.threshold === b.threshold &&
    a.hit === b.hit &&
    a.fp === b.fp &&
    a.missed === b.missed &&
    a.trueNeg === b.trueNeg &&
    a.unreminded === b.unreminded &&
    a.alertTotal === b.alertTotal &&
    a.problemTotal === b.problemTotal &&
    a.precision === b.precision &&
    a.recall === b.recall
  );
}

// 推演值与原始值分开存放；不改写原文、不改写旧 grid100 统计
export function writeFreqDeductionState(
  prevDerived: WorkspaceState['derived'] | undefined,
  source: FreqSource,
  originalMetrics: FreqMetrics,
  hypothesisMetrics: FreqMetrics | null,
  now: number,
): WorkspaceState['derived'] {
  const base: WorkspaceState['derived'] = prevDerived && typeof prevDerived === 'object' ? prevDerived : {};
  const nextOriginal = snapshotFromFreqMetrics(source, originalMetrics, now);
  const prevPersisted = base.freqDeduce;
  // 原文、修订、计算器版本与原始值一致时，原始记录保持首次冻结的时间戳与内容
  const original =
    prevPersisted &&
    prevPersisted.sourceDocId === source.docId &&
    prevPersisted.sourceRevisionId === source.revisionId &&
    prevPersisted.calculatorVersion === FREQ_DEDUCE_CALC_VERSION &&
    prevPersisted.original &&
    sameSnapshotValues(prevPersisted.original, nextOriginal)
      ? prevPersisted.original
      : nextOriginal;
  const persisted: FreqDeducePersisted = {
    sourceDocId: source.docId,
    sourceRevisionId: source.revisionId,
    calculatorVersion: FREQ_DEDUCE_CALC_VERSION,
    original,
    hypothesis: hypothesisMetrics ? snapshotFromFreqMetrics(source, hypothesisMetrics, now) : null,
    updatedAt: now,
  };
  return { ...base, freqDeduce: persisted };
}

export function resetFreqDeductionState(
  prevDerived: WorkspaceState['derived'] | undefined,
  source: FreqSource,
  originalMetrics: FreqMetrics,
  now: number,
): WorkspaceState['derived'] {
  return writeFreqDeductionState(prevDerived, source, originalMetrics, null, now);
}

export function resolveFreqThreshold(
  derived: WorkspaceState['derived'] | undefined,
  source: FreqSource,
): number {
  const persisted = derived?.freqDeduce;
  if (!persisted) return source.baseline;
  if (persisted.sourceDocId !== source.docId) return source.baseline;
  if (persisted.sourceRevisionId !== source.revisionId) return source.baseline;
  if (persisted.calculatorVersion !== FREQ_DEDUCE_CALC_VERSION) return source.baseline;
  const hypothesis = persisted.hypothesis;
  if (!hypothesis) return source.baseline;
  if (sameNumber(hypothesis.threshold, source.baseline)) return source.baseline;
  const limits = getFreqLimits(source);
  if (
    !Number.isFinite(hypothesis.threshold) ||
    hypothesis.threshold < limits.min ||
    hypothesis.threshold > limits.max
  ) {
    return source.baseline;
  }
  return hypothesis.threshold;
}

// —— R4-1 修复：每一问在提问瞬间冻结来源与独立阈值，旧记录缺快照时明示缺口 ——

export interface QaFreqDeduceReady {
  status: 'ready';
  source: FreqSource;
  threshold: number;
  calculatorVersion: string;
  capturedAt: number;
  updatedAt?: number;
}

export interface QaFreqDeduceRefused {
  status: 'refused';
  docId: string;
  docTitle: string;
  docType?: Doc['type'];
  revisionId: string;
  revisionNo?: number;
  missing: string[];
  message: string;
  calculatorVersion: string;
  capturedAt: number;
}

export interface QaFreqDeduceNone {
  status: 'none';
  capturedAt: number;
}

export type QaFreqDeduceState = QaFreqDeduceReady | QaFreqDeduceRefused | QaFreqDeduceNone;

export type QaFreqDeduceResolution =
  | {
      status: 'ready';
      source: FreqSource;
      threshold: number;
      view: FreqDeduceView;
      frozen: QaFreqDeduceReady;
    }
  | { status: 'refused'; refused: QaFreqDeduceRefused }
  | { status: 'gap'; reason: 'legacy' | 'none' | 'unreadable'; message: string };

const FREQ_GAP_LEGACY =
  '此问保存于分问快照之前，无法可靠还原提问时的频数来源、单位与阈值；未改用当前勾选资料或同名新文件，原文与旧记录均未改动。';
const FREQ_GAP_NONE =
  '提问时勾选的资料里没有可按互斥观测频数推演的原文表；未改用当前勾选资料或同名新文件。';
const FREQ_GAP_UNREADABLE =
  '此问冻结的频数快照版本或数据与当前计算器不一致，无法可靠还原；未重算、未替换来源，也未改用当前勾选资料或同名新文件。';

export function freezeFreqDeduceScan(
  scan: FreqDeduceScan,
  docs: Doc[],
  now: number,
): QaFreqDeduceState {
  if (scan.status === 'ready') {
    return {
      status: 'ready',
      source: scan.source,
      threshold: scan.source.baseline,
      calculatorVersion: FREQ_DEDUCE_CALC_VERSION,
      capturedAt: now,
    };
  }
  if (scan.status === 'refused') {
    const doc = docs.find((item) => item.id === scan.docId);
    const revision = doc ? sourceRevisionOf(doc) : null;
    return {
      status: 'refused',
      docId: scan.docId,
      docTitle: scan.docTitle,
      ...(doc ? { docType: doc.type } : {}),
      revisionId: revision?.revisionId ?? 'rev-unavailable',
      ...(revision ? { revisionNo: revision.revisionNo } : {}),
      missing: [...scan.missing],
      message: scan.message,
      calculatorVersion: FREQ_DEDUCE_CALC_VERSION,
      capturedAt: now,
    };
  }
  return { status: 'none', capturedAt: now };
}

export function captureFreqDeduceForQuestion(
  docs: Doc[],
  checkedDocIds: string[],
  now: number,
): QaFreqDeduceState {
  return freezeFreqDeduceScan(scanFreqDeduceSource(docs, checkedDocIds), docs, now);
}

export function resolveQuestionFreqDeduce(
  freq: QaFreqDeduceState | undefined,
): QaFreqDeduceResolution {
  if (!freq) return { status: 'gap', reason: 'legacy', message: FREQ_GAP_LEGACY };
  if (freq.status === 'none') {
    return { status: 'gap', reason: 'none', message: FREQ_GAP_NONE };
  }
  if (freq.status === 'refused') {
    return { status: 'refused', refused: freq };
  }
  if (freq.calculatorVersion !== FREQ_DEDUCE_CALC_VERSION) {
    return { status: 'gap', reason: 'unreadable', message: FREQ_GAP_UNREADABLE };
  }
  const source = freq.source;
  if (
    !source ||
    typeof source.docId !== 'string' ||
    typeof source.docTitle !== 'string' ||
    typeof source.revisionId !== 'string' ||
    !Array.isArray(source.levels) ||
    source.levels.length === 0 ||
    !Array.isArray(source.observations) ||
    source.observations.length === 0 ||
    !Number.isSafeInteger(source.total) ||
    source.total <= 0
  ) {
    return { status: 'gap', reason: 'unreadable', message: FREQ_GAP_UNREADABLE };
  }
  const levelSum = source.levels.reduce((sum, level) => sum + level.problem + level.ok, 0);
  const obsSum = source.observations.reduce((sum, obs) => sum + obs.count, 0);
  if (levelSum !== source.total || obsSum !== source.total) {
    return { status: 'gap', reason: 'unreadable', message: FREQ_GAP_UNREADABLE };
  }
  const limits = getFreqLimits(source);
  if (
    !Number.isFinite(source.baseline) ||
    source.baseline < limits.min ||
    source.baseline > limits.max ||
    !Number.isFinite(freq.threshold) ||
    freq.threshold < limits.min ||
    freq.threshold > limits.max
  ) {
    return { status: 'gap', reason: 'unreadable', message: FREQ_GAP_UNREADABLE };
  }
  const view = buildFreqDeduceView(source, freq.threshold);
  return {
    status: 'ready',
    source,
    threshold: view.threshold,
    view,
    frozen: freq,
  };
}

export function updateQuestionFreqDeduce(
  prev: QaFreqDeduceState | undefined,
  nextThreshold: number,
  now: number,
): QaFreqDeduceState | undefined {
  if (!prev || prev.status !== 'ready') return prev;
  if (prev.calculatorVersion !== FREQ_DEDUCE_CALC_VERSION) return prev;
  if (!Number.isFinite(nextThreshold)) return prev;
  const limits = getFreqLimits(prev.source);
  const clamped = Math.min(Math.max(nextThreshold, limits.min), limits.max);
  const next = sameNumber(clamped, prev.source.baseline) ? prev.source.baseline : clamped;
  if (sameNumber(next, prev.threshold)) return prev;
  return { ...prev, threshold: next, updatedAt: now };
}

export function resetQuestionFreqDeduce(
  prev: QaFreqDeduceState | undefined,
  now: number,
): QaFreqDeduceState | undefined {
  if (!prev || prev.status !== 'ready') return prev;
  if (prev.calculatorVersion !== FREQ_DEDUCE_CALC_VERSION) return prev;
  if (sameNumber(prev.threshold, prev.source.baseline)) return prev;
  return { ...prev, threshold: prev.source.baseline, updatedAt: now };
}

export function updateQaTurnFreqDeduce(
  turns: QaTurn[],
  turnId: string,
  nextThreshold: number,
  now: number,
): QaTurn[] {
  let changed = false;
  const next = turns.map((turn) => {
    if (turn.id !== turnId || !turn.freqDeduce) return turn;
    const updated = updateQuestionFreqDeduce(turn.freqDeduce, nextThreshold, now);
    if (!updated || updated === turn.freqDeduce) return turn;
    changed = true;
    return { ...turn, freqDeduce: updated };
  });
  return changed ? next : turns;
}

export function resetQaTurnFreqDeduce(turns: QaTurn[], turnId: string, now: number): QaTurn[] {
  let changed = false;
  const next = turns.map((turn) => {
    if (turn.id !== turnId || !turn.freqDeduce) return turn;
    const updated = resetQuestionFreqDeduce(turn.freqDeduce, now);
    if (!updated || updated === turn.freqDeduce) return turn;
    changed = true;
    return { ...turn, freqDeduce: updated };
  });
  return changed ? next : turns;
}

export type FreqTraceTarget =
  | {
      status: 'live';
      doc: Doc;
      revisionId: string;
      revisionNo?: number;
      docTitle: string;
    }
  | {
      status: 'gone';
      revisionId: string;
      revisionNo?: number;
      docTitle: string;
      reason: 'missing' | 'revision_changed';
      message: string;
    };

// 追溯只认提问时冻结的 docId + revisionId，绝不按标题匹配同名新文件或当前勾选资料
export function resolveFreqTraceTarget(source: FreqSource, docs: Doc[]): FreqTraceTarget {
  const doc = docs.find((item) => item.id === source.docId);
  const version = `v${source.revisionNo ?? 1}`;
  if (!doc) {
    return {
      status: 'gone',
      revisionId: source.revisionId,
      revisionNo: source.revisionNo,
      docTitle: source.docTitle,
      reason: 'missing',
      message: `原问来源《${source.docTitle}》${version} 已不在当前资料列表，仅保留提问时快照（频数、单位与阈值不变），未跳转到当前勾选资料或同名新文件。`,
    };
  }
  if (!revisionMatchesKnown(doc, source.revisionId, source.revisionNo)) {
    return {
      status: 'gone',
      revisionId: source.revisionId,
      revisionNo: source.revisionNo,
      docTitle: source.docTitle,
      reason: 'revision_changed',
      message: `原问来源《${source.docTitle}》${version} 已修订，百格仍按提问时快照显示，未跳转到新版或同名新文件。`,
    };
  }
  return {
    status: 'live',
    doc,
    revisionId: source.revisionId,
    revisionNo: source.revisionNo,
    docTitle: source.docTitle,
  };
}

export interface FreqDeductionCapture {
  isHypothesis: boolean;
  conditionText: string;
  originalText: string;
  hypothesisText: string;
  calculatorVersion: string;
  originalSnapshot: FreqDeduceSnapshot;
  hypothesisSnapshot: FreqDeduceSnapshot | null;
  sourceDocId: string;
  sourceDocTitle: string;
  sourceRevisionId: string;
  sourceRevisionNo?: number;
  sourceDocType?: Doc['type'];
  sourceRef: NoteSourceRef;
  now: number;
}

// 保存笔记/摘录时只从本问冻结快照生成，不读取当前勾选资料或当前 docs 版本
export function captureFreqDeduction(
  freq: QaFreqDeduceState | undefined,
  notebookId: string,
  now: number,
): FreqDeductionCapture | null {
  const resolved = resolveQuestionFreqDeduce(freq);
  if (resolved.status !== 'ready') return null;
  const { source, view, frozen } = resolved;
  const baselineCondition = describeFreqCondition(source, source.baseline);
  const metricLine = (metrics: FreqMetrics, condition: string) =>
    `${condition}：命中率 ${metrics.precisionText} · 召回率 ${metrics.recallText} · 命中 ${metrics.hit} ${metrics.unit} · 误报 ${metrics.fp} ${metrics.unit} · 漏提醒 ${metrics.missed} ${metrics.unit} · 未提醒 ${metrics.unreminded} ${metrics.unit}`;
  const originalText = metricLine(view.original, `原记录基准（${baselineCondition}）`);
  const hypothesisText = metricLine(
    view.active,
    view.isHypothesis ? `${view.conditionText} 条件下` : `当前记录（${baselineCondition}）`,
  );
  const sourceRef: NoteSourceRef = {
    notebookId,
    sourceId: source.docId,
    docTitle: source.docTitle,
    docType: source.docType,
    revisionId: source.revisionId,
    revisionNo: source.revisionNo ?? 1,
    locator: '频数推演来源',
    quote: `${source.docTitle} · 频数推演原始记录`,
    snapshotText: `${originalText}\n${hypothesisText}`.slice(0, 600),
    capturedAt: now,
  };
  return {
    isHypothesis: view.isHypothesis,
    conditionText: view.isHypothesis ? view.conditionText : baselineCondition,
    originalText,
    hypothesisText,
    calculatorVersion: FREQ_DEDUCE_CALC_VERSION,
    originalSnapshot: snapshotFromFreqMetrics(source, view.original, now),
    hypothesisSnapshot: view.isHypothesis
      ? snapshotFromFreqMetrics(source, view.active, now)
      : null,
    sourceDocId: source.docId,
    sourceDocTitle: source.docTitle,
    sourceRevisionId: source.revisionId,
    ...(source.revisionNo !== undefined ? { sourceRevisionNo: source.revisionNo } : {}),
    sourceDocType: source.docType,
    sourceRef,
    now,
  };
}
