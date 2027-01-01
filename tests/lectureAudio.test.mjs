// R6-2 分片语音与真实波形：改前复现 + 正反例测试（仅本地夹具与回环测试，不连接上游）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { FakeIndexedDB } from './helpers/fake-indexeddb.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

let audioLibPromise;
let trackLibPromise;
let cacheLibPromise;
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

const waitFor = async (predicate, timeout = 1500) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('等待条件超时');
};

// 本地隔离测试音：生成真实 PCM16 单声道 WAV（可带幅度渐变，便于核对峰值不是假条）
function makeToneWav({
  durationSec = 0.1,
  sampleRate = 8000,
  frequency = 440,
  amplitude = 0.5,
  ramp = false,
} = {}) {
  const frames = Math.round(durationSec * sampleRate);
  const dataSize = frames * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeAscii = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < frames; i += 1) {
    const gait = ramp ? i / Math.max(1, frames - 1) : 1;
    const sample = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * amplitude * gait;
    const pcm = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
    view.setInt16(44 + i * 2, pcm, true);
  }
  return buffer;
}

function containsBytes(bytes, text) {
  const needle = new TextEncoder().encode(text);
  const hay = new Uint8Array(bytes);
  outer: for (let i = 0; i <= hay.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (hay[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

function makeLecture() {
  return {
    id: 'lecture-r6-2',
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
    lines: [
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
    ],
  };
}

test('R6-2 改前复现：现有工程缺少分片语音、真实解码波形、本机缓存与独立固定播放器', () => {
  assert.ok(exists('src/lib/lectureAudio.ts'), '应新增分片语音编排与请求模块');
  assert.ok(exists('src/lib/audioCache.ts'), '应新增本机音频缓存');
  assert.ok(exists('src/lib/audioTrack.ts'), '应新增真实音轨解码与波形峰值模块');
  assert.ok(exists('src/components/LectureAudioPlayer.tsx'), '应有独立固定播放器组件');
  assert.ok(exists('src/components/AudioWaveform.tsx'), '应有真实波形组件');
  const lectTab = read('src/components/tabs/LectureTab.tsx');
  assert.ok(lectTab.includes('LectureAudioPlayer'), '讲稿页应接入固定播放器且与逐句稿分开');
});

test('R6-2 双预置音色与分片：甲/乙各用固定预置音色，长句按上限切片且标注合成', async () => {
  const audio = await audioLib();
  assert.equal(audio.AUDIO_VOICE_PRESETS.length, 2, '只应有两枚预置音色');
  const [presetA, presetB] = audio.AUDIO_VOICE_PRESETS;
  assert.notEqual(presetA.id, presetB.id);
  assert.equal(presetA.id, audio.voicePresetForSpeaker('甲').id);
  assert.equal(presetB.id, audio.voicePresetForSpeaker('乙').id);
  assert.throws(() => audio.voicePresetForSpeaker('丙'));
  for (const preset of audio.AUDIO_VOICE_PRESETS) {
    assert.equal(preset.synthetic, true);
    assert.match(preset.label, /预置音色/);
    assert.match(preset.disclosure, /合成/);
    assert.match(preset.disclosure, /非真人/);
  }
  assert.match(audio.AUDIO_SYNTHESIS_DISCLOSURE, /合成语音/);
  assert.match(audio.AUDIO_SYNTHESIS_DISCLOSURE, /非真人/);
  assert.match(audio.AUDIO_SUBTITLE_DISCLOSURE, /合成语音/);
  assert.deepEqual([...audio.AUDIO_PLAYBACK_SPEEDS], [0.8, 1, 1.25, 1.5]);

  const lecture = makeLecture();
  const segments = audio.buildAudioSegments(lecture);
  assert.equal(segments.length, 4);
  assert.equal(segments[0].kind, 'opening');
  assert.equal(segments[0].text, audio.AUDIO_OPENING_DISCLOSURE_TEXT);
  assert.equal(segments[0].lineIndex, -1);
  const lineSegments = segments.slice(1);
  assert.deepEqual(
    segments.map((s) => s.lineIndex),
    [-1, 0, 1, 2],
  );
  assert.deepEqual(
    lineSegments.map((s) => s.speaker),
    ['甲', '乙', '甲'],
  );
  assert.equal(lineSegments[0].voice.id, presetA.id);
  assert.equal(lineSegments[1].voice.id, presetB.id);
  assert.equal(lineSegments[2].voice.id, presetA.id);
  assert.equal(lineSegments[0].text, lecture.lines[0].readText, '合成应使用校对后的读法');
  assert.ok(!lineSegments[0].text.includes('÷'));
  for (const seg of segments) {
    assert.equal(seg.synthetic, true);
    assert.match(seg.disclosure, /合成语音/);
    assert.match(seg.disclosure, /非真人/);
    assert.ok(seg.cacheKey.length > 8);
    assert.equal(seg.status, 'idle');
  }
  assert.equal(new Set(segments.map((s) => s.cacheKey)).size, 4);

  // 长句分片且不丢字
  const longText = '这是一条用于检查分片的长句，包含条件、口径和易错点，'.repeat(60);
  const longLecture = {
    ...lecture,
    lines: [
      { id: 'long-1', speaker: '乙', text: longText, readText: longText, segmentKind: 'deep', segmentLabel: '深讲' },
    ],
  };
  const longAll = audio.buildAudioSegments(longLecture);
  assert.equal(longAll[0].kind, 'opening');
  const parts = longAll.slice(1);
  assert.ok(parts.length > 1, '超长句应拆分为多片');
  assert.ok(parts.every((s) => s.text.length <= audio.MAX_AUDIO_SEGMENT_CHARS));
  assert.equal(parts.map((s) => s.text).join(''), longText);
  assert.ok(parts.every((s) => s.lineIndex === 0));
  assert.deepEqual(
    parts.map((s) => s.partIndex),
    parts.map((_, i) => i),
  );
  assert.ok(parts.every((s) => s.totalParts === parts.length));
  assert.ok(parts.every((s) => s.voice.id === presetB.id));

  // 空讲稿/空行不产生假分片
  assert.deepEqual(audio.buildAudioSegments({ ...lecture, lines: [] }), []);
  assert.deepEqual(
    audio.buildAudioSegments({
      ...lecture,
      lines: [{ id: 'empty', speaker: '甲', text: '', readText: '', segmentKind: 'brief', segmentLabel: '简听' }],
    }),
    [],
  );
});

test('R6-2 本机缓存：IndexedDB 持久化、键确定、读写删清与坏记录拒绝', async () => {
  const audio = await audioLib();
  const cacheMod = await cacheLib();
  const factory = new FakeIndexedDB();
  const cache = cacheMod.createIndexedDbAudioCache({ factory, name: 'xunye-audio-test' });
  const keyA = cacheMod.audioCacheKey('xunye-preset-a', '同一句话');
  const keyA2 = cacheMod.audioCacheKey('xunye-preset-a', '同一句话');
  const keyB = cacheMod.audioCacheKey('xunye-preset-b', '同一句话');
  const keyC = cacheMod.audioCacheKey('xunye-preset-a', '另一句话');
  assert.equal(keyA, keyA2);
  assert.notEqual(keyA, keyB);
  assert.notEqual(keyA, keyC);

  const bytes = makeToneWav({ durationSec: 0.1 });
  const record = {
    key: keyA,
    voiceId: 'xunye-preset-a',
    text: '同一句话',
    contentType: 'audio/wav',
    bytes,
    createdAt: 123,
    synthetic: true,
    disclosure: audio.AUDIO_SYNTHESIS_DISCLOSURE,
  };
  await cache.put(record);
  const hit = await cache.get(keyA);
  assert.ok(hit);
  assert.equal(hit.key, keyA);
  assert.equal(hit.text, '同一句话');
  assert.equal(hit.contentType, 'audio/wav');
  assert.equal(hit.synthetic, true);
  assert.match(hit.disclosure, /合成语音/);
  assert.equal(hit.bytes.byteLength, bytes.byteLength);
  assert.deepEqual(new Uint8Array(hit.bytes), new Uint8Array(bytes));

  // 重新打开同一数据库仍可读到（跨刷新本机缓存）
  const reopened = cacheMod.createIndexedDbAudioCache({ factory, name: 'xunye-audio-test' });
  const hit2 = await reopened.get(keyA);
  assert.ok(hit2);
  assert.equal(hit2.text, '同一句话');
  await reopened.delete(keyA);
  assert.equal(await cache.get(keyA), undefined);
  await cache.put(record);
  await cache.clear();
  assert.equal(await cache.get(keyA), undefined);
  await cache.put({ ...record, synthetic: false });
  const invalid = await cache.get(keyA);
  assert.equal(invalid, undefined, '非合成/坏元数据缓存不应被复用');
  cache.close();
  reopened.close();

  const mem = cacheMod.createMemoryAudioCache();
  assert.equal(await mem.get(keyA), undefined);
  await mem.put(record);
  assert.equal((await mem.get(keyA))?.text, '同一句话');
  await mem.delete(keyA);
  assert.equal(await mem.get(keyA), undefined);
});

test('R6-2 真实波形正反例：仅对可解码音轨按采样峰值计算，真实时长定位，坏音轨明确失败', async () => {
  const T = await trackLib();
  assert.ok(T.AudioDecodeError);
  const ramp = makeToneWav({ durationSec: 0.5, sampleRate: 8000, frequency: 220, amplitude: 0.8, ramp: true });
  const decoded = await T.decodeAudioBytes(ramp, 'audio/wav');
  assert.equal(decoded.format, 'wav');
  assert.equal(decoded.analysis.sampleRate, 8000);
  assert.equal(decoded.analysis.channels, 1);
  assert.equal(decoded.analysis.frameCount, 4000);
  assert.ok(Math.abs(decoded.analysis.durationSec - 0.5) < 1e-6);
  assert.equal(decoded.analysis.peaks.length, T.AUDIO_WAVEFORM_BUCKETS);
  assert.ok(decoded.analysis.peakAbs > 0.65 && decoded.analysis.peakAbs <= 0.85);
  const firstQuarter = decoded.analysis.peaks.slice(0, 60);
  const lastQuarter = decoded.analysis.peaks.slice(-60);
  const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  assert.ok(avg(lastQuarter) > avg(firstQuarter) * 2, '渐变测试音的峰值应随时间真实变化');

  // 静音也是真实采样：全零峰值，不伪造跳动
  const silent = await T.decodeAudioBytes(
    makeToneWav({ durationSec: 0.2, amplitude: 0 }),
    'audio/wav',
  );
  assert.ok(silent.analysis.peaks.length > 0);
  assert.ok(silent.analysis.peaks.every((p) => p === 0));
  assert.equal(silent.analysis.peakAbs, 0);

  // 真实时间定位
  assert.equal(T.timeAtWaveformRatio(0.25, 2.4), 0.6);
  assert.equal(T.timeAtWaveformRatio(-1, 2.4), 0);
  assert.equal(T.timeAtWaveformRatio(2, 2.4), 2.4);
  assert.equal(T.ratioAtTime(1.2, 2.4), 0.5);
  assert.equal(T.ratioAtTime(99, 2.4), 1);
  assert.equal(T.ratioAtTime(1, 0), 0);
  assert.equal(T.formatAudioTime(0), '0:00');
  assert.equal(T.formatAudioTime(65.9), '1:05');
  assert.equal(T.formatAudioTime(600), '10:00');

  // 失败正反例：空数据、坏 WAV、无法解码格式都明确报错，不产生波形
  await assert.rejects(
    () => T.decodeAudioBytes(new ArrayBuffer(0), 'audio/wav'),
    (err) => err instanceof T.AudioDecodeError && err.code === 'empty_audio',
  );
  await assert.rejects(
    () => T.decodeAudioBytes(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer, 'audio/wav'),
    (err) => err instanceof T.AudioDecodeError && err.code === 'invalid_wav',
  );
  const truncated = ramp.slice(0, 30);
  await assert.rejects(
    () => T.decodeAudioBytes(truncated, 'audio/wav'),
    (err) => err instanceof T.AudioDecodeError && err.code === 'invalid_wav',
  );
  await assert.rejects(
    () => T.decodeAudioBytes(new Uint8Array([9, 9, 9, 9, 9, 9]).buffer, 'audio/mpeg'),
    (err) => err instanceof T.AudioDecodeError && err.code === 'decode_unavailable',
  );

  // 导出 WAV 与元数据注明合成
  const comment = 'AI 合成语音 · 预置音色 A/B · 非真人录音';
  const pcm = new Float32Array(4000);
  for (let i = 0; i < pcm.length; i += 1) pcm[i] = Math.sin((2 * Math.PI * 440 * i) / 8000) * 0.4;
  const wavOut = T.encodeWavMono(pcm, 8000, {
    title: '合成语音测试',
    comment,
    software: '循页',
  });
  assert.equal(containsBytes(wavOut, '合成语音'), true);
  assert.equal(containsBytes(wavOut, '非真人录音'), true);
  const back = await T.decodeAudioBytes(wavOut, 'audio/wav');
  assert.ok(Math.abs(back.analysis.durationSec - 0.5) < 1e-6);
  assert.ok(back.analysis.peakAbs > 0.3);

  const merged = T.mergeDecodedTracksToWav(
    [
      { ...decoded, pcm: { sampleRate: 8000, channels: 1, samples: pcm } },
      {
        analysis: silent.analysis,
        pcm: { sampleRate: 16000, channels: 1, samples: new Float32Array(1600) },
      },
    ],
    { title: '合并测试', comment, software: '循页' },
  );
  assert.equal(merged.sampleRate, 8000);
  assert.ok(Math.abs(merged.durationSec - 0.6) < 0.01);
  assert.equal(containsBytes(merged.bytes, '非真人录音'), true);
  const mergedBack = await T.decodeAudioBytes(merged.bytes, 'audio/wav');
  assert.ok(Math.abs(mergedBack.analysis.durationSec - merged.durationSec) < 0.01);
  assert.ok(mergedBack.analysis.peaks.some((p) => p > 0.1));
});

test('R6-2 分片流水线：首片先播、顺序合成、缓存复用、单片重试、取消与迟到忽略', async () => {
  const audio = await audioLib();
  const cacheMod = await cacheLib();
  const T = await trackLib();
  const lecture = makeLecture();

  // 1) 首片先播：第一片就绪时后续分片尚未就绪，同时流水线仍在继续
  const cache = cacheMod.createMemoryAudioCache();
  const synthCalls = [];
  let releaseSecond;
  const queue = new audio.LectureAudioQueue(lecture, {
    cache,
    now: () => 4242,
    synthesize: async (text, voice, signal) => {
      const callIndex = synthCalls.length;
      synthCalls.push({ text, voiceId: voice.id, signal });
      if (callIndex === 1) {
        await new Promise((resolve) => {
          releaseSecond = resolve;
        });
      }
      return { bytes: makeToneWav({ durationSec: 0.1, amplitude: 0.4 }), contentType: 'audio/wav' };
    },
  });
  const states = [];
  queue.subscribe((snapshot) => states.push(snapshot));
  const run = queue.start();
  await waitFor(() => queue.getState().segments[0]?.status === 'ready');
  let state = queue.getState();
  assert.equal(state.segments[0].kind, 'opening');
  assert.equal(state.segments[0].status, 'ready');
  assert.ok(state.segments[0].analysis && state.segments[0].analysis.durationSec > 0.05);
  assert.ok(state.segments[0].bytes && state.segments[0].bytes.byteLength > 44);
  assert.equal(state.firstReadyAt, 4242);
  assert.equal(state.completedCount, 1);
  assert.notEqual(state.segments[1].status, 'ready');
  assert.equal(state.segments[2].status, 'idle');
  assert.equal(state.phase, 'synthesizing');
  assert.equal(synthCalls[0].text, audio.AUDIO_OPENING_DISCLOSURE_TEXT);
  assert.equal(synthCalls[0].voiceId, audio.voicePresetForSpeaker('甲').id);
  assert.ok(synthCalls[0].signal && typeof synthCalls[0].signal.aborted === 'boolean');
  await waitFor(() => typeof releaseSecond === 'function');
  assert.equal(synthCalls.length, 2, '第二片在主线程播放第一片期间继续合成');
  assert.equal(synthCalls[1].text, lecture.lines[0].readText);
  releaseSecond();
  await run;
  state = queue.getState();
  assert.equal(state.phase, 'complete');
  assert.equal(state.completedCount, 4);
  assert.equal(state.segments[1].voice.id, audio.voicePresetForSpeaker('甲').id);
  assert.equal(state.segments[2].voice.id, audio.voicePresetForSpeaker('乙').id);
  assert.equal(state.segments[3].voice.id, audio.voicePresetForSpeaker('甲').id);
  assert.ok(state.segments.every((s) => s.status === 'ready' && s.fromCache === false));
  assert.ok(state.segments.every((s) => s.analysis && s.analysis.peaks.length > 0));

  // 2) 缓存复用：同一讲稿再次开始不再请求合成，仍能得到真实解码音轨
  let reuseCalls = 0;
  const cachedQueue = new audio.LectureAudioQueue(lecture, {
    cache,
    synthesize: async () => {
      reuseCalls += 1;
      throw new Error('缓存命中时不应再请求合成');
    },
  });
  await cachedQueue.start();
  const cachedState = cachedQueue.getState();
  assert.equal(cachedState.phase, 'complete');
  assert.equal(reuseCalls, 0);
  assert.ok(cachedState.segments.every((s) => s.status === 'ready' && s.fromCache === true));
  assert.ok(cachedState.segments.every((s) => s.analysis && s.analysis.peakAbs > 0.2));

  // 3) 坏缓存自动失效并重取
  const badCache = cacheMod.createMemoryAudioCache();
  const key0 = audio.buildAudioSegments(lecture)[0].cacheKey;
  await badCache.put({
    key: key0,
    voiceId: audio.voicePresetForSpeaker('甲').id,
    text: lecture.lines[0].readText,
    contentType: 'audio/wav',
    bytes: new Uint8Array([0, 1, 2, 3]).buffer,
    createdAt: 1,
    synthetic: true,
    disclosure: audio.AUDIO_SYNTHESIS_DISCLOSURE,
  });
  let refetchCalls = 0;
  const badQueue = new audio.LectureAudioQueue(lecture, {
    cache: badCache,
    synthesize: async () => {
      refetchCalls += 1;
      return { bytes: makeToneWav({ durationSec: 0.05 }), contentType: 'audio/wav' };
    },
  });
  await badQueue.start();
  const badState = badQueue.getState();
  assert.equal(refetchCalls, 4, '坏缓存片应重取，其余正常取一次');
  assert.ok(badState.segments.every((s) => s.status === 'ready' && s.fromCache === false));
  const repaired = await badCache.get(key0);
  assert.ok(repaired && repaired.bytes.byteLength > 44, '重取成功后应写回有效缓存');

  // 4) 单片失败与单片重试，不重播/不重取已就绪片
  const retryLecture = makeLecture();
  const retryCache = cacheMod.createMemoryAudioCache();
  const retryCalls = [];
  let failSecondOnce = true;
  const retryQueue = new audio.LectureAudioQueue(retryLecture, {
    cache: retryCache,
    synthesize: async (text, voice) => {
      retryCalls.push({ text, voiceId: voice.id });
      if (text === retryLecture.lines[1].readText && failSecondOnce) {
        failSecondOnce = false;
        throw new audio.AudioRequestError('synthesis_failed', '语音服务暂时不可用', 502);
      }
      return { bytes: makeToneWav({ durationSec: 0.08 }), contentType: 'audio/wav' };
    },
  });
  await retryQueue.start();
  state = retryQueue.getState();
  assert.equal(state.phase, 'error');
  assert.equal(state.segments[0].status, 'ready');
  assert.equal(state.segments[1].status, 'ready');
  assert.equal(state.segments[2].status, 'error');
  assert.equal(state.segments[2].errorCode, 'synthesis_failed');
  assert.equal(state.segments[2].analysis, undefined);
  assert.equal(state.segments[3].status, 'idle');
  assert.equal(state.error.segmentIndex, 2);
  assert.equal(retryCalls.length, 3);
  const readyBefore = state.segments[0];
  const retried = await retryQueue.retry(2);
  assert.equal(retried, true);
  state = retryQueue.getState();
  assert.equal(state.phase, 'complete');
  assert.ok(state.segments.every((s) => s.status === 'ready'));
  assert.equal(state.segments[0].readyAt, readyBefore.readyAt, '已就绪分片不应被重取');
  assert.deepEqual(
    retryCalls.map((c) => c.text),
    [
      audio.AUDIO_OPENING_DISCLOSURE_TEXT,
      retryLecture.lines[0].readText,
      retryLecture.lines[1].readText,
      retryLecture.lines[1].readText,
      retryLecture.lines[2].readText,
    ],
  );
  assert.equal(await retryQueue.retry(0), false, '非失败分片不应触发单片重试');

  // 5) 取消状态、迟到分片忽略与重新开始
  const cancelCache = cacheMod.createMemoryAudioCache();
  let deferredMode = true;
  let releaseSlow;
  let slowSignal;
  const cancelCalls = [];
  const cancelQueue = new audio.LectureAudioQueue(lecture, {
    cache: cancelCache,
    synthesize: async (text, voice, signal) => {
      cancelCalls.push(text);
      if (deferredMode && text === lecture.lines[1].readText) {
        slowSignal = signal;
        await new Promise((resolve) => {
          releaseSlow = resolve;
        });
      }
      return { bytes: makeToneWav({ durationSec: 0.06 }), contentType: 'audio/wav' };
    },
  });
  const cancelRun = cancelQueue.start();
  await waitFor(
    () =>
      cancelQueue.getState().segments[0].status === 'ready' &&
      cancelQueue.getState().segments[2].status === 'synthesizing',
  );
  await waitFor(() => typeof releaseSlow === 'function');
  cancelQueue.cancel();
  state = cancelQueue.getState();
  assert.equal(state.phase, 'canceled');
  assert.equal(state.cancelRequested, true);
  assert.equal(state.segments[0].status, 'ready', '已就绪分片保留');
  assert.equal(state.segments[1].status, 'ready', '已就绪正文分片保留');
  assert.equal(state.segments[2].status, 'canceled');
  assert.equal(state.segments[3].status, 'canceled');
  assert.equal(slowSignal?.aborted, true, '取消应中止在途请求');
  // 模拟取消后迟到响应
  releaseSlow();
  await cancelRun;
  await new Promise((resolve) => setTimeout(resolve, 10));
  state = cancelQueue.getState();
  assert.equal(state.phase, 'canceled');
  assert.equal(state.segments[2].status, 'canceled', '迟到响应不得把分片改成就绪');
  assert.equal(await cancelCache.get(audio.buildAudioSegments(lecture)[2].cacheKey), undefined);
  // 重新开始：跳过已就绪片，继续剩余分片
  deferredMode = false;
  await cancelQueue.start();
  state = cancelQueue.getState();
  assert.equal(state.phase, 'complete');
  assert.ok(state.segments.every((s) => s.status === 'ready'));
  assert.equal(cancelCalls.filter((text) => text === audio.AUDIO_OPENING_DISCLOSURE_TEXT).length, 1);
  assert.equal(cancelCalls.filter((text) => text === lecture.lines[0].readText).length, 1);
  assert.equal(cancelCalls.filter((text) => text === lecture.lines[2].readText).length, 1);

  // 6) 无语音服务：失败状态明确，不产生音轨/波形/缓存
  const noVoiceCache = cacheMod.createMemoryAudioCache();
  const noVoiceQueue = new audio.LectureAudioQueue(lecture, {
    cache: noVoiceCache,
    synthesize: async () => {
      throw new audio.AudioRequestError('not_connected', '未连接语音服务', 503);
    },
  });
  await noVoiceQueue.start();
  state = noVoiceQueue.getState();
  assert.equal(state.phase, 'error');
  assert.equal(state.segments[0].status, 'error');
  assert.equal(state.segments[0].errorCode, 'not_connected');
  assert.match(state.error.message, /未连接语音服务/);
  assert.equal(state.segments[0].analysis, undefined);
  assert.equal(state.completedCount, 0);
  assert.equal(await noVoiceCache.get(audio.buildAudioSegments(lecture)[0].cacheKey), undefined);

  // 7) 解码失败：服务返回坏字节时不缓存、不画波形；重试有效音轨后成功
  let decodeFailOnce = true;
  const decodeQueue = new audio.LectureAudioQueue(lecture, {
    cache: cacheMod.createMemoryAudioCache(),
    synthesize: async () => {
      if (decodeFailOnce) {
        decodeFailOnce = false;
        return { bytes: new Uint8Array([0, 1, 2, 3, 4, 5]).buffer, contentType: 'audio/wav' };
      }
      return { bytes: makeToneWav({ durationSec: 0.05 }), contentType: 'audio/wav' };
    },
  });
  await decodeQueue.start();
  state = decodeQueue.getState();
  assert.equal(state.segments[0].status, 'error');
  assert.equal(state.segments[0].errorCode, 'decode_failed');
  assert.equal(state.segments[0].analysis, undefined);
  assert.equal(state.phase, 'error');
  await decodeQueue.retry(0);
  state = decodeQueue.getState();
  assert.equal(state.phase, 'complete');
  assert.ok(state.segments[0].analysis && state.segments[0].analysis.durationSec > 0.03);
  // 确认 decodeWavBytes 可独立用于测试音
  assert.ok(T.decodeWavBytes(makeToneWav({ durationSec: 0.05 })).analysis.peaks.length > 0);
});

test('R6-2 同源接口与本地回环：双预置音色请求、无语音失败、隔离测试音解码成功、无上游与防外联', async () => {
  const audio = await audioLib();
  const cacheMod = await cacheLib();
  const T = await trackLib();
  const testTone = makeToneWav({ durationSec: 0.12, amplitude: 0.45 });
  let mode = 'tone';
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = null;
      }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.method !== 'POST' || req.url !== '/api/audio/synthesize') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }
      if (mode === 'no_voice') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: '未连接语音服务', code: 'not_connected' }));
      } else if (mode === 'tone') {
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': testTone.byteLength });
        res.end(Buffer.from(testTone));
      } else if (mode === 'bad_type') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } else if (mode === 'empty') {
        res.writeHead(200, { 'content-type': 'audio/wav' });
        res.end();
      } else if (mode === 'server_error') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: '内部合成失败', code: 'synthesis_failed' }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const presetA = audio.voicePresetForSpeaker('甲');
    const presetB = audio.voicePresetForSpeaker('乙');
    // 无语音：明确失败，不产生字节
    mode = 'no_voice';
    await assert.rejects(
      () => audio.requestSegmentAudio('第一句', presetA, { baseUrl, fetchImpl: fetch }),
      (err) => err instanceof audio.AudioRequestError && err.code === 'not_connected',
    );
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].body, { text: '第一句', voice: presetA.id });
    assert.equal(requests[0].headers.authorization, undefined, '同源请求不得携带前端凭据');

    // 隔离测试音：真实请求与解码
    mode = 'tone';
    const res = await audio.requestSegmentAudio('第二句', presetB, { baseUrl, fetchImpl: fetch });
    assert.equal(res.fromCache, false);
    assert.equal(res.synthetic, true);
    assert.equal(res.voiceId, presetB.id);
    assert.equal(res.contentType, 'audio/wav');
    assert.match(res.disclosure, /合成语音/);
    assert.match(res.disclosure, /非真人/);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].body, { text: '第二句', voice: presetB.id });
    assert.ok(requests[1].body.voice !== requests[0].body.voice, '甲乙应使用不同预置音色');
    const decoded = await T.decodeAudioBytes(res.bytes, res.contentType);
    assert.ok(Math.abs(decoded.analysis.durationSec - 0.12) < 0.001);
    assert.ok(decoded.analysis.peakAbs > 0.3);

    // 响应异常：非音频、空音频、500 都拒绝
    mode = 'bad_type';
    await assert.rejects(
      () => audio.requestSegmentAudio('第二句', presetB, { baseUrl, fetchImpl: fetch }),
      (err) => err instanceof audio.AudioRequestError && err.code === 'invalid_audio_response',
    );
    mode = 'empty';
    await assert.rejects(
      () => audio.requestSegmentAudio('第二句', presetB, { baseUrl, fetchImpl: fetch }),
      (err) => err instanceof audio.AudioRequestError && err.code === 'empty_audio',
    );
    mode = 'server_error';
    await assert.rejects(
      () => audio.requestSegmentAudio('第二句', presetB, { baseUrl, fetchImpl: fetch }),
      (err) =>
        err instanceof audio.AudioRequestError &&
        err.code === 'synthesis_failed' &&
        err.status === 500,
    );

    // 防外联：非回环 baseUrl 直接拒绝且不调用 fetch
    let fetchCalls = 0;
    await assert.rejects(
      () =>
        audio.requestSegmentAudio('外发测试', presetA, {
          baseUrl: 'http://10.0.0.1:8080',
          fetchImpl: async () => {
            fetchCalls += 1;
            throw new Error('不应发起请求');
          },
        }),
      (err) => err instanceof audio.AudioRequestError && err.code === 'invalid_base_url',
    );
    assert.equal(fetchCalls, 0);

    // 队列端到端：本地回环测试音 -> 分片 -> 解码波形 -> 缓存复用
    mode = 'tone';
    const lecture = makeLecture();
    const cache = cacheMod.createMemoryAudioCache();
    const beforeCount = requests.length;
    const synth = (text, voice, signal) =>
      audio.requestSegmentAudio(text, voice, { baseUrl, fetchImpl: fetch, signal });
    const queue = new audio.LectureAudioQueue(lecture, { cache, synthesize: synth });
    await queue.start();
    const state = queue.getState();
    assert.equal(state.phase, 'complete');
    assert.equal(requests.length - beforeCount, 4, '开场与三句正文各只请求一次同源接口');
    assert.equal(requests[beforeCount].body.text, audio.AUDIO_OPENING_DISCLOSURE_TEXT);
    assert.deepEqual(
      requests.slice(beforeCount + 1).map((r) => r.body.text),
      lecture.lines.map((l) => l.readText),
    );
    assert.ok(state.segments.every((s) => s.status === 'ready' && s.analysis));
    assert.ok(state.segments.every((s) => Math.abs(s.analysis.durationSec - 0.12) < 0.001));
    const queueCached = new audio.LectureAudioQueue(lecture, {
      cache,
      synthesize: async () => {
        throw new Error('缓存命中不应再请求');
      },
    });
    await queueCached.start();
    assert.equal(requests.length - beforeCount, 4, '缓存复用不应新增请求');
    assert.equal(queueCached.getState().phase, 'complete');

    // 无语音端到端队列
    mode = 'no_voice';
    const noVoiceQueue = new audio.LectureAudioQueue(lecture, { cache: cacheMod.createMemoryAudioCache(), synthesize: synth });
    await noVoiceQueue.start();
    const noVoiceState = noVoiceQueue.getState();
    assert.equal(noVoiceState.phase, 'error');
    assert.equal(noVoiceState.segments[0].errorCode, 'not_connected');
    assert.equal(noVoiceState.segments[0].analysis, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('R6-2 下载与字幕元数据：合成标识进入文件名、WAV 元数据与真实合并音轨，缺失/失败明确拒绝', async () => {
  const audio = await audioLib();
  const T = await trackLib();
  const cacheMod = await cacheLib();
  const lecture = makeLecture();
  const queue = new audio.LectureAudioQueue(lecture, {
    cache: cacheMod.createMemoryAudioCache(),
    synthesize: async () => ({
      bytes: makeToneWav({ durationSec: 0.1, amplitude: 0.35 }),
      contentType: 'audio/wav',
    }),
  });
  await queue.start();
  const segments = queue.getState().segments;
  const decodeFull = (bytes, contentType) => T.decodeAudioBytes(bytes, contentType, { includePcm: true });
  const download = await audio.buildLectureAudioDownload({
    lectureTitle: lecture.title,
    segments,
    decode: decodeFull,
  });
  assert.match(download.filename, /合成语音/);
  assert.ok(download.filename.endsWith('.wav'));
  assert.equal(download.contentType, 'audio/wav');
  assert.equal(download.metadata.synthetic, true);
  assert.match(download.metadata.disclosure, /合成语音/);
  assert.match(download.metadata.disclosure, /非真人/);
  assert.match(download.metadata.comment, /合成语音/);
  assert.match(download.metadata.comment, /非真人录音/);
  assert.match(download.metadata.comment, /预置音色/);
  assert.equal(download.metadata.openingText, audio.AUDIO_OPENING_DISCLOSURE_TEXT);
  assert.ok(download.metadata.comment.includes(audio.AUDIO_OPENING_DISCLOSURE_TEXT));
  assert.deepEqual(download.metadata.voiceLabels, ['预置音色 A', '预置音色 B']);
  assert.ok(Math.abs(download.metadata.durationSec - 0.4) < 0.01);
  assert.equal(containsBytes(download.bytes, '合成语音'), true);
  assert.equal(containsBytes(download.bytes, '非真人录音'), true);
  assert.equal(containsBytes(download.bytes, audio.AUDIO_OPENING_DISCLOSURE_TEXT), true);
  const mergedBack = await T.decodeAudioBytes(download.bytes, 'audio/wav');
  assert.ok(Math.abs(mergedBack.analysis.durationSec - 0.4) < 0.01);
  assert.ok(mergedBack.analysis.peaks.some((p) => p > 0.15));

  // 负例：有分片未完成不能假装可下载完整音轨
  const incomplete = segments.map((seg, i) => (i === 1 ? { ...seg, status: 'error' } : seg));
  await assert.rejects(
    () =>
      audio.buildLectureAudioDownload({
        lectureTitle: lecture.title,
        segments: incomplete,
        decode: decodeFull,
      }),
    (err) => err instanceof audio.AudioRequestError && err.code === 'incomplete_segments',
  );
  await assert.rejects(
    () => audio.buildLectureAudioDownload({ lectureTitle: lecture.title, segments: [], decode: decodeFull }),
    (err) => err instanceof audio.AudioRequestError && err.code === 'no_segments',
  );
  const corrupt = segments.map((seg, i) =>
    i === 0 ? { ...seg, bytes: new Uint8Array([0, 1, 2, 3]).buffer } : seg,
  );
  await assert.rejects(
    () =>
      audio.buildLectureAudioDownload({
        lectureTitle: lecture.title,
        segments: corrupt,
        decode: decodeFull,
      }),
    (err) => err instanceof audio.AudioRequestError && err.code === 'decode_failed',
  );
});

test('R6-2 源码守卫：固定播放器与逐句稿分离、真实波形按解码结果条件渲染、合成标识齐全', () => {
  const lectTab = read('src/components/tabs/LectureTab.tsx');
  const player = read('src/components/LectureAudioPlayer.tsx');
  const waveform = read('src/components/AudioWaveform.tsx');
  const audioSrc = read('src/lib/lectureAudio.ts');
  const css = read('src/styles/app.css');
  const exportSrc = read('src/lib/export.ts');
  const pkg = read('package.json');

  // R6-1 既有守卫能力保留
  assert.ok(lectTab.includes('effectiveLineReadText'));
  assert.ok(lectTab.includes('new SpeechSynthesisUtterance('));
  assert.ok(!/new SpeechSynthesisUtterance\(line\.text\)/.test(lectTab));
  assert.ok(lectTab.includes('updateLectureSettings'));
  assert.ok(lectTab.includes('setLectureLineRead'));
  assert.ok(lectTab.includes('resetLectureLineRead'));
  assert.ok(lectTab.includes('targetDurationSec'));
  assert.ok(lectTab.includes('lecture.settings.rate') || lectTab.includes('settings.rate'));
  assert.ok(lectTab.includes('lecture.emphasis') || lectTab.includes('settings.emphasis'));
  assert.ok(lectTab.includes('lectureHonestLabel'));
  assert.ok(lectTab.includes('segmentKind') || lectTab.includes('segmentLabel'));
  assert.ok(lectTab.includes('isQuizIsolationActive'));
  assert.ok(lectTab.includes('QUIZ_ISOLATION_EVENT'));
  assert.ok(lectTab.includes('onIsolation'));
  assert.ok(lectTab.includes('window.addEventListener(QUIZ_ISOLATION_EVENT, onIsolation)'));
  assert.ok(lectTab.includes('if (isQuizIsolationActive())'));

  // 固定播放器与逐句稿分开渲染
  assert.ok(lectTab.includes('LectureAudioPlayer'));
  assert.ok(lectTab.includes('<LectureAudioPlayer'));
  assert.ok(/开场合成语音说明|合成语音说明/.test(lectTab), '开场应注明合成语音');
  assert.ok(lectTab.includes('非真人录音'));
  const linesBlockIndex = lectTab.indexOf('lecture-lines');
  const playerIndex = lectTab.indexOf('<LectureAudioPlayer');
  assert.ok(linesBlockIndex > 0 && playerIndex > 0);
  assert.ok(playerIndex < linesBlockIndex, '固定播放器应在逐句稿之外单独渲染');

  // 播放器：倍速、重试、取消、下载、元数据、字幕与隔离
  assert.ok(player.includes('AUDIO_PLAYBACK_SPEEDS') || player.includes('0.8'));
  assert.ok(player.includes('0.8') && player.includes('1.25') && player.includes('1.5'));
  assert.ok(player.includes('重试本片'));
  assert.ok(player.includes('取消'));
  assert.ok(player.includes('buildLectureAudioDownload'));
  assert.ok(player.includes('音频元数据'));
  assert.ok(player.includes('合成语音字幕'));
  assert.ok(player.includes('合成语音'));
  assert.ok(player.includes('非真人录音'));
  assert.ok(player.includes('AudioWaveform'));
  assert.ok(player.includes('analysis'));
  assert.ok(player.includes('retry'));
  assert.ok(player.includes('cancel'));
  assert.ok(player.includes('isQuizIsolationActive'));
  assert.ok(player.includes('QUIZ_ISOLATION_EVENT'));
  assert.ok(player.includes('<audio'));

  // 波形：仅按真实解码峰值绘制，无随机假条
  assert.ok(waveform.includes('peaks'));
  assert.ok(waveform.includes('durationSec'));
  assert.ok(waveform.includes('timeAtWaveformRatio'));
  assert.ok(waveform.includes('getContext'));
  assert.ok(!waveform.includes('Math.random'), '不得用随机数伪造波形');

  // 网络边界：只调用现有同源语音接口，不写死外联地址/密钥
  assert.ok(audioSrc.includes('/api/audio/synthesize'));
  assert.ok(!/https?:\/\//.test(audioSrc), '前端语音模块不得写死外部地址');
  assert.ok(!audioSrc.includes('Authorization'));
  assert.ok(!audioSrc.includes('apiKey'));
  assert.ok(audioSrc.includes('AbortController') || audioSrc.includes('AbortSignal'));

  // 固定播放器样式与导出合成标识
  assert.match(css, /\.lecture-audio-player\s*\{[^}]*position:\s*sticky/s);
  assert.ok(exportSrc.includes('合成语音'));
  assert.ok(pkg.includes('tests/lectureAudio.test.mjs'));
});
