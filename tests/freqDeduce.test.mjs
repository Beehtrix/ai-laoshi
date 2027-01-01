// R4-1 资料推演（互斥观测频数百格）正反例本地测试：不使用外部服务与网络
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDemoCsv } from '../src/lib/demo.ts';
import { createDefaultWorkspace } from '../src/lib/types.ts';
import {
  FREQ_DEDUCE_CALC_VERSION,
  FREQ_DEDUCE_ROUNDING_RULE,
  FREQ_DEDUCE_TOTAL_CELLS,
  allocateHundredCells,
  buildFreqDeduceView,
  computeFreqMetrics,
  describeFreqCondition,
  extractFreqDeduceSource,
  formatExactPercent,
  getFreqLimits,
  resetFreqDeductionState,
  resolveFreqThreshold,
  scanFreqDeduceSource,
  writeFreqDeductionState,
} from '../src/lib/freqDeduce.ts';
import { sourceRevisionOf } from '../src/lib/sourceAnchor.ts';
import { FakeIndexedDB } from './helpers/fake-indexeddb.mjs';
import { NotebookStore } from '../src/lib/db.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function makeDoc({ id = 'doc-data', title = '抽检记录_100条', type = 'csv', rawText, readerText }) {
  const text = rawText ?? readerText ?? '';
  const readText = readerText ?? text;
  return {
    id,
    title,
    type,
    size: text.length,
    addedAt: 1,
    source: 'user',
    readerText: readText,
    blocks: [],
    chunkCount: 0,
    charCount: readText.length,
    ...(rawText !== undefined ? { rawText } : {}),
  };
}

function demoDoc() {
  const csv = buildDemoCsv();
  return makeDoc({ id: 'doc-grid', title: '抽检记录_100条', type: 'csv', rawText: csv, readerText: csv });
}

const MARKDOWN_TABLE = `# 分层观测样张

以下频数全部互斥，单位统一写在表头。

| 风险分 | 真实问题（条） | 非真实问题（条） | 规则提醒 |
| --- | --- | --- | --- |
| 5 | 8 | 0 | 是 |
| 4 | 5 | 5 | 是 |
| 3 | 4 | 16 | 是 |
| 2 | 4 | 24 | 否 |
| 1 | 3 | 31 | 否 |
| 合计 | 24 | 76 | — |
`;

test('R4-1 正例：从已勾选原文汇总互斥观测频数，每个数字带单位与原文出处', () => {
  const doc = demoDoc();
  const before = JSON.stringify(doc);
  const result = extractFreqDeduceSource(doc);
  assert.equal(result.status, 'ready');
  const { source } = result;
  assert.equal(source.kind, 'grid_csv');
  assert.equal(source.total, 100);
  assert.equal(source.unit, '条');
  assert.equal(source.levelColumn, '风险分');
  assert.equal(source.baseline, 3);
  assert.deepEqual(
    source.levels.map((level) => [level.value, level.problem, level.ok]),
    [
      [1, 3, 31],
      [2, 4, 24],
      [3, 4, 16],
      [4, 5, 5],
      [5, 8, 0],
    ],
  );
  // 互斥观测：每一层每一类各一条频数，共 5 × 2 = 10 个数字，每个都有单位与出处
  assert.equal(source.observations.length, 10);
  assert.equal(
    source.observations.reduce((sum, obs) => sum + obs.count, 0),
    source.total,
  );
  for (const obs of source.observations) {
    assert.equal(obs.unit, '条');
    assert.ok(obs.locator.includes('抽检记录_100条'));
    if (obs.count > 0) {
      assert.ok(obs.rows.length === obs.count, `${obs.id} 行号数量应与频数一致`);
      assert.ok(obs.quote.length > 0);
      assert.ok(obs.anchorRange && obs.anchorRange.end > obs.anchorRange.start);
    } else {
      assert.equal(obs.rows.length, 0);
      assert.ok(obs.locator.includes('无'));
    }
  }
  const hit5 = source.observations.find((o) => o.levelValue === 5 && o.outcome === 'problem');
  assert.equal(hit5.count, 8);
  assert.ok(hit5.locator.includes('共 8 行'));
  const ok5 = source.observations.find((o) => o.levelValue === 5 && o.outcome === 'ok');
  assert.equal(ok5.count, 0);
  // 参数上下限、步长与计算器版本可查
  const limits = getFreqLimits(source);
  assert.deepEqual(limits, { min: 1, max: 6, step: 1, offThreshold: 6, countUnit: '条' });
  assert.equal(FREQ_DEDUCE_CALC_VERSION, 'xunye-freq-deduce/1.0.0');
  assert.equal(FREQ_DEDUCE_ROUNDING_RULE, '只在末步四舍五入至一位小数');
  const view = buildFreqDeduceView(source, 3);
  assert.equal(view.manifest.min, 1);
  assert.equal(view.manifest.max, 6);
  assert.equal(view.manifest.step, 1);
  assert.equal(view.manifest.calculatorVersion, FREQ_DEDUCE_CALC_VERSION);
  assert.ok(view.manifest.premises.some((p) => p.includes('互斥观测频数不变')));
  assert.ok(view.manifest.premises.some((p) => p.includes('原文出处不变')));
  // 计算过程不回写原文
  assert.equal(JSON.stringify(doc), before);
});

