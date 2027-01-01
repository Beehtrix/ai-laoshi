// R0-4 版本/任务/取消边界测试：使用独立临时内存 IndexedDB，不触碰真实库
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeIndexedDB } from './helpers/fake-indexeddb.mjs';
import { NotebookStore } from '../src/lib/db.ts';
import {
  BoundaryConflictError,
  BoundaryEngine,
  acceptBoundaryMessage,
  anchorProjection,
  anchorToPosition,
  boundaryWrite,
  createClaimSnapshot,
  createQuerySnapshot,
  createScopeSnapshot,
  lineageRef,
  positionToAnchor,
  revisionRef,
} from '../src/lib/boundary.ts';

let seq = 0;
function tempDbName(label) {
  seq += 1;
  return `xunye-boundary-${label}-${Date.now()}-${seq}`;
}

function stampOf(job) {
  return {
    notebookId: job.notebookId,
    version: job.version,
    jobId: job.jobId,
    cancelState: job.cancelState,
  };
}

test('Anchor 双向位置与版本校验：position ↔ anchor 可逆，越界/取消拒绝', () => {
  const stamp = {
    notebookId: 'nb-1',
    version: 3,
    jobId: 'job-1',
    cancelState: 'active',
  };
  const text = '第一段原文包含命中率与召回率两个术语。';
  const position = {
    notebookId: 'nb-1',
    sourceId: 'src-1',
    revisionId: 'rev-1',
    start: 7,
    end: 10,
  };
  const anchor = positionToAnchor(stamp, 'anc-1', position, text, {
    createdAt: 100,
    context: 4,
  });
  assert.equal(anchor.quote, '命中率');
  assert.equal(anchor.notebookId, 'nb-1');
  assert.equal(anchor.version, 3);
  assert.equal(anchor.jobId, 'job-1');
  assert.equal(anchor.cancelState, 'active');
  assert.equal(anchor.prefix, text.slice(3, 7));
  assert.equal(anchor.suffix, text.slice(10, 14));
  assert.deepEqual(anchorToPosition(anchor, text), position);
  const projection = anchorProjection(anchor);
  assert.deepEqual(projection.position, position);
  assert.equal(projection.anchorId, 'anc-1');
  assert.equal(projection.quote, '命中率');

  assert.throws(() => anchorToPosition(anchor, '被改动的修订文本'), /锚点/);
  assert.throws(
    () => positionToAnchor(stamp, 'anc-2', { ...position, end: 999 }, text),
    (err) => err instanceof BoundaryConflictError && err.reason === 'anchor_out_of_range',
  );
  assert.throws(
    () =>
      positionToAnchor(
        { ...stamp, cancelState: 'cancelled' },
        'anc-3',
        position,
        text,
      ),
    (err) => err instanceof BoundaryConflictError && err.reason === 'cancelled',
  );
});

test('Scope/Query/Claim 提问快照冻结范围与版本，不随外部修改漂移', () => {
  const stamp = { notebookId: 'nb-1', version: 2, jobId: 'job-q', cancelState: 'active' };
  const scope = createScopeSnapshot(
    stamp,
    'scope-1',
    ['doc-a', 'doc-b', 'doc-a'],
    [{ sourceId: 'src-a', revisionId: 'rev-a', revisionNo: 1 }],
    10,
  );
  assert.deepEqual(scope.docIds, ['doc-a', 'doc-b']);
  const query = createQuerySnapshot(stamp, 'query-1', '  召回率怎么算？ ', scope, 20);
  assert.equal(query.text, '召回率怎么算？');
  assert.equal(query.scopeId, 'scope-1');
  // 外部修改原 scope 不得影响快照
  scope.docIds.push('doc-late');
  scope.revisions[0].revisionNo = 99;
  assert.deepEqual(query.scope.docIds, ['doc-a', 'doc-b']);
  assert.equal(query.scope.revisions[0].revisionNo, 1);

  const claim = createClaimSnapshot(
    stamp,
    'claim-1',
    query,
    '召回率看真实问题中被提醒的比例。',
    [{ sourceId: 'src-a', revisionId: 'rev-a', anchorId: 'anc-a', quote: '召回率' }],
    'local_retrieval',
    30,
  );
  assert.equal(claim.notebookId, 'nb-1');
  assert.equal(claim.version, 2);
  assert.equal(claim.jobId, 'job-q');
  assert.equal(claim.cancelState, 'active');
  assert.equal(claim.queryId, 'query-1');
  assert.throws(
    () =>
      createClaimSnapshot(
        { ...stamp, version: 3 },
        'claim-2',
        query,
        '旧版本结论',
        [],
        'local_retrieval',
        31,
      ),
    (err) => err instanceof BoundaryConflictError && err.reason === 'stamp_mismatch',
  );
});

