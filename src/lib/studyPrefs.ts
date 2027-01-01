import {cleanFinals,mergeFinals,type PracticeBook} from './finalsPractice.ts';
import type { WorkspaceState } from './types.ts';
import { isTier, type ScoreTier } from './scoreTier.ts';
import { isSavedPace, type SavedPace } from './customPace.ts';
import { validAnchor, type HighlightRecord, type HighlightScope } from './textHighlight.ts';

export const MAX_LESSON_PAGE_INDEX = 999;
export const MAX_LESSON_PAGE_NODES = 200;

/** 缺项允许从旧版补齐。null、空字典分别表示用户已经重设节奏、清空高亮。 */
export interface StudyPrefs {
  finals?: PracticeBook;
  scoreTier?: ScoreTier;
  customPace?: SavedPace | null;
  // 本册内只用 [节点, 阅读面]，备份恢复或搬家换本号时不依赖原编号。
  highlights?: Record<string, HighlightRecord[]>;
  /** 已改过排课条件，尚未按新条件开课。切本或换设备后也不能续用旧计划。 */
  replan?: boolean;
  /** 单节例题与通式卡停留页码（按 nodeId 存 0 基非负整数页码，完成或跳过后清理）。 */
  lessonPages?: Record<string, number>;
}

/** 工作台组件读写活动本。独立预览未提供绑定时仍可单独使用原来的本地存储。 */
export interface StudyPrefsBinding {
  notebookId: string;
  packId: string;
  prefs?: StudyPrefs;
  change: (patch: StudyPrefs) => void;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function parseBucket(key: string, packId?: string): [string, HighlightScope['surface']] | undefined {
  try {
    const parts: unknown = JSON.parse(key);
    if (!Array.isArray(parts)) return;
    if (packId !== undefined && parts.shift() !== packId) return;
    const [node, surface] = parts;
    if (parts.length === 2 && typeof node === 'string' && node.trim() &&
        (surface === 'source' || surface === 'lesson')) return [node, surface];
  } catch { /* 忽略单个坏键，不影响其余章节。 */ }
}

function validLessonNodeId(key: string): boolean {
  return typeof key === 'string' && key.trim().length > 0 && key === key.trim() &&
    key.length <= 160 && !/[\u0000-\u001f]/u.test(key) &&
    key !== '__proto__' && key !== 'prototype' && key !== 'constructor';
}

function cleanLessonPages(value: unknown): StudyPrefs['lessonPages'] {
  if (!isRecord(value)) return;
  const result: Record<string, number> = {};
  let count = 0;
  for (const [key, raw] of Object.entries(value)) {
    if (count >= MAX_LESSON_PAGE_NODES) break;
    if (!validLessonNodeId(key)) continue;
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || raw > MAX_LESSON_PAGE_INDEX) continue;
    result[key] = raw;
    count += 1;
  }
  if (Object.keys(result).length) return result;
}

function cleanHighlights(value: unknown): StudyPrefs['highlights'] {
  if (!isRecord(value)) return;
  const result: Record<string, HighlightRecord[]> = {};
  // 每节 60 笔只限制新增。两个旧键各自合规时，合并后的旧笔迹仍须全部保留。
  const seen = new Set<string>();
  for (const [key, rows] of Object.entries(value)) {
    const scope = parseBucket(key);
    if (!scope || !Array.isArray(rows)) continue;
    const bucket = JSON.stringify(scope);
    const saved = result[bucket] ?? [];
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || !row.id.trim() || !validAnchor(row)) continue;
      const { id, quote, prefix, suffix, hint } = row;
      const identity = JSON.stringify([bucket, id]);
      const anchor = JSON.stringify([bucket, quote, prefix, suffix, hint]);
      if (seen.has(identity) || seen.has(anchor)) continue;
      seen.add(identity);
      seen.add(anchor);
      saved.push({ id, quote, prefix, suffix, ...(hint === undefined ? {} : { hint }) });
    }
    if (saved.length) result[bucket] = saved;
  }
  // 损坏的非空存档不能被解释为用户主动清空。
  if (Object.keys(result).length || !Object.keys(value).length) return result;
}

