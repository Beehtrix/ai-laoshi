import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Bm25Index,
  NotebookBm25Index,
  tokenize,
} from '../src/worker/indexer.ts';
import {
  analyzeQuery,
  buildZeroHitSuggestions,
  fuseWithVectorModule,
  isCounterexampleSentence,
  isDefinitionSentence,
  LEXICAL_MODE_LABEL,
  HYBRID_MODE_LABEL,
  resolveRetrievalMode,
  selectLocalHits,
} from '../src/lib/retrieval.ts';
import { resolveFollowUp, collectPriorQuestions } from '../src/lib/queryRewrite.ts';
import {
  freezeQuestionScope,
  mergeReadRange,
  mergeReadRanges,
  normalizeReadRanges,
  readRangeForBlock,
  summarizeCurrentReading,
  summarizeScopeReading,
} from '../src/lib/scope.ts';
import { locatorForChunk, sourceRevisionOf } from '../src/lib/sourceAnchor.ts';

function makeDoc({
  id,
  title = id,
  type = 'txt',
  text,
  blocks,
  revisionId,
  revisionNo,
}) {
  const finalBlocks =
    blocks ??
    [{ type: 'p', text, start: 0, end: text.length }];
  const readerText = text ?? finalBlocks.map((block) => block.text).join('\n\n');
  return {
    id,
    notebookId: 'nb-test',
    title,
    type,
    source: 'user',
    createdAt: 1,
    size: readerText.length,
    charCount: readerText.length,
    readerText,
    blocks: finalBlocks,
    terms: [],
    ...(revisionId ? { revisionId } : {}),
    ...(revisionNo ? { revisionNo } : {}),
  };
}

function makeChunk(id, docId, order, text, heading = '正文', extra = {}) {
  return {
    id,
    docId,
    order,
    heading,
    text,
    start: order * 100,
    end: order * 100 + text.length,
    terms: [],
    ...extra,
  };
}

test('R3-1 分词：中文双字兼容旧用例，英文标识、数字与单位规范化', () => {
  assert.deepEqual(tokenize('命中率 Regel42'), ['命中', '中率', 'regel42']);
  const ident = tokenize('risk_score 和 RiskScore');
  assert.ok(ident.includes('risk_score'));
  assert.ok(ident.includes('risk'));
  assert.ok(ident.includes('score'));
  assert.ok(ident.includes('riskscore'));
  assert.deepEqual(tokenize('12mg'), ['12', 'mg']);
  assert.deepEqual(tokenize('12 mg'), ['12', 'mg']);
  assert.deepEqual(tokenize('30页'), ['30', '页']);
  assert.deepEqual(tokenize('30 页'), ['30', '页']);
  assert.deepEqual(tokenize('30 pages'), ['30', '页']);
  assert.deepEqual(tokenize('3.5%'), ['3.5', '%']);
  assert.ok(tokenize('1,000 mg').includes('1000'));
  assert.ok(tokenize('阈值≥4 mg').includes('4'));
  // 反例：标识符内部的数字不能被拆成独立数字 token
  assert.deepEqual(tokenize('Regel42'), ['regel42']);
  assert.ok(!tokenize('Regel42').includes('42'));
});

