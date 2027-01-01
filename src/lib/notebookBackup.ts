// R7-4 本册本地备份与校验恢复：带格式版本、双路校验和、摘要与冲突提示
// 恢复只创建新的学习本副本，绝不覆盖本机现有真实数据；全部在本机完成，不触网
import type { Chunk, Doc, Notebook, WorkspaceState } from './types.ts';
import type { InkDocV1, InkRow } from './inkCodec.ts';

import { normalizeStudy } from './guide.ts';

export const BACKUP_FORMAT = 'ai-laoshi-notebook-backup';
export const BACKUP_VERSION = 1;
export const BACKUP_SUPPORTED_VERSIONS = [1] as const;
export const BACKUP_ALGORITHM = 'fnv1a-x2';
export const BACKUP_NOTICE =
  '本册本地备份包含当前学习本的资料、分块与完整工作区（含自由对话、错题、薄弱标记、笔记等本册私有数据），仅供本人本机校验恢复；恢复时只新建学习本副本，不覆盖任何现有学习本。';

export interface NotebookBackupPayload {
  notebook: Notebook;
  docs: Doc[];
  chunks: Chunk[];
  workspace: WorkspaceState;
  ink?: InkRow[];
}

// 现有同步备份、登录搬入、冲突另存都只转交 notebook/docs/chunks/workspace。
// Symbol 让内存中的索引随工作区浅拷贝走，JSON 和 IndexedDB 结构化克隆均不收录它。
// 只有显式的 ink 分片/备份字段保存矢量数据，绝不把笔画混入正文或恢复信封。
const inkIndex = Symbol('notebook ink');
type LiveWorkspace = WorkspaceState & { [inkIndex]?: InkRow[] };
export const INK_BYTES = 2 * 1024 * 1024;
export function attachInk(ws: WorkspaceState, ink: InkRow[]): LiveWorkspace {
  return ink.length || inkIndex in ws ? { ...ws, [inkIndex]: ink } : ws;
}
export function liveInk(ws: LiveWorkspace) {
  return ws[inkIndex] ?? [];
}
export function explicitlyClearedInk(ws: LiveWorkspace, key: string) {
  return inkIndex in ws && !liveInk(ws).some(row => row.key === key);
}
export function changeNoteInk(ws: WorkspaceState, noteId: string, value: InkDocV1, recoveredAt?: number): WorkspaceState {
  const note = ws.notes.find(n => n.id === noteId);
  if (!note) return ws;
  const key = 'ink:' + noteId;
  const rows = liveInk(ws).filter(row => row.key !== key);
  const updatedAt = recoveredAt ?? Math.max(Date.now(), note.updatedAt + 1, (note.inkMeta?.updatedAt ?? 0) + 1);
  const next = { ...note, updatedAt };
  if (value.strokes.length || value.h > 960) {
    rows.push({ key, value });
    next.inkMeta = { updatedAt, strokeCount: value.strokes.length };
  } else delete next.inkMeta;
  return attachInk({ ...ws, notes: ws.notes.map(n => n === note ? next : n) }, rows);
}

