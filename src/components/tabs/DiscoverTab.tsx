import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  canReadDiscoveryFullText,
  candidateQaBlockers,
  externalSearchRecoveryOptions,
  filterDiscoveryFixtures,
  getAuthorizedSnapshot,
  getDiscoveryFixtures,
  getSnapshotDiff,
  getSubtitleStatus,
  isValidDiscoveryAuthorization,
  resolveAuthorizedAudioPosition,
  type SnapshotDiffEntry,
} from '../../lib/discovery';
import { formatDate, formatDateTime } from '../../lib/provenance';
import type {
  DiscoveryAudioTrack,
  DiscoveryCandidate,
  DiscoveryRecoveryAction,
  DiscoverySubtitleCue,
} from '../../lib/types';
import { useXunye } from '../../state/XunyeContext';
import { useTabScroll } from './useTabScroll';

function formatSec(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// 本地合成定位测试音：真实 PCM 采样数据，仅用于验证授权定位与字幕时间码，不冒充真人录音
function makeFixtureToneBlob(durationSec: number): Blob {
  const sampleRate = 8000;
  const frames = Math.max(1, Math.round(Math.max(1, durationSec) * sampleRate));
  const dataSize = frames * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < frames; i += 1) {
    const sample = Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 0.12;
    view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

function useFixtureToneUrl(audio: DiscoveryAudioTrack | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (
      !audio ||
      !audio.fixtureTone ||
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function' ||
      typeof Blob === 'undefined'
    ) {
      setUrl(null);
      return;
    }
    const objectUrl = URL.createObjectURL(makeFixtureToneBlob(audio.durationSec));
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [audio]);
  return url;
}

function diffKindLabel(kind: SnapshotDiffEntry['kind']): string {
  if (kind === 'added') return '新增';
  if (kind === 'removed') return '删除';
  if (kind === 'changed') return '修改';
  return '未变';
}

function diffTagClass(kind: SnapshotDiffEntry['kind']): string {
  if (kind === 'added') return 'tag tag-accent';
  if (kind === 'removed') return 'tag tag-weak';
  if (kind === 'changed') return 'tag tag-mark';
  return 'tag tag-sunken';
}

function AudioSubtitlePanel({ candidate }: { candidate: DiscoveryCandidate }) {
  const { showToast } = useXunye();
  const audio = candidate.audio;
  const audioAuthorized = Boolean(audio && isValidDiscoveryAuthorization(audio.authorization));
  const toneUrl = useFixtureToneUrl(audioAuthorized ? audio : undefined);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [activePositionId, setActivePositionId] = useState<string | null>(null);
  const [activeCueIndex, setActiveCueIndex] = useState<number | null>(null);
  const [audioNote, setAudioNote] = useState('');

  if (!audio) return null;
  const subtitleStatus = getSubtitleStatus(candidate);
  const source = candidate.subtitles;

  const locate = (positionId: string) => {
    const resolved = resolveAuthorizedAudioPosition(candidate, positionId);
    if (!resolved.ok || !resolved.position) {
      setAudioNote(resolved.reason ?? '该定位点不可用');
      return;
    }
    setActivePositionId(resolved.position.id);
    setActiveCueIndex(resolved.subtitleCue?.index ?? null);
    const el = audioRef.current;
    if (el) {
      try {
        el.currentTime = resolved.position.startSec;
      } catch {
        // 元数据尚未就绪时由原生控件继续定位
      }
    }
    setAudioNote(
      `已定位到 ${formatSec(resolved.position.startSec)}–${formatSec(resolved.position.endSec)}：${resolved.position.quote}`,
    );
  };

  const locateCue = (cue: DiscoverySubtitleCue) => {
    if (!audioAuthorized) return;
    setActiveCueIndex(cue.index);
    const el = audioRef.current;
    if (el) {
      try {
        el.currentTime = cue.startSec;
      } catch {
        // 忽略定位异常，保留时间码提示
      }
    }
    const inside = audio.positions.find(
      (item) => cue.startSec >= item.startSec && cue.startSec < item.endSec,
    );
    setActivePositionId(inside?.id ?? null);
    setAudioNote(`已定位字幕时间码 ${formatSec(cue.startSec)}–${formatSec(cue.endSec)}`);
  };

  const handleManualLocate = () => {
    if (!audioAuthorized) return;
    showToast('请点击下方时间点或字幕句进行定位；播放器只播放本地合成测试音');
  };

  return (
    <section
      className="discover-section discover-audio-section"
      data-discovery-audio-section={audio.audioId}
      aria-label="授权音频与伴随字幕"
    >
      <div className="discover-subhead">
        <h4 className="discover-sub-title">授权音频定位</h4>
        <div className="discover-badges">
          <span className="tag tag-sunken">本地合成定位测试音 · 非真实录音</span>
          {audioAuthorized ? (
            <span className="tag tag-accent">音频已授权</span>
          ) : (
            <span className="tag tag-weak">音频未授权 · 已拒绝播放定位</span>
          )}
        </div>
      </div>
      <p className="t-meta discover-meta-line">
        音频：{audio.title} · 来源：{audio.sourceName} · 抓取时间：
        <span className="mono">{formatDateTime(audio.capturedAt)}</span>
        {audioAuthorized && (
          <>
            {' '}
            · 授权：{audio.authorization.basis}（{audio.authorization.license}）
          </>
        )}
      </p>
      {audioAuthorized ? (
        <>
          {toneUrl ? (
            <audio
              ref={audioRef}
              className="discover-audio"
              controls
              preload="metadata"
              src={toneUrl}
              data-discovery-audio={audio.audioId}
              aria-label={`授权音频定位夹具：${audio.title}，本地合成测试音`}
              onTimeUpdate={(event) => {
                if (subtitleStatus.status !== 'legal') return;
                const current = event.currentTarget.currentTime;
                const cue = subtitleStatus.cues.find(
                  (item) => current >= item.startSec && current < item.endSec,
                );
                if (cue && cue.index !== activeCueIndex) setActiveCueIndex(cue.index);
              }}
            />
          ) : (
            <p className="t-small">
              {audio.fixtureTone
                ? '正在准备本地合成定位测试音…'
                : '该音频未附可播放夹具；仅保留时间点与字幕时间码，不提供假波形。'}
            </p>
          )}
          <div className="discover-action-row">
            <span className="t-meta">
              总长 <span className="mono">{formatSec(audio.durationSec)}</span> · 可定位时间点{' '}
              <span className="mono">{audio.positions.length}</span> 个
            </span>
            <button
              type="button"
              className="btn btn-sm"
              data-discovery-audio-help="true"
              onClick={handleManualLocate}
            >
              定位说明
            </button>
          </div>
          <div className="discover-positions" role="group" aria-label="授权音频定位点">
            {audio.positions.map((position) => (
              <button
                key={position.id}
                type="button"
                className={`discover-position focus-inset${activePositionId === position.id ? ' is-active' : ''}`}
                data-audio-position={position.id}
                aria-pressed={activePositionId === position.id}
                onClick={() => locate(position.id)}
              >
                <span className="t-meta mono">
                  {formatSec(position.startSec)}–{formatSec(position.endSec)} · {position.label}
                </span>
                <span>{position.quote}</span>
              </button>
            ))}
          </div>
          {audioNote && (
            <p className="t-meta discover-note" role="status" data-discovery-audio-note="true">
              {audioNote}
            </p>
          )}
        </>
      ) : (
        <p className="t-small discover-blockers">
          音频授权凭证不完整，未播放、未定位；请按恢复路径补齐授权。
        </p>
      )}

      <div
        className="discover-subtitles"
        data-discovery-subtitles={subtitleStatus.status}
        aria-label="伴随字幕"
      >
        <div className="discover-subhead">
          <h4 className="discover-sub-title">伴随字幕</h4>
          {subtitleStatus.status === 'legal' ? (
            <span className="tag tag-sunken">
              合法伴随字幕 · {source?.language ?? 'zh-CN'}
            </span>
          ) : subtitleStatus.status === 'missing' ? (
            <span className="tag tag-mark">缺合法伴随字幕</span>
          ) : (
            <span className="tag tag-weak">字幕未授权 · 已拒绝展示</span>
          )}
        </div>
        {subtitleStatus.status === 'legal' && source ? (
          <>
            <p className="t-meta discover-meta-line">
              来源：{source.sourceName} · 授权：{source.authorization.basis}（
              {source.authorization.license}）
            </p>
            <ol className="discover-cues" aria-label="合法伴随字幕时间码">
              {subtitleStatus.cues.map((cue) => (
                <li key={cue.index}>
                  <button
                    type="button"
                    className={`discover-cue focus-inset${activeCueIndex === cue.index ? ' is-active' : ''}`}
                    data-subtitle-cue={cue.index}
                    aria-pressed={activeCueIndex === cue.index}
                    onClick={() => locateCue(cue)}
                  >
                    <span className="t-meta mono">
                      {formatSec(cue.startSec)}–{formatSec(cue.endSec)}
                    </span>
                    <span>{cue.text}</span>
                  </button>
                </li>
              ))}
            </ol>
          </>
        ) : (
          <p className="t-small">{subtitleStatus.reason}</p>
        )}
      </div>
    </section>
  );
}

function SnapshotPanel({
  candidate,
  panelRef,
}: {
  candidate: DiscoveryCandidate;
  panelRef: RefObject<HTMLElement>;
}) {
  const snapshotResult = getAuthorizedSnapshot(candidate);
  const snapshot = snapshotResult.ok ? snapshotResult.snapshot : null;
  const diffResult = snapshot ? getSnapshotDiff(candidate) : null;
  const versions = useMemo(
    () => (snapshot ? [...snapshot.versions].sort((a, b) => a.versionNo - b.versionNo) : []),
    [snapshot],
  );
  const [open, setOpen] = useState(false);
  const [versionNo, setVersionNo] = useState<number | null>(null);
  if (!candidate.snapshot) return null;
  const activeVersion =
    versions.find((version) => version.versionNo === (versionNo ?? versions[versions.length - 1]?.versionNo)) ??
    versions[versions.length - 1] ??
    null;
  const diff = diffResult?.ok ? diffResult.diff : null;

  return (
    <section
      className="discover-section discover-snapshot"
      data-discovery-snapshot={snapshot ? 'authorized' : 'denied'}
      aria-label="授权网页快照"
      ref={panelRef}
    >
      <div className="discover-subhead">
        <h4 className="discover-sub-title">授权网页快照</h4>
        {snapshot ? (
          <span className="tag tag-accent">已授权 · 可核对版本</span>
        ) : (
          <span className="tag tag-weak">未授权 · 已拒绝展示正文</span>
        )}
      </div>
      {!snapshot ? (
        <p className="t-small discover-blockers">
          {snapshotResult.reason ?? '该快照授权凭证不完整，已拒绝展示正文。'}
        </p>
      ) : (
        <>
          <p className="t-meta discover-meta-line">
            来源：{snapshot.sourceName} · 抓取时间：
            <span className="mono" data-discovery-field="snapshot-captured-at">
              {formatDateTime(snapshot.capturedAt)}
            </span>{' '}
            · 授权：{snapshot.authorization.basis}（{snapshot.authorization.license}）
          </p>
          <div className="discover-action-row">
            <label className="discover-version-label t-meta">
              查看版本{' '}
              <select
                className="input discover-select"
                aria-label="选择快照版本"
                value={activeVersion?.versionNo ?? ''}
                onChange={(event) => setVersionNo(Number(event.target.value))}
              >
                {versions.map((version) => (
                  <option key={version.versionNo} value={version.versionNo}>
                    v{version.versionNo} · {formatDate(version.capturedAt)}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="btn btn-sm"
              data-discovery-snapshot-toggle="true"
              aria-expanded={open}
              onClick={() => setOpen((value) => !value)}
            >
              {open ? '收起快照原文' : '查看快照原文'}
            </button>
          </div>
          {activeVersion && (
            <p className="t-meta">
              当前版本 v{activeVersion.versionNo} · 版本抓取时间：
              <span className="mono">{formatDateTime(activeVersion.capturedAt)}</span> · 来源：
              {snapshot.sourceName}
            </p>
          )}
          {open && activeVersion && (
            <div className="discover-snapshot-text" data-discovery-snapshot-text="true">
              {activeVersion.text}
            </div>
          )}
          <div className="discover-diff" data-discovery-diff="true">
            <div className="discover-subhead">
              <h5 className="discover-sub-title">版本差异</h5>
              {diff ? (
                <span className="t-meta mono">
                  v{diff.fromVersion} → v{diff.toVersion} · 新增 {diff.summary.added} · 删除{' '}
                  {diff.summary.removed} · 修改 {diff.summary.changed} · 未变{' '}
                  {diff.summary.unchanged}
                </span>
              ) : (
                <span className="t-meta">{diffResult?.reason ?? '暂无可比较版本'}</span>
              )}
            </div>
            {diff && (
              <ul className="discover-diff-list">
                {diff.entries
                  .filter((entry) => entry.kind !== 'unchanged')
                  .map((entry, index) => (
                    <li
                      key={`${entry.kind}-${index}`}
                      className={`discover-diff-entry is-${entry.kind}`}
                      data-diff-kind={entry.kind}
                    >
                      <span className={diffTagClass(entry.kind)}>{diffKindLabel(entry.kind)}</span>
                      {entry.kind === 'changed' ? (
                        <>
                          <p className="t-meta">旧版：{entry.before}</p>
                          <p className="t-small">新版：{entry.after}</p>
                        </>
                      ) : (
                        <p className="t-small">{entry.text}</p>
                      )}
                    </li>
                  ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  );
}

function CandidateCard({ candidate }: { candidate: DiscoveryCandidate }) {
  const {
    ws,
    docs,
    discoveryState,
    markDiscoveryFullTextRead,
    toggleDiscoveryChecked,
    admitDiscoveryCandidate,
    prepareDiscoveryExternalSearch,
    pickFiles,
    openReader,
  } = useXunye();
  const progress = discoveryState.progress[candidate.id] ?? { checked: false };
  const blockers = candidateQaBlockers(candidate, progress);
  const eligible = blockers.length === 0;
  const admittedDocId =
    progress.admittedDocId && docs.some((doc) => doc.id === progress.admittedDocId)
      ? progress.admittedDocId
      : null;
  const [fullTextOpen, setFullTextOpen] = useState(false);
  const [recoveryNote, setRecoveryNote] = useState('');
  const [admitting, setAdmitting] = useState(false);
  const [expandedForRead, setExpandedForRead] = useState(false);
  const cardRef = useRef<HTMLElement>(null);
  const snapshotRef = useRef<HTMLElement>(null);
  const hasFullText = canReadDiscoveryFullText(candidate);
  const readDone = Boolean(progress.fullTextReadAt);
  const isAdmitted = Boolean(admittedDocId);

  const scrollToInside = (selector: string) => {
    window.setTimeout(() => {
      const target = cardRef.current?.querySelector<HTMLElement>(selector);
      target?.scrollIntoView({ block: 'nearest' });
    }, 0);
  };

  const handleReadFullText = () => {
    if (!hasFullText) return;
    const next = !fullTextOpen;
    setFullTextOpen(next);
    if (next) {
      setExpandedForRead(true);
      markDiscoveryFullTextRead(candidate.id);
    }
  };

  const handleRecovery = (action: DiscoveryRecoveryAction) => {
    switch (action.kind) {
      case 'open_transcript':
        if (hasFullText) {
          setFullTextOpen(true);
          setExpandedForRead(true);
          markDiscoveryFullTextRead(candidate.id);
          setRecoveryNote('已展开授权文字稿；正文仅在读完后可勾选纳入学习本。');
          scrollToInside('[data-discovery-fulltext]');
        } else {
          setRecoveryNote(
            candidate.abstractText
              ? `仅有公开摘要可看：${candidate.abstractText}`
              : '没有可展示的授权文字稿。',
          );
        }
        break;
      case 'open_snapshot':
        setRecoveryNote(
          candidate.snapshot
            ? '已定位到授权网页快照区，可核对来源、抓取时间与版本差异。'
            : '该候选没有可查看的授权快照。',
        );
        scrollToInside('[data-discovery-snapshot]');
        break;
      case 'open_audio_position':
        setRecoveryNote('已定位到授权音频区；请选择时间点，字幕缺失时不显示伪造字幕。');
        scrollToInside('[data-discovery-audio-section]');
        break;
      case 'retry_with_consent':
        if (prepareDiscoveryExternalSearch(candidate.title)) {
          setRecoveryNote('已填入外部检索确认区，请先核对查询词与接收方，再决定是否确认。');
          window.setTimeout(() => {
            document
              .querySelector<HTMLElement>('[data-discovery-external-confirm="true"]')
              ?.scrollIntoView({ block: 'nearest' });
          }, 0);
        }
        break;
      case 'request_authorization':
        setRecoveryNote(action.detail);
        break;
      case 'manual_import':
        pickFiles();
        setRecoveryNote('已打开本地文件选择；导入后作为普通资料，由你在左侧勾选检索范围。');
        break;
    }
  };

  const handleAdmit = async () => {
    if (!eligible || admitting) return;
    setAdmitting(true);
    await admitDiscoveryCandidate(candidate.id);
    setAdmitting(false);
  };

  return (
    <article
      className="discover-candidate"
      ref={cardRef}
      data-candidate-id={candidate.id}
      data-accessibility={candidate.accessibility.status}
      data-fixture="true"
      data-qa-eligible={eligible ? 'true' : 'false'}
    >
      <div className="discover-candidate-head">
        <h3 className="t-section discover-title">{candidate.title}</h3>
        <div className="discover-badges">
          <span className="tag tag-sunken">本地合成夹具</span>
          <span
            className={
              candidate.accessibility.status === 'full_text'
                ? 'tag tag-sunken'
                : candidate.accessibility.status === 'missing_subtitles'
                  ? 'tag tag-mark'
                  : 'tag tag-weak'
            }
            data-discovery-accessibility-tag={candidate.accessibility.status}
          >
            {candidate.accessibility.label}
          </span>
        </div>
      </div>

      <dl className="discover-facts">
        <div className="discover-fact">
          <dt className="t-meta">出处</dt>
          <dd data-discovery-field="source">
            {candidate.sourceName}
            {candidate.author ? ` · ${candidate.author}` : ''}
          </dd>
        </div>
        <div className="discover-fact">
          <dt className="t-meta">发布日期</dt>
          <dd className="mono" data-discovery-field="published-at">
            {formatDate(candidate.publishedAt)}
          </dd>
        </div>
        <div className="discover-fact">
          <dt className="t-meta">抓取时间</dt>
          <dd className="mono" data-discovery-field="captured-at">
            {formatDateTime(candidate.capturedAt)}
          </dd>
        </div>
        <div className="discover-fact">
          <dt className="t-meta">可访问性</dt>
          <dd data-discovery-field="accessibility">
            {candidate.accessibility.label}。{candidate.accessibility.detail}
          </dd>
        </div>
      </dl>

      <div className="discover-claim">
        <span className="discover-label">论点</span>
        <p className="t-body" data-discovery-field="thesis">
          {candidate.thesis}
        </p>
      </div>
      <div className="discover-claim">
        <span className="discover-label">反例</span>
        <p className="t-body" data-discovery-field="counterexample">
          {candidate.counterexample}
        </p>
      </div>

      {candidate.snapshot && <SnapshotPanel candidate={candidate} panelRef={snapshotRef} />}
      {candidate.audio && <AudioSubtitlePanel candidate={candidate} />}

      {!hasFullText && candidate.abstractText && (
        <p className="t-small discover-abstract" data-discovery-abstract="true">
          公开摘要：{candidate.abstractText}
        </p>
      )}

      {fullTextOpen && hasFullText && (
        <div
          className="discover-fulltext"
          data-discovery-fulltext="true"
          aria-label="候选全文"
        >
          <p className="t-meta">
            候选全文（仅在读完全文并主动勾选、纳入学习本后，才进入问答检索与作证范围）
          </p>
          {candidate.fullText.split('\n').map((line, index) => (
            <p key={index}>{line}</p>
          ))}
        </div>
      )}

      <div className="discover-gate" aria-label="问答准入与纳入学习本">
        <div className="discover-subhead">
          <h4 className="discover-sub-title">问答准入</h4>
          <span className="tag tag-sunken">候选资料不能直接作证</span>
        </div>
        <div className="discover-gate-row">
          {hasFullText ? (
            <button
              type="button"
              className="btn btn-sm"
              data-discovery-read="true"
              aria-expanded={fullTextOpen}
              onClick={handleReadFullText}
            >
              {readDone ? (fullTextOpen ? '收起全文' : '阅读全文（已打开）') : '阅读全文'}
            </button>
          ) : (
            <span className="tag tag-weak">无可读全文</span>
          )}
          {readDone ? (
            <span className="tag tag-accent" data-discovery-read-state="read">
              已读全文 · {formatDateTime(progress.fullTextReadAt ?? 0)}
            </span>
          ) : (
            <span className="tag tag-sunken" data-discovery-read-state="unread">
              未读全文
            </span>
          )}
          {expandedForRead && readDone && candidate.accessibility.status === 'missing_subtitles' && (
            <span className="t-meta">缺字幕恢复：已展开授权文字稿，不伪造字幕</span>
          )}
        </div>
        <label className="discover-check">
          <input
            type="checkbox"
            data-discovery-check="true"
            checked={progress.checked === true}
            onChange={() => toggleDiscoveryChecked(candidate.id)}
          />
          <span>主动勾选纳入学习本问答范围</span>
        </label>
        {eligible ? (
          <p className="t-small" data-discovery-blockers="none">
            已读全文并主动勾选，满足纳入学习本问答的条件；纳入后仍可在左侧单独取消检索勾选。
          </p>
        ) : (
          <p className="t-small discover-blockers" data-discovery-blockers="true">
            尚未准入：{blockers.join('；')}
          </p>
        )}
        <div className="discover-gate-row">
          {isAdmitted ? (
            <>
              <span className="tag tag-accent" data-discovery-admitted={admittedDocId ?? ''}>
                已纳入学习本 · 可检索
              </span>
              <button
                type="button"
                className="btn btn-sm"
                data-discovery-open-doc="true"
                onClick={() => {
                  if (admittedDocId) openReader(admittedDocId);
                }}
              >
                打开已纳入原文
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-sm"
              data-discovery-admit="true"
              disabled={!eligible || admitting}
              data-tip={eligible ? '纳入学习本并勾选为检索范围' : blockers.join('；')}
              onClick={() => void handleAdmit()}
            >
              {admitting ? '纳入中…' : '纳入学习本问答'}
            </button>
          )}
          {ws.checkedDocIds.includes(admittedDocId ?? '__none__') && (
            <span className="t-meta">当前已在左侧勾选为检索范围</span>
          )}
        </div>
      </div>

      {candidate.recovery.length > 0 && (
        <section
          className="discover-recovery"
          data-discovery-recovery={candidate.accessibility.status}
          aria-label="恢复路径"
        >
          <div className="discover-subhead">
            <h4 className="discover-sub-title">恢复路径</h4>
            <span className="t-meta">不绕过限制，不自动抓取</span>
          </div>
          {candidate.recovery.map((action) => (
            <div className="discover-recovery-item" key={action.id}>
              <button
                type="button"
                className="btn btn-sm"
                data-recovery-kind={action.kind}
                onClick={() => handleRecovery(action)}
              >
                {action.label}
              </button>
              <p className="t-meta">{action.detail}</p>
            </div>
          ))}
          {recoveryNote && (
            <p className="t-small discover-note" role="status" data-discovery-recovery-note="true">
              {recoveryNote}
            </p>
          )}
        </section>
      )}
    </article>
  );
}

export function DiscoverTab({ tabId }: { tabId: string }) {
  const {
    discoveryState,
    setDiscoveryQueryDraft,
    prepareDiscoveryExternalSearch,
    confirmDiscoveryExternalSearch,
    cancelDiscoveryExternalSearch,
    pickFiles,
    showToast,
  } = useXunye();
  const { ref: scrollRef, onScroll } = useTabScroll(tabId);
  const fixtures = useMemo(() => getDiscoveryFixtures(), []);
  const filtered = useMemo(
    () => filterDiscoveryFixtures(discoveryState.queryDraft, fixtures),
    [discoveryState.queryDraft, fixtures],
  );
  const external = discoveryState.externalRequest;
  const recoveryOptions = externalSearchRecoveryOptions();
  const listRef = useRef<HTMLElement>(null);
  const inputId = `discover-query-${tabId}`;

  const backToLocal = () => {
    setDiscoveryQueryDraft('');
    window.setTimeout(() => {
      listRef.current?.scrollIntoView({ block: 'start' });
    }, 0);
    showToast('已回到本地合成夹具列表（不联网）');
  };

  return (
    <div className="tab-scroll" ref={scrollRef} onScroll={onScroll}>
      <div className="tab-page discover-page" data-discovery-page="true">
        <header className="discover-header">
          <span className="t-meta discover-kicker">独立发现与研究区</span>
          <h2 className="t-title">发现与研究</h2>
          <p className="t-body discover-lede">
            候选资料只在这里供核查，不会自动进入学习本问答。只有完整读过全文并主动勾选纳入后，才会成为学习本里可检索、可作证的来源。
          </p>
          <div className="discover-tags">
            <span className="tag tag-sunken">本地合成夹具 · 不联网</span>
            <span className="tag tag-sunken">候选默认隔离</span>
            <span className="tag tag-sunken">外部检索须另行确认</span>
          </div>
        </header>

        <section className="discover-query" aria-label="检索与外部检索确认">
          <div className="discover-subhead">
            <h3 className="t-section">检索与外部确认</h3>
            <span className="t-meta">先在本地区试样例中筛选；外部检索须另行确认查询词与接收方</span>
          </div>
          <div className="discover-query-row">
            <label className="discover-query-label" htmlFor={inputId}>
              <span className="t-meta">研究主题或查询词</span>
              <input
                id={inputId}
                type="text"
                className="input discover-input"
                value={discoveryState.queryDraft}
                placeholder="例如：抽检阈值 召回率 复核分工"
                data-discovery-query-input="true"
                onChange={(event) => setDiscoveryQueryDraft(event.target.value)}
              />
            </label>
            <button
              type="button"
              className="btn"
              data-discovery-prepare-external="true"
              onClick={() => prepareDiscoveryExternalSearch()}
            >
              准备外部检索…
            </button>
          </div>
          <p className="t-meta">
            本地筛选只匹配本页合成夹具（当前 <span className="mono">{filtered.length}</span> /{' '}
            <span className="mono">{fixtures.length}</span> 条）。点「准备外部检索…」只会先展示确认清单，不会立刻发出请求。
          </p>

          {external && (
            <div
              className={`discover-external${
                external.state === 'unavailable'
                  ? ' is-unavailable'
                  : external.state === 'cancelled'
                    ? ' is-cancelled'
                    : ''
              }`}
              data-discovery-external={external.state}
              data-discovery-external-confirm={
                external.state === 'awaiting_confirmation' ? 'true' : undefined
              }
              role="region"
              aria-label="外部检索确认与状态"
            >
              {external.state === 'awaiting_confirmation' ? (
                <>
                  <div className="discover-external-head">
                    <h4 className="t-section">外部检索前确认</h4>
                    <span className="tag tag-mark">尚未发出请求</span>
                  </div>
                  <dl className="discover-external-fields">
                    <div className="discover-external-field">
                      <dt className="t-meta">原始查询</dt>
                      <dd data-discovery-external-query="true">{external.query}</dd>
                    </div>
                    <div className="discover-external-field">
                      <dt className="t-meta">将发送的查询词（请逐项核对）</dt>
                      <dd>
                        <ul className="discover-terms" data-discovery-query-terms="true">
                          {external.queryTerms.map((term, index) => (
                            <li
                              key={`${term}-${index}`}
                              className="discover-term"
                              data-discovery-query-term={term}
                            >
                              {term}
                            </li>
                          ))}
                        </ul>
                      </dd>
                    </div>
                    <div className="discover-external-field">
                      <dt className="t-meta">接收方</dt>
                      <dd data-discovery-recipient="true">
                        {external.recipient.name} ·{' '}
                        <span className="mono">{external.recipient.endpoint}</span>
                      </dd>
                    </div>
                    <div className="discover-external-field">
                      <dt className="t-meta">用途</dt>
                      <dd data-discovery-purpose="true">{external.purpose}</dd>
                    </div>
                  </dl>
                  <p className="t-small">
                    当前版本未连接外部检索服务：确认后也只会返回不可用说明与恢复路径，不会实际联网；取消则不发出任何请求。
                  </p>
                  <div className="discover-external-actions">
                    <button
                      type="button"
                      className="btn"
                      data-discovery-external-cancel="true"
                      onClick={cancelDiscoveryExternalSearch}
                    >
                      取消 · 不发出请求
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      data-discovery-external-confirm-btn="true"
                      onClick={confirmDiscoveryExternalSearch}
                    >
                      确认并请求外部检索
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="discover-external-head">
                    <h4 className="t-section">
                      {external.state === 'cancelled'
                        ? '已取消外部检索'
                        : external.state === 'unavailable'
                          ? '外部检索未连接'
                          : '外部检索已完成'}
                    </h4>
                    <span
                      className={
                        external.state === 'unavailable' ? 'tag tag-weak' : 'tag tag-sunken'
                      }
                      data-discovery-external-sent={external.sent ? 'true' : 'false'}
                    >
                      {external.sent ? '已发送 1 次（本地测试桩）' : '未发出任何请求'}
                    </span>
                  </div>
                  <p className="t-small" data-discovery-external-message="true">
                    {external.message}
                  </p>
                  <div className="discover-recovery-item">
                    {recoveryOptions.map((option) => (
                      <div key={option.kind} className="discover-recovery-item">
                        {option.kind === 'local_fixture' ? (
                          <button
                            type="button"
                            className="btn btn-sm"
                            data-discovery-back-local="true"
                            onClick={backToLocal}
                          >
                            {option.label}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm"
                            data-discovery-manual-import="true"
                            onClick={() => {
                              pickFiles();
                              showToast('已打开本地文件选择；导入后由你自行勾选检索范围');
                            }}
                          >
                            {option.label}
                          </button>
                        )}
                        <p className="t-meta">{option.detail}</p>
                      </div>
                    ))}
                    <button
                      type="button"
                      className="btn btn-sm"
                      data-discovery-reprepare-external="true"
                      onClick={() => prepareDiscoveryExternalSearch(external.query)}
                    >
                      重新准备外部检索
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </section>

        <section className="discover-candidates" aria-label="候选资料" ref={listRef}>
          <div className="discover-subhead discover-list-head">
            <h3 className="t-section">候选资料</h3>
            <span className="t-meta">
              可见 <span className="mono">{filtered.length}</span> 条 · 全部只在研究区展示
            </span>
          </div>
          {filtered.length === 0 ? (
            <div className="emptystate">
              <p>没有匹配的本地合成夹具。可以清空筛选看全部，或准备外部检索后再核对查询词与接收方。</p>
              <button type="button" className="btn" onClick={backToLocal}>
                清空筛选，显示全部本地夹具
              </button>
            </div>
          ) : (
            filtered.map((candidate) => <CandidateCard key={candidate.id} candidate={candidate} />)
          )}
        </section>
      </div>
    </div>
  );
}
