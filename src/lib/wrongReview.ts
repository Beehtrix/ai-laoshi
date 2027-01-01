// R5-3 错题复盘与四处同步：纯函数模型，不联网、不写原文、不执行脚本。
// 统一按「学习本 + 来源版本 + 概念 + 原句」归并错题，供资料行、阅读器、图谱、研习室同步使用。
import { isQuizAnswerCorrect } from './quiz.ts';
import {
  createSourceAnchor,
  expandToSentence,
  paragraphNumberAt,
  sourceRevisionOf,
} from './sourceAnchor.ts';
import type {
  Chunk,
  Doc,
  QuizAnswer,
  QuizAttempt,
  QuizQuestion,
  QuizQuestionType,
  QuizWeakSegment,
  SourceAnchorRef,
} from './types.ts';

export type WrongCauseKind = 'concept' | 'condition' | 'arithmetic';

export interface WrongCause {
  kind: WrongCauseKind;
  label: string;
  shortLabel: string;
  detail: string;
}

export const WRONG_CAUSE_LABELS: Record<WrongCauseKind, string> = {
  concept: '概念错因',
  condition: '条件错因',
  arithmetic: '算术错因',
};

export interface WrongAnswerRecord {
  id: string;
  notebookId: string;
  attemptId: string;
  questionId: string;
  idempotencyKey?: string;
  createdAt: number;
  reviewKey: string;
  concept: string;
  docId: string;
  docTitle: string;
  revisionId?: string;
  revisionNo?: number;
  chunkId?: string;
  heading?: string;
  questionType: QuizQuestionType;
  stem: string;
  explanation: string;
  userAnswer: QuizAnswer;
  userChoiceLabel: string;
  standardAnswer: QuizAnswer;
  standardAnswerLabel: string;
  cause: WrongCause;
  quote: string;
  sentenceStart?: number;
  sentenceEnd?: number;
  paragraphNo?: number | null;
  anchor?: SourceAnchorRef;
  sameRevision: boolean;
  valid: boolean;
  invalidReason?: string;
  locator: string;
  consecutiveWrong: number;
}

export interface WrongReviewGroup {
  key: string;
  notebookId: string;
  docId: string;
  docTitle: string;
  revisionId?: string;
  revisionNo?: number;
  concept: string;
  quote: string;
  chunkId?: string;
  heading?: string;
  cause: WrongCause;
  valid: boolean;
  sameRevision: boolean;
  invalidReason?: string;
  anchor?: SourceAnchorRef;
  paragraphNo?: number | null;
  count: number;
  consecutiveWrong: number;
  latestAt: number;
  latest: WrongAnswerRecord;
  records: WrongAnswerRecord[];
  standardAnswerLabel: string;
  userChoiceLabel: string;
  stem: string;
}

export interface WrongAnswerIndex {
  notebookId: string;
  records: WrongAnswerRecord[];
  groups: WrongReviewGroup[];
  // R5-5：activeGroups/pendingGroups 只含当前待办；groups/records/historyGroups 保留全部错答历史
  activeGroups: WrongReviewGroup[];
  pendingGroups: WrongReviewGroup[];
  resolvedGroups: WrongReviewGroup[];
  historyGroups: WrongReviewGroup[];
  resolvedKeys: string[];
  resolvedAtByKey: Record<string, number>;
  byDoc: Record<string, WrongReviewGroup[]>;
  byDocCount: Record<string, number>;
  byConcept: Record<string, WrongReviewGroup[]>;
  byConceptCount: Record<string, number>;
  byQuote: Record<string, WrongReviewGroup[]>;
  byQuoteCount: Record<string, number>;
  total: number;
  pendingTotal: number;
  historyTotal: number;
}

export function normalizeReviewText(value: unknown): string {
  return typeof value === 'string'
    ? value.normalize('NFKC').replace(/\s+/g, '').toLowerCase()
    : '';
}

