import test from 'node:test';
import assert from 'node:assert/strict';
import { getDemoSeeds } from '../src/lib/demo.ts';
import {
  computeFreqMetrics,
  extractFreqDeduceSource,
} from '../src/lib/freqDeduce.ts';
import { parseThresholdChange } from '../src/lib/thresholdChange.ts';
import { stripSourceTitlePrefix } from '../src/lib/queryRewrite.ts';
import { buildLocalAnswer, buildQaOverview } from '../src/lib/qaModes.ts';
import { sourceRevisionOf } from '../src/lib/sourceAnchor.ts';

function docFromSeed(seed, index = 0) {
  return {
    id: seed.key,
    title: seed.title,
    type: seed.type,
    size: seed.text.length,
    addedAt: index + 1,
    source: 'demo',
    readerText: seed.text,
    rawText: seed.text,
    blocks: [],
    chunkCount: 1,
    charCount: seed.text.length,
  };
}

function demoDocs() {
  return getDemoSeeds().map((seed, index) => docFromSeed(seed, index));
}

function demoFreqSource() {
  const grid = getDemoSeeds().find((seed) => seed.key === 'demo-grid');
  const doc = docFromSeed(grid);
  const extracted = extractFreqDeduceSource(doc);
  assert.equal(extracted.status, 'ready');
  return extracted.source;
}

function makeScope(docs) {
  return {
    notebookId: 'nb-x8',
    version: 0,
    jobId: 'job-x8',
    cancelState: 'active',
    scopeId: 'scope-x8',
    docIds: docs.map((doc) => doc.id),
    revisions: docs.map((doc) => {
      const rev = sourceRevisionOf(doc);
      return {
        sourceId: doc.id,
        revisionId: rev.revisionId,
        revisionNo: rev.revisionNo,
        title: doc.title,
        docType: doc.type,
        charCount: doc.charCount,
      };
    }),
    readRanges: [],
    createdAt: 1,
  };
}

function makeHit(doc, quote, { index = 1, heading = '正文', locator = '第 1 段' } = {}) {
  const rev = sourceRevisionOf(doc);
  return {
    index,
    chunkId: `chunk-${doc.id}-${index}`,
    docId: doc.id,
    docTitle: doc.title,
    heading,
    text: quote,
    locator,
    docType: doc.type,
    revisionNo: rev.revisionNo,
    snapshot: {
      docId: doc.id,
      docTitle: doc.title,
      docType: doc.type,
      heading,
      revisionNo: rev.revisionNo,
      revisionId: rev.revisionId,
      locator,
      quote,
    },
  };
}

test('X8 默认演示数据：3→4 结论与百格数值一致', () => {
  const source = demoFreqSource();
  const change = parseThresholdChange(
    '把抽检规则的阈值从 3 调到 4，命中率和召回率会怎么变？',
    source,
  );
  assert.deepEqual(change, { from: 3, to: 4, fromIsBaseline: true });
  const from = computeFreqMetrics(source, 3);
  const to = computeFreqMetrics(source, 4);
  assert.equal(from.precisionText, '44.7%');
  assert.equal(from.recallText, '70.8%');
  assert.equal(to.precisionText, '72.2%');
  assert.equal(to.recallText, '54.2%');
  assert.equal(from.fp, 21);
  assert.equal(to.fp, 5);
  assert.equal(from.missed, 7);
  assert.equal(to.missed, 11);
});

test('X8 3→5 数值：命中率 100.0%、召回率 33.3%、误报 0、漏提醒 16', () => {
  const source = demoFreqSource();
  const change = parseThresholdChange('把阈值从 3 调到 5 会怎样？', source);
  assert.deepEqual(change, { from: 3, to: 5, fromIsBaseline: true });
  const to = computeFreqMetrics(source, 5);
  assert.equal(to.precisionText, '100.0%');
  assert.equal(to.recallText, '33.3%');
  assert.equal(to.fp, 0);
  assert.equal(to.missed, 16);
});

