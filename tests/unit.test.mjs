// 循页本地单测：只使用已装依赖 Node 内置测试器，覆盖确定性本地逻辑
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCsv,
  parseGridDataset,
  computeGridMetrics,
  formatRatio,
  baselineThresholdOf,
} from '../src/lib/calc.ts';
import { extractTermsLoose } from '../src/lib/terms.ts';
import { mulberry32, FIXED_SEED, seededShuffle } from '../src/lib/rng.ts';
import { formatChars } from '../src/lib/format.ts';
import {
  formatDate,
  formatDateTime,
  formatTime,
  provenanceLabel,
  provenanceTagClass,
  uid,
} from '../src/lib/provenance.ts';
import { tokenize, Bm25Index } from '../src/worker/indexer.ts';
import {
  appendExcerptBlock,
  formatExcerptBlock,
  resolveExcerptParagraphNo,
} from '../src/lib/excerptNote.ts';

test('parseCsv 去除 BOM、规范换行并解析带引号逗号', () => {
  const parsed = parseCsv('\uFEFF编号,说明\r\n1,"甲,乙"\r\n\r\n2,普通');
  assert.deepEqual(parsed.headers, ['编号', '说明']);
  assert.deepEqual(parsed.rows, [
    ['1', '甲,乙'],
    ['2', '普通'],
  ]);
});

test('parseGridDataset 缺少必需列时返回 null', () => {
  assert.equal(parseGridDataset('编号,风险分\n1,3'), null);
  assert.equal(parseGridDataset('编号,风险分,真实问题\n1,3,是'), null);
});

test('parseGridDataset 解析四列记录与是/否、true/1 布尔值', () => {
  const csv = [
    '编号,批次,风险分,真实问题,规则提醒',
    'A,甲,5,是,是',
    'B,乙,2,否,否',
    'C,甲,4,true,0',
    'D,乙,3,yes,1',
  ].join('\n');
  const records = parseGridDataset(csv);
  assert.equal(records.length, 4);
  assert.deepEqual(records[0], {
    id: 'A',
    batch: '甲',
    score: 5,
    isProblem: true,
    originalAlert: true,
  });
  assert.equal(records[1].isProblem, false);
  assert.equal(records[2].isProblem, true);
  assert.equal(records[2].originalAlert, false);
  assert.equal(records[3].isProblem, true);
  assert.equal(records[3].originalAlert, true);
});

test('computeGridMetrics 在 threshold 为 null 时按原始规则提醒统计', () => {
  const records = [
    { id: '1', batch: '', score: 5, isProblem: true, originalAlert: true },
    { id: '2', batch: '', score: 2, isProblem: false, originalAlert: true },
    { id: '3', batch: '', score: 1, isProblem: true, originalAlert: false },
  ];
  const metrics = computeGridMetrics(records, null);
  assert.equal(metrics.alertCount, 2);
  assert.equal(metrics.hitCount, 1);
  assert.equal(metrics.fpCount, 1);
  assert.equal(metrics.unremindedCount, 1);
  assert.equal(metrics.missedCount, 1);
  assert.equal(metrics.problemCount, 2);
  assert.equal(metrics.precision, 0.5);
  assert.equal(metrics.recall, 0.5);
  assert.deepEqual(metrics.categories, ['hit', 'fp', 'unreminded']);
});

test('computeGridMetrics 支持阈值推演并统计误报与漏提醒', () => {
  const records = [
    { id: '1', batch: '', score: 5, isProblem: true, originalAlert: true },
    { id: '2', batch: '', score: 4, isProblem: false, originalAlert: true },
    { id: '3', batch: '', score: 2, isProblem: true, originalAlert: false },
    { id: '4', batch: '', score: 1, isProblem: false, originalAlert: false },
  ];
  const metrics = computeGridMetrics(records, 3);
  assert.equal(metrics.alertCount, 2);
  assert.equal(metrics.hitCount, 1);
  assert.equal(metrics.fpCount, 1);
  assert.equal(metrics.missedCount, 1);
  assert.equal(metrics.precision, 0.5);
  assert.equal(metrics.recall, 0.5);
  assert.deepEqual(metrics.categories, ['hit', 'fp', 'unreminded', 'unreminded']);
});

test('分母为 0 时比例返回 null 且显示条件未定义', () => {
  const records = [{ id: '1', batch: '', score: 1, isProblem: false, originalAlert: false }];
  const metrics = computeGridMetrics(records, 5);
  assert.equal(metrics.alertCount, 0);
  assert.equal(metrics.problemCount, 0);
  assert.equal(metrics.precision, null);
  assert.equal(metrics.recall, null);
  assert.equal(formatRatio(metrics.precision), '条件未定义');
  assert.equal(formatRatio(metrics.recall), '条件未定义');
});

