import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeIsolatedToneWav, ISOLATED_TONE_LICENSE } from './helpers/testTone.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

let interjectPromise;
let audioPromise;
let trackPromise;
let followPromise;
async function interjectLib() {
  interjectPromise ??= import('../src/lib/lectureInterject.ts');
  return interjectPromise;
}
async function audioLib() {
  audioPromise ??= import('../src/lib/lectureAudio.ts');
  return audioPromise;
}
async function trackLib() {
  trackPromise ??= import('../src/lib/audioTrack.ts');
  return trackPromise;
}
async function followLib() {
  followPromise ??= import('../src/lib/lectureFollow.ts');
  return followPromise;
}

const DOCS = [
  { id: 'doc-a', title: '热压工艺记录' },
  { id: 'doc-b', title: '未勾选设备说明' },
];
const CHUNKS = [
  {
    id: 'chunk-a1',
    docId: 'doc-a',
    order: 1,
    heading: '良率口径',
    text: '良率等于良品数除以投入总数乘以百分之一百。分母为 0 时写成条件未定义，不能硬写成 0%。',
    start: 0,
    end: 80,
    terms: ['良率', '良品', '投入', '总数', '分母'],
  },
  {
    id: 'chunk-a2',
    docId: 'doc-a',
    order: 2,
    heading: '热压参数',
    text: '热压温度保持在 180 摄氏度，保温时间 3 分钟。',
    start: 80,
    end: 160,
    terms: ['热压', '温度', '保温', '时间'],
  },
  {
    id: 'chunk-b1',
    docId: 'doc-b',
    order: 1,
    heading: '冷却水温度',
    text: '冷却水回水温度不得超过 35 摄氏度。',
    start: 0,
    end: 60,
    terms: ['冷却水', '温度', '回水'],
  },
];

function makeAnchor(overrides = {}) {
  return {
    lectureId: 'lecture-r6-4',
    segmentIndex: 1,
    lineIndex: 1,
    localTimeSec: 0.125,
    globalTimeSec: 0.625,
    segmentText: '第二句乙追问易错点。',
    wasPlaying: true,
    pressedAtMs: 1000,
    pausedAtMs: 1012,
    pauseLatencyMs: 12,
    withinBudget: true,
    ...overrides,
  };
}

async function makeToneSegments() {
  const T = await trackLib();
  const A = await audioLib();
  const lecture = {
    id: 'lecture-r6-4',
    title: '双人听讲 · 热压工艺记录',
    lines: [
      { id: 'l1', speaker: '甲', text: '第一句甲拆条件。', readText: '第一句甲拆条件。' },
      { id: 'l2', speaker: '乙', text: '第二句乙追问易错点。', readText: '第二句乙追问易错点。' },
      { id: 'l3', speaker: '甲', text: '第三句甲回答。', readText: '第三句甲回答。' },
    ],
  };
  const base = A.buildAudioSegments(lecture);
  const defs = [
    { durationSec: 0.5, frequency: 330, amplitude: 0.3 },
    { durationSec: 0.5, frequency: 440, amplitude: 0.35 },
    { durationSec: 0.25, frequency: 660, amplitude: 0.5 },
    { durationSec: 0.75, frequency: 880, amplitude: 0.25 },
  ];
  const segments = [];
  for (let i = 0; i < base.length; i += 1) {
    const bytes = makeIsolatedToneWav(defs[i]);
    const decoded = await T.decodeAudioBytes(bytes, 'audio/wav');
    segments.push({
      ...base[i],
      status: 'ready',
      bytes,
      contentType: 'audio/wav',
      fromCache: false,
      analysis: decoded.analysis,
    });
  }
  return segments;
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => {
      map.set(key, String(value));
    },
    removeItem: (key) => {
      map.delete(key);
    },
    dump: () => new Map(map),
  };
}

