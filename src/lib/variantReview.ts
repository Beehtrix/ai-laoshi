// R5-5 变式与隔日复查：同概念换数值/条件由受控计算器重算；再错提示；
// 答对解除当前待办并保留历史；+24 小时复查题；隔离测试时钟与仅测试记录导出恢复。
// 全部为本地纯函数，不执行模型/用户脚本，不读取仓外材料，不改系统时间。
import {
  evaluateQuizCalc,
  extractLabeledNumbers,
  extractLabelValues,
  isQuizAnswerCorrect,
} from './quiz.ts';
import {
  computeFreqMetrics,
  scanFreqDeduceSource,
  type FreqMetrics,
  type FreqSource,
} from './freqDeduce.ts';
import {
  buildWrongAnswerIndex,
  normalizeReviewText,
  standardAnswerOf,
  type WrongAnswerRecord,
} from './wrongReview.ts';
import { sourceRevisionOf } from './sourceAnchor.ts';
import type {
  Chunk,
  Citation,
  Doc,
  QuizAnswer,
  QuizAttempt,
  QuizCalcSpec,
  QuizCheck,
  QuizQuestion,
  QuizVariantChange,
  QuizVariantMeta,
  RecheckQuestionView,
  RecheckResultView,
  ReviewRecheckTask,
  ReviewTestRecord,
  ReviewTestRecordResult,
  VariantHint,
} from './types.ts';

export interface IsolatedClock {
  now(): number;
  advance(ms: number): number;
  set(value: number): number;
  snapshot(): number;
}

export const RECHECK_DELAY_MS = 24 * 60 * 60 * 1000;
export const SIMULATED_RECORD_LABEL = '隔离测试时钟模拟记录 · 非真实隔日实测';
export const SIMULATED_RECORD_NOTE =
  '本记录由隔离测试时钟在本地模拟生成，仅用于功能留证与仓外回放；属非真实隔日实测的模拟结果。';

export function createIsolatedClock(initialNow: number): IsolatedClock {
  let current = Number.isFinite(initialNow) ? initialNow : 0;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += Number.isFinite(ms) ? ms : 0;
      return current;
    },
    set: (value: number) => {
      current = Number.isFinite(value) ? value : current;
      return current;
    },
    snapshot: () => current,
  };
}

function resolveNow(clockOrNow: IsolatedClock | number): number {
  return typeof clockOrNow === 'number' ? clockOrNow : clockOrNow.now();
}

