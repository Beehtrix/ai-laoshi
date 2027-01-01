// R2-6 仅测试用的隔离盲测材料生成器：只在系统临时目录产出，不进入生产包与日常检索
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

export const BLIND_FIXTURE_MARKER = 'XUNYE_BLIND_FIXTURE_ONLY_DO_NOT_SHIP';
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const TEMP_ROOT = path.resolve(os.tmpdir());

function isInside(parent, candidate) {
  const rel = path.relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function assertTempOnly(outDir) {
  const resolved = path.resolve(outDir);
  if (isInside(PROJECT_ROOT, resolved)) {
    throw new Error('盲测产物必须写入系统临时测试区，不能落在工程目录内');
  }
  if (!isInside(TEMP_ROOT, resolved) || resolved === TEMP_ROOT) {
    throw new Error('盲测产物必须写入系统临时测试区');
  }
  return resolved;
}

export async function createBlindFixtureDir(prefix = 'xunye-blind-fixtures-') {
  const dir = await fs.mkdtemp(path.join(TEMP_ROOT, prefix));
  return assertTempOnly(dir);
}

export async function cleanupBlindFixtures(root) {
  if (!root) return;
  const resolved = assertTempOnly(root);
  await fs.rm(resolved, { recursive: true, force: true });
}

function escapePdfText(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

// 生成多页纯文字 PDF（ASCII Helvetica，跨页结构供解析器逐页读取）
export function buildTextPdf(pages) {
  const pageObjects = pages.map((_, index) => 4 + index * 2);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pageObjects.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  pages.forEach((lines, index) => {
    const contentId = 5 + index * 2;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
    );
    const contentLines = ['BT', '/F1 12 Tf', '72 740 Td'];
    lines.forEach((line, lineIndex) => {
      if (lineIndex > 0) contentLines.push('0 -22 Td');
      contentLines.push(`(${escapePdfText(line)}) Tj`);
    });
    contentLines.push('ET');
    const stream = contentLines.join('\n');
    objects.push(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
  });
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let index = 1; index <= objects.length; index++) {
    pdf += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

// 生成无文字层的扫描样式 PDF（页码与矩形色块，无任何可提取文字）
export function buildScannedPdf() {
  const stream = 'q\n0.88 0.88 0.86 rg\n48 48 516 696 re f\nQ';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << >> >>',
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let index = 1; index <= objects.length; index++) {
    pdf += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

export function buildCorruptPdf() {
  return Buffer.from(
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 99 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [999 0 R] /Count 1\n',
    'latin1',
  );
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function buildPptx(slides) {
  const zip = new JSZip();
  slides.forEach((slide, index) => {
    const paragraphs = slide.paragraphs
      .map((text) => `<a:p><a:r><a:t>${escapeXml(text)}</a:t></a:r></a:p>`)
      .join('');
    const xml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
      `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
      `<p:cSld><p:spTree><p:sp><p:txBody>${paragraphs}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
    zip.file(`ppt/slides/slide${index + 1}.xml`, xml);
  });
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>` +
      slides
        .map(
          (_, index) =>
            `<Override PartName="/ppt/slides/slide${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
        )
        .join('') +
      `</Types>`,
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>` +
      `</Relationships>`,
  );
  zip.file(
    'ppt/presentation.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
      `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
      `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
      `<p:sldIdLst>${slides
        .map(
          (_, index) =>
            `<p:sldId id="${256 + index}" r:id="rId${index + 1}"/>`,
        )
        .join('')}</p:sldIdLst></p:presentation>`,
  );
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      slides
        .map(
          (_, index) =>
            `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${index + 1}.xml"/>`,
        )
        .join('') +
      `</Relationships>`,
  );
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

export async function generateBlindFixtures(options = {}) {
  const outDir = options.outDir ? assertTempOnly(options.outDir) : await createBlindFixtureDir();
  if (options.outDir) await fs.mkdir(outDir, { recursive: true });
  const root = path.resolve(outDir);
  assertTempOnly(root);
  const nonce = options.nonce ?? crypto.randomBytes(4).toString('hex');
  const uniqueNumber = String(options.uniqueNumber ?? crypto.randomInt(1000000, 10000000));
  const files = [];

  const writeOut = async (name, data, group, extra = {}) => {
    const target = path.join(root, name);
    if (!isInside(root, target)) throw new Error('盲测产物路径越出临时目录');
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    await fs.writeFile(target, buffer);
    const meta = { name, path: target, group, bytes: buffer.length, ...extra };
    files.push(meta);
    return meta;
  };

  // —— A：30 页文字 PDF + 带单位表格 + 勘误 ——
  const reportPages = [];
  for (let pageNo = 1; pageNo <= 30; pageNo++) {
    const lines = [
      'Blind Fixture A - 30 Page Text Report',
      `Page ${pageNo} of 30`,
      `Section A${Math.ceil(pageNo / 5)} routine synthetic record for page ${pageNo}.`,
    ];
    if (pageNo === 12) lines.push('Page 12 reading: pressure 96.4 kPa, temperature 22.5 C.');
    if (pageNo === 17) lines.push(`Unique verification number: ${uniqueNumber}`);
    if (pageNo === 30) lines.push('End of report A. All entries are synthetic fixtures.');
    reportPages.push(lines);
  }
  const aPdf = await writeOut('A-30页文字报告.pdf', buildTextPdf(reportPages), 'A', {
    kind: 'pdf',
    pageCount: 30,
    uniqueNumberPage: 17,
  });

  const unitsHeaders = ['样本编号', '采样温度(℃)', '压力(kPa)', '称量(g)', '时长(min)', '复核结论'];
  const unitsRows = [
    ['A-01', '21.5', '101.3', '12.40', '30', '通过'],
    ['A-02', '22.0', '100.8', '11.95', '30', '通过'],
    ['A-03', '23.2', '99.6', '12.48', '45', '待复核'],
    ['A-04', '20.8', '101.0', '12.10', '30', '通过'],
    ['A-05', '24.1', '98.9', '11.72', '60', '待复核'],
  ];
  const unitsCsvText = `${[unitsHeaders, ...unitsRows].map((row) => row.join(',')).join('\n')}\n`;
  const aTable = await writeOut('A-带单位表格.csv', unitsCsvText, 'A', {
    kind: 'csv',
    headers: unitsHeaders,
    rowCount: unitsRows.length,
  });

  const aErrataText = `# 盲测材料 A 勘误

适用材料：A 组 30 页文字报告与带单位表格。

1. 《A-30页文字报告.pdf》第 12 页压力读数“96.4 kPa”应为“98.4 kPa”。
2. 《A-带单位表格.csv》样本 A-03 的称量值“12.48 g”应为“12.84 g”，单位列与其它行保持不变。
3. 除以上两项外，其余页码、数值与单位不变。
`;
  const aErrata = await writeOut('A-勘误.md', aErrataText, 'A', {
    kind: 'md',
    reportPage: 12,
    tableRow: 'A-03',
    from: ['96.4 kPa', '12.48 g'],
    to: ['98.4 kPa', '12.84 g'],
  });

  // —— B：多页演示稿 + 带时间转写 + 漏字页 PDF ——
  const slideDefs = [
    { title: '盲测材料 B：巡检演示稿', body: '本组材料包含多页演示稿、带时间转写与漏字页 PDF，全部为原创合成内容。' },
    { title: '第 2 页：时间轴约定', body: '转写用 [时:分:秒] 标注发言起点，不把时间戳当作结论。' },
    { title: '第 3 页：巡检步骤', body: '先核对页码，再核对批次，最后记录复核结论。' },
    { title: '第 4 页：单位与记录', body: '压力用 kPa，时长用 min，称量用 g；单位写在表头。' },
    { title: '第 5 页：漏字页说明', body: '漏字页缺少字母时保持原样，不能凭常识补全。' },
    { title: '第 6 页：收尾与复核', body: '复核完成后只更新允许修订的字段，原始记录保持不变。' },
  ];
  const slidesBuffer = await buildPptx(
    slideDefs.map((slide) => ({ paragraphs: [slide.title, slide.body] })),
  );
  const bSlides = await writeOut('B-多页演示稿.pptx', slidesBuffer, 'B', {
    kind: 'pptx',
    slideCount: slideDefs.length,
    slideTitles: slideDefs.map((slide) => slide.title),
  });

  const transcriptText = `盲测材料 B：巡检演示带时间转写

[00:00:00] 讲者甲：开场，今天逐页复核第 1 页到第 6 页演示稿。
[00:01:20] 讲者乙：先看第 2 页的时间轴约定，时间戳只标发言起点。
[00:02:45] 讲者甲：第 3 页记录巡检步骤，先核对页码再核对批次。
[00:04:10] 讲者乙：第 4 页核对单位，压力按 kPa、时长按 min、称量按 g。
[00:05:30] 讲者甲：第 5 页的漏字页不能靠猜补字。
[00:06:15] 讲者乙：收尾，所有演示内容均为原创合成。
`;
  const bTranscript = await writeOut('B-带时间转写.txt', transcriptText, 'B', {
    kind: 'txt',
    timedLineCount: 6,
  });

  const missingPages = [
    ['Blind fixture B - missing-glyph PDF sample', 'Page 1 of 3: all letters present in this line.'],
    [
      'Page 2 of 3: the calibr tion step is missing one letter.',
      'Page 2 of 3: the press re reading is left incomplete.',
      'Page 2 of 3: do not guess missing glyphs.',
    ],
    ['Page 3 of 3: complete lines resume here.', 'End of missing-glyph PDF.'],
  ];
  const bMissingPdf = await writeOut('B-漏字页.pdf', buildTextPdf(missingPages), 'B', {
    kind: 'pdf',
    pageCount: 3,
    missingPageNo: 2,
    brokenWords: ['calibr tion', 'press re'],
    completeWords: ['calibration', 'pressure'],
  });

  // —— C：算法、易混定义和边界反例 ——
  const cAlgorithmText = `# 盲测材料 C：窗口去重覆盖率算法

## 输入与输出

- 输入：按时间升序排列的观测记录数组，每条记录含观测编号、时间戳、是否命中。
- 输入：窗口长度 w（正整数）。
- 输出：每个窗口的去重命中数、有效记录数、覆盖率；当窗口有效记录数为 0 时输出“条件未定义”。

## 算法步骤

1. 初始化左指针 left = 0 与空集合 seen。
2. 依次向右扩展 right，把当前记录编号加入 seen，并累加有效记录数。
3. 当窗口跨度超过 w 时，从 seen 中移除 left 对应编号并右移 left。
4. 在每个完整窗口上统计 seen 中命中的去重编号数量。
5. 若有效记录数为 0，覆盖率记为“条件未定义”；否则输出 去重命中数 / 有效记录数。

## 复杂度

- 时间复杂度：O(n)，每条记录最多进入和离开窗口各一次。
- 空间复杂度：O(w)，只保存当前窗口内的记录编号集合。

## 输出约定

- 覆盖率必须写成“去重命中数 / 有效记录数”，分母不能换成提醒总数。
- 窗口内重复的同一观测编号只计一次。
`;
  const cAlgorithm = await writeOut('C-算法.md', cAlgorithmText, 'C', {
    kind: 'md',
    topic: 'window-dedup-coverage',
  });

  const cConfusableText = `# 盲测材料 C：易混定义

- 去重命中数 ≠ 原始命中数：同一观测编号在窗口内重复出现时只计一次；原始命中数按记录条数累加。
- 覆盖率 ≠ 命中率：覆盖率的分母是窗口有效记录数；命中率的分母是提醒总数，两者不能互换。
- 漏提醒 ≠ 未提醒：漏提醒指复核有问题而规则没有提醒；未提醒还包含本来就没有问题的记录。
- 窗口越界 ≠ 观测越界：窗口由时间跨度 w 决定，观测越界指记录超出允许的时间范围。
- 边界等号：阈值等于边界值时按“达到即命中”计入，不等于越界。
`;
  const cConfusable = await writeOut('C-易混定义.md', cConfusableText, 'C', {
    kind: 'md',
    topic: 'confusable-definitions',
  });

  const cBoundaryText = `# 盲测材料 C：边界反例

- 空输入：记录数组为空时，任何窗口覆盖率都输出“条件未定义”，不能写成 0%。
- 空窗口：有效记录数为 0 时，分母为 0，必须输出“条件未定义”。
- 单条记录：窗口只有 1 条观测且命中时，覆盖率为 1/1；不命中时为 0/1。
- 重复时间戳：同一时间戳出现两条不同编号时都计入有效记录数，但同一编号重复只计一次。
- 阈值等于边界：风险分恰好等于门槛时按达到处理，不能把等号推到窗口外。
- 最大窗口：窗口长度 w 大于记录总数时，窗口仍然只统计实际存在的记录，不补零、不补记录。
- 分母为 0 的对照：召回率在真实问题总数为 0 时同样输出“条件未定义”。
`;
  const cBoundary = await writeOut('C-边界反例.md', cBoundaryText, 'C', {
    kind: 'md',
    topic: 'boundary-counterexamples',
  });

  // —— 损坏与扫描样本 ——
  const corruptPdf = await writeOut('损坏样本.pdf', buildCorruptPdf(), 'samples', {
    kind: 'pdf',
    corrupt: true,
  });
  const scannedPdf = await writeOut('扫描样本.pdf', buildScannedPdf(), 'samples', {
    kind: 'pdf',
    scanned: true,
    pageCount: 1,
    hasTextLayer: false,
  });

  // —— 盲测问答与答案（只保存在临时测试区，绝不进入生产包或演示检索） ——
  const qaItems = [
    {
      id: 'A-1',
      group: 'A',
      question: 'A 组 30 页文字报告第 12 页的压力读数经勘误后应为多少 kPa？',
      answer: '98.4 kPa',
      evidence: ['A-30页文字报告.pdf', 'A-勘误.md'],
    },
    {
      id: 'A-2',
      group: 'A',
      question: 'A 组带单位表格里样本文 A-03 的称量值经勘误后应为多少 g？',
      answer: '12.84 g',
      evidence: ['A-带单位表格.csv', 'A-勘误.md'],
    },
    {
      id: 'A-3',
      group: 'A',
      question: 'A 组 30 页文字报告原文第 17 页的随机核验编号是多少？',
      answer: uniqueNumber,
      evidence: ['A-30页文字报告.pdf'],
    },
    {
      id: 'B-1',
      group: 'B',
      question: 'B 组多页演示稿一共有多少页？',
      answer: '6 页',
      evidence: ['B-多页演示稿.pptx'],
    },
    {
      id: 'B-2',
      group: 'B',
      question: 'B 组漏字页 PDF 第 2 页里缺少字母的词原本是哪个英文词？',
      answer: 'calibration（原文漏字为 calibr tion）',
      evidence: ['B-漏字页.pdf'],
    },
    {
      id: 'C-1',
      group: 'C',
      question: 'C 组边界反例中，窗口有效记录数为 0 时覆盖率应输出什么？',
      answer: '条件未定义',
      evidence: ['C-边界反例.md', 'C-算法.md'],
    },
    {
      id: 'C-2',
      group: 'C',
      question: 'C 组易混定义里，覆盖率和命中率的分母分别是什么？',
      answer: '覆盖率分母是窗口有效记录数，命中率分母是提醒总数，两者不能互换。',
      evidence: ['C-易混定义.md'],
    },
  ];
  const qaPayload = {
    marker: BLIND_FIXTURE_MARKER,
    nonce,
    uniqueNumber,
    items: qaItems,
  };
  const qaFile = await writeOut(
    'blind-qa.json',
    `${JSON.stringify(qaPayload, null, 2)}\n`,
    'qa',
    { kind: 'json', count: qaItems.length },
  );

  return {
    marker: BLIND_FIXTURE_MARKER,
    root,
    nonce,
    uniqueNumber,
    generatedAt: Date.now(),
    A: {
      pdf: aPdf,
      unitsTable: aTable,
      errata: aErrata,
      pages: 30,
    },
    B: {
      slides: bSlides,
      transcript: bTranscript,
      missingGlyphPdf: bMissingPdf,
    },
    C: {
      algorithm: cAlgorithm,
      confusableDefinitions: cConfusable,
      boundaryCounterexamples: cBoundary,
    },
    samples: {
      corruptPdf,
      scannedPdf,
    },
    qa: {
      ...qaFile,
      items: qaItems,
    },
    files,
  };
}