test('R3-1 范围冻结：保存学习本、勾选来源、修订与已读范围，外部修改不漂移', () => {
  const docA = makeDoc({
    id: 'doc-a',
    title: '甲资料',
    text: '命中率是指命中数除以全部被提醒的记录数。',
    revisionId: 'rev-a2',
    revisionNo: 2,
  });
  const docB = makeDoc({
    id: 'doc-b',
    title: '乙资料',
    text: '召回率关注全部应提醒记录。',
    revisionId: 'rev-b1',
    revisionNo: 1,
  });
  const docC = makeDoc({ id: 'doc-c', title: '丙资料', text: '未勾选资料。' });
  const docs = [docA, docB, docC];
  const docIds = ['doc-a', 'doc-b', 'doc-a'];
  const readRanges = [
    { sourceId: 'doc-a', revisionId: 'rev-a2', start: 0, end: 999 },
    { sourceId: 'doc-b', revisionId: 'rev-b1', start: 0, end: 5 },
    { sourceId: 'doc-a', revisionId: 'rev-old', start: 0, end: 100 },
    { sourceId: 'doc-c', revisionId: 'x', start: 0, end: 100 },
  ];
  const frozen = freezeQuestionScope({
    notebookId: 'nb-1',
    jobId: 'job-1',
    version: 3,
    docIds,
    docs,
    readRanges,
    question: '命中率和召回率有什么区别？',
    previousQuestions: [],
    now: 1000,
    scopeId: 'scope-1',
    queryId: 'query-1',
  });
  const before = JSON.stringify(frozen);
  const docALengthBefore = docA.readerText.length;
  assert.equal(frozen.scope.notebookId, 'nb-1');
  assert.deepEqual(frozen.scope.docIds, ['doc-a', 'doc-b']);
  assert.deepEqual(
    frozen.scope.revisions.map((item) => [item.sourceId, item.revisionId, item.revisionNo]),
    [
      ['doc-a', 'rev-a2', 2],
      ['doc-b', 'rev-b1', 1],
    ],
  );
  assert.deepEqual(frozen.scope.readRanges, [
    { sourceId: 'doc-a', revisionId: 'rev-a2', start: 0, end: docA.readerText.length },
    { sourceId: 'doc-b', revisionId: 'rev-b1', start: 0, end: 5 },
  ]);
  assert.equal(frozen.summary.checkedCount, 2);
  assert.equal(frozen.summary.readCount, 1);
  assert.equal(frozen.summary.unreadCount, 0);
  assert.equal(frozen.summary.partialCount, 1);
  assert.equal(frozen.summary.incompleteCount, 1);
  assert.deepEqual(frozen.summary.partialTitles, ['乙资料']);
  assert.deepEqual(summarizeScopeReading(frozen.scope), frozen.summary);
  assert.equal(frozen.query.scopeId, 'scope-1');
  assert.equal(frozen.query.text, '命中率和召回率有什么区别？');
  assert.equal(frozen.query.originalText, '命中率和召回率有什么区别？');
  assert.equal(frozen.query.rewritten, false);
  assert.equal(frozen.query.notebookId, 'nb-1');
  assert.equal(frozen.query.jobId, 'job-1');
  assert.equal(frozen.query.scope.notebookId, 'nb-1');
  assert.equal(frozen.query.scope.readRanges.length, 2);

  // 反例：冻结后修改外部数组/文档/已读区间，快照必须保持不变
  docIds.push('doc-c');
  readRanges[0].end = 0;
  docA.readerText = '被改写的内容';
  docA.blocks[0].text = '被改写的内容';
  assert.equal(JSON.stringify(frozen), before);
  assert.deepEqual(frozen.scope.docIds, ['doc-a', 'doc-b']);
  assert.equal(frozen.scope.revisions[0].charCount, docALengthBefore);

  const emptyRead = freezeQuestionScope({
    notebookId: 'nb-1',
    docIds: ['doc-a'],
    docs,
    readRanges: [],
    question: '新问题是什么？',
    now: 2000,
    scopeId: 's2',
    queryId: 'q2',
  });
  assert.equal(emptyRead.summary.unreadCount, 1);
  assert.equal(emptyRead.summary.incompleteCount, 1);
  assert.deepEqual(emptyRead.summary.unreadTitles, ['甲资料']);
});

