import type { StepDiagramData } from './stepDiagram.ts';
import type { QaFreqDeduceState } from './freqDeduce.ts';

export type DocType = 'pdf' | 'md' | 'txt' | 'csv' | 'docx' | 'pptx';

export const DOC_TYPES: DocType[] = ['pdf', 'md', 'txt', 'csv', 'docx', 'pptx'];

export type ProvenanceKind =
  | 'preset'
  | 'live_ai'
  | 'local_compose'
  | 'local_retrieval'
  | 'calc'
  | 'handwritten'
  | 'excerpt';

export interface PageBox {
  pageNo: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ReaderBlockLoc {
  kind: 'pdf';
  pageNo: number;
  pageWidth: number;
  pageHeight: number;
  pageBox: PageBox;
}

/** 单元格位置与正文共用 readerText 的绝对 UTF-16 半开区间。 */
export interface ReaderCell {
  text: string;
  start: number;
  end: number;
}

export interface ReaderBlock {
  code?: boolean;
  level?: number;
  table?: { headers: ReaderCell[]; rows: ReaderCell[][] };
  type: 'h' | 'p';
  text: string;
  start: number;
  end: number;
  loc?: ReaderBlockLoc;
}

export type DocSource = 'demo' | 'user' | 'note' | 'discovery';

export interface TextImportFields {
  rawText?: string;
  pipeline?: 2;
  meta?: Record<string, string>;
  cards?: { question: string; answer: string; start: number; end: number }[];
  skippedImages?: number;
}

export interface Doc extends TextImportFields {
  id: string;
  title: string;
  type: DocType;
  size: number;
  addedAt: number;
  source: DocSource;
  readerText: string;
  blocks: ReaderBlock[];
  chunkCount: number;
  charCount: number;
  revisionId?: string;
  revisionNo?: number;
  // R2 修订归属：同名本地更新后当前正文实际来源为 user，原来源/旧修订关联保留在以下字段
  originSource?: DocSource;
  previousRevision?: {
    source: DocSource;
    revisionId: string;
    revisionNo: number;
  };
  // 仅未改动的原始演示资料或已授权公开快照可持有显式公开授权，且须与当前修订一致
  publicShare?: {
    authorized: true;
    basis: 'preset_demo' | 'discovery_snapshot';
    revisionId: string;
  };
  // R4-3 笔记转为本内新来源时记录上游，循环引用校验依赖此谱系
  derivedFromNoteId?: string;
  upstreamNoteIds?: string[];
  upstreamRefs?: NoteSourceRef[];
  originNotebookId?: string;
  convertedAt?: number;
}

export interface Chunk {
  level?: number;
  path?: string[];
  id: string;
  docId: string;
  order: number;
  heading: string;
  text: string;
  start: number;
  end: number;
  terms: string[];
  tableHeaders?: string[];
}

export type RetrievalMode = 'lexical' | 'hybrid';

export interface RetrievalSignals {
  definition: boolean;
  counterexample: boolean;
  negation: boolean;
  tableHeader: boolean;
  matchedNegations: string[];
}

export interface SearchHit {
  supplemental?: boolean;
  chunkId: string;
  docId: string;
  heading: string;
  text: string;
  score: number;
  start: number;
  end: number;
  order?: number;
  locator?: string;
  tableHeader?: string;
  prevSentence?: string;
  nextSentence?: string;
  signals?: RetrievalSignals;
  matchedTerms?: string[];
}

export interface SearchResponse {
  weakMatch?: boolean;
  hits: SearchHit[];
  mode: RetrievalMode;
  modeLabel: string;
  vectorAvailable: boolean;
}

export interface CitationTimeRange {
  startSec: number;
  endSec: number;
}

// 旧答快照：回答生成时冻结的来源、修订、真实位置与短引句，来源移除后仍可核对且不误跳同名资料
export interface CitationSnapshot {
  docId: string;
  chunkId?: string;
  docTitle: string;
  docType?: DocType;
  heading: string;
  revisionId?: string;
  revisionNo?: number;
  locator?: string;
  quote: string;
  startSec?: number;
  endSec?: number;
  timeRange?: CitationTimeRange;
}

export interface Citation {
  supplemental?: boolean;
  index: number;
  /** 本次发出片段在 readerText 中的起点，区别于旧检索器挑出的首个句级锚点。 */
  sentStart?: number;
  chunkId: string;
  docId: string;
  docTitle: string;
  heading: string;
  text: string;
  anchor?: SourceAnchorRef;
  docType?: DocType;
  revisionNo?: number;
  locator?: string;
  tableHeader?: string;
  prevSentence?: string;
  nextSentence?: string;
  signals?: RetrievalSignals;
  matchedTerms?: string[];
  snapshot?: CitationSnapshot;
  startSec?: number;
  endSec?: number;
  timeRange?: CitationTimeRange;
}

export interface QaScopeSummary {
  checkedCount: number;
  readCount: number;
  unreadCount: number;
  partialCount: number;
  incompleteCount: number;
  unreadSourceIds: string[];
  partialSourceIds: string[];
  readSourceIds: string[];
  unreadTitles: string[];
  partialTitles: string[];
}

export type QaMode = 'brief' | 'explain' | 'think';

export type QaAbortReason = 'stopped' | 'timeout' | 'interrupted';

export interface LocalAnswerLine {
  label?: string;
  text: string;
  refs: number[];
}

export interface LocalAnswer {
  format?: 'excerpts';
  mode: QaMode;
  label: string;
  note: string;
  summary?: string;
  lines: LocalAnswerLine[];
  clues?: string[];
  revealLines?: LocalAnswerLine[];
  // 问题明确问到的条件在已检索原句中没有对应依据时，记录缺口条件，不以其他条件原句代替
  missingCondition?: string[];
}

// R3-5 逐句核验：类别与状态分开记录，不提供任何“事实分/重合率”数值
export type ClaimKind = 'derived' | 'supplement' | 'quote' | 'paraphrase' | 'numeric' | 'hypothetical' | 'conflict' | 'missing';

// 旧版历史核验记录保留四个状态，联网回答还可显示原句标注。
export type ClaimStatus = 'verified' | 'checking' | 'conflict' | 'withdrawn';
export type AnswerClaimStatus = ClaimStatus | 'cited' | 'uncited';

export type ClaimCheckKey =
  | 'snapshot'
  | 'support'
  | 'subject'
  | 'polarity'
  | 'unit'
  | 'time'
  | 'recompute';

export type ClaimCheckResult = 'pass' | 'fail' | 'checking' | 'skip';

export interface ClaimCheck {
  key: ClaimCheckKey;
  label: string;
  status: ClaimCheckResult;
  detail: string;
}

export interface ClaimEvidenceRef {
  index: number;
  docId: string;
  docTitle: string;
  heading?: string;
  locator?: string;
  revisionNo?: number;
  quote: string;
  docType?: DocType;
  anchor?: SourceAnchorRef;
}

export interface VerifiedClaim<S extends AnswerClaimStatus = ClaimStatus> {
  block?: { line: number; kind: 'p' | 'ul' | 'ol' | 'h' };
  id: string;
  order: number;
  text: string;
  kind: ClaimKind;
  kindLabel: string;
  status: S;
  statusLabel: string;
  refs: number[];
  checks: ClaimCheck[];
  evidence: ClaimEvidenceRef[];
  conflictEvidence: ClaimEvidenceRef[];
  missing: string[];
  howToFix: string[];
  note?: string;
  recomputed?: { label: string; value: string; detail: string }[];
  incomplete?: boolean;
}

export type AnswerClaim = VerifiedClaim<AnswerClaimStatus>;

export interface TurnVerification {
  engine?: 'grounded-v2';
  items: AnswerClaim[];
  counts: {
    cited?: number;
    uncited?: number;
    verified: number;
    checking: number;
    conflict: number;
    withdrawn: number;
  };
  refusal: boolean;
  refusalText?: string;
  conflictNotice?: string;
  missing: string[];
  howToFix: string[];
  aborted?: boolean;
}

export interface QaTurn {
  guide?: import('./guide').GuideTurn;
  check?: import('./guide').TurnCheck;
  drill?: import('./drill').DrillProgress;
  board?: 1;
  problem?: import('./photoQuestion').Problem;
  reviewPhoto?: true;
  /** 带学与图片错题的复做进度，旧数据缺省为零。 */
  masteredCount?: number;
  masteredAt?: number;
  mistakeAt?: number;
  mistakeReason?: string;
  lastPracticeId?: string;
  context?: import('./qaContext').QaContextItem[];
  searchDocIds?: string[];
  strictness?: import('./settings').Strictness;
  weakMatch?: boolean;
  id: string;
  question: string;
  createdAt: number;
  mode: 'local_retrieval' | 'live_ai';
  answer?: string;
  hits: Citation[];
  verification?: TurnVerification;
  finishReason?: string;
  showData?: boolean;
  showStep?: boolean; // 旧记录没有步骤快照，不能按当前勾选重建
  stepDiagram?: StepDiagramData;
  model?: string;
  aborted?: boolean;
  abortReason?: QaAbortReason;
  streamCode?: string;
  retryAfterSec?: number;
  retryAt?: number;
  rateScope?: 'session' | 'source';
  requestId?: string;
  retryUsed?: boolean;
  retryOf?: string;
  notice?:
    | 'not_connected'
    | 'no_hits'
    | 'error'
    | 'send_cancelled'
    | 'rate_limited'
    | 'session_budget_exceeded'
    | 'invite_budget_exceeded'
    | 'budget_exceeded'
    | 'timeout';
  resolvedQuestion?: string;
  scope?: Scope;
  querySnapshot?: Query;
  retrievalMode?: RetrievalMode;
  retrievalModeLabel?: string;
  vectorAvailable?: boolean;
  scopeSummary?: QaScopeSummary;
  qaMode?: QaMode;
  localAnswer?: LocalAnswer;
  revealed?: boolean;
  // R4-1 修复：提问瞬间冻结的频数来源与本问阈值；旧记录无此字段时须明示缺口
  freqDeduce?: QaFreqDeduceState;
}

export interface OutlinePoint {
  text: string;
  citation?: Citation;
}

export type OutlineCategory = 'premise' | 'formula' | 'gap';

export interface OutlineSection {
  heading: string;
  docTitle: string;
  docId: string;
  points: OutlinePoint[];
  // R4-5：按前提、公式辨析、缺口分节；旧版按文档章节保存的提纲无此字段仍可读取
  category?: OutlineCategory;
}

export interface OutlineArtifact {
  sourceDocIds?: string[];
  id: string;
  title: string;
  createdAt: number;
  provenance: 'preset' | 'live_ai' | 'local_compose';
  model?: string;
  sections: OutlineSection[];
  rawText?: string;
}

export interface CompareColumn {
  docId: string;
  docTitle: string;
}

export interface CompareRow {
  term: string;
  cells: { text: string | null; citation?: Citation }[];
}

// R4-2 证据驱动对照表：按来源/时段对齐相同维度，明确区分零、缺失与冲突
export type CompareCellStatus = 'value' | 'zero' | 'missing' | 'conflict';

export interface CompareDimensionColumn {
  id: string;
  label: string;
  custom?: boolean;
}

export interface CompareDimensionRow {
  id: string;
  docId: string;
  docTitle: string;
  label: string;
  period?: string;
}

export interface CompareDimensionCell {
  status: CompareCellStatus;
  text: string | null;
  rawValue: string | null;
  numeric: number | null;
  unit: string | null;
  citations: Citation[];
  sourceDocId: string;
  sourceDocTitle: string;
  conflictWith?: string[];
  isZero?: boolean;
  custom?: boolean;
  note?: string;
}

export interface CompareDimensionTable {
  columns: CompareDimensionColumn[];
  rows: CompareDimensionRow[];
  cells: CompareDimensionCell[][];
}

export interface CompareArtifact {
  id: string;
  title: string;
  createdAt: number;
  provenance: 'preset' | 'local_compose';
  columns: CompareColumn[];
  rows: CompareRow[];
  // R4-2 新增；保留 columns/rows 供原有词频/关键词对照继续使用
  dimensions?: CompareDimensionTable;
  closedBook?: boolean;
}

// R6-1 双人稿四类段落：简听、深讲、讨论、反驳
export type LectureSegmentKind = 'brief' | 'deep' | 'discuss' | 'rebut';

export interface LectureSettings {
  targetDurationSec: number;
  rate: number;
  emphasis: boolean;
  serviceConnected: boolean;
}

export interface LectureLine {
  speaker: '甲' | '乙';
  text: string;
  citation?: Citation;
  // R6-1 新增；旧版讲稿缺少这些字段时界面与导出按原文串讲兼容读取
  id?: string;
  segmentKind?: LectureSegmentKind;
  segmentLabel?: string;
  readText?: string;
  readEdited?: boolean;
  emphasis?: string[];
  revisionId?: string;
  revisionNo?: number;
  quote?: string;
  anchor?: SourceAnchorRef;
  estimatedSec?: number;
}

export interface LectureArtifact {
  id: string;
  title: string;
  createdAt: number;
  provenance: 'preset' | 'live_ai' | 'local_compose';
  model?: string;
  lines: LectureLine[];
  docTitles: string[];
  // R6-1 规则串讲设置、诚实标识与时长说明
  engine?: 'rule_script' | 'legacy_text';
  honestLabel?: string;
  settings?: LectureSettings;
  estimatedDurationSec?: number;
  durationNote?: string;
  terms?: string[];
  termReadings?: Record<string, string>;
}

// R5-1 题目类型、难度与出题前独立校验
export type QuizQuestionType = 'cloze' | 'single' | 'judge' | 'numeric' | 'conditional';

export type QuizDifficulty = 'easy' | 'medium' | 'hard';

export type QuizAnswer = number | string;

export type QuizCheckKey =
  | 'conditions'
  | 'calculation'
  | 'unique_answer'
  | 'distractors'
  | 'source';

export type QuizCheckIssue =
  | 'missing_premise'
  | 'calc_mismatch'
  | 'ambiguous'
  | 'answer_mismatch'
  | 'duplicate_distractor'
  | 'source_invalid';

export interface QuizCheck {
  key: QuizCheckKey;
  label: string;
  status: 'pass' | 'fail' | 'skip';
  detail: string;
  issue?: QuizCheckIssue;
}

// 受控计算规格：校验器只做确定性重算，不执行任何脚本
export type QuizCalcSpec =
  | {
      kind: 'ratio_percent';
      numeratorLabel: string;
      denominatorLabel: string;
      resultLabel?: string;
      decimals?: number;
    }
  | {
      kind: 'fraction_percent';
      fractionLabel: string;
      decimals?: number;
    }
  | {
      kind: 'difference';
      minuendLabel: string;
      subtrahendLabel: string;
      unit?: string;
      decimals?: number;
    }
  | {
      kind: 'literal';
      label: string;
      unit?: string;
    };

export interface QuizVariantChange {
  label: string;
  from: string | number;
  to: string | number;
  unit?: string;
}

// R5-5 变式元数据：同一概念换一组数值或条件，答案只能由受控计算器按 calcInput 重算
export interface QuizVariantMeta {
  source: 'concept_calc_variant';
  concept: string;
  kind: 'numeric' | 'conditional';
  baseQuestionId?: string;
  baseAttemptId?: string;
  baseAnswerText?: string;
  calcKind: QuizCalcSpec['kind'];
  calcInput: string;
  calcDetail: string;
  changedValues: QuizVariantChange[];
  originalSignature: string;
  variantSignature: string;
  generatedAt: number;
  isRecheck?: boolean;
}

export interface VariantHint {
  kind: 'adjacent_quote' | 'angle_hint';
  label: string;
  text: string;
  quote?: string;
}

export interface RecheckQuestionView {
  id: string;
  type: QuizQuestionType;
  stem: string;
  options: string[];
}

export interface RecheckResultView {
  correct: boolean;
  answerText: string;
  explanation: string;
  controlledDetail: string;
  submittedAt: number;
  userAnswer: QuizAnswer;
}

// R5-5 +24 小时到期、未看过答案的隔日复查题
export interface ReviewRecheckTask {
  id: string;
  notebookId: string;
  reviewKey: string;
  concept: string;
  docId: string;
  docTitle: string;
  revisionId?: string;
  revisionNo?: number;
  chunkId?: string;
  heading?: string;
  quote: string;
  origin: 'variant_resolved' | 'test_record_import';
  createdAt: number;
  dueAt: number;
  // R6-5：从昨日隔离复查测试记录导入的到期入口标记（不修改历史作答与时钟）
  testRecordId?: string;
  testOnly?: true;
  simulated?: true;
  sourceAttemptId?: string;
  sourceVariantQuestionId?: string;
  question: QuizQuestion;
  answeredAt?: number;
  userAnswer?: QuizAnswer;
  correct?: boolean;
}

export interface ReviewTestRecordResult {
  at: number;
  phase: 'before_due' | 'at_due';
  action: string;
  observed: string;
  passed: boolean;
}

// R5-5 仅测试记录：只保存隔离测试时钟下的模拟记录，导出时强制带 testOnly / simulated 标识
export interface ReviewTestRecord {
  recordType: 'xunye.review_test_record';
  schemaVersion: 1;
  testOnly: true;
  simulated: true;
  id: string;
  scenario: string;
  label: string;
  createdAt: number;
  concept: string;
  docTitle: string;
  quote: string;
  dueAt: number;
  variant: {
    questionId: string;
    stem: string;
    answerText: string;
    calcDetail: string;
    variantSignature: string;
    changedValues: QuizVariantChange[];
  };
  recheck: {
    taskId: string;
    questionId: string;
    stem: string;
    dueAt: number;
    beforeDueState: string;
    atDueState: string;
    answerText: string;
    explanation: string;
  };
  results: ReviewTestRecordResult[];
  note: string;
}

export interface QuizQuestion {
  id: string;
  // 旧记录没有 type / checks 时仍按原文挖空多选题读取
  type?: QuizQuestionType;
  difficulty?: QuizDifficulty;
  stem: string;
  options: string[];
  answer: number;
  answerText?: string;
  acceptedAnswers?: string[];
  tolerance?: number;
  explanation: string;
  citation: Citation;
  sourceQuote?: string;
  conditions?: string[];
  calc?: QuizCalcSpec;
  subject?: string;
  statement?: string;
  weakSegmentId?: string;
  checks?: QuizCheck[];
  variant?: QuizVariantMeta;
}

export interface PendingQuizQuestion {
  id: string;
  kind: 'pending_review' | 'blocked';
  question: QuizQuestion;
  failedChecks: QuizCheck[];
  createdAt: number;
  weakSegmentId?: string;
}

export interface QuizConfig {
  scope: 'current' | 'weak';
  weakSegmentIds?: string[];
  count: number;
  difficulty: QuizDifficulty;
  types: QuizQuestionType[];
}

export interface QuizWeakSegment {
  id: string;
  origin: 'weak_record' | 'wrong_answer';
  label: string;
  detail: string;
  docId: string;
  docTitle: string;
  chunkId?: string;
  heading?: string;
  quote: string;
  revisionId?: string;
  revisionNo?: number;
  valid: boolean;
  reason?: string;
}

export interface QuizWeakStat {
  id: string;
  origin: 'weak_record' | 'wrong_answer';
  docId: string;
  docTitle: string;
  heading?: string;
  chunkId?: string;
  quote: string;
  count: number;
}

export interface QuizWeakStats {
  total: number;
  items: QuizWeakStat[];
  excludedPending: number;
}

export interface QuizAttempt {
  id: string;
  createdAt: number;
  questions: QuizQuestion[];
  answers: QuizAnswer[];
  submitted: boolean;
  provenance: 'local_compose' | 'live_ai';
  // R5-2 提交幂等号：同一份自测重复提交只保留一条记录
  idempotencyKey?: string;
  config?: QuizConfig;
  pendingReview?: PendingQuizQuestion[];
  blocked?: PendingQuizQuestion[];
  weakStats?: QuizWeakStats;
}

export type CardStatus = 'new' | 'review' | 'known';

// R5-4 三箱错卡复习：会 / 模糊 / 不会，三箱按不同日期排期
export type CardBox = 'unknown' | 'fuzzy' | 'known';
export type CardRating = CardBox;
export type CardOrigin = 'wrong' | 'outline' | 'qa' | 'definition' | 'excerpt';

export interface CardReviewEvent {
  id: string;
  at: number;
  rating: CardRating;
  box: CardBox;
  dueAt: number;
  previousBox?: CardBox;
  previousDueAt?: number;
}

export interface CardEvidence {
  docId: string;
  docTitle: string;
  chunkId?: string;
  heading?: string;
  quote: string;
  anchor?: SourceAnchorRef;
  revisionId?: string;
  revisionNo?: number;
  citationIndex?: number;
}

export interface Card {
  fromNote?: boolean;
  id: string;
  front: string;
  back: string;
  docId: string;
  docTitle: string;
  chunkId: string;
  status: CardStatus;
  createdAt: number;
  provenance: ProvenanceKind;
  // R4-5：复用同一来源版本索引，保留制卡时的来源修订
  revisionId?: string;
  revisionNo?: number;
  // R5-4：保留旧卡字段，新增三箱排期、复习历史与错题/提纲/问答出处
  origin?: CardOrigin;
  box?: CardBox;
  dueAt?: number;
  lastReviewedAt?: number;
  reviewHistory?: CardReviewEvent[];
  anchor?: SourceAnchorRef;
  sourceQuote?: string;
  evidence?: CardEvidence[];
  wrong?: boolean;
  questionId?: string;
  attemptId?: string;
  paragraphNo?: number | null;
}

export interface Excerpt {
  id: string;
  docId: string;
  docTitle: string;
  chunkId: string | null;
  text: string;
  paragraphNo?: number;
  anchor?: SourceAnchorRef;
  createdAt: number;
  // R4-3 稳定置顶顺序（越大越新）与来源版本关联
  seq?: number;
  notebookId?: string;
  revisionId?: string;
  revisionNo?: number;
  revisionTitle?: string;
  origin?: 'selection' | 'answer' | 'deduction';
  provenance?: ProvenanceKind;
  generationLabel?: string;
  sourceRef?: NoteSourceRef;
  sourceRefs?: NoteSourceRef[];
}

export interface NoteSourceRef {
  notebookId: string;
  sourceId: string;
  docTitle: string;
  docType?: DocType;
  revisionId: string;
  revisionNo?: number;
  chunkId?: string | null;
  paragraphNo?: number | null;
  locator?: string;
  anchor?: SourceAnchorRef;
  quote?: string;
  snapshotText?: string;
  capturedAt?: number;
}

export interface NoteGenerationMeta {
  identity: ProvenanceKind;
  label: string;
  model?: string;
  identified: boolean;
}

export interface NoteHypothesisMeta {
  isHypothesis: boolean;
  originalText: string;
  conditionText: string;
  hypothesisText: string;
  calculatorVersion: string;
  originalSnapshot?: FreqDeduceSnapshot;
  hypothesisSnapshot?: FreqDeduceSnapshot | null;
  sourceDocId: string;
  sourceRevisionId: string;
  sourceDocTitle: string;
}

export type NoteEntryKind = 'handwritten' | 'citation' | 'hypothesis' | 'generated';
export type NoteEntryOrigin = 'selection' | 'answer' | 'deduction' | 'manual' | 'excerpt';

export interface NoteEntry {
  id: string;
  kind: NoteEntryKind;
  text: string;
  createdAt: number;
  updatedAt?: number;
  origin: NoteEntryOrigin;
  provenance: ProvenanceKind;
  prompt?: string;
  sourceRefs?: NoteSourceRef[];
  generation?: NoteGenerationMeta;
  hypothesis?: NoteHypothesisMeta;
}

export interface NoteVersionSnapshot {
  version: number;
  title: string;
  body: string;
  handwrittenText?: string;
  entries: NoteEntry[];
  savedAt: number;
  reason: string;
}

export interface Note {
  id: string;
  title: string;
  body: string;
  /** 仅摘要。笔画独立存放在本册 nb_cache 的 ink:<noteId>。 */
  inkMeta?: { strokeCount: number; updatedAt: number };
  createdAt: number;
  updatedAt: number;
  lineage?: LineageRef[];
  originalValues?: Record<string, unknown>;
  handwrittenText?: string;
  entries?: NoteEntry[];
  versions?: NoteVersionSnapshot[];
  version?: number;
  convertedSourceIds?: string[];
}

export interface ArchivedSourceRevision {
  key: string;
  notebookId: string;
  notebookName?: string;
  sourceId: string;
  docTitle: string;
  docType: DocType;
  revisionId: string;
  revisionNo?: number;
  readerText: string;
  blocks: ReaderBlock[];
  chunkCount: number;
  charCount: number;
  rawText?: string;
  archivedAt: number;
  reason: string;
  // R2 修订归属：旧修订自身的实际来源与最初来源关联
  sourceKind?: DocSource;
  originSource?: DocSource;
}

export interface SourceLineageRecord {
  sourceId: string;
  docTitle: string;
  noteId: string;
  noteTitle: string;
  notebookId: string;
  upstreamNoteIds: string[];
  upstreamSources: NoteSourceRef[];
  createdAt: number;
}

export type ReportKind = 'study_guide' | 'faq' | 'brief' | 'practice_report';

export interface ReportPoint {
  text: string;
  citation?: Citation;
}

export interface ReportSection {
  heading: string;
  points: ReportPoint[];
}

export interface ReportPracticeItem {
  id: string;
  question: string;
  answer: string;
  explanation?: string;
  citation?: Citation;
}

export interface ReportArtifact {
  id: string;
  kind: ReportKind;
  title: string;
  createdAt: number;
  provenance: 'preset' | 'live_ai' | 'local_compose';
  model?: string;
  summary?: string;
  sections: ReportSection[];
  practice?: ReportPracticeItem[];
}

// R7-2 逐页讲义与独立可打印单页信息图（本地规则编排，带统一证据索引与阶段任务）
export type HandoutLayout = 'paper-classic' | 'paper-margin';
export type HandoutProvenance = 'preset' | 'local_compose' | 'live_ai';

export interface HandoutEvidenceEntry {
  index: number;
  docId: string;
  docTitle: string;
  revisionId: string;
  revisionNo: number;
  docType?: string;
  heading: string;
  chunkId: string;
  locator?: string;
  quote?: string;
}

export interface HandoutBlock {
  id: string;
  heading: string;
  body: string;
  citation?: Citation;
  edited?: boolean;
}

export interface HandoutPage {
  id: string;
  pageNo: number;
  kicker: string;
  title: string;
  lead: string;
  blocks: HandoutBlock[];
  redoCount?: number;
}

export interface HandoutSelfCheck {
  ok: boolean;
  checkedAt: number;
  checks: {
    chinese: boolean;
    sources: boolean;
    units: boolean;
    provenance: boolean;
    clipping: boolean;
  };
  issues: string[];
  checkedCount: number;
}

export interface HandoutArtifact {
  id: string;
  title: string;
  subtitle?: string;
  createdAt: number;
  updatedAt: number;
  provenance: HandoutProvenance;
  layout: HandoutLayout;
  pages: HandoutPage[];
  evidence: HandoutEvidenceEntry[];
  checkedDocIds: string[];
  selfCheck?: HandoutSelfCheck;
}

export interface InfographicMetric {
  id: string;
  label: string;
  value: string;
  unit: string;
  note: string;
  citation: Citation;
}

export interface InfographicPoint {
  id: string;
  heading: string;
  text: string;
  citation: Citation;
}

export interface InfographicArtifact {
  id: string;
  title: string;
  subtitle: string;
  createdAt: number;
  updatedAt: number;
  provenance: HandoutProvenance;
  takeaway: string;
  takeawayCitation?: Citation;
  metrics: InfographicMetric[];
  points: InfographicPoint[];
  evidence: HandoutEvidenceEntry[];
  checkedDocIds: string[];
  selfCheck?: HandoutSelfCheck;
}

export type HandoutJobKind = 'handout' | 'infographic';
export type HandoutJobStage = 'collect_sources' | 'compose_pages' | 'layout_check' | 'export_check';
export type HandoutJobStatus = 'queued' | 'running' | 'cancelled' | 'completed' | 'failed';
export type HandoutStageStatus = 'pending' | 'running' | 'done' | 'failed';

export interface HandoutJobStageState {
  stage: HandoutJobStage;
  label: string;
  status: HandoutStageStatus;
  detail?: string;
}

export interface HandoutJob {
  id: string;
  kind: HandoutJobKind;
  title: string;
  notebookId: string;
  status: HandoutJobStatus;
  stages: HandoutJobStageState[];
  currentStageIndex: number;
  createdAt: number;
  updatedAt: number;
  tempCopyId: string;
  cancelRequested?: boolean;
  error?: string;
}

export interface HandoutTempCopy {
  id: string;
  jobId: string;
  kind: HandoutJobKind;
  checkedDocIds: string[];
  completedStages: HandoutJobStage[];
  partialHandout: HandoutArtifact | null;
  partialInfographic: InfographicArtifact | null;
  createdAt: number;
  updatedAt: number;
}

// R7-3 本地视频概览与受控交互练习（复用已核验证据，不调用在线模型或付费接口）
export type VideoOverviewStatus = 'storyboard_draft' | 'video_ready';
export type VideoDraftReason =
  | 'no_authorized_audio'
  | 'unauthorized_audio'
  | 'encode_failed'
  | 'encoder_unavailable'
  | 'playback_unverified'
  | 'text_only'
  | 'cancelled'
  | 'narration_bytes_missing'
  | 'not_encoded';

export interface VideoNarrationAuthorization {
  authorized: boolean;
  basis: string;
  license: string;
  synthetic: boolean;
  fixtureTone?: boolean;
}

export interface VideoNarrationInfo {
  id: string;
  name: string;
  mimeType: string;
  durationSec: number;
  byteLength: number;
  disclosure: string;
  authorization: VideoNarrationAuthorization;
  synthetic?: boolean;
  fixtureTone?: boolean;
}

export interface VideoChartItem {
  label: string;
  value: string;
  numericValue: number | null;
  unit: string;
  text: string;
  evidenceIndex: number;
}

export interface VideoChartStoryboard {
  kind: 'bar' | 'quote_cards';
  title: string;
  unit: string;
  items: VideoChartItem[];
}

export interface VideoSubtitleCue {
  index: number;
  startSec: number;
  endSec: number;
  text: string;
  evidenceIndex: number;
}

export interface VideoChapter {
  id: string;
  index: number;
  startSec: number;
  endSec: number;
  kicker: string;
  title: string;
  subtitle: string;
  evidenceIndex: number;
  evidenceIndices: number[];
  sourceLabel: string;
  chart: VideoChartStoryboard;
  cues: VideoSubtitleCue[];
}

export interface VideoExportMeta {
  mimeType: string;
  fileName: string;
  byteLength: number;
  durationSec: number;
  width: number;
  height: number;
  hasAudio: boolean;
  createdAt: number;
}

export interface VideoOverviewArtifact {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  provenance: 'preset' | 'local_compose';
  status: VideoOverviewStatus;
  draftReason?: VideoDraftReason;
  draftLabel?: string;
  chapters: VideoChapter[];
  subtitles: VideoSubtitleCue[];
  charts: VideoChartStoryboard[];
  evidence: HandoutEvidenceEntry[];
  checkedDocIds: string[];
  sourceHandoutId?: string;
  narration?: VideoNarrationInfo;
  video?: VideoExportMeta;
}

export type ControlledExerciseTemplateId = 'single_choice' | 'ratio_check' | 'unit_rate';

export interface ControlledExerciseOption {
  id: string;
  label: string;
}

export interface ControlledExerciseSourceRef {
  evidenceIndex: number;
  docId: string;
  docTitle: string;
  revisionId: string;
  revisionNo: number;
  locator: string;
  quote: string;
}

export interface ControlledExerciseOmission {
  template: ControlledExerciseTemplateId;
  reason: string;
}

export interface ControlledExerciseItem {
  id: string;
  template: ControlledExerciseTemplateId;
  prompt: string;
  options?: ControlledExerciseOption[];
  correctOptionId?: string;
  numerator?: number;
  denominator?: number;
  divisor?: number;
  unit?: string;
  sourceRef: ControlledExerciseSourceRef;
  explain: string;
  isolatedNote?: string;
}

export interface ControlledExerciseSelfCheck {
  ok: boolean;
  checkedAt: number;
  checks: {
    chinese: boolean;
    sources: boolean;
    isolation: boolean;
    noArbitraryCode: boolean;
    provenance: boolean;
  };
  issues: string[];
}

export interface ControlledExerciseArtifact {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  provenance: 'preset' | 'local_compose';
  templateVersion: 'r7-3';
  checkedDocIds: string[];
  items: ControlledExerciseItem[];
  evidence: HandoutEvidenceEntry[];
  // R7 判分收尾：无法保证单选唯一或百分数处于否定/缺失语境时跳过并说明
  omissions?: ControlledExerciseOmission[];
  selfCheck?: ControlledExerciseSelfCheck;
}

// R7-1 独立发现与研究区：候选资料只在研究区展示，未读全文或未主动勾选不得进入学习本问答
export type DiscoveryAccessStatus = 'full_text' | 'restricted' | 'link_failed' | 'missing_subtitles';

export interface DiscoveryAuthorization {
  authorized: boolean;
  basis: string;
  license: string;
  authorizedBy?: string;
}

export interface DiscoverySnapshotVersion {
  versionNo: number;
  revisionId: string;
  capturedAt: number;
  title: string;
  text: string;
  sourceUrl?: string;
  authorization: DiscoveryAuthorization;
}

export interface DiscoveryWebSnapshot {
  snapshotId: string;
  title: string;
  url: string;
  sourceName: string;
  capturedAt: number;
  authorization: DiscoveryAuthorization;
  versions: DiscoverySnapshotVersion[];
}

export interface DiscoveryAudioPosition {
  id: string;
  label: string;
  startSec: number;
  endSec: number;
  quote: string;
  subtitleCueIndex?: number;
}

export interface DiscoveryAudioTrack {
  audioId: string;
  title: string;
  sourceName: string;
  sourceUrl?: string;
  capturedAt: number;
  durationSec: number;
  authorization: DiscoveryAuthorization;
  positions: DiscoveryAudioPosition[];
  fixtureTone?: boolean;
}

export interface DiscoverySubtitleCue {
  index: number;
  startSec: number;
  endSec: number;
  text: string;
}

export interface DiscoveryCompanionSubtitles {
  trackId: string;
  language: string;
  sourceName: string;
  authorization: DiscoveryAuthorization;
  cues: DiscoverySubtitleCue[];
  missingReason?: string;
}

export interface DiscoveryRecoveryAction {
  id: string;
  kind:
    | 'request_authorization'
    | 'open_snapshot'
    | 'open_transcript'
    | 'open_audio_position'
    | 'retry_with_consent'
    | 'manual_import';
  label: string;
  detail: string;
}

export interface DiscoveryCandidate {
  id: string;
  title: string;
  sourceName: string;
  sourceKind: 'web' | 'audio' | 'document';
  sourceUrl: string;
  publishedAt: number;
  capturedAt: number;
  author?: string;
  thesis: string;
  counterexample: string;
  accessibility: {
    status: DiscoveryAccessStatus;
    label: string;
    detail: string;
    fullTextAvailable: boolean;
  };
  fullText: string;
  abstractText?: string;
  snapshot?: DiscoveryWebSnapshot;
  audio?: DiscoveryAudioTrack;
  subtitles?: DiscoveryCompanionSubtitles | null;
  authorization: DiscoveryAuthorization;
  fixture: true;
  recovery: DiscoveryRecoveryAction[];
}

export interface DiscoveryCandidateProgress {
  fullTextReadAt?: number;
  checked: boolean;
  selectedAt?: number;
  admittedDocId?: string;
  admittedAt?: number;
}

export interface DiscoverySearchRecipient {
  id: string;
  name: string;
  endpoint: string;
}

export type DiscoveryExternalState =
  | 'awaiting_confirmation'
  | 'cancelled'
  | 'unavailable'
  | 'fixture_ready';

export interface DiscoveryExternalRequest {
  id: string;
  query: string;
  queryTerms: string[];
  recipient: DiscoverySearchRecipient;
  purpose: string;
  state: DiscoveryExternalState;
  createdAt: number;
  confirmedAt?: number;
  message?: string;
  sent: boolean;
}

export interface DiscoveryResearchState {
  queryDraft: string;
  externalRequest: DiscoveryExternalRequest | null;
  progress: Record<string, DiscoveryCandidateProgress>;
  activeCandidateId: string | null;
}

export type TabKind =
  | 'qa'
  | 'graph'
  | 'notes'
  | 'outline'
  | 'compare'
  | 'cards'
  | 'lecture'
  | 'reports'
  | 'discover'
  | 'handout'
  | 'infographic'
  | 'video'
  | 'exercise'
  | 'backup'
  | 'readonly';

export interface TabDef {
  id: string;
  kind: TabKind;
  pinned: boolean;
}

export interface TabState {
  graphMode?: 'network' | 'map';
  scrollTop?: number;
  selection?: string;
  caretStart?: number;
  caretEnd?: number;
  cardsIndex?: number;
  cardsReduceMotion?: boolean;
  cardsFilter?: 'all' | 'wrong';
  cardsShuffled?: boolean;
  cardsShuffleSeed?: number;
  lectureStarted?: boolean;
  lecturePos?: number;
}

export type ArtifactKind =
  | 'outline'
  | 'compare'
  | 'lecture'
  | 'quiz'
  | 'cards'
  | 'note'
  | 'derive'
  | 'report'
  | 'handout'
  | 'infographic'
  | 'video'
  | 'exercise';

// 这三类产物只有一个编辑区。换到另一份时，把当前版本留在对应的最近记录中。
export type SavedArtifact =
  | { kind: 'lecture'; value: LectureArtifact }
  | { kind: 'compare'; value: CompareArtifact }
  | { kind: 'outline'; value: OutlineArtifact };

export interface ArtifactMeta {
  saved?: SavedArtifact;
  id: string;
  kind: ArtifactKind;
  title: string;
  createdAt: number;
  provenance: ProvenanceKind;
  summary?: string;
  refId?: string;
  model?: string;
  // R7-6 预制产物出处：由哪些资料真实生成；不与陌生资料混用
  sourceTitles?: string[];
}

// R7-6 首次打开：预制示例清单与未生成缺口（问答/音频不填假数据）
export type PresetGapKind = 'qa' | 'audio';

export interface PresetGap {
  kind: PresetGapKind;
  label: string;
  reason: string;
}

export interface PresetManifest {
  seededAt: number;
  sourceDocIds: string[];
  sourceTitles: string[];
  generatedKinds: ArtifactKind[];
  gaps: PresetGap[];
}

export interface NotebookTask {
  id: string;
  title: string;
  done: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface Notebook {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  isDefault: boolean;
  allowDemoSeed: boolean;
}

export interface PanelPrefs {
  left: boolean;
  right: boolean;
  focus: boolean;
}

export interface ReadRange {
  sourceId: string;
  revisionId: string;
  start: number;
  end: number;
}

export type ScopeReadRange = ReadRange;

export interface WorkspaceState {
  /** 本册个人偏好。旧快照无此项，公开课包不导出。 */
  studyPrefs?: import('./studyPrefs.ts').StudyPrefs;
  learn?: import('./learn.ts').Learn;
  guide?: import('./guide').Guide | null;
  study?: import('./guide').Study;
  checkedNoteIds?: string[];
  qaContext?: import('./qaContext').QaContextItem[];
  sourceTree?: import('./sourceTree').SourceTree;
  /** 只记录是否完成过首次导入，移除最后一份文件也不重置。 */
  userImportSeen?: boolean;
  themePref: 'light' | 'dark' | null;
  checkedDocIds: string[];
  readRanges: ReadRange[];
  tabs: TabDef[];
  activeTabId: string;
  tabStates: Record<string, TabState>;
  closedTabs: TabDef[];
  layout: { leftW: number | null; rightW: number | null; readerW?: number | null; sideRatio?: number };
  panels: PanelPrefs;
  readerFontPx: number;
  qaTurns: QaTurn[];
  qaDraft: string;
  qaMode: QaMode;
  cards: Card[];
  excerpts: Excerpt[];
  notes: Note[];
  activeNoteId: string | null;
  outline: OutlineArtifact | null;
  compare: CompareArtifact | null;
  lecture: LectureArtifact | null;
  // R7-1 独立发现与研究区（随学习本持久化，不改动既有资料与产物）
  discovery: DiscoveryResearchState;
  // R4-5 四类已跑通报告（学习指南 / FAQ / 简报 / 带练习报告）
  reports?: ReportArtifact[];
  activeReportId?: string | null;
  // R7-2 逐页讲义与独立单页信息图（含阶段任务与临时副本）
  handouts?: HandoutArtifact[];
  activeHandoutId?: string | null;
  infographics?: InfographicArtifact[];
  activeInfographicId?: string | null;
  handoutJobs?: HandoutJob[];
  handoutTempCopies?: HandoutTempCopy[];
  // R7-3 本地视频概览与受控交互练习
  videoOverviews?: VideoOverviewArtifact[];
  activeVideoId?: string | null;
  controlledExercises?: ControlledExerciseArtifact[];
  activeExerciseId?: string | null;
  quizAttempts: QuizAttempt[];
  // R5-5 隔日复查任务与仅测试记录（旧学习本缺省时按空数组读取）
  reviewRechecks?: ReviewRecheckTask[];
  reviewTestRecords?: ReviewTestRecord[];
  tasks: NotebookTask[];
  artifacts: ArtifactMeta[];
  derived: {
    grid100?: { threshold: number; updatedAt: number };
    freqDeduce?: FreqDeducePersisted;
  };
  // R4-3 旧版来源保留与笔记转来源谱系（全部随学习本持久化）
  sourceArchive?: ArchivedSourceRevision[];
  sourceLineage?: SourceLineageRecord[];
  noteStateVersion?: number;
  seededAt: number | null;
  // R7-6 预制示例清单：标记预制身份、真实生成时间、出处与问答/音频缺口
  preset?: PresetManifest | null;
}

// R4-1 资料推演：原始观测值与假设推演值分开持久化，均不回写原文
export interface FreqDeduceSnapshot {
  sourceDocId: string;
  sourceDocTitle: string;
  sourceRevisionId: string;
  calculatorVersion: string;
  levelColumn: string;
  unit: string;
  total: number;
  threshold: number;
  hit: number;
  fp: number;
  missed: number;
  trueNeg: number;
  unreminded: number;
  alertTotal: number;
  problemTotal: number;
  precision: string;
  recall: string;
  capturedAt: number;
}

export interface FreqDeducePersisted {
  sourceDocId: string;
  sourceRevisionId: string;
  calculatorVersion: string;
  original: FreqDeduceSnapshot;
  hypothesis: FreqDeduceSnapshot | null;
  updatedAt: number;
}

export interface GridRecord {
  id: string;
  batch: string;
  score: number;
  isProblem: boolean;
  originalAlert: boolean;
}

export type GridCellCategory = 'hit' | 'fp' | 'unreminded';

export interface GridMetrics {
  alertCount: number;
  hitCount: number;
  fpCount: number;
  unremindedCount: number;
  missedCount: number;
  problemCount: number;
  precision: number | null;
  recall: number | null;
  categories: GridCellCategory[];
}

export function createDefaultWorkspace(now = Date.now()): WorkspaceState {
  const qaId = 'tab-qa';
  const notesId = 'tab-notes';
  return {
    themePref: null,
    checkedDocIds: [],
    readRanges: [],
    tabs: [
      { id: qaId, kind: 'qa', pinned: false },
      { id: notesId, kind: 'notes', pinned: false },
    ],
    activeTabId: qaId,
    tabStates: {},
    closedTabs: [],
    layout: { leftW: null, rightW: null },
    panels: { left: true, right: true, focus: false },
    readerFontPx: 17,
    qaTurns: [],
    qaDraft: '',
    qaMode: 'brief',
    cards: [],
    excerpts: [],
    notes: [],
    activeNoteId: null,
    outline: null,
    compare: null,
    lecture: null,
    discovery: { queryDraft: '', externalRequest: null, progress: {}, activeCandidateId: null },
    reports: [],
    activeReportId: null,
    handouts: [],
    activeHandoutId: null,
    infographics: [],
    activeInfographicId: null,
    handoutJobs: [],
    handoutTempCopies: [],
    videoOverviews: [],
    activeVideoId: null,
    controlledExercises: [],
    activeExerciseId: null,
    quizAttempts: [],
    tasks: [],
    artifacts: [],
    derived: {},
    seededAt: null,
    preset: null,
  };
}

// R0-4 版本、任务与取消边界契约：所有记录均携带本号、版本、任务号与取消状态
export type CancelState = 'active' | 'cancel_requested' | 'cancelled' | 'completed' | 'failed';

export interface BoundaryStamp {
  notebookId: string;
  version: number;
  jobId: string;
  cancelState: CancelState;
}

export interface BoundaryMeta {
  notebookId: string;
  version: number;
  switchSeq: number;
  updatedAt: number;
}

export interface Source extends BoundaryStamp {
  sourceId: string;
  title: string;
  docType: DocType;
  currentRevisionId: string;
  createdAt: number;
  updatedAt: number;
}

export interface Revision extends BoundaryStamp {
  revisionId: string;
  sourceId: string;
  revisionNo: number;
  charCount: number;
  contentHash: string;
  createdAt: number;
}

export interface Anchor extends BoundaryStamp {
  anchorId: string;
  sourceId: string;
  revisionId: string;
  start: number;
  end: number;
  quote: string;
  prefix?: string;
  suffix?: string;
  createdAt: number;
}

export interface AnchorPosition {
  notebookId: string;
  sourceId: string;
  revisionId: string;
  start: number;
  end: number;
}

// 阅读器统一来源锚点：学习本 + 来源 + 修订 + 原文字符区间（可选原文校验）
export interface SourceAnchorRef extends AnchorPosition {
  quote?: string;
}

export interface AnchorProjection extends BoundaryStamp {
  anchorId: string;
  position: AnchorPosition;
  quote: string;
}

export interface ScopeRevisionRef {
  sourceId: string;
  revisionId: string;
  revisionNo: number;
  title?: string;
  docType?: DocType;
  charCount?: number;
}

export interface Scope extends BoundaryStamp {
  scopeId: string;
  docIds: string[];
  revisions: ScopeRevisionRef[];
  readRanges: ScopeReadRange[];
  createdAt: number;
}

export interface Query extends BoundaryStamp {
  queryId: string;
  scopeId: string;
  text: string;
  originalText?: string;
  rewritten?: boolean;
  scope: Scope;
  createdAt: number;
}

export interface ClaimCitation {
  sourceId: string;
  revisionId: string;
  anchorId?: string;
  quote?: string;
}

export interface Claim extends BoundaryStamp {
  claimId: string;
  queryId: string;
  text: string;
  citations: ClaimCitation[];
  provenance: ProvenanceKind;
  createdAt: number;
}

export interface LineageRef {
  notebookId: string;
  sourceId: string;
  revisionId: string;
  anchorIds: string[];
  jobId: string;
  version: number;
}

export interface Artifact extends BoundaryStamp {
  artifactId: string;
  kind: ArtifactKind;
  title: string;
  provenance: ProvenanceKind;
  lineage: LineageRef[];
  originalValues: Record<string, unknown>;
  payload?: unknown;
  createdAt: number;
}

export interface NoteRecord extends BoundaryStamp {
  noteId: string;
  title: string;
  body: string;
  lineage: LineageRef[];
  originalValues: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface Scenario extends BoundaryStamp {
  scenarioId: string;
  kind: string;
  title: string;
  provenance: ProvenanceKind;
  lineage: LineageRef[];
  originalValues: Record<string, unknown>;
  payload?: unknown;
  createdAt: number;
  updatedAt: number;
}

export type JobKind = 'ingest' | 'chat_stream' | 'audio' | 'lecture' | 'quiz' | 'review' | 'derive';

export type JobStatus = 'queued' | 'running' | 'completed' | 'cancelled' | 'failed';

export interface Job extends BoundaryStamp {
  kind: JobKind;
  status: JobStatus;
  requestKey?: string;
  createdAt: number;
  updatedAt: number;
  error?: string;
  result?: unknown;
}

export type PlaybackStopReason = 'paused' | 'completed' | 'cancelled' | 'error';

export interface PlaybackStopPoint extends BoundaryStamp {
  stopPointId: string;
  clipId?: string;
  positionMs: number;
  reason: PlaybackStopReason;
  updatedAt: number;
}

export interface Clip extends BoundaryStamp {
  clipId: string;
  sourceId: string;
  revisionId: string;
  anchorId?: string;
  startMs: number;
  endMs: number;
  stopPoint?: PlaybackStopPoint;
  createdAt: number;
}

export interface Branch extends BoundaryStamp {
  branchId: string;
  parentBranchId?: string;
  clipId?: string;
  stopPoint?: PlaybackStopPoint;
  status: JobStatus;
  createdAt: number;
  updatedAt: number;
}

export interface Attempt extends BoundaryStamp {
  attemptId: string;
  quizId?: string;
  artifactId?: string;
  answers: number[];
  score?: number;
  submittedAt: number;
  createdAt: number;
}

export interface WeakMark extends BoundaryStamp {
  weakMarkId: string;
  attemptId: string;
  questionId?: string;
  anchorId?: string;
  reason: string;
  resolved: boolean;
  createdAt: number;
}

export interface Review extends BoundaryStamp {
  reviewId: string;
  weakMarkId: string;
  attemptId: string;
  outcome: 'again' | 'good' | 'mastered';
  note?: string;
  reviewedAt: number;
}

export type BoundaryRecord =
  | Source
  | Revision
  | Anchor
  | AnchorProjection
  | Scope
  | Query
  | Claim
  | Artifact
  | NoteRecord
  | Scenario
  | Clip
  | Branch
  | PlaybackStopPoint
  | Attempt
  | WeakMark
  | Review;

export interface BoundaryWrite {
  collection: string;
  id: string;
  value: BoundaryRecord;
}

export const TAB_LABELS: Record<TabKind, string> = {
  qa: '问答',
  graph: '图谱',
  notes: '笔记',
  outline: '复习提纲',
  compare: '对照表',
  cards: '闪卡',
  lecture: '朗读串讲（实验）',
  reports: '报告',
  discover: '发现与研究',
  handout: '逐页讲义',
  infographic: '单页信息图',
  video: '视频概览',
  exercise: '交互练习',
  backup: '备份与恢复',
  readonly: '分享副本',
};