test('R6-4 改前复现：缺少插话支线模块、暂停快照面板与回原处接线', async () => {
  assert.ok(exists('src/lib/lectureInterject.ts'), '应新增插话支线纯模块');
  assert.ok(exists('src/components/LectureInterjectPanel.tsx'), '应新增插话支线折叠面板');
  const player = read('src/components/LectureAudioPlayer.tsx');
  const lectTab = read('src/components/tabs/LectureTab.tsx');
  const css = read('src/styles/app.css');
  assert.ok(player.includes('onInterject'), '播放器应提供插话触发与暂停记录');
  assert.ok(player.includes('插话'), '播放器控制区应有插话按钮');
  assert.ok(lectTab.includes('LectureInterjectPanel'), '逐句稿页应接入插话支线面板');
  assert.ok(lectTab.includes('createInterjectBranch'), '应独立保存当前句、勾选快照与问题');
  assert.ok(css.includes('.lecture-interject'), '应提供插话支线样式');
});

test('R6-4 100ms 暂停预算与独立保存：按下即暂停并记录片段秒数，当前句/勾选快照/问题互不串改', async () => {
  const L = await interjectLib();
  const fast = L.recordInterjectAnchor({
    lectureId: 'lecture-r6-4',
    segmentIndex: 1,
    lineIndex: 1,
    localTimeSec: 0.125,
    globalTimeSec: 0.625,
    segmentText: '第二句乙追问易错点。',
    wasPlaying: true,
    pressedAtMs: 1000,
    pausedAtMs: 1007,
  });
  assert.equal(fast.pauseLatencyMs, 7);
  assert.equal(fast.withinBudget, true, '7ms 暂停应在 100ms 预算内');
  assert.equal(fast.localTimeSec, 0.125);
  assert.equal(fast.globalTimeSec, 0.625);
  assert.equal(fast.segmentIndex, 1);

  // 负例：超过预算不得伪装为达标
  const slow = L.recordInterjectAnchor({
    lectureId: 'lecture-r6-4',
    segmentIndex: 0,
    lineIndex: 0,
    localTimeSec: -2,
    globalTimeSec: -1,
    wasPlaying: true,
    pressedAtMs: 1000,
    pausedAtMs: 1125,
  });
  assert.equal(slow.pauseLatencyMs, 125);
  assert.equal(slow.withinBudget, false, '125ms 应明确标记超出 100ms 预算');
  assert.equal(slow.localTimeSec, 0);
  assert.equal(slow.globalTimeSec, 0);
  const boundaryOk = L.recordInterjectAnchor({
    lectureId: 'lecture-r6-4',
    segmentIndex: 0,
    lineIndex: 0,
    localTimeSec: 0,
    globalTimeSec: 0,
    wasPlaying: true,
    pressedAtMs: 1000,
    pausedAtMs: 1100,
  });
  assert.equal(boundaryOk.pauseLatencyMs, 100);
  assert.equal(boundaryOk.withinBudget, true, '恰好 100ms 算在预算内');
  const boundaryOver = L.recordInterjectAnchor({
    lectureId: 'lecture-r6-4',
    segmentIndex: 0,
    lineIndex: 0,
    localTimeSec: 0,
    globalTimeSec: 0,
    wasPlaying: true,
    pressedAtMs: 1000,
    pausedAtMs: 1101,
  });
  assert.equal(boundaryOver.pauseLatencyMs, 101);
  assert.equal(boundaryOver.withinBudget, false, '101ms 明确超出 100ms 预算');
  const clockReversed = L.recordInterjectAnchor({
    lectureId: 'lecture-r6-4',
    segmentIndex: 0,
    lineIndex: 0,
    localTimeSec: 0,
    globalTimeSec: 0,
    wasPlaying: true,
    pressedAtMs: 1200,
    pausedAtMs: 1000,
  });
  assert.equal(clockReversed.withinBudget, false, '时钟倒序不得伪造为 100ms 内');

  const checkedDocIds = ['doc-a'];
  const checkedDocs = DOCS.map((d) => ({ ...d }));
  const anchor = L.recordInterjectAnchor({
    lectureId: 'lecture-r6-4',
    segmentIndex: 1,
    lineIndex: 1,
    localTimeSec: 0.125,
    globalTimeSec: 0.625,
    segmentText: '第二句乙追问易错点。',
    wasPlaying: true,
    pressedAtMs: 1000,
    pausedAtMs: 1005,
  });
  const branch = L.createInterjectBranch({
    id: 'branch-1',
    lectureId: 'lecture-r6-4',
    anchor,
    currentLine: { lineIndex: 1, text: '第二句乙追问易错点：分母为 0 时写成什么？' },
    checkedDocIds,
    checkedDocs,
    question: '良率到底怎么算？',
    createdAt: 2000,
  });
  assert.equal(branch.phase, 'draft');
  assert.equal(branch.mic, 'idle');
  assert.equal(branch.question, '良率到底怎么算？');
  assert.deepEqual(branch.checkedDocIds, ['doc-a'], '勾选快照只保留当时勾选的资料');
  assert.deepEqual(branch.checkedDocs, [{ id: 'doc-a', title: '热压工艺记录' }]);
  assert.equal(branch.currentLine.lineIndex, 1);
  assert.match(branch.currentLine.text, /分母为 0/);
  assert.equal(branch.anchor.localTimeSec, 0.125);
  // 修改外部数组/对象不得影响已独立保存的支线快照
  checkedDocIds.push('doc-b');
  checkedDocs[0].title = '被改坏的标题';
  assert.deepEqual(branch.checkedDocIds, ['doc-a']);
  assert.deepEqual(branch.checkedDocs, [{ id: 'doc-a', title: '热压工艺记录' }]);
  const updated = L.updateInterjectQuestion(branch, '分母为 0 怎么写？');
  assert.equal(updated.question, '分母为 0 怎么写？');
  assert.equal(branch.question, '良率到底怎么算？', '更新问题不应篡改旧快照');
  assert.deepEqual(updated.checkedDocIds, ['doc-a']);
  assert.equal(updated.currentLine.lineIndex, 1);

  const storage = makeMemoryStorage();
  assert.equal(L.saveInterjectSnapshot(storage, updated), true);
  const loaded = L.loadInterjectSnapshot(storage, 'lecture-r6-4');
  assert.ok(loaded);
  assert.equal(loaded.question, '分母为 0 怎么写？');
  assert.deepEqual(loaded.checkedDocIds, ['doc-a']);
  assert.equal(L.loadInterjectSnapshot(storage, 'other-lecture'), null);
  storage.setItem(L.interjectStorageKey('lecture-r6-4'), '{bad json');
  assert.equal(L.loadInterjectSnapshot(storage, 'lecture-r6-4'), null);
});

