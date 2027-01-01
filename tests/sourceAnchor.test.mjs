// R2-5 统一来源锚点纯逻辑测试：原句定位、同段相似数字、表格行列、PDF 页框与反例校验
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  anchorForChunk,
  createSourceAnchor,
  csvCellSegment,
  csvTableOf,
  defaultDocLocator,
  expandToSentence,
  resolveSourceAnchor,
  searchSourceText,
  sourceRevisionOf,
} from '../src/lib/sourceAnchor.ts';

function makeBlocks(segments) {
  let cursor = 0;
  const blocks = [];
  segments.forEach((item, index) => {
    if (index > 0) cursor += 2;
    const text = typeof item === 'string' ? item : item.text;
    const start = cursor;
    cursor += text.length;
    const block = { type: typeof item === 'string' ? 'p' : item.type ?? 'p', text, start, end: cursor };
    if (typeof item === 'object' && item.loc) block.loc = item.loc;
    blocks.push(block);
  });
  const readerText = blocks.map((b) => b.text).join('\n\n');
  return { blocks, readerText };
}

function makeDoc(overrides, segments) {
  const { blocks, readerText } = makeBlocks(segments);
  return {
    id: 'doc-sample',
    title: '抽检样本',
    type: 'txt',
    size: readerText.length,
    addedAt: 1,
    source: 'user',
    readerText,
    blocks,
    chunkCount: blocks.length,
    charCount: readerText.length,
    ...overrides,
  };
}

const NB = 'nb-demo';

test('同段两句含相似数字：按原字符区间定位第二句，不高亮第一句', () => {
  const text = '第一批抽检 128 条，命中 41 条。第二批抽检 129 条，命中 41 条。';
  const doc = makeDoc({}, [text]);
  const firstStart = 0;
  const secondStart = text.indexOf('第二批');
  assert.ok(secondStart > 0);
  const secondEnd = text.length;

  // 反例：按文本搜索“41 条”会命中两处，不能用来决定高亮位置
  const matches = searchSourceText(doc, '41 条');
  assert.equal(matches.length, 2);
  assert.ok(matches[0].start < secondStart && matches[1].start >= secondStart);

  // 正例：锚点落在第二句内的“41 条”，展开后必须仍是第二句
  const anchorOnSecond = createSourceAnchor(doc, NB, matches[1].start, matches[1].end);
  assert.ok(anchorOnSecond);
  const resolvedSecond = resolveSourceAnchor(anchorOnSecond, { notebookId: NB, docs: [doc] });
  assert.equal(resolvedSecond.ok, true);
  assert.equal(resolvedSecond.kind, 'sentence');
  assert.equal(resolvedSecond.range.start, secondStart);
  assert.equal(resolvedSecond.range.end, secondEnd);
  assert.equal(resolvedSecond.quote, '第二批抽检 129 条，命中 41 条。');
  assert.ok(!resolvedSecond.quote.includes('第一批'));
  assert.equal(doc.readerText.slice(resolvedSecond.range.start, resolvedSecond.range.end), resolvedSecond.quote);

  // 第一句内的同一数字仍落到第一句
  const anchorOnFirst = createSourceAnchor(doc, NB, matches[0].start, matches[0].end);
  const resolvedFirst = resolveSourceAnchor(anchorOnFirst, { notebookId: NB, docs: [doc] });
  assert.equal(resolvedFirst.ok, true);
  assert.equal(resolvedFirst.range.start, firstStart);
  assert.equal(resolvedFirst.range.end, secondStart);
  assert.equal(resolvedFirst.quote, '第一批抽检 128 条，命中 41 条。');
  assert.notEqual(resolvedFirst.range.start, resolvedSecond.range.start);
});