test('X8 门槛解析边界：简写、反向、相等、超范围、否定、双目标与限定条件', () => {
  const source = demoFreqSource();
  assert.deepEqual(parseThresholdChange('把风险分阈值调到 4，会怎么变？', source), {
    from: 3,
    to: 4,
    fromIsBaseline: true,
  });
  assert.deepEqual(parseThresholdChange('把阈值从 4 调到 3，会怎么变？', source), {
    from: 4,
    to: 3,
    fromIsBaseline: false,
  });
  assert.equal(parseThresholdChange('把阈值从 3 调到 3 会怎样？', source), null);
  assert.equal(parseThresholdChange('把阈值从 3 调到 9 会怎样？', source), null);
  assert.equal(parseThresholdChange('把阈值从 0 调到 4 会怎样？', source), null);
  assert.equal(parseThresholdChange('把阈值从 3 调到 3.5 会怎样？', source), null);
  assert.equal(parseThresholdChange('不要把阈值从 3 调到 4，会怎样？', source), null);
  assert.equal(parseThresholdChange('别把阈值调到 4，会怎样？', source), null);
  assert.equal(parseThresholdChange('把阈值从 3 调到 4 再调到 5 会怎样？', source), null);
  assert.equal(parseThresholdChange('把阈值调到 4 或 5 会怎样？', source), null);
  assert.equal(parseThresholdChange('乙批的阈值从 3 调到 4 会怎样？', source), null);
  assert.equal(parseThresholdChange('明年把阈值从 3 调到 4 会怎样？', source), null);
  assert.equal(parseThresholdChange('命中率会怎么变？', source), null);
});

test('X8 另一份不同列名与数字的频数资料：结论随资料变化，不写死', () => {
  const levels = [
    { value: 1, label: '1', problem: 5, ok: 15 },
    { value: 2, label: '2', problem: 10, ok: 10 },
    { value: 3, label: '3', problem: 20, ok: 5 },
    { value: 4, label: '4', problem: 15, ok: 20 },
  ];
  const alternate = {
    docId: 'doc-alt',
    docTitle: '抽检记录_新表',
    docType: 'csv',
    revisionId: 'rev-alt',
    revisionNo: 1,
    kind: 'grid_csv',
    levelColumn: '紧急度',
    unit: '件',
    total: 100,
    levels,
    observations: [],
    baseline: 2,
    baselineSource: '原始记录基准',
  };
  const change = parseThresholdChange('把紧急度从 2 调到 3，会怎么变？', alternate);
  assert.deepEqual(change, { from: 2, to: 3, fromIsBaseline: true });
  const from = computeFreqMetrics(alternate, 2);
  const to = computeFreqMetrics(alternate, 3);
  assert.equal(from.precisionText, '56.3%');
  assert.equal(from.recallText, '90.0%');
  assert.equal(to.precisionText, '58.3%');
  assert.equal(to.recallText, '70.0%');
  assert.equal(from.fp, 35);
  assert.equal(to.fp, 25);
  assert.notEqual(to.precisionText, '72.2%');
  // 不同资料缺少“风险分”列名时，不能靠默认资料的关键词命中
  assert.equal(parseThresholdChange('把风险分从 2 调到 3', alternate), null);
});

test('X8 资料名前缀：只剥离句首《已勾选资料名》里/中/的', () => {
  const checked = [
    { id: 'demo-note', title: '筛查规则复盘笔记' },
    { id: 'demo-grid', title: '抽检记录_100条' },
  ];
  const r1 = stripSourceTitlePrefix('《筛查规则复盘笔记》里，什么是漏提醒？', checked);
  assert.equal(r1.stripped, true);
  assert.equal(r1.question, '什么是漏提醒？');
  assert.equal(r1.docId, 'demo-note');
  assert.equal(r1.original, '《筛查规则复盘笔记》里，什么是漏提醒？');

  const r2 = stripSourceTitlePrefix('《抽检记录_100条》的数据里有哪些边界情况需要注意？', checked);
  assert.equal(r2.stripped, true);
  assert.equal(r2.question, '数据里有哪些边界情况需要注意？');
  assert.equal(r2.docId, 'demo-grid');

  const r3 = stripSourceTitlePrefix('《筛查规则复盘笔记》中什么是误报？', checked);
  assert.equal(r3.stripped, true);
  assert.equal(r3.question, '什么是误报？');

  assert.equal(
    stripSourceTitlePrefix('《不存在的资料》里什么是漏提醒？', checked).stripped,
    false,
  );
  assert.equal(
    stripSourceTitlePrefix('《筛查规则复盘笔记》里什么是漏提醒？', [checked[1]]).stripped,
    false,
  );
  assert.equal(
    stripSourceTitlePrefix(
      '《筛查规则复盘笔记》和《抽检记录_100条》里什么是漏提醒？',
      checked,
    ).stripped,
    false,
  );
  assert.equal(
    stripSourceTitlePrefix('请问《筛查规则复盘笔记》里什么是漏提醒？', checked).stripped,
    false,
  );
});

