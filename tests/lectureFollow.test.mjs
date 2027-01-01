import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeIsolatedToneWav, makeCorruptWavBytes, ISOLATED_TONE_LICENSE } from './helpers/testTone.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

let followLibPromise;
let audioLibPromise;
let trackLibPromise;
let cacheLibPromise;
async function followLib() {
  followLibPromise ??= import('../src/lib/lectureFollow.ts');
  return followLibPromise;
}
async function audioLib() {
  audioLibPromise ??= import('../src/lib/lectureAudio.ts');
  return audioLibPromise;
}
async function trackLib() {
  trackLibPromise ??= import('../src/lib/audioTrack.ts');
  return trackLibPromise;
}
async function cacheLib() {
  cacheLibPromise ??= import('../src/lib/audioCache.ts');
  return cacheLibPromise;
}

function makeLecture(lineCount = 3) {
  const base = [
    {
      id: 'line-1',
      speaker: '甲',
      text: '第一句甲拆条件：良率 = 良品数 ÷ 投入总数 × 100%。',
      readText: '第一句甲拆条件：良率等于良品数除以投入总数乘以百分之一百。',
      segmentKind: 'deep',
      segmentLabel: '深讲',
      emphasis: ['良率'],
    },
    {
      id: 'line-2',
      speaker: '乙',
      text: '第二句乙追问：分母为 0 时写成什么？',
      readText: '第二句乙追问：分母为零时写成什么？',
      segmentKind: 'rebut',
      segmentLabel: '反驳',
      emphasis: [],
    },
    {
      id: 'line-3',
      speaker: '甲',
      text: '第三句甲回答：写成条件未定义，不能硬写成 0%。',
      readText: '第三句甲回答：写成条件未定义，不能硬写成百分之零。',
      segmentKind: 'rebut',
      segmentLabel: '反驳',
      emphasis: [],
    },
  ];
  const lines = [];
  for (let i = 0; i < lineCount; i += 1) {
    const src = base[i % base.length];
    lines.push({
      ...src,
      id: `line-${i + 1}`,
      text: `第${i + 1}句：${src.text}`,
      readText: `第${i + 1}句：${src.readText}`,
    });
  }
  return {
    id: 'lecture-r6-3',
    title: '双人听讲 · 热压工艺记录',
    createdAt: 1700000000000,
    provenance: 'local_compose',
    docTitles: ['热压工艺记录'],
    engine: 'rule_script',
    terms: ['良率'],
    termReadings: {},
    settings: { targetDurationSec: 180, rate: 1, emphasis: true, serviceConnected: false },
    estimatedDurationSec: 12,
    honestLabel: '规则串讲（原文摘录编排，非 AI）· 本地合成语音',
    lines,
  };
}

async function analyzeTone(options) {
  const T = await trackLib();
  const bytes = makeIsolatedToneWav(options);
  const decoded = await T.decodeAudioBytes(bytes, 'audio/wav');
  return { bytes, decoded };
}

function segmentFromDecoded(base, index, bytes, decoded) {
  return {
    ...base,
    status: 'ready',
    bytes,
    contentType: 'audio/wav',
    fromCache: false,
    analysis: decoded.analysis,
  };
}

function makeCachedRecord(segment, bytes) {
  return {
    key: segment.cacheKey,
    voiceId: segment.voice.id,
    text: segment.text,
    contentType: 'audio/wav',
    bytes,
    createdAt: 1000,
    synthetic: true,
    disclosure: segment.disclosure,
  };
}

test('R6-3 改前复现：现有工程缺少逐句同步时间轴、翻稿跟随状态、标签保活与重开/断网仅缓存重播', async () => {
  assert.ok(exists('src/lib/lectureFollow.ts'), '应新增逐句跟读同步模块');
  const player = read('src/components/LectureAudioPlayer.tsx');
  const lectTab = read('src/components/tabs/LectureTab.tsx');
  const center = read('src/components/CenterWorkbench.tsx');
  const audioSrc = read('src/lib/lectureAudio.ts');
  assert.ok(player.includes('lectureFollow'), '播放器应接入逐句同步模块');
  assert.ok(lectTab.includes('onReturnToCurrentLine'), '逐句稿应把回当前句入口接入固定播放器控制区');
  assert.ok(player.includes('回当前句'), '固定播放器控制区应提供回当前句按钮');
  assert.ok(lectTab.includes('回原句'), '当前句高亮应可回原句');
  assert.ok(center.includes('tab-keepalive'), '切标签时讲稿标签应保活保持声音');
  assert.ok(audioSrc.includes('restoreFromCache'), '应有重开仅读本机缓存的恢复能力');
  assert.ok(audioSrc.includes('cacheOnly'), '应有断网仅重播缓存分片的缓存模式');
});

