// R7-3 真实视频概览、图文分镜与受控交互练习：本地自创夹具，仅本机、不联网、不执行任意代码
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const DRAFT = '分镜草稿 · 视频合成未过';

let videoPromise;
async function videoLib() {
  videoPromise ??= import('../src/lib/videoOverview.ts');
  return videoPromise;
}
let exercisePromise;
async function exerciseLib() {
  exercisePromise ??= import('../src/lib/controlledExercise.ts');
  return exercisePromise;
}
let handoutPromise;
async function handoutLib() {
  handoutPromise ??= import('../src/lib/handout.ts');
  return handoutPromise;
}

function makeDoc(id, title, revisionId, revisionNo, type = 'md') {
  return {
    id,
    title,
    type,
    size: 1200,
    addedAt: 1000,
    source: 'user',
    readerText: '',
    blocks: [],
    chunkCount: 1,
    charCount: 300,
    revisionId,
    revisionNo,
  };
}
function makeChunk(id, docId, order, heading, text, terms = []) {
  return { id, docId, order, heading, text, start: 0, end: text.length, terms };
}
function fixture() {
  const docs = [
    makeDoc('doc-a', '热压工艺良率记录', 'rev-a-2', 2),
    makeDoc('doc-b', '工艺复核口径', 'rev-b-1', 1),
  ];
  const chunks = [
    makeChunk(
      'chunk-a-1',
      'doc-a',
      0,
      '前提与公式',
      [
        '前提要固定：热压温度保持在 180 °C，压力保持 0.6 MPa，且只改变保压时间。',
        '良率公式：良率 = 良品数 ÷ 投入总数 × 100%。',
        '当前批次记录良品数 447 件，投入总数 1000 件，测得良率 44.7%，设备压差 96.4 kPa。',
        '现有记录尚缺少环境湿度与模具磨损量，待补充。',
        '复核结论：良率 44.7% 与台账一致，压差 96.4 kPa 需继续观测，共抽检 100 条。',
      ].join(''),
      ['良率', '保压时间', '投入总数'],
    ),
    makeChunk(
      'chunk-b-1',
      'doc-b',
      0,
      '复核前提与辨析',
      [
        '前提要独立复核：压力上限不得超过 0.8 MPa，温度不得高于 200 °C。',
        '公式辨析：计算“良品率”时，分母必须换成全部检查件数，百分比与 kPa 的单位口径分别保留。',
        '复核缺口：尚无夜间班次的原始称重记录，结论待确认。',
      ].join(''),
      ['良品率', '压力上限', '单位口径'],
    ),
  ];
  return { docs, chunks, checkedIds: docs.map((d) => d.id) };
}