test('原句展开：小数不当句末、引号收尾、英文句点与跨段范围', () => {
  const decimal = '阈值调到 3.5 时命中 41 条。阈值调到 4.0 时命中 42 条。';
  const second = decimal.indexOf('阈值调到 4.0');
  const decimalDoc = makeDoc({}, [decimal]);
  const decimalAnchor = createSourceAnchor(decimalDoc, NB, second + 6, second + 8);
  const decimalRes = resolveSourceAnchor(decimalAnchor, { notebookId: NB, docs: [decimalDoc] });
  assert.equal(decimalRes.ok, true);
  assert.equal(decimalRes.quote, '阈值调到 4.0 时命中 42 条。');

  const quoted = '他写道：“第一句。”接着补了一句“第二句依旧算原句。”后面还有一句。';
  const quotedDoc = makeDoc({}, [quoted]);
  const qSecond = quoted.indexOf('第二句');
  const quotedAnchor = createSourceAnchor(quotedDoc, NB, qSecond, qSecond + 3);
  const quotedRes = resolveSourceAnchor(quotedAnchor, { notebookId: NB, docs: [quotedDoc] });
  assert.equal(quotedRes.ok, true);
  assert.ok(quotedRes.quote.startsWith('接着补了一句“第二句'));
  assert.ok(quotedRes.quote.endsWith('原句。”'));

  const english = 'First probe is 12.5 percent. Second probe is 12.6 percent.';
  const enSecond = english.indexOf('Second');
  const enDoc = makeDoc({ type: 'pdf' }, [english]);
  const enAnchor = createSourceAnchor(enDoc, NB, enSecond + 2, enSecond + 6);
  const enRes = resolveSourceAnchor(enAnchor, { notebookId: NB, docs: [enDoc] });
  assert.equal(enRes.ok, true);
  assert.equal(enRes.quote, 'Second probe is 12.6 percent.');

  assert.deepEqual(expandToSentence('第一句。第二句。', 5, 6), { start: 4, end: 8 });

  // 跨段锚点：首段向左扩到句首，末段向右扩到句末，中间整段保留
  const crossDoc = makeDoc({}, ['首段第一句。首段第二句。', '中间整段。', '末段第一句。末段第二句。']);
  const b1 = crossDoc.blocks[0];
  const b3 = crossDoc.blocks[2];
  const crossStart = b1.start + b1.text.indexOf('首段第二句');
  const crossEnd = b3.start + b3.text.indexOf('末段第一句') + 4;
  const crossAnchor = createSourceAnchor(crossDoc, NB, crossStart, crossEnd);
  const crossRes = resolveSourceAnchor(crossAnchor, { notebookId: NB, docs: [crossDoc] });
  assert.equal(crossRes.ok, true);
  assert.equal(crossRes.quote, '首段第二句。\n\n中间整段。\n\n末段第一句。');
  assert.deepEqual(crossRes.blockIndices, [0, 1, 2]);
});

test('正例：修订标识由内容稳定派生，锚点可从字符区块构造并校验', () => {
  const doc = makeDoc({}, ['第一段内容。第二段内容。']);
  const revA = sourceRevisionOf(doc);
  const revB = sourceRevisionOf({ ...doc });
  assert.equal(revA.revisionId, revB.revisionId);
  assert.equal(revA.revisionNo, 1);
  const changed = makeDoc({}, ['第一段内容。第二段被改写。']);
  assert.notEqual(sourceRevisionOf(changed).revisionId, revA.revisionId);

  const chunk = { start: doc.blocks[0].start, end: doc.blocks[0].end };
  const anchor = anchorForChunk(doc, NB, chunk);
  assert.ok(anchor);
  assert.equal(anchor.sourceId, doc.id);
  assert.equal(anchor.quote, '第一段内容。第二段内容。');
  const resolved = resolveSourceAnchor(anchor, { notebookId: NB, docs: [doc] });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.kind, 'sentence');
  assert.equal(resolved.locator, '第 1 段');
  assert.equal(createSourceAnchor(doc, NB, -1, 2), null);
  assert.equal(createSourceAnchor(doc, NB, 4, 4), null);
  assert.equal(createSourceAnchor(doc, NB, 0, doc.readerText.length + 1), null);
  assert.equal(createSourceAnchor(doc, '', 0, 1), null);
});

