// R2 修订归属复修回归：
// 一、同名本地更新的新正文按实际来源与授权重新判定，不继承演示/已授权快照的公开身份；旧预览/导出复核；
// 二、同一来源连续四次改数（含改回旧值）每次真实修订都有独立身份，旧答/笔记/摘录/推演/归档按原版本回读。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRevisionUpdate,
  planSourceImport,
  sourceContentHash,
  upsertRevisionArchive,
} from '../src/lib/sourceImport.ts';
import {
  SOURCE_REVISION_UPDATE_REASON,
  sourceRevisionOf,
} from '../src/lib/sourceAnchor.ts';
import {
  buildCitationEvidence,
  resolveCitationEvidence,
} from '../src/lib/citation.ts';
import {
  buildReadonlyPack,
  buildReadonlyPackPreview,
  isPublicShareSource,
  renderReadonlyPackHtml,
  serializeReadonlyPack,
} from '../src/lib/readonlyPack.ts';
import {
  captureFreqDeduction,
  captureFreqDeduceForQuestion,
  freezeFreqDeduceScan,
  resolveFreqTraceTarget,
  scanFreqDeduceSource,
} from '../src/lib/freqDeduce.ts';
import {
  resolveNoteSource,
  sourceRefFromCitation,
  sourceRefFromExcerpt,
} from '../src/lib/noteProvenance.ts';
import { NotebookStore } from '../src/lib/db.ts';
import { FakeIndexedDB } from './helpers/fake-indexeddb.mjs';
import { admitCandidateToNotebook, getDiscoveryFixtures } from '../src/lib/discovery.ts';
import { getDemoSeeds } from '../src/lib/demo.ts';
import { NotebookBm25Index } from '../src/worker/indexer.ts';

const NB = 'nb-r2-attr';
const NB_OTHER = 'nb-r2-attr-other';
const LOCAL_MARKER = '本地覆写标记·赤岚柒号·不许公开';

function makeBlocks(segments) {
  let cursor = 0;
  const blocks = [];
  segments.forEach((item, index) => {
    if (index > 0) cursor += 2;
    const text = typeof item === 'string' ? item : item.text;
    const start = cursor;
    cursor += text.length;
    blocks.push({
      type: typeof item === 'string' ? 'p' : item.type ?? 'p',
      text,
      start,
      end: cursor,
    });
  });
  const readerText = blocks.map((b) => b.text).join('\n\n');
  return { blocks, readerText };
}

function makeDoc(overrides = {}, segments = ['筛查规则复盘笔记原始演示正文。']) {
  const { blocks, readerText } = makeBlocks(segments);
  return {
    id: 'doc-sample',
    title: '筛查规则复盘笔记',
    type: 'md',
    size: readerText.length,
    addedAt: 100,
    source: 'user',
    readerText,
    blocks,
    chunkCount: 1,
    charCount: readerText.length,
    ...overrides,
  };
}

function makeChunk(docId, text, order = 0, heading = '资料') {
  return {
    id: `${docId}:c${order}`,
    docId,
    order,
    heading,
    text,
    start: 0,
    end: text.length,
    terms: [],
  };
}

function incomingFor(title, type, text) {
  return {
    title,
    docType: type,
    size: text.length,
    readerText: text,
    blocks: makeBlocks(text.split('\n')).blocks,
    chunks: [makeChunk('doc-temp-probe', text)],
    rawText: type === 'csv' ? text : undefined,
  };
}

function workspaceWith(extra = {}) {
  return {
    checkedDocIds: [],
    readRanges: [],
    qaTurns: [],
    cards: [],
    excerpts: [],
    notes: [],
    handouts: [],
    infographics: [],
    videoOverviews: [],
    controlledExercises: [],
    outline: null,
    compare: null,
    sourceArchive: [],
    ...extra,
  };
}

function snapshotOf(docs, workspace = workspaceWith()) {
  return {
    notebook: { id: NB, name: '修订归属测试本', createdAt: 1, updatedAt: 1, isDefault: false, allowDemoSeed: false },
    docs,
    chunks: [],
    workspace,
  };
}

function applyUpdate(existing, title, type, text, notebookId, now) {
  return buildRevisionUpdate(existing, incomingFor(title, type, text), notebookId, now);
}

// ============ 一、修订归属与只读副本 ============

