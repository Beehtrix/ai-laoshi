import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type UIEvent,
} from 'react';
import { downloadText, serializeLecture } from '../../lib/export';
import {
  computeFollowScrollTop,
  computeInterjectRevealScrollTop,
  createFollowSyncState,
  pauseFollowForUserScroll,
  resolveResumedLineIndex,
  resumeFollowToCurrentLine,
  setFollowActiveLine,
  shouldAutoFollow,
  shouldOfferReturnToCurrent,
} from '../../lib/lectureFollow';
import { buildAudioSegments } from '../../lib/lectureAudio';
import {
  LECTURE_RATE_OPTIONS,
  LECTURE_TARGET_OPTIONS,
  effectiveLineReadText,
  estimateLectureDuration,
  formatLectureDuration,
  lectureHonestLabel,
  lectureSegmentLabel,
  normalizeLectureSettings,
  splitEmphasisParts,
} from '../../lib/lectureScript';
import {
  createInterjectBranch,
  saveInterjectSnapshot,
  type InterjectAnchor,
  type InterjectBranch,
} from '../../lib/lectureInterject';
import { isQuizIsolationActive, QUIZ_ISOLATION_EVENT } from '../../lib/quizIsolation';
import { formatDateTime, provenanceLabel, provenanceTagClass } from '../../lib/provenance';
import type { LectureLine, LectureSegmentKind, LectureSettings } from '../../lib/types';
import { MathText } from '../MathText';
import { useXunye } from '../../state/XunyeContext';
import { CitationChip } from '../CitationChip';
import { LectureInterjectPanel } from '../LectureInterjectPanel';
import {
  LectureAudioPlayer,
  type LectureJumpRequest,
  type LecturePlaybackSyncState,
  type LectureResumeRequest,
  type LectureResumeResult,
} from '../LectureAudioPlayer';
import { IconPlay } from '../Icons';
import { useTabScroll } from './useTabScroll';
import { useTabSelection } from './useTabSelection';

function LectureSettingsBar({
  settings,
  onRateChange,
  onTargetChange,
  onEmphasisChange,
}: {
  settings: LectureSettings;
  onRateChange: (rate: number) => void;
  onTargetChange: (targetDurationSec: number) => void;
  onEmphasisChange: (emphasis: boolean) => void;
}) {
  const rates = LECTURE_RATE_OPTIONS.includes(settings.rate)
    ? LECTURE_RATE_OPTIONS
    : [...LECTURE_RATE_OPTIONS, settings.rate].sort((a, b) => a - b);
  const targets = LECTURE_TARGET_OPTIONS.includes(settings.targetDurationSec)
    ? LECTURE_TARGET_OPTIONS
    : [...LECTURE_TARGET_OPTIONS, settings.targetDurationSec].sort((a, b) => a - b);
  return (
    <div className="lecture-settings" role="group" aria-label="讲稿设置">
      <label className="lecture-setting">
        <span className="t-meta">语速</span>
        <select
          className="select lecture-setting-select"
          aria-label="语速"
          value={settings.rate}
          onChange={(e) => onRateChange(Number(e.target.value))}
        >
          {rates.map((rate) => (
            <option key={rate} value={rate}>
              {rate.toFixed(2).replace(/0$/, '')}×
            </option>
          ))}
        </select>
      </label>
      <label className="lecture-setting">
        <span className="t-meta">目标时长</span>
        <select
          className="select lecture-setting-select"
          aria-label="目标时长"
          value={settings.targetDurationSec}
          onChange={(e) => onTargetChange(Number(e.target.value))}
        >
          {targets.map((sec) => (
            <option key={sec} value={sec}>
              {Math.round(sec / 60)} 分钟
            </option>
          ))}
        </select>
      </label>
      <label className="lecture-setting lecture-setting--check">
        <input
          type="checkbox"
          aria-label="高亮重点"
          checked={settings.emphasis}
          onChange={(e) => onEmphasisChange(e.target.checked)}
        />
        <span className="t-meta">高亮重点</span>
      </label>
    </div>
  );
}

