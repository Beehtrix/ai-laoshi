import { useEffect, useLayoutEffect, useRef } from 'react';
import type { UIEvent } from 'react';
import { useXunye } from '../../state/XunyeContext';

// 每个标签独立保存与恢复滚动锚点（含滚回顶部 0 的情况）
export function useTabScroll(tabId: string) {
  const { ws, setTabState, activeNotebookId } = useXunye();
  const ref = useRef<HTMLDivElement>(null);
  const restoredRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const saved = ws.tabStates[tabId]?.scrollTop;
  const latestRef = useRef<number>(typeof saved === 'number' ? saved : 0);
  const dirtyRef = useRef(false);
  const notebookIdAtMount = useRef(activeNotebookId);

  useLayoutEffect(() => {
    if (restoredRef.current) return;
    if (ref.current && typeof saved === 'number') {
      ref.current.scrollTop = saved;
      latestRef.current = ref.current.scrollTop;
      restoredRef.current = true;
    }
  }, [saved]);

  const flush = () => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!dirtyRef.current) return;
    dirtyRef.current = false;
    setTabState(tabId, { scrollTop: latestRef.current }, notebookIdAtMount.current);
  };

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (!dirtyRef.current) return;
      dirtyRef.current = false;
      setTabState(tabId, { scrollTop: latestRef.current }, notebookIdAtMount.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId]);

  const onScroll = (e: UIEvent<HTMLDivElement>) => {
    // 首次打开尚无保存值时，自己的延迟写回不能再被当作初始位置恢复。
    restoredRef.current = true;
    latestRef.current = e.currentTarget.scrollTop;
    dirtyRef.current = true;
    if (timerRef.current) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (!dirtyRef.current) return;
      dirtyRef.current = false;
      setTabState(tabId, { scrollTop: latestRef.current }, notebookIdAtMount.current);
    }, 180);
  };

  return { ref, onScroll, flush };
}