/** 在写库、重导、验签前检查差分累加值。不能把损坏的分片当作空白页。 */
export function validInkDoc(doc: InkDocV1): boolean {
  if (!doc || doc.v !== 1 || doc.w !== 720 || !Number.isSafeInteger(doc.h) || doc.h < 1 || doc.h > 11520 ||
      !Array.isArray(doc.strokes) || doc.strokes.length > 8192 || Object.keys(doc).length !== 4) return false;
  let coordinates = 0;
  const seen = new Set<string>();
  for (const s of doc.strokes) {
    if (!s || Object.keys(s).length !== 4 || typeof s.id !== 'string' || !s.id || s.id.length > 80 || seen.has(s.id) ||
        !['ink', 'accent', 'hl'].includes(s.c) || ![2, 4, 12].includes(s.size) || !Array.isArray(s.pts) ||
        !s.pts.length || s.pts.length % 3 !== 0 || (coordinates += s.pts.length) > 360000) return false;
    seen.add(s.id);
    let x = 0, y = 0, p = 0;
    for (let i = 0; i < s.pts.length; i += 3) {
      const dx = s.pts[i], dy = s.pts[i + 1], dp = s.pts[i + 2];
      if (!Number.isInteger(dx) || !Number.isInteger(dy) || !Number.isInteger(dp)) return false;
      x += dx; y += dy; p += dp;
      if (x < 0 || x > 7200 || y < 0 || y > doc.h * 10 || p < 0 || p > 100) return false;
    }
  }
  return new TextEncoder().encode(JSON.stringify(doc)).length <= INK_BYTES;
}
export function checkedInk({ workspace, ink }: Pick<NotebookBackupPayload, 'workspace' | 'ink'>): InkRow[] {
  const notes = new Map(workspace.notes.map(n => ['ink:' + n.id, n]));
  const rows = ink === undefined ? liveInk(workspace).filter(row => notes.has(row.key)) : ink;
  const seen = new Set<string>();
  if (!Array.isArray(rows) || rows.length > 1998) throw Error('手写分片清单无效');
  for (const row of rows) {
    const note = notes.get(row?.key);
    if (!note || Object.keys(row).length !== 2 || seen.has(row.key) || !/^ink:[\w.:-]{1,156}$/.test(row.key) ||
        !validInkDoc(row.value) || (note.inkMeta !== undefined && (!note.inkMeta ||
          !Number.isSafeInteger(note.inkMeta.updatedAt) || note.inkMeta.updatedAt < 0 ||
          note.inkMeta.strokeCount !== row.value.strokes.length))) {
      throw Error('手写草稿校验未通过');
    }
    seen.add(row.key);
  }
  if (workspace.notes.some(n => n.inkMeta !== undefined && !seen.has('ink:' + n.id))) throw Error('手写草稿缺少分片');
  return rows;
}

export interface NotebookBackupSummary {
  notebookId: string;
  notebookName: string;
  docCount: number;
  chunkCount: number;
  noteCount: number;
  excerptCount: number;
  qaTurnCount: number;
  cardCount: number;
  artifactCount: number;
  quizAttemptCount: number;
  handoutCount: number;
  infographicCount: number;
  videoCount: number;
  exerciseCount: number;
  reportCount: number;
}

export interface NotebookBackupEnvelope {
  format: typeof BACKUP_FORMAT;
  version: number;
  appVersion: string;
  createdAt: number;
  algorithm: typeof BACKUP_ALGORITHM;
  checksum: string;
  summary: NotebookBackupSummary;
  payload: NotebookBackupPayload;
}

export interface NotebookBackupVerifyResult {
  ok: boolean;
  issues: string[];
  warnings: string[];
  backup?: NotebookBackupEnvelope;
  summary?: NotebookBackupSummary;
}

function normalizeForJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (Array.isArray(value)) return value.map((item) => normalizeForJson(item) ?? null);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      const normalized = normalizeForJson(record[key]);
      if (normalized !== undefined) out[key] = normalized;
    }
    return out;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  return value;
}

