// R3-2 带版本原句角标纯逻辑测试：精确原句/行列/页段/起止秒、旧答快照与反例校验
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCitationEvidence,
  formatSeconds,
  formatTimeLabel,
  resolveCitationEvidence,
  shortenQuote,
} from '../src/lib/citation.ts';
import { sourceRevisionOf } from '../src/lib/sourceAnchor.ts';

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
    title: '样本',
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

const NB = 'nb-r32';

function makeMd() {
  return makeDoc(
    { id: 'doc-md', title: '核源甲', type: 'md' },
    [
      { text: '核源对照甲', type: 'heading' },
      '复核编号 73：甲文件命中原句甲。',
      '附注编号 73：甲文件非命中原句附注。',
    ],
  );
}

function makeTxt() {
  return makeDoc(
    { id: 'doc-txt', title: '核源乙', type: 'txt' },
    ['复核编号 73：乙文本命中原句乙。', '附注编号 73：乙文本非命中原句附注。'],
  );
}

function makeCsv() {
  const rawText = ['编号,结论', '73,丙表格甲行', '73,丙表格乙行'].join('\n');
  return makeDoc(
    { id: 'doc-csv', title: '核源丙', type: 'csv', rawText },
    ['编号 ｜ 结论', '编号 73 · 结论 丙表格甲行', '编号 73 · 结论 丙表格乙行'],
  );
}

function buildFor(doc, query, extra = {}, blockIndex) {
  const target =
    blockIndex !== undefined
      ? doc.blocks[blockIndex]
      : doc.blocks.find((b) => b.type === 'p' && !b.text.includes('附注')) ?? doc.blocks[0];
  const built = buildCitationEvidence(
    doc,
    NB,
    { start: target.start, end: target.end },
    { query, heading: doc.blocks[0].text, chunkId: `${doc.id}-c1`, ...extra },
  );
  assert.ok(built, `应为 ${doc.title} 生成原句证据`);
  return built;
}

function citationFrom(built, index, doc) {
  const rev = sourceRevisionOf(doc);
  return {
    index,
    chunkId: `${doc.id}-c1`,
    docId: doc.id,
    docTitle: doc.title,
    heading: built.snapshot.heading,
    text: doc.readerText,
    anchor: built.anchor,
    docType: doc.type,
    revisionNo: rev.revisionNo,
    locator: built.locator,
    snapshot: built.snapshot,
  };
}

test('正例：不同格式相同数字 73 各自落到本文件命中原句，文件名/版本/位置互不串台', () => {
  const md = makeMd();
  const txt = makeTxt();
  const csv = makeCsv();
  const query = '复核编号 73 命中原句';

  // MD：首段命中句含“命中/原句”，附注句只有数字 73，必须选首句
  const mdBuilt = buildFor(md, query);
  assert.equal(mdBuilt.quote, '复核编号 73：甲文件命中原句甲。');
  assert.equal(mdBuilt.locator, '第 1 段');
  assert.ok(!mdBuilt.quote.includes('附注'));
  assert.equal(mdBuilt.snapshot.docTitle, '核源甲');
  assert.equal(mdBuilt.snapshot.docType, 'md');
  assert.equal(mdBuilt.snapshot.revisionNo, sourceRevisionOf(md).revisionNo);
  assert.equal(mdBuilt.snapshot.revisionId, sourceRevisionOf(md).revisionId);

  // TXT：同数字 73 在不同文件格式下选到自己的原句
  const txtBuilt = buildFor(txt, query);
  assert.equal(txtBuilt.quote, '复核编号 73：乙文本命中原句乙。');
  assert.equal(txtBuilt.locator, '第 1 段');
  assert.ok(!txtBuilt.quote.includes('附注'));
  assert.notEqual(txtBuilt.anchor.revisionId, mdBuilt.anchor.revisionId);

  const mdRes = resolveCitationEvidence(citationFrom(mdBuilt, 1, md), {
    notebookId: NB,
    docs: [md, txt, csv],
    validIndices: [1, 2],
  });
  assert.equal(mdRes.ok, true);
  assert.equal(mdRes.mode, 'live');
  assert.equal(mdRes.canJump, true);
  assert.equal(mdRes.fileLabel, '核源甲.md');
  assert.equal(mdRes.sourceTitle, '核源甲');
  assert.equal(mdRes.quote, '复核编号 73：甲文件命中原句甲。');
  assert.equal(mdRes.locator, '第 1 段');
  assert.match(mdRes.versionLabel, /^v1 · rev-/);
  assert.equal(mdRes.statusLabel, '当前修订一致');

  const txtRes = resolveCitationEvidence(citationFrom(txtBuilt, 2, txt), {
    notebookId: NB,
    docs: [md, txt, csv],
    validIndices: [1, 2],
  });
  assert.equal(txtRes.mode, 'live');
  assert.equal(txtRes.canJump, true);
  assert.equal(txtRes.fileLabel, '核源乙.txt');
  assert.equal(txtRes.sourceTitle, '核源乙');
  assert.equal(txtRes.quote, '复核编号 73：乙文本命中原句乙。');
  assert.equal(txtRes.locator, '第 1 段');
  assert.notEqual(txtRes.quote, mdRes.quote);
  assert.notEqual(txtRes.versionLabel, mdRes.versionLabel);
});