function hashString(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function compact(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (Number.isInteger(value)) return String(value);
  return String(Math.round(value * 1000) / 1000);
}

function formatQuantity(value: number, unit?: string): string {
  const num = formatNumber(value);
  if (!unit) return num;
  if (unit === '%' || unit === '‰' || unit === '℃' || unit === '°C') return `${num}${unit}`;
  return `${num} ${unit}`;
}

function splitSentences(text: string): string[] {
  const matches = compact(text).match(/[^。！？!?]+[。！？!?]?/g) ?? [];
  return matches.map((item) => item.trim()).filter((item) => item.length >= 4);
}

function unitForLabel(text: string, label: string): string {
  return extractLabeledNumbers(text).find((item) => item.label === label)?.unit ?? '';
}

type RatioCalc = Extract<QuizCalcSpec, { kind: 'ratio_percent' }>;
type FractionCalc = Extract<QuizCalcSpec, { kind: 'fraction_percent' }>;
type DifferenceCalc = Extract<QuizCalcSpec, { kind: 'difference' }>;

type VariantCandidate =
  | {
      kind: 'ratio_percent';
      calc: RatioCalc;
      sourceSentence: string;
      n: number;
      d: number;
      nUnit: string;
      dUnit: string;
      resultLabel: string;
    }
  | {
      kind: 'fraction_percent';
      calc: FractionCalc;
      sourceSentence: string;
      n: number;
      d: number;
    }
  | {
      kind: 'difference';
      calc: DifferenceCalc;
      sourceSentence: string;
      a: number;
      b: number;
      aUnit: string;
      bUnit: string;
      freqConcept?: FreqConceptName;
      freqOriginal?: FreqMetrics;
      freqUnit?: string;
    };

type FreqConceptName = '命中' | '误报' | '漏提醒' | '未提醒';

const FREQ_CONCEPT_FORMULAS: Record<
  FreqConceptName,
  { minuendLabel: string; subtrahendLabel: string }
> = {
  命中: { minuendLabel: '提醒总数', subtrahendLabel: '误报' },
  误报: { minuendLabel: '提醒总数', subtrahendLabel: '命中' },
  漏提醒: { minuendLabel: '真实问题总数', subtrahendLabel: '命中' },
  未提醒: { minuendLabel: '总记录数', subtrahendLabel: '提醒总数' },
};

function relationScore(
  record: WrongAnswerRecord,
  sentence: string,
  labels: string[],
  resultLabel: string | undefined,
  sameChunk: boolean,
): number {
  let score = 0;
  const concept = normalizeReviewText(record.concept);
  const quote = normalizeReviewText(record.quote);
  const normSentence = normalizeReviewText(sentence);
  if (resultLabel) {
    const normResult = normalizeReviewText(resultLabel);
    if (normResult && concept && (normResult === concept || concept.includes(normResult) || normResult.includes(concept))) {
      score += 100;
    }
    if (normResult && quote.includes(normResult)) score += 50;
  }
  if (concept && normSentence.includes(concept)) score += 70;
  for (const label of labels) {
    const normLabel = normalizeReviewText(label);
    if (normLabel && quote.includes(normLabel)) score += 20;
  }
  if (score <= 0) return 0;
  return score + (sameChunk ? 10 : 0);
}

function candidateFromOriginalQuestion(
  question: QuizQuestion | null | undefined,
  record: WrongAnswerRecord,
): VariantCandidate | null {
  if (!question || !question.calc) return null;
  const calc = question.calc;
  const quote =
    question.variant?.calcInput ??
    question.sourceQuote ??
    question.citation?.snapshot?.quote ??
    question.citation?.text ??
    record.quote;
  if (calc.kind === 'ratio_percent') {
    const nums = extractLabelValues(quote, calc.numeratorLabel);
    const dens = extractLabelValues(quote, calc.denominatorLabel);
    if (nums.length !== 1 || dens.length !== 1) return null;
    return {
      kind: 'ratio_percent',
      calc: { ...calc, decimals: calc.decimals ?? 1 },
      sourceSentence: splitSentences(quote).find((s) => s.includes(calc.numeratorLabel)) ?? quote,
      n: nums[0],
      d: dens[0],
      nUnit: unitForLabel(quote, calc.numeratorLabel),
      dUnit: unitForLabel(quote, calc.denominatorLabel),
      resultLabel: calc.resultLabel ?? record.concept,
    };
  }
  if (calc.kind === 'fraction_percent') {
    const label = calc.fractionLabel;
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(
      `${escaped}\\s*(?:为|是|约|：|:)?\\s*(\\d+(?:\\.\\d+)?)\\s*[/／]\\s*(\\d+(?:\\.\\d+)?)`,
    );
    const match = quote.normalize('NFKC').match(re);
    if (!match) return null;
    return {
      kind: 'fraction_percent',
      calc: { ...calc, decimals: calc.decimals ?? 1 },
      sourceSentence: splitSentences(quote).find((s) => s.includes(label)) ?? quote,
      n: Number(match[1]),
      d: Number(match[2]),
    };
  }
  if (calc.kind === 'difference') {
    const a = extractLabelValues(quote, calc.minuendLabel);
    const b = extractLabelValues(quote, calc.subtrahendLabel);
    if (a.length !== 1 || b.length !== 1) return null;
    return {
      kind: 'difference',
      calc: { ...calc },
      sourceSentence: splitSentences(quote).find((s) => s.includes(calc.minuendLabel)) ?? quote,
      a: a[0],
      b: b[0],
      aUnit: unitForLabel(quote, calc.minuendLabel) || calc.unit || '',
      bUnit: unitForLabel(quote, calc.subtrahendLabel) || calc.unit || '',
    };
  }
  return null;
}

function candidateFromDocs(
  record: WrongAnswerRecord,
  docs: Doc[],
  chunks: Chunk[],
): VariantCandidate | null {
  const doc = docs.find((item) => item.id === record.docId);
  if (!doc) return null;
  const docChunks = chunks.filter((chunk) => chunk.docId === doc.id);
  const sentences: { text: string; sameChunk: boolean }[] = [];
  if (docChunks.length > 0) {
    for (const chunk of docChunks) {
      for (const sentence of splitSentences(chunk.text)) {
        sentences.push({ text: sentence, sameChunk: chunk.id === record.chunkId });
      }
    }
  } else {
    for (const block of doc.blocks ?? []) {
      if (block.type === 'h') continue;
      for (const sentence of splitSentences(block.text)) {
        sentences.push({ text: sentence, sameChunk: false });
      }
    }
  }
  let best: { candidate: VariantCandidate; score: number } | null = null;
  const consider = (candidate: VariantCandidate, score: number) => {
    if (score <= 0) return;
    if (!best || score > best.score) best = { candidate, score };
  };
  for (const { text, sameChunk } of sentences) {
    const facts = extractLabeledNumbers(text);
    if (facts.length === 0) continue;
    const percentFacts = facts.filter((fact) => fact.unit === '%');
    const plainFacts = facts.filter((fact) => fact.unit !== '%');
    for (const resultFact of percentFacts) {
      for (const numFact of plainFacts) {
        for (const denFact of plainFacts) {
          if (numFact === denFact) continue;
          if (denFact.value === 0) continue;
          const computed = (numFact.value / denFact.value) * 100;
          if (Math.abs(computed - resultFact.value) > 0.051) continue;
          const score = relationScore(
            record,
            text,
            [resultFact.label, numFact.label, denFact.label],
            resultFact.label,
            sameChunk,
          );
          consider(
            {
              kind: 'ratio_percent',
              calc: {
                kind: 'ratio_percent',
                numeratorLabel: numFact.label,
                denominatorLabel: denFact.label,
                resultLabel: resultFact.label,
                decimals: 1,
              },
              sourceSentence: text,
              n: numFact.value,
              d: denFact.value,
              nUnit: numFact.unit,
              dUnit: denFact.unit,
              resultLabel: resultFact.label,
            },
            score,
          );
        }
      }
    }
    // 同一句里的分数百分比（如「良率 447/1000」）
    const fractionRe =
      /([\u4e00-\u9fa5]{2,8})\s*(?:为|是|约|：|:)?\s*(\d+(?:\.\d+)?)\s*[/／]\s*(\d+(?:\.\d+)?)/g;
    for (const match of text.normalize('NFKC').matchAll(fractionRe)) {
      const label = match[1].replace(/[为是约]+$/u, '').trim();
      const n = Number(match[2]);
      const d = Number(match[3]);
      if (!label || label.length < 2) continue;
      if (!Number.isFinite(n) || !Number.isFinite(d)) continue;
      const score = relationScore(record, text, [label], label, sameChunk);
      consider(
        {
          kind: 'fraction_percent',
          calc: { kind: 'fraction_percent', fractionLabel: label, decimals: 1 },
          sourceSentence: text,
          n,
          d,
        },
        score,
      );
    }
  }
  const finalBest = best as { candidate: VariantCandidate; score: number } | null;
  return finalBest ? finalBest.candidate : null;
}

function candidateFromFreqConcept(
  record: WrongAnswerRecord,
  docs: Doc[],
): VariantCandidate | null {
  const concept = compact(record.concept) as FreqConceptName;
  if (!(concept in FREQ_CONCEPT_FORMULAS)) return null;
  const scan = scanFreqDeduceSource(
    docs,
    docs.map((doc) => doc.id),
  );
  if (scan.status !== 'ready') return null;
  const source: FreqSource = scan.source;
  const metrics = computeFreqMetrics(source, source.baseline);
  const formulas = FREQ_CONCEPT_FORMULAS[concept];
  const pair =
    concept === '命中'
      ? { a: metrics.alertTotal, b: metrics.fp }
      : concept === '误报'
        ? { a: metrics.alertTotal, b: metrics.hit }
        : concept === '漏提醒'
          ? { a: metrics.problemTotal, b: metrics.hit }
          : { a: metrics.total, b: metrics.alertTotal };
  if (!Number.isFinite(pair.a) || !Number.isFinite(pair.b)) return null;
  return {
    kind: 'difference',
    calc: {
      kind: 'difference',
      minuendLabel: formulas.minuendLabel,
      subtrahendLabel: formulas.subtrahendLabel,
      unit: source.unit,
    },
    sourceSentence: record.quote,
    a: pair.a,
    b: pair.b,
    aUnit: source.unit,
    bUnit: source.unit,
    freqConcept: concept,
    freqOriginal: metrics,
    freqUnit: source.unit,
  };
}

function buildFreqConceptVariant(
  candidate: Extract<VariantCandidate, { kind: 'difference' }>,
  seed: number,
): {
  calcInput: string;
  changedValues: QuizVariantChange[];
  originalSignature: string;
  variantSignature: string;
  stem: string;
} | null {
  const concept = candidate.freqConcept;
  const original = candidate.freqOriginal;
  const unit = candidate.freqUnit ?? candidate.calc.unit ?? '';
  if (!concept || !original) return null;
  let state =
    (seed ^
      Math.imul(original.total + 1, 2654435761) ^
      Math.imul(original.problemTotal + 3, 2246822519) ^
      Math.imul(original.hit + 5, 3266489917) ^
      Math.imul(original.fp + 7, 668265263) ^
      Math.imul(original.missed + 11, 374761393)) >>>
    0;
  const next = () => {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x21f0aaad);
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97);
    z = z ^ (z >>> 15);
    return (z >>> 0) / 4294967296;
  };
  const originalAnswer =
    concept === '命中'
      ? original.hit
      : concept === '误报'
        ? original.fp
        : concept === '漏提醒'
          ? original.missed
          : original.unreminded;
  for (let attempt = 0; attempt < 18; attempt += 1) {
    const total = Math.max(original.total + 9, 12) + Math.floor(next() * 320);
    const maxProblem = Math.max(5, total - 8);
    const problemTotal = Math.min(
      maxProblem,
      Math.max(original.problemTotal + 4, 5) + Math.floor(next() * 140),
    );
    const hit = 2 + Math.floor(next() * Math.max(1, problemTotal - 3));
    const missed = problemTotal - hit;
    const maxFp = Math.max(1, total - problemTotal - 3);
    const fp = 1 + Math.floor(next() * Math.min(maxFp, 160));
    const alertTotal = hit + fp;
    const unreminded = total - alertTotal;
    const trueNeg = unreminded - missed;
    const counts: Record<FreqConceptName, number> = {
      命中: hit,
      误报: fp,
      漏提醒: missed,
      未提醒: unreminded,
    };
    if (
      ![total, problemTotal, hit, fp, missed, alertTotal, unreminded, trueNeg].every(
        (value) => Number.isInteger(value) && value > 0,
      )
    ) {
      continue;
    }
    if (hit > problemTotal || alertTotal > total) continue;
    if (hit + missed !== problemTotal || hit + fp !== alertTotal) continue;
    if (trueNeg <= 0 || unreminded <= 0) continue;
    const result = counts[concept];
    if (result < 1 || result === originalAnswer) continue;
    const pair =
      concept === '命中'
        ? { a: alertTotal, b: fp }
        : concept === '误报'
          ? { a: alertTotal, b: hit }
          : concept === '漏提醒'
            ? { a: problemTotal, b: hit }
            : { a: total, b: alertTotal };
    if (result === pair.a || result === pair.b) continue;
    if (pair.a === candidate.a && pair.b === candidate.b) continue;
    const { minuendLabel, subtrahendLabel } = FREQ_CONCEPT_FORMULAS[concept];
    const calcInput = `${minuendLabel}为 ${pair.a}${unit ? ` ${unit}` : ''}，${subtrahendLabel}为 ${pair.b}${unit ? ` ${unit}` : ''}`;
    const unitText = unit ?? '';
    const stem =
      concept === '命中'
        ? `换一组记录：规则一共提醒了 ${pair.a} ${unitText}，其中误报 ${pair.b} ${unitText}。按原句的口径，命中是多少${unitText}？`
        : concept === '误报'
          ? `换一组记录：规则一共提醒了 ${pair.a} ${unitText}，其中命中 ${pair.b} ${unitText}。按原句的口径，误报是多少${unitText}？`
          : concept === '漏提醒'
            ? `换一组记录：真实情况一共 ${pair.a} ${unitText}，规则命中 ${pair.b} ${unitText}。按原句的口径，漏提醒是多少${unitText}？`
            : `换一组记录：一共记录了 ${pair.a} ${unitText}，规则提醒了 ${pair.b} ${unitText}。按原句的口径，未提醒是多少${unitText}？`;
    const answerText = unitText ? `${result} ${unitText}` : String(result);
    if (stem.includes(answerText)) continue;
    const changedValues: QuizVariantChange[] = [
      { label: minuendLabel, from: candidate.a, to: pair.a, ...(unit ? { unit } : {}) },
      { label: subtrahendLabel, from: candidate.b, to: pair.b, ...(unit ? { unit } : {}) },
      {
        label: '总记录数',
        from: original.total,
        to: total,
        ...(unit ? { unit } : {}),
      },
      {
        label: '真实问题总数',
        from: original.problemTotal,
        to: problemTotal,
        ...(unit ? { unit } : {}),
      },
      {
        label: '命中',
        from: original.hit,
        to: hit,
        ...(unit ? { unit } : {}),
      },
      {
        label: '误报',
        from: original.fp,
        to: fp,
        ...(unit ? { unit } : {}),
      },
      {
        label: '漏提醒',
        from: original.missed,
        to: missed,
        ...(unit ? { unit } : {}),
      },
      {
        label: '未提醒',
        from: original.unreminded,
        to: unreminded,
        ...(unit ? { unit } : {}),
      },
    ];
    return {
      calcInput,
      changedValues,
      originalSignature: `difference|${minuendLabel}=${candidate.a}|${subtrahendLabel}=${candidate.b}`,
      variantSignature: `freq-difference|${concept}|${minuendLabel}=${pair.a}|${subtrahendLabel}=${pair.b}|${total}|${problemTotal}`,
      stem,
    };
  }
  return null;
}

