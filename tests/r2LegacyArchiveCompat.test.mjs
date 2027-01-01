// R2 旧档兼容收尾回归：旧版学习本保留的 v1/v3 同正文、同 revisionId、不同 revisionNo（1/3），
// 当前为 v3，已有 v1/v2 完整归档；验证旧答/笔记/摘录/推演回读 v1、升级 v4 后 v1/v2/v3 并存、缺失旧档不猜版本。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRevisionUpdate,
  upsertRevisionArchive,
} from '../src/lib/sourceImport.ts';
import {
  SOURCE_REVISION_UPDATE_REASON,
  revisionIdForText,
  sourceRevisionOf,
} from '../src/lib/sourceAnchor.ts';
import {
  buildCitationEvidence,
  resolveCitationEvidence,
} from '../src/lib/citation.ts';
import {
  archiveKey,
  createArchiveEntry,
  ensureArchiveEntry,
  normalizeNoteState,
  resolveNoteSource,
  sourceRefFromCitation,
} from '../src/lib/noteProvenance.ts';
import {
  captureFreqDeduceForQuestion,
  captureFreqDeduction,
  resolveFreqTraceTarget,
  scanFreqDeduceSource,
} from '../src/lib/freqDeduce.ts';
import { NotebookStore } from '../src/lib/db.ts';
import { FakeIndexedDB } from './helpers/fake-indexeddb.mjs';

const NB = 'nb-legacy-compat';
const NB_OTHER = 'nb-legacy-other';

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

