import { useEffect, useRef, type RefObject } from 'react';

// 点击浮层外部或按 Esc 时关闭；Esc 关闭后把焦点归还到触发控件
export function useDismiss(
  open: boolean,
  ref: RefObject<HTMLElement | null>,
  onClose: () => void,
): void {
  const openerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) openerRef.current = active;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('.palette-overlay, .quiz-curtain')) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
      const opener = openerRef.current;
      window.setTimeout(() => {
        if (opener && opener.isConnected) opener.focus();
      }, 0);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, ref, onClose]);
}
