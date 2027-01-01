import { accountKey } from './account.ts';
// R7-5 播放进度持久化与缓存续播纯逻辑：锁屏/来电式打断/弱网保存进度，恢复优先本机缓存
export const PLAYBACK_PROGRESS_VERSION = 1;
export const PLAYBACK_PROGRESS_KEY_PREFIX = 'xunye:lecture-progress:';
export const PLAYBACK_PROGRESS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type PlaybackInterruptionReason =
  | 'visibility_hidden'
  | 'pagehide'
  | 'freeze'
  | 'call_interrupt'
  | 'offline'
  | 'weak_network'
  | 'manual';

export type PlaybackEventSource =
  | 'visibility_hidden'
  | 'pagehide'
  | 'freeze'
  | 'audio_pause_external'
  | 'offline'
  | 'request_timeout'
  | 'network_error'
  | 'user_pause'
  | 'ended'
  | 'quiz_isolation';

export interface PlaybackProgressInput {
  lectureId: string;
  segmentIndex: number;
  localTimeSec: number;
  globalTimeSec?: number;
  lineIndex?: number;
  durationSec?: number;
  wasPlaying?: boolean;
  speed?: number;
  reason: PlaybackInterruptionReason;
  savedAt?: number;
}

export interface PlaybackProgressRecord {
  version: 1;
  key: string;
  lectureId: string;
  segmentIndex: number;
  localTimeSec: number;
  globalTimeSec: number;
  lineIndex: number;
  durationSec: number;
  wasPlaying: boolean;
  speed: number;
  reason: PlaybackInterruptionReason;
  savedAt: number;
}

export interface ProgressStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PlaybackResumeSegment {
  status?: string;
  kind?: string;
  lineIndex?: number;
  analysis?: { durationSec?: number } | null;
}

export interface PlaybackResumeTarget {
  ok: true;
  mode: 'exact_cached' | 'next_cached' | 'needs_synthesis';
  segmentIndex: number;
  localTimeSec: number;
  lineIndex: number;
  cached: boolean;
  skippedSegments: number;
  wasPlaying: boolean;
}

export interface PlaybackResumeFailure {
  ok: false;
  reason: 'no_record' | 'no_segments' | 'no_cached_content';
}

export type PlaybackResumeResult = PlaybackResumeTarget | PlaybackResumeFailure;

const VALID_REASONS: PlaybackInterruptionReason[] = [
  'visibility_hidden',
  'pagehide',
  'freeze',
  'call_interrupt',
  'offline',
  'weak_network',
  'manual',
];

const ALLOWED_SPEEDS = [0.8, 1, 1.25, 1.5];

function safeSpeed(value: number | undefined): number {
  return typeof value === 'number' && ALLOWED_SPEEDS.includes(value) ? value : 1;
}

export function playbackProgressKey(lectureId: string): string {
  return accountKey(`${PLAYBACK_PROGRESS_KEY_PREFIX}${String(lectureId ?? '').trim()}`);
}

export function resolveInterruptionReason(
  source: PlaybackEventSource,
  options: { userInitiated?: boolean; ended?: boolean; quizIsolation?: boolean } = {},
): PlaybackInterruptionReason | null {
  switch (source) {
    case 'visibility_hidden':
      return 'visibility_hidden';
    case 'pagehide':
      return 'pagehide';
    case 'freeze':
      return 'freeze';
    case 'offline':
      return 'offline';
    case 'request_timeout':
    case 'network_error':
      return 'weak_network';
    case 'audio_pause_external':
      if (options.userInitiated || options.ended || options.quizIsolation) return null;
      return 'call_interrupt';
    case 'user_pause':
    case 'ended':
    case 'quiz_isolation':
    default:
      return null;
  }
}

