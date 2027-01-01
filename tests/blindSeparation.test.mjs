// R2-6：演示资料与盲测材料分离验证。仅读取本工程文件与系统临时测试区，不联网、不读取外部材料。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fss from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { getDemoSeeds, buildDemoCsv, buildReviewSample } from '../src/lib/demo.ts';
import { parseCsv } from '../src/lib/calc.ts';
import { tokenize, Bm25Index } from '../src/worker/indexer.ts';
import {
  BLIND_FIXTURE_MARKER,
  PROJECT_ROOT,
  TEMP_ROOT,
  assertTempOnly,
  cleanupBlindFixtures,
  createBlindFixtureDir,
  generateBlindFixtures,
} from './helpers/blind-fixtures.mjs';

const DEMO_TITLES = ['筛查规则复盘笔记', '错题复盘三步法', '抽检记录_100条', '复盘记录样张'];

const STRONG_LEAK_TOKENS = [
  BLIND_FIXTURE_MARKER,
  'blind-fixtures',
  'blind-qa',
  'generateBlindFixtures',
  '盲测材料',
  'A-30页文字报告',
  'A-带单位表格',
  'A-勘误',
  'B-多页演示稿',
  'B-带时间转写',
  'B-漏字页',
  'C-算法.md',
  'C-易混定义.md',
  'C-边界反例.md',
  '随机核验编号',
  'Unique verification number',
  'calibr tion',
  '98.4 kPa',
  '12.84 g',
];

async function listFiles(dir) {
  if (!fss.existsSync(dir)) return [];
  const out = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(full)));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

async function readPdf(buffer) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), verbosity: 0 }).promise;
  const pages = [];
  for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
    const page = await doc.getPage(pageNo);
    const content = await page.getTextContent();
    const text = content.items
      .map((item) => (typeof item.str === 'string' ? item.str : ''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    pages.push({ pageNo, text });
  }
  const numPages = doc.numPages;
  await doc.destroy();
  return { numPages, pages };
}

