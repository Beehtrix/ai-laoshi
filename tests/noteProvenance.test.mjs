import test from 'node:test';
import assert from 'node:assert/strict';
import { serializeNote } from '../src/lib/export.ts';
import {
  appendNoteEntryPure,
  applyNoteRecovery,
  archiveKey,
  buildProvenanceEdges,
  collectNoteUpstream,
  createArchiveEntry,
  createEmptyNote,
  createNoteRecoveryEnvelope,
  detectCycleInGraph,
  ensureArchiveEntry,
  entryKindLabel,
  formatNoteEntryBlock,
  formatSourceVersionLabel,
  generationLabel,
  makeCitationEntry,
  makeGeneratedEntry,
  makeHandwrittenEntry,
  makeHypothesisEntry,
  nextExcerptSeq,
  normalizeExcerptOrder,
  normalizeNoteState,
  noteEntryIdentityVisible,
  noteRecoveryStorageKey,
  noteStateFingerprint,
  noteNodeId,
  parseNoteRecoveryEnvelope,
  planNoteSourceConversion,
  resolveNoteSource,
  restoreNoteVersionPure,
  serializeNoteRecoveryEnvelope,
  sortExcerptsStable,
  sourceNodeId,
  sourceRefFromAnchorDoc,
  sourceRefFromCitation,
  sourceRefFromDoc,
  updateNoteTextPure,
  validateNoteSourceRefs,
} from '../src/lib/noteProvenance.ts';

function makeDoc(overrides = {}) {
  const merged = {
    id: 'doc-a',
    title: '同名讲义',
    type: 'txt',
    addedAt: 1000,
    source: 'user',
    readerText: '第一句原文。第二句数据为 3。',
    revisionId: 'rev-1',
    revisionNo: 1,
    ...overrides,
  };
  const blocks =
    overrides.blocks ??
    [{ type: 'p', text: merged.readerText, start: 0, end: merged.readerText.length }];
  return {
    ...merged,
    size: merged.readerText.length,
    blocks,
    chunkCount: blocks.length,
    charCount: merged.readerText.length,
  };
}

function makeRef(sourceId, overrides = {}) {
  return {
    notebookId: 'nb1',
    sourceId,
    docTitle: `来源-${sourceId}`,
    docType: 'txt',
    revisionId: `rev-${sourceId}`,
    revisionNo: 1,
    chunkId: `chunk-${sourceId}`,
    paragraphNo: 1,
    quote: `引文-${sourceId}`,
    snapshotText: `引文-${sourceId}`,
    capturedAt: 100,
    ...overrides,
  };
}

function makeExcerpt(id, text, createdAt, extra = {}) {
  return {
    id,
    docId: 'doc-a',
    docTitle: '同名讲义',
    chunkId: 'chunk-1',
    text,
    createdAt,
    ...extra,
  };
}

function makeLineageRecord(sourceId, noteId, upstreamSources = []) {
  return {
    sourceId,
    docTitle: `来源-${sourceId}`,
    noteId,
    noteTitle: `笔记-${noteId}`,
    notebookId: 'nb1',
    upstreamNoteIds: [noteId],
    upstreamSources,
    createdAt: 100,
  };
}

// —— 1. 摘录稳定顺序与刷新往返 ——

test('R4-3 新摘录置顶使用显式 seq，不受同毫秒 createdAt 与刷新存储顺序影响', () => {
  const tied = [
    makeExcerpt('exc-a', '甲', 1000),
    makeExcerpt('exc-b', '乙', 1000),
    makeExcerpt('exc-c', '丙', 1000),
  ];
  // 反例：旧排序只比较 createdAt，等时返回 0，结果依赖传入数组顺序；刷新前后可能漂移
  const oldFromStored = [...tied].sort((a, b) => b.createdAt - a.createdAt).map((x) => x.id);
  const oldFromReversed = [...tied].reverse().sort((a, b) => b.createdAt - a.createdAt).map((x) => x.id);
  assert.notDeepEqual(oldFromStored, oldFromReversed);

  // 正例：稳定比较器对任意输入顺序都给出同一结果
  const stableA = sortExcerptsStable(tied).map((x) => x.id);
  const stableB = sortExcerptsStable([...tied].reverse()).map((x) => x.id);
  assert.deepEqual(stableA, stableB);
  assert.deepEqual(stableA, ['exc-c', 'exc-b', 'exc-a']);

  // 显式 seq 置顶：新摘录即使 createdAt 相同也在最前
  const ordered = [
    { ...tied[0], seq: 1 },
    { ...tied[1], seq: 2 },
  ];
  const next = { ...tied[2], seq: nextExcerptSeq(ordered) };
  assert.equal(next.seq, 3);
  const afterAdd = normalizeExcerptOrder([next, ...ordered]);
  assert.deepEqual(
    afterAdd.map((x) => x.id),
    ['exc-c', 'exc-b', 'exc-a'],
  );
  // 模拟刷新：JSON 落盘再读回 + 再次归一化，顺序不漂移
  const reloaded = JSON.parse(JSON.stringify({ excerpts: afterAdd })).excerpts;
  const afterRefresh = normalizeExcerptOrder(reloaded);
  assert.deepEqual(
    afterRefresh.map((x) => x.id),
    ['exc-c', 'exc-b', 'exc-a'],
  );
  assert.deepEqual(
    sortExcerptsStable(afterRefresh).map((x) => x.id),
    ['exc-c', 'exc-b', 'exc-a'],
  );
});

