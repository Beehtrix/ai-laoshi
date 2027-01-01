// R7-5 手机窄屏与弱网：播放进度/缓存续播、视口键盘避让、触控与样式守卫；仅本地夹具，不联网
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let progressPromise;
async function progressLib() {
  progressPromise ??= import('../src/lib/playbackResume.ts');
  return progressPromise;
}
let viewportPromise;
async function viewportLib() {
  viewportPromise ??= import('../src/lib/mobileViewport.ts');
  return viewportPromise;
}
let audioPromise;
async function audioLib() {
  audioPromise ??= import('../src/lib/lectureAudio.ts');
  return audioPromise;
}
let cachePromise;
async function cacheLib() {
  cachePromise ??= import('../src/lib/audioCache.ts');
  return cachePromise;
}

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

const FAKE_ANALYSIS = {
  durationSec: 2,
  sampleRate: 8000,
  peakAbs: 0.2,
  rms: 0.1,
  peaks: [0.1, 0.2, 0.1],
};

test('R7-5 视口与键盘避让：visualViewport 收窄时计算可用高度、偏移与键盘占位，角标浮层夹在可见区', async () => {
  const V = await viewportLib();
  const portrait = V.resolveViewportFrame({
    layoutWidth: 390,
    layoutHeight: 844,
    visual: { width: 390, height: 844, offsetTop: 0, offsetLeft: 0, scale: 1 },
  });
  assert.equal(portrait.height, 844);
  assert.equal(portrait.offsetTop, 0);
  assert.equal(portrait.keyboardInset, 0);
  assert.equal(portrait.keyboardOpen, false);

  // 竖屏弹出键盘：可见高度收窄，键盘占位来自布局视口与可视视口之差
  const keyboard = V.resolveViewportFrame({
    layoutWidth: 390,
    layoutHeight: 844,
    visual: { width: 390, height: 500, offsetTop: 0, offsetLeft: 0 },
  });
  assert.equal(keyboard.height, 500);
  assert.equal(keyboard.offsetTop, 0);
  assert.equal(keyboard.keyboardInset, 344);
  assert.equal(keyboard.keyboardOpen, true);
  const vars = V.formatViewportCssVars(keyboard);
  assert.equal(vars['--vvh'], '500px');
  assert.equal(vars['--vvtop'], '0px');
  assert.equal(vars['--kb-inset'], '344px');

  // 横屏 844×390，页面被浏览器工具栏/键盘滚动后 offsetTop>0，高度仍不超过布局高度
  const landscape = V.resolveViewportFrame({
    layoutWidth: 844,
    layoutHeight: 390,
    visual: { width: 844, height: 200, offsetTop: 180, offsetLeft: 0 },
  });
  assert.equal(landscape.height, 200);
  assert.equal(landscape.offsetTop, 180);
  assert.equal(landscape.keyboardInset, 10);
  assert.equal(landscape.keyboardOpen, false, '小幅地址栏变化不得误判为键盘弹起');

  // 反例：无 visualViewport、坏数据或高度越界时回退布局视口，不产生负值
  const fallback = V.resolveViewportFrame({ layoutWidth: 390, layoutHeight: 844, visual: null });
  assert.equal(fallback.height, 844);
  assert.equal(fallback.keyboardOpen, false);
  assert.equal(fallback.visual, false);
  const bad = V.resolveViewportFrame({
    layoutWidth: 390,
    layoutHeight: 844,
    visual: { width: 390, height: 0, offsetTop: -20, offsetLeft: 0 },
  });
  assert.equal(bad.height, 844);
  assert.equal(bad.offsetTop, 0);
  assert.equal(bad.keyboardInset, 0);

  // 360px 窄屏角标浮层：水平夹在 12px 边距内，预估高度不够时翻到上方，最大高度受限
  const below = V.computePopoverBounds({
    anchorLeft: 330,
    anchorTop: 200,
    anchorBottom: 224,
    viewportWidth: 360,
    viewportHeight: 800,
    viewportOffsetTop: 0,
    preferredWidth: 340,
    estimatedHeight: 186,
  });
  assert.equal(below.placement, 'below');
  assert.ok(below.width <= 336, '浮层宽度不得超过窄屏可用宽度');
  assert.ok(below.left >= 12 && below.left + below.width <= 348, '浮层不得溢出水平视口');
  assert.ok(below.maxHeight > 0);

  const above = V.computePopoverBounds({
    anchorLeft: 300,
    anchorTop: 700,
    anchorBottom: 724,
    viewportWidth: 360,
    viewportHeight: 760,
    viewportOffsetTop: 0,
    preferredWidth: 340,
    estimatedHeight: 186,
  });
  assert.equal(above.placement, 'above');
  assert.ok(above.top >= 12 && above.top + Math.min(above.estimatedHeight, above.maxHeight) <= 760 + 1);

  // 横屏 844×390 且可视高度只剩 300（键盘/工具栏）：浮层高度被压缩到可见区以内
  const landscapePop = V.computePopoverBounds({
    anchorLeft: 500,
    anchorTop: 230,
    anchorBottom: 254,
    viewportWidth: 844,
    viewportHeight: 300,
    viewportOffsetTop: 90,
    preferredWidth: 340,
    estimatedHeight: 206,
  });
  assert.ok(landscapePop.maxHeight > 0 && landscapePop.maxHeight <= 300 - 24);
  assert.ok(landscapePop.top >= 90 + 12);
  assert.ok(landscapePop.top + Math.min(206, landscapePop.maxHeight) <= 90 + 300 - 12 + 1);
});

