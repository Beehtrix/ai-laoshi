import {allowsTool,useTools} from '../lib/optionalTools';
import { createPortal } from 'react-dom';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { canMoveTab, canOpenBeside, clamp, RESIZE_STEP, type splitLayout } from '../lib/workbench';
import type { CoachDeskController } from '../lib/coachDesk';
import { TAB_LABELS, type TabDef } from '../lib/types';
import { useXunye } from '../state/XunyeContext';
import {
  IconClose,
  IconPin,
  IconChevronLeft,
  IconChevronRight,
} from './Icons';
import { QaTab } from './tabs/QaTab';
import { GraphTab } from './tabs/GraphTab';
import { NotesTab } from './tabs/NotesTab';
import { OutlineTab } from './tabs/OutlineTab';
import { CompareTab } from './tabs/CompareTab';
import { CardsTab } from './tabs/CardsTab';
import { LectureTab } from './tabs/LectureTab';
import { ReportTab } from './tabs/ReportTab';
import { DiscoverTab } from './tabs/DiscoverTab';
import { HandoutTab } from './tabs/HandoutTab';
import { InfographicTab } from './tabs/InfographicTab';
import { VideoOverviewTab } from './tabs/VideoOverviewTab';
import { ControlledExerciseTab } from './tabs/ControlledExerciseTab';
import { BackupTab } from './tabs/BackupTab';
import { ReadonlyCopyTab } from './tabs/ReadonlyCopyTab';

interface TabMenuState {
  tabId: string;
  left: number;
  top: number;
}

function ReviewTab({ tab, beside, onSplit }: { tab: TabDef; beside?: boolean; onSplit?: () => void }) {
  switch (tab.kind) {
    case 'graph': return <GraphTab tabId={tab.id} />;
    case 'notes': return <NotesTab tabId={tab.id} beside={beside} onSplit={onSplit} />;
    case 'outline': return <OutlineTab tabId={tab.id} />;
    case 'cards': return <CardsTab tabId={tab.id} />;
    default: return null;
  }
}

interface WorkbenchProps {
  coach?: boolean;
  coachDesk?: CoachDeskController;
  plan: ReturnType<typeof splitLayout>;
  tabHost: HTMLDivElement | null;
  tabRequest: number;
  dropping?: boolean;
  sideTab?: TabDef;
  openBeside?: (tab: string) => void;
  closeBeside?: () => void;
}