test('R6-3 隔离测试音停点：真实解码分片时长、点句跳秒、全局真实时间定位与停点精确一致', async () => {
  const F = await followLib();
  const A = await audioLib();
  const T = await trackLib();
  assert.ok(ISOLATED_TONE_LICENSE.includes('原创') && ISOLATED_TONE_LICENSE.includes('无第三方'));
  // 许可证明确的隔离测试音：开场 0.2s 330Hz；正文 0.5s 440Hz / 0.25s 660Hz / 0.75s 880Hz
  const toneDefs = [
    { durationSec: 0.2, frequency: 330, amplitude: 0.3 },
    { durationSec: 0.5, frequency: 440, amplitude: 0.35 },
    { durationSec: 0.25, frequency: 660, amplitude: 0.5 },
    { durationSec: 0.75, frequency: 880, amplitude: 0.25 },
  ];
  const tones = [];
  for (const def of toneDefs) {
    tones.push(await analyzeTone(def));
  }
  assert.equal(tones[0].decoded.analysis.frameCount, 1600);
  assert.equal(tones[1].decoded.analysis.frameCount, 4000);
  assert.equal(tones[2].decoded.analysis.frameCount, 2000);
  assert.equal(tones[3].decoded.analysis.frameCount, 6000);
  assert.ok(tones[1].decoded.analysis.peakAbs > 0.3 && tones[1].decoded.analysis.peakAbs < 0.4);
  assert.ok(tones[2].decoded.analysis.peakAbs > tones[1].decoded.analysis.peakAbs);

  const lecture = makeLecture(3);
  const baseSegments = A.buildAudioSegments(lecture);
  assert.equal(baseSegments.length, 4);
  assert.equal(baseSegments[0].kind, 'opening');
  const segments = baseSegments.map((seg, i) =>
    segmentFromDecoded(seg, i, tones[i].bytes, tones[i].decoded),
  );

  const timeline = F.buildLectureAudioTimeline(segments);
  assert.equal(timeline.lines.length, 3);
  assert.equal(timeline.segments.length, 4);
  assert.ok(Math.abs(timeline.totalDurationSec - 1.7) < 1e-9);
  assert.equal(timeline.readyCount, 4);
  assert.equal(timeline.analyzedAll, true);
  assert.equal(timeline.segments[0].kind, 'opening');
  assert.ok(Math.abs(timeline.lines[0].startSec - 0.2) < 1e-9);
  assert.ok(Math.abs(timeline.lines[0].endSec - 0.7) < 1e-9);
  assert.ok(Math.abs(timeline.lines[1].startSec - 0.7) < 1e-9);
  assert.ok(Math.abs(timeline.lines[1].endSec - 0.95) < 1e-9);
  assert.ok(Math.abs(timeline.lines[2].startSec - 0.95) < 1e-9);
  assert.ok(Math.abs(timeline.lines[2].endSec - 1.7) < 1e-9);

  // 点句跳秒：点第一句跳过开场跳第 2 片，点第二句跳第 3 片，点第三句跳第 4 片
  const jump0 = F.resolveLineJumpTarget(timeline, 0);
  assert.equal(jump0.lineIndex, 0);
  assert.equal(jump0.segmentIndex, 1);
  const jump1 = F.resolveLineJumpTarget(timeline, 1);
  assert.equal(jump1.lineIndex, 1);
  assert.equal(jump1.segmentIndex, 2);
  assert.equal(jump1.localTimeSec, 0);
  assert.equal(jump1.ready, true);
  assert.equal(F.resolveLineJumpTarget(timeline, 2).segmentIndex, 3);
  assert.equal(F.resolveLineJumpTarget(timeline, 99), null);

  // 停点：第三片内 0.125s（全局 0.825s）暂停，定位回逐句/分片/局部时间必须一致
  const stop = F.resolveStopPoint(timeline, 2, 0.125);
  assert.equal(stop.lineIndex, 1);
  assert.equal(stop.segmentIndex, 2);
  assert.ok(Math.abs(stop.localTimeSec - 0.125) < 1e-9);
  assert.ok(Math.abs(stop.globalTimeSec - 0.825) < 1e-9);
  assert.equal(stop.atEnd, false);
  const located = F.locateTimelineAtGlobalTime(timeline, stop.globalTimeSec);
  assert.equal(located.lineIndex, 1);
  assert.equal(located.segmentIndex, 2);
  assert.ok(Math.abs(located.localTimeSec - 0.125) < 1e-9);
  assert.ok(Math.abs(F.globalTimeAtSegmentTime(timeline, 2, 0.125) - 0.825) < 1e-9);
  // 边界：0.7s 应归第二句开头，1.7s 归末尾
  const boundary = F.locateTimelineAtGlobalTime(timeline, 0.7);
  assert.equal(boundary.lineIndex, 1);
  assert.equal(boundary.segmentIndex, 2);
  assert.equal(boundary.localTimeSec, 0);
  const end = F.locateTimelineAtGlobalTime(timeline, 9);
  assert.equal(end.lineIndex, 2);
  assert.equal(end.segmentIndex, 3);
  assert.equal(end.atEnd, true);
  assert.ok(Math.abs(end.localTimeSec - 0.75) < 1e-9);
  // 越界停点被夹紧；开场段不属于任何原文行
  assert.equal(F.resolveStopPoint(timeline, 0, -3).localTimeSec, 0);
  assert.equal(F.resolveStopPoint(timeline, 0, -3).lineIndex, -1);
  assert.equal(F.resolveStopPoint(timeline, 3, 99).localTimeSec, 0.75);

  // 用真实合并音轨核对 0.825s 停点对应第 6600 个采样，确实落在第三段 660Hz 隔离测试音内
  const merged = T.mergeDecodedTracksToWav(
    tones.map((t) => t.decoded),
    { title: '循页隔离测试音', comment: ISOLATED_TONE_LICENSE, software: '循页' },
  );
  const mergedDecoded = await T.decodeAudioBytes(merged.bytes, 'audio/wav');
  assert.ok(Math.abs(mergedDecoded.analysis.durationSec - 1.7) < 1e-9);
  const stopSample = Math.round(stop.globalTimeSec * 8000);
  assert.equal(stopSample, 6600);
  const localSample = Math.round(stop.localTimeSec * 8000);
  assert.ok(
    Math.abs(mergedDecoded.pcm.samples[stopSample] - tones[2].decoded.pcm.samples[localSample]) < 1e-4,
    '停点采样应与第三段隔离测试音对应采样一致',
  );

  // 负例：未分析/空时间轴不伪造时长与跳转
  const empty = F.buildLectureAudioTimeline([]);
  assert.equal(empty.segments.length, 0);
  assert.equal(empty.totalDurationSec, 0);
  assert.equal(F.locateTimelineAtGlobalTime(empty, 0.5), null);
  assert.equal(F.resolveLineJumpTarget(empty, 0), null);
  const unanalysed = F.buildLectureAudioTimeline([
    { ...baseSegments[1], status: 'idle', analysis: undefined },
  ]);
  assert.equal(unanalysed.totalDurationSec, 0);
  assert.equal(unanalysed.segments[0].analyzed, false);
  assert.equal(unanalysed.lines[0].ready, false);
  assert.equal(F.resolveLineJumpTarget(unanalysed, 0).ready, false);
});