function originalCandidateValue(candidate: VariantCandidate): string {
  if (candidate.kind === 'ratio_percent') {
    if (candidate.d === 0) return '条件未定义';
    return `${((candidate.n / candidate.d) * 100).toFixed(candidate.calc.decimals ?? 1)}%`;
  }
  if (candidate.kind === 'fraction_percent') {
    if (candidate.d === 0) return '条件未定义';
    return `${((candidate.n / candidate.d) * 100).toFixed(candidate.calc.decimals ?? 1)}%`;
  }
  const diff = candidate.a - candidate.b;
  const decimals = candidate.calc.decimals;
  const formatted =
    decimals !== undefined
      ? diff.toFixed(decimals)
      : Number.isInteger(diff)
        ? String(diff)
        : String(Math.round(diff * 1000) / 1000);
  const unit = candidate.calc.unit ?? '';
  if (!unit) return formatted;
  if (unit === '%' || unit === '‰' || unit === '℃' || unit === '°C') return `${formatted}${unit}`;
  return `${formatted} ${unit}`;
}

function buildVariantNumbers(
  candidate: VariantCandidate,
  seed: number,
  forceZero: boolean,
): {
  calcInput: string;
  changedValues: QuizVariantChange[];
  originalSignature: string;
  variantSignature: string;
  stem: string;
} | null {
  if (candidate.kind === 'ratio_percent') {
    const { calc, n: origN, d: origD, nUnit, dUnit, resultLabel } = candidate;
    const changedValues: QuizVariantChange[] = [];
    let newD = 0;
    let newN = 0;
    if (forceZero) {
      newD = 0;
      newN = Math.max(1, Math.round(Math.abs(origN)) + 19 + (seed % 31));
      if (newN === Math.round(origN)) newN += 7;
    } else {
      const baseD = origD > 0 ? Math.round(origD) : 100;
      newD = Math.max(1, baseD + 21 + (seed % 47));
      if (newD === origD) newD += 11;
      const baseN = origN > 0 ? Math.round(origN) : Math.max(1, Math.round(newD / 2));
      newN = Math.max(1, baseN + 13 + ((seed >>> 3) % 37));
      if (newN === origN) newN += 9;
      let guard = 0;
      while (
        Math.abs((newN / newD) * 100 - (origD === 0 ? -999 : (origN / origD) * 100)) <= 0.06 &&
        guard < 12
      ) {
        newN += 5;
        guard += 1;
      }
    }
    changedValues.push(
      { label: calc.numeratorLabel, from: origN, to: newN, ...(nUnit ? { unit: nUnit } : {}) },
      { label: calc.denominatorLabel, from: origD, to: newD, ...(dUnit ? { unit: dUnit } : {}) },
    );
    const calcInput = `${calc.numeratorLabel}为 ${formatQuantity(newN, nUnit)}，${calc.denominatorLabel}为 ${formatQuantity(newD, dUnit)}`;
    const decimals = calc.decimals ?? 1;
    const stem = forceZero
      ? `变式条件：已知${calc.numeratorLabel}为 ${formatQuantity(newN, nUnit)}、${calc.denominatorLabel}为 0${dUnit ? ` ${dUnit}` : ''}，此时按同一口径${resultLabel}应写成什么？`
      : `变式重算：已知${calc.numeratorLabel}为 ${formatQuantity(newN, nUnit)}、${calc.denominatorLabel}为 ${formatQuantity(newD, dUnit)}，按同一口径计算${resultLabel}是多少（保留 ${decimals} 位小数）？`;
    const originalSignature = `ratio|${calc.numeratorLabel}=${origN}|${calc.denominatorLabel}=${origD}`;
    const variantSignature = `ratio|${calc.numeratorLabel}=${newN}|${calc.denominatorLabel}=${newD}|${resultLabel}`;
    return { calcInput, changedValues, originalSignature, variantSignature, stem };
  }
  if (candidate.kind === 'fraction_percent') {
    const { calc, n: origN, d: origD } = candidate;
    const newN = Math.max(1, Math.round(Math.abs(origN)) + 17 + (seed % 29));
    const newD = forceZero
      ? 0
      : Math.max(1, Math.round(Math.abs(origD)) + 25 + ((seed >>> 2) % 43));
    const label = calc.fractionLabel;
    const calcInput = forceZero
      ? `${label} 的分子为 ${newN}，分母为 0`
      : `${label} ${newN}/${newD}`;
    // 受控计算器对 fraction_percent 只识别「标签 n/d」形式；分母为 0 时也使用该形式
    const effectiveInput = forceZero ? `${label} ${newN}/0` : calcInput;
    const decimals = calc.decimals ?? 1;
    const stem = forceZero
      ? `变式条件：已知${label}的分子为 ${newN}、分母为 0，此时按同一口径${label}应写成什么？`
      : `变式重算：已知${label}为 ${newN}/${newD}，按同一口径换算为百分比是多少（保留 ${decimals} 位小数）？`;
    const changedValues: QuizVariantChange[] = [
      { label: `${label}·分子`, from: origN, to: newN },
      { label: `${label}·分母`, from: origD, to: newD },
    ];
    return {
      calcInput: effectiveInput,
      changedValues,
      originalSignature: `fraction|${label}=${origN}/${origD}`,
      variantSignature: `fraction|${label}=${newN}/${newD}`,
      stem,
    };
  }
  if (candidate.freqConcept) {
    return buildFreqConceptVariant(candidate, seed);
  }
  const { calc, a: origA, b: origB, aUnit, bUnit } = candidate;
  const newA = Math.round(origA) + 17 + (seed % 31);
  const newB = Math.round(origB) + 9 + ((seed >>> 2) % 19);
  const calcInput = `${calc.minuendLabel}为 ${formatQuantity(newA, aUnit)}，${calc.subtrahendLabel}为 ${formatQuantity(newB, bUnit)}`;
  const resultLabel = `${calc.minuendLabel}与${calc.subtrahendLabel}的差`;
  const unitHint = calc.unit ? `（单位：${calc.unit}）` : '';
  const stem = `变式重算：已知${calc.minuendLabel}为 ${formatQuantity(newA, aUnit)}、${calc.subtrahendLabel}为 ${formatQuantity(newB, bUnit)}，${resultLabel}是多少${unitHint}？`;
  const changedValues: QuizVariantChange[] = [
    { label: calc.minuendLabel, from: origA, to: newA, ...(aUnit ? { unit: aUnit } : {}) },
    { label: calc.subtrahendLabel, from: origB, to: newB, ...(bUnit ? { unit: bUnit } : {}) },
  ];
  return {
    calcInput,
    changedValues,
    originalSignature: `difference|${calc.minuendLabel}=${origA}|${calc.subtrahendLabel}=${origB}`,
    variantSignature: `difference|${calc.minuendLabel}=${newA}|${calc.subtrahendLabel}=${newB}`,
    stem,
  };
}

function buildCitationForRecord(
  record: WrongAnswerRecord,
  doc: Doc,
  chunk: Chunk | undefined,
  originalQuestion: QuizQuestion | null | undefined,
): Citation {
  const revision = sourceRevisionOf(doc);
  const heading = record.heading ?? chunk?.heading ?? originalQuestion?.citation.heading ?? '';
  return {
    index: originalQuestion?.citation.index ?? 1,
    chunkId: record.chunkId ?? chunk?.id ?? '',
    docId: record.docId,
    docTitle: record.docTitle,
    heading,
    text: chunk?.text ?? record.quote,
    docType: doc.type,
    revisionNo: record.revisionNo ?? revision.revisionNo,
    snapshot: {
      docId: record.docId,
      chunkId: record.chunkId ?? chunk?.id ?? '',
      docTitle: record.docTitle,
      docType: doc.type,
      heading,
      revisionId: record.revisionId ?? revision.revisionId,
      revisionNo: record.revisionNo ?? revision.revisionNo,
      quote: record.quote,
    },
  };
}