function LectureLineBody({
  line,
  emphasisEnabled,
}: {
  line: LectureLine;
  emphasisEnabled: boolean;
}) {
  const parts = splitEmphasisParts(line.text, line.emphasis, emphasisEnabled);
  return (
    <>
      {parts.map((part, index) =>
        part.emphasized ? (
          <mark key={index} className="lecture-emph">
            {part.text}
          </mark>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  );
}

function segmentClass(kind?: LectureSegmentKind): string {
  return `lecture-kind-tag lecture-kind-${kind ?? 'legacy'}`;
}

export function LectureTab({ tabId, active = true }: { tabId: string; active?: boolean }) {
  const {
    ws,
    docs,
    chunks,
    openLecture,
    openReader,
    setTabState,
    pickFiles,
    updateLectureSettings,
    setLectureLineRead,
    resetLectureLineRead,
    server,
    refreshServerStatus,
  } = useXunye();
  const { ref: scrollRef, onScroll } = useTabScroll(tabId);
  const { onMouseUp } = useTabSelection(tabId);
  const lecture = ws.lecture;
  const tabState = ws.tabStates[tabId] ?? {};
  const started = tabState.lectureStarted ?? false;
  const lines = lecture?.lines ?? [];
  const pos = Math.min(Math.max(0, tabState.lecturePos ?? 0), Math.max(0, lines.length - 1));
  const settings = normalizeLectureSettings(lecture?.settings);
  const readOptions = { terms: lecture?.terms, termReadings: lecture?.termReadings };
  const honestLabel = lecture ? lectureHonestLabel(lecture) : '';
  const estimatedSec = lecture
    ? lecture.estimatedDurationSec ?? estimateLectureDuration(lines, settings.rate, readOptions)
    : 0;
  const editedReadCount = lines.filter((line) => line.readEdited).length;
  const audioAvailable = Boolean(server.audioAvailable ?? server.audio?.available);

  const checkedCount = ws.checkedDocIds.filter((id) => docs.some((d) => d.id === id)).length;

  const ttsSupported=false;
  const [speaking, setSpeaking] = useState(false);
  const speakingRef = useRef(false);
  const linesRef = useRef(lines);
  linesRef.current = lines;
  const lectureRef = useRef(lecture);
  lectureRef.current = lecture;
  const lineRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const programmaticScrollRef = useRef<{ target: number; until: number } | null>(null);
  const jumpTokenRef = useRef(0);
  const posRef = useRef(pos);
  posRef.current = pos;
  const [playbackSync, setPlaybackSync] = useState<LecturePlaybackSyncState>({
    lineIndex: null,
    playing: false,
    queuedPlay: false,
  });
  const playbackSyncRef = useRef(playbackSync);
  playbackSyncRef.current = playbackSync;
  const [followState, setFollowState] = useState(() => createFollowSyncState());
  const followStateRef = useRef(followState);
  followStateRef.current = followState;
  const [jumpRequest, setJumpRequest] = useState<LectureJumpRequest | null>(null);
  const [interjectSeed, setInterjectSeed] = useState<InterjectBranch | null>(null);
  const [interjectActive, setInterjectActive] = useState(false);
  const interjectOpenRef = useRef(false);
  const [resumeRequest, setResumeRequest] = useState<LectureResumeRequest | null>(null);
  const [resumeResult, setResumeResult] = useState<LectureResumeResult | null>(null);
  const interjectSeqRef = useRef(0);
  const resumeTokenRef = useRef(0);
  const resumeAnchorRef = useRef<InterjectAnchor | null>(null);
  const resumeRequestRef = useRef<LectureResumeRequest | null>(null);
  resumeRequestRef.current = resumeRequest;
  const resumeResultRef = useRef<LectureResumeResult | null>(null);
  resumeResultRef.current = resumeResult;
  const resumeSettledTokenRef = useRef<number | null>(null);
  const keyboardFocusRef = useRef(false);
  const playingLine =
    followState.activeLineIndex !== null && followState.activeLineIndex < lines.length
      ? followState.activeLineIndex
      : null;
  const playingLineRef = useRef<number | null>(playingLine);
  playingLineRef.current = playingLine;
  const displayLine = playingLine ?? pos;
  const followPaused = shouldOfferReturnToCurrent(followState) && playingLine !== null;
  const resumePending = Boolean(
    resumeRequest && (!resumeResult || resumeResult.token !== resumeRequest.token),
  );
  const lectureIdRef = useRef<string | undefined>(lecture?.id);

  // 重新编排后回到封面
  useEffect(() => {
    if (lecture && lectureIdRef.current && lecture.id !== lectureIdRef.current) {
      stopSpeech();
      setTabState(tabId, { lectureStarted: false, lecturePos: 0 });
      setFollowState(createFollowSyncState());
      setPlaybackSync({ lineIndex: null, playing: false, queuedPlay: false });
      setJumpRequest(null);
      resumeTokenRef.current += 1;
      resumeAnchorRef.current = null;
      setInterjectSeed(null);
      setInterjectActive(false);
      interjectOpenRef.current = false;
      setResumeRequest(null);
      setResumeResult(null);
      programmaticScrollRef.current = null;
    }
    lectureIdRef.current = lecture?.id;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lecture?.id]);

  const stopSpeech = useCallback(() => {
    if (ttsSupported) window.speechSynthesis.cancel();
    speakingRef.current = false;
    setSpeaking(false);
  }, [ttsSupported]);

  useEffect(() => {
    return () => {
      if (ttsSupported) window.speechSynthesis.cancel();
      speakingRef.current = false;
    };
  }, [ttsSupported]);

  // R5-2 闭卷隔离：进入闭卷立即停止听讲语音，并拒绝在隔离期间恢复播放
  useEffect(() => {
    const onIsolation = () => {
      if (!isQuizIsolationActive()) return;
      if (ttsSupported) window.speechSynthesis.cancel();
      speakingRef.current = false;
      setSpeaking(false);
    };
    window.addEventListener(QUIZ_ISOLATION_EVENT, onIsolation);
    return () => window.removeEventListener(QUIZ_ISOLATION_EVENT, onIsolation);
  }, [ttsSupported]);

  const speakFrom = useCallback((_index:number)=>{},[]);
  const scrollToLine = useCallback(
    (index: number, behavior: 'auto' | 'smooth' = 'smooth') => {
      if (interjectOpenRef.current) return;
      const cont = scrollRef.current;
      const el = lineRefs.current.get(index);
      if (!cont || !el) return;
      const playerEl = cont.querySelector<HTMLElement>('.lecture-audio-player');
      const stickyHeight = playerEl
        ? Math.min(
            playerEl.getBoundingClientRect().height,
            Math.max(0, cont.clientHeight * 0.65),
          )
        : 0;
      const controlsEl = cont.querySelector<HTMLElement>('.lecture-controls');
      const controlsHeight = controlsEl
        ? Math.min(controlsEl.getBoundingClientRect().height, Math.max(0, cont.clientHeight * 0.5))
        : 0;
      const cRect = cont.getBoundingClientRect();
      const eRect = el.getBoundingClientRect();
      const target = computeFollowScrollTop({
        scrollTop: cont.scrollTop,
        containerTop: cRect.top,
        containerBottom: cRect.bottom,
        lineTop: eRect.top,
        lineBottom: eRect.bottom,
        stickyHeight,
        safeBottom: controlsHeight > 0 ? controlsHeight + 8 : 96,
      });
      if (target === null) return;
      const reduced =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const nextBehavior = reduced ? 'auto' : behavior;
      programmaticScrollRef.current = {
        target,
        until: Date.now() + (nextBehavior === 'auto' ? 160 : 650),
      };
      cont.scrollTo({ top: target, behavior: nextBehavior });
    },
    [scrollRef],
  );

  const detachFollowOnUserScroll = useCallback(() => {
    if (interjectOpenRef.current) return;
    const sync = playbackSyncRef.current;
    if (!sync.playing && !sync.queuedPlay) return;
    programmaticScrollRef.current = null;
    // 开场合成声明播放期间还没有原文当前句，但用户真实滚动翻稿同样应保留其位置与暂停选择
    setFollowState((prev) => pauseFollowForUserScroll(prev, true));
  }, []);

  const handleScroll = useCallback(
    (e: UIEvent<HTMLDivElement>) => {
      onScroll(e);
      if (interjectOpenRef.current) return;
      const cont = e.currentTarget;
      const prog = programmaticScrollRef.current;
      if (prog) {
        if (Date.now() < prog.until) return;
        programmaticScrollRef.current = null;
      }
      const requestNow = resumeRequestRef.current;
      const resultNow = resumeResultRef.current;
      const restoring = Boolean(
        (requestNow && (!resultNow || resultNow.token !== requestNow.token)) ||
          (resultNow && resumeSettledTokenRef.current !== resultNow.token),
      );
      if (restoring) return;
      const sync = playbackSyncRef.current;
      if (sync.playing || sync.queuedPlay) {
        setFollowState((prev) => pauseFollowForUserScroll(prev, true));
      }
    },
    [onScroll],
  );

  // 键盘 Tab/Shift+Tab 聚焦正文内控件后，按真实常驻播放条与底栏高度把焦点框完整留在安全区
  const revealFocusedControl = useCallback(
    (target: HTMLElement | null) => {
      const cont = scrollRef.current;
      if (!cont || !target) return;
      if (target.closest('.lecture-audio-player, .lecture-controls, .lecture-interject-input')) return;
      const cRect = cont.getBoundingClientRect();
      const bar = cont.querySelector<HTMLElement>('.lecture-audio-player');
      const controls = cont.querySelector<HTMLElement>('.lecture-controls');
      const barRect = bar?.getBoundingClientRect();
      const controlsRect = controls?.getBoundingClientRect();
      const topBound = Math.max(
        cRect.top,
        barRect && barRect.height > 0 ? Math.min(barRect.bottom, cRect.bottom) : cRect.top,
      );
      const bottomBound = Math.min(
        cRect.bottom,
        controlsRect && controlsRect.height > 0
          ? Math.max(controlsRect.top, cRect.top)
          : cRect.bottom,
      );
      const pad = 6;
      const safeTop = topBound + pad;
      const safeBottom = bottomBound - pad;
      if (!(safeBottom > safeTop)) return;
      const tRect = target.getBoundingClientRect();
      let delta = 0;
      if (tRect.top < safeTop) {
        delta = tRect.top - safeTop;
      } else if (tRect.bottom > safeBottom) {
        delta = tRect.bottom - safeBottom;
      }
      if (Math.abs(delta) < 1) return;
      const maxScroll = Math.max(0, cont.scrollHeight - cont.clientHeight);
      const next = Math.max(0, Math.min(maxScroll, cont.scrollTop + delta));
      if (Math.abs(next - cont.scrollTop) < 1) return;
      programmaticScrollRef.current = { target: next, until: Date.now() + 260 };
      cont.scrollTo({ top: next, behavior: 'auto' });
    },
    [scrollRef],
  );

  const handleTabScrollFocus = useCallback(
    (e: ReactFocusEvent<HTMLDivElement>) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      if (!keyboardFocusRef.current) return;
      // 等浏览器完成聚焦后的默认滚动，再按实际常驻条高度校正到安全区
      window.requestAnimationFrame(() => revealFocusedControl(target));
    },
    [revealFocusedControl],
  );

  const handleSyncStateChange = useCallback((sync: LecturePlaybackSyncState) => {
    playbackSyncRef.current = sync;
    setPlaybackSync(sync);
    setFollowState((prev) => setFollowActiveLine(prev, sync.lineIndex));
  }, []);

  // 插话按下后：独立保存当前句、勾选快照与问题初值（之后在面板里修改不会回写原资料或勾选）
  const handleInterject = useCallback(
    (anchor: InterjectAnchor) => {
      const currentLecture = lectureRef.current;
      if (!currentLecture) return;
      const seq = ++interjectSeqRef.current;
      const lineList = linesRef.current;
      const lineIndex = Math.min(Math.max(0, anchor.lineIndex), Math.max(0, lineList.length - 1));
      const line = lineList[lineIndex];
      const checkedDocIds = [...ws.checkedDocIds];
      const docById = new Map(docs.map((doc) => [doc.id, doc]));
      const checkedDocs = checkedDocIds
        .map((id) => docById.get(id))
        .filter((doc): doc is (typeof docs)[number] => Boolean(doc))
        .map((doc) => ({ id: doc.id, title: doc.title }));
      interjectOpenRef.current = true;
      // 立即停掉旧的逐句跟随平滑滚动，避免插话面板挂载前视口已被拉向别的句
      const cont = scrollRef.current;
      if (cont) {
        programmaticScrollRef.current = null;
        cont.scrollTo({ top: cont.scrollTop, behavior: 'auto' });
      }
      const seed = createInterjectBranch({
        id: `interject-${currentLecture.id}-${Math.round(anchor.pausedAtMs)}-${seq}`,
        lectureId: currentLecture.id,
        anchor,
        currentLine: { lineIndex, text: line?.text ?? anchor.segmentText },
        checkedDocIds,
        checkedDocs,
        question: '',
        createdAt: Date.now(),
      });
      setInterjectSeed(seed);
      setInterjectActive(true);
      setResumeRequest(null);
      setResumeResult(null);
      resumeAnchorRef.current = null;
      setFollowState((prev) => setFollowActiveLine(prev, lineIndex));
      if (typeof window !== 'undefined') {
        try {
          saveInterjectSnapshot(window.localStorage, seed);
        } catch {
          // 本地存储不可用时由面板内存态继续保留
        }
      }
    },
    [docs, ws.checkedDocIds],
  );

  // 面板请求回正篇：生成恢复请求，由播放器按锚点原分片/秒数恢复
  const handleReturnMain = useCallback((branch: InterjectBranch) => {
    const token = ++resumeTokenRef.current;
    const anchor = branch.anchor;
    resumeAnchorRef.current = anchor;
    const request: LectureResumeRequest = { token, anchor, play: anchor.wasPlaying };
    setResumeResult(null);
    setResumeRequest(request);
  }, []);

  // 播放器完成恢复：迟到的旧 token 忽略；按真实续播分片反查逐句稿行号，等待支线收起和布局稳定后再定位
  const handleResumeRestored = useCallback(
    (result: LectureResumeResult) => {
      if (result.token !== resumeTokenRef.current) return;
      if (resumeRequestRef.current?.token !== result.token) return;
      const anchor = resumeAnchorRef.current;
      setResumeResult(result);
      setInterjectActive(false);
      interjectOpenRef.current = false;
      resumeSettledTokenRef.current = null;
      if (anchor) {
        const currentLecture = lectureRef.current;
        const segments = currentLecture ? buildAudioSegments(currentLecture) : [];
        const resumedLineIndex = resolveResumedLineIndex(
          segments,
          result.segmentIndex,
          anchor.lineIndex,
        );
        setTabState(tabId, { lecturePos: resumedLineIndex });
        setFollowState((prev) => setFollowActiveLine(prev, resumedLineIndex));
      }
    },
    [setTabState, tabId],
  );

  // 回正篇后等支线真的收起、播放器高度与正文位置连续稳定，再按真实恢复片段定位逐句稿
  useEffect(() => {
    if (!resumeResult) return undefined;
    const anchor = resumeAnchorRef.current;
    if (!anchor) return undefined;
    const currentLecture = lectureRef.current;
    const segments = currentLecture ? buildAudioSegments(currentLecture) : [];
    const targetLine = resolveResumedLineIndex(segments, resumeResult.segmentIndex, anchor.lineIndex);
    const token = resumeResult.token;
    let cancelled = false;
    let raf = 0;
    let lastSignature = '';
    let stableFrames = 0;
    const tick = () => {
      if (cancelled) return;
      const cont = scrollRef.current;
      const lineEl = lineRefs.current.get(targetLine);
      if (!cont || !lineEl) return;
      const body = cont.querySelector<HTMLElement>('.lecture-interject-body');
      const bodyHidden = !body || body.hasAttribute('hidden');
      const playerEl = cont.querySelector<HTMLElement>('.lecture-audio-player');
      const signature = `${Math.round(cont.scrollHeight)}:${Math.round(
        playerEl?.getBoundingClientRect().height ?? 0,
      )}:${Math.round(lineEl.getBoundingClientRect().top)}`;
      if (!bodyHidden || signature !== lastSignature) {
        lastSignature = bodyHidden ? signature : '';
        stableFrames = 0;
        raf = window.requestAnimationFrame(tick);
        return;
      }
      stableFrames += 1;
      if (stableFrames < 2) {
        raf = window.requestAnimationFrame(tick);
        return;
      }
      resumeSettledTokenRef.current = token;
      // 逐句跟随开启时立即定位（含恢复前后同句号）；用户手动翻稿暂停时保留其位置与「回当前句」
      if (shouldAutoFollow(followStateRef.current)) {
        scrollToLine(targetLine, 'auto');
      }
    };
    raf = window.requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [resumeResult?.token, scrollToLine]);

  // 插话打开后按播放条底边与底栏顶边之间的实际可见区定位输入框并聚焦，布局稳定后复核校正
  useEffect(() => {
    if (!interjectSeed) return undefined;
    const cont = scrollRef.current;
    if (!cont) return undefined;
    let cancelled = false;
    let raf1 = 0;
    let raf2 = 0;
    let checkRaf = 0;

    const getParts = () => {
      const panel = cont.querySelector<HTMLElement>('.lecture-interject');
      const input = panel?.querySelector<HTMLTextAreaElement>('.lecture-interject-input');
      const bar = cont.querySelector<HTMLElement>('.lecture-audio-player');
      const controls = cont.querySelector<HTMLElement>('.lecture-controls');
      return { panel, input, bar, controls };
    };

    const measureBand = () => {
      const { panel, input, bar, controls } = getParts();
      if (!panel || !input) return null;
      const cRect = cont.getBoundingClientRect();
      const pRect = panel.getBoundingClientRect();
      const iRect = input.getBoundingClientRect();
      const bRect = bar?.getBoundingClientRect();
      const ctrlRect = controls?.getBoundingClientRect();
      const barBottom = bRect && bRect.height > 0 ? Math.min(bRect.bottom, cRect.bottom) : null;
      const controlsTop = ctrlRect && ctrlRect.height > 0 ? Math.max(ctrlRect.top, cRect.top) : null;
      const bandTop = Math.max(cRect.top, barBottom ?? cRect.top);
      const bandBottom = Math.min(cRect.bottom, controlsTop ?? cRect.bottom);
      const inBand =
        bandBottom > bandTop &&
        iRect.width > 0 &&
        iRect.height > 0 &&
        iRect.top >= bandTop - 0.5 &&
        iRect.bottom <= bandBottom + 0.5 &&
        iRect.left >= cRect.left - 0.5 &&
        iRect.right <= cRect.right + 0.5;
      return { panel, input, cRect, pRect, iRect, bandTop, bandBottom, barBottom, controlsTop, inBand };
    };

    const alignInput = () => {
      const state = measureBand();
      if (!state || cancelled) return;
      const target = computeInterjectRevealScrollTop({
        scrollTop: cont.scrollTop,
        maxScroll: Math.max(0, cont.scrollHeight - cont.clientHeight),
        containerTop: state.cRect.top,
        containerBottom: state.cRect.bottom,
        panelTop: state.pRect.top,
        panelBottom: state.pRect.bottom,
        inputTop: state.iRect.top,
        inputBottom: state.iRect.bottom,
        barBottom: state.barBottom,
        controlsTop: state.controlsTop,
      });
      programmaticScrollRef.current = { target, until: Date.now() + 200 };
      cont.scrollTo({ top: target, behavior: 'auto' });
    };

    let lastSignature = '';
    let stableFrames = 0;
    let verifyCount = 0;
    const verifyAfterLayout = () => {
      if (cancelled) return;
      const state = measureBand();
      if (!state) return;
      if (!state.inBand) {
        alignInput();
        lastSignature = '';
        stableFrames = 0;
      } else {
        const signature = [
          state.cRect.top,
          state.cRect.bottom,
          state.pRect.top,
          state.pRect.bottom,
          state.iRect.top,
          state.iRect.bottom,
          cont.scrollTop,
        ]
          .map((value) => Math.round(value * 2) / 2)
          .join('|');
        if (signature === lastSignature) stableFrames += 1;
        else {
          lastSignature = signature;
          stableFrames = 0;
        }
        if (stableFrames >= 2) return;
      }
      verifyCount += 1;
      if (verifyCount >= 12) return;
      checkRaf = window.requestAnimationFrame(verifyAfterLayout);
    };

    const reveal = () => {
      if (cancelled) return;
      const { panel, input } = getParts();
      if (!panel || !input) return;
      alignInput();
      input.focus({ preventScroll: true });
      // 首次定位后等布局连续稳定再复核，有偏差按实际几何校正；稳定后不再干预面板内后续滚动
      checkRaf = window.requestAnimationFrame(verifyAfterLayout);
    };

    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(reveal);
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
      if (checkRaf) window.cancelAnimationFrame(checkRaf);
    };
  }, [interjectSeed?.id, scrollRef]);

  const returnToCurrentLine = useCallback(() => {
    setFollowState((prev) => resumeFollowToCurrentLine(prev));
    const targetLine = playingLineRef.current ?? posRef.current;
    window.requestAnimationFrame(() => scrollToLine(targetLine, 'smooth'));
  }, [scrollToLine]);

  const openLineSource = useCallback(
    (lineIndex: number) => {
      const line = linesRef.current[lineIndex];
      const citation = line?.citation;
      if (!citation) return;
      if (speakingRef.current) stopSpeech();
      openReader(citation.docId, citation.chunkId);
    },
    [openReader, stopSpeech],
  );

  // 播放跟随时自动滚入视野（避让吸顶播放器）；用户翻稿暂停后不自动拉回
  useEffect(() => {
    if (!started || !active) return;
    if (interjectOpenRef.current) return;
    const resultNow = resumeResultRef.current;
    const requestNow = resumeRequestRef.current;
    const resumeLocating = Boolean(
      (requestNow && (!resultNow || resultNow.token !== requestNow.token)) ||
        (resultNow && resumeSettledTokenRef.current !== resultNow.token),
    );
    if (playingLine !== null) {
      if (
        !resumeLocating &&
        (playbackSync.playing || playbackSync.queuedPlay) &&
        shouldAutoFollow(followState)
      ) {
        scrollToLine(playingLine, 'smooth');
      }
      return;
    }
    // 开场合成声明播放时没有对应的原文句，不把视口拉回第 1 句，避免误把开场当成原文
    if (playbackSync.playing || playbackSync.queuedPlay) return;
    scrollToLine(pos, 'smooth');
  }, [
    started,
    active,
    playingLine,
    playbackSync.playing,
    playbackSync.queuedPlay,
    followState,
    pos,
    scrollToLine,
  ]);

  const selectLine = (i: number) => {
    if (speaking) stopSpeech();
    setTabState(tabId, { lecturePos: i });
    setFollowState((prev) => resumeFollowToCurrentLine(prev));
    const token = ++jumpTokenRef.current;
    setJumpRequest({ lineIndex: i, token });
    window.requestAnimationFrame(() => scrollToLine(i, 'smooth'));
  };

  const startLecture = () => {
    stopSpeech();
    setFollowState(createFollowSyncState());
    setPlaybackSync({ lineIndex: null, playing: false, queuedPlay: false });
    setJumpRequest(null);
    resumeTokenRef.current += 1;
    resumeAnchorRef.current = null;
    setInterjectSeed(null);
    setInterjectActive(false);
    interjectOpenRef.current = false;
    setResumeRequest(null);
    setResumeResult(null);
    setTabState(tabId, { lectureStarted: true, lecturePos: 0 });
  };

  const backToCover = () => {
    stopSpeech();
    setFollowState(createFollowSyncState());
    setPlaybackSync({ lineIndex: null, playing: false, queuedPlay: false });
    setJumpRequest(null);
    resumeTokenRef.current += 1;
    resumeAnchorRef.current = null;
    setInterjectSeed(null);
    setInterjectActive(false);
    interjectOpenRef.current = false;
    setResumeRequest(null);
    setResumeResult(null);
    setTabState(tabId, { lectureStarted: false, lecturePos: displayLine });
  };

  const toggleSpeech = () => {
    if (isQuizIsolationActive()) {
      if (ttsSupported) window.speechSynthesis.cancel();
      speakingRef.current = false;
      setSpeaking(false);
      return;
    }
    if (speaking) stopSpeech();
    else speakFrom(pos);
  };

  const handleExport = () => {
    if (!lecture) return;
    downloadText('朗读串讲（实验）讲稿.md', serializeLecture(lecture));
  };

  const handleRateChange = (rate: number) => {
    stopSpeech();
    updateLectureSettings({ rate });
  };

  const handleEmphasisChange = (emphasis: boolean) => {
    updateLectureSettings({ emphasis });
  };

  const handleTargetChange = (targetDurationSec: number) => {
    stopSpeech();
    openLecture(true, {
      targetDurationSec,
      rate: settings.rate,
      emphasis: settings.emphasis,
    });
  };

  const handleRecompose = () => {
    stopSpeech();
    openLecture(true, {
      targetDurationSec: settings.targetDurationSec,
      rate: settings.rate,
      emphasis: settings.emphasis,
    });
  };

  return (
    <div
      className="tab-scroll"
      ref={scrollRef}
      onScroll={handleScroll}
      onFocus={handleTabScrollFocus}
      onMouseUp={onMouseUp}
      onWheel={(e) => {
        const target = e.target as HTMLElement | null;
        if (
          target &&
          typeof target.closest === 'function' &&
          target.closest('.lecture-audio-player, .lecture-audio-details')
        ) {
          return;
        }
        detachFollowOnUserScroll();
      }}
      onTouchMove={() => detachFollowOnUserScroll()}
      onPointerDown={(e) => {
        keyboardFocusRef.current = false;
        if (e.target === e.currentTarget) detachFollowOnUserScroll();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Tab') keyboardFocusRef.current = true;
        if (
          ['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' '].includes(e.key)
        ) {
          const target = e.target as HTMLElement | null;
          if (
            target &&
            (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
          ) {
            return;
          }
          const isActivationKey = e.key === ' ' || e.key === 'Enter';
          const isInteractiveTarget = Boolean(
            target &&
              typeof target.closest === 'function' &&
              target.closest(
                'button, a, input, textarea, select, summary, option, [role="button"], [role="link"], [role="listitem"], [role="menuitem"], [role="tab"], [role="switch"], [contenteditable="true"], [tabindex]',
              ),
          );
          if (isActivationKey && isInteractiveTarget) return;
          detachFollowOnUserScroll();
        }
      }}
    >
      <div className="tab-page tab-page--reading lecture-page">
        {!lecture ? (
          <div className="emptystate">
            <p>
              {checkedCount > 0
                ? '还没有听讲稿。讲者甲拆解条件，讲者乙追问易错点，按简听、深讲、讨论、反驳编排成 3–5 分钟规则串讲。'
                : '左侧还没有勾选资料。先勾选至少一份讲义或笔记，再编排朗读串讲（实验）。'}
            </p>
            {checkedCount > 0 ? (
              <button type="button" className="btn btn-primary" onClick={() => openLecture(true)}>
                编排朗读串讲稿
              </button>
            ) : (
              <button type="button" className="btn" onClick={pickFiles}>
                导入资料
              </button>
            )}
          </div>
        ) : !started ? (
          <div className="lecture-cover">
            <div className="lecture-cover-meta">
              <span className="tag tag-sunken">朗读串讲（实验） · 规则串讲</span>
              <span className={provenanceTagClass(lecture.provenance)}>
                {provenanceLabel(lecture.provenance, {
                  createdAt: lecture.createdAt,
                  model: lecture.model,
                })}
              </span>
              {lecture.provenance !== 'live_ai' && lecture.settings?.serviceConnected === false && (
                <span className="tag tag-outline">未连接生成服务</span>
              )}
              <span className="t-meta mono">{formatDateTime(lecture.createdAt)}</span>
            </div>
            <h2 className="t-title lecture-cover-title">{lecture.title.replace(/^双人听讲/, '朗读串讲（实验）')}</h2>
            <p className="t-body">
              讲者甲负责拆解条件，讲者乙负责追问易错点；简听、深讲、讨论、反驳四类段落按顺序展开。可逐句核对原文。
            </p>
            <p className="lecture-honest-note t-meta" role="note">
              {honestLabel}
            </p>
            <div className="t-meta lecture-cover-info">
              依据：{lecture.docTitles.join('、')} · 共 <span className="mono">{lecture.lines.length}</span> 句 · 预计{' '}
              <span className="mono">{formatLectureDuration(estimatedSec)}</span>（<span className="mono">{Math.round(estimatedSec)}</span> 秒）
            </div>
            {lecture.durationNote && (
              <p className="lecture-duration-note t-meta">{lecture.durationNote}</p>
            )}
            <LectureSettingsBar
              settings={settings}
              onRateChange={handleRateChange}
              onTargetChange={handleTargetChange}
              onEmphasisChange={handleEmphasisChange}
            />
            <div className="cover-actions">
              <button type="button" className="btn btn-primary" onClick={startLecture}>
                <IconPlay size={16} />
                开始听讲
              </button>
              <button type="button" className="btn" onClick={handleRecompose}>
                重新编排
              </button>
              <button type="button" className="btn" onClick={handleExport}>
                导出讲稿
              </button>
            </div>
            <section className="lecture-proofread" aria-label="校对读法">
              <div className="lecture-proofread-head">
                <h3 className="t-panel-title">先校对读法</h3>
                <span className="t-meta">
                  共 <span className="mono">{lines.length}</span> 句
                  {editedReadCount > 0 ? ` · 已手动校对 ${editedReadCount} 句` : ' · 改完直接生效并随讲稿保存'}；朗读按每句读法逐句合成。
                </span>
              </div>
              <div className="lecture-proofread-list">
                {lines.map((line, i) => {
                  const label = line.segmentLabel ?? lectureSegmentLabel(line.segmentKind);
                  const readText = effectiveLineReadText(line, readOptions);
                  return (
                    <div key={line.id ?? i} className="lecture-proof-row">
                      <span className={`tag tag-sunken ${segmentClass(line.segmentKind)}`}>
                        {label}
                      </span>
                      <span className="speaker-tag" aria-label={`讲者${line.speaker}`}>
                        {line.speaker}
                      </span>
                      <div className="lecture-proof-body">
                        <p className="lecture-proof-text"><MathText text={line.text} /></p>
                        <label className="lecture-read-label">
                          <span className="t-meta">读法</span>
                          <input
                            type="text"
                            className="input lecture-read-input"
                            aria-label={`读法：第 ${i + 1} 句`}
                            value={readText}
                            onChange={(e) => setLectureLineRead(i, e.target.value)}
                          />
                        </label>
                        {line.readEdited && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm lecture-read-reset"
                            onClick={() => resetLectureLineRead(i)}
                          >
                            恢复自动读法
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          </div>
        ) : (
          <>
            <div className="lecture-head">
              <div className="lecture-head-left">
                <button type="button" className="btn btn-ghost btn-sm" onClick={backToCover}>
                  返回封面
                </button>
                <h2 className="t-section lecture-head-title">{lecture.title.replace(/^双人听讲/, '朗读串讲（实验）')}</h2>
              </div>
              <div className="lecture-head-right">
                <span className={provenanceTagClass(lecture.provenance)}>
                  {provenanceLabel(lecture.provenance, {
                    createdAt: lecture.createdAt,
                    model: lecture.model,
                  })}
                </span>
                <button type="button" className="btn btn-sm" onClick={handleExport}>
                  导出讲稿
                </button>
              </div>
            </div>
            <p className="lecture-honest-note t-meta" role="note">
              {honestLabel}
            </p>
            <LectureSettingsBar
              settings={settings}
              onRateChange={handleRateChange}
              onTargetChange={handleTargetChange}
              onEmphasisChange={handleEmphasisChange}
            />

            {interjectSeed && (
              <LectureInterjectPanel
                key={interjectSeed.id}
                seed={interjectSeed}
                docs={docs}
                chunks={chunks}
                audioAvailable={audioAvailable}
                resuming={resumePending}
                resumeResult={resumeResult}
                onReturnMain={handleReturnMain}
                onOpenCitation={(citation) => openReader(citation.docId, citation.chunkId)}
              />
            )}

            <div className="lecture-lines" role="list" aria-label="朗读串讲稿逐句列表">
              {lines.map((line, i) => {
                const current = i === displayLine;
                const isPlayingLine = playingLine === i;
                const label = line.segmentLabel ?? lectureSegmentLabel(line.segmentKind);
                const readText = effectiveLineReadText(line, readOptions);
                return (
                  <div
                    key={line.id ?? i}
                    ref={(el) => {
                      if (el) lineRefs.current.set(i, el);
                      else lineRefs.current.delete(i);
                    }}
                    role="listitem"
                    className={`lecture-line ${current ? 'is-current' : ''} ${isPlayingLine ? 'is-following' : ''} lecture-line--${line.segmentKind ?? 'legacy'}`}
                    tabIndex={0}
                    aria-current={current ? 'true' : undefined}
                    onClick={() => selectLine(i)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        selectLine(i);
                      }
                    }}
                  >
                    <span className={`tag tag-sunken ${segmentClass(line.segmentKind)}`}>
                      {label}
                    </span>
                    <span className="speaker-tag" aria-label={`讲者${line.speaker}`}>
                      {line.speaker}
                    </span>
                    <div className="lecture-line-body">
                      <p className="t-body lecture-line-text">
                        <LectureLineBody line={line} emphasisEnabled={settings.emphasis} />
                        {line.citation && (
                          <>
                            {' '}
                            <CitationChip
                              citation={line.citation}
                              onJump={(c) => {
                                stopSpeech();
                                openReader(c.docId, c.chunkId);
                              }}
                            />
                          </>
                        )}
                      </p>
                      {current && line.citation && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm lecture-line-return-source"
                          onClick={(e) => {
                            e.stopPropagation();
                            openLineSource(i);
                          }}
                          onKeyDown={(e) => e.stopPropagation()}
                          data-tip="在左侧资料中回到当前句的原句"
                        >
                          回原句
                        </button>
                      )}
                      {line.readEdited && (
                        <p className="t-meta lecture-line-read">读法：{readText}</p>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="lecture-controls">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => selectLine(Math.max(0, displayLine - 1))}
                disabled={displayLine <= 0}
              >
                上一句
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => selectLine(Math.min(lines.length - 1, displayLine + 1))}
                disabled={displayLine >= lines.length - 1}
              >
                下一句
              </button>
              <span className="t-meta lecture-pos">
                第 <span className="mono">{displayLine + 1}</span> / <span className="mono">{lines.length}</span> 句
                {' · '}预计 <span className="mono">{formatLectureDuration(estimatedSec)}</span>
                <span className="lecture-pos-help">。逐句稿显示文字和出处，播放和波形在上方。</span>
              </span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
