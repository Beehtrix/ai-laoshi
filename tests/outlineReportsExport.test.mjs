import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import * as generators from '../src/lib/generators.ts';
import * as exporter from '../src/lib/export.ts';
import { buildKnowledgeGraph, layoutKnowledgeGraph } from '../src/lib/knowledgeGraph.ts';

function makeDoc(id, title, revisionId, revisionNo, type = 'md') {
  return {
    id,
    title,
    type,
    size: 1200,
    addedAt: 1000,
    source: 'user',
    readerText: '',
    blocks: [],
    chunkCount: 1,
    charCount: 300,
    revisionId,
    revisionNo,
  };
}

function makeChunk(id, docId, order, heading, text, terms = []) {
  return {
    id,
    docId,
    order,
    heading,
    text,
    start: 0,
    end: text.length,
    terms,
  };
}

function buildFixture() {
  const docs = [
    makeDoc('doc-a', '热压工艺良率记录', 'rev-a-2', 2),
    makeDoc('doc-b', '工艺复核口径', 'rev-b-1', 1),
  ];
  const chunks = [
    makeChunk(
      'chunk-a-1',
      'doc-a',
      0,
      '前提与公式',
      [
        '前提要固定：热压温度保持在 180 °C，压力保持 0.6 MPa，且只改变保压时间。',
        '良率公式：良率 = 良品数 ÷ 投入总数 × 100%。',
        '判定公式：当投入总数为 0 时，良率写成“条件未定义”，不能写出 0%。',
        '当前批次记录良品数 447 件，投入总数 1000 件，测得良率 44.7%，设备压差 96.4 kPa。',
        '现有记录尚缺少环境湿度与模具磨损量，待补充。',
      ].join(''),
      ['良率', '保压时间', '投入总数'],
    ),
    makeChunk(
      'chunk-a-2',
      'doc-a',
      1,
      '复核记录',
      '复核结论：良率 44.7% 与台账一致，压差 96.4 kPa 需继续观测。',
      ['良率'],
    ),
    makeChunk(
      'chunk-b-1',
      'doc-b',
      0,
      '复核前提与辨析',
      [
        '前提要独立复核：压力上限不得超过 0.8 MPa，温度不得高于 200 °C。',
        '公式辨析：计算“良品率”而不是“良率”时，分母必须换成全部检查件数，百分比与 kPa 的单位口径分别保留。',
        '复核缺口：尚无夜间班次的原始称重记录，结论待确认。',
      ].join(''),
      ['良品率', '压力上限', '单位口径'],
    ),
  ];
  return { docs, chunks, checkedIds: docs.map((d) => d.id) };
}