test('R4-3 旧数据无 seq 时保持原相对顺序，新摘录仍置顶并可刷新恢复', () => {
  const doc = makeDoc();
  const legacy = {
    notes: [{ id: 'legacy-note', title: '旧笔记', body: '旧手写正文', createdAt: 10, updatedAt: 10 }],
    excerpts: [
      makeExcerpt('old-1', '旧摘录一', 50),
      makeExcerpt('old-2', '旧摘录二', 50),
    ],
    sourceArchive: [],
    sourceLineage: [],
  };
  const normalized = normalizeNoteState(legacy, [doc], 'nb1', '甲本', 200);
  assert.deepEqual(
    normalized.excerpts.map((x) => x.id),
    ['old-1', 'old-2'],
  );
  assert.equal(normalized.excerpts[0].seq, 2);
  assert.equal(normalized.excerpts[1].seq, 1);
  // 迁移后旧摘录保留资料关联与来源版本
  assert.equal(normalized.excerpts[0].sourceRef.sourceId, doc.id);
  assert.equal(normalized.excerpts[0].sourceRef.revisionId, 'rev-1');
  assert.equal(normalized.notes[0].entries[0].kind, 'handwritten');
  assert.equal(normalized.notes[0].entries[0].text, '旧手写正文');
  // 重复载入时归档时刻不同，但笔记/摘录状态指纹保持稳定，避免中断恢复被误判过期
  const normalizedLater = normalizeNoteState(legacy, [doc], 'nb1', '甲本', 9999);
  assert.equal(noteStateFingerprint(normalizedLater), noteStateFingerprint(normalized));

  const fresh = makeExcerpt('new-1', '新摘录', 50, {
    seq: nextExcerptSeq(normalized.excerpts),
    sourceRef: normalized.excerpts[0].sourceRef,
  });
  const withNew = normalizeExcerptOrder([fresh, ...normalized.excerpts]);
  assert.deepEqual(
    withNew.map((x) => x.id),
    ['new-1', 'old-1', 'old-2'],
  );
  const roundtrip = JSON.parse(JSON.stringify({ ...normalized, excerpts: withNew }));
  const afterRefresh = normalizeNoteState(roundtrip, [doc], 'nb1', '甲本', 300);
  assert.deepEqual(
    afterRefresh.excerpts.map((x) => x.id),
    ['new-1', 'old-1', 'old-2'],
  );
  assert.equal(afterRefresh.excerpts[0].sourceRef.sourceId, doc.id);
  assert.equal(afterRefresh.excerpts[0].revisionId, 'rev-1');
  assert.equal(afterRefresh.excerpts[0].revisionNo, 1);
});

// —— 2. 手写 / 引文 / 假设 / 生成身份分开存，旧版保留 ——

