// 浮层/抽屉/闭卷关闭后的焦点归还：按层记录打开前的焦点，Esc 退出时原路归焦
const openers = new Map<string, HTMLElement>();
const pending = new Map<string, number>();

// 关闭后 DOM 需要先恢复。若下一层已打开，上一层不能再抢走焦点。
function cancelReturn(key: string) {
  const task = pending.get(key);
  if (task !== undefined) window.clearTimeout(task);
  pending.delete(key);
}

export function isEditableElement(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT';
}

export function rememberFocus(key: string): void {
  if (typeof document === 'undefined') return;
  cancelReturn(key);
  const active = document.activeElement;
  if (
    active instanceof HTMLElement &&
    active !== document.body &&
    active.isConnected &&
    !active.closest('.palette-overlay, .quiz-curtain, .drawer, .nb-confirm-layer, .tab-menu')
  ) {
    openers.set(key, active);
    return;
  }
  openers.delete(key);
}

export function forgetFocus(key: string, onlyIf?: string): void {
  if (onlyIf && !openers.get(key)?.matches(onlyIf)) return;
  cancelReturn(key);
  openers.delete(key);
}

export function restoreFocus(
  key: string,
  fallback?: () => HTMLElement | null,
  preventScroll = false,
): void {
  cancelReturn(key);
  const opener = openers.get(key) ?? null;
  openers.delete(key);
  const previous = document.activeElement;
  const task = window.setTimeout(() => {
    pending.delete(key);
    const active = document.activeElement;
    // 返回期间用户已选择另一个控件（例如“保存”），保留该操作的焦点。
    if (active && active !== previous && active !== document.body && active.isConnected) return;
    let target: HTMLElement | null = opener && opener.isConnected ? opener : null;
    if (!target && fallback) target = fallback();
    if (!target || !target.isConnected) return;
    try {
      target.focus({ preventScroll });
    } catch {
      target.focus();
    }
  }, 0);
  pending.set(key, task);
}
