import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { decodeAudioBytes, formatAudioTime } from '../lib/audioTrack';
import {
  FollowCallbackGuard,
  buildLectureAudioTimeline,
  resolveLineJumpTarget,
  resolveStopPoint,
} from '../lib/lectureFollow';
import {
  recordInterjectAnchor,
  resolveInterjectResume,
  type InterjectAnchor,
  type InterjectRestoreResult,
} from '../lib/lectureInterject';
import {
  AUDIO_OPENING_DISCLOSURE_TEXT,
  AUDIO_PLAYBACK_SPEEDS,
  AUDIO_SUBTITLE_DISCLOSURE,
  AUDIO_SYNTHESIS_DISCLOSURE,
  LectureAudioQueue,
  OFFLINE_CACHE_MISS_CODE,
  audioStatusLabel,
  buildAudioSegments,
  buildLectureAudioDownload,
  type LectureAudioQueueState,
  type LectureAudioSegmentRuntime,
} from '../lib/lectureAudio';
import { effectiveLineReadText } from '../lib/lectureScript';
import {
  clearPlaybackProgress,
  formatPlaybackResumeNotice,
  loadPlaybackProgress,
  resolveInterruptionReason,
  resolvePlaybackResume,
  savePlaybackProgress,
  type PlaybackEventSource,
  type PlaybackInterruptionReason,
  type PlaybackProgressRecord,
} from '../lib/playbackResume';
import { isQuizIsolationActive, QUIZ_ISOLATION_EVENT } from '../lib/quizIsolation';
import type { LectureArtifact } from '../lib/types';
import { AudioWaveform } from './AudioWaveform';
import { IconDownload, IconPlay, IconRefresh, IconStop } from './Icons';

export interface LectureJumpRequest {
  lineIndex: number;
  token: number;
}

export interface LecturePlaybackSyncState {
  lineIndex: number | null;
  playing: boolean;
  queuedPlay: boolean;
}

export interface LectureResumeRequest {
  token: number;
  anchor: InterjectAnchor;
  play: boolean;
}

export interface LectureResumeResult extends InterjectRestoreResult {
  token: number;
}

function monotonicNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function progressStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  } catch {
    // 隐私模式或配额异常时静默降级，不影响播放
  }
  return null;
}

const SPEED_LABELS: Record<number, string> = {
  0.8: '0.8×',
  1: '1×',
  1.25: '1.25×',
  1.5: '1.5×',
};

