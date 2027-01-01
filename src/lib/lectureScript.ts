// R6-1 双人稿规则串讲：有原文依据的甲乙 3–5 分钟讲稿、四类段落、可校对读法与诚实标识
// 全部为确定性本地规则（非 AI），不联网、不调用外部工具、不伪造双人音轨
import { mathSpans, protectMath } from './mathText.ts';
import { uid } from './provenance.ts';
import { createSourceAnchor, quoteLocator, sourceRevisionOf } from './sourceAnchor.ts';
import { extractTermsLoose } from './terms.ts';
import type {
  Chunk,
  Citation,
  Doc,
  LectureArtifact,
  LectureLine,
  LectureSegmentKind,
  LectureSettings,
  SourceAnchorRef,
} from './types.ts';

export const LECTURE_RULE_LABEL = '规则串讲（原文摘录编排，非 AI）';
export const LECTURE_SPEECH_LABEL = '本地合成语音逐句朗读（浏览器单音轨，非双人音轨）';
export const LECTURE_TARGET_MIN_SEC = 180;
export const LECTURE_TARGET_MAX_SEC = 300;
export const LECTURE_DEFAULT_TARGET_SEC = 240;
export const LECTURE_DEFAULT_RATE = 1;
export const LECTURE_MIN_RATE = 0.75;
export const LECTURE_MAX_RATE = 1.5;
export const LECTURE_RATE_OPTIONS = [0.8, 1.0, 1.2, 1.5];
export const LECTURE_TARGET_OPTIONS = [180, 240, 300];
export const LECTURE_CHARS_PER_SEC = 4.2;
export const LECTURE_LINE_PAUSE_SEC = 0.35;
export const LECTURE_TOLERANCE_SEC = 12;

export const LECTURE_SEGMENT_ORDER: LectureSegmentKind[] = ['brief', 'deep', 'discuss', 'rebut'];
export const LECTURE_SEGMENT_LABELS: Record<LectureSegmentKind, string> = {
  brief: '简听',
  deep: '深讲',
  discuss: '讨论',
  rebut: '反驳',
};

export interface LectureBuildOptions {
  targetDurationSec?: number;
  rate?: number;
  emphasis?: boolean;
  serviceConnected?: boolean;
  notebookId?: string;
}

export interface ReadableTextOptions {
  terms?: string[];
  termReadings?: Record<string, string>;
}