export function canonicalBackupStringify(value: unknown): string {
  return JSON.stringify(normalizeForJson(value));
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

export function cloneBackupPayload(payload: NotebookBackupPayload): NotebookBackupPayload {
  return JSON.parse(JSON.stringify(payload)) as NotebookBackupPayload;
}

export function summarizeBackupPayload(payload: NotebookBackupPayload): NotebookBackupSummary {
  const ws = payload.workspace ?? ({} as Partial<WorkspaceState>);
  return {
    notebookId: String(payload.notebook?.id ?? ''),
    notebookName: String(payload.notebook?.name ?? ''),
    docCount: Array.isArray(payload.docs) ? payload.docs.length : 0,
    chunkCount: Array.isArray(payload.chunks) ? payload.chunks.length : 0,
    noteCount: Array.isArray(ws.notes) ? ws.notes.length : 0,
    excerptCount: Array.isArray(ws.excerpts) ? ws.excerpts.length : 0,
    qaTurnCount: Array.isArray(ws.qaTurns) ? ws.qaTurns.length : 0,
    cardCount: Array.isArray(ws.cards) ? ws.cards.length : 0,
    artifactCount: Array.isArray(ws.artifacts) ? ws.artifacts.length : 0,
    quizAttemptCount: Array.isArray(ws.quizAttempts) ? ws.quizAttempts.length : 0,
    handoutCount: Array.isArray(ws.handouts) ? ws.handouts.length : 0,
    infographicCount: Array.isArray(ws.infographics) ? ws.infographics.length : 0,
    videoCount: Array.isArray(ws.videoOverviews) ? ws.videoOverviews.length : 0,
    exerciseCount: Array.isArray(ws.controlledExercises) ? ws.controlledExercises.length : 0,
    reportCount: Array.isArray(ws.reports) ? ws.reports.length : 0,
  };
}

function checksumOfBackupBody(body: {
  format: string;
  version: number;
  appVersion: string;
  createdAt: number;
  summary: NotebookBackupSummary;
  payload: NotebookBackupPayload;
}): string {
  return fnv1aX2(
    canonicalBackupStringify({
      format: body.format,
      version: body.version,
      appVersion: body.appVersion,
      createdAt: body.createdAt,
      summary: body.summary,
      payload: body.payload,
    }),
  );
}

export function buildNotebookBackup(
  snapshot: NotebookBackupPayload,
  options: { now?: number; appVersion?: string } = {},
): NotebookBackupEnvelope {
  const { notebook, docs, chunks, workspace } = snapshot;
  const ink = checkedInk(snapshot);
  const payload = cloneBackupPayload({ notebook, docs, chunks, workspace, ...(ink.length ? { ink } : {}) });
  payload.workspace = normalizeStudy(payload.workspace);
  const summary = summarizeBackupPayload(payload);
  const createdAt = options.now ?? Date.now();
  const appVersion = options.appVersion ?? '1.0.0';
  const checksum = checksumOfBackupBody({
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    appVersion,
    createdAt,
    summary,
    payload,
  });
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    appVersion,
    createdAt,
    algorithm: BACKUP_ALGORITHM,
    checksum,
    summary,
    payload,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function verifyNotebookBackup(raw: string | unknown): NotebookBackupVerifyResult {
  const issues: string[] = [];
  const warnings: string[] = [];
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, issues: ['备份文件不是有效的 JSON，无法读取。'], warnings };
    }
  }
  if (!isRecord(parsed)) {
    return { ok: false, issues: ['备份结构无效：顶层必须是对象。'], warnings };
  }
  const envelope = parsed as Record<string, unknown>;
  if (envelope.format !== BACKUP_FORMAT && envelope.format !== 'xunye-notebook-backup') {
    issues.push(`备份格式不匹配：需要 ${BACKUP_FORMAT}。`);
  }
  if (typeof envelope.version !== 'number' || !Number.isInteger(envelope.version)) {
    issues.push('备份缺少有效版本号。');
  } else if (!(BACKUP_SUPPORTED_VERSIONS as readonly number[]).includes(envelope.version)) {
    issues.push(`不支持的备份版本：${envelope.version}（当前仅支持版本 ${BACKUP_VERSION}）。`);
  }
  if (envelope.algorithm !== BACKUP_ALGORITHM) {
    issues.push('备份完整性算法不受支持。');
  }
  if (typeof envelope.createdAt !== 'number' || !Number.isFinite(envelope.createdAt)) {
    issues.push('备份缺少有效创建时间。');
  }
  if (typeof envelope.appVersion !== 'string') {
    issues.push('备份缺少应用版本标识。');
  }
  const payload = envelope.payload;
  if (!isRecord(payload)) {
    issues.push('备份缺少数据载荷。');
  } else {
    if (!isRecord(payload.notebook) || typeof payload.notebook.id !== 'string' || !payload.notebook.id || typeof payload.notebook.name !== 'string' || !payload.notebook.name) {
      issues.push('备份缺少有效的学习本标识或名称。');
    }
    if (!Array.isArray(payload.docs)) issues.push('备份缺少资料列表。');
    if (!Array.isArray(payload.chunks)) issues.push('备份缺少分块列表。');
    if (!isRecord(payload.workspace)) {
      issues.push('备份缺少工作区数据。');
    } else {
      const ws = payload.workspace;
      for (const field of ['notes', 'excerpts', 'cards', 'qaTurns', 'quizAttempts', 'artifacts', 'tasks'] as const) {
        if (!Array.isArray(ws[field])) {
          issues.push(`备份工作区缺少字段：${field}。`);
          break;
        }
      }
    }
  }
  if (typeof envelope.checksum !== 'string' || !/^[0-9a-f]{16}$/.test(envelope.checksum)) {
    issues.push('备份缺少有效完整性校验和。');
  }
  if (issues.length === 0) {
    const typed = envelope as unknown as NotebookBackupEnvelope;
    try { checkedInk(typed.payload); }
    catch { issues.push('备份中的手写草稿不完整，未恢复。'); }
    const actualSummary = summarizeBackupPayload(typed.payload);
    const recordedSummary = typed.summary;
    if (!isRecord(recordedSummary)) {
      issues.push('备份缺少摘要信息。');
    } else {
      for (const key of Object.keys(actualSummary) as (keyof NotebookBackupSummary)[]) {
        if (recordedSummary[key] !== actualSummary[key]) {
          issues.push(`备份摘要与内容不一致：${key}。`);
          break;
        }
      }
    }
    const expectedChecksum = checksumOfBackupBody({
      format: String(envelope.format ?? ''),
      version: Number(envelope.version ?? 0),
      appVersion: String(envelope.appVersion ?? ''),
      createdAt: Number(envelope.createdAt ?? 0),
      summary: recordedSummary as unknown as NotebookBackupSummary,
      payload: typed.payload,
    });
    if (typeof envelope.checksum === 'string' && expectedChecksum !== envelope.checksum) {
      issues.push('备份完整性校验失败：内容与校验和不匹配。');
    }
    // 内部引用检查作为警告提示，不单独阻断（完整性由校验和兜底）
    if (Array.isArray(typed.payload.docs) && Array.isArray(typed.payload.chunks)) {
      const docIds = new Set(typed.payload.docs.map((doc) => doc?.id));
      const dangling = typed.payload.chunks.filter((chunk) => !docIds.has(chunk?.docId));
      if (dangling.length > 0) {
        warnings.push(`备份中有 ${dangling.length} 个分块指向不存在的资料，恢复后可重新索引或清理。`);
      }
    }
  }
  if (issues.length > 0) {
    return { ok: false, issues, warnings };
  }
  const backup = envelope as unknown as NotebookBackupEnvelope;
  return {
    ok: true,
    issues,
    warnings,
    backup,
    summary: summarizeBackupPayload(backup.payload),
  };
}