test('正例：CSV 追问命中单元格而非整行，定位真实行列与列名引句', () => {
  const csv = makeCsv();
  const row3 = csv.blocks[2];
  const built = buildCitationEvidence(
    csv,
    NB,
    { start: row3.start, end: row3.end },
    { query: '丙表格乙行', heading: '编号 ｜ 结论', chunkId: 'doc-csv-c2' },
  );
  assert.ok(built);
  assert.equal(built.locator, '第 3 行 · 第 2 列（结论）');
  assert.equal(built.quote, '结论 丙表格乙行');
  assert.equal(built.anchor.quote, '丙表格乙行');

  const res = resolveCitationEvidence(citationFrom(built, 1, csv), {
    notebookId: NB,
    docs: [csv],
    validIndices: [1],
  });
  assert.equal(res.mode, 'live');
  assert.equal(res.canJump, true);
  assert.equal(res.fileLabel, '核源丙.csv');
  assert.equal(res.locator, '第 3 行 · 第 2 列（结论）');
  assert.equal(res.quote, '结论 丙表格乙行');
  assert.equal(res.resolution.kind, 'table');
  assert.equal(res.resolution.table.rowNumber, 3);
  assert.equal(res.resolution.table.colNumber, 2);
  assert.equal(res.resolution.table.value, '丙表格乙行');

  // 同一数字 73 且问句指向甲行时，必须落到第 2 行
  const row2 = csv.blocks[1];
  const builtRow2 = buildCitationEvidence(
    csv,
    NB,
    { start: row2.start, end: row2.end },
    { query: '73 丙表格甲行', heading: '编号 ｜ 结论' },
  );
  assert.ok(builtRow2);
  assert.equal(builtRow2.locator, '第 2 行 · 第 2 列（结论）');
  assert.equal(builtRow2.quote, '结论 丙表格甲行');
});