test('R4-1 正例：阈值 3→4 假设推演保留原值，原始实心/推演描边走同一计算器', () => {
  const doc = demoDoc();
  const result = extractFreqDeduceSource(doc);
  assert.equal(result.status, 'ready');
  const { source } = result;
  const originalView = buildFreqDeduceView(source, 3);
  assert.equal(originalView.isHypothesis, false);
  assert.equal(originalView.conditionText, '风险分 ≥ 3 才提醒');
  assert.equal(originalView.active.hit, 17);
  assert.equal(originalView.active.fp, 21);
  assert.equal(originalView.active.missed, 7);
  assert.equal(originalView.active.unreminded, 62);
  assert.equal(originalView.active.alertTotal, 38);
  assert.equal(originalView.active.problemTotal, 24);
  assert.equal(originalView.active.precisionText, '44.7%');
  assert.equal(originalView.active.recallText, '70.8%');
  assert.deepEqual(originalView.grid.counts, { hit: 17, fp: 21, unreminded: 62 });
  assert.equal(originalView.grid.totalCells, 100);
  assert.equal(originalView.grid.categories.length, 100);
  assert.equal(originalView.grid.apportioned, false);
  assert.equal(originalView.formulas.length, 3);
  assert.ok(originalView.formulas[0].includes('17'));
  assert.ok(originalView.formulas[0].includes('38'));
  assert.ok(originalView.formulas[0].includes('44.7%'));
  assert.ok(originalView.formulas[1].includes('24'));
  assert.ok(originalView.formulas[1].includes('70.8%'));
  assert.ok(originalView.narration.includes('原始记录'));
  assert.ok(originalView.narration.includes('合计 100 格'));

  const hypView = buildFreqDeduceView(source, 4);
  assert.equal(hypView.isHypothesis, true);
  assert.equal(hypView.conditionText, '风险分 ≥ 4 才提醒');
  assert.equal(hypView.active.hit, 13);
  assert.equal(hypView.active.fp, 5);
  assert.equal(hypView.active.missed, 11);
  assert.equal(hypView.active.unreminded, 82);
  assert.equal(hypView.active.precisionText, '72.2%');
  assert.equal(hypView.active.recallText, '54.2%');
  assert.deepEqual(hypView.grid.counts, { hit: 13, fp: 5, unreminded: 82 });
  assert.equal(hypView.grid.categories.length, 100);
  // 原始基准值始终保留且未被推演覆盖
  assert.equal(hypView.original.precisionText, '44.7%');
  assert.equal(hypView.original.recallText, '70.8%');
  assert.equal(hypView.original.hit, 17);
  assert.equal(hypView.original.fp, 21);
  // 算式、口述与读屏文本同步：同一组数字与百分比
  assert.ok(hypView.narration.includes('假设推演'));
  assert.ok(hypView.narration.includes('命中 13 条'));
  assert.ok(hypView.narration.includes('72.2%'));
  assert.ok(hypView.narration.includes('54.2%'));
  assert.ok(hypView.narration.includes('13 格命中'));
  assert.ok(hypView.formulas[0].includes('72.2%'));
  assert.ok(hypView.formulas[1].includes('54.2%'));
  assert.ok(hypView.formulas[2].includes('13 格') && hypView.formulas[2].includes('= 100 格'));
});

