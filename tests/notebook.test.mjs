// 学习本数据层与无损迁移测试：每个用例使用独立临时内存 IndexedDB，不触碰真实库
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeIndexedDB } from './helpers/fake-indexeddb.mjs';
import {
  DEFAULT_NOTEBOOK_ID,
  DEFAULT_NOTEBOOK_NAME,
  NotebookStore,
  shouldSeedDemo,
} from '../src/lib/db.ts';
import { createDefaultWorkspace } from '../src/lib/types.ts';
import { NotebookBm25Index } from '../src/worker/indexer.ts';

let seq = 0;
function tempDbName(label) {
  seq += 1;
  return `xunye-test-${label}-${Date.now()}-${seq}`;
}

function makeDoc(id, title, addedAt = 1000) {
  return {
    id,
    title,
    type: 'md',
    size: 12,
    addedAt,
    source: 'user',
    readerText: `${title} 正文`,
    blocks: [{ type: 'p', text: `${title} 正文`, start: 0, end: 6 }],
    chunkCount: 1,
    charCount: 6,
  };
}

function makeChunk(docId, text, order = 0) {
  return {
    id: `${docId}-c${order}`,
    docId,
    order,
    heading: '',
    text,
    start: 0,
    end: text.length,
  };
}

function openDb(factory, name, version, onUpgrade) {
  return new Promise((resolve, reject) => {
    const req = version === undefined ? factory.open(name) : factory.open(name, version);
    if (onUpgrade) req.onupgradeneeded = () => onUpgrade(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function putRecords(db, storeName, records) {
  if (records.length === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
    for (const record of records) tx.objectStore(storeName).put(record);
  });
}

function getAllRecords(db, storeName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function seedLegacyV1(factory, dbName, { docs = [], chunks = [], workspace }) {
  const db = await openDb(factory, dbName, 1, (dbInstance) => {
    dbInstance.createObjectStore('docs', { keyPath: 'id' });
    const chunkStore = dbInstance.createObjectStore('chunks', { keyPath: 'id' });
    chunkStore.createIndex('docId', 'docId', { unique: false });
    dbInstance.createObjectStore('kv', { keyPath: 'key' });
  });
  try {
    await putRecords(db, 'docs', docs);
    await putRecords(db, 'chunks', chunks);
    if (workspace !== undefined) {
      await putRecords(db, 'kv', [{ key: 'workspace', value: workspace }]);
    }
  } finally {
    db.close();
  }
}

async function readRawStore(factory, dbName, storeName) {
  const db = await openDb(factory, dbName);
  try {
    return await getAllRecords(db, storeName);
  } finally {
    db.close();
  }
}

function legacyWorkspace() {
  const base = createDefaultWorkspace(500);
  const legacy = {
    ...base,
    themePref: 'dark',
    checkedDocIds: ['legacy-doc-1'],
    activeTabId: 'tab-notes',
    layout: { leftW: 260, rightW: 320 },
    readerFontPx: 18,
    notes: [
      { id: 'legacy-note-1', title: '旧笔记', body: '旧正文', createdAt: 510, updatedAt: 520 },
    ],
    cards: [
      { id: 'legacy-card-1', term: '旧术语', definition: '旧解释', createdAt: 511 },
    ],
    excerpts: [
      {
        id: 'legacy-exc-1',
        text: '旧摘录正文',
        docId: 'legacy-doc-1',
        docTitle: '旧资料',
        createdAt: 512,
      },
    ],
    qaDraft: '旧草稿',
    seededAt: 777,
  };
  delete legacy.tasks;
  return legacy;
}

test('迁移 v1 旧数据：仅迁入默认本、内容无损、旧仓保留、重复迁移不重复写', async () => {
  const factory = new FakeIndexedDB();
  const dbName = tempDbName('migrate');
  const legacyWs = legacyWorkspace();
  const oldDocs = [makeDoc('legacy-doc-1', '旧资料', 100), makeDoc('legacy-doc-2', '旧资料二', 200)];
  const oldChunks = [
    makeChunk('legacy-doc-1', '旧资料正文命中率'),
    makeChunk('legacy-doc-2', '第二份旧资料召回率'),
  ];
  await seedLegacyV1(factory, dbName, {
    docs: oldDocs,
    chunks: oldChunks,
    workspace: legacyWs,
  });

  const store = new NotebookStore({ name: dbName, factory });
  try {
    const first = await store.migrate();
    assert.deepEqual(first, { migrated: true, defaultNotebookId: DEFAULT_NOTEBOOK_ID });

    const notebooks = await store.listNotebooks();
    assert.equal(notebooks.length, 1);
    assert.equal(notebooks[0].id, DEFAULT_NOTEBOOK_ID);
    assert.equal(notebooks[0].name, DEFAULT_NOTEBOOK_NAME);
    assert.equal(notebooks[0].isDefault, true);
    assert.equal(notebooks[0].allowDemoSeed, false);
    assert.equal(await store.getActiveNotebookId(), DEFAULT_NOTEBOOK_ID);

    const migratedDocs = await store.getDocs();
    assert.deepEqual(migratedDocs, oldDocs);
    const migratedChunks = await store.getChunks();
    assert.deepEqual(
      migratedChunks,
      [...oldChunks].sort((a, b) => a.docId.localeCompare(b.docId) || a.order - b.order),
    );
    const migratedWs = await store.loadWorkspace();
    for (const [key, value] of Object.entries(legacyWs)) {
      assert.deepEqual(migratedWs[key], value, `迁移字段 ${key} 应无损保留`);
    }
    assert.deepEqual(migratedWs.tasks, []);

    const writesAfterFirst = factory.stats.writes;
    const second = await store.migrate();
    assert.deepEqual(second, { migrated: false, defaultNotebookId: DEFAULT_NOTEBOOK_ID });
    assert.equal(factory.stats.writes, writesAfterFirst, '重复迁移不得产生写入');
    assert.equal((await store.listNotebooks()).length, 1);
    assert.equal((await store.getDocs()).length, oldDocs.length);
    assert.equal((await store.getChunks()).length, oldChunks.length);

    const rawDocs = await readRawStore(factory, dbName, 'docs');
    const rawChunks = await readRawStore(factory, dbName, 'chunks');
    const rawKv = await readRawStore(factory, dbName, 'kv');
    assert.deepEqual(rawDocs, oldDocs, '旧 docs 仓库不得被清空或改写');
    assert.deepEqual(rawChunks, oldChunks, '旧 chunks 仓库不得被清空或改写');
    const legacyRecord = rawKv.find((item) => item.key === 'workspace');
    assert.ok(legacyRecord, '旧 workspace 记录必须保留');
    assert.deepEqual(legacyRecord.value, legacyWs);
  } finally {
    await store.close();
  }
});

test('新学习本边界：默认本允许首次演示，新本为空且不会自动填入演示数据', async () => {
  const factory = new FakeIndexedDB();
  const dbName = tempDbName('new-empty');
  const store = new NotebookStore({ name: dbName, factory });
  try {
    const defaultNotebook = await store.getActiveNotebook();
    assert.equal(defaultNotebook.id, DEFAULT_NOTEBOOK_ID);
    assert.equal(defaultNotebook.allowDemoSeed, true);
    const defaultWs = createDefaultWorkspace(900);
    assert.equal(shouldSeedDemo(defaultNotebook, [], defaultWs), true);

    const created = await store.createNotebook('第二个学习本', { id: 'nb-empty', now: 2000 });
    assert.equal(created.name, '第二个学习本');
    assert.equal(created.isDefault, false);
    assert.equal(created.allowDemoSeed, false);
    assert.deepEqual(await store.getDocs('nb-empty'), []);
    assert.deepEqual(await store.getChunks('nb-empty'), []);
    const emptyWs = await store.loadWorkspace('nb-empty');
    assert.deepEqual(emptyWs.checkedDocIds, []);
    assert.deepEqual(emptyWs.notes, []);
    assert.deepEqual(emptyWs.cards, []);
    assert.deepEqual(emptyWs.excerpts, []);
    assert.deepEqual(emptyWs.tasks, []);
    assert.equal(emptyWs.seededAt, null);
    assert.equal(shouldSeedDemo(created, [], emptyWs), false);
    assert.deepEqual((await store.getSnapshot('nb-empty')).cacheKeys, []);

    // 默认本写入演示/资料后，新本保持空白
    await store.saveDocWithChunks(makeDoc('demo-doc', '演示资料'), [
      makeChunk('demo-doc', '命中率演示'),
    ]);
    assert.equal((await store.getDocs(DEFAULT_NOTEBOOK_ID)).length, 1);
    assert.deepEqual(await store.getDocs('nb-empty'), []);
  } finally {
    await store.close();
  }
});

test('两本同名同词不串本：资料、工作区、缓存与检索索引完全隔离', async () => {
  const factory = new FakeIndexedDB();
  const dbName = tempDbName('isolation');
  const store = new NotebookStore({ name: dbName, factory });
  try {
    await store.createNotebook('同名学习本', { id: 'nb-a', now: 1100 });
    await store.createNotebook('同名学习本', { id: 'nb-b', now: 1200 });

    // 两本使用相同资料 id、相同术语，验证复合键不互相覆盖
    const docA = makeDoc('shared-doc', '同名资料', 1101);
    const docB = makeDoc('shared-doc', '同名资料', 1201);
    docA.readerText = '甲本资料正文 召回率';
    docB.readerText = '乙本资料正文 召回率';
    const chunkA = makeChunk('shared-doc', '甲本秘密：召回率用于命中率统计');
    const chunkB = makeChunk('shared-doc', '乙本秘密：召回率口径不同');
    chunkA.id = 'shared-chunk';
    chunkB.id = 'shared-chunk';

    await store.saveDocWithChunks(docA, [chunkA], 'nb-a');
    await store.saveDocWithChunks(docB, [chunkB], 'nb-b');

    const wsA = createDefaultWorkspace(1100);
    wsA.themePref = 'dark';
    wsA.checkedDocIds = ['shared-doc'];
    wsA.notes = [{ id: 'n-a', title: '甲本笔记', body: '甲本手写', createdAt: 1, updatedAt: 2 }];
    wsA.cards = [{ id: 'c-a', front: '甲问', back: '甲答' }];
    wsA.excerpts = [{ id: 'e-a', text: '甲摘录', docId: 'shared-doc', docTitle: '同名资料', createdAt: 1 }];
    wsA.tasks = [{ id: 't-a', title: '甲任务', done: false, createdAt: 1, updatedAt: 1 }];
    wsA.layout = { leftW: 250, rightW: 310 };
    wsA.activeTabId = 'tab-notes';

    const wsB = createDefaultWorkspace(1200);
    wsB.themePref = 'light';
    wsB.checkedDocIds = ['b-only-check'];
    wsB.notes = [{ id: 'n-b', title: '乙本笔记', body: '乙本手写', createdAt: 3, updatedAt: 4 }];
    wsB.cards = [{ id: 'c-b', front: '乙问', back: '乙答' }];
    wsB.excerpts = [{ id: 'e-b', text: '乙摘录', docId: 'shared-doc', docTitle: '同名资料', createdAt: 2 }];
    wsB.tasks = [{ id: 't-b', title: '乙任务', done: true, createdAt: 2, updatedAt: 2 }];
    wsB.layout = { leftW: 180, rightW: 220 };
    wsB.activeTabId = 'tab-qa';

    await store.saveWorkspace(wsA, 'nb-a');
    await store.saveWorkspace(wsB, 'nb-b');
    await store.setCache('lastQuery', '甲本缓存', 'nb-a');
    await store.setCache('onlyA', { count: 1 }, 'nb-a');
    await store.setCache('lastQuery', '乙本缓存', 'nb-b');

    const snapA = await store.getSnapshot('nb-a');
    const snapB = await store.getSnapshot('nb-b');
    assert.equal(snapA.notebook.name, '同名学习本');
    assert.equal(snapB.notebook.name, '同名学习本');
    assert.equal(snapA.docs[0].readerText, '甲本资料正文 召回率');
    assert.equal(snapB.docs[0].readerText, '乙本资料正文 召回率');
    assert.equal(snapA.chunks[0].text, '甲本秘密：召回率用于命中率统计');
    assert.equal(snapB.chunks[0].text, '乙本秘密：召回率口径不同');
    assert.equal(snapA.docs.length, 1);
    assert.equal(snapB.docs.length, 1);

    assert.equal(snapA.workspace.checkedDocIds[0], 'shared-doc');
    assert.equal(snapB.workspace.checkedDocIds[0], 'b-only-check');
    assert.equal(snapA.workspace.notes[0].title, '甲本笔记');
    assert.equal(snapB.workspace.notes[0].title, '乙本笔记');
    assert.equal(snapA.workspace.cards[0].front, '甲问');
    assert.equal(snapB.workspace.cards[0].front, '乙问');
    assert.equal(snapA.workspace.excerpts[0].text, '甲摘录');
    assert.equal(snapB.workspace.excerpts[0].text, '乙摘录');
    assert.equal(snapA.workspace.tasks[0].title, '甲任务');
    assert.equal(snapB.workspace.tasks[0].title, '乙任务');
    assert.equal(snapA.workspace.layout.leftW, 250);
    assert.equal(snapB.workspace.layout.leftW, 180);
    assert.equal(snapA.workspace.activeTabId, 'tab-notes');
    assert.equal(snapB.workspace.activeTabId, 'tab-qa');
    assert.equal(snapA.workspace.themePref, 'dark');
    assert.equal(snapB.workspace.themePref, 'light');

    assert.deepEqual(snapA.cacheKeys, ['lastQuery', 'onlyA']);
    assert.deepEqual(snapB.cacheKeys, ['lastQuery']);
    assert.equal(await store.getCache('lastQuery', 'nb-a'), '甲本缓存');
    assert.equal(await store.getCache('lastQuery', 'nb-b'), '乙本缓存');
    assert.equal(await store.getCache('onlyA', 'nb-b'), undefined);

    // 覆盖甲本同名资料不得影响乙本
    const docA2 = makeDoc('shared-doc', '同名资料', 1101);
    docA2.readerText = '甲本更新正文';
    await store.saveDocWithChunks(docA2, [makeChunk('shared-doc', '甲本更新切块')], 'nb-a');
    assert.equal((await store.getDocs('nb-a'))[0].readerText, '甲本更新正文');
    assert.equal((await store.getDocs('nb-b'))[0].readerText, '乙本资料正文 召回率');
    assert.equal((await store.getChunks('nb-b'))[0].text, '乙本秘密：召回率口径不同');

    // 检索索引按学习本隔离：同一 docId、同一术语各查各本
    const index = new NotebookBm25Index();
    index.addDoc('nb-a', 'shared-doc', [chunkA]);
    index.addDoc('nb-b', 'shared-doc', [chunkB]);
    const hitsA = index.search('nb-a', '召回率', ['shared-doc'], 5);
    const hitsB = index.search('nb-b', '召回率', ['shared-doc'], 5);
    assert.ok(hitsA.length > 0);
    assert.ok(hitsB.length > 0);
    assert.ok(hitsA.every((hit) => hit.text.includes('甲本秘密')));
    assert.ok(hitsB.every((hit) => hit.text.includes('乙本秘密')));
    index.removeDoc('nb-a', 'shared-doc');
    assert.deepEqual(index.search('nb-a', '召回率', ['shared-doc'], 5), []);
    assert.ok(index.search('nb-b', '召回率', ['shared-doc'], 5).length > 0);
    index.removeNotebook('nb-b');
    assert.deepEqual(index.search('nb-b', '召回率', ['shared-doc'], 5), []);
    assert.throws(() => index.search('', '召回率', ['shared-doc']), /缺少学习本标识/);
  } finally {
    await store.close();
  }
});

test('切回与重开：active 持久化、旧接口跟随 active、关闭重开仍不串本', async () => {
  const factory = new FakeIndexedDB();
  const dbName = tempDbName('switch-reopen');
  let store = new NotebookStore({ name: dbName, factory });
  try {
    await store.createNotebook('同名学习本', { id: 'nb-a', now: 100 });
    await store.createNotebook('同名学习本', { id: 'nb-b', now: 200 });
    await store.saveDocWithChunks(makeDoc('doc-a', '甲资料', 101), [makeChunk('doc-a', '甲切块')], 'nb-a');
    await store.saveDocWithChunks(makeDoc('doc-b', '乙资料', 201), [makeChunk('doc-b', '乙切块')], 'nb-b');
    const wsA = createDefaultWorkspace(101);
    wsA.qaDraft = '甲草稿';
    const wsB = createDefaultWorkspace(201);
    wsB.qaDraft = '乙草稿';
    await store.saveWorkspace(wsA, 'nb-a');
    await store.saveWorkspace(wsB, 'nb-b');
    await store.setCache('activeCache', 'A', 'nb-a');
    await store.setCache('activeCache', 'B', 'nb-b');

    await store.setActiveNotebook('nb-a');
    assert.equal(await store.getActiveNotebookId(), 'nb-a');
    assert.equal((await store.getDocs())[0].id, 'doc-a');
    const editedA = { ...wsA, qaDraft: '甲草稿-改' };
    await store.saveWorkspace(editedA); // 省略 notebookId 时写入 active
    assert.equal((await store.loadWorkspace()).qaDraft, '甲草稿-改');
    assert.equal((await store.loadWorkspace('nb-b')).qaDraft, '乙草稿');

    await store.setActiveNotebook('nb-b');
    assert.equal(await store.getActiveNotebookId(), 'nb-b');
    assert.equal((await store.getDocs())[0].id, 'doc-b');
    assert.equal(await store.getCache('activeCache'), 'B');
    const editedB = { ...wsB, qaDraft: '乙草稿-改' };
    await store.saveWorkspace(editedB);
    assert.equal((await store.loadWorkspace('nb-a')).qaDraft, '甲草稿-改');

    await store.setActiveNotebook('nb-a');
    assert.equal((await store.getDocs())[0].id, 'doc-a');
    assert.equal(await store.getCache('activeCache'), 'A');
    assert.equal((await store.loadWorkspace()).qaDraft, '甲草稿-改');

    // 重开：关闭连接后重新打开同一临时库，重复迁移不写且 active 保持
    await store.setActiveNotebook('nb-b');
    await store.close();
    const writesBeforeReopen = factory.stats.writes;
    store = new NotebookStore({ name: dbName, factory });
    assert.deepEqual(await store.migrate(), {
      migrated: false,
      defaultNotebookId: DEFAULT_NOTEBOOK_ID,
    });
    assert.equal(factory.stats.writes, writesBeforeReopen);
    assert.equal(await store.getActiveNotebookId(), 'nb-b');
    assert.equal((await store.getDocs())[0].id, 'doc-b');
    assert.equal((await store.loadWorkspace()).qaDraft, '乙草稿-改');
    assert.equal((await store.getDocs('nb-a'))[0].id, 'doc-a');
    assert.equal((await store.loadWorkspace('nb-a')).qaDraft, '甲草稿-改');
    assert.equal(await store.getCache('activeCache', 'nb-a'), 'A');
    assert.equal(await store.getCache('activeCache', 'nb-b'), 'B');
    assert.equal(await store.getCache('activeCache'), 'B');
  } finally {
    await store.close();
  }
});

test('删除测试本：只清理该本数据并回退 active，默认本不可删除', async () => {
  const factory = new FakeIndexedDB();
  const dbName = tempDbName('delete');
  const store = new NotebookStore({ name: dbName, factory });
  try {
    await store.saveDocWithChunks(makeDoc('default-doc', '默认资料', 50), [
      makeChunk('default-doc', '默认切块'),
    ]);
    const defaultWs = createDefaultWorkspace(50);
    defaultWs.qaDraft = '默认草稿';
    await store.saveWorkspace(defaultWs, DEFAULT_NOTEBOOK_ID);
    await store.setCache('defaultCache', 'keep', DEFAULT_NOTEBOOK_ID);

    await store.createNotebook('待删测试本', { id: 'nb-del', now: 300 });
    await store.createNotebook('保留测试本', { id: 'nb-keep', now: 400 });
    await store.saveDocWithChunks(makeDoc('del-doc', '待删资料', 301), [
      makeChunk('del-doc', '待删切块'),
    ], 'nb-del');
    await store.saveDocWithChunks(makeDoc('keep-doc', '保留资料', 401), [
      makeChunk('keep-doc', '保留切块'),
    ], 'nb-keep');
    const delWs = createDefaultWorkspace(301);
    delWs.qaDraft = '待删草稿';
    const keepWs = createDefaultWorkspace(401);
    keepWs.qaDraft = '保留草稿';
    await store.saveWorkspace(delWs, 'nb-del');
    await store.saveWorkspace(keepWs, 'nb-keep');
    await store.setCache('delCache', 'x', 'nb-del');
    await store.setCache('keepCache', 'y', 'nb-keep');

    await store.setActiveNotebook('nb-del');
    await store.deleteNotebook('nb-del');

    const notebooks = await store.listNotebooks();
    assert.deepEqual(notebooks.map((item) => item.id).sort(), [DEFAULT_NOTEBOOK_ID, 'nb-keep'].sort());
    assert.equal(await store.getNotebook('nb-del'), undefined);
    assert.equal(await store.getActiveNotebookId(), DEFAULT_NOTEBOOK_ID);
    assert.deepEqual(await store.getDocs('nb-del'), []);
    assert.deepEqual(await store.getChunks('nb-del'), []);
    assert.equal(await store.loadWorkspace('nb-del'), undefined);
    assert.equal(await store.getCache('delCache', 'nb-del'), undefined);
    await assert.rejects(() => store.getSnapshot('nb-del'), /学习本不存在/);

    assert.equal((await store.getDocs(DEFAULT_NOTEBOOK_ID))[0].id, 'default-doc');
    assert.equal((await store.loadWorkspace(DEFAULT_NOTEBOOK_ID)).qaDraft, '默认草稿');
    assert.equal(await store.getCache('defaultCache', DEFAULT_NOTEBOOK_ID), 'keep');
    assert.equal((await store.getDocs('nb-keep'))[0].id, 'keep-doc');
    assert.equal((await store.loadWorkspace('nb-keep')).qaDraft, '保留草稿');
    assert.equal(await store.getCache('keepCache', 'nb-keep'), 'y');

    await assert.rejects(
      () => store.deleteNotebook(DEFAULT_NOTEBOOK_ID),
      /默认学习本不可删除/,
    );
    assert.ok(await store.getNotebook(DEFAULT_NOTEBOOK_ID));
    assert.equal((await store.getDocs(DEFAULT_NOTEBOOK_ID))[0].id, 'default-doc');
  } finally {
    await store.close();
  }
});

test('改名与同名资料隔离：内联改名只改目标本，默认本不可删除', async () => {
  const factory = new FakeIndexedDB();
  const dbName = tempDbName('rename-isolation');
  const store = new NotebookStore({ name: dbName, factory });
  try {
    await store.createNotebook('同名临时本-1', { id: 'nb-r1', now: 100 });
    await store.createNotebook('同名临时本-2', { id: 'nb-r2', now: 200 });
    const doc1 = makeDoc('same-doc', '同名临时资料', 101);
    doc1.readerText = '同名资料正文 数字 1739';
    const doc2 = makeDoc('same-doc', '同名临时资料', 201);
    doc2.readerText = '同名资料正文 数字 2846';
    await store.saveDocWithChunks(doc1, [makeChunk('same-doc', '数字 1739')], 'nb-r1');
    await store.saveDocWithChunks(doc2, [makeChunk('same-doc', '数字 2846')], 'nb-r2');

    const renamed = await store.renameNotebook('nb-r1', '  临时本-甲  ');
    assert.equal(renamed.name, '临时本-甲');
    assert.equal((await store.getNotebook('nb-r1')).name, '临时本-甲');
    assert.equal((await store.getNotebook('nb-r2')).name, '同名临时本-2');
    assert.equal((await store.getDocs('nb-r1'))[0].readerText, '同名资料正文 数字 1739');
    assert.equal((await store.getDocs('nb-r2'))[0].readerText, '同名资料正文 数字 2846');

    await assert.rejects(() => store.renameNotebook('nb-r1', '   '), /不能为空/);
    await assert.rejects(() => store.renameNotebook('nb-missing', '任意名'), /学习本不存在/);
    await assert.rejects(() => store.deleteNotebook(DEFAULT_NOTEBOOK_ID), /默认学习本不可删除/);
    assert.ok(await store.getNotebook(DEFAULT_NOTEBOOK_ID));
  } finally {
    await store.close();
  }
});

test('迁移失败回滚：事务中止不落任何新本/新数据，旧库完好，重试可成功', async () => {
  const factory = new FakeIndexedDB();
  const dbName = tempDbName('rollback');
  const legacyWs = legacyWorkspace();
  const oldDocs = [makeDoc('legacy-doc-1', '旧资料', 100)];
  const oldChunks = [makeChunk('legacy-doc-1', '旧资料正文命中率')];
  await seedLegacyV1(factory, dbName, {
    docs: oldDocs,
    chunks: oldChunks,
    workspace: legacyWs,
  });

  let store = new NotebookStore({ name: dbName, factory });
  try {
    factory.beforeWrite = (storeName) => {
      if (storeName === 'nb_workspaces') throw new Error('注入迁移失败');
    };
    await assert.rejects(() => store.migrate(), /注入迁移失败/);
    factory.beforeWrite = null;

    // 失败后数据库版本已升级，但业务仓库与标记必须全部回滚为空
    assert.deepEqual(await readRawStore(factory, dbName, 'notebooks'), []);
    assert.deepEqual(await readRawStore(factory, dbName, 'nb_docs'), []);
    assert.deepEqual(await readRawStore(factory, dbName, 'nb_chunks'), []);
    assert.deepEqual(await readRawStore(factory, dbName, 'nb_workspaces'), []);
    assert.deepEqual(await readRawStore(factory, dbName, 'nb_cache'), []);
    const rawKvAfterFailure = await readRawStore(factory, dbName, 'kv');
    assert.equal(rawKvAfterFailure.length, 1);
    assert.equal(rawKvAfterFailure[0].key, 'workspace');
    assert.deepEqual(rawKvAfterFailure[0].value, legacyWs);
    assert.deepEqual(await readRawStore(factory, dbName, 'docs'), oldDocs);
    assert.deepEqual(await readRawStore(factory, dbName, 'chunks'), oldChunks);

    await store.close();
    store = new NotebookStore({ name: dbName, factory });
    const retry = await store.migrate();
    assert.deepEqual(retry, { migrated: true, defaultNotebookId: DEFAULT_NOTEBOOK_ID });
    const notebooks = await store.listNotebooks();
    assert.equal(notebooks.length, 1);
    assert.equal(notebooks[0].id, DEFAULT_NOTEBOOK_ID);
    assert.deepEqual(await store.getDocs(), oldDocs);
    assert.deepEqual(await store.getChunks(), oldChunks);
    assert.deepEqual((await store.loadWorkspace()).notes, legacyWs.notes);
    assert.deepEqual((await store.loadWorkspace()).excerpts, legacyWs.excerpts);
    assert.deepEqual((await store.loadWorkspace()).tasks, []);
  } finally {
    factory.beforeWrite = null;
    await store.close();
  }
});