test('R3-1 追问指代消解：只取历史提问，绝不读取旧回答或旧命中', () => {
  const prev = ['命中率和召回率有什么区别？'];
  const one = resolveFollowUp('它的分母是什么？', prev);
  assert.equal(one.rewritten, true);
  assert.equal(one.isFollowUp, true);
  assert.ok(one.resolved.includes('召回率'));
  assert.ok(!one.resolved.startsWith('它'));
  assert.deepEqual(one.referents, ['命中率', '召回率']);

  assert.equal(resolveFollowUp('它们有什么区别？', prev).resolved, '命中率和召回率有什么区别？');
  assert.equal(resolveFollowUp('前者怎么算？', prev).resolved, '命中率怎么算？');
  assert.equal(resolveFollowUp('后者呢？', prev).resolved, '召回率呢？');
  assert.equal(resolveFollowUp('那召回率呢？', prev).resolved, '召回率呢？');
  const recallEllipsis = resolveFollowUp('召回率呢？', prev);
  assert.ok(!recallEllipsis.resolved.includes('召回率 召回率'));
  assert.ok(resolveFollowUp('那为什么要固定前提？', prev).resolved.startsWith('召回率 '));

  const quoted = resolveFollowUp('后者是什么？', ['「命中率」和「召回率」有什么区别？']);
  assert.equal(quoted.resolved, '召回率是什么？');

  // 反例：没有历史提问不改写；独立新问题不强行套用旧主语
  const first = resolveFollowUp('它的分母是什么？', []);
  assert.equal(first.rewritten, false);
  assert.equal(first.resolved, '它的分母是什么？');
  const standalone = resolveFollowUp('什么是 risk_score？', prev);
  assert.equal(standalone.rewritten, false);
  assert.equal(standalone.resolved, '什么是 risk_score？');

  const priorTexts = collectPriorQuestions([
    {
      question: '旧问原文',
      resolvedQuestion: '旧问消解后',
      answer: '旧回答里的秘密词A',
      hits: [{ text: '旧命中里的秘密词B' }],
    },
    { question: '第二问', answer: '秘密词C' },
  ]);
  assert.deepEqual(priorTexts, ['旧问消解后', '第二问']);
  assert.ok(!priorTexts.join('').includes('秘密词'));
});

test('R3-1 中文双字 BM25：按冻结范围召回并精排前八，未启用向量标词法检索模式', () => {
  const index = new Bm25Index();
  for (let i = 0; i < 12; i++) {
    index.addDoc(`d${i}`, [
      makeChunk(
        `d${i}-c0`,
        `d${i}`,
        0,
        `第 ${i} 条记录讨论命中率与复核口径，命中率说明编号 ${i}。`,
      ),
    ]);
  }
  const all = index.searchDetailed('命中率', Array.from({ length: 12 }, (_, i) => `d${i}`));
  assert.equal(all.hits.length, 8);
  assert.equal(all.mode, 'lexical');
  assert.equal(all.modeLabel, LEXICAL_MODE_LABEL);
  assert.equal(all.modeLabel, '词法检索模式');
  assert.equal(all.vectorAvailable, false);
  for (let i = 1; i < all.hits.length; i++) {
    assert.ok(all.hits[i - 1].score >= all.hits[i].score);
  }

  const scoped = index.search('命中率', ['d3', 'd4'], 8);
  assert.ok(scoped.length > 0);
  assert.ok(scoped.every((hit) => ['d3', 'd4'].includes(hit.docId)));

  const registry = new NotebookBm25Index();
  registry.addDoc('nb-a', 'd1', [makeChunk('a1', 'd1', 0, '命中率 只属于甲本')]);
  registry.addDoc('nb-b', 'd1', [makeChunk('b1', 'd1', 0, '命中率 只属于乙本')]);
  const rb = registry.searchDetailed('nb-b', '命中率', ['d1']);
  assert.equal(rb.hits.length, 1);
  assert.equal(rb.hits[0].chunkId, 'b1');
  assert.equal(rb.modeLabel, '词法检索模式');
});

test('R3-1 英文标识、数字与单位参与召回重排，错误单位与无关编号不占先', () => {
  const index = new Bm25Index();
  index.addDoc('d1', [
    makeChunk('c1', 'd1', 0, 'risk_score 的阈值是 12 mg，用于复核。'),
    makeChunk('c2', 'd1', 1, '风险评分 risk score 的口径说明，这里没有剂量。'),
    makeChunk('c3', 'd1', 2, 'risk_score 的阈值是 12 kg，用于称重。'),
    makeChunk('c4', 'd1', 3, '记录号 Regel42 只是普通编号。'),
    makeChunk('c5', 'd1', 4, 'RiskScore 字段用于关联批次。'),
  ]);
  const unit = index.search('risk_score 12mg', ['d1'], 8);
  assert.equal(unit[0].chunkId, 'c1');
  const rank = (id) => unit.findIndex((hit) => hit.chunkId === id);
  assert.ok(rank('c1') < rank('c3'));
  assert.ok(rank('c3') < rank('c2'));
  assert.ok(rank('c4') === -1 || rank('c1') < rank('c4'));

  const camel = index.search('risk_score 批次', ['d1'], 8);
  assert.equal(camel[0].chunkId, 'c5');
  assert.ok(camel[0].signals !== undefined);
  const features = analyzeQuery('阈值 12 mg 和 30 页');
  assert.deepEqual(features.numbers, ['12', '30']);
  assert.deepEqual(features.units, ['mg', '页']);
  assert.deepEqual(features.numberUnits, [
    { number: '12', unit: 'mg' },
    { number: '30', unit: '页' },
  ]);
});