export interface ConceptVariantInput {
  record: WrongAnswerRecord;
  originalQuestion?: QuizQuestion | null;
  docs: Doc[];
  chunks: Chunk[];
  now: number;
  seedNonce?: number;
  forRecheck?: boolean;
  excludeSignatures?: string[];
  excludeAnswerTexts?: string[];
  excludeStems?: string[];
  excludeIds?: string[];
}

export interface ConceptVariantResult {
  enabled: boolean;
  reason?: string;
  question?: QuizQuestion;
  meta?: QuizVariantMeta;
  checks?: QuizCheck[];
}

export function buildConceptVariant(input: ConceptVariantInput): ConceptVariantResult {
  const { record, originalQuestion, docs, chunks, now } = input;
  const doc = docs.find((item) => item.id === record.docId);
  if (!doc) {
    return { enabled: false, reason: '来源资料已移除，变式入口已禁用' };
  }
  const currentRevision = sourceRevisionOf(doc);
  const recordRevision = record.revisionId ?? originalQuestion?.citation.snapshot?.revisionId;
  if (recordRevision && currentRevision.revisionId !== recordRevision) {
    return {
      enabled: false,
      reason: `来源版本已变化（当前 v${currentRevision.revisionNo}，原记录 v${record.revisionNo ?? '?'}），变式入口已禁用`,
    };
  }
  if (!record.valid || !record.sameRevision || !record.anchor) {
    return {
      enabled: false,
      reason: record.invalidReason ?? '同版原句不可定位，变式入口已禁用',
    };
  }
  const chunk = chunks.find(
    (item) => item.id === (record.chunkId ?? originalQuestion?.citation.chunkId ?? ''),
  );
  const candidate =
    candidateFromOriginalQuestion(originalQuestion, record) ??
    candidateFromDocs(record, docs, chunks) ??
    candidateFromFreqConcept(record, docs);
  if (!candidate) {
    return {
      enabled: false,
      reason: '同一概念缺少可受控重算的数值或条件，变式入口已禁用（不会只调换选项）',
    };
  }
  const forceZero =
    record.cause.kind === 'condition' ||
    record.questionType === 'conditional' ||
    originalQuestion?.type === 'conditional' ||
    /(?:条件未定义|分母为\s*0|分母为0)/.test(
      `${record.concept} ${record.quote} ${record.standardAnswerLabel} ${originalQuestion?.stem ?? ''}`,
    );
  const originalValue = originalCandidateValue(candidate);
  const normalizedQuote = normalizeReviewText(record.quote);
  const sourceOk = Boolean(
    normalizedQuote &&
      (normalizeReviewText(chunk?.text ?? '').includes(normalizedQuote) ||
        normalizeReviewText(doc.readerText ?? '').includes(normalizedQuote)),
  );
  if (!sourceOk) {
    return { enabled: false, reason: '同版原句在当前资料中无法定位，变式入口已禁用' };
  }
  const excludeSignatures = new Set(input.excludeSignatures ?? []);
  const excludeAnswers = new Set(
    (input.excludeAnswerTexts ?? []).map((item) => normalizeReviewText(item)),
  );
  const excludeStems = new Set(input.excludeStems ?? []);
  const excludeIds = new Set(input.excludeIds ?? []);
  const baseNonce = input.seedNonce ?? 0;
  let lastReason = '未能生成不同于已看内容的受控变式，请先复习原句';
  for (let step = 0; step < 24; step += 1) {
    const nonce = baseNonce + step;
    const seed = hashString(`${record.id}|${record.concept}|${record.reviewKey}|${nonce}`);
    const built = buildVariantNumbers(candidate, seed, forceZero);
    if (!built) continue;
    if (built.variantSignature === built.originalSignature) continue;
    if (excludeSignatures.has(built.variantSignature)) continue;
    if (excludeStems.has(built.stem)) continue;
    const evaluation = evaluateQuizCalc(candidate.calc, built.calcInput);
    if (!evaluation.ok || !evaluation.value) {
      lastReason = `受控重算未通过：${evaluation.detail}`;
      continue;
    }
    if (!forceZero && evaluation.value === originalValue) continue;
    if (
      !forceZero &&
      candidate.kind !== 'difference' &&
      evaluation.value === record.standardAnswerLabel
    ) {
      continue;
    }
    if (!forceZero && excludeAnswers.has(normalizeReviewText(evaluation.value))) continue;
    if (built.stem.includes(evaluation.value)) continue;
    const questionId = `qvar-${input.forRecheck ? 'recheck' : 'variant'}-${hashString(record.reviewKey).toString(36)}-${now}-${nonce}`;
    if (excludeIds.has(questionId)) continue;
    const meta: QuizVariantMeta = {
      source: 'concept_calc_variant',
      concept: record.concept,
      kind: forceZero ? 'conditional' : 'numeric',
      baseQuestionId: originalQuestion?.id ?? record.questionId,
      baseAttemptId: originalQuestion ? record.attemptId : undefined,
      baseAnswerText: originalQuestion?.answerText ?? record.standardAnswerLabel,
      calcKind: candidate.calc.kind,
      calcInput: built.calcInput,
      calcDetail: evaluation.detail,
      changedValues: built.changedValues,
      originalSignature: built.originalSignature,
      variantSignature: built.variantSignature,
      generatedAt: now,
      ...(input.forRecheck ? { isRecheck: true } : {}),
    };
    const citation = buildCitationForRecord(record, doc, chunk, originalQuestion);
    const tolerance =
      candidate.kind === 'difference' ? 1e-6 : 0.05;
    const conditionLabels =
      candidate.kind === 'ratio_percent'
        ? [candidate.calc.numeratorLabel, candidate.calc.denominatorLabel]
        : candidate.kind === 'fraction_percent'
          ? [candidate.calc.fractionLabel]
          : [candidate.calc.minuendLabel, candidate.calc.subtrahendLabel];
    const draft: QuizQuestion = {
      id: questionId,
      type: forceZero ? 'conditional' : 'numeric',
      difficulty: originalQuestion?.difficulty ?? 'medium',
      stem: built.stem,
      options: [],
      answer: -1,
      answerText: evaluation.value,
      acceptedAnswers: [evaluation.value],
      tolerance,
      explanation: `受控重算：${evaluation.detail}。原句口径：${record.quote}`,
      citation,
      sourceQuote: record.quote,
      conditions: Array.from(new Set(conditionLabels)),
      calc: candidate.calc,
      subject: record.concept,
      weakSegmentId: `wrong-variant:${record.reviewKey}`,
      variant: meta,
    };
    const checks: QuizCheck[] = [
      {
        key: 'conditions',
        label: '变式条件完整',
        status: built.changedValues.length > 0 ? 'pass' : 'fail',
        detail:
          built.changedValues.length > 0
            ? `已替换为新的数值/条件：${built.calcInput}`
            : '缺少变式条件',
        ...(built.changedValues.length > 0 ? {} : { issue: 'missing_premise' as const }),
      },
      {
        key: 'calculation',
        label: '受控重算一致',
        status: isQuizAnswerCorrect(draft, evaluation.value) ? 'pass' : 'fail',
        detail: `受控计算：${evaluation.detail}`,
        ...(isQuizAnswerCorrect(draft, evaluation.value)
          ? {}
          : { issue: 'calc_mismatch' as const }),
      },
      {
        key: 'unique_answer',
        label: '答案唯一',
        status: draft.options.length === 0 && Boolean(evaluation.value) ? 'pass' : 'fail',
        detail:
          draft.options.length === 0
            ? '无数值选项，答案由受控计算唯一确定'
            : '变式不应依赖选项排列',
        ...(draft.options.length === 0 && evaluation.value
          ? {}
          : { issue: 'ambiguous' as const }),
      },
      {
        key: 'distractors',
        label: '不靠调换选项',
        status: draft.options.length === 0 ? 'pass' : 'fail',
        detail: '变式不生成干扰选项，而是更换数值/条件后由受控计算器重算',
        ...(draft.options.length === 0
          ? {}
          : { issue: 'duplicate_distractor' as const }),
      },
      {
        key: 'source',
        label: '同版原句可回',
        status: sourceOk ? 'pass' : 'fail',
        detail: sourceOk
          ? `同版 v${citation.snapshot?.revisionNo ?? record.revisionNo ?? '?'} 原句可定位：${record.docTitle}`
          : '来源版本不一致或原句缺失',
        ...(sourceOk ? {} : { issue: 'source_invalid' as const }),
      },
    ];
    draft.checks = checks;
    if (!checks.every((check) => check.status === 'pass')) {
      lastReason = checks.find((check) => check.status !== 'pass')?.detail ?? lastReason;
      continue;
    }
    return { enabled: true, question: draft, meta, checks };
  }
  return { enabled: false, reason: lastReason };
}

// ============ 再错提示：相邻原句或换角度提示 ============