test('REPRO 同名本地更新：演示/发现区公开身份不随确认更新继承，只读副本默认不选中也不带出新正文', () => {
  const demoSeed = getDemoSeeds().find((seed) => seed.title === '筛查规则复盘笔记');
  assert.ok(demoSeed);
  const demoDoc = makeDoc(
    {
      id: 'demo-note',
      title: demoSeed.title,
      type: 'md',
      source: 'demo',
      revisionId: 'rev-demo-origin-1',
      revisionNo: 1,
    },
    [demoSeed.text],
  );
  assert.equal(isPublicShareSource(demoDoc), true, '未改动的演示资料应为可公开来源');

  const updatedText = `# 筛查规则复盘笔记\n\n${LOCAL_MARKER}。这份资料已由本地文件覆盖。`;
  const update = applyUpdate(demoDoc, demoSeed.title, 'md', updatedText, NB, 500);

  // 新正文实际来源是本地导入，不得继续标为演示；原来源与旧修订关联保留
  assert.equal(update.doc.source, 'user', '同名更新后的新正文应按用户导入资料处理');
  assert.equal(isPublicShareSource(update.doc, [update.archiveEntry]), false, '确认更新不等于同意公开');
  assert.equal(update.archiveEntry.sourceId, demoDoc.id, '同一来源 id 保留');
  assert.equal(update.archiveEntry.revisionNo, 1);
  assert.ok(update.archiveEntry.readerText.includes('筛查规则复盘笔记原始演示正文') || update.archiveEntry.readerText.includes('先把四个格子摆清楚'));
  assert.equal(update.doc.originSource, 'demo', '保留原来源关联');
  assert.equal(update.doc.previousRevision?.revisionId, 'rev-demo-origin-1', '保留与旧修订的关联');
  assert.equal(update.doc.previousRevision?.source, 'demo');

  const untouched = makeDoc({ id: 'demo-other', title: '普通公开演示', source: 'demo' }, ['公开可导出的演示段落。']);
  const ws = workspaceWith({ sourceArchive: [update.archiveEntry] });
  const snap = snapshotOf([update.doc, untouched], ws);

  const preview = buildReadonlyPackPreview(snap, { now: 1000 });
  const updatedOption = preview.sources.find((item) => item.id === update.doc.id);
  assert.ok(updatedOption && updatedOption.eligible === false, '更新后的来源不得默认可公开选中');
  assert.ok(updatedOption.reason && updatedOption.reason.includes('本地'), `排除原因需明示新正文按用户导入处理：${updatedOption.reason}`);
  assert.ok(!preview.selectedSources.includes(update.doc.id), '只读副本默认选中列表不得包含更新后的来源');
  assert.ok(preview.selectedSources.includes(untouched.id), '未改动的公开演示资料仍可导出');
  assert.ok(preview.excluded.sources.some((item) => item.id === update.doc.id), '剔除清单需列出更新后的来源');

  // 即使不选任何产物，下载的 JSON 与离线 HTML 也不得含新正文标记
  const built = buildReadonlyPack(snap, { now: 1000, selectedArtifactKeys: [] });
  assert.equal(built.ok, true, built.issues?.join('；'));
  const raw = serializeReadonlyPack(built.pack);
  const html = renderReadonlyPackHtml(built.pack);
  assert.ok(!raw.includes(LOCAL_MARKER), '只读包 JSON 不得带出同名更新后的新正文');
  assert.ok(!html.includes(LOCAL_MARKER), '离线只读 HTML 不得带出同名更新后的新正文');
  assert.ok(raw.includes(untouched.readerText), '正常公开材料仍能导出');
  assert.ok(built.pack.sources.every((src) => src.source === 'demo' || src.source === 'discovery'));

  // 只更新后的来源单独存在时：无可公开来源，不可构建
  const onlyUpdated = buildReadonlyPackPreview(snapshotOf([update.doc], ws), { now: 1001 });
  assert.equal(onlyUpdated.canBuild, false);
  assert.equal(onlyUpdated.selectedSources.length, 0);
});

test('REPRO 从发现区读完并勾选纳入的本地候选：同名更新后不再标为已授权公开快照', () => {
  const candidate = getDiscoveryFixtures().find((item) => item.id === 'disc-web-snapshot');
  assert.ok(candidate);
  const admitted = admitCandidateToNotebook(candidate, { fullTextReadAt: 10, checked: true }, { now: 20 });
  assert.equal(admitted.ok, true);
  assert.equal(admitted.doc.source, 'discovery');
  assert.equal(isPublicShareSource(admitted.doc), true, '已授权公开快照未改动前可公开');

  const newText = `工艺复核记录：抽检阈值与召回口径\n${LOCAL_MARKER}（本地文件新正文）。`;
  const update = applyUpdate(admitted.doc, candidate.title, 'md', newText, NB, 600);
  assert.equal(update.doc.source, 'user');
  assert.equal(update.doc.originSource, 'discovery');
  assert.equal(update.doc.previousRevision?.source, 'discovery');
  assert.equal(update.doc.previousRevision?.revisionId, admitted.doc.revisionId);
  assert.equal(isPublicShareSource(update.doc, [update.archiveEntry]), false);

  const snap = snapshotOf([update.doc], workspaceWith({ sourceArchive: [update.archiveEntry] }));
  const preview = buildReadonlyPackPreview(snap, { now: 1100 });
  const opt = preview.sources.find((item) => item.id === update.doc.id);
  assert.ok(opt && !opt.eligible && opt.reason && opt.reason.includes('本地'));
  assert.equal(preview.selectedSources.length, 0);
  assert.equal(preview.canBuild, false);
  const built = buildReadonlyPack(snap, { now: 1100 });
  assert.equal(built.ok, false);
  assert.ok(!JSON.stringify(built.preview).includes(LOCAL_MARKER));
});

