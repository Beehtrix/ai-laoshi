// R7-4 受控只读副本：仅按允许字段清单生成，先预览、默认剔除自由对话/错题/薄弱标记/凭据/私人路径
// 只带可公开来源与选定产物；完全本地、不上线、不分享；明确声明未实现远端授权或撤销
import type {
  ArchivedSourceRevision,
  Chunk,
  ControlledExerciseArtifact,
  Doc,
  HandoutArtifact,
  HandoutEvidenceEntry,
  InfographicArtifact,
  Notebook,
  OutlineArtifact,
  CompareArtifact,
  VideoOverviewArtifact,
  WorkspaceState,
} from './types.ts';
import {
  SOURCE_REVISION_UPDATE_REASON,
  isContentHashRevisionId,
  sourceRevisionOf,
} from './sourceAnchor.ts';

export const READONLY_PACK_FORMAT = 'ai-laoshi-readonly-pack';
export const READONLY_PACK_VERSION = 1;
export const READONLY_PACK_ALGORITHM = 'fnv1a-x2';
export const READONLY_PACK_NOTICE =
  '本地只读副本：仅含可公开来源与选定产物，默认剔除自由对话、错题、薄弱标记、凭据与私人路径。未实现远端授权或撤销，不上线、不分享。';

export const READONLY_ALLOWLIST_FIELDS = [
  'format',
  'packVersion',
  'generatedAt',
  'provenance',
  'notice',
  'title',
  'sources',
  'artifacts',
  'evidence',
  'excluded',
  'manifest',
  'checksum',
] as const;

export const READONLY_SOURCE_FIELDS = [
  'id',
  'title',
  'type',
  'source',
  'addedAt',
  'revisionId',
  'revisionNo',
  'charCount',
  'readerText',
  'blocks',
] as const;

export const READONLY_ARTIFACT_KINDS = [
  'handout',
  'infographic',
  'video_storyboard',
  'controlled_exercise',
  'outline',
  'compare',
] as const;

export type ReadonlyArtifactKind = (typeof READONLY_ARTIFACT_KINDS)[number];

export const READONLY_ARTIFACT_ALLOWLIST: Record<ReadonlyArtifactKind, readonly string[]> = {
  handout: ['kind', 'id', 'title', 'subtitle', 'createdAt', 'updatedAt', 'provenance', 'layout', 'pages', 'evidence'],
  infographic: ['kind', 'id', 'title', 'subtitle', 'createdAt', 'updatedAt', 'provenance', 'metrics', 'points'],
  video_storyboard: ['kind', 'id', 'title', 'createdAt', 'updatedAt', 'provenance', 'chapters', 'evidence'],
  controlled_exercise: ['kind', 'id', 'title', 'createdAt', 'updatedAt', 'provenance', 'templateVersion', 'items', 'evidence'],
  outline: ['kind', 'id', 'title', 'createdAt', 'provenance', 'sections'],
  compare: ['kind', 'id', 'title', 'createdAt', 'provenance', 'closedBook', 'columns', 'rows'],
};

export const READONLY_FORBIDDEN_FIELDS = [
  'studyPrefs', 'scoreTier', 'customPace', 'highlights', 'replan', 'lessonPages', 'ink', 'inkMeta',
  'guide', 'study', 'problem', 'board', 'check', 'drill', 'learn', 'global-olm', 'xunye:global-olm:v1',
  'sourceTree', 'checkedNoteIds', 'qaContext', 'context',
  'qaTurns',
  'qaDraft',
  'qaMode',
  'quizAttempts',
  'reviewRechecks',
  'reviewTestRecords',
  'cards',
  'excerpts',
  'notes',
  'sourceArchive',
  'sourceLineage',
  'weakStats',
  'pendingReview',
  'blocked',
  'wrong',
  'rawText',
  'checkedDocIds',
  'readerFontPx',
  'apiKey',
  'secret',
  'token',
  'password',
  'credential',
  'privatePath',
  'filePath',
  'localPath',
] as const;

export const READONLY_EXCLUDED_CATEGORIES = [
  '自由对话已剔除（qaTurns / qaDraft）',
  '错题、自测与复查记录已剔除（quizAttempts / review*）',
  '薄弱标记、错因与闪卡复习历史已剔除（cards / weakStats）',
  '笔记、摘录与来源归档已剔除（notes / excerpts / sourceArchive）',
  '凭据与密钥已脱敏剔除',
  '私人路径已脱敏剔除',
  '非可公开来源与未选产物已剔除',
] as const;

export interface ReadonlyPackSnapshot {
  notebook: Notebook;
  docs: Doc[];
  chunks?: Chunk[];
  workspace: WorkspaceState;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function canonicalStringify(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (input === undefined) return undefined;
    if (input === null) return null;
    if (Array.isArray(input)) return input.map((item) => normalize(item) ?? null);
    if (typeof input === 'object') {
      const out: Record<string, unknown> = {};
      const record = input as Record<string, unknown>;
      for (const key of Object.keys(record).sort()) {
        const normalized = normalize(record[key]);
        if (normalized !== undefined) out[key] = normalized;
      }
      return out;
    }
    if (typeof input === 'number' && !Number.isFinite(input)) return null;
    return input;
  };
  return JSON.stringify(normalize(value));
}

function fnv1aX2(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

// ============ 凭据与私人路径脱敏 ============
const CREDENTIAL_REPLACEMENT = '[已剔除凭据]';
const PATH_REPLACEMENT = '[已剔除私人路径]';

function freshPatterns(patterns: RegExp[]): RegExp[] {
  return patterns.map((pattern) => new RegExp(pattern.source, pattern.flags));
}

const CREDENTIAL_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk|pk|rk|ak)-[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|secret|password|passwd|pwd|authorization|token)\s*[:=：]\s*[^\s，。；;,]{3,}/gi,
  /(?:密钥|口令|密码|令牌)\s*[:：=]\s*[^\s，。；;,]{2,}/g,
];