test('R4-1 正例：只在末步舍入至一位，总格恒 100 且按最大余数法分配', () => {
  assert.equal(formatExactPercent(17, 38), '44.7%');
  assert.equal(formatExactPercent(13, 18), '72.2%');
  assert.equal(formatExactPercent(1, 3), '33.3%');
  assert.equal(formatExactPercent(2, 3), '66.7%');
  assert.equal(formatExactPercent(1, 16), '6.3%'); // 6.25% 仅在末步进位
  assert.equal(formatExactPercent(0, 5), '0.0%');
  assert.equal(formatExactPercent(5, 0), null);

  const oneThird = allocateHundredCells(1, 1, 1);
  assert.equal(oneThird.hit + oneThird.fp + oneThird.unreminded, 100);
  assert.equal(oneThird.categories.length, 100);
  assert.equal(oneThird.hit, 34); // 余数相同按固定顺序优先，不丢格
  assert.equal(oneThird.fp, 33);
  assert.equal(oneThird.unreminded, 33);

  const uneven = allocateHundredCells(5, 4, 3);
  assert.equal(uneven.hit + uneven.fp + uneven.unreminded, 100);
  assert.equal(uneven.categories.length, 100);

  // 非 100 总数原文：折算为 100 格，算式注明折算，比例仍由原始计数末步舍入
  const md = makeDoc({
    id: 'doc-seven',
    title: '七条观测',
    type: 'md',
    readerText: `# 七条观测

风险分 ≥ 2 才提醒。

| 风险分 | 真实问题（条） | 非真实问题（条） |
| --- | --- | --- |
| 3 | 2 | 3 |
| 2 | 0 | 2 |
`,
  });
  const extracted = extractFreqDeduceSource(md);
  assert.equal(extracted.status, 'ready');
  const view = buildFreqDeduceView(extracted.source, 2);
  assert.equal(extracted.source.total, 7);
  assert.equal(view.grid.categories.length, 100);
  assert.equal(view.grid.apportioned, true);
  const counts = view.grid.counts;
  assert.equal(counts.hit + counts.fp + counts.unreminded, 100);
  assert.ok(view.formulas[2].includes('最大余数法折算'));
  assert.ok(view.narration.includes('按最大余数法折算'));
  assert.equal(view.active.precisionText, '28.6%'); // 2 / 7
  assert.equal(view.active.recallText, '100.0%'); // 2 / 2
});

