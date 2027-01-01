import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { downloadBlob, downloadText } from '../../lib/export';
import { formatDateTime, provenanceLabel, provenanceTagClass } from '../../lib/provenance';
import {
  VIDEO_DRAFT_LABEL,
  VIDEO_DRAFT_REASON_TEXT,
  VIDEO_EXPORT_NOTICE,
  applyVideoExportResult,
  attachVideoNarration,
  buildApprovedFixtureNarration,
  formatVideoTime,
  markVideoOverviewDraft,
  prepareVideoStoryboardExport,
  resolveVideoExportOutcome,
  serializeVideoTimelineMarkdown,
  validateVideoNarration,
  videoStatusLabel,
  videoTimelineEndSec,
  wavDurationSecFromBytes,
} from '../../lib/videoOverview';
import { VideoEncodeError, encodeVideoOverview } from '../../lib/videoEncode';
import type {
  VideoDraftReason,
  VideoNarrationInfo,
  VideoOverviewArtifact,
} from '../../lib/types';
import { useXunye } from '../../state/XunyeContext';
import { useTabScroll } from './useTabScroll';

interface PendingNarration {
  name: string;
  mimeType: string;
  bytes: ArrayBuffer;
  durationSec: number;
}

function mapEncodeErrorToReason(code: string): VideoDraftReason {
  if (code === 'cancelled') return 'cancelled';
  if (code === 'playback_unverified') return 'playback_unverified';
  if (code === 'unauthorized_audio') return 'unauthorized_audio';
  if (code === 'narration_bytes_missing') return 'narration_bytes_missing';
  if (code === 'encoder_unavailable') return 'encoder_unavailable';
  return 'encode_failed';
}

