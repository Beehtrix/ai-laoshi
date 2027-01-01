import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export const TIP_HOLD = 500;
export const TIP_EXIT = 100;
export const SOURCE_DELAY = 80;

// One shared tooltip leaves the controls in their original grid and tab order.
export function Tip() {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const [target, select] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!target || !el) return;
    const anchor = target.getBoundingClientRect();
    const x = anchor.left + (anchor.width - el.offsetWidth) / 2;
    const above = anchor.top - el.offsetHeight - 8;
    el.style.left = Math.max(8, Math.min(x, innerWidth - el.offsetWidth - 8)) + 'px';
    el.style.top = Math.max(8, above >= 8 ? above : Math.min(innerHeight - el.offsetHeight - 8, anchor.bottom + 8)) + 'px';
    const previous = target.getAttribute('aria-describedby');
    target.setAttribute('aria-describedby', [previous, id].filter(Boolean).join(' '));
    return () => {
      if (previous) target.setAttribute('aria-describedby', previous);
      else target.removeAttribute('aria-describedby');
    };
  }, [target, id]);

  useEffect(() => {
    const events = new AbortController();
    const opts = { capture: true, signal: events.signal };
    let timer = 0;
    let active: HTMLElement | null = null;
    let pending: HTMLElement | null = null;
    let held: HTMLElement | null = null;
    let start: PointerEvent | undefined;
    const find = (e: Event) => e.target instanceof Element ? e.target.closest<HTMLElement>('[data-tip]') : null;
    const clear = () => { window.clearTimeout(timer); pending = null; };
    const close = () => { clear(); active = null; select(null); };
    const show = (button: HTMLElement, delay: number, touch = false) => {
      clear();
      pending = button;
      const reveal = () => {
        if (!button.isConnected || !button.dataset.tip?.trim()) return close();
        pending = null;
        if (touch) held = button;
        active = button;
        select(button);
      };
      if (delay) timer = window.setTimeout(reveal, delay);
      else reveal();
    };
    const isTouchOnly = () => typeof window !== 'undefined' && window.matchMedia('(hover: none)').matches;
    document.addEventListener('pointerover', e => {
      if (e.pointerType !== 'mouse' || isTouchOnly()) return;
      const button = find(e);
      if (button && !(e.relatedTarget instanceof Node && button.contains(e.relatedTarget))) show(button, active ? 0 : TIP_HOLD);
    }, opts);
    document.addEventListener('pointerout', e => {
      if (e.pointerType !== 'mouse' || isTouchOnly()) return;
      const button = find(e);
      if (!button || (e.relatedTarget instanceof Node && button.contains(e.relatedTarget))) return;
      clear();
      timer = window.setTimeout(close, TIP_EXIT);
    }, opts);
    document.addEventListener('focusin', e => {
      if (isTouchOnly()) return;
      const button = find(e);
      if (button?.matches(':focus-visible') && !start) show(button, 0);
    }, opts);
    document.addEventListener('focusout', e => { if (find(e)) close(); }, opts);
    document.addEventListener('pointerdown', e => {
      close();
      held = null;
      start = undefined;
      const button = find(e);
      if (e.pointerType !== 'touch' || !button) return;
      start = e;
      show(button, TIP_HOLD, true);
    }, opts);
    document.addEventListener('pointermove', e => {
      if (start && Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY) > 10) {
        start = undefined;
        close();
      }
    }, opts);
    document.addEventListener('pointerup', () => {
      if (start && pending) close();
      start = undefined;
      if (held) timer = window.setTimeout(close, 2400);
    }, opts);
    document.addEventListener('pointercancel', () => { start = undefined; close(); }, opts);
    document.addEventListener('contextmenu', e => { if (start && find(e)) e.preventDefault(); }, opts);
    document.addEventListener('click', e => {
      if (held && find(e) === held && e.detail > 0) {
        e.preventDefault();
        e.stopPropagation();
        held = null;
      } else close();
    }, opts);
    document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); }, opts);
    document.addEventListener('paste', close, opts);
    document.addEventListener('scroll', close, opts);
    window.addEventListener('resize', close, opts);
    window.addEventListener('blur', close, opts);
    return () => { clear(); events.abort(); };
  }, []);
  return target?.dataset.tip?.trim() ? createPortal(<div ref={box} id={id} className="tip popover" role="tooltip">
    {Array.from(target.dataset.tip ?? '').slice(0, 24).join('')}
  </div>, document.body) : null;
}