test('正例：PDF 给出真实页段，起止秒给出可读时间范围', () => {
  const page1 = 'First page probe line one. First page probe line two.';
  const page2 = 'Second page line with 12.5 value. Second page line with 12.6 value.';
  const loc2 = {
    kind: 'pdf',
    pageNo: 2,
    pageWidth: 595,
    pageHeight: 842,
    pageBox: { pageNo: 2, x: 0, y: 0, width: 595, height: 842 },
  };
  const pdf = makeDoc({ id: 'doc-pdf', title: '合成PDF', type: 'pdf' }, [
    'First page probe line one. First page probe line two.',
    { type: 'p', text: page2, loc: loc2 },
  ]);
  const block = pdf.blocks[1];
  const built = buildCitationEvidence(
    pdf,
    NB,
    { start: block.start, end: block.end },
    { query: 'Second page 12.6 value', heading: 'PDF', startSec: 12, endSec: 19 },
  );
  assert.ok(built);
  assert.equal(built.quote, 'Second page line with 12.6 value.');
  assert.match(built.locator, /^第 2 页 · 第 \d+ 段$/);
  assert.ok(!built.quote.includes('12.5'));
  assert.deepEqual(built.snapshot.timeRange, { startSec: 12, endSec: 19 });

  const res = resolveCitationEvidence(citationFrom(built, 1, pdf), {
    notebookId: NB,
    docs: [pdf],
    validIndices: [1],
  });
  assert.equal(res.mode, 'live');
  assert.equal(res.timeLabel, '0:12–0:19（12–19 秒）');
  assert.equal(res.resolution.kind, 'pdf');
  assert.equal(res.resolution.page.pageNo, 2);
  assert.equal(formatSeconds(65.5), '1:05.5');
  assert.equal(formatTimeLabel({ startSec: 65.5, endSec: 75 }), '1:05.5–1:15（65.5–75 秒）');
  assert.equal(shortenQuote('甲'.repeat(30), 12), `${'甲'.repeat(11)}…`);
});

test('反例：来源删除后用同名同内容新资料替代，旧答保留快照且绝不跳到替代', () => {
  const md = makeMd();
  const built = buildFor(md, '复核编号 73 命中原句');
  const citation = citationFrom(built, 1, md);
  // 同名同格式同内容，但重新导入后是新的来源 id 与修订
  const replacement = {
    ...makeMd(),
    id: 'doc-md-replacement',
  };
  assert.equal(replacement.title, md.title);
  assert.equal(replacement.readerText, md.readerText);
  assert.notEqual(sourceRevisionOf(replacement).revisionId, sourceRevisionOf(md).revisionId);

  const res = resolveCitationEvidence(citation, {
    notebookId: NB,
    docs: [replacement],
    validIndices: [1],
  });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'snapshot');
  assert.equal(res.canJump, false);
  assert.equal(res.reason, 'source_not_found');
  assert.equal(res.sourceTitle, '核源甲');
  assert.equal(res.fileLabel, '核源甲.md');
  assert.equal(res.quote, '复核编号 73：甲文件命中原句甲。');
  assert.equal(res.locator, '第 1 段');
  assert.equal(res.versionLabel, `v1 · ${sourceRevisionOf(md).revisionId}`);
  assert.match(res.message, /来源已移除/);
  assert.match(res.message, /同名/);
  assert.equal(res.anchor, undefined);
  assert.equal(res.snapshot.docId, md.id);
  assert.ok(!res.quote.includes('替代'));

  // 同 id 但正文被修订：也必须停在旧答快照
  const changed = makeDoc(
    { id: md.id, title: md.title, type: 'md' },
    [{ text: '核源对照甲', type: 'heading' }, '复核编号 73：被改写后的新句子。'],
  );
  const stale = resolveCitationEvidence(citation, {
    notebookId: NB,
    docs: [changed],
    validIndices: [1],
  });
  assert.equal(stale.mode, 'snapshot');
  assert.equal(stale.canJump, false);
  assert.equal(stale.reason, 'revision_mismatch');
  assert.equal(stale.quote, '复核编号 73：甲文件命中原句甲。');
  assert.match(stale.message, /版本已变化/);
  assert.equal(stale.anchor, undefined);
});

