// R7-2 逐页讲义与单页信息图：本地自创夹具，不联网、不读仓外材料、不伪造结果
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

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
  return {
    id,
    docId,
    order,
    heading,
    text,
    start: 0,
    end: text.length,
    terms,
  };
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
        '复核结论：良率 44.7% 与台账一致，压差 96.4 kPa 需继续观测。',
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

test('R7-2 逐页讲义：按已勾选资料生成四页、证据索引与统一来源版本', async () => {
  const H = await handoutLib();
  const { docs, chunks, checkedIds } = fixture();
  const handout = H.buildHandoutArtifact(docs, chunks, checkedIds, {
    now: 1700000000000,
    id: 'handout-test-1',
    title: '逐页讲义 · 热压工艺良率记录',
  });
  assert.ok(handout, '应能生成逐页讲义');
  assert.equal(handout.id, 'handout-test-1');
  assert.equal(handout.provenance, 'local_compose');
  assert.equal(handout.pages.length, 4, '讲义应逐页生成 4 页');
  assert.equal(handout.layout, 'paper-classic');
  assert.ok(H.HANDOUT_LAYOUTS.length === 2, '应提供两种纸本版式');
  assert.deepEqual(H.HANDOUT_LAYOUTS.map((x) => x.id).sort(), ['paper-classic', 'paper-margin']);
  const allBlocks = handout.pages.flatMap((page) => page.blocks);
  assert.ok(allBlocks.length >= 6);
  assert.ok(allBlocks.every((block) => block.heading.trim() && block.body.trim()), '每块应有小标题与正文');
  assert.ok(allBlocks.every((block) => block.citation && block.citation.index > 0), '每块应有来源角标');
  const citeIndices = new Set(allBlocks.map((block) => block.citation.index));
  assert.equal(handout.evidence.length, citeIndices.size, '证据索引应一一对应所有角标');
  const revisionIds = new Set(handout.evidence.map((entry) => entry.revisionId));
  assert.ok(revisionIds.has('rev-a-2') && revisionIds.has('rev-b-1'), '应保留原始 revisionId');
  assert.ok(handout.evidence.every((entry) => entry.docTitle && entry.locator && entry.quote), '证据索引缺来源字段');
  assert.deepEqual([...handout.checkedDocIds].sort(), [...checkedIds].sort());
  assert.equal(H.buildHandoutArtifact(docs, chunks, [], { now: 1 }), null, '未勾选资料不应生成讲义');
});

test('R7-2 可编辑逐页讲义：标题、单页、正文块与两种纸本版式均可修改且不改证据', async () => {
  const H = await handoutLib();
  const { docs, chunks, checkedIds } = fixture();
  const original = H.buildHandoutArtifact(docs, chunks, checkedIds, { now: 1000, id: 'h-edit' });
  const page0 = original.pages[0];
  const block0 = page0.blocks[0];
  const evidenceBefore = JSON.stringify(original.evidence);
  let edited = H.editHandoutTitle(original, '我的热压讲义', 1100);
  assert.equal(edited.title, '我的热压讲义');
  assert.equal(edited.updatedAt, 1100);
  edited = H.editHandoutPage(edited, page0.id, { title: '第一页：先看条件', lead: '手写导语：先固定温度与压力。' }, 1200);
  assert.equal(edited.pages[0].title, '第一页：先看条件');
  assert.equal(edited.pages[0].lead, '手写导语：先固定温度与压力。');
  assert.equal(edited.pages[1].title, original.pages[1].title, '改单页不应改其他页');
  edited = H.editHandoutBlock(edited, page0.id, block0.id, { heading: '手改小标题', body: '手改正文：保留 44.7% 与 0.6 MPa 口径。' }, 1300);
  assert.equal(edited.pages[0].blocks[0].heading, '手改小标题');
  assert.equal(edited.pages[0].blocks[0].edited, true);
  assert.equal(JSON.stringify(edited.evidence), evidenceBefore, '编辑不应篡改证据索引');
  assert.deepEqual(edited.pages[0].blocks[0].citation, block0.citation);
  const switched = H.setHandoutLayout(edited, 'paper-margin', 1400);
  assert.equal(switched.layout, 'paper-margin');
  assert.equal(switched.updatedAt, 1400);
  assert.equal(edited.layout, 'paper-classic', '版式切换不得原地修改旧对象');
});