test('R4-1 正例：通用互斥频数表可解析，合计校验一致；原文说明可作原始基准', () => {
  const doc = makeDoc({ id: 'doc-md', title: '分层观测样张', type: 'md', readerText: MARKDOWN_TABLE });
  const result = extractFreqDeduceSource(doc);
  assert.equal(result.status, 'ready');
  const { source } = result;
  assert.equal(source.kind, 'freq_table');
  assert.equal(source.unit, '条');
  assert.equal(source.total, 100);
  assert.equal(source.baseline, 3);
  assert.equal(source.observations.length, 10);
  const obs = source.observations.find((o) => o.levelValue === 4 && o.outcome === 'problem');
  assert.equal(obs.count, 5);
  assert.ok(obs.locator.includes('第 8 行'));
  assert.ok(obs.anchorRange && obs.anchorRange.end > obs.anchorRange.start);
  const view = buildFreqDeduceView(source, 4);
  assert.equal(view.active.precisionText, '72.2%');
  assert.equal(view.active.recallText, '54.2%');

  // 不写“规则提醒”列，仅由原文“风险分 ≥ 2 才提醒”确定基准
  const proseBaseline = `# 风险分表

规则：风险分 ≥ 2 才提醒。

| 风险分 | 真实问题（条） | 非真实问题（条） |
| --- | --- | --- |
| 3 | 2 | 0 |
| 2 | 1 | 2 |
| 1 | 1 | 4 |
`;
  const doc2 = makeDoc({ id: 'doc-md2', title: '口头规则表', type: 'md', readerText: proseBaseline });
  const r2 = extractFreqDeduceSource(doc2);
  assert.equal(r2.status, 'ready');
  assert.equal(r2.source.baseline, 2);
  assert.ok(r2.source.baselineSource.includes('原文说明'));
  const v2 = buildFreqDeduceView(r2.source, 3);
  assert.equal(v2.active.hit, 2);
  assert.equal(v2.active.fp, 0);
  assert.equal(v2.active.precisionText, '100.0%');
  assert.equal(v2.active.recallText, '50.0%');

  // CSV 互斥频数表与无尾管道的 Markdown 表同样可解析
  const csvFreq = makeDoc({
    id: 'doc-csv-freq',
    title: 'CSV 频数表',
    type: 'csv',
    rawText:
      '风险分,真实问题（条）,非真实问题（条）,规则提醒\n3,2,1,是\n2,1,2,否\n',
    readerText:
      '风险分,真实问题（条）,非真实问题（条）,规则提醒\n3,2,1,是\n2,1,2,否\n',
  });
  const r3 = extractFreqDeduceSource(csvFreq);
  assert.equal(r3.status, 'ready');
  assert.equal(r3.source.total, 6);
  assert.equal(r3.source.unit, '条');
  const noTrailingPipe = makeDoc({
    id: 'doc-md3',
    title: '无尾管道表',
    type: 'md',
    readerText: `| 风险分 | 真实问题（人） | 非真实问题（人） | 规则提醒 |
| --- | --- | --- | --- |
| 2 | 3 | 1 | 是 |
| 1 | 1 | 3 | 否
`,
  });
  const r4 = extractFreqDeduceSource(noTrailingPipe);
  assert.equal(r4.status, 'ready');
  assert.equal(r4.source.unit, '人');
  assert.equal(r4.source.total, 8);
});

