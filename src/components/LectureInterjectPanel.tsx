import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AUDIO_SYNTHESIS_DISCLOSURE,
  AUDIO_VOICE_PRESETS,
  requestSegmentAudio,
} from '../lib/lectureAudio';
import {
  INTERJECT_SYNTH_TIMEOUT_MS,
  InterjectBranchController,
  MicrophonePermissionGate,
  canReturnMain,
  interjectStatusText,
  saveInterjectSnapshot,
  type InterjectBranch,
  type InterjectChunkRef,
  type InterjectCitation,
  type InterjectDocRef,
  type InterjectRestoreResult,
  type MicPermissionState,
} from '../lib/lectureInterject';
import { isQuizIsolationActive, QUIZ_ISOLATION_EVENT } from '../lib/quizIsolation';
import type { LectureResumeResult } from './LectureAudioPlayer';

// 仅在此处封装浏览器麦克风授权适配器；它只会在用户点击授权按钮时被 gate 调用，拿到权限后立即释放音轨，不录音、不上传
async function requestBrowserMicrophonePermission(): Promise<'granted' | 'denied' | 'unavailable'> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== 'function'
  ) {
    return 'unavailable';
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    return 'granted';
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    if (name === 'NotFoundError' || name === 'NotSupportedError' || name === 'OverconstrainedError') {
      return 'unavailable';
    }
    if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
      return 'denied';
    }
    return 'denied';
  }
}

