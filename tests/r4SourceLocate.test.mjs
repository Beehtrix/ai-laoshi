// R4 原文定位收尾回归：频数表数字精确落格；复习提纲/学习指南引用带真实原句、偏移与版本。
// 仅使用仓库内合成资料与本地纯函数，不联网、不读取仓外资料。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCsv } from '../src/lib/calc.ts';
import {
  captureFreqDeduceForQuestion,
  extractFreqDeduceSource,
  resolveQuestionFreqDeduce,
} from '../src/lib/freqDeduce.ts';
import {
  createSourceAnchor,
  csvCellSegment,
  csvTableOf,
  resolveSourceAnchor,
  sourceRevisionOf,
  tableLocator,
} from '../src/lib/sourceAnchor.ts';
import { buildOutline, buildReport } from '../src/lib/generators.ts';
import { resolveCitationEvidence } from '../src/lib/citation.ts';
import {
  computeReaderTableScrollLeft,
  readerTableAvailableLeft,
} from '../src/lib/readerScroll.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const YUNZHAN_CSV = `等级,真实问题（枚）,非真实问题（枚）,规则提醒
1,1,17,否
2,2,13,否
3,3,11,否
4,4,8,否
5,6,5,是
6,7,3,是
7,8,2,是
8,9,1,是
`;
const HUPO_CSV = `等级,真实问题（份）,非真实问题（份）,规则提醒
1,3,14,否
2,5,9,是
3,8,1,是
4,3,0,是
`;
const FROST_MD = `# 霜松复核

## 第一节 果实

青松果：表面深绿且带有松香气味的果实。

## 第二节 分级