test('R2-6 四份演示资料保留原有原创内容，新增关联样张数据与原始表格一致', () => {
  const seeds = getDemoSeeds();
  assert.equal(seeds.length, 4);
  assert.deepEqual(
    seeds.map((s) => s.key),
    ['demo-note', 'demo-rework', 'demo-grid', 'demo-review'],
  );
  assert.deepEqual(
    seeds.map((s) => s.title),
    DEMO_TITLES,
  );
  assert.deepEqual(
    seeds.map((s) => s.type),
    ['md', 'txt', 'csv', 'md'],
  );

  const [note, rework, grid, review] = seeds;
  // 原有三份的关键语义与原创内容原样保留
  for (const phrase of ['命中率', '召回率', '误报', '漏提醒', '条件未定义', '假设推演', '复原']) {
    assert.ok(note.text.includes(phrase), `原有笔记缺少语义：${phrase}`);
  }
  for (const phrase of ['还原现场', '对照依据', '换一道题']) {
    assert.ok(rework.text.includes(phrase), `原有错题复盘缺少语义：${phrase}`);
  }
  assert.equal(grid.text, buildDemoCsv());
  const table = parseCsv(grid.text);
  assert.equal(table.rows.length, 100);

  // 第四份与原有三份相互关联
  for (const title of ['筛查规则复盘笔记', '错题复盘三步法', '抽检记录_100条']) {
    assert.ok(review.text.includes(`《${title}》`), `样张未关联《${title}》`);
  }
  assert.equal(review.text, buildReviewSample());
  assert.ok(note.text.includes('复查') || note.text.includes('复盘'));

  // 样张数字从原始表格独立重算，不照抄固定常量
  const records = table.rows.map((row) => ({
    id: row[0],
    batch: row[1],
    score: Number(row[2]),
    problem: row[3] === '是',
    alert: row[4] === '是',
  }));
  const totalProblems = records.filter((r) => r.problem).length;
  const baseAlerts = records.filter((r) => r.alert).length;
  const baseHits = records.filter((r) => r.alert && r.problem).length;
  const baseFalse = records.filter((r) => r.alert && !r.problem).length;
  const baseMissed = records.filter((r) => !r.alert && r.problem).length;
  const nextAlerts = records.filter((r) => r.score >= 4).length;
  const nextHits = records.filter((r) => r.score >= 4 && r.problem).length;
  const nextFalse = records.filter((r) => r.score >= 4 && !r.problem).length;
  const nextMissed = records.filter((r) => r.score < 4 && r.problem).length;
  assert.deepEqual([baseAlerts, baseHits, baseFalse, baseMissed, totalProblems], [38, 17, 21, 7, 24]);
  assert.deepEqual([nextAlerts, nextHits, nextFalse, nextMissed], [18, 13, 5, 11]);

  assert.ok(
    review.text.includes(
      `提醒 ${baseAlerts} 条，命中 ${baseHits} 条，误报 ${baseFalse} 条，漏提醒 ${baseMissed} 条`,
    ),
  );
  assert.ok(review.text.includes(`命中率为 ${baseHits}/${baseAlerts}，召回率为 ${baseHits}/${totalProblems}`));
  assert.ok(
    review.text.includes(
      `提醒 ${nextAlerts} 条，命中 ${nextHits} 条，误报 ${nextFalse} 条，漏提醒 ${nextMissed} 条`,
    ),
  );
  assert.ok(review.text.includes(`命中率为 ${nextHits}/${nextAlerts}，召回率为 ${nextHits}/${totalProblems}`));
  assert.ok(review.text.includes('条件未定义'));

  // 样例引用真实记录：命中、误报（风险分留“待核”供勘误更正）、漏提醒
  const hitRow = records.find((r) => r.alert && r.problem);
  const falseRow = records.find((r) => r.alert && !r.problem);
  const missedRow = records.find((r) => !r.alert && r.problem);
  assert.equal(hitRow.id, '3');
  assert.equal(falseRow.id, '6');
  assert.equal(missedRow.id, '7');
  assert.ok(
    review.text.includes(
      `编号 ${hitRow.id}（${hitRow.batch}批，风险分 ${hitRow.score}，真实问题 是，规则提醒 是）`,
    ),
  );
  assert.ok(
    review.text.includes(
      `编号 ${falseRow.id}（${falseRow.batch}批，风险分 待核，真实问题 否，规则提醒 是）`,
    ),
  );
  assert.ok(
    review.text.includes(
      `编号 ${missedRow.id}（${missedRow.batch}批，风险分 ${missedRow.score}，真实问题 是，规则提醒 否）`,
    ),
  );

  // 不改变旧冒烟检索语义：第四份不得包含旧检索词“还原现场”
  assert.ok(!review.text.includes('还原现场'));

  // 四份干净示例不得掺入盲测标记、问题或答案
  for (const seed of seeds) {
    assert.ok(!seed.text.includes(BLIND_FIXTURE_MARKER), `${seed.title} 含盲测标记`);
    for (const token of ['盲测材料', '随机核验编号', 'blind-qa', '盲测问答', 'calibr tion', '98.4 kPa']) {
      assert.ok(!seed.text.includes(token), `${seed.title} 不应包含盲测内容：${token}`);
    }
  }
});

test('R2-6 勘误文件独立放在 samples 目录供手动导入，未自动种入演示资料', async () => {
  const errataPath = path.join(PROJECT_ROOT, 'samples', '勘误_复盘记录样张.md');
  const content = await fs.readFile(errataPath, 'utf8');
  assert.ok(content.startsWith('# 勘误：复盘记录样张'));
  for (const title of DEMO_TITLES) {
    assert.ok(content.includes(`《${title}》`), `勘误未覆盖关联资料《${title}》`);
  }
  assert.ok(content.includes('编号 6') && content.includes('风险分“待核”'));
  assert.ok(content.includes('应为 **3**'));
  assert.ok(content.includes('提醒 38 条、命中 17 条、误报 21 条、漏提醒 7 条'));
  assert.ok(content.includes('命中率为 17/38，召回率为 17/24'));
  assert.ok(content.includes('提醒 18 条、命中 13 条、误报 5 条、漏提醒 11 条'));
  assert.ok(content.includes('命中率为 13/18，召回率为 13/24'));
  assert.ok(content.includes('手动导入') && content.includes('不覆盖原资料'));

  const seeds = getDemoSeeds();
  assert.ok(!seeds.some((seed) => seed.title.includes('勘误') || seed.key.includes('errata')));
  assert.ok(!seeds.some((seed) => seed.text === content));
  assert.ok(!content.includes(BLIND_FIXTURE_MARKER));
  assert.ok(!content.includes('盲测材料'));
});