test('REPRO 可疑旧记录无法确认授权时排除并明示，不改写原记录；普通用户文件仍排除', () => {
  // 旧版 bug 形态：source 仍为 demo/discovery，revisionNo>1，revisionId 为内容哈希格式
  const suspiciousDemo = makeDoc(
    {
      id: 'legacy-demo',
      title: '旧演示记录',
      source: 'demo',
      revisionNo: 2,
      revisionId: 'rev-0123456789abcdef',
    },
    [`旧版本地覆写痕迹 ${LOCAL_MARKER}`],
  );
  const suspiciousDiscovery = makeDoc(
    {
      id: 'legacy-disc',
      title: '旧快照记录',
      source: 'discovery',
      revisionNo: 3,
      revisionId: 'rev-fedcba9876543210',
    },
    [`旧快照本地覆写 ${LOCAL_MARKER}`],
  );
  const normalDemo = makeDoc({ id: 'normal-demo', title: '正常演示', source: 'demo', revisionNo: 1 }, ['正常公开段落。']);
  const normalDiscovery = makeDoc(
    { id: 'normal-disc', title: '正常快照', source: 'discovery', revisionNo: 1, revisionId: 'rev-disc-1' },
    ['正常授权快照段落。'],
  );
  const userDoc = makeDoc({ id: 'user-doc', title: '普通用户文件', source: 'user' }, [`普通用户私人正文 ${LOCAL_MARKER}`]);

  const docs = [suspiciousDemo, suspiciousDiscovery, normalDemo, normalDiscovery, userDoc];
  const before = JSON.parse(JSON.stringify(docs));

  assert.equal(isPublicShareSource(suspiciousDemo), false, '旧演示记录无法确认授权应排除');
  assert.equal(isPublicShareSource(suspiciousDiscovery), false, '旧快照记录无法确认授权应排除');
  assert.equal(isPublicShareSource(normalDemo), true);
  assert.equal(isPublicShareSource(normalDiscovery), true);
  assert.equal(isPublicShareSource(userDoc), false);

  const ws = workspaceWith();
  const preview = buildReadonlyPackPreview(snapshotOf(docs, ws), { now: 1200 });
  for (const id of [suspiciousDemo.id, suspiciousDiscovery.id]) {
    const opt = preview.sources.find((item) => item.id === id);
    assert.ok(opt && !opt.eligible);
    assert.ok(opt.reason && (opt.reason.includes('旧记录') || opt.reason.includes('无法确认')), `须明示无法确认授权：${opt.reason}`);
    assert.ok(preview.excluded.sources.some((item) => item.id === id && (item.reason.includes('旧记录') || item.reason.includes('无法确认'))));
  }
  const userOpt = preview.sources.find((item) => item.id === userDoc.id);
  assert.ok(userOpt && !userOpt.eligible);
  assert.deepEqual(preview.selectedSources.slice().sort(), [normalDemo.id, normalDiscovery.id].sort());

  const built = buildReadonlyPack(snapshotOf(docs, ws), { now: 1200 });
  assert.equal(built.ok, true, built.issues?.join('；'));
  const raw = serializeReadonlyPack(built.pack);
  const html = renderReadonlyPackHtml(built.pack);
  assert.ok(!raw.includes(LOCAL_MARKER) && !html.includes(LOCAL_MARKER));
  assert.ok(!built.pack.sources.some((src) => src.id === suspiciousDemo.id || src.id === suspiciousDiscovery.id || src.id === userDoc.id));
  assert.deepEqual(docs, before, '只读副本分类与导出不得改动原记录');
});

