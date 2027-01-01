// R4-2 算法与条件对照正反例本地测试：顺序步进图、证据维度对照表、跨时段缺字段不补零
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  addCustomCompareColumn,
  buildDimensionTable,
  classifyCompareValue,
  removeCustomCompareColumn,
  toggleCompareClosedBookState,
  updateCustomCompareCell,
} from '../src/lib/compareTable.ts';
import { serializeCompare } from '../src/lib/export.ts';
import { buildCompare } from '../src/lib/generators.ts';
import {
  buildStepDiagram,
  createStepNav,
  stepBack,
  stepNavigate,
  stepNext,
  stepPrev,
  stepRestart,
} from '../src/lib/stepDiagram.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function makeDoc({ id, title, type = 'md', text }) {
  return {
    id,
    title,
    type,
    size: text.length,
    addedAt: 1,
    source: 'user',
    readerText: text,
    blocks: [],
    chunkCount: 0,
    charCount: text.length,
  };
}

function makeChunk(doc, order, heading, text, terms = []) {
  const start = doc.readerText.indexOf(text);
  assert.ok(start >= 0, `测试夹具文本应存在于原文：${text.slice(0, 24)}`);
  return {
    id: `${doc.id}-c${order}`,
    docId: doc.id,
    order,
    heading,
    text,
    start,
    end: start + text.length,
    terms,
  };
}

const ALG_LINES = [
  '初始化左指针 left = 0 与空集合 seen。',
  '依次向右扩展 right，把当前记录编号加入 seen，并累加有效记录数。',
  '当窗口跨度超过 w 时，从 seen 中移除 left 对应编号并右移 left。',
  '在每个完整窗口上统计命中的去重编号数量。',
  '若有效记录数为 0，覆盖率记为“条件未定义”；否则输出 去重命中数 / 有效记录数。',
];
const ALG_TEXT = `# 窗口去重覆盖率算法\n\n输入：按时间升序排列的记录流水。\n\n## 算法步骤\n\n${ALG_LINES.join('\n')}\n\n## 复杂度\n\n时间复杂度：O(n)。`;

function makeAlgorithmFixture() {
  const doc = makeDoc({ id: 'alg', title: '窗口去重覆盖率算法', text: ALG_TEXT });
  const inputText = '输入：按时间升序排列的记录流水。';
  const bodyText = ALG_LINES.join('\n');
  const complexityText = '时间复杂度：O(n)。';
  const chunks = [
    makeChunk(doc, 0, '输入与输出', inputText),
    makeChunk(doc, 1, '算法步骤', bodyText),
    makeChunk(doc, 2, '复杂度', complexityText),
  ];
  return { doc, chunks };
}

const A_TABLE = [
  '指标 ｜ 2024 年 ｜ 2025 年',
  '--- ｜ --- ｜ ---',
  '命中数 ｜ 17 条 ｜ —',
  '复发漏报数 ｜ 3 条 ｜ 缺失',
  '误报数 ｜ 0 条 ｜ —',
  '命中率 ｜ 44.7% ｜ —',
  '统计口径 ｜ 规则提醒且复核确认 ｜ —',
].join('\n');
const A_TEXT = `# 抽检复盘表\n\n## 分时段核对\n\n${A_TABLE}\n\n## 指标说明\n\n命中率：44.7%`;
const B_TEXT = `# 复盘记录样张\n\n## 指标摘录\n\n命中率：44.8%\n命中数：0 条\n有效样本量：0\n召回率：70.8%\n统计口径：人工抽查后按复核结果登记，逐条核对原始提醒与真实问题，避免口径混用。`;