test('契约全量持久化：血缘/原值/任务/播放停点/作答复查均带本号、版本、任务号、取消状态', async () => {
  const factory = new FakeIndexedDB();
  const store = new NotebookStore({ name: tempDbName('contracts'), factory });
  const engine = new BoundaryEngine(store);
  try {
    const { job } = await engine.beginJob({ kind: 'derive', jobId: 'job-contract', now: 100 });
    const stamp = stampOf(job);
    const text = '原文包含召回率与误报。';
    const revision = {
      ...stamp,
      revisionId: 'rev-1',
      sourceId: 'src-1',
      revisionNo: 1,
      charCount: text.length,
      contentHash: 'hash-rev-1',
      createdAt: 101,
    };
    const source = {
      ...stamp,
      sourceId: 'src-1',
      title: '原文资料',
      docType: 'md',
      currentRevisionId: 'rev-1',
      createdAt: 100,
      updatedAt: 101,
    };
    const anchor = positionToAnchor(
      stamp,
      'anc-1',
      { notebookId: job.notebookId, sourceId: 'src-1', revisionId: 'rev-1', start: 4, end: 7 },
      text,
      { createdAt: 102, context: 2 },
    );
    const scope = createScopeSnapshot(
      stamp,
      'scope-1',
      ['doc-1'],
      [revisionRef(revision)],
      103,
    );
    const query = createQuerySnapshot(stamp, 'query-1', '召回率', scope, 104);
    const claim = createClaimSnapshot(
      stamp,
      'claim-1',
      query,
      '结论',
      [{ sourceId: 'src-1', revisionId: 'rev-1', anchorId: 'anc-1', quote: anchor.quote }],
      'local_retrieval',
      105,
    );
    const lineage = [lineageRef(stamp, 'src-1', 'rev-1', ['anc-1'])];
    const artifact = {
      ...stamp,
      artifactId: 'art-1',
      kind: 'outline',
      title: '提纲',
      provenance: 'local_compose',
      lineage,
      originalValues: { threshold: 3, derived: 2 },
      createdAt: 106,
    };
    const note = {
      ...stamp,
      noteId: 'note-1',
      title: '笔记',
      body: '手写正文',
      lineage,
      originalValues: { body: '原稿' },
      createdAt: 107,
      updatedAt: 107,
    };
    const scenario = {
      ...stamp,
      scenarioId: 'scenario-1',
      kind: 'lecture',
      title: '听讲场景',
      provenance: 'preset',
      lineage,
      originalValues: { lines: 2 },
      createdAt: 108,
      updatedAt: 108,
    };
    const stopPoint = {
      ...stamp,
      stopPointId: 'stop-1',
      clipId: 'clip-1',
      positionMs: 1200,
      reason: 'paused',
      updatedAt: 109,
    };
    const clip = {
      ...stamp,
      clipId: 'clip-1',
      sourceId: 'src-1',
      revisionId: 'rev-1',
      anchorId: 'anc-1',
      startMs: 0,
      endMs: 1200,
      stopPoint,
      createdAt: 109,
    };
    const branch = {
      ...stamp,
      branchId: 'branch-1',
      parentBranchId: 'branch-root',
      clipId: 'clip-1',
      stopPoint,
      status: 'completed',
      createdAt: 110,
      updatedAt: 110,
    };
    const attempt = {
      ...stamp,
      attemptId: 'attempt-1',
      quizId: 'quiz-1',
      answers: [1, 0],
      score: 50,
      submittedAt: 111,
      createdAt: 111,
    };
    const weakMark = {
      ...stamp,
      weakMarkId: 'weak-1',
      attemptId: 'attempt-1',
      questionId: 'q-1',
      anchorId: 'anc-1',
      reason: '概念混淆',
      resolved: false,
      createdAt: 112,
    };
    const review = {
      ...stamp,
      reviewId: 'review-1',
      weakMarkId: 'weak-1',
      attemptId: 'attempt-1',
      outcome: 'again',
      note: '需再练',
      reviewedAt: 113,
    };

    const writes = [
      boundaryWrite('sources', 'src-1', source),
      boundaryWrite('revisions', 'rev-1', revision),
      boundaryWrite('anchors', 'anc-1', anchor),
      boundaryWrite('scopes', 'scope-1', scope),
      boundaryWrite('queries', 'query-1', query),
      boundaryWrite('claims', 'claim-1', claim),
      boundaryWrite('artifacts', 'art-1', artifact),
      boundaryWrite('notes', 'note-1', note),
      boundaryWrite('scenarios', 'scenario-1', scenario),
      boundaryWrite('clips', 'clip-1', clip),
      boundaryWrite('branches', 'branch-1', branch),
      boundaryWrite('stopPoints', 'stop-1', stopPoint),
      boundaryWrite('attempts', 'attempt-1', attempt),
      boundaryWrite('weakMarks', 'weak-1', weakMark),
      boundaryWrite('reviews', 'review-1', review),
    ];
    const result = await engine.commitJob(job, writes, { produced: 'all' });
    assert.equal(result.applied, true);
    assert.equal(result.duplicate, false);
    assert.equal(result.version, job.version + 1);

    for (const write of writes) {
      const stored = await engine.getRecord(write.collection, write.id, job.notebookId);
      assert.deepEqual(stored, write.value, `集合 ${write.collection} 应无损回读`);
      assert.equal(stored.notebookId, job.notebookId);
      assert.equal(stored.version, job.version);
      assert.equal(stored.jobId, job.jobId);
      assert.equal(stored.cancelState, 'active');
    }
    const storedNote = await engine.getRecord('notes', 'note-1', job.notebookId);
    assert.deepEqual(storedNote.lineage, lineage);
    assert.deepEqual(storedNote.originalValues, { body: '原稿' });
    const storedClip = await engine.getRecord('clips', 'clip-1', job.notebookId);
    assert.equal(storedClip.stopPoint.positionMs, 1200);
    assert.equal((await engine.getRecord('weakMarks', 'weak-1', job.notebookId)).attemptId, 'attempt-1');
    assert.equal((await engine.getRecord('reviews', 'review-1', job.notebookId)).outcome, 'again');
    assert.equal((await engine.listRecords('sources', job.notebookId)).length, 1);
  } finally {
    await store.close();
  }
});

