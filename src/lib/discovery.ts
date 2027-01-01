// R7-1 独立发现与研究区：候选资料隔离、授权快照/音频/字幕校验、外检确认门与恢复路径
// 仅使用本地合成夹具，不发起任何抓取或联网请求
import type {
  Chunk,
  DiscoveryAudioPosition,
  DiscoveryAudioTrack,
  DiscoveryAuthorization,
  DiscoveryCandidate,
  DiscoveryCandidateProgress,
  DiscoveryCompanionSubtitles,
  DiscoveryExternalRequest,
  DiscoveryRecoveryAction,
  DiscoveryResearchState,
  DiscoverySearchRecipient,
  DiscoverySnapshotVersion,
  DiscoverySubtitleCue,
  DiscoveryWebSnapshot,
  Doc,
  ReaderBlock,
} from './types.ts';

export const DISCOVERY_FIXTURE_SCHEME = 'local-fixture://';

export const DISCOVERY_RECIPIENT: DiscoverySearchRecipient = {
  id: 'external-discovery-gateway',
  name: '外部检索网关（同源受限接口）',
  endpoint: '本地资料检索',
};

export const DISCOVERY_EXTERNAL_PURPOSE = '仅检索并列出候选资料，不发送学习本原文、摘录或笔记';

export type SnapshotDiffKind = 'unchanged' | 'added' | 'removed' | 'changed';

export interface SnapshotDiffEntry {
  kind: SnapshotDiffKind;
  text?: string;
  before?: string;
  after?: string;
}

export interface SnapshotDiff {
  fromVersion: number;
  toVersion: number;
  entries: SnapshotDiffEntry[];
  summary: {
    added: number;
    removed: number;
    changed: number;
    unchanged: number;
  };
}

export interface SubtitleStatus {
  status: 'legal' | 'missing' | 'unauthorized' | 'not_applicable';
  canShow: boolean;
  cues: DiscoverySubtitleCue[];
  reason: string;
}

export interface AuthorizedSnapshotResult {
  ok: boolean;
  snapshot: DiscoveryWebSnapshot | null;
  reason?: string;
}

export interface SnapshotDiffResult {
  ok: boolean;
  diff: SnapshotDiff | null;
  reason?: string;
}

export interface AudioPositionResolution {
  ok: boolean;
  position: DiscoveryAudioPosition | null;
  subtitleCue: DiscoverySubtitleCue | null;
  subtitleStatus: SubtitleStatus;
  reason?: string;
}

export interface ExternalSearchCreateResult {
  ok: boolean;
  request: DiscoveryExternalRequest | null;
  reason?: string;
}

export interface ExternalSearchConfirmRecovery {
  kind: 'local_fixture' | 'manual_import';
  label: string;
  detail: string;
}

export interface ExternalSearchConfirmResult {
  request: DiscoveryExternalRequest;
  sent: boolean;
  requestCount: number;
  results: unknown[];
  message: string;
  recovery: ExternalSearchConfirmRecovery[];
}

export interface ExternalSearchPayload {
  query: string;
  queryTerms: string[];
  recipient: DiscoverySearchRecipient;
  purpose: string;
}

export type ExternalSearchTransport = (payload: ExternalSearchPayload) => unknown[];

export interface DiscoveryAdmissionOptions {
  notebookId?: string;
  now?: number;
}

export interface DiscoveryAdmissionResult {
  ok: boolean;
  blockers: string[];
  doc?: Doc;
  chunks?: Chunk[];
}

function t(iso: string): number {
  return Date.parse(iso);
}

function auth(
  basis: string,
  license: string,
  authorizedBy = '合成发布方',
): DiscoveryAuthorization {
  return { authorized: true, basis, license, authorizedBy };
}

function withRecovery(candidate: DiscoveryCandidate): DiscoveryCandidate {
  const base: DiscoveryCandidate = { ...candidate, recovery: [] };
  return { ...base, recovery: recoveryActionsFor(base) };
}