export interface EmphasisPart {
  text: string;
  emphasized: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function normalizeLectureSettings(
  options?: Partial<LectureSettings> & Partial<LectureBuildOptions>,
): LectureSettings {
  const rawTarget = Number(options?.targetDurationSec);
  const targetDurationSec = Number.isFinite(rawTarget)
    ? clamp(Math.round(rawTarget), LECTURE_TARGET_MIN_SEC, LECTURE_TARGET_MAX_SEC)
    : LECTURE_DEFAULT_TARGET_SEC;
  const rawRate = Number(options?.rate);
  const rate = Number.isFinite(rawRate)
    ? Math.round(clamp(rawRate, LECTURE_MIN_RATE, LECTURE_MAX_RATE) * 100) / 100
    : LECTURE_DEFAULT_RATE;
  return {
    targetDurationSec,
    rate,
    emphasis: options?.emphasis !== false,
    serviceConnected: options?.serviceConnected === true,
  };
}

export function lectureSegmentLabel(kind?: LectureSegmentKind): string {
  if (!kind) return '原文串讲';
  return LECTURE_SEGMENT_LABELS[kind] ?? '原文串讲';
}

function ruleHonestLabel(settings: LectureSettings): string {
  const prefix = settings.serviceConnected ? '' : '未连接生成服务 · ';
  return `${prefix}${LECTURE_RULE_LABEL} · ${LECTURE_SPEECH_LABEL}`;
}

// 诚实标识：规则串讲绝不冒充真生成或双人音轨；旧稿无新字段时按原文串讲如实标注
export function lectureHonestLabel(
  lecture: Pick<LectureArtifact, 'provenance' | 'honestLabel' | 'settings' | 'engine'> & {
    model?: string;
  },
): string {
  if (typeof lecture.honestLabel === 'string' && lecture.honestLabel.trim().length > 0) {
    return lecture.honestLabel;
  }
  if (lecture.provenance === 'live_ai') {
    return `AI 生成讲稿${lecture.model ? ` · ${lecture.model}` : ''} · ${LECTURE_SPEECH_LABEL}`;
  }
  const prefix = lecture.settings?.serviceConnected === false ? '未连接生成服务 · ' : '';
  return `${prefix}${LECTURE_RULE_LABEL} · ${LECTURE_SPEECH_LABEL}`;
}

// ============ 读法转写：百分号、除号、负号、小数、希腊字母、单位与术语 ============

const CN_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
const CN_UNITS = ['', '十', '百', '千'];
const CN_BIG_UNITS = ['', '万', '亿', '万亿'];

function integerToChinese(digits: string): string {
  const cleaned = digits.replace(/^0+(?=\d)/, '');
  if (!cleaned || /^0+$/.test(cleaned)) return '零';
  const groups: string[] = [];
  let rest = cleaned;
  while (rest.length > 0) {
    groups.unshift(rest.slice(-4));
    rest = rest.slice(0, -4);
  }
  let result = '';
  let zeroBetween = false;
  groups.forEach((group, gi) => {
    const value = Number(group);
    if (value === 0) {
      if (result) zeroBetween = true;
      return;
    }
    let g = '';
    let zeroPending = false;
    for (let i = 0; i < group.length; i += 1) {
      const digit = Number(group[i]);
      const unitIndex = group.length - 1 - i;
      if (digit === 0) {
        if (g) zeroPending = true;
        continue;
      }
      if (zeroPending) {
        g += '零';
        zeroPending = false;
      }
      g += CN_DIGITS[digit] + CN_UNITS[unitIndex];
    }
    if (gi === 0 && g.startsWith('一十')) g = g.slice(1);
    if (zeroBetween || (result && value < 1000)) {
      if (!result.endsWith('零')) result += '零';
    }
    zeroBetween = false;
    result += g + (CN_BIG_UNITS[groups.length - 1 - gi] ?? '');
  });
  return result || '零';
}

function numberToChinese(raw: string): string {
  const text = raw.trim();
  if (!text) return '';
  const [intPartRaw, decPart] = text.split('.');
  const intPart = integerToChinese(intPartRaw ?? '0');
  if (decPart && decPart.length > 0) {
    return `${intPart}点${[...decPart].map((d) => CN_DIGITS[Number(d)] ?? d).join('')}`;
  }
  return intPart;
}

const GREEK_READINGS: Record<string, string> = {
  Α: '阿尔法',
  α: '阿尔法',
  Β: '贝塔',
  β: '贝塔',
  Γ: '伽马',
  γ: '伽马',
  Δ: '德尔塔',
  δ: '德尔塔',
  Ε: '艾普西隆',
  ε: '艾普西隆',
  Ζ: '泽塔',
  ζ: '泽塔',
  Η: '伊塔',
  η: '伊塔',
  Θ: '西塔',
  θ: '西塔',
  Ι: '约塔',
  ι: '约塔',
  Κ: '卡帕',
  κ: '卡帕',
  Λ: '拉姆达',
  λ: '拉姆达',
  Μ: '缪',
  μ: '缪',
  Ν: '纽',
  ν: '纽',
  Ξ: '克西',
  ξ: '克西',
  Ο: '奥米克戎',
  ο: '奥米克戎',
  Π: '派',
  π: '派',
  Ρ: '柔',
  ρ: '柔',
  Σ: '西格玛',
  σ: '西格玛',
  ς: '西格玛',
  Τ: '陶',
  τ: '陶',
  Υ: '宇普西隆',
  υ: '宇普西隆',
  Φ: '斐',
  φ: '斐',
  Χ: '卡',
  χ: '卡',
  Ψ: '普西',
  ψ: '普西',
  Ω: '欧米伽',
  ω: '欧米伽',
};

function convertCore(input: string): string {
  let s = input;
  // 数字范围用“到”，避免被误当负号；真正的减号仍按数学式读
  s = s.replace(/(\d)\s*[-–—~～]\s*(?=\d)/g, '$1到');
  s = s.replace(/[－﹣]/g, '−');
  // 常见单位与温度符号
  s = s.replace(/°\s*C/gi, '摄氏度').replace(/℃/g, '摄氏度');
  s = s.replace(/MPa/g, '兆帕').replace(/kPa/g, '千帕').replace(/mmHg/g, '毫米汞柱');
  // 百分号、千分号连同前面数字整体转写
  s = s.replace(/([+\-−]?)(\d+(?:\.\d+)?)\s*%/g, (_m, sign: string, num: string) => {
    const neg = sign === '-' || sign === '−';
    return `${neg ? '负' : ''}百分之${numberToChinese(num)}`;
  });
  s = s.replace(/%/g, '百分之');
  s = s.replace(/([+\-−]?)(\d+(?:\.\d+)?)\s*‰/g, (_m, sign: string, num: string) => {
    const neg = sign === '-' || sign === '−';
    return `${neg ? '负' : ''}千分之${numberToChinese(num)}`;
  });
  s = s.replace(/‰/g, '千分之');
  // 负号：只在数字前作为负号，其余作为减法
  s = s.replace(/(^|[^A-Za-z0-9])−\s*(?=\d)/g, '$1负');
  s = s.replace(/(^|[^A-Za-z0-9])-\s*(?=\d)/g, '$1负');
  s = s.replace(/\s*−\s*/g, '减');
  // 等号、除号、乘号与其他运算符
  s = s.replace(/\s*[=＝]\s*/g, '等于');
  s = s.replace(/\s*≈\s*/g, '约等于');
  s = s.replace(/\s*≠\s*/g, '不等于');
  s = s.replace(/\s*≤\s*/g, '小于等于');
  s = s.replace(/\s*≥\s*/g, '大于等于');
  s = s.replace(/\s*÷\s*/g, '除以');
  s = s.replace(/\s*／\s*/g, '除以');
  s = s.replace(/\s*×\s*/g, '乘以');
  s = s.replace(/\s*±\s*/g, '正负');
  s = s.replace(
    /([\u4e00-\u9fffA-Za-z0-9）)])\s*\+\s*(?=[\u4e00-\u9fffA-Za-z0-9（(])/g,
    '$1加',
  );
  // 小数与整数
  s = s.replace(/\d+(?:\.\d+)?/g, (m) => numberToChinese(m));
  // 希腊字母
  s = s.replace(
    /\s*([\u0391-\u03A9\u03B1-\u03C9\u03C2])\s*/g,
    (_m, ch: string) => GREEK_READINGS[ch] ?? ch,
  );
  return s;
}

function replaceSpokenMath(text: string): string {
  const spans = mathSpans(text);
  if (!spans.length) return text;
  let result = '', cursor = 0;
  for (const span of spans) {
    result += text.slice(cursor, span.start) + '此处有公式，请看原文';
    cursor = span.end;
  }
  return result + text.slice(cursor);
}

export function toReadableText(text: string, options: ReadableTextOptions = {}): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  let s = replaceSpokenMath(text).replace(/\s+::\s+/g, '。');
  const tokens: string[] = [];
  const protect = (value: string): string => {
    const idx = tokens.push(value) - 1;
    return String.fromCharCode(0xe000 + idx);
  };
  const termSet = new Set<string>();
  const termReadings = options.termReadings ?? {};
  for (const term of options.terms ?? []) {
    if (typeof term === 'string' && term.trim().length >= 2) termSet.add(term.trim());
  }
  for (const term of Object.keys(termReadings)) {
    if (term.trim().length >= 2) termSet.add(term.trim());
  }
  const sortedTerms = [...termSet].sort((a, b) => b.length - a.length);
  for (const term of sortedTerms) {
    if (!s.includes(term)) continue;
    const custom = termReadings[term] ?? termReadings[term.trim()];
    const reading =
      typeof custom === 'string' && custom.trim().length > 0 ? custom.trim() : convertCore(term);
    s = s.split(term).join(protect(reading));
  }
  s = convertCore(s);
  s = s.replace(/[\uE000-\uF8FF]/g, (ch) => tokens[ch.charCodeAt(0) - 0xe000] ?? ch);
  s = s.replace(/[ \t]+/g, ' ').trim();
  for (let i = 0; i < 4; i += 1) {
    s = s.replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '$1');
  }
  s = s.replace(/\s+([，。；：！？、])/g, '$1');
  return s;
}

