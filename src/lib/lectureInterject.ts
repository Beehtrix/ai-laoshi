import { accountKey } from './account.ts';
// R6-4 插话后续播纯逻辑：100ms 暂停锚点、独立分支快照、本地核源短答与拒编、授权门控、支线状态机与回原处目标
import { splitSentencesWithOffsets } from './retrieval.ts';
import { tokenize } from './tokenize.ts';
import { buildLectureAudioTimeline, locateTimelineAtGlobalTime } from './lectureFollow.ts';

export const INTERJECT_PAUSE_BUDGET_MS = 100;
export const INTERJECT_RESTORE_TOLERANCE_SEC = 1;
export const INTERJECT_SYNTH_TIMEOUT_MS = 5000;
export const INTERJECT_LOCAL_ANSWER_NOTICE =
  '未连接生成服务 · 本短答只摘录暂停时勾选快照资料的本地原文，不调用 AI 生成。';
export const INTERJECT_AUDIO_DISCLOSURE = '插话短答合成语音 · 非真人录音（预置音色）';
export const INTERJECT_REFUSAL_TEXT =
  '已勾选快照资料中找不到足够依据，不能编造回答。可补充勾选相关资料，或换用资料里出现过的词再问。';
export const INTERJECT_AUDIO_TIMEOUT_NOTICE = `短答语音合成超时（超过 ${INTERJECT_SYNTH_TIMEOUT_MS / 1000} 秒未完成）；文字短答已保留，可回正篇继续。`;

export interface InterjectAnchor {
  lectureId: string;
  segmentIndex: number;
  lineIndex: number;
  localTimeSec: number;
  globalTimeSec: number;
  segmentText: string;
  wasPlaying: boolean;
  pressedAtMs: number;
  pausedAtMs: number;
  pauseLatencyMs: number;
  withinBudget: boolean;
}

export function recordInterjectAnchor(input: {
  lectureId?: string;
  segmentIndex: number;
  lineIndex: number;
  localTimeSec: number;
  globalTimeSec?: number;
  segmentText?: string;
  wasPlaying: boolean;
  pressedAtMs: number;
  pausedAtMs: number;
}): InterjectAnchor {
  const nonNegative = (value: number) => (Number.isFinite(value) ? Math.max(0, value) : 0);
  const localTimeSec = nonNegative(input.localTimeSec);
  const globalTimeSec = nonNegative(
    typeof input.globalTimeSec === 'number' ? input.globalTimeSec : localTimeSec,
  );
  const pressedAtMs = nonNegative(input.pressedAtMs);
  const pausedAtMs = nonNegative(input.pausedAtMs);
  const rawLatency = input.pausedAtMs - input.pressedAtMs;
  const pauseLatencyMs = Number.isFinite(rawLatency) && rawLatency > 0 ? rawLatency : 0;
  const validLatency = Number.isFinite(rawLatency) && rawLatency >= 0;
  return {
    lectureId: input.lectureId ?? '',
    segmentIndex: Number.isInteger(input.segmentIndex) ? Math.max(0, input.segmentIndex) : 0,
    lineIndex: Number.isInteger(input.lineIndex) ? Math.max(0, input.lineIndex) : 0,
    localTimeSec,
    globalTimeSec,
    segmentText: input.segmentText ?? '',
    wasPlaying: Boolean(input.wasPlaying),
    pressedAtMs,
    pausedAtMs,
    pauseLatencyMs,
    withinBudget: validLatency && rawLatency <= INTERJECT_PAUSE_BUDGET_MS,
  };
}

export interface InterjectDocRef {
  id: string;
  title: string;
}

export interface InterjectChunkRef {
  id: string;
  docId: string;
  order?: number;
  heading?: string;
  text: string;
}

export interface InterjectCurrentLine {
  lineIndex: number;
  text: string;
}

export type InterjectPhase =
  | 'draft'
  | 'answered'
  | 'refused'
  | 'canceled'
  | 'timeout'
  | 'synth_failed'
  | 'restored';