function buildFixtures(): DiscoveryCandidate[] {
  const snapshotAuth = auth(
    '发布方书面授权保存本地合成快照（测试夹具）',
    'CC-BY-4.0（本地合成夹具）',
  );
  const snapshotV1: DiscoverySnapshotVersion = {
    versionNo: 1,
    revisionId: 'snap-review-v1',
    capturedAt: t('2026-10-12T09:00:00+08:00'),
    title: '工艺复核记录：抽检阈值与召回口径',
    text: [
      '研讨记录：抽检阈值上调时，命中数可能增加，但复核人力也会上升。',
      '口径提示：召回率的分母是全部应提醒样本。',
      '记录缺口：尚未统计夜间班次的复核耗时。',
    ].join('\n'),
    sourceUrl: `${DISCOVERY_FIXTURE_SCHEME}web/process-review-notes?rev=1`,
    authorization: { ...snapshotAuth },
  };
  const snapshotV2: DiscoverySnapshotVersion = {
    versionNo: 2,
    revisionId: 'snap-review-v2',
    capturedAt: t('2026-11-02T09:15:00+08:00'),
    title: '工艺复核记录：抽检阈值与召回口径',
    text: [
      '研讨记录：抽检阈值上调时，命中数可能增加，但复核人力也会上升。',
      '口径提示：召回率的分母是全部真实问题样本，误报不计入分母。',
      '新增样本：白班复核耗时中位数为 14 分钟。',
      '记录缺口：尚未统计夜间班次的复核耗时。',
    ].join('\n'),
    sourceUrl: `${DISCOVERY_FIXTURE_SCHEME}web/process-review-notes?rev=2`,
    authorization: { ...snapshotAuth },
  };

  const audioAuth = auth(
    '本地合成音频夹具授权（用于测试授权定位）',
    'CC0-1.0（本地合成测试音）',
  );
  const audioPositions: DiscoveryAudioPosition[] = [
    {
      id: 'pos-1',
      label: '开场与用途说明',
      startSec: 0,
      endSec: 8,
      quote: '开场：这份本地合成音频用于测试授权定位与伴随字幕。',
      subtitleCueIndex: 0,
    },
    {
      id: 'pos-2',
      label: '固定分母口径',
      startSec: 8,
      endSec: 20,
      quote: '阈值从 3 调到 4 之前，先固定应提醒样本总数与漏提醒口径。',
      subtitleCueIndex: 1,
    },
    {
      id: 'pos-3',
      label: '不能只报命中上升',
      startSec: 20,
      endSec: 32,
      quote: '若只看命中数上升，而漏提醒没有记录，就不能声称效果变好。',
      subtitleCueIndex: 2,
    },
    {
      id: 'pos-4',
      label: '复核分工与缺口',
      startSec: 32,
      endSec: 42,
      quote: '复核分工应写明白班与夜班，缺字段时不得补零。',
      subtitleCueIndex: 3,
    },
  ];
  const subAuth = auth(
    '随音频一并授权的合法伴随字幕（本地合成夹具）',
    'CC-BY-4.0（本地合成夹具）',
  );
  const audioSubtitles: DiscoveryCompanionSubtitles = {
    trackId: 'sub-review-brief',
    language: 'zh-CN',
    sourceName: '合成发布方提供的伴随字幕',
    authorization: { ...subAuth },
    cues: audioPositions.map((position, index) => ({
      index,
      startSec: position.startSec,
      endSec: position.endSec,
      text: position.quote,
    })),
  };

  const missingPositions: DiscoveryAudioPosition[] = [
    {
      id: 'pos-1',
      label: '口径变更说明',
      startSec: 0,
      endSec: 10,
      quote: '口径变更说明：本期改用真实问题样本作分母。',
    },
    {
      id: 'pos-2',
      label: '旧版需按新口径重算',
      startSec: 10,
      endSec: 22,
      quote: '旧版数据需要按同一口径重算，缺字段时保留缺口。',
    },
  ];

  const linkSnapshotAuth = auth(
    '链接失效前已保存的授权快照（本地合成夹具）',
    'CC-BY-4.0（本地合成夹具）',
  );

  const list: DiscoveryCandidate[] = [
    {
      id: 'disc-web-snapshot',
      title: '工艺复核记录：抽检阈值与召回口径',
      sourceName: '合成研究札记 · 第 12 期',
      sourceKind: 'web',
      sourceUrl: `${DISCOVERY_FIXTURE_SCHEME}web/process-review-notes`,
      publishedAt: t('2026-09-18T10:00:00+08:00'),
      capturedAt: t('2026-11-02T09:15:00+08:00'),
      author: '艾老师合成夹具组',
      thesis:
        '把抽检阈值从 3 调到 4，可能减少误报复核量，但召回率不会因此自动上升；必须先固定分母口径。',
      counterexample:
        '若把误报样本从召回率分母中删去，表面召回率会升高，实际漏提醒并未减少。',
      accessibility: {
        status: 'full_text',
        label: '可读全文（授权网页快照）',
        detail: '已取得授权网页快照并保存两个版本，可核对抓取时间与版本差异。',
        fullTextAvailable: true,
      },
      fullText: snapshotV2.text,
      snapshot: {
        snapshotId: 'snap-review',
        title: snapshotV2.title,
        url: `${DISCOVERY_FIXTURE_SCHEME}web/process-review-notes`,
        sourceName: '合成研究札记 · 第 12 期',
        capturedAt: snapshotV2.capturedAt,
        authorization: { ...snapshotAuth },
        versions: [snapshotV1, snapshotV2],
      },
      subtitles: null,
      authorization: { ...snapshotAuth },
      fixture: true,
      recovery: [],
    },
    {
      id: 'disc-audio-lecture',
      title: '专题讲述：阈值上调后的复核分工',
      sourceName: '合成音频档案 · 本地测试音',
      sourceKind: 'audio',
      sourceUrl: `${DISCOVERY_FIXTURE_SCHEME}audio/review-team-brief`,
      publishedAt: t('2026-10-20T08:00:00+08:00'),
      capturedAt: t('2026-11-05T14:20:00+08:00'),
      author: '艾老师合成夹具组',
      thesis: '阈值上调后应先约定复核分工，再比较命中与漏提醒的变化。',
      counterexample: '只看命中率而不记录漏提醒，会把少提醒误当成更准确。',
      accessibility: {
        status: 'full_text',
        label: '可读全文（授权音频文字稿与合法伴随字幕）',
        detail: '音频、文字稿与伴随字幕均已授权，字幕标明授权依据与时间码。',
        fullTextAvailable: true,
      },
      fullText: audioPositions.map((position) => position.quote).join('\n'),
      audio: {
        audioId: 'audio-review-brief',
        title: '阈值上调后的复核分工（本地合成测试音）',
        sourceName: '合成音频档案 · 本地测试音',
        sourceUrl: `${DISCOVERY_FIXTURE_SCHEME}audio/review-team-brief`,
        capturedAt: t('2026-11-05T14:20:00+08:00'),
        durationSec: 42,
        authorization: { ...audioAuth },
        positions: audioPositions,
        fixtureTone: true,
      },
      subtitles: audioSubtitles,
      authorization: { ...audioAuth },
      fixture: true,
      recovery: [],
    },
    {
      id: 'disc-restricted-page',
      title: '受限数据库条目：夜班复核耗时统计',
      sourceName: '合成受限资料库',
      sourceKind: 'web',
      sourceUrl: `${DISCOVERY_FIXTURE_SCHEME}restricted/night-review-hours`,
      publishedAt: t('2026-10-01T09:00:00+08:00'),
      capturedAt: t('2026-11-06T11:00:00+08:00'),
      author: '合成受限资料库条目',
      thesis: '夜班复核耗时可能高于白班，但没有授权访问，无法核实原始统计表。',
      counterexample: '把白班中位数直接当作夜班值，会忽略班次差异。',
      accessibility: {
        status: 'restricted',
        label: '受限网页 · 未获全文授权',
        detail: '仅提供公开摘要；不抓取、不绕过登录或付费限制。',
        fullTextAvailable: false,
      },
      fullText: '',
      abstractText: '公开摘要：条目讨论夜班复核耗时，但完整表格需要授权访问。',
      subtitles: null,
      authorization: {
        authorized: false,
        basis: '仅公开摘要，未获全文授权',
        license: '仅限公开摘要引用',
      },
      fixture: true,
      recovery: [],
    },
    {
      id: 'disc-missing-subtitles',
      title: '授权音频节选：口径变更说明（缺伴随字幕）',
      sourceName: '合成音频档案 · 本地测试音',
      sourceKind: 'audio',
      sourceUrl: `${DISCOVERY_FIXTURE_SCHEME}audio/caliber-change-excerpt`,
      publishedAt: t('2026-10-26T09:00:00+08:00'),
      capturedAt: t('2026-11-07T16:40:00+08:00'),
      author: '艾老师合成夹具组',
      thesis: '口径变更后应同时重算旧版数据，否则跨期比较会失真。',
      counterexample: '只按新口径计算本期、却沿用旧口径的上期数字，会制造虚假的增长。',
      accessibility: {
        status: 'missing_subtitles',
        label: '可读文字稿 · 缺合法伴随字幕',
        detail: '音频已授权但未提供合法伴随字幕；可阅读授权文字稿或仅听音频，不伪造字幕。',
        fullTextAvailable: true,
      },
      fullText: missingPositions.map((position) => position.quote).join('\n'),
      audio: {
        audioId: 'audio-caliber-change',
        title: '口径变更说明（本地合成测试音）',
        sourceName: '合成音频档案 · 本地测试音',
        sourceUrl: `${DISCOVERY_FIXTURE_SCHEME}audio/caliber-change-excerpt`,
        capturedAt: t('2026-11-07T16:40:00+08:00'),
        durationSec: 24,
        authorization: {
          authorized: true,
          basis: '本地合成音频夹具授权（文字稿随音频一并授权）',
          license: 'CC0-1.0（本地合成测试音）',
          authorizedBy: '合成发布方',
        },
        positions: missingPositions,
        fixtureTone: true,
      },
      subtitles: null,
      authorization: {
        authorized: true,
        basis: '本地合成音频夹具授权（文字稿随音频一并授权）',
        license: 'CC0-1.0（本地合成测试音）',
        authorizedBy: '合成发布方',
      },
      fixture: true,
      recovery: [],
    },
    {
      id: 'disc-link-failed',
      title: '链接失效页：跨期对照口径备忘',
      sourceName: '合成研究索引页（链接已失效）',
      sourceKind: 'web',
      sourceUrl: `${DISCOVERY_FIXTURE_SCHEME}web/broken-cross-period-note`,
      publishedAt: t('2026-08-12T09:00:00+08:00'),
      capturedAt: t('2026-11-08T10:05:00+08:00'),
      author: '合成索引页维护组',
      thesis: '跨期对照必须区分零、缺失与口径冲突，链接失效时只能依据已保存快照。',
      counterexample: '上期缺字段时补零，会把缺失误读成真实为零。',
      accessibility: {
        status: 'link_failed',
        label: '链接失败 · 已有授权快照可查',
        detail: '原始链接无法打开；不自动重试外网抓取，可查看本地授权快照或经确认后重试。',
        fullTextAvailable: false,
      },
      fullText: '',
      abstractText: '授权快照摘要：跨期对照表把零、缺失与冲突分开记录。',
      snapshot: {
        snapshotId: 'snap-cross-period',
        title: '跨期对照口径备忘（授权快照）',
        url: `${DISCOVERY_FIXTURE_SCHEME}web/broken-cross-period-note`,
        sourceName: '合成研究索引页（链接已失效）',
        capturedAt: t('2026-11-08T10:05:00+08:00'),
        authorization: { ...linkSnapshotAuth },
        versions: [
          {
            versionNo: 1,
            revisionId: 'snap-cross-v1',
            capturedAt: t('2026-11-08T10:05:00+08:00'),
            title: '跨期对照口径备忘（授权快照）',
            text: [
              '授权快照：跨期对照表把零、缺失与冲突分开记录。',
              '缺口：上期夜班字段未采集。',
            ].join('\n'),
            sourceUrl: `${DISCOVERY_FIXTURE_SCHEME}web/broken-cross-period-note?snapshot=1`,
            authorization: { ...linkSnapshotAuth },
          },
        ],
      },
      subtitles: null,
      authorization: { ...linkSnapshotAuth },
      fixture: true,
      recovery: [],
    },
  ];
  return list.map(withRecovery);
}