test('R3-1 补表头：表头词项可召回无表头的表格行，命中保留原文与表头', () => {
  const index = new Bm25Index();
  const header = '编号 ｜ 批次 ｜ 风险分';
  index.addDoc('csv', [
    makeChunk('row1', 'csv', 0, '编号 ｜ 批次 ｜ 风险分\n1 ｜ 甲 ｜ 5', '抽检记录'),
    makeChunk('row2', 'csv', 1, '2 ｜ 乙 ｜ 2', '抽检记录', {
      tableHeaders: ['编号', '批次', '风险分'],
    }),
  ]);
  const hit = index.search('风险分 2', ['csv'], 8).find((item) => item.chunkId === 'row2');
  assert.ok(hit, '表头词项应召回自身不含表头的行块');
  assert.equal(hit.text, '2 ｜ 乙 ｜ 2');
  assert.equal(hit.tableHeader, '编号 ｜ 批次 ｜ 风险分');
  assert.equal(hit.signals.tableHeader, true);

  const first = index.search('风险分 5', ['csv'], 8)[0];
  assert.equal(first.chunkId, 'row1');
  assert.equal(first.tableHeader, header);
  assert.equal(first.text, '编号 ｜ 批次 ｜ 风险分\n1 ｜ 甲 ｜ 5');
});

test('R3-1 补邻句、否定词、定义与反例：信号识别与重排生效', () => {
  assert.equal(isDefinitionSentence('命中率是指命中数除以全部被提醒的记录数。'), true);
  assert.equal(isDefinitionSentence('命中率：命中数除以全部被提醒的记录数。'), true);
  assert.equal(isDefinitionSentence('反例：分母为 0 时不能写成 0%。'), false);
  assert.equal(isCounterexampleSentence('反例：分母为 0 时不能写成 0%。'), true);
  assert.equal(isCounterexampleSentence('分母为 0 时显示条件未定义。'), false);

  const index = new Bm25Index();
  index.addDoc('nb', [
    makeChunk('def', 'nb', 0, '命中率是指命中数除以全部被提醒的记录数。'),
    makeChunk('mention', 'nb', 1, '复盘会上大家再次看了命中率。'),
    makeChunk('ce', 'nb', 2, '反例：分母为 0 时不能写成 0%。'),
    makeChunk('neutral', 'nb', 3, '分母为 0 时显示条件未定义。'),
    makeChunk('neg', 'nb', 4, '这里讨论误报，不是漏报。'),
    makeChunk('pos', 'nb', 5, '误报是提醒了但复核无问题，漏报是应提醒却未提醒。'),
  ]);

  const definitionHits = index.search('什么是命中率', ['nb'], 8);
  assert.equal(definitionHits[0].chunkId, 'def');
  assert.equal(definitionHits[0].signals.definition, true);
  assert.ok(definitionHits[0].score > definitionHits.find((h) => h.chunkId === 'mention').score);

  const counterHits = index.search('举一个反例 分母为 0', ['nb'], 8);
  assert.equal(counterHits[0].chunkId, 'ce');
  assert.equal(counterHits[0].signals.counterexample, true);
  assert.equal(counterHits[0].signals.negation, true);
  assert.equal(counterHits[0].signals.definition, false);

  const negationHits = index.search('误报不是漏报', ['nb'], 8);
  assert.equal(negationHits[0].chunkId, 'neg');
  assert.equal(negationHits[0].signals.negation, true);
  assert.ok(negationHits[0].signals.matchedNegations.includes('不是'));

  // 邻句补全：命中块只有一句时，应带上相邻块的末句/首句
  const neighborIndex = new Bm25Index();
  neighborIndex.addDoc('seq', [
    makeChunk('s1', 'seq', 0, '第一步检查分母。'),
    makeChunk('s2', 'seq', 1, '第二步记录原始口径。'),
    makeChunk('s3', 'seq', 2, '第三步复核异常。'),
  ]);
  const middle = neighborIndex.search('记录原始口径', ['seq'], 8)[0];
  assert.equal(middle.chunkId, 's2');
  assert.equal(middle.prevSentence, '第一步检查分母。');
  assert.equal(middle.nextSentence, '第三步复核异常。');
});