test('反例：学习本、来源、修订、区间与原文不一致时安全拒绝', () => {
  const doc = makeDoc({}, ['第一段原文。第二段原文。']);
  const anchor = createSourceAnchor(doc, NB, 0, 5);
  assert.ok(anchor);
  const ctx = { notebookId: NB, docs: [doc] };

  const wrongNb = resolveSourceAnchor({ ...anchor, notebookId: 'nb-other' }, ctx);
  assert.equal(wrongNb.ok, false);
  assert.equal(wrongNb.reason, 'notebook_mismatch');

  const missingSource = resolveSourceAnchor({ ...anchor, sourceId: 'doc-missing' }, ctx);
  assert.equal(missingSource.ok, false);
  assert.equal(missingSource.reason, 'source_not_found');

  const wrongRev = resolveSourceAnchor({ ...anchor, revisionId: 'rev-stale' }, ctx);
  assert.equal(wrongRev.ok, false);
  assert.equal(wrongRev.reason, 'revision_mismatch');

  const outOfRange = resolveSourceAnchor({ ...anchor, start: 0, end: doc.readerText.length + 5, quote: undefined }, ctx);
  assert.equal(outOfRange.ok, false);
  assert.equal(outOfRange.reason, 'range_invalid');

  const reversed = resolveSourceAnchor({ ...anchor, start: 5, end: 2, quote: undefined }, ctx);
  assert.equal(reversed.ok, false);
  assert.equal(reversed.reason, 'range_invalid');

  const badQuote = resolveSourceAnchor({ ...anchor, quote: '第一段被篡改' }, ctx);
  assert.equal(badQuote.ok, false);
  assert.equal(badQuote.reason, 'quote_mismatch');

  const nonInteger = resolveSourceAnchor({ ...anchor, start: 0.5, end: 2 }, ctx);
  assert.equal(nonInteger.ok, false);
  assert.equal(nonInteger.reason, 'invalid');

  const empty = resolveSourceAnchor(null, ctx);
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, 'invalid');

  // 省略 quote 时按原字符区间校验并回填原文；正文变化后旧修订锚点必须被拒绝
  const noQuote = resolveSourceAnchor({ ...anchor, quote: undefined }, ctx);
  assert.equal(noQuote.ok, true);
  assert.equal(noQuote.quote, '第一段原文。');
  const rewritten = makeDoc({}, ['第一段原文。第二段改写。']);
  const stale = resolveSourceAnchor(anchor, { notebookId: NB, docs: [rewritten] });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'revision_mismatch');

  // 锚点落在段落间的空行上（不在任何原文块内）
  const gapDoc = makeDoc({}, ['第一段。', '第二段。']);
  const gap = gapDoc.blocks[0].end + 1;
  const gapAnchor = {
    notebookId: NB,
    sourceId: gapDoc.id,
    revisionId: sourceRevisionOf(gapDoc).revisionId,
    start: gap,
    end: gap + 1,
  };
  const gapRes = resolveSourceAnchor(gapAnchor, { notebookId: NB, docs: [gapDoc] });
  assert.equal(gapRes.ok, false);
  assert.equal(gapRes.reason, 'range_invalid');
});

test('表格定位：锚点落到 CSV 行列与单元格，搜索只命中可见单元格', () => {
  const rawText = [
    '编号,批次,风险分,真实问题,规则提醒',
    '1,甲,5,是,是',
    '2,乙,2,否,否',
  ].join('\n');
  const doc = makeDoc({ id: 'doc-grid', title: '抽检记录', type: 'csv', rawText }, [
    '编号 ｜ 批次 ｜ 风险分 ｜ 真实问题 ｜ 规则提醒',
    '编号 1 · 批次 甲 · 风险分 5 · 真实问题 是 · 规则提醒 是',
    '编号 2 · 批次 乙 · 风险分 2 · 真实问题 否 · 规则提醒 否',
  ]);
  const table = csvTableOf(doc);
  assert.deepEqual(table.headers, ['编号', '批次', '风险分', '真实问题', '规则提醒']);
  assert.equal(table.rows.length, 2);

  const row2 = doc.blocks[2];
  const localYi = row2.text.indexOf('乙');
  const anchorYi = createSourceAnchor(doc, NB, row2.start + localYi, row2.start + localYi + 1);
  const resYi = resolveSourceAnchor(anchorYi, { notebookId: NB, docs: [doc] });
  assert.equal(resYi.ok, true);
  assert.equal(resYi.kind, 'table');
  assert.equal(resYi.table.header, false);
  assert.equal(resYi.table.csvRow, 2);
  assert.equal(resYi.table.col, 1);
  assert.equal(resYi.table.rowNumber, 3);
  assert.equal(resYi.table.colNumber, 2);
  assert.equal(resYi.table.columnName, '批次');
  assert.equal(resYi.table.value, '乙');
  assert.equal(resYi.quote, '乙');
  assert.equal(resYi.locator, '第 3 行 · 第 2 列（批次）');
  assert.equal(doc.readerText.slice(resYi.range.start, resYi.range.end), '乙');

  const row1 = doc.blocks[1];
  const localScore = row1.text.indexOf('5');
  const anchorScore = createSourceAnchor(doc, NB, row1.start + localScore, row1.start + localScore + 1);
  const resScore = resolveSourceAnchor(anchorScore, { notebookId: NB, docs: [doc] });
  assert.equal(resScore.ok, true);
  assert.equal(resScore.kind, 'table');
  assert.equal(resScore.table.csvRow, 1);
  assert.equal(resScore.table.col, 2);
  assert.equal(resScore.table.value, '5');
  assert.equal(resScore.locator, '第 2 行 · 第 3 列（风险分）');

  const headerBlock = doc.blocks[0];
  const localHeader = headerBlock.text.indexOf('风险分');
  const anchorHeader = createSourceAnchor(doc, NB, headerBlock.start + localHeader, headerBlock.start + localHeader + 3);
  const resHeader = resolveSourceAnchor(anchorHeader, { notebookId: NB, docs: [doc] });
  assert.equal(resHeader.ok, true);
  assert.equal(resHeader.table.header, true);
  assert.equal(resHeader.table.csvRow, 0);
  assert.equal(resHeader.table.col, 2);
  assert.equal(resHeader.locator, '第 1 行 · 第 3 列（表头：风险分）');

  // 搜索“风险分”只命中表头一次，不会把每条数据的列名前缀都当成命中
  const headerMatches = searchSourceText(doc, '风险分');
  assert.equal(headerMatches.length, 1);
  assert.equal(headerMatches[0].table.csvRow, 0);
  assert.equal(headerMatches[0].table.col, 2);
  assert.equal(headerMatches[0].locator, '第 1 行 · 第 3 列（表头：风险分）');

  const yiMatches = searchSourceText(doc, '乙');
  assert.equal(yiMatches.length, 1);
  assert.equal(yiMatches[0].table.csvRow, 2);
  assert.equal(yiMatches[0].table.col, 1);
  assert.equal(doc.readerText.slice(yiMatches[0].start, yiMatches[0].end), '乙');

  const seg = csvCellSegment(doc, table, 2, 1);
  assert.ok(seg);
  assert.equal(seg.displayText, '乙');
  assert.equal(doc.readerText.slice(seg.globalStart, seg.globalEnd), '乙');
  assert.equal(defaultDocLocator(doc), '第 1 行 · 第 1 列（表头：编号）');

  // 旧数据缺少 rawText 时仍可从段落块还原表格模型
  const legacyDoc = { ...doc, rawText: undefined };
  assert.deepEqual(csvTableOf(legacyDoc), table);
  const legacyRes = resolveSourceAnchor(anchorYi, { notebookId: NB, docs: [legacyDoc] });
  assert.equal(legacyRes.ok, true);
  assert.equal(legacyRes.kind, 'table');
  assert.equal(legacyRes.table.value, '乙');
});