test('R6-3 长句多片与跟随滚动：同一句多片共享行号，翻稿避让吸顶控制区，边界不误判', async () => {
  const F = await followLib();
  const timeline = F.buildLectureAudioTimeline([
    { lineIndex: 0, partIndex: 0, totalParts: 2, status: 'ready', analysis: { durationSec: 0.2 } },
    { lineIndex: 0, partIndex: 1, totalParts: 2, status: 'ready', analysis: { durationSec: 0.3 } },
    { lineIndex: 1, partIndex: 0, totalParts: 1, status: 'ready', analysis: { durationSec: 0.4 } },
  ]);
  assert.equal(timeline.lines.length, 2);
  assert.deepEqual(timeline.lines[0].segmentIndexes, [0, 1]);
  assert.ok(Math.abs(timeline.lines[0].startSec - 0) < 1e-9);
  assert.ok(Math.abs(timeline.lines[0].endSec - 0.5) < 1e-9);
  assert.ok(Math.abs(timeline.lines[1].startSec - 0.5) < 1e-9);
  assert.equal(F.resolveLineJumpTarget(timeline, 0).segmentIndex, 0);
  const mid = F.locateTimelineAtGlobalTime(timeline, 0.35);
  assert.equal(mid.lineIndex, 0);
  assert.equal(mid.segmentIndex, 1);
  assert.ok(Math.abs(mid.localTimeSec - 0.15) < 1e-9);

  const base = {
    scrollTop: 400,
    containerTop: 100,
    containerBottom: 700,
    stickyHeight: 220,
    safeBottom: 96,
  };
  const visibleTop = 100 + 220 + 8;
  const visibleBottom = 700 - 96;
  // 行位于可视区中部：不滚动
  assert.equal(
    F.computeFollowScrollTop({ ...base, lineTop: visibleTop + 20, lineBottom: visibleTop + 60 }),
    null,
  );
  // 行被吸顶控制区遮住：应向上回滚，使行落在控制区下方
  const underSticky = F.computeFollowScrollTop({
    ...base,
    lineTop: 130,
    lineBottom: 170,
  });
  assert.ok(underSticky < base.scrollTop);
  assert.equal(underSticky, base.scrollTop + (130 - visibleTop));
  // 行在底部安全区之下：应滚动使行底对齐安全区底部
  const below = F.computeFollowScrollTop({
    ...base,
    lineTop: visibleBottom + 10,
    lineBottom: visibleBottom + 60,
  });
  assert.ok(below > base.scrollTop);
  // 顶部滚动不超过 0
  const topClamp = F.computeFollowScrollTop({
    scrollTop: 10,
    containerTop: 100,
    containerBottom: 700,
    stickyHeight: 220,
    safeBottom: 96,
    lineTop: 60,
    lineBottom: 100,
  });
  assert.equal(topClamp, 0);
});