test('X8 资料名前缀：点名仅列指定资料原句，遇到弱相关也要说明局限，未勾选不处理', () => {
  const seeds = getDemoSeeds();
  const noteSeed = seeds.find((seed) => seed.key === 'demo-note');
  const gridSeed = seeds.find((seed) => seed.key === 'demo-grid');
  const noteDoc = docFromSeed(noteSeed);
  const gridDoc = docFromSeed(gridSeed);
  const docs = [noteDoc, gridDoc];

  const checked = docs.map((doc) => ({ id: doc.id, title: doc.title }));
  const stripped = stripSourceTitlePrefix('《筛查规则复盘笔记》里，什么是漏提醒？', checked);
  assert.equal(stripped.stripped, true);
  const noteQuote = '漏提醒：复核确认是真实问题，规则却没有提醒。';
  const noteHits = [makeHit(noteDoc, noteQuote, { heading: '一、先把四个格子摆清楚' })];
  const localOk = buildLocalAnswer('brief', stripped.question, noteHits);
  assert.ok(localOk.lines.length >= 1);
  assert.equal(localOk.lines[0].text, noteQuote);
  assert.deepEqual(localOk.lines[0].refs, [1]);
  assert.match(localOk.lines[0].label, /筛查规则复盘笔记/);

  // 点名的资料只有抽检行，列出原句并提示局限，不能替换成其他资料中的定义。
  const csvHits = [
    makeHit(gridDoc, '编号 1，风险分 4，真实问题 否，规则提醒 是', {
      heading: '表格行 1',
      locator: '第 1 行',
    }),
  ];
  const localNoBasis = buildLocalAnswer('brief', '什么是漏提醒？', csvHits);
  assert.equal(localNoBasis.lines.length, 1);
  assert.equal(localNoBasis.lines[0].text, csvHits[0].text);
  assert.match(localNoBasis.note, /不一定直接回答问题/);
  assert.doesNotMatch(JSON.stringify(localNoBasis), /已拒答|筛查规则复盘笔记/);

  // 点名未勾选资料：原样不处理
  const unchecked = stripSourceTitlePrefix('《筛查规则复盘笔记》里，什么是漏提醒？', [
    { id: gridDoc.id, title: gridDoc.title },
  ]);
  assert.equal(unchecked.stripped, false);
  assert.equal(unchecked.question, '《筛查规则复盘笔记》里，什么是漏提醒？');
});

test('X8 三条示例建议的实际结果', () => {
  const docs = demoDocs();
  const overview = buildQaOverview(
    docs,
    [],
    docs.map((doc) => doc.id),
    [],
  );
  assert.deepEqual(overview.suggestions, [
    '把抽检规则的阈值从 3 调到 4，命中率和召回率会怎么变？',
    '命中率和召回率的分母有什么不同？',
    '这份资料里的规则在明年还适用吗？',
  ]);
  assert.equal(overview.suggestionNotes?.[2], '资料没写，看它会不会硬答');

  // 建议 1：出结论卡
  const source = demoFreqSource();
  const change = parseThresholdChange(overview.suggestions[0], source);
  assert.deepEqual(change, { from: 3, to: 4, fromIsBaseline: true });
  const to = computeFreqMetrics(source, change.to);
  assert.equal(to.precisionText, '72.2%');
  assert.equal(to.recallText, '54.2%');

  // 建议 2：展示原句和来源，不另做核验
  const noteDoc = docs.find((doc) => doc.title === '筛查规则复盘笔记');
  const noteQuote =
    '两个比例的分母不一样：命中率的分母是提醒总数，召回率的分母是真实问题总数。';
  const noteHits = [makeHit(noteDoc, noteQuote, { heading: '二、两个比例不要混着说' })];
  const answer2 = buildLocalAnswer('brief', overview.suggestions[1], noteHits);
  assert.ok(answer2.lines.length >= 1);
  assert.equal(answer2.lines[0].text, noteQuote);
  assert.deepEqual(answer2.lines[0].refs, [1]);
  assert.doesNotMatch(answer2.note, /撤回|拒答/);

  // 建议 3：保留检索到的原句，不把“明年”补到原句里。
  const answer3 = buildLocalAnswer('brief', overview.suggestions[2], noteHits);
  assert.equal(answer3.lines.length, 1);
  assert.equal(answer3.lines[0].text, noteQuote);
  assert.doesNotMatch(answer3.lines[0].text, /明年/);
  assert.match(answer3.note, /不一定直接回答问题/);
});