export function CenterWorkbench({ coach, coachDesk, plan, tabHost, tabRequest, dropping = false, sideTab, openBeside, closeBeside }: WorkbenchProps) {
  const {
    ws,
    viewport,
    drawer,
    setDrawer,
    mutateWs,
    closeTab,
    restoreTab,
    togglePin,
    moveTabLeft,
    moveTabRight,
  } = useXunye();
  const stage = useRef<HTMLDivElement>(null);
  const lastRequest = useRef(tabRequest);
  const trigger = useRef<HTMLElement | null>(null);
  const touch = useRef<{ x: number; y: number; timer: number }>();
  const held = useRef(false);
  const cancelHold = () => {
    clearTimeout(touch.current?.timer);
    touch.current = undefined;
  };
  useEffect(() => cancelHold, []);
  useLayoutEffect(() => {
    const el = stage.current;
    if (!tabHost || !el || viewport.width < 870 || !tabHost.isConnected) return;
    const sync = () => {
      if (!tabHost.previousElementSibling || !tabHost.nextElementSibling) return;
      const b = el.getBoundingClientRect();
      const start = tabHost.previousElementSibling.getBoundingClientRect().right + 4;
      const end = tabHost.nextElementSibling.getBoundingClientRect().left - 4;
      const center = b.left + b.width / 2;
      // 优先对齐中栏。紧凑模式仍要装下问答、当前页、页签选择器和复习入口，
      // 不够时先向空闲一侧挪动，不把两张页签压到一起。
      const centered = 2 * Math.min(b.width / 2, center - start, end - center);
      const width = clamp(Math.max(centered, 360), 0, Math.max(0,end - start));
      tabHost.style.left = clamp(center - width / 2, start, Math.max(start,end - width)) + 'px';
      tabHost.style.width = width + 'px';
    };
    sync();
    const obs = new ResizeObserver(sync);
    obs.observe(el); obs.observe(tabHost.previousElementSibling!); obs.observe(tabHost.nextElementSibling!);
    return () => obs.disconnect();
  }, [tabHost, viewport.width, sideTab]);
  const tabbarRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<TabMenuState | null>(null);

  useTools()
  const allowed=ws.tabs.filter(t=>allowsTool(t.kind))
  const activeTab = allowed.find((t) => t.id === ws.activeTabId) ?? allowed.find(t=>t.kind==='qa')??null;
  // 放不下的页签收入原生列表，保留当前页的操作及原有顺序。
  const phone = viewport.width <= 600;
  const mainTabs = sideTab ? allowed.filter(tab => tab.id !== sideTab.id) : allowed;
  const tabSet = [
    viewport.width < 870, viewport.width < 1150, ws.closedTabs.length > 0,
    ...mainTabs.map(tab => tab.kind + (tab.pinned ? '*' : '')),
  ].join('/');
  const [overflow, setOverflow] = useState<{ tabs: string; minWidth: number } | null>(null);
  const compactTabs = !phone ? overflow?.tabs === tabSet : (
    ws.tabs.length > 3 || (ws.tabs.length === 3 && viewport.width < 200) ||
    (ws.tabs.length > 1 && (ws.closedTabs.length > 0 ||
      ws.tabs.some(tab => tab.pinned || TAB_LABELS[tab.kind].length > 2)))
  );
  const visibleTabs = compactTabs ? mainTabs.filter(tab =>
    tab.id === ws.activeTabId || (tab.kind === 'qa' && viewport.width >= 370 && !ws.closedTabs.length)
  ) : mainTabs;
  const lectureTab = allowed.find((tab) => tab.kind === 'lecture') ?? null;

  // 记录完整标签带所需的实测宽度。折叠后按整行宽度判断何时可恢复，
  // 避免选择器自身占宽触发反复开合。手机直接按触控区预留宽度。
  useLayoutEffect(() => {
    const bar = tabbarRef.current;
    const row = bar?.parentElement;
    if (phone || !bar || !row) return;
    const measure = () => {
      if (!bar.clientWidth) return;
      if (overflow?.tabs === tabSet) {
        if (row.clientWidth >= overflow.minWidth) setOverflow(null);
        return;
      }
      const extra = bar.scrollWidth - bar.clientWidth;
      if (extra > 1) setOverflow({ tabs: tabSet, minWidth: row.clientWidth + extra });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [phone, tabHost, tabSet, overflow, ws.activeTabId]);

  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('.palette-overlay, .quiz-curtain')) return;
      const origin = trigger.current;
      e.preventDefault();
      e.stopPropagation();
      setMenu(null);
      window.setTimeout(() => {
        if (origin?.isConnected) origin.focus();
      }, 0);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  const closeMenuWithFocus = () => {
    const origin = trigger.current;
    setMenu(null);
    if (origin) {
      window.setTimeout(() => {
        if (origin.isConnected) origin.focus();
      }, 0);
    }
  };

  const activate = (id: string) => {
    mutateWs((prev) => ({ ...prev, activeTabId: id }));
  };

  const openTabMenu = (tab: TabDef, btn: HTMLElement, point?: { x: number; y: number }) => {
    trigger.current = btn;
    const rect = btn.getBoundingClientRect();
    const width = Math.min(208, window.innerWidth - 16);
    setMenu({
      tabId: tab.id,
      left: Math.max(8, Math.min(point?.x ?? rect.left, window.innerWidth - width - 8)),
      top: Math.max(8, Math.min(point?.y ?? rect.bottom + 6, window.innerHeight - 256)),
    });
  };
  useEffect(() => {
    if (lastRequest.current === tabRequest) return;
    lastRequest.current = tabRequest;
    const button = document.querySelector<HTMLElement>('[data-top-more]');
    if (activeTab && button) openTabMenu(activeTab, button);
  }, [tabRequest, activeTab]);

  const menuTab = menu ? ws.tabs.find((t) => t.id === menu.tabId) : null;
  const canMoveLeft = menuTab ? canMoveTab(ws.tabs, menuTab.id, -1) : false;
  const canMoveRight = menuTab ? canMoveTab(ws.tabs, menuTab.id, 1) : false;

  const setSeam = (size?: number) => {
    const sideRatio = size === undefined ? undefined : clamp(size, plan.min, plan.max) / plan.room;
    mutateWs(prev => ({ ...prev, layout: { ...prev.layout, sideRatio } }));
  };
  const tabRow = mainTabs.length > 1 || (viewport.width > 600 && viewport.width < 1150) ? (
      <div className="tabbar-row" data-compact={compactTabs || undefined}>
        {viewport.width > 600 && viewport.width < 870 && (
          <button type="button" className="btn btn-ghost side-entry" data-panel="left"
            aria-label="打开资料面板" aria-keyshortcuts="Alt+1" aria-pressed={drawer === 'left'}
            onClick={() => setDrawer(drawer === 'left' ? null : 'left')}>资料</button>
        )}
        {mainTabs.length > 1 && <div className="tabbar" role="tablist" aria-label="工作标签" ref={tabbarRef}>
          {visibleTabs.map((tab) => {
            const active = tab.id === ws.activeTabId;
            return (
              <div
                key={tab.id}
                className={`tab ${active ? 'is-active' : ''} ${tab.pinned ? 'is-pinned' : ''}`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="tab-main focus-inset"
                  aria-haspopup="menu" aria-expanded={menu?.tabId === tab.id}
                  onContextMenu={event => {
                    event.preventDefault();
                    if (!held.current && !touch.current) openTabMenu(tab, event.currentTarget, { x: event.clientX, y: event.clientY });
                  }}
                  onKeyDown={event => {
                    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
                      event.preventDefault();
                      openTabMenu(tab, event.currentTarget);
                    }
                  }}
                  onPointerDown={event => {
                    held.current = false;
                    if (event.pointerType !== 'touch') return;
                    const { clientX: x, clientY: y, currentTarget: btn } = event;
                    cancelHold();
                    touch.current = { x, y, timer: window.setTimeout(() => {
                      held.current = true;
                      openTabMenu(tab, btn, { x, y });
                    }, 500) };
                  }}
                  onPointerMove={e => {
                    const p = touch.current;
                    if (p && Math.hypot(e.clientX-p.x, e.clientY-p.y) > 8) { held.current = true; cancelHold(); }
                  }}
                  onPointerUp={cancelHold} onPointerCancel={cancelHold}
                  onClick={e => {
                    if (held.current && e.detail) { held.current = false; e.preventDefault(); return; }
                    activate(tab.id);
                  }}
                >
                  {tab.pinned && <IconPin size={13} className="tab-pin" />}
                  <span>{TAB_LABELS[tab.kind]}</span>
                </button>
              </div>
            );
          })}
        </div>}
        {mainTabs.length > 1 && compactTabs && (
          <select aria-label="切换页签" className="tab-picker" data-all-tabs="true" value=""
            onChange={event => activate(event.target.value)}>
            <option disabled value="">{viewport.width <= 310 ? '页签' : '全部页签'}</option>
            {mainTabs.map(tab => (
              <option key={tab.id} value={tab.id}>{TAB_LABELS[tab.kind]}</option>
            ))}
          </select>
        )}
        {viewport.width > 600 && viewport.width < 1150 && (
          <button type="button" className="btn btn-ghost side-entry" data-panel="right"
            aria-label="打开复习面板" aria-keyshortcuts="Alt+3" aria-pressed={drawer === 'right'}
            onClick={() => setDrawer(drawer === 'right' ? null : 'right')}>复习</button>
        )}
      </div>
  ) : null;
  return (
    <section className="panel center-panel" data-split={sideTab?.kind} style={sideTab ? { gridTemplateColumns: plan.main + "px 12px minmax(340px,1fr)" } : undefined} aria-label="学习工作区">
      {dropping && <div className="drop-ready" role="status" data-drop-ready="true">松开就能导入</div>}
      <div className="stage-main" ref={stage}>
      {!coach && (viewport.width >= 870 && tabHost ? createPortal(tabRow, tabHost) : tabRow)}

      <div className="tab-body" data-tab-body={activeTab?.id}>
        {activeTab ? (
          <>
            {activeTab.kind === 'qa' && <QaTab tabId={activeTab.id} compact={Boolean(sideTab)} coachDesk={coachDesk} />}
            {canOpenBeside(activeTab.kind) && <ReviewTab tab={activeTab} onSplit={openBeside ? () => openBeside(activeTab.id) : undefined} />}
            {activeTab.kind === 'compare' && <CompareTab tabId={activeTab.id} />}
            {activeTab.kind === 'reports' && <ReportTab tabId={activeTab.id} />}
            {activeTab.kind === 'discover' && <DiscoverTab tabId={activeTab.id} />}
            {activeTab.kind === 'handout' && <HandoutTab tabId={activeTab.id} />}
            {activeTab.kind === 'infographic' && <InfographicTab tabId={activeTab.id} />}
            {activeTab.kind === 'video' && <VideoOverviewTab tabId={activeTab.id} />}
            {activeTab.kind === 'exercise' && <ControlledExerciseTab tabId={activeTab.id} />}
            {activeTab.kind === 'backup' && <BackupTab tabId={activeTab.id} />}
            {activeTab.kind === 'readonly' && <ReadonlyCopyTab tabId={activeTab.id} />}
          </>
        ) : (
          <div className="tab-empty emptystate">
            <p>所有标签都关闭了。可以恢复刚才关闭的那一个。</p>
            <button
              type="button"
              className="btn"
              onClick={restoreTab}
              disabled={ws.closedTabs.length === 0}
            >
              恢复关闭的标签
            </button>
          </div>
        )}
        {lectureTab && (
          <div
            className="tab-keepalive"
            hidden={lectureTab.id !== ws.activeTabId}
            aria-hidden={lectureTab.id !== ws.activeTabId}
          >
            <LectureTab tabId={lectureTab.id} active={lectureTab.id === ws.activeTabId} />
          </div>
        )}
      </div>

      </div>
      {sideTab && <div className="resizer stage-seam" role="separator" aria-label="调整并排宽度" tabIndex={0}
        aria-orientation="vertical" aria-valuenow={plan.main} aria-valuemin={plan.min} aria-valuemax={plan.max}
        onDoubleClick={() => setSeam()} onKeyDown={e => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          e.preventDefault(); setSeam(plan.main + (e.key === 'ArrowRight' ? RESIZE_STEP : -RESIZE_STEP));
        }}
        onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); }}
        onPointerMove={e => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId) || !stage.current) return;
          setSeam(e.clientX - stage.current.getBoundingClientRect().left - 6);
        }} />}
      {sideTab && (
        <aside className="side-card" aria-label={'并排查看' + TAB_LABELS[sideTab.kind]}>
          {sideTab.kind !== 'notes' && <header className="panel-head">
            <div className="crumb"><button type="button" onClick={closeBeside}>复习</button>
              <IconChevronRight size={16} />{TAB_LABELS[sideTab.kind]}</div>
            <button type="button" className="icon-btn side-close" aria-label="关闭并排" data-tip="回到原来的布局" onClick={closeBeside}>
              <IconClose size={16} />
            </button>
          </header>}
          <div className="tab-body" data-tab-body={sideTab.id}><ReviewTab key={sideTab.id} tab={sideTab} beside onSplit={closeBeside} /></div>
        </aside>
      )}

      {menu && menuTab && (
        <div
          className="popover menu tab-menu"
          role="menu"
          aria-label={`${TAB_LABELS[menuTab.kind]} 标签操作`}
          ref={menuRef}
          style={{ left: menu.left, top: menu.top }}
        >
          {openBeside && canOpenBeside(menuTab.kind) && (
            <button type="button" role="menuitem" className="menu-item" data-open-beside={menuTab.kind}
              onClick={() => { setMenu(null); openBeside(menuTab.id); }}>在右侧打开</button>
          )}
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              togglePin(menuTab.id);
              closeMenuWithFocus();
            }}
          >
            <IconPin size={15} />
            {menuTab.pinned ? '取消固定' : '固定标签'}
          </button>
          {canMoveLeft && (<button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              moveTabLeft(menuTab.id);
              closeMenuWithFocus();
            }}
          >
            <IconChevronLeft size={15} />
            左移
          </button>)}
          {canMoveRight && (<button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              moveTabRight(menuTab.id);
              closeMenuWithFocus();
            }}
          >
            <IconChevronRight size={15} />
            右移
          </button>)}
          {!menuTab.pinned && <div className="menu-sep" role="separator" />}
          {!menuTab.pinned && (<button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              closeTab(menuTab.id);
              closeMenuWithFocus();
            }}
          >
            <IconClose size={15} />
            关闭
          </button>)}
        </div>
      )}
    </section>
  );
}