export type InterjectSynthStatus =
  | 'idle'
  | 'pending'
  | 'ready'
  | 'playing'
  | 'ended'
  | 'failed'
  | 'timeout'
  | 'canceled';

export type MicPermissionState = 'idle' | 'requesting' | 'granted' | 'denied' | 'unavailable';

export interface InterjectCitation {
  index: number;
  docId: string;
  docTitle: string;
  chunkId: string;
  heading: string;
  quote: string;
}

export interface InterjectAnswer {
  status: 'answered' | 'refused';
  text: string;
  note: string;
  citations: InterjectCitation[];
  reason?: 'empty_question' | 'insufficient_evidence';
  generatedBy: 'local_evidence';
  snapshotDocIds: string[];
}

export interface InterjectRestoreResult {
  audioRestored: boolean;
  segmentIndex: number;
  localTimeSec: number;
  globalTimeSec: number;
  errorSec: number;
  withinTolerance: boolean;
  played: boolean;
}

export interface InterjectBranch {
  id: string;
  lectureId: string;
  anchor: InterjectAnchor;
  currentLine: InterjectCurrentLine;
  checkedDocIds: string[];
  checkedDocs: InterjectDocRef[];
  question: string;
  phase: InterjectPhase;
  mic: MicPermissionState;
  micNotice: string;
  collapsed: boolean;
  answer?: InterjectAnswer;
  synth: {
    status: InterjectSynthStatus;
    disclosure: string;
    fromCache?: boolean;
    error?: string;
  };
  restore?: InterjectRestoreResult;
  createdAt: number;
}

export interface InterjectSnapshot {
  checkedDocIds: string[];
  checkedDocs: InterjectDocRef[];
}

function cloneAnchor(anchor: InterjectAnchor): InterjectAnchor {
  return {
    lectureId: anchor.lectureId,
    segmentIndex: anchor.segmentIndex,
    lineIndex: anchor.lineIndex,
    localTimeSec: anchor.localTimeSec,
    globalTimeSec: anchor.globalTimeSec,
    segmentText: anchor.segmentText,
    wasPlaying: anchor.wasPlaying,
    pressedAtMs: anchor.pressedAtMs,
    pausedAtMs: anchor.pausedAtMs,
    pauseLatencyMs: anchor.pauseLatencyMs,
    withinBudget: anchor.withinBudget,
  };
}

function cloneDocRefs(docs: InterjectDocRef[] | undefined): InterjectDocRef[] {
  return (docs ?? []).map((doc) => ({ id: doc.id, title: doc.title }));
}