test('R7-5 播放进度持久化：版本、过期、坏数据与存储异常均可拒绝，保存不清空原学习数据', async () => {
  const P = await progressLib();
  const storage = memoryStorage();
  const record = P.savePlaybackProgress(storage, {
    lectureId: 'lecture-r75',
    segmentIndex: 2,
    localTimeSec: 12.4,
    globalTimeSec: 30.8,
    lineIndex: 1,
    durationSec: 25,
    wasPlaying: true,
    speed: 1.25,
    reason: 'call_interrupt',
    savedAt: 1700000000000,
  });
  assert.ok(record);
  assert.equal(record.version, 1);
  assert.equal(record.reason, 'call_interrupt');
  assert.equal(record.localTimeSec, 12.4);
  assert.equal(record.wasPlaying, true);
  assert.equal(storage.map.size, 1);
  assert.ok(storage.getItem(P.playbackProgressKey('lecture-r75')).includes('"version":1'));

  const loaded = P.loadPlaybackProgress(storage, 'lecture-r75', { now: 1700000005000 });
  assert.deepEqual(loaded, record);
  // 过期记录不再恢复
  assert.equal(
    P.loadPlaybackProgress(storage, 'lecture-r75', {
      now: 1700000000000 + P.PLAYBACK_PROGRESS_MAX_AGE_MS + 1,
    }),
    null,
  );
  // 反例：别的讲稿、坏 JSON、旧版本、越界负数、缺字段
  assert.equal(P.loadPlaybackProgress(storage, 'lecture-other'), null);
  const key = P.playbackProgressKey('lecture-bad');
  storage.setItem(key, '{bad-json');
  assert.equal(P.loadPlaybackProgress(storage, 'lecture-bad'), null);
  storage.setItem(key, JSON.stringify({ ...record, version: 2, lectureId: 'lecture-bad' }));
  assert.equal(P.loadPlaybackProgress(storage, 'lecture-bad'), null);
  storage.setItem(
    key,
    JSON.stringify({ ...record, lectureId: 'lecture-bad', segmentIndex: -3, localTimeSec: -5 }),
  );
  assert.equal(P.loadPlaybackProgress(storage, 'lecture-bad'), null);
  storage.setItem(key, JSON.stringify({ ...record, lectureId: 'lecture-bad', savedAt: 'yesterday' }));
  assert.equal(P.loadPlaybackProgress(storage, 'lecture-bad'), null);

  // 非法输入不落盘
  assert.equal(P.buildPlaybackProgress({ ...record, lectureId: '   ' }), null);
  assert.equal(P.savePlaybackProgress(storage, { ...record, lectureId: '' }), null);
  // 存储抛错不阻断播放器
  const broken = {
    getItem() {
      throw new Error('quota');
    },
    setItem() {
      throw new Error('quota');
    },
    removeItem() {
      throw new Error('quota');
    },
  };
  assert.equal(P.savePlaybackProgress(broken, { ...record, lectureId: 'lecture-broken' }), null);
  assert.equal(P.loadPlaybackProgress(broken, 'lecture-broken'), null);
  assert.doesNotThrow(() => P.clearPlaybackProgress(broken, 'lecture-broken'));

  P.clearPlaybackProgress(storage, 'lecture-r75');
  assert.equal(storage.getItem(P.playbackProgressKey('lecture-r75')), null);

  // 打断来源分类：用户主动暂停/自然播完/闭卷隔离不算外部打断
  assert.equal(P.resolveInterruptionReason('visibility_hidden'), 'visibility_hidden');
  assert.equal(P.resolveInterruptionReason('pagehide'), 'pagehide');
  assert.equal(P.resolveInterruptionReason('freeze'), 'freeze');
  assert.equal(P.resolveInterruptionReason('offline'), 'offline');
  assert.equal(P.resolveInterruptionReason('request_timeout'), 'weak_network');
  assert.equal(P.resolveInterruptionReason('audio_pause_external'), 'call_interrupt');
  assert.equal(
    P.resolveInterruptionReason('audio_pause_external', { userInitiated: true }),
    null,
  );
  assert.equal(P.resolveInterruptionReason('audio_pause_external', { ended: true }), null);
  assert.equal(
    P.resolveInterruptionReason('audio_pause_external', { quizIsolation: true }),
    null,
  );
  assert.equal(P.resolveInterruptionReason('user_pause'), null);
  assert.equal(P.resolveInterruptionReason('ended'), null);
});