test('R6-4 默认文字输入与麦克风主动授权：不自动申请，拒绝后仍可打字并完成核源短答', async () => {
  const L = await interjectLib();
  let calls = 0;
  let resolvePermission;
  const gate = new L.MicrophonePermissionGate(() => {
    calls += 1;
    return new Promise((resolve) => {
      resolvePermission = resolve;
    });
  });
  assert.equal(gate.getState(), 'idle');
  assert.equal(gate.getRequestCount(), 0, '创建支线/门控时不得自动请求麦克风');
  assert.equal(gate.canType(), true);
  assert.equal(L.canTypeWhileMic('denied'), true);
  assert.equal(L.canTypeWhileMic('granted'), true);

  const first = gate.requestByUserAction();
  const second = gate.requestByUserAction();
  assert.equal(gate.getState(), 'requesting');
  assert.equal(calls, 1, '用户主动点击期间重复触发只发一次授权请求');
  resolvePermission('denied');
  const [s1, s2] = await Promise.all([first, second]);
  assert.equal(s1, 'denied');
  assert.equal(s2, 'denied');
  assert.equal(gate.getState(), 'denied');
  assert.equal(gate.canType(), true, '拒绝麦克风后文字输入仍可用');
  assert.match(L.micNoticeForState('denied'), /打字|文字/);
  assert.match(L.micNoticeForState('denied'), /拒绝|未获得/);

  const grantedGate = new L.MicrophonePermissionGate(async () => 'granted');
  assert.equal(await grantedGate.requestByUserAction(), 'granted');
  assert.match(L.micNoticeForState('granted'), /文字/);
  assert.match(L.micNoticeForState('granted'), /不录音|不上传/);
  const unavailableGate = new L.MicrophonePermissionGate(async () => {
    throw new Error('denied by browser');
  });
  assert.equal(await unavailableGate.requestByUserAction(), 'denied');

  // 拒绝后仍可正常输入问题并本地核源短答
  const branch = L.createInterjectBranch({
    id: 'branch-mic-denied',
    lectureId: 'lecture-r6-4',
    anchor: makeAnchor(),
    currentLine: { lineIndex: 1, text: '分母为 0 时写成什么？' },
    checkedDocIds: ['doc-a'],
    checkedDocs: DOCS,
    question: '',
    createdAt: 3000,
  });
  const controller = new L.InterjectBranchController(branch);
  controller.setMic('denied');
  assert.equal(controller.getState().mic, 'denied');
  controller.setQuestion('分母为 0 时写成什么？');
  const answer = controller.submitAnswer({ docs: DOCS, chunks: CHUNKS });
  assert.equal(answer.status, 'answered');
  assert.equal(controller.getState().mic, 'denied');
  assert.ok(controller.getState().answer?.citations.length >= 1);
});