export function getDiscoveryFixtures(): DiscoveryCandidate[] {
  return buildFixtures();
}

export function createEmptyDiscoveryState(): DiscoveryResearchState {
  return { queryDraft: '', externalRequest: null, progress: {}, activeCandidateId: null };
}

export function isValidDiscoveryAuthorization(
  authorization: DiscoveryAuthorization | null | undefined,
): boolean {
  return Boolean(
    authorization &&
      authorization.authorized === true &&
      typeof authorization.basis === 'string' &&
      authorization.basis.trim().length > 0 &&
      typeof authorization.license === 'string' &&
      authorization.license.trim().length > 0,
  );
}

export function canReadDiscoveryFullText(candidate: DiscoveryCandidate): boolean {
  return Boolean(
    candidate &&
      candidate.accessibility &&
      candidate.accessibility.fullTextAvailable === true &&
      typeof candidate.fullText === 'string' &&
      candidate.fullText.trim().length > 0,
  );
}

// 候选进入学习本问答前必须同时满足：可读全文、已实际读取全文、用户主动勾选、授权凭证完整
export function candidateQaBlockers(
  candidate: DiscoveryCandidate,
  progress: DiscoveryCandidateProgress | null | undefined,
): string[] {
  const blockers: string[] = [];
  if (!candidate) return ['候选不存在'];
  if (candidate.accessibility.status === 'restricted') {
    blockers.push('受限网页未获全文授权，不能进入学习本问答');
  } else if (candidate.accessibility.status === 'link_failed') {
    blockers.push('链接失败且未取得可读全文，不能进入学习本问答');
  } else if (!canReadDiscoveryFullText(candidate)) {
    blockers.push('未取得可读全文，不能进入学习本问答');
  }
  if (!isValidDiscoveryAuthorization(candidate.authorization)) {
    blockers.push('候选授权凭证不完整，不能进入学习本问答');
  }
  if (!canReadDiscoveryFullText(candidate)) {
    blockers.push('尚未读取全文');
  } else if (
    !progress ||
    typeof progress.fullTextReadAt !== 'number' ||
    !Number.isFinite(progress.fullTextReadAt) ||
    progress.fullTextReadAt <= 0
  ) {
    blockers.push('尚未读取全文');
  }
  if (!progress || progress.checked !== true) {
    blockers.push('尚未主动勾选纳入学习本问答');
  }
  return [...new Set(blockers)];
}

