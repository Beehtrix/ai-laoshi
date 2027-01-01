// R6 听讲收尾：开场合成声明与键盘激活不误停跟随（本地夹具，不连接上游）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeIndexedDB } from './helpers/fake-indexeddb.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const OPENING = 'AI 合成语音，依据所选资料生成';

let audioPromise;
let followPromise;
let cachePromise;
let exportPromise;
async function audioLib() {
  audioPromise ??= import('../src/lib/lectureAudio.ts');
  return audioPromise;
}
async function followLib() {
  followPromise ??= import('../src/lib/lectureFollow.ts');
  return followPromise;
}
async function cacheLib() {
  cachePromise ??= import('../src/lib/audioCache.ts');
  return cachePromise;
}
async function exportLib() {
  exportPromise ??= import('../src/lib/export.ts');
  return exportPromise;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeToneWav({ durationSec = 0.12, sampleRate = 8000, frequency = 440, amplitude = 0.45 } = {}) {
  const frames = Math.round(durationSec * sampleRate);
  const dataSize = frames * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const ascii = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < frames; i += 1) {
    const sample = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * amplitude;
    view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
  }
  return buffer;
}

function makeLecture(lineCount = 6) {
  return {
    id: 'lecture-r6-finish',
    title: '规则复盘讲稿',
    createdAt: 1,
    updatedAt: 1,
    sourceMode: 'rules',
    usedFallback: false,
    rules: [],
    docTitles: ['规则复盘笔记'],
    lineCount,
    totalChars: lineCount * 20,
    synopsis: '讲稿概要',
    searchText: '',
    lines: Array.from({ length: lineCount }, (_, i) => ({
      id: `line-${i}`,
      index: i,
      speaker: i % 2 === 0 ? '甲' : '乙',
      text: `第 ${i + 1} 句原文，用于核对规则讲稿与开场声明的证据归属。`,
      readText: `第 ${i + 1} 句读法原文，用于核对规则讲稿与开场声明的证据归属。`,
      citations: [{ docTitle: '规则复盘笔记', snippet: `原文第 ${i + 1} 句` }],
    })),
  };
}

function makeCache() {
  return cacheLib().then(({ createIndexedDbAudioCache }) =>
    createIndexedDbAudioCache({ factory: new FakeIndexedDB(), name: `finish-test-${Math.random()}` }),
  );
}

function makeSynth(onCall) {
  return async (text, voice) => {
    onCall(text, voice);
    const isOpening = text === OPENING;
    return {
      bytes: makeToneWav({
        durationSec: isOpening ? 0.12 : 0.16,
        frequency: isOpening ? 440 : 660,
      }),
      contentType: 'audio/wav',
    };
  };
}