function makeCompareFixture() {
  const docA = makeDoc({ id: 'docA', title: '抽检复盘表', text: A_TEXT + '\n抽样口径按月归档。' });
  const docB = makeDoc({ id: 'docB', title: '复盘记录样张', text: B_TEXT + '\n抽样口径按周归档。' });
  const aChunks = [
    makeChunk(docA, 0, '分时段核对', A_TABLE, ['命中率']),
    makeChunk(docA, 1, '指标说明', '命中率：44.7%', ['命中率']),
  ];
  const bChunks = [
    makeChunk(
      docB,
      0,
      '指标摘录',
      '命中率：44.8%\n命中数：0 条\n有效样本量：0\n召回率：70.8%\n统计口径：人工抽查后按复核结果登记，逐条核对原始提醒与真实问题，避免口径混用。',
      ['命中率', '召回率'],
    ),
  ];
  // W2-B 以独立资料为单位对照。第三份资料提供跨期缺失，不把第一份的表头当成资料。
  const cText = '命中数：—\n命中率：缺失\n复发漏报数：缺失\n误报数：0 条\n有效样本量：0';
  const docC = makeDoc({ id: 'docC', title: '复盘次年', text: cText });
  aChunks.push(makeChunk(docA, 2, '口径', '抽样口径按月归档。', ['抽样口径']));
  bChunks.push(makeChunk(docB, 1, '口径', '抽样口径按周归档。', ['抽样口径']));
  const cChunks = [makeChunk(docC, 0, '摘录', cText)];
  return { docA, docB, aChunks, bChunks, docs: [docA, docB, docC], chunks: [...aChunks, ...bChunks, ...cChunks] };
}

function findRow(table, labelPart) {
  const row = table.rows.find((item) => item.label.includes(labelPart));
  assert.ok(row, `应存在来源行：${labelPart}`);
  return row;
}

function cellAt(table, rowLabelPart, columnLabel) {
  const r = table.rows.findIndex((item) => item.label.includes(rowLabelPart));
  const c = table.columns.findIndex((item) => item.label === columnLabel);
  assert.ok(r >= 0, `找不到行 ${rowLabelPart}`);
  assert.ok(c >= 0, `找不到列 ${columnLabel}`);
  return table.cells[r][c];
}

test('R4-2 正例：非概率算法按原句顺序步进，显示中间变量并带原文锚点，不套百格', () => {
  const { doc, chunks } = makeAlgorithmFixture();
  const before = JSON.stringify(doc);
  const diagram = buildStepDiagram([doc], chunks, [doc.id], 'nb-test');
  assert.ok(diagram);
  assert.equal(diagram.kind, 'algorithm');
  assert.equal(diagram.docId, doc.id);
  assert.equal(diagram.steps.length, ALG_LINES.length);
  assert.deepEqual(
    diagram.steps.map((step) => step.text),
    ALG_LINES,
  );
  // 明确不是概率百格：数据里没有百格网格字段，也没有被替换成 100 格
  assert.equal('grid' in diagram, false);
  assert.equal(JSON.stringify(diagram).includes('100 格'), false);
  assert.equal(JSON.stringify(diagram).includes('百格'), false);

  for (const step of diagram.steps) {
    assert.equal(step.citation.docId, doc.id);
    assert.equal(step.citation.anchor?.quote, step.text);
    assert.equal(step.citation.anchor?.notebookId, 'nb-test');
    assert.equal(doc.readerText.slice(step.start, step.end), step.text);
  }

  const step1 = diagram.steps[0];
  const left1 = step1.variables.find((v) => v.name === 'left');
  const seen1 = step1.variables.find((v) => v.name === 'seen');
  assert.equal(left1?.value, '0');
  assert.equal(left1?.numeric, 0);
  assert.equal(left1?.changed, true);
  assert.equal(seen1?.value, '空集合');
  assert.equal(seen1?.changed, true);

  const step2 = diagram.steps[1];
  const right2 = step2.variables.find((v) => v.name === 'right');
  const seen2 = step2.variables.find((v) => v.name === 'seen');
  const count2 = step2.variables.find((v) => v.name === '有效记录数');
  assert.ok(right2?.value.includes('+ 1'));
  assert.equal(right2?.changed, true);
  assert.ok(seen2?.value.includes('加入'));
  assert.equal(seen2?.changed, true);
  assert.ok(count2?.value.includes('累加'));
  assert.equal(count2?.changed, true);

  const step3 = diagram.steps[2];
  const left3 = step3.variables.find((v) => v.name === 'left');
  const seen3 = step3.variables.find((v) => v.name === 'seen');
  const w3 = step3.variables.find((v) => v.name === 'w');
  assert.equal(left3?.value, '0 + 1（条件满足时）');
  assert.equal(left3?.changed, true);
  assert.ok(seen3?.value.includes('移除'));
  assert.equal(seen3?.changed, true);
  assert.equal(w3?.value, '随输入变化');
  assert.equal(w3?.changed, true);

  const step4 = diagram.steps[3];
  assert.equal(step4.variables.some((v) => v.changed), false);

  const step5 = diagram.steps[4];
  const coverage5 = step5.variables.find((v) => v.name === '覆盖率');
  const dedupHit5 = step5.variables.find((v) => v.name === '去重命中数');
  assert.equal(coverage5?.value, '条件未定义');
  assert.equal(coverage5?.changed, true);
  assert.equal(dedupHit5?.changed, true);
  assert.equal(
    diagram.steps.some((step) => step.variables.some((v) => v.value.includes('0%'))),
    false,
  );
  assert.equal(JSON.stringify(doc), before);
});

