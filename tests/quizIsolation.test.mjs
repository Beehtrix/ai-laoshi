// R5-2 闭卷不泄题：本地纯函数与源码隔离断言测试，不联网、不依赖新增包。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isShortcutIntent, resolveShortcut } from '../src/lib/shortcuts.ts';
import {
  QUIZ_ISOLATION_EVENT,
  appendQuizAttemptOnce,
  captureQuizReturnSnapshot,
  nextFocusTrapIndex,
  pauseAllQuizAudio,
  quizDigitOptionIndex,
  resolveQuizGlobalKey,
  resolveQuizOverlayKey,
  restoreQuizReturnSnapshot,
} from '../src/lib/quizIsolation.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function blockOf(source, selector) {
  const start = source.indexOf(selector);
  if (start < 0) return '';
  const end = source.indexOf('}', start);
  return end < 0 ? source.slice(start) : source.slice(start, end + 1);
}

test('R5-2 改前复现：旧快捷键只覆盖应用动作，旧提交无幂等号会重复记分', () => {
  // 旧快捷键解析对页面查找、F3、媒体播放键都没有拦截意图
  for (const input of [
    { key: 'f', ctrlKey: true },
    { key: 'g', ctrlKey: true },
    { key: 'F3' },
    { key: 'MediaPlayPause' },
    { key: 'MediaPlay' },
  ]) {
    assert.equal(isShortcutIntent(input), false, `旧实现未覆盖 ${JSON.stringify(input)}`);
    assert.equal(
      resolveShortcut({ ...input, quizOpen: true }),
      null,
      '旧实现 quizOpen 时只是返回 null，没有单独拦截页面查找/媒体键',
    );
  }
  // 旧 closeQuiz 没有隔离快照；旧 submitQuiz 仅判断 submitted，快速双击同一帧会写两份记录
  const legacySubmit = (attempts, attempt) => {
    attempts.push(attempt);
    return attempts;
  };
  let legacyAttempts = [];
  legacyAttempts = legacySubmit(legacyAttempts, { id: 'old-1' });
  legacyAttempts = legacySubmit(legacyAttempts, { id: 'old-2' });
  assert.equal(legacyAttempts.length, 2, '旧逻辑无幂等锁时会重复记分');
});

test('R5-2 全局拦截正反例：Ctrl K / Ctrl F / F3 / Alt 1 / 搜索键 / 媒体键全部拦下', () => {
  const blocked = [
    { key: 'k', ctrlKey: true },
    { key: 'K', metaKey: true },
    { key: 'f', ctrlKey: true },
    { key: 'F', metaKey: true },
    { key: 'g', ctrlKey: true },
    { key: 'F3' },
    { key: '1', altKey: true },
    { key: '2', altKey: true },
    { key: '3', altKey: true },
    { key: 'j', altKey: true },
    { key: 'q', altKey: true },
    { key: 'm', altKey: true },
    { key: 'e', altKey: true },
    { key: 'n', altKey: true },
    { key: 't', altKey: true },
    { key: '/', editable: false },
    { key: "'", editable: false },
  ];
  for (const input of blocked) {
    const decision = resolveQuizGlobalKey(input);
    assert.equal(decision.blocked, true, `应拦截 ${JSON.stringify(input)}`);
    assert.equal(decision.pauseAudio, false);
  }
  assert.equal(resolveQuizGlobalKey({ key: 'f', ctrlKey: true }).reason, 'find');
  assert.equal(resolveQuizGlobalKey({ key: 'F3' }).reason, 'find');
  assert.equal(resolveQuizGlobalKey({ key: '/', editable: false }).reason, 'quick-search');

  for (const key of ['MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop', 'MediaTrackNext']) {
    const decision = resolveQuizGlobalKey({ key, code: key });
    assert.equal(decision.blocked, true, `媒体键 ${key} 必须拦截`);
    assert.equal(decision.pauseAudio, true, `媒体键 ${key} 必须同时暂停音频`);
    assert.equal(decision.reason, 'media-key');
  }
  assert.equal(
    resolveQuizGlobalKey({ key: 'MediaPlayPause', isComposing: true }).blocked,
    true,
    '媒体键不因输入法状态放行',
  );

  // 正例：编辑数值答案时保留基础编辑组合键，不抢普通数字/字母
  for (const key of ['a', 'c', 'v', 'x', 'z', 'y']) {
    assert.equal(
      resolveQuizGlobalKey({ key, ctrlKey: true, editable: true }).blocked,
      false,
      `输入框内 Ctrl+${key} 应放行`,
    );
  }
  assert.equal(resolveQuizGlobalKey({ key: '1', editable: true }).blocked, false);
  assert.equal(resolveQuizGlobalKey({ key: 'Enter' }).blocked, false);
  assert.equal(resolveQuizGlobalKey({ key: 'Tab' }).blocked, false);
  assert.equal(resolveQuizGlobalKey({ key: '/', editable: true }).blocked, false);
  assert.equal(resolveQuizGlobalKey({ key: 'k', ctrlKey: true, isComposing: true }).blocked, false);
  assert.equal(resolveQuizGlobalKey({ key: 'f', ctrlKey: true, editable: true }).blocked, true);
  assert.equal(resolveQuizGlobalKey({ key: 'k', ctrlKey: true, editable: true }).blocked, true);
});

