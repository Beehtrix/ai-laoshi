// R1-3 键盘操作纯逻辑测试：快捷键解析、中文组词保护、Esc 层级与面板专注状态
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isImeKeyEvent,
  isShortcutIntent,
  pickEscapeLayer,
  resolveShortcut,
  shouldSubmitOnEnter,
} from '../src/lib/shortcuts.ts';
import {
  DEFAULT_PANELS,
  effectivePanels,
  nextPanelPrefs,
  normalizePanels,
} from '../src/lib/workbench.ts';

test('Ctrl/⌘ K：任意焦点可切命令面板，带 Alt/Shift 或其他 Ctrl 组合不误触', () => {
  assert.equal(resolveShortcut({ key: 'k', ctrlKey: true }), 'palette');
  assert.equal(resolveShortcut({ key: 'K', metaKey: true, code: 'KeyK' }), 'palette');
  assert.equal(resolveShortcut({ key: 'k', ctrlKey: true, editable: true }), 'palette');
  assert.equal(resolveShortcut({ key: 'k', ctrlKey: true, altKey: true }), null);
  assert.equal(resolveShortcut({ key: 'k', ctrlKey: true, shiftKey: true }), null);
  assert.equal(resolveShortcut({ key: 'j', ctrlKey: true }), null);
  assert.equal(resolveShortcut({ key: 'k', ctrlKey: true, isComposing: true }), null);
});

test('Alt 组合：切换面板/主题/工作带/新问题/闭卷，字母大小写与 code 均兼容', () => {
  assert.equal(resolveShortcut({ key: 'j', altKey: true }), 'theme');
  assert.equal(resolveShortcut({ key: 'J', altKey: true, code: 'KeyJ' }), 'theme');
  assert.equal(resolveShortcut({ key: 'q', altKey: true }), 'tab-qa');
  assert.equal(resolveShortcut({ key: 'm', altKey: true }), 'tab-graph');
  assert.equal(resolveShortcut({ key: 'e', altKey: true }), 'tab-notes');
  assert.equal(resolveShortcut({ key: 'n', altKey: true }), 'new-question');
  assert.equal(resolveShortcut({ key: 't', altKey: true }), 'quiz');
  assert.equal(resolveShortcut({ key: '1', altKey: true }), 'panel-left');
  assert.equal(resolveShortcut({ key: '2', altKey: true }), 'panel-center');
  assert.equal(resolveShortcut({ key: '3', altKey: true }), 'panel-right');
  assert.equal(resolveShortcut({ key: 'œ', code: 'KeyQ', altKey: true }), 'tab-qa');
  assert.equal(resolveShortcut({ key: '1', code: 'Digit1', altKey: true }), 'panel-left');

  // 反例：多修饰键、未知字母、面板打开时不穿透
  assert.equal(resolveShortcut({ key: 'j', altKey: true, ctrlKey: true }), null);
  assert.equal(resolveShortcut({ key: 'j', altKey: true, metaKey: true }), null);
  assert.equal(resolveShortcut({ key: 'j', altKey: true, shiftKey: true }), null);
  assert.equal(resolveShortcut({ key: 'x', altKey: true }), null);
  assert.equal(resolveShortcut({ key: '4', altKey: true }), null);
  assert.equal(resolveShortcut({ key: 'j', altKey: true, paletteOpen: true }), null);
  assert.equal(resolveShortcut({ key: 'k', ctrlKey: true, paletteOpen: true }), 'palette');
});

test('/ 聚焦：只在非编辑态且无修饰键时触发，编辑中不抢单键', () => {
  assert.equal(resolveShortcut({ key: '/' }), 'focus-ask');
  assert.equal(resolveShortcut({ key: '/', code: 'Slash' }), 'focus-ask');
  assert.equal(resolveShortcut({ key: '/', editable: true }), null);
  assert.equal(resolveShortcut({ key: '/', editable: false, shiftKey: true }), null);
  assert.equal(resolveShortcut({ key: '/', editable: false, ctrlKey: true }), null);
  assert.equal(resolveShortcut({ key: '/', editable: false, altKey: true }), null);
  assert.equal(resolveShortcut({ key: '/', editable: false, paletteOpen: true }), null);
  assert.equal(resolveShortcut({ key: '?', shiftKey: true }), null);
  assert.equal(resolveShortcut({ key: '/', editable: false, isComposing: true }), null);
});

test('闭卷隔离：quizOpen 时所有快捷键意图均被拦截，普通字母不受影响', () => {
  for (const input of [
    { key: 'k', ctrlKey: true },
    { key: 'j', altKey: true },
    { key: 'q', altKey: true },
    { key: 'm', altKey: true },
    { key: 'e', altKey: true },
    { key: 'n', altKey: true },
    { key: 't', altKey: true },
    { key: '1', altKey: true },
    { key: '2', altKey: true },
    { key: '3', altKey: true },
    { key: '/' },
  ]) {
    assert.equal(resolveShortcut({ ...input, quizOpen: true }), null, JSON.stringify(input));
    assert.equal(isShortcutIntent(input), true, JSON.stringify(input));
  }
  assert.equal(resolveShortcut({ key: 'a', quizOpen: true }), null);
  assert.equal(isShortcutIntent({ key: 'a' }), false);
  assert.equal(isShortcutIntent({ key: '/', editable: true }), false);
});