test('R7-2 单页重做：只重做目标页并重置该页手改，其他页编辑与证据保持一致', async () => {
  const H = await handoutLib();
  const { docs, chunks, checkedIds } = fixture();
  let handout = H.buildHandoutArtifact(docs, chunks, checkedIds, { now: 1000, id: 'h-redo' });
  const page0 = handout.pages[0];
  const page1 = handout.pages[1];
  const page2 = handout.pages[2];
  handout = H.editHandoutPage(handout, page0.id, { title: '手改第 1 页标题' }, 1100);
  handout = H.editHandoutBlock(handout, page0.id, page0.blocks[0].id, { body: '手改第 1 页正文' }, 1150);
  handout = H.editHandoutPage(handout, page1.id, { title: '手改第 2 页标题' }, 1200);
  handout = H.editHandoutBlock(handout, page2.id, page2.blocks[0].id, { body: '手改第 3 页正文' }, 1250);
  const page1Before = JSON.stringify(handout.pages[1]);
  const page2Before = JSON.stringify(handout.pages[2]);
  const redo = H.reviseHandoutPage(handout, 0, docs, chunks, checkedIds, 1300);
  assert.equal(redo.ok, true);
  const next = redo.handout;
  assert.equal(next.pages.length, handout.pages.length);
  assert.equal(next.pages[0].id, page0.id);
  assert.notEqual(next.pages[0].title, '手改第 1 页标题', '重做应重置该页手改标题');
  assert.ok(next.pages[0].blocks.every((b) => b.body !== '手改第 1 页正文'));
  assert.ok(next.pages[0].redoCount >= 1);
  assert.equal(JSON.stringify(next.pages[1]), page1Before, '其他页手改标题不得丢失');
  assert.equal(JSON.stringify(next.pages[2]), page2Before, '其他页手改正文不得丢失');
  const usedIndices = new Set(next.pages.flatMap((p) => p.blocks.map((b) => b.citation.index)));
  assert.equal(next.evidence.length, usedIndices.size, '重做后证据索引应与全部角标一致');
  for (const block of next.pages.flatMap((p) => p.blocks)) {
    assert.ok(block.citation.snapshot?.revisionId, '重做后的块仍须保留来源版本');
    assert.ok(next.evidence.some((entry) => entry.index === block.citation.index && entry.revisionId));
  }
  const bad = H.reviseHandoutPage(handout, 99, docs, chunks, checkedIds, 1400);
  assert.equal(bad.ok, false, '越界页应拒绝重做');
});

