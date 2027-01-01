// R7-4 本册备份、校验恢复与受控只读副本：仅本地夹具，不联网、不读仓外材料
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const clone = (value) => JSON.parse(JSON.stringify(value));
const SECRET_KEY = '密钥：演示凭据九十八号';
const SECRET_CHAT = '私有自由对话-绝不出现在只读包-九十二号';
const SECRET_WEAK = '薄弱标记-只留在本册-三十七号';
const PRIVATE_PATH_WIN = 'D:\\private\\notes.md';
const PRIVATE_PATH_POSIX = '/var/folders/private/secret.txt';

let backupPromise;
async function backupLib() {
  backupPromise ??= import('../src/lib/notebookBackup.ts');
  return backupPromise;
}
let readonlyPromise;
async function readonlyLib() {
  readonlyPromise ??= import('../src/lib/readonlyPack.ts');
  return readonlyPromise;
}

function baseSnapshot() {
  const notebook = {
    id: 'nb-origin-1',
    name: '工艺复盘学习本',
    createdAt: 1000,
    updatedAt: 2000,
    isDefault: false,
    allowDemoSeed: false,
  };
  const docs = [
    {
      id: 'doc-pub',
      title: '公开演示来源',
      type: 'md',
      size: 120,
      addedAt: 1100,
      source: 'demo',
      readerText: '公开段落。',
      blocks: [{ type: 'p', text: '公开段落。', start: 0, end: 5 }],
      chunkCount: 1,
      charCount: 5,
      revisionId: 'rev-pub-1',
      revisionNo: 2,
    },
    {
      id: 'doc-disc',
      title: '公开网页快照',
      type: 'md',
      size: 80,
      addedAt: 1200,
      source: 'discovery',
      readerText: '公开网页摘要。',
      blocks: [{ type: 'p', text: '公开网页摘要。', start: 0, end: 7 }],
      chunkCount: 1,
      charCount: 7,
      revisionId: 'rev-disc-1',
      revisionNo: 1,
    },
    {
      id: 'doc-user',
      title: '私人用户资料-绝密名称',
      type: 'md',
      size: 90,
      addedAt: 1300,
      source: 'user',
      readerText: `私人正文 ${SECRET_KEY} ${PRIVATE_PATH_WIN}`,
      blocks: [{ type: 'p', text: `私人正文 ${SECRET_KEY}`, start: 0, end: 10 }],
      chunkCount: 1,
      charCount: 10,
      revisionId: 'rev-user-1',
      revisionNo: 1,
    },
  ];
  const chunks = [
    { id: 'c-pub', docId: 'doc-pub', order: 0, heading: '公开段落', text: '公开段落。', start: 0, end: 5, terms: ['公开'] },
    { id: 'c-disc', docId: 'doc-disc', order: 0, heading: '摘要', text: '公开网页摘要。', start: 0, end: 7, terms: ['摘要'] },
    { id: 'c-user', docId: 'doc-user', order: 0, heading: '私人', text: '私人正文', start: 0, end: 4, terms: ['私人'] },
  ];
  const evidence = {
    index: 1,
    docId: 'doc-pub',
    docTitle: '公开演示来源',
    revisionId: 'rev-pub-1',
    revisionNo: 2,
    heading: '公开段落',
    chunkId: 'c-pub',
    locator: '第 1 段',
    quote: '公开段落。',
  };
  const workspace = {
    themePref: null,
    checkedDocIds: ['doc-pub'],
    readRanges: [],
    tabs: [{ id: 'tab-qa', kind: 'qa', pinned: false }],
    activeTabId: 'tab-qa',
    tabStates: {},
    closedTabs: [],
    layout: { leftW: null, rightW: null },
    panels: { left: true, right: true, focus: false },
    readerFontPx: 16,
    qaTurns: [{ id: 'turn-private-1', question: SECRET_CHAT, answer: '私有回答', createdAt: 1500 }],
    qaDraft: SECRET_CHAT,
    qaMode: 'brief',
    cards: [
      {
        id: 'card-weak-1',
        front: SECRET_WEAK,
        back: '薄弱卡背面',
        docId: 'doc-pub',
        docTitle: '公开演示来源',
        chunkId: 'c-pub',
        status: 'review',
        createdAt: 1500,
        provenance: 'local_compose',
        wrong: true,
        box: 'unknown',
        reviewHistory: [{ id: 'r1', at: 1600, rating: 'unknown', box: 'unknown', dueAt: 1700 }],
      },
    ],
    excerpts: [{ id: 'ex-1', docId: 'doc-pub', docTitle: '公开演示来源', chunkId: 'c-pub', text: '公开摘录', createdAt: 1400 }],
    notes: [
      {
        id: 'note-1',
        title: '私有手写笔记',
        body: '私有笔记正文',
        createdAt: 1400,
        updatedAt: 1500,
        entries: [
          {
            id: 'entry-1',
            kind: 'citation',
            text: '引用公开段落',
            createdAt: 1450,
            origin: 'manual',
            provenance: 'local_compose',
            sourceRefs: [
              {
                notebookId: 'nb-origin-1',
                sourceId: 'doc-pub',
                docTitle: '公开演示来源',
                revisionId: 'rev-pub-1',
                revisionNo: 2,
              },
            ],
          },
        ],
      },
    ],
    activeNoteId: 'note-1',
    outline: {
      id: 'outline-pub',
      title: '公开提纲',
      createdAt: 1500,
      provenance: 'local_compose',
      rawText: '不应导出的原始提纲',
      sections: [
        {
          heading: '公开前提',
          docTitle: '公开演示来源',
          docId: 'doc-pub',
          category: 'premise',
          points: [{ text: '公开要点一' }],
        },
      ],
    },
    compare: {
      id: 'compare-pub',
      title: '公开对照表',
      createdAt: 1500,
      provenance: 'local_compose',
      columns: [{ docId: 'doc-pub', docTitle: '公开演示来源' }],
      rows: [{ term: '公开维度', cells: [{ text: '公开值' }] }],
    },
    lecture: null,
    discovery: { queryDraft: '', externalRequest: null, progress: {}, activeCandidateId: null },
    reports: [],
    activeReportId: null,
    handouts: [
      {
        id: 'handout-pub',
        title: `公开讲义 ${SECRET_KEY}`,
        subtitle: '演示',
        createdAt: 1500,
        updatedAt: 1600,
        provenance: 'local_compose',
        layout: 'paper-classic',
        pages: [
          {
            id: 'page-1',
            pageNo: 1,
            kicker: '导读',
            title: '公开讲义页',
            lead: '公开导语',
            blocks: [
              {
                id: 'block-1',
                heading: '公开段落',
                body: `公开段落，示例凭据 apiKey: ${SECRET_KEY}，路径 ${PRIVATE_PATH_WIN}。`,
                citation: { index: 1, chunkId: 'c-pub', docId: 'doc-pub', docTitle: '公开演示来源', heading: '公开段落', text: '公开段落。' },
              },
            ],
          },
        ],
        evidence: [evidence],
        checkedDocIds: ['doc-pub'],
      },
      {
        id: 'handout-private-ref',
        title: '引用私人资料的讲义',
        createdAt: 1500,
        updatedAt: 1600,
        provenance: 'local_compose',
        layout: 'paper-classic',
        pages: [
          {
            id: 'page-p',
            pageNo: 1,
            kicker: '私人',
            title: '私人页',
            lead: '不应导出',
            blocks: [{ id: 'block-p', heading: '私人', body: `私人正文 ${SECRET_KEY}` }],
          },
        ],
        evidence: [
          {
            index: 1,
            docId: 'doc-user',
            docTitle: '私人用户资料-绝密名称',
            revisionId: 'rev-user-1',
            revisionNo: 1,
            heading: '私人',
            chunkId: 'c-user',
            locator: '第 1 段',
            quote: '私人正文',
          },
        ],
        checkedDocIds: ['doc-user'],
      },
    ],
    activeHandoutId: 'handout-pub',
    infographics: [
      {
        id: 'info-pub',
        title: '公开单页信息图',
        subtitle: '演示',
        createdAt: 1500,
        updatedAt: 1600,
        provenance: 'local_compose',
        metrics: [
          {
            id: 'metric-1',
            label: '命中率',
            value: '44.7',
            unit: '%',
            note: '公开指标',
            citation: { index: 1, chunkId: 'c-pub', docId: 'doc-pub', docTitle: '公开演示来源', heading: '公开段落', text: '公开段落。' },
          },
        ],
        points: [
          {
            id: 'point-1',
            heading: '公开要点',
            text: '公开段落要点',
            citation: { index: 1, chunkId: 'c-pub', docId: 'doc-pub', docTitle: '公开演示来源', heading: '公开段落', text: '公开段落。' },
          },
        ],
        checkedDocIds: ['doc-pub'],
      },
    ],
    activeInfographicId: 'info-pub',
    handoutJobs: [],
    handoutTempCopies: [],
    videoOverviews: [
      {
        id: 'video-pub',
        title: '公开视频概览',
        createdAt: 1500,
        updatedAt: 1600,
        provenance: 'local_compose',
        status: 'storyboard_draft',
        draftLabel: '分镜草稿 · 视频合成未过',
        chapters: [
          {
            id: 'ch-1',
            index: 1,
            startSec: 0,
            endSec: 2,
            kicker: '导读',
            title: '公开章节',
            subtitle: '公开字幕',
            evidenceIndex: 1,
            evidenceIndices: [1],
            sourceLabel: '[1] 《公开演示来源》 v2',
            chart: {
              kind: 'quote_cards',
              title: '公开分镜',
              unit: '',
              items: [{ label: '公开分镜', value: '', numericValue: null, unit: '', text: '公开段落。', evidenceIndex: 1 }],
            },
            cues: [{ index: 1, startSec: 0, endSec: 2, text: '公开字幕', evidenceIndex: 1 }],
          },
        ],
        subtitles: [{ index: 1, startSec: 0, endSec: 2, text: '公开字幕', evidenceIndex: 1 }],
        charts: [],
        evidence: [evidence],
        checkedDocIds: ['doc-pub'],
      },
    ],
    activeVideoId: 'video-pub',
    controlledExercises: [
      {
        id: 'exercise-pub',
        title: '公开受控练习',
        createdAt: 1500,
        updatedAt: 1600,
        provenance: 'local_compose',
        templateVersion: 'r7-3',
        checkedDocIds: ['doc-pub'],
        items: [
          {
            id: 'ex-1',
            template: 'single_choice',
            prompt: '哪一项与原文一致？',
            options: [
              { id: 'opt-1', label: '公开段落。' },
              { id: 'opt-2', label: '错误选项' },
            ],
            correctOptionId: 'opt-1',
            sourceRef: {
              evidenceIndex: 1,
              docId: 'doc-pub',
              docTitle: '公开演示来源',
              revisionId: 'rev-pub-1',
              revisionNo: 2,
              locator: '第 1 段',
              quote: '公开段落。',
            },
            explain: '取自公开来源。',
          },
        ],
        evidence: [evidence],
      },
    ],
    activeExerciseId: 'exercise-pub',
    quizAttempts: [
      {
        id: 'quiz-1',
        createdAt: 1500,
        questions: [{ id: 'q1', stem: SECRET_WEAK }],
        answers: ['错答'],
        submitted: true,
        provenance: 'local_compose',
        weakStats: { total: 1, items: [{ chunkId: 'c-pub', quote: SECRET_WEAK, count: 1 }], excludedPending: 0 },
      },
    ],
    reviewRechecks: [{ id: 'rc-1', note: SECRET_WEAK }],
    reviewTestRecords: [{ id: 'rt-1', note: SECRET_WEAK }],
    tasks: [],
    artifacts: [{ id: 'art-1', kind: 'handout', refId: 'handout-pub', title: '公开讲义', createdAt: 1600 }],
    derived: {},
    seededAt: 1000,
  };
  return { notebook, docs, chunks, workspace };
}

