// 首答可信：只识别单一门槛变化，数值范围与步长交回既有受控计算器校验
import { getFreqLimits, type FreqSource } from './freqDeduce.ts';

export interface ThresholdChange {
  from: number;
  to: number;
  fromIsBaseline: boolean;
}

const CHANGE_VERB =
  '(?:调到|改到|提高到|降到|变成|改为|调成|提到|降低到|降至|降为|变为|调至|改至|提至|减到)';
const FROM_TO_RE = new RegExp(
  `从\\s*(-?\\d+(?:\\.\\d+)?)\\s*${CHANGE_VERB}\\s*(-?\\d+(?:\\.\\d+)?)`,
  'g',
);
const TO_RE = new RegExp(`${CHANGE_VERB}\\s*(-?\\d+(?:\\.\\d+)?)`, 'g');
const NEGATION_RE =
  /不要|不调|别调|别改|别变|别动|别把|别将|别设|不用调|无需调|不必调|勿调|不提高|不降低|不降|不升|不改|不变成|不设|不调整|没必要/;
const QUALIFIER_RE =
  /[甲乙丙丁戊己庚辛壬癸]\s*批|上一批|下一批|这一批|明年|去年|后年|次年|今年|上一年|下一年|上个月|下个月|本月|这个月|上季度|下季度|本季度|季度|分地区|按地区|地区|区域|分省|按省/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function withinLimits(value: number, source: FreqSource): boolean {
  if (!Number.isFinite(value)) return false;
  const limits = getFreqLimits(source);
  if (!Number.isFinite(limits.min) || !Number.isFinite(limits.max) || !Number.isFinite(limits.step)) {
    return false;
  }
  if (limits.step <= 0) return false;
  if (value < limits.min - 1e-9 || value > limits.max + 1e-9) return false;
  const steps = (value - limits.min) / limits.step;
  return Math.abs(steps - Math.round(steps)) <= 1e-6;
}

// 只识别“从 A 调到 B”或“调到 B”；歧义、否定、限定条件与步长外数值一律不出卡
export function parseThresholdChange(
  question: string,
  source: FreqSource,
): ThresholdChange | null {
  const text = (question ?? '').trim();
  if (!text || !source) return null;
  const mentionsThreshold =
    /阈值|门槛/.test(text) ||
    (typeof source.levelColumn === 'string' &&
      source.levelColumn.trim().length > 0 &&
      new RegExp(escapeRegExp(source.levelColumn.trim())).test(text));
  if (!mentionsThreshold) return null;

  if (!/\d/.test(text)) return null;
  if (NEGATION_RE.test(text)) return null;
  if (QUALIFIER_RE.test(text)) return null;
  if (/从\s*-?\d+(?:\.\d+)?\s*(?:和|与|或|、|以及)\s*-?\d+/.test(text)) return null;

  const fromToMatches = [...text.matchAll(FROM_TO_RE)];
  if (fromToMatches.length > 1) return null;

  const toMatches = [...text.matchAll(TO_RE)];
  if (toMatches.length === 0) return null;
  if (toMatches.length > 1) return null;

  for (const match of toMatches) {
    const end = (match.index ?? 0) + match[0].length;
    const rest = text.slice(end);
    if (/^\s*(?:和|与|或|、|以及|及|再|再到|然后|或者)\s*-?\d/.test(rest)) return null;
  }

  let from: number;
  let to: number;
  if (fromToMatches.length === 1) {
    from = Number(fromToMatches[0][1]);
    to = Number(fromToMatches[0][2]);
  } else {
    from = source.baseline;
    to = Number(toMatches[0][1]);
  }
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  if (Math.abs(from - to) < 1e-9) return null;
  if (!withinLimits(from, source) || !withinLimits(to, source)) return null;
  return {
    from,
    to,
    fromIsBaseline: Math.abs(from - source.baseline) < 1e-9,
  };
}