const PRIVATE_PATH_PATTERNS: RegExp[] = [
  /file:\/\/\/?[^\s，。；;<>"']+/gi,
  /[A-Za-z]:[\\/][^\s，。；;<>"']+/g,
  /\\\\[^\s，。；;<>"']+/g,
  /\/(?:Users|home|var\/folders|private\/var)\/[^\s，。；;<>"']+/g,
  /~\/[^\s，。；;<>"']+/g,
];

export function scrubReadonlyText(input: string): { text: string; scrubbed: number } {
  let text = String(input ?? '');
  let scrubbed = 0;
  for (const pattern of freshPatterns(CREDENTIAL_PATTERNS)) {
    text = text.replace(pattern, () => {
      scrubbed += 1;
      return CREDENTIAL_REPLACEMENT;
    });
  }
  for (const pattern of freshPatterns(PRIVATE_PATH_PATTERNS)) {
    text = text.replace(pattern, () => {
      scrubbed += 1;
      return PATH_REPLACEMENT;
    });
  }
  return { text, scrubbed };
}

export function containsSensitiveText(input: string): boolean {
  return scrubReadonlyText(input).scrubbed > 0;
}

function scrubString(value: string): { text: string; scrubbed: number } {
  return scrubReadonlyText(value);
}

class ScrubCounter {
  total = 0;

  text(value: unknown): string {
    if (typeof value !== 'string') return '';
    const result = scrubReadonlyText(value);
    this.total += result.scrubbed;
    return result.text;
  }

  nullableText(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    return this.text(String(value));
  }
}

export interface PublicShareClassification {
  eligible: boolean;
  suspicious: boolean;
  reason?: string;
}

// 修订归属判定：按当前正文实际来源与显式授权重新判定，绝不因同名确认更新就继承旧公开身份。
// 旧版同名更新遗留且无法确认授权的记录一律排除并明示，只读判断不改动原记录。
export function classifyReadonlySource(
  doc: (Partial<Doc> & Pick<Doc, 'source'>) | null | undefined,
  archive: ArchivedSourceRevision[] = [],
): PublicShareClassification {
  if (!doc || !doc.source) return { eligible: false, suspicious: false, reason: '来源无效，默认剔除' };
  const revisionId =
    typeof doc.revisionId === 'string' && doc.revisionId.trim()
      ? doc.revisionId
      : typeof doc.id === 'string' && typeof doc.readerText === 'string'
        ? sourceRevisionOf(doc as Doc).revisionId
        : '';
  const revisionNo =
    typeof doc.revisionNo === 'number' && Number.isFinite(doc.revisionNo) && doc.revisionNo > 0
      ? Math.floor(doc.revisionNo)
      : 1;
  const source = doc.source;
  const isPublicKind = (kind: string | undefined) => kind === 'demo' || kind === 'discovery';
  if (!isPublicKind(source)) {
    if (doc.previousRevision && isPublicKind(doc.originSource ?? doc.previousRevision.source)) {
      return {
        eligible: false,
        suspicious: false,
        reason:
          '同名本地更新后的新正文按用户导入资料处理，未经单独公开授权，默认剔除（已保留原来源与旧修订关联）',
      };
    }
    return {
      eligible: false,
      suspicious: false,
      reason: '非可公开来源（仅支持自创演示资料或已授权公开快照），默认剔除',
    };
  }
  if (doc.publicShare) {
    if (doc.publicShare.authorized === true && doc.publicShare.revisionId === revisionId) {
      return { eligible: true, suspicious: false };
    }
    return {
      eligible: false,
      suspicious: true,
      reason: '公开授权标记与当前修订不一致，无法确认授权，已排除（未改动本册数据）',
    };
  }
  const revisionUpdateEvidence = (archive ?? []).some(
    (item) => item && item.sourceId === doc.id && item.reason === SOURCE_REVISION_UPDATE_REASON,
  );
  const legacyHashRevision = !doc.revisionId || isContentHashRevisionId(doc.revisionId);
  if (revisionNo > 1 || (doc.previousRevision && revisionUpdateEvidence)) {
    if (revisionUpdateEvidence || legacyHashRevision || doc.previousRevision) {
      return {
        eligible: false,
        suspicious: true,
        reason: '旧记录经同名更新，无法确认当前修订的公开授权，已排除（未清库、未覆盖、未改写原文）',
      };
    }
  }
  return { eligible: true, suspicious: false };
}

export function isPublicShareSource(
  doc: (Partial<Doc> & Pick<Doc, 'source'>) | null | undefined,
  archive: ArchivedSourceRevision[] = [],
): boolean {
  return classifyReadonlySource(doc, archive).eligible;
}

export function computeReadonlyPackChecksum(pack: Record<string, unknown>): string {
  const copy: Record<string, unknown> = { ...pack };
  delete copy.checksum;
  return fnv1aX2(canonicalStringify(copy));
}

function sanitizeEvidenceEntry(entry: HandoutEvidenceEntry, scrub: ScrubCounter): HandoutEvidenceEntry {
  return {
    index: Number(entry?.index ?? 0),
    docId: String(entry?.docId ?? ''),
    docTitle: scrub.text(entry?.docTitle ?? ''),
    revisionId: String(entry?.revisionId ?? ''),
    revisionNo: Number(entry?.revisionNo ?? 1),
    ...(entry?.docType ? { docType: String(entry.docType) } : {}),
    heading: scrub.text(entry?.heading ?? ''),
    chunkId: String(entry?.chunkId ?? ''),
    ...(entry?.locator ? { locator: scrub.text(entry.locator) } : {}),
    ...(entry?.quote ? { quote: scrub.text(entry.quote) } : {}),
  };
}

interface ArtifactCandidate {
  key: string;
  kind: ReadonlyArtifactKind;
  id: string;
  title: string;
  createdAt: number;
  sourceDocIds: string[];
  revisionRefs: { docId: string; revisionId: string }[];
}

function collectCitationDocIds(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    value.forEach((item) => collectCitationDocIds(item, out));
    return;
  }
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (typeof record.docId === 'string' && record.docId) out.add(record.docId);
  if (typeof record.sourceDocId === 'string' && record.sourceDocId) out.add(record.sourceDocId);
  for (const child of Object.values(record)) collectCitationDocIds(child, out);
}

function addRevisionRef(
  out: Map<string, Set<string>>,
  docId: string,
  revisionId: string,
): void {
  if (!docId || !revisionId) return;
  const set = out.get(docId) ?? new Set<string>();
  set.add(revisionId);
  out.set(docId, set);
}

// 收集产物引用中写明的修订标识（证据条目、引用锚点、快照、受控练习来源），用于导出时核对当前修订
function collectRevisionRefs(value: unknown, out: Map<string, Set<string>>): void {
  if (Array.isArray(value)) {
    value.forEach((item) => collectRevisionRefs(item, out));
    return;
  }
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  const docId = typeof record.docId === 'string' ? record.docId : '';
  if (docId) {
    if (typeof record.revisionId === 'string' && record.revisionId) {
      addRevisionRef(out, docId, record.revisionId);
    }
    for (const key of ['anchor', 'snapshot'] as const) {
      const nested = record[key];
      if (nested && typeof nested === 'object') {
        const revisionId = (nested as Record<string, unknown>).revisionId;
        if (typeof revisionId === 'string' && revisionId) addRevisionRef(out, docId, revisionId);
      }
    }
  }
  for (const child of Object.values(record)) collectRevisionRefs(child, out);
}

function artifactHasRevisionMismatch(candidate: ArtifactCandidate, docs: Doc[]): boolean {
  for (const ref of candidate.revisionRefs) {
    const doc = docs.find((item) => item.id === ref.docId);
    if (!doc) continue;
    if (sourceRevisionOf(doc).revisionId !== ref.revisionId) return true;
  }
  return false;
}

function collectArtifactCandidates(ws: WorkspaceState): ArtifactCandidate[] {
  const candidates: ArtifactCandidate[] = [];
  const push = (
    kind: ReadonlyArtifactKind,
    id: string,
    title: string,
    createdAt: number,
    sourceIds: Set<string>,
    revisionRefs: Map<string, Set<string>>,
  ) => {
    candidates.push({
      key: `${kind}:${id}`,
      kind,
      id,
      title: title || '未命名产物',
      createdAt: createdAt || 0,
      sourceDocIds: Array.from(sourceIds),
      revisionRefs: Array.from(revisionRefs).flatMap(([docId, set]) =>
        Array.from(set).map((revisionId) => ({ docId, revisionId })),
      ),
    });
  };
  for (const handout of (ws.handouts ?? []) as HandoutArtifact[]) {
    const ids = new Set<string>();
    const revs = new Map<string, Set<string>>();
    for (const entry of handout.evidence ?? []) if (entry?.docId) ids.add(entry.docId);
    for (const page of handout.pages ?? []) {
      for (const block of page.blocks ?? []) {
        const docId = block.citation?.docId;
        if (docId) ids.add(docId);
        collectRevisionRefs(block.citation, revs);
      }
    }
    collectRevisionRefs(handout.evidence ?? [], revs);
    push('handout', handout.id, handout.title, handout.createdAt, ids, revs);
  }
  for (const info of (ws.infographics ?? []) as InfographicArtifact[]) {
    const ids = new Set<string>();
    const revs = new Map<string, Set<string>>();
    collectCitationDocIds({ metrics: info.metrics, points: info.points }, ids);
    collectRevisionRefs({ metrics: info.metrics, points: info.points }, revs);
    push('infographic', info.id, info.title, info.createdAt, ids, revs);
  }
  for (const video of (ws.videoOverviews ?? []) as VideoOverviewArtifact[]) {
    const ids = new Set<string>();
    const revs = new Map<string, Set<string>>();
    for (const entry of video.evidence ?? []) if (entry?.docId) ids.add(entry.docId);
    collectCitationDocIds(video.chapters ?? [], ids);
    collectRevisionRefs({ evidence: video.evidence ?? [], chapters: video.chapters ?? [] }, revs);
    push('video_storyboard', video.id, video.title, video.createdAt, ids, revs);
  }
  for (const exercise of (ws.controlledExercises ?? []) as ControlledExerciseArtifact[]) {
    const ids = new Set<string>();
    const revs = new Map<string, Set<string>>();
    for (const item of exercise.items ?? []) {
      const ref = item?.sourceRef;
      if (ref?.docId) ids.add(ref.docId);
    }
    for (const entry of exercise.evidence ?? []) if (entry?.docId) ids.add(entry.docId);
    collectRevisionRefs({ items: exercise.items ?? [], evidence: exercise.evidence ?? [] }, revs);
    push('controlled_exercise', exercise.id, exercise.title, exercise.createdAt, ids, revs);
  }
  if (ws.outline) {
    const outline = ws.outline as OutlineArtifact;
    const ids = new Set<string>();
    const revs = new Map<string, Set<string>>();
    for (const section of outline.sections ?? []) {
      if (section?.docId) ids.add(section.docId);
    }
    collectRevisionRefs(outline.sections ?? [], revs);
    push('outline', outline.id, outline.title, outline.createdAt, ids, revs);
  }
  if (ws.compare) {
    const compare = ws.compare as CompareArtifact;
    const ids = new Set<string>();
    const revs = new Map<string, Set<string>>();
    for (const column of compare.columns ?? []) {
      if (column?.docId) ids.add(column.docId);
    }
    collectCitationDocIds(compare.rows ?? [], ids);
    if (compare.dimensions) collectCitationDocIds(compare.dimensions, ids);
    collectRevisionRefs({ rows: compare.rows ?? [], dimensions: compare.dimensions ?? null }, revs);
    push('compare', compare.id, compare.title, compare.createdAt, ids, revs);
  }
  return candidates;
}

export interface ReadonlyPackOptions {
  now?: number;
  title?: string;
  notebookName?: string;
  selectedSourceIds?: string[];
  selectedArtifactKeys?: string[];
}

export interface ReadonlySourceOption {
  id: string;
  title: string;
  type: string;
  source: string;
  revisionId: string;
  revisionNo: number;
  eligible: boolean;
  reason?: string;
}

export interface ReadonlyArtifactOption {
  key: string;
  kind: ReadonlyArtifactKind;
  id: string;
  title: string;
  createdAt: number;
  sourceDocCount: number;
  eligible: boolean;
  reason?: string;
}

export interface ReadonlyExcludedCounts {
  freeChat: number;
  wrongPractice: number;
  weakMarkers: number;
  privateNotes: number;
  nonPublicSources: number;
  suspiciousSources: number;
  excludedArtifacts: number;
}

export interface ReadonlyPackPreview {
  generatedAt: number;
  title: string;
  notice: string;
  // 导出内容指纹（不含生成时间）：资料、修订、选项或授权变化都会变化，用于旧预览失效与导出复核
  fingerprint: string;
  sources: ReadonlySourceOption[];
  artifacts: ReadonlyArtifactOption[];
  selectedSources: string[];
  selectedArtifacts: string[];
  excluded: {
    categories: string[];
    sources: { id: string; title: string; reason: string }[];
    artifacts: { key: string; title: string; reason: string }[];
    counts: ReadonlyExcludedCounts;
  };
  excludedCounts: ReadonlyExcludedCounts;
  sensitiveHits: number;
  canBuild: boolean;
  blockingIssues: string[];
  warnings: string[];
  estimatedBytes: number;
}

interface SanitizedSource {
  id: string;
  title: string;
  type: string;
  source: string;
  addedAt: number;
  revisionId: string;
  revisionNo: number;
  charCount: number;
  readerText: string;
  blocks: { type: string; text: string; start: number; end: number }[];
}

function buildSanitizedSource(doc: Doc, scrub: ScrubCounter): SanitizedSource {
  const revision = sourceRevisionOf(doc);
  return {
    id: String(doc.id),
    title: scrub.text(doc.title),
    type: String(doc.type),
    source: String(doc.source),
    addedAt: Number(doc.addedAt ?? 0),
    revisionId: revision.revisionId,
    revisionNo: revision.revisionNo,
    charCount: Number(doc.charCount ?? 0),
    readerText: scrub.text(doc.readerText ?? ''),
    blocks: (doc.blocks ?? [])
      .filter((block) => block && (block.type === 'h' || block.type === 'p'))
      .map((block) => ({
        type: block.type,
        text: scrub.text(block.text ?? ''),
        start: Number(block.start ?? 0),
        end: Number(block.end ?? 0),
      })),
  };
}

function buildSanitizedArtifact(
  candidate: ArtifactCandidate,
  ws: WorkspaceState,
  selectedSourceSet: Set<string>,
  scrub: ScrubCounter,
): Record<string, unknown> | null {
  if (candidate.kind === 'handout') {
    const artifact = (ws.handouts ?? []).find((item) => item.id === candidate.id);
    if (!artifact) return null;
    return {
      kind: 'handout',
      id: artifact.id,
      title: scrub.text(artifact.title),
      ...(artifact.subtitle ? { subtitle: scrub.text(artifact.subtitle) } : {}),
      createdAt: Number(artifact.createdAt ?? 0),
      updatedAt: Number(artifact.updatedAt ?? 0),
      provenance: String(artifact.provenance ?? 'local_compose'),
      layout: String(artifact.layout ?? 'paper-classic'),
      pages: (artifact.pages ?? []).map((page) => ({
        id: page.id,
        pageNo: Number(page.pageNo ?? 0),
        kicker: scrub.text(page.kicker ?? ''),
        title: scrub.text(page.title ?? ''),
        lead: scrub.text(page.lead ?? ''),
        blocks: (page.blocks ?? []).map((block) => ({
          id: block.id,
          heading: scrub.text(block.heading ?? ''),
          body: scrub.text(block.body ?? ''),
          edited: Boolean(block.edited),
        })),
      })),
      evidence: (artifact.evidence ?? [])
        .filter((entry) => selectedSourceSet.has(entry.docId))
        .map((entry) => sanitizeEvidenceEntry(entry, scrub)),
    };
  }
  if (candidate.kind === 'infographic') {
    const artifact = (ws.infographics ?? []).find((item) => item.id === candidate.id);
    if (!artifact) return null;
    return {
      kind: 'infographic',
      id: artifact.id,
      title: scrub.text(artifact.title),
      subtitle: scrub.text(artifact.subtitle ?? ''),
      createdAt: Number(artifact.createdAt ?? 0),
      updatedAt: Number(artifact.updatedAt ?? 0),
      provenance: String(artifact.provenance ?? 'local_compose'),
      metrics: (artifact.metrics ?? [])
        .filter((metric) => selectedSourceSet.has(metric.citation?.docId ?? ''))
        .map((metric) => ({
          id: metric.id,
          label: scrub.text(metric.label ?? ''),
          value: scrub.text(metric.value ?? ''),
          unit: scrub.text(metric.unit ?? ''),
          note: scrub.text(metric.note ?? ''),
          evidenceIndex: Number(metric.citation?.index ?? 0),
        })),
      points: (artifact.points ?? [])
        .filter((point) => selectedSourceSet.has(point.citation?.docId ?? ''))
        .map((point) => ({
          id: point.id,
          heading: scrub.text(point.heading ?? ''),
          text: scrub.text(point.text ?? ''),
          evidenceIndex: Number(point.citation?.index ?? 0),
        })),
    };
  }
  if (candidate.kind === 'video_storyboard') {
    const artifact = (ws.videoOverviews ?? []).find((item) => item.id === candidate.id);
    if (!artifact) return null;
    return {
      kind: 'video_storyboard',
      id: artifact.id,
      title: scrub.text(artifact.title),
      createdAt: Number(artifact.createdAt ?? 0),
      updatedAt: Number(artifact.updatedAt ?? 0),
      provenance: String(artifact.provenance ?? 'local_compose'),
      chapters: (artifact.chapters ?? []).map((chapter) => ({
        index: Number(chapter.index ?? 0),
        startSec: Number(chapter.startSec ?? 0),
        endSec: Number(chapter.endSec ?? 0),
        kicker: scrub.text(chapter.kicker ?? ''),
        title: scrub.text(chapter.title ?? ''),
        subtitle: scrub.text(chapter.subtitle ?? ''),
        evidenceIndex: Number(chapter.evidenceIndex ?? 0),
        chart: {
          kind: chapter.chart?.kind === 'bar' ? 'bar' : 'quote_cards',
          title: scrub.text(chapter.chart?.title ?? ''),
          unit: scrub.text(chapter.chart?.unit ?? ''),
          items: (chapter.chart?.items ?? []).map((item) => ({
            label: scrub.text(item.label ?? ''),
            value: scrub.text(item.value ?? ''),
            unit: scrub.text(item.unit ?? ''),
            text: scrub.text(item.text ?? ''),
            evidenceIndex: Number(item.evidenceIndex ?? 0),
          })),
        },
      })),
      evidence: (artifact.evidence ?? [])
        .filter((entry) => selectedSourceSet.has(entry.docId))
        .map((entry) => sanitizeEvidenceEntry(entry, scrub)),
    };
  }
  if (candidate.kind === 'controlled_exercise') {
    const artifact = (ws.controlledExercises ?? []).find((item) => item.id === candidate.id);
    if (!artifact) return null;
    return {
      kind: 'controlled_exercise',
      id: artifact.id,
      title: scrub.text(artifact.title),
      createdAt: Number(artifact.createdAt ?? 0),
      updatedAt: Number(artifact.updatedAt ?? 0),
      provenance: String(artifact.provenance ?? 'local_compose'),
      templateVersion: String(artifact.templateVersion ?? 'r7-3'),
      items: (artifact.items ?? []).map((item) => ({
        id: item.id,
        template: String(item.template),
        prompt: scrub.text(item.prompt ?? ''),
        ...(item.options
          ? {
              options: item.options.map((option) => ({
                id: option.id,
                label: scrub.text(option.label ?? ''),
              })),
            }
          : {}),
        ...(item.correctOptionId ? { correctOptionId: item.correctOptionId } : {}),
        ...(typeof item.numerator === 'number' ? { numerator: item.numerator } : {}),
        ...(typeof item.denominator === 'number' ? { denominator: item.denominator } : {}),
        ...(typeof item.divisor === 'number' ? { divisor: item.divisor } : {}),
        ...(item.unit ? { unit: scrub.text(item.unit) } : {}),
        ...(item.sourceRef
          ? {
              sourceRef: {
                evidenceIndex: Number(item.sourceRef.evidenceIndex ?? 0),
                docId: item.sourceRef.docId,
                docTitle: scrub.text(item.sourceRef.docTitle ?? ''),
                revisionId: String(item.sourceRef.revisionId ?? ''),
                revisionNo: Number(item.sourceRef.revisionNo ?? 1),
                locator: scrub.text(item.sourceRef.locator ?? ''),
                quote: scrub.text(item.sourceRef.quote ?? ''),
              },
            }
          : {}),
        explain: scrub.text(item.explain ?? ''),
        ...(item.isolatedNote ? { isolatedNote: scrub.text(item.isolatedNote) } : {}),
      })),
      evidence: (artifact.evidence ?? [])
        .filter((entry) => selectedSourceSet.has(entry.docId))
        .map((entry) => sanitizeEvidenceEntry(entry, scrub)),
    };
  }
  if (candidate.kind === 'outline') {
    const artifact = ws.outline as OutlineArtifact | null;
    if (!artifact || artifact.id !== candidate.id) return null;
    return {
      kind: 'outline',
      id: artifact.id,
      title: scrub.text(artifact.title),
      createdAt: Number(artifact.createdAt ?? 0),
      provenance: String(artifact.provenance ?? 'local_compose'),
      sections: (artifact.sections ?? [])
        .filter((section) => selectedSourceSet.has(section.docId))
        .map((section) => ({
          heading: scrub.text(section.heading ?? ''),
          docId: section.docId,
          docTitle: scrub.text(section.docTitle ?? ''),
          ...(section.category ? { category: section.category } : {}),
          points: (section.points ?? []).map((point) => ({
            text: scrub.text(point.text ?? ''),
          })),
        })),
    };
  }
  if (candidate.kind === 'compare') {
    const artifact = ws.compare as CompareArtifact | null;
    if (!artifact || artifact.id !== candidate.id) return null;
    return {
      kind: 'compare',
      id: artifact.id,
      title: scrub.text(artifact.title),
      createdAt: Number(artifact.createdAt ?? 0),
      provenance: String(artifact.provenance ?? 'local_compose'),
      closedBook: Boolean(artifact.closedBook),
      columns: (artifact.columns ?? [])
        .filter((column) => selectedSourceSet.has(column.docId))
        .map((column) => ({
          docId: column.docId,
          docTitle: scrub.text(column.docTitle ?? ''),
        })),
      rows: (artifact.rows ?? []).map((row) => ({
        term: scrub.text(row.term ?? ''),
        cells: (row.cells ?? []).map((cell) => ({
          text: cell.text === null || cell.text === undefined ? null : scrub.text(cell.text),
        })),
      })),
    };
  }
  return null;
}

interface ComposeResult {
  selectedSources: Doc[];
  selectedArtifactKeys: string[];
  ineligibleSelectedArtifacts: { key: string; title: string; reason: string }[];
  content: {
    sources: SanitizedSource[];
    artifacts: Record<string, unknown>[];
    evidence: HandoutEvidenceEntry[];
  };
  scrubbedValues: number;
  excludedCounts: ReadonlyExcludedCounts;
}

function composeReadonlySelection(snapshot: ReadonlyPackSnapshot, options: ReadonlyPackOptions): ComposeResult {
  const docs = Array.isArray(snapshot?.docs) ? snapshot.docs : [];
  const ws = (snapshot?.workspace ?? {}) as WorkspaceState;
  const archive = Array.isArray(ws.sourceArchive) ? ws.sourceArchive : [];
  const classifications = new Map(docs.map((doc) => [doc.id, classifyReadonlySource(doc, archive)]));
  const eligibleDocs = docs.filter((doc) => classifications.get(doc.id)?.eligible);
  const eligibleIds = new Set(eligibleDocs.map((doc) => doc.id));
  const requestedSources =
    options.selectedSourceIds === undefined
      ? new Set(eligibleDocs.map((doc) => doc.id))
      : new Set(options.selectedSourceIds);
  const selectedSources = eligibleDocs.filter((doc) => requestedSources.has(doc.id));
  const selectedSourceSet = new Set(selectedSources.map((doc) => doc.id));
  const candidates = collectArtifactCandidates(ws);
  const requestedArtifacts = new Set(options.selectedArtifactKeys ?? []);
  const selectedEligibleCandidates: ArtifactCandidate[] = [];
  const ineligibleSelectedArtifacts: { key: string; title: string; reason: string }[] = [];
  for (const candidate of candidates) {
    if (!requestedArtifacts.has(candidate.key)) continue;
    let reason = '';
    if (candidate.sourceDocIds.length === 0) reason = '缺少可核对来源，已剔除';
    else if (candidate.sourceDocIds.some((id) => !eligibleIds.has(id))) reason = '引用非可公开来源，已剔除';
    else if (artifactHasRevisionMismatch(candidate, docs)) reason = '引用修订与当前修订不一致，已剔除';
    else if (candidate.sourceDocIds.some((id) => !selectedSourceSet.has(id))) reason = '引用未选公开来源，已剔除';
    if (reason) {
      const scrubTitle = scrubReadonlyText(candidate.title).text;
      ineligibleSelectedArtifacts.push({ key: candidate.key, title: scrubTitle, reason });
    } else {
      selectedEligibleCandidates.push(candidate);
    }
  }
  const scrub = new ScrubCounter();
  const sanitizedSources = selectedSources.map((doc) => buildSanitizedSource(doc, scrub));
  const artifacts: Record<string, unknown>[] = [];
  const evidenceMap = new Map<string, HandoutEvidenceEntry>();
  for (const candidate of selectedEligibleCandidates) {
    const sanitized = buildSanitizedArtifact(candidate, ws, selectedSourceSet, scrub);
    if (!sanitized) continue;
    artifacts.push(sanitized);
    const entries = (sanitized.evidence as HandoutEvidenceEntry[] | undefined) ?? [];
    for (const entry of entries) {
      if (!selectedSourceSet.has(entry.docId)) continue;
      const key = `${entry.docId}|${entry.docTitle}|${entry.heading}|${entry.revisionId}|${entry.quote ?? ''}`;
      if (!evidenceMap.has(key)) evidenceMap.set(key, entry);
    }
  }
  const excludedCounts: ReadonlyExcludedCounts = {
    freeChat: Array.isArray(ws.qaTurns) ? ws.qaTurns.length : 0,
    wrongPractice:
      (Array.isArray(ws.quizAttempts) ? ws.quizAttempts.length : 0) +
      (Array.isArray(ws.reviewRechecks) ? ws.reviewRechecks.length : 0) +
      (Array.isArray(ws.reviewTestRecords) ? ws.reviewTestRecords.length : 0),
    weakMarkers: Array.isArray(ws.cards) ? ws.cards.length : 0,
    privateNotes:
      (Array.isArray(ws.notes) ? ws.notes.length : 0) +
      (Array.isArray(ws.excerpts) ? ws.excerpts.length : 0) +
      (Array.isArray(ws.sourceArchive) ? ws.sourceArchive.length : 0),
    nonPublicSources: docs.filter((doc) => !classifications.get(doc.id)?.eligible).length,
    suspiciousSources: docs.filter((doc) => classifications.get(doc.id)?.suspicious).length,
    excludedArtifacts: ineligibleSelectedArtifacts.length,
  };
  return {
    selectedSources,
    selectedArtifactKeys: selectedEligibleCandidates.map((candidate) => candidate.key),
    ineligibleSelectedArtifacts,
    content: {
      sources: sanitizedSources,
      artifacts,
      evidence: Array.from(evidenceMap.values()).sort((a, b) => a.index - b.index || a.docTitle.localeCompare(b.docTitle)),
    },
    scrubbedValues: scrub.total,
    excludedCounts,
  };
}

function defaultPackTitle(snapshot: ReadonlyPackSnapshot, options: ReadonlyPackOptions): string {
  if (options.title && options.title.trim()) return options.title.trim();
  const name = options.notebookName || snapshot?.notebook?.name || '学习本';
  return `${name} 只读副本`;
}

export function buildReadonlyPackPreview(
  snapshot: ReadonlyPackSnapshot,
  options: ReadonlyPackOptions = {},
): ReadonlyPackPreview {
  const docs = Array.isArray(snapshot?.docs) ? snapshot.docs : [];
  const ws = (snapshot?.workspace ?? {}) as WorkspaceState;
  const archive = Array.isArray(ws.sourceArchive) ? ws.sourceArchive : [];
  const generatedAt = options.now ?? Date.now();
  const compose = composeReadonlySelection(snapshot, options);
  const classifications = new Map(docs.map((doc) => [doc.id, classifyReadonlySource(doc, archive)]));
  const eligibleDocIds = new Set(docs.filter((doc) => classifications.get(doc.id)?.eligible).map((doc) => doc.id));
  const selectedSourceSet = new Set(compose.selectedSources.map((doc) => doc.id));
  const sources: ReadonlySourceOption[] = docs.map((doc) => {
    const classification = classifications.get(doc.id) ?? { eligible: false, suspicious: false };
    const eligible = Boolean(classification.eligible);
    const revision = sourceRevisionOf(doc);
    return {
      id: doc.id,
      title: scrubReadonlyText(doc.title ?? '').text,
      type: String(doc.type ?? ''),
      source: String(doc.source ?? ''),
      revisionId: revision.revisionId,
      revisionNo: revision.revisionNo,
      eligible,
      ...(eligible
        ? {}
        : {
            reason:
              classification.reason ??
              '非可公开来源（仅支持自创演示资料或已授权公开快照），默认剔除',
          }),
    };
  });
  const artifacts: ReadonlyArtifactOption[] = collectArtifactCandidates(ws).map((candidate) => {
    let reason = '';
    if (candidate.sourceDocIds.length === 0) reason = '缺少可核对来源';
    else if (candidate.sourceDocIds.some((id) => !eligibleDocIds.has(id))) reason = '引用非可公开来源，默认剔除';
    else if (artifactHasRevisionMismatch(candidate, docs)) reason = '引用修订与当前修订不一致，已剔除';
    else if (candidate.sourceDocIds.some((id) => !selectedSourceSet.has(id))) reason = '引用未选公开来源，请先勾选对应来源';
    return {
      key: candidate.key,
      kind: candidate.kind,
      id: candidate.id,
      title: scrubReadonlyText(candidate.title).text,
      createdAt: candidate.createdAt,
      sourceDocCount: candidate.sourceDocIds.length,
      eligible: !reason,
      ...(reason ? { reason } : {}),
    };
  });
  const selectedSourceIds = compose.selectedSources.map((doc) => doc.id);
  const selectedArtifactKeys = compose.selectedArtifactKeys;
  const blockingIssues: string[] = [];
  if (compose.selectedSources.length === 0) {
    blockingIssues.push('至少选择一份可公开来源，才能生成只读副本。');
  }
  const warnings: string[] = [];
  for (const item of compose.ineligibleSelectedArtifacts) {
    warnings.push(`已跳过不可公开的选定产物《${item.title}》：${item.reason}`);
  }
  const suspiciousDocs = docs.filter((doc) => classifications.get(doc.id)?.suspicious);
  const extraCategories: string[] = [];
  if (suspiciousDocs.length > 0) {
    const names = suspiciousDocs.map((doc) => `《${doc.title}》`).join('、');
    const note = `无法确认当前修订公开授权的旧记录 ${suspiciousDocs.length} 份已排除（未清库、未覆盖、未改写原文）：${names}`;
    warnings.push(note);
    extraCategories.push(note);
  }
  if (compose.scrubbedValues > 0) {
    warnings.push(`公开候选内容中发现 ${compose.scrubbedValues} 处疑似凭据或私人路径，已在只读包中脱敏剔除。`);
  }
  const previewCore = {
    format: READONLY_PACK_FORMAT,
    packVersion: READONLY_PACK_VERSION,
    generatedAt,
    provenance: 'local_compose',
    notice: READONLY_PACK_NOTICE,
    title: scrubReadonlyText(defaultPackTitle(snapshot, options)).text,
    sources: compose.content.sources,
    artifacts: compose.content.artifacts,
    evidence: compose.content.evidence,
  };
  const fingerprint = fnv1aX2(
    canonicalStringify({
      title: previewCore.title,
      sources: previewCore.sources,
      artifacts: previewCore.artifacts,
      evidence: previewCore.evidence,
    }),
  );
  return {
    generatedAt,
    title: previewCore.title,
    notice: READONLY_PACK_NOTICE,
    fingerprint,
    sources,
    artifacts,
    selectedSources: selectedSourceIds,
    selectedArtifacts: selectedArtifactKeys,
    excluded: {
      categories: [...READONLY_EXCLUDED_CATEGORIES, ...extraCategories],
      sources: docs
        .filter((doc) => !eligibleDocIds.has(doc.id))
        .map((doc) => ({
          id: doc.id,
          title: scrubReadonlyText(doc.title ?? '').text,
          reason: classifications.get(doc.id)?.reason ?? '非可公开来源，默认剔除',
        })),
      artifacts: compose.ineligibleSelectedArtifacts,
      counts: compose.excludedCounts,
    },
    excludedCounts: compose.excludedCounts,
    sensitiveHits: compose.scrubbedValues,
    canBuild: blockingIssues.length === 0,
    blockingIssues,
    warnings,
    estimatedBytes: JSON.stringify(previewCore).length,
  };
}

export interface ReadonlyPack {
  format: typeof READONLY_PACK_FORMAT;
  packVersion: number;
  generatedAt: number;
  provenance: 'local_compose';
  notice: string;
  title: string;
  sources: SanitizedSource[];
  artifacts: Record<string, unknown>[];
  evidence: HandoutEvidenceEntry[];
  excluded: {
    categories: string[];
    counts: { freeChat: number; wrongPractice: number; weakMarkers: number; notesAndExcerpts: number; scrubbedValues: number };
  };
  manifest: {
    allowlistVersion: string;
    sourceFields: string[];
    artifactKinds: string[];
    counts: { sources: number; artifacts: number; evidence: number };
  };
  checksum: { algorithm: string; value: string };
}

export interface ReadonlyPackBuildResult {
  ok: boolean;
  preview: ReadonlyPackPreview;
  pack?: ReadonlyPack;
  issues: string[];
}

export function buildReadonlyPack(
  snapshot: ReadonlyPackSnapshot,
  options: ReadonlyPackOptions = {},
): ReadonlyPackBuildResult {
  const preview = buildReadonlyPackPreview(snapshot, options);
  if (!preview.canBuild) {
    return { ok: false, preview, issues: [...preview.blockingIssues] };
  }
  const compose = composeReadonlySelection(snapshot, options);
  const ws = (snapshot?.workspace ?? {}) as WorkspaceState;
  const scrub = new ScrubCounter();
  const title = scrub.text(defaultPackTitle(snapshot, options));
  const sources = compose.content.sources;
  const artifacts = compose.content.artifacts;
  const evidence = compose.content.evidence;
  const notesAndExcerpts =
    (Array.isArray(ws.notes) ? ws.notes.length : 0) +
    (Array.isArray(ws.excerpts) ? ws.excerpts.length : 0) +
    (Array.isArray(ws.sourceArchive) ? ws.sourceArchive.length : 0);
  const extraCategories =
    compose.excludedCounts.suspiciousSources > 0
      ? [`无法确认当前修订公开授权的旧记录 ${compose.excludedCounts.suspiciousSources} 份已排除（未清库、未覆盖、未改写原文）`]
      : [];
  const body: Omit<ReadonlyPack, 'checksum'> = {
    format: READONLY_PACK_FORMAT,
    packVersion: READONLY_PACK_VERSION,
    generatedAt: preview.generatedAt,
    provenance: 'local_compose' as const,
    notice: READONLY_PACK_NOTICE,
    title,
    sources,
    artifacts,
    evidence,
    excluded: {
      categories: [...READONLY_EXCLUDED_CATEGORIES, ...extraCategories],
      counts: {
        freeChat: compose.excludedCounts.freeChat,
        wrongPractice: compose.excludedCounts.wrongPractice,
        weakMarkers: compose.excludedCounts.weakMarkers,
        notesAndExcerpts,
        scrubbedValues: compose.scrubbedValues + scrub.total,
      },
    },
    manifest: {
      allowlistVersion: 'r7-4',
      sourceFields: [...READONLY_SOURCE_FIELDS],
      artifactKinds: [...READONLY_ARTIFACT_KINDS],
      counts: { sources: sources.length, artifacts: artifacts.length, evidence: evidence.length },
    },
  };
  const pack: ReadonlyPack = {
    ...body,
    checksum: { algorithm: READONLY_PACK_ALGORITHM, value: computeReadonlyPackChecksum(body as unknown as Record<string, unknown>) },
  };
  const issues: string[] = [];
  const verify = verifyReadonlyPack(pack);
  if (!verify.ok) issues.push(...verify.issues);
  return { ok: issues.length === 0, preview, pack, issues };
}

export function serializeReadonlyPack(pack: ReadonlyPack): string {
  return JSON.stringify(pack, null, 2);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function walkKeys(value: unknown, forbidden: Set<string>, issues: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item) => walkKeys(item, forbidden, issues));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (forbidden.has(key) || /^ink:/i.test(key.normalize('NFKC'))) {
      issues.push(`只读包出现允许字段清单外的禁止字段：${key}。`);
    }
    walkKeys(child, forbidden, issues);
  }
}

export interface ReadonlyPackVerifyResult {
  ok: boolean;
  issues: string[];
  pack?: ReadonlyPack;
  summary?: { sources: number; artifacts: number; evidence: number; checksum: string };
}

export function verifyReadonlyPack(raw: string | unknown): ReadonlyPackVerifyResult {
  const issues: string[] = [];
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, issues: ['只读包不是有效的 JSON，无法离线重开。'] };
    }
  }
  if (!isRecord(parsed)) return { ok: false, issues: ['只读包结构无效：顶层必须是对象。'] };
  if (parsed.format !== READONLY_PACK_FORMAT && parsed.format !== 'xunye-readonly-pack') issues.push('只读包格式不匹配。');
  if (parsed.packVersion !== READONLY_PACK_VERSION) {
    issues.push(`不支持的只读包版本：${String(parsed.packVersion)}（当前仅支持版本 ${READONLY_PACK_VERSION}）。`);
  }
  const allowTop = new Set<string>(READONLY_ALLOWLIST_FIELDS);
  for (const key of Object.keys(parsed)) {
    if (!allowTop.has(key)) issues.push(`只读包出现允许字段清单外的字段：${key}。`);
  }
  for (const required of ['title', 'sources', 'artifacts', 'evidence', 'excluded', 'manifest', 'checksum']) {
    if (!(required in parsed)) issues.push(`只读包缺少字段：${required}。`);
  }
  if (!Array.isArray(parsed.sources)) issues.push('只读包来源列表无效。');
  if (!Array.isArray(parsed.artifacts)) issues.push('只读包产物列表无效。');
  if (!Array.isArray(parsed.evidence)) issues.push('只读包证据索引无效。');
  if (typeof parsed.notice !== 'string' || !parsed.notice.includes('未实现远端授权或撤销') || !parsed.notice.includes('不上线、不分享')) {
    issues.push('只读包缺少“未实现远端授权或撤销，不上线、不分享”的明示。');
  }
  if (!isRecord(parsed.checksum) || parsed.checksum.algorithm !== READONLY_PACK_ALGORITHM || typeof parsed.checksum.value !== 'string') {
    issues.push('只读包缺少有效校验和。');
  }
  if (Array.isArray(parsed.sources)) {
    const allowedSourceFields = new Set<string>(READONLY_SOURCE_FIELDS);
    parsed.sources.forEach((source, index) => {
      if (!isRecord(source)) {
        issues.push(`来源 ${index + 1} 结构无效。`);
        return;
      }
      for (const key of Object.keys(source)) {
        if (!allowedSourceFields.has(key)) issues.push(`来源出现允许字段清单外的字段：${key}。`);
      }
      if (source.source !== 'demo' && source.source !== 'discovery') {
        issues.push(`来源 ${String(source.id ?? index + 1)} 不是可公开来源类型。`);
      }
    });
  }
  if (Array.isArray(parsed.artifacts)) {
    parsed.artifacts.forEach((artifact, index) => {
      if (!isRecord(artifact)) {
        issues.push(`产物 ${index + 1} 结构无效。`);
        return;
      }
      const kind = String(artifact.kind ?? '');
      const allowed = READONLY_ARTIFACT_ALLOWLIST[kind as ReadonlyArtifactKind];
      if (!allowed) {
        issues.push(`只读包包含未授权的产物类型：${kind || '未知'}。`);
        return;
      }
      for (const key of Object.keys(artifact)) {
        if (!allowed.includes(key)) issues.push(`产物 ${kind} 出现允许字段清单外的字段：${key}。`);
      }
    });
  }
  walkKeys(parsed, new Set(READONLY_FORBIDDEN_FIELDS), issues);
  if (containsSensitiveText(JSON.stringify(parsed))) {
    issues.push('只读包仍含疑似凭据或私人路径，已拒绝离线重开。');
  }
  if (isRecord(parsed.checksum) && typeof parsed.checksum.value === 'string') {
    const expected = computeReadonlyPackChecksum(parsed);
    if (expected !== parsed.checksum.value) {
      issues.push('只读包完整性校验失败：内容与校验和不匹配。');
    }
  }
  // 去重并保持稳定顺序
  const uniqueIssues = Array.from(new Set(issues));
  if (uniqueIssues.length > 0) return { ok: false, issues: uniqueIssues };
  const pack = parsed as unknown as ReadonlyPack;
  return {
    ok: true,
    issues: [],
    pack,
    summary: {
      sources: pack.sources.length,
      artifacts: pack.artifacts.length,
      evidence: pack.evidence.length,
      checksum: pack.checksum.value,
    },
  };
}