export function canCandidateEnterQa(
  candidate: DiscoveryCandidate,
  progress: DiscoveryCandidateProgress | null | undefined,
): boolean {
  return candidateQaBlockers(candidate, progress).length === 0;
}

export function normalizeDiscoveryState(
  raw: Partial<DiscoveryResearchState> | null | undefined,
): DiscoveryResearchState {
  const base = createEmptyDiscoveryState();
  if (!raw || typeof raw !== 'object') return base;
  const progress: Record<string, DiscoveryCandidateProgress> = {};
  const rawProgress =
    raw.progress && typeof raw.progress === 'object' && !Array.isArray(raw.progress)
      ? raw.progress
      : {};
  for (const [id, value] of Object.entries(rawProgress)) {
    if (!id || !value || typeof value !== 'object') continue;
    const source = value as Partial<DiscoveryCandidateProgress>;
    const item: DiscoveryCandidateProgress = { checked: source.checked === true };
    if (
      typeof source.fullTextReadAt === 'number' &&
      Number.isFinite(source.fullTextReadAt) &&
      source.fullTextReadAt > 0
    ) {
      item.fullTextReadAt = source.fullTextReadAt;
    }
    if (
      typeof source.selectedAt === 'number' &&
      Number.isFinite(source.selectedAt) &&
      source.selectedAt > 0
    ) {
      item.selectedAt = source.selectedAt;
    }
    if (typeof source.admittedDocId === 'string' && source.admittedDocId.trim()) {
      item.admittedDocId = source.admittedDocId;
    }
    if (
      typeof source.admittedAt === 'number' &&
      Number.isFinite(source.admittedAt) &&
      source.admittedAt > 0
    ) {
      item.admittedAt = source.admittedAt;
    }
    progress[id] = item;
  }
  const requestRaw = raw.externalRequest;
  let externalRequest: DiscoveryExternalRequest | null = null;
  if (
    requestRaw &&
    typeof requestRaw === 'object' &&
    typeof requestRaw.id === 'string' &&
    typeof requestRaw.query === 'string' &&
    Array.isArray(requestRaw.queryTerms) &&
    requestRaw.queryTerms.every((term) => typeof term === 'string') &&
    requestRaw.recipient &&
    typeof requestRaw.recipient.name === 'string' &&
    typeof requestRaw.recipient.endpoint === 'string' &&
    ['awaiting_confirmation', 'cancelled', 'unavailable', 'fixture_ready'].includes(
      requestRaw.state,
    )
  ) {
    externalRequest = {
      id: requestRaw.id,
      query: requestRaw.query,
      queryTerms: [...requestRaw.queryTerms],
      recipient: {
        id: String(requestRaw.recipient.id ?? ''),
        name: requestRaw.recipient.name,
        endpoint: requestRaw.recipient.endpoint,
      },
      purpose: typeof requestRaw.purpose === 'string' ? requestRaw.purpose : '',
      state: requestRaw.state,
      createdAt:
        typeof requestRaw.createdAt === 'number' && Number.isFinite(requestRaw.createdAt)
          ? requestRaw.createdAt
          : 0,
      ...(typeof requestRaw.confirmedAt === 'number' && Number.isFinite(requestRaw.confirmedAt)
        ? { confirmedAt: requestRaw.confirmedAt }
        : {}),
      ...(typeof requestRaw.message === 'string' ? { message: requestRaw.message } : {}),
      sent: requestRaw.sent === true,
    };
  }
  return {
    queryDraft: typeof raw.queryDraft === 'string' ? raw.queryDraft : '',
    externalRequest,
    progress,
    activeCandidateId:
      typeof raw.activeCandidateId === 'string' && raw.activeCandidateId.trim()
        ? raw.activeCandidateId
        : null,
  };
}