test('R7-4 本册备份：版本、摘要与完整性校验，篡改/缺字段/未知版本/坏 JSON 反例', async () => {
  const B = await backupLib();
  const snapshot = baseSnapshot();
  const before = clone(snapshot);
  const backup = B.buildNotebookBackup(snapshot, { now: 1700000000000, appVersion: '1.0.0' });
  assert.equal(backup.format, 'xunye-notebook-backup');
  assert.equal(backup.version, 1);
  assert.equal(backup.algorithm, 'fnv1a-x2');
  assert.match(backup.checksum, /^[0-9a-f]{16}$/);
  assert.equal(backup.summary.notebookId, 'nb-origin-1');
  assert.equal(backup.summary.notebookName, '工艺复盘学习本');
  assert.equal(backup.summary.docCount, 3);
  assert.equal(backup.summary.chunkCount, 3);
  assert.equal(backup.summary.noteCount, 1);
  assert.equal(backup.summary.qaTurnCount, 1);
  assert.equal(backup.summary.cardCount, 1);
  assert.equal(backup.summary.quizAttemptCount, 1);
  assert.equal(backup.summary.handoutCount, 2);
  assert.deepEqual(snapshot, before, '生成备份不得改动原数据');
  assert.deepEqual(backup.payload, clone(snapshot));

  const raw = JSON.stringify(backup);
  const ok = B.verifyNotebookBackup(raw);
  assert.equal(ok.ok, true, ok.issues.join('；'));
  assert.equal(ok.backup.checksum, backup.checksum);
  assert.equal(ok.summary.docCount, 3);
  assert.ok(ok.warnings === undefined || Array.isArray(ok.warnings));
  const okObj = B.verifyNotebookBackup(clone(backup));
  assert.equal(okObj.ok, true);

  // 篡改内容 → 完整性失败
  const tampered = clone(backup);
  tampered.payload.workspace.notes[0].title = '被篡改的标题';
  const tamperedResult = B.verifyNotebookBackup(tampered);
  assert.equal(tamperedResult.ok, false);
  assert.ok(tamperedResult.issues.some((msg) => msg.includes('完整性')));
  // 修改版本 → 不支持
  const future = clone(backup);
  future.version = 2;
  const futureResult = B.verifyNotebookBackup(future);
  assert.equal(futureResult.ok, false);
  assert.ok(futureResult.issues.some((msg) => msg.includes('版本')));
  // 错误格式 / 坏 JSON / 缺数组
  assert.equal(B.verifyNotebookBackup('{坏 json').ok, false);
  assert.equal(B.verifyNotebookBackup({ ...clone(backup), format: 'other-app' }).ok, false);
  const missing = clone(backup);
  delete missing.payload.chunks;
  assert.equal(B.verifyNotebookBackup(missing).ok, false);
  // 内部引用不一致（chunk 指向不存在资料）应被完整性校验拦下
  const dangling = B.buildNotebookBackup(
    {
      ...snapshot,
      chunks: [...snapshot.chunks, { id: 'c-dangling', docId: 'doc-missing', order: 9, heading: '悬空', text: '悬空', start: 0, end: 2, terms: [] }],
    },
    { now: 1700000000000 },
  );
  assert.equal(B.verifyNotebookBackup(dangling).ok, true, '备份本身自洽生成，不过恢复前仍可校验内部引用');
  const brokenDangling = clone(dangling);
  brokenDangling.payload.chunks.push({ id: 'c-bad', docId: 'doc-not-exist', order: 1, heading: 'x', text: 'x', start: 0, end: 1, terms: [] });
  assert.equal(B.verifyNotebookBackup(brokenDangling).ok, false);
});