test('R7-5 缓存续播解析：优先原进度，离线跳过未缓存分片只续已缓存内容；在线缺失才允许重新合成', async () => {
  const P = await progressLib();
  const storage = memoryStorage();
  const record = P.savePlaybackProgress(storage, {
    lectureId: 'lecture-resume',
    segmentIndex: 1,
    localTimeSec: 1.4,
    lineIndex: 0,
    wasPlaying: true,
    reason: 'visibility_hidden',
    savedAt: 2000,
  });
  const segments = [
    { status: 'ready', lineIndex: -1, analysis: { durationSec: 2 } },
    { status: 'ready', lineIndex: 0, analysis: { durationSec: 2.4 } },
    { status: 'error', lineIndex: 1, analysis: null },
    { status: 'ready', lineIndex: 2, analysis: { durationSec: 3 } },
  ];
  const exact = P.resolvePlaybackResume(record, segments, { online: false });
  assert.equal(exact.ok, true);
  assert.equal(exact.mode, 'exact_cached');
  assert.equal(exact.segmentIndex, 1);
  assert.equal(exact.localTimeSec, 1.4);
  assert.equal(exact.cached, true);
  assert.equal(exact.skippedSegments, 0);

  // 原进度落在未缓存分片：离线时向后找已缓存分片，不发起网络请求
  const skippedRecord = P.savePlaybackProgress(storage, {
    ...record,
    segmentIndex: 2,
    localTimeSec: 0.8,
    wasPlaying: true,
    reason: 'offline',
  });
  const skipped = P.resolvePlaybackResume(skippedRecord, segments, { online: false });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.mode, 'next_cached');
  assert.equal(skipped.segmentIndex, 3);
  assert.equal(skipped.localTimeSec, 0);
  assert.equal(skipped.skippedSegments, 1);
  assert.equal(skipped.cached, true);

  // 仅缓存模式同样不请求网络
  const cacheOnly = P.resolvePlaybackResume(skippedRecord, segments, { online: true, cacheOnly: true });
  assert.equal(cacheOnly.ok, true);
  assert.equal(cacheOnly.mode, 'next_cached');

  // 在线但无后续缓存：只标记需要合成，具体是否请求由播放器单次调度
  const noCacheOnline = P.resolvePlaybackResume(
    skippedRecord,
    [
      { status: 'idle', lineIndex: 0, analysis: null },
      { status: 'error', lineIndex: 1, analysis: null },
    ],
    { online: true },
  );
  assert.equal(noCacheOnline.ok, true);
  assert.equal(noCacheOnline.mode, 'needs_synthesis');
  assert.equal(noCacheOnline.cached, false);
  assert.equal(noCacheOnline.localTimeSec, 0.8);

  // 离线且没有任何已缓存分片：明确失败，不伪造续播
  const noCacheOffline = P.resolvePlaybackResume(
    skippedRecord,
    [
      { status: 'idle', lineIndex: 0, analysis: null },
      { status: 'error', lineIndex: 1, analysis: null },
    ],
    { online: false },
  );
  assert.equal(noCacheOffline.ok, false);
  assert.equal(noCacheOffline.reason, 'no_cached_content');
  assert.equal(P.resolvePlaybackResume(null, segments).ok, false);
  assert.equal(P.resolvePlaybackResume(record, []).ok, false);

  // 越界索引与秒数被夹回范围
  const outOfRange = P.resolvePlaybackResume(
    { ...record, segmentIndex: 99, localTimeSec: 99 },
    segments,
    { online: false },
  );
  assert.equal(outOfRange.ok, true);
  assert.equal(outOfRange.segmentIndex, 3);
  assert.equal(outOfRange.localTimeSec, 3);
  assert.match(P.formatPlaybackResumeNotice(exact), /已恢复上次进度/);
  assert.match(P.formatPlaybackResumeNotice(skipped), /已跳过未缓存分片|本机缓存/);
});