test('R4-3 笔记分层保存手写、引文、假设推演与生成内容，身份可见且旧版可恢复', () => {
  const doc = makeDoc();
  const ref = sourceRefFromDoc(doc, 'nb1', {
    chunkId: 'c1',
    paragraphNo: 1,
    locator: '第一段',
    quote: '第一句原文。',
    snapshotText: '第一句原文。',
    capturedAt: 100,
  });

  let note = createEmptyNote(1000);
  note = { ...note, title: '我的错题本' };
  note = updateNoteTextPure(note, { body: '我自己写的总结' }, 2000);

  const citation = makeCitationEntry({
    text: '第一句原文。',
    sourceRef: ref,
    origin: 'excerpt',
    now: 3000,
  });
  note = appendNoteEntryPure(note, citation, formatNoteEntryBlock(citation), 3000, '写入摘录前保留旧版');

  const hypothesis = makeHypothesisEntry({
    isHypothesis: true,
    conditionText: '阈值从 0.4 调到 0.5',
    originalText: '原记录基准：命中率 30%',
    hypothesisText: '假设条件：命中率 40%',
    calculatorVersion: 'freq-deduce@1',
    originalSnapshot: { sourceDocId: doc.id, threshold: 0.4, hit: 3, precision: '30%' },
    hypothesisSnapshot: { sourceDocId: doc.id, threshold: 0.5, hit: 4, precision: '40%' },
    sourceRefs: [ref],
    sourceDocId: doc.id,
    sourceDocTitle: doc.title,
    sourceRevisionId: 'rev-1',
    now: 4000,
  });
  note = appendNoteEntryPure(note, hypothesis, formatNoteEntryBlock(hypothesis), 4000);

  const generated = makeGeneratedEntry({
    text: 'AI 生成的解释内容',
    provenance: 'live_ai',
    model: 'local-model-1',
    prompt: '这题为什么这样算？',
    sourceRefs: [ref],
    now: 5000,
  });
  note = appendNoteEntryPure(note, generated, formatNoteEntryBlock(generated), 5000);

  assert.deepEqual(
    note.entries.map((e) => e.kind),
    ['handwritten', 'citation', 'hypothesis', 'generated'],
  );
  assert.equal(note.entries[0].text, '我自己写的总结');
  assert.equal(note.entries[1].text, '第一句原文。');
  assert.equal(note.entries[1].origin, 'excerpt');
  assert.equal(note.entries[1].sourceRefs[0].revisionId, 'rev-1');
  assert.equal(note.entries[2].hypothesis.originalText, '原记录基准：命中率 30%');
  assert.equal(note.entries[2].hypothesis.hypothesisText, '假设条件：命中率 40%');
  assert.equal(note.entries[2].hypothesis.originalText === note.entries[2].hypothesis.hypothesisText, false);
  assert.equal(note.entries[2].hypothesis.calculatorVersion, 'freq-deduce@1');
  assert.equal(note.entries[2].hypothesis.originalSnapshot.threshold, 0.4);
  assert.equal(note.entries[2].hypothesis.hypothesisSnapshot.threshold, 0.5);
  assert.equal(note.entries[3].text, 'AI 生成的解释内容');
  assert.equal(note.entries[3].prompt, '这题为什么这样算？');
  assert.equal(note.entries[3].provenance, 'live_ai');
  assert.equal(note.entries[3].generation.identity, 'live_ai');
  assert.match(note.entries[3].generation.label, /AI 生成/);
  assert.match(note.entries[3].generation.label, /local-model-1/);
  assert.equal(note.entries[3].generation.identified, true);
  assert.equal(note.entries[2].generation.identity, 'calc');
  assert.match(note.entries[2].generation.label, /假设推演/);

  assert.equal(entryKindLabel(note.entries[0]), '手写');
  assert.equal(entryKindLabel(note.entries[1]), '引文');
  assert.equal(entryKindLabel(note.entries[2]), '假设推演');
  assert.match(entryKindLabel(note.entries[3]), /生成 · AI 生成/);
  assert.equal(noteEntryIdentityVisible(note.entries[0]), '用户手写');
  assert.equal(noteEntryIdentityVisible(note.entries[1]), '原文引文 · 非 AI');
  assert.match(noteEntryIdentityVisible(note.entries[2]), /假设推演 · 受控计算/);
  assert.match(noteEntryIdentityVisible(note.entries[3]), /AI 生成/);

  // 非假设的受控计算快照不冒充假设推演
  const controlled = makeHypothesisEntry({
    isHypothesis: false,
    conditionText: '原记录条件',
    originalText: '原记录：命中率 30%',
    hypothesisText: '当前值：命中率 30%',
    calculatorVersion: 'freq-deduce@1',
    sourceDocId: doc.id,
    sourceDocTitle: doc.title,
    sourceRevisionId: 'rev-1',
    now: 4500,
  });
  assert.equal(entryKindLabel(controlled), '受控计算');
  assert.match(controlled.generation.label, /原始记录/);

  // 导出文本显式分区并标识 AI 生成
  const exported = serializeNote(note);
  assert.match(exported, /## 身份与出处/);
  assert.match(exported, /手写/);
  assert.match(exported, /引文/);
  assert.match(exported, /假设推演/);
  assert.match(exported, /原记录/);
  assert.match(exported, /假设值/);
  assert.match(exported, /freq-deduce@1/);
  assert.match(exported, /AI 生成标识/);
  assert.match(exported, /local-model-1/);
  assert.match(exported, /《同名讲义》/);
  assert.match(exported, /v1/);

  // 每次更新都保留旧版；恢复旧版时当前版也先被保留
  assert.ok(note.versions.length >= 4);
  assert.equal(note.versions[0].body, '');
  assert.equal(note.versions[1].body, '我自己写的总结');
  const currentVersion = note.version;
  const restored = restoreNoteVersionPure(note, 2, 6000);
  assert.equal(restored.body, '我自己写的总结');
  assert.deepEqual(
    restored.entries.map((e) => e.kind),
    ['handwritten'],
  );
  assert.equal(restored.entries[0].text, '我自己写的总结');
  assert.ok(restored.versions.some((v) => v.version === currentVersion));

  // 本地检索生成内容不伪造 AI 生成
  const localGen = makeGeneratedEntry({
    text: '本地检索命中的原文段落',
    provenance: 'local_retrieval',
    sourceRefs: [ref],
    now: 7000,
  });
  assert.match(localGen.generation.label, /本地原文检索/);
  assert.match(localGen.generation.label, /非 AI/);
  assert.equal(generationLabel('local_retrieval'), '本地原文检索（非 AI 生成）');
  assert.match(formatNoteEntryBlock(localGen), /【生成内容 · 本地原文检索（非 AI 生成）】/);
});

// —— 3. 来源版本：live / 旧版归档 / 同名修订 / 跨本 ——

test('R4-3 来源版本解析：当前版本回跳、修订后旧版归档、不误跳同名新版', () => {
  const oldDoc = makeDoc({
    id: 'doc-shared',
    title: '同名讲义',
    readerText: '第一句原文。第二句数据为 3。',
    revisionId: 'rev-old',
    revisionNo: 1,
  });
  const quote = oldDoc.readerText.slice(0, 6);
  const ref = sourceRefFromAnchorDoc(oldDoc, 'nb1', 0, 6, quote, {
    chunkId: 'chunk-1',
    paragraphNo: 1,
    capturedAt: 100,
  });
  assert.equal(ref.revisionId, 'rev-old');
  assert.equal(ref.quote, quote);

  // 当前未修订：直达 live 原文与锚点
  const live = resolveNoteSource(ref, { notebookId: 'nb1', docs: [oldDoc] });
  assert.equal(live.ok, true);
  assert.equal(live.kind, 'live');
  assert.equal(live.doc.id, 'doc-shared');
  assert.equal(live.anchor.start, 0);
  assert.equal(live.anchor.end, 6);
  assert.equal(live.anchor.revisionId, 'rev-old');

  // 归档旧版
  const archive = ensureArchiveEntry(
    [],
    createArchiveEntry(oldDoc, 'nb1', 200, 'note_entry_saved', '甲本'),
  );
  assert.equal(archive.length, 1);
  assert.equal(archive[0].key, archiveKey('nb1', 'doc-shared', 'rev-old'));
  assert.equal(archive[0].readerText, oldDoc.readerText);

  // 同名修订（同 id 同标题新 revision）
  const revisedDoc = makeDoc({
    id: 'doc-shared',
    title: '同名讲义',
    readerText: '新版第一句已改写。第二句数据为 5。',
    revisionId: 'rev-new',
    revisionNo: 2,
  });
  const archived = resolveNoteSource(ref, {
    notebookId: 'nb1',
    docs: [revisedDoc],
    archive,
  });
  assert.equal(archived.ok, true);
  assert.equal(archived.kind, 'archived');
  assert.equal(archived.reason, 'revision_changed');
  assert.equal(archived.archive.revisionId, 'rev-old');
  assert.equal(archived.archive.revisionNo, 1);
  assert.equal(archived.archive.readerText, oldDoc.readerText);
  assert.equal(archived.archive.readerText.includes('已改写'), false);
  assert.equal(archived.start, 0);
  assert.equal(archived.end, 6);
  assert.match(archived.message, /旧版/);
  assert.match(archived.message, /不会跳到新版/);

  // 没有归档全文时诚实回退保存时快照，绝不指向新版
  const snapshot = resolveNoteSource(ref, { notebookId: 'nb1', docs: [revisedDoc] });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.kind, 'snapshot');
  assert.equal(snapshot.quote, quote);
  assert.match(snapshot.message, /不会误跳新版/);

  // 同名替换成另一份新资料（不同 id 同标题），仍找回旧版而不误跳
  const replacement = makeDoc({
    id: 'doc-replacement',
    title: '同名讲义',
    readerText: '同名新资料的全新内容。',
    revisionId: 'rev-replacement',
    revisionNo: 1,
  });
  const replacedArchived = resolveNoteSource(ref, {
    notebookId: 'nb1',
    docs: [replacement],
    archive,
  });
  assert.equal(replacedArchived.kind, 'archived');
  assert.equal(replacedArchived.reason, 'missing_source');
  assert.equal(replacedArchived.archive.sourceId, 'doc-shared');
  assert.equal(replacedArchived.archive.readerText.includes('同名新资料'), false);
  const replacedSnap = resolveNoteSource(ref, {
    notebookId: 'nb1',
    docs: [replacement],
  });
  assert.equal(replacedSnap.kind, 'snapshot');
  assert.equal(replacedSnap.quote, quote);

  // 旧版归档去重与多版本并存
  const archive2 = ensureArchiveEntry(
    archive,
    createArchiveEntry(revisedDoc, 'nb1', 300, 'before_remove', '甲本'),
  );
  assert.equal(archive2.length, 2);
  assert.equal(archive2[0].revisionId, 'rev-old');
  assert.equal(archive2[1].revisionId, 'rev-new');
  assert.equal(ensureArchiveEntry(archive2, archive2[0]).length, 2);
});