test('REPRO 派生产物引用更新后的来源或旧修订时被剔除，正常公开产物仍能导出', () => {
  const publicDoc = makeDoc({ id: 'pub-doc', title: '公开讲义来源', source: 'demo', revisionId: 'rev-pub-1', revisionNo: 1 }, ['公开原文第一段。']);
  const updatedText = `公开原文第一段。\n${LOCAL_MARKER}`;
  const update = applyUpdate(publicDoc, publicDoc.title, 'md', updatedText, NB, 700);
  const evidenceOld = {
    index: 1,
    docId: publicDoc.id,
    docTitle: publicDoc.title,
    revisionId: 'rev-pub-1',
    revisionNo: 1,
    heading: '公开原文',
    chunkId: `${publicDoc.id}:c0`,
    locator: '第 1 段',
    quote: '公开原文第一段。',
  };
  const handout = {
    id: 'handout-1',
    title: '引用旧公开修订的讲义',
    createdAt: 10,
    updatedAt: 20,
    provenance: 'local_compose',
    layout: 'paper-classic',
    pages: [{ id: 'p1', pageNo: 1, kicker: '导读', title: '旧页', lead: '旧导语', blocks: [{ id: 'b1', heading: '旧块', body: '旧正文' }] }],
    evidence: [evidenceOld],
  };
  const freshEvidence = { ...evidenceOld, docId: 'pub-other', docTitle: '另一公开资料', revisionId: 'rev-pub-2', chunkId: 'pub-other:c0' };
  const handoutFresh = {
    id: 'handout-2',
    title: '引用另一公开资料的讲义',
    createdAt: 11,
    updatedAt: 21,
    provenance: 'local_compose',
    layout: 'paper-classic',
    pages: [{ id: 'p2', pageNo: 1, kicker: '导读', title: '新页', lead: '新导语', blocks: [{ id: 'b2', heading: '新块', body: '新正文' }] }],
    evidence: [freshEvidence],
  };
  const otherPublic = makeDoc({ id: 'pub-other', title: '另一公开资料', source: 'demo', revisionId: 'rev-pub-2', revisionNo: 1 }, ['另一份公开原文。']);
  const ws = workspaceWith({ handouts: [handout, handoutFresh], sourceArchive: [update.archiveEntry] });
  const snap = snapshotOf([update.doc, otherPublic], ws);
  const preview = buildReadonlyPackPreview(snap, {
    now: 1300,
    selectedSourceIds: [update.doc.id, otherPublic.id],
    selectedArtifactKeys: ['handout:handout-1', 'handout:handout-2'],
  });
  const oldArt = preview.artifacts.find((item) => item.key === 'handout:handout-1');
  assert.ok(oldArt && !oldArt.eligible, '引用已更新来源的旧产物不得入选');
  const goodArt = preview.artifacts.find((item) => item.key === 'handout:handout-2');
  assert.ok(goodArt && goodArt.eligible, '引用正常公开来源的产物仍可导出');
  assert.ok(preview.selectedArtifacts.includes('handout:handout-2'));
  assert.ok(!preview.selectedArtifacts.includes('handout:handout-1'));
  const built = buildReadonlyPack(snap, {
    now: 1300,
    selectedSourceIds: [update.doc.id, otherPublic.id],
    selectedArtifactKeys: ['handout:handout-1', 'handout:handout-2'],
  });
  assert.equal(built.ok, true, built.issues?.join('；'));
  const raw = serializeReadonlyPack(built.pack);
  assert.ok(!raw.includes(LOCAL_MARKER));
  assert.ok(raw.includes('引用另一公开资料的讲义'));
});

// ============ 二、连续修订身份与旧版回读 ============

