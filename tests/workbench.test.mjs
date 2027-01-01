// R1-2 工作台纯逻辑测试：标签固定/解固定/左右移/关闭/恢复与三栏宽度约束
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultWorkspace } from '../src/lib/types.ts';
import {
  canMoveTab,
  canOpenBeside,
  splitLayout,
  closeTabState,
  computeLayout,
  ensureKindTab,
  KIND_TO_ID,
  maxLeftFor,
  maxRightFor,
  moveTabState,
  nudgePrefs,
  openKindTabState,
  resetSidePref,
  resizeBounds,
  resizePrefs,
  restoreTabState,
  RESIZE_STEP,
  togglePinState,
  workbenchMode,
} from '../src/lib/workbench.ts';

function wsWith(overrides = {}) {
  // 旧学习本仍须完整支持三标签的固定、排序、关闭与恢复。
  const legacy = createDefaultWorkspace(1000);
  legacy.tabs.splice(1, 0, { id: KIND_TO_ID.graph, kind: 'graph', pinned: false });
  return { ...legacy, ...overrides };
}

function tabIds(ws) {
  return ws.tabs.map((t) => t.id);
}

function labels(ws) {
  const map = { qa: '问答', graph: '图谱', notes: '笔记', outline: '复习提纲', compare: '对照表' };
  return ws.tabs.map((t) => map[t.kind] ?? t.kind);
}

test('新学习本仅问答和笔记，图谱按需打开且不重复', () => {
  const fresh = createDefaultWorkspace();
  assert.deepEqual(tabIds(fresh), ['tab-qa', 'tab-notes']);
  const graph = openKindTabState(openKindTabState(fresh, 'graph'), 'graph');
  assert.deepEqual(tabIds(graph), ['tab-qa', 'tab-notes', 'tab-graph']);
  assert.equal(graph.activeTabId, KIND_TO_ID.graph);
});

test('五标签共存：保留旧学习本顺序，复习提纲与对照表依次展开且不重复', () => {
  let ws = wsWith();
  assert.deepEqual(labels(ws), ['问答', '图谱', '笔记']);

  ws = openKindTabState(ws, 'outline');
  ws = openKindTabState(ws, 'compare');
  assert.deepEqual(labels(ws), ['问答', '图谱', '笔记', '复习提纲', '对照表']);
  assert.equal(ws.activeTabId, KIND_TO_ID.compare);

  const before = ws;
  ws = openKindTabState(ws, 'outline');
  assert.equal(ws.tabs.length, 5, '重复打开已有标签不得新增副本');
  assert.equal(ws.activeTabId, KIND_TO_ID.outline);
  assert.deepEqual(tabIds(ws).slice(0, 4), tabIds(before).slice(0, 4));

  const ensured = ensureKindTab(ws.tabs, ws.closedTabs, 'outline');
  assert.equal(ensured.tabs, ws.tabs, '已存在标签应复用原数组');
  assert.equal(ensured.closedTabs, ws.closedTabs);
});

test('固定与解固定：固定标签排入固定组并禁止关闭，解固定后可关闭', () => {
  const base = wsWith();
  let ws = togglePinState(base, KIND_TO_ID.notes);
  assert.deepEqual(tabIds(ws), ['tab-notes', 'tab-qa', 'tab-graph']);
  assert.equal(ws.tabs[0].pinned, true);

  const blocked = closeTabState(ws, KIND_TO_ID.notes);
  assert.equal(blocked, ws, '固定标签关闭请求必须原样拒绝');
  assert.equal(blocked.tabs.length, 3);
  assert.equal(blocked.closedTabs.length, 0);

  ws = togglePinState(ws, KIND_TO_ID.notes);
  assert.equal(ws.tabs.find((t) => t.id === KIND_TO_ID.notes).pinned, false);
  assert.deepEqual(tabIds(ws), ['tab-notes', 'tab-qa', 'tab-graph']);

  const closed = closeTabState(ws, KIND_TO_ID.notes);
  assert.equal(closed.tabs.some((t) => t.id === KIND_TO_ID.notes), false);
  assert.equal(closed.closedTabs.at(-1).id, KIND_TO_ID.notes);
});