test('R4-2 正例：步进图支持前后与退回，退回回到上一次查看步骤而非简单上一步', () => {
  const total = 5;
  let nav = createStepNav();
  assert.deepEqual(nav, { index: 0, history: [] });
  nav = stepPrev(nav, total);
  assert.equal(nav.index, 0);
  nav = stepNext(nav, total);
  nav = stepNext(nav, total);
  nav = stepNext(nav, total);
  assert.equal(nav.index, 3);
  assert.deepEqual(nav.history, [0, 1, 2]);
  // 退回：回到 2，再退回回到 1（历史栈倒序），不是简单把 3 减到 2
  nav = stepBack(nav, total);
  assert.equal(nav.index, 2);
  nav = stepNavigate(nav, 4, total);
  assert.equal(nav.index, 4);
  nav = stepBack(nav, total);
  assert.equal(nav.index, 2);
  nav = stepBack(nav, total);
  assert.equal(nav.index, 1);
  nav = stepBack(nav, total);
  assert.equal(nav.index, 0);
  nav = stepBack(nav, total);
  assert.equal(nav.index, 0);
  // 越界钳制与回到开头
  assert.equal(stepNavigate(createStepNav(), 999, total).index, 4);
  assert.equal(stepNavigate(createStepNav(), -5, total).index, 0);
  assert.deepEqual(stepRestart(total), { index: 0, history: [] });
  // 步进图数据不带百格导航字段
  const { doc, chunks } = makeAlgorithmFixture();
  const diagram = buildStepDiagram([doc], chunks, [doc.id], 'nb-test');
  assert.ok(diagram);
  assert.equal('cells' in diagram, false);
  assert.equal('grid' in diagram, false);
});

