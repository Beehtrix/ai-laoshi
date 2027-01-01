import { account, accountKey } from './account.ts';
import { SCORE_TIER_KEY } from './scoreTier.ts';
import { CUSTOM_PACE_KEY } from './customPace.ts';
import { HIGHLIGHTS_KEY } from './textHighlight.ts';
import { isRecord, normalizeStudyPrefs, parseBucket } from './studyPrefs.ts';
import type { WorkspaceState } from './types.ts';

const highlightKeys = [HIGHLIGHTS_KEY, 'xunye:text-highlights:v1'];
// 同一课包可以有多本副本。镜像有归属后，不能当成另一本尚未迁移的旧数据。
const ownerKey = (id: string) => 'xunye:study-prefs-owner:v1:' + id;

function readMap(key: string) {
  try {
    const raw = globalThis.localStorage.getItem(key);
    const parsed: unknown = raw === null ? {} : JSON.parse(raw);
    if (isRecord(parsed)) return parsed;
  } catch { /* 禁用存储或格式损坏，保留原值。 */ }
}

/** 仅在打开学习本或明确搬入时补缺。后台打包、校验和浏览其他本都不读取当前镜像。 */
export function migrateStudyPrefs(ws: WorkspaceState, notebookId: string): WorkspaceState {
  const saved = ws.studyPrefs;
  if (saved?.scoreTier && saved.customPace !== undefined && saved.highlights) return ws;
  const id = ws.study?.pack?.id ?? notebookId;
  let lookup = accountKey;
  try {
    const owner = globalThis.localStorage.getItem(accountKey(ownerKey(id)));
    if (owner && owner !== notebookId) return ws;
    // 只有升级前就已登录的书房可以认领未加后缀的 V2.7 旧键。
    if (account && !account.scopedPrefs && !owner && !globalThis.localStorage.getItem(ownerKey(id))) lookup = key => key;
  } catch { return ws; }
  const groups: Record<string, unknown[]> = {};
  if (!saved?.highlights) {
    for (const key of highlightKeys) {
      for (const [name, rows] of Object.entries(readMap(lookup(key)) ?? {})) {
        const scope = parseBucket(name, id);
        if (!scope || !Array.isArray(rows)) continue;
        const bucket = JSON.stringify(scope);
        groups[bucket] = (groups[bucket] ?? []).concat(rows);
      }
    }
  }
  const legacy = normalizeStudyPrefs({
    scoreTier: readMap(lookup(SCORE_TIER_KEY))?.[id],
    customPace: readMap(lookup(CUSTOM_PACE_KEY))?.[id],
    highlights: Object.keys(groups).length ? groups : undefined,
  });
  return legacy ? { ...ws, studyPrefs: { ...legacy, ...saved } } : ws;
}

function mirror(key: string, change: (all: Record<string, unknown>) => void) {
  const target = accountKey(key);
  const all = readMap(target);
  if (!all) return;
  try {
    const before = JSON.stringify(all);
    change(all);
    const after = JSON.stringify(all);
    if (before === after) return;
    if (Object.keys(all).length) globalThis.localStorage.setItem(target, after);
    else globalThis.localStorage.removeItem(target);
  } catch { /* 旧数据过深或镜像配额不足，不能阻止工作区落盘或云端更新。 */ }
}

/** 只镜像当前课包，保留其他课程和未识别的旧键。界面直接读本册状态，不反向触发改动。 */
export function mirrorStudyPrefs(ws: WorkspaceState, notebookId: string) {
  const id = ws.study?.pack?.id ?? notebookId;
  const prefs = ws.studyPrefs;
  try {
    const key = accountKey(ownerKey(id));
    const previous = globalThis.localStorage.getItem(key);
    if (!previous && !prefs) return;
    if (previous !== notebookId) globalThis.localStorage.setItem(key, notebookId);
  } catch { return; }
  mirror(SCORE_TIER_KEY, all => {
    if (prefs?.scoreTier) Object.defineProperty(all, id, { value: prefs.scoreTier, enumerable: true });
    else delete all[id];
  });
  mirror(CUSTOM_PACE_KEY, all => {
    if (prefs?.customPace) Object.defineProperty(all, id, { value: prefs.customPace, enumerable: true });
    else delete all[id];
  });
  for (const key of highlightKeys) mirror(key, all => {
    for (const name of Object.keys(all)) if (parseBucket(name, id)) delete all[name];
    for (const [name, rows] of Object.entries(prefs?.highlights ?? {})) {
      const scope = parseBucket(name);
      if (scope) all[JSON.stringify([id, ...scope])] = rows;
    }
  });
}