test('取消后迟到：已取消任务的迟到结果被拒绝且不写入任何状态', async () => {
  const factory = new FakeIndexedDB();
  const store = new NotebookStore({ name: tempDbName('cancel-late'), factory });
  const engine = new BoundaryEngine(store);
  try {
    const { job } = await engine.beginJob({ kind: 'chat_stream', jobId: 'job-late', now: 200 });
    const cancelled = await engine.cancelJob(job.notebookId, job.jobId);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.cancelState, 'cancelled');
    const metaBefore = await engine.getMeta(job.notebookId);
    const lateValue = {
      ...stampOf(job), // 迟到消息仍自称 active/旧版本
      noteId: 'note-late',
      title: '迟到笔记',
      body: '不应写入',
      lineage: [],
      originalValues: {},
      createdAt: 201,
      updatedAt: 201,
    };
    await assert.rejects(
      () => engine.commitJob(job, [boundaryWrite('notes', 'note-late', lateValue)]),
      (err) => err instanceof BoundaryConflictError && err.reason === 'cancelled',
    );
    assert.equal(await engine.getRecord('notes', 'note-late', job.notebookId), undefined);
    const metaAfter = await engine.getMeta(job.notebookId);
    assert.equal(metaAfter.version, metaBefore.version);
    const storedJob = await engine.getJob(job.notebookId, job.jobId);
    assert.equal(storedJob.status, 'cancelled');
    assert.equal(storedJob.cancelState, 'cancelled');

    // 再次取消幂等
    const cancelledAgain = await engine.cancelJob(job.notebookId, job.jobId);
    assert.equal(cancelledAgain.status, 'cancelled');
  } finally {
    await store.close();
  }
});