test('R3-1 保留本地前五原文、文件位置与零命中建议', () => {
  const index = new Bm25Index();
  index.addDoc(
    'many',
    Array.from({ length: 8 }, (_, i) =>
      makeChunk(`m${i}`, 'many', i, `阈值口径说明 ${i}：第 ${i} 条原文完整保留。`),
    ),
  );
  const topEight = index.search('阈值 口径', ['many'], 8);
  assert.equal(topEight.length, 8);
  const local = selectLocalHits(topEight);
  assert.equal(local.length, 5);
  assert.deepEqual(local.map((h) => h.chunkId), topEight.slice(0, 5).map((h) => h.chunkId));
  assert.equal(local[0].text, topEight[0].text);

  const suggestions = buildZeroHitSuggestions({
    incompleteCount: 2,
  });
  assert.ok(suggestions.length >= 4);
  assert.ok(suggestions.some((tip) => tip.includes('勾选范围')));
  assert.ok(suggestions.some((tip) => tip.includes('未读资料')));

  const textDoc = makeDoc({
    id: 'txt',
    title: '复盘笔记',
    type: 'txt',
    blocks: [
      { type: 'h', text: '复盘', start: 0, end: 2 },
      { type: 'p', text: '第一段。', start: 4, end: 8 },
      { type: 'p', text: '第二段说明阈值。', start: 10, end: 18 },
      { type: 'p', text: '第三段。', start: 20, end: 24 },
    ],
    text: '复盘\n\n第一段。\n\n第二段说明阈值。\n\n第三段。',
  });
  const secondBlock = textDoc.blocks[2];
  assert.equal(
    locatorForChunk(textDoc, { start: secondBlock.start, end: secondBlock.end }),
    '第 2 段',
  );

  const csvText = '编号 ｜ 批次 ｜ 风险分\n\n编号 1 · 批次 甲 · 风险分 5\n\n编号 2 · 批次 乙 · 风险分 2';
  const csvDoc = makeDoc({
    id: 'csv',
    title: '抽检记录',
    type: 'csv',
    blocks: [
      { type: 'p', text: '编号 ｜ 批次 ｜ 风险分', start: 0, end: 11 },
      { type: 'p', text: '编号 1 · 批次 甲 · 风险分 5', start: 13, end: 32 },
      { type: 'p', text: '编号 2 · 批次 乙 · 风险分 2', start: 34, end: 53 },
    ],
    text: csvText,
  });
  assert.equal(locatorForChunk(csvDoc, { start: 0, end: 11 }), '表头 · 第 1 行');
  assert.equal(locatorForChunk(csvDoc, { start: 13, end: 32 }), '第 2 行');
  assert.equal(locatorForChunk(csvDoc, { start: 13, end: 53 }), '第 2–3 行');

  const pdfDoc = makeDoc({
    id: 'pdf',
    title: '讲义',
    type: 'pdf',
    blocks: [
      {
        type: 'p',
        text: '第一页说明。',
        start: 0,
        end: 6,
        loc: { pageNo: 1, pageWidth: 595, pageHeight: 842, pageBox: { x: 0, y: 0, width: 595, height: 842 } },
      },
      {
        type: 'p',
        text: '第二页反例。',
        start: 8,
        end: 14,
        loc: { pageNo: 2, pageWidth: 595, pageHeight: 842, pageBox: { x: 0, y: 0, width: 595, height: 842 } },
      },
    ],
    text: '第一页说明。\n\n第二页反例。',
  });
  assert.equal(locatorForChunk(pdfDoc, { start: 8, end: 14 }), '第 2 页 · 第 2 段');
});