test('R4-2 反例：普通文字、单步、未勾选资料与 CSV 统计资料不硬套步进图', () => {
  const plain = makeDoc({
    id: 'plain',
    title: '普通说明',
    text: '命中率用于衡量提醒准确程度。召回率用于衡量漏报情况。',
  });
  const plainChunks = [
    makeChunk(plain, 0, '普通说明', '命中率用于衡量提醒准确程度。召回率用于衡量漏报情况。'),
  ];
  assert.equal(buildStepDiagram([plain], plainChunks, ['plain'], 'nb'), null);

  const oneStep = makeDoc({ id: 'one', title: '单步', text: '第一步叫做还原现场。' });
  const oneChunks = [makeChunk(oneStep, 0, '单步', '第一步叫做还原现场。')];
  assert.equal(buildStepDiagram([oneStep], oneChunks, ['one'], 'nb'), null);

  const { doc: alg, chunks: algChunks } = makeAlgorithmFixture();
  assert.equal(buildStepDiagram([alg], algChunks, [], 'nb'), null);
  assert.equal(buildStepDiagram([alg], algChunks, ['other'], 'nb'), null);

  const csv = makeDoc({
    id: 'csvdoc',
    title: '抽检记录_100条',
    type: 'csv',
    text: '编号,风险分,规则提醒,真实问题\n1,5,是,是',
  });
  const csvChunks = [makeChunk(csv, 0, '抽检记录_100条', csv.readerText)];
  assert.equal(buildStepDiagram([csv], csvChunks, ['csvdoc'], 'nb'), null);
});

test('R4-2 正例：对照表按独立资料与共有维度对齐，明确区分零、缺失与冲突', () => {
  const { docs, chunks } = makeCompareFixture();
  const table = buildDimensionTable(docs, chunks, docs.map((d) => d.id), 'nb-compare');
  assert.ok(table);
  assert.ok(table.columns.some((col) => col.label === '命中数'));
  assert.ok(table.columns.some((col) => col.label === '复发漏报数'));
  assert.ok(table.columns.some((col) => col.label === '命中率'));
  assert.equal(table.rows.some(row => /202[45] 年/.test(row.label)), false);
  assert.ok(table.rows.some((row) => row.label.includes('抽检复盘表')));
  assert.ok(table.rows.some((row) => row.label.includes('复盘次年')));
  assert.ok(table.rows.some((row) => row.docTitle === '复盘记录样张'));

  // 跨时段缺字段：2025 年命中数、命中率、漏报数都是缺失，不补零
  const missing2025 = cellAt(table, '复盘次年', '命中数');
  assert.equal(missing2025.status, 'missing');
  assert.equal(missing2025.text, null);
  assert.equal(missing2025.numeric, null);
  assert.equal(missing2025.isZero, undefined);
  assert.ok(missing2025.rawValue === '—' || missing2025.rawValue === '');
  const missing2025Rate = cellAt(table, '复盘次年', '命中率');
  assert.equal(missing2025Rate.status, 'missing');
  assert.equal(missing2025Rate.numeric, null);
  const missing2025Missed = cellAt(table, '复盘次年', '复发漏报数');
  assert.equal(missing2025Missed.status, 'missing');
  assert.equal(missing2025Missed.text, null);

  // 显式零单独标记为零，不当作缺失
  const zero2024 = cellAt(table, '抽检复盘表', '误报数');
  const zero2025 = cellAt(table, '复盘次年', '误报数');
  assert.equal(zero2024.status, 'zero');
  assert.equal(zero2024.numeric, 0);
  assert.equal(zero2024.isZero, true);
  assert.equal(zero2025.status, 'zero');
  assert.equal(zero2025.numeric, 0);
  assert.equal(zero2025.isZero, true);
  assert.equal(cellAt(table, '复盘记录样张', '有效样本量').status, 'zero');

  // 冲突：命中率 44.7% 与 44.8% 双方标冲突且各留各自证据；缺失不参与冲突
  const rateA = cellAt(table, '抽检复盘表', '命中率');
  const rateB = cellAt(table, '复盘记录样张', '命中率');
  assert.equal(rateA.status, 'conflict');
  assert.equal(rateB.status, 'conflict');
  assert.equal(rateA.text, '44.7%');
  assert.equal(rateB.text, '44.8%');
  assert.ok(rateA.conflictWith?.some((label) => label.includes('复盘记录样张')));
  assert.ok(rateB.conflictWith?.some((label) => label.includes('抽检复盘表')));
  assert.ok(rateA.citations.length >= 1);
  assert.ok(rateB.citations.length >= 1);
  assert.equal(rateA.citations[0].anchor?.quote, '命中率 ｜ 44.7% ｜ —');
  assert.equal(rateB.citations[0].anchor?.quote, '命中率：44.8%');
  assert.equal(missing2025Rate.status, 'missing');

  // 零与有值冲突时仍保留原零的 isZero 身份，不被抹成普通值或缺失
  const hitA = cellAt(table, '抽检复盘表', '命中数');
  const hitB = cellAt(table, '复盘记录样张', '命中数');
  assert.equal(hitA.status, 'conflict');
  assert.equal(hitB.status, 'conflict');
  assert.equal(hitA.text, '17 条');
  assert.equal(hitB.text, '0 条');
  assert.equal(hitB.isZero, true);
  assert.equal(hitB.numeric, 0);
  assert.equal(cellAt(table, '复盘次年', '命中数').status, 'missing');

  // 长文字口径差异不硬判冲突；缺失交叉格也没有证据时不伪造引用
  const textA = cellAt(table, '抽检复盘表', '统计口径');
  const textB = cellAt(table, '复盘记录样张', '统计口径');
  assert.equal(textA.status, 'value');
  assert.equal(textB.status, 'value');
  const absentCell = cellAt(table, '抽检复盘表', '有效样本量');
  assert.equal(absentCell.status, 'missing');
  assert.equal(absentCell.numeric, null);
  assert.equal(absentCell.citations.length, 0);

  // 每个有证据的格都能回原文锚点且引用编号唯一
  const indices = [];
  for (const row of table.cells) {
    for (const cell of row) {
      for (const citation of cell.citations) {
        indices.push(citation.index);
        assert.ok(citation.anchor);
        assert.equal(citation.anchor.notebookId, 'nb-compare');
        assert.equal(citation.anchor.quote.length > 0, true);
      }
    }
  }
  assert.equal(new Set(indices).size, indices.length);
});