test('formatRatio 输出一位小数百分比', () => {
  assert.equal(formatRatio(0), '0.0%');
  assert.equal(formatRatio(0.5), '50.0%');
  assert.equal(formatRatio(0.876), '87.6%');
  assert.equal(formatRatio(1), '100.0%');
});

test('baselineThresholdOf 找到与原始提醒完全一致的阈值', () => {
  const records = [
    { id: '1', batch: '', score: 5, isProblem: true, originalAlert: true },
    { id: '2', batch: '', score: 3, isProblem: true, originalAlert: true },
    { id: '3', batch: '', score: 2, isProblem: false, originalAlert: false },
    { id: '4', batch: '', score: 1, isProblem: false, originalAlert: false },
  ];
  assert.equal(baselineThresholdOf(records), 3);
});

test('baselineThresholdOf 不存在一致阈值时返回 null', () => {
  const records = [
    { id: '1', batch: '', score: 5, isProblem: true, originalAlert: false },
    { id: '2', batch: '', score: 1, isProblem: false, originalAlert: true },
  ];
  assert.equal(baselineThresholdOf(records), null);
});

test('extractTermsLoose 提取粗体术语并过滤停用词与虚词', () => {
  const terms = extractTermsLoose('**命中率** 是核心。**命中率**再次出现。**注意**不要提取。**的了**忽略。');
  assert.ok(terms.includes('命中率'));
  assert.equal(terms.filter((term) => term === '命中率').length, 1);
  assert.ok(!terms.includes('注意'));
  assert.ok(!terms.includes('的了'));
});

test('extractTermsLoose 支持引号、叫做/称为/是指与行首定义', () => {
  const terms = extractTermsLoose(
    '所谓「召回率」，也叫做漏提醒，又叫称为精确率？\n误报是指规则提醒错了。\n风险分：综合评分',
  );
  for (const expected of ['召回率', '漏提醒', '精确率', '误报', '风险分']) {
    assert.ok(terms.includes(expected), `应包含术语：${expected}，实际：${terms.join(',')}`);
  }
});

test('extractTermsLoose 跨写法去重', () => {
  const terms = extractTermsLoose('**召回率**\n「召回率」\n召回率是指真实问题中被抓住的比例');
  assert.equal(terms.filter((term) => term === '召回率').length, 1);
});

test('mulberry32 同种子确定且输出在 [0,1) 区间', () => {
  const a = mulberry32(FIXED_SEED);
  const b = mulberry32(FIXED_SEED);
  const c = mulberry32(7);
  const valuesA = Array.from({ length: 5 }, () => a());
  const valuesB = Array.from({ length: 5 }, () => b());
  const valuesC = Array.from({ length: 5 }, () => c());
  assert.deepEqual(valuesA, valuesB);
  assert.notDeepEqual(valuesA, valuesC);
  for (const value of valuesA) {
    assert.ok(value >= 0 && value < 1);
  }
});

test('seededShuffle 确定、不修改原数组且保持元素不变', () => {
  const input = ['a', 'b', 'c', 'd', 'e', 'f'];
  const snapshot = input.slice();
  const first = seededShuffle(input);
  const second = seededShuffle(input);
  assert.deepEqual(first, second);
  assert.deepEqual(input, snapshot);
  assert.deepEqual(first.slice().sort(), snapshot.slice().sort());
});

test('formatChars 按字数千分位与万分位格式化', () => {
  assert.equal(formatChars(0), '0 字');
  assert.equal(formatChars(999), '999 字');
  assert.equal(formatChars(1000), '1.0 千字');
  assert.equal(formatChars(9999), '10.0 千字');
  assert.equal(formatChars(10000), '1.0 万字');
  assert.equal(formatChars(123456), '12.3 万字');
});

test('provenanceLabel 与日期时间格式符合来源标识约定', () => {
  const ts = new Date(2026, 0, 2, 3, 4, 5).getTime();
  assert.equal(formatDate(ts), '2026-01-02');
  assert.equal(formatTime(ts), '03:04');
  assert.equal(formatDateTime(ts), '2026-01-02 03:04');
  assert.equal(provenanceLabel('preset', { createdAt: ts }), '预制演示 · 2026-01-02');
  assert.equal(provenanceLabel('live_ai', { model: 'demo-model' }), 'AI 生成 · demo-model');
  assert.equal(provenanceLabel('local_compose'), '本地摘录编排（非 AI）');
  assert.equal(provenanceLabel('local_retrieval'), '本地原文检索');
  assert.equal(provenanceLabel('calc'), '受控计算');
  assert.equal(provenanceLabel('handwritten'), '手写');
  assert.equal(provenanceLabel('excerpt'), '原文摘录');
});