// ============ 时长估计与读法编辑 ============

export function countSpokenChars(text: string): number {
  const matches = String(text ?? '').match(/[\u3400-\u9fffA-Za-z0-9]/g);
  return matches ? matches.length : 0;
}

export function estimateLineSeconds(text: string, rate: number = LECTURE_DEFAULT_RATE): number {
  const effectiveRate = Number.isFinite(rate) && rate > 0 ? rate : LECTURE_DEFAULT_RATE;
  return countSpokenChars(text) / (LECTURE_CHARS_PER_SEC * effectiveRate) + LECTURE_LINE_PAUSE_SEC;
}

export function effectiveLineReadText(
  line: LectureLine,
  options: ReadableTextOptions = {},
): string {
  if (typeof line.readText === 'string' && line.readText.trim().length > 0) {
    // 旧稿可能保存了转换过一半的 LaTeX，按原句重算自动读法，保留手工校对。
    if (!line.readEdited && mathSpans(line.text ?? '').length) return toReadableText(line.text, options);
    return replaceSpokenMath(line.readText);
  }
  return toReadableText(line.text ?? '', options);
}

export function estimateLectureDuration(
  lines: LectureLine[],
  rate: number = LECTURE_DEFAULT_RATE,
  options: ReadableTextOptions = {},
): number {
  const effectiveRate = Number.isFinite(rate) && rate > 0 ? rate : LECTURE_DEFAULT_RATE;
  let total = 0;
  for (const line of lines ?? []) {
    total += estimateLineSeconds(effectiveLineReadText(line, options), effectiveRate);
  }
  return round1(total);
}

export function formatLectureDuration(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const total = Math.floor(safe);
  const minutes = Math.floor(total / 60);
  const remain = total % 60;
  return `${minutes}:${String(remain).padStart(2, '0')}`;
}

function readOptionsOf(lecture: LectureArtifact): ReadableTextOptions {
  return { terms: lecture.terms, termReadings: lecture.termReadings };
}

export function applyLectureSettings(
  lecture: LectureArtifact,
  patch: Partial<LectureSettings>,
): LectureArtifact {
  const current = normalizeLectureSettings(lecture.settings);
  const settings = normalizeLectureSettings({ ...current, ...patch });
  const readOptions = readOptionsOf(lecture);
  const lines = lecture.lines.map((line) => ({
    ...line,
    estimatedSec: round3(
      estimateLineSeconds(effectiveLineReadText(line, readOptions), settings.rate),
    ),
  }));
  const estimatedDurationSec = estimateLectureDuration(lines, settings.rate, readOptions);
  const next: LectureArtifact = { ...lecture, settings, lines, estimatedDurationSec };
  if (lecture.provenance !== 'live_ai') {
    next.honestLabel = ruleHonestLabel(settings);
  }
  return next;
}

export function updateLectureLineRead(
  lecture: LectureArtifact,
  index: number,
  readText: string,
): LectureArtifact {
  if (!Number.isInteger(index) || index < 0 || index >= lecture.lines.length) return lecture;
  const readOptions = readOptionsOf(lecture);
  const settings = normalizeLectureSettings(lecture.settings);
  const line = lecture.lines[index];
  const auto = toReadableText(line.text ?? '', readOptions);
  const trimmed = String(readText ?? '').trim();
  const nextReadText = trimmed.length > 0 ? trimmed : auto;
  const readEdited = trimmed.length > 0 && trimmed !== auto;
  const nextLine: LectureLine = {
    ...line,
    readText: nextReadText,
    readEdited,
    estimatedSec: round3(estimateLineSeconds(nextReadText, settings.rate)),
  };
  const lines = lecture.lines.map((item, i) => (i === index ? nextLine : item));
  const estimatedDurationSec = estimateLectureDuration(lines, settings.rate, readOptions);
  return { ...lecture, settings, lines, estimatedDurationSec };
}

export function resetLectureLineRead(lecture: LectureArtifact, index: number): LectureArtifact {
  return updateLectureLineRead(lecture, index, '');
}

export function splitEmphasisParts(
  text: string,
  emphasis?: string[],
  enabled: boolean = true,
): EmphasisPart[] {
  if (!text) return [];
  if (!enabled || !Array.isArray(emphasis) || emphasis.length === 0) {
    return [{ text, emphasized: false }];
  }
  const phrases = [...new Set(emphasis.map((p) => (typeof p === 'string' ? p.trim() : '')))]
    .filter((p) => p.length >= 2)
    .sort((a, b) => b.length - a.length);
  const spans: { start: number; end: number }[] = [];
  for (const phrase of phrases) {
    let from = 0;
    while (from < text.length) {
      const idx = text.indexOf(phrase, from);
      if (idx < 0) break;
      spans.push({ start: idx, end: idx + phrase.length });
      from = idx + phrase.length;
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  const picked: { start: number; end: number }[] = [];
  for (const span of spans) {
    if (picked.some((p) => span.start < p.end && span.end > p.start)) continue;
    picked.push(span);
  }
  picked.sort((a, b) => a.start - b.start);
  const parts: EmphasisPart[] = [];
  let cursor = 0;
  for (const span of picked) {
    if (span.start > cursor) parts.push({ text: text.slice(cursor, span.start), emphasized: false });
    parts.push({ text: text.slice(span.start, span.end), emphasized: true });
    cursor = span.end;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), emphasized: false });
  return parts.length > 0 ? parts : [{ text, emphasized: false }];
}

// ============ 原文证据提取与甲乙讲稿编排 ============

const CONDITION_STRONG_RE =
  /只要|仅当|当.+时|如果|若|前提|必须|不得|不得超过|不得高于|不能直接|上限|下限|固定|保持|只改变|只改|换成|保留|分母必须|逐批/;
const CONDITION_MEDIUM_RE = /条件|分母|分子|单位|口径|约束|要求|适用|假设|已知|限定|边界/;
const PITFALL_RE =
  /不能|不得|不要|严禁|不是|而不是|未定义|缺失|缺少|缺乏|尚无|未给出|未说明|未记录|待补|待核|待确认|待定|暂缺|存疑|容易|混淆|误|错|上限|不得超过|不得高于|区别|不同|分别|相反|分母/;