test('快速切本后返回：旧本旧版本消息不得写入返回后的新状态', async () => {
  const factory = new FakeIndexedDB();
  const store = new NotebookStore({ name: tempDbName('switch-return'), factory });
  const engine = new BoundaryEngine(store);
  try {
    await store.createNotebook('同名学习本', { id: 'nb-a', now: 300 });
    await store.createNotebook('同名学习本', { id: 'nb-b', now: 301 });
    await engine.switchNotebook('nb-a');
    const metaA1 = await engine.getMeta('nb-a');
    const oldJob = (await engine.beginJob({ notebookId: 'nb-a', kind: 'derive', jobId: 'job-a-old' })).job;
    assert.equal(oldJob.version, metaA1.version);

    // 快速切到 B 再切回 A：A 的边界版本递增
    await engine.switchNotebook('nb-b');
    await engine.switchNotebook('nb-a');
    const metaA2 = await engine.getMeta('nb-a');
    assert.equal(metaA2.version, metaA1.version + 1);
    assert.equal(await engine.getActiveNotebookId(), 'nb-a');

    const oldValue = {
      ...stampOf(oldJob),
      noteId: 'note-old-a',
      title: '旧消息',
      body: '不得落入返回后的 A 状态',
      lineage: [],
      originalValues: {},
      createdAt: 302,
      updatedAt: 302,
    };
    await assert.rejects(
      () => engine.commitJob(oldJob, [boundaryWrite('notes', 'note-old-a', oldValue)]),
      (err) => err instanceof BoundaryConflictError && err.reason === 'stale_version',
    );
    assert.equal(await engine.getRecord('notes', 'note-old-a', 'nb-a'), undefined);
    assert.equal((await engine.getMeta('nb-a')).version, metaA2.version);

    // 返回后的新任务版本匹配，可以正常写入
    const newJob = (await engine.beginJob({ notebookId: 'nb-a', kind: 'derive', jobId: 'job-a-new' })).job;
    assert.equal(newJob.version, metaA2.version);
    const newValue = {
      ...stampOf(newJob),
      noteId: 'note-new-a',
      title: '新消息',
      body: '写入返回后的新状态',
      lineage: [],
      originalValues: {},
      createdAt: 303,
      updatedAt: 303,
    };
    const committed = await engine.commitJob(newJob, [boundaryWrite('notes', 'note-new-a', newValue)]);
    assert.equal(committed.applied, true);
    assert.deepEqual(await engine.getRecord('notes', 'note-new-a', 'nb-a'), newValue);
    assert.equal(await engine.getRecord('notes', 'note-old-a', 'nb-a'), undefined);
    assert.equal((await engine.listRecords('notes', 'nb-b')).length, 0);

    // 旧消息守卫：取消、错本、错版本、当前版本已前进均拒绝
    const expected = { notebookId: 'nb-a', version: newJob.version, jobId: newJob.jobId };
    assert.equal(acceptBoundaryMessage(stampOf(newJob), expected, metaA2.version), true);
    assert.equal(
      acceptBoundaryMessage({ ...stampOf(newJob), cancelState: 'cancelled' }, expected, metaA2.version),
      false,
    );
    assert.equal(
      acceptBoundaryMessage({ ...stampOf(newJob), notebookId: 'nb-b' }, expected, metaA2.version),
      false,
    );
    assert.equal(
      acceptBoundaryMessage({ ...stampOf(newJob), version: metaA2.version + 1 }, expected, metaA2.version),
      false,
    );
    assert.equal(acceptBoundaryMessage(stampOf(newJob), expected, metaA2.version + 1), false);
  } finally {
    await store.close();
  }
});

test('重复请求：同 requestKey/jobId 复用同一任务，重复提交幂等不重复写', async () => {
  const factory = new FakeIndexedDB();
  const store = new NotebookStore({ name: tempDbName('duplicate'), factory });
  const engine = new BoundaryEngine(store);
  try {
    const first = await engine.beginJob({
      kind: 'ingest',
      requestKey: 'req-dup-1',
      jobId: 'job-dup-1',
      now: 400,
    });
    assert.equal(first.deduplicated, false);
    const second = await engine.beginJob({
      kind: 'ingest',
      requestKey: 'req-dup-1',
      now: 401,
    });
    assert.equal(second.deduplicated, true);
    assert.equal(second.job.jobId, first.job.jobId);
    const third = await engine.beginJob({ kind: 'ingest', jobId: 'job-dup-1', now: 402 });
    assert.equal(third.deduplicated, true);
    assert.equal(third.job.jobId, 'job-dup-1');
    assert.equal((await engine.listJobs(first.job.notebookId)).length, 1);

    const value = {
      ...stampOf(first.job),
      noteId: 'note-dup',
      title: '重复结果',
      body: '只写一次',
      lineage: [],
      originalValues: {},
      createdAt: 403,
      updatedAt: 403,
    };
    const applied = await engine.commitJob(first.job, [boundaryWrite('notes', 'note-dup', value)]);
    assert.equal(applied.applied, true);
    assert.equal(applied.duplicate, false);
    const metaAfterFirst = await engine.getMeta(first.job.notebookId);
    assert.equal(metaAfterFirst.version, first.job.version + 1);

    const duplicateCommit = await engine.commitJob(first.job, [
      boundaryWrite('notes', 'note-dup', value),
    ]);
    assert.equal(duplicateCommit.applied, false);
    assert.equal(duplicateCommit.duplicate, true);
    assert.equal(duplicateCommit.version, metaAfterFirst.version);
    assert.equal((await engine.getMeta(first.job.notebookId)).version, metaAfterFirst.version);
    assert.equal((await engine.listRecords('notes', first.job.notebookId)).length, 1);
    assert.deepEqual(await engine.getRecord('notes', 'note-dup', first.job.notebookId), value);
  } finally {
    await store.close();
  }
});