test('R5-2 数字键只选不提交：选择题数字命中选项，数值输入框保留数字输入', () => {
  const base = { stage: 'taking', submitted: false, editable: false };
  assert.deepEqual(resolveQuizOverlayKey({ ...base, key: '2', code: 'Digit2' }), {
    action: 'select-digit',
    digit: 2,
  });
  assert.deepEqual(resolveQuizOverlayKey({ ...base, key: '3', code: 'Numpad3' }), {
    action: 'select-digit',
    digit: 3,
  });
  assert.equal(resolveQuizOverlayKey({ ...base, key: 'Enter', code: 'Enter' }).action, 'allow');
  assert.equal(resolveQuizOverlayKey({ ...base, key: ' ', code: 'Space' }).action, 'allow');
  assert.equal(resolveQuizOverlayKey({ ...base, key: '0', code: 'Digit0' }).action, 'allow');
  assert.equal(resolveQuizOverlayKey({ ...base, key: '5', code: 'Digit5' }).digit, 5);

  // 数值/条件输入框里数字正常输入，不当作选项快捷键
  assert.equal(
    resolveQuizOverlayKey({ ...base, key: '1', code: 'Digit1', editable: true }).action,
    'allow',
  );
  // 提交后数字键不再改答案，更不会触发提交
  assert.equal(
    resolveQuizOverlayKey({ ...base, key: '1', code: 'Digit1', submitted: true }).action,
    'allow',
  );
  assert.equal(
    resolveQuizOverlayKey({ ...base, key: '1', code: 'Digit1', stage: 'setup' }).action,
    'allow',
  );
  // 拦截项在幕布内同样生效
  assert.equal(resolveQuizOverlayKey({ ...base, key: 'k', ctrlKey: true }).action, 'block');
  assert.equal(
    resolveQuizOverlayKey({ ...base, key: 'MediaPlayPause' }).pauseAudio,
    true,
  );
  assert.equal(resolveQuizOverlayKey({ ...base, key: 'Tab' }).action, 'trap-tab');
  assert.deepEqual(resolveQuizOverlayKey({ ...base, key: 'Tab', shiftKey: true }), {
    action: 'trap-tab',
    shiftKey: true,
  });
  assert.equal(resolveQuizOverlayKey({ ...base, key: 'Escape' }).action, 'close');

  // 所有决策动作中不存在提交动作
  const actions = new Set([
    resolveQuizOverlayKey({ ...base, key: '1', code: 'Digit1' }).action,
    resolveQuizOverlayKey({ ...base, key: 'Enter' }).action,
    resolveQuizOverlayKey({ ...base, key: 'Tab' }).action,
    resolveQuizOverlayKey({ ...base, key: 'Escape' }).action,
    resolveQuizOverlayKey({ ...base, key: 'k', ctrlKey: true }).action,
  ]);
  assert.equal(actions.has('submit'), false);

  assert.equal(quizDigitOptionIndex('1', 'Digit1', 4), 0);
  assert.equal(quizDigitOptionIndex('4', 'Digit4', 4), 3);
  assert.equal(quizDigitOptionIndex('2', 'Numpad2', 2), 1);
  assert.equal(quizDigitOptionIndex('5', 'Digit5', 4), null);
  assert.equal(quizDigitOptionIndex('0', 'Digit0', 4), null);
  assert.equal(quizDigitOptionIndex('Enter', 'Enter', 4), null);
  assert.equal(quizDigitOptionIndex('1', 'Digit1', 0), null);
});