test('R3-1 向量模块仅在明确可用时参与，否则如实标注词法检索模式', async () => {
  assert.deepEqual(resolveRetrievalMode(null), {
    mode: 'lexical',
    label: LEXICAL_MODE_LABEL,
    vectorAvailable: false,
  });
  assert.equal(resolveRetrievalMode(undefined).label, '词法检索模式');
  assert.equal(resolveRetrievalMode({ available: false, search: () => [] }).label, '词法检索模式');
  assert.equal(
    resolveRetrievalMode({
      isAvailable: () => {
        throw new Error('probe failed');
      },
      search: () => [],
    }).label,
    '词法检索模式',
  );

  const index = new Bm25Index();
  index.addDoc('d', [
    makeChunk('v1', 'd', 0, '命中率说明一，包含复核。'),
    makeChunk('v2', 'd', 1, '命中率说明二，包含复核。'),
  ]);
  let calls = 0;
  const disabled = {
    available: false,
    search: () => {
      calls += 1;
      return [{ chunkId: 'v2', score: 1 }];
    },
  };
  const lexical = await index.searchHybrid('命中率', ['d'], 2, disabled);
  assert.equal(calls, 0);
  assert.equal(lexical.mode, 'lexical');
  assert.equal(lexical.modeLabel, '词法检索模式');
  assert.equal(lexical.vectorAvailable, false);
  assert.deepEqual(lexical.hits.map((h) => h.chunkId), ['v1', 'v2']);

  const enabled = {
    available: true,
    search: async () => [{ chunkId: 'v2', score: 1 }],
  };
  const hybrid = await index.searchHybrid('命中率', ['d'], 2, enabled);
  assert.equal(hybrid.mode, 'hybrid');
  assert.equal(hybrid.modeLabel, HYBRID_MODE_LABEL);
  assert.equal(hybrid.vectorAvailable, true);
  assert.equal(hybrid.hits[0].chunkId, 'v2');

  const failing = {
    isAvailable: () => true,
    search: async () => {
      throw new Error('vector unavailable');
    },
  };
  const fallback = await index.searchHybrid('命中率', ['d'], 2, failing);
  assert.equal(fallback.mode, 'lexical');
  assert.equal(fallback.modeLabel, '词法检索模式');
  assert.equal(fallback.vectorAvailable, false);
  assert.equal(fallback.hits[0].chunkId, 'v1');

  const lexicalHits = index.search('命中率', ['d'], 2);
  const noVector = await fuseWithVectorModule('命中率', lexicalHits, ['d'], disabled, 2);
  assert.equal(noVector.modeLabel, '词法检索模式');
});

