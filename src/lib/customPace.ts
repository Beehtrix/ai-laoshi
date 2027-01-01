import { accountKey } from './account.ts';
import type { StudyPrefsBinding } from './studyPrefs.ts';

export const CUSTOM_PACE_KEY = 'xunye:custom-pace:v1';

export interface PaceSettings {
  targetDays: number;
  dailyHours: number;
}
export interface RemainingLessons {
  remainingDrillCount: number;
  remainingConceptCount: number;
}
export type PaceStatus = 'comfortable' | 'tight' | 'overload';
export interface PaceEstimate {
  totalRemaining: number;
  totalMinutes: number;
  dailySections: number;
  dailyMinutes: number;
  status: PaceStatus;
  suggestion?: string;
}

export function isPaceSettings(value: unknown): value is PaceSettings {
  if (typeof value !== 'object' || !value) return false;
  const { targetDays, dailyHours } = value as PaceSettings;
  return Number.isInteger(targetDays) && targetDays >= 1 && targetDays <= 30 &&
    typeof dailyHours === 'number' && Number.isInteger(dailyHours * 2) && dailyHours >= 0.5 && dailyHours <= 8;
}

const isCount = (n: number) => Number.isSafeInteger(n) && n >= 0;
const halfHours = (minutes: number, days: number) => Math.ceil(minutes / (days * 30)) / 2;

function adjustment(minutes: number, { targetDays, dailyHours }: PaceSettings): string {
  const hours = halfHours(minutes, targetDays);
  const days = Math.ceil(minutes / (60 * dailyHours));
  if (hours <= 8 && days <= 30) return `建议每天加到 ${hours} 小时，或放宽到 ${days} 天。`;
  if (hours <= 8) return `建议每天加到 ${hours} 小时。只延长天数需要 ${days} 天，超过 30 天上限。`;
  if (days <= 30) return `建议放宽到 ${days} 天。只增加学时每天需要 ${hours} 小时，超过 8 小时上限。`;
  if (minutes <= 30 * 480) return `建议分批复习，或改为 30 天、每天 ${halfHours(minutes, 30)} 小时。`;
  return '即使 30 天每天学 8 小时也排不下，建议缩小本轮范围，分批复习。';
}

/** 节数和分钟分别向上取整。用未取整的总耗时判断，避免把 84.2% 误报成偏紧。 */
export function computeCustomPace(input: RemainingLessons & PaceSettings): PaceEstimate {
  const { remainingDrillCount: drill, remainingConceptCount: concept, targetDays, dailyHours } = input;
  const totalRemaining = drill + concept;
  const totalMinutes = drill * 12 + concept * 5;
  if (!isPaceSettings(input) || !isCount(drill) || !isCount(concept) || !isCount(totalMinutes * 100)) {
    throw new RangeError('节数应为非负整数，天数应为 1–30 的整数，每天 0.5–8 小时，步进半小时。');
  }
  const budget = targetDays * dailyHours * 60;
  const status = totalMinutes * 100 < 85 * budget ? 'comfortable'
    : totalMinutes * 100 <= 115 * budget ? 'tight' : 'overload';
  return {
    totalRemaining, totalMinutes,
    dailySections: Math.ceil(totalRemaining / targetDays),
    dailyMinutes: Math.ceil(totalMinutes / targetDays),
    status,
    ...(status === 'overload' ? { suggestion: adjustment(totalMinutes, input) } : {}),
  };
}

// 额外保存上次确认时的节数，便于只传 packId、defaultCap 的调用者恢复相同的日上限。
export type SavedPace = PaceSettings & { totalRemaining: number };
export function isSavedPace(value: unknown): value is SavedPace {
  return isPaceSettings(value) && 'totalRemaining' in value &&
    typeof value.totalRemaining === 'number' && isCount(value.totalRemaining);
}
function entries(): Record<string, SavedPace> {
  const raw = globalThis.localStorage.getItem(accountKey(CUSTOM_PACE_KEY));
  const parsed = raw === null ? {} : JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('无效的节奏存档');
  return Object.assign(Object.create(null), parsed);
}

export function readCustomPace(packId: string | undefined, book?: StudyPrefsBinding): SavedPace | null {
  if (!packId?.trim()) return null;
  if (book) return book.packId === packId ? book.prefs?.customPace ?? null : null;
  try {
    const entry = entries()[packId];
    return isSavedPace(entry) ? entry : null;
  } catch {
    return null;
  }
}

export function saveCustomPace(packId: string, value: PaceSettings, totalRemaining: number, book?: StudyPrefsBinding): boolean {
  if (!packId.trim() || !isPaceSettings(value) || !isCount(totalRemaining)) return false;
  const customPace = { targetDays: value.targetDays, dailyHours: value.dailyHours, totalRemaining };
  if (book) {
    if (book.packId !== packId) return false;
    book.change({ customPace });
    return true;
  }
  try {
    const all = entries();
    all[packId] = customPace;
    globalThis.localStorage.setItem(accountKey(CUSTOM_PACE_KEY), JSON.stringify(all));
    return true;
  } catch {
    return false;
  }
}

export function resetCustomPace(packId: string, book?: StudyPrefsBinding): boolean {
  if (!packId.trim()) return false;
  if (book) {
    if (book.packId !== packId) return false;
    book.change({ customPace: null });
    return true;
  }
  try {
    const all = entries();
    delete all[packId];
    if (Object.keys(all).length) globalThis.localStorage.setItem(accountKey(CUSTOM_PACE_KEY), JSON.stringify(all));
    else globalThis.localStorage.removeItem(accountKey(CUSTOM_PACE_KEY));
    return true;
  } catch {
    return false;
  }
}

/** 返回节数，不是分钟。章节范围或学习进度改变时可传最新的剩余节数。 */
export function dailyCapOverride(packId: string | undefined, defaultCap: number, totalRemaining?: number, book?: StudyPrefsBinding): number {
  const pace = readCustomPace(packId, book);
  if (!pace) return defaultCap;
  const count = totalRemaining ?? pace.totalRemaining;
  return isCount(count) ? Math.ceil(count / pace.targetDays) : defaultCap;
}