test('PDF 定位：锚点落到页码与页框，旧 PDF 无页框时回退段落定位', () => {
  const page1 = 'First page probe line one. First page probe line two.';
  const page2 = 'Second page line with 12.5 value. Second page line with 12.6 value.';
  const loc1 = {
    kind: 'pdf',
    pageNo: 1,
    pageWidth: 612,
    pageHeight: 792,
    pageBox: { pageNo: 1, x: 0, y: 0, width: 612, height: 792 },
  };
  const loc2 = {
    kind: 'pdf',
    pageNo: 2,
    pageWidth: 595,
    pageHeight: 842,
    pageBox: { pageNo: 2, x: 0, y: 0, width: 595, height: 842 },
  };
  const doc = makeDoc({ id: 'doc-pdf', title: '合成 PDF', type: 'pdf' }, [
    { type: 'p', text: page1, loc: loc1 },
    { type: 'p', text: page2, loc: loc2 },
  ]);
  const targetStart = doc.blocks[1].start + page2.indexOf('12.6');
  const anchor = createSourceAnchor(doc, NB, targetStart, targetStart + 4);
  const res = resolveSourceAnchor(anchor, { notebookId: NB, docs: [doc] });
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'pdf');
  assert.equal(res.page.pageNo, 2);
  assert.deepEqual(res.page.pageBox, loc2.pageBox);
  assert.equal(res.page.pageWidth, 595);
  assert.equal(res.locator, '第 2 页 · 第 2 段');
  assert.equal(res.quote, 'Second page line with 12.6 value.');
  assert.ok(!res.quote.includes('12.5'));

  const legacyPdf = makeDoc({ id: 'doc-pdf-old', title: '旧 PDF', type: 'pdf' }, [page1]);
  const legacyAnchor = createSourceAnchor(legacyPdf, NB, 0, 5);
  const legacyRes = resolveSourceAnchor(legacyAnchor, { notebookId: NB, docs: [legacyPdf] });
  assert.equal(legacyRes.ok, true);
  assert.equal(legacyRes.kind, 'sentence');
  assert.equal(legacyRes.page, undefined);
  assert.equal(legacyRes.locator, '第 1 段');
});

test('原文内搜索：大小写不敏感、非重叠、中文与数字均按原字符偏移返回', () => {
  const doc = makeDoc({}, ['alpha Beta alpha beta', '第二段 128 条与 129 条']);
  const caseMatches = searchSourceText(doc, 'ALPHA');
  assert.equal(caseMatches.length, 2);
  assert.equal(doc.readerText.slice(caseMatches[0].start, caseMatches[0].end), 'alpha');
  assert.equal(doc.readerText.slice(caseMatches[1].start, caseMatches[1].end), 'alpha');

  const numMatches = searchSourceText(doc, '128');
  assert.equal(numMatches.length, 1);
  assert.equal(numMatches[0].locator, '第 2 段');
  assert.equal(searchSourceText(doc, '   ').length, 0);
});