function adjacentQuoteForRecord(record: WrongAnswerRecord, docs: Doc[]): string | null {
  const doc = docs.find((item) => item.id === record.docId);
  if (!doc || !record.anchor) return null;
  if (sourceRevisionOf(doc).revisionId !== record.anchor.revisionId) return null;
  const anchor = record.anchor;
  const originalNorm = normalizeReviewText(record.quote);
  const blocks = (doc.blocks ?? []).filter(
    (block) => block.type !== 'h' && compact(block.text).length > 0,
  );
  if (blocks.length > 0) {
    let currentIndex = blocks.findIndex(
      (block) => block.end > anchor.start && block.start < anchor.end,
    );
    if (currentIndex < 0 && originalNorm) {
      currentIndex = blocks.findIndex((block) =>
        normalizeReviewText(block.text).includes(originalNorm),
      );
    }
    if (currentIndex >= 0) {
      const neighbors = [blocks[currentIndex + 1], blocks[currentIndex - 1]].filter(Boolean);
      for (const neighbor of neighbors) {
        const text = compact(neighbor.text);
        if (text && normalizeReviewText(text) !== originalNorm) {
          return text.length > 160 ? `${text.slice(0, 160)}…` : text;
        }
      }
    }
  }
  // 无块结构时按同版 readerText 前后句兜底
  const sentences = splitSentences(doc.readerText ?? '');
  const index = sentences.findIndex(
    (sentence) => normalizeReviewText(sentence).includes(originalNorm) || originalNorm.includes(normalizeReviewText(sentence)),
  );
  if (index >= 0) {
    for (const candidate of [sentences[index + 1], sentences[index - 1]]) {
      if (candidate && normalizeReviewText(candidate) !== originalNorm) {
        return candidate.length > 160 ? `${candidate.slice(0, 160)}…` : candidate;
      }
    }
  }
  return null;
}

function angleHintFor(record: WrongAnswerRecord): string {
  if (record.cause.kind === 'arithmetic') {
    return '换角度：先把题干里的已知量重新代入受控算式，核对分母条件、单位与保留位数；不要只比较选项。';
  }
  if (record.cause.kind === 'condition') {
    return '换角度：先圈出题干的前提条件，再反问自己「条件改变后结论还成立吗」，最后代回受控重算核对。';
  }
  return '换角度：回到原文定义，逐词核对定义中的对象、计算关系与适用范围，再对照题干条件。';
}

export function buildSecondWrongHint(input: {
  record: WrongAnswerRecord;
  docs: Doc[];
  chunks?: Chunk[];
}): VariantHint {
  const adjacent = adjacentQuoteForRecord(input.record, input.docs);
  if (adjacent) {
    return { kind: 'adjacent_quote', label: '相邻原句', text: adjacent, quote: adjacent };
  }
  return { kind: 'angle_hint', label: '换角度提示', text: angleHintFor(input.record) };
}

// ============ +24 小时到期、未看过答案的复查题 ============

export interface RecheckTaskInput {
  record: WrongAnswerRecord;
  originalQuestion?: QuizQuestion | null;
  docs: Doc[];
  chunks: Chunk[];
  attempts?: QuizAttempt[];
  resolvedAt: number;
  sourceAttemptId?: string;
  sourceVariantQuestionId?: string;
}

export interface RecheckTaskResult {
  enabled: boolean;
  reason?: string;
  task?: ReviewRecheckTask;
  checks?: QuizCheck[];
}

function collectSeenForConcept(
  record: WrongAnswerRecord,
  attempts: QuizAttempt[],
): {
  signatures: string[];
  answers: string[];
  stems: string[];
  ids: string[];
} {
  const signatures: string[] = [];
  const answers: string[] = [record.standardAnswerLabel, record.explanation].filter(Boolean);
  const stems: string[] = [record.stem].filter(Boolean);
  const ids: string[] = [record.questionId].filter(Boolean);
  const conceptNorm = normalizeReviewText(record.concept);
  const quoteNorm = normalizeReviewText(record.quote);
  for (const attempt of attempts ?? []) {
    for (const question of attempt.questions ?? []) {
      if (!question) continue;
      const sameConcept =
        (question.subject && normalizeReviewText(question.subject) === conceptNorm) ||
        (question.sourceQuote && normalizeReviewText(question.sourceQuote) === quoteNorm) ||
        (question.variant && normalizeReviewText(question.variant.concept) === conceptNorm);
      if (!sameConcept && record.questionId !== question.id) continue;
      ids.push(question.id);
      stems.push(question.stem);
      if (question.variant?.variantSignature) signatures.push(question.variant.variantSignature);
      const standard = standardAnswerOf(question);
      if (standard.label) answers.push(standard.label);
      if (question.answerText) answers.push(question.answerText);
    }
  }
  return {
    signatures: Array.from(new Set(signatures)),
    answers: Array.from(new Set(answers)),
    stems: Array.from(new Set(stems)),
    ids: Array.from(new Set(ids)),
  };
}

export function buildReviewRecheckTask(input: RecheckTaskInput): RecheckTaskResult {
  const { record, docs, chunks, resolvedAt } = input;
  if (!Number.isFinite(resolvedAt)) {
    return { enabled: false, reason: '缺少有效的解除时间，无法生成隔日复查题' };
  }
  const seen = collectSeenForConcept(record, input.attempts ?? []);
  let lastReason = '未能生成未看过答案的复查题';
  for (let offset = 0; offset < 6; offset += 1) {
    const variant = buildConceptVariant({
      record,
      originalQuestion: input.originalQuestion ?? null,
      docs,
      chunks,
      now: resolvedAt,
      seedNonce: 101 + offset * 29,
      forRecheck: true,
      excludeSignatures: seen.signatures,
      excludeAnswerTexts: seen.answers,
      excludeStems: seen.stems,
      excludeIds: seen.ids,
    });
    if (!variant.enabled || !variant.question || !variant.meta) {
      lastReason = variant.reason ?? lastReason;
      continue;
    }
    const question: QuizQuestion = {
      ...variant.question,
      variant: { ...variant.meta, isRecheck: true },
    };
    const dueAt = resolvedAt + RECHECK_DELAY_MS;
    const task: ReviewRecheckTask = {
      id: `recheck-${hashString(record.reviewKey).toString(36)}-${resolvedAt}`,
      notebookId: record.notebookId,
      reviewKey: record.reviewKey,
      concept: record.concept,
      docId: record.docId,
      docTitle: record.docTitle,
      ...(record.revisionId ? { revisionId: record.revisionId } : {}),
      ...(typeof record.revisionNo === 'number' ? { revisionNo: record.revisionNo } : {}),
      ...(record.chunkId ? { chunkId: record.chunkId } : {}),
      ...(record.heading ? { heading: record.heading } : {}),
      quote: record.quote,
      origin: 'variant_resolved',
      createdAt: resolvedAt,
      dueAt,
      ...(input.sourceAttemptId ? { sourceAttemptId: input.sourceAttemptId } : {}),
      ...(input.sourceVariantQuestionId
        ? { sourceVariantQuestionId: input.sourceVariantQuestionId }
        : {}),
      question,
    };
    return { enabled: true, task, checks: variant.checks };
  }
  return { enabled: false, reason: lastReason };
}

export interface RecheckAvailability {
  state: 'locked' | 'due' | 'answered';
  canOpen: boolean;
  dueAt: number;
  remainingMs: number;
  label: string;
}

export interface RecheckLockedView {
  state: 'locked';
  taskId: string;
  dueAt: number;
  remainingMs: number;
  canOpen: false;
  message: string;
}

export interface RecheckDueView {
  state: 'due';
  taskId: string;
  dueAt: number;
  remainingMs: 0;
  canOpen: true;
  question: RecheckQuestionView;
}

export interface RecheckAnsweredView {
  state: 'answered';
  taskId: string;
  dueAt: number;
  remainingMs: 0;
  canOpen: false;
  result: RecheckResultView;
}

export type RecheckPublicView = RecheckLockedView | RecheckDueView | RecheckAnsweredView;

export function getRecheckAvailability(
  task: ReviewRecheckTask,
  clockOrNow: IsolatedClock | number,
): RecheckAvailability {
  const now = resolveNow(clockOrNow);
  const remainingMs = Math.max(0, task.dueAt - now);
  if (task.answeredAt !== undefined) {
    return {
      state: 'answered',
      canOpen: false,
      dueAt: task.dueAt,
      remainingMs: 0,
      label: '已提交复查',
    };
  }
  if (now < task.dueAt) {
    const hours = Math.ceil(remainingMs / 3600000);
    return {
      state: 'locked',
      canOpen: false,
      dueAt: task.dueAt,
      remainingMs,
      label: `未到期（约剩 ${hours} 小时）· 到期前不显示题目与答案`,
    };
  }
  return {
    state: 'due',
    canOpen: true,
    dueAt: task.dueAt,
    remainingMs: 0,
    label: '复查题已到期，可作答',
  };
}