test('中文组词保护：isComposing / keyCode 229 / Process 与 Enter、Shift+Enter 判定', () => {
  assert.equal(isImeKeyEvent({ isComposing: true }), true);
  assert.equal(isImeKeyEvent({ keyCode: 229 }), true);
  assert.equal(isImeKeyEvent({ key: 'Process' }), true);
  assert.equal(isImeKeyEvent({ composing: true }), true);
  assert.equal(isImeKeyEvent({ keyCode: 13 }), false);

  assert.equal(shouldSubmitOnEnter({ key: 'Enter' }), true);
  assert.equal(shouldSubmitOnEnter({ key: 'Enter', shiftKey: true }), false);
  assert.equal(shouldSubmitOnEnter({ key: 'Enter', isComposing: true }), false);
  assert.equal(shouldSubmitOnEnter({ key: 'Enter', keyCode: 229 }), false);
  assert.equal(shouldSubmitOnEnter({ key: 'Enter', composing: true }), false);
  assert.equal(shouldSubmitOnEnter({ key: 'a' }), false);
  // 组词中 Alt 快捷键同样不触发
  assert.equal(resolveShortcut({ key: 'j', altKey: true, isComposing: true }), null);
});

test('Esc 每次只退最顶层：命令面板 > 闭卷 > 右抽屉 > 阅读器 > 左抽屉', () => {
  assert.equal(
    pickEscapeLayer({ paletteOpen: true, quizOpen: true, drawer: 'right', readerOpen: true }),
    'palette',
  );
  assert.equal(
    pickEscapeLayer({ quizOpen: true, drawer: 'right', readerOpen: true }),
    'quiz',
  );
  assert.equal(pickEscapeLayer({ drawer: 'right', readerOpen: true }), 'drawer-right');
  assert.equal(pickEscapeLayer({ drawer: 'left', readerOpen: true }), 'reader');
  assert.equal(pickEscapeLayer({ drawer: 'left' }), 'drawer-left');
  assert.equal(pickEscapeLayer({}), null);
});

test('Alt+1/2/3 面板状态：左右切换与中间专注可逆，旧工作区缺字段时补默认值', () => {
  assert.deepEqual(DEFAULT_PANELS, { left: true, right: true, focus: false });
  assert.deepEqual(normalizePanels(undefined), DEFAULT_PANELS);
  assert.deepEqual(normalizePanels({ left: false }), { left: false, right: true, focus: false });

  const leftOff = nextPanelPrefs(DEFAULT_PANELS, 'left');
  assert.deepEqual(leftOff, { left: false, right: true, focus: false });
  assert.deepEqual(effectivePanels(leftOff), { left: false, right: true });
  assert.deepEqual(nextPanelPrefs(leftOff, 'left'), DEFAULT_PANELS);

  const rightOff = nextPanelPrefs(DEFAULT_PANELS, 'right');
  assert.deepEqual(effectivePanels(rightOff), { left: true, right: false });
  assert.deepEqual(nextPanelPrefs(rightOff, 'right'), DEFAULT_PANELS);

  const focusOn = nextPanelPrefs(DEFAULT_PANELS, 'center');
  assert.equal(focusOn.focus, true);
  assert.deepEqual(effectivePanels(focusOn), { left: false, right: false });
  // 专注退出后恢复进入前的左右偏好
  const focusOff = nextPanelPrefs(focusOn, 'center');
  assert.deepEqual(focusOff, DEFAULT_PANELS);
  const leftOnlyBefore = { left: true, right: false, focus: false };
  const focusFromLeftOnly = nextPanelPrefs(leftOnlyBefore, 'center');
  assert.deepEqual(effectivePanels(focusFromLeftOnly), { left: false, right: false });
  assert.deepEqual(nextPanelPrefs(focusFromLeftOnly, 'center'), leftOnlyBefore);

  // 专注中直接按 Alt+1/3：退出专注并显式打开目标栏，不丢另一栏原偏好
  const fromFocusLeft = nextPanelPrefs(focusOn, 'left');
  assert.deepEqual(fromFocusLeft, { left: true, right: true, focus: false });
  const focusWithRightOff = nextPanelPrefs({ left: true, right: false, focus: true }, 'left');
  assert.deepEqual(focusWithRightOff, { left: true, right: false, focus: false });
  const fromFocusRight = nextPanelPrefs(focusOn, 'right');
  assert.deepEqual(fromFocusRight, { left: true, right: true, focus: false });
});
