import { useEffect, useRef } from 'react';
import { useXunye } from '../../state/XunyeContext';

function normalizeSelectionText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 160);
}

interface CharAnchor {
  ch: string;
  node: number;
  offset: number;
}

// 将选区文本还原到同一段落的原始文本节点；空白折叠后按字符映射回原偏移，支持跨节点选区
function restoreTextSelection(scope: HTMLElement, savedRaw: string): boolean {
  const saved = normalizeSelectionText(savedRaw);
  if (!saved) return false;
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode() as Text | null;
  while (node) {
    const parent = node.parentElement;
    if (parent && !parent.closest('script, style, textarea, select, input')) {
      nodes.push(node);
    }
    node = walker.nextNode() as Text | null;
  }
  if (nodes.length === 0) return false;

  const anchors: CharAnchor[] = [];
  for (let ni = 0; ni < nodes.length; ni++) {
    const raw = nodes[ni].textContent ?? '';
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (/\s/.test(ch)) {
        if (anchors.length > 0 && anchors[anchors.length - 1].ch !== ' ') {
          anchors.push({ ch: ' ', node: ni, offset: i });
        }
      } else {
        anchors.push({ ch, node: ni, offset: i });
      }
    }
  }
  while (anchors.length > 0 && anchors[anchors.length - 1].ch === ' ') anchors.pop();
  const normalized = anchors.map((a) => a.ch).join('');
  const idx = normalized.indexOf(saved);
  if (idx < 0) return false;
  const startAnchor = anchors[idx];
  const endAnchor = anchors[idx + saved.length - 1];
  if (!startAnchor || !endAnchor) return false;
  const range = document.createRange();
  try {
    range.setStart(nodes[startAnchor.node], startAnchor.offset);
    range.setEnd(nodes[endAnchor.node], endAnchor.offset + 1);
  } catch {
    return false;
  }
  const sel = window.getSelection();
  if (!sel) return false;
  sel.removeAllRanges();
  sel.addRange(range);
  return true;
}

// 每个标签独立记住选区：选中文本时记到当前标签，切回标签时在同文本节点内恢复选区
export function useTabSelection(tabId: string) {
  const { ws, rememberSelection } = useXunye();
  const savedAtMountRef = useRef(ws.tabStates[tabId]?.selection ?? '');
  const pendingRef = useRef('');
  const timerRef = useRef<number | null>(null);

  const flushPending = () => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const text = pendingRef.current;
    pendingRef.current = '';
    if (text) rememberSelection(tabId, text);
  };

  useEffect(() => {
    const saved = savedAtMountRef.current;
    if (saved) {
      const raf = window.requestAnimationFrame(() => {
        const active = document.activeElement as HTMLElement | null;
        if (
          active &&
          (/^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName) || active.isContentEditable)
        ) {
          return;
        }
        const scope = document.querySelector<HTMLElement>('[data-tab-body="' + CSS.escape(tabId) + '"]');
        if (!scope) return;
        restoreTextSelection(scope, saved);
      });
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, []);

  useEffect(() => {
    const readScopeSelection = (): string => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return '';
      const scope = document.querySelector<HTMLElement>('[data-tab-body="' + CSS.escape(tabId) + '"]');
      if (!scope) return '';
      if (!sel.anchorNode || !scope.contains(sel.anchorNode)) return '';
      const anchorParent =
        sel.anchorNode.nodeType === Node.ELEMENT_NODE
          ? (sel.anchorNode as Element)
          : sel.anchorNode.parentElement;
      if (anchorParent && anchorParent.closest('textarea, input, select')) return '';
      const text = sel.toString();
      return text.trim() ? text : '';
    };

    const onSelectionChange = () => {
      const text = readScopeSelection();
      if (!text) return;
      const clean = normalizeSelectionText(text);
      if (!clean) return;
      pendingRef.current = text;
      if (timerRef.current) return;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        flushPending();
      }, 120);
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange);
      if (pendingRef.current) flushPending();
      else if (timerRef.current) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId]);

  const onMouseUp = () => {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) {
      const text = sel.toString();
      if (text.trim()) {
        pendingRef.current = text;
        flushPending();
      }
    }
  };

  return { onMouseUp };
}
