// R6-5 只听这一个错因：把错因队列接成 20–90 秒定向双人短篇。
// 证据严格限定为该条错因原句与同一来源中的必要邻句；播完交回变式入口，未接通保留解释文本和失败状态。
import {
  estimateLectureDuration,
  toReadableText,
} from './lectureScript.ts';
import { normalizeReviewText, type WrongCauseKind, type WrongReviewGroup } from './wrongReview.ts';
import { sourceRevisionOf } from './sourceAnchor.ts';
import type { Chunk, Doc, LectureLine } from './types.ts';

export const WRONG_CAUSE_LECTURE_MIN_SEC = 20;
export const WRONG_CAUSE_LECTURE_MAX_SEC = 90;

export interface WrongCauseLectureLine extends LectureLine {
  id: string;
  speaker: '甲' | '乙';
  text: string;
  readText: string;
  evidenceQuote?: string;
  evidenceRole?: 'original' | 'adjacent';
}

export interface WrongCauseEvidence {
  docId: string;
  docTitle: string;
  revisionId?: string;
  revisionNo?: number;
  chunkId?: string;
  heading?: string;
  quote: string;
  adjacentQuotes: string[];
  neighborSource: 'chunk' | 'document';
}

export interface WrongCauseEvidenceResult {
  enabled: boolean;
  reason?: string;
  evidence?: WrongCauseEvidence;
}

export interface WrongCauseLectureScript {
  id: string;
  queueId: string;
  groupKey: string;
  title: string;
  docId: string;
  docTitle: string;
  concept: string;
  causeKind: WrongCauseKind;
  causeLabel: string;
  explanationText: string;
  lines: WrongCauseLectureLine[];
  evidence: {
    originalQuote: string;
    adjacentQuotes: string[];
  };
  estimatedDurationSec: number;
  minDurationSec: number;
  maxDurationSec: number;
  speechRate: number;
}

export interface WrongCauseLectureResult {
  enabled: boolean;
  reason?: string;
  script?: WrongCauseLectureScript;
  explanationText: string;
}

export interface WrongCauseLectureInput {
  group: WrongReviewGroup;
  docs: Doc[];
  chunks: Chunk[];
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function shorten(value: unknown, max: number): string {
  const text = clean(value);
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
}

function ensureSentenceEnd(value: unknown): string {
  let text = clean(value).replace(/[。；;，,、]+$/u, '');
  text = text.replace(/。+([”’」』）)]*)$/u, '。$1');
  if (/[。！？!?][”’」』）)]*$/u.test(text)) return text;
  return `${text.replace(/[，,、；;]+$/u, '')}。`;
}

function joinSentenceParts(parts: string[]): string {
  const cleaned = parts.map((part) => clean(part)).filter(Boolean);
  if (cleaned.length === 0) return '';
  let out = cleaned[0];
  for (let i = 1; i < cleaned.length; i += 1) {
    out = out.replace(/。；$/u, '。');
    const next = cleaned[i].replace(/^[；;。\s]+/u, '');
    if (/[。！？!?][”’」』）)]*$/u.test(out) || /[；;]$/u.test(out)) {
      out += next;
    } else {
      out += `；${next}`;
    }
  }
  if (/[。！？!?][”’」』）)]*$/u.test(out)) return out;
  return `${out.replace(/[。；;，,、]+$/u, '')}。`;
}

function splitEvidenceSentences(text: string): string[] {
  const out: string[] = [];
  const pattern = /[^。！？!?；;\n]+[。！？!?；;]?/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const sentence = clean(match[0]);
    if (sentence) out.push(sentence);
  }
  return out;
}