export function LectureAudioPlayer({
  lecture,
  audioAvailable,
  onRefreshAudio,
  onLocalFallbackSpeak,
  localFallbackSpeaking = false,
  jumpRequest = null,
  onSyncStateChange,
  followPaused = false,
  currentLineNumber,
  totalLines,
  onReturnToCurrentLine,
  onOpenOriginalLine,
  onInterject,
  interjecting = false,
  resumeRequest = null,
  onResumeRestored,
}: {
  lecture: LectureArtifact;
  audioAvailable: boolean;
  onRefreshAudio?: () => void | Promise<void>;
  onLocalFallbackSpeak?: () => void;
  localFallbackSpeaking?: boolean;
  jumpRequest?: LectureJumpRequest | null;
  onSyncStateChange?: (sync: LecturePlaybackSyncState) => void;
  followPaused?: boolean;
  currentLineNumber?: number;
  totalLines?: number;
  onReturnToCurrentLine?: () => void;
  onOpenOriginalLine?: (lineIndex: number) => void;
  onInterject?: (anchor: InterjectAnchor) => void;
  interjecting?: boolean;
  resumeRequest?: LectureResumeRequest | null;
  onResumeRestored?: (result: LectureResumeResult) => void;
}) {
  const audioAvailableRef = useRef(audioAvailable);
  audioAvailableRef.current = audioAvailable;
  const lectureRef = useRef(lecture);
  lectureRef.current = lecture;
  const scriptSignature = useMemo(
    () =>
      lecture.lines
        .map((line) => {
          const text = effectiveLineReadText(line, {
            terms: lecture.terms,
            termReadings: lecture.termReadings,
          });
          return `${line.speaker}|${text}`;
        })
        .join('\n'),
    [lecture],
  );
  const derivedSegments = useMemo(
    () => buildAudioSegments(lectureRef.current),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [lecture.id, scriptSignature],
  );

  const queueRef = useRef<LectureAudioQueue | null>(null);
  const [queueState, setQueueState] = useState<LectureAudioQueueState | null>(null);
  const segments = queueState?.segments ?? derivedSegments;
  const segmentsRef = useRef<LectureAudioSegmentRuntime[]>(segments);
  segmentsRef.current = segments;

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const blobUrlRef = useRef<string | null>(null);
  const loadedIndexRef = useRef<number | null>(null);

  const [activeIndex, setActiveIndex] = useState(0);
  const activeIndexRef = useRef(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const isPlayingRef = useRef(false);
  const [wantPlay, setWantPlay] = useState(false);
  const wantPlayRef = useRef(false);
  const [waitingNext, setWaitingNext] = useState(false);
  const waitingRef = useRef(false);
  const [currentTime, setCurrentTime] = useState(0);
  const currentTimeRef = useRef(0);
  const [durationSec, setDurationSec] = useState(0);
  const durationRef = useRef(0);
  const [speed, setSpeed] = useState<number>(1);
  const speedRef = useRef(1);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const callbackGuardRef = useRef(new FollowCallbackGuard());
  const pendingJumpRef = useRef<number | null>(null);
  const restoreRequestRef = useRef(0);
  const interjectingRef = useRef(interjecting);
  interjectingRef.current = interjecting;
  const resumeRequestRef = useRef<LectureResumeRequest | null>(resumeRequest);
  resumeRequestRef.current = resumeRequest;
  const [online, setOnline] = useState(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine !== false,
  );
  const onlineRef = useRef(online);
  const [cacheOnlyMode, setCacheOnlyMode] = useState(false);
  const cacheOnlyModeRef = useRef(false);
  const [restoringCache, setRestoringCache] = useState(true);
  const restoringCacheRef = useRef(true);
  const [restoreNotice, setRestoreNotice] = useState<string | null>(null);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const interjectLockRef = useRef(false);
  const wasInterjectingRef = useRef(interjecting);
  // R7-5 播放恢复：进度持久化、锁屏/来电式打断/弱网恢复与缓存续播
  const [resumeNotice, setResumeNotice] = useState<string | null>(null);
  const [resumedFlag, setResumedFlag] = useState(false);
  const [interruptedReason, setInterruptedReason] = useState<PlaybackInterruptionReason | null>(null);
  const pendingResumeRef = useRef<PlaybackProgressRecord | null>(null);
  const resumeAppliedRef = useRef<string | null>(null);
  const interruptedRef = useRef<{ record: PlaybackProgressRecord; reason: PlaybackInterruptionReason } | null>(null);
  const userPauseRef = useRef(false);
  const internalLoadRef = useRef(false);
  const internalLoadSeqRef = useRef(0);
  const autoResumeBusyRef = useRef(false);
  const lastProgressSaveAtRef = useRef(0);
  const lastQueueErrorKeyRef = useRef<string | null>(null);
  const persistProgressRef = useRef<
    (
      reason: PlaybackInterruptionReason,
      overrides?: { wasPlaying?: boolean; localTimeSec?: number; segmentIndex?: number },
    ) => PlaybackProgressRecord | null
  >(() => null);
  const tryAutoResumeRef = useRef<() => void>(() => {});

  const setOnlineBoth = useCallback((value: boolean) => {
    onlineRef.current = value;
    setOnline(value);
  }, []);
  const setCacheOnlyBoth = useCallback((value: boolean) => {
    cacheOnlyModeRef.current = value;
    setCacheOnlyMode(value);
  }, []);
  const setRestoringBoth = useCallback((value: boolean) => {
    restoringCacheRef.current = value;
    setRestoringCache(value);
  }, []);
  const setActiveIndexBoth = useCallback((index: number) => {
    activeIndexRef.current = index;
    setActiveIndex(index);
  }, []);
  const setTimeBoth = useCallback((time: number) => {
    currentTimeRef.current = time;
    setCurrentTime(time);
  }, []);
  const setDurationBoth = useCallback((value: number) => {
    durationRef.current = value;
    setDurationSec(value);
  }, []);
  const setPlayingBoth = useCallback((value: boolean) => {
    isPlayingRef.current = value;
    setIsPlaying(value);
  }, []);
  const setWantPlayBoth = useCallback((value: boolean) => {
    wantPlayRef.current = value;
    setWantPlay(value);
  }, []);
  const setWaitingBoth = useCallback((value: boolean) => {
    waitingRef.current = value;
    setWaitingNext(value);
  }, []);

  const revokeBlobUrl = useCallback(() => {
    if (blobUrlRef.current) {
      try {
        URL.revokeObjectURL(blobUrlRef.current);
      } catch {
        // 忽略撤销失败
      }
      blobUrlRef.current = null;
    }
  }, []);

  const persistProgress = useCallback(
    (
      reason: PlaybackInterruptionReason,
      overrides?: { wasPlaying?: boolean; localTimeSec?: number; segmentIndex?: number },
    ): PlaybackProgressRecord | null => {
      const list = segmentsRef.current;
      const lectureId = lectureRef.current?.id;
      if (!lectureId || list.length === 0) return null;
      const index = Math.min(
        Math.max(0, overrides?.segmentIndex ?? activeIndexRef.current),
        Math.max(0, list.length - 1),
      );
      const segment = list[index];
      const audio = audioRef.current;
      const rawLocal =
        overrides?.localTimeSec !== undefined
          ? overrides.localTimeSec
          : audio && loadedIndexRef.current === index && Number.isFinite(audio.currentTime)
            ? audio.currentTime
            : currentTimeRef.current;
      const localRaw = Math.max(0, Number.isFinite(rawLocal) ? rawLocal : 0);
      const wasPlaying = overrides?.wasPlaying ?? (isPlayingRef.current || wantPlayRef.current);
      if (!wasPlaying && localRaw < 0.05 && currentTimeRef.current < 0.05 && reason === 'manual') {
        return null;
      }
      const timeline = buildLectureAudioTimeline(list);
      const stop = resolveStopPoint(timeline, index, localRaw);
      const lineIndex = stop?.lineIndex ?? (segment?.lineIndex ?? 0);
      return savePlaybackProgress(progressStorage(), {
        lectureId,
        segmentIndex: stop?.segmentIndex ?? index,
        localTimeSec: stop?.localTimeSec ?? localRaw,
        globalTimeSec: stop?.globalTimeSec ?? localRaw,
        lineIndex: lineIndex >= 0 ? lineIndex : 0,
        durationSec: segment?.analysis?.durationSec ?? 0,
        wasPlaying,
        speed: speedRef.current,
        reason,
      });
    },
    [],
  );
  persistProgressRef.current = persistProgress;

  // 讲稿替换后默认收起详情，只常驻必要播放控件与合成标识
  useEffect(() => {
    setDetailsExpanded(false);
  }, [lecture.id, scriptSignature]);

  // 插话按下即锁定，直到父组件回正篇结束插话态后才解除，防止松开 repeat click 重复建支线
  useEffect(() => {
    if (interjecting) {
      interjectLockRef.current = true;
      wasInterjectingRef.current = true;
      return;
    }
    if (wasInterjectingRef.current) {
      interjectLockRef.current = false;
      wasInterjectingRef.current = false;
    }
  }, [interjecting]);

  // 构建分片队列（讲稿 id 或逐句读法变化时重建，保留原讲稿数据）
  useEffect(() => {
    const queue = new LectureAudioQueue(lectureRef.current);
    queueRef.current = queue;
    setQueueState(queue.getState());
    const unsubscribe = queue.subscribe((snapshot) => setQueueState(snapshot));
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      audio.removeAttribute('src');
      try {
        audio.load();
      } catch {
        // 忽略清理失败
      }
    }
    loadedIndexRef.current = null;
    pendingJumpRef.current = null;
    callbackGuardRef.current.invalidate();
    revokeBlobUrl();
    setActiveIndexBoth(0);
    setTimeBoth(0);
    setDurationBoth(0);
    setPlayingBoth(false);
    setWantPlayBoth(false);
    setWaitingBoth(false);
    setPlaybackError(null);
    setDownloadError(null);
    setCacheOnlyBoth(false);
    setRestoreNotice(null);
    setRestoringBoth(true);
    setResumeNotice(null);
    setResumedFlag(false);
    setInterruptedReason(null);
    pendingResumeRef.current = null;
    resumeAppliedRef.current = null;
    interruptedRef.current = null;
    autoResumeBusyRef.current = false;
    lastProgressSaveAtRef.current = 0;
    lastQueueErrorKeyRef.current = null;
    // 重开/挂载：只读本机缓存恢复已缓存分片，不发起网络合成
    const restoreToken = ++restoreRequestRef.current;
    void queue
      .restoreFromCache()
      .then((result) => {
        if (restoreRequestRef.current !== restoreToken || queueRef.current !== queue) return;
        setRestoringBoth(false);
        // R7-5：读取本讲稿上次保存的播放进度，等待缓存恢复完成后只在本地续播
        pendingResumeRef.current = loadPlaybackProgress(progressStorage(), lectureRef.current.id);
        if (result.restored > 0 && queue.getState().phase !== 'synthesizing') {
          setCacheOnlyBoth(true);
        }
        if (result.invalid > 0) {
          setRestoreNotice(
            `检测到 ${result.invalid} 个损坏的本机缓存分片，已清除并忽略；可联网补全缺失分片。`,
          );
        } else if (
          result.restored > 0 &&
          result.missing > 0 &&
          queue.getState().segments[0]?.kind === 'opening' &&
          queue.getState().segments[0]?.status !== 'ready'
        ) {
          setRestoreNotice(
            '本机旧缓存缺少开场合成声明；仅缓存重播不会跳过开场，联网后可补全开场声明。',
          );
        }
      })
      .catch(() => {
        if (restoreRequestRef.current !== restoreToken || queueRef.current !== queue) return;
        setRestoringBoth(false);
        setRestoreNotice('读取本机缓存失败，已忽略；可联网后重新合成缺失分片。');
      });
    return () => {
      restoreRequestRef.current += 1;
      unsubscribe();
      queue.dispose();
      if (queueRef.current === queue) queueRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lecture.id, scriptSignature, revokeBlobUrl]);

  // 在线/离线：断网时中止在途网络合成，只保留并重播已缓存/已就绪分片，绝不继续触网
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const updateOnline = () => {
      const nextOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
      const wasOnline = onlineRef.current;
      setOnlineBoth(nextOnline);
      if (!nextOnline && wasOnline) {
        // R7-5 弱网/断网：先保存当前进度与续播意图，再中止在途网络合成，已缓存分片保留
        const record = persistProgressRef.current('offline', {
          wasPlaying: isPlayingRef.current || wantPlayRef.current,
        });
        if (record && record.wasPlaying) {
          interruptedRef.current = { record, reason: 'offline' };
          setInterruptedReason('offline');
        }
        callbackGuardRef.current.invalidate();
        const queue = queueRef.current;
        const phase = queue?.getState().phase;
        if (queue && (phase === 'synthesizing' || phase === 'restoring')) {
          queue.cancel();
        }
        setWaitingBoth(false);
      } else if (nextOnline && !wasOnline) {
        // 恢复联网：只从本机缓存续播已保存进度，不重复发起已缓存分片请求
        tryAutoResumeRef.current();
      }
    };
    window.addEventListener('online', updateOnline);
    window.addEventListener('offline', updateOnline);
    updateOnline();
    return () => {
      window.removeEventListener('online', updateOnline);
      window.removeEventListener('offline', updateOnline);
    };
  }, [setOnlineBoth, setWaitingBoth]);

  useEffect(() => {
    return () => {
      persistProgressRef.current('manual', {
        wasPlaying: isPlayingRef.current || wantPlayRef.current,
      });
      callbackGuardRef.current.invalidate();
      audioRef.current?.pause();
      revokeBlobUrl();
    };
  }, [revokeBlobUrl]);

  const playSegmentAt = useCallback(
    async (index: number, autoplay: boolean = true, startTimeSec: number = 0): Promise<boolean> => {
      if (isQuizIsolationActive()) return false;
      const segment = segmentsRef.current[index];
      const audio = audioRef.current;
      if (!audio || !segment || segment.status !== 'ready') return false;
      if (!segment.bytes || !segment.analysis || !segment.contentType) return false;
      const guard = callbackGuardRef.current;
      const token = guard.begin();
      revokeBlobUrl();
      const url = URL.createObjectURL(new Blob([segment.bytes], { type: segment.contentType }));
      blobUrlRef.current = url;
      loadedIndexRef.current = index;
      const duration = segment.analysis.durationSec;
      const startSec = Number.isFinite(startTimeSec)
        ? Math.min(Math.max(0, startTimeSec), duration)
        : 0;
      setActiveIndexBoth(index);
      setTimeBoth(startSec);
      setDurationBoth(duration);
      setPlaybackError(null);
      // 切换音源/load 期间浏览器可能派发 pause，标记为内部装载，避免误判为来电式外部打断
      const loadSeq = ++internalLoadSeqRef.current;
      internalLoadRef.current = true;
      if (typeof window !== 'undefined') {
        window.setTimeout(() => {
          if (internalLoadSeqRef.current === loadSeq) internalLoadRef.current = false;
        }, 120);
      }
      audio.src = url;
      audio.playbackRate = speedRef.current;
      const applyStart = () => {
        try {
          audio.currentTime = startSec;
        } catch {
          // 某些环境 load 后立即设置 currentTime 可能抛错，忽略
        }
      };
      try {
        audio.load();
        applyStart();
      } catch {
        // 某些环境 load 后立即设置 currentTime 可能抛错，忽略
      }
      if (audio.readyState < 1) {
        const onLoadedMetadata = () => {
          if (!guard.isCurrent(token) || loadedIndexRef.current !== index || blobUrlRef.current !== url) {
            return;
          }
          applyStart();
        };
        audio.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });
      }
      if (!autoplay) {
        setPlayingBoth(false);
        return true;
      }
      try {
        await audio.play();
        if (!guard.isCurrent(token) || isQuizIsolationActive()) {
          if (blobUrlRef.current === url && loadedIndexRef.current === index) {
            try {
              audio.pause();
            } catch {
              // 忽略迟到暂停异常
            }
          }
          return false;
        }
        setTimeBoth(
          Number.isFinite(audio.currentTime) && audio.currentTime > 0 ? audio.currentTime : startSec,
        );
        setPlayingBoth(true);
        return true;
      } catch (error) {
        if (!guard.isCurrent(token) || isQuizIsolationActive()) return false;
        setPlayingBoth(false);
        const name = (error as { name?: string } | null)?.name;
        if (name === 'NotAllowedError') {
          setPlaybackError('浏览器限制自动播放，请点击“播放”继续');
        } else {
          setPlaybackError('音频无法播放，请重试本片');
        }
        return false;
      }
    },
    [revokeBlobUrl, setActiveIndexBoth, setDurationBoth, setPlayingBoth, setTimeBoth],
  );

  // 点句跳秒：按真实时间轴找到该句第一片，跳到局部 0 秒；未就绪时在线等待或离线明确拒绝
  const jumpToLine = useCallback(
    (lineIndex: number): boolean => {
      if (isQuizIsolationActive()) return false;
      const list = segmentsRef.current;
      const timeline = buildLectureAudioTimeline(list);
      const target = resolveLineJumpTarget(timeline, lineIndex);
      if (!target) return false;
      const targetIdx = target.segmentIndex;
      const segment = list[targetIdx];
      if (!segment) return false;
      callbackGuardRef.current.invalidate();
      setPlaybackError(null);
      const wasFollowing = isPlayingRef.current || wantPlayRef.current;
      const cacheOnly =
        !onlineRef.current || cacheOnlyModeRef.current || !audioAvailableRef.current;
      if (segment.status === 'ready' && segment.bytes && segment.analysis && segment.contentType) {
        pendingJumpRef.current = null;
        setActiveIndexBoth(targetIdx);
        setTimeBoth(0);
        setDurationBoth(segment.analysis.durationSec);
        if (wasFollowing) setWantPlayBoth(true);
        void playSegmentAt(targetIdx, wasFollowing);
        return true;
      }
      if (cacheOnly) {
        pendingJumpRef.current = null;
        setPlaybackError(
          segment.errorCode === OFFLINE_CACHE_MISS_CODE || !onlineRef.current
            ? '该句尚未缓存，断网或仅缓存模式只重播已缓存分片'
            : '该句音轨尚未就绪，仅缓存模式暂不能跳转；可联网补全缺失分片',
        );
        return false;
      }
      pendingJumpRef.current = lineIndex;
      audioRef.current?.pause();
      setPlayingBoth(false);
      setActiveIndexBoth(targetIdx);
      setTimeBoth(0);
      setDurationBoth(0);
      const queue = queueRef.current;
      const state = queue?.getState();
      if (queue && state) {
        if (state.phase === 'idle' || state.phase === 'canceled' || state.phase === 'error') {
          void queue.start();
        }
      }
      return true;
    },
    [playSegmentAt, setActiveIndexBoth, setDurationBoth, setPlayingBoth, setTimeBoth, setWantPlayBoth],
  );

  useEffect(() => {
    if (!jumpRequest || interjectingRef.current) return;
    jumpToLine(jumpRequest.lineIndex);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpRequest?.token]);

  // 插话按下：同步暂停并记录片段/局部秒数/全局秒数与响应耗时，整段在 100ms 预算内
  const handleInterject = useCallback(() => {
    if (
      !onInterject ||
      isQuizIsolationActive() ||
      interjectLockRef.current ||
      interjectingRef.current
    ) {
      return;
    }
    interjectLockRef.current = true;
    const pressedAtMs = monotonicNowMs();
    const wasPlaying = isPlayingRef.current || wantPlayRef.current;
    callbackGuardRef.current.invalidate();
    const audio = audioRef.current;
    try {
      audio?.pause();
    } catch {
      // 忽略暂停异常
    }
    pendingJumpRef.current = null;
    setPlayingBoth(false);
    setWantPlayBoth(false);
    setWaitingBoth(false);

    const index = activeIndexRef.current;
    const list = segmentsRef.current;
    const segment = list[index];
    const timeline = buildLectureAudioTimeline(list);
    const rawLocal = audio && loadedIndexRef.current === index && Number.isFinite(audio.currentTime)
      ? audio.currentTime
      : currentTimeRef.current;
    const stop = resolveStopPoint(timeline, index, rawLocal);
    const localTimeSec = stop?.localTimeSec ?? Math.max(0, Number.isFinite(rawLocal) ? rawLocal : 0);
    const globalTimeSec = stop?.globalTimeSec ?? localTimeSec;
    const rawLineIndex = stop?.lineIndex ?? segment?.lineIndex ?? 0;
    const lines = lectureRef.current.lines;
    const lineIndex = rawLineIndex >= 0 && rawLineIndex < lines.length ? rawLineIndex : 0;
    const segmentText = lines[lineIndex]?.text ?? segment?.text ?? '';
    const pausedAtMs = monotonicNowMs();
    const anchor = recordInterjectAnchor({
      lectureId: lectureRef.current.id,
      segmentIndex: stop?.segmentIndex ?? index,
      lineIndex,
      localTimeSec,
      globalTimeSec,
      segmentText,
      wasPlaying,
      pressedAtMs,
      pausedAtMs,
    });
    setTimeBoth(localTimeSec);
    if (stop) setActiveIndexBoth(stop.segmentIndex);
    if (segment?.analysis) setDurationBoth(segment.analysis.durationSec);
    onInterject(anchor);
  }, [
    onInterject,
    setActiveIndexBoth,
    setDurationBoth,
    setPlayingBoth,
    setTimeBoth,
    setWaitingBoth,
    setWantPlayBoth,
  ]);

  // 指针按下即锁定（计时从按下开始）；指针点击后的 click 不重复处理，键盘/读屏激活走 detail=0
  const handleInterjectPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.button > 0) return;
      handleInterject();
    },
    [handleInterject],
  );

  const handleInterjectClick = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      if (event.detail !== 0) return;
      handleInterject();
    },
    [handleInterject],
  );

  const handleInterjectPointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      // 触摸取消（系统手势打断）后不再有 click；按下时已同步完成暂停与快照锁定，不回滚也不重复触发
      try {
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // 忽略释放异常
      }
    },
    [],
  );

  const suppressInterjectContextMenu = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
  }, []);

  // 插话期间正篇保持暂停，播放协调不得自行重启
  useEffect(() => {
    if (!interjecting) return;
    callbackGuardRef.current.invalidate();
    setPlayingBoth(false);
    setWantPlayBoth(false);
    setWaitingBoth(false);
    try {
      audioRef.current?.pause();
    } catch {
      // 忽略暂停异常
    }
  }, [interjecting, setPlayingBoth, setWaitingBoth, setWantPlayBoth]);

  // 回正篇：按锚点解析原分片与秒数，恢复误差超过 1 秒时按真实时间轴重定位；用 token 忽略迟到恢复
  useEffect(() => {
    if (!resumeRequest) return;
    const request = resumeRequest;
    const finish = (result: Omit<LectureResumeResult, 'token'>) => {
      if (resumeRequestRef.current?.token !== request.token) return;
      onResumeRestored?.({ ...result, token: request.token });
    };
    const run = async () => {
      const target = resolveInterjectResume(request.anchor, segmentsRef.current);
      if (!target) {
        finish({
          audioRestored: false,
          segmentIndex: request.anchor.segmentIndex,
          localTimeSec: request.anchor.localTimeSec,
          globalTimeSec: request.anchor.globalTimeSec,
          errorSec: 0,
          withinTolerance: false,
          played: false,
        });
        return;
      }
      setActiveIndexBoth(target.segmentIndex);
      setTimeBoth(target.localTimeSec);
      const segment = segmentsRef.current[target.segmentIndex];
      setDurationBoth(segment?.analysis?.durationSec ?? 0);
      const canRestoreAudio = Boolean(
        segment &&
          segment.status === 'ready' &&
          segment.bytes &&
          segment.analysis &&
          segment.contentType,
      );
      if (!canRestoreAudio || isQuizIsolationActive()) {
        setPlayingBoth(false);
        setWantPlayBoth(false);
        finish({
          audioRestored: false,
          segmentIndex: target.segmentIndex,
          localTimeSec: target.localTimeSec,
          globalTimeSec: target.globalTimeSec,
          errorSec: target.errorSec,
          withinTolerance: target.withinTolerance,
          played: false,
        });
        return;
      }
      pendingJumpRef.current = null;
      setWantPlayBoth(request.play);
      const ok = await playSegmentAt(target.segmentIndex, request.play, target.localTimeSec);
      if (resumeRequestRef.current?.token !== request.token) return;
      if (!request.play) setPlayingBoth(false);
      finish({
        audioRestored: true,
        segmentIndex: target.segmentIndex,
        localTimeSec: target.localTimeSec,
        globalTimeSec: target.globalTimeSec,
        errorSec: target.errorSec,
        withinTolerance: target.withinTolerance,
        played: request.play && ok,
      });
    };
    void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resumeRequest?.token]);

  const handlePlayPause = useCallback(() => {
    if (isQuizIsolationActive() || interjectingRef.current) return;
    const guard = callbackGuardRef.current;
    if (isPlayingRef.current) {
      guard.invalidate();
      persistProgressRef.current('manual', { wasPlaying: false });
      interruptedRef.current = null;
      setInterruptedReason(null);
      userPauseRef.current = true;
      audioRef.current?.pause();
      if (typeof window !== 'undefined') {
        window.setTimeout(() => {
          userPauseRef.current = false;
        }, 120);
      }
      setPlayingBoth(false);
      setWantPlayBoth(false);
      return;
    }
    const queue = queueRef.current;
    const state = queue?.getState();
    if (!queue || !state || state.segments.length === 0) return;
    if (restoringCacheRef.current || state.phase === 'restoring') return;
    interruptedRef.current = null;
    setInterruptedReason(null);
    setPlaybackError(null);
    const cacheOnly =
      !onlineRef.current || cacheOnlyModeRef.current || !audioAvailableRef.current;
    if (state.phase === 'error' && !cacheOnly) {
      const errorIndex =
        state.error?.segmentIndex ??
        state.segments.findIndex((segment) => segment.status === 'error');
      if (errorIndex >= 0) {
        setWantPlayBoth(true);
        void queue.retry(errorIndex);
      }
    }
    if (state.phase === 'canceled') {
      void queue.start({ cacheOnly });
    } else if (state.phase === 'idle') {
      void queue.start({ cacheOnly });
    }
    const audio = audioRef.current;
    const active = segmentsRef.current[activeIndexRef.current];
    const canResumeLoaded =
      Boolean(audio && active && active.status === 'ready' && loadedIndexRef.current === activeIndexRef.current) &&
      Boolean(blobUrlRef.current) &&
      Boolean(audio?.src);
    setWantPlayBoth(true);
    if (canResumeLoaded && audio) {
      try {
        if (audio.ended) {
          audio.currentTime = 0;
          setTimeBoth(0);
        }
        audio.playbackRate = speedRef.current;
        const token = guard.begin();
        void audio
          .play()
          .then(() => {
            if (!guard.isCurrent(token) || isQuizIsolationActive()) return;
            setPlayingBoth(true);
          })
          .catch(() => {
            if (!guard.isCurrent(token) || isQuizIsolationActive()) return;
            setPlayingBoth(false);
            setPlaybackError('浏览器限制自动播放，请点击“播放”继续');
          });
      } catch {
        setPlayingBoth(false);
      }
      return;
    }
  }, [setPlayingBoth, setTimeBoth, setWantPlayBoth]);

  const handleCancel = useCallback(() => {
    if (interjectingRef.current) return;
    callbackGuardRef.current.invalidate();
    pendingJumpRef.current = null;
    setWantPlayBoth(false);
    setWaitingBoth(false);
    setPlayingBoth(false);
    audioRef.current?.pause();
    queueRef.current?.cancel();
    setPlaybackError(null);
  }, [setPlayingBoth, setWaitingBoth, setWantPlayBoth]);

  const handleRetry = useCallback((index: number) => {
    if (isQuizIsolationActive()) return;
    setPlaybackError(null);
    const cacheOnly = !onlineRef.current || !audioAvailableRef.current;
    if (!cacheOnly) setCacheOnlyBoth(false);
    void queueRef.current?.retry(index, { cacheOnly });
  }, [setCacheOnlyBoth]);

  const handleCompleteMissing = useCallback(() => {
    if (isQuizIsolationActive()) return;
    if (!onlineRef.current || !audioAvailableRef.current) return;
    setCacheOnlyBoth(false);
    setPlaybackError(null);
    setRestoreNotice(null);
    const queue = queueRef.current;
    const state = queue?.getState();
    if (queue && state && state.segments.length > 0 && state.phase !== 'complete') {
      void queue.start();
    }
  }, [setCacheOnlyBoth]);

  // R7-5 挂载恢复：缓存恢复后按保存进度预载到上次位置（不自动播放、不发起网络请求）
  useEffect(() => {
    if (restoringCache) return;
    if (interjectingRef.current || isQuizIsolationActive()) return;
    const record = pendingResumeRef.current;
    if (!record) return;
    const appliedKey = `${lecture.id}:${record.savedAt}:${record.segmentIndex}:${record.localTimeSec}`;
    if (resumeAppliedRef.current === appliedKey) return;
    const state = queueState ?? queueRef.current?.getState();
    if (!state || state.segments.length === 0) return;
    resumeAppliedRef.current = appliedKey;
    pendingResumeRef.current = null;
    const target = resolvePlaybackResume(record, state.segments, {
      online: onlineRef.current,
      cacheOnly: true,
    });
    if (!target.ok || target.mode === 'needs_synthesis') {
      if (record.wasPlaying || record.localTimeSec > 0) {
        setInterruptedReason(record.reason);
      }
      return;
    }
    const opening = state.segments[0];
    if (
      target.mode === 'next_cached' &&
      opening &&
      (opening.kind === 'opening' || opening.lineIndex < 0) &&
      opening.status !== 'ready'
    ) {
      setInterruptedReason(record.reason);
      return;
    }
    setActiveIndexBoth(target.segmentIndex);
    setTimeBoth(target.localTimeSec);
    setDurationBoth(state.segments[target.segmentIndex]?.analysis?.durationSec ?? 0);
    setResumeNotice(formatPlaybackResumeNotice(target));
    setResumedFlag(true);
    setInterruptedReason(null);
    if (record.speed && record.speed !== speedRef.current) {
      speedRef.current = record.speed;
      setSpeed(record.speed);
    }
    void playSegmentAt(target.segmentIndex, false, target.localTimeSec);
  }, [restoringCache, queueState, lecture.id, playSegmentAt, setActiveIndexBoth, setDurationBoth, setTimeBoth]);

  // R7-5 自动续播：只从本机缓存续播已保存进度，单次调度，避免重复请求
  const tryAutoResume = useCallback(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (isQuizIsolationActive() || interjectingRef.current) return;
    if (restoringCacheRef.current || autoResumeBusyRef.current) return;
    const pending = interruptedRef.current;
    if (!pending) return;
    if (isPlayingRef.current) {
      interruptedRef.current = null;
      setInterruptedReason(null);
      return;
    }
    if (wantPlayRef.current) {
      const audio = audioRef.current;
      if (audio && !audio.paused && !audio.ended) {
        interruptedRef.current = null;
        setInterruptedReason(null);
        return;
      }
      // wantPlay 残留但音频实际已停（外部打断恰逢切片/装载）：清掉意图后按缓存续播
      setWantPlayBoth(false);
    }
    const state = queueRef.current?.getState();
    if (!state || state.segments.length === 0) return;
    const target = resolvePlaybackResume(pending.record, state.segments, {
      online: onlineRef.current,
      cacheOnly: true,
    });
    if (!target.ok || target.mode === 'needs_synthesis') {
      setInterruptedReason(pending.reason);
      return;
    }
    const opening = state.segments[0];
    if (
      target.mode === 'next_cached' &&
      opening &&
      (opening.kind === 'opening' || opening.lineIndex < 0) &&
      opening.status !== 'ready'
    ) {
      return;
    }
    autoResumeBusyRef.current = true;
    interruptedRef.current = null;
    setInterruptedReason(null);
    setActiveIndexBoth(target.segmentIndex);
    setTimeBoth(target.localTimeSec);
    setDurationBoth(state.segments[target.segmentIndex]?.analysis?.durationSec ?? 0);
    setResumeNotice(formatPlaybackResumeNotice(target));
    setResumedFlag(true);
    setWantPlayBoth(true);
    void playSegmentAt(target.segmentIndex, true, target.localTimeSec).finally(() => {
      autoResumeBusyRef.current = false;
    });
  }, [playSegmentAt, setActiveIndexBoth, setDurationBoth, setTimeBoth, setWantPlayBoth]);
  tryAutoResumeRef.current = tryAutoResume;

  // R7-5 锁屏/切后台/来电式打断：保存进度；恢复可见时优先续播本机已缓存内容
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return undefined;
    const saveAndMark = (source: PlaybackEventSource) => {
      const reason = resolveInterruptionReason(source, {
        quizIsolation: isQuizIsolationActive(),
        userInitiated: source === 'audio_pause_external' && userPauseRef.current,
      });
      if (!reason) return null;
      const record = persistProgressRef.current(reason, {
        wasPlaying:
          isPlayingRef.current ||
          wantPlayRef.current ||
          interruptedRef.current?.record.wasPlaying === true,
      });
      if (record && record.wasPlaying) {
        interruptedRef.current = { record, reason };
        setInterruptedReason(reason);
      }
      return record;
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        saveAndMark('visibility_hidden');
      } else {
        tryAutoResumeRef.current();
      }
    };
    const onPageHide = () => {
      saveAndMark('pagehide');
    };
    const onPageShow = () => {
      tryAutoResumeRef.current();
    };
    const onFreeze = () => {
      saveAndMark('freeze');
    };
    const onBeforeUnload = () => {
      saveAndMark('pagehide');
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('freeze', onFreeze);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('freeze', onFreeze);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, []);

  // R7-5 弱网超时/网络失败：保存进度并保留续播意图，不伪造完成
  useEffect(() => {
    if (!queueState || queueState.phase !== 'error') return;
    const code = queueState.error?.code;
    if (code !== 'timeout' && code !== 'network_error') return;
    if (isQuizIsolationActive() || interjectingRef.current) return;
    const errorKey = `${queueState.error?.segmentIndex ?? -1}:${code}:${queueState.error?.message ?? ''}`;
    if (lastQueueErrorKeyRef.current === errorKey) return;
    lastQueueErrorKeyRef.current = errorKey;
    const record = persistProgressRef.current('weak_network', {
      wasPlaying: isPlayingRef.current || wantPlayRef.current,
    });
    if (record) {
      interruptedRef.current = { record, reason: 'weak_network' };
      setInterruptedReason('weak_network');
    }
  }, [queueState]);

  // 播放协调：首片就绪立即播，等待下一片，失败/取消停住；断网仅缓存模式跳过未缓存分片重播已缓存分片
  useEffect(() => {
    if (!wantPlayRef.current) return;
    if (isQuizIsolationActive() || interjectingRef.current) return;
    const state = queueState;
    if (!state) return;
    const index = activeIndexRef.current;
    const segment = state.segments[index];
    if (!segment) return;
    const findForwardReady = (): number => {
      for (let j = index + 1; j < state.segments.length; j += 1) {
        const candidate = state.segments[j];
        if (candidate.status === 'ready' && candidate.bytes && candidate.analysis) return j;
      }
      return -1;
    };
    if (segment.status === 'ready') {
      if (!isPlayingRef.current) {
        const loadedSame =
          loadedIndexRef.current === index &&
          Boolean(blobUrlRef.current);
        if (!loadedSame) {
          setWaitingBoth(false);
          void playSegmentAt(index, true);
        }
      }
      return;
    }
    const isOpeningSegment = segment.kind === 'opening' || segment.lineIndex < 0;
    if (segment.status === 'error') {
      if (wantPlayRef.current && segment.errorCode === OFFLINE_CACHE_MISS_CODE) {
        if (isOpeningSegment) {
          setWaitingBoth(false);
          setWantPlayBoth(false);
          setPlaybackError(
            '开场合成声明尚未缓存：仅缓存重播不会跳过开场声明，请联网补全后再播放完整讲稿。',
          );
          return;
        }
        const next = findForwardReady();
        if (next >= 0) {
          setWaitingBoth(false);
          setActiveIndexBoth(next);
          setTimeBoth(0);
          setDurationBoth(state.segments[next]?.analysis?.durationSec ?? 0);
          return;
        }
        setWaitingBoth(false);
        setWantPlayBoth(false);
        return;
      }
      setWaitingBoth(false);
      return;
    }
    if (segment.status === 'canceled') {
      if (wantPlayRef.current && !onlineRef.current && !isOpeningSegment) {
        const next = findForwardReady();
        if (next >= 0) {
          setWaitingBoth(false);
          setActiveIndexBoth(next);
          setTimeBoth(0);
          setDurationBoth(state.segments[next]?.analysis?.durationSec ?? 0);
          return;
        }
      }
      setWaitingBoth(false);
      setWantPlayBoth(false);
      return;
    }
    if (state.phase === 'synthesizing' || state.phase === 'idle' || state.phase === 'restoring') {
      setWaitingBoth(true);
    }
  }, [
    queueState,
    wantPlay,
    activeIndex,
    interjecting,
    playSegmentAt,
    setActiveIndexBoth,
    setDurationBoth,
    setTimeBoth,
    setWaitingBoth,
    setWantPlayBoth,
  ]);

  // 在线点句等待目标分片就绪：保持暂停时加载到句首，不伪造音频或进度
  useEffect(() => {
    const pendingLine = pendingJumpRef.current;
    if (pendingLine === null) return;
    const index = activeIndexRef.current;
    const segment = queueState?.segments[index];
    if (!segment || segment.lineIndex !== pendingLine) return;
    if (segment.status === 'ready' && segment.bytes && segment.analysis && segment.contentType) {
      pendingJumpRef.current = null;
      if (!wantPlayRef.current) {
        void playSegmentAt(index, false);
      }
      return;
    }
    if (segment.status === 'error' || segment.status === 'canceled') {
      pendingJumpRef.current = null;
    }
  }, [queueState, activeIndex, playSegmentAt]);

  const handleTimeUpdate = useCallback(() => {
    if (isQuizIsolationActive()) return;
    const audio = audioRef.current;
    if (!audio) return;
    const time = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    setTimeBoth(time);
    const analysisDuration = segmentsRef.current[activeIndexRef.current]?.analysis?.durationSec;
    if (typeof analysisDuration === 'number' && analysisDuration > 0) {
      setDurationBoth(analysisDuration);
    }
    const nowMs = Date.now();
    if (
      (isPlayingRef.current || wantPlayRef.current) &&
      nowMs - lastProgressSaveAtRef.current >= 900
    ) {
      lastProgressSaveAtRef.current = nowMs;
      persistProgressRef.current('manual', {
        wasPlaying: true,
        localTimeSec: time,
        segmentIndex: activeIndexRef.current,
      });
    }
  }, [setDurationBoth, setTimeBoth]);

  const handleEnded = useCallback(() => {
    if (isQuizIsolationActive()) return;
    setPlayingBoth(false);
    const next = activeIndexRef.current + 1;
    const list = segmentsRef.current;
    if (next < list.length) {
      setActiveIndexBoth(next);
      setTimeBoth(0);
      setDurationBoth(list[next]?.analysis?.durationSec ?? 0);
      persistProgressRef.current('manual', {
        wasPlaying: wantPlayRef.current,
        localTimeSec: 0,
        segmentIndex: next,
      });
    } else {
      setWantPlayBoth(false);
      setWaitingBoth(false);
      clearPlaybackProgress(progressStorage(), lectureRef.current.id);
      interruptedRef.current = null;
      setInterruptedReason(null);
      setResumedFlag(false);
      setResumeNotice(null);
    }
  }, [setActiveIndexBoth, setDurationBoth, setPlayingBoth, setTimeBoth, setWaitingBoth, setWantPlayBoth]);

  const handleWaveformSeek = useCallback(
    (timeSec: number) => {
      if (isQuizIsolationActive() || interjectingRef.current) return;
      const audio = audioRef.current;
      const segmentIndex = activeIndexRef.current;
      const segment = segmentsRef.current[segmentIndex];
      if (!audio || !segment || segment.status !== 'ready' || !segment.analysis) return;
      const clamped = Math.min(Math.max(0, timeSec), segment.analysis.durationSec);
      if (loadedIndexRef.current !== segmentIndex || !blobUrlRef.current) {
        if (!segment.bytes || !segment.contentType) return;
        const token = callbackGuardRef.current.begin();
        revokeBlobUrl();
        const url = URL.createObjectURL(new Blob([segment.bytes], { type: segment.contentType }));
        blobUrlRef.current = url;
        loadedIndexRef.current = segmentIndex;
        const seekLoadSeq = ++internalLoadSeqRef.current;
        internalLoadRef.current = true;
        if (typeof window !== 'undefined') {
          window.setTimeout(() => {
            if (internalLoadSeqRef.current === seekLoadSeq) internalLoadRef.current = false;
          }, 120);
        }
        audio.src = url;
        audio.playbackRate = speedRef.current;
        try {
          audio.load();
        } catch {
          // 忽略加载异常
        }
        const applySeek = () => {
          if (
            !callbackGuardRef.current.isCurrent(token) ||
            loadedIndexRef.current !== segmentIndex ||
            activeIndexRef.current !== segmentIndex ||
            isQuizIsolationActive()
          ) {
            return;
          }
          try {
            audio.currentTime = clamped;
          } catch {
            // 忽略设置进度异常
          }
          setTimeBoth(clamped);
          persistProgressRef.current('manual', {
            wasPlaying: isPlayingRef.current || wantPlayRef.current,
            localTimeSec: clamped,
            segmentIndex,
          });
        };
        if (audio.readyState >= 1) applySeek();
        else audio.addEventListener('loadedmetadata', applySeek, { once: true });
      } else {
        callbackGuardRef.current.invalidate();
        try {
          audio.currentTime = clamped;
        } catch {
          // 忽略设置进度异常
        }
        setTimeBoth(clamped);
        persistProgressRef.current('manual', {
          wasPlaying: isPlayingRef.current || wantPlayRef.current,
          localTimeSec: clamped,
          segmentIndex,
        });
      }
    },
    [revokeBlobUrl, setTimeBoth],
  );

  const handleSpeedChange = useCallback((value: number) => {
    speedRef.current = value;
    setSpeed(value);
    if (audioRef.current) {
      try {
        audioRef.current.playbackRate = value;
      } catch {
        // 忽略倍速设置异常
      }
    }
    persistProgressRef.current('manual', {
      wasPlaying: isPlayingRef.current || wantPlayRef.current,
    });
  }, []);

  // R7-5 来电式打断/系统抢占音频焦点：外部 pause 时保存进度与续播意图，区别于用户主动暂停
  const handleAudioPause = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || audio.ended) return;
    if (isQuizIsolationActive()) {
      setPlayingBoth(false);
      return;
    }
    if (
      userPauseRef.current ||
      internalLoadRef.current ||
      interjectingRef.current ||
      interjectLockRef.current
    ) {
      setPlayingBoth(false);
      return;
    }
    const expectedPlayback = isPlayingRef.current || wantPlayRef.current;
    setPlayingBoth(false);
    if (!expectedPlayback || loadedIndexRef.current === null || !blobUrlRef.current) return;
    const record = persistProgressRef.current('call_interrupt', { wasPlaying: true });
    if (record) {
      interruptedRef.current = { record, reason: 'call_interrupt' };
      setInterruptedReason('call_interrupt');
      setWantPlayBoth(false);
      setWaitingBoth(false);
    }
  }, [setPlayingBoth, setWaitingBoth, setWantPlayBoth]);

  const handleDownload = useCallback(async () => {
    const list = segmentsRef.current;
    if (!list.length || list.some((segment) => segment.status !== 'ready')) return;
    setDownloading(true);
    setDownloadError(null);
    try {
      const result = await buildLectureAudioDownload({
        lectureTitle: lectureRef.current.title,
        segments: list,
        decode: (bytes, contentType) => decodeAudioBytes(bytes, contentType),
      });
      const blob = new Blob([result.bytes], { type: result.contentType });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = result.filename;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      setDownloadError(error instanceof Error ? error.message : '下载合成语音失败');
    } finally {
      setDownloading(false);
    }
  }, []);

  // 闭卷隔离：立即停播、取消在途合成，隔离期间不得播放
  useEffect(() => {
    const onIsolation = () => {
      if (!isQuizIsolationActive()) return;
      callbackGuardRef.current.invalidate();
      pendingJumpRef.current = null;
      setWantPlayBoth(false);
      setWaitingBoth(false);
      setPlayingBoth(false);
      audioRef.current?.pause();
      queueRef.current?.cancel();
    };
    window.addEventListener(QUIZ_ISOLATION_EVENT, onIsolation);
    return () => window.removeEventListener(QUIZ_ISOLATION_EVENT, onIsolation);
  }, [setPlayingBoth, setWaitingBoth, setWantPlayBoth]);

  const readyCount = segments.filter((segment) => segment.status === 'ready').length;
  const allReady =
    segments.length > 0 && segments.every((segment) => segment.status === 'ready');
  const activeSegment = segments[Math.min(activeIndex, Math.max(0, segments.length - 1))];
  const activeIsOpening = Boolean(
    activeSegment && (activeSegment.kind === 'opening' || activeSegment.lineIndex < 0),
  );
  const openingMissingInCache = Boolean(
    segments[0] &&
      (segments[0].kind === 'opening' || segments[0].lineIndex < 0) &&
      segments[0].status === 'error' &&
      segments[0].errorCode === OFFLINE_CACHE_MISS_CODE,
  );
  const hasDecodedTrack = Boolean(
    activeSegment &&
      activeSegment.status === 'ready' &&
      activeSegment.analysis &&
      activeSegment.analysis.durationSec > 0 &&
      activeSegment.analysis.peaks.length > 0 &&
      activeSegment.bytes &&
      activeSegment.contentType,
  );
  const phase = queueState?.phase ?? 'idle';
  const queueError = queueState?.error;
  const synthesizingIndex = segments.findIndex(
    (segment) => segment.status === 'synthesizing' || segment.status === 'decoding',
  );
  const totalReadyDuration = segments.reduce(
    (sum, segment) => sum + (segment.status === 'ready' ? segment.analysis?.durationSec ?? 0 : 0),
    0,
  );
  const activeMetaText = activeSegment?.analysis
    ? `${activeIsOpening ? '开场合成声明（非原文，不计入证据）' : `${activeSegment.voice.label}（讲者${activeSegment.speaker}）`} · 真实时长 ${formatAudioTime(
        activeSegment.analysis.durationSec,
      )} · ${activeSegment.analysis.sampleRate} Hz · 采样峰值 ${activeSegment.analysis.peakAbs.toFixed(2)}`
    : activeIsOpening
      ? '开场合成声明（非原文，不计入证据）· 暂无音轨 · 仅显示字幕与状态'
      : '暂无音轨 · 仅显示脚本与状态';
  const activeSyncLine = (() => {
    if (!activeSegment || activeIsOpening) return null;
    if (activeSegment.status === 'ready' && activeSegment.analysis && activeSegment.bytes) {
      return activeSegment.lineIndex;
    }
    if (pendingJumpRef.current !== null && pendingJumpRef.current === activeSegment.lineIndex) {
      return activeSegment.lineIndex;
    }
    if ((isPlaying || wantPlay) && activeSegment.status !== 'idle') {
      return activeSegment.lineIndex;
    }
    return null;
  })();
  const activeSourceLineIndex = activeIsOpening ? null : activeSegment?.lineIndex ?? null;
  const hasActiveSourceCitation =
    activeSourceLineIndex !== null &&
    Boolean(lectureRef.current.lines[activeSourceLineIndex]?.citation);
  useEffect(() => {
    onSyncStateChange?.({
      lineIndex: activeSyncLine,
      playing: isPlaying,
      queuedPlay: wantPlay,
    });
  }, [activeSyncLine, isPlaying, wantPlay, onSyncStateChange]);

  const offline = !online;
  const cacheOnlyContext = offline || cacheOnlyMode || !audioAvailable;
  const showControls = audioAvailable || readyCount > 0 || isPlaying || wantPlay || interjecting;

  let statusText = '待生成合成语音';
  if (restoringCache) {
    statusText = '正在读取本机缓存分片…（不发起网络合成）';
  } else if (!audioAvailable && readyCount === 0 && !isPlaying) {
    statusText = offline
      ? '离线且暂无本机缓存分片 · 仅显示脚本与状态'
      : '未接语音服务。可用浏览器朗读，没有音轨和波形。';
  } else if (openingMissingInCache) {
    statusText = '旧缓存缺少开场合成声明 · 未自动跳过开场播放正文';
  } else if (isPlaying) {
    if (offline || !audioAvailable) {
      statusText = `仅重播本机已缓存分片（${readyCount}/${segments.length}）${offline ? ' · 离线' : ' · 未连接语音服务'}`;
    } else if (phase === 'synthesizing' || phase === 'idle' || phase === 'restoring') {
      statusText = `合成语音播放中 · 其余分片后台合成（${readyCount}/${segments.length}）`;
    } else {
      statusText = `合成语音播放中（${readyCount}/${segments.length} 片）`;
    }
  } else if (cacheOnlyMode && !allReady && online && audioAvailable) {
    statusText = `仅重播已缓存分片（${readyCount}/${segments.length}）· 可联网补全缺失分片`;
  } else if (
    waitingNext &&
    (phase === 'synthesizing' || phase === 'idle' || phase === 'restoring')
  ) {
    statusText =
      phase === 'restoring' || cacheOnlyContext
        ? `仅可重播已缓存分片：等待已缓存分片就绪（${readyCount}/${segments.length}）`
        : `等待下一片合成…（${readyCount}/${segments.length} 片已就绪）`;
  } else if (phase === 'canceled') {
    statusText = `已取消 · 保留已生成 ${readyCount}/${segments.length} 片`;
  } else if (phase === 'error') {
    if (queueError?.code === OFFLINE_CACHE_MISS_CODE) {
      statusText =
        readyCount > 0
          ? `仅可重播已缓存分片（${readyCount}/${segments.length}）· 未缓存分片未合成`
          : '离线或仅缓存模式：当前没有已缓存分片，未发起网络合成';
    } else if (cacheOnlyContext && readyCount > 0) {
      statusText = `仅重播已缓存分片（${readyCount}/${segments.length}）· 部分分片不可用`;
    } else {
      statusText = `合成失败：${queueError?.message ?? '请重试失败分片'}（已就绪 ${readyCount}/${segments.length} 片）`;
    }
  } else if (phase === 'complete') {
    statusText =
      offline || !audioAvailable
        ? `仅重播本机已缓存分片（${readyCount}/${segments.length}）· 实际总时长 ${formatAudioTime(totalReadyDuration)}`
        : `全部分片已解码 · 实际总时长 ${formatAudioTime(totalReadyDuration)}`;
  } else if (phase === 'synthesizing' || phase === 'restoring') {
    statusText =
      phase === 'restoring'
        ? `正在读取本机缓存…（已就绪 ${readyCount}/${segments.length}）`
        : `正在合成第 ${(synthesizingIndex >= 0 ? synthesizingIndex : 0) + 1} / ${segments.length} 片…`;
  }
  const playLabel = isPlaying
    ? '暂停'
    : restoringCache
      ? '读取缓存中…'
      : cacheOnlyContext
        ? '播放已缓存分片'
        : wantPlay && !allReady
          ? '生成并播放'
          : '播放合成语音';

  const interjectTriggerProps = {
    onPointerDown: handleInterjectPointerDown,
    onClick: handleInterjectClick,
    onPointerCancel: handleInterjectPointerCancel,
    onContextMenu: suppressInterjectContextMenu,
  };

  return (
    <>
      <section
        className={`lecture-audio-player${showControls ? ' has-details' : ''}${detailsExpanded ? ' details-open' : ''}`}
        aria-label="固定合成语音播放器（含真实波形与合成语音字幕）"
        data-synthetic="true"
        data-active-opening={activeIsOpening ? 'true' : 'false'}
        data-playback-resumed={resumedFlag ? 'true' : 'false'}
        data-playback-interrupted={interruptedReason ?? 'false'}
        data-playback-position={`${activeIndex}:${currentTime.toFixed(1)}`}
      >
        <div className="lecture-audio-head">
          <div className="lecture-audio-title-row">
            <span className="tag tag-accent">合成语音播放器</span>
            <span
              className={`t-meta${activeIsOpening ? ' lecture-audio-opening-mark' : ''}`}
              data-tip={
                activeIsOpening
                  ? '开场合成声明：非原文，不计入证据与引用'
                  : '合成语音为预置音色，非真人录音'
              }
            >
              {activeIsOpening
                ? `开场合成声明（非原文）· ${AUDIO_OPENING_DISCLOSURE_TEXT}`
                : '合成语音、非真人 · 预置音色 A/B'}
            </span>
          </div>
          <span className="t-meta mono">
            分片 {readyCount}/{segments.length}
          </span>
        </div>

        {resumeNotice && (
          <p className="lecture-audio-resume-note t-meta" role="status" data-playback-resumed="true">
            {`已恢复上次进度：${resumeNotice.replace(/^已恢复上次进度：/, '')}`}
          </p>
        )}
        {interruptedReason && (
          <p
            className="lecture-audio-resume-note t-meta"
            role="status"
            data-playback-interrupted={interruptedReason}
          >
            {interruptedReason === 'call_interrupt'
              ? '检测到来电式打断或音频焦点被抢占'
              : interruptedReason === 'offline'
                ? '连接中断（弱网/离线）'
                : interruptedReason === 'weak_network'
                  ? '弱网请求超时'
                  : '页面隐藏或锁屏'}
            ，已保存播放进度到本机；恢复后从本机缓存续播，不重复请求。
          </p>
        )}

      {!showControls ? (
        <div className="lecture-audio-unavailable" role="status">
          <p className="t-body">{statusText}</p>
          <div className="lecture-audio-actions">
            {onInterject && (
              <button
                type="button"
                className="btn btn-sm lecture-interject-trigger"
                {...interjectTriggerProps}
                disabled={interjecting}
              >
                {interjecting ? '插话中' : '插话'}
              </button>
            )}
            {onRefreshAudio && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void onRefreshAudio()}
              >
                <IconRefresh size={15} />
                重新检测语音服务
              </button>
            )}
            {onLocalFallbackSpeak && !restoringCache && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                aria-label="浏览器本地合成试读"
                onClick={onLocalFallbackSpeak}
              >
                {localFallbackSpeaking ? '停止本地试听' : '用浏览器朗读试听'}
              </button>
            )}
          </div>
          <details className="lecture-audio-manual">
            <summary>声音与合成说明</summary>
            <p className="t-meta">
              浏览器本地合成试读只调用浏览器自带朗读，不生成音轨、不绘制波形；暂无音轨 · 仅显示脚本与状态。合成语音、非真人，非真人录音，绝不模仿真人。
            </p>
            <p className="t-meta">{AUDIO_SYNTHESIS_DISCLOSURE}</p>
            <p className="t-meta">{AUDIO_OPENING_DISCLOSURE_TEXT}</p>
            <p className="t-meta">{AUDIO_SUBTITLE_DISCLOSURE}</p>
          </details>
        </div>
      ) : (
        <>
          <div className="lecture-audio-controls">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={handlePlayPause}
              disabled={segments.length === 0 || restoringCache || interjecting}
            >
              {isPlaying ? <IconStop size={15} /> : <IconPlay size={15} />}
              {playLabel}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={handleCancel}
              disabled={segments.length === 0 || interjecting}
            >
              取消
            </button>
            {onInterject && (
              <button
                type="button"
                className="btn btn-sm lecture-interject-trigger"
                {...interjectTriggerProps}
                disabled={interjecting}
                data-tip="按下立即暂停正篇并锁定当前片段、秒数与勾选快照，打开插话支线"
              >
                {interjecting ? '插话中' : '插话'}
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              aria-expanded={detailsExpanded}
              aria-controls={`lecture-audio-details-${lecture.id}`}
              onClick={() => setDetailsExpanded((value) => !value)}
            >
              {detailsExpanded ? '收起详情' : '展开详情'}
            </button>
            {interjecting && (
              <span className="tag tag-sunken lecture-interject-paused-tag">
                插话支线中 · 正篇已暂停，回正篇后从原处续播
              </span>
            )}
            {followPaused && onReturnToCurrentLine && (
              <span className="lecture-follow-status">
                <span className="tag tag-sunken">自动跟随已暂停</span>
                <button type="button" className="btn btn-sm" onClick={onReturnToCurrentLine}>
                  回当前句
                </button>
              </span>
            )}
          </div>

          <div className="lecture-audio-status-row" role="status">
            <span className="t-meta">{statusText}</span>
            {!followPaused && currentLineNumber && totalLines ? (
              <span className="lecture-follow-status t-meta">
                逐句跟随 · 第 {currentLineNumber}/{totalLines} 句
              </span>
            ) : null}
            {(queueError || offline || cacheOnlyMode) && (
              <span className="t-meta lecture-audio-error-detail">
                {queueError
                  ? queueError.code === 'not_connected'
                    ? '未连接语音服务'
                    : queueError.message
                  : offline || !audioAvailable
                    ? '仅重播本机已缓存分片'
                    : '仅重播已缓存分片'}
              </span>
            )}
          </div>
          {(playbackError || restoreNotice || downloadError) && (
            <p className="lecture-audio-alert" role="alert">
              {playbackError ?? restoreNotice ?? downloadError}
            </p>
          )}
        </>
      )}

      <audio
        ref={audioRef}
        className="lecture-audio-element"
        preload="auto"
        onPlay={() => {
          if (isQuizIsolationActive()) {
            audioRef.current?.pause();
            return;
          }
          setPlayingBoth(true);
        }}
        onPause={handleAudioPause}
        onTimeUpdate={handleTimeUpdate}
        onEnded={handleEnded}
        onError={() => {
          if (audioRef.current?.src) {
            callbackGuardRef.current.invalidate();
            setPlayingBoth(false);
            const mediaCode = audioRef.current?.error?.code;
            setPlaybackError(
              mediaCode === 4
                ? '音频加载失败或格式不支持，请重试本片'
                : '音频无法播放，请重试本片',
            );
          }
        }}
      />
      </section>

      {showControls && (
        <div
          className="lecture-audio-details"
          id={`lecture-audio-details-${lecture.id}`}
          aria-label="合成语音详情（真实波形、字幕与分片清单）"
          hidden={!detailsExpanded}
        >
          {(!audioAvailable || offline) && (
            <div className="lecture-audio-unavailable-note t-meta" role="status">
              <span className="tag tag-sunken">
                {offline ? '离线 · 仅缓存重播' : '未连接语音服务 · 仅缓存重播'}
              </span>
              <span>
                {offline
                  ? '当前离线：只重播本机已缓存分片，不发起网络合成。'
                  : '语音服务未连接：只重播本机已缓存分片，不发起网络合成。'}
              </span>
              {onRefreshAudio && !offline && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void onRefreshAudio()}
                >
                  <IconRefresh size={15} />
                  重新检测语音服务
                </button>
              )}
            </div>
          )}

          <div className="lecture-audio-details-row">
            <label className="lecture-setting">
              <span className="t-meta">播放倍速</span>
              <select
                className="select lecture-setting-select"
                aria-label="播放倍速"
                value={speed}
                onChange={(e) => handleSpeedChange(Number(e.target.value))}
              >
                {AUDIO_PLAYBACK_SPEEDS.map((value) => (
                  <option key={value} value={value}>
                    {SPEED_LABELS[value] ?? `${value}×`}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void handleDownload()}
              disabled={!allReady || downloading || interjecting}
              data-tip={allReady ? '下载合并后的合成语音 WAV（含合成标识元数据）' : '需等全部分片生成并解码完成后下载'}
            >
              <IconDownload size={15} />
              {downloading ? '正在合并…' : '下载音频'}
            </button>
            {cacheOnlyMode && !allReady && online && audioAvailable && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={handleCompleteMissing}
                data-tip="联网补全尚未缓存的分片；已缓存分片保留"
              >
                联网补全缺失分片
              </button>
            )}
            {hasActiveSourceCitation && activeSourceLineIndex !== null && onOpenOriginalLine && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => onOpenOriginalLine(activeSourceLineIndex)}
                data-tip="在左侧资料中回到当前句的原句"
              >
                回原句
              </button>
            )}
            <span className="tag tag-sunken">{AUDIO_SUBTITLE_DISCLOSURE}</span>
          </div>

          {hasDecodedTrack && activeSegment?.analysis ? (
            <div className="lecture-audio-wave-block">
              <div className="lecture-audio-wave-head">
                <span className="t-meta">
                  真实采样峰值波形 · 第 <span className="mono">{activeIndex + 1}</span> 片 ·{' '}
                  {activeIsOpening
                    ? `开场合成声明（非原文，不计入证据） · ${activeSegment.voice.label}`
                    : `${activeSegment.voice.label}（讲者${activeSegment.speaker}）`}
                </span>
                <span className="t-meta mono">
                  真实时间 {formatAudioTime(currentTime)} / {formatAudioTime(activeSegment.analysis.durationSec)}
                </span>
              </div>
              <AudioWaveform
                peaks={activeSegment.analysis.peaks}
                durationSec={activeSegment.analysis.durationSec}
                currentTime={currentTime}
                onSeek={handleWaveformSeek}
                label={`合成语音波形 · 第 ${activeIndex + 1} 片 ${activeSegment.voice.label}`}
              />
            </div>
          ) : (
            <div className="lecture-audio-no-track" role="status">
              暂无音轨 · 仅显示脚本与状态（
              {activeSegment?.status === 'error' ? '音轨无法解码或合成失败，未绘制波形' : '分片合成完成后按真实采样峰值绘制波形'}
              ）
            </div>
          )}

          <p className="lecture-audio-meta t-meta">
            音频元数据：{activeMetaText} · {AUDIO_SYNTHESIS_DISCLOSURE}
          </p>

          <div
            className="lecture-audio-subtitle"
            aria-live="polite"
            data-opening={activeIsOpening ? 'true' : 'false'}
          >
            <span className="tag tag-sunken">
              {activeIsOpening
                ? `开场合成声明（非原文，不计入证据） · ${AUDIO_SUBTITLE_DISCLOSURE}`
                : `${AUDIO_SUBTITLE_DISCLOSURE} · ${activeSegment?.voice.label ?? '预置音色'}（讲者${activeSegment?.speaker ?? '甲'}）`}
            </span>
            <p className="t-body lecture-audio-subtitle-text">
              {activeIsOpening
                ? activeSegment?.text ?? AUDIO_OPENING_DISCLOSURE_TEXT
                : activeSegment?.text ?? '合成语音字幕：暂无音轨，仅显示脚本与状态。'}
            </p>
          </div>

          <div className="lecture-audio-segments" aria-label="语音分片状态列表">
            {segments.map((segment, index) => (
              <div
                key={segment.id}
                className={`lecture-audio-seg lecture-audio-seg--${segment.status}`}
              >
                <span className="mono">{index + 1}</span>
                <span>
                  {segment.kind === 'opening' || segment.lineIndex < 0
                    ? `开场声明 · ${segment.voice.label}`
                    : `${segment.speaker} · ${segment.voice.label}`}
                </span>
                <span className="t-meta">{audioStatusLabel(segment.status, segment.errorCode)}</span>
                {segment.fromCache && <span className="tag tag-sunken">本机缓存</span>}
                {segment.status === 'error' &&
                  (online || segment.errorCode !== OFFLINE_CACHE_MISS_CODE) && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => handleRetry(index)}
                    >
                      重试本片
                    </button>
                  )}
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