export function buildPlaybackProgress(
  input: PlaybackProgressInput,
): PlaybackProgressRecord | null {
  if (!input || typeof input !== 'object') return null;
  const lectureId = String(input.lectureId ?? '').trim();
  if (!lectureId) return null;
  const reason = VALID_REASONS.includes(input.reason) ? input.reason : 'manual';
  const segmentIndex =
    typeof input.segmentIndex === 'number' && Number.isFinite(input.segmentIndex)
      ? Math.max(0, Math.floor(input.segmentIndex))
      : 0;
  const localTimeSec =
    typeof input.localTimeSec === 'number' && Number.isFinite(input.localTimeSec)
      ? Math.max(0, input.localTimeSec)
      : 0;
  const durationSec =
    typeof input.durationSec === 'number' && Number.isFinite(input.durationSec)
      ? Math.max(0, input.durationSec)
      : 0;
  const clampedLocal = durationSec > 0 ? Math.min(localTimeSec, durationSec) : localTimeSec;
  const globalTimeSec =
    typeof input.globalTimeSec === 'number' &&
    Number.isFinite(input.globalTimeSec) &&
    input.globalTimeSec >= 0
      ? input.globalTimeSec
      : clampedLocal;
  const lineIndex =
    typeof input.lineIndex === 'number' && Number.isFinite(input.lineIndex)
      ? Math.max(0, Math.floor(input.lineIndex))
      : 0;
  const savedAt =
    typeof input.savedAt === 'number' && Number.isFinite(input.savedAt) && input.savedAt > 0
      ? Math.floor(input.savedAt)
      : Date.now();
  return {
    version: PLAYBACK_PROGRESS_VERSION,
    key: playbackProgressKey(lectureId),
    lectureId,
    segmentIndex,
    localTimeSec: clampedLocal,
    globalTimeSec,
    lineIndex,
    durationSec,
    wasPlaying: Boolean(input.wasPlaying),
    speed: safeSpeed(input.speed),
    reason,
    savedAt,
  };
}

export function savePlaybackProgress(
  storage: ProgressStorageLike | null | undefined,
  input: PlaybackProgressInput,
): PlaybackProgressRecord | null {
  const record = buildPlaybackProgress(input);
  if (!record || !storage) return null;
  try {
    storage.setItem(record.key, JSON.stringify(record));
    return record;
  } catch {
    return null;
  }
}

function parseProgressRecord(
  value: unknown,
  lectureId: string,
): PlaybackProgressRecord | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<PlaybackProgressRecord>;
  if (raw.version !== PLAYBACK_PROGRESS_VERSION) return null;
  if (typeof raw.lectureId !== 'string' || raw.lectureId.trim() !== lectureId.trim()) return null;
  if (typeof raw.key !== 'string' || raw.key !== playbackProgressKey(lectureId)) return null;
  if (typeof raw.savedAt !== 'number' || !Number.isFinite(raw.savedAt) || raw.savedAt <= 0) {
    return null;
  }
  const { segmentIndex, localTimeSec, globalTimeSec, lineIndex, durationSec } = raw;
  if (
    typeof segmentIndex !== 'number' ||
    typeof localTimeSec !== 'number' ||
    typeof globalTimeSec !== 'number' ||
    typeof lineIndex !== 'number' ||
    typeof durationSec !== 'number' ||
    !Number.isFinite(segmentIndex) ||
    !Number.isFinite(localTimeSec) ||
    !Number.isFinite(globalTimeSec) ||
    !Number.isFinite(lineIndex) ||
    !Number.isFinite(durationSec) ||
    segmentIndex < 0 ||
    localTimeSec < 0 ||
    globalTimeSec < 0 ||
    lineIndex < 0 ||
    durationSec < 0
  ) {
    return null;
  }
  if (!Number.isInteger(segmentIndex) || !Number.isInteger(lineIndex)) return null;
  if (!VALID_REASONS.includes(raw.reason as PlaybackInterruptionReason)) return null;
  if (typeof raw.wasPlaying !== 'boolean') return null;
  if (typeof raw.speed !== 'number' || !ALLOWED_SPEEDS.includes(raw.speed)) return null;
  return {
    version: PLAYBACK_PROGRESS_VERSION,
    key: raw.key,
    lectureId: raw.lectureId,
    segmentIndex,
    localTimeSec,
    globalTimeSec,
    lineIndex,
    durationSec,
    wasPlaying: raw.wasPlaying,
    speed: raw.speed,
    reason: raw.reason as PlaybackInterruptionReason,
    savedAt: raw.savedAt,
  };
}