test('R6-3 翻稿跟随状态正反例：滚动暂停自动跟随，保留暂停态并提供回当前句，恢复后重新跟随', async () => {
  const F = await followLib();
  let state = F.createFollowSyncState();
  assert.equal(F.shouldAutoFollow(state), false);
  assert.equal(F.shouldOfferReturnToCurrent(state), false);
  assert.deepEqual(F.pauseFollowForUserScroll(state), state, '没有当前句时滚动不应误暂停跟随');

  state = F.setFollowActiveLine(state, 0);
  assert.equal(state.activeLineIndex, 0);
  assert.equal(F.shouldAutoFollow(state), true);
  assert.equal(F.shouldOfferReturnToCurrent(state), false);

  state = F.pauseFollowForUserScroll(state);
  assert.equal(state.pausedByUser, true);
  assert.equal(F.shouldAutoFollow(state), false, '翻稿后应暂停自动跟随');
  assert.equal(F.shouldOfferReturnToCurrent(state), true, '应提供回当前句');

  state = F.setFollowActiveLine(state, 2);
  assert.equal(state.activeLineIndex, 2);
  assert.equal(state.pausedByUser, true, '暂停跟随期间当前句推进也不得自动拉回');
  assert.equal(F.shouldAutoFollow(state), false);
  assert.equal(F.shouldOfferReturnToCurrent(state), true);

  state = F.resumeFollowToCurrentLine(state);
  assert.equal(state.pausedByUser, false);
  assert.equal(state.activeLineIndex, 2);
  assert.equal(F.shouldAutoFollow(state), true, '回当前句后恢复自动跟随');
  assert.equal(F.shouldOfferReturnToCurrent(state), false);

  state = F.setFollowActiveLine(state, null);
  assert.equal(F.shouldAutoFollow(state), false);
});