test('R6-4 短答核源与缺证拒编：只认暂停时勾选快照，引用原句必须真实存在', async () => {
  const L = await interjectLib();
  const snapshot = {
    checkedDocIds: ['doc-a'],
    checkedDocs: [{ id: 'doc-a', title: '热压工艺记录' }],
  };
  const hit = L.answerInterjectQuestion({
    question: '良率到底怎么算？',
    docs: DOCS,
    chunks: CHUNKS,
    snapshot,
  });
  assert.equal(hit.status, 'answered');
  assert.equal(hit.generatedBy, 'local_evidence');
  assert.match(hit.note, /未连接生成服务|不调用 AI/);
  assert.ok(hit.citations.length >= 1);
  const cite = hit.citations[0];
  assert.equal(cite.docId, 'doc-a');
  assert.equal(cite.chunkId, 'chunk-a1');
  assert.match(cite.quote, /良率|良品数|投入总数/);
  assert.ok(CHUNKS[0].text.includes(cite.quote), '引用短句必须逐字存在于来源块原文');
  assert.ok(hit.text.includes(cite.quote));
  assert.match(hit.text, /热压工艺记录|〔1〕/);
  assert.equal(L.verifyInterjectAnswer(hit, { docs: DOCS, chunks: CHUNKS, snapshot }), true);

  const denominator = L.answerInterjectQuestion({
    question: '分母为 0 时写成什么？',
    docs: DOCS,
    chunks: CHUNKS,
    snapshot,
  });
  assert.equal(denominator.status, 'answered');
  assert.match(denominator.citations[0]?.quote ?? '', /分母为 0 时写成条件未定义/);
  assert.equal(L.verifyInterjectAnswer(denominator, { docs: DOCS, chunks: CHUNKS, snapshot }), true);

  // 只命中未勾选资料：必须缺证拒编，不能拿未勾选内容作答
  const unchecked = L.answerInterjectQuestion({
    question: '冷却水回水温度不得超过多少？',
    docs: DOCS,
    chunks: CHUNKS,
    snapshot,
  });
  assert.equal(unchecked.status, 'refused');
  assert.equal(unchecked.reason, 'insufficient_evidence');
  assert.deepEqual(unchecked.citations, []);
  assert.match(unchecked.text, /找不到足够依据|不能编造/);
  assert.equal(L.verifyInterjectAnswer(unchecked, { docs: DOCS, chunks: CHUNKS, snapshot }), true);

  // 完全无关的问题：缺证拒编
  const unrelated = L.answerInterjectQuestion({
    question: '火星土壤的矿物成分是什么？',
    docs: DOCS,
    chunks: CHUNKS,
    snapshot,
  });
  assert.equal(unrelated.status, 'refused');
  assert.deepEqual(unrelated.citations, []);
  const empty = L.answerInterjectQuestion({ question: '   ', docs: DOCS, chunks: CHUNKS, snapshot });
  assert.equal(empty.status, 'refused');
  assert.equal(empty.reason, 'empty_question');

  // 反例：篡改引用/超范围引用都不得通过核验
  const tampered = {
    ...hit,
    citations: [{ ...cite, quote: '这句话原文里根本没有。' }],
  };
  assert.equal(L.verifyInterjectAnswer(tampered, { docs: DOCS, chunks: CHUNKS, snapshot }), false);
  const outOfScope = {
    ...hit,
    citations: [
      {
        index: 1,
        docId: 'doc-b',
        docTitle: '未勾选设备说明',
        chunkId: 'chunk-b1',
        heading: '冷却水温度',
        quote: '冷却水回水温度不得超过 35 摄氏度。',
      },
    ],
  };
  assert.equal(L.verifyInterjectAnswer(outOfScope, { docs: DOCS, chunks: CHUNKS, snapshot }), false);
  const noCitation = { ...hit, citations: [] };
  assert.equal(L.verifyInterjectAnswer(noCitation, { docs: DOCS, chunks: CHUNKS, snapshot }), false);

  // 分支独立快照：即使当前勾选传入了 doc-b，也只按暂停时冻结的 doc-a 快照核源
  const branch = L.createInterjectBranch({
    id: 'branch-snapshot',
    lectureId: 'lecture-r6-4',
    anchor: makeAnchor(),
    currentLine: { lineIndex: 1, text: '当前句' },
    checkedDocIds: ['doc-a'],
    checkedDocs: DOCS,
    question: '',
    createdAt: 4000,
  });
  const controller = new L.InterjectBranchController(branch);
  controller.setQuestion('冷却水回水温度不得超过多少？');
  const refused = controller.submitAnswer({ docs: DOCS, chunks: CHUNKS });
  assert.equal(refused.status, 'refused');
  assert.equal(controller.getState().phase, 'refused');
  assert.equal(controller.getState().answer?.status, 'refused');
});