test('provenanceTagClass 与 uid 生成规则', () => {
  assert.equal(provenanceTagClass('live_ai'), 'tag tag-accent');
  assert.equal(provenanceTagClass('preset'), 'tag tag-outline');
  for (const kind of ['handwritten', 'excerpt', 'calc', 'local_compose', 'local_retrieval']) {
    assert.equal(provenanceTagClass(kind), 'tag tag-sunken', kind);
  }
  const first = uid('exc');
  const second = uid('exc');
  assert.match(first, /^exc-[a-z0-9]+-[a-z0-9]+$/);
  assert.notEqual(first, second);
});

test('本地检索分词与 BM25 索引按勾选范围召回', () => {
  assert.deepEqual(tokenize('命中率 Regel42'), ['命中', '中率', 'regel42']);
  const index = new Bm25Index();
  const makeChunk = (id, docId, order, heading, text) => ({
    id,
    docId,
    order,
    heading,
    text,
    start: 0,
    end: text.length,
    terms: [],
  });
  const c1 = makeChunk('c1', 'd1', 0, '命中率', '命中率是命中数除以全部被提醒的记录数');
  const c2 = makeChunk('c2', 'd1', 1, '误报', '误报是规则提醒了但复核没有问题');
  const c3 = makeChunk('c3', 'd2', 0, '召回率', '召回率是命中数除以真实问题记录数');
  index.addDoc('d1', [c1, c2]);
  index.addDoc('d2', [c3]);

  const scoped = index.search('命中数', ['d1'], 5);
  assert.ok(scoped.length >= 1);
  assert.ok(scoped.every((hit) => hit.docId === 'd1'));
  assert.equal(scoped[0].chunkId, 'c1');

  const all = index.search('命中数', ['d1', 'd2'], 5);
  assert.deepEqual(new Set(all.map((hit) => hit.docId)), new Set(['d1', 'd2']));
  assert.deepEqual(index.search('命中数', [], 5), []);

  index.removeDoc('d2');
  const afterRemove = index.search('命中数', ['d1', 'd2'], 5);
  assert.ok(afterRemove.every((hit) => hit.docId === 'd1'));
});

test('摘录写入笔记：保留已有手写正文并追加选中原文、来源与段落位置', () => {
  const excerpt = {
    docTitle: '筛查规则复盘笔记',
    text: '召回率看真实问题中被提醒的比例',
    paragraphNo: 2,
  };
  const block = formatExcerptBlock(excerpt);
  assert.ok(block.includes('《筛查规则复盘笔记》'));
  assert.ok(block.includes('第 2 段'));
  assert.ok(block.includes(excerpt.text));

  const original = '手写正文第一行\n手写正文第二行';
  const merged = appendExcerptBlock(original, excerpt);
  assert.ok(merged.startsWith(`${original}\n\n`));
  assert.ok(merged.includes(excerpt.text));
  assert.equal(appendExcerptBlock('', excerpt), block);
});

test('旧摘录缺段落号时按原文段落回推位置，不匹配则如实留空', () => {
  const doc = {
    id: 'doc-1',
    title: '资料',
    type: 'md',
    size: 0,
    addedAt: 0,
    source: 'user',
    readerText: '',
    blocks: [
      { type: 'h', text: '标题', start: 0, end: 2 },
      { type: 'p', text: '第一段  含有  命中率', start: 2, end: 14 },
      { type: 'p', text: '第二段包含误报与召回率', start: 14, end: 26 },
    ],
    chunkCount: 0,
    charCount: 0,
  };
  const legacy = {
    id: 'exc-legacy',
    docId: 'doc-1',
    docTitle: '资料',
    chunkId: null,
    text: '第二段包含误报',
    createdAt: 1,
  };
  assert.equal(resolveExcerptParagraphNo(legacy, doc), 2);
  assert.equal(
    resolveExcerptParagraphNo({ ...legacy, text: '不存在的原文' }, doc),
    null,
  );
  assert.equal(resolveExcerptParagraphNo({ ...legacy, paragraphNo: 3 }, doc), 3);
});