test('R4-2 正例：兼容原始竖线表格，同一来源内冲突也标出并保留双方原文', () => {
  const text = `# 冲突样例\n\n## 记录\n\n| 指标 | 数值 |\n| --- | --- |\n| 命中数 | 5 条 |\n| 命中数 | 6 条 |\n| 缺失字段 | — |`;
  const doc = makeDoc({ id: 'conflict', title: '冲突样例', text });
  const chunkText = '| 指标 | 数值 |\n| --- | --- |\n| 命中数 | 5 条 |\n| 命中数 | 6 条 |\n| 缺失字段 | — |';
  const chunks = [makeChunk(doc, 0, '记录', chunkText)];
  assert.equal(buildDimensionTable([doc], chunks, [doc.id], 'nb'), null);
  const other = makeDoc({ id: 'other', title: '参照', text: '命中数：6 条\n缺失字段：1' });
  const table = buildDimensionTable([doc, other], [...chunks, makeChunk(other, 0, '记录', other.readerText)], [doc.id, other.id], 'nb');
  assert.ok(table);
  const hit = cellAt(table, '冲突样例', '命中数');
  assert.equal(hit.status, 'conflict');
  assert.ok(hit.text?.includes('5 条'));
  assert.ok(hit.text?.includes('6 条'));
  assert.equal(hit.citations.length, 2);
  assert.ok(hit.conflictWith?.some((label) => label.includes('同一来源')));
  const missing = cellAt(table, '冲突样例', '缺失字段');
  assert.equal(missing.status, 'missing');
  assert.equal(missing.numeric, null);
});