export function loadPlaybackProgress(
  storage: ProgressStorageLike | null | undefined,
  lectureId: string,
  options: { now?: number; maxAgeMs?: number } = {},
): PlaybackProgressRecord | null {
  const id = String(lectureId ?? '').trim();
  if (!id || !storage) return null;
  try {
    const raw = storage.getItem(playbackProgressKey(id));
    if (!raw) return null;
    const parsed = parseProgressRecord(JSON.parse(raw), id);
    if (!parsed) return null;
    const now =
      typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();
    const maxAgeMs =
      typeof options.maxAgeMs === 'number' && Number.isFinite(options.maxAgeMs) && options.maxAgeMs > 0
        ? options.maxAgeMs
        : PLAYBACK_PROGRESS_MAX_AGE_MS;
    if (now - parsed.savedAt > maxAgeMs) return null;
    if (parsed.savedAt - now > 24 * 60 * 60 * 1000) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clearPlaybackProgress(
  storage: ProgressStorageLike | null | undefined,
  lectureId: string,
): void {
  const id = String(lectureId ?? '').trim();
  if (!id || !storage) return;
  try {
    storage.removeItem(playbackProgressKey(id));
  } catch {
    // 清理失败不影响播放
  }
}

function segmentDuration(segment: PlaybackResumeSegment): number {
  const value = segment?.analysis?.durationSec;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function segmentReady(segment: PlaybackResumeSegment): boolean {
  return segment.status === 'ready' && segmentDuration(segment) > 0;
}

export function resolvePlaybackResume(
  record: PlaybackProgressRecord | null | undefined,
  segments: PlaybackResumeSegment[] | null | undefined,
  options: { online?: boolean; cacheOnly?: boolean } = {},
): PlaybackResumeResult {
  if (!record) return { ok: false, reason: 'no_record' };
  const list = Array.isArray(segments) ? segments : [];
  if (list.length === 0) return { ok: false, reason: 'no_segments' };
  const targetIndex = Math.min(
    list.length - 1,
    Math.max(0, Number.isFinite(record.segmentIndex) ? Math.floor(record.segmentIndex) : 0),
  );
  const target = list[targetIndex];
  const offlineLike = options.online === false || Boolean(options.cacheOnly);
  const targetLine = (index: number): number => {
    const line = list[index]?.lineIndex;
    return typeof line === 'number' && Number.isFinite(line) && line >= 0 ? Math.floor(line) : 0;
  };
  if (target && segmentReady(target)) {
    const duration = segmentDuration(target);
    const local = Math.min(Math.max(0, record.localTimeSec || 0), duration);
    return {
      ok: true,
      mode: 'exact_cached',
      segmentIndex: targetIndex,
      localTimeSec: local,
      lineIndex: targetLine(targetIndex),
      cached: true,
      skippedSegments: 0,
      wasPlaying: Boolean(record.wasPlaying),
    };
  }
  for (let i = targetIndex + 1; i < list.length; i += 1) {
    const candidate = list[i];
    if (!segmentReady(candidate)) continue;
    return {
      ok: true,
      mode: 'next_cached',
      segmentIndex: i,
      localTimeSec: 0,
      lineIndex: targetLine(i),
      cached: true,
      skippedSegments: i - targetIndex,
      wasPlaying: Boolean(record.wasPlaying),
    };
  }
  if (offlineLike) return { ok: false, reason: 'no_cached_content' };
  const duration = target ? segmentDuration(target) : 0;
  const local =
    duration > 0
      ? Math.min(Math.max(0, record.localTimeSec || 0), duration)
      : Math.max(0, record.localTimeSec || 0);
  return {
    ok: true,
    mode: 'needs_synthesis',
    segmentIndex: targetIndex,
    localTimeSec: local,
    lineIndex: targetLine(targetIndex),
    cached: false,
    skippedSegments: 0,
    wasPlaying: Boolean(record.wasPlaying),
  };
}

function formatSeconds(value: number): string {
  const safe = Math.max(0, Number.isFinite(value) ? value : 0);
  const minutes = Math.floor(safe / 60);
  const seconds = Math.floor(safe % 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function formatPlaybackResumeNotice(target: PlaybackResumeTarget): string {
  const base = `已恢复上次进度：第 ${target.segmentIndex + 1} 段 ${formatSeconds(target.localTimeSec)}`;
  if (target.mode === 'next_cached') {
    return `${base}；已跳过 ${target.skippedSegments} 个未缓存分片，从本机缓存续播，不重复请求`;
  }
  if (target.mode === 'needs_synthesis') {
    return `${base}；该分片尚未缓存，点击播放后才会联网补全一次`;
  }
  return `${base}（本机缓存续播，不重复请求）`;
}
