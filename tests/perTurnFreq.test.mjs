// R4-1 局部修复回归：每一问的百格推演冻结提问时来源与独立参数；旧记录缺快照明示缺口。
// 仅使用仓库内合成 CSV 文本与本地 FakeIndexedDB，不联网、不读取仓外资料。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  captureFreqDeduceForQuestion,
  captureFreqDeduction,
  resolveFreqTraceTarget,
  resolveQuestionFreqDeduce,
  resetQaTurnFreqDeduce,
  updateQaTurnFreqDeduce,
  updateQuestionFreqDeduce,
} from '../src/lib/freqDeduce.ts';
import {
  formatNoteEntryBlock,
  makeHypothesisEntry,
  resolveNoteSource,
} from '../src/lib/noteProvenance.ts';
import { createDefaultWorkspace } from '../src/lib/types.ts';
import { FakeIndexedDB } from './helpers/fake-indexeddb.mjs';
import { NotebookStore } from '../src/lib/db.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const YUNZHAN_CSV = `等级,真实问题（枚）,非真实问题（枚）,规则提醒
1,1,17,否
2,2,13,否
3,3,11,否
4,4,8,否
5,6,5,是
6,7,3,是
7,8,2,是
8,9,1,是
`;

const JIWAN_CSV = `等级,真实问题（件）,非真实问题（件）,规则提醒
1,7,60,否
2,2,18,否
3,1,12,是
`;

function makeCsvDoc({ id, title, text = '' }) {
  return {
    id,
    title,
    type: 'csv',
    size: text.length,
    addedAt: 1,
    source: 'user',
    readerText: text,
    blocks: [],
    chunkCount: 0,
    charCount: text.length,
    rawText: text,
  };
}

function yunDoc() {
  return makeCsvDoc({ id: 'doc-yun', title: '云栈分层', text: YUNZHAN_CSV });
}

function jiDoc() {
  return makeCsvDoc({ id: 'doc-ji', title: '霁湾频数', text: JIWAN_CSV });
}

function makeTurn(id, question, freqDeduce) {
  return {
    id,
    question,
    createdAt: 1,
    mode: 'local_retrieval',
    hits: [],
    ...(freqDeduce ? { freqDeduce } : {}),
  };
}

test('R4-1 修复正例：提问时冻结来源、单位与原值，切换勾选后旧问不跟着变', () => {
  const yun = yunDoc();
  const ji = jiDoc();
  const beforeYun = JSON.stringify(yun);
  const beforeJi = JSON.stringify(ji);
  const docs = [yun, ji];

  const q1 = captureFreqDeduceForQuestion(docs, [yun.id], 1000);
  assert.equal(q1.status, 'ready');
  assert.equal(q1.source.docTitle, '云栈分层');
  assert.equal(q1.source.unit, '枚');
  assert.equal(q1.source.revisionNo, 1);
  assert.equal(q1.source.baseline, 5);
  assert.equal(q1.threshold, 5);
  const q1View = resolveQuestionFreqDeduce(q1);
  assert.equal(q1View.status, 'ready');
  assert.equal(q1View.view.isHypothesis, false);
  assert.equal(q1View.view.active.precisionText, '73.2%');
  assert.equal(q1View.view.active.recallText, '75.0%');
  assert.deepEqual(q1View.view.grid.counts, { hit: 30, fp: 11, unreminded: 59 });
  assert.equal(q1View.view.original.precisionText, '73.2%');
  assert.equal(q1View.view.original.recallText, '75.0%');
  assert.equal(q1View.view.source.observations.length, 16);
  assert.ok(q1View.view.source.observations.every((obs) => obs.unit === '枚'));

  // 只勾霁湾，不再提问：第一问仍按云栈冻结快照计算
  const q2 = captureFreqDeduceForQuestion(docs, [ji.id], 2000);
  assert.equal(q2.status, 'ready');
  assert.equal(q2.source.docTitle, '霁湾频数');
  assert.equal(q2.source.unit, '件');
  assert.equal(q2.source.baseline, 3);
  const q2Base = resolveQuestionFreqDeduce(q2);
  assert.equal(q2Base.status, 'ready');
  assert.equal(q2Base.view.active.precisionText, '7.7%');
  assert.equal(q2Base.view.active.recallText, '10.0%');
  const q1Still = resolveQuestionFreqDeduce(q1);
  assert.equal(q1Still.status, 'ready');
  assert.equal(q1Still.source.docId, 'doc-yun');
  assert.equal(q1Still.source.unit, '枚');
  assert.equal(q1Still.view.active.precisionText, '73.2%');
  assert.equal(q1Still.view.active.recallText, '75.0%');

  // 第二问调到 2：9.1% / 30.0%，第一问不受影响
  const q2At2 = updateQuestionFreqDeduce(q2, 2, 2500);
  assert.equal(q2At2.status, 'ready');
  const q2At2View = resolveQuestionFreqDeduce(q2At2);
  assert.equal(q2At2View.status, 'ready');
  assert.equal(q2At2View.view.threshold, 2);
  assert.equal(q2At2View.view.active.precisionText, '9.1%');
  assert.equal(q2At2View.view.active.recallText, '30.0%');
  assert.equal(q2At2View.view.original.precisionText, '7.7%');
  assert.equal(q2At2View.view.original.recallText, '10.0%');
  const q1AfterQ2 = resolveQuestionFreqDeduce(q1);
  assert.equal(q1AfterQ2.status, 'ready');
  assert.equal(q1AfterQ2.view.threshold, 5);
  assert.equal(q1AfterQ2.view.active.precisionText, '73.2%');

  // 第一问把 5 调到 6：80.0% / 60.0%，第二问保持 2 的 9.1% / 30.0%
  const q1At6 = updateQuestionFreqDeduce(q1, 6, 3000);
  assert.equal(q1At6.status, 'ready');
  const q1At6View = resolveQuestionFreqDeduce(q1At6);
  assert.equal(q1At6View.status, 'ready');
  assert.equal(q1At6View.view.isHypothesis, true);
  assert.equal(q1At6View.view.threshold, 6);
  assert.equal(q1At6View.view.conditionText, '等级 ≥ 6 才提醒');
  assert.equal(q1At6View.view.active.precisionText, '80.0%');
  assert.equal(q1At6View.view.active.recallText, '60.0%');
  assert.equal(q1At6View.view.original.precisionText, '73.2%');
  assert.equal(q1At6View.view.original.recallText, '75.0%');
  assert.equal(q1At6View.view.active.unit, '枚');
  assert.equal(q1At6View.source.docTitle, '云栈分层');
  const q2AfterQ1 = resolveQuestionFreqDeduce(q2At2);
  assert.equal(q2AfterQ1.status, 'ready');
  assert.equal(q2AfterQ1.view.threshold, 2);
  assert.equal(q2AfterQ1.view.active.precisionText, '9.1%');
  assert.equal(q2AfterQ1.view.active.recallText, '30.0%');
  assert.equal(q2AfterQ1.source.docTitle, '霁湾频数');

  // 复原第一问只影响第一问
  const turns = [
    makeTurn('q1', '云栈分层的阈值如何影响命中率和召回率？请作百格推演。', q1At6),
    makeTurn('q2', '按霁湾频数的阈值推演百格。', q2At2),
  ];
  const resetQ1 = resetQaTurnFreqDeduce(turns, 'q1', 4000);
  assert.notEqual(resetQ1, turns);
  assert.equal(resetQ1[0].freqDeduce.threshold, 5);
  assert.equal(resolveQuestionFreqDeduce(resetQ1[0].freqDeduce).view.active.precisionText, '73.2%');
  assert.equal(resolveQuestionFreqDeduce(resetQ1[0].freqDeduce).view.active.recallText, '75.0%');
  assert.equal(resetQ1[1], turns[1], '复原第一问不应重建或影响第二问');
  assert.equal(resetQ1[1].freqDeduce.threshold, 2);
  assert.equal(resolveQuestionFreqDeduce(resetQ1[1].freqDeduce).view.active.precisionText, '9.1%');
  assert.equal(resolveQuestionFreqDeduce(resetQ1[1].freqDeduce).view.active.recallText, '30.0%');

  // 原文未被改写
  assert.equal(JSON.stringify(yun), beforeYun);
  assert.equal(JSON.stringify(ji), beforeJi);
});

test('R4-1 修复正例：两问共用同一文件，各问独立保存阈值，改一问或复原都不影响另一问', () => {
  const yun = yunDoc();
  const docs = [yun];
  const q1 = captureFreqDeduceForQuestion(docs, [yun.id], 1000);
  const q2 = captureFreqDeduceForQuestion(docs, [yun.id], 1001);
  assert.equal(q1.status, 'ready');
  assert.equal(q2.status, 'ready');
  assert.notEqual(q1, q2);
  assert.equal(q1.source.docId, q2.source.docId);

  const turns = [makeTurn('q1', '第一问', q1), makeTurn('q2', '第二问', q2)];
  const movedQ1 = updateQaTurnFreqDeduce(turns, 'q1', 6, 2000);
  assert.notEqual(movedQ1, turns);
  assert.equal(movedQ1[0].freqDeduce.threshold, 6);
  assert.equal(resolveQuestionFreqDeduce(movedQ1[0].freqDeduce).view.active.precisionText, '80.0%');
  assert.equal(movedQ1[1], turns[1], '只更新第一问时第二问对象应保持不变');
  assert.equal(resolveQuestionFreqDeduce(movedQ1[1].freqDeduce).view.threshold, 5);
  assert.equal(resolveQuestionFreqDeduce(movedQ1[1].freqDeduce).view.active.precisionText, '73.2%');

  const movedQ2 = updateQaTurnFreqDeduce(movedQ1, 'q2', 7, 2100);
  assert.equal(movedQ2[0], movedQ1[0], '只更新第二问时第一问对象应保持不变');
  assert.equal(resolveQuestionFreqDeduce(movedQ2[0].freqDeduce).view.active.precisionText, '80.0%');
  assert.equal(resolveQuestionFreqDeduce(movedQ2[1].freqDeduce).view.threshold, 7);
  assert.equal(resolveQuestionFreqDeduce(movedQ2[1].freqDeduce).view.active.precisionText, '85.0%');
  assert.equal(resolveQuestionFreqDeduce(movedQ2[1].freqDeduce).view.active.recallText, '42.5%');

  const resetQ2 = resetQaTurnFreqDeduce(movedQ2, 'q2', 2200);
  assert.equal(resetQ2[0], movedQ2[0]);
  assert.equal(resetQ2[0].freqDeduce.threshold, 6);
  assert.equal(resetQ2[1].freqDeduce.threshold, 5);
  assert.equal(resolveQuestionFreqDeduce(resetQ2[1].freqDeduce).view.active.precisionText, '73.2%');
});

test('R4-1 反例：全取消勾选与同名改数重导都不改旧问，追溯不跳到同名新文件', () => {
  const yun = yunDoc();
  const oldQ1 = captureFreqDeduceForQuestion([yun], [yun.id], 1000);
  const oldQ1At6 = updateQuestionFreqDeduce(oldQ1, 6, 1500);
  const oldSource = oldQ1.source;

  // 全部取消勾选：新问捕获为 none，但旧问仍显示提问时的云栈原值
  const none = captureFreqDeduceForQuestion([yun], [], 2000);
  assert.equal(none.status, 'none');
  assert.equal(resolveQuestionFreqDeduce(none).status, 'gap');
  const stillReady = resolveQuestionFreqDeduce(oldQ1At6);
  assert.equal(stillReady.status, 'ready');
  assert.equal(stillReady.view.active.precisionText, '80.0%');
  assert.equal(stillReady.view.active.recallText, '60.0%');
  assert.equal(stillReady.source.unit, '枚');

  // 同名改数重导：新文件获得新 docId 与新修订，旧问保持旧版本、旧数字与旧单位
  const yunChanged = makeCsvDoc({
    id: 'doc-yun-reimport',
    title: '云栈分层',
    text: `等级,真实问题（枚）,非真实问题（枚）,规则提醒