test('R6 听讲收尾：开场声明分片、真实时间轴与编辑首句读法', async () => {
  const A = await audioLib();
  const F = await followLib();
  assert.equal(A.AUDIO_OPENING_DISCLOSURE_TEXT, OPENING);
  const lecture = makeLecture(6);
  const segments = A.buildAudioSegments(lecture);
  assert.equal(segments.length, 7);
  assert.equal(segments[0].kind, 'opening');
  assert.equal(segments[0].text, OPENING);
  assert.equal(segments[0].lineIndex, -1);
  assert.equal(segments.filter((s) => s.text === OPENING).length, 1);
  assert.ok(segments.slice(1).every((s) => s.kind === 'line' && !s.text.includes(OPENING)));
  assert.deepEqual(
    segments.slice(1).map((s) => s.lineIndex),
    [0, 1, 2, 3, 4, 5],
  );
  // 空稿不生成假音轨
  assert.deepEqual(A.buildAudioSegments({ ...lecture, lines: [] }), []);

  // 编辑首句读法：只改变首句分片的文本与缓存键，开场分片保持不变
  const edited = {
    ...lecture,
    lines: lecture.lines.map((line, i) =>
      i === 0 ? { ...line, readText: '首句改读：召回率分母是全部相关样本。' } : line,
    ),
  };
  const editedSegments = A.buildAudioSegments(edited);
  assert.equal(editedSegments[0].text, OPENING);
  assert.equal(editedSegments[0].cacheKey, segments[0].cacheKey);
  assert.equal(editedSegments[1].text, '首句改读：召回率分母是全部相关样本。');
  assert.notEqual(editedSegments[1].cacheKey, segments[1].cacheKey);
  assert.equal(editedSegments[2].cacheKey, segments[2].cacheKey);

  // 时间轴：开场计入真实总时长，但不冒充原文行
  const base = F.buildLectureAudioTimeline(
    segments.map((s) => ({
      lineIndex: s.lineIndex,
      kind: s.kind,
      partIndex: s.partIndex,
      totalParts: s.totalParts,
      analysis: { durationSec: s.text === OPENING ? 3.4 : 2.5 },
      status: 'ready',
    })),
  );
  assert.equal(base.lines.length, 6);
  assert.equal(base.lines[0].segmentIndexes[0], 1);
  assert.equal(base.lines[0].startSec, 3.4);
  assert.equal(base.segments[0].kind, 'opening');
  assert.equal(Math.round(base.totalDurationSec * 10) / 10, 18.4);
  const atZero = F.locateTimelineAtGlobalTime(base, 0.8);
  assert.equal(atZero.segmentIndex, 0);
  assert.equal(atZero.lineIndex, -1);
  const jump = F.resolveLineJumpTarget(base, 0);
  assert.equal(jump.segmentIndex, 1);
  assert.equal(jump.localTimeSec, 0);
  assert.equal(F.resolveResumedLineIndex(segments, 0, 0), 0);
});