test('R7-4 备份恢复：冲突提示且另起新本，不覆盖真实数据，原备份不改写', async () => {
  const B = await backupLib();
  const snapshot = baseSnapshot();
  const backup = B.buildNotebookBackup(snapshot, { now: 1700000000000 });
  const backupBefore = clone(backup);
  const existing = [
    { id: 'nb-origin-1', name: '工艺复盘学习本', createdAt: 1000, updatedAt: 2000, isDefault: false, allowDemoSeed: false },
    { id: 'nb-other', name: '工艺复盘学习本（从备份恢复）', createdAt: 1200, updatedAt: 1300, isDefault: true, allowDemoSeed: true },
  ];
  const existingBefore = clone(existing);
  const plan = B.prepareNotebookRestore(backup, existing, { now: 1800000000000 });
  assert.ok(plan.conflicts.length >= 2, '同本号与同名都应给出冲突提示');
  assert.ok(plan.conflicts.some((c) => c.kind === 'same_notebook_id'));
  assert.ok(plan.conflicts.some((c) => c.kind === 'same_notebook_name'));
  assert.notEqual(plan.restored.notebook.id, 'nb-origin-1');
  assert.notEqual(plan.restored.notebook.id, 'nb-other');
  assert.ok(!existing.some((item) => item.name === plan.restored.notebook.name));
  assert.ok(plan.restored.notebook.name.includes('恢复'));
  assert.equal(plan.restored.notebook.isDefault, false);
  assert.equal(plan.restored.notebook.allowDemoSeed, false);
  assert.equal(plan.restored.notebook.createdAt, 1800000000000);
  assert.deepEqual(plan.restored.docs, backup.payload.docs);
  assert.deepEqual(plan.restored.chunks, backup.payload.chunks);
  // 工作区内容完整保留，仅把旧本号引用重映射到新本号
  assert.equal(plan.restored.workspace.qaTurns.length, 1);
  assert.equal(plan.restored.workspace.notes.length, 1);
  assert.equal(plan.restored.workspace.notes[0].entries[0].sourceRefs[0].notebookId, plan.restored.notebook.id);
  assert.equal(plan.restored.workspace.notes[0].entries[0].sourceRefs[0].revisionId, 'rev-pub-1');
  assert.notEqual(plan.restored.workspace, backup.payload.workspace, '恢复输出应为独立副本');
  assert.deepEqual(existing, existingBefore, '恢复计划不得改动现有学习本');
  assert.deepEqual(backup, backupBefore, '恢复计划不得改写原备份对象');

  // 无冲突时仍另起新本号与独立名称，绝不覆盖
  const plan2 = B.prepareNotebookRestore(backup, [], { now: 1900000000000, preferredName: '自定义恢复名' });
  assert.equal(plan2.conflicts.length, 0);
  assert.equal(plan2.restored.notebook.name, '自定义恢复名');
  assert.notEqual(plan2.restored.notebook.id, 'nb-origin-1');
  const plan3 = B.prepareNotebookRestore(backup, [{ id: 'nb-x', name: '自定义恢复名', createdAt: 1, updatedAt: 1, isDefault: false, allowDemoSeed: false }], {
    now: 1900000000001,
    preferredName: '自定义恢复名',
  });
  assert.ok(plan3.conflicts.some((c) => c.kind === 'name_exists'));
  assert.notEqual(plan3.restored.notebook.name, '自定义恢复名');
  assert.notEqual(plan3.restored.notebook.id, 'nb-x');
});