1,1,7,否
2,2,3,否
3,3,1,否
4,4,8,否
5,16,5,是
6,17,3,是
7,18,2,是
8,19,1,是
`,
  });
  const newQ = captureFreqDeduceForQuestion([yunChanged], [yunChanged.id], 3000);
  assert.equal(newQ.status, 'ready');
  assert.notEqual(newQ.source.docId, oldSource.docId);
  assert.notEqual(newQ.source.revisionId, oldSource.revisionId);
  assert.notEqual(newQ.source.total, oldSource.total);
  const oldStill = resolveQuestionFreqDeduce(oldQ1At6);
  assert.equal(oldStill.status, 'ready');
  assert.equal(oldStill.source.docId, oldSource.docId);
  assert.equal(oldStill.source.revisionId, oldSource.revisionId);
  assert.equal(oldStill.source.docTitle, '云栈分层');
  assert.equal(oldStill.source.unit, '枚');
  assert.equal(oldStill.view.active.precisionText, '80.0%');
  assert.equal(oldStill.view.active.recallText, '60.0%');

  // 追溯：同名新文件 id 不同，不得匹配；同 id 改内容按修订变化处理
  const traceMissing = resolveFreqTraceTarget(oldSource, [yunChanged]);
  assert.equal(traceMissing.status, 'gone');
  assert.equal(traceMissing.reason, 'missing');
  assert.equal(traceMissing.revisionId, oldSource.revisionId);
  assert.ok(traceMissing.message.includes('同名新文件'));

  const yunSameIdEdited = makeCsvDoc({ id: 'doc-yun', title: '云栈分层', text: YUNZHAN_CSV.replace('5,6,5,是', '5,16,5,是') });
  const traceEdited = resolveFreqTraceTarget(oldSource, [yunSameIdEdited]);
  assert.equal(traceEdited.status, 'gone');
  assert.equal(traceEdited.reason, 'revision_changed');
  assert.ok(traceEdited.message.includes('修订'));

  // 保存引用：保留旧版 sourceId/revisionId，且按该版本解析时不会落到同名新文件
  const captured = captureFreqDeduction(oldQ1At6, 'nb-old', 4000);
  assert.ok(captured);
  assert.equal(captured.sourceRef.sourceId, oldSource.docId);
  assert.equal(captured.sourceRef.revisionId, oldSource.revisionId);
  assert.equal(captured.sourceRef.revisionNo, 1);
  assert.equal(captured.sourceRef.docTitle, '云栈分层');
  assert.equal(captured.sourceRef.docType, 'csv');
  const resolvedRef = resolveNoteSource(captured.sourceRef, {
    notebookId: 'nb-old',
    docs: [yunChanged],
    archive: [],
  });
  assert.equal(resolvedRef.ok, true);
  assert.equal(resolvedRef.kind, 'snapshot');
  assert.notEqual(resolvedRef.kind, 'live');
  assert.ok(resolvedRef.message.includes('同名'));
  assert.ok(resolvedRef.quote.includes('云栈分层'));
});

test('R4-1 反例：旧记录缺分问快照、版本不一致或冻结内容不完整时明示缺口，不自动套用当前勾选', () => {
  const legacy = resolveQuestionFreqDeduce(undefined);
  assert.equal(legacy.status, 'gap');
  assert.equal(legacy.reason, 'legacy');
  assert.ok(legacy.message.includes('无法可靠还原'));
  assert.ok(legacy.message.includes('未改用当前勾选资料'));
  assert.ok(legacy.message.includes('同名新文件'));
  assert.equal(resolveQuestionFreqDeduce({ status: 'none', capturedAt: 1 }).status, 'gap');

  const q1 = captureFreqDeduceForQuestion([yunDoc()], ['doc-yun'], 1000);
  const staleCalculator = { ...q1, calculatorVersion: 'xunye-freq-deduce/0.9.0' };
  const stale = resolveQuestionFreqDeduce(staleCalculator);
  assert.equal(stale.status, 'gap');
  assert.equal(stale.reason, 'unreadable');
  assert.equal(captureFreqDeduction(staleCalculator, 'nb', 2000), null);

  const brokenSource = {
    ...q1,
    source: { ...q1.source, total: 999 },
  };
  const broken = resolveQuestionFreqDeduce(brokenSource);
  assert.equal(broken.status, 'gap');
  assert.equal(broken.reason, 'unreadable');

  const badThreshold = { ...q1, threshold: 999 };
  const bad = resolveQuestionFreqDeduce(badThreshold);
  assert.equal(bad.status, 'gap');
  assert.equal(bad.reason, 'unreadable');
});

test('R4-1 保存正例：存笔记/摘录内容保留云栈原版本、单位枚、原值与本次假设', () => {
  const q1 = captureFreqDeduceForQuestion([yunDoc()], ['doc-yun'], 1000);
  const q1At6 = updateQuestionFreqDeduce(q1, 6, 1500);
  const capture = captureFreqDeduction(q1At6, 'nb-save', 2000);
  assert.ok(capture);
  assert.equal(capture.isHypothesis, true);
  assert.equal(capture.conditionText, '等级 ≥ 6 才提醒');
  assert.equal(capture.sourceDocId, q1.source.docId);
  assert.equal(capture.sourceDocTitle, '云栈分层');
  assert.equal(capture.sourceRevisionId, q1.source.revisionId);
  assert.equal(capture.sourceRevisionNo, 1);
  assert.equal(capture.sourceDocType, 'csv');

  assert.ok(capture.originalText.includes('原记录基准（等级 ≥ 5 才提醒）'));
  assert.ok(capture.originalText.includes('命中率 73.2%'));
  assert.ok(capture.originalText.includes('召回率 75.0%'));
  assert.ok(capture.originalText.includes('命中 30 枚'));
  assert.ok(capture.hypothesisText.includes('等级 ≥ 6 才提醒 条件下'));
  assert.ok(capture.hypothesisText.includes('命中率 80.0%'));
  assert.ok(capture.hypothesisText.includes('召回率 60.0%'));
  assert.ok(capture.hypothesisText.includes('命中 24 枚'));

  assert.equal(capture.originalSnapshot.unit, '枚');
  assert.equal(capture.originalSnapshot.threshold, 5);
  assert.equal(capture.originalSnapshot.precision, '73.2%');
  assert.equal(capture.originalSnapshot.recall, '75.0%');
  assert.equal(capture.originalSnapshot.sourceDocTitle, '云栈分层');
  assert.equal(capture.originalSnapshot.sourceRevisionId, q1.source.revisionId);
  assert.equal(capture.hypothesisSnapshot.unit, '枚');
  assert.equal(capture.hypothesisSnapshot.threshold, 6);
  assert.equal(capture.hypothesisSnapshot.precision, '80.0%');
  assert.equal(capture.hypothesisSnapshot.recall, '60.0%');
  assert.equal(capture.hypothesisSnapshot.sourceRevisionId, q1.source.revisionId);
  assert.equal(capture.sourceRef.revisionId, q1.source.revisionId);
  assert.equal(capture.sourceRef.revisionNo, 1);
  assert.equal(capture.sourceRef.notebookId, 'nb-save');
  assert.ok(capture.sourceRef.snapshotText.includes('枚'));
  assert.ok(capture.sourceRef.snapshotText.includes('73.2%'));
  assert.ok(capture.sourceRef.snapshotText.includes('80.0%'));

  const entry = makeHypothesisEntry({
    isHypothesis: capture.isHypothesis,
    originalText: capture.originalText,
    conditionText: capture.conditionText,
    hypothesisText: capture.hypothesisText,
    calculatorVersion: capture.calculatorVersion,
    originalSnapshot: capture.originalSnapshot,
    hypothesisSnapshot: capture.hypothesisSnapshot,
    sourceRefs: [capture.sourceRef],
    sourceDocId: capture.sourceDocId,
    sourceRevisionId: capture.sourceRevisionId,
    sourceDocTitle: capture.sourceDocTitle,
    now: capture.now,
    origin: 'deduction',
  });
  assert.equal(entry.kind, 'hypothesis');
  assert.equal(entry.hypothesis.isHypothesis, true);
  assert.equal(entry.hypothesis.sourceDocTitle, '云栈分层');
  assert.equal(entry.hypothesis.sourceRevisionId, q1.source.revisionId);
  assert.equal(entry.hypothesis.originalSnapshot.unit, '枚');
  assert.equal(entry.hypothesis.hypothesisSnapshot.threshold, 6);
  assert.equal(entry.hypothesis.hypothesisSnapshot.precision, '80.0%');
  assert.equal(entry.sourceRefs[0].revisionId, q1.source.revisionId);
  const block = formatNoteEntryBlock(entry);
  for (const piece of ['《云栈分层》', 'v1', '枚', '73.2%', '75.0%', '80.0%', '60.0%', '等级 ≥ 6 才提醒', '等级 ≥ 5 才提醒']) {
    assert.ok(block.includes(piece), `笔记块应保留 ${piece}：${block}`);
  }
});

test('R4-1 持久化正例：两问冻结快照与独立阈值写入 IndexedDB，刷新与切本返回仍各自保留；旧笔记与旧记录不动', async () => {
  const factory = new FakeIndexedDB();
  const store = new NotebookStore({ name: 'xunye-r41-perturn', factory });
  try {
    const yun = yunDoc();
    const ji = jiDoc();
    await store.createNotebook('甲本', { id: 'nb-a', now: 10 });
    await store.createNotebook('乙本', { id: 'nb-b', now: 11 });

    const wsA = createDefaultWorkspace(10);
    const q1 = captureFreqDeduceForQuestion([yun, ji], [yun.id], 1000);
    const q2 = updateQuestionFreqDeduce(
      captureFreqDeduceForQuestion([yun, ji], [ji.id], 1001),
      2,
      1002,
    );
    const wsATurns = [
      makeTurn('q1', '云栈分层的阈值如何影响命中率和召回率？请作百格推演。', updateQuestionFreqDeduce(q1, 6, 1003)),
      makeTurn('q2', '按霁湾频数的阈值推演百格。', q2),
      makeTurn('legacy', '旧记录无分问快照', undefined),
    ];
    wsA.qaTurns = wsATurns;
    wsA.notes = [
      {
        id: 'note-old',
        title: '旧笔记',
        body: '旧笔记正文保持原样',
        createdAt: 1,
        updatedAt: 1,
        entries: [{ id: 'ne-old', kind: 'handwritten', text: '旧笔记正文保持原样', createdAt: 1, origin: 'manual', provenance: 'handwritten' }],
      },
    ];
    wsA.excerpts = [
      {
        id: 'exc-old',
        docId: 'doc-yun',
        docTitle: '云栈分层',
        chunkId: null,
        text: '旧摘录保持原样',
        createdAt: 1,
      },
    ];
    wsA.derived = { grid100: { threshold: 4, updatedAt: 1 } };
    await store.saveWorkspace(wsA, 'nb-a');

    const wsB = createDefaultWorkspace(11);
    const qb = captureFreqDeduceForQuestion([ji], [ji.id], 2000);
    wsB.qaTurns = [makeTurn('qb', '乙本霁湾提问', qb)];
    await store.saveWorkspace(wsB, 'nb-b');

    // 切到乙本再切回甲本：刷新/重开学习本后仍保留各自快照与阈值
    await store.switchBoundaryNotebook('nb-b');
    const loadedB = await store.loadWorkspace('nb-b');
    assert.equal(loadedB.qaTurns.length, 1);
    const bResolved = resolveQuestionFreqDeduce(loadedB.qaTurns[0].freqDeduce);
    assert.equal(bResolved.status, 'ready');
    assert.equal(bResolved.source.docTitle, '霁湾频数');
    assert.equal(bResolved.view.active.precisionText, '7.7%');

    await store.switchBoundaryNotebook('nb-a');
    const loadedA = await store.loadWorkspace('nb-a');
    assert.equal(loadedA.qaTurns.length, 3);
    const loadedQ1 = resolveQuestionFreqDeduce(loadedA.qaTurns[0].freqDeduce);
    const loadedQ2 = resolveQuestionFreqDeduce(loadedA.qaTurns[1].freqDeduce);
    assert.equal(loadedQ1.status, 'ready');
    assert.equal(loadedQ1.source.docTitle, '云栈分层');
    assert.equal(loadedQ1.source.unit, '枚');
    assert.equal(loadedQ1.view.threshold, 6);
    assert.equal(loadedQ1.view.active.precisionText, '80.0%');
    assert.equal(loadedQ1.view.active.recallText, '60.0%');
    assert.equal(loadedQ2.status, 'ready');
    assert.equal(loadedQ2.source.docTitle, '霁湾频数');
    assert.equal(loadedQ2.source.unit, '件');
    assert.equal(loadedQ2.view.threshold, 2);
    assert.equal(loadedQ2.view.active.precisionText, '9.1%');
    assert.equal(loadedQ2.view.active.recallText, '30.0%');

    const loadedLegacy = resolveQuestionFreqDeduce(loadedA.qaTurns[2].freqDeduce);
    assert.equal(loadedLegacy.status, 'gap');
    assert.equal(loadedLegacy.reason, 'legacy');

    // 旧笔记、旧摘录、旧 grid100 数据原样保留，未被本轮修复改写或清空
    assert.equal(loadedA.notes[0].body, '旧笔记正文保持原样');
    assert.equal(loadedA.excerpts[0].text, '旧摘录保持原样');
    assert.deepEqual(loadedA.derived.grid100, { threshold: 4, updatedAt: 1 });
  } finally {
    await store.close();
  }
});

test('R4-1 边界：问答组件只接收本问快照，不扫描当前勾选资料或全局阈值', () => {
  const context = read('src/state/XunyeContext.tsx');
  const qaTab = read('src/components/tabs/QaTab.tsx');
  const component = read('src/components/FrequencyDeduce.tsx');
  assert.ok(context.includes('freezeFreqDeduceScan(freqScan, docsAtSend, sentAt)'));
  assert.ok(qaTab.includes('<FrequencyDeduce turn={turn} />'));
  assert.equal(component.includes('scanFreqDeduceSource'), false);
  assert.equal(component.includes('ws.checkedDocIds'), false);
  assert.equal(component.includes('ws.derived'), false);
  assert.equal(component.includes('resolveFreqThreshold'), false);
  assert.equal(component.includes('writeFreqDeductionState'), false);
  assert.ok(component.includes('updateQaTurnFreqDeduce'));
  assert.ok(component.includes('resetQaTurnFreqDeduce'));
});