test('R7-3 视频概览：复用已核验证据生成章节时间轴、同步字幕、图表分镜并逐段可查来源', async () => {
  const V = await videoLib();
  const H = await handoutLib();
  const { docs, chunks, checkedIds } = fixture();
  const now = 1700000000000;
  const video = V.buildVideoOverviewArtifact(docs, chunks, checkedIds, { now, id: 'video-test-1' });
  assert.ok(video, '应能生成视频概览');
  assert.equal(video.id, 'video-test-1');
  assert.equal(video.provenance, 'local_compose');
  assert.equal(video.status, 'storyboard_draft');
  assert.equal(video.draftLabel, DRAFT);
  assert.equal(video.draftReason, 'no_authorized_audio');
  assert.ok(video.chapters.length >= 3, '至少三章时间轴');
  assert.ok(video.evidence.length >= 3, '应带已核验证据索引');
  assert.equal(video.subtitles.length, video.chapters.reduce((n, c) => n + c.cues.length, 0));
  const evidenceByIndex = new Map(video.evidence.map((e) => [e.index, e]));

  let cursor = 0;
  for (const chapter of video.chapters) {
    assert.ok(chapter.title.length > 0);
    assert.ok(chapter.startSec >= cursor - 1e-6, '章节时间轴应单调递增');
    assert.ok(chapter.endSec > chapter.startSec, '章节时长必须为正');
    cursor = chapter.endSec;
    assert.equal(chapter.cues.length, 1);
    const cue = chapter.cues[0];
    assert.equal(cue.evidenceIndex, chapter.evidenceIndex);
    assert.ok(cue.startSec >= chapter.startSec && cue.endSec <= chapter.endSec + 1e-6);
    assert.match(cue.text, /[\u4e00-\u9fff]/, '同步中文字幕必须含中文');
    const entry = evidenceByIndex.get(chapter.evidenceIndex);
    assert.ok(entry, '章节证据角标必须能在证据索引中找到');
    assert.ok(entry.docTitle.length > 0 && entry.revisionId.length > 0 && entry.revisionNo >= 1);
    assert.ok(chapter.sourceLabel.includes(`[${entry.index}]`));
    assert.ok(chapter.sourceLabel.includes(entry.docTitle));
    assert.ok(chapter.sourceLabel.includes(`v${entry.revisionNo}`));
    assert.ok(chapter.chart.items.length >= 1, '每章必须有图表或图文分镜');
    for (const item of chapter.chart.items) {
      assert.ok(evidenceByIndex.has(item.evidenceIndex), '分镜条目必须逐一对应证据角标');
    }
    const resolved = V.resolveVideoChapterSource(video, chapter.index);
    assert.equal(resolved.ok, true);
    assert.equal(resolved.evidence.revisionId, entry.revisionId);
    assert.equal(resolved.chapter.id, chapter.id);
  }
  assert.ok(video.subtitles.every((s) => s.index >= 1 && s.startSec < s.endSec && /[\u4e00-\u9fff]/.test(s.text)));
  assert.ok(
    video.charts.some(
      (chart) =>
        chart.kind === 'bar' &&
        chart.items.some((item) => item.unit === '%' || item.unit === 'kPa'),
    ),
    '图表分镜应抽取原文真实数字与单位',
  );

  // 直接复用已核验讲义证据，不改写来源版本与引文
  const handout = H.buildHandoutArtifact(docs, chunks, checkedIds, { now, id: 'handout-video-1' });
  assert.ok(handout);
  const reused = V.buildVideoOverviewArtifact(docs, chunks, checkedIds, {
    now: now + 1,
    id: 'video-test-2',
    handout,
  });
  assert.ok(reused);
  assert.equal(reused.sourceHandoutId, handout.id);
  assert.deepEqual(reused.evidence, handout.evidence);
  assert.ok(reused.chapters.every((c) => evidenceByIndex.has(c.evidenceIndex)));
  assert.deepEqual(V.buildVideoOverviewArtifact(docs, chunks, [], { now }), null);
  assert.equal(V.resolveVideoChapterSource(video, 999).ok, false);

  const total = V.videoTimelineEndSec(video);
  assert.ok(total > 2 && total < 30);
  assert.equal(V.formatVideoTime(0), '00:00');
  assert.equal(V.formatVideoTime(65), '01:05');
});

