import { accountKey } from './account.ts';

const KEY = 'xunye:view:v1';
export type View = 'coach' | 'bench';
// C6 开启默认导师视图；回退只需改回 'bench'
export const DEFAULT_VIEW: View = 'coach';

let fallback: View | undefined;
const listeners = new Set<() => void>();

export function readView(): View {
  try {
    const v = localStorage.getItem(accountKey(KEY)) ?? localStorage.getItem(KEY);
    return v === 'coach' || v === 'bench' ? v : DEFAULT_VIEW;
  } catch {
    return fallback ?? DEFAULT_VIEW;
  }
}

export function writeView(view: View): void {
  fallback = view;
  try {
    localStorage.setItem(accountKey(KEY), view);
  } catch {
    // 禁用存储时本页仍可切换
  }
  for (const listener of listeners) listener();
}

export function subscribeView(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key === KEY || event.key === accountKey(KEY)) listener();
  };
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}