// ============ 离线只读 HTML ============
function escapeHtml(value: string): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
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

function formatTime(seconds: number): string {
  const safe = Math.max(0, Number(seconds) || 0);
  const total = Math.floor(safe);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

const ARTIFACT_KIND_LABELS: Record<ReadonlyArtifactKind, string> = {
  handout: '逐页讲义',
  infographic: '单页信息图',
  video_storyboard: '视频概览图文分镜',
  controlled_exercise: '受控交互练习',
  outline: '复习提纲',
  compare: '对照表',
};

function renderArtifactBody(artifact: Record<string, unknown>): string {
  const kind = String(artifact.kind) as ReadonlyArtifactKind;
  if (kind === 'handout') {
    const pages = Array.isArray(artifact.pages) ? (artifact.pages as Record<string, unknown>[]) : [];
    return pages
      .map((page) => {
        const blocks = Array.isArray(page.blocks) ? (page.blocks as Record<string, unknown>[]) : [];
        return `<article class="ro-sub"><h4>${escapeHtml(String(page.title ?? ''))}</h4><p class="ro-meta">${escapeHtml(String(page.kicker ?? ''))} · 第 ${escapeHtml(String(page.pageNo ?? ''))} 页 · ${escapeHtml(String(page.lead ?? ''))}</p>${blocks
          .map(
            (block) =>
              `<div class="ro-block"><h5>${escapeHtml(String(block.heading ?? ''))}</h5><p>${escapeHtml(String(block.body ?? ''))}</p></div>`,
          )
          .join('')}</article>`;
      })
      .join('');
  }
  if (kind === 'infographic') {
    const metrics = Array.isArray(artifact.metrics) ? (artifact.metrics as Record<string, unknown>[]) : [];
    const points = Array.isArray(artifact.points) ? (artifact.points as Record<string, unknown>[]) : [];
    return `<div class="ro-metrics">${metrics
      .map(
        (metric) =>
          `<div class="ro-metric"><span class="ro-mono">${escapeHtml(String(metric.value ?? ''))}${escapeHtml(String(metric.unit ?? ''))} [${escapeHtml(String(metric.evidenceIndex ?? ''))}]</span><strong>${escapeHtml(String(metric.label ?? ''))}</strong><span>${escapeHtml(String(metric.note ?? ''))}</span></div>`,
      )
      .join('')}</div>${points
      .map(
        (point) =>
          `<p class="ro-point"><strong>${escapeHtml(String(point.heading ?? ''))}</strong>：${escapeHtml(String(point.text ?? ''))} <span class="ro-mono">[${escapeHtml(String(point.evidenceIndex ?? ''))}]</span></p>`,
      )
      .join('')}`;
  }
  if (kind === 'video_storyboard') {
    const chapters = Array.isArray(artifact.chapters) ? (artifact.chapters as Record<string, unknown>[]) : [];
    return chapters
      .map((chapter) => {
        const chart = isRecord(chapter.chart) ? chapter.chart : {};
        const items = Array.isArray(chart.items) ? (chart.items as Record<string, unknown>[]) : [];
        return `<article class="ro-sub"><p class="ro-meta"><span class="ro-mono">${formatTime(Number(chapter.startSec ?? 0))}–${formatTime(Number(chapter.endSec ?? 0))}</span> · ${escapeHtml(String(chapter.kicker ?? ''))}</p><h4>${escapeHtml(String(chapter.title ?? ''))}</h4><p>${escapeHtml(String(chapter.subtitle ?? ''))}</p><div class="ro-chart"><p class="ro-meta">图表分镜 · ${escapeHtml(String(chart.title ?? ''))}</p>${items
          .map(
            (item) =>
              `<p class="ro-mono">${escapeHtml(String(item.label ?? ''))} ${escapeHtml(String(item.value ?? ''))}${escapeHtml(String(item.unit ?? ''))} [${escapeHtml(String(item.evidenceIndex ?? ''))}] ${escapeHtml(String(item.text ?? ''))}</p>`,
          )
          .join('')}</div></article>`;
      })
      .join('');
  }
  if (kind === 'controlled_exercise') {
    const items = Array.isArray(artifact.items) ? (artifact.items as Record<string, unknown>[]) : [];
    return items
      .map((item, index) => {
        const options = Array.isArray(item.options) ? (item.options as Record<string, unknown>[]) : [];
        const ref = isRecord(item.sourceRef) ? item.sourceRef : {};
        return `<article class="ro-sub"><p class="ro-meta">第 ${index + 1} 题 · 受控模板 ${escapeHtml(String(item.template ?? ''))}</p><p class="ro-prompt">${escapeHtml(String(item.prompt ?? ''))}</p>${
          options.length > 0
            ? `<ul>${options.map((option) => `<li>${escapeHtml(String(option.label ?? ''))}</li>`).join('')}</ul>`
            : ''
        }<p class="ro-meta">来源：[${escapeHtml(String(ref.evidenceIndex ?? ''))}] 《${escapeHtml(String(ref.docTitle ?? ''))}》 v${escapeHtml(String(ref.revisionNo ?? ''))} · revisionId ${escapeHtml(String(ref.revisionId ?? ''))} · ${escapeHtml(String(ref.locator ?? ''))}</p></article>`;
      })
      .join('');
  }
  if (kind === 'outline') {
    const sections = Array.isArray(artifact.sections) ? (artifact.sections as Record<string, unknown>[]) : [];
    return sections
      .map((section) => {
        const points = Array.isArray(section.points) ? (section.points as Record<string, unknown>[]) : [];
        return `<article class="ro-sub"><h4>${escapeHtml(String(section.heading ?? ''))}</h4><p class="ro-meta">来源：${escapeHtml(String(section.docTitle ?? ''))}</p><ul>${points
          .map((point) => `<li>${escapeHtml(String(point.text ?? ''))}</li>`)
          .join('')}</ul></article>`;
      })
      .join('');
  }
  if (kind === 'compare') {
    const columns = Array.isArray(artifact.columns) ? (artifact.columns as Record<string, unknown>[]) : [];
    const rows = Array.isArray(artifact.rows) ? (artifact.rows as Record<string, unknown>[]) : [];
    return `<p class="ro-meta">对照来源：${columns.map((column) => escapeHtml(String(column.docTitle ?? ''))).join('、')}</p>${rows
      .map((row) => {
        const cells = Array.isArray(row.cells) ? (row.cells as Record<string, unknown>[]) : [];
        return `<p class="ro-point"><strong>${escapeHtml(String(row.term ?? ''))}</strong>：${cells
          .map((cell) => escapeHtml(cell.text === null || cell.text === undefined ? '（无）' : String(cell.text)))
          .join(' ｜ ')}</p>`;
      })
      .join('')}`;
  }
  return '';
}

export function renderReadonlyPackHtml(pack: ReadonlyPack): string {
  const noticeText = `${pack.notice} · 未实现远端授权或撤销 · 不上线、不分享 · 仅本地离线查看。`;
  const sourcesHtml = pack.sources
    .map(
      (source) => `<section class="ro-source" data-readonly-source="${escapeHtml(source.id)}">
  <h3>${escapeHtml(source.title)}</h3>
  <p class="ro-meta"><span class="ro-mono">${escapeHtml(source.type)} · v${source.revisionNo} · revisionId ${escapeHtml(source.revisionId)}</span> · 可公开来源（${escapeHtml(source.source)}）</p>
  <div class="ro-reading">${escapeHtml(source.readerText)}</div>
</section>`,
    )
    .join('\n');
  const artifactsHtml = pack.artifacts
    .map((artifact) => {
      const kind = String(artifact.kind) as ReadonlyArtifactKind;
      const label = ARTIFACT_KIND_LABELS[kind] ?? '选定产物';
      return `<section class="ro-artifact" data-readonly-artifact="${escapeHtml(`${kind}:${String(artifact.id ?? '')}`)}">
  <p class="ro-meta">选定产物 · ${escapeHtml(label)}</p>
  <h3>${escapeHtml(String(artifact.title ?? ''))}</h3>
  ${renderArtifactBody(artifact)}
</section>`;
    })
    .join('\n');
  const evidenceHtml = pack.evidence
    .map(
      (entry) =>
        `<li><span class="ro-mono">[${entry.index}]</span> 《${escapeHtml(entry.docTitle)}》 v${entry.revisionNo} · revisionId ${escapeHtml(entry.revisionId)} · ${escapeHtml(entry.locator || entry.heading)}${entry.quote ? ` · ${escapeHtml(entry.quote)}` : ''}</li>`,
    )
    .join('');
  const excludedHtml = pack.excluded.categories.map((item) => `<li>${escapeHtml(item)}</li>`).join('');
  const counts = pack.excluded.counts;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; font-src 'none'; connect-src 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(pack.title)} · 受控只读副本</title>
<style>
@page { size: A4; margin: 10mm; }
* { box-sizing: border-box; }
body { margin: 0; background: #F6F3EC; color: #1E1C19; font-family: "Noto Sans SC", "Microsoft YaHei UI", sans-serif; font-size: 14px; line-height: 1.65; text-align: left; }
.ro-sheet { width: 190mm; margin: 8mm auto; padding: 10mm; background: #FCFAF5; border: 1px solid #CFC7B8; }
.ro-head { padding-bottom: 10px; border-bottom: 2px solid #1E1C19; }
.ro-kicker { margin: 0 0 4px; font-size: 12.5px; color: #55504A; }
.ro-title { margin: 4px 0 8px; font-family: "Noto Serif SC", "SimSun", serif; font-size: 26px; line-height: 1.35; font-weight: 600; overflow-wrap: anywhere; }
.ro-notice { margin: 6px 0 0; padding: 8px 10px; background: #F4E3B0; border-left: 2px solid #79510E; color: #1E1C19; font-size: 13px; line-height: 1.65; overflow-wrap: anywhere; }
.ro-meta { margin: 2px 0; font-size: 12.5px; line-height: 1.6; color: #55504A; overflow-wrap: anywhere; }
.ro-h2 { margin: 14px 0 6px; padding-top: 10px; border-top: 1px solid #CFC7B8; font-family: "Noto Serif SC", "SimSun", serif; font-size: 19px; line-height: 1.45; font-weight: 600; }
.ro-source, .ro-artifact { margin: 0 0 10px; padding: 10px 12px; border: 1px solid #CFC7B8; background: #FCFAF5; overflow-wrap: anywhere; }
h3 { margin: 2px 0 6px; font-size: 16px; line-height: 1.5; font-weight: 600; overflow-wrap: anywhere; }
h4 { margin: 4px 0; font-size: 15px; line-height: 1.5; font-weight: 600; overflow-wrap: anywhere; }
h5 { margin: 2px 0; font-size: 13px; line-height: 1.5; font-weight: 600; overflow-wrap: anywhere; }
.ro-reading { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; line-height: 1.75; }
.ro-sub { margin: 8px 0 0; padding-top: 6px; border-top: 1px solid #E3DDD1; overflow-wrap: anywhere; }
.ro-block { margin: 4px 0; padding: 6px 8px; background: #EFEBE2; border-left: 2px solid #2D5B88; overflow-wrap: anywhere; }
.ro-block p, .ro-point, .ro-prompt { margin: 2px 0; overflow-wrap: anywhere; }
.ro-prompt { font-family: "Noto Serif SC", "SimSun", serif; font-size: 16px; line-height: 1.6; font-weight: 600; }
.ro-metrics { display: flex; flex-wrap: wrap; gap: 8px; margin: 4px 0; }
.ro-metric { display: flex; flex-direction: column; gap: 2px; padding: 6px 8px; border: 1px solid #CFC7B8; background: #EFEBE2; font-size: 12.5px; overflow-wrap: anywhere; }
.ro-chart { margin: 4px 0; padding: 6px 8px; border-left: 2px solid #3C7457; background: #EFEBE2; overflow-wrap: anywhere; }
.ro-mono { font-family: "JetBrains Mono", "Consolas", monospace; font-variant-numeric: tabular-nums; font-size: 12px; }
ul, ol { margin: 2px 0; padding-left: 20px; overflow-wrap: anywhere; }
.ro-footer { margin-top: 12px; padding-top: 8px; border-top: 1px solid #CFC7B8; font-size: 12px; line-height: 1.65; color: #55504A; overflow-wrap: anywhere; }
@media print { body { background: #FCFAF5; } .ro-sheet { margin: 0; padding: 0; border: none; width: auto; } }
</style>
</head>
<body>
<main class="ro-sheet" data-readonly-pack="true">
<header class="ro-head">
  <p class="ro-kicker">受控只读副本 · 允许字段清单生成 · 只读不可编辑</p>
  <h1 class="ro-title">${escapeHtml(pack.title)}</h1>
  <p class="ro-notice" data-readonly-notice="true">${escapeHtml(noticeText)}</p>
  <p class="ro-meta">版本 v${pack.packVersion} · 生成时间 ${escapeHtml(new Date(pack.generatedAt).toLocaleString('zh-CN'))} · 校验和 <span class="ro-mono">${escapeHtml(pack.checksum.value)}</span> · 来源 ${pack.manifest.counts.sources} 份 · 产物 ${pack.manifest.counts.artifacts} 项</p>
</header>
<section data-readonly-section="sources">
  <h2 class="ro-h2">可公开来源（${pack.sources.length}）</h2>
  ${sourcesHtml}
</section>
<section data-readonly-section="artifacts">
  <h2 class="ro-h2">选定产物（${pack.artifacts.length}）</h2>
  ${artifactsHtml || '<p class="ro-meta">未选择公开产物。</p>'}
</section>
<section data-readonly-section="evidence">
  <h2 class="ro-h2">证据索引</h2>
  <ol>${evidenceHtml || '<li>无</li>'}</ol>
</section>
<section data-readonly-section="excluded">
  <h2 class="ro-h2">默认剔除内容与脱敏说明</h2>
  <ul>${excludedHtml}</ul>
  <p class="ro-meta">已剔除自由对话 ${counts.freeChat} 条 · 错题/自测/复查 ${counts.wrongPractice} 条 · 薄弱标记与闪卡复习 ${counts.weakMarkers} 条 · 笔记/摘录/归档 ${counts.notesAndExcerpts} 条 · 脱敏值 ${counts.scrubbedValues} 处</p>
</section>
<footer class="ro-footer">
  <p>来源标识：本地规则编排（local_compose） · 生成标识：艾老师 · 受控只读副本 · 未调用在线模型 · 未实现远端授权或撤销 · 不上线、不分享。</p>
  <p>本文件为离线只读副本，不包含可编辑工作区、自由对话、错题记录、薄弱标记、凭据或私人路径；不可用于在线发布或分享。</p>
</footer>
</main>
</body>
</html>`;
}

export interface ReadonlyHtmlCheckResult {
  ok: boolean;
  checks: {
    chinese: boolean;
    sources: boolean;
    artifacts: boolean;
    privacy: boolean;
    offline: boolean;
  };
  issues: string[];
}

export function inspectReadonlyPackHtml(
  pack: ReadonlyPack,
  overrideHtml?: string,
): ReadonlyHtmlCheckResult {
  const html = overrideHtml ?? renderReadonlyPackHtml(pack);
  const plain = plainTextOfHtml(html);
  const checks = {
    chinese:
      hasChinese(pack.title) &&
      plain.includes(pack.title) &&
      !html.includes('\uFFFD') &&
      hasChinese(plain),
    sources:
      pack.sources.length > 0 &&
      pack.sources.every(
        (source) =>
          plain.includes(source.title) &&
          (source.revisionId === '' || html.includes(source.revisionId)) &&
          html.includes('data-readonly-source'),
      ),
    artifacts:
      pack.artifacts.every(
        (artifact) =>
          plain.includes(String(artifact.title ?? '')) &&
          html.includes('data-readonly-artifact'),
      ),
    privacy:
      !containsSensitiveText(html) &&
      !containsSensitiveText(JSON.stringify(pack.sources)) &&
      !containsSensitiveText(JSON.stringify(pack.artifacts)) &&
      plain.includes('自由对话') &&
      plain.includes('错题') &&
      plain.includes('薄弱标记') &&
      plain.includes('凭据') &&
      plain.includes('私人路径') &&
      html.includes('未实现远端授权或撤销') &&
      html.includes('不上线、不分享'),
    offline:
      html.includes('lang="zh-CN"') &&
      html.includes('@page') &&
      html.includes("default-src 'none'") &&
      !/<script\b/i.test(html) &&
      !/<link\b/i.test(html) &&
      !/\bsrc=/i.test(html) &&
      !/@import/i.test(html) &&
      !/<a\s[^>]*href=/i.test(html) &&
      !/https?:\/\//i.test(html) &&
      !/overflow\s*:\s*hidden/i.test(html) &&
      plain.includes('未实现远端授权或撤销') &&
      plain.includes('不上线、不分享'),
  };
  const issues: string[] = [];
  if (!checks.chinese) issues.push('中文检查未通过：标题、正文缺少中文或含乱码。');
  if (!checks.sources) issues.push('来源检查未通过：选定公开来源或修订标识缺失。');
  if (!checks.artifacts) issues.push('产物检查未通过：选定产物缺失或被篡改。');
  if (!checks.privacy) issues.push('隐私检查未通过：仍含疑似凭据/私人路径或缺少剔除说明。');
  if (!checks.offline) issues.push('离线检查未通过：含脚本、外链或缺少授权/撤销明示。');
  return { ok: Object.values(checks).every(Boolean), checks, issues };
}

export function readonlyPackFileNames(pack: Pick<ReadonlyPack, 'title'>): { json: string; html: string } {
  const base = String(pack.title ?? '').replace(/[\\/:*?"<>|\s·]+/g, '_').slice(0, 48) || '只读副本';
  return { json: `${base}_只读副本.json`, html: `${base}_只读副本.html` };
}

export interface ReadonlyReopenResult {
  verify: ReadonlyPackVerifyResult;
  pack: ReadonlyPack | null;
  html: string | null;
  htmlCheck: ReadonlyHtmlCheckResult | null;
}

export function reopenReadonlyPack(raw: string | unknown): ReadonlyReopenResult {
  const verify = verifyReadonlyPack(raw);
  if (!verify.ok || !verify.pack) {
    return { verify, pack: null, html: null, htmlCheck: null };
  }
  const pack = cloneJson(verify.pack);
  const html = renderReadonlyPackHtml(pack);
  const htmlCheck = inspectReadonlyPackHtml(pack, html);
  return { verify, pack, html, htmlCheck };
}