test('R6-4 取消/超时/迟到/合成失败都可看文字或回正篇，播完按隔离测试音回原处误差 ≤1 秒', async () => {
  const L = await interjectLib();
  const segments = await makeToneSegments();
  assert.ok(ISOLATED_TONE_LICENSE.includes('原创'));

  const makeBranch = (id) =>
    L.createInterjectBranch({
      id,
      lectureId: 'lecture-r6-4',
      anchor: makeAnchor(),
      currentLine: { lineIndex: 1, text: '第二句乙追问易错点。' },
      checkedDocIds: ['doc-a'],
      checkedDocs: DOCS,
      question: '良率怎么算？',
      createdAt: 5000,
    });

  // 正常：核源短答 -> 合成 -> 播放 -> 播完 -> 折叠 -> 回原处误差 0
  const c1 = new L.InterjectBranchController(makeBranch('b-normal'));
  const answer1 = c1.submitAnswer({ docs: DOCS, chunks: CHUNKS });
  assert.equal(answer1.status, 'answered');
  const t1 = c1.beginSynth();
  assert.equal(c1.getState().synth.status, 'pending');
  assert.equal(c1.synthReady(t1, { fromCache: false }), true);
  assert.equal(c1.getState().synth.status, 'ready');
  assert.equal(c1.markPlaying(t1), true);
  assert.equal(c1.getState().synth.status, 'playing');
  c1.setCollapsed(true);
  assert.equal(c1.getState().collapsed, true);
  c1.setCollapsed(false);
  assert.equal(c1.getState().collapsed, false);
  assert.equal(c1.markEnded(t1), true);
  assert.equal(c1.getState().synth.status, 'ended');

  const resumeTarget = L.resolveInterjectResume(c1.getState().anchor, segments);
  assert.ok(resumeTarget, '有真实可解码音轨时应返回原处恢复目标');
  assert.equal(resumeTarget.segmentIndex, 1);
  assert.ok(Math.abs(resumeTarget.localTimeSec - 0.125) < 1e-9);
  assert.ok(Math.abs(resumeTarget.globalTimeSec - 0.625) < 1e-9);
  assert.equal(resumeTarget.ready, true);
  assert.ok(resumeTarget.errorSec <= 1, '恢复误差必须 ≤1 秒');
  assert.ok(resumeTarget.errorSec < 1e-9);
  assert.equal(resumeTarget.withinTolerance, true);
  c1.restore({
    audioRestored: true,
    segmentIndex: resumeTarget.segmentIndex,
    localTimeSec: resumeTarget.localTimeSec,
    globalTimeSec: resumeTarget.globalTimeSec,
    errorSec: resumeTarget.errorSec,
    withinTolerance: resumeTarget.withinTolerance,
    played: true,
  });
  assert.equal(c1.getState().phase, 'restored');
  assert.equal(c1.getState().collapsed, true, '回原处后分支自动折叠');
  assert.equal(c1.getState().restore?.audioRestored, true);
  assert.equal(c1.getState().answer?.text, answer1.text, '回原处后文字短答仍保留可展开查看');

  // 测试隔离测试音恢复边界：分片时长微调仍保持 ≤1 秒误差
  const shifted = segments.map((seg, i) => {
    if (i === 0) {
      return { ...seg, analysis: { ...seg.analysis, durationSec: 0.42 } };
    }
    return seg;
  });
  const shiftedTarget = L.resolveInterjectResume(c1.getState().anchor, shifted);
  assert.ok(shiftedTarget);
  assert.ok(shiftedTarget.errorSec <= 1, '前置分片时长变化后仍应定位到误差 ≤1 秒处');
  assert.equal(shiftedTarget.withinTolerance, true);
  // 负例：越过音轨末尾的离谱锚点不得伪造“误差 ≤1 秒”
  const badAnchor = L.recordInterjectAnchor({
    lectureId: 'lecture-r6-4',
    segmentIndex: 2,
    lineIndex: 2,
    localTimeSec: 99,
    globalTimeSec: 99,
    wasPlaying: true,
    pressedAtMs: 0,
    pausedAtMs: 5,
  });
  const badTarget = L.resolveInterjectResume(badAnchor, segments);
  assert.ok(badTarget);
  assert.equal(badTarget.withinTolerance, false);
  assert.ok(badTarget.errorSec > 1);
  assert.equal(L.resolveInterjectResume(badAnchor, []), null);

  // 取消：文字保留、可回正篇、迟到回调全部忽略
  const c2 = new L.InterjectBranchController(makeBranch('b-cancel'));
  const answer2 = c2.submitAnswer({ docs: DOCS, chunks: CHUNKS });
  const t2 = c2.beginSynth();
  c2.cancel();
  assert.equal(c2.getState().phase, 'canceled');
  assert.equal(c2.getState().synth.status, 'canceled');
  assert.equal(c2.getState().answer?.text, answer2.text);
  assert.equal(L.canReturnMain(c2.getState()), true);
  assert.match(L.interjectStatusText(c2.getState()), /取消/);
  assert.equal(c2.synthReady(t2), false, '取消后迟到的合成结果必须忽略');
  assert.equal(c2.synthFailed(t2, 'late'), false);
  assert.equal(c2.synthTimeout(t2), false);
  assert.equal(c2.getState().phase, 'canceled');

  // 取消于草稿：没有文字也可直接回正篇
  const draft = new L.InterjectBranchController(
    L.createInterjectBranch({
      id: 'b-draft',
      lectureId: 'lecture-r6-4',
      anchor: makeAnchor(),
      currentLine: { lineIndex: 1, text: '当前句' },
      checkedDocIds: ['doc-a'],
      checkedDocs: DOCS,
      createdAt: 5100,
    }),
  );
  draft.cancel();
  assert.equal(draft.getState().phase, 'canceled');
  assert.equal(L.canReturnMain(draft.getState()), true);

  // 超时：文字仍在、可回正篇、迟到结果忽略
  const c3 = new L.InterjectBranchController(makeBranch('b-timeout'));
  const answer3 = c3.submitAnswer({ docs: DOCS, chunks: CHUNKS });
  const t3 = c3.beginSynth();
  assert.equal(c3.synthTimeout(t3), true);
  assert.equal(c3.getState().phase, 'timeout');
  assert.equal(c3.getState().synth.status, 'timeout');
  assert.equal(c3.getState().answer?.text, answer3.text);
  assert.equal(L.canReturnMain(c3.getState()), true);
  assert.match(L.interjectStatusText(c3.getState()), /超时/);
  assert.equal(c3.synthReady(t3), false, '超时后迟到的合成结果必须忽略');
  assert.equal(c3.synthFailed(t3, 'late'), false);
  assert.equal(c3.getState().phase, 'timeout');
  c3.restore({
    audioRestored: false,
    segmentIndex: 1,
    localTimeSec: 0.125,
    globalTimeSec: 0.625,
    errorSec: 0,
    withinTolerance: false,
    played: false,
  });
  assert.equal(c3.getState().phase, 'restored');
  assert.equal(c3.getState().answer?.text, answer3.text);

  // 合成失败：文字短答可看、可回正篇、旧回调不能推翻失败态
  const c4 = new L.InterjectBranchController(makeBranch('b-fail'));
  const answer4 = c4.submitAnswer({ docs: DOCS, chunks: CHUNKS });
  const t4 = c4.beginSynth();
  assert.equal(c4.synthFailed(t4, '语音服务暂时不可用'), true);
  assert.equal(c4.getState().phase, 'synth_failed');
  assert.equal(c4.getState().synth.status, 'failed');
  assert.match(c4.getState().synth.error ?? '', /语音服务暂时不可用/);
  assert.equal(c4.getState().answer?.text, answer4.text);
  assert.equal(L.canReturnMain(c4.getState()), true);
  assert.match(L.interjectStatusText(c4.getState()), /合成失败/);
  assert.equal(c4.synthReady(t4), false);
  assert.equal(c4.synthTimeout(t4), false);
  assert.equal(c4.getState().phase, 'synth_failed');

  // 缺证拒编支线没有合成音频也可直接回正篇
  const c5 = new L.InterjectBranchController(
    L.createInterjectBranch({
      id: 'b-refused',
      lectureId: 'lecture-r6-4',
      anchor: makeAnchor(),
      currentLine: { lineIndex: 1, text: '当前句' },
      checkedDocIds: ['doc-a'],
      checkedDocs: DOCS,
      question: '火星土壤成分？',
      createdAt: 5200,
    }),
  );
  c5.submitAnswer({ docs: DOCS, chunks: CHUNKS });
  assert.equal(c5.getState().phase, 'refused');
  assert.equal(L.canReturnMain(c5.getState()), true);
});

