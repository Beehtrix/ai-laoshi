// R5-4 三箱错卡复习：纯函数模型（排期、乱序、错卡筛选、来源证据、CSV 导出回读、旧卡兼容）
import { createSourceAnchor, expandToSentence, sourceRevisionOf } from './sourceAnchor.ts';
import type {
  Card,
  CardBox,
  CardEvidence,
  CardOrigin,
  CardRating,
  CardReviewEvent,
  CardStatus,
  Chunk,
  Citation,
  Doc,
  NoteSourceRef,
  OutlineSection,
  ProvenanceKind,
  SourceAnchorRef,
} from './types.ts';
import type { WrongAnswerRecord } from './wrongReview.ts';

export const CARD_BOX_LABELS: Record<CardBox, string> = {
  unknown: '不会',
  fuzzy: '模糊',
  known: '会',
};

export const CARD_BOX_INTERVALS: Record<CardBox, number> = {
  unknown: 1,
  fuzzy: 3,
  known: 7,
};

export const CARD_RATING_ORDER: CardRating[] = ['known', 'fuzzy', 'unknown'];

export const CARD_ORIGIN_LABELS: Record<CardOrigin, string> = {
  wrong: '错题',
  outline: '提纲',
  qa: '问答依据',
  definition: '术语定义',
  excerpt: '摘录',
};