test('R4-1 正例：同值异分母必须说明；分母为 0 显示条件未定义而非 0%', () => {
  // 命中 0 时命中率与召回率都显示 0.0%，但分母 5 与 3 不同
  const zeroHitDoc = makeDoc({
    id: 'doc-zero',
    title: '零命中表',
    type: 'md',
    readerText: `| 风险分 | 真实问题（条） | 非真实问题（条） | 规则提醒 |
| --- | --- | --- | --- |
| 2 | 0 | 5 | 是 |
| 1 | 3 | 2 | 否 |
`,
  });
  const z = extractFreqDeduceSource(zeroHitDoc);
  assert.equal(z.status, 'ready');
  const zView = buildFreqDeduceView(z.source, 2);
  assert.equal(zView.active.precisionText, '0.0%');
  assert.equal(zView.active.recallText, '0.0%');
  assert.equal(zView.active.alertTotal, 5);
  assert.equal(zView.active.problemTotal, 3);
  assert.ok(
    zView.sameValueNotes.some(
      (note) => note.includes('同为 0.0%') && note.includes('提醒总数 5') && note.includes('真实问题总数 3'),
    ),
    `应说明同值异分母：${JSON.stringify(zView.sameValueNotes)}`,
  );

  // 推演值与原始值同为 33.3%，分母 3 与 6 不同
  const sameValueDoc = makeDoc({
    id: 'doc-same',
    title: '同值异分母表',
    type: 'md',
    readerText: `| 风险分 | 真实问题（条） | 非真实问题（条） | 规则提醒 |
| --- | --- | --- | --- |
| 3 | 1 | 2 | 是 |
| 2 | 1 | 2 | 否 |
`,
  });
  const s = extractFreqDeduceSource(sameValueDoc);
  assert.equal(s.status, 'ready');
  const sView = buildFreqDeduceView(s.source, 2);
  assert.equal(sView.original.precisionText, '33.3%');
  assert.equal(sView.active.precisionText, '33.3%');
  assert.equal(sView.original.precisionDen, 3);
  assert.equal(sView.active.precisionDen, 6);
  assert.ok(
    sView.sameValueNotes.some(
      (note) =>
        note.includes('同为 33.3%') &&
        note.includes('原始 1 ÷ 3') &&
        note.includes('推演 2 ÷ 6'),
    ),
    `应说明推演与原值同值异分母：${JSON.stringify(sView.sameValueNotes)}`,
  );

  // 关闭规则提醒：提醒总数为 0 → 命中率条件未定义；召回率分母 24 仍有定义
  const demo = extractFreqDeduceSource(demoDoc());
  assert.equal(demo.status, 'ready');
  const offView = buildFreqDeduceView(demo.source, 6);
  assert.equal(offView.conditionText, '关闭规则提醒（不提醒任何记录）');
  assert.equal(offView.active.alertTotal, 0);
  assert.equal(offView.active.precision, null);
  assert.equal(offView.active.precisionText, '条件未定义');
  assert.equal(offView.active.recallText, '0.0%');
  assert.ok(offView.formulas[0].includes('分母为 0'));
  assert.ok(offView.formulas[0].includes('条件未定义'));
  assert.ok(!offView.formulas[0].includes('0.0%'));
  assert.ok(offView.narration.includes('条件未定义'));
  assert.deepEqual(offView.grid.counts, { hit: 0, fp: 0, unreminded: 100 });
  assert.equal(offView.grid.categories.length, 100);

  // 真实问题总数为 0 → 召回率条件未定义
  const noProblemDoc = makeDoc({
    id: 'doc-noproblem',
    title: '无真实问题表',
    type: 'md',
    readerText: `| 风险分 | 真实问题（条） | 非真实问题（条） | 规则提醒 |
| --- | --- | --- | --- |
| 2 | 0 | 4 | 是 |
| 1 | 0 | 6 | 否 |
`,
  });
  const np = extractFreqDeduceSource(noProblemDoc);
  assert.equal(np.status, 'ready');
  const npView = buildFreqDeduceView(np.source, 2);
  assert.equal(npView.active.precisionText, '0.0%');
  assert.equal(npView.active.recall, null);
  assert.equal(npView.active.recallText, '条件未定义');
  assert.ok(npView.formulas[1].includes('分母为 0'));
  assert.ok(npView.narration.includes('召回率：条件未定义'));
});