export function createInterjectBranch(input: {
  id?: string;
  lectureId?: string;
  anchor: InterjectAnchor;
  currentLine: InterjectCurrentLine;
  checkedDocIds: string[];
  checkedDocs?: InterjectDocRef[];
  question?: string;
  createdAt?: number;
}): InterjectBranch {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.checkedDocIds ?? []) {
    const id = String(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  const providedDocs = new Map<string, InterjectDocRef>();
  for (const doc of input.checkedDocs ?? []) {
    if (doc && typeof doc.id === 'string' && !providedDocs.has(doc.id)) {
      providedDocs.set(doc.id, { id: doc.id, title: String(doc.title ?? '') });
    }
  }
  const checkedDocs: InterjectDocRef[] = [];
  for (const id of ids) {
    const doc = providedDocs.get(id);
    if (doc) checkedDocs.push({ id: doc.id, title: doc.title });
  }
  const anchor = cloneAnchor(input.anchor);
  const createdAt = input.createdAt ?? input.anchor.pausedAtMs;
  const lectureId = input.lectureId ?? input.anchor.lectureId;
  const lineIndex = Number.isInteger(input.currentLine?.lineIndex)
    ? Math.max(0, input.currentLine.lineIndex)
    : anchor.lineIndex;
  const lineText =
    typeof input.currentLine?.text === 'string' && input.currentLine.text.trim()
      ? input.currentLine.text
      : anchor.segmentText;
  return {
    id: input.id ?? `interject-${lectureId || 'lecture'}-${createdAt}`,
    lectureId,
    anchor,
    currentLine: { lineIndex, text: lineText },
    checkedDocIds: ids,
    checkedDocs,
    question: input.question ?? '',
    phase: 'draft',
    mic: 'idle',
    micNotice: micNoticeForState('idle'),
    collapsed: false,
    synth: {
      status: 'idle',
      disclosure: INTERJECT_AUDIO_DISCLOSURE,
    },
    createdAt,
  };
}

export function updateInterjectQuestion(branch: InterjectBranch, question: string): InterjectBranch {
  return { ...branch, question };
}

export function setInterjectCollapsed(branch: InterjectBranch, collapsed: boolean): InterjectBranch {
  return { ...branch, collapsed: Boolean(collapsed) };
}

export function setInterjectMicState(
  branch: InterjectBranch,
  mic: MicPermissionState,
): InterjectBranch {
  return { ...branch, mic, micNotice: micNoticeForState(mic) };
}

export function interjectStorageKey(lectureId: string): string {
  return accountKey(`xunye:lecture-interject:${lectureId || 'lecture'}`);
}

export interface InterjectStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function saveInterjectSnapshot(
  storage: InterjectStorageLike,
  branch: InterjectBranch,
): boolean {
  try {
    storage.setItem(interjectStorageKey(branch.lectureId), JSON.stringify(branch));
    return true;
  } catch {
    return false;
  }
}

export function loadInterjectSnapshot(
  storage: InterjectStorageLike,
  lectureId: string,
): InterjectBranch | null {
  try {
    const raw = storage.getItem(interjectStorageKey(lectureId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<InterjectBranch> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !parsed.anchor ||
      !Array.isArray(parsed.checkedDocIds) ||
      !parsed.currentLine ||
      typeof parsed.currentLine.text !== 'string'
    ) {
      return null;
    }
    return parsed as InterjectBranch;
  } catch {
    return null;
  }
}

export function micNoticeForState(state: MicPermissionState): string {
  switch (state) {
    case 'requesting':
      return '正在等待麦克风授权结果…不等待也可继续文字输入。';
    case 'granted':
      return '麦克风已授权；本支线不录音、不上传，仍请用文字输入问题。';
    case 'denied':
      return '未获得麦克风授权，已保持文字输入；可直接打字提问。';
    case 'unavailable':
      return '当前环境无法使用麦克风，仍可直接打字提问。';
    default:
      return '默认文字输入；麦克风仅在你主动点击授权后才申请，不点击不会开麦。';
  }
}

export function canTypeWhileMic(_state: MicPermissionState): boolean {
  return true;
}

export class MicrophonePermissionGate {
  private state: MicPermissionState = 'idle';
  private requestCount = 0;
  private pending: Promise<MicPermissionState> | null = null;
  private readonly requestImpl: () => Promise<'granted' | 'denied' | 'unavailable'>;

  constructor(requestImpl?: () => Promise<'granted' | 'denied' | 'unavailable'>) {
    // 默认实现不触碰系统麦克风；只有用户显式调用 requestByUserAction 才会执行注入的适配器
    this.requestImpl = requestImpl ?? (async () => 'unavailable');
  }

  getState(): MicPermissionState {
    return this.state;
  }

  getRequestCount(): number {
    return this.requestCount;
  }

  canType(): boolean {
    return true;
  }

  async requestByUserAction(): Promise<MicPermissionState> {
    if (this.state === 'requesting' && this.pending) return this.pending;
    this.requestCount += 1;
    this.state = 'requesting';
    this.pending = (async () => {
      try {
        const result = await this.requestImpl();
        this.state =
          result === 'granted' || result === 'denied' || result === 'unavailable'
            ? result
            : 'unavailable';
      } catch {
        this.state = 'denied';
      } finally {
        this.pending = null;
      }
      return this.state;
    })();
    return this.pending;
  }
}

const STOP_TOKENS = new Set([
  '到底',
  '怎么',
  '什么',
  '多少',
  '如何',
  '为何',
  '是否',
  '能否',
  '可以',
  '不得',
  '超过',
  '以及',
  '然后',
  '就是',
  '不是',
  '这个',
  '那个',
  '这些',
  '那些',
  '我们',
  '你们',
  '他们',
  '它们',
  '请问',
  '一下',
  '一些',
  '这里',
  '那里',
  '写成',
  '时候',
  '关于',
  '对于',
  '通过',
  '进行',
  '作为',
  '需要',
  '应该',
  '可能',
  '一般',
  '通常',
  '主要',
  '包括',
  '因为',
  '所以',
  '但是',
  '如果',
  '那么',
  '还是',
  '或者',
]);

const GENERIC_TOKENS = new Set([
  '温度',
  '时间',
  '问题',
  '资料',
  '材料',
  '内容',
  '方法',
  '情况',
  '影响',
  '原因',
  '结果',
  '过程',
  '条件',
  '定义',
  '公式',
  '计算',
  '数据',
  '方式',
  '使用',
  '一个',
  '一种',
  '一项',
  '一条',
  '部分',
  '全部',
  '所有',
  '相关',
  '有关',
  '其他',
  '其它',
  '不同',
  '相同',
  '以上',
  '以下',
  '之间',
  '左右',
  '大约',
]);

function contentTokens(text: string): string[] {
  const tokens = tokenize(text);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of tokens) {
    const token = String(raw).toLowerCase();
    if (!token || token.length < 1) continue;
    if (STOP_TOKENS.has(token)) continue;
    // 单字仅保留数字，避免“的/了”等噪声
    if (token.length < 2 && !/\d/.test(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

export function answerInterjectQuestion(input: {
  question: string;
  docs: InterjectDocRef[];
  chunks: InterjectChunkRef[];
  snapshot: InterjectSnapshot;
}): InterjectAnswer {
  const rawQuestion = typeof input.question === 'string' ? input.question.trim() : '';
  const checkedIds = new Set<string>();
  for (const id of input.snapshot?.checkedDocIds ?? []) checkedIds.add(String(id));
  const base = {
    generatedBy: 'local_evidence' as const,
    note: INTERJECT_LOCAL_ANSWER_NOTICE,
    snapshotDocIds: [...checkedIds],
  };
  if (!rawQuestion) {
    return {
      ...base,
      status: 'refused',
      text: INTERJECT_REFUSAL_TEXT,
      citations: [],
      reason: 'empty_question',
    };
  }
  const queryTokens = contentTokens(rawQuestion);
  if (queryTokens.length === 0) {
    return {
      ...base,
      status: 'refused',
      text: INTERJECT_REFUSAL_TEXT,
      citations: [],
      reason: 'insufficient_evidence',
    };
  }

  const docTitleById = new Map<string, string>();
  for (const doc of input.snapshot?.checkedDocs ?? []) {
    if (doc && doc.id) docTitleById.set(doc.id, String(doc.title ?? ''));
  }
  for (const doc of input.docs ?? []) {
    if (doc && doc.id) docTitleById.set(doc.id, String(doc.title ?? ''));
  }

  let best:
    | {
        chunk: InterjectChunkRef;
        sentence: string;
        score: number;
      }
    | null = null;

  for (const chunk of input.chunks ?? []) {
    if (!chunk || !chunk.text || !checkedIds.has(chunk.docId)) continue;
    const heading = chunk.heading ?? '';
    const chunkTokens = new Set(contentTokens(`${heading}\n${chunk.text}`));
    const matched = queryTokens.filter((token) => chunkTokens.has(token));
    const strong = matched.filter((token) => !GENERIC_TOKENS.has(token) || /\d/.test(token));
    if (strong.length === 0 && matched.length < 2) continue;

    let bestSentence = '';
    let bestSentenceScore = 0;
    for (const span of splitSentencesWithOffsets(chunk.text)) {
      const sentence = span.text.trim();
      if (!sentence) continue;
      const sentenceTokens = new Set(contentTokens(sentence));
      const overlap = matched.filter((token) => sentenceTokens.has(token));
      const strongOverlap = overlap.filter(
        (token) => !GENERIC_TOKENS.has(token) || /\d/.test(token),
      );
      const score = strongOverlap.length * 3 + overlap.length;
      if (score > bestSentenceScore) {
        bestSentenceScore = score;
        bestSentence = sentence;
      }
    }
    if (!bestSentence || bestSentenceScore === 0) continue;
    const headingTokens = new Set(contentTokens(heading));
    const headingHits = matched.filter((token) => headingTokens.has(token)).length;
    const score = bestSentenceScore + strong.length * 2 + matched.length + headingHits * 0.5;
    if (!best || score > best.score) {
      best = { chunk, sentence: bestSentence, score };
    }
  }

  if (!best) {
    return {
      ...base,
      status: 'refused',
      text: INTERJECT_REFUSAL_TEXT,
      citations: [],
      reason: 'insufficient_evidence',
    };
  }

  const chunk = best.chunk;
  const docTitle = docTitleById.get(chunk.docId) || chunk.docId;
  const heading = chunk.heading ?? '';
  const citation: InterjectCitation = {
    index: 1,
    docId: chunk.docId,
    docTitle,
    chunkId: chunk.id,
    heading,
    quote: best.sentence,
  };
  const text = `根据《${docTitle}》${heading ? `「${heading}」` : ''}原文：${best.sentence}〔1〕`;
  return {
    ...base,
    status: 'answered',
    text,
    citations: [citation],
  };
}

export function verifyInterjectAnswer(
  answer: InterjectAnswer | undefined | null,
  context: {
    docs: InterjectDocRef[];
    chunks: InterjectChunkRef[];
    snapshot: InterjectSnapshot;
  },
): boolean {
  if (!answer || typeof answer !== 'object') return false;
  if (answer.status === 'refused') return Array.isArray(answer.citations) && answer.citations.length === 0;
  if (answer.status !== 'answered') return false;
  if (!Array.isArray(answer.citations) || answer.citations.length === 0) return false;
  const checked = new Set(context.snapshot?.checkedDocIds ?? []);
  const docsById = new Map<string, string>();
  for (const doc of context.snapshot?.checkedDocs ?? []) docsById.set(doc.id, doc.title);
  for (const doc of context.docs ?? []) if (!docsById.has(doc.id)) docsById.set(doc.id, doc.title);
  const chunksById = new Map<string, InterjectChunkRef>();
  for (const chunk of context.chunks ?? []) chunksById.set(chunk.id, chunk);
  return answer.citations.every((citation) => {
    if (!citation || !checked.has(citation.docId)) return false;
    const title = docsById.get(citation.docId);
    if (title === undefined || title !== citation.docTitle) return false;
    const chunk = chunksById.get(citation.chunkId);
    if (!chunk || chunk.docId !== citation.docId) return false;
    const quote = typeof citation.quote === 'string' ? citation.quote.trim() : '';
    if (quote.length < 2) return false;
    if (!chunk.text.includes(quote)) return false;
    return true;
  });
}

export interface InterjectResumeSegmentLike {
  lineIndex: number;
  partIndex?: number;
  totalParts?: number;
  status?: string;
  analysis?: { durationSec: number } | null;
}

export interface InterjectResumeTarget {
  segmentIndex: number;
  localTimeSec: number;
  globalTimeSec: number;
  errorSec: number;
  withinTolerance: boolean;
  ready: boolean;
}

export function resolveInterjectResume(
  anchor: Pick<InterjectAnchor, 'segmentIndex' | 'localTimeSec' | 'globalTimeSec'>,
  segments: InterjectResumeSegmentLike[],
): InterjectResumeTarget | null {
  const timeline = buildLectureAudioTimeline(segments ?? []);
  if (timeline.segments.length === 0) return null;

  const clamp = (value: number, max: number) =>
    Number.isFinite(value) ? Math.min(Math.max(0, value), max) : 0;

  let targetIndex = Number.isInteger(anchor.segmentIndex) ? anchor.segmentIndex : -1;
  let target = targetIndex >= 0 && targetIndex < timeline.segments.length
    ? timeline.segments[targetIndex]
    : undefined;
  let localTimeSec = target ? clamp(anchor.localTimeSec, target.durationSec) : 0;

  if (!target || !target.analyzed) {
    const located = locateTimelineAtGlobalTime(timeline, anchor.globalTimeSec);
    if (!located) return null;
    target = timeline.segments[located.segmentIndex];
    localTimeSec = located.localTimeSec;
    targetIndex = located.segmentIndex;
  }
  if (!target) return null;

  let globalTimeSec = target.startSec + localTimeSec;
  let errorSec = Math.abs(globalTimeSec - anchor.globalTimeSec);
  if (errorSec > INTERJECT_RESTORE_TOLERANCE_SEC) {
    const located = locateTimelineAtGlobalTime(timeline, anchor.globalTimeSec);
    if (located) {
      const locatedSegment = timeline.segments[located.segmentIndex];
      if (locatedSegment) {
        target = locatedSegment;
        targetIndex = located.segmentIndex;
        localTimeSec = located.localTimeSec;
        globalTimeSec = locatedSegment.startSec + localTimeSec;
        errorSec = Math.abs(globalTimeSec - anchor.globalTimeSec);
      }
    }
  }
  return {
    segmentIndex: targetIndex,
    localTimeSec,
    globalTimeSec,
    errorSec,
    withinTolerance: errorSec <= INTERJECT_RESTORE_TOLERANCE_SEC + 1e-9,
    ready: target.ready === true,
  };
}

export function canReturnMain(branch: InterjectBranch | undefined | null): boolean {
  if (!branch) return true;
  // 草稿、已核源、拒编、取消、超时、合成失败、已恢复任何阶段都保留回正篇入口
  return true;
}

export function interjectStatusText(branch: InterjectBranch | undefined | null): string {
  if (!branch) return '';
  switch (branch.phase) {
    case 'restored':
      return branch.restore?.audioRestored
        ? `已回正篇，恢复位置与原处误差 ${branch.restore.errorSec.toFixed(2)} 秒。`
        : '已回正篇，未恢复音频，可继续阅读文字。';
    case 'canceled':
      return branch.answer?.text
        ? '插话已取消；文字短答已保留，可回正篇继续。'
        : '插话已取消，可回正篇继续。';
    case 'timeout':
      return INTERJECT_AUDIO_TIMEOUT_NOTICE;
    case 'synth_failed':
      return `短答语音合成失败${branch.synth.error ? `：${branch.synth.error}` : ''}；文字短答已保留，可回正篇。`;
    case 'refused':
      return '缺证拒编：暂停时的勾选快照里找不到足够原文依据，可回正篇或补充资料后重问。';
    case 'answered':
      if (branch.synth.status === 'pending') return '正在合成短答语音（本地测试或同源服务）；文字短答始终可读，可取消或回正篇。';
      if (branch.synth.status === 'playing') return '正在播放短答合成语音；可折叠支线，播完自动回原处。';
      if (branch.synth.status === 'ended') return '短答播完，准备回原处继续听讲。';
      if (branch.synth.status === 'ready') return '短答语音已就绪；可播放、取消或直接回正篇。';
      return '已按勾选快照核源生成短答；可选择合成语音或直接回正篇。';
    default:
      return branch.micNotice;
  }
}

export interface InterjectSubmitContext {
  docs: InterjectDocRef[];
  chunks: InterjectChunkRef[];
}

export class InterjectBranchController {
  private branch: InterjectBranch;
  private tokenSeq = 0;
  private listeners = new Set<(branch: InterjectBranch) => void>();

  constructor(branch: InterjectBranch) {
    this.branch = branch;
  }

  getState(): InterjectBranch {
    return this.branch;
  }

  subscribe(listener: (branch: InterjectBranch) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private commit(next: InterjectBranch): void {
    this.branch = next;
    for (const listener of this.listeners) listener(next);
  }

  setQuestion(question: string): void {
    if (this.branch.phase === 'restored') return;
    this.commit(updateInterjectQuestion(this.branch, question));
  }

  setCollapsed(collapsed: boolean): void {
    this.commit(setInterjectCollapsed(this.branch, collapsed));
  }

  toggleCollapsed(): void {
    this.commit(setInterjectCollapsed(this.branch, !this.branch.collapsed));
  }

  setMic(mic: MicPermissionState): void {
    this.commit(setInterjectMicState(this.branch, mic));
  }

  submitAnswer(context: InterjectSubmitContext): InterjectAnswer {
    const snapshot: InterjectSnapshot = {
      checkedDocIds: [...this.branch.checkedDocIds],
      checkedDocs: cloneDocRefs(this.branch.checkedDocs),
    };
    const answer = answerInterjectQuestion({
      question: this.branch.question,
      docs: context.docs,
      chunks: context.chunks,
      snapshot,
    });
    const verified = verifyInterjectAnswer(answer, {
      docs: context.docs,
      chunks: context.chunks,
      snapshot,
    });
    const safeAnswer: InterjectAnswer = verified
      ? answer
      : {
          status: 'refused',
          text: INTERJECT_REFUSAL_TEXT,
          note: INTERJECT_LOCAL_ANSWER_NOTICE,
          citations: [],
          reason: 'insufficient_evidence',
          generatedBy: 'local_evidence',
          snapshotDocIds: [...this.branch.checkedDocIds],
        };
    this.tokenSeq += 1;
    this.commit({
      ...this.branch,
      answer: safeAnswer,
      phase: safeAnswer.status === 'answered' ? 'answered' : 'refused',
      synth: { status: 'idle', disclosure: INTERJECT_AUDIO_DISCLOSURE },
      restore: undefined,
    });
    return safeAnswer;
  }

  beginSynth(): number {
    this.tokenSeq += 1;
    const token = this.tokenSeq;
    const nextPhase =
      this.branch.phase === 'timeout' || this.branch.phase === 'synth_failed'
        ? 'answered'
        : this.branch.phase;
    this.commit({
      ...this.branch,
      phase: nextPhase,
      synth: { ...this.branch.synth, status: 'pending', error: undefined, fromCache: undefined },
    });
    return token;
  }

  private isPending(token: number): boolean {
    return token === this.tokenSeq && this.branch.synth.status === 'pending';
  }

  synthReady(token: number, meta?: { fromCache?: boolean }): boolean {
    if (!this.isPending(token)) return false;
    this.commit({
      ...this.branch,
      synth: {
        ...this.branch.synth,
        status: 'ready',
        fromCache: meta?.fromCache,
        error: undefined,
      },
    });
    return true;
  }

  synthFailed(token: number, error: string): boolean {
    if (!this.isPending(token)) return false;
    this.commit({
      ...this.branch,
      phase: 'synth_failed',
      synth: { ...this.branch.synth, status: 'failed', error },
    });
    return true;
  }

  synthTimeout(token: number): boolean {
    if (!this.isPending(token)) return false;
    this.commit({
      ...this.branch,
      phase: 'timeout',
      synth: { ...this.branch.synth, status: 'timeout' },
    });
    return true;
  }

  markPlaying(token: number): boolean {
    if (token !== this.tokenSeq) return false;
    if (this.branch.synth.status !== 'ready' && this.branch.synth.status !== 'pending') return false;
    this.commit({
      ...this.branch,
      synth: { ...this.branch.synth, status: 'playing' },
    });
    return true;
  }

  markEnded(token?: number): boolean {
    if (token !== undefined && token !== this.tokenSeq) return false;
    if (this.branch.synth.status !== 'playing' && this.branch.synth.status !== 'ready') return false;
    this.commit({
      ...this.branch,
      synth: { ...this.branch.synth, status: 'ended' },
    });
    return true;
  }

  cancel(): void {
    if (this.branch.phase === 'restored') return;
    this.tokenSeq += 1;
    this.commit({
      ...this.branch,
      phase: 'canceled',
      synth: { ...this.branch.synth, status: 'canceled' },
    });
  }

  restore(result: InterjectRestoreResult): void {
    this.tokenSeq += 1;
    const synthStatus = this.branch.synth.status === 'playing' ? 'ended' : this.branch.synth.status;
    this.commit({
      ...this.branch,
      phase: 'restored',
      collapsed: true,
      restore: { ...result },
      synth: { ...this.branch.synth, status: synthStatus },
    });
  }
}