test('R6-3 重开与断网仅重播缓存：只读缓存不触网，缺失分片明确标离线未缓存，坏缓存清理', async () => {
  const A = await audioLib();
  const C = await cacheLib();
  const T = await trackLib();
  const F = await followLib();
  const lecture = makeLecture(3);
  const baseSegments = A.buildAudioSegments(lecture);
  assert.equal(baseSegments.length, 4);
  assert.equal(baseSegments[0].kind, 'opening');
  const tone0 = await analyzeTone({ durationSec: 0.2 });
  const tone2 = await analyzeTone({ durationSec: 0.3 });
  const cache = C.createMemoryAudioCache();
  await cache.put(makeCachedRecord(baseSegments[0], tone0.bytes));
  await cache.put(makeCachedRecord(baseSegments[1], tone0.bytes));
  await cache.put(makeCachedRecord(baseSegments[3], tone2.bytes));

  let synthCalls = 0;
  const synth = async () => {
    synthCalls += 1;
    throw new Error('缓存模式不得触网');
  };
  const queue = new A.LectureAudioQueue(lecture, { cache, synthesize: synth });
  const first = await queue.restoreFromCache();
  assert.equal(first.restored, 3);
  assert.equal(first.missing, 1);
  assert.equal(first.invalid, 0);
  assert.equal(synthCalls, 0, '重开恢复不得调用语音合成');
  let state = queue.getState();
  assert.equal(state.segments[0].status, 'ready');
  assert.equal(state.segments[0].fromCache, true);
  assert.equal(state.segments[1].status, 'ready');
  assert.equal(state.segments[3].status, 'ready');
  assert.equal(state.segments[2].status, 'idle');
  assert.equal(state.segments[2].analysis, undefined);
  assert.ok(Math.abs(state.segments[0].analysis.durationSec - 0.2) < 1e-9);
  assert.equal(state.completedCount, 3);

  // 再次“重开”（新队列同缓存）同样只读缓存
  const reopened = new A.LectureAudioQueue(lecture, { cache, synthesize: synth });
  const second = await reopened.restoreFromCache();
  assert.equal(second.restored, 3);
  assert.equal(second.missing, 1);
  assert.equal(synthCalls, 0);
  assert.equal(reopened.getState().completedCount, 3);

  // 断网：cacheOnly 启动只认缓存，不调用 synthesize；缺失分片明确失败且无假时长/假波形
  await queue.start({ cacheOnly: true });
  assert.equal(synthCalls, 0, '断网仅缓存模式不得触网');
  state = queue.getState();
  assert.equal(state.segments[0].status, 'ready');
  assert.equal(state.segments[1].status, 'ready');
  assert.equal(state.segments[3].status, 'ready');
  assert.equal(state.segments[2].status, 'error');
  assert.equal(state.segments[2].errorCode, 'offline_cache_miss');
  assert.equal(state.segments[2].analysis, undefined);
  assert.equal(state.phase, 'error');
  assert.equal(state.error.segmentIndex, 2);
  assert.equal(state.error.code, 'offline_cache_miss');
  assert.match(state.error.message, /已缓存|缓存/);
  assert.equal(await queue.retry(2, { cacheOnly: true }), false, '离线重试未缓存分片仍不得触网');
  assert.equal(synthCalls, 0);

  // 时间轴只把已解码的真实缓存分片算入播放范围，缺失分片不伪造时长
  const timeline = F.buildLectureAudioTimeline(state.segments);
  assert.equal(timeline.readyCount, 3);
  assert.ok(Math.abs(timeline.totalDurationSec - 0.7) < 1e-9, '只累计已就绪真实分片 0.2+0.2+0.3');
  assert.equal(timeline.segments[2].analyzed, false);

  // 坏缓存：加载失败明确记录并清理，不抛出、不触网、不冒充可播
  const badCache = C.createMemoryAudioCache();
  const corrupt = makeCorruptWavBytes();
  await badCache.put(makeCachedRecord(baseSegments[0], corrupt));
  await badCache.put(makeCachedRecord(baseSegments[3], tone2.bytes));
  const badQueue = new A.LectureAudioQueue(lecture, { cache: badCache, synthesize: synth });
  const badResult = await badQueue.restoreFromCache();
  assert.equal(badResult.restored, 1);
  assert.equal(badResult.invalid, 1);
  assert.equal(badResult.missing, 3);
  assert.equal(synthCalls, 0);
  const badState = badQueue.getState();
  assert.equal(badState.segments[0].status, 'idle');
  assert.equal(badState.segments[0].analysis, undefined);
  assert.equal(badState.segments[3].status, 'ready');
  assert.equal(await badCache.get(baseSegments[0].cacheKey), undefined, '坏缓存记录应被删除');

  // 在线恢复后，正常 start 可补全缺失分片（仅用户联网补全时触网）
  const goodTone = tone0.bytes;
  let onlineSynthCalls = 0;
  const onlineQueue = new A.LectureAudioQueue(lecture, {
    cache: C.createMemoryAudioCache(),
    synthesize: async () => {
      onlineSynthCalls += 1;
      return { bytes: goodTone, contentType: 'audio/wav' };
    },
    decode: (bytes, type) => T.decodeAudioBytes(bytes, type),
  });
  await onlineQueue.start();
  assert.equal(onlineSynthCalls, 4);
  assert.equal(onlineQueue.getState().phase, 'complete');
});