test('R3-1 已读范围：合并、块换算、已读/部分/未读与修订失效', () => {
  const merged = mergeReadRange(
    [{ sourceId: 'a', revisionId: 'r1', start: 5, end: 10 }],
    { sourceId: 'a', revisionId: 'r1', start: 0, end: 5 },
    100,
  );
  assert.deepEqual(merged, [{ sourceId: 'a', revisionId: 'r1', start: 0, end: 10 }]);
  const same = mergeReadRange(merged, { sourceId: 'a', revisionId: 'r1', start: 2, end: 8 }, 100);
  assert.equal(same, merged);
  assert.deepEqual(normalizeReadRanges([{ sourceId: '', revisionId: 'r', start: 0, end: 2 }]), []);
  const clipped = mergeReadRange([], { sourceId: 'a', revisionId: 'r1', start: -5, end: 999 }, 20);
  assert.deepEqual(clipped, [{ sourceId: 'a', revisionId: 'r1', start: 0, end: 20 }]);
  const additions = mergeReadRanges(merged, [
    { sourceId: 'a', revisionId: 'r1', start: 8, end: 14 },
    { sourceId: 'a', revisionId: 'r1', start: 9, end: 11 },
  ]);
  assert.deepEqual(additions, [{ sourceId: 'a', revisionId: 'r1', start: 0, end: 14 }]);

  const doc = makeDoc({
    id: 'read-doc',
    title: '已读样张',
    text: '第一段。\n\n第二段。\n\n第三段。',
    revisionId: 'rev-read-1',
    revisionNo: 1,
    blocks: [
      { type: 'p', text: '第一段。', start: 0, end: 4 },
      { type: 'p', text: '第二段。', start: 6, end: 10 },
      { type: 'p', text: '第三段。', start: 12, end: 16 },
    ],
  });
  assert.equal(doc.readerText.length, 16);
  const onlyFirst = [readRangeForBlock(doc, 0)];
  assert.deepEqual(onlyFirst[0], {
    sourceId: 'read-doc',
    revisionId: 'rev-read-1',
    start: 0,
    end: 6,
  });
  const partial = summarizeCurrentReading([doc], ['read-doc'], onlyFirst);
  assert.equal(partial.partialCount, 1);
  assert.equal(partial.readCount, 0);
  assert.equal(partial.incompleteCount, 1);
  assert.deepEqual(partial.partialTitles, ['已读样张']);

  const allRanges = [0, 1, 2].map((index) => readRangeForBlock(doc, index));
  assert.deepEqual(allRanges[2], {
    sourceId: 'read-doc',
    revisionId: 'rev-read-1',
    start: 12,
    end: 16,
  });
  const full = summarizeCurrentReading([doc], ['read-doc'], allRanges);
  assert.equal(full.readCount, 1);
  assert.equal(full.incompleteCount, 0);
  assert.equal(full.unreadCount, 0);

  const unread = summarizeCurrentReading([doc], ['read-doc'], []);
  assert.equal(unread.unreadCount, 1);
  assert.deepEqual(unread.unreadTitles, ['已读样张']);

  // 反例：修订过期的已读区间不抵扣当前修订的未读
  const stale = summarizeCurrentReading([doc], ['read-doc'], [
    { sourceId: 'read-doc', revisionId: 'rev-old', start: 0, end: 16 },
  ]);
  assert.equal(stale.unreadCount, 1);
  assert.equal(stale.readCount, 0);
});

test('R3-1 发送时改勾选只影响下一问：旧范围固定，旧答不参与新检索', () => {
  const index = new Bm25Index();
  index.addDoc('a', [makeChunk('a1', 'a', 0, '命中率是指命中数除以全部被提醒的记录数。')]);
  index.addDoc('b', [makeChunk('b1', 'b', 0, '召回率关注全部应提醒记录。旧答案秘密词不会参与检索。')]);
  const docA = makeDoc({ id: 'a', title: '甲', text: '命中率是指命中数除以全部被提醒的记录数。' });
  const docB = makeDoc({ id: 'b', title: '乙', text: '召回率关注全部应提醒记录。' });

  // 模拟发送瞬间的勾选状态与已读范围
  const checkedAtSend = ['a'];
  const readAtSend = [];
  const first = freezeQuestionScope({
    notebookId: 'nb',
    docIds: checkedAtSend,
    docs: [docA, docB],
    readRanges: readAtSend,
    question: '命中率的定义是什么？',
    previousQuestions: [],
    now: 100,
    scopeId: 's1',
    queryId: 'q1',
  });
  // 发送后用户立刻改勾选（新增乙、取消甲）并读出新的已读状态
  checkedAtSend.length = 0;
  checkedAtSend.push('b');
  readAtSend.push({ sourceId: 'b', revisionId: sourceRevisionOf(docB).revisionId, start: 0, end: docB.readerText.length });

  assert.deepEqual(first.scope.docIds, ['a']);
  assert.equal(first.summary.checkedCount, 1);
  assert.equal(first.summary.readCount, 0);
  const firstHits = index.search(first.query.text, first.scope.docIds, 8);
  assert.ok(firstHits.length > 0);
  assert.ok(firstHits.every((hit) => hit.docId === 'a'));

  // 下一问才应用发送后的新勾选与已读范围；旧答/旧命中未参与
  const second = freezeQuestionScope({
    notebookId: 'nb',
    docIds: checkedAtSend,
    docs: [docA, docB],
    readRanges: readAtSend,
    question: '它的分母是什么？',
    previousQuestions: collectPriorQuestions([
      { question: first.query.originalText, resolvedQuestion: first.resolvedQuestion, answer: '旧回答不应作为检索依据' },
    ]),
    now: 200,
    scopeId: 's2',
    queryId: 'q2',
  });
  assert.deepEqual(second.scope.docIds, ['b']);
  assert.equal(second.summary.readCount, 1);
  assert.equal(second.summary.incompleteCount, 0);
  assert.ok(second.query.text.includes('命中率'));
  assert.equal(second.query.rewritten, true);
  const secondHits = index.search(second.query.text, second.scope.docIds, 8);
  assert.ok(secondHits.every((hit) => hit.docId === 'b'));
  assert.ok(!secondHits.some((hit) => hit.text.includes('命中率是指')));
});