test('R7-3 视频导出状态：无授权音轨、编码失败、只导出文字、不可播放一律标分镜草稿', async () => {
  const V = await videoLib();
  const { docs, chunks, checkedIds } = fixture();
  const video = V.buildVideoOverviewArtifact(docs, chunks, checkedIds, { now: 1000, id: 'video-state' });
  assert.ok(video);

  assert.equal(V.validateVideoNarration(undefined).ok, false);
  assert.equal(V.validateVideoNarration(undefined).draftReason, 'no_authorized_audio');
  const unauthorized = {
    id: 'n-unauth',
    name: '未授权音频.wav',
    mimeType: 'audio/wav',
    durationSec: 5,
    byteLength: 1000,
    disclosure: '来源不明',
    authorization: { authorized: false, basis: '无', license: '无', synthetic: false },
  };
  assert.equal(V.validateVideoNarration(unauthorized).ok, false);
  assert.equal(V.validateVideoNarration(unauthorized).draftReason, 'unauthorized_audio');
  const noBasis = {
    ...unauthorized,
    authorization: { authorized: true, basis: '', license: '', synthetic: false },
  };
  assert.equal(V.validateVideoNarration(noBasis).ok, false, '授权依据为空不得放行');

  const attachedBad = V.attachVideoNarration(video, unauthorized, 1100);
  assert.equal(attachedBad.status, 'storyboard_draft');
  assert.equal(attachedBad.draftLabel, DRAFT);
  assert.equal(attachedBad.narration, undefined);

  const totalSec = Math.max(2, Math.ceil(V.videoTimelineEndSec(video)));
  const fixtureNarration = V.buildApprovedFixtureNarration(totalSec);
  assert.equal(fixtureNarration.info.authorization.authorized, true);
  assert.equal(fixtureNarration.info.synthetic, true);
  assert.equal(fixtureNarration.info.fixtureTone, true);
  assert.match(fixtureNarration.info.disclosure, /合成|非真人/);
  assert.ok(fixtureNarration.bytes instanceof ArrayBuffer);
  assert.ok(fixtureNarration.info.byteLength > 100);
  assert.equal(V.validateVideoNarration(fixtureNarration.info).ok, true);

  // 真实 WAV 数据可被本项目纯 JS 解码，证明获准样音是真实 PCM 而非空壳
  const { decodeWavBytes } = await import('../src/lib/audioTrack.ts');
  const decoded = decodeWavBytes(fixtureNarration.bytes);
  assert.equal(decoded.analysis.sampleRate, 8000);
  assert.ok(Math.abs(decoded.analysis.durationSec - totalSec) < 0.05);
  assert.ok(decoded.pcm.samples.length === Math.round(decoded.analysis.durationSec * 8000));
  assert.ok(decoded.pcm.samples.some((s) => Math.abs(s) > 0.01), '样音应有真实非零采样');

  const attached = V.attachVideoNarration(video, fixtureNarration.info, 1200);
  assert.equal(attached.narration?.id, fixtureNarration.info.id);
  assert.equal(attached.status, 'storyboard_draft', '只有接入旁白但尚未合成视频，仍为草稿');
  assert.equal(attached.draftLabel, DRAFT);

  const cases = [
    [{ hasNarration: false, narrationAuthorized: false, encoderAvailable: true, encodeSucceeded: false, playbackVerified: false }, 'no_authorized_audio'],
    [{ hasNarration: true, narrationAuthorized: false, encoderAvailable: true, encodeSucceeded: true, playbackVerified: true }, 'unauthorized_audio'],
    [{ hasNarration: true, narrationAuthorized: true, encoderAvailable: false, encodeSucceeded: false, playbackVerified: false }, 'encoder_unavailable'],
    [{ hasNarration: true, narrationAuthorized: true, encoderAvailable: true, encodeSucceeded: false, playbackVerified: false }, 'encode_failed'],
    [{ hasNarration: true, narrationAuthorized: true, encoderAvailable: true, encodeSucceeded: true, playbackVerified: false }, 'playback_unverified'],
    [{ hasNarration: true, narrationAuthorized: true, encoderAvailable: true, encodeSucceeded: true, playbackVerified: true, textOnly: true }, 'text_only'],
    [{ hasNarration: true, narrationAuthorized: true, encoderAvailable: true, encodeSucceeded: true, playbackVerified: true, cancelled: true }, 'cancelled'],
  ];
  for (const [input, expectedReason] of cases) {
    const outcome = V.resolveVideoExportOutcome(input);
    assert.equal(outcome.status, 'storyboard_draft', JSON.stringify(input));
    assert.equal(outcome.label, DRAFT);
    assert.equal(outcome.draftReason, expectedReason);
  }
  const okOutcome = V.resolveVideoExportOutcome({
    hasNarration: true,
    narrationAuthorized: true,
    encoderAvailable: true,
    encodeSucceeded: true,
    playbackVerified: true,
  });
  assert.equal(okOutcome.status, 'video_ready');
  assert.equal(okOutcome.label, V.VIDEO_READY_LABEL);

  // 声称就绪但缺少真实视频元数据，必须退回草稿
  const missingMeta = V.applyVideoExportResult(video, { status: 'video_ready' }, 1300);
  assert.equal(missingMeta.status, 'storyboard_draft');
  assert.equal(missingMeta.draftLabel, DRAFT);
  const meta = {
    mimeType: 'video/webm',
    fileName: 'video-state.webm',
    byteLength: 20480,
    durationSec: totalSec,
    width: 1280,
    height: 720,
    hasAudio: true,
    createdAt: 1400,
  };
  const ready = V.applyVideoExportResult(attached, { status: 'video_ready', video: meta, narration: fixtureNarration.info }, 1400);
  assert.equal(ready.status, 'video_ready');
  assert.equal(ready.draftLabel, undefined);
  assert.equal(ready.video?.mimeType, 'video/webm');
  assert.equal(ready.video?.hasAudio, true);
  const fallback = V.applyVideoExportResult(ready, { status: 'video_ready', video: { ...meta, hasAudio: false } }, 1500);
  assert.equal(fallback.status, 'storyboard_draft', '无真实音轨的所谓就绪视频必须降级草稿');
  assert.equal(fallback.draftLabel, DRAFT);
  const failed = V.markVideoOverviewDraft(ready, 'encode_failed', 1600);
  assert.equal(failed.status, 'storyboard_draft');
  assert.equal(failed.draftLabel, DRAFT);
  assert.equal(failed.video, undefined);
});