test('R4-1 反例：缺字段、非互斥、合计不一致、规则列不一致一律拒算', () => {
  // 1) 逐条记录 CSV 缺“规则提醒”列
  const missingAlert = makeDoc({
    id: 'doc-bad1',
    title: '缺列抽检',
    type: 'csv',
    rawText: '编号,批次,风险分,真实问题\nA,甲,5,是\nB,乙,2,否\n',
    readerText: '编号,批次,风险分,真实问题\nA,甲,5,是\nB,乙,2,否\n',
  });
  const r1 = extractFreqDeduceSource(missingAlert);
  assert.equal(r1.status, 'refused');
  assert.ok(r1.missing.some((m) => m.includes('规则提醒')));
  assert.ok(r1.message.includes('缺字段拒算'));

  // 2) 逐条记录某行风险分缺失：不能静默跳过
  const badRow = makeDoc({
    id: 'doc-bad2',
    title: '缺值抽检',
    type: 'csv',
    rawText: '编号,批次,风险分,真实问题,规则提醒\nA,甲,5,是,是\nB,乙,,否,否\n',
    readerText: '编号,批次,风险分,真实问题,规则提醒\nA,甲,5,是,是\nB,乙,,否,否\n',
  });
  const r2 = extractFreqDeduceSource(badRow);
  assert.equal(r2.status, 'refused');
  assert.ok(r2.missing.some((m) => m.includes('第 3 行')));
  assert.ok(r2.missing.some((m) => m.includes('风险分')));

  // 3) 表格缺单位
  const noUnit = makeDoc({
    id: 'doc-bad3',
    title: '缺单位表',
    type: 'md',
    readerText: `| 风险分 | 真实问题 | 非真实问题 | 规则提醒 |
| --- | --- | --- | --- |
| 3 | 1 | 2 | 是 |
| 2 | 1 | 2 | 否 |
`,
  });
  const r3 = extractFreqDeduceSource(noUnit);
  assert.equal(r3.status, 'refused');
  assert.ok(r3.missing.some((m) => m.includes('单位')));

  // 4) 表格缺非真实问题列
  const noOutcome = makeDoc({
    id: 'doc-bad4',
    title: '缺列频数表',
    type: 'md',
    readerText: `| 风险分 | 真实问题（条） | 规则提醒 |
| --- | --- | --- |
| 3 | 1 | 是 |
`,
  });
  const r4 = extractFreqDeduceSource(noOutcome);
  assert.equal(r4.status, 'refused');
  assert.ok(r4.missing.some((m) => m.includes('非真实问题')));

  // 5) 分层重复 → 观测不互斥
  const duplicate = makeDoc({
    id: 'doc-bad5',
    title: '重复分层表',
    type: 'md',
    readerText: `| 风险分 | 真实问题（条） | 非真实问题（条） | 规则提醒 |
| --- | --- | --- | --- |
| 3 | 1 | 2 | 是 |
| 3 | 2 | 1 | 否 |
`,
  });
  const r5 = extractFreqDeduceSource(duplicate);
  assert.equal(r5.status, 'refused');
  assert.equal(r5.missing.includes('互斥的分层频数'), true);

  // 6) 合计行与分层求和不一致
  const badTotal = makeDoc({
    id: 'doc-bad6',
    title: '合计不一致表',
    type: 'md',
    readerText: `| 风险分 | 真实问题（条） | 非真实问题（条） | 规则提醒 |
| --- | --- | --- | --- |
| 3 | 2 | 1 | 是 |
| 2 | 1 | 2 | 否 |
| 合计 | 4 | 2 | — |
`,
  });
  const r6 = extractFreqDeduceSource(badTotal);
  assert.equal(r6.status, 'refused');
  assert.ok(r6.missing.some((m) => m.includes('合计行')));

  // 7) 缺原始提醒规则字段
  const noBaseline = makeDoc({
    id: 'doc-bad7',
    title: '缺基准表',
    type: 'md',
    readerText: `| 风险分 | 真实问题（条） | 非真实问题（条） |
| --- | --- | --- |
| 3 | 2 | 1 |
| 2 | 1 | 2 |
`,
  });
  const r7 = extractFreqDeduceSource(noBaseline);
  assert.equal(r7.status, 'refused');
  assert.ok(r7.missing.some((m) => m.includes('原始提醒规则')));

  // 8) 规则提醒列不是按单一阈值划分
  const inconsistentRule = makeDoc({
    id: 'doc-bad8',
    title: '规则列不一致表',
    type: 'md',
    readerText: `| 风险分 | 真实问题（条） | 非真实问题（条） | 规则提醒 |
| --- | --- | --- | --- |
| 3 | 1 | 2 | 否 |
| 2 | 1 | 2 | 是 |
`,
  });
  const r8 = extractFreqDeduceSource(inconsistentRule);
  assert.equal(r8.status, 'refused');
  assert.ok(r8.missing.some((m) => m.includes('规则提醒')));

  // 9) 只有汇总结论、没有分层频数表 → 缺字段拒算
  const proseOnly = makeDoc({
    id: 'doc-bad9',
    title: '结论样张',
    type: 'md',
    readerText: '原始记录基准：提醒 38 条，命中 17 条，误报 21 条，漏提醒 7 条。',
  });
  const r9 = extractFreqDeduceSource(proseOnly);
  assert.equal(r9.status, 'refused');
  assert.ok(r9.missing.some((m) => m.includes('分层')));

  // 10) 扫描已勾选原文：没有可算来源时返回 none；有合法来源时优先合法来源
  const ready = demoDoc();
  const scanNone = scanFreqDeduceSource([makeDoc({ id: 'plain', title: '普通笔记', type: 'md', readerText: '命中率是命中数除以提醒总数。' })], ['plain']);
  assert.equal(scanNone.status, 'none');
  const scanReady = scanFreqDeduceSource([proseOnly, ready], ['doc-bad9', 'doc-grid']);
  assert.equal(scanReady.status, 'ready');
  assert.equal(scanReady.source.docId, 'doc-grid');

  // 与频数无关的普通编号 CSV 不应被误判为缺字段拒算
  const plainCsv = makeDoc({
    id: 'doc-plain-csv',
    title: '普通清单',
    type: 'csv',
    rawText: '编号,名称\n1,甲\n2,乙\n',
    readerText: '编号,名称\n1,甲\n2,乙\n',
  });
  assert.deepEqual(extractFreqDeduceSource(plainCsv), { status: 'none' });
});