export function markCandidateFullTextRead(
  state: DiscoveryResearchState,
  candidate: DiscoveryCandidate,
  now = Date.now(),
): DiscoveryResearchState {
  const normalized = normalizeDiscoveryState(state);
  if (!canReadDiscoveryFullText(candidate)) return normalized;
  const current = normalized.progress[candidate.id] ?? { checked: false };
  if (current.fullTextReadAt) return normalized;
  return {
    ...normalized,
    progress: {
      ...normalized.progress,
      [candidate.id]: { ...current, fullTextReadAt: now },
    },
  };
}

export function toggleCandidateChecked(
  state: DiscoveryResearchState,
  candidateId: string,
  forced?: boolean,
  now = Date.now(),
): DiscoveryResearchState {
  const normalized = normalizeDiscoveryState(state);
  if (!candidateId) return normalized;
  const current = normalized.progress[candidateId] ?? { checked: false };
  const checked = typeof forced === 'boolean' ? forced : !current.checked;
  return {
    ...normalized,
    activeCandidateId: candidateId,
    progress: {
      ...normalized.progress,
      [candidateId]: {
        ...current,
        checked,
        selectedAt: checked ? now : current.selectedAt,
      },
    },
  };
}

export function markCandidateAdmitted(
  state: DiscoveryResearchState,
  candidateId: string,
  docId: string,
  now = Date.now(),
): DiscoveryResearchState {
  const normalized = normalizeDiscoveryState(state);
  if (!candidateId || !docId) return normalized;
  const current = normalized.progress[candidateId] ?? { checked: true };
  return {
    ...normalized,
    activeCandidateId: candidateId,
    progress: {
      ...normalized.progress,
      [candidateId]: {
        ...current,
        checked: true,
        admittedDocId: docId,
        admittedAt: now,
      },
    },
  };
}

export function buildDiscoveryDocId(candidateId: string): string {
  return `disc-doc-${candidateId}`;
}

function readerBlocksOf(text: string): ReaderBlock[] {
  const blocks: ReaderBlock[] = [];
  const pattern = /[^\r\n]+/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const raw = match[0];
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lead = raw.indexOf(trimmed);
    blocks.push({
      type: 'p',
      text: trimmed,
      start: match.index + lead,
      end: match.index + lead + trimmed.length,
    });
  }
  if (blocks.length === 0 && text.trim()) {
    const trimmed = text.trim();
    const lead = text.indexOf(trimmed);
    blocks.push({ type: 'p', text: trimmed, start: lead, end: lead + trimmed.length });
  }
  return blocks;
}

function termsOfText(text: string): string[] {
  const found = text.match(/[\u4e00-\u9fff]{2,6}|[A-Za-z][A-Za-z0-9_]{2,}/g) ?? [];
  return [...new Set(found)].slice(0, 12);
}

export function admitCandidateToNotebook(
  candidate: DiscoveryCandidate,
  progress: DiscoveryCandidateProgress | null | undefined,
  options: DiscoveryAdmissionOptions = {},
): DiscoveryAdmissionResult {
  const blockers = candidateQaBlockers(candidate, progress);
  if (blockers.length > 0) return { ok: false, blockers };
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const text = candidate.fullText;
  const docId = buildDiscoveryDocId(candidate.id);
  const blocks = readerBlocksOf(text);
  const chunks: Chunk[] = blocks.map((block, index) => ({
    id: `${docId}-chunk-${index + 1}`,
    docId,
    order: index,
    heading: candidate.title,
    text: text.slice(block.start, block.end),
    start: block.start,
    end: block.end,
    terms: termsOfText(text.slice(block.start, block.end)),
  }));
  const revisionId = `rev-${docId}-1`;
  const doc: Doc = {
    id: docId,
    title: candidate.title,
    type: 'md',
    size: typeof Blob !== 'undefined' ? new Blob([text]).size : text.length * 2,
    addedAt: now,
    source: 'discovery',
    readerText: text,
    blocks,
    chunkCount: chunks.length,
    charCount: text.length,
    revisionId,
    revisionNo: 1,
    // 仅该已授权公开快照的原始修订持有显式公开授权；同名本地更新后会被移除
    publicShare: { authorized: true, basis: 'discovery_snapshot', revisionId },
  };
  return { ok: true, blockers: [], doc, chunks };
}

export function validateCompanionSubtitles(
  track: DiscoveryCompanionSubtitles | null | undefined,
): SubtitleStatus {
  if (!track) {
    return {
      status: 'missing',
      canShow: false,
      cues: [],
      reason: '该授权音频未提供合法伴随字幕，不自动生成或抓取字幕。',
    };
  }
  if (!Array.isArray(track.cues) || track.cues.length === 0) {
    return {
      status: 'missing',
      canShow: false,
      cues: [],
      reason: track.missingReason?.trim() || '该授权音频未提供合法伴随字幕，不自动生成或抓取字幕。',
    };
  }
  if (!isValidDiscoveryAuthorization(track.authorization)) {
    return {
      status: 'unauthorized',
      canShow: false,
      cues: [],
      reason: '伴随字幕缺少授权凭证，已拒绝展示。',
    };
  }
  const sorted = track.cues
    .map((cue) => ({ ...cue }))
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  let prevEnd = -1;
  for (const cue of sorted) {
    const valid =
      Number.isFinite(cue.startSec) &&
      Number.isFinite(cue.endSec) &&
      cue.startSec >= 0 &&
      cue.endSec > cue.startSec &&
      cue.startSec >= prevEnd &&
      typeof cue.text === 'string' &&
      cue.text.trim().length > 0;
    if (!valid) {
      return {
        status: 'unauthorized',
        canShow: false,
        cues: [],
        reason: '伴随字幕时间码或授权状态不合法，已拒绝展示。',
      };
    }
    prevEnd = cue.endSec;
  }
  return { status: 'legal', canShow: true, cues: sorted, reason: '' };
}