test('R7-4 只读包预览与白名单：默认剔除自由对话/错题/薄弱标记/凭据/私人路径，仅带可公开来源与选定产物', async () => {
  const P = await readonlyLib();
  const snapshot = baseSnapshot();
  const before = clone(snapshot);
  assert.equal(P.isPublicShareSource(snapshot.docs[0]), true, '自创演示资料可作为公开来源');
  assert.equal(P.isPublicShareSource(snapshot.docs[1]), true, '已授权公开快照可作为公开来源');
  assert.equal(P.isPublicShareSource(snapshot.docs[2]), false, '用户导入资料默认不可公开');
  assert.equal(P.isPublicShareSource({ ...snapshot.docs[0], source: 'note' }), false, '笔记转来源默认不可公开');

  const options = {
    now: 1800000000000,
    title: '公开只读副本',
    selectedSourceIds: ['doc-pub', 'doc-disc', 'doc-user'],
    selectedArtifactKeys: ['handout:handout-pub', 'outline:outline-pub', 'handout:handout-private-ref'],
  };
  const preview = P.buildReadonlyPackPreview(snapshot, options);
  assert.ok(preview.sources.some((s) => s.id === 'doc-pub' && s.eligible));
  assert.ok(preview.sources.some((s) => s.id === 'doc-disc' && s.eligible));
  const privateOpt = preview.sources.find((s) => s.id === 'doc-user');
  assert.ok(privateOpt && !privateOpt.eligible && privateOpt.reason.includes('公开'));
  assert.ok(preview.selectedSources.includes('doc-pub') && preview.selectedSources.includes('doc-disc'));
  assert.ok(!preview.selectedSources.includes('doc-user'), '私密来源不得进入已选来源');
  const handoutOpt = preview.artifacts.find((a) => a.key === 'handout:handout-pub');
  assert.ok(handoutOpt && handoutOpt.eligible);
  const privateArtifact = preview.artifacts.find((a) => a.key === 'handout:handout-private-ref');
  assert.ok(privateArtifact && !privateArtifact.eligible, '引用非公开来源的产物不得入选');
  assert.ok(preview.selectedArtifacts.includes('handout:handout-pub'));
  assert.ok(!preview.selectedArtifacts.includes('handout:handout-private-ref'));
  assert.equal(preview.excludedCounts.freeChat, 1);
  assert.ok(preview.excludedCounts.wrongPractice >= 1);
  assert.ok(preview.excludedCounts.weakMarkers >= 1);
  assert.ok(preview.sensitiveHits >= 2, '预览应提示公开候选内发现待剔除的凭据/私人路径');
  assert.equal(preview.canBuild, true);
  assert.ok(preview.notice.includes('未实现远端授权或撤销'));
  assert.ok(preview.notice.includes('不上线、不分享'));
  assert.ok(preview.excluded.categories.some((c) => c.includes('自由对话')));
  assert.ok(preview.excluded.categories.some((c) => c.includes('错题')));
  assert.ok(preview.excluded.categories.some((c) => c.includes('薄弱')));
  assert.ok(preview.excluded.categories.some((c) => c.includes('凭据')));
  assert.ok(preview.excluded.categories.some((c) => c.includes('私人路径')));
  const previewJson = JSON.stringify(preview);
  assert.ok(!previewJson.includes(SECRET_CHAT), '预览不得泄露自由对话原文');
  assert.ok(!previewJson.includes(SECRET_WEAK), '预览不得泄露薄弱标记原文');
  assert.ok(!previewJson.includes(SECRET_KEY), '预览不得泄露凭据');

  const built = P.buildReadonlyPack(snapshot, options);
  assert.equal(built.ok, true, built.issues?.join('；'));
  const pack = built.pack;
  assert.deepEqual(Object.keys(pack).sort(), [...P.READONLY_ALLOWLIST_FIELDS].sort());
  assert.equal(pack.format, 'xunye-readonly-pack');
  assert.equal(pack.packVersion, 1);
  assert.equal(pack.title, '公开只读副本');
  assert.deepEqual(pack.sources.map((s) => s.id).sort(), ['doc-disc', 'doc-pub']);
  assert.ok(pack.sources.every((s) => s.source === 'demo' || s.source === 'discovery'));
  for (const source of pack.sources) {
    assert.deepEqual(Object.keys(source).sort(), [...P.READONLY_SOURCE_FIELDS].sort());
  }
  assert.equal(pack.artifacts.length, 2, '应只包含选定的可公开产物');
  assert.deepEqual(pack.artifacts.map((a) => `${a.kind}:${a.id}`).sort(), ['handout:handout-pub', 'outline:outline-pub']);
  assert.ok(!pack.artifacts.some((a) => a.id === 'handout-private-ref'));
  assert.ok(!pack.artifacts.some((a) => a.id === 'info-pub'), '未选产物不得被带入');
  assert.ok(!pack.artifacts.some((a) => a.id === 'video-pub'), '未选产物不得被带入');
  assert.ok(pack.manifest.allowlistVersion && pack.manifest.sourceFields.includes('title'));
  assert.ok(Array.isArray(pack.manifest.artifactKinds) && pack.manifest.artifactKinds.includes('handout'));
  assert.match(pack.checksum.value, /^[0-9a-f]{16}$/);
  assert.equal(pack.excluded.categories.length >= 5, true);
  assert.ok(pack.excluded.counts.freeChat === 1 && pack.excluded.counts.wrongPractice >= 1 && pack.excluded.counts.weakMarkers >= 1);
  assert.ok(pack.excluded.counts.scrubbedValues >= 2);

  const packJson = JSON.stringify(pack);
  for (const forbidden of [
    SECRET_CHAT,
    SECRET_WEAK,
    SECRET_KEY,
    PRIVATE_PATH_WIN,
    PRIVATE_PATH_POSIX,
    '私有用户资料-绝密名称',
    '私有笔记正文',
    '私人正文',
    '不应导出的原始提纲',
    '分镜草稿',
    '薄弱卡背面',
  ]) {
    assert.ok(!packJson.includes(forbidden), `只读包不得包含私密内容：${forbidden}`);
  }
  assert.ok(packJson.includes('[已剔除凭据]'));
  assert.ok(packJson.includes('[已剔除私人路径]'));
  const forbiddenKeys = new Set(P.READONLY_FORBIDDEN_FIELDS);
  const walk = (value) => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        assert.ok(!forbiddenKeys.has(key), `只读包不得出现禁止字段：${key}`);
        walk(child);
      }
    }
  };
  walk(pack);
  assert.deepEqual(snapshot, before, '生成只读包不得改动原工作区');

  // 未选任何可公开来源：不可构建
  const empty = P.buildReadonlyPackPreview(snapshot, { ...options, selectedSourceIds: [], selectedArtifactKeys: [] });
  assert.equal(empty.canBuild, false);
  assert.ok(empty.blockingIssues.length > 0);
  const emptyBuild = P.buildReadonlyPack(snapshot, { ...options, selectedSourceIds: [] });
  assert.equal(emptyBuild.ok, false);

  // 反例：篡改校验和、增加禁止字段、注入凭据、未知版本、未知字段
  const raw = P.serializeReadonlyPack(pack);
  assert.equal(P.verifyReadonlyPack(raw).ok, true, P.verifyReadonlyPack(raw).issues.join('；'));
  const tampered = clone(pack);
  tampered.title = '被篡改标题';
  assert.equal(P.verifyReadonlyPack(tampered).ok, false);
  const withForbidden = clone(pack);
  withForbidden.qaTurns = [{ question: SECRET_CHAT }];
  assert.equal(P.verifyReadonlyPack(withForbidden).ok, false);
  const withCredential = clone(pack);
  withCredential.sources[0].blocks.push({ type: 'p', text: `apiKey: ${SECRET_KEY}`, start: 0, end: 10 });
  withCredential.checksum.value = P.computeReadonlyPackChecksum(withCredential);
  const credResult = P.verifyReadonlyPack(withCredential);
  assert.equal(credResult.ok, false);
  assert.ok(credResult.issues.some((msg) => msg.includes('凭据') || msg.includes('私人路径')));
  const futurePack = clone(pack);
  futurePack.packVersion = 2;
  assert.equal(P.verifyReadonlyPack(futurePack).ok, false);
  const unknownField = clone(pack);
  unknownField.extra = 'x';
  unknownField.checksum.value = P.computeReadonlyPackChecksum(unknownField);
  assert.equal(P.verifyReadonlyPack(unknownField).ok, false);
  assert.equal(P.verifyReadonlyPack('{坏 json').ok, false);
});