test('S9 独立话题不带入历史，尤其不能把应该、不该、因此、其他拆开',()=>{
  const prior=['命中率和召回率有什么区别？'];
  for(const q of ['视觉型学习者应该怎么学？','应该如何选择电脑？','为什么天空是蓝色？','如何制作咖啡？',
    '不该使用哪些材料？','因此成本会增加吗？','其他学习者怎么复习？','量子纠缠是什么？','火星有水吗？']){
    assert.deepEqual(resolveFollowUp(q,prior),resolveFollowUp(q,[]),q);
  }
});
test('S9 真实指代、前后者、主语省略和显式换题',()=>{
  const prior=['命中率和召回率有什么区别？'];
  for(const [raw,subject] of [['它的分母呢？','召回率'],['该指标如何计算？','召回率'],['前者呢？','命中率'],
    ['两者怎么区分？','命中率和召回率'],['怎么算？','召回率'],['分母呢？','召回率'],
    ['那为什么要固定前提？','召回率'],['能举个例子吗？','召回率'],['那应该怎么理解？','召回率']]){
    const result=resolveFollowUp(raw,prior);
    assert.equal(result.isFollowUp,true,raw);assert.ok(result.resolved.includes(subject),raw);
    assert.equal(result.original,raw);
  }
  assert.equal(resolveFollowUp('那命中率呢？',prior).resolved,'命中率呢？');
});
test('S9 先问旧概念再问独立资料外问题，与冷启动同样拒答，追问仍能召回',()=>{
  const index=new Bm25Index();
  const text='召回率的分母是真实问题总数。';
  index.addDoc('d',[{id:'c',docId:'d',start:0,end:text.length,text,heading:'召回率',terms:['召回率'],order:0}]);
  const ask=(q,previous=[])=>{
    const {hits,weakMatch}=index.searchDetailed(resolveFollowUp(q,previous).resolved,['d']);
    return hits.length>0 && !weakMatch;
  };
  const prior=['召回率怎么算？'];
  assert.ok(ask(prior[0]));
  const independent='视觉型学习者应该怎么学？';
  assert.equal(ask(independent),false);assert.equal(ask(independent,prior),false);
  assert.equal(ask('它的分母是什么？',prior),true);
  assert.equal(ask('分母呢？',prior),true);
});

test('S9 两份短资料共用主语，换问法仍保留双方原句，单个撞词不放行',()=>{
  const index=new Bm25Index();
  for(const [id,text] of [['a','滨河工厂这批产品已经通过质检。'],['b','滨河工厂这批产品未通过质检。']]){
    index.addDoc(id,[{id:'part-'+id,docId:id,start:0,end:text.length,text,heading:'报告',terms:[],order:0}]);
  }
  const response=index.searchDetailed('滨河工厂产品质检结果如何？',['a','b']);
  assert.ok(!response.weakMatch);
  assert.deepEqual(response.hits.map(h=>h.docId).sort(),['a','b']);
  const absent=index.searchDetailed('视觉型学习者应该在哪家工厂实习？',['a','b']);
  assert.ok(absent.weakMatch || absent.hits.length===0);
});