function buildFallbackExplanation(group: WrongReviewGroup | undefined): string {
  const g = group;
  if (!g) return '该条错因记录缺失，无法生成只听错因短篇。';
  const docTitle = clean(g.docTitle) || '来源资料';
  const concept = clean(g.concept) || '未命名概念';
  const causeLabel = clean(g.cause?.label) || '错因';
  const causeDetail = clean(g.cause?.detail);
  const quote = clean(g.quote ?? g.latest?.quote);
  const choice = clean(g.userChoiceLabel);
  const standard = clean(g.standardAnswerLabel);
  const explanation = clean(g.latest?.explanation);
  const parts = [`《${docTitle}》${concept} · ${causeLabel}`];
  if (choice || standard) {
    parts.push(`你选了「${choice || '—'}」，标准答案是「${standard || '—'}」`);
  }
  if (causeDetail) parts.push(causeDetail);
  if (explanation) parts.push(`原解析：${explanation}`);
  parts.push(`原句：${quote || '（原句缺失）'}`);
  return joinSentenceParts(parts);
}

export function collectWrongCauseEvidence(input: WrongCauseLectureInput): WrongCauseEvidenceResult {
  const group = input?.group;
  if (!group) return { enabled: false, reason: '错因记录不存在，不能生成只听错因短篇' };
  if (!group.valid || !group.sameRevision || !group.anchor) {
    return {
      enabled: false,
      reason: group.invalidReason ?? '同版原句失效或来源版本已变化，不能生成只听错因短篇',
    };
  }
  const docs = Array.isArray(input.docs) ? input.docs : [];
  const doc = docs.find((item) => item && item.id === group.docId);
  if (!doc) {
    return { enabled: false, reason: '来源资料已不存在，不能生成只听错因短篇' };
  }
  const currentRevision = sourceRevisionOf(doc);
  if (
    (group.revisionId && currentRevision.revisionId !== group.revisionId) ||
    (typeof group.revisionNo === 'number' && currentRevision.revisionNo !== group.revisionNo)
  ) {
    return {
      enabled: false,
      reason: '来源资料版本已变化，旧错因原句失效，不能按旧版编造短篇',
    };
  }
  if (group.anchor.revisionId && group.anchor.revisionId !== currentRevision.revisionId) {
    return {
      enabled: false,
      reason: '错因锚点版本与当前来源不一致，不能生成只听错因短篇',
    };
  }
  if (group.anchor.sourceId && group.anchor.sourceId !== doc.id) {
    return { enabled: false, reason: '错因锚点来源不一致，不能生成只听错因短篇' };
  }
  const quote = clean(group.quote ?? group.latest?.quote);
  if (!quote) {
    return { enabled: false, reason: '缺少错因原句，不能生成只听错因短篇' };
  }
  const normQuote = normalizeReviewText(quote);
  if (!normQuote) {
    return { enabled: false, reason: '错因原句为空，不能生成只听错因短篇' };
  }

  const docChunks = (Array.isArray(input.chunks) ? input.chunks : [])
    .filter((chunk) => chunk && chunk.docId === doc.id)
    .slice()
    .sort((a, b) => {
      const ag = a.id === group.chunkId ? 0 : 1;
      const bg = b.id === group.chunkId ? 0 : 1;
      if (ag !== bg) return ag - bg;
      return (a.order ?? 0) - (b.order ?? 0);
    });
  let sourceText = '';
  let sourceKind: 'chunk' | 'document' = 'chunk';
  let chunkId = group.chunkId;
  let heading = group.heading ?? '';
  for (const chunk of docChunks) {
    if (!chunk?.text) continue;
    if (normalizeReviewText(chunk.text).includes(normQuote)) {
      sourceText = chunk.text;
      sourceKind = 'chunk';
      chunkId = chunk.id;
      heading = group.heading ?? chunk.heading ?? '';
      break;
    }
  }
  if (!sourceText) {
    const readerText = typeof doc.readerText === 'string' ? doc.readerText : '';
    if (normalizeReviewText(readerText).includes(normQuote)) {
      sourceText = readerText;
      sourceKind = 'document';
    }
  }
  if (!sourceText) {
    return {
      enabled: false,
      reason: '同版原文中找不到错因原句，缺证不编造只听错因短篇',
    };
  }

  const sentences = splitEvidenceSentences(sourceText);
  let quoteIndex = sentences.findIndex((sentence) =>
    normalizeReviewText(sentence).includes(normQuote),
  );
  if (quoteIndex < 0) {
    quoteIndex = sentences.findIndex((sentence) => {
      const norm = normalizeReviewText(sentence);
      return norm.length >= 6 && normQuote.includes(norm);
    });
  }
  const adjacentQuotes: string[] = [];
  if (quoteIndex >= 0) {
    const candidates = [sentences[quoteIndex - 1], sentences[quoteIndex + 1]];
    for (const candidate of candidates) {
      const text = clean(candidate);
      if (!text) continue;
      const norm = normalizeReviewText(text);
      if (!norm || norm === normQuote) continue;
      if (adjacentQuotes.some((item) => normalizeReviewText(item) === norm)) continue;
      adjacentQuotes.push(text);
    }
  }

  return {
    enabled: true,
    evidence: {
      docId: doc.id,
      docTitle: doc.title,
      ...(group.revisionId ?? currentRevision.revisionId
        ? { revisionId: group.revisionId ?? currentRevision.revisionId }
        : {}),
      revisionNo: group.revisionNo ?? currentRevision.revisionNo,
      ...(chunkId ? { chunkId } : {}),
      ...(heading ? { heading } : {}),
      quote,
      adjacentQuotes,
      neighborSource: sourceKind,
    },
  };
}