test('R6-3 加载失败与迟到回调：过期回调整体忽略，取消中的缓存解码迟到不翻转状态', async () => {
  const F = await followLib();
  const A = await audioLib();
  const T = await trackLib();
  const guard = new F.FollowCallbackGuard();
  const first = guard.begin();
  assert.equal(guard.isCurrent(first), true);
  const jumped = guard.begin();
  assert.equal(guard.isCurrent(first), false, '点句跳转后旧播放回调应过期');
  assert.equal(guard.isCurrent(jumped), true);
  guard.invalidate();
  assert.equal(guard.isCurrent(jumped), false, '取消或闭卷强停后所有旧回调应过期');
  const after = guard.begin();
  assert.equal(guard.isCurrent(after), true);
  assert.equal(guard.isCurrent(123456), false);

  const lecture = makeLecture(1);
  const baseSegments = A.buildAudioSegments(lecture);
  const tone = await analyzeTone({ durationSec: 0.2 });
  const record = makeCachedRecord(baseSegments[0], tone.bytes);
  let releaseGet;
  const gate = new Promise((resolve) => {
    releaseGet = resolve;
  });
  let synthCalls = 0;
  const lateCache = {
    async get() {
      await gate;
      return record;
    },
    async put() {},
    async delete() {},
    async clear() {},
    close() {},
  };
  const queue = new A.LectureAudioQueue(lecture, {
    cache: lateCache,
    synthesize: async () => {
      synthCalls += 1;
      return { bytes: tone.bytes, contentType: 'audio/wav' };
    },
    decode: (bytes, type) => T.decodeAudioBytes(bytes, type),
  });
  const restoring = queue.restoreFromCache();
  queue.cancel();
  releaseGet();
  await restoring;
  const state = queue.getState();
  assert.equal(state.phase, 'canceled', '取消后迟到的缓存读取不得把状态翻回完成或就绪');
  assert.equal(state.segments[0].status, 'canceled');
  assert.equal(state.segments[0].analysis, undefined);
  assert.equal(synthCalls, 0);
});