test('左右移：同组内可交换位置，越界或跨固定组均拒绝', () => {
  const base = wsWith();
  assert.equal(canMoveTab(base.tabs, KIND_TO_ID.qa, -1), false, '最左标签不可左移');
  assert.equal(canMoveTab(base.tabs, KIND_TO_ID.notes, 1), false, '最右标签不可右移');

  let ws = moveTabState(base, KIND_TO_ID.graph, -1);
  assert.deepEqual(tabIds(ws), ['tab-graph', 'tab-qa', 'tab-notes']);
  ws = moveTabState(ws, KIND_TO_ID.graph, 1);
  assert.deepEqual(tabIds(ws), ['tab-qa', 'tab-graph', 'tab-notes']);

  const blockedEdge = moveTabState(base, KIND_TO_ID.qa, -1);
  assert.equal(blockedEdge, base);
  const blockedRight = moveTabState(base, KIND_TO_ID.notes, 1);
  assert.equal(blockedRight, base);

  let pinned = togglePinState(base, KIND_TO_ID.qa);
  assert.deepEqual(tabIds(pinned), ['tab-qa', 'tab-graph', 'tab-notes']);
  assert.equal(pinned.tabs[0].pinned, true);
  assert.equal(canMoveTab(pinned.tabs, KIND_TO_ID.qa, 1), false, '固定标签不可越入未固定组');
  assert.equal(canMoveTab(pinned.tabs, KIND_TO_ID.graph, -1), false, '未固定标签不可越入固定组');
  assert.equal(moveTabState(pinned, KIND_TO_ID.qa, 1), pinned);
  assert.equal(moveTabState(pinned, KIND_TO_ID.graph, -1), pinned);

  pinned = togglePinState(pinned, KIND_TO_ID.notes);
  assert.deepEqual(tabIds(pinned), ['tab-qa', 'tab-notes', 'tab-graph']);
  const swapped = moveTabState(pinned, KIND_TO_ID.notes, -1);
  assert.deepEqual(
    swapped.tabs.map((t) => [t.id, t.pinned]),
    [
      ['tab-notes', true],
      ['tab-qa', true],
      ['tab-graph', false],
    ],
  );
});

test('关闭与恢复：固定禁关、关闭后活动标签顺延、恢复保持未固定且跳过重复项', () => {
  const base = wsWith();
  const blockedMissing = closeTabState(base, 'tab-missing');
  assert.equal(blockedMissing, base);

  let ws = closeTabState(
    wsWith({ activeTabId: KIND_TO_ID.graph }),
    KIND_TO_ID.graph,
  );
  assert.deepEqual(tabIds(ws), ['tab-qa', 'tab-notes']);
  assert.equal(ws.activeTabId, KIND_TO_ID.notes);
  assert.deepEqual(ws.closedTabs.map((t) => t.id), ['tab-graph']);

  // 关闭非活动标签时活动标签保持不变
  const keepActive = closeTabState(wsWith(), KIND_TO_ID.graph);
  assert.equal(keepActive.activeTabId, KIND_TO_ID.qa);

  ws = closeTabState(ws, KIND_TO_ID.notes);
  assert.deepEqual(tabIds(ws), ['tab-qa']);
  assert.equal(ws.activeTabId, KIND_TO_ID.qa);
  assert.deepEqual(ws.closedTabs.map((t) => t.id), ['tab-graph', 'tab-notes']);

  ws = restoreTabState(ws);
  assert.deepEqual(tabIds(ws), ['tab-qa', 'tab-notes']);
  assert.equal(ws.activeTabId, KIND_TO_ID.notes);
  assert.equal(ws.tabs.at(-1).pinned, false);
  ws = restoreTabState(ws);
  assert.deepEqual(tabIds(ws), ['tab-qa', 'tab-notes', 'tab-graph']);
  assert.equal(ws.activeTabId, KIND_TO_ID.graph);
  assert.equal(ws.closedTabs.length, 0);

  const emptyRestore = restoreTabState(ws);
  assert.equal(emptyRestore, ws, '无已关闭标签时恢复应为空操作');

  // 旧数据里若同时存在已打开标签与同名已关闭记录，恢复时跳过重复并清理残留
  const stale = wsWith({
    closedTabs: [
      { id: KIND_TO_ID.qa, kind: 'qa', pinned: false },
      { id: KIND_TO_ID.outline, kind: 'outline', pinned: false },
    ],
  });
  const restored = restoreTabState(stale);
  assert.deepEqual(tabIds(restored), ['tab-qa', 'tab-graph', 'tab-notes', 'tab-outline']);
  assert.equal(restored.activeTabId, KIND_TO_ID.outline);
  assert.equal(restored.closedTabs.length, 0);

  // 所有标签关闭后活动项为空，恢复可回到最近关闭项
  let allClosed = base;
  for (const id of [KIND_TO_ID.qa, KIND_TO_ID.graph, KIND_TO_ID.notes]) {
    allClosed = closeTabState(allClosed, id);
  }
  assert.equal(allClosed.tabs.length, 0);
  assert.equal(allClosed.activeTabId, '');
  const back = restoreTabState(allClosed);
  assert.equal(back.tabs.length, 1);
  assert.equal(back.activeTabId, back.tabs[0].id);
});

