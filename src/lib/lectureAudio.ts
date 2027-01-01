// R6-2 分片语音与真实波形：现有同源语音接口、双预置合成音色、首片先播、单片重试、本机缓存与取消状态
import {
  audioCacheKey,
  createDefaultAudioCache,
  type AudioCache,
  type CachedAudioRecord,
} from './audioCache.ts';
import {
  decodeAudioBytes,
  mergeDecodedTracksToWav,
  type AudioTrackAnalysis,
  type DecodedAudioTrack,
} from './audioTrack.ts';
import { effectiveLineReadText } from './lectureScript.ts';
import type { LectureArtifact } from './types.ts';

export type SpeakerRole = '甲' | '乙';

export const AUDIO_SYNTHESIS_DISCLOSURE = 'AI 合成语音 · 预置音色 A/B · 非真人录音';
export const AUDIO_SUBTITLE_DISCLOSURE = '合成语音字幕（预置音色合成，非真人录音）';
export const AUDIO_OPENING_DISCLOSURE_TEXT = 'AI 合成语音，依据所选资料生成';
export const AUDIO_OPENING_SEGMENT_ID = 'audio-opening-disclosure';
export type AudioSegmentKind = 'opening' | 'line';
export const AUDIO_PLAYBACK_SPEEDS = [0.8, 1, 1.25, 1.5] as const;
export type AudioPlaybackSpeed = (typeof AUDIO_PLAYBACK_SPEEDS)[number];
export const AUDIO_PLAYBACK_SPEED_VALUES: number[] = [...AUDIO_PLAYBACK_SPEEDS];
export const MAX_AUDIO_SEGMENT_CHARS = 600;
export const AUDIO_MAX_REQUEST_CHARS = 5000;
// R7-5 弱网：在途语音请求默认超时时间，超时返回 timeout（区别于用户取消 aborted）
export const AUDIO_REQUEST_TIMEOUT_MS = 12000;

export interface AudioVoicePreset {
  id: string;
  label: string;
  speaker: SpeakerRole;
  synthetic: true;
  disclosure: string;
}

// 仅两枚固定预置合成音色，对应甲/乙；命名中性，不映射任何真人声音
export const AUDIO_VOICE_PRESETS: readonly AudioVoicePreset[] = [
  {
    id: 'xunye-preset-a',
    label: '预置音色 A',
    speaker: '甲',
    synthetic: true,
    disclosure: '合成语音 · 预置音色 A（非真人录音）',
  },
  {
    id: 'xunye-preset-b',
    label: '预置音色 B',
    speaker: '乙',
    synthetic: true,
    disclosure: '合成语音 · 预置音色 B（非真人录音）',
  },
];

export function voicePresetForSpeaker(speaker: SpeakerRole): AudioVoicePreset {
  const preset = AUDIO_VOICE_PRESETS.find((item) => item.speaker === speaker);
  if (!preset) {
    throw new Error(`未知讲者：${String(speaker)}`);
  }
  return preset;
}

export function voicePresetById(id: string): AudioVoicePreset | undefined {
  return AUDIO_VOICE_PRESETS.find((item) => item.id === id);
}

export type AudioSegmentStatus =
  | 'idle'
  | 'synthesizing'
  | 'decoding'
  | 'ready'
  | 'error'
  | 'canceled';

export interface LectureAudioSegment {
  id: string;
  kind?: AudioSegmentKind;
  lineIndex: number;
  partIndex: number;
  totalParts: number;
  speaker: SpeakerRole;
  voice: AudioVoicePreset;
  text: string;
  cacheKey: string;
  synthetic: true;
  disclosure: string;
  status: AudioSegmentStatus;
}

export interface LectureAudioSegmentRuntime extends LectureAudioSegment {
  error?: string;
  errorCode?: string;
  fromCache?: boolean;
  contentType?: string;
  bytes?: ArrayBuffer;
  analysis?: AudioTrackAnalysis;
  readyAt?: number;
}