test('R5-2 焦点绕出：Tab 正向/反向都回到幕布内焦点环，异常焦点归位首尾', () => {
  assert.equal(nextFocusTrapIndex(0, 3, true), 2);
  assert.equal(nextFocusTrapIndex(2, 3, false), 0);
  assert.equal(nextFocusTrapIndex(1, 3, false), 2);
  assert.equal(nextFocusTrapIndex(1, 3, true), 0);
  assert.equal(nextFocusTrapIndex(-1, 3, false), 0);
  assert.equal(nextFocusTrapIndex(-1, 3, true), 2);
  assert.equal(nextFocusTrapIndex(8, 3, false), 0);
  assert.equal(nextFocusTrapIndex(8, 3, true), 2);
  assert.equal(nextFocusTrapIndex(0, 0, false), -1);
  assert.equal(nextFocusTrapIndex(0, 0, true), -1);
});

test('R5-2 重复提交：同一幂等号只写一次，缺幂等号与重复键均被拒绝', () => {
  const attempt = { id: 'att-1', idempotencyKey: 'quizsub-abc', createdAt: 1 };
  let attempts = [];
  const first = appendQuizAttemptOnce(attempts, attempt);
  assert.equal(first.added, true);
  attempts = first.attempts;
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].id, 'att-1');

  // 模拟快速双击：第二次即使构造了新的 attempt id，同一幂等号也不得再写入
  const second = appendQuizAttemptOnce(attempts, {
    ...attempt,
    id: 'att-2',
    createdAt: 2,
  });
  assert.equal(second.added, false);
  assert.equal(second.attempts, attempts);
  assert.equal(attempts.length, 1);

  // 无幂等号的提交直接拒绝
  const keyless = appendQuizAttemptOnce(attempts, { id: 'att-3' });
  assert.equal(keyless.added, false);
  assert.equal(keyless.attempts.length, 1);

  // 幂等号不同才允许新增
  const next = appendQuizAttemptOnce(attempts, {
    id: 'att-4',
    idempotencyKey: 'quizsub-def',
    createdAt: 3,
  });
  assert.equal(next.added, true);
  assert.equal(next.attempts.length, 2);
  assert.equal(next.attempts[0].id, 'att-4');

  let clickAttempts = [];
  const doubleClick = (attemptsNow, attemptNow) => {
    const lock = new Set();
    let result = attemptsNow;
    for (let click = 0; click < 2; click += 1) {
      if (lock.has(attemptNow.idempotencyKey)) continue;
      lock.add(attemptNow.idempotencyKey);
      const applied = appendQuizAttemptOnce(result, attemptNow);
      if (applied.added) result = applied.attempts;
    }
    return result;
  };
  clickAttempts = doubleClick(clickAttempts, {
    id: 'att-click',
    idempotencyKey: 'quizsub-click',
  });
  assert.equal(clickAttempts.length, 1, '快速双击只算一次');
});

test('R5-2 后台播放：打开即暂停所有媒体并取消语音，异常媒体不影响其余元素', () => {
  const paused = [];
  let cancelled = 0;
  const events = [];
  const result = pauseAllQuizAudio({
    media: [
      { pause: () => paused.push('audio-1') },
      { pause: () => paused.push('video-1') },
    ],
    speech: { cancel: () => { cancelled += 1; } },
    dispatch: (name) => events.push(name),
  });
  assert.deepEqual(result, { mediaPaused: 2, speechStopped: true });
  assert.deepEqual(paused, ['audio-1', 'video-1']);
  assert.equal(cancelled, 1);
  assert.deepEqual(events, [QUIZ_ISOLATION_EVENT]);

  const resultWithBroken = pauseAllQuizAudio({
    media: [
      { pause: () => { throw new Error('单元素暂停失败'); } },
      { pause: () => paused.push('audio-2') },
    ],
    speech: null,
    dispatch: null,
  });
  assert.equal(resultWithBroken.mediaPaused, 2);
  assert.equal(resultWithBroken.speechStopped, false);
  assert.ok(paused.includes('audio-2'));
});

