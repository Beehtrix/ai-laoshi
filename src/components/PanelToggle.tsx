import { nextPanelPrefs } from '../lib/workbench';
import { useXunye } from '../state/XunyeContext';

export function PanelToggle({ side, folded = false, onExpand }: { side: 'left' | 'right'; folded?: boolean; onExpand?: () => void }) {
  const { mutateWs, leftView, backToList } = useXunye();
  const left = side === 'left';
  const toggle = () => {
    if (left && leftView.mode !== 'list') backToList();
    if (folded) onExpand?.();
    mutateWs(prev => ({
      ...prev,
      panels: left && leftView.mode !== 'list'
        ? { ...prev.panels, left: false }
        : folded ? { ...prev.panels, [side]: true, focus: false } : nextPanelPrefs(prev.panels, side),
    }));
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`.panel-toggle[data-panel="${side}"]`)?.focus({ preventScroll: true }));
  };
  return <button type="button" className={folded ? 'panel-toggle panel-rail' : 'panel-toggle'}
    aria-label={(folded ? '展开' : '收起') + (left ? '资料' : '复习')} data-panel={side}
    data-tip={(folded ? '展开' : '收起') + (left ? '资料（Alt+1）' : '复习（Alt+3）')}
    aria-expanded={!folded} aria-keyshortcuts={left ? 'Alt+1' : 'Alt+3'} onClick={toggle}>
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <rect x="2" y="3" width="16" height="14" rx="3" /><path d={left ? 'M8 3v14' : 'M12 3v14'} />
    </svg>
  </button>;
}