export function getSubtitleStatus(candidate: DiscoveryCandidate): SubtitleStatus {
  if (!candidate || !candidate.audio) {
    return { status: 'not_applicable', canShow: false, cues: [], reason: '该候选没有音频。' };
  }
  return validateCompanionSubtitles(candidate.subtitles);
}

export function resolveAuthorizedAudioPosition(
  candidate: DiscoveryCandidate,
  locator: string | number,
): AudioPositionResolution {
  const subtitleStatus = getSubtitleStatus(candidate);
  if (!candidate || !candidate.audio) {
    return {
      ok: false,
      position: null,
      subtitleCue: null,
      subtitleStatus,
      reason: '该候选没有可定位的音频。',
    };
  }
  if (!isValidDiscoveryAuthorization(candidate.audio.authorization)) {
    return {
      ok: false,
      position: null,
      subtitleCue: null,
      subtitleStatus,
      reason: '音频授权凭证不完整，已拒绝播放与定位。',
    };
  }
  const audio = candidate.audio;
  const positions = Array.isArray(audio.positions) ? audio.positions : [];
  let position: DiscoveryAudioPosition | undefined;
  if (typeof locator === 'number') {
    if (!Number.isFinite(locator) || locator < 0 || locator > audio.durationSec) {
      position = undefined;
    } else {
      position = positions.find((item) => locator >= item.startSec && locator <= item.endSec);
    }
  } else if (typeof locator === 'string') {
    position = positions.find((item) => item.id === locator);
  }
  if (!position) {
    return {
      ok: false,
      position: null,
      subtitleCue: null,
      subtitleStatus,
      reason: '定位点不存在或时间超出授权音频范围。',
    };
  }
  let subtitleCue: DiscoverySubtitleCue | null = null;
  if (subtitleStatus.canShow) {
    const cues = subtitleStatus.cues;
    if (typeof position.subtitleCueIndex === 'number') {
      const direct = cues[position.subtitleCueIndex];
      if (
        direct &&
        direct.startSec < position.endSec &&
        direct.endSec > position.startSec
      ) {
        subtitleCue = direct;
      }
    }
    if (!subtitleCue) {
      subtitleCue =
        cues.find(
          (cue) => cue.startSec <= position.startSec && cue.endSec > position.startSec,
        ) ??
        cues.find((cue) => cue.startSec < position.endSec && cue.endSec > position.startSec) ??
        null;
    }
  }
  return {
    ok: true,
    position,
    subtitleCue,
    subtitleStatus,
  };
}

export function getAuthorizedSnapshot(candidate: DiscoveryCandidate): AuthorizedSnapshotResult {
  if (!candidate || !candidate.snapshot) {
    return { ok: false, snapshot: null, reason: '该候选没有授权网页快照。' };
  }
  const snapshot = candidate.snapshot;
  if (!isValidDiscoveryAuthorization(snapshot.authorization)) {
    return { ok: false, snapshot: null, reason: '授权网页快照缺少有效授权凭证，已拒绝展示。' };
  }
  if (!Array.isArray(snapshot.versions) || snapshot.versions.length === 0) {
    return { ok: false, snapshot: null, reason: '授权网页快照缺少可核对版本。' };
  }
  if (
    snapshot.versions.some(
      (version) =>
        !isValidDiscoveryAuthorization(version.authorization) ||
        typeof version.text !== 'string' ||
        !version.text.trim() ||
        !Number.isFinite(version.capturedAt),
    )
  ) {
    return { ok: false, snapshot: null, reason: '授权网页快照的版本授权或抓取时间不完整，已拒绝展示。' };
  }
  return { ok: true, snapshot };
}

function snapshotLines(text: string): string[] {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function diffSnapshotVersions(
  oldVersion: DiscoverySnapshotVersion,
  newVersion: DiscoverySnapshotVersion,
): SnapshotDiff {
  const a = snapshotLines(oldVersion.text);
  const b = snapshotLines(newVersion.text);
  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i][j] =
        a[i] === b[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  type Op = { kind: 'same' | 'removed' | 'added'; text: string };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: 'removed', text: a[i] });
      i += 1;
    } else {
      ops.push({ kind: 'added', text: b[j] });
      j += 1;
    }
  }
  while (i < a.length) {
    ops.push({ kind: 'removed', text: a[i] });
    i += 1;
  }
  while (j < b.length) {
    ops.push({ kind: 'added', text: b[j] });
    j += 1;
  }
  const entries: SnapshotDiffEntry[] = [];
  const summary = { added: 0, removed: 0, changed: 0, unchanged: 0 };
  let idx = 0;
  while (idx < ops.length) {
    const op = ops[idx];
    if (op.kind === 'same') {
      entries.push({ kind: 'unchanged', text: op.text });
      summary.unchanged += 1;
      idx += 1;
      continue;
    }
    const removed: string[] = [];
    const added: string[] = [];
    while (idx < ops.length && ops[idx].kind !== 'same') {
      if (ops[idx].kind === 'removed') removed.push(ops[idx].text);
      else added.push(ops[idx].text);
      idx += 1;
    }
    const paired = Math.min(removed.length, added.length);
    for (let k = 0; k < paired; k += 1) {
      entries.push({ kind: 'changed', before: removed[k], after: added[k] });
      summary.changed += 1;
    }
    for (let k = paired; k < removed.length; k += 1) {
      entries.push({ kind: 'removed', text: removed[k] });
      summary.removed += 1;
    }
    for (let k = paired; k < added.length; k += 1) {
      entries.push({ kind: 'added', text: added[k] });
      summary.added += 1;
    }
  }
  return {
    fromVersion: oldVersion.versionNo,
    toVersion: newVersion.versionNo,
    entries,
    summary,
  };
}