test('断点两侧：1150/1149 与 870/869 工作台形态明确区分', () => {
  assert.equal(workbenchMode(1150), 'three');
  assert.equal(workbenchMode(1149), 'two');
  assert.equal(workbenchMode(870), 'two');
  assert.equal(workbenchMode(869), 'one');
  assert.equal(workbenchMode(1440), 'three');
});

test('三栏布局：默认宽度在限定范围，极端宽度组合下中栏仍 ≥ 480px', () => {
  const l1440 = computeLayout(1440, null, null);
  assert.equal(l1440.left, 264);
  assert.equal(l1440.right, 320);
  assert.equal(1440 - 32 - l1440.left - l1440.right >= 480, true);

  const l1150 = computeLayout(1150, null, null);
  assert.equal(l1150.left, 264);
  assert.equal(l1150.right, 320);
  assert.equal(1150 - 32 - l1150.left - l1150.right, 534);

  const tight = computeLayout(1150, 340, 395);
  assert.equal(1150 - 32 - tight.left - tight.right >= 480, true);
  assert.equal(tight.left >= 234 && tight.right >= 292, true);
  assert.equal(tight.left + tight.right, 1150 - 32 - 480);

  const two = computeLayout(1149, 340, 376);
  assert.equal(two.right, 0);
  assert.equal(two.left, 340);
  assert.equal(1149 - 24 - two.left >= 480, true);

  const narrow = computeLayout(869, 300, 330);
  assert.deepEqual(narrow, { left: 0, right: 0 });
});

test('分隔条：方向键每次 12px、拖动受中栏 480px 下限约束、恢复回到默认值', () => {
  assert.equal(RESIZE_STEP, 12);
  const start = { leftW: null, rightW: null };
  const base = computeLayout(1440, null, null);

  const leftPlus = nudgePrefs(1440, start, 'left', RESIZE_STEP);
  assert.equal(computeLayout(1440, leftPlus.leftW, leftPlus.rightW).left, base.left + 12);
  const leftMinus = nudgePrefs(1440, leftPlus, 'left', -RESIZE_STEP);
  assert.equal(computeLayout(1440, leftMinus.leftW, leftMinus.rightW).left, base.left);

  const rightPlus = nudgePrefs(1440, start, 'right', RESIZE_STEP);
  assert.equal(computeLayout(1440, rightPlus.leftW, rightPlus.rightW).right, base.right + 12);
  const rightMinus = nudgePrefs(1440, rightPlus, 'right', -RESIZE_STEP);
  assert.equal(computeLayout(1440, rightMinus.leftW, rightMinus.rightW).right, base.right);

  // 1150 宽度下按压右扩左栏也不能把中栏压到 480px 以下
  let tight = { leftW: null, rightW: null };
  for (let i = 0; i < 20; i++) tight = nudgePrefs(1150, tight, 'left', RESIZE_STEP);
  const tightLayout = computeLayout(1150, tight.leftW, tight.rightW);
  assert.equal(1150 - 32 - tightLayout.left - tightLayout.right >= 480, true);
  assert.equal(tightLayout.left, maxLeftFor(1150, tightLayout.right));
  assert.equal(RESIZE_STEP, 12);

  // 拖拽等效值超过上限时被夹紧，中栏下限不被突破
  const draggedLeft = resizePrefs(1150, { leftW: null, rightW: null }, 'left', 999);
  assert.equal(computeLayout(1150, draggedLeft.leftW, draggedLeft.rightW).left, 318);
  assert.equal(1150 - 32 - computeLayout(1150, draggedLeft.leftW, draggedLeft.rightW).left - 320, 480);
  const draggedRight = resizePrefs(1150, { leftW: null, rightW: null }, 'right', 999);
  assert.equal(draggedRight.rightW, maxRightFor(1150, 264));
  assert.equal(1150 - 32 - 264 - draggedRight.rightW, 480);

  // 两栏下右栏无分隔条，右移偏好不生效
  const twoRight = resizePrefs(1000, start, 'right', 320);
  assert.equal(twoRight, start);
  const twoLeft = resizePrefs(1000, start, 'left', 300);
  assert.equal(computeLayout(1000, twoLeft.leftW, twoLeft.rightW).left, 300);
  const oneMode = resizePrefs(869, start, 'left', 300);
  assert.equal(oneMode, start);

  // 双击恢复：清空偏好后回到当前宽度默认值
  const nudged = nudgePrefs(1440, nudgePrefs(1440, start, 'left', RESIZE_STEP), 'right', RESIZE_STEP);
  const resetLeft = resetSidePref(nudged, 'left');
  const resetBoth = resetSidePref(resetLeft, 'right');
  assert.deepEqual(resetBoth, { leftW: null, rightW: null });
  const restored = computeLayout(1440, resetBoth.leftW, resetBoth.rightW);
  assert.equal(restored.left, base.left);
  assert.equal(restored.right, base.right);
  assert.equal(resetSidePref(resetBoth, 'left'), resetBoth, '已是默认值时重复复原为空操作');

  const bounds = resizeBounds(1150, { leftW: null, rightW: null }, 'left');
  assert.equal(bounds.min, 234);
  assert.equal(bounds.max, 318);
});

