// R7-3 本地视频概览：复用已核验讲义证据，生成章节时间轴、同步中文字幕、图表分镜与获准旁白标记
// 纯本地规则与受控运算；不调用在线模型、付费语音或任何网络接口，也不执行任意代码
import { buildHandoutArtifact, handoutProvenanceMark } from './handout.ts';
import { formatDateTime, provenanceLabel, uid } from './provenance.ts';
import { buildSourceVersionIndex } from './export.ts';
import type {
  Chunk,
  Doc,
  HandoutArtifact,
  HandoutBlock,
  HandoutEvidenceEntry,
  HandoutPage,
  VideoChapter,
  VideoChartItem,
  VideoChartStoryboard,
  VideoDraftReason,
  VideoExportMeta,
  VideoNarrationInfo,
  VideoOverviewArtifact,
  VideoSubtitleCue,
  WorkspaceState,
} from './types.ts';

export const VIDEO_DRAFT_LABEL = '分镜草稿 · 视频合成未过';
export const VIDEO_READY_LABEL = '视频概览已合成 · WebM 真实可播放';
export const VIDEO_FIXTURE_NARRATION_BASIS = '本机自创合成样音，仅用于演示获准旁白链路（非真人录音）';
export const VIDEO_FIXTURE_NARRATION_LICENSE = '项目内原创测试素材';
export const VIDEO_EXPORT_NOTICE =
  '支持本地合成 WebM 视频概览与离线图文分镜 HTML/Markdown；没有授权音轨、编码失败或只能导出文字时一律标「分镜草稿 · 视频合成未过」。不调用在线模型或付费语音。';

export const VIDEO_DRAFT_REASON_TEXT: Record<VideoDraftReason, string> = {
  no_authorized_audio: '尚未接入获准旁白音轨',
  unauthorized_audio: '旁白授权依据不完整，已拒绝接入',
  encode_failed: '本地视频编码失败',
  encoder_unavailable: '当前浏览器不支持本地视频编码',
  playback_unverified: '生成结果未通过真实可播放回验',
  text_only: '当前只能导出文字分镜',
  cancelled: '视频合成已取消',
  narration_bytes_missing: '获准旁白音频字节未载入，仅保留授权信息',
  not_encoded: '已接入获准旁白，尚未合成视频',
};

const VIDEO_EVIDENCE_NOTICE = '所有章节、字幕与图表分镜均绑定证据角标，逐段可回查统一来源版本索引；保留原文单位，不改写引文。';