test('R4-3 跨学习本仍找回原出处，不误用当前本同 id 同名资料；刷新后同样可回跳', () => {
  const docA = makeDoc({
    id: 'doc-shared',
    title: '同名讲义',
    readerText: '甲本原文：保留旧版。',
    revisionId: 'rev-a',
    revisionNo: 1,
  });
  const quote = '甲本原文：保留旧版。';
  const refA = sourceRefFromAnchorDoc(docA, 'nb-a', 0, quote.length, quote, {
    chunkId: 'chunk-a',
    paragraphNo: 1,
    capturedAt: 100,
  });
  const archiveA = ensureArchiveEntry(
    [],
    createArchiveEntry(docA, 'nb-a', 200, 'excerpt_created', '甲本'),
  );
  const docB = makeDoc({
    id: 'doc-shared',
    title: '同名讲义',
    readerText: '乙本同 id 同名但内容不同。',
    revisionId: 'rev-b',
    revisionNo: 1,
  });

  const cross = resolveNoteSource(refA, {
    notebookId: 'nb-b',
    docs: [docB],
    archive: archiveA,
  });
  assert.equal(cross.ok, true);
  assert.equal(cross.kind, 'archived');
  assert.equal(cross.reason, 'notebook_mismatch');
  assert.equal(cross.archive.notebookId, 'nb-a');
  assert.equal(cross.archive.readerText, quote);
  assert.match(cross.message, /其他学习本/);
  assert.match(cross.message, /不会跳到当前本同名资料/);

  // 跨本且没有旧版全文时只显示原文快照，也不误跳当前本同 id 资料
  const crossSnap = resolveNoteSource(refA, { notebookId: 'nb-b', docs: [docB] });
  assert.equal(crossSnap.kind, 'snapshot');
  assert.equal(crossSnap.quote, quote);
  assert.equal(crossSnap.doc, undefined);
  assert.match(crossSnap.message, /其他学习本/);

  // 刷新往返：笔记条目与摘录都保留来源版本和稳定顺序
  const citation = makeCitationEntry({ text: quote, sourceRef: refA, now: 400 });
  const note = appendNoteEntryPure(
    createEmptyNote(300),
    citation,
    formatNoteEntryBlock(citation),
    400,
  );
  const excerpt = makeExcerpt('exc-across', quote, 500, {
    docId: docA.id,
    docTitle: docA.title,
    seq: 1,
    notebookId: 'nb-a',
    revisionId: 'rev-a',
    revisionNo: 1,
    sourceRef: refA,
    origin: 'selection',
    provenance: 'excerpt',
  });
  const stored = {
    notes: [note],
    excerpts: [excerpt],
    sourceArchive: archiveA,
    sourceLineage: [],
  };
  const normalized = normalizeNoteState(stored, [docB], 'nb-a', '甲本', 600);
  const roundtrip = JSON.parse(JSON.stringify(normalized));
  // 模拟回到当前本后（文档已被移除）仍能回找旧版
  const recoveredRef = roundtrip.notes[0].entries.find((e) => e.kind === 'citation')
    .sourceRefs[0];
  assert.equal(recoveredRef.revisionId, 'rev-a');
  const resolved = resolveNoteSource(recoveredRef, {
    notebookId: 'nb-a',
    docs: [],
    archive: roundtrip.sourceArchive,
  });
  assert.equal(resolved.kind, 'archived');
  assert.equal(resolved.archive.readerText, quote);
  const recoveredExcerptRef = roundtrip.excerpts[0].sourceRef;
  assert.equal(recoveredExcerptRef.sourceId, 'doc-shared');
  assert.equal(recoveredExcerptRef.revisionId, 'rev-a');
  assert.equal(roundtrip.excerpts[0].seq, 1);
  assert.equal(roundtrip.excerpts[0].origin, 'selection');
  assert.equal(formatSourceVersionLabel(recoveredRef), '《同名讲义》 · 第 1 段 · v1');
});