export function audioStatusLabel(status: AudioSegmentStatus, errorCode?: string): string {
  switch (status) {
    case 'idle':
      return '待生成';
    case 'synthesizing':
      return '合成中';
    case 'decoding':
      return '解码中';
    case 'ready':
      return '已就绪';
    case 'canceled':
      return '已取消';
    case 'error':
      if (errorCode === 'not_connected') return '未连接语音服务';
      if (errorCode === 'decode_failed') return '音轨无法解码';
      if (errorCode === OFFLINE_CACHE_MISS_CODE) return '未缓存分片';
      return '合成失败';
    default:
      return '待生成';
  }
}

function splitTextForAudio(text: string): string[] {
  const source = String(text ?? '').trim();
  if (!source) return [];
  if (source.length <= MAX_AUDIO_SEGMENT_CHARS) return [source];
  const punctuation = ['。', '！', '？', '；', '，', '、', '.', '!', '?', ';', ','];
  const parts: string[] = [];
  let rest = source;
  while (rest.length > MAX_AUDIO_SEGMENT_CHARS) {
    const window = rest.slice(0, MAX_AUDIO_SEGMENT_CHARS);
    let cut = -1;
    for (const mark of punctuation) {
      const idx = window.lastIndexOf(mark);
      if (idx + 1 >= Math.floor(MAX_AUDIO_SEGMENT_CHARS * 0.4) && idx + 1 > cut) {
        cut = idx + 1;
      }
    }
    if (cut <= 0) cut = MAX_AUDIO_SEGMENT_CHARS;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > 0) parts.push(rest);
  return parts.filter((part) => part.trim().length > 0);
}

export function buildAudioSegments(lecture: LectureArtifact): LectureAudioSegmentRuntime[] {
  const segments: LectureAudioSegmentRuntime[] = [];
  const lines = lecture?.lines ?? [];
  lines.forEach((line, lineIndex) => {
    const readText = effectiveLineReadText(line, {
      terms: lecture.terms,
      termReadings: lecture.termReadings,
    });
    const parts = splitTextForAudio(readText);
    if (parts.length === 0) return;
    const speaker: SpeakerRole = line.speaker === '乙' ? '乙' : '甲';
    const voice = voicePresetForSpeaker(speaker);
    parts.forEach((partText, partIndex) => {
      segments.push({
        id: `audio-line-${lineIndex}-part-${partIndex}`,
        kind: 'line',
        lineIndex,
        partIndex,
        totalParts: parts.length,
        speaker,
        voice,
        text: partText,
        cacheKey: audioCacheKey(voice.id, partText),
        synthetic: true,
        disclosure: `${AUDIO_SYNTHESIS_DISCLOSURE} · ${voice.label}（${speaker}）`,
        status: 'idle',
      });
    });
  });
  if (segments.length === 0) return [];
  // 完整双人听讲开头只播一次合成声明，独立成片，不混入任何原文或证据行
  const openingVoice = voicePresetForSpeaker('甲');
  return [
    {
      id: AUDIO_OPENING_SEGMENT_ID,
      kind: 'opening',
      lineIndex: -1,
      partIndex: 0,
      totalParts: 1,
      speaker: '甲',
      voice: openingVoice,
      text: AUDIO_OPENING_DISCLOSURE_TEXT,
      cacheKey: audioCacheKey(openingVoice.id, AUDIO_OPENING_DISCLOSURE_TEXT),
      synthetic: true,
      disclosure: `${AUDIO_SYNTHESIS_DISCLOSURE} · 开场合成声明（非原文，不计入证据）`,
      status: 'idle',
    },
    ...segments,
  ];
}

export class AudioRequestError extends Error {
  code: string;
  status?: number;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = 'AudioRequestError';
    this.code = code;
    this.status = status;
  }
}

function assertLoopbackBaseUrl(baseUrl: string): string {
  const raw = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AudioRequestError('invalid_base_url', '语音接口地址不合法');
  }
  const host = parsed.hostname.toLowerCase();
  const loopback =
    host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (!loopback || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    throw new AudioRequestError('invalid_base_url', '仅允许同源或本机回环语音接口');
  }
  return raw;
}

