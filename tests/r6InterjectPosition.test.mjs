import test from 'node:test';
import assert from 'node:assert/strict';

let followLibPromise;
async function followLib() {
  followLibPromise ??= import('../src/lib/lectureFollow.ts');
  return followLibPromise;
}

const inputAfterScroll = (metrics, target) => {
  const delta = metrics.scrollTop - target;
  return {
    top: metrics.inputTop + delta,
    bottom: metrics.inputBottom + delta,
    panelTop: metrics.panelTop + delta,
  };
};

test('插话定位：1440×900 键盘打开时按播放条底边与底栏顶边之间的实际可见区校正', async () => {
  const F = await followLib();
  assert.equal(typeof F.computeInterjectRevealScrollTop, 'function');
  // 原例实测：输入框 121..185 完全躲在播放条底边 215 之下
  const metrics = {
    scrollTop: 920,
    maxScroll: 2107,
    containerTop: 109,
    containerBottom: 891,
    panelTop: -143,
    panelBottom: 287,
    inputTop: 121,
    inputBottom: 185,
    barBottom: 215,
    controlsTop: 812,
  };
  const target = F.computeInterjectRevealScrollTop(metrics);
  assert.equal(target, 554);
  const after = inputAfterScroll(metrics, target);
  assert.ok(after.top >= metrics.barBottom, '输入框顶边不得被播放条遮住');
  assert.ok(after.bottom <= metrics.controlsTop, '输入框底边不得被底栏遮住');
  assert.ok(after.top >= metrics.containerTop && after.bottom <= metrics.containerBottom);
});

test('插话定位：1280×720 合成失败场景输入框底边 654 被底栏 632 遮住 22 像素时应完整移入可见区', async () => {
  const F = await followLib();
  assert.equal(typeof F.computeInterjectRevealScrollTop, 'function');
  // 原例实测：输入框底边 654、底栏顶边 632，中心可点中但下部遮挡
  const metrics = {
    scrollTop: 900,
    maxScroll: 2000,
    containerTop: 109,
    containerBottom: 711,
    panelTop: 264,
    panelBottom: 695,
    inputTop: 590,
    inputBottom: 654,
    barBottom: 215,
    controlsTop: 632,
  };
  const target = F.computeInterjectRevealScrollTop(metrics);
  const after = inputAfterScroll(metrics, target);
  assert.ok(after.top >= metrics.barBottom, '输入框上部不得进入播放条区域');
  assert.ok(after.bottom <= metrics.controlsTop - 8, '输入框底边应留出安全间距并位于底栏上方');
  assert.ok(after.bottom > metrics.controlsTop - 40, '不应把输入框过度拉离底栏');
});

test('插话定位：已完整位于可见区时保持位置，越界时夹在真实滚动范围内', async () => {
  const F = await followLib();
  assert.equal(typeof F.computeInterjectRevealScrollTop, 'function');
  const ok = {
    scrollTop: 600,
    maxScroll: 1800,
    containerTop: 109,
    containerBottom: 891,
    panelTop: 223,
    panelBottom: 654,
    inputTop: 487,
    inputBottom: 551,
    barBottom: 215,
    controlsTop: 812,
  };
  assert.equal(F.computeInterjectRevealScrollTop(ok), 600);
  const topEdge = F.computeInterjectRevealScrollTop({
    ...ok,
    scrollTop: 10,
    panelTop: -400,
    panelBottom: 31,
    inputTop: -136,
    inputBottom: -72,
  });
  assert.equal(topEdge, 0, '顶部边界不得滚出负值');
  const bottomEdge = F.computeInterjectRevealScrollTop({
    ...ok,
    scrollTop: 1790,
    maxScroll: 1800,
    panelTop: 400,
    panelBottom: 831,
    inputTop: 664,
    inputBottom: 728,
  });
  assert.equal(bottomEdge, 1800, '底部边界不得超出真实可滚动最大值');
  const noControls = F.computeInterjectRevealScrollTop({
    ...ok,
    controlsTop: null,
    barBottom: null,
    scrollTop: 500,
  });
  assert.equal(typeof noControls, 'number');
  assert.ok(Number.isFinite(noControls));
});

test('开场合成声明无原文当前句时，用户真实手动翻稿仍可暂停并保留回当前句', async () => {
  const F = await followLib();
  let state = F.createFollowSyncState();
  assert.deepEqual(F.pauseFollowForUserScroll(state), state, '默认仍保留没有当前句不误暂停的原语义');
  state = F.pauseFollowForUserScroll(state, true);
  assert.equal(state.pausedByUser, true);
  assert.equal(state.following, false);
  assert.equal(F.shouldAutoFollow(state), false);
  state = F.setFollowActiveLine(state, 0);
  assert.equal(F.shouldAutoFollow(state), false, '手动翻稿后在当前句出现时不得自动拉回');
  assert.equal(F.shouldOfferReturnToCurrent(state), true, '应提供回当前句入口');
  state = F.resumeFollowToCurrentLine(state);
  assert.equal(F.shouldAutoFollow(state), true);
  assert.equal(F.shouldOfferReturnToCurrent(state), false);
});