test('REPRO 连续四次改数 406→781→406→652：每次真实修订独立身份，归档不覆盖，旧答/旧笔记按 v1 回读', () => {
  const mk = (n) => `青岚校准记录中，七号瓶的净装量是 ${n} 毫升。这个记录使用甲组的蓝色瓶签。`;
  let doc = makeDoc({ id: 'doc-qinglan', title: '青岚校准', type: 'txt' }, [mk(406)]);
  const v1 = doc;
  const v1Rev = sourceRevisionOf(v1);
  const oldChunk = makeChunk(v1.id, v1.readerText);
  const built = buildCitationEvidence(v1, NB, { start: 0, end: v1.readerText.length }, { chunkId: oldChunk.id, query: '净装量是多少毫升' });
  assert.ok(built);
  const oldCitation = {
    index: 1,
    chunkId: oldChunk.id,
    docId: v1.id,
    docTitle: v1.title,
    heading: v1.title,
    text: v1.readerText,
    anchor: built.anchor,
    snapshot: built.snapshot,
    docType: 'txt',
    revisionNo: 1,
    locator: built.locator,
  };
  const oldNoteRef = sourceRefFromCitation(oldCitation, [v1], NB, 300);
  assert.equal(oldNoteRef.revisionNo, 1);

  let archive = [];
  const revisions = [v1];
  const order = [781, 406, 652];
  for (let i = 0; i < order.length; i += 1) {
    const nextText = mk(order[i]);
    const update = applyUpdate(doc, doc.title, 'txt', nextText, NB, 400 + i * 100);
    archive = upsertRevisionArchive(archive, update.archiveEntry);
    doc = update.doc;
    revisions.push(doc);
  }

  // 每次真实修订有独立身份，v3 与 v1 改回同值也不得碰撞
  const ids = revisions.map((item) => sourceRevisionOf(item).revisionId);
  assert.equal(new Set(ids).size, 4, `四次修订标识必须互不相同：${JSON.stringify(ids)}`);
  assert.notEqual(ids[2], ids[0], '改回旧值仍须保留不同的修订身份');
  assert.notEqual(ids[3], ids[2]);
  assert.deepEqual(revisions.map((item) => sourceRevisionOf(item).revisionNo), [1, 2, 3, 4]);
  assert.ok(revisions[3].readerText.includes('652'));

  // 每次更新保留上一版归档，v1 归档条目独立保留不被 v3 覆盖
  assert.equal(archive.length, 3, `应保留 v1/v2/v3 三条归档，实际 ${archive.length}`);
  const archV1 = archive.find((item) => item.revisionNo === 1);
  const archV2 = archive.find((item) => item.revisionNo === 2);
  const archV3 = archive.find((item) => item.revisionNo === 3);
  assert.ok(archV1 && archV2 && archV3);
  assert.ok(archV1.readerText.includes('406'));
  assert.ok(archV2.readerText.includes('781'));
  assert.ok(archV3.readerText.includes('406'));
  assert.notEqual(archV1.revisionId, archV3.revisionId);
  assert.equal(archV1.reason, SOURCE_REVISION_UPDATE_REASON);
  assert.ok(archive.every((item) => item.sourceId === v1.id));

  // 终版 v4：第一问与旧笔记仍按 v1 回读 406，不跳 v3/v4
  const docs = [doc];
  const archivedCitation = resolveCitationEvidence(oldCitation, { notebookId: NB, docs, validIndices: [1], archive });
  assert.equal(archivedCitation.ok, true);
  assert.equal(archivedCitation.mode, 'archived', '旧答应回读保留的 v1 归档');
  assert.equal(archivedCitation.revisionNo, 1);
  assert.equal(archivedCitation.revisionId, v1Rev.revisionId);
  assert.ok(archivedCitation.quote.includes('406'));
  assert.ok(!archivedCitation.quote.includes('781') && !archivedCitation.quote.includes('652'));

  const noteRes = resolveNoteSource(oldNoteRef, { notebookId: NB, docs, archive });
  assert.equal(noteRes.ok, true);
  assert.equal(noteRes.kind, 'archived');
  assert.equal(noteRes.archive.revisionNo, 1);
  assert.equal(noteRes.archive.revisionId, v1Rev.revisionId);
  assert.ok(noteRes.archive.readerText.includes('406'));
  assert.ok(!noteRes.archive.readerText.includes('781') && !noteRes.archive.readerText.includes('652'));

  // 旧摘录同样按保存时修订回读 v1，不随当前版切换
  const oldExcerpt = {
    id: 'ex-old',
    docId: v1.id,
    docTitle: v1.title,
    text: v1.readerText,
    chunkId: oldChunk.id,
    anchor: built.anchor,
    quote: v1.readerText,
    snapshotText: v1.readerText,
    revisionId: v1Rev.revisionId,
    revisionNo: 1,
    createdAt: 301,
    origin: 'selection',
    provenance: 'excerpt',
  };
  const oldExcerptRef = sourceRefFromExcerpt(oldExcerpt, doc, NB, 301);
  assert.equal(oldExcerptRef.revisionNo, 1);
  const excerptRes = resolveNoteSource(oldExcerptRef, { notebookId: NB, docs, archive });
  assert.equal(excerptRes.kind, 'archived');
  assert.equal(excerptRes.archive.revisionNo, 1);
  assert.ok(excerptRes.archive.readerText.includes('406') && !excerptRes.archive.readerText.includes('652'));

  // 只到 v3 时：第一问也不能认成当前 v3
  const docsV3 = [revisions[2]];
  const archiveV3 = [archV1, archV2];
  const atV3 = resolveCitationEvidence(oldCitation, { notebookId: NB, docs: docsV3, validIndices: [1], archive: archiveV3 });
  assert.equal(atV3.mode, 'archived');
  assert.equal(atV3.revisionNo, 1, 'v3 时第一问仍应回读 v1，而不是误认当前 v3');
  const noteAtV3 = resolveNoteSource(oldNoteRef, { notebookId: NB, docs: docsV3, archive: archiveV3 });
  assert.equal(noteAtV3.kind, 'archived');
  assert.equal(noteAtV3.archive.revisionNo, 1);
  assert.equal(noteAtV3.archive.revisionId, v1Rev.revisionId);

  // 新问只查当前版 v4
  const index = new NotebookBm25Index();
  index.addDoc(NB, doc.id, [makeChunk(doc.id, doc.readerText)]);
  assert.equal(index.search(NB, '406', [doc.id], 8).length, 0);
  assert.equal(index.search(NB, '781', [doc.id], 8).length, 0);
  const hits = index.search(NB, '652', [doc.id], 8);
  assert.ok(hits.length >= 1 && hits.every((hit) => hit.text.includes('652')));

  // 未改动的当前版重导仍去重；改回原值不与旧版混淆
  assert.equal(planSourceImport({ title: doc.title, docType: 'txt', readerText: doc.readerText }, docs).kind, 'duplicate');
  assert.equal(planSourceImport({ title: doc.title, docType: 'txt', readerText: mk(406) }, docs).kind, 'conflict');
  assert.notEqual(sourceContentHash(mk(406)), sourceContentHash(mk(652)));
});