test('R4-2 正例：零/缺失分类边界清楚，空白与占位缺失不补零', () => {
  for (const raw of ['缺失', '未提及', '未记录', '未提供', '无数据', 'N/A', '—', '-', '']) {
    const cls = classifyCompareValue(raw);
    assert.equal(cls.status, 'missing', `${raw || '空串'} 应为缺失`);
    assert.equal(cls.text, null);
    assert.equal(cls.numeric, null);
    assert.equal(cls.isZero, false);
  }
  for (const raw of ['0', '0%', '0 条', '0.0', '零']) {
    const cls = classifyCompareValue(raw);
    assert.equal(cls.status, 'zero', `${raw} 应为显式零`);
    assert.equal(cls.numeric, 0);
    assert.equal(cls.isZero, true);
    assert.notEqual(cls.text, null);
  }
  const value = classifyCompareValue('17 条');
  assert.equal(value.status, 'value');
  assert.equal(value.numeric, 17);
  assert.equal(value.unit, '条');
  const pct = classifyCompareValue('44.7%');
  assert.equal(pct.status, 'value');
  assert.equal(pct.numeric, 44.7);
  assert.equal(pct.unit, '%');
  const prose = classifyCompareValue('这是一段很长的口径说明文字，用来解释为什么不同来源的文字定义不应被当作数值冲突。');
  assert.equal(prose.status, 'value');
  assert.equal(prose.comparable, false);
});

test('R4-2 正例：自定义列可增删改，留空与缺失不补零，冲突重新计算，闭卷状态与导出保留', () => {
  const { docs, chunks, docA, docB } = makeCompareFixture();
  const beforeDocs = JSON.stringify(docs);
  let compare = buildCompare(docs, chunks, docs.map((d) => d.id), 1000, {
    notebookId: 'nb-compare',
  });
  assert.ok(compare);
  assert.ok(compare.dimensions);
  // 既有词频/关键词对照仍然保留
  assert.ok(compare.rows.length > 0);
  assert.ok(compare.columns.some((col) => col.docTitle === docA.title));
  assert.ok(compare.columns.some((col) => col.docTitle === docB.title));
  assert.ok(compare.dimensions.columns.some(col => col.label === '命中率'));
  assert.ok(compare.rows.some(row => row.term === '抽样口径'));
  assert.ok(!compare.rows.some(row => row.term === '召回率'));

  const added = addCustomCompareColumn(compare.dimensions, '复核备注', 'custom-1');
  let table = added.table;
  assert.equal(table.columns.at(-1)?.label, '复核备注');
  assert.equal(table.columns.at(-1)?.custom, true);
  const rowIds = table.rows.map((row) => row.id);
  assert.equal(table.cells.every((row) => row.at(-1)?.status === 'missing'), true);
  assert.equal(table.cells.every((row) => row.at(-1)?.numeric === null), true);

  // 留空是缺失，不是零
  table = updateCustomCompareCell(table, 'custom-1', rowIds[0], '');
  assert.equal(table.cells[0].at(-1)?.status, 'missing');
  table = updateCustomCompareCell(table, 'custom-1', rowIds[0], '0');
  assert.equal(table.cells[0].at(-1)?.status, 'zero');
  assert.equal(table.cells[0].at(-1)?.isZero, true);
  table = updateCustomCompareCell(table, 'custom-1', rowIds[1], '缺失');
  assert.equal(table.cells[1].at(-1)?.status, 'missing');
  table = updateCustomCompareCell(table, 'custom-1', rowIds[2], '3 条');
  // 与 0 冲突：双方标冲突，但 0 仍保留 isZero
  assert.equal(table.cells[2].at(-1)?.status, 'conflict');
  assert.equal(table.cells[0].at(-1)?.status, 'conflict');
  assert.equal(table.cells[0].at(-1)?.isZero, true);
  assert.equal(table.cells[1].at(-1)?.status, 'missing');
  // 改成缺失后冲突解除，剩下一方恢复有值
  table = updateCustomCompareCell(table, 'custom-1', rowIds[0], '—');
  assert.equal(table.cells[2].at(-1)?.status, 'value');
  assert.equal(table.cells[0].at(-1)?.status, 'missing');

  compare = { ...compare, dimensions: table };
  compare = toggleCompareClosedBookState(compare, true);
  assert.equal(compare?.closedBook, true);

  // 重新生成时保留自定义列与闭卷状态，旧关键词表也仍在
  const rebuilt = buildCompare(docs, chunks, docs.map((d) => d.id), 2000, {
    notebookId: 'nb-compare',
    previous: compare,
  });
  assert.ok(rebuilt?.dimensions);
  assert.equal(rebuilt.closedBook, true);
  const restoredCol = rebuilt.dimensions.columns.find((col) => col.id === 'custom-1');
  assert.ok(restoredCol?.custom);
  const restoredTable = rebuilt.dimensions;
  const customColIdx = restoredTable.columns.findIndex((col) => col.id === 'custom-1');
  assert.equal(restoredTable.cells[0][customColIdx].status, 'missing');
  assert.equal(restoredTable.cells[2][customColIdx].rawValue, '3 条');

  // 删除自定义列只删该列，不影响来源/维度格
  const removed = removeCustomCompareColumn(restoredTable, 'custom-1');
  assert.equal(removed.columns.some((col) => col.id === 'custom-1'), false);
  assert.equal(removed.columns.some((col) => col.label === '命中数'), true);

  // 导出兼容旧关键词表，同时标出缺失不补零、零、冲突与闭卷说明
  const md = serializeCompare(rebuilt);
  assert.ok(md.includes('## 维度对照'));
  assert.ok(md.includes('## 关键词对照'));
  assert.ok(md.includes('缺失（不补零）'));
  assert.ok(md.includes('〔零〕'));
  assert.ok(md.includes('〔冲突'));
  assert.ok(md.includes('未提及'));
  assert.ok(md.includes('闭卷状态'));
  assert.ok(md.includes('复核备注'));
  assert.equal(JSON.stringify(docs), beforeDocs);
});