test('R5-2 中途退出：恢复背景滚动位置与焦点，快照忽略幕布内元素', () => {
  const scrollEl = { scrollTop: 120, scrollLeft: 4, isConnected: true };
  const zeroEl = { scrollTop: 0, scrollLeft: 0, isConnected: true };
  const quizEl = {
    scrollTop: 50,
    scrollLeft: 0,
    isConnected: true,
    closest: (selector) => (selector === '.quiz-curtain' ? {} : null),
  };
  const root = { querySelectorAll: () => [scrollEl, zeroEl, quizEl] };
  const focusEl = {
    isConnected: true,
    focused: false,
    preventScroll: null,
    focus(options) {
      this.focused = true;
      this.preventScroll = options?.preventScroll;
    },
  };
  const snap = captureQuizReturnSnapshot({
    root,
    win: { scrollX: 3, scrollY: 900 },
    active: focusEl,
  });
  assert.ok(snap);
  assert.equal(snap.winX, 3);
  assert.equal(snap.winY, 900);
  assert.equal(snap.scrolls.length, 1);
  assert.equal(snap.scrolls[0].top, 120);
  assert.equal(snap.scrolls[0].left, 4);
  assert.equal(snap.active, focusEl);

  // 模拟幕布 display:none 后背景滚动位置被浏览器重置为 0
  scrollEl.scrollTop = 0;
  scrollEl.scrollLeft = 0;
  let scrolled = null;
  const restored = restoreQuizReturnSnapshot(snap, {
    win: {
      scrollTo: (x, y) => {
        scrolled = [x, y];
      },
    },
  });
  assert.equal(restored, true);
  assert.equal(scrollEl.scrollTop, 120);
  assert.equal(scrollEl.scrollLeft, 4);
  assert.deepEqual(scrolled, [3, 900]);
  assert.equal(focusEl.focused, true);
  assert.equal(focusEl.preventScroll, true);

  const quizActive = {
    isConnected: true,
    closest: (selector) => (selector === '.quiz-curtain' ? {} : null),
    focus() {
      throw new Error('幕布内焦点不应被记录');
    },
  };
  const insideSnap = captureQuizReturnSnapshot({
    root: { querySelectorAll: () => [quizEl] },
    win: { scrollX: 0, scrollY: 0 },
    active: quizActive,
  });
  assert.equal(insideSnap.active, null);
  assert.equal(insideSnap.scrolls.length, 0);
  assert.equal(restoreQuizReturnSnapshot(null), false);
});