// —— 4. 笔记转本内新来源：记录上游，拒绝直接 / 间接 / 三层环 ——

test('R4-3 笔记转本内新来源记录上游并写入谱系，不产生环时允许', () => {
  const doc = makeDoc();
  const ref = sourceRefFromDoc(doc, 'nb1', {
    chunkId: 'chunk-1',
    paragraphNo: 1,
    quote: '第一句原文。',
    snapshotText: '第一句原文。',
    capturedAt: 100,
  });
  const note = appendNoteEntryPure(
    createEmptyNote(100),
    makeCitationEntry({ text: '第一句原文。', sourceRef: ref, now: 200 }),
    '【原文引文】《同名讲义》· 第 1 段 · v1\n第一句原文。',
    200,
  );
  note.title = '我的整理';
  const plan = planNoteSourceConversion({
    ws: { notes: [note], sourceLineage: [], sourceArchive: [] },
    docs: [doc],
    notebookId: 'nb1',
    noteId: note.id,
    newSourceId: 'src-new',
    now: 900,
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.title, '我的整理');
  assert.match(plan.markdown, /^# 我的整理/);
  assert.match(plan.markdown, /第一句原文。/);
  assert.ok(plan.upstreamNoteIds.includes(note.id));
  assert.equal(plan.upstreamSources.length, 1);
  assert.equal(plan.upstreamSources[0].sourceId, 'doc-a');
  assert.equal(plan.upstreamSources[0].revisionId, 'rev-1');
  assert.equal(plan.lineage.sourceId, 'src-new');
  assert.equal(plan.lineage.noteId, note.id);
  assert.equal(plan.lineage.notebookId, 'nb1');
  assert.deepEqual(plan.lineage.upstreamNoteIds, plan.upstreamNoteIds);

  const sourceDoc = makeDoc({
    id: 'src-new',
    title: plan.title,
    source: 'note',
    readerText: plan.markdown,
    revisionId: 'rev-src-new',
    derivedFromNoteId: note.id,
    upstreamNoteIds: plan.upstreamNoteIds,
    upstreamRefs: plan.upstreamSources,
    originNotebookId: 'nb1',
    convertedAt: 900,
  });
  const edges = buildProvenanceEdges(
    { notes: [note], sourceLineage: [plan.lineage] },
    [sourceDoc],
    'nb1',
  );
  assert.ok(
    edges.some(
      (e) => e.from === sourceNodeId('nb1', 'src-new') && e.to === noteNodeId('nb1', note.id),
    ),
  );
  assert.ok(
    edges.some((e) => e.from === noteNodeId('nb1', note.id) && e.to === sourceNodeId('nb1', 'doc-a')),
  );
  // 正常谱系不存在环
  assert.equal(detectCycleInGraph(edges), null);
  // 转成的新来源不能再被上游笔记反向引用形成环
  const upstreamCiteNew = validateNoteSourceRefs(
    { notes: [note], sourceLineage: [plan.lineage] },
    [sourceDoc],
    'nb1',
    note.id,
    [makeRef('src-new', { notebookId: 'nb1', revisionId: 'rev-src-new' })],
  );
  assert.equal(upstreamCiteNew.ok, false);
  assert.match(upstreamCiteNew.message, /循环引用/);
});

test('R4-3 直接与间接循环引用被拒绝', () => {
  const bareA = createEmptyNote(10);
  const wsDirect = {
    notes: [{ ...bareA, id: 'note-a' }],
    sourceLineage: [makeLineageRecord('src-a', 'note-a')],
  };
  const direct = validateNoteSourceRefs(wsDirect, [], 'nb1', 'note-a', [makeRef('src-a')]);
  assert.equal(direct.ok, false);
  assert.match(direct.message, /循环引用/);
  assert.ok(direct.cycle.includes(noteNodeId('nb1', 'note-a')));
  assert.ok(direct.cycle.includes(sourceNodeId('nb1', 'src-a')));
  // 手工构造出环后，再尝试把该笔记转来源也被拒绝
  const noteWithSelf = {
    ...createEmptyNote(10),
    id: 'note-a',
    entries: [makeCitationEntry({ text: '自引', sourceRef: makeRef('src-a'), now: 20 })],
  };
  const cyclePlan = planNoteSourceConversion({
    ws: {
      notes: [noteWithSelf],
      sourceLineage: [makeLineageRecord('src-a', 'note-a')],
      sourceArchive: [],
    },
    docs: [],
    notebookId: 'nb1',
    noteId: 'note-a',
    newSourceId: 'src-new',
  });
  assert.equal(cyclePlan.ok, false);
  assert.equal(cyclePlan.reason, 'cycle');
  assert.ok(cyclePlan.cycle.length >= 2);

  // 间接两层环：A 引用源自 B 的来源合法；B 再引用源自 A 的来源即形成环
  const noteA = { ...createEmptyNote(10), id: 'note-a' };
  const noteB = { ...createEmptyNote(10), id: 'note-b' };
  const wsIndirect = {
    notes: [noteA, noteB],
    sourceLineage: [makeLineageRecord('src-b', 'note-b'), makeLineageRecord('src-a', 'note-a')],
  };
  const allowed = validateNoteSourceRefs(wsIndirect, [], 'nb1', 'note-a', [makeRef('src-b')]);
  assert.equal(allowed.ok, true);
  const noteACiteB = {
    ...noteA,
    entries: [makeCitationEntry({ text: 'B 的结论', sourceRef: makeRef('src-b'), now: 30 })],
  };
  const indirect = validateNoteSourceRefs(
    { notes: [noteACiteB, noteB], sourceLineage: wsIndirect.sourceLineage },
    [],
    'nb1',
    'note-b',
    [makeRef('src-a')],
  );
  assert.equal(indirect.ok, false);
  assert.match(indirect.message, /循环引用/);
  assert.ok(indirect.cycle.includes(noteNodeId('nb1', 'note-b')));
  assert.ok(indirect.cycle.includes(noteNodeId('nb1', 'note-a')));
  assert.ok(indirect.cycle.indexOf(sourceNodeId('nb1', 'src-a')) < indirect.cycle.indexOf(sourceNodeId('nb1', 'src-b')));
});

test('R4-3 三层引用环被拒绝；无环对照允许并完整展开三层上游', () => {
  // 三层环：A -> 来源B(由 B 生成) -> B -> 来源C(由 C 生成) -> C -> 来源A(由 A 生成) -> A
  const noteA = {
    ...createEmptyNote(10),
    id: 'note-a',
    entries: [makeCitationEntry({ text: '引用 B', sourceRef: makeRef('src-b'), now: 20 })],
  };
  const noteB = {
    ...createEmptyNote(10),
    id: 'note-b',
    entries: [makeCitationEntry({ text: '引用 C', sourceRef: makeRef('src-c'), now: 20 })],
  };
  const noteC = { ...createEmptyNote(10), id: 'note-c' };
  const lineage = [
    makeLineageRecord('src-b', 'note-b'),
    makeLineageRecord('src-c', 'note-c'),
    makeLineageRecord('src-a', 'note-a'),
  ];
  const wsThree = { notes: [noteA, noteB, noteC], sourceLineage: lineage };
  const three = validateNoteSourceRefs(wsThree, [], 'nb1', 'note-c', [makeRef('src-a')]);
  assert.equal(three.ok, false);
  assert.match(three.message, /循环引用/);
  assert.ok(three.cycle.length >= 7);
  assert.ok(three.cycle.includes(noteNodeId('nb1', 'note-a')));
  assert.ok(three.cycle.includes(noteNodeId('nb1', 'note-b')));
  assert.ok(three.cycle.includes(noteNodeId('nb1', 'note-c')));
  assert.ok(three.cycle.includes(sourceNodeId('nb1', 'src-a')));
  assert.ok(three.cycle.includes(sourceNodeId('nb1', 'src-b')));
  assert.ok(three.cycle.includes(sourceNodeId('nb1', 'src-c')));
  // 两个方向的两次单步都合法，最后一步才成环（反例只检查相邻两步不足以发现）
  assert.equal(
    validateNoteSourceRefs({ notes: [noteA], sourceLineage: [lineage[0]] }, [], 'nb1', 'note-a', [
      makeRef('src-b'),
    ]).ok,
    true,
  );
  assert.equal(
    validateNoteSourceRefs(
      { notes: [noteA, noteB], sourceLineage: [lineage[0], lineage[1]] },
      [],
      'nb1',
      'note-b',
      [makeRef('src-c')],
    ).ok,
    true,
  );

  // 手工构造完整三环后，笔记转来源同样拒绝
  const noteCCycle = {
    ...noteC,
    entries: [makeCitationEntry({ text: '引用 A', sourceRef: makeRef('src-a'), now: 20 })],
  };
  const cyclicPlan = planNoteSourceConversion({
    ws: { notes: [noteA, noteB, noteCCycle], sourceLineage: lineage, sourceArchive: [] },
    docs: [],
    notebookId: 'nb1',
    noteId: 'note-c',
    newSourceId: 'src-new',
  });
  assert.equal(cyclicPlan.ok, false);
  assert.equal(cyclicPlan.reason, 'cycle');
  assert.ok(cyclicPlan.cycle.includes(noteNodeId('nb1', 'note-a')));
  assert.equal(detectCycleInGraph(buildProvenanceEdges({ notes: [noteA, noteB, noteCCycle], sourceLineage: lineage }, [], 'nb1')) !== null, true);

  // 正例：C 引用外部来源不形成环
  const extRef = makeRef('src-ext');
  const allowed = validateNoteSourceRefs(wsThree, [], 'nb1', 'note-c', [extRef]);
  assert.equal(allowed.ok, true);

  // 三层上游展开：A 引用源自 B 的来源，B 的上游是源自 C 的来源，再上游是 D 来源
  const refD = makeRef('src-d');
  const refC = makeRef('src-c');
  const refB = makeRef('src-b');
  const wsChain = {
    notes: [
      {
        ...createEmptyNote(10),
        id: 'note-a',
        entries: [makeCitationEntry({ text: 'A 引 B', sourceRef: refB, now: 20 })],
      },
      { ...createEmptyNote(10), id: 'note-b' },
      { ...createEmptyNote(10), id: 'note-c' },
      { ...createEmptyNote(10), id: 'note-d' },
    ],
    sourceLineage: [
      makeLineageRecord('src-b', 'note-b', [refC]),
      makeLineageRecord('src-c', 'note-c', [refD]),
      makeLineageRecord('src-d', 'note-d'),
    ],
    sourceArchive: [],
  };
  const upstream = collectNoteUpstream(wsChain, [], 'nb1', 'note-a');
  assert.ok(upstream.upstreamNoteIds.includes('note-a'));
  assert.ok(upstream.upstreamNoteIds.includes('note-b'));
  assert.ok(upstream.upstreamNoteIds.includes('note-c'));
  assert.ok(upstream.upstreamNoteIds.includes('note-d'));
  assert.ok(upstream.upstreamSources.some((r) => r.sourceId === 'src-b'));
  assert.ok(upstream.upstreamSources.some((r) => r.sourceId === 'src-c'));
  assert.ok(upstream.upstreamSources.some((r) => r.sourceId === 'src-d'));
  const chainPlan = planNoteSourceConversion({
    ws: wsChain,
    docs: [],
    notebookId: 'nb1',
    noteId: 'note-a',
    newSourceId: 'src-chain',
    now: 1000,
  });
  assert.equal(chainPlan.ok, true);
  assert.ok(chainPlan.upstreamNoteIds.includes('note-a'));
  assert.ok(chainPlan.upstreamNoteIds.includes('note-b'));
  assert.ok(chainPlan.upstreamNoteIds.includes('note-c'));
  assert.ok(chainPlan.lineage.upstreamSources.some((r) => r.sourceId === 'src-d'));
});

// —— 5. 中断保存恢复 ——

test('R4-3 中断保存恢复：未落盘变更整批恢复，已保存不重复恢复，过期/损坏/跨本安全拒绝', () => {
  const doc = makeDoc();
  const ref = sourceRefFromDoc(doc, 'nb1', {
    chunkId: 'chunk-1',
    paragraphNo: 1,
    quote: '第一句原文。',
    snapshotText: '第一句原文。',
    capturedAt: 100,
  });
  const base = {
    notes: [
      {
        ...createEmptyNote(100),
        id: 'note-base',
        title: '基础笔记',
        body: '基础手写',
        handwrittenText: '基础手写',
      },
    ],
    excerpts: [makeExcerpt('exc-base', '基线摘录', 150, { seq: 1, docId: doc.id, docTitle: doc.title })],
    sourceArchive: ensureArchiveEntry([], createArchiveEntry(doc, 'nb1', 200, 'excerpt_created', '甲本')),
    sourceLineage: [],
  };
  const baseFp = noteStateFingerprint(base);
  const dirtyNote = appendNoteEntryPure(
    { ...base.notes[0], title: '中断前写到一半' },
    makeCitationEntry({ text: '第一句原文。', sourceRef: ref, now: 400 }),
    formatNoteEntryBlock(makeCitationEntry({ text: '第一句原文。', sourceRef: ref, now: 400 })),
    400,
  );
  const dirtyExcerpt = makeExcerpt('exc-dirty', '中断前的新摘录', 450, {
    seq: nextExcerptSeq(base.excerpts),
    docId: doc.id,
    docTitle: doc.title,
    sourceRef: ref,
    revisionId: 'rev-1',
    revisionNo: 1,
    origin: 'answer',
    provenance: 'local_retrieval',
    generationLabel: '本地原文检索（非 AI 生成）',
  });
  const dirty = {
    ...base,
    notes: [dirtyNote, ...base.notes.slice(1)],
    excerpts: [dirtyExcerpt, ...base.excerpts],
    sourceArchive: ensureArchiveEntry(base.sourceArchive, createArchiveEntry(doc, 'nb1', 450, 'excerpt_created', '甲本')),
    sourceLineage: [makeLineageRecord('src-x', 'note-base')],
  };
  assert.notEqual(noteStateFingerprint(dirty), baseFp);

  const env = createNoteRecoveryEnvelope(dirty, 'nb1', 7, 5000, baseFp);
  assert.equal(env.baseFingerprint, baseFp);
  assert.equal(env.pendingFingerprint, noteStateFingerprint(dirty));
  const raw = serializeNoteRecoveryEnvelope(env);
  assert.ok(raw.includes('中断前写到一半'));
  assert.notEqual(noteRecoveryStorageKey('nb1'), noteRecoveryStorageKey('nb2'));

  // 正常恢复：笔记、摘录、归档与谱系整批回来，顺序稳定
  const recovered = applyNoteRecovery(base, raw, 'nb1');
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.reason, 'recovered');
  assert.equal(recovered.ws.notes[0].title, '中断前写到一半');
  assert.equal(recovered.ws.notes[0].entries.some((e) => e.kind === 'citation'), true);
  assert.equal(recovered.ws.excerpts[0].id, 'exc-dirty');
  assert.equal(recovered.ws.excerpts[0].sourceRef.revisionId, 'rev-1');
  assert.equal(recovered.ws.excerpts[0].generationLabel, '本地原文检索（非 AI 生成）');
  assert.equal(recovered.ws.sourceArchive.length, 1);
  assert.equal(recovered.ws.sourceLineage.length, 1);
  assert.equal(noteStateFingerprint(recovered.ws), env.pendingFingerprint);

  // 已完整保存：不重复恢复
  const already = applyNoteRecovery(recovered.ws, raw, 'nb1');
  assert.equal(already.recovered, false);
  assert.equal(already.reason, 'already_saved');

  // 存储里已有更新版本（信封已过期）：不覆盖新数据
  const advanced = {
    ...base,
    notes: [
      { ...base.notes[0], id: 'note-advanced', title: '更新后的保存', body: '更新后的手写' },
      ...base.notes,
    ],
  };
  const superseded = applyNoteRecovery(advanced, raw, 'nb1');
  assert.equal(superseded.recovered, false);
  assert.equal(superseded.reason, 'superseded');
  assert.equal(superseded.ws.notes[0].title, '更新后的保存');

  // 跨本信封不污染当前本
  const wrongBook = applyNoteRecovery(base, raw, 'nb2');
  assert.equal(wrongBook.recovered, false);
  assert.equal(wrongBook.reason, 'notebook_mismatch');

  // 损坏或版本不符：安全拒绝，保留原数据
  assert.equal(parseNoteRecoveryEnvelope('{not-json'), null);
  assert.equal(parseNoteRecoveryEnvelope(JSON.stringify({ ...env, version: 2 })), null);
  assert.equal(parseNoteRecoveryEnvelope(JSON.stringify({ ...env, sourceArchive: undefined })), null);
  const corrupt = applyNoteRecovery(base, '{not-json', 'nb1');
  assert.equal(corrupt.recovered, false);
  assert.equal(corrupt.reason, 'none_or_corrupt');
  const downgraded = applyNoteRecovery(base, JSON.stringify({ ...env, notes: 'oops' }), 'nb1');
  assert.equal(downgraded.recovered, false);
  assert.equal(downgraded.ws.notes.length, base.notes.length);
});

test('R4-3 回答引用捕获带来源版本；旧答缺版本且原文已变时不误跳新版', () => {
  const currentDoc = makeDoc({
    id: 'doc-a',
    title: '同名讲义',
    readerText: '新版内容已经改写。',
    revisionId: 'rev-2',
    revisionNo: 2,
  });
  const quote = '新版内容';
  const freshCitation = {
    index: 1,
    chunkId: 'chunk-1',
    docId: 'doc-a',
    docTitle: '同名讲义',
    heading: '第一段',
    text: quote,
    anchor: {
      notebookId: 'nb1',
      sourceId: 'doc-a',
      revisionId: 'rev-2',
      start: 0,
      end: quote.length,
      quote,
    },
    revisionNo: 2,
    snapshot: {
      docId: 'doc-a',
      chunkId: 'chunk-1',
      docTitle: '同名讲义',
      heading: '第一段',
      revisionId: 'rev-2',
      revisionNo: 2,
      quote,
    },
  };
  const freshRef = sourceRefFromCitation(freshCitation, [currentDoc], 'nb1', 1000);
  assert.equal(freshRef.revisionId, 'rev-2');
  assert.equal(freshRef.revisionNo, 2);
  assert.equal(freshRef.anchor.revisionId, 'rev-2');
  const freshResolved = resolveNoteSource(freshRef, { notebookId: 'nb1', docs: [currentDoc] });
  assert.equal(freshResolved.kind, 'live');
  assert.equal(freshResolved.anchor.start, 0);
  assert.equal(freshResolved.anchor.end, quote.length);

  // 旧答没有版本元数据，引用文本已不在当前版本中：不可伪造成当前版 live
  const staleCitation = {
    index: 2,
    chunkId: 'chunk-old',
    docId: 'doc-a',
    docTitle: '同名讲义',
    heading: '旧段',
    text: '旧版才有的原文句子。',
  };
  const staleRef = sourceRefFromCitation(staleCitation, [currentDoc], 'nb1', 1001);
  assert.equal(staleRef.revisionId, 'rev-unavailable');
  assert.equal(staleRef.revisionNo, 1);
  assert.equal(staleRef.snapshotText, '旧版才有的原文句子。');
  const staleResolved = resolveNoteSource(staleRef, { notebookId: 'nb1', docs: [currentDoc] });
  assert.equal(staleResolved.kind, 'snapshot');
  assert.equal(staleResolved.quote, '旧版才有的原文句子。');
  assert.equal(staleResolved.live, undefined);
});

test('R4-3 归档与旧版在移除、刷新后保留来源关联，不覆盖旧 revision', () => {
  const doc1 = makeDoc({ id: 'doc-x', title: '同名讲义', readerText: '旧版全文内容。', revisionId: 'rev-old', revisionNo: 1 });
  const doc2 = makeDoc({ id: 'doc-x', title: '同名讲义', readerText: '新版全文内容。', revisionId: 'rev-new', revisionNo: 2 });
  const ref = sourceRefFromDoc(doc1, 'nb1', { quote: '旧版全文内容。', snapshotText: '旧版全文内容。', capturedAt: 100 });
  const state = normalizeNoteState(
    {
      notes: [],
      excerpts: [
        makeExcerpt('exc-1', '旧版全文内容。', 100, {
          docId: 'doc-x',
          docTitle: '同名讲义',
          seq: 1,
          sourceRef: ref,
          revisionId: 'rev-old',
          revisionNo: 1,
        }),
      ],
      sourceArchive: [],
      sourceLineage: [],
    },
    [doc2],
    'nb1',
    '甲本',
    200,
  );
  // 旧版 ref 不会因为当前文档已是 rev-new 而被改写
  assert.equal(state.excerpts[0].sourceRef.revisionId, 'rev-old');
  const resolved = resolveNoteSource(state.excerpts[0].sourceRef, {
    notebookId: 'nb1',
    docs: [doc2],
    archive: state.sourceArchive,
  });
  assert.equal(resolved.kind, 'snapshot');
  assert.equal(resolved.quote, '旧版全文内容。');
  // 归档保留的是明确捕获的旧 revision
  const archive = ensureArchiveEntry([], createArchiveEntry(doc1, 'nb1', 300, 'before_remove', '甲本'));
  const resolvedArchived = resolveNoteSource(state.excerpts[0].sourceRef, {
    notebookId: 'nb1',
    docs: [doc2],
    archive,
  });
  assert.equal(resolvedArchived.kind, 'archived');
  assert.equal(resolvedArchived.archive.revisionId, 'rev-old');
  assert.equal(resolvedArchived.archive.revisionNo, 1);
  assert.equal(resolvedArchived.archive.readerText, '旧版全文内容。');
});
