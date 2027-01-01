// 受控可信计算器：所有数值推演都在这里做确定性计算，不执行任何模型输出脚本
import type { GridCellCategory, GridMetrics, GridRecord } from './types';

export interface ParsedCsv {
  headers: string[];
  rows: string[][];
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

export function parseCsv(text: string): ParsedCsv {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = clean.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { headers: [], rows: [] };
  const headers = splitCsvLine(lines[0]);
  const rows = lines.slice(1).map(splitCsvLine);
  return { headers, rows };
}

// 识别“百格推演”数据集：需要 编号 / 风险分 / 真实问题 / 规则提醒 四列
export function parseGridDataset(csvText: string): GridRecord[] | null {
  const { headers, rows } = parseCsv(csvText);
  const idxId = headers.findIndex((h) => h === '编号' || h === 'id');
  const idxScore = headers.findIndex((h) => h === '风险分');
  const idxProblem = headers.findIndex((h) => h === '真实问题');
  const idxAlert = headers.findIndex((h) => h === '规则提醒');
  const idxBatch = headers.findIndex((h) => h === '批次');
  if (idxId < 0 || idxScore < 0 || idxProblem < 0 || idxAlert < 0) return null;
  const records: GridRecord[] = [];
  for (const row of rows) {
    const score = Number(row[idxScore]);
    if (!Number.isFinite(score)) continue;
    const isProblem = /^(是|yes|true|1)$/i.test(row[idxProblem] ?? '');
    const originalAlert = /^(是|yes|true|1)$/i.test(row[idxAlert] ?? '');
    records.push({
      id: row[idxId] ?? String(records.length + 1),
      batch: idxBatch >= 0 ? (row[idxBatch] ?? '') : '',
      score,
      isProblem,
      originalAlert,
    });
  }
  if (records.length === 0) return null;
  return records;
}

// threshold 为 null 表示读取原始“规则提醒”列；否则为“风险分 ≥ threshold 才提醒”
export function computeGridMetrics(records: GridRecord[], threshold: number | null): GridMetrics {
  const categories: GridCellCategory[] = [];
  let alertCount = 0;
  let hitCount = 0;
  let fpCount = 0;
  let unremindedCount = 0;
  let missedCount = 0;
  let problemCount = 0;
  for (const r of records) {
    if (r.isProblem) problemCount++;
    const alerted = threshold === null ? r.originalAlert : threshold <= 5 ? r.score >= threshold : false;
    if (alerted) {
      alertCount++;
      if (r.isProblem) {
        hitCount++;
        categories.push('hit');
      } else {
        fpCount++;
        categories.push('fp');
      }
    } else {
      unremindedCount++;
      if (r.isProblem) missedCount++;
      categories.push('unreminded');
    }
  }
  return {
    alertCount,
    hitCount,
    fpCount,
    unremindedCount,
    missedCount,
    problemCount,
    precision: alertCount === 0 ? null : hitCount / alertCount,
    recall: problemCount === 0 ? null : hitCount / problemCount,
    categories,
  };
}

export function formatRatio(value: number | null): string {
  if (value === null) return '条件未定义';
  return `${(value * 100).toFixed(1)}%`;
}

// 复算校验：阈值等于基线时，应与原始“规则提醒”列完全一致
export function baselineThresholdOf(records: GridRecord[]): number | null {
  for (let t = 1; t <= 5; t++) {
    const ok = records.every((r) => (r.score >= t) === r.originalAlert);
    if (ok) return t;
  }
  return null;
}