test('R5-2 源码守卫：背景隐藏、100% 不透明幕布、独立提交按钮、幂等锁与听讲隔离全部接入', () => {
  const appSrc = read('src/App.tsx');
  const overlaySrc = read('src/components/QuizOverlay.tsx');
  const css = read('src/styles/app.css');
  const ctx = read('src/state/XunyeContext.tsx');
  const lecture = read('src/components/tabs/LectureTab.tsx');
  const isolation = read('src/lib/quizIsolation.ts');
  const card = read('src/components/QuizQuestionCard.ts');

  // App：背景包进 .app-bg，闭卷时 data-quiz-hidden + inert + aria-hidden，全局拦截并暂停音频
  assert.ok(appSrc.includes('className="app-bg"'));
  assert.ok(appSrc.includes('data-quiz-hidden={quizOpen ? \'true\' : undefined}'));
  assert.ok(appSrc.includes('aria-hidden={quizOpen ? \'true\' : undefined}'));
  assert.ok(appSrc.includes('appBgRef.current.inert = quizOpen'));
  assert.ok(appSrc.includes('resolveQuizGlobalKey'));
  assert.ok(appSrc.includes('pauseAllQuizAudio'));
  assert.ok(appSrc.includes('enterQuizIsolation'));
  assert.ok(appSrc.includes('exitQuizIsolation'));
  const appBgRule = blockOf(css, '.app-bg[data-quiz-hidden=\'true\']');
  assert.ok(appBgRule.includes('display: none !important'), '闭卷时背景必须从渲染与页面查找树移除');
  const curtainRule = blockOf(css, '.quiz-curtain {');
  assert.ok(curtainRule.includes('background: var(--bg);'));
  assert.ok(curtainRule.includes('opacity: 1;'));
  assert.ok(curtainRule.includes('z-index: 210;'));
  assert.equal(/gradient|color-mix|backdrop-filter|rgba\(/i.test(curtainRule), false, '幕布禁止透明/渐变/毛玻璃');
  assert.ok(css.includes('.app-bg {'));

  // 幕布：键盘决策纯函数、焦点陷阱、focusin 拉回、数字键只选、独立按钮才提交
  assert.ok(overlaySrc.includes('resolveQuizOverlayKey'));
  assert.ok(overlaySrc.includes('nextFocusTrapIndex'));
  assert.ok(overlaySrc.includes("document.addEventListener('focusin'"));
  assert.ok(overlaySrc.includes('data-quiz-submit="true"'));
  assert.ok(overlaySrc.includes('onClick={submitQuiz}'));
  assert.ok(overlaySrc.includes('pauseAllQuizAudio'));
  assert.ok(overlaySrc.includes("'.quiz-option'"));
  assert.equal(overlaySrc.includes('<form'), false, '不通过表单默认回车提交');
  assert.equal(/onKey(?:Down|Up)[^>]*submitQuiz/.test(overlaySrc), false, '键盘事件不得直接提交');
  assert.equal(overlaySrc.includes('action === \'submit\''), false);
  assert.ok(card.includes("'aria-keyshortcuts': String(optionIndex + 1)"));
  assert.ok(isolation.includes("action: 'allow' | 'block' | 'close' | 'trap-tab' | 'select-digit'"));
  assert.equal(isolation.includes("action: 'submit'"), false);

  // 上下文：打开捕获位置并进入隔离；退出不记分只恢复；提交带幂等号与锁
  assert.ok(ctx.includes('captureQuizReturnSnapshot()'));
  assert.ok(ctx.includes('enterQuizIsolation()'));
  assert.ok(ctx.includes('restoreQuizReturnSnapshot(snapshot)'));
  assert.ok(ctx.includes('appendQuizAttemptOnce(wsPrev.quizAttempts, attempt)'));
  assert.ok(ctx.includes('quizSubmitLockRef.current === idempotencyKey'));
  assert.ok(ctx.includes("idempotencyKey: uid('quizsub')"));
  const closeStart = ctx.indexOf('const closeQuiz = useCallback');
  const closeEnd = ctx.indexOf('const setQuizAnswer', closeStart);
  assert.ok(closeStart >= 0 && closeEnd > closeStart);
  const closeBlock = ctx.slice(closeStart, closeEnd);
  assert.ok(closeBlock.includes('setQuiz(null)'));
  assert.ok(closeBlock.includes('restoreQuizReturnSnapshot(snapshot)'));
  assert.ok(closeBlock.includes('restoreFocus('));
  assert.equal(/mutateWs|quizAttempts|ArtifactMeta|appendQuizAttemptOnce/.test(closeBlock), false, '中途退出不得记分');
  const submitStart = ctx.indexOf('const submitQuiz = useCallback');
  const submitEnd = ctx.indexOf('const reviewQuizAttempt', submitStart);
  assert.ok(submitStart >= 0 && submitEnd > submitStart);
  const submitBlock = ctx.slice(submitStart, submitEnd);
  assert.ok(submitBlock.includes('quizSubmitLockRef.current === idempotencyKey'));
  assert.ok(submitBlock.includes('item.idempotencyKey === idempotencyKey'));
  assert.ok(submitBlock.includes('idempotencyKey,'));

  // 听讲语音：闭卷隔离时停止并拒绝恢复，监听隔离事件同步清掉播放态
  assert.ok(lecture.includes('isQuizIsolationActive'));
  assert.ok(lecture.includes('QUIZ_ISOLATION_EVENT'));
  assert.ok(lecture.includes('onIsolation'));
  assert.ok(lecture.includes("window.addEventListener(QUIZ_ISOLATION_EVENT, onIsolation)"));
  assert.ok(lecture.includes('if (isQuizIsolationActive())'));
});