const AUDIO_ERROR_MESSAGES: Record<string, string> = {
  not_connected: '未连接语音服务',
  rate_limited: '语音合成频率受限，请稍后再试',
  budget_exceeded: '今日语音合成额度已用尽',
  session_budget_exceeded: '本会话语音合成额度已用尽，请稍后再试',
  forbidden_origin: '同源校验未通过',
  unsupported_media_type: '请求格式不被语音接口接受',
  model_not_allowed: '语音模型不在白名单内',
  invalid_text: '语音分片文本不合法',
  invalid_voice: '语音音色不合法',
  timeout: '语音合成超时',
  client_aborted: '语音分片请求已取消',
  upstream_error: '语音服务上游暂时不可用',
  empty_response: '语音服务返回空音频',
  invalid_json: '请求内容格式错误',
  payload_too_large: '语音请求内容过大',
};

async function safeErrorPayload(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const payload = await response.json();
    return payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface RequestSegmentAudioOptions {
  signal?: AbortSignal;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  // R7-5 弱网：可选单次请求超时（毫秒）；超时以 code=timeout 失败，不误报为用户取消
  timeoutMs?: number;
}

export interface SynthesizedAudioSegment {
  bytes: ArrayBuffer;
  contentType: string;
  fromCache: false;
  voiceId: string;
  synthetic: true;
  disclosure: string;
}

export async function requestSegmentAudio(
  text: string,
  voice: AudioVoicePreset,
  options: RequestSegmentAudioOptions = {},
): Promise<SynthesizedAudioSegment> {
  throw new AudioRequestError('not_connected','静态版仅支持阅读文字脚本');
}

export const OFFLINE_CACHE_MISS_CODE = 'offline_cache_miss';
export const OFFLINE_CACHE_MISS_MESSAGE = '仅可重播已缓存分片：该分片尚未缓存，未发起语音合成';

export type LectureAudioQueuePhase =
  | 'idle'
  | 'restoring'
  | 'synthesizing'
  | 'complete'
  | 'canceled'
  | 'error';

export interface LectureAudioQueueError {
  segmentIndex: number;
  code: string;
  message: string;
}

export interface LectureAudioQueueState {
  segments: LectureAudioSegmentRuntime[];
  phase: LectureAudioQueuePhase;
  cancelRequested: boolean;
  firstReadyAt: number | null;
  completedCount: number;
  error?: LectureAudioQueueError;
}

export interface LectureAudioQueueDeps {
  synthesize?: (
    text: string,
    voice: AudioVoicePreset,
    signal: AbortSignal,
  ) => Promise<{ bytes: ArrayBuffer; contentType: string }>;
  decode?: (
    bytes: ArrayBuffer,
    contentType: string,
  ) => Promise<DecodedAudioTrack | { analysis: AudioTrackAnalysis }>;
  cache?: AudioCache;
  now?: () => number;
}

export class LectureAudioQueue {
  private state: LectureAudioQueueState;
  private listeners = new Set<(state: LectureAudioQueueState) => void>();
  private sessionId = 0;
  private abortController: AbortController | null = null;
  private runPromise: Promise<void> | null = null;
  private disposed = false;
  private readonly deps: {
    synthesize: NonNullable<LectureAudioQueueDeps['synthesize']>;
    decode: NonNullable<LectureAudioQueueDeps['decode']>;
    cache: AudioCache;
    now: () => number;
  };
  private readonly ownsCache: boolean;

  constructor(lecture: LectureArtifact, deps: LectureAudioQueueDeps = {}) {
    const segments = buildAudioSegments(lecture);
    this.ownsCache = !deps.cache;
    this.deps = {
      synthesize:
        deps.synthesize ??
        ((text, voice, signal) =>
          requestSegmentAudio(text, voice, { signal, timeoutMs: AUDIO_REQUEST_TIMEOUT_MS })),
      decode:
        deps.decode ??
        ((bytes, contentType) => decodeAudioBytes(bytes, contentType)),
      cache: deps.cache ?? createDefaultAudioCache(),
      now: deps.now ?? (() => Date.now()),
    };
    this.state = {
      segments,
      phase: segments.length === 0 ? 'complete' : 'idle',
      cancelRequested: false,
      firstReadyAt: null,
      completedCount: 0,
    };
  }

  getState(): LectureAudioQueueState {
    return this.state;
  }

  subscribe(listener: (state: LectureAudioQueueState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    if (this.disposed) return;
    const snapshot = this.state;
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  private patchSegment(
    index: number,
    patch: Partial<LectureAudioSegmentRuntime>,
    topPatch: Partial<LectureAudioQueueState> = {},
  ): void {
    const segments = this.state.segments.map((segment, i) =>
      i === index ? { ...segment, ...patch } : segment,
    );
    const completedCount = segments.filter((segment) => segment.status === 'ready').length;
    let firstReadyAt = this.state.firstReadyAt;
    if (firstReadyAt === null && completedCount > 0) {
      firstReadyAt = this.deps.now();
    }
    this.state = {
      ...this.state,
      ...topPatch,
      segments,
      completedCount,
      firstReadyAt,
    };
    this.emit();
  }

  private markReady(
    index: number,
    data: {
      bytes: ArrayBuffer;
      contentType: string;
      fromCache: boolean;
      analysis: AudioTrackAnalysis;
    },
  ): void {
    this.patchSegment(index, {
      status: 'ready',
      bytes: data.bytes,
      contentType: data.contentType,
      fromCache: data.fromCache,
      analysis: data.analysis,
      readyAt: this.deps.now(),
      error: undefined,
      errorCode: undefined,
    });
  }

  private async processSegment(
    index: number,
    session: number,
    signal: AbortSignal,
    cacheOnly: boolean = false,
  ): Promise<'ready' | 'error' | 'canceled' | 'stale' | 'cache_miss'> {
    const segment = this.state.segments[index];
    if (!segment) return 'stale';
    this.patchSegment(
      index,
      {
        status: cacheOnly ? 'decoding' : 'synthesizing',
        error: undefined,
        errorCode: undefined,
        fromCache: undefined,
        contentType: undefined,
        bytes: undefined,
        analysis: undefined,
        readyAt: undefined,
      },
      { phase: cacheOnly ? 'restoring' : 'synthesizing', error: undefined },
    );

    let cached: CachedAudioRecord | undefined;
    try {
      cached = await this.deps.cache.get(segment.cacheKey);
    } catch {
      cached = undefined;
    }
    if (this.sessionId !== session || signal.aborted) return 'stale';
    if (cached) {
      try {
        const decoded = await this.deps.decode(cached.bytes, cached.contentType);
        if (this.sessionId !== session || signal.aborted) return 'stale';
        if (!decoded?.analysis || !Array.isArray(decoded.analysis.peaks)) {
          throw new Error('缓存音轨缺少分析');
        }
        this.markReady(index, {
          bytes: cached.bytes,
          contentType: cached.contentType,
          fromCache: true,
          analysis: decoded.analysis,
        });
        return 'ready';
      } catch {
        if (this.sessionId !== session || signal.aborted) return 'stale';
        try {
          await this.deps.cache.delete(segment.cacheKey);
        } catch {
          // 坏缓存删除失败不阻断重新合成
        }
        if (this.sessionId !== session || signal.aborted) return 'stale';
      }
    }
    if (cacheOnly) {
      this.patchSegment(index, {
        status: 'error',
        errorCode: OFFLINE_CACHE_MISS_CODE,
        error: OFFLINE_CACHE_MISS_MESSAGE,
        analysis: undefined,
        bytes: undefined,
        contentType: undefined,
        fromCache: undefined,
        readyAt: undefined,
      });
      return 'cache_miss';
    }

    let synthesized: { bytes: ArrayBuffer; contentType: string };
    try {
      synthesized = await this.deps.synthesize(segment.text, segment.voice, signal);
    } catch (error) {
      if (this.sessionId !== session) return 'stale';
      const code = (error as { code?: string } | null)?.code;
      const name = (error as { name?: string } | null)?.name;
      if (signal.aborted || code === 'aborted' || name === 'AbortError') {
        this.patchSegment(index, { status: 'canceled' });
        return 'canceled';
      }
      const errorCode = typeof code === 'string' && code ? code : 'synthesis_failed';
      const message =
        error instanceof Error && error.message ? error.message : '语音合成失败';
      this.patchSegment(
        index,
        { status: 'error', errorCode, error: message },
        { phase: 'error', error: { segmentIndex: index, code: errorCode, message } },
      );
      return 'error';
    }
    if (this.sessionId !== session || signal.aborted) return 'stale';
    if (!synthesized?.bytes || synthesized.bytes.byteLength === 0) {
      const message = '语音服务返回空音频';
      this.patchSegment(
        index,
        { status: 'error', errorCode: 'empty_audio', error: message },
        { phase: 'error', error: { segmentIndex: index, code: 'empty_audio', message } },
      );
      return 'error';
    }
    const contentType = synthesized.contentType || 'audio/wav';
    this.patchSegment(index, { status: 'decoding', contentType });
    let decoded: DecodedAudioTrack | { analysis: AudioTrackAnalysis };
    try {
      decoded = await this.deps.decode(synthesized.bytes, contentType);
      if (!decoded?.analysis || !Array.isArray(decoded.analysis.peaks)) {
        throw new Error('解码结果无效');
      }
    } catch {
      if (this.sessionId !== session) return 'stale';
      const message = '音轨无法解码，未绘制波形';
      this.patchSegment(
        index,
        { status: 'error', errorCode: 'decode_failed', error: message, analysis: undefined },
        { phase: 'error', error: { segmentIndex: index, code: 'decode_failed', message } },
      );
      return 'error';
    }
    if (this.sessionId !== session || signal.aborted) return 'stale';
    this.markReady(index, {
      bytes: synthesized.bytes,
      contentType,
      fromCache: false,
      analysis: decoded.analysis,
    });
    try {
      await this.deps.cache.put({
        key: segment.cacheKey,
        voiceId: segment.voice.id,
        text: segment.text,
        contentType,
        bytes: synthesized.bytes,
        createdAt: this.deps.now(),
        synthetic: true,
        disclosure: segment.disclosure,
      });
    } catch {
      // 本机缓存写入失败不影响本次播放
    }
    return 'ready';
  }

  private async runFrom(
    startIndex: number,
    session: number,
    controller: AbortController,
    cacheOnly: boolean = false,
  ): Promise<void> {
    for (let i = startIndex; i < this.state.segments.length; i += 1) {
      if (this.sessionId !== session) return;
      if (this.state.segments[i].status === 'ready') continue;
      const outcome = await this.processSegment(i, session, controller.signal, cacheOnly);
      if (outcome !== 'ready') {
        if (cacheOnly && outcome === 'cache_miss') continue;
        return;
      }
    }
    if (this.sessionId !== session) return;
    if (cacheOnly) {
      const missingIndex = this.state.segments.findIndex(
        (segment) => segment.status !== 'ready',
      );
      if (missingIndex >= 0) {
        const firstMissed = this.state.segments.findIndex(
          (segment) => segment.errorCode === OFFLINE_CACHE_MISS_CODE,
        );
        const segmentIndex = firstMissed >= 0 ? firstMissed : missingIndex;
        this.state = {
          ...this.state,
          phase: 'error',
          cancelRequested: false,
          error: {
            segmentIndex,
            code: OFFLINE_CACHE_MISS_CODE,
            message: OFFLINE_CACHE_MISS_MESSAGE,
          },
        };
      } else {
        this.state = {
          ...this.state,
          phase: 'complete',
          cancelRequested: false,
          error: undefined,
        };
      }
      this.emit();
      return;
    }
    this.state = {
      ...this.state,
      phase: 'complete',
      cancelRequested: false,
      error: undefined,
    };
    this.emit();
  }

  // 重开/恢复：只读本机缓存并解码已缓存分片，不调用语音合成、不发起网络请求
  async restoreFromCache(): Promise<{ restored: number; missing: number; invalid: number }> {
    const result = { restored: 0, missing: 0, invalid: 0 };
    if (this.disposed || this.runPromise) return result;
    const session = ++this.sessionId;
    for (let i = 0; i < this.state.segments.length; i += 1) {
      if (this.disposed || this.sessionId !== session) return result;
      const segment = this.state.segments[i];
      if (segment.status === 'ready') continue;
      let cached: CachedAudioRecord | undefined;
      try {
        cached = await this.deps.cache.get(segment.cacheKey);
      } catch {
        cached = undefined;
      }
      if (this.disposed || this.sessionId !== session) return result;
      if (!cached) {
        result.missing += 1;
        continue;
      }
      try {
        const decoded = await this.deps.decode(cached.bytes, cached.contentType);
        if (this.disposed || this.sessionId !== session) return result;
        if (!decoded?.analysis || !Array.isArray(decoded.analysis.peaks)) {
          throw new Error('缓存音轨缺少分析');
        }
        this.markReady(i, {
          bytes: cached.bytes,
          contentType: cached.contentType,
          fromCache: true,
          analysis: decoded.analysis,
        });
        result.restored += 1;
      } catch {
        if (this.disposed || this.sessionId !== session) return result;
        result.invalid += 1;
        result.missing += 1;
        try {
          await this.deps.cache.delete(segment.cacheKey);
        } catch {
          // 坏缓存删除失败不阻断其余分片恢复
        }
        if (this.disposed || this.sessionId !== session) return result;
      }
    }
    if (this.disposed || this.sessionId !== session) return result;
    const allReady =
      this.state.segments.length > 0 &&
      this.state.segments.every((segment) => segment.status === 'ready');
    this.state = {
      ...this.state,
      phase: allReady ? 'complete' : this.state.phase === 'canceled' ? 'canceled' : 'idle',
      cancelRequested: false,
      error: undefined,
    };
    this.emit();
    return result;
  }

  async start(options: { cacheOnly?: boolean } = {}): Promise<void> {
    if (this.disposed) return;
    if (this.runPromise) return this.runPromise;
    if (this.state.segments.length === 0) {
      this.state = { ...this.state, phase: 'complete', cancelRequested: false, error: undefined };
      this.emit();
      return;
    }
    if (this.state.phase === 'complete') return;
    const cacheOnly = Boolean(options?.cacheOnly);
    const resetSegments = this.state.segments.map((segment) =>
      segment.status === 'ready'
        ? segment
        : {
            ...segment,
            status: 'idle' as const,
            error: undefined,
            errorCode: undefined,
            analysis: undefined,
            bytes: undefined,
            contentType: undefined,
            fromCache: undefined,
            readyAt: undefined,
          },
    );
    this.state = {
      ...this.state,
      segments: resetSegments,
      phase: cacheOnly ? 'restoring' : 'synthesizing',
      cancelRequested: false,
      error: undefined,
    };
    this.emit();
    const session = ++this.sessionId;
    const controller = new AbortController();
    this.abortController = controller;
    const promise = this.runFrom(0, session, controller, cacheOnly);
    this.runPromise = promise;
    try {
      await promise;
    } finally {
      if (this.sessionId === session && this.runPromise === promise) {
        this.runPromise = null;
        this.abortController = null;
      }
    }
  }

  async retry(index: number, options: { cacheOnly?: boolean } = {}): Promise<boolean> {
    if (this.disposed) return false;
    if (!Number.isInteger(index)) return false;
    if (this.runPromise) return false;
    const target = this.state.segments[index];
    if (!target || target.status !== 'error') return false;
    const cacheOnly = Boolean(options?.cacheOnly);
    const resetSegments = this.state.segments.map((segment, i) =>
      i === index
        ? {
            ...segment,
            status: 'idle' as const,
            error: undefined,
            errorCode: undefined,
            analysis: undefined,
            bytes: undefined,
            contentType: undefined,
            fromCache: undefined,
            readyAt: undefined,
          }
        : segment,
    );
    this.state = {
      ...this.state,
      segments: resetSegments,
      phase: cacheOnly ? 'restoring' : 'synthesizing',
      cancelRequested: false,
      error: undefined,
    };
    this.emit();
    const session = ++this.sessionId;
    const controller = new AbortController();
    this.abortController = controller;
    const promise = this.runFrom(index, session, controller, cacheOnly);
    this.runPromise = promise;
    try {
      await promise;
    } finally {
      if (this.sessionId === session && this.runPromise === promise) {
        this.runPromise = null;
        this.abortController = null;
      }
    }
    return this.state.segments[index]?.status === 'ready';
  }

  cancel(): void {
    if (this.disposed) return;
    this.sessionId += 1;
    try {
      this.abortController?.abort();
    } catch {
      // 忽略中止异常
    }
    this.abortController = null;
    this.runPromise = null;
    const segments = this.state.segments.map((segment) =>
      segment.status === 'ready'
        ? segment
        : {
            ...segment,
            status: 'canceled' as const,
            error: undefined,
            errorCode: undefined,
          },
    );
    this.state = {
      ...this.state,
      segments,
      phase: 'canceled',
      cancelRequested: true,
      error: undefined,
    };
    this.emit();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sessionId += 1;
    try {
      this.abortController?.abort();
    } catch {
      // 忽略中止异常
    }
    this.abortController = null;
    this.runPromise = null;
    this.listeners.clear();
    if (this.ownsCache) {
      try {
        this.deps.cache.close();
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

export interface LectureAudioDownloadMetadata {
  synthetic: true;
  disclosure: string;
  title: string;
  comment: string;
  software: string;
  voiceLabels: string[];
  durationSec: number;
  segmentCount: number;
  openingText: string | null;
}

export interface LectureAudioDownload {
  filename: string;
  contentType: 'audio/wav';
  bytes: ArrayBuffer;
  metadata: LectureAudioDownloadMetadata;
}

function sanitizeFilenamePart(value: string): string {
  return String(value ?? '')
    .replace(/[\\/:*?"<>|\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
}

export async function buildLectureAudioDownload(input: {
  lectureTitle: string;
  segments: LectureAudioSegmentRuntime[];
  decode?: (bytes: ArrayBuffer, contentType: string) => Promise<DecodedAudioTrack>;
}): Promise<LectureAudioDownload> {
  const segments = input.segments ?? [];
  if (segments.length === 0) {
    throw new AudioRequestError('no_segments', '没有可下载的合成语音分片');
  }
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment.status !== 'ready' || !segment.bytes || !segment.analysis) {
      throw new AudioRequestError(
        'incomplete_segments',
        `第 ${i + 1} 片语音尚未完成合成与解码，暂不能下载完整音轨`,
      );
    }
  }
  const decode =
    input.decode ?? ((bytes: ArrayBuffer, contentType: string) => decodeAudioBytes(bytes, contentType));
  const tracks: DecodedAudioTrack[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    try {
      const decoded = await decode(segment.bytes as ArrayBuffer, segment.contentType ?? 'audio/wav');
      if (!decoded?.pcm || !decoded.pcm.samples || decoded.pcm.samples.length === 0) {
        throw new Error('缺少可合并 PCM');
      }
      tracks.push(decoded);
    } catch {
      throw new AudioRequestError('decode_failed', `第 ${i + 1} 片音轨无法解码，暂不能合并下载`);
    }
  }
  const voiceLabels = [...new Set(segments.map((segment) => segment.voice.label))];
  const openingSegment = segments.find((segment) => segment.kind === 'opening' || segment.lineIndex < 0);
  const openingText = openingSegment?.text ?? null;
  const disclosure = `${AUDIO_SYNTHESIS_DISCLOSURE} · 分片合并（非真人录音）`;
  const comment = `合成语音 · ${voiceLabels.join('/')} · AI 合成语音（非真人录音）${openingText ? ` · 开场声明：${openingText}（非原文，不计入证据）` : ''} · 艾老师朗读串讲（实验）`;
  const cleanTitle = sanitizeFilenamePart(
    String(input.lectureTitle ?? '').replace(/^(?:双人听讲|朗读串讲（实验）)\s*[·-]\s*/, ''),
  );
  const title = `朗读串讲（实验）-${cleanTitle || '合成语音'}`;
  const metadata = { title, comment, software: '艾老师' };
  const merged = mergeDecodedTracksToWav(tracks, metadata);
  const filename = `朗读串讲（实验）-合成语音-${voiceLabels.map((label) => label.replace(/\s+/g, '')).join('-')}-${cleanTitle || '讲稿'}.wav`;
  return {
    filename,
    contentType: 'audio/wav',
    bytes: merged.bytes,
    metadata: {
      synthetic: true,
      disclosure,
      title,
      comment,
      software: '艾老师',
      voiceLabels,
      durationSec: merged.durationSec,
      segmentCount: segments.length,
      openingText,
    },
  };
}