function makeCitation(index, doc, chunk, extra = {}) {
  return {
    index,
    chunkId: chunk.id,
    docId: doc.id,
    docTitle: doc.title,
    heading: chunk.heading,
    text: chunk.text,
    docType: doc.type,
    revisionNo: doc.revisionNo,
    snapshot: {
      docId: doc.id,
      chunkId: chunk.id,
      docTitle: doc.title,
      docType: doc.type,
      heading: chunk.heading,
      revisionId: doc.revisionId,
      revisionNo: doc.revisionNo,
      quote: chunk.text.slice(0, 80),
    },
    ...extra,
  };
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const input = text.startsWith('\uFEFF') ? text.slice(1) : text;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

// 改前复现：现有 buildOutline 只按文档章节分节，没有前提/公式辨析/缺口分类与逐节制卡。
test('R4-5 改前复现：旧提纲仅按文档章节分节，缺少前提、公式辨析、缺口分类与制卡能力', () => {
  const { docs, chunks, checkedIds } = buildFixture();
  const outline = generators.buildOutline(docs, chunks, checkedIds, 'local_compose', 1700000000000);
  assert.ok(outline, '应能生成提纲');
  const categories = (outline.sections ?? []).map((section) => section.category);
  assert.deepEqual(
    categories,
    ['premise', 'formula', 'gap'],
    '提纲应按前提、公式辨析、缺口三类分节',
  );
  assert.equal(typeof generators.buildReport, 'function', '应提供四类报告生成器');
  assert.equal(typeof generators.buildCardsFromOutlineSection, 'function', '提纲逐节应可制卡');
});

test('R4-5 提纲按前提、公式辨析、缺口分节，逐节带来源版本角标并可制卡', () => {
  const { docs, chunks, checkedIds } = buildFixture();
  const outline = generators.buildOutline(docs, chunks, checkedIds, 'local_compose', 1700000000000);
  assert.ok(outline);
  assert.equal(outline.sections.length, 3);
  assert.deepEqual(
    outline.sections.map((section) => section.category),
    ['premise', 'formula', 'gap'],
  );
  assert.match(outline.sections[0].heading, /前提/);
  assert.match(outline.sections[1].heading, /公式辨析/);
  assert.match(outline.sections[2].heading, /缺口/);

  const allCitations = [];
  const seenIndexes = new Set();
  for (const section of outline.sections) {
    assert.ok(section.points.length >= 1, `${section.heading} 应有要点`);
    for (const point of section.points) {
      assert.ok(point.citation, `${section.heading} 的要点必须带角标`);
      assert.ok(point.citation.index >= 1);
      assert.ok(point.citation.docId && point.citation.chunkId && point.citation.docTitle);
      assert.ok(point.citation.revisionNo >= 1, '角标应带修订号');
      assert.ok(point.citation.snapshot?.revisionId, '角标快照应带同一来源版本 revisionId');
      assert.equal(seenIndexes.has(point.citation.index), false, '角标编号不应重复');
      seenIndexes.add(point.citation.index);
      allCitations.push(point.citation);
    }
  }
  const texts = outline.sections.flatMap((section) => section.points.map((point) => point.text));
  assert.ok(
    outline.sections[0].points.some((point) => /前提|保持|条件|复核/.test(point.text)),
    '前提节应来自前提句',
  );
  assert.ok(
    outline.sections[1].points.some((point) => /公式|除以|÷|率|分母|%/.test(point.text)),
    '公式辨析节应来自公式/口径句',
  );
  assert.ok(
    outline.sections[2].points.some((point) => /缺口|缺少|尚未|待确认|未定义/.test(point.text)),
    '缺口节应来自缺口句',
  );
  assert.ok(texts.some((text) => text.includes('180 °C') || text.includes('0.6 MPa')));

  const exported = exporter.serializeOutline(outline);
  assert.ok(exported.includes('180 °C') || exported.includes('0.6 MPa'), '导出应保留中文与单位');
  assert.ok(exported.includes('[1]'), '导出应保留引用角标');
  const version = exporter.buildSourceVersionIndex(allCitations, docs);
  assert.ok(version.length >= 2);
  const revA = version.find((entry) => entry.docId === 'doc-a');
  assert.equal(revA.revisionId, 'rev-a-2');
  assert.equal(revA.revisionNo, 2);
  assert.ok(exported.includes('rev-a-2'), 'Markdown 导出应包含来源版本索引 revisionId');
  assert.ok(exported.includes('v2'), 'Markdown 导出应标出版本号');
  assert.equal(exported.includes('AI 生成标识'), false, '本地编排不得添加 AI 生成标识');
  assert.equal(exported.includes('预制演示标识'), false, '实时本地编排不得添加预制演示标识');

  const formulaSection = outline.sections.find((section) => section.category === 'formula');
  const cards = generators.buildCardsFromOutlineSection(formulaSection, {
    now: 1700000000000,
    provenance: 'local_compose',
  });
  assert.ok(cards.length >= 1, '逐节制卡应产出闪卡');
  for (const card of cards) {
    assert.ok(card.id && card.front && card.back);
    assert.ok(card.docId && card.chunkId && card.docTitle);
    assert.equal(card.status, 'new');
  }
  assert.ok(cards.some((card) => /公式|良率|良品率|100%/.test(card.back)));
  // 正反例：同一节重复制卡不得生成重复卡片
  const existing = new Set(cards.map((card) => card.front));
  const again = generators.buildCardsFromOutlineSection(formulaSection, {
    now: 1700000000001,
    existingFronts: existing,
  });
  assert.equal(again.length, 0);
  const emptyCards = generators.buildCardsFromOutlineSection(
    { heading: '空节', docTitle: '', docId: '', points: [] },
    { now: 1 },
  );
  assert.equal(emptyCards.length, 0);
});

test('R4-5 提纲反例：仅勾选资料才生成，未检出时诚实标注且仍带可核角标', () => {
  const { docs, chunks, checkedIds } = buildFixture();
  assert.equal(generators.buildOutline(docs, chunks, [], 'local_compose'), null);
  assert.equal(generators.buildOutline(docs, chunks, ['missing-doc'], 'local_compose'), null);

  const plainDoc = makeDoc('doc-plain', '天气随笔', 'rev-plain-1', 1);
  const plainChunk = makeChunk('chunk-plain', 'doc-plain', 0, '随笔', '今天天气晴朗，操场上有同学在跑步。');
  const outline = generators.buildOutline([plainDoc], [plainChunk], ['doc-plain'], 'local_compose', 1000);
  assert.ok(outline);
  assert.equal(outline.sections.length, 3, '未检出某类要点时仍保留三类结构');
  for (const section of outline.sections) {
    assert.ok(section.points.length >= 1);
    assert.ok(section.points.every((point) => point.citation?.docId === 'doc-plain'));
  }
  assert.ok(
    outline.sections.some((section) =>
      section.points.some((point) => /未检出/.test(point.text)),
    ),
    '未检出明确要点时应诚实说明，不得冒充原文结论',
  );
});

test('R4-5 报告：学习指南、FAQ、简报、带练习报告均真实生成并带来源版本', () => {
  const { docs, chunks, checkedIds } = buildFixture();
  const labels = generators.REPORT_DEFINITIONS.map((item) => item.label);
  assert.deepEqual(labels, ['学习指南', 'FAQ', '简报', '带练习报告']);
  assert.deepEqual(
    generators.REPORT_DEFINITIONS.map((item) => item.kind),
    ['study_guide', 'faq', 'brief', 'practice_report'],
  );

  for (const def of generators.REPORT_DEFINITIONS) {
    const report = generators.buildReport(
      def.kind,
      docs,
      chunks,
      checkedIds,
      'local_compose',
      1700000000000,
    );
    assert.ok(report, `${def.label} 应能生成`);
    assert.ok(report.title.includes(def.label));
    assert.equal(report.provenance, 'local_compose');
    assert.ok(report.sections.length >= 1, `${def.label} 应有分节`);
    for (const section of report.sections) {
      assert.ok(section.points.length >= 1);
      for (const point of section.points) {
        assert.ok(point.citation, `${def.label} - ${section.heading} 要点必须带引用`);
        assert.ok(point.citation.docId && point.citation.chunkId);
        assert.ok(point.citation.revisionNo >= 1);
      }
    }
    const md = exporter.serializeReport(report);
    assert.ok(md.includes(report.title));
    assert.ok(md.includes('引用与来源版本索引'), `${def.label} 导出应带来源版本索引`);
    assert.ok(md.includes('rev-a-2') || md.includes('rev-b-1'));
    assert.equal(md.includes('AI 生成标识'), false, `${def.label} 本地生成不得伪造 AI 标识`);
    assert.equal(md.includes('预制演示标识'), false);
  }

  const brief = generators.buildReport(
    'brief',
    docs,
    chunks,
    checkedIds,
    'local_compose',
    1700000000000,
  );
  const briefText = exporter.serializeReport(brief);
  assert.ok(briefText.includes('44.7%'), '简报回读应保留百分比数字');
  assert.ok(briefText.includes('96.4 kPa'), '简报回读应保留数字和单位');
  assert.ok(briefText.includes('180 °C') || briefText.includes('0.6 MPa'));

  const practice = generators.buildReport(
    'practice_report',
    docs,
    chunks,
    checkedIds,
    'local_compose',
    1700000000000,
  );
  assert.ok(Array.isArray(practice.practice) && practice.practice.length >= 1, '带练习报告必须含练习');
  for (const item of practice.practice) {
    assert.ok(item.question && item.answer);
    assert.ok(item.citation?.docId && item.citation?.chunkId);
  }
  const practiceMd = exporter.serializeReport(practice);
  assert.ok(practiceMd.includes('练习') && practiceMd.includes('参考答案'));
  assert.ok(practiceMd.includes('[1]'));

  // 含 AI 生成成分时才加 AI 生成标识
  const aiReport = { ...practice, provenance: 'live_ai', model: 'local-test-model' };
  const aiMd = exporter.serializeReport(aiReport);
  assert.ok(aiMd.includes('AI 生成标识'));
  assert.ok(aiMd.includes('local-test-model'));
  const presetReport = { ...brief, provenance: 'preset' };
  assert.ok(exporter.serializeReport(presetReport).includes('预制演示标识'));

  // 反例：未勾选资料不得生成空报告
  for (const def of generators.REPORT_DEFINITIONS) {
    assert.equal(generators.buildReport(def.kind, docs, chunks, [], 'local_compose'), null);
    assert.equal(
      generators.buildReport(def.kind, docs, chunks, ['missing-doc'], 'local_compose'),
      null,
    );
  }
});

test('R4-5 对照表导出 CSV 与 XLSX：中文、单位、数字、零/缺失/冲突与引用可回读', async () => {
  const { docs, chunks } = buildFixture();
  const docA = docs[0];
  const docB = docs[1];
  const chunkA = chunks[0];
  const chunkB = chunks[2];
  const citationA = makeCitation(1, docA, chunkA);
  const citationB = makeCitation(2, docB, chunkB);
  const citationA2 = makeCitation(3, docA, chunks[1]);
  const compare = {
    id: 'compare-r45',
    title: '对照表 · 热压口径',
    createdAt: 1700000000000,
    provenance: 'local_compose',
    columns: [
      { docId: docA.id, docTitle: docA.title },
      { docId: docB.id, docTitle: docB.title },
    ],
    rows: [
      {
        term: '良率',
        cells: [
          { text: '44.7%', citation: citationA2 },
          { text: null },
        ],
      },
      {
        term: '单位口径',
        cells: [
          { text: '压差 96.4 kPa，温度 180 °C', citation: citationA },
          { text: '压力 0.8 MPa，温度 200 °C', citation: citationB },
        ],
      },
    ],
    dimensions: {
      columns: [
        { id: 'doc:doc-a', label: '热压记录' },
        { id: 'doc:doc-b', label: '复核口径' },
        { id: 'doc:doc-a:custom', label: '手写补列', custom: true },
      ],
      rows: [
        { id: 'row-1', docId: docA.id, docTitle: docA.title, label: '热压良率', period: '白班' },
        { id: 'row-2', docId: docB.id, docTitle: docB.title, label: '复核压力', period: '夜班' },
      ],
      cells: [
        [
          {
            status: 'value',
            text: '44.7%, 压差 96.4 kPa',
            rawValue: '44.7',
            numeric: 44.7,
            unit: '%',
            citations: [citationA, citationA2],
            sourceDocId: docA.id,
            sourceDocTitle: docA.title,
          },
          {
            status: 'zero',
            text: '0',
            rawValue: '0',
            numeric: 0,
            unit: '次',
            citations: [citationB],
            sourceDocId: docB.id,
            sourceDocTitle: docB.title,
            isZero: true,
          },
          {
            status: 'conflict',
            text: '180 °C\n与 200 °C',
            rawValue: '180',
            numeric: 180,
            unit: '°C',
            citations: [citationA],
            sourceDocId: docA.id,
            sourceDocTitle: docA.title,
            conflictWith: ['doc-b'],
          },
        ],
        [
          {
            status: 'missing',
            text: null,
            rawValue: null,
            numeric: null,
            unit: null,
            citations: [],
            sourceDocId: docA.id,
            sourceDocTitle: docA.title,
            note: '原文未记录',
          },
          {
            status: 'value',
            text: '0.8 MPa',
            rawValue: '0.8',
            numeric: 0.8,
            unit: 'MPa',
            citations: [citationB],
            sourceDocId: docB.id,
            sourceDocTitle: docB.title,
          },
          {
            status: 'value',
            text: '手写批注 3 条',
            rawValue: '3',
            numeric: 3,
            unit: '条',
            citations: [],
            sourceDocId: docA.id,
            sourceDocTitle: docA.title,
            custom: true,
          },
        ],
      ],
    },
  };

  const csv = exporter.serializeCompareCsv(compare, docs);
  assert.ok(csv.startsWith('\uFEFF'), 'CSV 应带 UTF-8 BOM 便于中文表格软件回读');
  assert.ok(csv.includes('热压记录') && csv.includes('复核口径'));
  assert.ok(csv.includes('44.7%, 压差 96.4 kPa'));
  assert.ok(csv.includes('缺失（不补零）'));
  assert.ok(csv.includes('0.8 MPa'));
  assert.ok(csv.includes('手写批注 3 条'));
  assert.ok(csv.includes('rev-a-2') && csv.includes('rev-b-1'));
  assert.ok(csv.includes('[1]') && csv.includes('[2]'));
  const rows = parseCsv(csv);
  assert.ok(rows.length >= 4);
  assert.ok(rows.some((row) => row.includes('44.7%, 压差 96.4 kPa')), '含逗号的中文数字单元格应可完整回读');
  assert.ok(
    rows.some((row) => row.some((cell) => cell.includes('180 °C\n与 200 °C'))),
    '含换行和单位的单元格应可完整回读',
  );

  const xlsxBytes = await exporter.buildCompareXlsx(compare, docs);
  assert.ok(xlsxBytes instanceof Uint8Array, 'XLSX 应返回字节数组');
  assert.ok(xlsxBytes.length > 1000, 'XLSX 应是非空真实压缩包');
  assert.equal(String.fromCharCode(xlsxBytes[0], xlsxBytes[1]), 'PK', 'XLSX 应为 ZIP/OOXML 容器而非改后缀文本');
  const zip = await JSZip.loadAsync(xlsxBytes);
  for (const name of [
    '[Content_Types].xml',
    '_rels/.rels',
    'xl/workbook.xml',
    'xl/_rels/workbook.xml.rels',
    'xl/worksheets/sheet1.xml',
  ]) {
    assert.ok(zip.file(name), `XLSX 缺少标准部件 ${name}`);
  }
  const workbookXml = await zip.file('xl/workbook.xml').async('string');
  assert.ok(workbookXml.includes('维度对照'));
  assert.ok(workbookXml.includes('来源版本索引'));
  const sheetXmls = await Promise.all(
    Object.keys(zip.files)
      .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
      .map((name) => zip.file(name).async('string')),
  );
  const allSheetXml = sheetXmls.join('\n');
  assert.ok(allSheetXml.includes('44.7%, 压差 96.4 kPa'), 'XLSX 应保留中文、数字、单位与标点');
  assert.ok(allSheetXml.includes('0.8 MPa'));
  assert.ok(allSheetXml.includes('缺失（不补零）'));
  assert.ok(allSheetXml.includes('180 °C\n与 200 °C'), 'XLSX 应保留单元格换行');
  assert.ok(allSheetXml.includes('[1]') && allSheetXml.includes('[2]'));
  assert.ok(allSheetXml.includes('rev-a-2') && allSheetXml.includes('rev-b-1'));
  // 生成标识只随生成成分出现
  const localXlsxText = allSheetXml;
  assert.equal(localXlsxText.includes('AI 生成标识'), false);
  const aiCompare = { ...compare, provenance: 'preset' };
  const presetCsv = exporter.serializeCompareCsv(aiCompare, docs);
  assert.ok(presetCsv.includes('预制演示标识'));
  assert.equal(exporter.serializeCompareCsv(compare, docs).includes('预制演示标识'), false);
});

test('R4-5 图谱导出文字大纲：含层级、引用、来源版本索引与薄弱标记，且不伪造生成标识', () => {
  const { docs, chunks, checkedIds } = buildFixture();
  const model = buildKnowledgeGraph(docs, chunks, '已勾选资料');
  const layout = layoutKnowledgeGraph(model);
  const text = exporter.serializeGraphOutline(model, layout, {
    docs,
    chunks,
    checkedDocs: checkedIds,
    weakByNode: {
      'doc:doc-a': ['原句支撑未通过：良率 44.7% 缺少直接依据'],
    },
    now: 1700000000000,
  });
  assert.ok(text.includes('# 知识图谱 · 文字大纲'));
  assert.ok(text.includes('热压工艺良率记录'));
  assert.ok(text.includes('复核前提与辨析'));
  assert.ok(text.includes('前提与公式'));
  assert.ok(text.includes('[1]'));
  assert.ok(text.includes('引用与来源版本索引'));
  assert.ok(text.includes('rev-a-2') && text.includes('v2'));
  assert.ok(text.includes('原句支撑未通过'));
  assert.ok(text.includes('段外') || text.includes('薄弱'));
  assert.equal(text.includes('AI 生成标识'), false, '本地图谱导出不得添加 AI 标识');
  assert.equal(text.includes('预制演示标识'), false);
  // 反例：未勾选/空图谱不编造来源版本
  const emptyModel = buildKnowledgeGraph([], [], '已勾选资料');
  const emptyLayout = layoutKnowledgeGraph(emptyModel);
  const emptyText = exporter.serializeGraphOutline(emptyModel, emptyLayout, { docs: [], chunks: [], now: 1 });
  assert.ok(emptyText.includes('暂无可导出节点') || emptyText.includes('暂无已勾选资料'));
  assert.equal(emptyText.includes('rev-'), false);
});

test('R4-5 笔记导出 Markdown：含生成成分才加 AI 标识，保留中文数字单位与来源版本', () => {
  const doc = makeDoc('doc-a', '热压工艺良率记录', 'rev-a-2', 2);
  const chunk = makeChunk(
    'chunk-a-1',
    'doc-a',
    0,
    '前提与公式',
    '良率 44.7%，压差 96.4 kPa，温度保持 180 °C。',
  );
  const sourceRef = {
    notebookId: 'nb-1',
    sourceId: doc.id,
    docTitle: doc.title,
    docType: 'md',
    revisionId: doc.revisionId,
    revisionNo: doc.revisionNo,
    chunkId: chunk.id,
    heading: chunk.heading,
    quote: '良率 44.7%，压差 96.4 kPa',
    capturedAt: 1700000000000,
  };
  const baseNote = {
    id: 'note-1',
    title: '热压复盘',
    body: '手写结论：良率 44.7%，压差 96.4 kPa，温度 180 °C。',
    createdAt: 1700000000000,
    updatedAt: 1700000000001,
    entries: [
      {
        id: 'entry-1',
        kind: 'citation',
        text: '良率 44.7%，压差 96.4 kPa',
        createdAt: 1700000000000,
        origin: 'selection',
        provenance: 'excerpt',
        sourceRefs: [sourceRef],
      },
      {
        id: 'entry-2',
        kind: 'handwritten',
        text: '手写补充：复核 0.8 MPa。',
        createdAt: 1700000000002,
        origin: 'manual',
        provenance: 'handwritten',
      },
    ],
  };
  const plainMd = exporter.serializeNote(baseNote);
  assert.ok(plainMd.includes('良率 44.7%，压差 96.4 kPa'));
  assert.ok(plainMd.includes('180 °C'));
  assert.ok(plainMd.includes('rev-a-2') && plainMd.includes('v2'));
  assert.ok(plainMd.includes('来源版本索引') || plainMd.includes('来源：'));
  assert.equal(plainMd.includes('AI 生成标识'), false, '无生成成分不得添加 AI 标识');

  const localGenerated = {
    ...baseNote,
    entries: [
      ...baseNote.entries,
      {
        id: 'entry-3',
        kind: 'generated',
        text: '本地模板整理的要点：良率 44.7%。',
        createdAt: 1700000000003,
        origin: 'manual',
        provenance: 'local_compose',
        generation: {
          identity: 'local_compose',
          label: '本地模板生成（非 AI 生成）',
          identified: true,
        },
      },
    ],
  };
  const localMd = exporter.serializeNote(localGenerated);
  assert.ok(localMd.includes('本地模板生成（非 AI 生成）'));
  assert.equal(localMd.includes('AI 生成标识'), false, '本地模板生成不是 AI 生成，不加 AI 标识');

  const liveAiGenerated = {
    ...baseNote,
    entries: [
      ...baseNote.entries,
      {
        id: 'entry-4',
        kind: 'generated',
        text: 'AI 生成的解释：良率 44.7%。',
        createdAt: 1700000000004,
        origin: 'answer',
        provenance: 'live_ai',
        generation: {
          identity: 'live_ai',
          label: 'AI 生成（在线模型）',
          identified: true,
          model: 'test-model',
        },
      },
    ],
  };
  const aiMd = exporter.serializeNote(liveAiGenerated);
  assert.ok(aiMd.includes('AI 生成标识'), '含 AI 生成成分时必须加 AI 标识');
  assert.ok(aiMd.includes('test-model'));
});

test('R4-5 未实现格式直说：明确列出不支持格式且不改后缀伪装', () => {
  assert.equal(typeof exporter.getUnsupportedExportNotice, 'function');
  const notice = exporter.getUnsupportedExportNotice('outline');
  assert.match(notice, /不支持/);
  assert.match(notice, /PDF/);
  assert.match(notice, /DOCX/);
  assert.match(notice, /PPTX/);
  assert.match(notice, /改后缀|伪装/);
  assert.ok(exporter.EXPORT_FORMATS.includes('Markdown'));
  assert.ok(exporter.EXPORT_FORMATS.includes('CSV'));
  assert.ok(exporter.EXPORT_FORMATS.includes('XLSX'));
  assert.ok(exporter.EXPORT_FORMATS.includes('PNG'));
});
