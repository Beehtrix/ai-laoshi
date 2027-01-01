// R2 资料修订回归：本册内容去重、同名改数差异确认、同一来源保留 v1 追加 v2、
// 旧答/笔记/旧推演按原修订回读，新检索只命中最新版，且跨学习本隔离。
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeIndexedDB } from './helpers/fake-indexeddb.mjs';
import {
  buildRevisionUpdate,
  buildTextDiff,
  planSourceImport,
  sourceContentHash,
  upsertRevisionArchive,
} from '../src/lib/sourceImport.ts';
import {
  SOURCE_REVISION_UPDATE_REASON,
  revisionIdForRevision,
  sourceRevisionOf,
} from '../src/lib/sourceAnchor.ts';
import {
  buildCitationEvidence,
  resolveCitationEvidence,
} from '../src/lib/citation.ts';
import { NotebookStore } from '../src/lib/db.ts';
import { resolveNoteSource, sourceRefFromCitation } from '../src/lib/noteProvenance.ts';
import { resolveFreqTraceTarget } from '../src/lib/freqDeduce.ts';
import { NotebookBm25Index } from '../src/worker/indexer.ts';

const NB = 'nb-r2';
const NB_OTHER = 'nb-r2-other';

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

function makeDoc(overrides = {}, segments = ['青帆容量记录中，七号瓶的净装量是 731 毫升。']) {
  const { blocks, readerText } = makeBlocks(segments);
  return {
    id: 'doc-qingfan',
    title: '青帆容量',
    type: 'txt',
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

function makeChunk(docId, text, order = 0, heading = '青帆容量') {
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

test('导入判定：本册同内容同/异名去重，同名改数冲突，多份同名不自动合并', () => {
  const oldText = '青帆容量记录中，七号瓶的净装量是 731 毫升。';
  const newText = '青帆容量记录中，七号瓶的净装量是 842 毫升。';
  const doc = makeDoc({}, [oldText]);
  const docs = [doc];

  assert.equal(sourceContentHash(oldText), sourceContentHash(`${oldText}`));
  assert.notEqual(sourceContentHash(oldText), sourceContentHash(newText));

  const same = planSourceImport(
    { title: '青帆容量', docType: 'txt', readerText: oldText },
    docs,
  );
  assert.equal(same.kind, 'duplicate');
  assert.equal(same.existing.id, doc.id);

  // 换文件名但内容完全一样：仍然去重，不新建来源与检索条目
  const renamed = planSourceImport(
    { title: '青帆容量-副本', docType: 'txt', readerText: oldText },
    docs,
  );
  assert.equal(renamed.kind, 'duplicate');
  assert.equal(renamed.existing.id, doc.id);

  // 同名但数字变了：必须进入差异确认，不能静默覆盖
  const changed = planSourceImport(
    { title: '青帆容量', docType: 'txt', readerText: newText },
    docs,
  );
  assert.equal(changed.kind, 'conflict');
  assert.equal(changed.existing.id, doc.id);

  // 不同名字、不同内容：普通新来源
  const fresh = planSourceImport(
    { title: '其他资料', docType: 'txt', readerText: newText },
    docs,
  );
  assert.equal(fresh.kind, 'new');

  // 跨本隔离：其他学习本里的同名资料不参与本册判断
  const blank = planSourceImport(
    { title: '青帆容量', docType: 'txt', readerText: newText },
    [],
  );
  assert.equal(blank.kind, 'new');

  // 既有同名多份旧数据：不自动挑选、合并或删除
  const legacyTwins = [doc, makeDoc({ id: 'doc-qingfan-old-copy' }, [oldText + '另一份。'])];
  const ambiguous = planSourceImport(
    { title: '青帆容量', docType: 'txt', readerText: newText },
    legacyTwins,
  );
  assert.equal(ambiguous.kind, 'ambiguous');
  assert.equal(ambiguous.existing.length, 2);
});

test('差异预览：只标出改动行与改动数字，未改行保持原文', () => {
  const oldText = [
    '第一行保持原样。',
    '青帆容量记录中，七号瓶的净装量是 731 毫升。',
    '末行保持原样。',
  ].join('\n');
  const newText = [
    '第一行保持原样。',
    '青帆容量记录中，七号瓶的净装量是 842 毫升。',
    '末行保持原样。',
  ].join('\n');
  const diff = buildTextDiff(oldText, newText);
  assert.equal(diff.changedRows, 1);
  assert.equal(diff.removedRows, 0);
  assert.equal(diff.addedRows, 0);
  assert.equal(diff.rows.filter((row) => row.kind === 'same').length, 2);
  const changed = diff.rows.find((row) => row.kind === 'changed');
  assert.ok(changed);
  const oldRemoved = changed.oldSegments.filter((seg) => seg.kind === 'removed').map((seg) => seg.text).join('');
  const newAdded = changed.newSegments.filter((seg) => seg.kind === 'added').map((seg) => seg.text).join('');
  assert.equal(oldRemoved, '731');
  assert.equal(newAdded, '842');
  const oldKept = changed.oldSegments.filter((seg) => seg.kind === 'same').map((seg) => seg.text).join('');
  assert.ok(oldKept.includes('青帆容量记录中'));
  assert.ok(oldKept.includes('毫升'));

  // 换一组数字并交换大小次序：918 → 254 同样能定位差异
  const swapped = buildTextDiff('校准值 918 毫升。', '校准值 254 毫升。');
  assert.equal(swapped.changedRows, 1);
  const swappedChanged = swapped.rows.find((row) => row.kind === 'changed');
  assert.equal(
    swappedChanged.oldSegments.filter((seg) => seg.kind === 'removed').map((seg) => seg.text).join(''),
    '918',
  );
  assert.equal(
    swappedChanged.newSegments.filter((seg) => seg.kind === 'added').map((seg) => seg.text).join(''),
    '254',
  );

  // 整段删除/新增也能识别
  const removed = buildTextDiff('甲\n乙', '甲');
  assert.equal(removed.removedRows, 1);
  const added = buildTextDiff('甲', '甲\n乙');
  assert.equal(added.addedRows, 1);
});

test('修订更新：同一来源保留 v1 历史并追加 v2，块归属改回同一来源', () => {
  const oldText = '青帆容量记录中，七号瓶的净装量是 731 毫升。这个记录使用甲组的蓝色瓶签。';
  const newText = '青帆容量记录中，七号瓶的净装量是 842 毫升。这个记录使用甲组的蓝色瓶签。';
  const existing = makeDoc({}, [oldText]);
  const oldRevision = sourceRevisionOf(existing);
  const incoming = {
    title: '青帆容量',
    docType: 'txt',
    size: newText.length,
    readerText: newText,
    blocks: makeBlocks([newText]).blocks,
    chunks: [makeChunk('doc-temp-probe', newText)],
    rawText: undefined,
  };
  const now = 2026;
  const update = buildRevisionUpdate(existing, incoming, NB, now);
  assert.equal(update.doc.id, existing.id);
  assert.equal(update.doc.title, '青帆容量');
  assert.equal(update.doc.revisionNo, 2);
  assert.equal(update.doc.revisionId, revisionIdForRevision(existing.id, newText, 2));
  assert.notEqual(update.doc.revisionId, oldRevision.revisionId);
  assert.ok(update.doc.readerText.includes('842'));
  assert.ok(!update.doc.readerText.includes('731'));
  assert.equal(update.chunks.length, 1);
  assert.equal(update.chunks[0].docId, existing.id);
  assert.equal(update.chunks[0].id, `${existing.id}:c0`);
  assert.ok(update.chunks[0].text.includes('842'));

  assert.equal(update.archiveEntry.sourceId, existing.id);
  assert.equal(update.archiveEntry.revisionId, oldRevision.revisionId);
  assert.equal(update.archiveEntry.revisionNo, 1);
  assert.equal(update.archiveEntry.reason, SOURCE_REVISION_UPDATE_REASON);
  assert.ok(update.archiveEntry.readerText.includes('731'));
  assert.ok(!update.archiveEntry.readerText.includes('842'));

  // 不篡改原对象和原版本记录
  assert.ok(existing.readerText.includes('731'));
  assert.equal(sourceRevisionOf(existing).revisionNo, 1);
  assert.equal(incoming.chunks[0].docId, 'doc-temp-probe');

  // 若笔记/摘录此前已保存同一修订的归档，更新时提升该条目标记而不是丢弃或重复堆积
  const earlier = {
    ...update.archiveEntry,
    key: update.archiveEntry.key,
    reason: 'note_entry_saved',
    archivedAt: 150,
    notebookName: '测试学习本',
  };
  const promoted = upsertRevisionArchive([earlier], update.archiveEntry);
  assert.equal(promoted.length, 1);
  assert.equal(promoted[0].reason, SOURCE_REVISION_UPDATE_REASON);
  assert.equal(promoted[0].notebookName, '测试学习本');
  assert.equal(promoted[0].revisionId, oldRevision.revisionId);
  assert.ok(promoted[0].readerText.includes('731'));
});

test('旧答、笔记、旧推演按原修订回读；新检索只命中最新版且不串本', () => {
  const sentenceOld = '青帆容量记录中，七号瓶的净装量是 731 毫升。';
  const sentenceNew = '青帆容量记录中，七号瓶的净装量是 842 毫升。';
  const oldText = `${sentenceOld}这个记录使用甲组的蓝色瓶签。`;
  const newText = `${sentenceNew}这个记录使用甲组的蓝色瓶签。`;
  const existing = makeDoc({}, [oldText]);
  const oldChunks = [makeChunk(existing.id, oldText)];
  const oldRevision = sourceRevisionOf(existing);

  const built = buildCitationEvidence(
    existing,
    NB,
    { start: 0, end: oldText.length },
    { query: '净装量是多少毫升', chunkId: oldChunks[0].id },
  );
  assert.ok(built);
  assert.ok(built.anchor.quote.includes('731'));
  const oldCitation = {
    index: 1,
    chunkId: oldChunks[0].id,
    docId: existing.id,
    docTitle: existing.title,
    heading: existing.title,
    text: oldText,
    anchor: built.anchor,
    snapshot: built.snapshot,
    docType: 'txt',
    revisionNo: 1,
    locator: built.locator,
  };
  const oldNoteRef = sourceRefFromCitation(oldCitation, [existing], NB, 300);
  assert.equal(oldNoteRef.revisionId, oldRevision.revisionId);
  assert.equal(oldNoteRef.revisionNo, 1);
  assert.ok(oldNoteRef.quote.includes('731'));

  const incoming = {
    title: '青帆容量',
    docType: 'txt',
    size: newText.length,
    readerText: newText,
    blocks: makeBlocks([newText]).blocks,
    chunks: [makeChunk('doc-temp-probe2', newText)],
  };
  const update = buildRevisionUpdate(existing, incoming, NB, 400);
  const archive = [update.archiveEntry];
  const docs = [update.doc];

  // 不传归档时保留原快照行为，不误跳新版
  const snapshotOnly = resolveCitationEvidence(oldCitation, {
    notebookId: NB,
    docs,
    validIndices: [1],
  });
  assert.equal(snapshotOnly.mode, 'snapshot');
  assert.equal(snapshotOnly.canJump, false);
  assert.ok(snapshotOnly.quote.includes('731'));

  // 传入归档时，旧答角标可回读上一版本 v1，且明示上一版本
  const archived = resolveCitationEvidence(oldCitation, {
    notebookId: NB,
    docs,
    validIndices: [1],
    archive,
  });
  assert.equal(archived.ok, true);
  assert.equal(archived.mode, 'archived');
  assert.equal(archived.canJump, true);
  assert.equal(archived.revisionNo, 1);
  assert.match(archived.versionLabel, /^v1 · rev-/);
  assert.ok(archived.quote.includes('731'));
  assert.match(archived.message, /上一版本/);
  assert.ok(archived.statusLabel.includes('上一版本'));

  // 旧笔记按原修订回读 v1 原文，不跳新版
  const noteRes = resolveNoteSource(oldNoteRef, {
    notebookId: NB,
    docs,
    archive,
  });
  assert.equal(noteRes.ok, true);
  assert.equal(noteRes.kind, 'archived');
  assert.equal(noteRes.archive.revisionNo, 1);
  assert.ok(noteRes.quote.includes('731'));
  assert.ok(noteRes.archive.readerText.includes('731'));
  assert.ok(!noteRes.archive.readerText.includes('842'));
  assert.match(noteRes.message, /旧版 v1/);

  // 旧推演只认提问时冻结的 docId + revisionId，不跳新版
  const oldFreqSource = {
    docId: existing.id,
    docTitle: existing.title,
    docType: 'txt',
    revisionId: oldRevision.revisionId,
    revisionNo: 1,
  };
  const target = resolveFreqTraceTarget(oldFreqSource, docs);
  assert.equal(target.status, 'gone');
  assert.equal(target.reason, 'revision_changed');
  assert.match(target.message, /已修订/);
  assert.ok(target.message.includes('v1'));

  // 检索索引：同一来源 id 重建为最新版后，旧数字不再命中，新数字命中
  const index = new NotebookBm25Index();
  index.addDoc(NB, existing.id, oldChunks);
  index.addDoc(NB_OTHER, existing.id, oldChunks);
  index.addDoc(NB, update.doc.id, update.chunks);
  const oldHits = index.search(NB, '731', [existing.id], 8);
  assert.equal(oldHits.length, 0);
  const newHits = index.search(NB, '842', [existing.id], 8);
  assert.ok(newHits.length >= 1);
  assert.ok(newHits.every((hit) => hit.docId === existing.id && hit.text.includes('842')));
  assert.ok(!newHits.some((hit) => hit.text.includes('731')));
  // 其他学习本的同 id 旧索引不受影响
  const otherOldHits = index.search(NB_OTHER, '731', [existing.id], 8);
  assert.ok(otherOldHits.length >= 1);
  assert.ok(otherOldHits[0].text.includes('731'));
});

test('持久化：更新后刷新只读最新版块，旧修订归档随学习本保留，跨本数据不动', async () => {
  const factory = new FakeIndexedDB();
  const dbName = `xunye-r2-rev-${Date.now()}`;
  const store = new NotebookStore({ name: dbName, factory });
  try {
    await store.migrate();
    await store.createNotebook('R2 修订本', { id: 'nb-r2' });
    await store.createNotebook('R2 隔离本', { id: 'nb-r2-other' });
    const oldText = '青帆容量记录中，七号瓶的净装量是 731 毫升。';
    const newText = '青帆容量记录中，七号瓶的净装量是 842 毫升。';
    const oldDoc = makeDoc({ id: 'doc-qingfan', title: '青帆容量' }, [oldText]);
    const oldChunk = makeChunk(oldDoc.id, oldText);
    await store.saveDocWithChunks(oldDoc, [oldChunk], 'nb-r2');
    const incoming = {
      title: '青帆容量',
      docType: 'txt',
      size: newText.length,
      readerText: newText,
      blocks: makeBlocks([newText]).blocks,
      chunks: [makeChunk('doc-temp-db', newText)],
    };
    const update = buildRevisionUpdate(oldDoc, incoming, 'nb-r2', 500);
    await store.saveDocWithChunks(update.doc, update.chunks, 'nb-r2');
    await store.saveWorkspace({
      ...(await store.loadWorkspace('nb-r2')),
      sourceArchive: [update.archiveEntry],
    }, 'nb-r2');

    // 另一个学习本保存同名旧版本内容，互不影响
    const otherDoc = makeDoc({ id: 'doc-other', title: '青帆容量' }, [oldText]);
    await store.saveDocWithChunks(otherDoc, [makeChunk(otherDoc.id, oldText)], 'nb-r2-other');

    const docs = await store.getDocs('nb-r2');
    assert.equal(docs.length, 1);
    assert.equal(docs[0].id, oldDoc.id);
    assert.equal(docs[0].revisionNo, 2);
    assert.ok(docs[0].readerText.includes('842'));
    assert.ok(!docs[0].readerText.includes('731'));
    const chunks = await store.getChunks('nb-r2');
    assert.equal(chunks.length, 1);
    assert.ok(chunks[0].text.includes('842'));
    assert.ok(!chunks[0].text.includes('731'));
    const ws = await store.loadWorkspace('nb-r2');
    assert.equal(ws.sourceArchive.length, 1);
    assert.ok(ws.sourceArchive[0].readerText.includes('731'));
    assert.equal(ws.sourceArchive[0].revisionNo, 1);

    const otherDocs = await store.getDocs('nb-r2-other');
    assert.equal(otherDocs.length, 1);
    assert.ok(otherDocs[0].readerText.includes('731'));
  } finally {
    await store.close();
  }
});