function pickNecessaryAdjacent(
  evidence: WrongCauseEvidence,
  causeKind: WrongCauseKind,
): string | undefined {
  const candidates = evidence.adjacentQuotes.filter((item) => clean(item));
  if (candidates.length === 0) return undefined;
  if (causeKind === 'concept') {
    // 概念句本身已自洽时不拉邻句；原句太短才补一句紧邻句作必要语境
    const quoteLength = normalizeReviewText(evidence.quote).length;
    return quoteLength < 24 ? candidates[0] : undefined;
  }
  const ranked = candidates
    .map((text, index) => ({
      text,
      index,
      score: /[0-9０-９]|条件|分母|前提|不能|写成|时/.test(text) ? 2 : 0,
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  return ranked[0]?.text;
}

export function verifyWrongCauseLectureEvidence(
  script: WrongCauseLectureScript,
  evidence: WrongCauseEvidence,
): boolean {
  if (!script || !evidence) return false;
  const normQuote = normalizeReviewText(evidence.quote);
  if (!normQuote) return false;
  const allowedAdjacent = new Set(evidence.adjacentQuotes.map((item) => normalizeReviewText(item)));
  allowedAdjacent.delete(normQuote);
  const allowed = new Set([normQuote, ...allowedAdjacent]);
  if (normalizeReviewText(script.evidence?.originalQuote) !== normQuote) return false;
  const usedAdjacent = Array.isArray(script.evidence?.adjacentQuotes)
    ? script.evidence.adjacentQuotes
    : [];
  for (const adjacent of usedAdjacent) {
    const norm = normalizeReviewText(adjacent);
    if (!norm || !allowedAdjacent.has(norm)) return false;
  }
  const evidenceLines = script.lines.filter(
    (line) => typeof line.evidenceQuote === 'string' && line.evidenceQuote.length > 0,
  );
  if (evidenceLines.length === 0) return false;
  if (
    !evidenceLines.some(
      (line) =>
        line.evidenceRole === 'original' &&
        normalizeReviewText(line.evidenceQuote) === normQuote,
    )
  ) {
    return false;
  }
  for (const line of evidenceLines) {
    const norm = normalizeReviewText(line.evidenceQuote);
    if (!norm || !allowed.has(norm)) return false;
    if (line.evidenceRole === 'original' && norm !== normQuote) return false;
    if (line.evidenceRole === 'adjacent' && !allowedAdjacent.has(norm)) return false;
  }
  for (const adjacent of usedAdjacent) {
    const norm = normalizeReviewText(adjacent);
    if (
      !evidenceLines.some(
        (line) => line.evidenceRole === 'adjacent' && normalizeReviewText(line.evidenceQuote) === norm,
      )
    ) {
      return false;
    }
  }
  return true;
}

function buildExplanationText(
  group: WrongReviewGroup,
  evidence: WrongCauseEvidence,
  adjacentUsed?: string,
): string {
  const docTitle = clean(evidence.docTitle) || '来源资料';
  const concept = clean(group.concept) || '未命名概念';
  const causeLabel = clean(group.cause?.label) || '错因';
  const causeDetail = clean(group.cause?.detail);
  const choice = clean(group.userChoiceLabel);
  const standard = clean(group.standardAnswerLabel);
  const explanation = clean(group.latest?.explanation);
  const parts = [`《${docTitle}》${concept} · ${causeLabel}`];
  if (choice || standard) {
    parts.push(`你选了「${choice || '—'}」，标准答案是「${standard || '—'}」`);
  }
  if (causeDetail) parts.push(causeDetail);
  if (explanation) parts.push(`原解析：${explanation}`);
  parts.push(`原句：${evidence.quote}`);
  if (adjacentUsed) parts.push(`必要邻句：${adjacentUsed}`);
  return joinSentenceParts(parts);
}

export function buildWrongCauseShortLecture(
  input: WrongCauseLectureInput,
): WrongCauseLectureResult {
  const group = input?.group;
  const collected = collectWrongCauseEvidence(input);
  if (!collected.enabled || !collected.evidence) {
    return {
      enabled: false,
      reason: collected.reason ?? '错因证据不可用，不能生成短篇',
      explanationText: buildFallbackExplanation(group),
    };
  }
  const evidence = collected.evidence;
  const docTitle = clean(evidence.docTitle) || '来源资料';
  const concept = clean(group.concept) || '未命名概念';
  const cause = group.cause;
  const causeKind: WrongCauseKind = cause?.kind ?? 'concept';
  const causeLabel = clean(cause?.label) || '错因';
  const causeDetail = clean(cause?.detail) || '先回到原句核对口径，再判断。';
  let adjacentUsed = pickNecessaryAdjacent(evidence, causeKind);

  let lines: WrongCauseLectureLine[] = [];
  let speechRate = 1;
  const appendLine = (
    text: string,
    extra?: { evidenceQuote?: string; evidenceRole?: 'original' | 'adjacent' },
  ) => {
    const speaker: '甲' | '乙' = lines.length % 2 === 0 ? '甲' : '乙';
    const normalized = ensureSentenceEnd(text);
    lines.push({
      id: `line-${lines.length + 1}`,
      speaker,
      text: normalized,
      readText: toReadableText(normalized),
      ...(extra?.evidenceQuote
        ? { evidenceQuote: extra.evidenceQuote, evidenceRole: extra.evidenceRole }
        : {}),
    });
  };

  const buildLines = (withAdjacent: string | undefined) => {
    lines = [];
    appendLine(
      `只听这一条错因：${shorten(docTitle, 32)}里的「${shorten(concept, 24)}」。`,
    );
    appendLine(
      `你选了「${shorten(group.userChoiceLabel, 42)}」，标准答案是「${shorten(group.standardAnswerLabel, 42)}」。到底卡在哪一步？`,
    );
    appendLine(`错因是${causeLabel}：${shorten(causeDetail, 70)}。`);
    appendLine(`先回到同版原句：${evidence.quote}。`, {
      evidenceQuote: evidence.quote,
      evidenceRole: 'original',
    });
    if (withAdjacent) {
      appendLine(`紧挨着的必要邻句是：${withAdjacent}。`, {
        evidenceQuote: withAdjacent,
        evidenceRole: 'adjacent',
      });
    }
    if (causeKind === 'condition') {
      appendLine('所以要先核对前提条件是否成立，再决定结论，不能跳过边界。');
    } else if (causeKind === 'arithmetic') {
      appendLine('所以要用题干已知量按原句口径受控重算，不能只比较选项。');
    } else {
      appendLine(`所以关键不是背选项，而是先分清「${shorten(concept, 24)}」的口径。`);
    }
    appendLine(
      `马上换一道变式，范围只限这一句原句${withAdjacent ? '和它的必要邻句' : ''}，换个数或条件再检验。`,
    );
  };

  buildLines(adjacentUsed);
  let estimated = estimateLectureDuration(lines, speechRate);
  if (estimated > WRONG_CAUSE_LECTURE_MAX_SEC && adjacentUsed) {
    // 原句已足够长时，删去邻句，确保证据必要且短篇不超过 90 秒
    adjacentUsed = undefined;
    buildLines(undefined);
    estimated = estimateLectureDuration(lines, speechRate);
  }
  if (estimated > WRONG_CAUSE_LECTURE_MAX_SEC) {
    return {
      enabled: false,
      reason: `原句证据超过 ${WRONG_CAUSE_LECTURE_MAX_SEC} 秒短篇上限，已保留解释文本和失败状态`,
      explanationText: buildExplanationText(group, evidence),
    };
  }

  const recapLines = [
    `再收一次：这条短篇只围绕这一句原句${adjacentUsed ? '和它的必要邻句' : ''}，不引用别的段落，也不扩到新资料。`,
    `你要抓住的错因是${causeLabel}：${shorten(causeDetail, 70)}。`,
    '下一步换变式时，先回到原句口径，再动笔判断或受控计算。',
  ];
  let recapIndex = 0;
  while (estimated < WRONG_CAUSE_LECTURE_MIN_SEC && recapIndex < recapLines.length) {
    appendLine(recapLines[recapIndex]);
    recapIndex += 1;
    estimated = estimateLectureDuration(lines, speechRate);
  }
  if (estimated < WRONG_CAUSE_LECTURE_MIN_SEC) {
    speechRate = 0.8;
    estimated = estimateLectureDuration(lines, speechRate);
  }
  let extraGuard = 0;
  while (estimated < WRONG_CAUSE_LECTURE_MIN_SEC && extraGuard < 4 && lines.length < 12) {
    appendLine(recapLines[extraGuard % recapLines.length]);
    extraGuard += 1;
    estimated = estimateLectureDuration(lines, speechRate);
  }
  if (estimated < WRONG_CAUSE_LECTURE_MIN_SEC) {
    return {
      enabled: false,
      reason: `短篇不足 ${WRONG_CAUSE_LECTURE_MIN_SEC} 秒，未接通并保留解释文本`,
      explanationText: buildExplanationText(group, evidence, adjacentUsed),
    };
  }
  if (estimated > WRONG_CAUSE_LECTURE_MAX_SEC) {
    return {
      enabled: false,
      reason: `短篇超过 ${WRONG_CAUSE_LECTURE_MAX_SEC} 秒上限，已保留解释文本`,
      explanationText: buildExplanationText(group, evidence, adjacentUsed),
    };
  }

  const explanationText = buildExplanationText(group, evidence, adjacentUsed);
  const script: WrongCauseLectureScript = {
    id: `wrong-cause-lecture:${group.key}`,
    queueId: `cause:${group.key}`,
    groupKey: group.key,
    title: `只听错因 · ${docTitle} · ${concept}`,
    docId: evidence.docId,
    docTitle,
    concept,
    causeKind,
    causeLabel,
    explanationText,
    lines,
    evidence: {
      originalQuote: evidence.quote,
      adjacentQuotes: adjacentUsed ? [adjacentUsed] : [],
    },
    estimatedDurationSec: estimated,
    minDurationSec: WRONG_CAUSE_LECTURE_MIN_SEC,
    maxDurationSec: WRONG_CAUSE_LECTURE_MAX_SEC,
    speechRate,
  };
  if (!verifyWrongCauseLectureEvidence(script, evidence)) {
    return {
      enabled: false,
      reason: '证据边界校验未通过，已保留解释文本和失败状态',
      explanationText,
    };
  }
  return { enabled: true, script, explanationText };
}

export type WrongCauseLectureStatus =
  | 'ready'
  | 'speaking'
  | 'completed'
  | 'failed'
  | 'variant_opened';

export type WrongCauseLectureFailureStage = 'evidence' | 'tts' | 'variant';

export interface WrongCauseLectureSession {
  id: string;
  groupKey: string;
  status: WrongCauseLectureStatus;
  explanationText: string;
  script: WrongCauseLectureScript | null;
  activeLineIndex: number;
  failureStage?: WrongCauseLectureFailureStage;
  failureReason?: string;
  variantRequested: boolean;
}

export function createWrongCauseLectureSession(
  input: WrongCauseLectureInput,
): WrongCauseLectureSession {
  const groupKey = input?.group?.key ?? 'invalid';
  const built = buildWrongCauseShortLecture(input);
  if (!built.enabled || !built.script) {
    return {
      id: `wrong-cause-session:${groupKey}`,
      groupKey,
      status: 'failed',
      explanationText: built.explanationText || buildFallbackExplanation(input?.group),
      script: null,
      activeLineIndex: -1,
      failureStage: 'evidence',
      failureReason: built.reason ?? '证据不足，未接通只听错因短篇；解释文本已保留。',
      variantRequested: false,
    };
  }
  return {
    id: `wrong-cause-session:${groupKey}`,
    groupKey,
    status: 'ready',
    explanationText: built.script.explanationText,
    script: built.script,
    activeLineIndex: -1,
    variantRequested: false,
  };
}

export function beginWrongCauseLecture(
  session: WrongCauseLectureSession,
  ttsSupported: boolean,
): WrongCauseLectureSession {
  if (!session || session.status !== 'ready') return session;
  if (!ttsSupported) {
    return {
      ...session,
      status: 'failed',
      failureStage: 'tts',
      failureReason: '当前环境不支持本地语音合成，只听错因短篇暂未接通；解释文本已保留。',
      variantRequested: false,
    };
  }
  if (!session.script || session.script.lines.length === 0) {
    return {
      ...session,
      status: 'failed',
      failureStage: 'evidence',
      failureReason: '短篇脚本为空，未接通；解释文本已保留。',
      variantRequested: false,
    };
  }
  return {
    ...session,
    status: 'speaking',
    activeLineIndex: 0,
    failureStage: undefined,
    failureReason: undefined,
    variantRequested: false,
  };
}

export function advanceWrongCauseLectureLine(
  session: WrongCauseLectureSession,
): WrongCauseLectureSession {
  if (!session || session.status !== 'speaking' || !session.script) return session;
  const total = session.script.lines.length;
  if (total === 0) return { ...session, status: 'completed', activeLineIndex: -1 };
  const next = session.activeLineIndex + 1;
  if (next >= total) {
    return { ...session, status: 'completed', activeLineIndex: total - 1 };
  }
  return { ...session, activeLineIndex: next };
}

export function failWrongCauseLectureSpeaking(
  session: WrongCauseLectureSession,
  reason?: string,
): WrongCauseLectureSession {
  if (!session || (session.status !== 'speaking' && session.status !== 'ready')) return session;
  return {
    ...session,
    status: 'failed',
    failureStage: 'tts',
    failureReason: clean(reason) || '本地语音播报失败，未接通；解释文本已保留。',
    variantRequested: false,
  };
}

export function completeWrongCauseLecture(
  session: WrongCauseLectureSession,
  variant: { enabled: boolean; reason?: string },
): { session: WrongCauseLectureSession; openVariant: boolean } {
  if (!session || session.status !== 'completed') {
    return { session, openVariant: false };
  }
  if (!variant?.enabled) {
    return {
      openVariant: false,
      session: {
        ...session,
        status: 'failed',
        failureStage: 'variant',
        failureReason:
          clean(variant?.reason) || '变式入口暂未接通，已保留解释文本和失败状态。',
        variantRequested: false,
      },
    };
  }
  return {
    openVariant: true,
    session: {
      ...session,
      status: 'variant_opened',
      failureStage: undefined,
      failureReason: undefined,
      variantRequested: true,
    },
  };
}