function compactDisplay(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function rawQuoteOf(question: QuizQuestion): string {
  return compactDisplay(
    question.sourceQuote ??
      question.citation.snapshot?.quote ??
      question.citation.text ??
      '',
  );
}

function expectedRevisionOf(
  question: QuizQuestion,
  doc: Doc | null,
): { revisionId?: string; revisionNo?: number } {
  const snapshot = question.citation.snapshot;
  const current = doc ? sourceRevisionOf(doc) : null;
  return {
    revisionId: snapshot?.revisionId ?? current?.revisionId,
    revisionNo:
      snapshot?.revisionNo ?? question.citation.revisionNo ?? current?.revisionNo,
  };
}

function isQuestionAnswered(question: QuizQuestion, answer: QuizAnswer | undefined): boolean {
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

export function formatQuizAnswerLabel(question: QuizQuestion, answer: QuizAnswer | undefined): string {
  if (question.options.length > 0) {
    if (
      typeof answer === 'number' &&
      Number.isInteger(answer) &&
      answer >= 0 &&
      answer < question.options.length
    ) {
      const letter = String.fromCharCode(65 + answer);
      return `${letter}. ${question.options[answer]}`;
    }
    return '未作答';
  }
  const value = typeof answer === 'string' ? answer.trim() : '';
  return value || '未作答';
}

export function standardAnswerOf(question: QuizQuestion): { value: QuizAnswer; label: string } {
  if (
    question.options.length > 0 &&
    typeof question.answer === 'number' &&
    question.options[question.answer] !== undefined
  ) {
    return {
      value: question.answer,
      label: formatQuizAnswerLabel(question, question.answer),
    };
  }
  const value =
    question.answerText ??
    (typeof question.answer === 'string' ? question.answer : '') ??
    '';
  const label = compactDisplay(value) || '未提供标准答案';
  return { value: label, label };
}

export function classifyWrongCause(question: QuizQuestion): WrongCause {
  const conditions = Array.isArray(question.conditions)
    ? question.conditions.filter((item) => typeof item === 'string' && item.trim())
    : [];
  const conditionText = compactDisplay(
    [question.stem, question.statement, question.explanation, ...conditions].join(' '),
  );
  const arithmetic = question.type === 'numeric' || Boolean(question.calc);
  const conditionLike =
    question.type === 'conditional' ||
    conditions.length > 0 ||
    /(?:当|若|如果|只有|只要|前提|条件未定义|情况下)/.test(conditionText);
  if (arithmetic) {
    return {
      kind: 'arithmetic',
      label: WRONG_CAUSE_LABELS.arithmetic,
      shortLabel: '算术',
      detail: '数值计算、换算或代算结果与标准答案不一致。',
    };
  }
  if (conditionLike) {
    return {
      kind: 'condition',
      label: WRONG_CAUSE_LABELS.condition,
      shortLabel: '条件',
      detail: '忽略了前提条件或适用边界，导致结论错位。',
    };
  }
  return {
    kind: 'concept',
    label: WRONG_CAUSE_LABELS.concept,
    shortLabel: '概念',
    detail: '概念定义或相近概念辨析出现偏差。',
  };
}

export function deriveConcept(question: QuizQuestion, chunk?: Chunk | null): string {
  const subject = compactDisplay(question.subject);
  if (subject) return subject;
  if (question.calc) {
    const calc = question.calc;
    const calcLabel =
      calc.kind === 'ratio_percent'
        ? compactDisplay(calc.resultLabel)
        : calc.kind === 'literal'
          ? compactDisplay(calc.label)
          : '';
    if (calcLabel) return calcLabel;
  }
  const shape = compactDisplay(
    [
      question.sourceQuote,
      question.citation.snapshot?.quote,
      question.stem,
      question.explanation,
    ].join(' '),
  );
  const matchedTerms = (chunk?.terms ?? [])
    .map((term) => compactDisplay(term))
    .filter((term) => term && shape.includes(term))
    .sort((a, b) => b.length - a.length);
  if (matchedTerms.length > 0) return matchedTerms[0];
  return (
    compactDisplay(chunk?.heading) ||
    compactDisplay(question.citation.heading) ||
    compactDisplay(question.citation.docTitle) ||
    '本段原句'
  );
}

export function makeWrongReviewKey(input: {
  notebookId: string;
  docId: string;
  revisionId?: string;
  revisionNo?: number;
  concept: string;
  quote: string;
}): string {
  const revision = input.revisionId ?? (input.revisionNo ? `v${input.revisionNo}` : 'unknown');
  return [
    input.notebookId,
    input.docId,
    revision,
    normalizeReviewText(input.concept),
    normalizeReviewText(input.quote),
  ].join('|');
}

export interface WrongSentenceLocation {
  docTitle: string;
  quote: string;
  sameRevision: boolean;
  valid: boolean;
  reason?: string;
  start?: number;
  end?: number;
  anchor?: SourceAnchorRef;
  revisionId?: string;
  revisionNo?: number;
  paragraphNo?: number | null;
  blockIndex?: number;
  chunkId?: string;
  heading?: string;
  locator: string;
}

function findQuoteRange(source: string, quote: string): { start: number; end: number } | null {
  if (!source || !quote) return null;
  const exact = source.indexOf(quote);
  if (exact >= 0) return { start: exact, end: exact + quote.length };
  const trimmed = quote.trim();
  if (trimmed && trimmed !== quote) {
    const found = source.indexOf(trimmed);
    if (found >= 0) return { start: found, end: found + trimmed.length };
  }
  let compact = '';
  const map: number[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (!/\s/.test(ch)) {
      compact += ch;
      map.push(i);
    }
  }
  const needle = quote.replace(/\s+/g, '');
  if (!needle) return null;
  const idx = compact.indexOf(needle);
  if (idx < 0) return null;
  return {
    start: map[idx],
    end: map[idx + needle.length - 1] + 1,
  };
}

function findQuestionChunk(
  question: QuizQuestion,
  doc: Doc | null,
  chunksById: Map<string, Chunk>,
  chunks: Chunk[],
): Chunk | null {
  const direct = chunksById.get(question.citation.chunkId);
  if (direct && (!doc || direct.docId === doc.id)) return direct;
  if (!doc) return null;
  const quote = normalizeReviewText(rawQuoteOf(question));
  if (!quote) return null;
  return (
    chunks.find(
      (chunk) =>
        chunk.docId === doc.id && normalizeReviewText(chunk.text).includes(quote),
    ) ?? null
  );
}

// 同版原句定位：必须同一来源修订号/修订标识，找不到或版本变化则明确失效，不跳同名新版。
export function locateSameEditionSentence(input: {
  notebookId: string;
  question: QuizQuestion;
  doc?: Doc | null;
  chunk?: Chunk | null;
}): WrongSentenceLocation {
  const { question, notebookId } = input;
  const doc = input.doc ?? null;
  const chunk = input.chunk ?? null;
  const docTitle =
    compactDisplay(question.citation.docTitle) || compactDisplay(doc?.title) || '来源不可用';
  const rawQuote = rawQuoteOf(question);
  const snapshot = question.citation.snapshot;
  const expectedRevisionId = snapshot?.revisionId;
  const expectedRevisionNo = snapshot?.revisionNo ?? question.citation.revisionNo;
  const current = doc ? sourceRevisionOf(doc) : null;

  if (!doc || !current) {
    return {
      docTitle,
      quote: rawQuote,
      sameRevision: false,
      valid: false,
      reason: '来源资料已移除，同版原句不可定位',
      revisionId: expectedRevisionId,
      revisionNo: expectedRevisionNo,
      paragraphNo: null,
      chunkId: chunk?.id ?? question.citation.chunkId,
      heading: chunk?.heading ?? question.citation.heading,
      locator: `《${docTitle}》· 来源不可用`,
    };
  }

  const sameRevision = expectedRevisionId
    ? current.revisionId === expectedRevisionId
    : typeof expectedRevisionNo === 'number'
      ? current.revisionNo === expectedRevisionNo
      : true;

  if (!sameRevision) {
    const reason = `来源版本已变化（当前 v${current.revisionNo}，作答记录 v${expectedRevisionNo ?? '?'}），不跳转到同名新版`;
    return {
      docTitle,
      quote: rawQuote,
      sameRevision: false,
      valid: false,
      reason,
      revisionId: expectedRevisionId ?? current.revisionId,
      revisionNo: expectedRevisionNo ?? current.revisionNo,
      paragraphNo: null,
      chunkId: chunk?.id ?? question.citation.chunkId,
      heading: chunk?.heading ?? question.citation.heading,
      locator: `《${docTitle}》· 作答版本 v${expectedRevisionNo ?? '?'} · 同版原句不可定位`,
    };
  }

  if (!rawQuote) {
    return {
      docTitle,
      quote: '',
      sameRevision: true,
      valid: false,
      reason: '缺少原句引文，无法定位同版原句',
      revisionId: current.revisionId,
      revisionNo: current.revisionNo,
      paragraphNo: null,
      chunkId: chunk?.id ?? question.citation.chunkId,
      heading: chunk?.heading ?? question.citation.heading,
      locator: `《${doc.title}》v${current.revisionNo} · 原句缺失`,
    };
  }

  const found = findQuoteRange(doc.readerText, rawQuote);
  if (!found) {
    return {
      docTitle,
      quote: rawQuote,
      sameRevision: true,
      valid: false,
      reason: '原文中无法定位本版原句，可能已修订',
      revisionId: current.revisionId,
      revisionNo: current.revisionNo,
      paragraphNo: null,
      chunkId: chunk?.id ?? question.citation.chunkId,
      heading: chunk?.heading ?? question.citation.heading,
      locator: `《${doc.title}》v${current.revisionNo} · 原文中未找到原句`,
    };
  }

  const hitBlock =
    doc.blocks.find(
      (block) => block.type === 'p' && block.end > found.start && block.start < found.end,
    ) ??
    doc.blocks.find((block) => block.end > found.start && block.start < found.end);
  let expandedStart = found.start;
  let expandedEnd = found.end;
  if (hitBlock) {
    const localStart = Math.max(
      0,
      Math.min(found.start - hitBlock.start, hitBlock.text.length),
    );
    const localEnd = Math.max(
      localStart,
      Math.min(found.end - hitBlock.start, hitBlock.text.length),
    );
    const localExpanded = expandToSentence(hitBlock.text, localStart, localEnd);
    expandedStart = hitBlock.start + localExpanded.start;
    expandedEnd = hitBlock.start + localExpanded.end;
  } else {
    const expanded = expandToSentence(doc.readerText, found.start, found.end);
    expandedStart = expanded.start;
    expandedEnd = expanded.end;
  }
  let start = Math.max(0, expandedStart);
  let end = Math.min(doc.readerText.length, expandedEnd);
  while (start < end && /\s/.test(doc.readerText[start])) start += 1;
  while (end > start && /\s/.test(doc.readerText[end - 1])) end -= 1;
  const quote = doc.readerText.slice(start, end);
  const anchor = createSourceAnchor(doc, notebookId, start, end);
  if (!anchor || !quote) {
    return {
      docTitle,
      quote: quote || rawQuote,
      sameRevision: true,
      valid: false,
      reason: '原句锚点无效，无法定位同版原句',
      revisionId: current.revisionId,
      revisionNo: current.revisionNo,
      paragraphNo: null,
      chunkId: chunk?.id ?? question.citation.chunkId,
      heading: chunk?.heading ?? question.citation.heading,
      locator: `《${doc.title}》v${current.revisionNo} · 原句锚点无效`,
    };
  }

  let blockIndex = -1;
  let paragraphNo: number | null = null;
  for (let i = 0; i < doc.blocks.length; i += 1) {
    const block = doc.blocks[i];
    if (block.type === 'p' && block.end > start && block.start < end) {
      blockIndex = i;
      paragraphNo = paragraphNumberAt(doc, i);
      break;
    }
  }
  if (blockIndex < 0) {
    const fallbackBlock = doc.blocks.findIndex((block) => block.end > start && block.start < end);
    if (fallbackBlock >= 0) blockIndex = fallbackBlock;
  }
  const heading = chunk?.heading ?? question.citation.heading;
  const locator = `《${doc.title}》v${current.revisionNo} · ${
    paragraphNo !== null ? `第 ${paragraphNo} 段` : `位置见原文`
  }${heading ? ` · ${heading}` : ''}`;

  return {
    docTitle: doc.title,
    quote,
    sameRevision: true,
    valid: true,
    start,
    end,
    anchor,
    revisionId: current.revisionId,
    revisionNo: current.revisionNo,
    paragraphNo,
    blockIndex: blockIndex >= 0 ? blockIndex : undefined,
    chunkId: chunk?.id ?? question.citation.chunkId,
    heading,
    locator,
  };
}

function dedupeAttempts(attempts: QuizAttempt[]): QuizAttempt[] {
  const indexed = attempts.map((attempt, index) => ({ attempt, index }));
  indexed.sort(
    (a, b) =>
      (a.attempt?.createdAt ?? 0) - (b.attempt?.createdAt ?? 0) || a.index - b.index,
  );
  const seenIds = new Set<string>();
  const seenIdempotency = new Set<string>();
  const unique: QuizAttempt[] = [];
  for (const { attempt } of indexed) {
    if (!attempt || !attempt.id) continue;
    if (seenIds.has(attempt.id)) continue;
    const key = (attempt.idempotencyKey ?? '').trim();
    if (key && seenIdempotency.has(key)) continue;
    seenIds.add(attempt.id);
    if (key) seenIdempotency.add(key);
    unique.push(attempt);
  }
  return unique;
}

export interface BuildWrongAnswerIndexInput {
  notebookId: string;
  docs: Doc[];
  chunks: Chunk[];
  attempts: QuizAttempt[];
}

export function buildWrongAnswerIndex(input: BuildWrongAnswerIndexInput): WrongAnswerIndex {
  const notebookId = input.notebookId || '';
  const docsById = new Map(input.docs.map((doc) => [doc.id, doc]));
  const chunksById = new Map(input.chunks.map((chunk) => [chunk.id, chunk]));
  const records: WrongAnswerRecord[] = [];
  const streak = new Map<string, number>();
  const seenRecordIds = new Set<string>();
  const outcomeByKey = new Map<string, { status: 'pending' | 'resolved'; at: number }>();

  for (const attempt of dedupeAttempts(input.attempts)) {
    if (attempt.submitted === false) continue;
    const wrongByKey = new Map<string, WrongAnswerRecord[]>();
    const correctKeys = new Set<string>();
    const questions = Array.isArray(attempt.questions) ? attempt.questions : [];
    questions.forEach((question, index) => {
      if (!question || !question.citation || typeof question.citation.docId !== 'string') return;
      const answer = attempt.answers?.[index];
      if (!isQuestionAnswered(question, answer)) return;
      const doc = docsById.get(question.citation.docId) ?? null;
      const chunk = findQuestionChunk(question, doc, chunksById, input.chunks);
      const concept = deriveConcept(question, chunk);
      const quote = rawQuoteOf(question);
      const expected = expectedRevisionOf(question, doc);
      const key = makeWrongReviewKey({
        notebookId,
        docId: question.citation.docId,
        revisionId: expected.revisionId,
        revisionNo: expected.revisionNo,
        concept,
        quote: quote || question.stem,
      });
      if (isQuizAnswerCorrect(question, answer)) {
        if (!wrongByKey.has(key)) correctKeys.add(key);
        return;
      }
      const recordId = `${attempt.id}:${question.id}`;
      if (seenRecordIds.has(recordId)) return;
      seenRecordIds.add(recordId);
      const location = locateSameEditionSentence({ notebookId, question, doc, chunk });
      const standard = standardAnswerOf(question);
      const cause = classifyWrongCause(question);
      const record: WrongAnswerRecord = {
        id: recordId,
        notebookId,
        attemptId: attempt.id,
        questionId: question.id,
        idempotencyKey: attempt.idempotencyKey,
        createdAt: attempt.createdAt ?? 0,
        reviewKey: key,
        concept,
        docId: question.citation.docId,
        docTitle: location.docTitle,
        revisionId: location.revisionId,
        revisionNo: location.revisionNo,
        chunkId: location.chunkId,
        heading: location.heading,
        questionType:
          question.type ?? (question.options.length > 0 ? 'cloze' : 'numeric'),
        stem: question.stem,
        explanation: question.explanation,
        userAnswer: answer,
        userChoiceLabel: formatQuizAnswerLabel(question, answer),
        standardAnswer: standard.value,
        standardAnswerLabel: standard.label,
        cause,
        quote: location.quote || quote || question.stem,
        sentenceStart: location.start,
        sentenceEnd: location.end,
        paragraphNo: location.paragraphNo ?? null,
        anchor: location.anchor,
        sameRevision: location.sameRevision,
        valid: location.valid,
        invalidReason: location.reason,
        locator: location.locator,
        consecutiveWrong: 0,
      };
      const list = wrongByKey.get(key) ?? [];
      list.push(record);
      wrongByKey.set(key, list);
    });

    // 同一作答记录内同一归并键只推进一次连错，防止连点/重复题面重复计数
    for (const [key, list] of wrongByKey) {
      const next = (streak.get(key) ?? 0) + 1;
      streak.set(key, next);
      for (const record of list) record.consecutiveWrong = next;
      records.push(...list);
      outcomeByKey.set(key, { status: 'pending', at: attempt.createdAt ?? 0 });
    }
    for (const key of correctKeys) {
      if (!wrongByKey.has(key)) {
        streak.set(key, 0);
        const previous = outcomeByKey.get(key);
        if (previous && previous.status === 'pending') {
          outcomeByKey.set(key, { status: 'resolved', at: attempt.createdAt ?? 0 });
        }
      }
    }
  }

  const grouped = new Map<string, WrongAnswerRecord[]>();
  for (const record of records) {
    const list = grouped.get(record.reviewKey) ?? [];
    list.push(record);
    grouped.set(record.reviewKey, list);
  }
  const groups: WrongReviewGroup[] = [];
  for (const [key, list] of grouped) {
    const sorted = [...list].sort(
      (a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id),
    );
    const latest = sorted[0];
    const distinctAttempts = new Set(sorted.map((record) => record.attemptId));
    groups.push({
      key,
      notebookId: latest.notebookId,
      docId: latest.docId,
      docTitle: latest.docTitle,
      revisionId: latest.revisionId,
      revisionNo: latest.revisionNo,
      concept: latest.concept,
      quote: latest.quote,
      chunkId: latest.chunkId,
      heading: latest.heading,
      cause: latest.cause,
      valid: latest.valid,
      sameRevision: latest.sameRevision,
      invalidReason: latest.invalidReason,
      anchor: latest.anchor,
      paragraphNo: latest.paragraphNo ?? null,
      count: distinctAttempts.size,
      consecutiveWrong: latest.consecutiveWrong,
      latestAt: latest.createdAt,
      latest,
      records: sorted,
      standardAnswerLabel: latest.standardAnswerLabel,
      userChoiceLabel: latest.userChoiceLabel,
      stem: latest.stem,
    });
  }
  groups.sort((a, b) => b.latestAt - a.latestAt || b.count - a.count);
  const historyGroups = groups.filter(
    (group) => group.valid && group.sameRevision && Boolean(group.anchor),
  );
  const pendingGroups = historyGroups.filter(
    (group) => outcomeByKey.get(group.key)?.status !== 'resolved',
  );
  const resolvedGroups = historyGroups.filter(
    (group) => outcomeByKey.get(group.key)?.status === 'resolved',
  );
  const resolvedAtByKey: Record<string, number> = {};
  for (const group of resolvedGroups) {
    resolvedAtByKey[group.key] = outcomeByKey.get(group.key)?.at ?? 0;
  }
  const resolvedKeys = resolvedGroups.map((group) => group.key);
  // 兼容旧调用：activeGroups 语义为当前仍未解除的待办；历史请用 groups / historyGroups / records
  const activeGroups = pendingGroups;

  const byDoc: Record<string, WrongReviewGroup[]> = {};
  const byDocCount: Record<string, number> = {};
  const byConcept: Record<string, WrongReviewGroup[]> = {};
  const byConceptCount: Record<string, number> = {};
  const byQuote: Record<string, WrongReviewGroup[]> = {};
  const byQuoteCount: Record<string, number> = {};
  for (const group of activeGroups) {
    (byDoc[group.docId] ??= []).push(group);
    byDocCount[group.docId] = (byDocCount[group.docId] ?? 0) + group.count;

    const conceptKey = normalizeReviewText(group.concept);
    (byConcept[conceptKey] ??= []).push(group);
    byConceptCount[conceptKey] = (byConceptCount[conceptKey] ?? 0) + group.count;

    const quoteKey = `${group.docId}|${group.revisionId ?? ''}|${normalizeReviewText(group.quote)}`;
    (byQuote[quoteKey] ??= []).push(group);
    byQuoteCount[quoteKey] = (byQuoteCount[quoteKey] ?? 0) + group.count;
  }
  const pendingTotal = pendingGroups.reduce((sum, group) => sum + group.count, 0);
  const historyTotal = historyGroups.reduce((sum, group) => sum + group.count, 0);
  const total = pendingTotal;

  return {
    notebookId,
    records,
    groups,
    activeGroups,
    pendingGroups,
    resolvedGroups,
    historyGroups,
    resolvedKeys,
    resolvedAtByKey,
    byDoc,
    byDocCount,
    byConcept,
    byConceptCount,
    byQuote,
    byQuoteCount,
    total,
    pendingTotal,
    historyTotal,
  };
}

export function wrongGroupsForDocRevision(
  index: WrongAnswerIndex,
  docId: string,
  revisionId?: string,
): WrongReviewGroup[] {
  const list = index.byDoc[docId] ?? [];
  if (!revisionId) return list;
  return list.filter(
    (group) => group.notebookId === index.notebookId && group.revisionId === revisionId,
  );
}

export function countWrongForDoc(
  index: WrongAnswerIndex,
  docId: string,
  revisionId?: string,
): number {
  return wrongGroupsForDocRevision(index, docId, revisionId).reduce(
    (sum, group) => sum + group.count,
    0,
  );
}

export function wrongGroupsForConcept(
  index: WrongAnswerIndex,
  concept: string,
  notebookId = index.notebookId,
): WrongReviewGroup[] {
  const list = index.byConcept[normalizeReviewText(concept)] ?? [];
  return list.filter((group) => group.notebookId === notebookId);
}

export function wrongGroupsForQuote(
  index: WrongAnswerIndex,
  docId: string,
  revisionId: string | undefined,
  quote: string,
): WrongReviewGroup[] {
  const key = `${docId}|${revisionId ?? ''}|${normalizeReviewText(quote)}`;
  return (index.byQuote[key] ?? []).filter(
    (group) => group.notebookId === index.notebookId,
  );
}

export function findWrongRecordForQuestion(
  index: WrongAnswerIndex,
  attemptId: string | undefined,
  questionId: string,
): WrongAnswerRecord | null {
  if (!attemptId) return null;
  return (
    index.records.find(
      (record) => record.attemptId === attemptId && record.questionId === questionId,
    ) ?? null
  );
}

export interface WrongCauseSpeechItem {
  id: string;
  groupKey: string;
  text: string;
}

export function buildWrongCauseSpeechQueue(
  groups: WrongReviewGroup[],
): WrongCauseSpeechItem[] {
  const seen = new Set<string>();
  const queue: WrongCauseSpeechItem[] = [];
  for (const group of groups) {
    if (!group.valid || !group.sameRevision || !group.anchor) continue;
    if (seen.has(group.key)) continue;
    seen.add(group.key);
    const streak =
      group.consecutiveWrong >= 2 ? `连续错 ${group.consecutiveWrong} 次。` : '';
    queue.push({
      id: `cause:${group.key}`,
      groupKey: group.key,
      text: `《${group.docTitle}》${group.concept}，${group.cause.label}。${streak}标准答案是 ${group.standardAnswerLabel}，你选择了 ${group.latest.userChoiceLabel}。${group.cause.detail} 原句：${group.quote}`,
    });
    if (queue.length >= 12) break;
  }
  return queue;
}

export function wrongCauseListenState(
  ttsSupported: boolean,
  queueLength: number,
): { enabled: boolean; reason?: string } {
  if (!ttsSupported) {
    return { enabled: false, reason: '当前环境不支持本地语音合成，只听错因暂未接通' };
  }
  if (queueLength <= 0) {
    return { enabled: false, reason: '暂无待复习错因可听' };
  }
  return { enabled: true };
}

export interface WrongVariantEntry {
  enabled: boolean;
  reason?: string;
  segment?: QuizWeakSegment;
}

export interface WrongVariantSource {
  key?: string;
  valid: boolean;
  sameRevision: boolean;
  anchor?: SourceAnchorRef;
  invalidReason?: string;
  docId: string;
  docTitle: string;
  chunkId?: string;
  heading?: string;
  quote: string;
  revisionId?: string;
  revisionNo?: number;
  cause: WrongCause;
  concept: string;
  standardAnswerLabel: string;
}

export function buildVariantWeakSegment(group: WrongVariantSource): WrongVariantEntry {
  if (!group.valid || !group.sameRevision || !group.anchor) {
    return {
      enabled: false,
      reason: group.invalidReason ?? '同版原句不可定位，变式入口暂未接通',
    };
  }
  const variantKey =
    group.key ??
    makeWrongReviewKey({
      notebookId: '',
      docId: group.docId,
      revisionId: group.revisionId,
      revisionNo: group.revisionNo,
      concept: group.concept,
      quote: group.quote,
    });
  return {
    enabled: true,
    segment: {
      id: `wrong-variant:${variantKey}`,
      origin: 'wrong_answer',
      label: `错因变式 · ${group.cause.label}`,
      detail: `${group.concept} · ${group.cause.shortLabel} · ${group.standardAnswerLabel}`,
      docId: group.docId,
      docTitle: group.docTitle,
      chunkId: group.chunkId,
      heading: group.heading,
      quote: group.quote,
      revisionId: group.revisionId,
      revisionNo: group.revisionNo,
      valid: true,
    },
  };
}

export interface WrongGraphNodeLike {
  id: string;
  kind: string;
  docId?: string;
  chunkId?: string;
  label: string;
}

export interface WrongGraphLink {
  byNode: Record<string, WrongReviewGroup[]>;
  counts: Record<string, number>;
  markedNodeIds: string[];
}

export function linkWrongGroupsToGraph(
  nodes: WrongGraphNodeLike[],
  groups: WrongReviewGroup[],
): WrongGraphLink {
  const nodeMap = new Map(nodes.map((node) => [node.id, node]));
  const byNode: Record<string, WrongReviewGroup[]> = {};
  const counts: Record<string, number> = {};
  const push = (nodeId: string, group: WrongReviewGroup) => {
    if (!nodeMap.has(nodeId)) return;
    byNode[nodeId] = [...(byNode[nodeId] ?? []), group];
    counts[nodeId] = (counts[nodeId] ?? 0) + group.count;
  };
  for (const group of groups) {
    if (!group.valid || !group.sameRevision) continue;
    push('root', group);
    push(`doc:${group.docId}`, group);
    for (const node of nodes) {
      if (node.kind === 'section' && node.docId === group.docId) {
        const headingMatch =
          Boolean(group.heading) &&
          normalizeReviewText(node.label) === normalizeReviewText(group.heading);
        const chunkMatch = Boolean(group.chunkId) && node.chunkId === group.chunkId;
        if (headingMatch || chunkMatch) push(node.id, group);
      } else if (node.kind === 'term' && node.docId === group.docId) {
        const term = normalizeReviewText(node.label);
        if (!term) continue;
        const concept = normalizeReviewText(group.concept);
        const conceptMatch = Boolean(concept) && (concept.includes(term) || term.includes(concept));
        const quoteMatch = normalizeReviewText(group.quote).includes(term);
        const stemMatch = normalizeReviewText(group.stem).includes(term);
        if (conceptMatch || quoteMatch || stemMatch) push(node.id, group);
      }
    }
  }
  const markedNodeIds = Object.keys(byNode).filter(
    (nodeId) => (byNode[nodeId]?.length ?? 0) > 0,
  );
  return { byNode, counts, markedNodeIds };
}