test('R2-6 盲测生成器只允许系统临时测试区，工程目录写入与清理均被拒绝', async () => {
  assert.equal(TEMP_ROOT, path.resolve(os.tmpdir()));
  assert.throws(() => assertTempOnly(PROJECT_ROOT), /临时测试区/);
  assert.throws(() => assertTempOnly(path.join(PROJECT_ROOT, 'tests')), /临时测试区/);
  assert.throws(() => assertTempOnly(path.join(PROJECT_ROOT, 'blind-out')), /临时测试区/);
  assert.throws(() => assertTempOnly(TEMP_ROOT), /临时测试区/);
  const driveRoot = path.parse(TEMP_ROOT).root;
  assert.throws(() => assertTempOnly(path.join(driveRoot, 'xunye-outside-temp')), /临时测试区/);

  const rejectedDir = path.join(PROJECT_ROOT, 'should-not-write-blind');
  await assert.rejects(() => generateBlindFixtures({ outDir: rejectedDir }), /临时测试区/);
  assert.equal(fss.existsSync(rejectedDir), false, '被拒绝的工程目录不应被创建');

  const tempDir = await createBlindFixtureDir('xunye-blind-unit-');
  try {
    assert.ok(tempDir.startsWith(TEMP_ROOT + path.sep), '临时目录应位于系统临时区');
    const rel = path.relative(PROJECT_ROOT, tempDir);
    assert.ok(rel.startsWith('..') || path.isAbsolute(rel), '临时目录不得位于工程内');
    await assert.rejects(() => cleanupBlindFixtures(PROJECT_ROOT), /临时测试区/);
    assert.ok(fss.existsSync(path.join(PROJECT_ROOT, 'package.json')), '拒绝清理时不得误删工程文件');
  } finally {
    await cleanupBlindFixtures(tempDir);
  }
  assert.equal(fss.existsSync(tempDir), false, '临时目录应被完整清理');
});

test('R2-6 盲测 A 组：30 页文字 PDF、带单位表格、勘误与随机独有数字', async () => {
  const fx = await generateBlindFixtures();
  try {
    assert.ok(fx.root.startsWith(TEMP_ROOT + path.sep), '产物根目录应位于系统临时区');
    const rel = path.relative(PROJECT_ROOT, fx.root);
    assert.ok(rel.startsWith('..') || path.isAbsolute(rel), '产物根目录不得位于工程内');
    assert.match(fx.uniqueNumber, /^\d{7}$/);

    const pdf = await readPdf(await fs.readFile(fx.A.pdf.path));
    assert.equal(pdf.numPages, 30);
    pdf.pages.forEach((page, index) => {
      assert.ok(page.text.includes(`Page ${index + 1} of 30`), `A 报告第 ${index + 1} 页文字缺失`);
    });
    assert.ok(pdf.pages[11].text.includes('96.4 kPa'));
    assert.ok(pdf.pages[11].text.includes('22.5 C'));
    assert.ok(
      pdf.pages[16].text.includes(`Unique verification number: ${fx.uniqueNumber}`),
      '随机独有数字应位于 A 报告第 17 页',
    );
    const perPageHits = pdf.pages.map((page) => page.text.split(fx.uniqueNumber).length - 1);
    assert.equal(perPageHits[16], 1);
    assert.equal(
      perPageHits.reduce((sum, n) => sum + n, 0),
      1,
      '随机独有数字在 A 报告中只应出现一处',
    );

    const table = parseCsv(await fs.readFile(fx.A.unitsTable.path, 'utf8'));
    assert.deepEqual(table.headers, ['样本编号', '采样温度(℃)', '压力(kPa)', '称量(g)', '时长(min)', '复核结论']);
    assert.equal(table.rows.length, 5);
    const rowA03 = table.rows.find((row) => row[0] === 'A-03');
    assert.ok(rowA03, '带单位表格缺少 A-03 行');
    assert.equal(rowA03[1], '23.2');
    assert.equal(rowA03[2], '99.6');
    assert.equal(rowA03[3], '12.48');
    assert.equal(rowA03[4], '45');
    for (const header of table.headers.slice(1, 5)) {
      assert.match(header, /^[^()]+\([^)]+\)$/, `表头应带单位：${header}`);
    }

    const errata = await fs.readFile(fx.A.errata.path, 'utf8');
    assert.ok(errata.includes('第 12 页') && errata.includes('96.4 kPa') && errata.includes('98.4 kPa'));
    assert.ok(errata.includes('A-03') && errata.includes('12.48 g') && errata.includes('12.84 g'));

    // 随机独有数字在全部材料文件（排除盲测问答文件）中只出现一次
    const materialFiles = fx.files.filter((file) => file.name !== 'blind-qa.json');
    let totalHits = 0;
    for (const file of materialFiles) {
      const raw = (await fs.readFile(file.path)).toString('latin1');
      totalHits += raw.split(fx.uniqueNumber).length - 1;
    }
    assert.equal(totalHits, 1, '随机独有数字在材料中应为唯一一处');
  } finally {
    await cleanupBlindFixtures(fx.root);
  }
});