export function formatVideoTime(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const total = Math.floor(safe);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function videoStatusLabel(artifact: Pick<VideoOverviewArtifact, 'status'>): string {
  return artifact.status === 'video_ready' ? VIDEO_READY_LABEL : VIDEO_DRAFT_LABEL;
}

function escapeHtml(value: string): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeFilename(title: string, fallback: string): string {
  const cleaned = String(title ?? '').replace(/[\\/:*?"<>|\s·]+/g, '_').slice(0, 48);
  return cleaned || fallback;
}

function truncateText(text: string, maxChars: number): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function plainTextOfHtml(html: string): string {
  return String(html ?? '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasChinese(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}

// ============ 获准旁白与本地合成样音（真实 PCM/WAV 字节） ============
export function buildApprovedFixtureNarration(
  durationSec: number,
  options: { id?: string; name?: string } = {},
): { info: VideoNarrationInfo; bytes: ArrayBuffer } {
  const requested = Number.isFinite(durationSec) ? durationSec : 1;
  const seconds = clamp(requested, 1, 120);
  const sampleRate = 8000;
  const frames = Math.max(sampleRate, Math.round(seconds * sampleRate));
  const actualDuration = round2(frames / sampleRate);
  const dataSize = frames * 2;
  const bytes = new ArrayBuffer(44 + dataSize);
  const view = new DataView(bytes);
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
    const t = i / sampleRate;
    const fade = Math.min(1, t / 0.03, (frames - i) / (sampleRate * 0.03));
    const freq = Math.floor(t / 0.6) % 2 === 0 ? 220 : 277.18;
    const tone = Math.sin(2 * Math.PI * freq * t) * 0.11 + Math.sin(2 * Math.PI * freq * 0.5 * t) * 0.04;
    const sample = Math.max(-1, Math.min(1, tone * Math.max(0, fade)));
    view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
  }
  const info: VideoNarrationInfo = {
    id: options.id ?? uid('narr'),
    name: options.name ?? '自创合成样音旁白.wav',
    mimeType: 'audio/wav',
    durationSec: actualDuration,
    byteLength: bytes.byteLength,
    disclosure: '本地合成测试音旁白 · 非真人录音 · 未调用在线语音',
    authorization: {
      authorized: true,
      basis: VIDEO_FIXTURE_NARRATION_BASIS,
      license: VIDEO_FIXTURE_NARRATION_LICENSE,
      synthetic: true,
      fixtureTone: true,
    },
    synthetic: true,
    fixtureTone: true,
  };
  return { info, bytes };
}

export function validateVideoNarration(
  info: VideoNarrationInfo | null | undefined,
): { ok: boolean; reason?: string; draftReason?: VideoDraftReason } {
  if (!info || typeof info !== 'object') {
    return { ok: false, reason: '尚未接入获准旁白音轨', draftReason: 'no_authorized_audio' };
  }
  const auth = info.authorization;
  if (
    !auth ||
    auth.authorized !== true ||
    !String(auth.basis ?? '').trim() ||
    !String(auth.license ?? '').trim()
  ) {
    return { ok: false, reason: '旁白授权依据不完整，已拒绝接入', draftReason: 'unauthorized_audio' };
  }
  if (!Number.isFinite(info.durationSec) || info.durationSec <= 0) {
    return { ok: false, reason: '旁白时长无效', draftReason: 'encode_failed' };
  }
  if (!Number.isFinite(info.byteLength) || info.byteLength <= 0) {
    return { ok: false, reason: '旁白音频字节为空', draftReason: 'narration_bytes_missing' };
  }
  if (!String(info.disclosure ?? '').trim()) {
    return { ok: false, reason: '旁白缺少来源/合成说明', draftReason: 'unauthorized_audio' };
  }
  if (auth.synthetic && !/合成|非真人/.test(info.disclosure)) {
    return { ok: false, reason: '合成旁白标识不完整', draftReason: 'unauthorized_audio' };
  }
  return { ok: true };
}

export function wavDurationSecFromBytes(bytes: ArrayBuffer | null | undefined): number | null {
  if (!bytes || bytes.byteLength < 44) return null;
  try {
    const view = new DataView(bytes);
    const tag = (offset: number) => String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
    if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
    const byteRate = view.getUint32(28, true);
    if (!byteRate) return null;
    let offset = 12;
    while (offset + 8 <= view.byteLength) {
      const id = tag(offset);
      const size = view.getUint32(offset + 4, true);
      if (id === 'data') {
        const duration = size / byteRate;
        return Number.isFinite(duration) && duration > 0 ? round2(duration) : null;
      }
      offset += 8 + size + (size % 2);
    }
    return null;
  } catch {
    return null;
  }
}

// ============ 视频概览 / 章节时间轴 / 同步字幕 / 图表分镜 ============
const CHART_UNIT_RE =
  /(\d+(?:\.\d+)?)\s*(%|‰|°C|℃|kPa|MPa|Pa|mmHg|mm|cm|km|kg|mg|mL|min|分钟|小时|天|条|份|人|次|元)/g;

function chartLabelOf(sentence: string, matchIndex: number, fallback: string): string {
  const before = sentence
    .slice(0, matchIndex)
    .replace(/[，。；：:、\s#*]+$/g, '')
    .split(/[，。；：:\n]/)
    .pop()
    ?.replace(/^#+\s*/, '')
    .trim();
  if (before && before.length >= 2) return before.slice(-14);
  return fallback;
}

function evidenceEntryFor(block: HandoutBlock, evidenceByIndex: Map<number, HandoutEvidenceEntry>): HandoutEvidenceEntry | null {
  const index = block.citation?.index;
  if (typeof index !== 'number') return null;
  const existing = evidenceByIndex.get(index);
  if (existing) return existing;
  const citation = block.citation;
  const revisionId = citation?.snapshot?.revisionId ?? citation?.anchor?.revisionId ?? '';
  if (!citation || !revisionId) return null;
  return {
    index,
    docId: citation.docId,
    docTitle: citation.docTitle,
    revisionId,
    revisionNo: citation.snapshot?.revisionNo ?? citation.revisionNo ?? 1,
    docType: citation.docType,
    heading: citation.heading,
    chunkId: citation.chunkId,
    locator: citation.locator,
    quote: citation.text,
  };
}

function buildChartForPage(
  page: HandoutPage,
  evidenceByIndex: Map<number, HandoutEvidenceEntry>,
): VideoChartStoryboard {
  const blocks = page.blocks.filter((block) => block.citation && evidenceByIndex.has(block.citation.index) || Boolean(evidenceEntryFor(block, evidenceByIndex)));
  const items: VideoChartItem[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    const entry = evidenceEntryFor(block, evidenceByIndex);
    if (!entry) continue;
    const text = `${block.body}`;
    CHART_UNIT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = CHART_UNIT_RE.exec(text)) !== null) {
      const numeric = Number(match[1]);
      if (!Number.isFinite(numeric)) continue;
      const unit = match[2];
      const display = `${match[1]}${unit}`;
      const key = `${display}|${entry.index}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        label: chartLabelOf(text, match.index, block.heading || entry.heading || `分镜 ${items.length + 1}`),
        value: display,
        numericValue: numeric,
        unit,
        text: truncateText(text, 72),
        evidenceIndex: entry.index,
      });
      if (items.length >= 6) break;
    }
    if (items.length >= 6) break;
  }
  if (items.length >= 1) {
    return {
      kind: 'bar',
      title: `${page.title} · 原文数字与单位`,
      unit: items[0].unit,
      items,
    };
  }
  const cards: VideoChartItem[] = [];
  for (const block of blocks) {
    const entry = evidenceEntryFor(block, evidenceByIndex);
    if (!entry) continue;
    const key = `card|${entry.index}|${block.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cards.push({
      label: block.heading || entry.heading || `分镜 ${cards.length + 1}`,
      value: '',
      numericValue: null,
      unit: '',
      text: truncateText(block.body, 72),
      evidenceIndex: entry.index,
    });
    if (cards.length >= 4) break;
  }
  return {
    kind: 'quote_cards',
    title: `${page.title} · 原文图文分镜`,
    unit: '',
    items: cards,
  };
}

export interface VideoBuildOptions {
  now?: number;
  id?: string;
  title?: string;
  handout?: HandoutArtifact | null;
  provenance?: 'preset' | 'local_compose';
}

function sameCheckedSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((value, index) => value === sb[index]);
}

export function buildVideoOverviewArtifact(
  docs: Doc[],
  chunks: Chunk[],
  checkedIds: string[],
  options: VideoBuildOptions = {},
): VideoOverviewArtifact | null {
  if (!Array.isArray(checkedIds) || checkedIds.length === 0) return null;
  const now = options.now ?? Date.now();
  const suppliedHandout =
    options.handout &&
    options.handout.pages.length > 0 &&
    Array.isArray(options.handout.evidence) &&
    (options.handout.checkedDocIds.length === 0 || sameCheckedSet(options.handout.checkedDocIds, checkedIds))
      ? options.handout
      : null;
  const handout =
    suppliedHandout ??
    buildHandoutArtifact(docs, chunks, checkedIds, {
      now,
      title: options.title ? `视频概览 · ${options.title}` : undefined,
      provenance: options.provenance,
    });
  if (!handout || handout.pages.length === 0) return null;
  const evidenceByIndex = new Map(handout.evidence.map((entry) => [entry.index, entry]));
  // 若传入的讲义缺少统一来源索引，则按讲义内实际引文重建，保证逐段可查来源
  if (handout.evidence.length === 0) {
    const citations = handout.pages.flatMap((page) =>
      page.blocks.map((block) => block.citation).filter((c): c is NonNullable<typeof c> => Boolean(c)),
    );
    const rebuilt = buildSourceVersionIndex(citations, docs);
    for (const entry of rebuilt) evidenceByIndex.set(entry.index, entry);
    if (evidenceByIndex.size === 0) return null;
  }
  const activeDocs = docs.filter((doc) => checkedIds.includes(doc.id));
  const chapters: VideoChapter[] = [];
  const allCues: VideoSubtitleCue[] = [];
  let cursor = 0;
  let cueIndex = 1;
  for (const page of handout.pages) {
    const block = page.blocks.find((item) => {
      const entry = item.citation?.index !== undefined ? evidenceByIndex.get(item.citation.index) : null;
      return Boolean(entry && entry.revisionId && entry.docTitle);
    });
    if (!block || !block.citation) continue;
    const entry = evidenceByIndex.get(block.citation.index);
    if (!entry) continue;
    const chapterIndex = chapters.length + 1;
    const subtitleText = truncateText(block.body, 56);
    const punctuation = (subtitleText.match(/[，。；：、？！]/g) ?? []).length;
    const duration = round2(clamp(1.6 + subtitleText.length * 0.01 + punctuation * 0.08, 1.8, 2.4));
    const startSec = round2(cursor);
    const endSec = round2(startSec + duration);
    cursor = endSec;
    const cue: VideoSubtitleCue = {
      index: cueIndex++,
      startSec,
      endSec,
      text: subtitleText,
      evidenceIndex: entry.index,
    };
    allCues.push(cue);
    const chart = buildChartForPage(page, evidenceByIndex);
    const sourceLabel = `[${entry.index}] 《${entry.docTitle}》 v${entry.revisionNo} · ${entry.locator || entry.heading || '原文段落'}`;
    chapters.push({
      id: `video-ch-${chapterIndex}`,
      index: chapterIndex,
      startSec,
      endSec,
      kicker: page.kicker,
      title: page.title,
      subtitle: subtitleText,
      evidenceIndex: entry.index,
      evidenceIndices: Array.from(new Set([entry.index, ...chart.items.map((item) => item.evidenceIndex)])),
      sourceLabel,
      chart,
      cues: [cue],
    });
    if (chapters.length >= 6) break;
  }
  if (chapters.length === 0 || allCues.length === 0) return null;
  if (evidenceByIndex.size === 0) return null;
  const evidence = Array.from(evidenceByIndex.values()).sort((a, b) => a.index - b.index);
  const firstTitle = activeDocs[0]?.title ?? evidence[0]?.docTitle ?? '已勾选资料';
  return {
    id: options.id ?? uid('video'),
    title: options.title?.trim() || `视频概览 · ${firstTitle}`,
    createdAt: now,
    updatedAt: now,
    provenance: options.provenance ?? 'local_compose',
    status: 'storyboard_draft',
    draftReason: 'no_authorized_audio',
    draftLabel: VIDEO_DRAFT_LABEL,
    chapters,
    subtitles: allCues,
    charts: chapters.map((chapter) => chapter.chart),
    evidence,
    checkedDocIds: [...checkedIds],
    ...(suppliedHandout ? { sourceHandoutId: suppliedHandout.id } : {}),
  };
}

export function videoTimelineEndSec(artifact: Pick<VideoOverviewArtifact, 'chapters'>): number {
  return artifact.chapters.reduce((max, chapter) => Math.max(max, chapter.endSec), 0);
}

export function resolveVideoChapterSource(
  artifact: VideoOverviewArtifact,
  chapterIndex: number,
): { ok: boolean; chapter?: VideoChapter; evidence?: HandoutEvidenceEntry; message?: string } {
  const chapter = artifact.chapters.find((item) => item.index === chapterIndex);
  if (!chapter) return { ok: false, message: '指定的视频章节不存在。' };
  const evidence = artifact.evidence.find((entry) => entry.index === chapter.evidenceIndex);
  if (!evidence || !evidence.revisionId || !evidence.docTitle) {
    return { ok: false, chapter, message: '该章节缺少可回查的来源版本证据，不能作为已核验章节。' };
  }
  if (chapter.cues.some((cue) => cue.evidenceIndex !== chapter.evidenceIndex) && !artifact.evidence.some((entry) => entry.index === chapter.evidenceIndex)) {
    return { ok: false, chapter, message: '字幕证据角标与章节来源不一致。' };
  }
  return { ok: true, chapter, evidence };
}

// ============ 草稿/就绪状态与失败路径 ============
export function markVideoOverviewDraft(
  artifact: VideoOverviewArtifact,
  reason: VideoDraftReason,
  now = Date.now(),
): VideoOverviewArtifact {
  return {
    ...artifact,
    status: 'storyboard_draft',
    draftReason: reason,
    draftLabel: VIDEO_DRAFT_LABEL,
    video: undefined,
    updatedAt: now,
  };
}

export function attachVideoNarration(
  artifact: VideoOverviewArtifact,
  narration: VideoNarrationInfo,
  now = Date.now(),
): VideoOverviewArtifact {
  const check = validateVideoNarration(narration);
  if (!check.ok) {
    return markVideoOverviewDraft(artifact, check.draftReason ?? 'unauthorized_audio', now);
  }
  return {
    ...artifact,
    narration,
    video: undefined,
    status: 'storyboard_draft',
    draftReason: 'not_encoded',
    draftLabel: VIDEO_DRAFT_LABEL,
    updatedAt: now,
  };
}

export interface VideoExportOutcomeInput {
  hasNarration?: boolean;
  narrationAuthorized?: boolean;
  encoderAvailable?: boolean;
  encodeSucceeded?: boolean;
  playbackVerified?: boolean;
  textOnly?: boolean;
  cancelled?: boolean;
}

export interface VideoExportOutcome {
  status: 'video_ready' | 'storyboard_draft';
  label: string;
  draftReason?: VideoDraftReason;
  reasons: string[];
}

export function resolveVideoExportOutcome(input: VideoExportOutcomeInput): VideoExportOutcome {
  const draft = (reason: VideoDraftReason, message: string): VideoExportOutcome => ({
    status: 'storyboard_draft',
    label: VIDEO_DRAFT_LABEL,
    draftReason: reason,
    reasons: [message],
  });
  if (input.textOnly) return draft('text_only', VIDEO_DRAFT_REASON_TEXT.text_only);
  if (input.cancelled) return draft('cancelled', VIDEO_DRAFT_REASON_TEXT.cancelled);
  if (!input.hasNarration) return draft('no_authorized_audio', VIDEO_DRAFT_REASON_TEXT.no_authorized_audio);
  if (!input.narrationAuthorized) return draft('unauthorized_audio', VIDEO_DRAFT_REASON_TEXT.unauthorized_audio);
  if (!input.encoderAvailable) return draft('encoder_unavailable', VIDEO_DRAFT_REASON_TEXT.encoder_unavailable);
  if (!input.encodeSucceeded) return draft('encode_failed', VIDEO_DRAFT_REASON_TEXT.encode_failed);
  if (!input.playbackVerified) return draft('playback_unverified', VIDEO_DRAFT_REASON_TEXT.playback_unverified);
  return { status: 'video_ready', label: VIDEO_READY_LABEL, reasons: [] };
}

function isValidVideoMeta(meta: VideoExportMeta | undefined): meta is VideoExportMeta {
  if (!meta || typeof meta !== 'object') return false;
  return (
    typeof meta.mimeType === 'string' &&
    /^video\//i.test(meta.mimeType) &&
    typeof meta.fileName === 'string' &&
    meta.fileName.length > 0 &&
    Number.isFinite(meta.byteLength) &&
    meta.byteLength > 0 &&
    Number.isFinite(meta.durationSec) &&
    meta.durationSec > 0 &&
    Number.isFinite(meta.width) &&
    meta.width > 0 &&
    Number.isFinite(meta.height) &&
    meta.height > 0 &&
    meta.hasAudio === true
  );
}

export function applyVideoExportResult(
  artifact: VideoOverviewArtifact,
  result: {
    status: 'video_ready' | 'storyboard_draft';
    draftReason?: VideoDraftReason;
    video?: VideoExportMeta;
    narration?: VideoNarrationInfo;
  },
  now = Date.now(),
): VideoOverviewArtifact {
  if (result.status === 'video_ready') {
    if (!isValidVideoMeta(result.video)) {
      return markVideoOverviewDraft(artifact, 'playback_unverified', now);
    }
    if (result.narration && !validateVideoNarration(result.narration).ok) {
      return markVideoOverviewDraft(artifact, 'unauthorized_audio', now);
    }
    return {
      ...artifact,
      status: 'video_ready',
      draftReason: undefined,
      draftLabel: undefined,
      video: { ...result.video },
      ...(result.narration ? { narration: result.narration } : {}),
      updatedAt: now,
    };
  }
  return markVideoOverviewDraft(artifact, result.draftReason ?? 'encode_failed', now);
}

// ============ 离线图文分镜 HTML / Markdown 与回读校验 ============
function chartSvg(chart: VideoChartStoryboard, index: number): string {
  const palette = ['#2D5B88', '#3C7457', '#79510E', '#847B6C', '#55504A', '#2D5B88'];
  if (chart.kind === 'bar' && chart.items.length > 0) {
    const max = Math.max(...chart.items.map((item) => Math.abs(item.numericValue ?? 0)), 1);
    const barHeight = 26;
    const width = 560;
    const labelWidth = 150;
    const usable = 250;
    const height = 28 + chart.items.length * (barHeight + 16);
    const rows = chart.items
      .map((item, i) => {
        const y = 16 + i * (barHeight + 16);
        const barW = Math.max(3, Math.round(((Math.abs(item.numericValue ?? 0) || 1) / max) * usable));
        const label = escapeHtml(truncateText(item.label, 11));
        const value = escapeHtml(item.value);
        return `<g data-chart-item="${i + 1}" data-evidence-index="${item.evidenceIndex}"><text x="0" y="${y + 17}" font-size="12" fill="#1E1C19">${label}</text><rect x="${labelWidth}" y="${y}" width="${barW}" height="${barHeight}" fill="${palette[i % palette.length]}" stroke="#2D5B88" stroke-width="1"></rect><text x="${labelWidth + barW + 8}" y="${y + 17}" font-size="12" fill="#1E1C19">${value} [${item.evidenceIndex}]</text></g>`;
      })
      .join('');
    return `<svg data-chart-kind="bar" data-chart-index="${index}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(chart.title)}" width="100%" height="${height}"><rect x="0" y="0" width="${width}" height="${height}" fill="#FCFAF5"></rect>${rows}</svg>`;
  }
  const cards = chart.items
    .map((item, i) => {
      const line1 = escapeHtml(truncateText(item.text, 20));
      const line2 = escapeHtml(truncateText(item.text.slice(20), 20));
      return `<g data-chart-item="${i + 1}" data-evidence-index="${item.evidenceIndex}"><rect x="${i * 276}" y="10" width="264" height="96" fill="#F6F3EC" stroke="#CFC7B8" stroke-width="1"></rect><text x="${i * 276 + 12}" y="34" font-size="13" font-weight="600" fill="#1E1C19">${escapeHtml(truncateText(item.label, 14))}</text><text x="${i * 276 + 12}" y="56" font-size="12" fill="#55504A">${line1}</text><text x="${i * 276 + 12}" y="76" font-size="12" fill="#55504A">${line2} [${item.evidenceIndex}]</text></g>`;
    })
    .join('');
  const width = Math.max(560, chart.items.length * 276);
  return `<svg data-chart-kind="quote_cards" data-chart-index="${index}" viewBox="0 0 ${width} 118" role="img" aria-label="${escapeHtml(chart.title)}" width="100%" height="118"><rect x="0" y="0" width="${width}" height="118" fill="#FCFAF5"></rect>${cards}</svg>`;
}

function storyboardProvenanceLines(artifact: VideoOverviewArtifact): string[] {
  const statusLine =
    artifact.status === 'video_ready'
      ? `视频状态：${VIDEO_READY_LABEL}`
      : `视频状态：${VIDEO_DRAFT_LABEL}（${VIDEO_DRAFT_REASON_TEXT[artifact.draftReason ?? 'no_authorized_audio'] ?? '尚未合成'}）`;
  const narrationLine =
    artifact.narration && validateVideoNarration(artifact.narration).ok
      ? `获准旁白：${artifact.narration.name} · ${artifact.narration.authorization.basis}（${artifact.narration.authorization.license}）· ${artifact.narration.disclosure}`
      : `获准旁白：未接入授权音轨 · 不合成音轨`;
  return [statusLine, narrationLine, ...handoutProvenanceMark(artifact.provenance, artifact.createdAt)];
}

export function renderVideoStoryboardHtml(artifact: VideoOverviewArtifact): string {
  const statusLabel = videoStatusLabel(artifact);
  const draftMode = artifact.status !== 'video_ready';
  const reasonText = draftMode
    ? VIDEO_DRAFT_REASON_TEXT[artifact.draftReason ?? 'no_authorized_audio'] ?? '尚未合成视频'
    : '';
  const chaptersHtml = artifact.chapters
    .map((chapter) => {
      const entry = artifact.evidence.find((item) => item.index === chapter.evidenceIndex);
      const cues = chapter.cues
        .map(
          (cue) =>
            `<div class="cue" data-video-subtitle="${cue.index}" data-evidence-index="${cue.evidenceIndex}"><span class="mono">${formatVideoTime(cue.startSec)}–${formatVideoTime(cue.endSec)}</span> ${escapeHtml(cue.text)} <span class="cite">[${cue.evidenceIndex}]</span></div>`,
        )
        .join('');
      return `<section class="chapter" data-video-chapter="${chapter.index}" data-chapter-source="${chapter.evidenceIndex}">
  <div class="chapter-head"><span class="mono">${String(chapter.index).padStart(2, '0')} · ${formatVideoTime(chapter.startSec)}–${formatVideoTime(chapter.endSec)}</span><span class="kicker">${escapeHtml(chapter.kicker)}</span></div>
  <h2>${escapeHtml(chapter.title)}</h2>
  <p class="subtitle">${escapeHtml(chapter.subtitle)}</p>
  <div class="cues">${cues}</div>
  <figure data-video-chart="${escapeHtml(chapter.chart.kind)}"><figcaption>${escapeHtml(chapter.chart.title)}</figcaption>${chartSvg(chapter.chart, chapter.index)}</figure>
  <p class="source" data-video-source="${chapter.evidenceIndex}">来源：${escapeHtml(chapter.sourceLabel)} · 版本 revisionId ${escapeHtml(entry?.revisionId ?? '')}${entry?.locator ? ` · ${escapeHtml(entry.locator)}` : ''}${entry?.quote ? ` · 原句：${escapeHtml(truncateText(entry.quote, 96))}` : ''}</p>
</section>`;
    })
    .join('\n');
  const evidenceHtml = artifact.evidence
    .map(
      (entry) =>
        `<li data-video-evidence="${entry.index}"><span class="mono">[${entry.index}]</span> 《${escapeHtml(entry.docTitle)}》 v${entry.revisionNo} · revisionId ${escapeHtml(entry.revisionId)} · ${escapeHtml(entry.locator || entry.heading)}${entry.quote ? ` · ${escapeHtml(truncateText(entry.quote, 120))}` : ''}</li>`,
    )
    .join('');
  const provenanceHtml = storyboardProvenanceLines(artifact)
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join('');
  const readyMeta =
    artifact.status === 'video_ready' && artifact.video
      ? `<p data-video-meta="true">本地视频文件：${escapeHtml(artifact.video.fileName)} · ${escapeHtml(artifact.video.mimeType)} · ${escapeHtml(String(artifact.video.width))}×${escapeHtml(String(artifact.video.height))} · ${artifact.video.durationSec.toFixed(1)} 秒 · ${Math.max(1, Math.round(artifact.video.byteLength / 1024))} KB · 含获准旁白音轨</p>`
      : '';
  const noticeText = draftMode
    ? VIDEO_EXPORT_NOTICE
    : '本地合成视频概览与离线图文分镜；未调用在线模型或付费语音，逐段来源见章节页脚与证据索引。';
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(artifact.title)} · 图文分镜</title>
<style>
@page { size: A4; margin: 10mm; }
* { box-sizing: border-box; }
body { margin: 0; background: #F6F3EC; color: #1E1C19; font-family: "Noto Sans SC", "Microsoft YaHei UI", sans-serif; font-size: 14px; line-height: 1.65; text-align: left; }
.sheet { width: 190mm; margin: 8mm auto; padding: 10mm; background: #FCFAF5; border: 1px solid #CFC7B8; border-radius: 0; }
.head { padding-bottom: 8px; border-bottom: 2px solid #1E1C19; margin-bottom: 10px; }
.title { margin: 4px 0; font-family: "Noto Serif SC", "SimSun", serif; font-size: 26px; line-height: 1.35; font-weight: 600; overflow-wrap: anywhere; }
.status { margin: 0 0 6px; padding: 6px 10px; background: #EFEBE2; border-left: 2px solid #2D5B88; font-size: 14px; overflow-wrap: anywhere; }
.status.is-draft { background: #F4E3B0; border-left-color: #79510E; color: #1E1C19; }
.meta, .notice { margin: 0; font-size: 12.5px; line-height: 1.6; color: #55504A; overflow-wrap: anywhere; }
.notice { margin-top: 4px; }
.chapter { margin: 12px 0; padding-top: 10px; border-top: 1px solid #CFC7B8; overflow-wrap: anywhere; }
.chapter-head { display: flex; flex-wrap: wrap; gap: 8px; font-size: 12px; color: #55504A; }
.kicker { color: #2D5B88; }
h2 { margin: 4px 0; font-family: "Noto Serif SC", "SimSun", serif; font-size: 19px; line-height: 1.45; font-weight: 600; }
.subtitle { margin: 0 0 6px; font-size: 14px; line-height: 1.7; }
.cue { padding: 4px 8px; background: #F6F3EC; border-left: 2px solid #2D5B88; font-size: 13px; overflow-wrap: anywhere; }
.cite { font-family: "JetBrains Mono", "Consolas", monospace; color: #2D5B88; font-size: 12px; }
figure { margin: 8px 0 6px; padding: 6px; border: 1px solid #E3DDD1; }
figcaption { margin: 0 0 4px; font-size: 12.5px; color: #55504A; }
.source { margin: 4px 0 0; font-size: 12.5px; line-height: 1.6; color: #55504A; overflow-wrap: anywhere; }
.evidence { margin-top: 12px; padding-top: 8px; border-top: 1px solid #CFC7B8; font-size: 12px; line-height: 1.6; color: #55504A; overflow-wrap: anywhere; }
.evidence h2 { font-size: 14px; }
.evidence ol { margin: 0; padding-left: 18px; }
.footer { margin-top: 10px; padding-top: 8px; border-top: 1px solid #CFC7B8; font-size: 12px; line-height: 1.6; color: #55504A; overflow-wrap: anywhere; }
.mono { font-family: "JetBrains Mono", "Consolas", monospace; font-variant-numeric: tabular-nums; }
@media print { body { background: #FCFAF5; } .sheet { margin: 0; border: none; width: auto; padding: 0; } }
</style>
</head>
<body>
<main class="sheet">
<header class="head">
  <p class="meta">图文分镜 · 章节时间轴 · 同步中文字幕</p>
  <h1 class="title">${escapeHtml(artifact.title)}</h1>
  <p class="status ${draftMode ? 'is-draft' : ''}" data-video-status="${artifact.status}">${escapeHtml(statusLabel)}${draftMode ? `：${escapeHtml(reasonText)}` : ''}</p>
  <p class="meta">${escapeHtml(VIDEO_EVIDENCE_NOTICE)}</p>
  <p class="notice">${escapeHtml(noticeText)}</p>
  ${readyMeta}
</header>
${chaptersHtml}
<section class="evidence" data-video-evidence-index="true">
  <h2>证据索引（逐段可查来源）</h2>
  <ol>${evidenceHtml}</ol>
</section>
<footer class="footer">
  ${provenanceHtml}
</footer>
</main>
</body>
</html>`;
}

export function serializeVideoTimelineMarkdown(artifact: VideoOverviewArtifact): string {
  const lines: string[] = [];
  lines.push(`# ${artifact.title}`);
  lines.push('');
  lines.push(`> 视频状态：${videoStatusLabel(artifact)}`);
  if (artifact.status !== 'video_ready') {
    lines.push(`> 未完成原因：${VIDEO_DRAFT_REASON_TEXT[artifact.draftReason ?? 'no_authorized_audio']}`);
  }
  if (artifact.video) {
    lines.push(`> 本地视频文件：${artifact.video.fileName} · ${artifact.video.mimeType} · ${artifact.video.durationSec.toFixed(1)} 秒 · ${artifact.video.byteLength} 字节`);
  }
  lines.push(`> ${VIDEO_EVIDENCE_NOTICE}`);
  lines.push(`> ${VIDEO_EXPORT_NOTICE}`);
  lines.push('');
  lines.push('## 章节时间轴与同步中文字幕');
  lines.push('');
  for (const chapter of artifact.chapters) {
    lines.push(`### ${String(chapter.index).padStart(2, '0')} · ${formatVideoTime(chapter.startSec)}–${formatVideoTime(chapter.endSec)} ${chapter.title}`);
    for (const cue of chapter.cues) {
      lines.push(`- ${formatVideoTime(cue.startSec)}–${formatVideoTime(cue.endSec)} ${cue.text} [${cue.evidenceIndex}]`);
    }
    lines.push(`- 图表分镜：${chapter.chart.title}（${chapter.chart.kind === 'bar' ? '真实数字与单位条形图' : '原文图文卡片'}）`);
    lines.push(`- 来源：${chapter.sourceLabel}`);
    lines.push('');
  }
  lines.push('## 证据索引');
  lines.push('');
  for (const entry of artifact.evidence) {
    lines.push(
      `- [${entry.index}] 《${entry.docTitle}》 v${entry.revisionNo} · revisionId ${entry.revisionId} · ${entry.locator || entry.heading}${entry.quote ? ` · ${truncateText(entry.quote, 120)}` : ''}`,
    );
  }
  lines.push('');
  for (const line of storyboardProvenanceLines(artifact)) lines.push(`> ${line}`);
  return lines.join('\n');
}

export interface VideoStoryboardCheckResult {
  ok: boolean;
  checks: {
    chinese: boolean;
    sources: boolean;
    subtitles: boolean;
    storyboard: boolean;
    provenance: boolean;
  };
  issues: string[];
}

export function inspectVideoStoryboardExport(
  artifact: VideoOverviewArtifact,
  overrideHtml?: string,
): VideoStoryboardCheckResult {
  const html = overrideHtml ?? renderVideoStoryboardHtml(artifact);
  const plain = plainTextOfHtml(html);
  const evidenceByIndex = new Map(artifact.evidence.map((entry) => [entry.index, entry]));
  const usedIndices = new Set<number>();
  let refsValid = artifact.chapters.length > 0 && artifact.subtitles.length > 0;
  for (const chapter of artifact.chapters) {
    usedIndices.add(chapter.evidenceIndex);
    const entry = evidenceByIndex.get(chapter.evidenceIndex);
    if (!entry || !entry.revisionId || !entry.docTitle) refsValid = false;
    for (const cue of chapter.cues) {
      usedIndices.add(cue.evidenceIndex);
      if (!evidenceByIndex.has(cue.evidenceIndex)) refsValid = false;
    }
    for (const item of chapter.chart.items) {
      usedIndices.add(item.evidenceIndex);
      if (!evidenceByIndex.has(item.evidenceIndex)) refsValid = false;
    }
  }
  const sourcesPresent =
    refsValid &&
    Array.from(usedIndices).every((index) => {
      const entry = evidenceByIndex.get(index);
      return Boolean(
        entry &&
          plain.includes(entry.docTitle) &&
          html.includes(entry.revisionId) &&
          plain.includes(`[${entry.index}]`),
      );
    });
  const subtitlesPresent =
    artifact.subtitles.length > 0 &&
    artifact.subtitles.every(
      (cue) =>
        html.includes(formatVideoTime(cue.startSec)) &&
        plain.includes(truncateText(cue.text, 52).replace(/…$/, '').slice(0, 12)),
    ) &&
    html.includes('data-video-subtitle');
  const storyboardPresent =
    html.includes('@page') &&
    html.includes('<svg') &&
    /data-chart-kind="(?:bar|quote_cards)"/.test(html) &&
    html.includes('data-video-chapter') &&
    /overflow-wrap\s*:\s*anywhere/.test(html) &&
    !/overflow\s*:\s*hidden/i.test(html);
  const narrationOk =
    artifact.narration && validateVideoNarration(artifact.narration).ok
      ? plain.includes(artifact.narration.disclosure) && plain.includes(artifact.narration.authorization.basis)
      : true;
  const readyVideo = artifact.video;
  const statusOk =
    artifact.status === 'video_ready' && readyVideo && isValidVideoMeta(readyVideo)
      ? html.includes(VIDEO_READY_LABEL) &&
        !html.includes(VIDEO_DRAFT_LABEL) &&
        plain.includes(readyVideo.fileName)
      : artifact.status === 'video_ready'
        ? false
        : html.includes(VIDEO_DRAFT_LABEL);
  const provenanceOk =
    plain.includes('未调用在线模型') &&
    plain.includes('生成标识') &&
    plain.includes('来源标识') &&
    plain.includes(provenanceLabel(artifact.provenance, { createdAt: artifact.createdAt })) &&
    !/https?:\/\//i.test(html) &&
    narrationOk &&
    statusOk;
  const checks = {
    chinese:
      hasChinese(artifact.title) &&
      plain.includes(artifact.title) &&
      !html.includes('\uFFFD') &&
      hasChinese(plain),
    sources: sourcesPresent,
    subtitles: subtitlesPresent,
    storyboard: storyboardPresent,
    provenance: provenanceOk,
  };
  const issues: string[] = [];
  if (!checks.chinese) issues.push('中文检查未通过：标题或正文缺少中文、含乱码或标题未写入导出。');
  if (!checks.sources) issues.push('来源检查未通过：章节/字幕/分镜证据角标未能逐段对应统一来源版本索引。');
  if (!checks.subtitles) issues.push('字幕检查未通过：同步中文字幕时间码或内容缺失。');
  if (!checks.storyboard) issues.push('分镜检查未通过：缺少图表分镜、打印样式或存在隐藏溢出裁剪风险。');
  if (!checks.provenance) issues.push('生成标识检查未通过：缺少状态标签、获准旁白说明或生成标识。');
  return { ok: Object.values(checks).every(Boolean), checks, issues };
}

export function prepareVideoStoryboardExport(artifact: VideoOverviewArtifact): {
  ok: boolean;
  filename: string;
  html: string;
  markdown: string;
  check: VideoStoryboardCheckResult;
} {
  const html = renderVideoStoryboardHtml(artifact);
  const markdown = serializeVideoTimelineMarkdown(artifact);
  const check = inspectVideoStoryboardExport(artifact, html);
  return {
    ok: check.ok,
    filename: `${safeFilename(artifact.title, '视频概览')}_图文分镜.html`,
    html,
    markdown,
    check,
  };
}

// ============ 工作区归一化 ============
export interface NormalizedVideoState {
  videoOverviews: VideoOverviewArtifact[];
  activeVideoId: string | null;
}

export function normalizeVideoState(raw: Partial<WorkspaceState> | null | undefined): NormalizedVideoState {
  const videoOverviews = Array.isArray(raw?.videoOverviews)
    ? raw!.videoOverviews
        .filter(
          (item): item is VideoOverviewArtifact =>
            Boolean(item && typeof item === 'object' && item.id && Array.isArray(item.chapters)),
        )
        .map((item) => {
          const evidence = Array.isArray(item.evidence) ? item.evidence : [];
          const subtitles = Array.isArray(item.subtitles) ? item.subtitles : [];
          const base: VideoOverviewArtifact = {
            ...item,
            evidence,
            subtitles,
            charts: Array.isArray(item.charts) ? item.charts : item.chapters.map((c) => c.chart),
            checkedDocIds: Array.isArray(item.checkedDocIds) ? item.checkedDocIds : [],
          };
          if (item.status === 'video_ready' && isValidVideoMeta(item.video)) {
            const narrativeCheck = item.narration ? validateVideoNarration(item.narration) : { ok: true };
            if (narrativeCheck.ok) {
              return { ...base, status: 'video_ready' as const, draftLabel: undefined, draftReason: undefined };
            }
            return markVideoOverviewDraft(base, 'unauthorized_audio', item.updatedAt);
          }
          return markVideoOverviewDraft(base, item.draftReason ?? 'no_authorized_audio', item.updatedAt);
        })
    : [];
  const activeVideoId =
    typeof raw?.activeVideoId === 'string' && videoOverviews.some((item) => item.id === raw.activeVideoId)
      ? raw.activeVideoId
      : videoOverviews[0]?.id ?? null;
  return { videoOverviews, activeVideoId };
}