test('R4-2 正例：构建对照表不修改原文，结果落盘结构可序列化重开', () => {
  const { docs, chunks } = makeCompareFixture();
  const before = JSON.stringify(docs);
  const shape = JSON.stringify({ docs, chunks });
  const compare = buildCompare(docs, chunks, docs.map((d) => d.id), 3000, {
    notebookId: 'nb',
  });
  assert.ok(compare);
  const roundTrip = JSON.parse(JSON.stringify(compare));
  assert.equal(roundTrip.dimensions.rows.length, compare.dimensions.rows.length);
  assert.equal(roundTrip.dimensions.cells.length, compare.dimensions.cells.length);
  assert.equal(roundTrip.rows.length, compare.rows.length);
  // 保留原有词频用途：构造时只读 chunk.terms 与定义句
  assert.ok(Array.isArray(roundTrip.columns));
  assert.equal(JSON.stringify(docs), before);
  assert.equal(JSON.stringify({ docs, chunks }), shape);
});

test('R4-2 安全边界：步进图与对照表不执行脚本、不联网、不写回原文', () => {
  const files = [
    'src/lib/stepDiagram.ts',
    'src/lib/compareTable.ts',
    'src/components/StepDiagram.tsx',
    'src/components/tabs/CompareTab.tsx',
  ];
  for (const rel of files) {
    const src = read(rel);
    assert.equal(/\beval\s*\(/.test(src), false, `${rel} 不应使用 eval`);
    assert.equal(/new\s+Function\s*\(/.test(src), false, `${rel} 不应使用 new Function`);
    assert.equal(/\bfetch\s*\(|XMLHttpRequest|WebSocket|https?:\/\//.test(src), false, `${rel} 不应发起网络请求`);
  }
  const stepComponent = read('src/components/StepDiagram.tsx');
  assert.equal(/FrequencyDeduce|fd-grid|grid100|freq-deduce/.test(stepComponent), false);
  // 组件文件延续本地令牌：不使用硬编码颜色
  const compareTab = read('src/components/tabs/CompareTab.tsx');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(compareTab), false);
});