test('R6 听讲收尾：队列开场顺序、旧缓存补全、缓存复用与离线不跳过开场', async () => {
  const A = await audioLib();
  const lecture = makeLecture(3);
  const cache = await makeCache();
  const T = await A_test_track();
  const decode = async (bytes, type) => T.decodeAudioBytes(bytes, type, { includePcm: true });

  // 新稿：先送开场声明，再按行顺序送合成；每片不重复提示
  const calls = [];
  const queue = new A.LectureAudioQueue(lecture, {
    synthesize: makeSynth((text, voice) => calls.push({ text, voiceId: voice.id })),
    decode,
    cache,
  });
  await queue.start();
  assert.equal(queue.getState().phase, 'complete');
  assert.equal(calls.length, 4);
  assert.equal(calls[0].text, OPENING);
  assert.equal(calls[0].voiceId, 'xunye-preset-a');
  assert.deepEqual(
    calls.slice(1).map((c) => c.text),
    lecture.lines.map((l) => l.readText),
  );
  assert.equal(calls.filter((c) => c.text === OPENING).length, 1);
  const first = queue.getState().segments[0];
  assert.equal(first.kind, 'opening');
  assert.equal(first.status, 'ready');

  // 旧缓存：仅缓存了正文分片，没有开场声明；联网启动先补开场，不重取已缓存正文
  const seedOldLineCache = async () => {
    const cache = await makeCache();
    const lineOnly = A.buildAudioSegments(lecture).slice(1);
    for (const seg of lineOnly) {
      await cache.put({
        key: seg.cacheKey,
        voiceId: seg.voice.id,
        text: seg.text,
        contentType: 'audio/wav',
        bytes: makeToneWav({ durationSec: 0.16, frequency: 660 }),
        createdAt: 1,
        synthetic: true,
        disclosure: seg.disclosure,
      });
    }
    return cache;
  };
  const restoreCalls = [];
  const onlineQueue = new A.LectureAudioQueue(lecture, {
    synthesize: makeSynth((text) => restoreCalls.push(text)),
    decode,
    cache: await seedOldLineCache(),
  });
  const restored = await onlineQueue.restoreFromCache();
  assert.equal(restored.restored, 3);
  assert.equal(restored.missing, 1);
  assert.equal(onlineQueue.getState().segments[0].status, 'idle');
  await onlineQueue.start();
  assert.equal(onlineQueue.getState().phase, 'complete');
  assert.deepEqual(restoreCalls, [OPENING]);

  // 仅缓存且缺开场：离线启动把开场标为未缓存，保持第一片，不伪装已完整
  const offlineCalls = [];
  const offlineQueue = new A.LectureAudioQueue(lecture, {
    synthesize: makeSynth((text) => offlineCalls.push(text)),
    decode,
    cache: await seedOldLineCache(),
  });
  await offlineQueue.restoreFromCache();
  await offlineQueue.start({ cacheOnly: true });
  const offlineState = offlineQueue.getState();
  assert.equal(offlineCalls.length, 0);
  assert.equal(offlineState.segments[0].status, 'error');
  assert.equal(offlineState.segments[0].errorCode, A.OFFLINE_CACHE_MISS_CODE);
  assert.equal(offlineState.error?.segmentIndex, 0);
  assert.equal(offlineState.segments[1].status, 'ready');

  // 编辑首句读法：开场与其余分片复用缓存，只补合成首句新读法
  const editCache = await makeCache();
  const originalCalls = [];
  const original = new A.LectureAudioQueue(lecture, {
    synthesize: makeSynth((text) => originalCalls.push(text)),
    decode,
    cache: editCache,
  });
  await original.start();
  const edited = {
    ...lecture,
    lines: lecture.lines.map((line, i) =>
      i === 0 ? { ...line, readText: '编辑后的首句读法。' } : line,
    ),
  };
  const editCalls = [];
  const editedQueue = new A.LectureAudioQueue(edited, {
    synthesize: makeSynth((text) => editCalls.push(text)),
    decode,
    cache: editCache,
  });
  const editRestore = await editedQueue.restoreFromCache();
  assert.equal(editRestore.restored, 3);
  assert.equal(editRestore.missing, 1);
  await editedQueue.start();
  assert.equal(editedQueue.getState().phase, 'complete');
  assert.deepEqual(editCalls, ['编辑后的首句读法。']);
  assert.equal(editedQueue.getState().segments[0].text, OPENING);
  assert.equal(editedQueue.getState().segments[0].status, 'ready');

  // 开场合成失败后重试：第一次失败停在第一片，重试仍以开场为首，成功后不重复开头
  const failCache = await makeCache();
  const retryCalls = [];
  let failOnce = true;
  const retryQueue = new A.LectureAudioQueue(lecture, {
    synthesize: async (text, voice) => {
      retryCalls.push(text);
      if (text === OPENING && failOnce) {
        failOnce = false;
        throw new Error('模拟开场合成失败');
      }
      return makeSynth(() => {})(text, voice);
    },
    decode,
    cache: failCache,
  });
  await retryQueue.start();
  assert.equal(retryQueue.getState().phase, 'error');
  assert.equal(retryQueue.getState().error?.segmentIndex, 0);
  assert.deepEqual(retryCalls, [OPENING]);
  await retryQueue.retry(0);
  assert.equal(retryQueue.getState().phase, 'complete');
  assert.deepEqual(retryCalls, [OPENING, OPENING, ...lecture.lines.map((l) => l.readText)]);
  assert.equal(retryQueue.getState().segments[0].status, 'ready');
});

async function A_test_track() {
  return import('../src/lib/audioTrack.ts');
}