test('R2-6 盲测 B 组：多页演示稿、带时间转写与漏字页 PDF', async () => {
  const fx = await generateBlindFixtures();
  try {
    const zip = await JSZip.loadAsync(await fs.readFile(fx.B.slides.path));
    const slideNames = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort((a, b) => Number(a.match(/slide(\d+)\.xml$/)[1]) - Number(b.match(/slide(\d+)\.xml$/)[1]));
    assert.equal(slideNames.length, 6);
    assert.equal(fx.B.slides.slideCount, 6);
    let slideText = '';
    for (const name of slideNames) {
      const xml = await zip.file(name).async('string');
      const texts = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((match) => match[1]);
      assert.ok(texts.length >= 2, `演示稿 ${name} 缺少标题或正文段`);
      slideText += `${texts.join('\n')}\n`;
    }
    assert.ok(slideText.includes('盲测材料 B：巡检演示稿'));
    assert.ok(slideText.includes('第 6 页：收尾与复核'));

    const transcript = await fs.readFile(fx.B.transcript.path, 'utf8');
    const stamps = transcript.match(/^\[\d{2}:\d{2}:\d{2}\]/gm) ?? [];
    assert.deepEqual(stamps, [
      '[00:00:00]',
      '[00:01:20]',
      '[00:02:45]',
      '[00:04:10]',
      '[00:05:30]',
      '[00:06:15]',
    ]);
    assert.ok(transcript.includes('讲者甲') && transcript.includes('讲者乙'));

    const missing = await readPdf(await fs.readFile(fx.B.missingGlyphPdf.path));
    assert.equal(missing.numPages, 3);
    assert.ok(missing.pages[0].text.includes('Page 1 of 3'));
    assert.ok(missing.pages[1].text.includes('calibr tion'), '漏字页应保留缺字原样 calibr tion');
    assert.ok(missing.pages[1].text.includes('press re'), '漏字页应保留缺字原样 press re');
    assert.ok(!missing.pages[1].text.includes('calibration'));
    assert.ok(missing.pages[2].text.includes('Page 3 of 3'));

    // 整个 B 组不得凭空补全漏字后的完整英文词
    for (const file of fx.files.filter((item) => item.group === 'B')) {
      const raw = (await fs.readFile(file.path)).toString('latin1');
      assert.ok(!raw.includes('calibration'), `${file.name} 不应补全 calibration`);
      assert.ok(!/\bpressure\b/.test(raw), `${file.name} 不应补全 pressure`);
    }
  } finally {
    await cleanupBlindFixtures(fx.root);
  }
});

test('R2-6 盲测 C 组：算法、易混定义与边界反例', async () => {
  const fx = await generateBlindFixtures();
  try {
    const algorithm = await fs.readFile(fx.C.algorithm.path, 'utf8');
    for (const phrase of [
      '输入',
      '输出',
      '算法步骤',
      '时间复杂度：O(n)',
      '空间复杂度：O(w)',
      '条件未定义',
      '去重命中数 / 有效记录数',
      '窗口',
    ]) {
      assert.ok(algorithm.includes(phrase), `C 算法缺少内容：${phrase}`);
    }
    for (let step = 1; step <= 5; step++) {
      assert.match(algorithm, new RegExp(`^${step}\\. `, 'm'), `C 算法缺少第 ${step} 步`);
    }

    const confusable = await fs.readFile(fx.C.confusableDefinitions.path, 'utf8');
    for (const phrase of [
      '去重命中数 ≠ 原始命中数',
      '覆盖率 ≠ 命中率',
      '漏提醒 ≠ 未提醒',
      '窗口越界 ≠ 观测越界',
      '边界等号',
    ]) {
      assert.ok(confusable.includes(phrase), `C 易混定义缺少内容：${phrase}`);
    }
    assert.ok(confusable.includes('窗口有效记录数') && confusable.includes('提醒总数'));

    const boundary = await fs.readFile(fx.C.boundaryCounterexamples.path, 'utf8');
    for (const phrase of [
      '空输入',
      '空窗口',
      '单条记录',
      '重复时间戳',
      '阈值等于边界',
      '最大窗口',
      '分母为 0 的对照',
      '条件未定义',
    ]) {
      assert.ok(boundary.includes(phrase), `C 边界反例缺少内容：${phrase}`);
    }
  } finally {
    await cleanupBlindFixtures(fx.root);
  }
});