test('R6-3 源码守卫：播放器与逐句稿同步、切标签保活、闭卷强停、重开断网缓存、控制区吸顶且不启用麦克风', () => {
  const lectTab = read('src/components/tabs/LectureTab.tsx');
  const player = read('src/components/LectureAudioPlayer.tsx');
  const center = read('src/components/CenterWorkbench.tsx');
  const audioSrc = read('src/lib/lectureAudio.ts');
  const followSrc = read('src/lib/lectureFollow.ts');
  const css = read('src/styles/app.css');
  const pkg = read('package.json');

  // R6-1 / R6-2 既有守卫保留
  assert.ok(lectTab.includes('new SpeechSynthesisUtterance('));
  assert.ok(lectTab.includes('if (isQuizIsolationActive())'));
  assert.ok(lectTab.includes('window.addEventListener(QUIZ_ISOLATION_EVENT, onIsolation)'));
  assert.ok(lectTab.includes('effectiveLineReadText'));
  assert.ok(lectTab.includes('LectureAudioPlayer'));
  assert.ok(lectTab.includes('开场合成语音说明') || lectTab.includes('合成语音说明'));
  assert.ok(lectTab.includes('非真人录音'));
  const linesBlockIndex = lectTab.indexOf('lecture-lines');
  const playerIndex = lectTab.indexOf('<LectureAudioPlayer');
  assert.ok(linesBlockIndex > 0 && playerIndex > 0 && playerIndex < linesBlockIndex);

  // 逐句同步：点句跳秒、当前句高亮可回原句、翻稿暂停自动跟随并可回当前句
  assert.ok(lectTab.includes('jumpRequest'));
  assert.ok(lectTab.includes('onSyncStateChange'));
  assert.ok(lectTab.includes('followPaused'));
  assert.ok(lectTab.includes('onReturnToCurrentLine'));
  assert.ok(lectTab.includes('回原句'));
  assert.ok(lectTab.includes('openLineSource'));
  assert.ok(lectTab.includes('onWheel'));
  assert.ok(lectTab.includes('scrollToLine'));
  assert.ok(lectTab.includes('is-current'));
  assert.ok(lectTab.includes('playingLine'));
  assert.ok(player.includes('resolveLineJumpTarget'));
  assert.ok(player.includes('FollowCallbackGuard'));
  assert.ok(player.includes('回当前句'));
  assert.ok(player.includes('回原句'));
  assert.ok(player.includes('自动跟随已暂停'));
  assert.ok(player.includes('restoreFromCache'));
  assert.ok(player.includes('cacheOnly'));
  assert.ok(player.includes('OFFLINE_CACHE_MISS_CODE'));
  assert.ok(player.includes('onOpenOriginalLine'));
  assert.ok(player.includes('syncRequest') || player.includes('jumpRequest'));

  // 切标签保持声音：讲稿标签常驻 DOM 隐藏保活，仅按 activeTab 显隐
  assert.ok(center.includes('tab-keepalive'));
  assert.ok(center.includes("kind === 'lecture'"));
  assert.ok(center.includes('hidden={lectureTab.id !== ws.activeTabId}'));
  assert.ok(css.includes('.tab-keepalive'));
  assert.match(css, /\.tab-keepalive\[hidden\]\s*\{[^}]*display:\s*none/s);

  // 控制区不滚走：播放器吸顶，跟随返回入口留在播放器控制区
  assert.match(css, /\.lecture-audio-player\s*\{[^}]*position:\s*sticky/s);
  assert.ok(css.includes('.lecture-follow-status'));
  assert.ok(player.includes('lecture-follow-status'));

  // 闭卷强停：隔离事件中暂停媒体、取消队列、作废旧回调且不自动恢复播放
  assert.ok(player.includes('QUIZ_ISOLATION_EVENT'));
  assert.ok(player.includes('isQuizIsolationActive()'));
  assert.ok(player.includes('audioRef.current?.pause()'));
  assert.ok(player.includes('queueRef.current?.cancel()'));
  assert.ok(player.includes('guard.invalidate()') || player.includes('callbackGuardRef.current.invalidate()'));

  // 重开/断网仅缓存、加载失败与迟到回调
  assert.ok(audioSrc.includes('restoreFromCache'));
  assert.ok(audioSrc.includes('cacheOnly'));
  assert.ok(audioSrc.includes('offline_cache_miss'));
  assert.ok(followSrc.includes('resolveStopPoint'));
  assert.ok(followSrc.includes('locateTimelineAtGlobalTime'));
  assert.ok(followSrc.includes('computeFollowScrollTop'));
  assert.ok(followSrc.includes('FollowCallbackGuard'));

  // 不启用系统麦克风
  for (const [name, src] of [
    ['LectureTab.tsx', lectTab],
    ['LectureAudioPlayer.tsx', player],
    ['lectureAudio.ts', audioSrc],
    ['lectureFollow.ts', followSrc],
  ]) {
    assert.equal(
      /getUserMedia|navigator\.mediaDevices|MediaRecorder|SpeechRecognition|webkitSpeechRecognition/.test(src),
      false,
      `${name} 不得启用系统麦克风或语音识别采集`,
    );
  }
  assert.ok(pkg.includes('tests/lectureFollow.test.mjs'), '新测试应纳入全测脚本');
});