test('R7-2 离线导出与回读校验：中文、来源、单位、生成标识、裁切正向通过', async () => {
  const H = await handoutLib();
  const { docs, chunks, checkedIds } = fixture();
  let handout = H.buildHandoutArtifact(docs, chunks, checkedIds, { now: 1700000000000, id: 'h-export' });
  handout = H.editHandoutPage(handout, handout.pages[0].id, { title: '热压工艺：先固定条件' }, 1700000001000);
  handout = H.editHandoutBlock(handout, handout.pages[0].id, handout.pages[0].blocks[0].id, { body: '手改导语：44.7% 与 0.6 MPa 必须连同条件一起读。' }, 1700000002000);
  const html = H.renderHandoutOfflineHtml(handout);
  assert.ok(html.includes('<html lang="zh-CN">'));
  assert.ok(html.includes('<meta charset="utf-8">'));
  assert.ok(html.includes('@page'));
  assert.ok(!/https?:\/\//i.test(html), '离线 HTML 不得引用外网地址或 CDN');
  assert.ok(!/overflow\s*:\s*hidden/i.test(html), '离线导出不得用 overflow:hidden 掩盖裁切');
  assert.ok(html.includes('热压工艺：先固定条件') && html.includes('手改导语'), '应包含可编辑后的内容');
  assert.ok(html.includes('rev-a-2') && html.includes('rev-b-1'), '应包含来源版本索引');
  assert.ok(html.includes('44.7%') && html.includes('96.4 kPa') && html.includes('180 °C'), '应保留原文单位');
  assert.ok(html.includes('未调用在线模型') && html.includes('生成标识') && html.includes('来源标识'), '应含生成与来源标识');
  assert.ok(html.includes('不提供 PDF') && html.includes('DOCX') && html.includes('PPTX'), '应诚实说明格式边界');
  assert.ok(html.includes(H.HANDOUT_LAYOUTS[0].label), '应标明当前纸本版式');
  const margin = H.setHandoutLayout(handout, 'paper-margin', 1700000003000);
  const htmlMargin = H.renderHandoutOfflineHtml(margin);
  assert.ok(html.includes('layout-paper-classic') && htmlMargin.includes('layout-paper-margin'), '两种纸本版式导出应有不同版式类');
  assert.notEqual(html, htmlMargin);

  const check = H.inspectHandoutOfflineExport(handout);
  assert.equal(check.ok, true, `回读校验应通过：${JSON.stringify(check.issues)}`);
  assert.deepEqual(check.checks, { chinese: true, sources: true, units: true, provenance: true, clipping: true });
  const prepared = H.prepareHandoutOfflineExport(handout);
  assert.equal(prepared.ok, true);
  assert.ok(prepared.filename.endsWith('.html'));
  assert.ok(prepared.html.includes('手改导语'));

  const md = H.serializeHandoutMarkdown(handout);
  assert.ok(md.includes('# 热压工艺：先固定条件') || md.includes('热压工艺：先固定条件'));
  assert.ok(md.includes('44.7%') && md.includes('rev-a-2') && md.includes('未调用在线模型'));
  assert.ok(md.includes('证据索引') && md.includes('不提供 PDF'));
});

test('R7-2 回读反例：缺单位/缺生成标识/乱码/超长裁切均被检查拦下', async () => {
  const H = await handoutLib();
  const { docs, chunks, checkedIds } = fixture();
  let handout = H.buildHandoutArtifact(docs, chunks, checkedIds, { now: 1700000000000, id: 'h-negative' });
  const html = H.renderHandoutOfflineHtml(handout);
  const noUnit = H.inspectHandoutOfflineExport(handout, html.replace(/44\.7%/g, '四成多'));
  assert.equal(noUnit.ok, false);
  assert.equal(noUnit.checks.units, false, '单位/数值缺失应被拦下');
  const noMark = H.inspectHandoutOfflineExport(handout, html.replace(/未调用在线模型/g, '在线模型'));
  assert.equal(noMark.ok, false);
  assert.equal(noMark.checks.provenance, false, '生成标识缺失应被拦下');
  const broken = H.inspectHandoutOfflineExport(handout, html.replace('第 1 页', '\uFFFD\uFFFD'));
  assert.equal(broken.ok, false);
  assert.equal(broken.checks.chinese, false, '中文乱码应被拦下');

  const page0 = handout.pages[0];
  const block0 = page0.blocks[0];
  const hugeBody = '超长正文'.repeat(260);
  const oversized = H.editHandoutBlock(handout, page0.id, block0.id, { body: hugeBody }, 1700000010000);
  const clip = H.inspectHandoutOfflineExport(oversized);
  assert.equal(clip.ok, false);
  assert.equal(clip.checks.clipping, false, '超出单页容量的编辑应判为裁切风险');
  const prepared = H.prepareHandoutOfflineExport(oversized);
  assert.equal(prepared.ok, false, '裁切风险时应拒绝导出');
  assert.ok(prepared.check.issues.some((issue) => issue.includes('第 1 页')));

  const noEscape = H.inspectHandoutOfflineExport(handout, html.replace(/44\.7%|96\.4 kPa|0\.6 MPa/g, ''));
  assert.equal(noEscape.ok, false);
});

test('R7-2 独立可打印单页信息图：真实指标与单位、证据索引、单页离线导出与回读', async () => {
  const H = await handoutLib();
  const { docs, chunks, checkedIds } = fixture();
  const info = H.buildInfographicArtifact(docs, chunks, checkedIds, {
    now: 1700000000000,
    id: 'info-test-1',
    title: '单页信息图 · 热压工艺良率记录',
  });
  assert.ok(info, '应能生成单页信息图');
  assert.equal(info.provenance, 'local_compose');
  assert.equal(info.pages, undefined, '信息图是独立单页产物，不套用逐页讲义结构');
  assert.ok(info.metrics.length >= 2, '应从自创资料中抽到带单位指标');
  const metric447 = info.metrics.find((m) => m.value === '44.7' && m.unit === '%');
  assert.ok(metric447, '应保留真实良率 44.7%');
  assert.ok(info.metrics.some((m) => m.unit === 'kPa'), '应保留真实压差单位 kPa');
  assert.ok(info.metrics.every((m) => m.citation && m.label.trim() && m.note.trim()), '每个指标须有标签、依据与角标');
  assert.ok(info.points.length >= 2 && info.points.every((p) => p.heading.trim() && p.text.trim() && p.citation));
  assert.ok(info.takeaway.trim().length > 0);
  const usedIndices = new Set([
    ...(info.takeawayCitation ? [info.takeawayCitation.index] : []),
    ...info.metrics.map((m) => m.citation.index),
    ...info.points.map((p) => p.citation.index),
  ]);
  assert.equal(info.evidence.length, usedIndices.size, '信息图证据索引应与角标一一对应');
  assert.ok(info.evidence.some((entry) => entry.revisionId === 'rev-a-2'));
  assert.equal(H.buildInfographicArtifact(docs, chunks, [], { now: 1 }), null);

  const html = H.renderInfographicOfflineHtml(info);
  assert.ok(html.includes('<meta charset="utf-8">'));
  assert.ok(html.includes('@page'));
  assert.ok(html.includes('info-sheet'));
  assert.ok(!/https?:\/\//i.test(html), '单页信息图不得引用外网资源');
  assert.ok(!/overflow\s*:\s*hidden/i.test(html), '不得用裁切隐藏溢出');
  assert.ok(html.includes('44.7') && html.includes('%') && html.includes('96.4') && html.includes('kPa'));
  assert.ok(html.includes('rev-a-2') && html.includes('未调用在线模型') && html.includes('生成标识'));
  assert.ok(html.includes('单页') && html.includes('可打印'));
  const check = H.inspectInfographicOfflineExport(info);
  assert.equal(check.ok, true, `信息图回读校验应通过：${JSON.stringify(check.issues)}`);
  assert.deepEqual(check.checks, { chinese: true, sources: true, units: true, provenance: true, clipping: true });
  const prepared = H.prepareInfographicOfflineExport(info);
  assert.equal(prepared.ok, true);
  assert.ok(prepared.filename.endsWith('.html'));

  const badUnits = H.inspectInfographicOfflineExport(info, html.replace(/44\.7/g, '很多'));
  assert.equal(badUnits.checks.units, false);
  const badMark = H.inspectInfographicOfflineExport(info, html.replace(/未调用在线模型/g, '在线模型'));
  assert.equal(badMark.checks.provenance, false);
  const badText = H.inspectInfographicOfflineExport(info, html.replace('单页信息图', '\uFFFD\uFFFD\uFFFD'));
  assert.equal(badText.checks.chinese, false);
});

test('R7-2 阶段任务：真实阶段进度、取消保留临时副本、续做与删除临时副本', async () => {
  const H = await handoutLib();
  const { docs, chunks, checkedIds } = fixture();
  const created = H.createHandoutJobRecord('handout', checkedIds, {
    now: 5000,
    notebookId: 'nb-1',
    title: '逐页讲义 · 热压工艺良率记录',
  });
  let job = created.job;
  let temp = created.tempCopy;
  assert.equal(job.kind, 'handout');
  assert.equal(job.status, 'queued');
  assert.equal(job.stages.length, 4);
  assert.ok(job.stages.every((stage) => stage.status === 'pending' && stage.label.trim()));
  assert.equal(temp.jobId, job.id);
  assert.deepEqual(temp.completedStages, []);

  // 前两阶段真实执行
  let outcome = H.runHandoutStage(job, temp, docs, chunks, 5100);
  assert.equal(outcome.ok, true);
  job = outcome.job;
  temp = outcome.tempCopy;
  assert.deepEqual(temp.completedStages, ['collect_sources']);
  assert.match(job.stages[0].detail, /2 份资料/);
  outcome = H.runHandoutStage(job, temp, docs, chunks, 5200);
  assert.equal(outcome.ok, true);
  job = outcome.job;
  temp = outcome.tempCopy;
  assert.deepEqual(temp.completedStages, ['collect_sources', 'compose_pages']);
  assert.ok(temp.partialHandout && temp.partialHandout.pages.length === 4, '阶段中应有临时讲义副本');
  assert.equal(job.status, 'running');
  assert.equal(job.currentStageIndex, 2);

  // 取消：保留已完成阶段与临时副本，不改最终产物
  const cancelled = H.cancelHandoutJobState(job, temp, 5300);
  assert.equal(cancelled.job.status, 'cancelled');
  assert.equal(cancelled.tempCopy.id, temp.id);
  assert.deepEqual(cancelled.tempCopy.completedStages, ['collect_sources', 'compose_pages']);
  assert.ok(cancelled.tempCopy.partialHandout?.pages.length === 4);
  const resumedJob = H.resumeHandoutJobState(cancelled.job, 5400);
  assert.equal(resumedJob.status, 'queued');
  assert.equal(resumedJob.currentStageIndex, 2);
  assert.deepEqual(
    resumedJob.stages.filter((s) => s.status === 'done').map((s) => s.stage),
    ['collect_sources', 'compose_pages'],
  );

  outcome = H.runHandoutStage(resumedJob, cancelled.tempCopy, docs, chunks, 5500);
  assert.equal(outcome.ok, true);
  outcome = H.runHandoutStage(outcome.job, outcome.tempCopy, docs, chunks, 5600);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.job.status, 'completed');
  assert.ok(outcome.artifact, '完成后应返回最终讲义');
  assert.equal(outcome.artifact.pages.length, 4);
  assert.equal(outcome.artifact.selfCheck?.ok, true);
  assert.ok(outcome.job.stages.every((s) => s.status === 'done'));
  assert.ok(outcome.job.stages[3].detail.includes('中文'));

  // 删除临时副本不影响已保存成果
  const state = {
    handouts: [outcome.artifact],
    infographics: [],
    handoutJobs: [outcome.job],
    handoutTempCopies: [outcome.tempCopy],
  };
  const cleaned = H.deleteHandoutTempCopyState(state, outcome.job.id);
  assert.equal(cleaned.handoutJobs.length, 0);
  assert.equal(cleaned.handoutTempCopies.length, 0);
  assert.equal(cleaned.handouts.length, 1);
  assert.equal(cleaned.handouts[0].id, outcome.artifact.id);

  // 无勾选资料时阶段诚实失败并保留错误
  const empty = H.createHandoutJobRecord('infographic', [], { now: 6000, notebookId: 'nb-1', title: '单页信息图' });
  const fail = H.runHandoutStage(empty.job, empty.tempCopy, docs, chunks, 6100);
  assert.equal(fail.ok, false);
  assert.equal(fail.job.status, 'failed');
  assert.match(fail.job.error, /勾选|资料/);
  assert.equal(fail.tempCopy.completedStages.length, 0);

  // 归一化旧工作区：保留已有成果，把中断任务恢复为可续做状态
  const normalized = H.normalizeHandoutState({ handouts: [outcome.artifact] });
  assert.equal(normalized.handouts.length, 1);
  assert.deepEqual(normalized.infographics, []);
  assert.deepEqual(normalized.handoutJobs, []);
  assert.deepEqual(normalized.handoutTempCopies, []);
  const interrupted = H.normalizeHandoutState({
    handoutJobs: [{ ...outcome.job, status: 'running', stages: outcome.job.stages.map((s, i) => (i === 2 ? { ...s, status: 'running' } : s)) }],
    handoutTempCopies: [outcome.tempCopy],
  });
  assert.equal(interrupted.handoutJobs[0].status, 'cancelled');
  assert.equal(interrupted.handoutJobs[0].stages[2].status, 'pending');
});

test('R7-2 接线守卫：实验区与命令面板接入、独立标签、不挤占四格、不触网', () => {
  const handout = read('src/lib/handout.ts');
  const tabHandout = read('src/components/tabs/HandoutTab.tsx');
  const tabInfo = read('src/components/tabs/InfographicTab.tsx');
  const jobPanel = read('src/components/HandoutJobPanel.tsx');
  for (const [name, source] of [
    ['handout.ts', handout],
    ['HandoutTab.tsx', tabHandout],
    ['InfographicTab.tsx', tabInfo],
    ['HandoutJobPanel.tsx', jobPanel],
  ]) {
    for (const forbidden of ['fetch(', 'XMLHttpRequest', 'WebSocket', 'sendBeacon', 'http://', 'https://']) {
      assert.ok(!source.includes(forbidden), `${name} 不得包含网络调用或外链：${forbidden}`);
    }
  }
  for (const label of [
    '逐页讲义',
    '证据索引',
    '单页重做',
    '双栏讲义版',
    '边注工作纸版',
    '离线 HTML',
    'Markdown',
    '自检',
    '中文',
    '来源',
    '单位',
    '生成标识',
    '裁切',
  ]) {
    assert.ok((tabHandout + handout).includes(label), `逐页讲义链路缺少明示：${label}`);
  }
  for (const label of ['单页信息图', '可打印', '离线 HTML', '打印单页', '导出']) {
    assert.ok(tabInfo.includes(label), `信息图界面缺少明示：${label}`);
  }
  for (const label of ['生成', '取消', '续做', '删除临时副本', '阶段']) {
    assert.ok(jobPanel.includes(label), `阶段任务面板缺少明示：${label}`);
  }
  assert.ok(tabHandout.includes('data-handout-page'));
  assert.ok(tabHandout.includes('data-handout-redo-page'));
  assert.ok(tabHandout.includes('data-handout-layout'));
  assert.ok(tabHandout.includes('data-handout-check'));
  assert.ok(tabInfo.includes('data-infographic-sheet'));
  assert.ok(tabInfo.includes('data-infographic-print'));

  const right = read('src/components/RightPanel.tsx');
  const experiments = right.slice(right.indexOf('data-experiments'), right.indexOf('</details>',right.indexOf('data-experiments')));
  assert.ok(experiments.includes('generateHandout') && experiments.includes('逐页讲义'));
  assert.ok(experiments.includes('generateInfographic') && experiments.includes('单页信息图'));
  const palette = read('src/components/CommandPalette.tsx');
  assert.ok(palette.includes('generateHandout') && palette.includes('generateInfographic'));
  assert.ok(palette.includes('逐页讲义') && palette.includes('单页信息图'));

  const types = read('src/lib/types.ts');
  assert.ok(types.includes("'handout'") && types.includes("'infographic'"));
  assert.ok(types.includes("handout: '逐页讲义'") && types.includes("infographic: '单页信息图'"));
  const workbench = read('src/lib/workbench.ts');
  assert.ok(workbench.includes("handout: 'tab-handout'") && workbench.includes("infographic: 'tab-infographic'"));
  const center = read('src/components/CenterWorkbench.tsx');
  assert.ok(center.includes('HandoutTab') && center.includes('InfographicTab'));
  assert.ok(center.includes("activeTab.kind === 'handout'") && center.includes("activeTab.kind === 'infographic'"));
  assert.doesNotMatch(right.slice(0,right.indexOf('interface RightPanelProps')), /逐页讲义|单页信息图/, '不得挤占四格');

  const ctx = read('src/state/XunyeContext.tsx');
  for (const token of [
    'createHandoutJobRecord',
    'runHandoutStage',
    'generateHandout',
    'generateInfographic',
    'cancelHandoutJob',
    'resumeHandoutJob',
    'deleteHandoutTempCopy',
    'normalizeHandoutState',
  ]) {
    assert.ok(ctx.includes(token), `状态层缺少讲义阶段接线：${token}`);
  }
  const db = read('src/lib/db.ts');
  assert.ok(db.includes('normalizeHandoutState'));

  const css = read('src/styles/app.css');
  const start = css.indexOf('/* ============ R7-2 逐页讲义与单页信息图 ============ */');
  assert.ok(start >= 0, '缺少 R7-2 样式区块');
  const block = css.slice(start);
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, 'R7-2 样式不得出现令牌外硬编码颜色');
  assert.doesNotMatch(block, /font-size:\s*(?:[0-9]|1[01])(?:\.[0-9]+)?px/, 'R7-2 文字不得小于 12px');
});
