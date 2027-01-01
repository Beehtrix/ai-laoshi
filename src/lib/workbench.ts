import type { PanelPrefs, TabDef, TabKind, WorkspaceState } from './types';

export const BREAKPOINT_THREE = 1150;
export const BREAKPOINT_TWO = 870;
export const CENTER_MIN = 480;
export const OUTER = 8;
export const GAP = 8;
export const LEFT_MIN = 234;
export const RIGHT_MIN = 292;
export const RESIZE_STEP = 12;
const SEAM = 12;
const TWO_PANES = 420 + 340;
export function canOpenBeside(kind: TabKind) {
  return ['notes', 'outline', 'cards', 'graph'].includes(kind);
}

export type WorkbenchMode = 'three' | 'two' | 'one';
export type ResizeSide = 'left' | 'right';
export type TabMoveDirection = -1 | 1;

export interface Layout {
  left: number;
  right: number;
}

export type LayoutPrefs = WorkspaceState['layout'];
type Visibility = { split?: boolean; hideLeft?: boolean; hideRight?: boolean; readerW?: number | null };
export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export function workbenchMode(width: number): WorkbenchMode {
  if (width >= BREAKPOINT_THREE) return 'three';
  if (width >= BREAKPOINT_TWO) return 'two';
  return 'one';
}

function desired(value: number | null | undefined, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
}
export function maxLeftFor(width: number, right: number, reading = false, split = false) {
  const room = width - 2 * OUTER - GAP - (split ? TWO_PANES + SEAM : CENTER_MIN + (right ? right + GAP : 0));
  return Math.max(LEFT_MIN, Math.min(reading ? 760 : 560, Math.round(width * .45), room));
}
export function maxRightFor(width: number, left: number) {
  const room = width - 2 * (OUTER + GAP) - CENTER_MIN - left;
  return Math.max(RIGHT_MIN, Math.min(640, Math.round(width * .4), room));
}

export function computeLayout(width: number, leftPref: number | null, rightPref: number | null,
  reading = false, opts: Visibility = {}): Layout {
  if (width < BREAKPOINT_TWO) return { left: 0, right: 0 };
  const leftHidden = opts.hideLeft && !reading;
  const right = width < BREAKPOINT_THREE || opts.split ? 0 : opts.hideRight ? 40
    : clamp(desired(rightPref, 320), RIGHT_MIN, maxRightFor(width, leftHidden ? 40 : LEFT_MIN));
  const preferred = reading ? desired(opts.readerW, clamp(Math.round(width * .32), 400, 560)) : desired(leftPref, 264);
  const left = leftHidden ? 40 : clamp(preferred, LEFT_MIN, maxLeftFor(width, right, reading, opts.split));
  return { left, right };
}

export function splitLayout(width: number, left: number, ratio = .55) {
  const room = width - 2 * OUTER - left - GAP - SEAM;
  const min = Math.max(420, Math.ceil(room * .35));
  const max = Math.min(room - 340, Math.floor(room * .65));
  const main = clamp(Math.round(room * (Number.isFinite(ratio) ? ratio : .55)), min, max);
  return { main, side: room - main, min, max, room, fits: min <= max && width >= BREAKPOINT_THREE };
}

export function resizeBounds(width: number, prefs: LayoutPrefs, side: ResizeSide, reading = false, opts: Visibility = {}) {
  const cur = computeLayout(width, prefs.leftW, prefs.rightW, reading, { ...opts, readerW: prefs.readerW });
  return side === 'left' ? { min: LEFT_MIN, max: maxLeftFor(width, cur.right, reading, opts.split) }
    : { min: RIGHT_MIN, max: cur.right ? maxRightFor(width, cur.left) : RIGHT_MIN };
}

function sizeKey(side: ResizeSide, reading: boolean) {
  return side === 'right' ? 'rightW' : reading ? 'readerW' : 'leftW';
}
export function resizePrefs(width: number, prefs: LayoutPrefs, side: ResizeSide, value: number, reading = false, opts: Visibility = {}) {
  if (width < BREAKPOINT_TWO || (side === 'right' && (width < BREAKPOINT_THREE || opts.split))) return prefs;
  const { min, max } = resizeBounds(width, prefs, side, reading, opts);
  const next = clamp(Math.round(value), min, max);
  const key = sizeKey(side, reading);
  return prefs[key] === next ? prefs : { ...prefs, [key]: next };
}
export function nudgePrefs(width: number, prefs: LayoutPrefs, side: ResizeSide, delta: number, reading = false, opts: Visibility = {}) {
  const cur = computeLayout(width, prefs.leftW, prefs.rightW, reading, { ...opts, readerW: prefs.readerW });
  return resizePrefs(width, prefs, side, cur[side] + delta, reading, opts);
}
export function resetSidePref(prefs: LayoutPrefs, side: ResizeSide, reading = false): LayoutPrefs {
  const key = sizeKey(side, reading);
  return prefs[key] == null ? prefs : { ...prefs, [key]: null };
}

export const DEFAULT_PANELS: PanelPrefs = { left: true, right: true, focus: false };
export type PanelTarget = 'left' | 'center' | 'right';

export function normalizePanels(input?: Partial<PanelPrefs> | null): PanelPrefs {
  return {
    left: input?.left !== false,
    right: input?.right !== false,
    focus: input?.focus === true,
  };
}

export function effectivePanels(input?: Partial<PanelPrefs> | null): { left: boolean; right: boolean } {
  const panels = normalizePanels(input);
  return {
    left: !panels.focus && panels.left,
    right: !panels.focus && panels.right,
  };
}

