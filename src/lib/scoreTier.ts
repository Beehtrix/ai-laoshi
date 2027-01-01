import { accountKey } from './account.ts';
import type { StudyPrefsBinding } from './studyPrefs.ts';

export type ScoreTier = 'pass' | 'high' | 'ace';
export const SCORE_TIER_KEY = 'xunye:score-tier:v1';

// 仅依赖 GuideNode 与课程包 route 共用的只读字段。筛选结果不能写回 guide.nodes。
export interface TierNode {
  mustKnow?:boolean;
  id: string;
  title: string;
  lesson?: { text: string };
}

export function isSpecialtyNode(node:{tag408Only?:boolean;title:string},_pack?:string){return node.tag408Only===true}
export const allowsNextDayVariants=(tier:ScoreTier)=>isTier(tier)
export function filterNodesByTier<T extends TierNode>(nodes:readonly T[],packId:string|undefined,tier:ScoreTier):T[]{
  if(tier==='ace')return [...nodes]
  const visible=nodes.filter(n=>!isSpecialtyNode(n,packId))
  if(tier==='high')return visible
  const first=visible.filter(n=>n.mustKnow)
  return first.length?first:visible
}
export function tierCounts(nodes: readonly TierNode[], packId?: string): Record<ScoreTier, number> {
  return {
    pass: filterNodesByTier(nodes, packId, 'pass').length,
    high: filterNodesByTier(nodes, packId, 'high').length,
    ace: nodes.length,
  };
}

export function isTier(value: unknown): value is ScoreTier {
  return value === 'pass' || value === 'high' || value === 'ace';
}

function entries(): Record<string, unknown> {
  const raw = globalThis.localStorage.getItem(accountKey(SCORE_TIER_KEY));
  const values = raw === null ? {} : JSON.parse(raw);
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw Error('分数目标存档异常');
  return Object.assign(Object.create(null), values);
}

export function readScoreTier(packId?: string, book?: StudyPrefsBinding): ScoreTier {
  if (!packId?.trim()) return 'ace';
  if (book) return book.packId === packId ? book.prefs?.scoreTier ?? 'ace' : 'ace';
  try {
    const value = entries()[packId];
    return isTier(value) ? value : 'ace';
  } catch {
    return 'ace';
  }
}

const listeners = new Set<() => void>();

export function setScoreTier(packId: string, tier: ScoreTier, book?: StudyPrefsBinding): boolean {
  if (!packId?.trim() || !isTier(tier)) return false;
  if (book) {
    if (book.packId !== packId) return false;
    book.change({ scoreTier: tier });
    return true;
  }
  try {
    const all = entries();
    if (all[packId] === tier) return true;
    all[packId] = tier;
    globalThis.localStorage.setItem(accountKey(SCORE_TIER_KEY), JSON.stringify(all));
  } catch {
    return false;
  }
  for (const notify of listeners) notify();
  return true;
}

export function subscribeScoreTier(notify: () => void): () => void {
  listeners.add(notify);
  function onStorage(event: StorageEvent) {
    if (event.key === accountKey(SCORE_TIER_KEY) || event.key === null) notify();
  }
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(notify);
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}