export function LectureInterjectPanel({
  seed,
  docs,
  chunks,
  audioAvailable,
  resuming = false,
  resumeResult = null,
  onStateChange,
  onReturnMain,
  onOpenCitation,
}: {
  seed: InterjectBranch;
  docs: InterjectDocRef[];
  chunks: InterjectChunkRef[];
  audioAvailable: boolean;
  resuming?: boolean;
  resumeResult?: LectureResumeResult | null;
  onStateChange?: (branch: InterjectBranch) => void;
  onReturnMain: (branch: InterjectBranch) => void;
  onOpenCitation?: (citation: InterjectCitation) => void;
}) {
  const controllerRef = useRef<InterjectBranchController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new InterjectBranchController(seed);
  }
  const [branch, setBranch] = useState<InterjectBranch>(() => controllerRef.current!.getState());
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [answerAudioPaused, setAnswerAudioPaused] = useState(true);
  const mountedRef = useRef(true);
  const gateRef = useRef<MicrophonePermissionGate | null>(null);
  if (!gateRef.current) {
    // 门控默认不触碰麦克风；只有用户主动点击“请求麦克风授权”才执行适配器
    gateRef.current = new MicrophonePermissionGate(() => requestBrowserMicrophonePermission());
  }
  const synthTimerRef = useRef<number | null>(null);
  const synthAbortRef = useRef<AbortController | null>(null);
  const answerAudioRef = useRef<HTMLAudioElement | null>(null);
  const answerUrlRef = useRef<string | null>(null);
  const audioTokenRef = useRef<number | null>(null);

  const syncBranch = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    const next = controller.getState();
    setBranch(next);
    onStateChange?.(next);
  }, [onStateChange]);

  const clearSynthTimer = useCallback(() => {
    if (synthTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(synthTimerRef.current);
    }
    synthTimerRef.current = null;
  }, []);

  const abortSynth = useCallback(() => {
    clearSynthTimer();
    if (synthAbortRef.current) {
      try {
        synthAbortRef.current.abort();
      } catch {
        // 忽略取消异常
      }
      synthAbortRef.current = null;
    }
  }, [clearSynthTimer]);

  const stopAnswerAudio = useCallback(() => {
    const audio = answerAudioRef.current;
    if (audio) {
      try {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      } catch {
        // 忽略媒体清理异常
      }
    }
    audioTokenRef.current = null;
    setAnswerAudioPaused(true);
  }, []);

  const revokeAnswerUrl = useCallback(() => {
    if (answerUrlRef.current) {
      try {
        URL.revokeObjectURL(answerUrlRef.current);
      } catch {
        // 忽略撤销失败
      }
      answerUrlRef.current = null;
    }
    setAudioUrl(null);
    setAnswerAudioPaused(true);
  }, []);

  // 独立保存：每次问题/核源/合成/折叠变化后按讲稿 id 单独落盘，不覆盖其他讲稿支线
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      saveInterjectSnapshot(window.localStorage, branch);
    } catch {
      // 本地存储不可用时保持内存态，不阻断支线
    }
  }, [branch]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearSynthTimer();
      if (synthAbortRef.current) {
        try {
          synthAbortRef.current.abort();
        } catch {
          // 忽略卸载取消异常
        }
        synthAbortRef.current = null;
      }
      try {
        answerAudioRef.current?.pause();
      } catch {
        // 忽略卸载暂停异常
      }
      if (answerUrlRef.current) {
        try {
          URL.revokeObjectURL(answerUrlRef.current);
        } catch {
          // 忽略撤销失败
        }
        answerUrlRef.current = null;
      }
    };
  }, [clearSynthTimer]);

  // 播完/回正篇回调到达：恢复支线状态并折叠，原文字短答仍可展开查看
  useEffect(() => {
    if (!resumeResult) return;
    const controller = controllerRef.current;
    if (!controller) return;
    if (controller.getState().phase === 'restored') return;
    const { token: _token, ...restored } = resumeResult;
    const result: InterjectRestoreResult = restored;
    controller.restore(result);
    syncBranch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resumeResult?.token]);

  // 浏览器限制自动播放时保持 ready，由用户点击播放控件继续，不伪造已播放
  useEffect(() => {
    if (!audioUrl) return;
    const audio = answerAudioRef.current;
    if (!audio) return;
    if (isQuizIsolationActive()) return;
    void audio.play().catch(() => {
      // 保持就绪，等待用户主动点击播放
    });
  }, [audioUrl]);

  const handleRequestMic = useCallback(async () => {
    const controller = controllerRef.current;
    if (!controller) return;
    const current = controller.getState();
    if (current.mic === 'requesting' || current.mic === 'granted') return;
    controller.setMic('requesting');
    syncBranch();
    let state: MicPermissionState = 'unavailable';
    try {
      state = gateRef.current ? await gateRef.current.requestByUserAction() : 'unavailable';
    } catch {
      state = 'denied';
    }
    if (!mountedRef.current) return;
    controller.setMic(state);
    syncBranch();
  }, [syncBranch]);

  const handleQuestionChange = useCallback(
    (value: string) => {
      const controller = controllerRef.current;
      if (!controller) return;
      controller.setQuestion(value);
      syncBranch();
    },
    [syncBranch],
  );

  const handleToggleCollapsed = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    controller.toggleCollapsed();
    syncBranch();
  }, [syncBranch]);

  const handleSubmit = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    if (isQuizIsolationActive()) return;
    abortSynth();
    stopAnswerAudio();
    revokeAnswerUrl();
    controller.submitAnswer({ docs, chunks });
    syncBranch();
  }, [abortSynth, chunks, docs, revokeAnswerUrl, stopAnswerAudio, syncBranch]);

  const handleCancel = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    abortSynth();
    stopAnswerAudio();
    revokeAnswerUrl();
    controller.cancel();
    syncBranch();
  }, [abortSynth, revokeAnswerUrl, stopAnswerAudio, syncBranch]);

  const handleSynth = useCallback(async () => {
    const controller = controllerRef.current;
    if (!controller) return;
    const state = controller.getState();
    if (!state.answer || state.answer.status !== 'answered') return;
    if (state.phase === 'canceled' || state.phase === 'restored') return;
    if (isQuizIsolationActive()) return;
    abortSynth();
    stopAnswerAudio();
    revokeAnswerUrl();
    if (!audioAvailable) {
      const token = controller.beginSynth();
      controller.synthFailed(token, '未连接语音服务');
      syncBranch();
      return;
    }
    const token = controller.beginSynth();
    syncBranch();
    const abort = new AbortController();
    synthAbortRef.current = abort;
    synthTimerRef.current = window.setTimeout(() => {
      if (synthAbortRef.current === abort) synthAbortRef.current = null;
      const timedOut = controller.synthTimeout(token);
      try {
        abort.abort();
      } catch {
        // 忽略超时取消异常
      }
      if (timedOut) syncBranch();
    }, INTERJECT_SYNTH_TIMEOUT_MS);
    try {
      const result = await requestSegmentAudio(state.answer.text, AUDIO_VOICE_PRESETS[0], {
        signal: abort.signal,
      });
      if (!mountedRef.current) return;
      clearSynthTimer();
      if (synthAbortRef.current === abort) synthAbortRef.current = null;
      const url = URL.createObjectURL(new Blob([result.bytes], { type: result.contentType }));
      // 超时/取消/已被新请求取代：迟到结果直接忽略，不覆盖当前状态
      if (!controller.synthReady(token, { fromCache: result.fromCache })) {
        URL.revokeObjectURL(url);
        return;
      }
      answerUrlRef.current = url;
      audioTokenRef.current = token;
      setAudioUrl(url);
      syncBranch();
    } catch (error) {
      if (!mountedRef.current) return;
      clearSynthTimer();
      if (synthAbortRef.current === abort) synthAbortRef.current = null;
      const name = (error as { name?: string } | null)?.name;
      if (abort.signal.aborted || name === 'AbortError') return;
      const message = error instanceof Error ? error.message : '语音合成失败';
      if (controller.synthFailed(token, message)) syncBranch();
    }
  }, [abortSynth, audioAvailable, clearSynthTimer, revokeAnswerUrl, stopAnswerAudio, syncBranch]);

  const handleAnswerPlay = useCallback(() => {
    setAnswerAudioPaused(false);
    const controller = controllerRef.current;
    const token = audioTokenRef.current;
    if (!controller || token === null) return;
    if (isQuizIsolationActive()) {
      answerAudioRef.current?.pause();
      return;
    }
    if (controller.markPlaying(token)) syncBranch();
  }, [syncBranch]);

  const handleAnswerEnded = useCallback(() => {
    setAnswerAudioPaused(true);
    const controller = controllerRef.current;
    const token = audioTokenRef.current;
    if (!controller || token === null) return;
    if (!controller.markEnded(token)) return;
    syncBranch();
    const state = controller.getState();
    if (state.phase === 'answered' && canReturnMain(state)) {
      abortSynth();
      stopAnswerAudio();
      revokeAnswerUrl();
      onReturnMain(state);
    }
  }, [abortSynth, onReturnMain, revokeAnswerUrl, stopAnswerAudio, syncBranch]);

  const handleToggleAnswerPlayback = useCallback(() => {
    const audio = answerAudioRef.current;
    if (!audio) return;
    if (audio.paused) void audio.play().catch(() => {});
    else audio.pause();
  }, []);

  const handleReturnMain = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    const state = controller.getState();
    if (state.phase === 'restored' || resuming) return;
    abortSynth();
    stopAnswerAudio();
    revokeAnswerUrl();
    if (state.synth.status === 'pending') controller.cancel();
    onReturnMain(controller.getState());
  }, [abortSynth, onReturnMain, resuming, revokeAnswerUrl, stopAnswerAudio]);

  // 闭卷隔离：立即停掉短答音频、取消在途合成，不自动续播正篇
  useEffect(() => {
    const onIsolation = () => {
      if (!isQuizIsolationActive()) return;
      abortSynth();
      stopAnswerAudio();
      revokeAnswerUrl();
      const controller = controllerRef.current;
      if (controller) {
        controller.cancel();
        syncBranch();
      }
    };
    window.addEventListener(QUIZ_ISOLATION_EVENT, onIsolation);
    return () => window.removeEventListener(QUIZ_ISOLATION_EVENT, onIsolation);
  }, [abortSynth, revokeAnswerUrl, stopAnswerAudio, syncBranch]);

  const answer = branch.answer;
  const canSynthesize =
    Boolean(answer && answer.status === 'answered') &&
    (branch.phase === 'answered' || branch.phase === 'timeout' || branch.phase === 'synth_failed');
  const synthBusy =
    branch.synth.status === 'pending' ||
    branch.synth.status === 'ready' ||
    branch.synth.status === 'playing' ||
    branch.synth.status === 'ended';
  const askDisabled = branch.phase === 'restored';
  const statusLine = resuming ? '正在回原处…（从暂停的片段与秒数续播）' : interjectStatusText(branch);

  return (
    <section
      className="lecture-interject"
      aria-label="插话支线（正篇已暂停，独立快照）"
      data-interject-id={branch.id}
    >
      <div className="lecture-interject-head">
        <div className="lecture-interject-head-main">
          <span className="tag tag-accent">插话支线</span>
          <span className="t-meta">
            第 <span className="mono">{branch.anchor.lineIndex + 1}</span> 句 · 片段{' '}
            <span className="mono">{branch.anchor.segmentIndex + 1}</span> ·{' '}
            <span className="mono">{branch.anchor.localTimeSec.toFixed(2)}</span> 秒（全局{' '}
            <span className="mono">{branch.anchor.globalTimeSec.toFixed(2)}</span> 秒）
          </span>
          <span className="tag tag-sunken">
            快照 {branch.checkedDocs.length || branch.checkedDocIds.length} 份资料
          </span>
          <span className="tag tag-sunken">
            暂停响应 <span className="mono">{Math.round(branch.anchor.pauseLatencyMs)}</span> ms
            {branch.anchor.withinBudget ? ' · 100ms 内' : ' · 超出 100ms 预算'}
          </span>
          <span className="t-meta lecture-interject-head-line">{branch.currentLine.text}</span>
        </div>
        <div className="lecture-interject-head-actions">
          <button type="button" className="btn btn-sm" onClick={handleToggleCollapsed}>
            {branch.collapsed ? '展开支线' : '折叠支线'}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={handleReturnMain}
            disabled={resuming || branch.phase === 'restored'}
          >
            {resuming ? '正在回原处…' : '回正篇'}
          </button>
        </div>
      </div>
      <p className="t-meta lecture-interject-status" role="status">
        {statusLine}
      </p>

      <div className="lecture-interject-body" hidden={branch.collapsed}>
          <div className="lecture-interject-snapshot">
            <p className="t-meta">暂停时的当前句（独立快照，不随讲稿与翻页变化）</p>
            <p className="t-body lecture-interject-sentence">{branch.currentLine.text}</p>
            <p className="t-meta lecture-interject-scope">
              勾选快照：
              {branch.checkedDocs.length > 0
                ? branch.checkedDocs.map((doc) => `《${doc.title}》`).join('、')
                : `已勾选 ${branch.checkedDocIds.length} 份资料（标题未找到）`}
              {' · '}之后改勾选不影响本支线核源。
            </p>
          </div>

          <div className="lecture-interject-ask">
            <label className="t-meta" htmlFor={`interject-question-${branch.id}`}>
              文字提问（默认文字输入，不开麦、不录音）
            </label>
            <textarea
              id={`interject-question-${branch.id}`}
              className="textarea lecture-interject-input"
              aria-label="插话问题（默认文字输入）"
              placeholder="就当前句提问，只按暂停时勾选的资料快照核源短答…"
              rows={2}
              value={branch.question}
              disabled={askDisabled}
              onChange={(e) => handleQuestionChange(e.target.value)}
            />
            <div className="lecture-interject-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={handleSubmit}
                disabled={askDisabled || !branch.question.trim()}
              >
                短答核源
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => void handleRequestMic()}
                disabled={branch.mic === 'requesting' || branch.mic === 'granted'}
              >
                {branch.mic === 'requesting'
                  ? '等待授权…'
                  : branch.mic === 'granted'
                    ? '麦克风已授权'
                    : '请求麦克风授权（可选）'}
              </button>
              {branch.phase !== 'canceled' && branch.phase !== 'restored' && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={handleCancel}>
                  取消插话
                </button>
              )}
            </div>
            <p className="t-meta lecture-interject-mic-note">{branch.micNotice}</p>
          </div>

          {answer && (
            <div className="lecture-interject-answer-block">
              <div className="lecture-interject-answer-head">
                <span className="tag tag-sunken">
                  {answer.status === 'answered' ? '已核源短答' : '缺证拒编'}
                </span>
                <span className="t-meta">{answer.note}</span>
              </div>
              <p className="t-body lecture-interject-answer">{answer.text}</p>
              {answer.citations.length > 0 && (
                <ul className="lecture-interject-citations">
                  {answer.citations.map((citation) => (
                    <li key={`${citation.chunkId}-${citation.index}`} className="lecture-interject-citation">
                      <span className="tag tag-sunken mono">〔{citation.index}〕</span>
                      <span className="t-meta">
                        《{citation.docTitle}》
                        {citation.heading ? ` · ${citation.heading}` : ''}
                      </span>
                      <span className="t-meta lecture-interject-quote">“{citation.quote}”</span>
                      {onOpenCitation && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => onOpenCitation(citation)}
                        >
                          回原句
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              {answer.status === 'answered' && (
                <div className="lecture-interject-audio-block">
                  <div className="lecture-interject-audio-head">
                    <span className="t-meta">
                      插话短答合成语音 · 非真人录音（预置音色，绝不冒充真人）
                    </span>
                    <span className="tag tag-sunken">{AUDIO_SYNTHESIS_DISCLOSURE}</span>
                  </div>
                  <p className="t-meta">{branch.synth.disclosure}</p>
                  <div className="lecture-interject-actions">
                    {canSynthesize && !synthBusy && (
                      <button type="button" className="btn btn-sm" onClick={() => void handleSynth()}>
                        {branch.phase === 'timeout' || branch.phase === 'synth_failed'
                          ? '重试合成语音'
                          : '合成短答语音'}
                      </button>
                    )}
                    {audioUrl && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={handleToggleAnswerPlayback}
                      >
                        {answerAudioPaused ? '播放短答语音' : '暂停短答语音'}
                      </button>
                    )}
                  </div>
                  {audioUrl && (
                    <audio
                      ref={answerAudioRef}
                      className="lecture-interject-audio-element"
                      controls
                      src={audioUrl}
                      aria-label="插话短答合成语音（非真人录音）"
                      onPlay={handleAnswerPlay}
                      onPause={() => setAnswerAudioPaused(true)}
                      onEnded={handleAnswerEnded}
                    />
                  )}
                </div>
              )}
            </div>
          )}

          <p className="t-meta lecture-interject-foot">
            取消、语音超时、迟到回调或合成失败时，文字短答都会保留；也可随时点“回正篇”从暂停处续播。
          </p>
      </div>
    </section>
  );
}