test('R7-3 图文分镜离线导出回读：中文、来源、单位、字幕、生成标识、草稿标签与反例', async () => {
  const V = await videoLib();
  const { docs, chunks, checkedIds } = fixture();
  const video = V.buildVideoOverviewArtifact(docs, chunks, checkedIds, { now: 2000, id: 'video-export' });
  assert.ok(video);
  const html = V.renderVideoStoryboardHtml(video);
  assert.ok(html.includes('lang="zh-CN"'));
  assert.ok(html.includes('@page'));
  assert.ok(html.includes('overflow-wrap: anywhere'));
  assert.ok(!/overflow\s*:\s*hidden/i.test(html));
  assert.ok(html.includes(DRAFT), '草稿状态必须显式标分镜草稿');
  assert.ok(html.includes('data-video-chapter'));
  assert.ok(html.includes('data-video-subtitle'));
  assert.ok(html.includes('data-chart-kind'));
  assert.ok(html.includes('<svg'));
  assert.ok(html.includes('证据索引'));
  assert.ok(html.includes('未调用在线模型'));
  assert.ok(html.includes('生成标识'));
  assert.ok(html.includes('来源标识'));
  assert.ok(!/https?:\/\//i.test(html));
  assert.ok(!html.includes('\uFFFD'));
  for (const entry of video.evidence) {
    assert.ok(html.includes(entry.docTitle));
    assert.ok(html.includes(entry.revisionId));
    assert.ok(html.includes(`v${entry.revisionNo}`));
  }
  assert.ok(/\d+(?:\.\d+)?\s*(?:%|kPa|MPa|°C|件|条)/.test(html), '分镜应保留原文单位');
  const inspected = V.inspectVideoStoryboardExport(video, html);
  assert.equal(inspected.ok, true, inspected.issues.join('；'));
  assert.deepEqual(Object.keys(inspected.checks).sort(), ['chinese', 'provenance', 'sources', 'storyboard', 'subtitles']);
  assert.ok(Object.values(inspected.checks).every(Boolean));
  const prepared = V.prepareVideoStoryboardExport(video);
  assert.equal(prepared.ok, true);
  assert.ok(prepared.filename.endsWith('.html'));
  assert.ok(prepared.markdown.includes(DRAFT));
  assert.ok(prepared.markdown.includes('00:00'));
  assert.ok(prepared.markdown.includes('证据索引'));
  assert.ok(prepared.markdown.includes('未调用在线模型'));
  assert.ok(/\d{2}:\d{2}\s*[-–—~至]\s*\d{2}:\d{2}/.test(prepared.markdown), '时间轴应带时间码');

  // 已合成就绪后不再显示草稿标签，并带旁白授权与真实格式标识
  const narration = V.buildApprovedFixtureNarration(Math.max(2, Math.ceil(V.videoTimelineEndSec(video))));
  const ready = V.applyVideoExportResult(
    V.attachVideoNarration(video, narration.info, 2100),
    {
      status: 'video_ready',
      video: {
        mimeType: 'video/webm',
        fileName: 'video-export.webm',
        byteLength: 30000,
        durationSec: Math.ceil(V.videoTimelineEndSec(video)),
        width: 1280,
        height: 720,
        hasAudio: true,
        createdAt: 2200,
      },
      narration: narration.info,
    },
    2200,
  );
  assert.equal(ready.status, 'video_ready');
  const readyHtml = V.renderVideoStoryboardHtml(ready);
  assert.ok(readyHtml.includes(V.VIDEO_READY_LABEL));
  assert.ok(!readyHtml.includes(DRAFT));
  assert.ok(readyHtml.includes('video/webm'));
  assert.ok(readyHtml.includes('获准旁白'));
  assert.ok(readyHtml.includes(narration.info.authorization.basis));
  assert.ok(readyHtml.includes(narration.info.disclosure));
  assert.equal(V.inspectVideoStoryboardExport(ready, readyHtml).ok, true);

  // 反例：缺失证据、篡改导出隐藏溢出、缺草稿标签、乱码
  const broken = { ...video, chapters: video.chapters.map((c, i) => (i === 0 ? { ...c, evidenceIndex: 999 } : c)) };
  const brokenCheck = V.inspectVideoStoryboardExport(broken, V.renderVideoStoryboardHtml(broken));
  assert.equal(brokenCheck.ok, false);
  assert.equal(brokenCheck.checks.sources, false);
  const overflowHtml = html.replace('</style>', '.x{overflow:hidden}</style>');
  assert.equal(V.inspectVideoStoryboardExport(video, overflowHtml).checks.storyboard, false);
  const noDraftHtml = html.replaceAll(DRAFT, '已完成');
  assert.equal(V.inspectVideoStoryboardExport(video, noDraftHtml).checks.provenance, false);
  const garbled = html.replace('热压工艺良率记录', '\uFFFD\uFFFD');
  assert.equal(V.inspectVideoStoryboardExport(video, garbled).checks.chinese, false);

  // 旧数据归一化
  const normalized = V.normalizeVideoState({ videoOverviews: [ready, { ...video, status: 'video_ready' }] });
  assert.equal(normalized.videoOverviews.length, 2);
  assert.equal(normalized.videoOverviews[0].status, 'video_ready');
  assert.equal(normalized.videoOverviews[1].status, 'storyboard_draft', '缺视频元数据的旧就绪态应退回草稿');
  assert.equal(normalized.videoOverviews[1].draftLabel, DRAFT);
  assert.equal(normalized.activeVideoId, ready.id);
});

test('R7-3 受控交互练习：独立模板、证据来源、白名单运算与恶意输入隔离', async () => {
  const C = await exerciseLib();
  const { docs, chunks, checkedIds } = fixture();
  const exercise = C.buildControlledExerciseArtifact(docs, chunks, checkedIds, {
    now: 3000,
    id: 'exercise-test-1',
  });
  assert.ok(exercise);
  assert.equal(exercise.provenance, 'local_compose');
  assert.equal(exercise.templateVersion, 'r7-3');
  assert.ok(exercise.items.length >= 3, '应至少包含三种受控模板题');
  const templates = new Set(exercise.items.map((item) => item.template));
  assert.ok(templates.has('single_choice'));
  assert.ok(templates.has('ratio_check'));
  assert.ok(templates.has('unit_rate'));
  const allowed = new Set(C.CONTROLLED_EXERCISE_TEMPLATES.map((t) => t.id));
  const evidenceByIndex = new Map(exercise.evidence.map((e) => [e.index, e]));
  for (const item of exercise.items) {
    assert.ok(allowed.has(item.template));
    assert.ok(item.prompt.length > 0 && item.explain.length > 0);
    const entry = evidenceByIndex.get(item.sourceRef.evidenceIndex);
    assert.ok(entry, '练习题目必须引用已核验证据角标');
    assert.equal(item.sourceRef.revisionId, entry.revisionId);
    assert.equal(item.sourceRef.docTitle, entry.docTitle);
    assert.equal(item.sourceRef.revisionNo, entry.revisionNo);
    assert.equal(item.sourceRef.quote, entry.quote);
  }
  assert.equal(C.validateControlledExerciseArtifact(exercise).ok, true);
  assert.deepEqual(C.buildControlledExerciseArtifact(docs, chunks, [], { now: 3000 }), null);

  const single = exercise.items.find((item) => item.template === 'single_choice');
  assert.ok(single.options && single.options.length >= 2 && single.correctOptionId);
  assert.equal(C.evaluateControlledExerciseItem(single, single.correctOptionId).correct, true);
  const wrongOption = single.options.find((opt) => opt.id !== single.correctOptionId);
  assert.equal(C.evaluateControlledExerciseItem(single, wrongOption.id).correct, false);
  assert.equal(C.evaluateControlledExerciseItem(single, '<script>alert(1)</script>').correct, false);

  const ratio = exercise.items.find((item) => item.template === 'ratio_check');
  assert.ok(ratio && typeof ratio.numerator === 'number' && typeof ratio.denominator === 'number');
  const ratioExpected = C.computeControlledExpected(ratio);
  assert.equal(ratioExpected.kind, 'number');
  assert.match(ratioExpected.display, /^\d+(?:\.\d+)?%$/);
  assert.equal(C.evaluateControlledExerciseItem(ratio, ratioExpected.display).correct, true);
  assert.equal(C.evaluateControlledExerciseItem(ratio, ratioExpected.display.replace('%', '')).correct, true);
  assert.equal(C.evaluateControlledExerciseItem(ratio, '99.9%').correct, false);
  for (const bad of ['alert(1)', '1;process.exit(1)', '1+1', '(function(){})()', '`x`', '<script>']) {
    const result = C.evaluateControlledExerciseItem(ratio, bad);
    assert.equal(result.correct, false, `恶意或非法输入不得判对：${bad}`);
    assert.equal(result.rejectedInput, true, `非法输入应被白名单拒绝：${bad}`);
  }
  // 分母为 0：只能写“条件未定义”，不得写 0%
  const zeroRatio = { ...ratio, numerator: 0, denominator: 0 };
  const zeroExpected = C.computeControlledExpected(zeroRatio);
  assert.equal(zeroExpected.kind, 'undefined');
  assert.equal(zeroExpected.display, '条件未定义');
  assert.equal(C.evaluateControlledExerciseItem(zeroRatio, '条件未定义').correct, true);
  assert.equal(C.evaluateControlledExerciseItem(zeroRatio, '0%').correct, false);
  assert.equal(C.evaluateControlledExerciseItem(zeroRatio, '0').correct, false);

  const rate = exercise.items.find((item) => item.template === 'unit_rate');
  assert.ok(rate && typeof rate.numerator === 'number' && typeof rate.divisor === 'number');
  const rateExpected = C.computeControlledExpected(rate);
  assert.equal(rateExpected.kind, 'number');
  assert.equal(C.evaluateControlledExerciseItem(rate, rateExpected.display).correct, true);
  assert.equal(C.evaluateControlledExerciseItem(rate, '99999').correct, false);
  assert.equal(C.evaluateControlledExerciseItem(rate, 'eval("1+1")').rejectedInput, true);

  const responses = {};
  for (const item of exercise.items) {
    responses[item.id] =
      item.template === 'single_choice' ? item.correctOptionId : C.computeControlledExpected(item).display;
  }
  const graded = C.evaluateControlledExerciseArtifact(exercise, responses);
  assert.equal(graded.total, exercise.items.length);
  assert.equal(graded.correct, exercise.items.length);
  assert.ok(graded.results.every((r) => r.correct));

  const normalized = C.normalizeExerciseState({ controlledExercises: [exercise, { id: 'bad' }] });
  assert.equal(normalized.controlledExercises.length, 1);
  assert.equal(normalized.activeExerciseId, exercise.id);
});

test('R7-3 受控练习独立 HTML 导出：转义注入、CSP 隔离、无任意代码、来源与反例', async () => {
  const C = await exerciseLib();
  const { docs, chunks, checkedIds } = fixture();
  const base = C.buildControlledExerciseArtifact(docs, chunks, checkedIds, { now: 4000, id: 'exercise-export' });
  assert.ok(base);
  const hostile = {
    ...base,
    title: '<script>alert(1)</script> 良率受控练习',
    items: base.items.map((item, i) =>
      i === 0
        ? {
            ...item,
            prompt: `${item.prompt} </script><script>alert(2)</script><img src=x onerror=alert(3)>`,
          }
        : item,
    ),
  };
  const html = C.renderControlledExerciseHtml(hostile);
  assert.ok(html.includes('lang="zh-CN"'));
  assert.ok(html.includes('<meta charset="utf-8"'));
  assert.ok(html.includes('Content-Security-Policy'));
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(html.includes("script-src 'unsafe-inline'"));
  assert.ok(!html.includes('<script>alert(1)</script>'), '标题脚本注入必须被转义');
  assert.ok(!html.includes('</script><script>alert(2)</script>'), '题干预注入必须被转义');
  assert.ok(!html.includes('<img src=x onerror=alert(3)>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;/script&gt;&lt;script&gt;alert(2)'));
  assert.ok(!/https?:\/\//i.test(html));
  assert.ok(!/<script[^>]+src=/i.test(html), '不得加载外部脚本');
  assert.ok(!/allow-same-origin/i.test(html));
  const forbiddenCode = [/\beval\s*\(/, /new\s+Function\b/, /\bFunction\s*\(/, /\bfetch\s*\(/, /XMLHttpRequest/, /WebSocket/, /sendBeacon/];
  for (const re of forbiddenCode) {
    assert.ok(!re.test(html), `导出 HTML 不得包含任意代码或网络调用：${re}`);
  }
  assert.ok(!html.includes('javascript:'));
  for (const item of hostile.items) {
    assert.ok(html.includes(C.controlledExerciseTemplateLabel(item.template)));
    assert.ok(html.includes(item.sourceRef.revisionId));
    assert.ok(html.includes(item.sourceRef.docTitle));
  }
  for (const marker of ['受控模板', '隔离运算', '不执行任意代码', '未调用在线模型', '生成标识', '来源标识', '证据']) {
    assert.ok(html.includes(marker), `受控练习导出缺少明示：${marker}`);
  }
  assert.ok(html.includes('data-exercise-check'));
  assert.ok(html.includes('data-exercise-result'));

  const check = C.inspectControlledExerciseExport(hostile, html);
  assert.equal(check.ok, true, check.issues.join('；'));
  assert.deepEqual(Object.keys(check.checks).sort(), ['chinese', 'isolation', 'noArbitraryCode', 'provenance', 'sources']);
  assert.ok(Object.values(check.checks).every(Boolean));
  const prepared = C.prepareControlledExerciseExport(hostile);
  assert.equal(prepared.ok, true);
  assert.ok(prepared.filename.endsWith('.html'));
  assert.ok(prepared.markdown.includes('受控模板'));
  assert.ok(prepared.markdown.includes('未调用在线模型'));
  assert.ok(prepared.markdown.includes('证据'));

  // 反例：缺少来源版本、未知模板、空题目、被篡改引入任意代码或网络
  const missingSource = {
    ...base,
    items: base.items.map((item, i) =>
      i === 0 ? { ...item, sourceRef: { ...item.sourceRef, revisionId: '' } } : item,
    ),
  };
  assert.equal(C.validateControlledExerciseArtifact(missingSource).ok, false);
  const unknownTemplate = {
    ...base,
    items: base.items.map((item, i) => (i === 0 ? { ...item, template: 'run_script' } : item)),
  };
  assert.equal(C.validateControlledExerciseArtifact(unknownTemplate).ok, false);
  assert.equal(C.validateControlledExerciseArtifact({ ...base, items: [] }).ok, false);
  const badEvidence = { ...base, items: [{ ...base.items[0], sourceRef: { ...base.items[0].sourceRef, evidenceIndex: 999 } }, ...base.items.slice(1)] };
  assert.equal(C.validateControlledExerciseArtifact(badEvidence).ok, false);

  assert.equal(C.inspectControlledExerciseExport(hostile, html.replace('</body>', '<script>eval(1)</script></body>')).checks.noArbitraryCode, false);
  assert.equal(C.inspectControlledExerciseExport(hostile, html.replace('</body>', '<script src="http://x/y.js"></script></body>')).checks.isolation, false);
  assert.equal(C.inspectControlledExerciseExport(hostile, html.replaceAll('未调用在线模型', '')).checks.provenance, false);
  const garbled = html.replace('热压工艺良率记录', '\uFFFD');
  assert.equal(C.inspectControlledExerciseExport(hostile, garbled).checks.chinese, false);
});

test('R7-3 接线守卫：实验区与命令面板入口、独立标签、不挤占四格、无网络调用与无任意代码', () => {
  const files = [
    'src/lib/videoOverview.ts',
    'src/lib/videoEncode.ts',
    'src/lib/controlledExercise.ts',
  ];
  for (const rel of files) {
    const source = read(rel);
    for (const forbidden of ['fetch(', 'XMLHttpRequest', 'WebSocket', 'sendBeacon', 'http://', 'https://', 'navigator.mediaDevices', 'getUserMedia']) {
      assert.ok(!source.includes(forbidden), `${rel} 不得触网或读取麦克风：${forbidden}`);
    }
    assert.ok(!/\beval\s*\(/.test(source), `${rel} 不得使用 eval`);
    assert.ok(!/new\s+Function\b/.test(source), `${rel} 不得使用 new Function`);
  }
  const videoTab = read('src/components/tabs/VideoOverviewTab.tsx');
  const exerciseTab = read('src/components/tabs/ControlledExerciseTab.tsx');
  for (const [name, source] of [
    ['VideoOverviewTab.tsx', videoTab],
    ['ControlledExerciseTab.tsx', exerciseTab],
  ]) {
    for (const forbidden of ['fetch(', 'XMLHttpRequest', 'WebSocket', 'sendBeacon', 'http://', 'https://']) {
      assert.ok(!source.includes(forbidden), `${name} 不得触网或外链：${forbidden}`);
    }
  }
  for (const label of [
    '章节时间轴',
    '同步中文字幕',
    '图表分镜',
    '获准旁白',
    '本地视频',
    'WebM',
    '图文分镜',
    DRAFT,
    '证据索引',
    '逐段可查来源',
  ]) {
    assert.ok((videoTab + read('src/lib/videoOverview.ts')).includes(label), `视频概览链路缺少明示：${label}`);
  }
  for (const marker of [
    'data-video-status',
    'data-video-chapter',
    'data-video-subtitle',
    'data-video-chart',
    'data-video-source',
    'data-video-use-fixture-narration',
    'data-video-confirm-narration',
    'data-video-export-video',
    'data-video-export-storyboard',
    'data-video-export-timeline',
    'data-video-cancel-encode',
    'data-video-evidence-index',
  ]) {
    assert.ok(videoTab.includes(marker), `视频概览界面缺少标记：${marker}`);
  }
  for (const label of ['受控模板', '隔离运算', '不执行任意代码', '独立交互练习', '证据']) {
    assert.ok((exerciseTab + read('src/lib/controlledExercise.ts')).includes(label), `受控练习链路缺少明示：${label}`);
  }
  for (const marker of [
    'sandbox="allow-scripts"',
    'data-exercise-preview-frame',
    'data-exercise-check',
    'data-exercise-export-html',
    'data-exercise-export-md',
    'data-exercise-item',
  ]) {
    assert.ok(exerciseTab.includes(marker), `受控练习界面缺少标记：${marker}`);
  }
  assert.ok(!exerciseTab.includes('allow-same-origin'), '练习预览沙箱不得放开同源权限');

  const right = read('src/components/RightPanel.tsx');
  const experiments = right.slice(right.indexOf('data-experiments'), right.indexOf('</details>',right.indexOf('data-experiments')));
  assert.ok(experiments.includes('generateVideoOverview') && experiments.includes('createControlledExercise'));
  assert.ok(experiments.includes('data-create-video') && experiments.includes('data-create-exercise'));
  assert.ok(experiments.includes('视频概览') && experiments.includes('交互练习'));
  const palette = read('src/components/CommandPalette.tsx');
  assert.ok(palette.includes('generateVideoOverview') && palette.includes('createControlledExercise'));
  assert.ok(palette.includes('视频概览') && palette.includes("title: '新建交互练习'") && palette.includes('run: createControlledExercise'));
  const types = read('src/lib/types.ts');
  assert.ok(types.includes("'video'") && types.includes("'exercise'"));
  assert.ok(types.includes("video: '视频概览'") && types.includes("exercise: '交互练习'"));
  const workbench = read('src/lib/workbench.ts');
  assert.ok(workbench.includes("video: 'tab-video'") && workbench.includes("exercise: 'tab-exercise'"));
  const center = read('src/components/CenterWorkbench.tsx');
  assert.ok(center.includes('VideoOverviewTab') && center.includes('ControlledExerciseTab'));
  assert.ok(center.includes("activeTab.kind === 'video'") && center.includes("activeTab.kind === 'exercise'"));
  assert.doesNotMatch(right.slice(0,right.indexOf('interface RightPanelProps')), /视频概览|交互练习/, '不得挤占四格');

  const ctx = read('src/state/XunyeContext.tsx');
  for (const token of [
    'generateVideoOverview',
    'createControlledExercise',
    'updateVideoOverview',
    'updateControlledExercise',
    'normalizeVideoState',
    'normalizeExerciseState',
  ]) {
    assert.ok(ctx.includes(token), `状态层缺少 R7-3 接线：${token}`);
  }
  const db = read('src/lib/db.ts');
  assert.ok(db.includes('normalizeVideoState') && db.includes('normalizeExerciseState'));

  const css = read('src/styles/app.css');
  const start = css.indexOf('/* ============ R7-3 真实视频概览与受控交互练习 ============ */');
  assert.ok(start >= 0, '缺少 R7-3 样式区块');
  const block = css.slice(start);
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, 'R7-3 样式不得出现令牌外硬编码颜色');
  assert.doesNotMatch(block, /font-size:\s*(?:[0-9]|1[01])(?:\.[0-9]+)?px/, 'R7-3 文字不得小于 12px');
  assert.doesNotMatch(block, /border-radius:\s*\d+px/, 'R7-3 圆角只能使用圆角令牌');
});