根据果实外观和完整程度分级，缺少记录时不能猜测。
`;
const FROST_SENTENCE_1 = '青松果：表面深绿且带有松香气味的果实。';
const FROST_SENTENCE_2 = '根据果实外观和完整程度分级，缺少记录时不能猜测。';

function layoutBlocks(specs) {
  const blocks = [];
  let cursor = 0;
  for (const spec of specs) {
    if (blocks.length > 0) cursor += 2;
    const start = cursor;
    cursor += spec.text.length;
    blocks.push({ type: spec.type, text: spec.text, start, end: cursor });
  }
  return { blocks, readerText: blocks.map((b) => b.text).join('\n\n') };
}

function makeCsvDoc(id, title, raw) {
  const { headers, rows } = parseCsv(raw);
  const lines = [
    headers.join(' ｜ '),
    ...rows.map((row) => headers.map((h, i) => `${h} ${row[i] ?? ''}`).join(' · ')),
  ];
  const { blocks, readerText } = layoutBlocks(lines.map((text) => ({ type: 'p', text })));
  const chunk = {
    id: `${id}:c0`,
    docId: id,
    order: 0,
    heading: title,
    text: readerText,
    start: blocks[0].start,
    end: blocks[blocks.length - 1].end,
    terms: [],
    tableHeaders: [...headers],
  };
  return {
    id,
    title,
    type: 'csv',
    size: raw.length,
    addedAt: 1,
    source: 'user',
    readerText,
    blocks,
    chunkCount: 1,
    charCount: readerText.length,
    rawText: raw,
    _chunks: [chunk],
  };
}

function makeFrostDoc(id, title) {
  const { blocks, readerText } = layoutBlocks([
    { type: 'h', text: '霜松复核' },
    { type: 'h', text: '第一节 果实' },
    { type: 'p', text: FROST_SENTENCE_1 },
    { type: 'h', text: '第二节 分级' },
    { type: 'p', text: FROST_SENTENCE_2 },
  ]);
  const p1 = blocks[2];
  const p2 = blocks[4];
  const chunks = [
    {
      id: `${id}:c0`,
      docId: id,
      order: 0,
      heading: '第一节 果实',
      text: readerText.slice(p1.start, p1.end),
      start: p1.start,
      end: p1.end,
      terms: ['青松果', '表面深绿', '松香气味', '果实'],
    },
    {
      id: `${id}:c1`,
      docId: id,
      order: 1,
      heading: '第二节 分级',
      text: readerText.slice(p2.start, p2.end),
      start: p2.start,
      end: p2.end,
      terms: ['果实外观', '完整程度', '分级', '记录'],
    },
  ];
  return {
    id,
    title,
    type: 'md',
    size: FROST_MD.length,
    addedAt: 1,
    source: 'user',
    readerText,
    blocks,
    chunkCount: chunks.length,
    charCount: readerText.length,
    _chunks: chunks,
  };
}

function makeDoc(id, title, type, text) {
  return type === 'csv' ? makeCsvDoc(id, title, text) : makeFrostDoc(id, title);
}

function observationsFor(source, levelValue, outcome) {
  const obs = source.observations.find(
    (item) => item.levelValue === levelValue && item.outcome === outcome,
  );
  assert.ok(obs, `缺少观测 ${levelValue}:${outcome}`);
  return obs;
}

test('R4 定位正例：云栈 16 格与琥珀 8 格共 24 个数字精确落到含表头的真实行列', async () => {
  const yun = await makeDoc('doc-yun', '云栈分层', 'csv', YUNZHAN_CSV);
  const hupo = await makeDoc('doc-hupo', '琥珀阶梯', 'csv', HUPO_CSV);
  const yunExtract = extractFreqDeduceSource(yun);
  const hupoExtract = extractFreqDeduceSource(hupo);
  assert.equal(yunExtract.status, 'ready');
  assert.equal(hupoExtract.status, 'ready');
  const yunSource = yunExtract.source;
  const hupoSource = hupoExtract.source;
  assert.equal(yunSource.observations.length, 16);
  assert.equal(hupoSource.observations.length, 8);
  assert.equal(yunSource.observations.length + hupoSource.observations.length, 24);

  const yunTable = csvTableOf(yun);
  const hupoTable = csvTableOf(hupo);
  assert.deepEqual(yunTable.headers, ['等级', '真实问题（枚）', '非真实问题（枚）', '规则提醒']);
  assert.deepEqual(hupoTable.headers, ['等级', '真实问题（份）', '非真实问题（份）', '规则提醒']);

  const cases = [
    { doc: yun, source: yunSource, table: yunTable, notebookId: 'nb-yun', levels: 8, unit: '枚' },
    { doc: hupo, source: hupoSource, table: hupoTable, notebookId: 'nb-hupo', levels: 4, unit: '份' },
  ];
  let checked = 0;
  for (const item of cases) {
    assert.equal(item.source.unit, item.unit);
    for (const level of item.source.levels) {
      for (const outcome of ['problem', 'ok']) {
        const obs = observationsFor(item.source, level.value, outcome);
        const col = outcome === 'problem' ? 1 : 2;
        const expectedValue = String(outcome === 'problem' ? level.problem : level.ok);
        const expectedRowNumber = level.value + 1;
        const expectedColNumber = col + 1;
        const expectedHeader = item.table.headers[col];
        const segment = csvCellSegment(item.doc, item.table, level.value, col);
        assert.ok(segment, `${item.doc.title} 第 ${expectedRowNumber} 行第 ${expectedColNumber} 列缺少单元格段`);

        assert.ok(obs.anchorCell, `${item.doc.title} 等级 ${level.value} ${outcome} 缺少锚定格坐标`);
        assert.deepEqual(
          {
            csvRow: obs.anchorCell.csvRow,
            col: obs.anchorCell.col,
            rowNumber: obs.anchorCell.rowNumber,
            colNumber: obs.anchorCell.colNumber,
            columnName: obs.anchorCell.columnName,
            value: obs.anchorCell.value,
            header: obs.anchorCell.header,
          },
          {
            csvRow: level.value,
            col,
            rowNumber: expectedRowNumber,
            colNumber: expectedColNumber,
            columnName: expectedHeader,
            value: expectedValue,
            header: false,
          },
          `${item.doc.title} 等级 ${level.value} ${outcome} 坐标不符`,
        );
        assert.ok(obs.anchorRange, `${item.doc.title} 等级 ${level.value} ${outcome} 缺少偏移锚点`);
        assert.equal(obs.anchorRange.start, segment.displayStart);
        assert.equal(obs.anchorRange.end, segment.displayEnd);
        assert.equal(item.doc.readerText.slice(obs.anchorRange.start, obs.anchorRange.end), expectedValue);
        assert.equal(obs.locator, tableLocator(level.value, col, expectedHeader, false));
        assert.equal(obs.locator, `第 ${expectedRowNumber} 行 · 第 ${expectedColNumber} 列（${expectedHeader}）`);

        const anchor = createSourceAnchor(
          item.doc,
          item.notebookId,
          obs.anchorRange.start,
          obs.anchorRange.end,
        );
        assert.ok(anchor);
        const resolved = resolveSourceAnchor(anchor, {
          notebookId: item.notebookId,
          docs: [item.doc],
        });
        assert.equal(resolved.ok, true);
        assert.equal(resolved.kind, 'table');
        assert.equal(resolved.locator, obs.locator);
        assert.equal(resolved.table.header, false);
        assert.equal(resolved.table.csvRow, level.value);
        assert.equal(resolved.table.col, col);
        assert.equal(resolved.table.rowNumber, expectedRowNumber);
        assert.equal(resolved.table.colNumber, expectedColNumber);
        assert.equal(resolved.table.columnName, expectedHeader);
        assert.equal(resolved.table.value, expectedValue);
        assert.equal(resolved.quote, expectedValue);
        assert.equal(resolved.anchor.revisionId, sourceRevisionOf(item.doc).revisionId);
        checked += 1;
      }
    }
  }
  assert.equal(checked, 24);
});

test('R4 定位原例：云栈等级 8 非真实问题 1 枚指向第 9 行第 3 列；零值、同值不同格各自独立', async () => {
  const yun = await makeDoc('doc-yun', '云栈分层', 'csv', YUNZHAN_CSV);
  const hupo = await makeDoc('doc-hupo', '琥珀阶梯', 'csv', HUPO_CSV);
  const yunSource = extractFreqDeduceSource(yun).source;
  const hupoSource = extractFreqDeduceSource(hupo).source;

  // 原例：等级 8 的非真实问题 1 枚 → 含表头第 9 行第 3 列，不是表头第 1 行第 1 列
  const target = observationsFor(yunSource, 8, 'ok');
  assert.equal(target.count, 1);
  assert.equal(target.anchorCell.rowNumber, 9);
  assert.equal(target.anchorCell.colNumber, 3);
  assert.equal(target.anchorCell.csvRow, 8);
  assert.equal(target.anchorCell.col, 2);
  assert.equal(target.anchorCell.columnName, '非真实问题（枚）');
  assert.equal(target.anchorCell.value, '1');
  assert.equal(target.locator, '第 9 行 · 第 3 列（非真实问题（枚））');
  assert.equal(yun.readerText.slice(target.anchorRange.start, target.anchorRange.end), '1');
  const resolved = resolveSourceAnchor(
    createSourceAnchor(yun, 'nb-yun', target.anchorRange.start, target.anchorRange.end),
    { notebookId: 'nb-yun', docs: [yun] },
  );
  assert.equal(resolved.ok, true);
  assert.equal(resolved.kind, 'table');
  assert.equal(resolved.table.rowNumber, 9);
  assert.equal(resolved.table.colNumber, 3);
  assert.equal(resolved.table.value, '1');
  assert.equal(resolved.table.header, false);

  // 同一行两列不共用整行位置：等级 8 真实问题 9 枚（第 9 行第 2 列）与非真实问题 1 枚（第 9 行第 3 列）
  const sameRowProblem = observationsFor(yunSource, 8, 'problem');
  assert.equal(sameRowProblem.anchorCell.rowNumber, 9);
  assert.equal(sameRowProblem.anchorCell.colNumber, 2);
  assert.equal(sameRowProblem.anchorCell.value, '9');
  assert.notEqual(sameRowProblem.anchorRange.start, target.anchorRange.start);
  assert.notEqual(sameRowProblem.anchorRange.end, target.anchorRange.end);
  assert.ok(sameRowProblem.anchorRange.end <= target.anchorRange.start);
  const resolvedSameRow = resolveSourceAnchor(
    createSourceAnchor(yun, 'nb-yun', sameRowProblem.anchorRange.start, sameRowProblem.anchorRange.end),
    { notebookId: 'nb-yun', docs: [yun] },
  );
  assert.equal(resolvedSameRow.table.colNumber, 2);
  assert.equal(resolvedSameRow.table.value, '9');
  assert.equal(resolvedSameRow.locator, '第 9 行 · 第 2 列（真实问题（枚））');

  // 零值保留：琥珀等级 4 非真实问题 0 份 → 第 5 行第 3 列，高亮文本为 0 而非跳过
  const zero = observationsFor(hupoSource, 4, 'ok');
  assert.equal(zero.count, 0);
  assert.equal(zero.anchorCell.rowNumber, 5);
  assert.equal(zero.anchorCell.colNumber, 3);
  assert.equal(zero.anchorCell.columnName, '非真实问题（份）');
  assert.equal(zero.anchorCell.value, '0');
  assert.equal(zero.locator, '第 5 行 · 第 3 列（非真实问题（份））');
  assert.equal(hupo.readerText.slice(zero.anchorRange.start, zero.anchorRange.end), '0');
  const resolvedZero = resolveSourceAnchor(
    createSourceAnchor(hupo, 'nb-hupo', zero.anchorRange.start, zero.anchorRange.end),
    { notebookId: 'nb-hupo', docs: [hupo] },
  );
  assert.equal(resolvedZero.ok, true);
  assert.equal(resolvedZero.kind, 'table');
  assert.equal(resolvedZero.table.rowNumber, 5);
  assert.equal(resolvedZero.table.colNumber, 3);
  assert.equal(resolvedZero.table.value, '0');
  assert.equal(resolvedZero.quote, '0');

  // 同值不同格：多个数值 1、数值 3 必须按坐标各自落格，不能按数值全文查找合并
  const yunOneA = observationsFor(yunSource, 1, 'problem'); // 等级 1 真实问题 1 枚
  const yunOneB = observationsFor(yunSource, 8, 'ok'); // 等级 8 非真实问题 1 枚
  assert.equal(yunOneA.anchorCell.value, '1');
  assert.equal(yunOneB.anchorCell.value, '1');
  assert.notEqual(yunOneA.anchorRange.start, yunOneB.anchorRange.start);
  assert.deepEqual(
    [yunOneA.anchorCell.rowNumber, yunOneA.anchorCell.colNumber],
    [2, 2],
  );
  assert.deepEqual(
    [yunOneB.anchorCell.rowNumber, yunOneB.anchorCell.colNumber],
    [9, 3],
  );
  const hupoThreeA = observationsFor(hupoSource, 1, 'problem'); // 等级 1 真实问题 3 份
  const hupoThreeB = observationsFor(hupoSource, 4, 'problem'); // 等级 4 真实问题 3 份
  assert.equal(hupoThreeA.anchorCell.value, '3');
  assert.equal(hupoThreeB.anchorCell.value, '3');
  assert.notEqual(hupoThreeA.anchorRange.start, hupoThreeB.anchorRange.start);
  assert.deepEqual([hupoThreeA.anchorCell.rowNumber, hupoThreeA.anchorCell.colNumber], [2, 2]);
  assert.deepEqual([hupoThreeB.anchorCell.rowNumber, hupoThreeB.anchorCell.colNumber], [5, 2]);
});

test('R4 定位保留：分问冻结快照携带精确格坐标与修订，不随勾选或阈值变化', async () => {
  const yun = await makeDoc('doc-yun', '云栈分层', 'csv', YUNZHAN_CSV);
  const frozen = captureFreqDeduceForQuestion([yun], [yun.id], 1000);
  assert.equal(frozen.status, 'ready');
  const resolved = resolveQuestionFreqDeduce(frozen);
  assert.equal(resolved.status, 'ready');
  const target = observationsFor(resolved.source, 8, 'ok');
  assert.equal(target.anchorCell.rowNumber, 9);
  assert.equal(target.anchorCell.colNumber, 3);
  assert.equal(target.anchorCell.value, '1');
  assert.equal(target.locator, '第 9 行 · 第 3 列（非真实问题（枚））');
  assert.equal(resolved.source.revisionId, sourceRevisionOf(yun).revisionId);
  assert.equal(resolved.source.revisionNo, 1);
});

test('R4 角标正例：新生成复习提纲与学习指南的数字角标带原句、偏移与版本，双入口可回同一依据', async () => {
  const doc = await makeDoc('doc-frost', '霜松复核', 'md', FROST_MD);
  const chunks = doc._chunks;
  const revision = sourceRevisionOf(doc);
  const outline = buildOutline([doc], chunks, [doc.id], 'local_compose', 1000, {
    notebookId: 'nb-frost',
  });
  assert.ok(outline, '应生成复习提纲');
  assert.equal(outline.sections.length, 3);
  const outlinePoints = outline.sections.flatMap((section) => section.points);
  assert.ok(outlinePoints.length >= 3);
  const outlineQuotes = new Set();
  for (const point of outlinePoints) {
    const citation = point.citation;
    assert.ok(citation?.anchor, `提纲要点缺少版本锚点：${point.text}`);
    assert.equal(citation.anchor.notebookId, 'nb-frost');
    assert.equal(citation.anchor.sourceId, doc.id);
    assert.equal(citation.anchor.revisionId, revision.revisionId);
    assert.ok(citation.anchor.end > citation.anchor.start);
    const slice = doc.readerText.slice(citation.anchor.start, citation.anchor.end);
    assert.equal(citation.anchor.quote, slice);
    assert.equal(citation.snapshot.revisionId, revision.revisionId);
    assert.equal(citation.snapshot.revisionNo, revision.revisionNo);
    assert.equal(citation.snapshot.quote, slice);
    assert.ok(slice === FROST_SENTENCE_1 || slice === FROST_SENTENCE_2, `提纲引用不是原句：${slice}`);
    outlineQuotes.add(slice);
    const evidence = resolveCitationEvidence(citation, {
      notebookId: 'nb-frost',
      docs: [doc],
      validIndices: outlinePoints.map((p) => p.citation.index),
    });
    assert.equal(evidence.ok, true);
    assert.equal(evidence.mode, 'live');
    assert.equal(evidence.canJump, true);
    assert.equal(evidence.statusLabel, '当前修订一致');
    assert.equal(evidence.revisionId, revision.revisionId);
    assert.equal(evidence.quote, slice);
    assert.ok(evidence.locator.includes('第 '));
    assert.notEqual(evidence.reason, 'legacy_no_anchor');
    assert.ok(evidence.anchor);
    assert.equal(evidence.anchor.start, citation.anchor.start);
    assert.equal(evidence.anchor.end, citation.anchor.end);
  }
  assert.ok(outlineQuotes.has(FROST_SENTENCE_1), '提纲应引用第一节原句');
  assert.ok(outlineQuotes.has(FROST_SENTENCE_2), '提纲应引用第二节原句');

  const guide = buildReport(
    'study_guide',
    [doc],
    chunks,
    [doc.id],
    'local_compose',
    2000,
    undefined,
    { notebookId: 'nb-frost' },
  );
  assert.ok(guide, '应生成学习指南');
  const guidePoints = guide.sections.flatMap((section) => section.points);
  assert.ok(guidePoints.length >= 2);
  const guideQuotes = new Set();
  for (const point of guidePoints) {
    const citation = point.citation;
    assert.ok(citation?.anchor, `学习指南要点缺少版本锚点：${point.text}`);
    assert.equal(citation.anchor.notebookId, 'nb-frost');
    assert.equal(citation.anchor.revisionId, revision.revisionId);
    const slice = doc.readerText.slice(citation.anchor.start, citation.anchor.end);
    assert.equal(citation.anchor.quote, slice);
    assert.equal(citation.snapshot.quote, slice);
    assert.ok(slice === FROST_SENTENCE_1 || slice === FROST_SENTENCE_2, `学习指南引用不是原句：${slice}`);
    guideQuotes.add(slice);
    const evidence = resolveCitationEvidence(citation, {
      notebookId: 'nb-frost',
      docs: [doc],
    });
    assert.equal(evidence.ok, true);
    assert.equal(evidence.mode, 'live');
    assert.equal(evidence.canJump, true);
    assert.equal(evidence.quote, slice);
    assert.ok(evidence.anchor);
    assert.equal(evidence.anchor.start, citation.anchor.start);
  }
  assert.ok(guideQuotes.has(FROST_SENTENCE_1));
  assert.ok(guideQuotes.has(FROST_SENTENCE_2));
});

test('R4 角标降级：真正无锚点旧档只显示快照，不伪造位置；无原文的旧测试夹具仍保留版本字段', async () => {
  const doc = await makeDoc('doc-frost', '霜松复核', 'md', FROST_MD);
  const outline = buildOutline([doc], doc._chunks, [doc.id], 'local_compose', 1000, {
    notebookId: 'nb-frost',
  });
  const citation = outline.sections[0].points[0].citation;
  const legacy = { ...citation, anchor: undefined };
  const legacyEvidence = resolveCitationEvidence(legacy, {
    notebookId: 'nb-frost',
    docs: [doc],
  });
  assert.equal(legacyEvidence.ok, true);
  assert.equal(legacyEvidence.mode, 'snapshot');
  assert.equal(legacyEvidence.canJump, false);
  assert.equal(legacyEvidence.reason, 'legacy_no_anchor');
  assert.equal(legacyEvidence.statusLabel, '旧版引用快照 · 未跳转');
  assert.ok(legacyEvidence.message.includes('旧版引用缺少版本锚点'));
  assert.equal(legacyEvidence.anchor, undefined);

  // 无 readerText/blocks 的旧夹具（历史测试数据）无定位依据，不伪造偏移锚点，但保留版本快照字段
  const bareDoc = {
    id: 'doc-bare',
    title: '无正文旧档',
    type: 'md',
    size: 0,
    addedAt: 1,
    source: 'demo',
    readerText: '',
    blocks: [],
    chunkCount: 0,
    charCount: 0,
  };
  const bareChunk = {
    id: 'chunk-bare',
    docId: 'doc-bare',
    order: 0,
    heading: '旧档',
    text: '缺少正文记录的旧档句子。',
    start: 0,
    end: 12,
    terms: [],
  };
  const bareOutline = buildOutline([bareDoc], [bareChunk], ['doc-bare'], 'local_compose', 1000, {
    notebookId: 'nb-bare',
  });
  assert.ok(bareOutline);
  const bareCitation = bareOutline.sections[0].points[0].citation;
  assert.equal(bareCitation.anchor, undefined);
  assert.equal(bareCitation.snapshot.revisionId, sourceRevisionOf(bareDoc).revisionId);
  assert.equal(bareCitation.snapshot.revisionNo, sourceRevisionOf(bareDoc).revisionNo);
  const bareEvidence = resolveCitationEvidence(bareCitation, {
    notebookId: 'nb-bare',
    docs: [bareDoc],
  });
  assert.equal(bareEvidence.mode, 'snapshot');
  assert.equal(bareEvidence.canJump, false);
  assert.equal(bareEvidence.reason, 'legacy_no_anchor');
});

test('R4 入口静态检查：提纲与学习指南的「原文」按钮和数字角标走同一引用证据入口', () => {
  const outlineTab = read('src/components/tabs/OutlineTab.tsx');
  const reportTab = read('src/components/tabs/ReportTab.tsx');
  const context = read('src/state/XunyeContext.tsx');
  assert.equal(outlineTab.includes('openReader(p.citation.docId'), false);
  assert.equal(reportTab.includes('openReader(point.citation.docId'), false);
  assert.ok(outlineTab.includes('openCitation(p.citation)'));
  assert.ok(reportTab.includes('openCitation(point.citation)'));
  assert.ok(context.includes('{ notebookId: notebookIdRef.current }'));
});

test('R4 固定首列横滚：固定时用首列右缘到可视右缘的可用区居中，未固定按普通可视区，且限制在合法滚动范围', () => {
  // 复现实测坐标：左栏表格可视区 30..264，固定首列右缘 118，原横滚 167 把目标数字 1 滚到 89..96.8 被首列遮住
  const fixed = {
    scrollLeft: 167,
    maxScrollLeft: 208,
    targetCenter: 92.9,
    visibleLeft: 30,
    visibleRight: 264,
    stickyLeftRight: 118,
  };
  assert.equal(readerTableAvailableLeft(fixed), 118);
  const fixedLeft = computeReaderTableScrollLeft(fixed);
  assert.ok(Math.abs(fixedLeft - 68.9) < 1e-9, `固定分栏横滚量应为 68.9，实际 ${fixedLeft}`);
  const movedTargetCenter = fixed.targetCenter - (fixedLeft - fixed.scrollLeft);
  assert.ok(movedTargetCenter - 3.9 >= 118, '固定分栏下目标数字左边界应完全露出首列右缘');
  assert.ok(movedTargetCenter + 3.9 <= 264, '固定分栏下目标数字右边界应落在可视区内');
  assert.ok(Math.abs(movedTargetCenter - (118 + 264) / 2) < 1e-9, '目标中心应落在固定首列右缘到可视右缘的可用区中心');

  // 首列未固定：按普通可视区中心（30..264）计算，保持原行为
  const unfixed = { ...fixed, stickyLeftRight: null };
  assert.equal(readerTableAvailableLeft(unfixed), 30);
  const unfixedLeft = computeReaderTableScrollLeft(unfixed);
  assert.ok(Math.abs(unfixedLeft - 112.9) < 1e-9, `未固定分栏横滚量应为 112.9，实际 ${unfixedLeft}`);

  // 合法滚动范围夹紧
  assert.equal(
    computeReaderTableScrollLeft({ ...fixed, scrollLeft: 0, targetCenter: 40 }),
    0,
  );
  assert.equal(
    computeReaderTableScrollLeft({ ...fixed, scrollLeft: 200, targetCenter: 500 }),
    208,
  );
  // 无效或越界的首列边界回落到可视区，不产生负可用宽度或硬编码偏移
  assert.equal(readerTableAvailableLeft({ ...fixed, stickyLeftRight: Number.NaN }), 30);
  assert.equal(readerTableAvailableLeft({ ...fixed, stickyLeftRight: 5 }), 30);
  assert.equal(readerTableAvailableLeft({ ...fixed, stickyLeftRight: 400 }), 264);
});

test('R4 固定首列静态检查：centerReaderElement 读取固定首列实际右缘，保留原竖向行为', () => {
  const leftPanel = read('src/components/LeftPanel.tsx');
  const readerScroll = read('src/lib/readerScroll.ts');
  assert.ok(leftPanel.includes('computeReaderTableScrollLeft'));
  assert.ok(leftPanel.includes('is-fixed-cols'));
  assert.ok(leftPanel.includes("firstElementChild"));
  assert.ok(leftPanel.includes('getBoundingClientRect().right') || leftPanel.includes('fRect.right'));
  assert.ok(leftPanel.includes('clientWidth'));
  assert.equal(/left\s*=\s*\d+/.test(leftPanel), false, '不应硬编码横滚像素');
  assert.ok(readerScroll.includes('stickyLeftRight'));
  assert.ok(leftPanel.includes('cont.scrollTo({ top, behavior: \'smooth\' })'));
});