function publicQuestionView(question: QuizQuestion): RecheckQuestionView {
  return {
    id: question.id,
    type: question.type ?? (question.options.length > 0 ? 'cloze' : 'numeric'),
    stem: question.stem,
    options: [...question.options],
  };
}

export function getRecheckResultView(task: ReviewRecheckTask): RecheckResultView | null {
  if (task.answeredAt === undefined) return null;
  const question = task.question;
  let controlledDetail = question.variant?.calcDetail ?? '';
  if (question.calc && question.variant?.calcInput) {
    const evaluation = evaluateQuizCalc(question.calc, question.variant.calcInput);
    if (evaluation.detail) controlledDetail = evaluation.detail;
  }
  const answerText =
    question.answerText ??
    (question.options.length > 0 && typeof question.answer === 'number'
      ? question.options[question.answer] ?? ''
      : '');
  return {
    correct: Boolean(task.correct),
    answerText,
    explanation: question.explanation,
    controlledDetail,
    submittedAt: task.answeredAt,
    userAnswer: task.userAnswer ?? '',
  };
}

export function getRecheckPublicView(
  task: ReviewRecheckTask,
  clockOrNow: IsolatedClock | number,
): RecheckPublicView {
  const availability = getRecheckAvailability(task, clockOrNow);
  if (availability.state === 'locked') {
    return {
      state: 'locked',
      taskId: task.id,
      dueAt: task.dueAt,
      remainingMs: availability.remainingMs,
      canOpen: false,
      message: `尚未到期，约剩 ${Math.ceil(availability.remainingMs / 3600000)} 小时；到期前不显示复查题与答案。`,
    };
  }
  if (availability.state === 'answered') {
    return {
      state: 'answered',
      taskId: task.id,
      dueAt: task.dueAt,
      remainingMs: 0,
      canOpen: false,
      result: getRecheckResultView(task)!,
    };
  }
  return {
    state: 'due',
    taskId: task.id,
    dueAt: task.dueAt,
    remainingMs: 0,
    canOpen: true,
    question: publicQuestionView(task.question),
  };
}

export interface RecheckSubmitResult {
  ok: boolean;
  reason?: string;
  alreadyAnswered?: boolean;
  task: ReviewRecheckTask;
  result?: RecheckResultView;
}

function isAnsweredForRecheck(question: QuizQuestion, answer: QuizAnswer | undefined): boolean {
  if (answer === undefined || answer === null) return false;
  if (question.options.length > 0) {
    return (
      typeof answer === 'number' &&
      Number.isInteger(answer) &&
      answer >= 0 &&
      answer < question.options.length
    );
  }
  return typeof answer === 'string' && answer.trim().length > 0;
}

export function submitRecheckAnswer(
  task: ReviewRecheckTask,
  answer: QuizAnswer,
  clockOrNow: IsolatedClock | number,
): RecheckSubmitResult {
  const now = resolveNow(clockOrNow);
  if (task.answeredAt !== undefined) {
    return {
      ok: true,
      alreadyAnswered: true,
      task,
      result: getRecheckResultView(task)!,
    };
  }
  if (now < task.dueAt) {
    return {
      ok: false,
      reason: '尚未到期，不提前作答或显示答案',
      task,
    };
  }
  if (!isAnsweredForRecheck(task.question, answer)) {
    return { ok: false, reason: '请先填写或选择答案', task };
  }
  const correct = isQuizAnswerCorrect(task.question, answer);
  const updated: ReviewRecheckTask = {
    ...task,
    answeredAt: now,
    userAnswer: answer,
    correct,
  };
  return { ok: true, task: updated, result: getRecheckResultView(updated)! };
}

// ============ 仅测试记录：隔离测试时钟本地导出恢复 ============

const ALLOWED_BUNDLE_KEYS = [
  'kind',
  'schemaVersion',
  'testOnly',
  'simulated',
  'label',
  'exportedAt',
  'records',
];
const ALLOWED_RECORD_KEYS = [
  'recordType',
  'schemaVersion',
  'testOnly',
  'simulated',
  'id',
  'scenario',
  'label',
  'createdAt',
  'concept',
  'docTitle',
  'quote',
  'dueAt',
  'variant',
  'recheck',
  'results',
  'note',
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function validateTestRecord(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(value)) return ['测试记录必须是对象'];
  if (!hasOnlyKeys(value, ALLOWED_RECORD_KEYS)) {
    errors.push('测试记录包含不允许的字段（只允许测试记录字段）');
  }
  if (value.recordType !== 'xunye.review_test_record') errors.push('recordType 不是测试记录');
  if (value.schemaVersion !== 1) errors.push('schemaVersion 必须为 1');
  if (value.testOnly !== true) errors.push('testOnly 必须为 true');
  if (value.simulated !== true) errors.push('simulated 必须为 true');
  if (typeof value.id !== 'string' || !value.id.trim()) errors.push('缺少测试记录 id');
  if (typeof value.label !== 'string' || !value.label.includes('模拟')) {
    errors.push('测试记录必须带模拟标签');
  }
  if (typeof value.note !== 'string' || !value.note.includes('非')) {
    errors.push('测试记录必须声明非隔日实测');
  }
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) {
    errors.push('createdAt 无效');
  }
  if (typeof value.dueAt !== 'number' || !Number.isFinite(value.dueAt)) errors.push('dueAt 无效');
  if (
    typeof value.createdAt === 'number' &&
    typeof value.dueAt === 'number' &&
    value.dueAt - value.createdAt !== RECHECK_DELAY_MS
  ) {
    errors.push('dueAt 必须精确为 createdAt + 24 小时');
  }
  if (!isPlainObject(value.variant) || typeof value.variant.stem !== 'string') {
    errors.push('缺少变式测试记录');
  }
  if (!isPlainObject(value.recheck) || typeof value.recheck.stem !== 'string') {
    errors.push('缺少复查测试记录');
  }
  if (!Array.isArray(value.results) || value.results.length === 0) {
    errors.push('缺少隔离时钟结果记录');
  }
  return errors;
}

function sanitizeTestRecord(record: ReviewTestRecord): ReviewTestRecord {
  const changedValues: QuizVariantChange[] = (record.variant.changedValues ?? []).map((item) => ({
    label: item.label,
    from: item.from,
    to: item.to,
    ...(item.unit !== undefined ? { unit: item.unit } : {}),
  }));
  const results: ReviewTestRecordResult[] = (record.results ?? []).map((item) => ({
    at: item.at,
    phase: item.phase,
    action: item.action,
    observed: item.observed,
    passed: item.passed,
  }));
  return {
    recordType: record.recordType,
    schemaVersion: record.schemaVersion,
    testOnly: record.testOnly,
    simulated: record.simulated,
    id: record.id,
    scenario: record.scenario,
    label: record.label,
    createdAt: record.createdAt,
    concept: record.concept,
    docTitle: record.docTitle,
    quote: record.quote,
    dueAt: record.dueAt,
    variant: {
      questionId: record.variant.questionId,
      stem: record.variant.stem,
      answerText: record.variant.answerText,
      calcDetail: record.variant.calcDetail,
      variantSignature: record.variant.variantSignature,
      changedValues,
    },
    recheck: {
      taskId: record.recheck.taskId,
      questionId: record.recheck.questionId,
      stem: record.recheck.stem,
      dueAt: record.recheck.dueAt,
      beforeDueState: record.recheck.beforeDueState,
      atDueState: record.recheck.atDueState,
      answerText: record.recheck.answerText,
      explanation: record.recheck.explanation,
    },
    results,
    note: record.note,
  };
}

export function serializeReviewTestRecords(
  records: ReviewTestRecord[],
  exportedAt = Date.now(),
): string {
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('至少需要一条隔离测试记录才能导出');
  }
  for (const record of records) {
    const errors = validateTestRecord(record);
    if (errors.length > 0) {
      throw new Error(`只能导出隔离测试记录：${errors.join('；')}`);
    }
  }
  const bundle = {
    kind: 'xunye.review_test_records',
    schemaVersion: 1,
    testOnly: true,
    simulated: true,
    label: SIMULATED_RECORD_LABEL,
    exportedAt,
    records: records.map(sanitizeTestRecord),
  };
  return JSON.stringify(bundle, null, 2);
}

export interface ParseReviewTestRecordsResult {
  ok: boolean;
  records: ReviewTestRecord[];
  errors: string[];
}