/** 按 [nodeId, surface] 逐桶去重并集；仅当本机为空或远端明确晚于同基线清空时才以空表覆盖。 */
export function mergeHighlightBuckets(
  local: StudyPrefs['highlights'],
  remote: StudyPrefs['highlights'],
  options?: { remoteClearedHighlights?: boolean },
): StudyPrefs['highlights'] {
  if (remote === undefined) return cleanHighlights(local);
  const cleanRemote = cleanHighlights(remote);
  if (local === undefined) return cleanRemote;
  const cleanLocal = cleanHighlights(local);
  if (!cleanRemote) return cleanLocal;
  const localKeys = cleanLocal ? Object.keys(cleanLocal) : [];
  const remoteKeys = Object.keys(cleanRemote);
  if (remoteKeys.length === 0) {
    if (localKeys.length === 0 || (options?.remoteClearedHighlights ?? true)) return {};
    return cleanLocal;
  }
  if (localKeys.length === 0) return cleanRemote;
  const combined: Record<string, HighlightRecord[]> = {};
  for (const key of new Set([...remoteKeys, ...localKeys])) {
    combined[key] = [...(cleanRemote[key] ?? []), ...(cleanLocal?.[key] ?? [])];
  }
  return cleanHighlights(combined);
}

export function normalizeStudyPrefs(value: unknown): StudyPrefs | undefined {
  if (!isRecord(value)) return;
  const prefs: StudyPrefs = {};
  const finals=cleanFinals(value.finals);
  if(finals)prefs.finals=finals;
  if (isTier(value.scoreTier)) prefs.scoreTier = value.scoreTier;
  if (value.customPace === null) prefs.customPace = null;
  else if (isSavedPace(value.customPace)) {
    const { targetDays, dailyHours, totalRemaining } = value.customPace;
    prefs.customPace = { targetDays, dailyHours, totalRemaining };
  }
  const highlights = cleanHighlights(value.highlights);
  if (highlights) prefs.highlights = highlights;
  if ((prefs.scoreTier || prefs.customPace !== undefined) && typeof value.replan === 'boolean') prefs.replan = value.replan;
  const lessonPages = cleanLessonPages(value.lessonPages);
  if (lessonPages) prefs.lessonPages = lessonPages;
  return Object.keys(prefs).length ? prefs : undefined;
}

/** 只替换个人偏好，保留完整目录、计划、作答和未交卷状态的原引用。 */
export function updateStudyPrefs(ws: WorkspaceState, patch: StudyPrefs): WorkspaceState {
  const clearingPages = isRecord(patch.lessonPages) && Object.keys(patch.lessonPages).length === 0;
  const next = normalizeStudyPrefs(patch);
  if (!next && !clearingPages) return ws;
  const studyPrefs: StudyPrefs = { ...ws.studyPrefs, ...next };
  if(next?.finals)studyPrefs.finals=mergeFinals(ws.studyPrefs?.finals,next.finals);
  if (clearingPages) delete studyPrefs.lessonPages;
  if (ws.guide?.plan && (next?.scoreTier || next?.customPace !== undefined)) studyPrefs.replan = true;
  if (!Object.keys(studyPrefs).length) {
    if (!ws.studyPrefs) return ws;
    const cleaned = { ...ws };
    delete cleaned.studyPrefs;
    return cleaned;
  }
  return { ...ws, studyPrefs };
}

export function readLessonPage(prefs: StudyPrefs | undefined, nodeId: string | undefined, screenCount: number): number {
  if (!nodeId || !Number.isSafeInteger(screenCount) || screenCount <= 0) return 0;
  const saved = prefs?.lessonPages?.[nodeId];
  if (typeof saved !== 'number' || !Number.isSafeInteger(saved) || saved < 0) return 0;
  return Math.min(saved, screenCount - 1);
}

export function setLessonPage(ws: WorkspaceState, nodeId: string | undefined, pageIndex: number): WorkspaceState {
  if (!nodeId || !validLessonNodeId(nodeId)) return ws;
  if (typeof pageIndex !== 'number' || !Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex > MAX_LESSON_PAGE_INDEX) {
    return ws;
  }
  if (ws.studyPrefs?.lessonPages?.[nodeId] === pageIndex) return ws;
  const nextPages = { ...ws.studyPrefs?.lessonPages, [nodeId]: pageIndex };
  return updateStudyPrefs(ws, { lessonPages: nextPages });
}

export function clearLessonPage(ws: WorkspaceState, nodeId: string | undefined): WorkspaceState {
  if (!nodeId || !ws.studyPrefs?.lessonPages || !Object.hasOwn(ws.studyPrefs.lessonPages, nodeId)) return ws;
  const restPages = { ...ws.studyPrefs.lessonPages };
  delete restPages[nodeId];
  return updateStudyPrefs(ws, { lessonPages: restPages });
}