test('REPRO 缺少可靠旧版时明确提示，不冒认当前版或其他修订', () => {
  const mk = (n) => `青岚校准记录中，七号瓶的净装量是 ${n} 毫升。`;
  const v1 = makeDoc({ id: 'doc-missing-arch', title: '青岚校准', type: 'txt' }, [mk(406)]);
  const v1Rev = sourceRevisionOf(v1);
  const built = buildCitationEvidence(v1, NB, { start: 0, end: v1.readerText.length }, { chunkId: 'doc-missing-arch:c0', query: '净装量' });
  const citation = {
    index: 1,
    chunkId: 'doc-missing-arch:c0',
    docId: v1.id,
    docTitle: v1.title,
    heading: v1.title,
    text: v1.readerText,
    anchor: built.anchor,
    snapshot: built.snapshot,
    docType: 'txt',
    revisionNo: 1,
    locator: built.locator,
  };
  const noteRef = sourceRefFromCitation(citation, [v1], NB, 300);

  let doc = v1;
  let archive = [];
  // v2 为另一来源修订内容；故意把 v1 归档丢失，只留一份 revisionNo 不匹配的旧记录
  const update = applyUpdate(doc, doc.title, 'txt', mk(652), NB, 500);
  doc = update.doc;
  const wrongArchive = [{ ...update.archiveEntry, revisionNo: 9, revisionId: v1Rev.revisionId, readerText: mk(999) }];

  // 归档条目修订号与保存时不一致 → 不冒认它
  const citationRes = resolveCitationEvidence(citation, { notebookId: NB, docs: [doc], validIndices: [1], archive: wrongArchive });
  assert.equal(citationRes.ok, true);
  assert.equal(citationRes.canJump, false, '旧版不可靠时不得跳转到任何版本');
  assert.equal(citationRes.mode, 'snapshot');
  assert.ok(citationRes.quote.includes('406'));
  assert.ok(!citationRes.quote.includes('999') && !citationRes.quote.includes('652'));

  const noteRes = resolveNoteSource(noteRef, { notebookId: NB, docs: [doc], archive: wrongArchive });
  assert.equal(noteRes.ok, true);
  assert.equal(noteRes.kind, 'snapshot', '不可靠归档不得被当成旧版全文');
  assert.equal(noteRes.quote.includes('406'), true);
  assert.ok(!('archive' in noteRes));
  assert.match(noteRes.message, /不会误跳新版|快照/);

  // 完全没有归档：明确显示快照/缺口，不跳当前版
  const noArchiveCitation = resolveCitationEvidence(citation, { notebookId: NB, docs: [doc], validIndices: [1] });
  assert.equal(noArchiveCitation.mode, 'snapshot');
  assert.equal(noArchiveCitation.canJump, false);
  assert.match(noArchiveCitation.message, /快照/);
  const noArchiveNote = resolveNoteSource(noteRef, { notebookId: NB, docs: [doc] });
  assert.equal(noArchiveNote.kind, 'snapshot');

  // 跨学习本：不认别的本里的归档
  const otherArchive = [{ ...update.archiveEntry, notebookId: NB_OTHER, revisionId: v1Rev.revisionId, revisionNo: 1, readerText: mk(406) }];
  const crossNote = resolveNoteSource(noteRef, { notebookId: NB, docs: [doc], archive: otherArchive });
  assert.notEqual(crossNote.kind, 'live');
  assert.equal('archive' in crossNote, false);
});