test('R4-1 持久化：原始值与推演值分开存放，不改写原文与旧 grid100，复原只清推演', () => {
  const doc = demoDoc();
  const beforeText = doc.rawText;
  const result = extractFreqDeduceSource(doc);
  assert.equal(result.status, 'ready');
  const { source } = result;
  const originalMetrics = computeFreqMetrics(source, source.baseline);
  const hypothesisMetrics = computeFreqMetrics(source, 4);
  const legacyDerived = { grid100: { threshold: 4, updatedAt: 11 } };

  const derived = writeFreqDeductionState(
    legacyDerived,
    source,
    originalMetrics,
    hypothesisMetrics,
    1000,
  );
  assert.deepEqual(derived.grid100, legacyDerived.grid100, '旧 grid100 统计应单独保留');
  assert.equal(derived.freqDeduce.original.threshold, 3);
  assert.equal(derived.freqDeduce.original.hit, 17);
  assert.equal(derived.freqDeduce.original.precision, '44.7%');
  assert.equal(derived.freqDeduce.hypothesis.threshold, 4);
  assert.equal(derived.freqDeduce.hypothesis.hit, 13);
  assert.equal(derived.freqDeduce.hypothesis.precision, '72.2%');
  assert.equal(derived.freqDeduce.calculatorVersion, FREQ_DEDUCE_CALC_VERSION);
  assert.notEqual(derived.freqDeduce.original, derived.freqDeduce.hypothesis);
  assert.equal(resolveFreqThreshold(derived, source), 4);

  // 再次改动推演值只改 hypothesis，original 保持不变
  const derived2 = writeFreqDeductionState(
    derived,
    source,
    originalMetrics,
    computeFreqMetrics(source, 5),
    2000,
  );
  assert.deepEqual(derived2.freqDeduce.original, derived.freqDeduce.original);
  assert.equal(derived2.freqDeduce.hypothesis.threshold, 5);
  assert.equal(derived2.freqDeduce.original.hit, 17);

  // 复原：只清假设推演，原始值与旧 grid100 保留
  const reset = resetFreqDeductionState(derived2, source, originalMetrics, 3000);
  assert.equal(reset.freqDeduce.hypothesis, null);
  assert.equal(reset.freqDeduce.original.hit, 17);
  assert.deepEqual(reset.grid100, legacyDerived.grid100);
  assert.equal(resolveFreqThreshold(reset, source), 3);

  // 修订或计算器版本变化时，旧推演不套用到新原文
  const stale = {
    ...derived2.freqDeduce,
    sourceRevisionId: 'rev-old',
  };
  assert.equal(resolveFreqThreshold({ ...derived2, freqDeduce: stale }, source), 3);
  const oldVersion = {
    ...derived2.freqDeduce,
    calculatorVersion: 'xunye-freq-deduce/0.9.0',
  };
  assert.equal(resolveFreqThreshold({ ...derived2, freqDeduce: oldVersion }, source), 3);

  // 原文 rawText 全程未被改写
  assert.equal(doc.rawText, beforeText);
  assert.equal(doc.rawText, buildDemoCsv());
  assert.equal(describeFreqCondition(source, source.baseline), '风险分 ≥ 3 才提醒');
  assert.equal(sourceRevisionOf(doc).revisionId, source.revisionId);
});