export function VideoOverviewTab({ tabId }: { tabId: string }) {
  const {
    videoOverviews,
    activeVideoId,
    generateVideoOverview,
    updateVideoOverview,
    mutateWs,
    showToast,
  } = useXunye();
  const { ref: scrollRef, onScroll } = useTabScroll(tabId);
  const active =
    videoOverviews.find((item) => item.id === activeVideoId) ?? videoOverviews[0] ?? null;
  const [narration, setNarration] = useState<{ info: VideoNarrationInfo; bytes: ArrayBuffer } | null>(null);
  const [pending, setPending] = useState<PendingNarration | null>(null);
  const [busy, setBusy] = useState<{ stage: string; elapsedSec: number; totalSec: number } | null>(null);
  const [notice, setNotice] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setNarration(null);
    setPending(null);
    setBusy(null);
    setNotice('');
    abortRef.current?.abort();
    abortRef.current = null;
  }, [active?.id]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  const replaceActive = (next: VideoOverviewArtifact) => {
    updateVideoOverview(next);
  };

  const authorizedInfo =
    active?.narration && validateVideoNarration(active.narration).ok ? active.narration : null;
  const hasLoadedNarrationBytes = Boolean(
    authorizedInfo && narration && narration.info.id === authorizedInfo.id,
  );

  const handleFixtureNarration = () => {
    if (!active || busy) return;
    const duration = Math.max(2, Math.ceil(videoTimelineEndSec(active) * 10) / 10);
    const fixture = buildApprovedFixtureNarration(duration);
    setNarration(fixture);
    setPending(null);
    const next = attachVideoNarration(active, fixture.info, Date.now());
    replaceActive(next);
    setNotice('已接入获准样音旁白（本地合成测试音，非真人录音）；尚未合成视频，当前仍标「分镜草稿 · 视频合成未过」。');
    showToast('已接入获准样音旁白，尚未合成视频');
  };

  const handleNarrationFile = async (event: ChangeEvent<HTMLInputElement>) => {
    if (!active) return;
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size <= 0) {
      showToast('所选旁白音频为空，未接入');
      return;
    }
    try {
      const bytes = await file.arrayBuffer();
      const parsedDuration = wavDurationSecFromBytes(bytes);
      const durationSec =
        parsedDuration && parsedDuration > 0
          ? parsedDuration
          : Math.max(2, Math.ceil(videoTimelineEndSec(active) * 10) / 10);
      setPending({
        name: file.name,
        mimeType: file.type || 'audio/wav',
        bytes,
        durationSec,
      });
      setNotice('已读取本地音频，请确认已获准使用后再接入旁白；未确认前不会接入。');
    } catch {
      showToast('读取本地旁白文件失败，未接入');
    }
  };

  const handleConfirmNarration = () => {
    if (!active || !pending || busy) return;
    const info: VideoNarrationInfo = {
      id: `narr-local-${Date.now()}`,
      name: pending.name,
      mimeType: pending.mimeType,
      durationSec: pending.durationSec,
      byteLength: pending.bytes.byteLength,
      disclosure: '用户提供并经确认获准使用的本地旁白 · 未调用在线语音',
      authorization: {
        authorized: true,
        basis: '用户在本机确认已获准使用该本地音频作为旁白',
        license: '用户自备本地素材',
        synthetic: false,
      },
    };
    const check = validateVideoNarration(info);
    if (!check.ok) {
      showToast(check.reason ?? '旁白校验未通过');
      return;
    }
    setNarration({ info, bytes: pending.bytes });
    setPending(null);
    replaceActive(attachVideoNarration(active, info, Date.now()));
    setNotice('已接入获准旁白（本地音频）；尚未合成视频，当前仍标「分镜草稿 · 视频合成未过」。');
    showToast('已接入获准旁白');
  };

  const handleExportVideo = async () => {
    if (!active || busy) return;
    if (!authorizedInfo || !hasLoadedNarrationBytes || !narration) {
      const reason: VideoDraftReason = !active.narration
        ? 'no_authorized_audio'
        : !authorizedInfo
          ? 'unauthorized_audio'
          : 'narration_bytes_missing';
      replaceActive(markVideoOverviewDraft(active, reason, Date.now()));
      const msg = `${VIDEO_DRAFT_LABEL}：${VIDEO_DRAFT_REASON_TEXT[reason]}，未合成视频，已保存图文分镜草稿。`;
      setNotice(msg);
      showToast(VIDEO_DRAFT_LABEL);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    const total = Math.max(1.5, videoTimelineEndSec(active));
    setBusy({ stage: '准备本地合成', elapsedSec: 0, totalSec: total });
    setNotice('');
    try {
      const result = await encodeVideoOverview({
        artifact: active,
        narration: { info: authorizedInfo, bytes: narration.bytes },
        signal: controller.signal,
        onProgress: (progress) => setBusy(progress),
      });
      const meta = {
        mimeType: result.mimeType,
        fileName: result.fileName,
        byteLength: result.blob.size,
        durationSec: result.durationSec,
        width: result.width,
        height: result.height,
        hasAudio: result.hasAudio,
        createdAt: Date.now(),
      };
      const outcome = resolveVideoExportOutcome({
        hasNarration: true,
        narrationAuthorized: true,
        encoderAvailable: true,
        encodeSucceeded: true,
        playbackVerified: true,
      });
      const next = applyVideoExportResult(
        active,
        {
          status: outcome.status,
          draftReason: outcome.draftReason,
          video: meta,
          narration: authorizedInfo,
        },
        Date.now(),
      );
      replaceActive(next);
      if (next.status === 'video_ready') {
        downloadBlob(result.fileName, result.blob);
        setNotice('已导出本地可播放 WebM 视频概览（含获准旁白音轨），逐段来源见画面页脚与证据索引。');
        showToast('已导出本地可播放视频概览');
      } else {
        const msg = `${VIDEO_DRAFT_LABEL}：${VIDEO_DRAFT_REASON_TEXT[next.draftReason ?? 'encode_failed']}`;
        setNotice(msg);
        showToast(VIDEO_DRAFT_LABEL);
      }
    } catch (err) {
      const reason = mapEncodeErrorToReason(err instanceof VideoEncodeError ? err.code : 'encode_failed');
      const next = markVideoOverviewDraft(active, reason, Date.now());
      replaceActive(next);
      const detail = err instanceof Error ? err.message : '本地编码异常';
      setNotice(`${VIDEO_DRAFT_LABEL}：${VIDEO_DRAFT_REASON_TEXT[reason]}（${detail}）`);
      showToast(VIDEO_DRAFT_LABEL);
    } finally {
      setBusy(null);
      abortRef.current = null;
    }
  };

  const handleCancelEncode = () => {
    abortRef.current?.abort();
    setBusy((prev) => (prev ? { ...prev, stage: '正在取消本地合成…' } : prev));
  };

  const handleExportStoryboard = () => {
    if (!active) return;
    const prepared = prepareVideoStoryboardExport(active);
    if (!prepared.ok) {
      showToast(`导出前回读未通过：${prepared.check.issues[0] ?? '请先检查分镜内容'}`);
      return;
    }
    downloadText(prepared.filename, prepared.html, 'text/html;charset=utf-8');
    showToast('已导出图文分镜离线 HTML（随当前状态标注）');
  };

  const handleExportTimeline = () => {
    if (!active) return;
    const name = active.title.replace(/[\\/:*?"<>|\s·]+/g, '_').slice(0, 40) || '视频概览';
    downloadText(`${name}_章节时间轴.md`, serializeVideoTimelineMarkdown(active), 'text/markdown;charset=utf-8');
    showToast('已导出章节时间轴 Markdown（含同步字幕与证据索引）');
  };

  return (
    <div className="tab-scroll" ref={scrollRef} onScroll={onScroll}>
      <div className="tab-page video-page" data-video-page-root="true">
        {!active ? (
          <div className="emptystate">
            <p>还没有视频概览。用已勾选资料复用已核验证据，生成章节时间轴、同步中文字幕、图表分镜与本地视频。</p>
            <button
              type="button"
              className="btn btn-primary"
              data-video-create="true"
              onClick={generateVideoOverview}
            >
              新建视频概览
            </button>
          </div>
        ) : (
          <>
            <div className="doc-toolbar">
              <div className="doc-toolbar-meta">
                <span className={provenanceTagClass(active.provenance)}>
                  {provenanceLabel(active.provenance, { createdAt: active.createdAt })}
                </span>
                <span className="t-meta mono">{formatDateTime(active.updatedAt)}</span>
              </div>
              <div className="doc-toolbar-actions">
                {videoOverviews.length > 1 && (
                  <select
                    className="input report-select"
                    aria-label="选择视频概览"
                    value={active.id}
                    onChange={(event) =>
                      mutateWs((prev) => ({ ...prev, activeVideoId: event.target.value }))
                    }
                  >
                    {videoOverviews.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.title}
                      </option>
                    ))}
                  </select>
                )}
                <button type="button" className="btn btn-sm" onClick={generateVideoOverview}>
                  新建
                </button>
              </div>
            </div>

            <div
              className={`video-status-banner ${active.status === 'video_ready' ? 'is-ready' : 'is-draft'}`}
              data-video-status={active.status}
              data-video-draft-reason={active.draftReason ?? ''}
            >
              <div className="video-status-head">
                <h2 className="video-title">{active.title}</h2>
                <span className={`tag ${active.status === 'video_ready' ? 'tag-ok' : 'tag-mark'}`}>
                  {videoStatusLabel(active)}
                </span>
              </div>
              <p className="t-small">
                {active.status === 'video_ready'
                  ? '本地视频概览已通过真实可播放回验；每章字幕、图表分镜与来源角标一一对应。'
                  : `视频合成未过：${VIDEO_DRAFT_REASON_TEXT[active.draftReason ?? 'no_authorized_audio']}。当前仅可导出图文分镜草稿，不会声称视频已完成。`}
              </p>
              <p className="t-meta">
                来源标识：{provenanceLabel(active.provenance, { createdAt: active.createdAt })} · 生成标识：艾老师 · 本地规则编排 · 未调用在线模型 · 未调用付费语音
              </p>
              <p className="t-meta">{VIDEO_EXPORT_NOTICE}</p>
            </div>

            {notice && (
              <p className="video-notice" role="status" data-video-notice="true">
                {notice}
              </p>
            )}

            <div className="video-toolbar">
              <button
                type="button"
                className="btn btn-sm"
                data-video-export-storyboard="true"
                onClick={handleExportStoryboard}
              >
                导出图文分镜（离线 HTML）
              </button>
              <button
                type="button"
                className="btn btn-sm"
                data-video-export-timeline="true"
                onClick={handleExportTimeline}
              >
                导出时间轴（Markdown）
              </button>
            </div>

            <section className="video-block" data-video-narration-section="true">
              <h3 className="video-block-title">获准旁白音轨</h3>
              <p className="t-small">
                没有授权音轨、编码失败或只能导出文字时，一律标「{VIDEO_DRAFT_LABEL}」，不伪造音轨。可接入本地自创合成测试样音，或导入你本人确认已获准使用的本地音频。
              </p>
              <p
                className="video-narration-status"
                data-video-narration-status={
                  authorizedInfo ? (hasLoadedNarrationBytes ? 'authorized' : 'authorized_bytes_missing') : 'none'
                }
              >
                {authorizedInfo ? (
                  <>
                    已接入获准旁白：{authorizedInfo.name} · 授权依据：{authorizedInfo.authorization.basis}（
                    {authorizedInfo.authorization.license}）· {authorizedInfo.disclosure}
                    {!hasLoadedNarrationBytes && ' · 音频字节未随学习本持久化，请重新接入后再合成视频。'}
                  </>
                ) : (
                  '尚未接入获准旁白：当前不会合成视频音轨。'
                )}
              </p>
              <div className="video-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  data-video-use-fixture-narration="true"
                  onClick={handleFixtureNarration}
                  disabled={Boolean(busy)}
                >
                  接入获准样音旁白（本地合成测试音）
                </button>
                <label className="btn btn-sm video-file-label">
                  导入本地获准旁白音频
                  <input
                    ref={fileRef}
                    type="file"
                    accept="audio/*,.wav"
                    className="video-file-input"
                    data-video-narration-file="true"
                    onChange={(event) => void handleNarrationFile(event)}
                    disabled={Boolean(busy)}
                  />
                </label>
                {pending && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-video-confirm-narration="true"
                    onClick={handleConfirmNarration}
                    disabled={Boolean(busy)}
                  >
                    确认已获准使用该旁白（{pending.name}）
                  </button>
                )}
              </div>
              <p className="t-meta">
                旁白样音为项目内自创合成测试音（非真人录音）；导入音频需你本人确认已获准使用，页面关闭后不保留音频字节。
              </p>
            </section>

            <section className="video-block" data-video-export-section="true">
              <h3 className="video-block-title">本地视频概览导出</h3>
              <p className="t-small">
                使用浏览器本地 Canvas 分镜帧与获准旁白音轨合成真实可播放 WebM 本地视频；画面页脚逐段标注证据角标与来源版本，逐段可查来源。
              </p>
              {busy ? (
                <div className="video-stage" role="status" data-video-encode-stage="true">
                  <span className="t-small">
                    {busy.stage} · <span className="mono">{busy.elapsedSec.toFixed(1)}</span> /{' '}
                    <span className="mono">{busy.totalSec.toFixed(1)}</span> 秒
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-video-cancel-encode="true"
                    onClick={handleCancelEncode}
                  >
                    取消合成
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  data-video-export-video="true"
                  onClick={() => void handleExportVideo()}
                >
                  合成并导出本地视频（WebM）
                </button>
              )}
              {active.video && (
                <p className="t-meta" data-video-meta="true">
                  本地视频文件：<span className="mono">{active.video.fileName}</span> ·{' '}
                  <span className="mono">{active.video.mimeType}</span> ·{' '}
                  <span className="mono">
                    {active.video.width}×{active.video.height}
                  </span>{' '}
                  · <span className="mono">{active.video.durationSec.toFixed(1)}</span> 秒 ·{' '}
                  <span className="mono">
                    {Math.max(1, Math.round(active.video.byteLength / 1024))}
                  </span>{' '}
                  KB · 含获准旁白音轨
                </p>
              )}
            </section>

            <section className="video-block" data-video-timeline="true">
              <h3 className="video-block-title">章节时间轴 · 同步中文字幕 · 图表分镜</h3>
              <ol className="video-timeline">
                {active.chapters.map((chapter) => {
                  const entry = active.evidence.find((item) => item.index === chapter.evidenceIndex);
                  const maxValue = Math.max(
                    ...chapter.chart.items.map((item) => Math.abs(item.numericValue ?? 0)),
                    1,
                  );
                  return (
                    <li
                      key={chapter.id}
                      className="video-chapter"
                      data-video-chapter={chapter.index}
                      data-video-source={chapter.evidenceIndex}
                    >
                      <div className="video-chapter-head">
                        <span className="mono">
                          {formatVideoTime(chapter.startSec)}–{formatVideoTime(chapter.endSec)}
                        </span>
                        <span className="tag tag-sunken">{chapter.kicker}</span>
                      </div>
                      <h4 className="video-chapter-title">{chapter.title}</h4>
                      <div className="video-subtitles">
                        {chapter.cues.map((cue) => (
                          <p
                            key={cue.index}
                            className="video-subtitle-row"
                            data-video-subtitle={cue.index}
                          >
                            <span className="mono">
                              {formatVideoTime(cue.startSec)}–{formatVideoTime(cue.endSec)}
                            </span>
                            <span>{cue.text}</span>
                            <span className="mono video-cite">[{cue.evidenceIndex}]</span>
                          </p>
                        ))}
                      </div>
                      <div className="video-chart-box" data-video-chart={chapter.chart.kind}>
                        <div className="video-chart-title">{chapter.chart.title}</div>
                        {chapter.chart.kind === 'bar' ? (
                          <div className="video-bars">
                            {chapter.chart.items.map((item, idx) => (
                              <div key={`${item.label}-${idx}`} className="video-bar-row">
                                <span className="video-bar-label">{item.label}</span>
                                <span className="video-bar-track">
                                  <span
                                    className="video-bar-fill"
                                    style={{
                                      width: `${Math.max(4, Math.round(((Math.abs(item.numericValue ?? 0) || 1) / maxValue) * 100))}%`,
                                    }}
                                  />
                                </span>
                                <span className="mono video-bar-value">
                                  {item.value} [{item.evidenceIndex}]
                                </span>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <ul className="video-card-list">
                            {chapter.chart.items.map((item, idx) => (
                              <li key={`${item.label}-${idx}`} className="video-card-row">
                                <strong>{item.label}</strong>
                                <span>{item.text}</span>
                                <span className="mono video-cite">[{item.evidenceIndex}]</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <p className="video-source-line" data-video-source={chapter.evidenceIndex}>
                        来源：{chapter.sourceLabel} · revisionId {entry?.revisionId ?? ''} · 证据角标 [
                        {chapter.evidenceIndex}] · 逐段可查来源
                      </p>
                    </li>
                  );
                })}
              </ol>
            </section>

            <section className="video-block" data-video-evidence-index="true">
              <h3 className="video-block-title">证据索引 · 逐段可查来源</h3>
              <ol className="video-evidence-list">
                {active.evidence.map((entry) => (
                  <li key={entry.index} data-video-evidence={entry.index}>
                    <span className="mono">[{entry.index}]</span> 《{entry.docTitle}》 v{entry.revisionNo} ·
                    revisionId <span className="mono">{entry.revisionId}</span> ·{' '}
                    {entry.locator || entry.heading}
                    {entry.quote ? ` · ${entry.quote}` : ''}
                  </li>
                ))}
              </ol>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