export function parseReviewTestRecords(raw: string): ParseReviewTestRecordsResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, records: [], errors: ['不是有效的 JSON 文件'] };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, records: [], errors: ['只接受隔离测试记录信封'] };
  }
  const errors: string[] = [];
  if (!hasOnlyKeys(parsed, ALLOWED_BUNDLE_KEYS)) {
    errors.push('导出文件包含测试记录之外的字段，拒绝恢复');
  }
  if (parsed.kind !== 'xunye.review_test_records') errors.push('不是闪卡复查测试记录文件');
  if (parsed.schemaVersion !== 1) errors.push('schemaVersion 必须为 1');
  if (parsed.testOnly !== true) errors.push('只接受 testOnly 为 true 的测试记录');
  if (parsed.simulated !== true) errors.push('只接受 simulated 为 true 的模拟记录');
  if (typeof parsed.label !== 'string' || !parsed.label.includes('模拟')) {
    errors.push('测试记录信封缺少模拟标签');
  }
  if (typeof parsed.exportedAt !== 'number' || !Number.isFinite(parsed.exportedAt)) {
    errors.push('exportedAt 无效');
  }
  if (!Array.isArray(parsed.records) || parsed.records.length === 0) {
    errors.push('测试记录为空');
  }
  if (Array.isArray(parsed.records)) {
    parsed.records.forEach((record, index) => {
      for (const error of validateTestRecord(record)) {
        errors.push(`第 ${index + 1} 条：${error}`);
      }
    });
  }
  if (errors.length > 0) return { ok: false, records: [], errors };
  const records = (parsed.records as ReviewTestRecord[]).map(sanitizeTestRecord);
  return { ok: true, records, errors: [] };
}

// 内置本地合成样张 + 隔离测试时钟：生成一条真实本地计算的模拟测试记录（不读取真实学习本）
export function runSimulatedReviewScenario(initialNow = 1767225600000): ReviewTestRecord {
  const clock = createIsolatedClock(initialNow);
  const heading = '变式与复查测试样张';
  const conceptSentence = '良率：良品数除以投入总数再乘以 100% 得到的比例。';
  const ratioSentence =
    '当前批次记录良品数 447 件，投入总数 1000 件，测得良率 44.7%。';
  let readerText = heading;
  const blocks: Doc['blocks'] = [{ type: 'h', text: heading, start: 0, end: heading.length }];
  for (const sentence of [conceptSentence, ratioSentence]) {
    readerText += '\n\n' + sentence;
    const start = readerText.length - sentence.length;
    blocks.push({ type: 'p', text: sentence, start, end: start + sentence.length });
  }
  const doc: Doc = {
    id: 'doc-r55-sim',
    title: '变式与复查测试样张（模拟）',
    type: 'md',
    size: 1800,
    addedAt: initialNow,
    source: 'user',
    readerText,
    blocks,
    chunkCount: 1,
    charCount: readerText.length,
    revisionId: 'sim-rev-1',
    revisionNo: 1,
  };
  const chunk: Chunk = {
    id: 'chunk-r55-sim',
    docId: doc.id,
    order: 0,
    heading,
    text: `${conceptSentence}${ratioSentence}`,
    start: blocks[1].start,
    end: blocks[2].end,
    terms: ['良率'],
  };
  const citation: Citation = {
    index: 1,
    chunkId: chunk.id,
    docId: doc.id,
    docTitle: doc.title,
    heading,
    text: chunk.text,
    docType: doc.type,
    revisionNo: 1,
    snapshot: {
      docId: doc.id,
      chunkId: chunk.id,
      docTitle: doc.title,
      docType: doc.type,
      heading,
      revisionId: 'sim-rev-1',
      revisionNo: 1,
      quote: ratioSentence,
    },
  };
  const baseQuestion: QuizQuestion = {
    id: 'q-r55-sim-ratio',
    type: 'numeric',
    stem: '当前批次良率是多少？',
    options: [],
    answer: -1,
    answerText: '44.7%',
    explanation: '447 ÷ 1000 × 100% = 44.7%。',
    citation,
    sourceQuote: ratioSentence,
    conditions: ['良品数', '投入总数'],
    calc: {
      kind: 'ratio_percent',
      numeratorLabel: '良品数',
      denominatorLabel: '投入总数',
      resultLabel: '良率',
    },
    subject: '良率',
  };
  const createdAt = clock.now();
  const wrongAttempt: QuizAttempt = {
    id: 'sim-att-1',
    createdAt,
    questions: [baseQuestion],
    answers: ['44.8%'],
    submitted: true,
    provenance: 'local_compose',
    idempotencyKey: 'quizsub-sim-att-1',
  };
  const initialIndex = buildReviewIndexForScenario([wrongAttempt], doc, chunk);
  const wrongRecord = initialIndex.records[0];
  const variant = buildConceptVariant({
    record: wrongRecord,
    originalQuestion: baseQuestion,
    docs: [doc],
    chunks: [chunk],
    now: clock.now(),
    seedNonce: 7,
  });
  if (!variant.enabled || !variant.question || !variant.meta) {
    throw new Error(`模拟场景变式生成失败：${variant.reason ?? '未知原因'}`);
  }
  const variantWrongAt = clock.advance(60_000);
  const variantWrongAttempt: QuizAttempt = {
    id: 'sim-att-2',
    createdAt: variantWrongAt,
    questions: [variant.question],
    answers: ['0%'],
    submitted: true,
    provenance: 'local_compose',
    idempotencyKey: 'quizsub-sim-att-2',
  };
  const twiceIndex = buildReviewIndexForScenario([wrongAttempt, variantWrongAttempt], doc, chunk);
  const twiceRecord =
    twiceIndex.records.find((record) => record.attemptId === variantWrongAttempt.id) ?? wrongRecord;
  const hint = buildSecondWrongHint({ record: twiceRecord, docs: [doc], chunks: [chunk] });
  const resolvedAt = clock.advance(60_000);
  const correctAttempt: QuizAttempt = {
    id: 'sim-att-3',
    createdAt: resolvedAt,
    questions: [variant.question],
    answers: [variant.question.answerText ?? ''],
    submitted: true,
    provenance: 'local_compose',
    idempotencyKey: 'quizsub-sim-att-3',
  };
  const attempts = [wrongAttempt, variantWrongAttempt, correctAttempt];
  const resolvedIndex = buildReviewIndexForScenario(attempts, doc, chunk);
  if (resolvedIndex.pendingGroups.length !== 0 || resolvedIndex.records.length < 1) {
    throw new Error('模拟场景未能解除当前待办或丢失历史');
  }
  const recheckResult = buildReviewRecheckTask({
    record: wrongRecord,
    docs: [doc],
    chunks: [chunk],
    attempts,
    resolvedAt,
    sourceAttemptId: correctAttempt.id,
    sourceVariantQuestionId: variant.question.id,
  });
  if (!recheckResult.enabled || !recheckResult.task) {
    throw new Error(`模拟场景复查题生成失败：${recheckResult.reason ?? '未知原因'}`);
  }
  const task = recheckResult.task;
  const results: ReviewTestRecordResult[] = [];
  const beforeAvail = getRecheckAvailability(task, clock);
  const beforeView = getRecheckPublicView(task, clock);
  const beforeSubmit = submitRecheckAnswer(task, task.question.answerText ?? '', clock);
  const beforeLeaked =
    JSON.stringify(beforeView).includes(task.question.answerText ?? '') ||
    JSON.stringify(beforeView).includes(task.question.explanation) ||
    beforeSubmit.ok ||
    beforeSubmit.task.answeredAt !== undefined;
  results.push({
    at: clock.now(),
    phase: 'before_due',
    action: `再错提示=${hint.label}；到期前查看复查题并尝试提前提交`,
    observed: `state=${beforeAvail.state}；canOpen=${String(beforeAvail.canOpen)}；提前提交被拒绝=${String(!beforeSubmit.ok)}；未泄露答案=${String(!beforeLeaked)}`,
    passed: beforeAvail.state === 'locked' && !beforeAvail.canOpen && !beforeLeaked,
  });
  clock.advance(RECHECK_DELAY_MS - 1000);
  const almostAvail = getRecheckAvailability(task, clock);
  results.push({
    at: clock.now(),
    phase: 'before_due',
    action: '到期前 1 秒检查（隔离时钟前进 24 小时减 1 秒）',
    observed: `state=${almostAvail.state}；remainingMs=${almostAvail.remainingMs}`,
    passed: almostAvail.state === 'locked' && almostAvail.remainingMs === 1000,
  });
  clock.advance(1000);
  const dueView = getRecheckPublicView(task, clock);
  const dueViewLeaked =
    dueView.state !== 'due' ||
    JSON.stringify(dueView).includes(task.question.answerText ?? '') ||
    JSON.stringify(dueView).includes(task.question.explanation);
  const dueSubmit = submitRecheckAnswer(task, task.question.answerText ?? '', clock);
  results.push({
    at: clock.now(),
    phase: 'at_due',
    action: '隔离时钟到达 dueAt 后打开复查题并提交受控答案',
    observed: `state=${dueView.state}；到期视图未含答案=${String(!dueViewLeaked)}；提交通过=${String(dueSubmit.ok)}；判对=${String(Boolean(dueSubmit.result?.correct))}`,
    passed: !dueViewLeaked && dueSubmit.ok && Boolean(dueSubmit.result?.correct),
  });
  return {
    recordType: 'xunye.review_test_record',
    schemaVersion: 1,
    testOnly: true,
    simulated: true,
    id: `sim-r55-${initialNow}`,
    scenario: 'ratio_variant_wrong_then_correct_and_recheck_24h',
    label: SIMULATED_RECORD_LABEL,
    createdAt: resolvedAt,
    concept: wrongRecord.concept,
    docTitle: wrongRecord.docTitle,
    quote: wrongRecord.quote,
    dueAt: task.dueAt,
    variant: {
      questionId: variant.question.id,
      stem: variant.question.stem,
      answerText: variant.question.answerText ?? '',
      calcDetail: variant.meta.calcDetail,
      variantSignature: variant.meta.variantSignature,
      changedValues: variant.meta.changedValues,
    },
    recheck: {
      taskId: task.id,
      questionId: task.question.id,
      stem: task.question.stem,
      dueAt: task.dueAt,
      beforeDueState: beforeAvail.state,
      atDueState: dueView.state,
      answerText: task.question.answerText ?? '',
      explanation: task.question.explanation,
    },
    results,
    note: SIMULATED_RECORD_NOTE,
  };
}