function makeDoc(overrides = {}, segments = ['旧版本正文。']) {
  const { blocks, readerText } = makeBlocks(segments);
  return {
    id: 'doc-legacy',
    title: '旧档资料',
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

function makeChunk(docId, text, order = 0) {
  return {
    id: `${docId}:c${order}`,
    docId,
    order,
    heading: '旧档',
    text,
    start: 0,
    end: text.length,
    terms: [],
  };
}

function incomingFor(title, type, text) {
  const { blocks } = makeBlocks([text]);
  return {
    title,
    docType: type,
    size: text.length,
    readerText: text,
    blocks,
    chunks: [makeChunk('doc-temp-probe', text)],
    rawText: type === 'csv' ? text : undefined,
    source: 'user',
  };
}

// 旧版格式归档：key 为不含 revisionNo 的三段式
function makeLegacyArchive(doc, notebookId, revId, revNo, text, now) {
  return {
    key: archiveKey(notebookId, doc.id, revId),
    notebookId,
    sourceId: doc.id,
    docTitle: doc.title,
    docType: doc.type,
    revisionId: revId,
    revisionNo: revNo,
    readerText: text,
    blocks: [...doc.blocks],
    chunkCount: 1,
    charCount: text.length,
    archivedAt: now,
    reason: SOURCE_REVISION_UPDATE_REASON,
    sourceKind: 'user',
    originSource: 'user',
  };
}

function makeOldCitation(doc, built, { quoteText = doc.readerText, revNo = 1 } = {}) {
  return {
    index: 1,
    chunkId: `${doc.id}:c0`,
    docId: doc.id,
    docTitle: doc.title,
    heading: doc.title,
    text: quoteText,
    anchor: built.anchor,
    snapshot: built.snapshot,
    docType: doc.type,
    revisionNo: revNo,
    locator: built.locator,
  };
}

// —— TXT 旧档夹具 ——
const TXT_ID = 'doc-legacy-txt';
const txt = (n) =>
  `青岚旧档记录中，七号瓶的净装量是 ${n} 毫升。这个记录使用甲组的蓝色瓶签。`;
const TXT_406 = txt(406);
const TXT_781 = txt(781);
const TXT_652 = txt(652);
const TXT_REV_406 = revisionIdForText(TXT_ID, TXT_406);
const TXT_REV_781 = revisionIdForText(TXT_ID, TXT_781);

function legacyTxtFixture() {
  const v1 = makeDoc(
    { id: TXT_ID, title: '青岚校准', type: 'txt', revisionId: TXT_REV_406, revisionNo: 1 },
    [TXT_406],
  );
  const v2 = makeDoc(
    { id: TXT_ID, title: '青岚校准', type: 'txt', revisionId: TXT_REV_781, revisionNo: 2 },
    [TXT_781],
  );
  const v3 = makeDoc(
    {
      id: TXT_ID,
      title: '青岚校准',
      type: 'txt',
      revisionId: TXT_REV_406,
      revisionNo: 3,
      originSource: 'user',
      previousRevision: { source: 'user', revisionId: TXT_REV_781, revisionNo: 2 },
    },
    [TXT_406],
  );
  const built = buildCitationEvidence(v1, NB, { start: 0, end: TXT_406.length }, {
    chunkId: `${TXT_ID}:c0`,
    query: '净装量是多少毫升',
  });
  assert.ok(built);
  assert.equal(built.anchor?.revisionId, TXT_REV_406);
  assert.equal(built.snapshot.revisionNo, 1);
  const oldCitation = makeOldCitation(v1, built, { quoteText: TXT_406, revNo: 1 });
  const oldNoteRef = sourceRefFromCitation(oldCitation, [v1], NB, 101);
  const oldExcerpt = {
    id: 'ex-legacy-v1',
    docId: TXT_ID,
    docTitle: '青岚校准',
    text: TXT_406,
    chunkId: `${TXT_ID}:c0`,
    anchor: built.anchor,
    quote: TXT_406,
    snapshotText: TXT_406,
    revisionId: TXT_REV_406,
    revisionNo: 1,
    sourceRef: oldNoteRef,
    createdAt: 102,
    origin: 'selection',
    provenance: 'excerpt',
  };
  const archV1 = makeLegacyArchive(v1, NB, TXT_REV_406, 1, TXT_406, 201);
  const archV2 = makeLegacyArchive(v2, NB, TXT_REV_781, 2, TXT_781, 202);
  return { v1, v2, v3, built, oldCitation, oldNoteRef, oldExcerpt, archV1, archV2 };
}

test('旧档前提核对：v1 与 v3 正文相同、revisionId 相同、revisionNo 分别为 1 和 3，当前为 v3 且有 v1/v2 完整归档', () => {
  const { v1, v3, archV1, archV2 } = legacyTxtFixture();
  assert.equal(v1.readerText, v3.readerText);
  assert.equal(v1.revisionId, v3.revisionId);
  assert.equal(sourceRevisionOf(v1).revisionNo, 1);
  assert.equal(sourceRevisionOf(v3).revisionNo, 3);
  assert.deepEqual([archV1.revisionNo, archV2.revisionNo], [1, 2]);
  assert.equal(archV1.readerText, TXT_406);
  assert.equal(archV2.readerText, TXT_781);
});

test('旧格式同标识异版本号：当前 v3 不得误命中，旧答/笔记/摘录回读 v1；缺失可靠旧档只给快照', () => {
  const { v3, oldCitation, oldNoteRef, oldExcerpt, archV1, archV2 } = legacyTxtFixture();
  const docs = [v3];
  const archive = [archV1, archV2];

  // 旧答角标：当前 v3 同 revisionId 同正文，但保存时 revisionNo=1 → 必须回读 v1 归档
  const citationRes = resolveCitationEvidence(oldCitation, {
    notebookId: NB,
    docs,
    validIndices: [1],
    archive,
  });
  assert.equal(citationRes.ok, true);
  assert.equal(citationRes.mode, 'archived', '旧答不得误开当前 v3');
  assert.equal(citationRes.revisionNo, 1);
  assert.equal(citationRes.revisionId, TXT_REV_406);
  assert.ok(citationRes.quote.includes('406'));
  assert.match(citationRes.message, /上一版本 v1/);

  // 旧笔记 / 旧摘录：不得因 revisionId 相同判为当前 live
  const noteRes = resolveNoteSource(oldNoteRef, { notebookId: NB, docs, archive });
  assert.equal(noteRes.kind, 'archived', '旧笔记不得误开当前 v3');
  assert.equal(noteRes.archive.revisionNo, 1);
  assert.equal(noteRes.archive.key, archV1.key);
  assert.equal(noteRes.archive.reason, SOURCE_REVISION_UPDATE_REASON);

  const excerptRes = resolveNoteSource(oldExcerpt.sourceRef, { notebookId: NB, docs, archive });
  assert.equal(excerptRes.kind, 'archived', '旧摘录不得误开当前 v3');
  assert.equal(excerptRes.archive.revisionNo, 1);

  // 缺少 v1 归档（只留 v2）：明确快照/缺口，不猜当前 v3
  const noV1Archive = [archV2];
  const snapshotRes = resolveCitationEvidence(oldCitation, {
    notebookId: NB,
    docs,
    validIndices: [1],
    archive: noV1Archive,
  });
  assert.equal(snapshotRes.mode, 'snapshot');
  assert.equal(snapshotRes.canJump, false);
  assert.equal(snapshotRes.revisionNo, 1);
  assert.match(snapshotRes.message, /快照/);

  const noteSnap = resolveNoteSource(oldNoteRef, { notebookId: NB, docs, archive: noV1Archive });
  assert.equal(noteSnap.kind, 'snapshot');
  assert.ok(noteSnap.quote.includes('406') && !noteSnap.quote.includes('781'));
  assert.equal('archive' in noteSnap, false);

  const bareRef = { ...oldNoteRef, quote: '', snapshotText: '' };
  const noteMissing = resolveNoteSource(bareRef, { notebookId: NB, docs, archive: noV1Archive });
  assert.equal(noteMissing.ok, false);
  assert.equal(noteMissing.kind, 'missing');
  assert.equal(noteMissing.reason, 'revision_changed');

  // 只有同 revisionId 但版本号 3 的归档时也不得冒认
  const wrongRevNoArchive = [makeLegacyArchive(v3, NB, TXT_REV_406, 3, TXT_406, 203)];
  const wrongRes = resolveCitationEvidence(oldCitation, {
    notebookId: NB,
    docs,
    validIndices: [1],
    archive: wrongRevNoArchive,
  });
  assert.equal(wrongRes.mode, 'snapshot');
  assert.equal(wrongRes.canJump, false);
  assert.match(wrongRes.message, /快照|不一致/);
});

test('key 相等不得直接判为同一版本：旧键碰撞的 v1/v3 必须并存去重，升级 v4 后保留 v1/v2/v3 并逐个回读', () => {
  const { v1, v2, v3, oldCitation, oldNoteRef, archV1, archV2 } = legacyTxtFixture();
  const sharedKey = 'nb-legacy-compat::doc-legacy-txt::shared-legacy-key';
  const v1SameKey = { ...archV1, key: sharedKey };
  const v3Entry = createArchiveEntry(v3, NB, 500, 'note_reference');
  const v3SameKey = { ...v3Entry, key: sharedKey };

  // 直接构造 key 相同但 revisionNo 不同的两条归档
  assert.equal(upsertRevisionArchive([v1SameKey], v3SameKey).length, 2, 'upsert 去重不得因 key 相等覆盖不同版本');
  assert.equal(ensureArchiveEntry([v1SameKey], v3SameKey).length, 2, '写入去重不得因 key 相等跳过不同版本');
  const coexisting = ensureArchiveEntry([v1SameKey], v3SameKey);
  assert.deepEqual(
    coexisting.map((item) => item.revisionNo).sort(),
    [1, 3],
  );

  // 正常旧档升级：v3 → v4 (652)，v1/v2 旧归档必须原样保留，再追加 v3
  const update = buildRevisionUpdate(v3, incomingFor('青岚校准', 'txt', TXT_652), NB, 400);
  assert.equal(update.doc.revisionNo, 4);
  assert.ok(update.doc.readerText.includes('652'));
  assert.equal(update.archiveEntry.revisionNo, 3);
  assert.equal(update.archiveEntry.revisionId, TXT_REV_406);
  assert.equal(update.archiveEntry.readerText, TXT_406);
  const archive4 = upsertRevisionArchive([archV1, archV2], update.archiveEntry);
  assert.equal(archive4.length, 3, `升级 v4 后应保留 v1/v2/v3 三条归档，实际 ${archive4.length}`);
  assert.deepEqual(
    archive4.map((item) => item.revisionNo).sort(),
    [1, 2, 3],
  );
  assert.equal(new Set(archive4.map((item) => item.key)).size, 3, 'v1 与 v3 同 revisionId 必须有不同归档键');
  const keptV1 = archive4.find((item) => item.revisionNo === 1);
  const keptV2 = archive4.find((item) => item.revisionNo === 2);
  const keptV3 = archive4.find((item) => item.revisionNo === 3);
  assert.equal(keptV1?.key, archV1.key);
  assert.equal(keptV1?.readerText, TXT_406);
  assert.equal(keptV2?.key, archV2.key);
  assert.equal(keptV2?.readerText, TXT_781);
  assert.equal(keptV3?.readerText, TXT_406);
  assert.notEqual(keptV1?.key, keptV3?.key);

  // 终版 v4：同时构造 v1/v2/v3 三份旧答引用，逐个点开必须命中各自版本
  const v2Built = buildCitationEvidence(v2, NB, { start: 0, end: TXT_781.length }, {
    chunkId: `${TXT_ID}:c0`,
    query: '净装量是多少毫升',
  });
  const v3Built = buildCitationEvidence(v3, NB, { start: 0, end: TXT_406.length }, {
    chunkId: `${TXT_ID}:c0`,
    query: '净装量是多少毫升',
  });
  const v2Citation = makeOldCitation(v2, v2Built, { quoteText: TXT_781, revNo: 2 });
  const v3Citation = makeOldCitation(v3, v3Built, { quoteText: TXT_406, revNo: 3 });
  const v3NoteRef = sourceRefFromCitation(v3Citation, [v3], NB, 302);
  const docs = [update.doc];

  const oldRes = resolveCitationEvidence(oldCitation, {
    notebookId: NB,
    docs,
    validIndices: [1],
    archive: archive4,
  });
  assert.equal(oldRes.mode, 'archived');
  assert.equal(oldRes.revisionNo, 1);
  assert.ok(oldRes.quote.includes('406'));
  assert.ok(!oldRes.quote.includes('781'));

  const v2Res = resolveCitationEvidence(v2Citation, {
    notebookId: NB,
    docs,
    validIndices: [1],
    archive: archive4,
  });
  assert.equal(v2Res.mode, 'archived');
  assert.equal(v2Res.revisionNo, 2);
  assert.ok(v2Res.quote.includes('781'));

  const v3Res = resolveCitationEvidence(v3Citation, {
    notebookId: NB,
    docs,
    validIndices: [1],
    archive: archive4,
  });
  assert.equal(v3Res.mode, 'archived');
  assert.equal(v3Res.revisionNo, 3);
  assert.ok(v3Res.quote.includes('406'));

  const oldNoteAfter = resolveNoteSource(oldNoteRef, { notebookId: NB, docs, archive: archive4 });
  assert.equal(oldNoteAfter.kind, 'archived');
  assert.equal(oldNoteAfter.archive.revisionNo, 1);
  assert.equal(oldNoteAfter.archive.key, archV1.key);
  const v3NoteAfter = resolveNoteSource(v3NoteRef, { notebookId: NB, docs, archive: archive4 });
  assert.equal(v3NoteAfter.kind, 'archived');
  assert.equal(v3NoteAfter.archive.revisionNo, 3);
  assert.equal(v3NoteAfter.archive.key, keptV3.key);

  // 缺失 v1 时（只剩 v2/v3），旧答只给快照不冒认 v3
  const missingV1 = resolveCitationEvidence(oldCitation, {
    notebookId: NB,
    docs,
    validIndices: [1],
    archive: [keptV2, keptV3],
  });
  assert.equal(missingV1.mode, 'snapshot');
  assert.equal(missingV1.canJump, false);
  assert.ok(missingV1.quote.includes('406'));
});

test('载入归一化保护旧档：旧记录只读不改、不因同 revisionId 伪造 v3 归档', () => {
  const { v3, oldNoteRef, oldExcerpt, archV1, archV2 } = legacyTxtFixture();
  const beforeV1 = JSON.parse(JSON.stringify(archV1));
  const beforeV2 = JSON.parse(JSON.stringify(archV2));
  const ws = {
    notes: [
      {
        id: 'note-legacy',
        title: '旧版第一问笔记',
        notebookId: NB,
        entries: [
          {
            id: 'entry-1',
            kind: 'handout_note',
            text: '第一问：406 毫升',
            createdAt: 101,
            updatedAt: 101,
            origin: 'manual',
            sourceRefs: [oldNoteRef],
          },
        ],
        versions: [],
        version: 1,
      },
    ],
    excerpts: [oldExcerpt],
    sourceArchive: [archV1, archV2],
    sourceLineage: [],
  };
  const normalized = normalizeNoteState(ws, [v3], NB, '旧版学习本', 900);
  assert.equal(normalized.sourceArchive.length, 2, '归一化不得因同 revisionId 追加当前 v3 归档');
  assert.deepEqual(normalized.sourceArchive[0], beforeV1, '旧 v1 归档条目不得被改写');
  assert.deepEqual(normalized.sourceArchive[1], beforeV2, '旧 v2 归档条目不得被改写');
  assert.equal(normalized.notes[0].entries[0].sourceRefs[0].revisionId, TXT_REV_406);
  assert.equal(normalized.notes[0].entries[0].sourceRefs[0].revisionNo, 1);
  assert.equal(normalized.excerpts[0].sourceRef.revisionNo, 1);

  // 归一化后旧笔记仍能回读 v1，而不是被改成 live
  const res = resolveNoteSource(normalized.notes[0].entries[0].sourceRefs[0], {
    notebookId: NB,
    docs: [v3],
    archive: normalized.sourceArchive,
  });
  assert.equal(res.kind, 'archived');
  assert.equal(res.archive.revisionNo, 1);
});

// —— CSV 旧档夹具 ——
const CSV_ID = 'doc-legacy-csv';
const csv = (n) =>
  ['编号,批次,风险分,真实问题,规则提醒', `${n},甲,3,是,是`, '2,甲,1,否,否', '3,乙,4,是,是', '4,乙,2,否,否'].join('\n');
const CSV_406 = csv(406);
const CSV_781 = csv(781);
const CSV_652 = csv(652);
const CSV_REV_406 = revisionIdForText(CSV_ID, CSV_406);
const CSV_REV_781 = revisionIdForText(CSV_ID, CSV_781);

function legacyCsvFixture() {
  const v1 = makeDoc(
    {
      id: CSV_ID,
      title: '抽检校准表',
      type: 'csv',
      revisionId: CSV_REV_406,
      revisionNo: 1,
      rawText: CSV_406,
    },
    [CSV_406],
  );
  const v2 = makeDoc(
    {
      id: CSV_ID,
      title: '抽检校准表',
      type: 'csv',
      revisionId: CSV_REV_781,
      revisionNo: 2,
      rawText: CSV_781,
    },
    [CSV_781],
  );
  const v3 = makeDoc(
    {
      id: CSV_ID,
      title: '抽检校准表',
      type: 'csv',
      revisionId: CSV_REV_406,
      revisionNo: 3,
      rawText: CSV_406,
      originSource: 'user',
      previousRevision: { source: 'user', revisionId: CSV_REV_781, revisionNo: 2 },
    },
    [CSV_406],
  );
  const scan1 = scanFreqDeduceSource([v1], [CSV_ID]);
  assert.equal(scan1.status, 'ready', JSON.stringify(scan1));
  const frozen1 = captureFreqDeduceForQuestion([v1], [CSV_ID], 1000);
  assert.equal(frozen1.status, 'ready');
  assert.equal(frozen1.source.revisionId, CSV_REV_406);
  assert.equal(frozen1.source.revisionNo, 1);
  const capture1 = captureFreqDeduction(frozen1, NB, 1001);
  assert.ok(capture1);
  assert.equal(capture1.sourceRef.revisionNo, 1);
  const archV1 = makeLegacyArchive(v1, NB, CSV_REV_406, 1, CSV_406, 201);
  const archV2 = makeLegacyArchive(v2, NB, CSV_REV_781, 2, CSV_781, 202);
  return { v1, v2, v3, frozen1, capture1, archV1, archV2 };
}

test('CSV 百格旧档：v1/v3 同标识同值 406 时旧推演不认当前 v3，升级 v4 后 v1/v2/v3 归档与回读并存', () => {
  const { v1, v2, v3, frozen1, capture1, archV1, archV2 } = legacyCsvFixture();
  assert.equal(v1.readerText, v3.readerText);
  assert.equal(v1.revisionId, v3.revisionId);
  assert.equal(sourceRevisionOf(v3).revisionNo, 3);

  // 当前 v3：旧推演冻结来源为 v1，必须判为已修订而不是 live
  const traceAtV3 = resolveFreqTraceTarget(frozen1.source, [v3]);
  assert.equal(traceAtV3.status, 'gone', '同 revisionId 的 v3 不得被当作旧推演当前版');
  assert.equal(traceAtV3.reason, 'revision_changed');
  assert.match(traceAtV3.message, /v1/);

  // 旧推演笔记 / 摘录回读 v1 归档
  const noteRes = resolveNoteSource(capture1.sourceRef, {
    notebookId: NB,
    docs: [v3],
    archive: [archV1, archV2],
  });
  assert.equal(noteRes.kind, 'archived');
  assert.equal(noteRes.archive.revisionNo, 1);
  assert.ok(noteRes.archive.readerText.includes('406,'));
  assert.ok(!noteRes.archive.readerText.includes('781,'));
  assert.equal('doc' in noteRes && noteRes.doc ? noteRes.doc.revisionNo : null, null);

  // 缺少 v1 归档：明确快照/缺口，不认 v3
  const snapNote = resolveNoteSource(capture1.sourceRef, {
    notebookId: NB,
    docs: [v3],
    archive: [archV2],
  });
  assert.equal(snapNote.kind, 'snapshot');

  // v3 → v4 (652)：旧归档 v1/v2 完整保留并追加 v3
  const update = buildRevisionUpdate(v3, incomingFor('抽检校准表', 'csv', CSV_652), NB, 400);
  const archive4 = upsertRevisionArchive([archV1, archV2], update.archiveEntry);
  assert.equal(archive4.length, 3);
  assert.deepEqual(
    archive4.map((item) => item.revisionNo).sort(),
    [1, 2, 3],
  );
  assert.equal(new Set(archive4.map((item) => item.key)).size, 3);

  // 终版 v4：旧 v1 推演/笔记仍回读 v1；v3 冻结来源按 revisionNo 3 回读 v3；新问只读当前 652
  const traceAtV4 = resolveFreqTraceTarget(frozen1.source, [update.doc]);
  assert.equal(traceAtV4.status, 'gone');
  const noteAtV4 = resolveNoteSource(capture1.sourceRef, {
    notebookId: NB,
    docs: [update.doc],
    archive: archive4,
  });
  assert.equal(noteAtV4.kind, 'archived');
  assert.equal(noteAtV4.archive.revisionNo, 1);
  assert.ok(noteAtV4.archive.readerText.includes('406,'));

  const frozen3 = captureFreqDeduceForQuestion([v3], [CSV_ID], 1500);
  assert.equal(frozen3.status, 'ready');
  assert.equal(frozen3.source.revisionNo, 3);
  assert.equal(frozen3.source.revisionId, CSV_REV_406);
  const capture3 = captureFreqDeduction(frozen3, NB, 1501);
  const noteV3 = resolveNoteSource(capture3.sourceRef, {
    notebookId: NB,
    docs: [update.doc],
    archive: archive4,
  });
  assert.equal(noteV3.kind, 'archived');
  assert.equal(noteV3.archive.revisionNo, 3);
  assert.equal(archive4.find((item) => item.revisionNo === 3).revisionId, CSV_REV_406);

  const scanNow = scanFreqDeduceSource([update.doc], [CSV_ID]);
  assert.equal(scanNow.status, 'ready');
  assert.equal(scanNow.source.revisionNo, 4);
  assert.notEqual(scanNow.source.revisionId, CSV_REV_406);
  const traceNow = resolveFreqTraceTarget(scanNow.source, [update.doc]);
  assert.equal(traceNow.status, 'live');

  // 缺少旧推演 v1 归档（只剩 v2/v3）：回退快照，不冒认
  const snapAtV4 = resolveNoteSource(capture1.sourceRef, {
    notebookId: NB,
    docs: [update.doc],
    archive: archive4.filter((item) => item.revisionNo !== 1),
  });
  assert.equal(snapAtV4.kind, 'snapshot');
  assert.equal('archive' in snapAtV4, false);
});

test('旧档刷新与跨本：持久化后仍按学习本+来源+修订标识+修订序号回读，不串用他本归档', async () => {
  const { v3, oldCitation, oldNoteRef, archV1, archV2 } = legacyTxtFixture();
  const factory = new FakeIndexedDB();
  const dbName = `xunye-r2-legacy-${Date.now()}`;
  const store = new NotebookStore({ name: dbName, factory });
  try {
    await store.migrate();
    await store.createNotebook('旧档本A', { id: NB });
    await store.createNotebook('旧档本B', { id: NB_OTHER });
    await store.saveDocWithChunks(v3, [makeChunk(TXT_ID, TXT_406)], NB);
    await store.saveWorkspace(
      {
        ...(await store.loadWorkspace(NB)),
        notes: [
          {
            id: 'note-legacy',
            title: '旧版笔记',
            notebookId: NB,
            entries: [
              {
                id: 'e1',
                kind: 'handout_note',
                text: TXT_406,
                createdAt: 101,
                updatedAt: 101,
                origin: 'manual',
                sourceRefs: [oldNoteRef],
              },
            ],
            versions: [],
            version: 1,
          },
        ],
        sourceArchive: [archV1, archV2],
      },
      NB,
    );
    // 另一学习本存同名同标识但版本的归档，验证不串本
    await store.saveWorkspace(
      {
        ...(await store.loadWorkspace(NB_OTHER)),
        sourceArchive: [
          {
            ...archV1,
            notebookId: NB_OTHER,
            readerText: '其他学习本旧档正文',
          },
        ],
      },
      NB_OTHER,
    );
    await store.close();

    // 刷新/重开
    const reopened = new NotebookStore({ name: dbName, factory });
    try {
      const docsA = await reopened.getDocs(NB);
      const wsA = await reopened.loadWorkspace(NB);
      const wsB = await reopened.loadWorkspace(NB_OTHER);
      assert.equal(docsA.length, 1);
      assert.equal(docsA[0].revisionId, TXT_REV_406);
      assert.equal(sourceRevisionOf(docsA[0]).revisionNo, 3);
      assert.equal(wsA.sourceArchive.length, 2);
      assert.deepEqual(
        wsA.sourceArchive.map((item) => item.revisionNo),
        [1, 2],
      );

      const normalized = normalizeNoteState(wsA, docsA, NB, '旧档本A', 2000);
      assert.equal(normalized.sourceArchive.length, 2);

      // 重开后旧答/笔记回读 v1
      const citationRes = resolveCitationEvidence(oldCitation, {
        notebookId: NB,
        docs: docsA,
        validIndices: [1],
        archive: normalized.sourceArchive,
      });
      assert.equal(citationRes.mode, 'archived');
      assert.equal(citationRes.revisionNo, 1);
      const noteRes = resolveNoteSource(normalized.notes[0].entries[0].sourceRefs[0], {
        notebookId: NB,
        docs: docsA,
        archive: normalized.sourceArchive,
      });
      assert.equal(noteRes.kind, 'archived');
      assert.equal(noteRes.archive.revisionNo, 1);
      assert.equal(noteRes.archive.readerText, TXT_406);

      // 跨本解析：只认本学习本归档，其他本归档不得被拿来冒充
      const cross = resolveNoteSource(oldNoteRef, {
        notebookId: NB,
        docs: [v3],
        archive: wsB.sourceArchive,
      });
      assert.notEqual(cross.kind, 'live');
      assert.notEqual(cross.kind, 'archived');
      assert.equal('archive' in cross, false);
    } finally {
      await reopened.close();
    }
  } finally {
    await store.close().catch(() => {});
  }
});