test('R6-4 源码守卫：插话支线默认文字、授权门控不自动开麦、折叠回原处、控制区不滚走且保留既有守卫', () => {
  const lectTab = read('src/components/tabs/LectureTab.tsx');
  const player = read('src/components/LectureAudioPlayer.tsx');
  const panel = read('src/components/LectureInterjectPanel.tsx');
  const lib = read('src/lib/lectureInterject.ts');
  const css = read('src/styles/app.css');
  const pkg = read('package.json');

  // 玩家控制区插话按钮与暂停/回原处接线
  assert.ok(player.includes('onInterject'));
  assert.ok(player.includes('插话'));
  assert.ok(player.includes('recordInterjectAnchor'));
  assert.ok(player.includes('resolveInterjectResume'));
  assert.ok(player.includes('resumeRequest'));
  assert.ok(player.includes('onResumeRestored'));
  assert.ok(player.includes('interjecting'));

  // 逐句稿页独立保存快照并接入面板，仍保留 R6-1/R6-2/R6-3 守卫
  assert.ok(lectTab.includes('LectureInterjectPanel'));
  assert.ok(lectTab.includes('createInterjectBranch'));
  assert.ok(lectTab.includes('checkedDocIds'));
  assert.ok(lectTab.includes('onInterject'));
  assert.ok(lectTab.includes('resumeRequest'));
  assert.ok(lectTab.includes('onResumeRestored'));
  assert.ok(lectTab.includes('onReturnToCurrentLine'));
  assert.ok(player.includes('回当前句'));
  assert.ok(lectTab.includes('回原句'));
  assert.ok(lectTab.includes('new SpeechSynthesisUtterance('));
  assert.ok(lectTab.includes('if (isQuizIsolationActive())'));
  assert.ok(lectTab.includes('window.addEventListener(QUIZ_ISOLATION_EVENT, onIsolation)'));
  const playerIdx = lectTab.indexOf('<LectureAudioPlayer');
  const linesIdx = lectTab.indexOf('lecture-lines');
  assert.ok(playerIdx > 0 && linesIdx > 0 && playerIdx < linesIdx);

  // 面板：折叠、默认文字、麦克风主动授权、短答核源、合成标识与回正篇
  assert.ok(panel.includes('LectureInterjectPanel') || panel.includes('lecture-interject'));
  assert.ok(panel.includes('折叠支线'));
  assert.ok(panel.includes('展开支线'));
  assert.ok(panel.includes('回正篇'));
  assert.ok(panel.includes('短答核源'));
  assert.ok(panel.includes('请求麦克风授权'));
  assert.ok(panel.includes('textarea'));
  assert.ok(panel.includes('<audio'));
  assert.ok(panel.includes('InterjectBranchController'));
  assert.ok(panel.includes('requestSegmentAudio'));
  assert.ok(panel.includes('INTERJECT_SYNTH_TIMEOUT_MS'));
  assert.ok(panel.includes('requestByUserAction'));
  assert.ok(panel.includes('非真人录音'));
  assert.ok(panel.includes('合成语音'));
  assert.ok(panel.includes('缺证拒编'));
  assert.ok(panel.includes('requestBrowserMicrophonePermission'));
  // 麦克风只允许在显式点击处理函数中请求，不在挂载/答题流程自动申请
  assert.ok(panel.includes('onClick={() => void handleRequestMic()}'));
  assert.equal(/useEffect\s*\([^)]*getUserMedia/.test(panel), false);

  // 纯模块：本地核源无真实服务请求、快照/状态/恢复与 100ms 预算
  assert.ok(lib.includes('INTERJECT_PAUSE_BUDGET_MS = 100'));
  assert.ok(lib.includes('INTERJECT_RESTORE_TOLERANCE_SEC = 1'));
  assert.ok(lib.includes('缺证') || lib.includes('找不到足够依据'));
  assert.ok(lib.includes('未连接生成服务'));
  assert.equal(/\bfetch\s*\(|XMLHttpRequest|WebSocket/.test(lib), false, '插话纯模块不得发起网络请求');

  // 样式：折叠面板与既有吸顶播放器样式；无新增渐变/大圆角
  assert.match(css, /\.lecture-interject\s*\{/);
  assert.match(css, /\.lecture-audio-player\s*\{[^}]*position:\s*sticky/s);
  assert.equal(/\.lecture-interject[^{]*\{[^}]*linear-gradient/s.test(css), false);
  assert.ok(pkg.includes('tests/lectureInterject.test.mjs'));
});