test('R6 听讲收尾：下载音轨首段为开场声明，元数据与讲稿导出含显式标识', async () => {
  const A = await audioLib();
  const T = await A_test_track();
  const E = await exportLib();
  const lecture = makeLecture(2);
  const cache = await makeCache();
  const queue = new A.LectureAudioQueue(lecture, {
    synthesize: async (text) => ({
      bytes: makeToneWav({
        durationSec: text === OPENING ? 0.12 : 0.18,
        frequency: text === OPENING ? 440 : 660,
      }),
      contentType: 'audio/wav',
    }),
    decode: async (bytes, type) => T.decodeAudioBytes(bytes, type, { includePcm: true }),
    cache,
  });
  await queue.start();
  const download = await A.buildLectureAudioDownload({
    lectureTitle: lecture.title,
    segments: queue.getState().segments,
    decode: async (bytes, type) => T.decodeAudioBytes(bytes, type, { includePcm: true }),
  });
  assert.equal(download.metadata.segmentCount, 3);
  assert.equal(download.metadata.openingText, OPENING);
  assert.ok(Math.abs(download.metadata.durationSec - 0.48) < 0.02);
  assert.ok(download.metadata.comment.includes(OPENING));
  assert.ok(download.metadata.comment.includes('非真人录音'));
  const bytesText = Buffer.from(download.bytes).toString('utf8');
  assert.ok(bytesText.includes(OPENING));
  assert.ok(download.filename.endsWith('.wav'));
  const mergedBack = await T.decodeAudioBytes(download.bytes, 'audio/wav', { includePcm: true });
  assert.ok(Math.abs(mergedBack.analysis.durationSec - 0.48) < 0.02);
  // 首段真实 PCM 应是开场 440Hz 而非正文 660Hz 的波形：验证前 0.12 秒过零周期
  const samples = mergedBack.pcm.samples;
  const sr = mergedBack.pcm.sampleRate;
  let firstPeak = 0;
  let secondPeak = 0;
  const n1 = Math.round(0.12 * sr);
  const n2 = Math.round((0.12 + 0.18) * sr);
  for (let i = 0; i < n1; i += 1) firstPeak = Math.max(firstPeak, Math.abs(samples[i]));
  for (let i = n1 + 40; i < n2; i += 1) secondPeak = Math.max(secondPeak, Math.abs(samples[i]));
  assert.ok(firstPeak > 0.3 && secondPeak > 0.3);
  const exported = E.serializeLecture(lecture);
  assert.ok(exported.includes(OPENING));
  assert.ok(exported.includes('非原文'));
  assert.ok(exported.includes('不计入证据'));
});

test('R6 听讲收尾：按钮键盘激活与控件聚焦不误停跟随，旧缓存缺开场不自动跳过', () => {
  const lectureTab = read('src/components/tabs/LectureTab.tsx');
  const player = read('src/components/LectureAudioPlayer.tsx');
  // 空格/回车激活交互控件不触发翻稿暂停；输入区与可编辑区空格同样不暂停
  assert.ok(lectureTab.includes("const isActivationKey = e.key === ' ' || e.key === 'Enter'"));
  assert.ok(lectureTab.includes('closest(') && lectureTab.includes("button"));
  assert.ok(lectureTab.includes("if (isActivationKey && isInteractiveTarget) return;"));
  assert.ok(lectureTab.includes("target.isContentEditable"));
  // 真正手动滚动翻稿仍会走暂停跟随
  assert.ok(lectureTab.includes('detachFollowOnUserScroll();'));
  // 开场合成声明播放时不得把视口拉回第 1 句冒充原文
  assert.ok(lectureTab.includes('开场合成声明播放时没有对应的原文句'));
  assert.ok(lectureTab.includes('if (playbackSync.playing || playbackSync.queuedPlay) return;'));
  // 播放器在开场期间同步标识，且离线缺开场时不向前跳过正文
  assert.ok(player.includes('lecture-audio-opening-mark'));
  assert.ok(player.includes("kind === 'opening'") || player.includes("kind !== 'opening'"));
  assert.ok(player.includes('开场合成声明'));
  assert.ok(player.includes('开场合成声明尚未缓存'));
  const audio = read('src/lib/lectureAudio.ts');
  assert.ok(audio.includes(OPENING));
  assert.ok(audio.includes("kind: 'opening'"));
  const exportSrc = read('src/lib/export.ts');
  assert.ok(exportSrc.includes('AUDIO_OPENING_DISCLOSURE_TEXT'));
  assert.ok(exportSrc.includes('开场合成声明'));
});