test('部分失败：多写事务中途失败整体回滚，旧状态与版本不变，重试可成功', async () => {
  const factory = new FakeIndexedDB();
  const store = new NotebookStore({ name: tempDbName('partial-fail'), factory });
  const engine = new BoundaryEngine(store);
  try {
    const { job } = await engine.beginJob({ kind: 'derive', jobId: 'job-partial', now: 500 });
    const stamp = stampOf(job);
    const note = {
      ...stamp,
      noteId: 'note-p1',
      title: '笔记一',
      body: '正文一',
      lineage: [],
      originalValues: {},
      createdAt: 501,
      updatedAt: 501,
    };
    const artifact = {
      ...stamp,
      artifactId: 'art-p1',
      kind: 'outline',
      title: '产物二',
      provenance: 'local_compose',
      lineage: [],
      originalValues: {},
      createdAt: 502,
    };
    const metaBefore = await engine.getMeta(job.notebookId);
    factory.beforeWrite = (storeName, op, value) => {
      if (storeName === 'nb_boundary_records' && value && value.collection === 'artifacts') {
        throw new Error('注入部分失败');
      }
    };
    await assert.rejects(
      () =>
        engine.commitJob(job, [
          boundaryWrite('notes', 'note-p1', note),
          boundaryWrite('artifacts', 'art-p1', artifact),
        ]),
      /注入部分失败/,
    );
    factory.beforeWrite = null;

    // 第一笔 note 也随事务回滚，版本不前进，任务标记失败而非半成功
    assert.equal(await engine.getRecord('notes', 'note-p1', job.notebookId), undefined);
    assert.equal(await engine.getRecord('artifacts', 'art-p1', job.notebookId), undefined);
    assert.equal((await engine.getMeta(job.notebookId)).version, metaBefore.version);
    const failedJob = await engine.getJob(job.notebookId, job.jobId);
    assert.equal(failedJob.status, 'failed');
    assert.equal(failedJob.cancelState, 'failed');
    assert.match(failedJob.error, /注入部分失败/);

    // 重试新任务可成功，且版本仍从原版本前进一次
    const retry = (await engine.beginJob({ kind: 'derive', jobId: 'job-partial-retry', now: 503 })).job;
    assert.equal(retry.version, metaBefore.version);
    const retryNote = { ...note, ...stampOf(retry), noteId: 'note-p2', title: '重试笔记' };
    const retryArtifact = {
      ...artifact,
      ...stampOf(retry),
      artifactId: 'art-p2',
      title: '重试产物',
    };
    const result = await engine.commitJob(retry, [
      boundaryWrite('notes', 'note-p2', retryNote),
      boundaryWrite('artifacts', 'art-p2', retryArtifact),
    ]);
    assert.equal(result.applied, true);
    assert.equal(result.version, metaBefore.version + 1);
    assert.deepEqual(await engine.getRecord('notes', 'note-p2', job.notebookId), retryNote);
    assert.deepEqual(await engine.getRecord('artifacts', 'art-p2', job.notebookId), retryArtifact);
    assert.equal(await engine.getRecord('notes', 'note-p1', job.notebookId), undefined);

    // 记录戳不匹配（错版本/错任务号）同样拒绝且不落库
    const badJob = (await engine.beginJob({ kind: 'derive', jobId: 'job-bad-stamp', now: 504 })).job;
    const mismatched = {
      ...stampOf(badJob),
      version: badJob.version + 5,
      noteId: 'note-bad',
      title: '错戳',
      body: '不应写入',
      lineage: [],
      originalValues: {},
      createdAt: 505,
      updatedAt: 505,
    };
    await assert.rejects(
      () => engine.commitJob(badJob, [boundaryWrite('notes', 'note-bad', mismatched)]),
      (err) => err instanceof BoundaryConflictError && err.reason === 'stamp_mismatch',
    );
    assert.equal(await engine.getRecord('notes', 'note-bad', job.notebookId), undefined);
  } finally {
    factory.beforeWrite = null;
    await store.close();
  }
});