export function nextPanelPrefs(
  current: Partial<PanelPrefs> | null | undefined,
  target: PanelTarget,
): PanelPrefs {
  const panels = normalizePanels(current);
  if (target === 'center') return { ...panels, focus: !panels.focus };
  if (panels.focus) {
    return target === 'left'
      ? { ...panels, focus: false, left: true }
      : { ...panels, focus: false, right: true };
  }
  return target === 'left'
    ? { ...panels, left: !panels.left }
    : { ...panels, right: !panels.right };
}

export const KIND_TO_ID: Record<TabKind, string> = {
  qa: 'tab-qa',
  graph: 'tab-graph',
  notes: 'tab-notes',
  outline: 'tab-outline',
  compare: 'tab-compare',
  cards: 'tab-cards',
  lecture: 'tab-lecture',
  reports: 'tab-reports',
  discover: 'tab-discover',
  handout: 'tab-handout',
  infographic: 'tab-infographic',
  video: 'tab-video',
  exercise: 'tab-exercise',
  backup: 'tab-backup',
  readonly: 'tab-readonly',
};

export function ensureKindTab(
  tabs: TabDef[],
  closedTabs: TabDef[],
  kind: TabKind,
): { tabs: TabDef[]; closedTabs: TabDef[] } {
  const id = KIND_TO_ID[kind];
  const closedHas = closedTabs.some((t) => t.id === id);
  if (tabs.some((t) => t.id === id)) {
    return closedHas
      ? { tabs, closedTabs: closedTabs.filter((t) => t.id !== id) }
      : { tabs, closedTabs };
  }
  const tab: TabDef = { id, kind, pinned: false };
  return {
    tabs: [...tabs, tab],
    closedTabs: closedHas ? closedTabs.filter((t) => t.id !== id) : closedTabs,
  };
}

export function openKindTabState(ws: WorkspaceState, kind: TabKind): WorkspaceState {
  const id = KIND_TO_ID[kind];
  const ensured = ensureKindTab(ws.tabs, ws.closedTabs, kind);
  if (
    ws.activeTabId === id &&
    ensured.tabs === ws.tabs &&
    ensured.closedTabs === ws.closedTabs
  ) {
    return ws;
  }
  return {
    ...ws,
    tabs: ensured.tabs,
    activeTabId: id,
    closedTabs: ensured.closedTabs,
  };
}

export function canMoveTab(tabs: TabDef[], id: string, direction: TabMoveDirection): boolean {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx < 0) return false;
  const target = idx + direction;
  if (target < 0 || target >= tabs.length) return false;
  return tabs[idx].pinned === tabs[target].pinned;
}

export function moveTabState(
  ws: WorkspaceState,
  id: string,
  direction: TabMoveDirection,
): WorkspaceState {
  if (!canMoveTab(ws.tabs, id, direction)) return ws;
  const idx = ws.tabs.findIndex((t) => t.id === id);
  const target = idx + direction;
  const tabs = ws.tabs.slice();
  const cur = tabs[idx];
  tabs[idx] = tabs[target];
  tabs[target] = cur;
  return { ...ws, tabs };
}

export function togglePinState(ws: WorkspaceState, id: string): WorkspaceState {
  const tab = ws.tabs.find((t) => t.id === id);
  if (!tab) return ws;
  const rest = ws.tabs.filter((t) => t.id !== id);
  const next: TabDef = { ...tab, pinned: !tab.pinned };
  let insertAt: number;
  if (next.pinned) {
    let lastPinned = -1;
    rest.forEach((t, i) => {
      if (t.pinned) lastPinned = i;
    });
    insertAt = lastPinned + 1;
  } else {
    insertAt = rest.findIndex((t) => !t.pinned);
    if (insertAt < 0) insertAt = rest.length;
  }
  return {
    ...ws,
    tabs: [...rest.slice(0, insertAt), next, ...rest.slice(insertAt)],
  };
}

export function closeTabState(ws: WorkspaceState, id: string): WorkspaceState {
  const idx = ws.tabs.findIndex((t) => t.id === id);
  if (idx < 0) return ws;
  const tab = ws.tabs[idx];
  if (tab.pinned) return ws;
  const tabs = ws.tabs.filter((t) => t.id !== id);
  let activeTabId = ws.activeTabId;
  if (activeTabId === id) {
    activeTabId = tabs[Math.min(idx, tabs.length - 1)]?.id ?? '';
  }
  return {
    ...ws,
    tabs,
    activeTabId,
    closedTabs: [...ws.closedTabs.filter((t) => t.id !== id), tab],
  };
}

export function restoreTabState(ws: WorkspaceState): WorkspaceState {
  let closed = ws.closedTabs;
  let candidate: TabDef | undefined;
  while (closed.length > 0 && !candidate) {
    const last = closed[closed.length - 1];
    closed = closed.slice(0, -1);
    if (!ws.tabs.some((t) => t.id === last.id)) candidate = last;
  }
  if (!candidate) {
    if (closed.length === ws.closedTabs.length) return ws;
    return { ...ws, closedTabs: closed };
  }
  closed = closed.filter((t) => t.id !== candidate.id && !ws.tabs.some((x) => x.id === t.id));
  const restored: TabDef = { ...candidate, pinned: false };
  return {
    ...ws,
    tabs: [...ws.tabs, restored],
    activeTabId: restored.id,
    closedTabs: closed,
  };
}