test('R2-6 盲测损坏/扫描样本、问答文件与随机数仅保存在临时测试区', async () => {
  const fx1 = await generateBlindFixtures();
  let fx2 = null;
  try {
    assert.equal(fx1.files.length, 12);
    assert.equal(new Set(fx1.files.map((file) => file.name)).size, 12);
    for (const file of fx1.files) {
      assert.ok(file.path.startsWith(fx1.root + path.sep), `产物越出临时根目录：${file.path}`);
      assert.ok(fss.existsSync(file.path), `产物未落盘：${file.name}`);
      assert.ok(!file.path.startsWith(PROJECT_ROOT + path.sep), `产物落入工程目录：${file.path}`);
    }

    const corruptBytes = await fs.readFile(fx1.samples.corruptPdf.path);
    assert.ok(corruptBytes.toString('latin1').startsWith('%PDF-1.4'));
    await assert.rejects(
      async () => {
        await readPdf(corruptBytes);
      },
      (err) => Boolean(err && err.message),
      '损坏 PDF 应被解析器拒绝',
    );

    const scanned = await readPdf(await fs.readFile(fx1.samples.scannedPdf.path));
    assert.equal(scanned.numPages, 1);
    assert.equal(scanned.pages[0].text, '', '扫描样本应无任何可提取文字层');
    assert.equal(fx1.samples.scannedPdf.hasTextLayer, false);
    assert.equal(fx1.samples.corruptPdf.corrupt, true);

    const qa = JSON.parse(await fs.readFile(fx1.qa.path, 'utf8'));
    assert.equal(qa.marker, BLIND_FIXTURE_MARKER);
    assert.equal(qa.nonce, fx1.nonce);
    assert.equal(qa.uniqueNumber, fx1.uniqueNumber);
    assert.equal(qa.items.length, 7);
    assert.deepEqual(
      qa.items.map((item) => item.id),
      ['A-1', 'A-2', 'A-3', 'B-1', 'B-2', 'C-1', 'C-2'],
    );
    assert.deepEqual([...new Set(qa.items.map((item) => item.group))].sort(), ['A', 'B', 'C']);
    for (const item of qa.items) {
      assert.ok(item.question && item.answer && item.evidence.length > 0);
      assert.ok(
        item.evidence.every((name) => fx1.files.some((file) => file.name === name)),
        `问答证据文件不存在：${item.evidence.join('、')}`,
      );
    }
    const byId = Object.fromEntries(qa.items.map((item) => [item.id, item]));
    assert.equal(byId['A-1'].answer, '98.4 kPa');
    assert.equal(byId['A-2'].answer, '12.84 g');
    assert.equal(byId['A-3'].answer, fx1.uniqueNumber);
    assert.equal(byId['B-1'].answer, '6 页');
    assert.ok(byId['B-2'].answer.includes('calibration'));
    assert.equal(byId['C-1'].answer, '条件未定义');
    assert.ok(byId['C-2'].answer.includes('有效记录数') && byId['C-2'].answer.includes('提醒总数'));

    // 两次生成应得到不同随机数、不同随机前缀与不同临时目录
    fx2 = await generateBlindFixtures();
    assert.notEqual(fx2.uniqueNumber, fx1.uniqueNumber);
    assert.notEqual(fx2.nonce, fx1.nonce);
    assert.notEqual(fx2.root, fx1.root);
    assert.ok(fx2.root.startsWith(TEMP_ROOT + path.sep));
  } finally {
    await cleanupBlindFixtures(fx1.root);
    if (fx2) await cleanupBlindFixtures(fx2.root);
  }
  assert.equal(fss.existsSync(fx1.root), false);
  assert.equal(fss.existsSync(fx2.root), false);
});