export type BackupConflictKind = 'same_notebook_id' | 'same_notebook_name' | 'name_exists';

export interface BackupConflict {
  kind: BackupConflictKind;
  message: string;
  existingId?: string;
}

export interface NotebookRestorePlan {
  originalName: string;
  newName: string;
  conflicts: BackupConflict[];
  warnings: string[];
  restored: NotebookBackupPayload & { originalBackupNotebookId: string; originalBackupNotebookName: string };
}

function uniqueName(base: string, existingNames: Set<string>): string {
  if (!existingNames.has(base)) return base;
  let index = 2;
  while (existingNames.has(`${base}（${index}）`)) index += 1;
  return `${base}（${index}）`;
}

function uniqueId(base: string, existingIds: Set<string>, forbiddenId: string): string {
  if (!existingIds.has(base) && base !== forbiddenId) return base;
  let index = 2;
  while (existingIds.has(`${base}-${index}`)) index += 1;
  return `${base}-${index}`;
}

function remapNotebookRefs(value: unknown, oldId: string, newId: string): unknown {
  if (Array.isArray(value)) return value.map((item) => remapNotebookRefs(item, oldId, newId));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if ((key === 'notebookId' || key === 'originNotebookId') && child === oldId) {
      out[key] = newId;
    } else {
      out[key] = remapNotebookRefs(child, oldId, newId);
    }
  }
  return out;
}