test('R4-1 单独持久化：写入学习本 IndexedDB 后重开仍能区分原文、原始值与推演值', async () => {
  const factory = new FakeIndexedDB();
  const store = new NotebookStore({ name: 'xunye-freq-r41', factory });
  try {
    const doc = demoDoc();
    await store.saveDocWithChunks(doc, []);
    const result = extractFreqDeduceSource(doc);
    assert.equal(result.status, 'ready');
    const { source } = result;
    const ws = createDefaultWorkspace(10);
    ws.checkedDocIds = [doc.id];
    ws.derived = writeFreqDeductionState(
      undefined,
      source,
      computeFreqMetrics(source, source.baseline),
      computeFreqMetrics(source, 4),
      500,
    );
    await store.saveWorkspace(ws);

    const loadedWs = await store.loadWorkspace();
    assert.equal(loadedWs.derived.freqDeduce.original.hit, 17);
    assert.equal(loadedWs.derived.freqDeduce.hypothesis.hit, 13);
    assert.equal(loadedWs.derived.freqDeduce.original.threshold, 3);
    assert.equal(loadedWs.derived.freqDeduce.hypothesis.threshold, 4);
    const docs = await store.getDocs();
    assert.equal(docs[0].rawText, buildDemoCsv());
    const loadedScan = scanFreqDeduceSource(docs, loadedWs.checkedDocIds);
    assert.equal(loadedScan.status, 'ready');
    assert.equal(resolveFreqThreshold(loadedWs.derived, loadedScan.source), 4);
  } finally {
    await store.close();
  }
});

test('R4-1 安全边界：受控计算器不执行脚本，界面算式/口述/读屏同源，样式只用既有令牌', () => {
  const lib = read('src/lib/freqDeduce.ts');
  const component = read('src/components/FrequencyDeduce.tsx');
  for (const [name, text] of [
    ['freqDeduce.ts', lib],
    ['FrequencyDeduce.tsx', component],
  ]) {
    assert.doesNotMatch(text, /\beval\s*\(/, `${name} 不得使用 eval`);
    assert.doesNotMatch(text, /new\s+Function\s*\(/, `${name} 不得动态构造函数`);
    assert.doesNotMatch(text, /document\.write\s*\(/, `${name} 不得写文档脚本`);
  }
  assert.ok(component.includes('aria-label={view.narration}'));
  assert.ok(component.includes('id={narrationId}'));
  assert.ok(component.includes('{view.narration}'));
  assert.ok(component.includes('aria-live="polite"'));
  assert.ok(component.includes('id={formulaId}'));
  assert.ok(component.includes('data-fd-fill={view.isHypothesis'));
  assert.ok(component.includes('data-fd-total-cells={cells.length}'));
  assert.ok(component.includes('data-fd-threshold'));
  assert.ok(component.includes('data-fd-reset'));
  assert.ok(component.includes('data-fd-same-denominator-notes'));
  assert.ok(component.includes('data-fd-trace'));
  assert.equal(FREQ_DEDUCE_TOTAL_CELLS, 100);

  const css = read('src/styles/app.css');
  const start = css.indexOf('/* ============ 资料推演 · 互斥观测频数百格 ============ */');
  const end = css.indexOf('/* ============ 知识图谱 ============ */');
  assert.ok(start >= 0 && end > start, '应存在资料推演样式区块');
  const block = css.slice(start, end);
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, '资料推演样式不得出现令牌外硬编码颜色');
  assert.doesNotMatch(block, /linear-gradient|radial-gradient|conic-gradient|backdrop-filter/);
  for (const match of block.matchAll(/border-radius:\s*([^;]+);/g)) {
    for (const px of match[1].matchAll(/(\d+(?:\.\d+)?)px/g)) {
      assert.ok(Number(px[1]) <= 10, `圆角不得超过 10px：${match[0]}`);
    }
  }
  assert.doesNotMatch(block + component, /var\(--(?:mark|amber)/, '推演和误报不能借用原文的荧光笔颜色');
  assert.match(component, /stroke="var\(--ink-2\)"/);
  assert.match(component, /fill="var\(--surface-sunken\)"/);
  for (const token of ['--accent', '--control', '--surface-sunken', '--surface', '--ink', '--ink-2']) {
    assert.ok(block.includes(`var(${token})`), `资料推演样式应使用 ${token}`);
  }
});