test('R2-6 生产源码、构建产物与日常检索不含盲测问题、答案或生成器', async () => {
  const fx = await generateBlindFixtures();
  try {
    const qa = JSON.parse(await fs.readFile(fx.qa.path, 'utf8'));
    const prodEntries = [];
    const collectDir = async (dir) => {
      for (const file of await listFiles(dir)) {
        prodEntries.push({
          rel: path.relative(PROJECT_ROOT, file).replace(/\\/g, '/'),
          text: await fs.readFile(file, 'utf8'),
        });
      }
    };
    await collectDir(path.join(PROJECT_ROOT, 'src'));
    await collectDir(path.join(PROJECT_ROOT, 'server'));
    await collectDir(path.join(PROJECT_ROOT, 'samples'));
    for (const relFile of ['index.html', 'vite.config.ts', 'package.json']) {
      const full = path.join(PROJECT_ROOT, relFile);
      if (fss.existsSync(full)) {
        prodEntries.push({ rel: relFile, text: await fs.readFile(full, 'utf8') });
      }
    }

    const forbidden = [
      ...STRONG_LEAK_TOKENS,
      fx.uniqueNumber,
      ...qa.items.map((item) => item.question),
    ];
    const importPattern = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g;
    for (const entry of prodEntries) {
      for (const token of forbidden) {
        assert.ok(
          !entry.text.includes(token),
          `生产源码 ${entry.rel} 出现盲测泄漏内容：${token.slice(0, 40)}`,
        );
      }
      for (const match of entry.text.matchAll(importPattern)) {
        const spec = match[1];
        assert.ok(
          !/(^|\/)(tests|scripts)\//.test(spec),
          `生产源码 ${entry.rel} 不得引用测试或脚本目录：${spec}`,
        );
      }
    }

    // 构建产物（若已构建）不得带上盲测文件、标记、问题或答案
    const distDir = path.join(PROJECT_ROOT, 'dist');
    if (fss.existsSync(distDir)) {
      const distFiles = await listFiles(distDir);
      assert.ok(distFiles.some((file) => file.endsWith(path.join('assets', 'index.js')) || file.endsWith('index.js')) || distFiles.length > 0);
      const fixtureNames = new Set(fx.files.map((file) => file.name));
      const binaryExt = /\.(woff2?|ttf|otf|png|jpe?g|gif|webp|ico|wasm|pdf|pptx)$/i;
      for (const file of distFiles) {
        const rel = path.relative(PROJECT_ROOT, file).replace(/\\/g, '/');
        assert.ok(!fixtureNames.has(path.basename(file)), `构建产物出现盲测文件：${rel}`);
        if (binaryExt.test(file)) {
          const raw = (await fs.readFile(file)).toString('latin1');
          assert.ok(!raw.includes(BLIND_FIXTURE_MARKER), `构建产物二进制文件出现盲测标记：${rel}`);
          continue;
        }
        const text = await fs.readFile(file, 'utf8');
        for (const token of [...STRONG_LEAK_TOKENS, fx.uniqueNumber, ...qa.items.map((i) => i.question)]) {
          assert.ok(!text.includes(token), `构建产物 ${rel} 出现盲测泄漏内容：${token.slice(0, 40)}`);
        }
      }
    }

    // 日常检索：只用四份干净演示资料建 BM25 索引，盲测独有查询零命中，原检索语义不变
    const seeds = getDemoSeeds();
    const index = new Bm25Index();
    const docIds = [];
    for (const seed of seeds) {
      const docId = `seed:${seed.key}`;
      docIds.push(docId);
      const chunks = seed.text
        .split(/\n\s*\n/)
        .map((text, order) => ({
          id: `${docId}:c${order}`,
          docId,
          order,
          heading: seed.title,
          text: text.trim(),
          start: 0,
          end: text.trim().length,
        }))
        .filter((chunk) => chunk.text.length > 0);
      index.addDoc(docId, chunks);
    }
    assert.equal(docIds.length, 4);
    const seedTokens = new Set(seeds.flatMap((seed) => tokenize(seed.text)));
    assert.ok(!seedTokens.has(fx.uniqueNumber), '随机独有数字不得进入日常检索索引');
    assert.ok(!seedTokens.has('calibration') && !seedTokens.has('calibr'));
    for (const query of [fx.uniqueNumber, 'calibr', 'calibration', '盲测材料']) {
      assert.deepEqual(index.search(query, docIds), [], `盲测查询不应命中日常检索：${query}`);
    }
    const normalHits = index.search('还原现场', docIds);
    assert.ok(normalHits.length >= 1);
    assert.equal(normalHits[0].docId, 'seed:demo-rework');
    for (const seed of seeds) {
      assert.ok(!seed.text.includes(fx.uniqueNumber));
      for (const item of qa.items) {
        assert.ok(!seed.text.includes(item.question), `演示资料不应包含盲测问题：${item.question}`);
      }
    }
  } finally {
    await cleanupBlindFixtures(fx.root);
  }
});