export const CARD_BOX_ORDER: CardBox[] = ['unknown', 'fuzzy', 'known'];

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function startOfLocalDay(timestamp: number): number {
  const safe = Number.isFinite(timestamp) ? timestamp : Date.now();
  const date = new Date(safe);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export function addLocalDays(timestamp: number, days: number): number {
  const date = new Date(startOfLocalDay(timestamp));
  date.setDate(date.getDate() + days);
  return date.getTime();
}

export function formatCardDueDate(timestamp: number): string {
  if (!Number.isFinite(timestamp)) return '';
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function isCardBox(value: unknown): value is CardBox {
  return value === 'unknown' || value === 'fuzzy' || value === 'known';
}

export function isCardOrigin(value: unknown): value is CardOrigin {
  return (
    value === 'wrong' ||
    value === 'outline' ||
    value === 'qa' ||
    value === 'definition' ||
    value === 'excerpt'
  );
}

export function cardOriginOf(card: Card): CardOrigin {
  if (card.origin && isCardOrigin(card.origin)) return card.origin;
  if (card.wrong) return 'wrong';
  if (card.provenance === 'excerpt') return 'excerpt';
  return 'definition';
}

export function cardBoxOf(card: Card): CardBox {
  if (card.box && isCardBox(card.box)) return card.box;
  if (card.status === 'known') return 'known';
  return 'unknown';
}

export function cardBoxLabel(card: Card): string {
  if (card.box && isCardBox(card.box)) return CARD_BOX_LABELS[card.box];
  if (card.status === 'known') return CARD_BOX_LABELS.known;
  if (card.status === 'new') return '未学习';
  return CARD_BOX_LABELS.unknown;
}

export function cardDueAtOf(card: Card, fallbackNow = Date.now()): number {
  if (typeof card.dueAt === 'number' && Number.isFinite(card.dueAt)) return card.dueAt;
  return startOfLocalDay(card.lastReviewedAt ?? card.createdAt ?? fallbackNow);
}

function reviewDays(rating:CardRating, card?:Pick<Card,'reviewHistory'>) {
  if (rating !== 'known' || !Array.isArray(card?.reviewHistory)) return CARD_BOX_INTERVALS[rating];
  let consecutive = 0;
  for (let i=card.reviewHistory.length-1; i>=0 && consecutive<3; i--) {
    if (card.reviewHistory[i]?.rating!=='known') break;
    consecutive++;
  }
  return [7,14,30,60][consecutive];
}

export function nextDueAtForRating(rating: CardRating, now = Date.now(), card?:Pick<Card,'reviewHistory'>): number {
  return addLocalDays(now, reviewDays(rating,card));
}

export interface RatingSchedulePreview {
  rating: CardRating;
  label: string;
  intervalDays: number;
  dueAt: number;
  dueDate: string;
}

export function getRatingSchedulePreview(now = Date.now(), card?:Pick<Card,'reviewHistory'>): RatingSchedulePreview[] {
  return CARD_RATING_ORDER.map((rating) => {
    const dueAt = nextDueAtForRating(rating, now, card);
    return {
      rating,
      label: CARD_BOX_LABELS[rating],
      intervalDays: reviewDays(rating, card),
      dueAt,
      dueDate: formatCardDueDate(dueAt),
    };
  });
}

export function rateCard(card: Card, rating: CardRating, now = Date.now()): Card {
  const box = rating;
  const previousBox = card.box ?? cardBoxOf(card);
  const dueAt = nextDueAtForRating(rating, now, card);
  const history = Array.isArray(card.reviewHistory) ? card.reviewHistory : [];
  const event: CardReviewEvent = {
    id: `cardrev-${now}-${box}-${history.length + 1}`,
    at: now,
    rating,
    box,
    dueAt,
    previousBox,
    ...(typeof card.dueAt === 'number' ? { previousDueAt: card.dueAt } : {}),
  };
  return {
    ...card,
    status: rating === 'known' ? 'known' : 'review',
    box,
    dueAt,
    lastReviewedAt: now,
    reviewHistory: [...history, event],
  };
}

export function isWrongCard(card: Card): boolean {
  if (card.wrong || card.origin === 'wrong' || card.status === 'review') return true;
  return card.box === 'unknown' && card.status !== 'new';
}

export function countCardBoxes(cards: Card[]): Record<CardBox, number> {
  const counts: Record<CardBox, number> = { unknown: 0, fuzzy: 0, known: 0 };
  for (const card of cards) {
    const box = card.box ?? (card.status === 'known' ? 'known' : card.status === 'review' ? 'unknown' : null);
    if (box) counts[box] += 1;
  }
  return counts;
}

export function shuffleCards<T>(cards: T[], seed = 1): T[] {
  const result = [...cards];
  let state = Math.floor(Math.abs(seed)) % 2147483647;
  if (state <= 0) state = 1;
  const next = () => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  };
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function compact(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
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
  let compactSource = '';
  const map: number[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (!/\s/.test(ch)) {
      compactSource += ch;
      map.push(i);
    }
  }
  const needle = quote.replace(/\s+/g, '');
  if (!needle) return null;
  const idx = compactSource.indexOf(needle);
  if (idx < 0) return null;
  return { start: map[idx], end: map[idx + needle.length - 1] + 1 };
}

function anchorForQuoteInDoc(
  doc: Doc,
  notebookId: string,
  quote: string,
  fallbackChunk?: Chunk | null,
): SourceAnchorRef | undefined {
  const clean = compact(quote);
  if (clean) {
    const found = findQuoteRange(doc.readerText, clean);
    if (found) {
      const expanded = expandToSentence(doc.readerText, found.start, found.end);
      const anchor = createSourceAnchor(doc, notebookId, expanded.start, expanded.end);
      if (anchor) return anchor;
    }
  }
  if (fallbackChunk && notebookId) {
    return createSourceAnchor(doc, notebookId, fallbackChunk.start, fallbackChunk.end) ?? undefined;
  }
  return undefined;
}

export function evidenceFromCitation(
  citation: Citation | null | undefined,
  doc?: Doc | null,
  notebookId = '',
): CardEvidence | null {
  if (!citation) return null;
  const quote = compact(citation.snapshot?.quote ?? citation.text ?? '');
  let anchor = citation.anchor;
  if (!anchor && doc && notebookId && quote) {
    const snapshotId = citation.snapshot?.revisionId;
    const sameRevision = snapshotId ? snapshotId === sourceRevisionOf(doc).revisionId : true;
    if (sameRevision) anchor = anchorForQuoteInDoc(doc, notebookId, quote);
  }
  return {
    docId: citation.docId,
    docTitle: citation.docTitle,
    chunkId: citation.chunkId,
    heading: citation.heading,
    quote,
    ...(anchor ? { anchor } : {}),
    ...(citation.snapshot?.revisionId ?? anchor?.revisionId
      ? { revisionId: citation.snapshot?.revisionId ?? anchor?.revisionId }
      : {}),
    ...(citation.snapshot?.revisionNo ?? citation.revisionNo
      ? {
          revisionNo: citation.snapshot?.revisionNo ?? citation.revisionNo,
        }
      : {}),
  };
}

export function evidenceFromDocChunk(
  doc: Doc,
  chunk: Chunk | null | undefined,
  notebookId: string,
  quote?: string,
): CardEvidence | null {
  const revision = sourceRevisionOf(doc);
  const clean = compact(quote) || compact(chunk?.text);
  const anchor = anchorForQuoteInDoc(doc, notebookId, clean, chunk ?? null);
  return {
    docId: doc.id,
    docTitle: doc.title,
    ...(chunk ? { chunkId: chunk.id, heading: chunk.heading } : {}),
    quote: clean,
    ...(anchor ? { anchor } : {}),
    ...(revision.revisionId ? { revisionId: revision.revisionId } : {}),
    ...(typeof revision.revisionNo === 'number' ? { revisionNo: revision.revisionNo } : {}),
  };
}

export function evidenceFromNoteSourceRef(ref: NoteSourceRef): CardEvidence {
  return {
    docId: ref.sourceId,
    docTitle: ref.docTitle,
    ...(ref.chunkId ? { chunkId: ref.chunkId } : {}),
    ...(ref.locator ? { heading: ref.locator } : {}),
    quote: compact(ref.quote ?? ref.snapshotText ?? ''),
    ...(ref.anchor ? { anchor: ref.anchor } : {}),
    ...(ref.revisionId ? { revisionId: ref.revisionId } : {}),
    ...(typeof ref.revisionNo === 'number' ? { revisionNo: ref.revisionNo } : {}),
  };
}

export interface AnswerCardInput {
  id: string;
  question: string;
  answerText: string;
  provenance: ProvenanceKind;
  now?: number;
  refs: NoteSourceRef[];
  generationLabel?: string;
}

export function buildAnswerCard(input: AnswerCardInput): Card {
  const now = input.now ?? Date.now();
  const question = compact(input.question);
  const evidence = (input.refs ?? []).map(evidenceFromNoteSourceRef);
  const primary = evidence[0];
  const primaryRef = input.refs?.[0];
  const baseCard: Card = {
    id: input.id,
    front: question ? `问答：${question}` : '问答：已存回答',
    back: input.answerText,
    docId: primary?.docId ?? '',
    docTitle: primary?.docTitle ?? `回答：${question.slice(0, 20) || '未命名提问'}`,
    chunkId: primary?.chunkId ?? '',
    status: 'new',
    createdAt: now,
    provenance: input.provenance,
  };
  return upgradeNewCard(baseCard, {
    now,
    origin: 'qa',
    sourceQuote: primary?.quote ?? '',
    anchor: primary?.anchor ?? primaryRef?.anchor,
    evidence,
    ...(typeof primaryRef?.paragraphNo === 'number' ? { paragraphNo: primaryRef.paragraphNo } : {}),
  });
}

export interface UpgradeCardOptions {
  now?: number;
  origin: CardOrigin;
  sourceQuote?: string;
  anchor?: SourceAnchorRef;
  evidence?: CardEvidence[];
  wrong?: boolean;
  questionId?: string;
  attemptId?: string;
  paragraphNo?: number | null;
}

export function upgradeNewCard(card: Card, options: UpgradeCardOptions): Card {
  const now = options.now ?? card.createdAt ?? Date.now();
  const evidence = (options.evidence ?? []).filter((item) => item && item.docId);
  const primary = evidence[0];
  const anchor = options.anchor ?? primary?.anchor;
  const sourceQuote = compact(options.sourceQuote ?? primary?.quote);
  return {
    ...card,
    origin: options.origin,
    box: card.box ?? 'unknown',
    dueAt: card.dueAt ?? startOfLocalDay(card.createdAt ?? now),
    reviewHistory: card.reviewHistory ?? [],
    ...(evidence.length > 0 ? { evidence } : {}),
    ...(anchor ? { anchor } : {}),
    ...(sourceQuote ? { sourceQuote } : {}),
    ...(options.wrong ? { wrong: true } : {}),
    ...(options.questionId ? { questionId: options.questionId } : {}),
    ...(options.attemptId ? { attemptId: options.attemptId } : {}),
    ...(options.paragraphNo !== undefined && options.paragraphNo !== null
      ? { paragraphNo: options.paragraphNo }
      : {}),
  };
}

export function upgradeOutlineCards(
  cards: Card[],
  section: OutlineSection,
  docs: Doc[],
  notebookId: string,
  now = Date.now(),
): Card[] {
  return cards.map((card) => {
    const citationPoint =
      section.points.find(
        (point) =>
          point.citation &&
          point.citation.chunkId === card.chunkId &&
          (compact(point.text).includes(compact(card.front)) ||
            compact(point.text).includes(compact(card.back))),
      ) ??
      section.points.find(
        (point) => point.citation && point.citation.chunkId === card.chunkId,
      );
    const citation = citationPoint?.citation;
    const doc =
      docs.find((item) => item.id === (citation?.docId ?? card.docId)) ??
      docs.find((item) => item.id === card.docId) ??
      null;
    const evidence = evidenceFromCitation(citation, doc, notebookId);
    return upgradeNewCard(card, {
      now,
      origin: 'outline',
      sourceQuote: evidence?.quote ?? citation?.snapshot?.quote ?? citation?.text ?? card.back,
      anchor: evidence?.anchor ?? citation?.anchor,
      evidence: evidence ? [evidence] : [],
    });
  });
}

export function upgradeDefinitionCards(
  cards: Card[],
  docs: Doc[],
  chunks: Chunk[],
  notebookId: string,
  now = Date.now(),
): Card[] {
  return cards.map((card) => {
    const doc = docs.find((item) => item.id === card.docId) ?? null;
    const chunk = chunks.find((item) => item.id === card.chunkId) ?? null;
    const evidence = doc ? evidenceFromDocChunk(doc, chunk, notebookId, card.sourceQuote ?? card.back) : null;
    return upgradeNewCard(card, {
      now,
      origin: 'definition',
      sourceQuote: evidence?.quote ?? card.back,
      anchor: evidence?.anchor,
      evidence: evidence ? [evidence] : [],
    });
  });
}

export function buildWrongAnswerCard(
  record: WrongAnswerRecord,
  options: { id?: string; now?: number } = {},
): Card {
  const now = options.now ?? record.createdAt ?? Date.now();
  const front = compact(`错题·${record.concept}：${record.stem}`) || `错题·${record.concept}`;
  const back = [
    `标准答案：${record.standardAnswerLabel}`,
    `你的选择：${record.userChoiceLabel}`,
    `错因：${record.cause.label}——${record.cause.detail}`,
    compact(record.explanation),
    `同版原句：${record.quote}`,
  ]
    .filter(Boolean)
    .join('\n');
  const evidence: CardEvidence = {
    docId: record.docId,
    docTitle: record.docTitle,
    ...(record.chunkId ? { chunkId: record.chunkId } : {}),
    ...(record.heading ? { heading: record.heading } : {}),
    quote: record.quote,
    ...(record.anchor ? { anchor: record.anchor } : {}),
    ...(record.revisionId ? { revisionId: record.revisionId } : {}),
    ...(typeof record.revisionNo === 'number' ? { revisionNo: record.revisionNo } : {}),
  };
  return {
    id: options.id ?? `card-wrong-${record.id}`,
    front,
    back,
    docId: record.docId,
    docTitle: record.docTitle,
    chunkId: record.chunkId ?? '',
    status: 'review',
    createdAt: now,
    provenance: 'local_compose',
    origin: 'wrong',
    box: 'unknown',
    dueAt: startOfLocalDay(now),
    reviewHistory: [],
    sourceQuote: record.quote,
    evidence: [evidence],
    wrong: true,
    questionId: record.questionId,
    attemptId: record.attemptId,
    ...(record.revisionId ? { revisionId: record.revisionId } : {}),
    ...(typeof record.revisionNo === 'number' ? { revisionNo: record.revisionNo } : {}),
    ...(record.anchor ? { anchor: record.anchor } : {}),
    ...(typeof record.paragraphNo === 'number' ? { paragraphNo: record.paragraphNo } : {}),
  };
}

function normalizeKey(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

export interface WrongCardAttachResult {
  cards: Card[];
  created: number;
  marked: number;
}

export function attachWrongAnswerCards(
  cards: Card[],
  records: WrongAnswerRecord[],
  now = Date.now(),
): WrongCardAttachResult {
  if (!Array.isArray(records) || records.length === 0) {
    return { cards, created: 0, marked: 0 };
  }
  const wrongChunks = new Set(
    records.map((record) => record.chunkId).filter((id): id is string => Boolean(id)),
  );
  let marked = 0;
  const dueToday = startOfLocalDay(now);
  let next = cards.map((card) => {
    if (!card.chunkId || !wrongChunks.has(card.chunkId)) return card;
    marked += 1;
    return {
      ...card,
      status: 'review' as CardStatus,
      box: 'unknown' as CardBox,
      dueAt: dueToday,
      wrong: true,
    };
  });
  let created = 0;
  for (const record of records) {
    const targetId = `card-wrong-${record.id}`;
    const existing = next.find(
      (card) =>
        card.origin === 'wrong' &&
        card.docId === record.docId &&
        ((record.questionId && card.questionId === record.questionId) ||
          (card.sourceQuote &&
            normalizeKey(card.sourceQuote) === normalizeKey(record.quote) &&
            normalizeKey(card.front).includes(normalizeKey(record.concept)))),
    );
    const fresh = buildWrongAnswerCard(record, { id: targetId, now });
    if (existing) {
      const updated: Card = {
        ...fresh,
        id: existing.id,
        createdAt: existing.createdAt,
        reviewHistory: existing.reviewHistory,
        lastReviewedAt: existing.lastReviewedAt,
        ...(existing.evidence && existing.evidence.length > 0
          ? { evidence: existing.evidence }
          : {}),
      };
      next = next.map((card) => (card.id === existing.id ? updated : card));
    } else {
      let uniqueId = fresh.id;
      let seq = 2;
      while (next.some((card) => card.id === uniqueId)) {
        uniqueId = `${fresh.id}-${seq}`;
        seq += 1;
      }
      next = [{ ...fresh, id: uniqueId }, ...next];
      created += 1;
    }
  }
  return { cards: next, created, marked };
}

// ============ CSV 导出与回读 ============

export const CARD_CSV_HEADERS = [
  '卡片ID',
  '正面',
  '背面',
  '出处',
  '资料ID',
  '资料标题',
  '段落ID',
  '状态',
  '来源身份',
  '创建时间',
  '箱位',
  '到期日',
  '到期时间戳',
  '最近复习时间',
  '错卡',
  '来源类型',
  '修订标识',
  '修订号',
  '原句',
  '锚点位置',
  '出处证据',
  '复习历史',
  '题目ID',
  '作答ID',
  '段落序号',
] as const;

const PROVENANCE_VALUES: ProvenanceKind[] = [
  'preset',
  'live_ai',
  'local_compose',
  'local_retrieval',
  'calc',
  'handwritten',
  'excerpt',
];

function isStatus(value: unknown): value is CardStatus {
  return value === 'new' || value === 'review' || value === 'known';
}

function isProvenance(value: unknown): value is ProvenanceKind {
  return typeof value === 'string' && (PROVENANCE_VALUES as string[]).includes(value);
}

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(text) || /^\s|\s$/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function serializeCardsCsv(cards: Card[], now = Date.now()): string {
  const rows: string[][] = [[...CARD_CSV_HEADERS]];
  for (const card of cards) {
    const dueAt = cardDueAtOf(card, now);
    const dueDate = formatCardDueDate(dueAt);
    const originLabel = CARD_ORIGIN_LABELS[cardOriginOf(card)];
    const sourceText = `${originLabel} · 《${card.docTitle}》${card.sourceQuote ? ` · ${card.sourceQuote}` : ''}`;
    rows.push([
      card.id,
      card.front,
      card.back,
      sourceText,
      card.docId,
      card.docTitle,
      card.chunkId,
      card.status,
      card.provenance,
      String(card.createdAt ?? 0),
      card.box ?? '',
      dueDate,
      String(dueAt),
      card.lastReviewedAt !== undefined ? String(card.lastReviewedAt) : '',
      card.wrong === undefined ? '' : card.wrong ? 'true' : 'false',
      card.origin ?? '',
      card.revisionId ?? '',
      card.revisionNo !== undefined ? String(card.revisionNo) : '',
      card.sourceQuote ?? '',
      card.anchor ? JSON.stringify(card.anchor) : '',
      card.evidence !== undefined ? JSON.stringify(card.evidence) : '',
      card.reviewHistory !== undefined ? JSON.stringify(card.reviewHistory) : '',
      card.questionId ?? '',
      card.attemptId ?? '',
      card.paragraphNo !== undefined && card.paragraphNo !== null ? String(card.paragraphNo) : '',
    ]);
  }
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

function parseCsvRows(text: string): string[][] {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i += 1;
      row.push(cell);
      cell = '';
      rows.push(row);
      row = [];
    } else if (ch === '\n') {
      row.push(cell);
      cell = '';
      rows.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((item) => item.some((value) => value.trim() !== ''));
}

const CARD_CSV_ALIASES: Record<string, string> = {
  卡片id: 'id',
  id: 'id',
  正面: 'front',
  front: 'front',
  背面: 'back',
  back: 'back',
  资料id: 'docId',
  docid: 'docId',
  资料标题: 'docTitle',
  doctitle: 'docTitle',
  段落id: 'chunkId',
  chunkid: 'chunkId',
  状态: 'status',
  status: 'status',
  来源身份: 'provenance',
  provenance: 'provenance',
  创建时间: 'createdAt',
  createdat: 'createdAt',
  箱位: 'box',
  box: 'box',
  到期日: 'dueDate',
  duedate: 'dueDate',
  到期时间戳: 'dueAt',
  dueat: 'dueAt',
  最近复习时间: 'lastReviewedAt',
  lastreviewedat: 'lastReviewedAt',
  错卡: 'wrong',
  wrong: 'wrong',
  来源类型: 'origin',
  origin: 'origin',
  修订标识: 'revisionId',
  revisionid: 'revisionId',
  修订号: 'revisionNo',
  revisionno: 'revisionNo',
  原句: 'sourceQuote',
  sourcequote: 'sourceQuote',
  锚点位置: 'anchor',
  anchor: 'anchor',
  出处证据: 'evidence',
  evidence: 'evidence',
  复习历史: 'reviewHistory',
  reviewhistory: 'reviewHistory',
  题目id: 'questionId',
  questionid: 'questionId',
  作答id: 'attemptId',
  attemptid: 'attemptId',
  段落序号: 'paragraphNo',
  paragraphno: 'paragraphNo',
};

function parseJsonValue<T>(text: string): T | null {
  if (!text || !text.trim()) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function parseAnchorValue(text: string): SourceAnchorRef | undefined {
  const value = parseJsonValue<Record<string, unknown>>(text);
  if (!value || typeof value !== 'object') return undefined;
  if (
    typeof value.notebookId !== 'string' ||
    typeof value.sourceId !== 'string' ||
    typeof value.revisionId !== 'string' ||
    typeof value.start !== 'number' ||
    typeof value.end !== 'number'
  ) {
    return undefined;
  }
  return {
    notebookId: value.notebookId,
    sourceId: value.sourceId,
    revisionId: value.revisionId,
    start: value.start,
    end: value.end,
    ...(typeof value.quote === 'string' ? { quote: value.quote } : {}),
  };
}

function parseHistoryValue(text: string): CardReviewEvent[] | null {
  const value = parseJsonValue<unknown>(text);
  if (!Array.isArray(value)) return null;
  const history: CardReviewEvent[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (
      typeof item.id !== 'string' ||
      typeof item.at !== 'number' ||
      !isCardBox(item.rating) ||
      !isCardBox(item.box) ||
      typeof item.dueAt !== 'number'
    ) {
      continue;
    }
    history.push({
      id: item.id,
      at: item.at,
      rating: item.rating,
      box: item.box,
      dueAt: item.dueAt,
      ...(isCardBox(item.previousBox) ? { previousBox: item.previousBox } : {}),
      ...(typeof item.previousDueAt === 'number'
        ? { previousDueAt: item.previousDueAt }
        : {}),
    });
  }
  return history;
}

function parseEvidenceValue(text: string): CardEvidence[] | null {
  const value = parseJsonValue<unknown>(text);
  if (!Array.isArray(value)) return null;
  const evidence: CardEvidence[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.docId !== 'string' || typeof item.docTitle !== 'string') continue;
    const anchor =
      item.anchor && typeof item.anchor === 'object'
        ? parseAnchorValue(JSON.stringify(item.anchor))
        : undefined;
    evidence.push({
      docId: item.docId,
      docTitle: item.docTitle,
      ...(typeof item.chunkId === 'string' ? { chunkId: item.chunkId } : {}),
      ...(typeof item.heading === 'string' ? { heading: item.heading } : {}),
      quote: typeof item.quote === 'string' ? item.quote : '',
      ...(anchor ? { anchor } : {}),
      ...(typeof item.revisionId === 'string' ? { revisionId: item.revisionId } : {}),
      ...(typeof item.revisionNo === 'number' ? { revisionNo: item.revisionNo } : {}),
      ...(typeof item.citationIndex === 'number'
        ? { citationIndex: item.citationIndex }
        : {}),
    });
  }
  return evidence;
}

function parseDueAtValue(timestampText: string, dateText: string): number | undefined {
  if (timestampText.trim()) {
    const value = Number(timestampText);
    if (Number.isFinite(value)) return value;
  }
  const match = dateText.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    if (Number.isFinite(date.getTime())) return date.getTime();
  }
  return undefined;
}

export function parseCardsCsv(text: string): Card[] {
  const rows = parseCsvRows(text);
  if (rows.length < 2) return [];
  const headerMap = rows[0].map((header) => {
    const normalized = header.trim().replace(/^\uFEFF/, '').toLowerCase();
    return CARD_CSV_ALIASES[normalized] ?? normalized;
  });
  const cards: Card[] = [];
  for (let rowIndex = 1; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    const get = (key: string): string => {
      const column = headerMap.indexOf(key);
      return column >= 0 ? (row[column] ?? '') : '';
    };
    const id = get('id').trim();
    const front = get('front');
    const back = get('back');
    if (!id || (!front.trim() && !back.trim())) continue;
    const statusText = get('status').trim();
    const status: CardStatus = isStatus(statusText) ? statusText : 'new';
    const provText = get('provenance').trim();
    const provenance: ProvenanceKind = isProvenance(provText) ? provText : 'excerpt';
    const boxText = get('box').trim();
    const box = isCardBox(boxText) ? boxText : undefined;
    const originText = get('origin').trim();
    const origin = isCardOrigin(originText) ? originText : undefined;
    const anchorText = get('anchor');
    const evidenceText = get('evidence');
    const historyText = get('reviewHistory');
    const dueAt = parseDueAtValue(get('dueAt'), get('dueDate'));
    const createdAt = Number(get('createdAt')) || 0;
    const lastReviewedText = get('lastReviewedAt').trim();
    const revisionNoText = get('revisionNo').trim();
    const paragraphText = get('paragraphNo').trim();
    const wrongText = get('wrong').trim().toLowerCase();
    const card: Card = {
      id,
      front,
      back,
      docId: get('docId'),
      docTitle: get('docTitle'),
      chunkId: get('chunkId'),
      status,
      createdAt,
      provenance,
    };
    if (box) card.box = box;
    if (origin) card.origin = origin;
    if (dueAt !== undefined) card.dueAt = dueAt;
    if (lastReviewedText) {
      const value = Number(lastReviewedText);
      if (Number.isFinite(value)) card.lastReviewedAt = value;
    }
    if (historyText.trim()) {
      const history = parseHistoryValue(historyText);
      if (history) card.reviewHistory = history;
    }
    if (anchorText.trim()) {
      const anchor = parseAnchorValue(anchorText);
      if (anchor) card.anchor = anchor;
    }
    if (evidenceText.trim()) {
      const evidence = parseEvidenceValue(evidenceText);
      if (evidence) card.evidence = evidence;
    }
    const sourceQuote = get('sourceQuote');
    if (sourceQuote) card.sourceQuote = sourceQuote;
    const revisionId = get('revisionId').trim();
    if (revisionId) card.revisionId = revisionId;
    if (revisionNoText) {
      const value = Number(revisionNoText);
      if (Number.isFinite(value)) card.revisionNo = value;
    }
    if (wrongText === 'true' || wrongText === '1' || wrongText === '是') {
      card.wrong = true;
    } else if (wrongText === 'false' || wrongText === '0' || wrongText === '否') {
      card.wrong = false;
    }
    const questionId = get('questionId').trim();
    if (questionId) card.questionId = questionId;
    const attemptId = get('attemptId').trim();
    if (attemptId) card.attemptId = attemptId;
    if (paragraphText) {
      const value = Number(paragraphText);
      if (Number.isFinite(value)) card.paragraphNo = value;
    }
    cards.push(card);
  }
  return cards;
}

function mergeReviewHistory(
  existing: CardReviewEvent[] | undefined,
  incoming: CardReviewEvent[] | undefined,
): CardReviewEvent[] | undefined {
  if (!existing && !incoming) return undefined;
  const merged: CardReviewEvent[] = [];
  const seen = new Set<string>();
  for (const event of [...(existing ?? []), ...(incoming ?? [])]) {
    const key = `${event.id}|${event.at}|${event.rating}|${event.dueAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(event);
  }
  merged.sort((a, b) => a.at - b.at);
  return merged;
}

export function mergeCardsForImport(existing: Card[], imported: Card[]): Card[] {
  const next = [...existing];
  const indexById = new Map<string, number>();
  next.forEach((card, index) => indexById.set(card.id, index));
  for (const incoming of imported) {
    if (!incoming || !incoming.id) continue;
    const position = indexById.get(incoming.id);
    if (position === undefined) {
      indexById.set(incoming.id, next.length);
      next.push(incoming);
      continue;
    }
    const current = next[position];
    const currentAt = current.lastReviewedAt ?? 0;
    const incomingAt = incoming.lastReviewedAt ?? 0;
    const mergedHistory = mergeReviewHistory(current.reviewHistory, incoming.reviewHistory);
    const preserveLocalSchedule = currentAt > incomingAt;
    const merged: Card = {
      ...current,
      ...incoming,
      createdAt: current.createdAt || incoming.createdAt,
      reviewHistory: mergedHistory,
      ...(preserveLocalSchedule
        ? {
            status: current.status,
            box: current.box,
            dueAt: current.dueAt,
            lastReviewedAt: current.lastReviewedAt,
          }
        : {}),
    };
    if (merged.reviewHistory === undefined) delete merged.reviewHistory;
    next[position] = merged;
  }
  return next;
}

export interface ImportCardsResult {
  cards: Card[];
  parsed: Card[];
  added: number;
  updated: number;
}

export function importCardsCsv(
  text: string,
  existing: Card[],
  now = Date.now(),
): ImportCardsResult {
  const parsed = parseCardsCsv(text);
  const merged = mergeCardsForImport(existing, parsed);
  const existingIds = new Set(existing.map((card) => card.id));
  let added = 0;
  let updated = 0;
  const seen = new Set<string>();
  for (const card of parsed) {
    if (!card.id || seen.has(card.id)) continue;
    seen.add(card.id);
    if (existingIds.has(card.id)) updated += 1;
    else added += 1;
  }
  void now;
  return { cards: merged, parsed, added, updated };
}