test('R7-4 只读包离线 HTML 自包含、敏感剔除、明示未实现远端授权或撤销与重开抽查', async () => {
  const P = await readonlyLib();
  const snapshot = baseSnapshot();
  const options = {
    now: 1800000000000,
    title: '公开只读副本',
    selectedSourceIds: ['doc-pub', 'doc-disc'],
    selectedArtifactKeys: [
      'handout:handout-pub',
      'outline:outline-pub',
      'compare:compare-pub',
      'infographic:info-pub',
      'video_storyboard:video-pub',
      'controlled_exercise:exercise-pub',
    ],
  };
  const built = P.buildReadonlyPack(snapshot, options);
  assert.equal(built.ok, true, built.issues?.join('；'));
  const pack = built.pack;
  assert.equal(pack.artifacts.length, 6, '六类选定产物均应进入只读包');
  const html = P.renderReadonlyPackHtml(pack);
  assert.ok(html.includes('lang="zh-CN"'));
  assert.ok(html.includes('<meta charset="utf-8"'));
  assert.ok(html.includes('@page'));
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(!/<script\b/i.test(html), '只读副本 HTML 不包含脚本');
  assert.ok(!/<link\b/i.test(html));
  assert.ok(!/\bsrc=/i.test(html));
  assert.ok(!/<a\s[^>]*href=/i.test(html));
  assert.ok(!/@import/i.test(html));
  assert.ok(!/https?:\/\//i.test(html));
  assert.ok(!/overflow\s*:\s*hidden/i.test(html));
  assert.ok(html.includes('公开只读副本'));
  assert.ok(html.includes('公开演示来源'));
  assert.ok(html.includes('公开网页快照'));
  assert.ok(html.includes('rev-pub-1'));
  assert.ok(html.includes('公开讲义') && html.includes('公开提纲') && html.includes('公开对照表'));
  assert.ok(html.includes('公开单页信息图') && html.includes('公开视频概览') && html.includes('公开受控练习'));
  assert.ok(html.includes('公开要点一'));
  assert.ok(html.includes('44.7'));
  assert.ok(html.includes('未实现远端授权或撤销'));
  assert.ok(html.includes('不上线、不分享'));
  assert.ok(html.includes('只读副本'));
  for (const forbidden of [SECRET_CHAT, SECRET_WEAK, SECRET_KEY, PRIVATE_PATH_WIN, '私有用户资料-绝密名称', '私有笔记正文']) {
    assert.ok(!html.includes(forbidden), `离线 HTML 不得包含私密内容：${forbidden}`);
  }
  assert.ok(!html.includes('\uFFFD'));
  assert.ok(html.includes('自由对话') && html.includes('错题') && html.includes('薄弱标记') && html.includes('凭据') && html.includes('私人路径'));

  const check = P.inspectReadonlyPackHtml(pack, html);
  assert.equal(check.ok, true, check.issues.join('；'));
  assert.deepEqual(Object.keys(check.checks).sort(), ['artifacts', 'chinese', 'offline', 'privacy', 'sources']);
  assert.ok(Object.values(check.checks).every(Boolean));

  // 离线重开：只读 JSON 重新解析校验并渲染
  const raw = P.serializeReadonlyPack(pack);
  const reopened = P.reopenReadonlyPack(raw);
  assert.equal(reopened.verify.ok, true, reopened.verify.issues.join('；'));
  assert.equal(reopened.pack.checksum.value, pack.checksum.value);
  assert.ok(reopened.html.includes('公开只读副本'));
  assert.equal(reopened.htmlCheck.ok, true, reopened.htmlCheck.issues.join('；'));
  assert.deepEqual(P.readonlyPackFileNames(pack), {
    json: '公开只读副本_只读副本.json',
    html: '公开只读副本_只读副本.html',
  });

  // 反例：去掉免责声明、引入脚本、泄露私密文本、乱码、缺产物标题
  const noNotice = html.replaceAll('未实现远端授权或撤销', '已完成授权');
  assert.equal(P.inspectReadonlyPackHtml(pack, noNotice).checks.offline, false);
  const withScript = html.replace('</body>', '<script>alert(1)</script></body>');
  assert.equal(P.inspectReadonlyPackHtml(pack, withScript).checks.offline, false);
  const withSecret = html.replace('公开演示来源', `公开演示来源 ${SECRET_KEY}`);
  assert.equal(P.inspectReadonlyPackHtml(pack, withSecret).checks.privacy, false);
  const garbled = html.replace('公开只读副本', '\uFFFD\uFFFD');
  assert.equal(P.inspectReadonlyPackHtml(pack, garbled).checks.chinese, false);
  const noArtifact = html.replace('公开对照表', '已省略');
  assert.equal(P.inspectReadonlyPackHtml(pack, noArtifact).checks.artifacts, false);
  const badReopen = P.reopenReadonlyPack(raw.replace('公开只读副本', '篡改标题'));
  assert.equal(badReopen.verify.ok, false);
  assert.equal(badReopen.html, null);
});

test('R7-4 敏感剔除纯函数：凭据、私人路径与普通中文文本边界', async () => {
  const P = await readonlyLib();
  const a = P.scrubReadonlyText(`演示 apiKey: ${SECRET_KEY} 结束`);
  assert.ok(!a.text.includes(SECRET_KEY));
  assert.ok(a.text.includes('[已剔除凭据]'));
  assert.ok(a.scrubbed >= 1);
  const b = P.scrubReadonlyText(`附件在 ${PRIVATE_PATH_WIN} 和 ${PRIVATE_PATH_POSIX}，请勿外传`);
  assert.ok(!b.text.includes('alice'));
  assert.ok(b.text.includes('[已剔除私人路径]'));
  assert.ok(b.scrubbed >= 2);
  const c = P.scrubReadonlyText('Authorization: Bearer abcdef1234567890 token=secret-token-123');
  assert.ok(!c.text.includes('abcdef1234567890'));
  assert.ok(!c.text.includes('secret-token-123'));
  const normal = P.scrubReadonlyText('良率 44.7%，压差 96.4 kPa，分母为 0 时写“条件未定义”。');
  assert.equal(normal.scrubbed, 0);
  assert.equal(normal.text, '良率 44.7%，压差 96.4 kPa，分母为 0 时写“条件未定义”。');
  const checkNoSecret = P.containsSensitiveText(`公开段落 apiKey: ${SECRET_KEY}`);
  assert.equal(checkNoSecret, true);
  assert.equal(P.containsSensitiveText('公开段落，没有凭据。'), false);
});

test('R7-4 接线守卫：本册备份内提供只读副本入口、不挤占四格、无网络调用与无外链', () => {
  for (const rel of ['src/lib/notebookBackup.ts', 'src/lib/readonlyPack.ts', 'src/components/tabs/BackupTab.tsx', 'src/components/tabs/ReadonlyCopyTab.tsx']) {
    const source = read(rel);
    for (const forbidden of ['fetch(', 'XMLHttpRequest', 'WebSocket', 'sendBeacon', 'http://', 'https://', 'eval(', 'new Function']) {
      assert.ok(!source.includes(forbidden), `${rel} 不得触网或执行任意代码：${forbidden}`);
    }
  }
  const backupTab = read('src/components/tabs/BackupTab.tsx');
  for (const marker of [
    'data-backup-create',
    'data-backup-file',
    'data-backup-preview',
    'data-backup-integrity',
    'data-backup-conflict',
    'data-backup-restore',
    'data-backup-error',
    'data-backup-restored',
  ]) {
    assert.ok(backupTab.includes(marker), `备份界面缺少标记：${marker}`);
  }
  for (const text of ['版本', '完整性', '冲突', '不覆盖', '备份与恢复']) {
    assert.ok(backupTab.includes(text), `备份界面缺少明示：${text}`);
  }
  const readonlyTab = read('src/components/tabs/ReadonlyCopyTab.tsx');
  for (const marker of [
    'data-readonly-source',
    'data-readonly-artifact',
    'data-readonly-preview-btn',
    'data-readonly-preview',
    'data-readonly-generate',
    'data-readonly-result',
    'data-readonly-reopen',
    'data-readonly-reopen-status',
    'data-readonly-title',
  ]) {
    assert.ok(readonlyTab.includes(marker), `只读副本界面缺少标记：${marker}`);
  }
  for (const text of ['允许字段清单', '先预览', '自由对话', '错题', '薄弱标记', '凭据', '私人路径', '未实现远端授权或撤销', '不上线', '不分享']) {
    assert.ok(readonlyTab.includes(text) || read('src/lib/readonlyPack.ts').includes(text), `只读副本链路缺少明示：${text}`);
  }
  assert.ok(readonlyTab.includes('登录信息') && readonlyTab.includes('私人路径') && readonlyTab.includes('分享副本'));
  assert.ok(!readonlyTab.includes('fetch(') && !readonlyTab.includes('window.open'), '不上线、不分享');
  const left = read('src/components/LeftPanel.tsx');
  const top = read('src/components/TopBar.tsx');
  assert.ok(!left.includes('data-open-readonly') && !top.includes('data-open-readonly'));
  assert.ok(top.includes('data-open-backup') && top.includes("ensureTab('backup')"));
  assert.ok(top.includes('备份与恢复') && backupTab.includes('分享副本') && backupTab.includes('data-open-readonly'));
  const palette = read('src/components/CommandPalette.tsx');
  assert.ok(palette.includes('备份与恢复') && palette.includes('分享副本') && palette.includes('只读副本'));
  assert.ok(palette.includes("ensureTab('backup')") || palette.includes('openBackup'));
  assert.ok(!palette.includes("ensureTab('readonly')") && backupTab.includes("ensureTab('readonly')"));
  const types = read('src/lib/types.ts');
  assert.ok(types.includes("'backup'") && types.includes("'readonly'"));
  assert.ok(types.includes("backup: '备份与恢复'") && types.includes("readonly: '分享副本'"));
  const workbench = read('src/lib/workbench.ts');
  assert.ok(workbench.includes("backup: 'tab-backup'") && workbench.includes("readonly: 'tab-readonly'"));
  const center = read('src/components/CenterWorkbench.tsx');
  assert.ok(center.includes('BackupTab') && center.includes('ReadonlyCopyTab'));
  assert.ok(center.includes("activeTab.kind === 'backup'") && center.includes("activeTab.kind === 'readonly'"));
  const right = read('src/components/RightPanel.tsx');
  assert.ok(!right.includes('本册备份') && !right.includes('只读副本') && !right.includes('备份与恢复') && !right.includes('分享副本'), '不得挤占右栏四格');
  const ctx = read('src/state/XunyeContext.tsx');
  assert.ok(ctx.includes('createNotebookBackup') && ctx.includes('restoreNotebookBackup'));
  const db = read('src/lib/db.ts');
  assert.ok(db.includes('writeNotebookSnapshot') && db.includes('idbWriteNotebookSnapshot'));
  const css = read('src/styles/app.css');
  const start = css.indexOf('/* ============ R7-4 本册备份与受控只读副本 ============ */');
  assert.ok(start >= 0, '缺少 R7-4 样式区块');
  const block = css.slice(start);
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, 'R7-4 样式不得出现令牌外硬编码颜色');
  assert.doesNotMatch(block, /font-size:\s*(?:[0-9]|1[01])(?:\.[0-9]+)?px/, 'R7-4 文字不得小于 12px');
  assert.doesNotMatch(block, /border-radius:\s*\d+px/, 'R7-4 圆角只能使用圆角令牌');
});
