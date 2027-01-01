// 题图随回合留在本机：存进 nb_cache，不进工作区、备份、只读副本和课程包。
import { deleteNotebookCache, getNotebookCache, listNotebookCacheKeys, setNotebookCache } from './db.ts';
import { account } from './account.ts';
import { PhotoMemory } from './qaImages.ts';

export const PHOTO_PREFIX = 'photo:';
const HEAD = 'data:image/jpeg;base64,';
export type StoredPhoto = { type: 'image/jpeg'; bytes: ArrayBuffer };

export function photoBytes(url: string): ArrayBuffer | null {
  if (!url.startsWith(HEAD)) return null;
  const raw = atob(url.slice(HEAD.length)), out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out.buffer;
}
export function photoUrl(photo: StoredPhoto): string {
  const bytes = new Uint8Array(photo.bytes);
  let raw = '';
  for (let i = 0; i < bytes.length; i += 0x8000) raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return HEAD + btoa(raw);
}
export async function savePhotos(book: string, turn: string, urls: string[]) {
  const value = urls.map(photoBytes).filter((b): b is ArrayBuffer => !!b).map(bytes => ({ type: 'image/jpeg' as const, bytes }));
  if (value.length) await setNotebookCache(PHOTO_PREFIX + turn, value, book);
}
export async function loadPhotos(book: string, turn: string): Promise<string[]> {
  let value = await getNotebookCache<StoredPhoto[]>(PHOTO_PREFIX + turn, book);
  return Array.isArray(value) ? value.filter(p => p?.bytes instanceof ArrayBuffer).slice(0, 2).map(photoUrl) : [];
}
export async function prunePhotos(book: string, keep: Iterable<string>) {
  const live = new Set(keep);
  for (const key of await listNotebookCacheKeys(book))
    if (key.startsWith(PHOTO_PREFIX) && !live.has(key.slice(PHOTO_PREFIX.length))) await deleteNotebookCache(key, book);
}

/** 内存仍只留最近三个回合，另外把同一批图写进本机库。 */
export class KeptPhotos extends PhotoMemory {
  private readonly book: () => string;
  private readonly failed: () => void;
  constructor(book: () => string, failed: () => void) { super(); this.book = book; this.failed = failed; }
  remember(id: string, urls: string[]) {
    super.remember(id, urls);
    void savePhotos(this.book(), id, urls).then(() => window.dispatchEvent(new CustomEvent('xunye:photo-saved', { detail: id })), this.failed);
  }
}