export function prepareNotebookRestore(
  backup: NotebookBackupEnvelope,
  existingNotebooks: Notebook[],
  options: { now?: number; preferredName?: string; targetId?: string } = {},
): NotebookRestorePlan {
  const now = options.now ?? Date.now();
  const payload = cloneBackupPayload(backup.payload);
  const ink = checkedInk(payload);
  const oldId = payload.notebook.id;
  const originalName = payload.notebook.name;
  const existing = Array.isArray(existingNotebooks) ? existingNotebooks : [];
  const existingIds = new Set(existing.map((item) => item.id));
  const existingNames = new Set(existing.map((item) => item.name));
  const conflicts: BackupConflict[] = [];
  if (existingIds.has(oldId)) {
    const existingSame = existing.find((item) => item.id === oldId);
    conflicts.push({
      kind: 'same_notebook_id',
      existingId: existingSame?.id ?? oldId,
      message: `本机已存在同本号《${existingSame?.name ?? originalName}》，恢复不会覆盖它，将另起新学习本。`,
    });
  }
  if (existingNames.has(originalName)) {
    const existingSameName = existing.find((item) => item.name === originalName);
    conflicts.push({
      kind: 'same_notebook_name',
      existingId: existingSameName?.id,
      message: `本机已有同名学习本《${originalName}》，恢复不会覆盖，将使用独立副本名称。`,
    });
  }
  const baseName = options.preferredName?.trim() || `${originalName}（从备份恢复）`;
  if (existingNames.has(baseName)) {
    conflicts.push({
      kind: 'name_exists',
      existingId: existing.find((item) => item.name === baseName)?.id,
      message: `副本名称《${baseName}》已被占用，将自动追加序号避免冲突。`,
    });
  }
  const newName = uniqueName(baseName, existingNames);
  const newId = uniqueId(options.targetId ?? `nb-restore-${now.toString(36)}`, existingIds, oldId);
  const restoredWorkspace = remapNotebookRefs(payload.workspace, oldId, newId) as WorkspaceState;
  const restoredDocs = remapNotebookRefs(payload.docs, oldId, newId) as Doc[];
  const restoredNotebook: Notebook = {
    ...payload.notebook,
    id: newId,
    name: newName,
    createdAt: now,
    updatedAt: now,
    isDefault: false,
    allowDemoSeed: false,
  };
  return {
    originalName,
    newName,
    conflicts,
    warnings: [],
    restored: {
      notebook: restoredNotebook,
      docs: restoredDocs,
      chunks: payload.chunks,
      workspace: attachInk(normalizeStudy(restoredWorkspace), ink),
      ...(ink.length ? { ink } : {}),
      originalBackupNotebookId: oldId,
      originalBackupNotebookName: originalName,
    },
  };
}

export function backupFilename(name: string, createdAt: number): string {
  const safe = String(name ?? '').replace(/[\\/:*?"<>|\s·]+/g, '_').slice(0, 36) || '学习本';
  const date = new Date(createdAt);
  const stamp = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}-${String(date.getHours()).padStart(2, '0')}${String(date.getMinutes()).padStart(2, '0')}`;
  return `${safe}_本册备份_v${BACKUP_VERSION}_${stamp}.json`;
}