export function getSnapshotDiff(
  candidate: DiscoveryCandidate,
  fromVersionNo?: number,
  toVersionNo?: number,
): SnapshotDiffResult {
  const authorized = getAuthorizedSnapshot(candidate);
  if (!authorized.ok || !authorized.snapshot) {
    return { ok: false, diff: null, reason: authorized.reason ?? '无授权快照可比较。' };
  }
  const versions = [...authorized.snapshot.versions].sort((a, b) => a.versionNo - b.versionNo);
  if (versions.length < 2) {
    return { ok: false, diff: null, reason: '只有一个快照版本，无法比较版本差异。' };
  }
  const from =
    typeof fromVersionNo === 'number'
      ? versions.find((version) => version.versionNo === fromVersionNo)
      : versions[0];
  const to =
    typeof toVersionNo === 'number'
      ? versions.find((version) => version.versionNo === toVersionNo)
      : versions[versions.length - 1];
  if (!from || !to) {
    return { ok: false, diff: null, reason: '指定的快照版本不存在。' };
  }
  if (from.versionNo === to.versionNo) {
    return { ok: false, diff: null, reason: '请选择两个不同的快照版本进行比较。' };
  }
  return { ok: true, diff: diffSnapshotVersions(from, to) };
}

export function recoveryActionsFor(candidate: DiscoveryCandidate): DiscoveryRecoveryAction[] {
  const actions: DiscoveryRecoveryAction[] = [];
  if (!candidate) return actions;
  const status = candidate.accessibility.status;
  const snapshot = candidate.snapshot;
  if (status === 'restricted') {
    actions.push({
      id: `${candidate.id}-request-auth`,
      kind: 'request_authorization',
      label: '通过发布方申请正式授权',
      detail:
        '受限网页须通过发布方正式授权后访问；请取得授权后再导入本地副本或查看授权快照。',
    });
    actions.push({
      id: `${candidate.id}-manual-import`,
      kind: 'manual_import',
      label: '导入已获授权的本地副本',
      detail:
        '若你已通过正规渠道取得授权副本，可手动导入为普通资料，由你自行勾选是否进入问答范围。',
    });
    return actions;
  }
  if (status === 'missing_subtitles') {
    if (canReadDiscoveryFullText(candidate)) {
      actions.push({
        id: `${candidate.id}-transcript`,
        kind: 'open_transcript',
        label: '阅读授权文字稿',
        detail: '没有合法伴随字幕时，改读已授权的完整文字稿；不伪造、不自行补配字幕。',
      });
    }
    if (candidate.audio) {
      actions.push({
        id: `${candidate.id}-audio-position`,
        kind: 'open_audio_position',
        label: '仅听授权音频并定位',
        detail: '音频本身已授权，可按时间点定位；界面只显示真实状态，不显示伪造字幕。',
      });
    }
    return actions;
  }
  if (status === 'link_failed') {
    if (snapshot) {
      actions.push({
        id: `${candidate.id}-open-snapshot`,
        kind: 'open_snapshot',
        label: '查看已保存的授权快照',
        detail: '原始链接失败时改看本地授权快照，不自动抓取外网页面。',
      });
    }
    actions.push({
      id: `${candidate.id}-retry`,
      kind: 'retry_with_consent',
      label: '经确认后重试检索',
      detail: '重试前会再次展示查询词与接收方；未确认不发出请求，不自动抓取外网。',
    });
    actions.push({
      id: `${candidate.id}-manual-import`,
      kind: 'manual_import',
      label: '导入已获授权的本地副本',
      detail: '把你已保存的授权副本作为普通资料导入，由你自行勾选检索范围。',
    });
    return actions;
  }
  if (status === 'full_text') {
    if (snapshot && !isValidDiscoveryAuthorization(snapshot.authorization)) {
      actions.push({
        id: `${candidate.id}-request-auth`,
        kind: 'request_authorization',
        label: '补齐快照授权凭证',
        detail: '授权凭证不完整的快照不会展示正文，请向发布方确认授权后重新保存快照。',
      });
    }
    if (candidate.audio && !isValidDiscoveryAuthorization(candidate.audio.authorization)) {
      actions.push({
        id: `${candidate.id}-audio-auth`,
        kind: 'request_authorization',
        label: '补齐音频授权凭证',
        detail: '音频授权凭证不完整时不会播放或定位，请通过发布方确认授权。',
      });
    } else if (candidate.audio && getSubtitleStatus(candidate).status !== 'legal') {
      if (canReadDiscoveryFullText(candidate)) {
        actions.push({
          id: `${candidate.id}-transcript`,
          kind: 'open_transcript',
          label: '阅读授权文字稿',
          detail: '伴随字幕缺失或未授权时改读文字稿，不自动生成或抓取字幕。',
        });
      }
      if (getSubtitleStatus(candidate).status === 'unauthorized') {
        actions.push({
          id: `${candidate.id}-subtitle-auth`,
          kind: 'request_authorization',
          label: '补齐伴随字幕授权',
          detail: '字幕授权凭证不完整时不会展示任何字幕文本，请向发布方确认字幕授权。',
        });
      }
    }
  }
  return actions;
}

export function queryTermsOf(query: string): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const parts = trimmed
    .split(/[\s,，、;；]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const unique = [...new Set(parts)];
  return unique.length > 0 ? unique : [trimmed];
}