test('W2-C 阅读加宽不污染列表偏好，手调、收回和键盘微调保持一致', () => {
  const prefs = { leftW: null, rightW: null };
  for (const width of [1024, 1440, 1920]) {
    const original = computeLayout(width, null, null);
    const reading = computeLayout(width, null, null, true);
    assert.equal(reading.left, clampDefault(width));
    assert.equal(reading.right, original.right);
    assert.equal(computeLayout(width, 282, null, true).left, clampDefault(width));
    assert.equal(computeLayout(width, 282, null, true,{readerW:333}).left,333);
    assert.equal(nudgePrefs(width, prefs, 'left', -12, true).readerW, clampDefault(width)-12);
    assert.equal(resizeBounds(width, prefs, 'left', true).max, maxLeftFor(width,reading.right,true));
    assert.deepEqual(computeLayout(width, prefs.leftW, prefs.rightW), original);
    assert.equal(prefs.leftW, null);
  }
  for (let width = 870; width <= 1560; width++) {
    const { left, right } = computeLayout(width, null, null, true);
    assert.ok(width - left - right - (right ? 32 : 24) >= 480);
    assert.ok(left <= Math.min(760,Math.round(width*.45)) && left >= 234);
  }
  assert.equal(computeLayout(390, null, null, true).left, 0);
});

test('并排取代右卡，保留原文，过窄回到普通标签', () => {
  for (const kind of ['notes','cards','graph','outline']) assert.ok(canOpenBeside(kind));
  for (const kind of ['qa','lecture','readonly','backup']) assert.ok(!canOpenBeside(kind));
  assert.equal(splitLayout(1149,264).fits,false);
  assert.equal(maxLeftFor(1150,0,true,true),354);
  for(const [width,center,reader,remaining,max,plain,withSource] of [
    [1280,664,410,798,576,[539,441],[459,375]],
    [1440,824,461,907,648,[627,513],[519,424]],
    [1707,1091,546,1089,760,[774,633],[619,506]],
    [1920,1304,560,1288,760,[891,729],[728,596]],
  ]){
    const normal=computeLayout(width,null,null);
    assert.equal(width-32-normal.left-normal.right,center);
    const folded=computeLayout(width,null,null,true,{hideRight:true});
    assert.deepEqual([folded.left,width-32-folded.left-folded.right,maxLeftFor(width,40,true)],[reader,remaining,max]);
    for(const reading of [false,true]){
      const layout=computeLayout(width,null,530,reading,{split:true});
      assert.equal(layout.right,0);
      const {main,side,fits}=splitLayout(width,layout.left);
      assert.ok(fits);
      assert.deepEqual([main,side],reading?withSource:plain);
      for(const ratio of [-1,1]) {
        const bounded=splitLayout(width,layout.left,ratio);
        assert.ok(bounded.main>=420 && bounded.side>=340 && bounded.main/bounded.room>=.35 && bounded.main/bounded.room<=.65);
      }
    }
  }
});

function clampDefault(w) { return Math.max(400,Math.min(560,Math.round(w*.32))); }