// 局部包装：避免在模拟样张中引入额外全局状态
function buildReviewIndexForScenario(attempts: QuizAttempt[], doc: Doc, chunk: Chunk) {
  // 延迟要求：这里与真实索引同一套纯函数
  return buildWrongAnswerIndex({
    notebookId: 'nb-r55-sim',
    docs: [doc],
    chunks: [chunk],
    attempts,
  });
}

// ============ R6-5 昨日复查导入与到期入口：仅从隔离测试记录生成独立复查任务，不改历史作答与时钟 ============

export interface ImportedRecheckBuildResult {
  enabled: boolean;
  reason?: string;
  task?: ReviewRecheckTask;
}

function compactRecordText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

// 将「昨日复查」隔离测试记录接通为独立到期复查入口：
// - 严格保留记录里的 createdAt / dueAt（不按导入时刻重排，不修改任何时钟）；
// - 重建仅含题干、答案与解析的数值输入复查题，不引用真实学习本正文；
// - 未到期由 getRecheckPublicView / submitRecheckAnswer 继续锁定，不提前揭示。
export function buildRecheckTaskFromTestRecord(
  record: ReviewTestRecord,
  options: { notebookId?: string } = {},
): ImportedRecheckBuildResult {
  if (!record || typeof record !== 'object') {
    return { enabled: false, reason: '缺少隔离测试记录，无法接通复查入口' };
  }
  if (record.recordType !== 'xunye.review_test_record') {
    return { enabled: false, reason: '只接受艾老师隔离复查测试记录' };
  }
  if (record.testOnly !== true || record.simulated !== true) {
    return { enabled: false, reason: '只接受带 testOnly 与 simulated 标识的隔离测试记录' };
  }
  if (typeof record.id !== 'string' || !record.id.trim()) {
    return { enabled: false, reason: '测试记录缺少 id' };
  }
  if (typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) {
    return { enabled: false, reason: '测试记录 createdAt 无效' };
  }
  if (typeof record.dueAt !== 'number' || !Number.isFinite(record.dueAt)) {
    return { enabled: false, reason: '测试记录 dueAt 无效' };
  }
  if (record.dueAt - record.createdAt !== RECHECK_DELAY_MS) {
    return { enabled: false, reason: '测试记录到期时间必须精确为创建时间 + 24 小时' };
  }
  const recheck = record.recheck;
  if (!recheck || typeof recheck !== 'object') {
    return { enabled: false, reason: '测试记录缺少复查字段' };
  }
  if (typeof recheck.taskId !== 'string' || !recheck.taskId.trim()) {
    return { enabled: false, reason: '测试记录缺少复查任务 id' };
  }
  if (typeof recheck.questionId !== 'string' || !recheck.questionId.trim()) {
    return { enabled: false, reason: '测试记录缺少复查题 id' };
  }
  if (typeof recheck.stem !== 'string' || !recheck.stem.trim()) {
    return { enabled: false, reason: '测试记录缺少复查题干' };
  }
  if (typeof recheck.answerText !== 'string' || !recheck.answerText.trim()) {
    return { enabled: false, reason: '测试记录缺少复查答案' };
  }
  if (typeof recheck.dueAt !== 'number' || !Number.isFinite(recheck.dueAt)) {
    return { enabled: false, reason: '测试记录复查到期时间无效' };
  }
  if (recheck.dueAt !== record.dueAt) {
    return { enabled: false, reason: '测试记录复查到期时间与原记录不一致' };
  }
  const quote = compactRecordText(record.quote);
  if (!quote) {
    return { enabled: false, reason: '测试记录缺少原句' };
  }
  const docTitle = compactRecordText(record.docTitle) || '隔离测试记录';
  const concept = compactRecordText(record.concept) || '错因复查';
  const stem = compactRecordText(recheck.stem);
  const answerText = compactRecordText(recheck.answerText);
  const explanation = compactRecordText(recheck.explanation) || `复查答案：${answerText}`;
  const recordId = record.id.trim();
  const syntheticDocId = `test-record:${recordId}`;
  const syntheticChunkId = `test-record-chunk:${recordId}`;
  const heading = '隔离测试记录 · 复查入口';
  const citation: Citation = {
    index: 1,
    chunkId: syntheticChunkId,
    docId: syntheticDocId,
    docTitle,
    heading,
    text: quote,
    docType: 'md',
    revisionNo: 1,
    snapshot: {
      docId: syntheticDocId,
      chunkId: syntheticChunkId,
      docTitle,
      docType: 'md',
      heading,
      revisionId: `test-record-rev:${recordId}`,
      revisionNo: 1,
      quote,
    },
  };
  const question: QuizQuestion = {
    id: recheck.questionId.trim(),
    type: 'numeric',
    difficulty: 'medium',
    stem,
    options: [],
    answer: -1,
    answerText,
    acceptedAnswers: [answerText],
    explanation,
    citation,
    sourceQuote: quote,
    subject: concept,
  };
  const notebookId = compactRecordText(options.notebookId) || 'imported-test-record';
  const task: ReviewRecheckTask = {
    id: recheck.taskId.trim(),
    notebookId,
    reviewKey: `test-record:${recordId}`,
    concept,
    docId: syntheticDocId,
    docTitle,
    chunkId: syntheticChunkId,
    heading,
    quote,
    origin: 'test_record_import',
    testRecordId: recordId,
    testOnly: true,
    simulated: true,
    createdAt: record.createdAt,
    dueAt: record.dueAt,
    question,
  };
  return { enabled: true, task };
}

export interface ImportReviewRechecksResult {
  tasks: ReviewRecheckTask[];
  imported: ReviewRecheckTask[];
  skipped: Array<{ recordId: string; reason: string }>;
}

// 把测试记录合并进现有复查任务：同 id 已存在（含已作答历史）一律保留原任务，绝不覆盖；
// 返回新数组与新任务对象，不修改入参数组、测试记录或任何历史作答。
export function importReviewRechecksFromTestRecords(input: {
  records: ReviewTestRecord[];
  existingTasks: ReviewRecheckTask[];
  notebookId: string;
}): ImportReviewRechecksResult {
  const existing = Array.isArray(input.existingTasks) ? input.existingTasks.slice() : [];
  const byId = new Map<string, ReviewRecheckTask>();
  for (const task of existing) {
    if (task && typeof task.id === 'string') byId.set(task.id, task);
  }
  const imported: ReviewRecheckTask[] = [];
  const skipped: Array<{ recordId: string; reason: string }> = [];
  const seenRecordIds = new Set<string>();
  for (const record of input.records ?? []) {
    const recordId =
      record && typeof record.id === 'string' && record.id.trim() ? record.id.trim() : 'unknown';
    if (seenRecordIds.has(recordId)) {
      skipped.push({ recordId, reason: '同一批测试记录中重复出现，已跳过' });
      continue;
    }
    seenRecordIds.add(recordId);
    const built = buildRecheckTaskFromTestRecord(record, { notebookId: input.notebookId });
    if (!built.enabled || !built.task) {
      skipped.push({ recordId, reason: built.reason ?? '无法接通该测试记录的复查入口' });
      continue;
    }
    if (byId.has(built.task.id)) {
      skipped.push({ recordId, reason: '复查入口已存在，保留现有任务与历史作答' });
      continue;
    }
    byId.set(built.task.id, built.task);
    imported.push(built.task);
  }
  return {
    tasks: [...imported, ...existing],
    imported,
    skipped,
  };
}