export function createExternalSearchRequest(
  rawQuery: string,
  now = Date.now(),
): ExternalSearchCreateResult {
  const query =
    typeof rawQuery === 'string' ? rawQuery.trim().replace(/\s+/g, ' ') : '';
  if (!query) {
    return { ok: false, request: null, reason: '先写下要检索的主题或查询词，再准备外部检索。' };
  }
  const queryTerms = queryTermsOf(query);
  const request: DiscoveryExternalRequest = {
    id: `disc-req-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    query,
    queryTerms,
    recipient: { ...DISCOVERY_RECIPIENT },
    purpose: DISCOVERY_EXTERNAL_PURPOSE,
    state: 'awaiting_confirmation',
    createdAt: now,
    sent: false,
  };
  return { ok: true, request };
}

export function cancelExternalSearch(
  request: DiscoveryExternalRequest,
  _now = Date.now(),
): DiscoveryExternalRequest {
  return {
    ...request,
    state: 'cancelled',
    sent: false,
    message: '已取消外部检索，未发出任何请求。',
  };
}

export function externalSearchRecoveryOptions(): ExternalSearchConfirmRecovery[] {
  return [
    {
      kind: 'local_fixture',
      label: '继续使用本地合成夹具',
      detail: '本地夹具只在发现区展示，不联网；仍需读全文并主动勾选后才能纳入学习本问答。',
    },
    {
      kind: 'manual_import',
      label: '手动导入已获授权的本地副本',
      detail: '把正规渠道取得的授权文件作为普通资料导入，由你自行控制检索范围。',
    },
  ];
}

function externalRecovery(): ExternalSearchConfirmRecovery[] {
  return externalSearchRecoveryOptions();
}

export function confirmExternalSearch(
  request: DiscoveryExternalRequest,
  options: { now?: number; transport?: ExternalSearchTransport } = {},
): ExternalSearchConfirmResult {
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const recovery = externalRecovery();
  if (!request || !request.query?.trim() || !request.queryTerms?.length || !request.recipient?.name) {
    const safeRequest: DiscoveryExternalRequest =
      request ??
      ({
        id: 'disc-req-invalid',
        query: '',
        queryTerms: [],
        recipient: { ...DISCOVERY_RECIPIENT },
        purpose: DISCOVERY_EXTERNAL_PURPOSE,
        state: 'cancelled',
        createdAt: now,
        sent: false,
      } as DiscoveryExternalRequest);
    return {
      request: { ...safeRequest, sent: false },
      sent: false,
      requestCount: 0,
      results: [],
      message: '缺少可确认的查询词或接收方，未发出任何请求。',
      recovery,
    };
  }
  if (request.state === 'cancelled') {
    return {
      request: { ...request, sent: false },
      sent: false,
      requestCount: 0,
      results: [],
      message: '该外部检索已取消，未发出任何请求。',
      recovery,
    };
  }
  if (request.state === 'unavailable') {
    return {
      request: { ...request, sent: false },
      sent: false,
      requestCount: 0,
      results: [],
      message:
        request.message ??
        '外部检索服务未连接或未配置，未发出任何请求。可继续使用本地合成夹具，或手动导入已获授权的本地副本。',
      recovery,
    };
  }
  if (request.state !== 'awaiting_confirmation') {
    return {
      request: { ...request, sent: false },
      sent: false,
      requestCount: 0,
      results: [],
      message: '该外部检索请求已处理，未重复发出任何请求。',
      recovery,
    };
  }
  if (typeof options.transport !== 'function') {
    const next: DiscoveryExternalRequest = {
      ...request,
      state: 'unavailable',
      confirmedAt: now,
      sent: false,
      message:
        '外部检索服务未连接或未配置，未发出任何请求。可继续使用本地合成夹具，或手动导入已获授权的本地副本。',
    };
    return {
      request: next,
      sent: false,
      requestCount: 0,
      results: [],
      message: next.message ?? '',
      recovery,
    };
  }
  try {
    const payload: ExternalSearchPayload = {
      query: request.query,
      queryTerms: [...request.queryTerms],
      recipient: { ...request.recipient },
      purpose: request.purpose,
    };
    const rawResults = options.transport(payload);
    const results = Array.isArray(rawResults) ? rawResults : [];
    const next: DiscoveryExternalRequest = {
      ...request,
      state: 'fixture_ready',
      confirmedAt: now,
      sent: true,
      message:
        '已按确认的查询词与接收方向本地测试桩发送 1 次请求；测试桩不连接真实外部服务。',
    };
    return {
      request: next,
      sent: true,
      requestCount: 1,
      results,
      message: next.message ?? '',
      recovery: [],
    };
  } catch {
    const next: DiscoveryExternalRequest = {
      ...request,
      state: 'unavailable',
      confirmedAt: now,
      sent: false,
      message: '外部检索测试桩调用失败，未连接真实服务，未发出任何请求。',
    };
    return {
      request: next,
      sent: false,
      requestCount: 0,
      results: [],
      message: next.message ?? '',
      recovery,
    };
  }
}

export function filterDiscoveryFixtures(
  query: string,
  fixtures: DiscoveryCandidate[] = getDiscoveryFixtures(),
): DiscoveryCandidate[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return fixtures;
  const terms = needle.split(/[\s,，、;；]+/u).filter(Boolean);
  if (terms.length === 0) return fixtures;
  return fixtures.filter((candidate) => {
    const haystack = [
      candidate.title,
      candidate.sourceName,
      candidate.thesis,
      candidate.counterexample,
      candidate.accessibility.label,
      candidate.accessibility.detail,
      candidate.abstractText ?? '',
      candidate.fullText,
    ]
      .join(' ')
      .toLowerCase();
    return terms.some((term) => haystack.includes(term));
  });
}