test('REPRO CSV 百格连续改数：旧问冻结来源与旧笔记按原修订回读，新问只读当前版', () => {
  const csv = (id) =>
    ['编号,批次,风险分,真实问题,规则提醒', `${id},甲,3,是,是`, '2,甲,1,否,否', '3,乙,4,是,是', '4,乙,2,否,否'].join('\n');
  let doc = makeDoc({ id: 'doc-grid', title: '抽检校准表', type: 'csv' }, [csv(406)]);
  doc = { ...doc, rawText: csv(406), chunkCount: 1 };
  const scan1 = scanFreqDeduceSource([doc], [doc.id]);
  assert.equal(scan1.status, 'ready', `初始 CSV 应可推演：${JSON.stringify(scan1)}`);
  const frozenTurn1 = captureFreqDeduceForQuestion([doc], [doc.id], 1000);
  assert.equal(frozenTurn1.status, 'ready');
  const oldSource = frozenTurn1.source;
  const oldRevision = sourceRevisionOf(doc);
  assert.equal(oldSource.revisionId, oldRevision.revisionId);
  const capture = captureFreqDeduction(frozenTurn1, NB, 1001);
  assert.ok(capture);
  const oldNoteRef = capture.sourceRef;
  assert.ok(oldNoteRef.revisionId === oldRevision.revisionId);

  // 四次导入：406→781→406→652（改编号数值，不破坏百格可推演性）
  let archive = [];
  const revisions = [doc];
  for (let i = 0; i < [781, 406, 652].length; i += 1) {
    const n = [781, 406, 652][i];
    const text = csv(n);
    const incoming = incomingFor(doc.title, 'csv', text);
    incoming.rawText = text;
    const update = buildRevisionUpdate(doc, incoming, NB, 1100 + i * 100);
    archive = upsertRevisionArchive(archive, update.archiveEntry);
    doc = { ...update.doc, rawText: text };
    revisions.push(doc);
  }
  const ids = revisions.map((item) => sourceRevisionOf(item).revisionId);
  assert.equal(new Set(ids).size, 4, 'CSV 每次修订也须独立身份');
  assert.equal(archive.length, 3);
  assert.ok(archive.find((item) => item.revisionNo === 1)?.readerText.includes('406,'));
  assert.ok(archive.find((item) => item.revisionNo === 3)?.readerText.includes('406,'));

  // v3 时旧问冻结来源不能认成当前 v3
  const traceAtV3 = resolveFreqTraceTarget(oldSource, [revisions[2]]);
  assert.equal(traceAtV3.status, 'gone', 'v3 与 v1 数值相同也不能把旧问认成当前版');
  if (traceAtV3.status === 'gone') {
    assert.equal(traceAtV3.reason, 'revision_changed');
    assert.ok(traceAtV3.message.includes('v1'));
  }

  // 终版 v4：旧笔记按 v1 归档回读 406 原表，不含 652
  const noteRes = resolveNoteSource(oldNoteRef, { notebookId: NB, docs: [doc], archive });
  assert.equal(noteRes.kind, 'archived');
  assert.equal(noteRes.archive.revisionNo, 1);
  assert.equal(noteRes.archive.revisionId, oldRevision.revisionId);
  assert.ok(noteRes.archive.readerText.includes('406,') && !noteRes.archive.readerText.includes('652,'));

  // 旧推演摘录也按保存时修订回读 v1 原表
  const oldDeductionExcerptRef = { ...oldNoteRef, quote: '推演摘录快照', snapshotText: '推演摘录快照' };
  const deductionExcerptRes = resolveNoteSource(oldDeductionExcerptRef, { notebookId: NB, docs: [doc], archive });
  assert.equal(deductionExcerptRes.kind, 'archived');
  assert.equal(deductionExcerptRes.archive.revisionNo, 1);
  assert.ok(deductionExcerptRes.archive.readerText.includes('406,'));

  // 新问只读当前版 652
  const scanNow = scanFreqDeduceSource([doc], [doc.id]);
  assert.equal(scanNow.status, 'ready');
  assert.equal(scanNow.source.revisionId, ids[3]);
  assert.notEqual(scanNow.source.revisionId, oldSource.revisionId);
  assert.ok(scanNow.source.observations[0].quote.includes('652') || doc.readerText.includes('652,'));
  const traceAtV4 = resolveFreqTraceTarget(oldSource, [doc]);
  assert.equal(traceAtV4.status, 'gone');

  // 冻结帮助函数也能独立冻结新问，且跨本不串用其他学习本的归档
  const frozenNew = freezeFreqDeduceScan(scanNow, [doc], 2000);
  assert.equal(frozenNew.status, 'ready');
  assert.equal(frozenNew.source.revisionId, ids[3]);
  const otherNotebookArchive = archive.map((item) => ({ ...item, notebookId: NB_OTHER }));
  const cross = resolveNoteSource(oldNoteRef, { notebookId: NB, docs: [doc], archive: otherNotebookArchive });
  assert.notEqual(cross.kind, 'live');
  assert.notEqual(cross.kind, 'archived');
  assert.equal('archive' in cross, false);
});

test('另测四个不同值 310→880→415→597：四次真实修订身份独立，旧版逐条保留且新问只查当前版', () => {
  const mk = (n) => `白榆复核记录中，五号罐的余量是 ${n} 克。`;
  let doc = makeDoc({ id: 'doc-baiyu', title: '白榆复核', type: 'txt' }, [mk(310)]);
  const v1 = doc;
  const built = buildCitationEvidence(v1, NB, { start: 0, end: v1.readerText.length }, { chunkId: 'doc-baiyu:c0', query: '余量' });
  const v1Citation = {
    index: 1,
    chunkId: 'doc-baiyu:c0',
    docId: v1.id,
    docTitle: v1.title,
    heading: v1.title,
    text: v1.readerText,
    anchor: built.anchor,
    snapshot: built.snapshot,
    docType: 'txt',
    revisionNo: 1,
    locator: built.locator,
  };
  let archive = [];
  const revisions = [doc];
  const values = [880, 415, 597];
  for (let i = 0; i < values.length; i += 1) {
    const update = applyUpdate(doc, doc.title, 'txt', mk(values[i]), NB, 2000 + i * 100);
    archive = upsertRevisionArchive(archive, update.archiveEntry);
    doc = update.doc;
    revisions.push(doc);
  }
  const ids = revisions.map((item) => sourceRevisionOf(item).revisionId);
  assert.equal(new Set(ids).size, 4, `四个不同值也须四次独立修订身份：${JSON.stringify(ids)}`);
  assert.deepEqual(revisions.map((item) => sourceRevisionOf(item).revisionNo), [1, 2, 3, 4]);
  assert.equal(archive.length, 3);
  assert.deepEqual(
    archive.map((item) => item.revisionNo).sort(),
    [1, 2, 3],
  );
  assert.ok(archive.find((item) => item.revisionNo === 1).readerText.includes('310'));
  assert.ok(archive.find((item) => item.revisionNo === 2).readerText.includes('880'));
  assert.ok(archive.find((item) => item.revisionNo === 3).readerText.includes('415'));
  assert.ok(doc.readerText.includes('597'));

  // 终版 v4：v1 旧答仍回读 v1（310），不会因保留归档误认中途版本
  const oldRes = resolveCitationEvidence(v1Citation, { notebookId: NB, docs: [doc], validIndices: [1], archive });
  assert.equal(oldRes.mode, 'archived');
  assert.equal(oldRes.revisionNo, 1);
  assert.ok(oldRes.quote.includes('310'));
  assert.ok(!oldRes.quote.includes('880') && !oldRes.quote.includes('415') && !oldRes.quote.includes('597'));

  // 新问只查当前版 597
  const index = new NotebookBm25Index();
  index.addDoc(NB, doc.id, [makeChunk(doc.id, doc.readerText)]);
  assert.equal(index.search(NB, '310', [doc.id], 8).length, 0);
  assert.equal(index.search(NB, '880', [doc.id], 8).length, 0);
  assert.equal(index.search(NB, '415', [doc.id], 8).length, 0);
  const hits = index.search(NB, '597', [doc.id], 8);
  assert.ok(hits.length >= 1 && hits.every((hit) => hit.text.includes('597')));
});