test('R7-5 弱网与重复请求：缓存分片不再合成，并发启动只请求一次；超时可中止且与手动取消区分', async () => {
  const A = await audioLib();
  const C = await cacheLib();
  const P = await progressLib();
  const lecture = {
    id: 'lecture-r75-queue',
    title: '弱网测试讲稿',
    createdAt: 1,
    provenance: 'local_compose',
    docTitles: [],
    lines: [
      { speaker: '甲', text: '第一句用于测试缓存与弱网恢复。' },
      { speaker: '乙', text: '第二句用于测试跳过未缓存分片。' },
      { speaker: '甲', text: '第三句用于测试并发不重复请求。' },
    ],
  };
  const segments = A.buildAudioSegments(lecture);
  assert.equal(segments.length, 4, '开场声明 + 三句');
  const cache = C.createMemoryAudioCache();
  const seed = async (index) => {
    const seg = segments[index];
    await cache.put({
      key: seg.cacheKey,
      voiceId: seg.voice.id,
      text: seg.text,
      contentType: 'audio/wav',
      bytes: new Uint8Array([index + 1, 2, 3]).buffer,
      createdAt: 10,
      synthetic: true,
      disclosure: 'AI 合成语音 · 预置音色（非真人录音）',
    });
  };
  await seed(0);
  await seed(1);
  await seed(3);
  const decode = async () => ({ analysis: { ...FAKE_ANALYSIS } });
  const calls = [];
  const queue = new A.LectureAudioQueue(lecture, {
    cache,
    decode,
    synthesize: async (text, voice) => {
      calls.push(`${voice.id}:${text}`);
      if (calls.length === 1) throw new A.AudioRequestError('timeout', '弱网合成超时');
      return { bytes: new Uint8Array([9, 9, 9]).buffer, contentType: 'audio/wav' };
    },
    now: () => 1000,
  });
  const restored = await queue.restoreFromCache();
  assert.equal(restored.restored, 3);
  assert.equal(restored.missing, 1);
  assert.equal(calls.length, 0, '仅缓存恢复不得触发合成请求');
  await queue.start();
  assert.equal(queue.getState().phase, 'error');
  assert.equal(queue.getState().error?.code, 'timeout');
  assert.equal(calls.length, 1, '只应为缺失的第 3 片发起一次请求');
  assert.equal(queue.getState().segments[2].status, 'error');
  assert.equal(queue.getState().segments[0].status, 'ready');

  const storage = memoryStorage();
  const saved = P.savePlaybackProgress(storage, {
    lectureId: lecture.id,
    segmentIndex: 2,
    localTimeSec: 0.9,
    lineIndex: 1,
    wasPlaying: true,
    reason: 'weak_network',
    savedAt: 1200,
  });
  const offlineResume = P.resolvePlaybackResume(saved, queue.getState().segments, { online: false });
  assert.equal(offlineResume.ok, true);
  assert.equal(offlineResume.mode, 'next_cached');
  assert.equal(offlineResume.segmentIndex, 3, '跳过未缓存的第 3 片，续播已缓存的第 4 片');
  assert.equal(offlineResume.localTimeSec, 0);

  // 重开新队列：先只读缓存，不联网；随后联网补缺时并发两次启动也只合成一次
  const onlineCalls = [];
  const queue2 = new A.LectureAudioQueue(lecture, {
    cache,
    decode,
    synthesize: async (text, voice) => {
      onlineCalls.push(`${voice.id}:${text}`);
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { bytes: new Uint8Array([7, 7, 7]).buffer, contentType: 'audio/wav' };
    },
    now: () => 2000,
  });
  const restored2 = await queue2.restoreFromCache();
  assert.equal(restored2.restored, 3);
  assert.equal(onlineCalls.length, 0);
  const p1 = queue2.start();
  const p2 = queue2.start();
  await Promise.all([p1, p2]);
  assert.equal(onlineCalls.length, 1, '缓存命中的分片不得重复请求，并发启动只能有一次在途合成');
  assert.equal(queue2.getState().phase, 'complete');
  assert.equal(queue2.getState().segments.filter((s) => s.status === 'ready').length, 4);
  const exactAfter = P.resolvePlaybackResume(
    { ...saved, segmentIndex: 2, localTimeSec: 1.1 },
    queue2.getState().segments,
    { online: false },
  );
  assert.equal(exactAfter.ok, true);
  assert.equal(exactAfter.mode, 'exact_cached');
  assert.equal(exactAfter.segmentIndex, 2);
  assert.equal(exactAfter.localTimeSec, 1.1);

  // 超时是弱网失败（timeout），不是用户取消（aborted）；外部已取消仍为 aborted
  const hangingFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
  const raced = await Promise.race([
    A.requestSegmentAudio('弱网超时测试句', A.AUDIO_VOICE_PRESETS[0], {
      fetchImpl: hangingFetch,
      timeoutMs: 25,
    }).then(
      () => ({ ok: true }),
      (error) => ({ ok: false, code: error?.code }),
    ),
    new Promise((resolve) => setTimeout(() => resolve({ ok: false, code: 'race_timeout' }), 400)),
  ]);
  assert.equal(raced.ok, false);
  assert.equal(raced.code, 'timeout', '弱网超时应返回 timeout 而不是挂起或误报取消');
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () =>
      A.requestSegmentAudio('已取消请求', A.AUDIO_VOICE_PRESETS[0], {
        fetchImpl: hangingFetch,
        signal: aborted.signal,
        timeoutMs: 50,
      }),
    (error) => error?.code === 'aborted',
  );
});