test('反例：旧版引用无版本锚点只显示旧答快照，不按 docId/chunkId 推断原文', () => {
  const md = makeMd();
  const legacy = {
    index: 1,
    chunkId: 'doc-md-c2',
    docId: md.id,
    docTitle: md.title,
    heading: '核源对照甲',
    text: '旧版回答时冻结的整段文字。',
    docType: 'md',
    locator: '第 2 段',
  };
  const res = resolveCitationEvidence(legacy, {
    notebookId: NB,
    docs: [md],
    validIndices: [1],
  });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'snapshot');
  assert.equal(res.canJump, false);
  assert.equal(res.reason, 'legacy_no_anchor');
  assert.equal(res.quote, '旧版回答时冻结的整段文字。');
  assert.equal(res.versionLabel, '旧版引用（无版本）');
  assert.match(res.message, /旧版引用缺少版本锚点/);

  // 旧版带锚点但无 snapshot：锚点与当前修订一致时仍可正常 live 定位
  const built = buildFor(md, '复核编号 73 命中原句');
  const oldWithAnchor = {
    index: 1,
    chunkId: 'doc-md-c1',
    docId: md.id,
    docTitle: md.title,
    heading: '核源对照甲',
    text: md.readerText,
    anchor: built.anchor,
  };
  const live = resolveCitationEvidence(oldWithAnchor, {
    notebookId: NB,
    docs: [md],
    validIndices: [1],
  });
  assert.equal(live.mode, 'live');
  assert.equal(live.canJump, true);
  assert.equal(live.quote, '复核编号 73：甲文件命中原句甲。');
  assert.equal(live.locator, '第 1 段');
  assert.match(live.versionLabel, /^v1 · rev-/);
});

test('反例：虚构或非法编号、非法起止秒一律校验失败且不可跳转', () => {
  const md = makeMd();
  const built = buildFor(md, '复核编号 73 命中原句');
  const valid = citationFrom(built, 1, md);
  const ctx = { notebookId: NB, docs: [md], validIndices: [1, 2, 3, 4, 5] };

  for (const badIndex of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null]) {
    const res = resolveCitationEvidence({ ...valid, index: badIndex }, ctx);
    assert.equal(res.ok, false, `编号 ${String(badIndex)} 应校验失败`);
    assert.equal(res.mode, 'invalid');
    assert.equal(res.canJump, false);
    assert.equal(res.reason, 'invalid_index');
  }

  // 编号为正整数但越出本回合合法编号表（例如被篡改为 99）
  const outOfRange = resolveCitationEvidence({ ...valid, index: 99 }, ctx);
  assert.equal(outOfRange.ok, false);
  assert.equal(outOfRange.mode, 'invalid');
  assert.equal(outOfRange.canJump, false);
  assert.equal(outOfRange.reason, 'invalid_index');

  assert.equal(resolveCitationEvidence(null, ctx).reason, 'invalid_citation');
  assert.equal(resolveCitationEvidence({ ...valid, docTitle: '', snapshot: undefined }, ctx).reason, 'invalid_citation');

  for (const timeRange of [
    { startSec: 5, endSec: 5 },
    { startSec: 9, endSec: 3 },
    { startSec: -1, endSec: 4 },
    { startSec: Number.NaN, endSec: 4 },
  ]) {
    const res = resolveCitationEvidence({ ...valid, timeRange }, ctx);
    assert.equal(res.ok, false);
    assert.equal(res.mode, 'invalid');
    assert.equal(res.canJump, false);
    assert.equal(res.reason, 'invalid_time');
  }

  // 快照模式下的时间范围仍可展示
  const replacement = { ...makeMd(), id: 'doc-md-replacement' };
  const snapWithTime = resolveCitationEvidence(
    { ...citationFrom(buildFor(md, '复核编号 73 命中原句', { startSec: 12, endSec: 19 }), 1, md), index: 2 },
    { notebookId: NB, docs: [replacement], validIndices: [1, 2] },
  );
  assert.equal(snapWithTime.mode, 'snapshot');
  assert.equal(snapWithTime.canJump, false);
  assert.equal(snapWithTime.timeLabel, '0:12–0:19（12–19 秒）');
});