test('刷新与跨本持久化：修订归属字段、独立修订身份与旧版归档回读不串本', async () => {
  const factory = new FakeIndexedDB();
  const dbName = `xunye-r2-attr-db-${Date.now()}`;
  const store = new NotebookStore({ name: dbName, factory });
  try {
    await store.migrate();
    await store.createNotebook('归属持久本A', { id: 'nb-attr-a' });
    await store.createNotebook('归属持久本B', { id: 'nb-attr-b' });
    const demoText = '筛查规则复盘笔记原始公开演示正文。';
    const demoDoc = makeDoc(
      {
        id: 'demo-note',
        title: '筛查规则复盘笔记',
        source: 'demo',
        revisionId: 'rev-demo-1',
        revisionNo: 1,
        publicShare: { authorized: true, basis: 'preset_demo', revisionId: 'rev-demo-1' },
      },
      [demoText],
    );
    await store.saveDocWithChunks(demoDoc, [makeChunk(demoDoc.id, demoText)], 'nb-attr-a');
    // 另一学习本保留同名公开演示资料，验证跨本不串用
    await store.saveDocWithChunks(demoDoc, [makeChunk(demoDoc.id, demoText)], 'nb-attr-b');

    const localText = `筛查规则复盘笔记\n\n${LOCAL_MARKER}`;
    const update = applyUpdate(demoDoc, demoDoc.title, 'md', localText, 'nb-attr-a', 3000);
    await store.saveDocWithChunks(update.doc, update.chunks, 'nb-attr-a');
    await store.saveWorkspace(
      { ...(await store.loadWorkspace('nb-attr-a')), sourceArchive: [update.archiveEntry] },
      'nb-attr-a',
    );
    await store.close();

    const reopened = new NotebookStore({ name: dbName, factory });
    try {
      const docsA = await reopened.getDocs('nb-attr-a');
      const docsB = await reopened.getDocs('nb-attr-b');
      const wsA = await reopened.loadWorkspace('nb-attr-a');
      assert.equal(docsA.length, 1);
      assert.equal(docsA[0].source, 'user');
      assert.equal(docsA[0].originSource, 'demo');
      assert.equal(docsA[0].previousRevision?.revisionId, 'rev-demo-1');
      assert.equal(docsA[0].previousRevision?.source, 'demo');
      assert.equal(docsA[0].publicShare, undefined, '刷新后不得恢复旧公开授权');
      assert.equal(sourceRevisionOf(docsA[0]).revisionNo, 2);
      assert.notEqual(sourceRevisionOf(docsA[0]).revisionId, 'rev-demo-1');
      assert.equal(isPublicShareSource(docsA[0], wsA.sourceArchive), false);
      assert.equal(wsA.sourceArchive.length, 1);
      assert.equal(wsA.sourceArchive[0].sourceKind, 'demo');
      assert.equal(wsA.sourceArchive[0].originSource, 'demo');
      assert.ok(wsA.sourceArchive[0].readerText.includes('原始公开演示正文'));
      assert.ok(!wsA.sourceArchive[0].readerText.includes(LOCAL_MARKER));
      assert.equal(sourceRevisionOf(docsA[0]).revisionId, update.doc.revisionId);

      // 另一学习本同名资料仍为未改动公开演示，不因 A 本修订被改写
      assert.equal(docsB.length, 1);
      assert.equal(docsB[0].source, 'demo');
      assert.equal(docsB[0].revisionId, 'rev-demo-1');
      assert.equal(docsB[0].readerText.includes('原始公开演示正文'), true);
      assert.equal(isPublicShareSource(docsB[0], []), true);
    } finally {
      await reopened.close();
    }
  } finally {
    await store.close().catch(() => {});
  }
});