test('R7-5 窄屏与弱网接线守卫：R7-5 样式区块、视口变量、44px 热区与播放器打断监听', () => {
  const css = read('src/styles/app.css');
  const marker = '/* ============ R7-5 手机与弱网 ============ */';
  const start = css.indexOf(marker);
  assert.ok(start >= 0, '样式末尾应有 R7-5 区块标记');
  const block = css.slice(start);
  assert.ok(block.length > 600, 'R7-5 样式区块不能为空');
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, 'R7-5 不得出现令牌外硬编码颜色');
  assert.doesNotMatch(block, /font-size:\s*(?:[0-9]|1[01])(?:\.[0-9]+)?px/, 'R7-5 文字不得小于 12px');
  assert.doesNotMatch(block, /border-radius:\s*\d+px/, 'R7-5 圆角只能使用圆角令牌');
  assert.match(block, /\.app\s*\{[^}]*height:\s*var\(--vvh,\s*100dvh\)/);
  assert.match(block, /\.drawer-layer\s*\{[^}]*top:\s*var\(--vvtop,\s*0px\)[^}]*height:\s*var\(--vvh,\s*100dvh\)/s);
  assert.match(block, /\.quiz-curtain\s*\{[^}]*height:\s*var\(--vvh,\s*100dvh\)/s);
  assert.match(block, /\.flashcard-overlay\s*\{[^}]*height:\s*var\(--vvh,\s*100dvh\)/s);
  assert.match(block, /@media\s*\(max-width:\s*430px\)/);
  assert.match(block, /@media\s*\(max-width:\s*869px\)\s*and\s*\(max-height:\s*430px\)/);
  // 360–430 竖屏与 844×390 横屏主触点至少 44×44px
  for (const selector of [
    '.btn',
    '.btn-sm',
    '.icon-btn',
    '.top-btn',
    '.qa-mode-btn',
    '.qa-send',
    '.qa-suggestion',
    '.reader-font-btn',
    '.reader-search-btn',
    '.reader-search-toggle',
    '.reader-search-input',
    '.card-rate',
    '.review-actions .btn',
    '.cards-actions .btn',
    '.flashcard-overlay-head-actions .btn',
    '.lecture-audio-controls .btn',
  ]) {
    assert.ok(
      block.includes(selector),
      `R7-5 触控规则应覆盖 ${selector}`,
    );
  }
  assert.match(block, /\.cite::after\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px;/s);
  assert.match(block, /min-height:\s*44px/);
  assert.match(block, /min-width:\s*44px/);
  // 服务状态在“更多”中，横屏仍要收起搜索按钮的文字。
  const top = read('src/components/TopBar.tsx');
  assert.ok(!top.includes('status-btn-text') && top.includes('data-service="true"'));
  assert.match(
    block,
    /@media\s*\(max-width:\s*869px\)\s*and\s*\(max-height:\s*430px\)\s*\{[\s\S]*?\.top-btn-text[\s\S]*?display:\s*none/s,
  );

  // 视口与键盘避让接线
  const app = read('src/App.tsx');
  assert.ok(app.includes('visualViewport'), 'App 应监听 visualViewport 变化');
  assert.ok(app.includes('resolveViewportFrame'), 'App 应使用受测视口解算函数');
  assert.ok(app.includes('formatViewportCssVars'), 'App 应写入 --vvh/--vvtop/--kb-inset 变量');
  assert.match(app, /addEventListener\(['"]focusin['"]/, '输入框聚焦时应滚动到可视区');
  assert.ok(app.includes('scrollIntoView'), '键盘弹起后应把输入滚入可视区');

  // 角标预览使用可见视口与最大高度夹取
  const cite = read('src/components/CitationChip.tsx');
  assert.ok(cite.includes('computePopoverBounds'), '角标预览应使用视口夹取函数');
  assert.ok(cite.includes('maxHeight'), '角标预览应限制最大高度并可滚动');
  assert.ok(cite.includes('visualViewport'), '角标预览应读取 visualViewport');

  // 问答输入在手机键盘上显示“发送”动作
  const qa = read('src/components/tabs/QaTab.tsx');
  assert.ok(qa.includes('enterKeyHint="send"'), '手机键盘回车应显示发送动作');

  // 播放器：进度保存、锁屏/来电式打断/弱网恢复、缓存优先与标记
  const player = read('src/components/LectureAudioPlayer.tsx');
  for (const token of [
    'visibilitychange',
    'pagehide',
    'pageshow',
    'freeze',
    'online',
    'offline',
    'savePlaybackProgress',
    'loadPlaybackProgress',
    'resolvePlaybackResume',
    'clearPlaybackProgress',
    'data-playback-resumed',
    'data-playback-interrupted',
    'data-playback-position',
    '已恢复上次进度',
    '本机缓存',
  ]) {
    assert.ok(player.includes(token), `固定播放器缺少 R7-5 恢复接线：${token}`);
  }
  const progressLib = read('src/lib/playbackResume.ts');
  assert.ok(progressLib.includes('call_interrupt'));
  assert.ok(progressLib.includes('weak_network'));
  assert.ok(!/https?:\/\//.test(progressLib), '播放恢复模块不得写外部地址');
});