const FORMULA_RE =
  /公式|计算|算式|关系式|换算|除以|乘以|等于|占比|比例|百分比|百分率|[=＝≈÷×∑√]|\d+(?:\.\d+)?\s*%/;
const GAP_RE =
  /缺口|缺失|缺少|缺乏|尚未|尚无|未给出|未说明|未定义|未记录|待补|待核|待确认|待定|暂缺|没有给出|没有说明|无法确定|不完整|存疑/;

function splitLectureSentences(text: string): string[] {
  const { masked, restore } = protectMath(text);
  // 先按原文换行分隔，再挑句。表格列和相邻的问答卡不能拼成一个朗读段落。
  const lines = masked.split(/\r?\n/).filter(line => !/[|｜]|::/.test(line));
  return lines.flatMap(line =>
    (line.match(/[^。！？；!?;]+[。！？；!?;]?/g) ?? [])
      .map(s => restore(s.trim())).filter(Boolean));
}

function stripEndPunctuation(text: string): string {
  return text.trim().replace(/[。！？；!?;.]+$/g, '').trim();
}

function quoteClause(clause: string): string {
  return /[“”"]/.test(clause) ? clause : `“${clause}”`;
}

function stripOuterQuotes(text: string): string {
  const pairs: [string, string][] = [
    ['“', '”'],
    ['「', '」'],
    ['『', '』'],
    ['"', '"'],
    ["'", "'"],
    ['‘', '’'],
  ];
  let value = text.trim();
  for (const [open, close] of pairs) {
    if (value.length >= 2 && value.startsWith(open) && value.endsWith(close)) {
      value = value.slice(1, -1).trim();
      break;
    }
  }
  return value;
}

function splitClauses(sentence: string): string[] {
  const { masked, restore } = protectMath(sentence);
  return masked
    .split(/[，,；;：:]/)
    .map((part) => stripOuterQuotes(restore(part.trim())).replace(/[。！？；!?;.]+$/g, '').trim())
    .filter((part) => part.length >= 3);
}

function scoreClause(clause: string, regex: RegExp, strongWords: string[]): number {
  let score = 0;
  if (regex.test(clause)) score += 2;
  for (const word of strongWords) {
    if (clause.includes(word)) score += 2;
  }
  if (/\d/.test(clause)) score += 2;
  if (clause.length >= 6) score += 1;
  return score;
}

interface RawSentence {
  doc: Doc;
  chunk: Chunk;
  sentence: string;
  order: number;
}

interface EvidenceUnit {
  ord: number;
  index: number;
  doc: Doc;
  chunk: Chunk;
  sentence: string;
  clauses: string[];
  conditionClause: string;
  pitfallClause: string;
  secondClause: string;
  keyClause: string;
  termsInUnit: string[];
  citation: Citation;
  revisionId: string;
  revisionNo: number;
  anchor?: SourceAnchorRef;
  isCondition: boolean;
  isPitfall: boolean;
  isFormula: boolean;
  isGap: boolean;
  misconception: string;
}

function locateSentenceAnchor(
  doc: Doc,
  chunk: Chunk,
  sentence: string,
  notebookId?: string,
): SourceAnchorRef | undefined {
  if (!notebookId || !doc.readerText) return undefined;
  let start = -1;
  const local = chunk.text.indexOf(sentence);
  if (local >= 0) {
    const candidate = chunk.start + local;
    if (doc.readerText.slice(candidate, candidate + sentence.length) === sentence) {
      start = candidate;
    }
  }
  if (start < 0) {
    const inChunk = doc.readerText.indexOf(sentence, Math.max(0, chunk.start));
    if (inChunk >= 0 && inChunk + sentence.length <= Math.max(chunk.start, chunk.end)) {
      start = inChunk;
    }
  }
  if (start < 0) start = doc.readerText.indexOf(sentence);
  if (start < 0) return undefined;
  return createSourceAnchor(doc, notebookId, start, start + sentence.length) ?? undefined;
}

function buildUnitCitation(
  index: number,
  doc: Doc,
  chunk: Chunk,
  sentence: string,
  locator: string,
  anchor?: SourceAnchorRef,
): Citation {
  const revision = sourceRevisionOf(doc);
  return {
    index,
    chunkId: chunk.id,
    docId: doc.id,
    docTitle: doc.title,
    heading: chunk.heading,
    text: chunk.text,
    docType: doc.type,
    revisionNo: revision.revisionNo,
    locator,
    ...(anchor ? { anchor } : {}),
    snapshot: {
      docId: doc.id,
      chunkId: chunk.id,
      docTitle: doc.title,
      docType: doc.type,
      heading: chunk.heading,
      revisionId: revision.revisionId,
      revisionNo: revision.revisionNo,
      locator,
      quote: sentence,
    },
  };
}

function buildMisconception(input: {
  sentence: string;
  conditionClause: string;
  pitfallClause: string;
  keyClause: string;
  isGap: boolean;
}): string {
  const pit = input.pitfallClause;
  const negMatch = pit.match(
    /^(?:不能|不得|不要|严禁|勿)(?:硬|直接|随便|简单)?(?:写成|写作|写出|记作|算作|当成|看作|写|算)?\s*(.+)$/,
  );
  if (negMatch?.[1]) {
    const value = negMatch[1].replace(/^[“"'‘’]+|[”"'‘’]+$/g, '').trim();
    if (value && value.length <= 18) {
      return `我差点以为这里可以写成${quoteClause(value)}，对吗？`;
    }
  }
  const contrast = input.sentence.match(/不是(.{2,12}?)[，]?而是(.{2,12})/);
  if (contrast?.[1]) {
    return `我差点以为这里只要看${quoteClause(contrast[1].trim())}，对吗？`;
  }
  if (input.isGap) {
    return '我差点以为原文明明有缺口，也可以先按完整结论记下来，对吗？';
  }
  return `我差点以为${quoteClause(input.keyClause)}只是背景说明，可以先跳过，对吗？`;
}

function buildEvidenceUnit(
  raw: RawSentence,
  index: number,
  terms: string[],
  notebookId?: string,
): EvidenceUnit {
  const { doc, chunk, sentence } = raw;
  const clauses = splitClauses(sentence);
  const termsInUnit = terms.filter((term) => sentence.includes(term));
  const isCondition = CONDITION_STRONG_RE.test(sentence) || CONDITION_MEDIUM_RE.test(sentence);
  const isPitfall = PITFALL_RE.test(sentence);
  const isFormula = FORMULA_RE.test(sentence);
  const isGap = GAP_RE.test(sentence);

  const conditionRanked = clauses
    .map((clause, i) => ({
      clause,
      i,
      score: scoreClause(clause, CONDITION_STRONG_RE, [
        '只要',
        '仅当',
        '前提',
        '必须',
        '不得',
        '上限',
        '固定',
        '保持',
        '只改变',
        '换成',
        '分母必须',
      ]) + (CONDITION_MEDIUM_RE.test(clause) ? 1 : 0),
    }))
    .sort((a, b) => b.score - a.score || a.i - b.i);
  const conditionClause =
    conditionRanked.find((item) => item.score > 0)?.clause ??
    clauses.find((clause) => termsInUnit.some((term) => clause.includes(term))) ??
    clauses[0] ??
    stripEndPunctuation(sentence);

  const pitfallRanked = clauses
    .map((clause, i) => ({
      clause,
      i,
      score:
        scoreClause(clause, PITFALL_RE, [
          '不能',
          '不得',
          '不要',
          '严禁',
          '不是',
          '而不是',
          '未定义',
          '缺失',
          '缺少',
          '尚无',
          '待补',
          '待核',
          '待确认',
        ]) +
        (/不能|不得|不要|严禁|勿|未定义|缺失|缺乏|尚无|待补|待确认|不得超过|不得高于/.test(clause)
          ? 2
          : 0) +
        (clause === conditionClause ? -1 : 0),
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i);
  const pitfallClause =
    pitfallRanked[0]?.clause ??
    clauses.find((clause) => clause !== conditionClause) ??
    conditionClause;

  const keyClause =
    clauses.find((clause) =>
      termsInUnit.some((term) => term.length >= 2 && clause.includes(term)),
    ) ??
    clauses.find((clause) => /\d/.test(clause)) ??
    conditionClause;

  const conditionIndex = clauses.indexOf(conditionClause);
  const distinctFromCondition = clauses.filter((clause) => clause !== conditionClause);
  const secondClause =
    clauses
      .slice(conditionIndex + 1)
      .find((clause) => clause !== conditionClause && clause !== keyClause) ??
    distinctFromCondition.find((clause) => clause !== keyClause) ??
    distinctFromCondition.find((clause) => clause !== pitfallClause) ??
    distinctFromCondition[0] ??
    conditionClause;

  const revision = sourceRevisionOf(doc);
  const locator = `${quoteLocator(doc, chunk, sentence)} · ${chunk.heading || '正文'}`;
  const anchor = locateSentenceAnchor(doc, chunk, sentence, notebookId);
  const citation = buildUnitCitation(index, doc, chunk, sentence, locator, anchor);
  const misconception = buildMisconception({
    sentence,
    conditionClause,
    pitfallClause,
    keyClause,
    isGap,
  });
  return {
    ord: raw.order,
    index,
    doc,
    chunk,
    sentence,
    clauses,
    conditionClause,
    pitfallClause,
    secondClause,
    keyClause,
    termsInUnit,
    citation,
    revisionId: revision.revisionId,
    revisionNo: revision.revisionNo,
    ...(anchor ? { anchor } : {}),
    isCondition,
    isPitfall,
    isFormula,
    isGap,
    misconception,
  };
}

function computeEmphasis(text: string, unit: EvidenceUnit): string[] {
  const numeric = unit.sentence.match(/[−-]?\d+(?:\.\d+)?\s*%|[−-]?\d+(?:\.\d+)?/g) ?? [];
  const candidates = [
    unit.conditionClause,
    unit.pitfallClause,
    unit.secondClause,
    ...unit.termsInUnit,
    ...numeric,
  ];
  const found: { phrase: string; at: number }[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const phrase = (raw ?? '').trim().replace(/^[“"'‘’]+|[”"'‘’]+$/g, '');
    if (phrase.length < 2 || phrase.length > 28) continue;
    if (seen.has(phrase) || !text.includes(phrase)) continue;
    seen.add(phrase);
    found.push({ phrase, at: text.indexOf(phrase) });
  }
  found.sort((a, b) => a.at - b.at || b.phrase.length - a.phrase.length);
  return found.slice(0, 3).map((item) => item.phrase);
}

interface LineDraft {
  key: string;
  kind: LectureSegmentKind;
  speaker: '甲' | '乙';
  unit: EvidenceUnit;
  text: string;
}

function buildCandidatePool(
  units: EvidenceUnit[],
  candidatesByKind: Record<LectureSegmentKind, LineDraft[]>,
  mandatoryKeys: Set<string>,
): void {
  const add = (
    kind: LectureSegmentKind,
    speaker: '甲' | '乙',
    unit: EvidenceUnit,
    suffix: string,
    text: string,
    mandatory: boolean = false,
  ) => {
    const key = `${kind}:${suffix}:${unit.ord}`;
    candidatesByKind[kind].push({ key, kind, speaker, unit, text });
    if (mandatory) mandatoryKeys.add(key);
  };

  for (const u of units) {
    const core = stripEndPunctuation(u.sentence);
    const isFirst = u.ord === 0;
    add(
      'brief',
      '甲',
      u,
      'quote',
      `先简听一遍。原文第 ${u.index} 句先抓这一处：${quoteClause(u.keyClause)}。`,
      isFirst,
    );
    add(
      'brief',
      '乙',
      u,
      'orient',
      `先确认一下：这一句里最容易漏掉的条件，是不是${quoteClause(u.conditionClause)}？`,
      isFirst,
    );
    add(
      'brief',
      '甲',
      u,
      'confirm',
      `对。简听只记一句：${quoteClause(u.conditionClause)}。后面再逐条拆开。`,
    );
  }
  for (const u of units) {
    add(
      'brief',
      '乙',
      u,
      'check',
      `这一处的易错点，是不是落在${quoteClause(u.pitfallClause)}？`,
    );
    add('brief', '甲', u, 'recap', `简听再记一次原文：${stripEndPunctuation(u.sentence)}。`);
  }

  for (const u of units) {
    const core = stripEndPunctuation(u.sentence);
    const isFirst = u.ord === 0;
    add('deep', '甲', u, 'quote', `进入深讲。先看第 ${u.index} 条原文：${core}。`);
    add(
      'deep',
      '甲',
      u,
      'condition',
      `甲拆条件：第一层是${quoteClause(u.conditionClause)}，这一条必须先钉住。`,
      isFirst,
    );
    add(
      'deep',
      '乙',
      u,
      'pitfall',
      `这里容易错在哪？是不是漏掉了${quoteClause(u.pitfallClause)}这一层？`,
      isFirst,
    );
    add(
      'deep',
      '甲',
      u,
      'answer',
      `容易错就在这里。原文写的是——${core}。所以${quoteClause(u.pitfallClause)}必须和条件一起看。`,
    );
  }
  for (const u of units) {
    add(
      'deep',
      '甲',
      u,
      'split',
      u.secondClause && u.secondClause !== u.conditionClause
        ? `再把条件拆细：一层是${quoteClause(u.conditionClause)}，另一层是${quoteClause(u.secondClause)}，两层要一起核对。`
        : `再把条件拆细：${quoteClause(u.conditionClause)}这一层要先钉住，不能只记半句。`,
    );
    add(
      'deep',
      '乙',
      u,
      'edge',
      `如果只记住${quoteClause(u.keyClause)}，把条件换掉，还能直接套这句结论吗？`,
    );
    add(
      'deep',
      '甲',
      u,
      'edgeAnswer',
      `不能直接套。原文的条件是${quoteClause(u.conditionClause)}，条件一变，就回原文重新核对。`,
    );
  }
  for (const u of units) {
    const core = stripEndPunctuation(u.sentence);
    add(
      'deep',
      '乙',
      u,
      'shortPitfall',
      `${quoteClause(u.pitfallClause)}这一处，算不算本题的易错点？`,
    );
    add(
      'deep',
      '甲',
      u,
      'termExplain',
      `按原文口径，这一句要连同${quoteClause(u.conditionClause)}一起记：${core}。`,
    );
    add(
      'deep',
      '甲',
      u,
      'boundary',
      `甲再补一层限制：${quoteClause(u.pitfallClause)}不是装饰，而是原文写明的边界。`,
    );
    add(
      'deep',
      '乙',
      u,
      'confirmCond',
      `所以条件不是${quoteClause(u.keyClause)}单独一条，对吗？`,
    );
    add('deep', '甲', u, 'confirmAnswer', `对。原文依据是：${core}。`);
  }

  for (const u of units) {
    const core = stripEndPunctuation(u.sentence);
    const isFirst = u.ord === 0;
    add(
      'discuss',
      '乙',
      u,
      'open',
      `我们讨论一下：只盯着${quoteClause(u.keyClause)}，能不能直接推出后面${quoteClause(u.secondClause)}这个结论？`,
      isFirst,
    );
    add(
      'discuss',
      '甲',
      u,
      'answer',
      `讨论要看整句，不能只看半句。原文是——${core}。${quoteClause(u.conditionClause)}和后面的判断绑在一起。`,
      isFirst,
    );
  }
  for (const u of units) {
    const core = stripEndPunctuation(u.sentence);
    add(
      'discuss',
      '乙',
      u,
      'distinguish',
      `那${quoteClause(u.conditionClause)}和${quoteClause(u.pitfallClause)}在表述上怎么区分？`,
    );
    add(
      'discuss',
      '甲',
      u,
      'distinguishAnswer',
      `区分就看原文这一句：${core}。前者交代条件，后者提醒边界，不能互相替代。`,
    );
    add(
      'discuss',
      '乙',
      u,
      'apply',
      `换一道题时，如果题目只给了${quoteClause(u.keyClause)}，还缺什么条件？`,
    );
    add(
      'discuss',
      '甲',
      u,
      'applyAnswer',
      `还缺原文里写的${quoteClause(u.conditionClause)}。条件补不齐，就先回原文核对，不急着套结论。`,
    );
  }
  for (const u of units) {
    const core = stripEndPunctuation(u.sentence);
    const termOrKey = u.termsInUnit[0] ?? u.keyClause;
    add(
      'discuss',
      '乙',
      u,
      'term',
      `讨论时还要问清：${quoteClause(termOrKey)}在这句里具体指什么？`,
    );
    add(
      'discuss',
      '甲',
      u,
      'termAnswer',
      `按原文口径理解：${core}。先照原句记${quoteClause(termOrKey)}，不要自己换口径。`,
    );
    add(
      'discuss',
      '乙',
      u,
      'check',
      `那${quoteClause(u.pitfallClause)}是不是只影响这一句，不影响条件？`,
    );
    add(
      'discuss',
      '甲',
      u,
      'checkAnswer',
      `不是。原文把它们写在同一句里：${core}。条件和易错点是连在一起的。`,
    );
  }

  for (const u of units) {
    const core = stripEndPunctuation(u.sentence);
    const isFirst = u.ord === 0;
    add('rebut', '乙', u, 'misconception', u.misconception, isFirst);
    add(
      'rebut',
      '甲',
      u,
      'rebut',
      `不对。原文明确写着——${core}。这里必须按原文核对，不能跳过${quoteClause(u.pitfallClause)}这一层。`,
      isFirst,
    );
  }
  for (const u of units) {
    const core = stripEndPunctuation(u.sentence);
    add(
      'rebut',
      '乙',
      u,
      'skip',
      `那我把${quoteClause(u.conditionClause)}省掉，只记后半句，行不行？`,
    );
    add(
      'rebut',
      '甲',
      u,
      'skipAnswer',
      `不行。原文把${quoteClause(u.conditionClause)}写在前面，就是限定条件；省掉它，后半句就没有依据。原文：${core}。`,
    );
    add(
      'rebut',
      '乙',
      u,
      'shortcut',
      `我猜这一句只要背下结论就行，不用管${quoteClause(u.pitfallClause)}，对吗？`,
    );
    add(
      'rebut',
      '甲',
      u,
      'rebut2',
      `不对。原文写得很清楚——${core}。先按${quoteClause(u.conditionClause)}核对，再谈结论。`,
    );
  }
  for (const u of units) {
    const core = stripEndPunctuation(u.sentence);
    add(
      'rebut',
      '乙',
      u,
      'only',
      `那${quoteClause(u.pitfallClause)}是不是只在这道题里才要管？`,
    );
    add(
      'rebut',
      '甲',
      u,
      'onlyAnswer',
      `不是只在这道题。原文把它和条件写在同一句里：${core}。换一道题也要先核对。`,
    );
    add(
      'rebut',
      '甲',
      u,
      'rebut3',
      `再反驳一种省事的读法：只记${quoteClause(u.keyClause)}而忽略${quoteClause(u.pitfallClause)}，都会偏离原文。依据：${core}。`,
    );
    add(
      'rebut',
      '乙',
      u,
      'edge',
      `如果题目条件和原文相反，还能套这句结论吗？`,
    );
    add(
      'rebut',
      '甲',
      u,
      'edgeAnswer',
      `不能套。原文的条件是${quoteClause(u.conditionClause)}，条件相反就先回到原文核对。`,
    );
  }
}

function fallbackLecture(input: {
  activeDocs: Doc[];
  activeChunks: Chunk[];
  provenance: LectureArtifact['provenance'];
  settings: LectureSettings;
  terms: string[];
  now: number;
  notebookId?: string;
}): LectureArtifact | null {
  const { activeDocs, activeChunks, provenance, settings, terms, now, notebookId } = input;
  const doc = activeDocs[0];
  const chunk = activeChunks[0];
  if (!doc || !chunk) return null;
  const sentences = splitLectureSentences(chunk.text);
  const sentence = sentences[0] ?? chunk.text.split('\n').find(line => line.trim())?.trim();
  if (!sentence) return null;
  const revision = sourceRevisionOf(doc);
  const locator = `${quoteLocator(doc, chunk, sentence)} · ${chunk.heading || '正文'}`;
  const anchor = locateSentenceAnchor(doc, chunk, sentence, notebookId);
  const citation = buildUnitCitation(1, doc, chunk, sentence, locator, anchor);
  const core = stripEndPunctuation(sentence);
  const readOptions: ReadableTextOptions = { terms, termReadings: {} };
  const makeLine = (
    id: string,
    speaker: '甲' | '乙',
    text: string,
  ): LectureLine => {
    const readText = toReadableText(text, readOptions);
    return {
      id,
      speaker,
      text,
      citation,
      segmentKind: 'brief',
      segmentLabel: LECTURE_SEGMENT_LABELS.brief,
      readText,
      readEdited: false,
      emphasis: core.length >= 2 ? [core.slice(0, Math.min(18, core.length))] : [],
      revisionId: revision.revisionId,
      revisionNo: revision.revisionNo,
      quote: sentence,
      ...(anchor ? { anchor } : {}),
      estimatedSec: round3(estimateLineSeconds(readText, settings.rate)),
    };
  };
  const lines: LectureLine[] = [
    makeLine('line-1', '甲', `先按原文串讲《${doc.title}》：${core}。`),
    makeLine('line-2', '乙', '这段原文里，最需要先核对的口径是什么？'),
    makeLine('line-3', '甲', `先照原文核对：${core}。其余内容等勾选更有结构的文字资料后再展开。`),
  ];
  const estimatedDurationSec = estimateLectureDuration(lines, settings.rate, readOptions);
  const base: LectureArtifact = {
    id: uid('lecture'),
    title: `朗读串讲（实验） · ${doc.title}`,
    createdAt: now,
    provenance,
    lines,
    docTitles: activeDocs.map((item) => item.title),
    engine: 'rule_script',
    settings,
    estimatedDurationSec,
    durationNote: `当前已勾选资料可支撑的原文有限，预计约 ${Math.round(estimatedDurationSec)} 秒，低于目标 ${settings.targetDurationSec} 秒；只保留原文串讲，未编造额外内容。`,
    terms,
    termReadings: {},
    honestLabel: ruleHonestLabel(settings),
  };
  return base;
}

export function buildLectureScript(
  docs: Doc[],
  chunks: Chunk[],
  checkedIds: string[],
  provenance: 'preset' | 'live_ai' | 'local_compose',
  now: number = Date.now(),
  options: LectureBuildOptions = {},
): LectureArtifact | null {
  const checked = new Set(checkedIds);
  const settings = normalizeLectureSettings(options);
  // 规则串讲不得冒充真生成：即使调用方误传 live_ai，也落回本地规则标识
  const effectiveProvenance: LectureArtifact['provenance'] =
    provenance === 'live_ai' ? 'local_compose' : provenance;
  const activeDocs = docs.filter((doc) => checked.has(doc.id));
  const activeChunks = chunks.filter((chunk) => checked.has(chunk.docId));
  if (activeDocs.length === 0 || activeChunks.length === 0) return null;

  const termSet = new Set<string>();
  for (const chunk of activeChunks) {
    for (const term of chunk.terms ?? []) {
      const trimmed = String(term ?? '').trim();
      if (trimmed.length >= 2) termSet.add(trimmed);
    }
    for (const term of extractTermsLoose(chunk.text ?? '')) {
      if (term.length >= 2) termSet.add(term);
    }
  }
  const terms = [...termSet].slice(0, 40);

  const rawSentences: RawSentence[] = [];
  const seenSentences = new Set<string>();
  let order = 0;
  for (const doc of activeDocs) {
    if (doc.type === 'csv') continue;
    const docChunks = activeChunks
      .filter((chunk) => chunk.docId === doc.id)
      .sort((a, b) => a.order - b.order);
    for (const chunk of docChunks) {
      for (const sentence of splitLectureSentences(chunk.text)) {
        if (sentence.length < 4) continue;
        const key = sentence.replace(/\s+/g, '');
        if (seenSentences.has(key)) continue;
        seenSentences.add(key);
        rawSentences.push({ doc, chunk, sentence, order });
        order += 1;
      }
    }
  }

  if (rawSentences.length === 0) {
    return fallbackLecture({
      activeDocs,
      activeChunks,
      provenance: effectiveProvenance,
      settings,
      terms,
      now,
      notebookId: options.notebookId,
    });
  }

  // 优先选取条件、易错、公式与缺口句，最多 10 条，保持原文顺序便于逐句核对
  const scored = rawSentences
    .map((raw) => {
      let score = 0;
      if (CONDITION_STRONG_RE.test(raw.sentence) || CONDITION_MEDIUM_RE.test(raw.sentence)) score += 3;
      if (PITFALL_RE.test(raw.sentence)) score += 3;
      if (FORMULA_RE.test(raw.sentence)) score += 2;
      if (GAP_RE.test(raw.sentence)) score += 1;
      if (terms.some((term) => raw.sentence.includes(term))) score += 1;
      if (raw.sentence.length >= 12 && raw.sentence.length <= 90) score += 1;
      return { raw, score };
    })
    .sort((a, b) => b.score - a.score || a.raw.order - b.raw.order)
    .slice(0, 10)
    .map((item) => item.raw);

  const units = scored.map((raw, i) => ({
    ...buildEvidenceUnit(raw, i + 1, terms, options.notebookId),
    ord: i,
  }));
  const candidatesByKind: Record<LectureSegmentKind, LineDraft[]> = {
    brief: [],
    deep: [],
    discuss: [],
    rebut: [],
  };
  const mandatoryKeys = new Set<string>();
  buildCandidatePool(units, candidatesByKind, mandatoryKeys);

  const readOptions: ReadableTextOptions = { terms, termReadings: {} };
  // 按“一问一答/原文一整组”成组加入，避免只剩半组问题或重复同一句
  const layerGroupSizes: Record<LectureSegmentKind, number[]> = {
    brief: [3, 2],
    deep: [4, 3, 5],
    discuss: [2, 4, 4],
    rebut: [2, 4, 5],
  };
  const bundlesByKind: Record<LectureSegmentKind, LineDraft[][]> = {
    brief: [],
    deep: [],
    discuss: [],
    rebut: [],
  };
  for (const kind of LECTURE_SEGMENT_ORDER) {
    const list = candidatesByKind[kind];
    let cursor = 0;
    for (const groupSize of layerGroupSizes[kind]) {
      const layerTotal = Math.min(list.length - cursor, groupSize * units.length);
      for (let i = 0; i < layerTotal; i += groupSize) {
        bundlesByKind[kind].push(list.slice(cursor + i, cursor + i + groupSize));
      }
      cursor += layerTotal;
    }
  }
  const selectedKeys = new Set<string>();
  const sumSeconds = (): number => {
    let total = 0;
    for (const kind of LECTURE_SEGMENT_ORDER) {
      for (const draft of candidatesByKind[kind]) {
        if (!selectedKeys.has(draft.key)) continue;
        total += estimateLineSeconds(toReadableText(draft.text, readOptions), settings.rate);
      }
    }
    return total;
  };
  const addBundle = (bundle: LineDraft[]): void => {
    for (const draft of bundle) selectedKeys.add(draft.key);
  };
  for (const kind of LECTURE_SEGMENT_ORDER) {
    for (const bundle of bundlesByKind[kind]) {
      if (bundle.some((draft) => mandatoryKeys.has(draft.key))) addBundle(bundle);
    }
  }
  const target = settings.targetDurationSec;
  const lo = Math.max(LECTURE_TARGET_MIN_SEC, target - LECTURE_TOLERANCE_SEC);
  const hi = Math.min(LECTURE_TARGET_MAX_SEC, target + LECTURE_TOLERANCE_SEC);
  let total = sumSeconds();
  let progressed = true;
  while (total < lo && progressed) {
    progressed = false;
    for (const kind of LECTURE_SEGMENT_ORDER) {
      if (total >= lo) break;
      for (const bundle of bundlesByKind[kind]) {
        if (bundle.some((draft) => selectedKeys.has(draft.key))) continue;
        const sec = bundle.reduce(
          (sum, draft) =>
            sum + estimateLineSeconds(toReadableText(draft.text, readOptions), settings.rate),
          0,
        );
        if (total + sec <= hi + 0.05) {
          addBundle(bundle);
          total = sumSeconds();
          progressed = true;
          break;
        }
      }
    }
  }
  // 若成组加入仍低于目标窗口，用单句碎片补齐（优先乙的短追问，不破坏已有配对）
  if (total < lo) {
    for (const kind of LECTURE_SEGMENT_ORDER) {
      if (total >= lo) break;
      for (const draft of candidatesByKind[kind]) {
        if (total >= lo) break;
        if (selectedKeys.has(draft.key)) continue;
        const sec = estimateLineSeconds(toReadableText(draft.text, readOptions), settings.rate);
        if (total + sec <= hi + 0.05) {
          selectedKeys.add(draft.key);
          total = sumSeconds();
        }
      }
    }
  }

  const finalDrafts = LECTURE_SEGMENT_ORDER.flatMap((kind) =>
    candidatesByKind[kind].filter((draft) => selectedKeys.has(draft.key)),
  );

  const lines: LectureLine[] = finalDrafts.map((draft, i) => {
    let text = draft.text.trim();
    if (draft.speaker === '甲' && !/[。！？]$/.test(text)) text += '。';
    const readText = toReadableText(text, readOptions);
    const unit = draft.unit;
    return {
      id: `line-${i + 1}`,
      speaker: draft.speaker,
      text,
      citation: unit.citation,
      segmentKind: draft.kind,
      segmentLabel: LECTURE_SEGMENT_LABELS[draft.kind],
      readText,
      readEdited: false,
      emphasis: computeEmphasis(text, unit),
      revisionId: unit.revisionId,
      revisionNo: unit.revisionNo,
      quote: unit.sentence,
      ...(unit.anchor ? { anchor: unit.anchor } : {}),
      estimatedSec: round3(estimateLineSeconds(readText, settings.rate)),
    };
  });

  const estimatedDurationSec = estimateLectureDuration(lines, settings.rate, readOptions);
  const durationNote =
    estimatedDurationSec < lo
      ? `已勾选资料可支撑约 ${Math.round(estimatedDurationSec)} 秒，低于目标 ${target} 秒；只保留原文依据，未编造额外内容。`
      : undefined;
  const base: LectureArtifact = {
    id: uid('lecture'),
    title: `朗读串讲（实验） · ${activeDocs[0].title}`,
    createdAt: now,
    provenance: effectiveProvenance,
    lines,
    docTitles: activeDocs.map((doc) => doc.title),
    engine: 'rule_script',
    settings,
    estimatedDurationSec,
    ...(durationNote ? { durationNote } : {}),
    terms,
    termReadings: {},
    honestLabel: ruleHonestLabel(settings),
  };
  return base;
}
