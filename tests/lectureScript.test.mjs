// R6-1 双人稿校对：改前复现 + 正反例测试（纯本地规则、临时夹具，不联网）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as generators from '../src/lib/generators.ts';
import * as exporter from '../src/lib/export.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let modPromise;
function lib() {
  modPromise ??= import('../src/lib/lectureScript.ts');
  return modPromise;
}

function makeDocWithChunks(id, title, revisionId, revisionNo, chunkDefs) {
  const chunks = [];
  let offset = 0;
  const blocks = [];
  for (let i = 0; i < chunkDefs.length; i++) {
    const def = chunkDefs[i];
    const start = offset;
    const end = start + def.text.length;
    chunks.push({
      id: `${id}-chunk-${i + 1}`,
      docId: id,
      order: i,
      heading: def.heading,
      text: def.text,
      start,
      end,
      terms: def.terms ?? [],
    });
    blocks.push({ type: 'p', text: def.text, start, end });
    offset = end;
  }
  const readerText = chunkDefs.map((c) => c.text).join('');
  return {
    doc: {
      id,
      title,
      type: 'md',
      size: readerText.length,
      addedAt: 1000,
      source: 'user',
      readerText,
      blocks,
      chunkCount: chunks.length,
      charCount: readerText.length,
      revisionId,
      revisionNo,
    },
    chunks,
  };
}

function makeFixture() {
  const a = makeDocWithChunks('doc-a', '热压工艺记录', 'rev-a-2', 2, [
    {
      heading: '前提与公式',
      text: [
        '前提要固定：热压温度保持在 180 °C，压力保持 0.6 MPa，只改变保压时间。',
        '热压良率公式：良率 = 良品数 ÷ 投入总数 × 100%。',
        '判定口径：只要分母为 0，这个比例就写成“条件未定义”，不能硬写成 0%。',
        '当前批次良品数 447 件，投入总数 1000 件，测得良率 44.7%，偏差 −3.5 个百分点。',
        '现有记录尚缺少环境湿度与模具磨损量，待补充。',
      ].join(''),
      terms: ['良率', '保压时间', '投入总数'],
    },
    {
      heading: '复核备注',
      text: '复核口径：α系数按 0.25 修正，β系数与召回率的单位口径分别保留。',
      terms: ['α系数', 'β系数', '召回率'],
    },
  ]);
  const b = makeDocWithChunks('doc-b', '工艺复核口径', 'rev-b-1', 1, [
    {
      heading: '复核前提与辨析',
      text: '复核前提：压力上限不得超过 0.8 MPa，温度不得高于 200 °C，而且必须逐批复核。公式辨析：计算良品率而不是良率时，分母必须换成全部检查件数，不能直接套用良率的分母。',
      terms: ['良品率', '压力上限'],
    },
    {
      heading: '复核缺口',
      text: '复核缺口：尚无夜间班次的原始称重记录，结论待确认。',
      terms: ['夜间班次'],
    },
  ]);
  const docs = [a.doc, b.doc];
  const chunks = [...a.chunks, ...b.chunks];
  return { docs, chunks, checkedIds: docs.map((d) => d.id) };
}

test('R6-1 改前复现：旧双人稿只有原文一问一答，缺少四段式、设置、读法校对与逐句版本绑定', () => {
  const { docs, chunks, checkedIds } = makeFixture();
  const lecture = generators.buildLecture(docs, chunks, checkedIds, 'local_compose', 1700000000000);
  assert.ok(lecture, '旧实现应能生成讲稿');
  const kinds = new Set(lecture.lines.map((line) => line.segmentKind));
  assert.deepEqual(
    [...kinds].sort(),
    ['brief', 'deep', 'discuss', 'rebut'],
    '应能区分简听、深讲、讨论、反驳四类段落',
  );
  assert.ok(lecture.settings, '应保存语速、重点与目标时长设置');
  assert.ok(
    lecture.estimatedDurationSec >= 180 && lecture.estimatedDurationSec <= 300,
    '应标注 3–5 分钟预计时长',
  );
  assert.ok(
    lecture.lines.every((line) => typeof line.readText === 'string' && line.readText.length > 0),
    '每句应有可校对读法',
  );
  assert.ok(
    lecture.lines.every((line) => line.revisionId && line.revisionNo >= 1 && line.quote),
    '每句应绑定来源版本与原句',
  );
  assert.match(lecture.honestLabel ?? '', /规则串讲/, '应保留规则串讲诚实标识');
});

test('R6-1 正例：生成有依据的甲乙 3–5 分钟讲稿，甲拆条件、乙追问易错点，四类段落可辨', async () => {
  const L = await lib();
  const { docs, chunks, checkedIds } = makeFixture();
  const lecture = generators.buildLecture(docs, chunks, checkedIds, 'local_compose', 1700000000000, {
    targetDurationSec: 240,
    rate: 1,
    emphasis: true,
    serviceConnected: false,
  });
  assert.ok(lecture);
  assert.equal(lecture.engine, 'rule_script');
  assert.equal(lecture.provenance, 'local_compose');
  assert.equal(lecture.honestLabel, L.lectureHonestLabel(lecture));
  assert.match(lecture.honestLabel, /规则串讲/);
  assert.match(lecture.honestLabel, /非 AI/);
  assert.match(lecture.honestLabel, /非双人音轨/);
  assert.match(lecture.honestLabel, /未连接生成服务/);
  assert.equal(lecture.settings.targetDurationSec, 240);
  assert.equal(lecture.settings.rate, 1);
  assert.equal(lecture.settings.emphasis, true);

  const kinds = new Set(lecture.lines.map((line) => line.segmentKind));
  assert.deepEqual([...kinds].sort(), ['brief', 'deep', 'discuss', 'rebut']);
  const labels = new Set(lecture.lines.map((line) => line.segmentLabel));
  assert.equal(labels.size, 4);
  for (const expected of ['简听', '深讲', '讨论', '反驳']) {
    assert.ok(labels.has(expected), `应包含段落标签：${expected}`);
  }

  const docById = new Map(docs.map((doc) => [doc.id, doc]));
  for (const line of lecture.lines) {
    assert.ok(line.text.trim().length > 0, '讲稿句子不应为空');
    assert.ok(/[\u4e00-\u9fa5]/.test(line.text), '讲稿应为中文');
    assert.ok(line.readText && line.readText.trim().length > 0, '应带可编辑读法');
    assert.equal(line.readEdited, false);
    assert.ok(line.citation, '每句应带来源角标');
    assert.ok(line.citation.snapshot, '每句应有来源快照');
    assert.equal(line.revisionId, line.citation.snapshot.revisionId);
    assert.equal(line.revisionNo, line.citation.snapshot.revisionNo);
    assert.equal(line.quote, line.citation.snapshot.quote);
    const doc = docById.get(line.citation.docId);
    assert.ok(doc, '来源资料应存在');
    assert.equal(line.revisionId, doc.revisionId);
    assert.equal(line.revisionNo, doc.revisionNo);
    assert.ok(doc.readerText.includes(line.quote), '引句应能在对应修订原文中核对');
    if (line.anchor) {
      assert.equal(line.anchor.revisionId, doc.revisionId);
      assert.equal(doc.readerText.slice(line.anchor.start, line.anchor.end), line.quote);
    }
    if (line.speaker === '甲') {
      assert.ok(line.text.endsWith('。'), `讲者甲应为条件拆解陈述句：${line.text}`);
    } else {
      assert.ok(line.text.endsWith('？'), `讲者乙应追问易错点：${line.text}`);
    }
    assert.ok(Array.isArray(line.emphasis));
    for (const phrase of line.emphasis) {
      assert.ok(line.text.includes(phrase), '重点短语应出自本句文本');
    }
  }
  const aText = lecture.lines.filter((l) => l.speaker === '甲').map((l) => l.text).join('');
  const bText = lecture.lines.filter((l) => l.speaker === '乙').map((l) => l.text).join('');
  assert.match(aText, /拆条件|条件/, '甲应负责拆解条件');
  assert.match(bText, /易错|容易错|漏|是不是/, '乙应追问易错点');
  assert.ok(lecture.lines.some((l) => l.speaker === '甲' && l.text.includes('拆条件')));
  assert.ok(lecture.lines.some((l) => l.speaker === '乙' && /容易错|易错点/.test(l.text)));

  // 四类段落按简听→深讲→讨论→反驳排列
  const order = lecture.lines.map((l) => l.segmentKind);
  const firstIndex = (kind) => order.indexOf(kind);
  assert.ok(firstIndex('brief') < firstIndex('deep'));
  assert.ok(firstIndex('deep') < firstIndex('discuss'));
  assert.ok(firstIndex('discuss') < firstIndex('rebut'));

  // 预计时长落在目标 ±12 秒且整体在 3–5 分钟内
  assert.ok(
    lecture.estimatedDurationSec >= 228 && lecture.estimatedDurationSec <= 252,
    `240 秒目标的预计时长应贴近目标，实际 ${lecture.estimatedDurationSec}`,
  );
  assert.ok(lecture.estimatedDurationSec >= 180 && lecture.estimatedDurationSec <= 300);
  const recomputed = L.estimateLectureDuration(lecture.lines, lecture.settings.rate, {
    terms: lecture.terms,
    termReadings: lecture.termReadings,
  });
  assert.ok(Math.abs(recomputed - lecture.estimatedDurationSec) <= 0.2);
});

test('R6-1 逐句定位：带学习本时每句锚定版本与原文字符区间', async () => {
  const { docs, chunks, checkedIds } = makeFixture();
  const lecture = generators.buildLecture(docs, chunks, checkedIds, 'local_compose', 1, {
    targetDurationSec: 180,
    notebookId: 'nb-r6-1',
  });
  assert.ok(lecture);
  const docById = new Map(docs.map((doc) => [doc.id, doc]));
  for (const line of lecture.lines) {
    assert.ok(line.anchor, '带学习本时应有逐句原文锚点');
    const doc = docById.get(line.citation.docId);
    assert.equal(line.anchor.notebookId, 'nb-r6-1');
    assert.equal(line.anchor.sourceId, doc.id);
    assert.equal(line.anchor.revisionId, doc.revisionId);
    assert.equal(doc.readerText.slice(line.anchor.start, line.anchor.end), line.quote);
    assert.equal(line.anchor.quote, line.quote);
  }
});

test('R6-1 设置正反例：目标时长夹在 3–5 分钟、语速改变预计时长、重点可开关', async () => {
  const L = await lib();
  const { docs, chunks, checkedIds } = makeFixture();
  const short = generators.buildLecture(docs, chunks, checkedIds, 'local_compose', 1, {
    targetDurationSec: 180,
    rate: 1,
  });
  const long = generators.buildLecture(docs, chunks, checkedIds, 'local_compose', 1, {
    targetDurationSec: 300,
    rate: 1,
  });
  assert.ok(short && long);
  assert.ok(short.estimatedDurationSec >= 180 && short.estimatedDurationSec <= 300);
  assert.ok(short.estimatedDurationSec <= 192, `3 分钟目标应贴近 180 秒，实际 ${short.estimatedDurationSec}`);
  assert.ok(long.estimatedDurationSec >= 288 && long.estimatedDurationSec <= 300, `5 分钟目标应贴近 288–300 秒，实际 ${long.estimatedDurationSec}`);
  assert.ok(long.lines.length > short.lines.length, '更长目标应补充有依据的句子');

  // 超出范围的目标夹紧到 3–5 分钟
  const clampedLow = generators.buildLecture(docs, chunks, checkedIds, 'local_compose', 1, {
    targetDurationSec: 30,
  });
  const clampedHigh = generators.buildLecture(docs, chunks, checkedIds, 'local_compose', 1, {
    targetDurationSec: 999,
  });
  assert.equal(clampedLow.settings.targetDurationSec, 180);
  assert.equal(clampedHigh.settings.targetDurationSec, 300);

  // 语速：同稿 0.8× 比 1.2× 更慢；0.8× 目标 240 会比 1.2× 补更多句子
  const slow = generators.buildLecture(docs, chunks, checkedIds, 'local_compose', 1, {
    targetDurationSec: 240,
    rate: 0.8,
  });
  const fast = generators.buildLecture(docs, chunks, checkedIds, 'local_compose', 1, {
    targetDurationSec: 240,
    rate: 1.2,
  });
  assert.ok(slow.estimatedDurationSec >= 228 && slow.estimatedDurationSec <= 252);
  assert.ok(fast.estimatedDurationSec >= 228 && fast.estimatedDurationSec <= 252);
  // 语速越慢，每句耗时越长，凑满同一目标时长所需的句子就越少
  assert.ok(slow.lines.length < fast.lines.length);
  assert.ok(
    L.estimateLectureDuration(short.lines, 0.8, { terms: short.terms }) >
      L.estimateLectureDuration(short.lines, 1.2, { terms: short.terms }),
  );
  const invalidRate = L.normalizeLectureSettings({ rate: Number.NaN, targetDurationSec: Number.NaN });
  assert.equal(invalidRate.rate, 1);
  assert.equal(invalidRate.targetDurationSec, 240);

  // 重点设置可开关，关闭后分词不再标记重点但原文不变
  const emphasisOff = generators.buildLecture(docs, chunks, checkedIds, 'local_compose', 1, {
    targetDurationSec: 180,
    emphasis: false,
  });
  assert.equal(emphasisOff.settings.emphasis, false);
  const sample = emphasisOff.lines.find((l) => (l.emphasis ?? []).length > 0);
  assert.ok(sample, '应保留可高亮的重点短语');
  const onParts = L.splitEmphasisParts(sample.text, sample.emphasis, true);
  const offParts = L.splitEmphasisParts(sample.text, sample.emphasis, false);
  assert.ok(onParts.some((p) => p.emphasized));
  assert.ok(offParts.every((p) => !p.emphasized));
  assert.equal(onParts.map((p) => p.text).join(''), sample.text);
  assert.equal(offParts.map((p) => p.text).join(''), sample.text);
});

test('R6-1 读法正反例：百分号、除号、负号、小数、希腊字母与术语读法可测', async () => {
  const L = await lib();
  assert.equal(
    L.toReadableText('良率 = 良品数 ÷ 投入总数 × 100%'),
    '良率等于良品数除以投入总数乘以百分之一百',
  );
  assert.equal(
    L.toReadableText('增长 12.5%，占比 0%，完成率 44.7%'),
    '增长百分之十二点五，占比百分之零，完成率百分之四十四点七',
  );
  assert.equal(
    L.toReadableText('偏差 −3.5，修正 -0.25，阈值 0.0'),
    '偏差负三点五，修正负零点二五，阈值零点零',
  );
  assert.equal(L.toReadableText('范围 3-5，编号 10'), '范围三到五，编号十');
  assert.equal(
    L.toReadableText('α系数和β系数，Δ 值与 μ 均值，σ 标准差，π 取值'),
    '阿尔法系数和贝塔系数，德尔塔值与缪均值，西格玛标准差，派取值',
  );
  assert.equal(
    L.toReadableText('温度 180 °C，压力 0.6 MPa，压差 96.4 kPa'),
    '温度一百八十摄氏度，压力零点六兆帕，压差九十六点四千帕',
  );
  assert.equal(
    L.toReadableText('α系数与良率，按“条件未定义”处理', {
      terms: ['α系数', '良率'],
    }),
    '阿尔法系数与良率，按“条件未定义”处理',
  );
  assert.equal(
    L.toReadableText('召回率与良率要分开', {
      terms: ['召回率', '良率'],
      termReadings: { 召回率: '召回率（zhào huí lǜ）' },
    }),
    '召回率（zhào huí lǜ）与良率要分开',
  );
  assert.equal(L.toReadableText(''), '');
  assert.equal(L.toReadableText('原文没有符号'), '原文没有符号');
});

test('R6-1 先可编辑读法：改读法不回写原文与引用，清空或重置可恢复自动读法', async () => {
  const L = await lib();
  const { docs, chunks, checkedIds } = makeFixture();
  const lecture = generators.buildLecture(docs, chunks, checkedIds, 'local_compose', 1, {
    targetDurationSec: 180,
  });
  assert.ok(lecture);
  const auto = L.effectiveLineReadText(lecture.lines[0], {
    terms: lecture.terms,
    termReadings: lecture.termReadings,
  });
  assert.equal(auto, lecture.lines[0].readText);
  const beforeSec = lecture.estimatedDurationSec;
  const edited = L.updateLectureLineRead(
    lecture,
    0,
    '请把这一句放慢读：先核对条件，再复查分母，最后看单位口径。',
  );
  assert.equal(edited.lines[0].readText, '请把这一句放慢读：先核对条件，再复查分母，最后看单位口径。');
  assert.equal(edited.lines[0].readEdited, true);
  assert.equal(edited.lines[0].text, lecture.lines[0].text, '改读法不改写讲稿原文');
  assert.deepEqual(edited.lines[0].citation, lecture.lines[0].citation);
  assert.equal(edited.lines[0].revisionId, lecture.lines[0].revisionId);
  assert.equal(edited.lines[0].quote, lecture.lines[0].quote);
  assert.deepEqual(edited.lines[1], lecture.lines[1], '其他句子保持不变');
  assert.equal(lecture.lines[0].readEdited, false, '原稿件不被原地修改');
  assert.ok(edited.estimatedDurationSec > beforeSec, '预计时长应按改后的读法重算');
  assert.equal(
    edited.estimatedDurationSec,
    L.estimateLectureDuration(edited.lines, edited.settings.rate, {
      terms: edited.terms,
      termReadings: edited.termReadings,
    }),
  );

  const blanked = L.updateLectureLineRead(edited, 0, '   ');
  assert.equal(blanked.lines[0].readText, auto);
  assert.equal(blanked.lines[0].readEdited, false);

  const restored = L.resetLectureLineRead(edited, 0);
  assert.equal(restored.lines[0].readText, auto);
  assert.equal(restored.lines[0].readEdited, false);

  const untouched = L.updateLectureLineRead(lecture, 999, '越界读法');
  assert.equal(untouched.lines.length, lecture.lines.length);

  const faster = L.applyLectureSettings(lecture, { rate: 1.5 });
  assert.equal(faster.settings.rate, 1.5);
  assert.ok(faster.estimatedDurationSec < beforeSec, '语速加快后预计时长缩短');
  assert.equal(faster.lines[0].text, lecture.lines[0].text);
  assert.equal(faster.lines[0].quote, lecture.lines[0].quote);
});

test('R6-1 诚实标识正反例：无服务保留规则串讲与原文，不冒充真生成或双人音轨', async () => {
  const L = await lib();
  const { docs, chunks, checkedIds } = makeFixture();
  const noService = generators.buildLecture(docs, chunks, checkedIds, 'local_compose', 1, {
    targetDurationSec: 180,
  });
  assert.ok(noService);
  assert.equal(noService.settings.serviceConnected, false);
  assert.match(noService.honestLabel, /未连接生成服务/);
  assert.match(noService.honestLabel, /规则串讲/);
  assert.match(noService.honestLabel, /非双人音轨/);
  assert.equal(noService.provenance, 'local_compose');

  const connected = generators.buildLecture(docs, chunks, checkedIds, 'local_compose', 1, {
    targetDurationSec: 180,
    serviceConnected: true,
  });
  assert.equal(connected.settings.serviceConnected, true);
  assert.doesNotMatch(connected.honestLabel, /未连接生成服务/);
  assert.match(connected.honestLabel, /规则串讲/);
  assert.match(connected.honestLabel, /非 AI/);
  assert.match(connected.honestLabel, /非双人音轨/);
  assert.notEqual(connected.provenance, 'live_ai');

  const forged = generators.buildLecture(docs, chunks, checkedIds, 'live_ai', 1, {
    targetDurationSec: 180,
  });
  assert.notEqual(forged.provenance, 'live_ai', '规则生成不得冒充真生成');
  assert.match(forged.honestLabel, /规则串讲/);
  assert.match(forged.honestLabel, /非 AI/);

  // 否定：未勾选或无资料不生成
  assert.equal(generators.buildLecture(docs, chunks, [], 'local_compose', 1), null);
  assert.equal(generators.buildLecture([], [], ['none'], 'local_compose', 1), null);

  // 仅 CSV 时保留原文串讲回退：不编造，并如实说明时长不足
  const csvDoc = {
    id: 'doc-csv',
    title: '抽检记录',
    type: 'csv',
    size: 100,
    addedAt: 1,
    source: 'user',
    readerText: '编号,风险分,真实问题,规则提醒\n1,4,是,是\n2,1,否,否',
    blocks: [{ type: 'p', text: '编号,风险分,真实问题,规则提醒\n1,4,是,是\n2,1,否,否', start: 0, end: 42 }],
    chunkCount: 1,
    charCount: 42,
    revisionId: 'rev-csv-1',
    revisionNo: 1,
  };
  const csvChunk = {
    id: 'chunk-csv-1',
    docId: 'doc-csv',
    order: 0,
    heading: '抽检记录',
    text: csvDoc.readerText,
    start: 0,
    end: csvDoc.readerText.length,
    terms: [],
  };
  const csvLecture = generators.buildLecture([csvDoc], [csvChunk], ['doc-csv'], 'local_compose', 1, {
    targetDurationSec: 180,
  });
  assert.ok(csvLecture, '仅表格资料时仍保留原文串讲');
  assert.ok(csvLecture.lines.length > 0);
  assert.ok(csvLecture.lines.every((l) => l.citation && l.quote && l.revisionId === 'rev-csv-1'));
  assert.ok(csvLecture.estimatedDurationSec < 180);
  assert.ok(csvLecture.durationNote && /低于目标|可支撑/.test(csvLecture.durationNote));
  assert.match(csvLecture.honestLabel, /规则串讲/);
  assert.match(csvLecture.honestLabel, /非双人音轨/);
});

test('R6-1 兼容与导出：旧版双人稿可读可导出，新版导出带读法、段落、设置与来源版本索引', async () => {
  const L = await lib();
  const legacy = {
    id: 'lecture-old',
    title: '双人听讲 · 旧资料',
    createdAt: 1700000000000,
    provenance: 'local_compose',
    docTitles: ['旧资料'],
    lines: [
      {
        speaker: '甲',
        text: '先看旧资料：良率 = 良品数 ÷ 投入总数 × 100%。',
        citation: {
          index: 1,
          chunkId: 'chunk-old',
          docId: 'doc-old',
          docTitle: '旧资料',
          heading: '旧章节',
          text: '先看旧资料：良率 = 良品数 ÷ 投入总数 × 100%。',
          revisionNo: 1,
          snapshot: {
            docId: 'doc-old',
            chunkId: 'chunk-old',
            docTitle: '旧资料',
            heading: '旧章节',
            revisionId: 'rev-old-1',
            revisionNo: 1,
            quote: '先看旧资料：良率 = 良品数 ÷ 投入总数 × 100%。',
          },
        },
      },
    ],
  };
  const legacyLabel = L.lectureHonestLabel(legacy);
  assert.match(legacyLabel, /规则串讲/);
  assert.match(legacyLabel, /非 AI/);
  assert.match(legacyLabel, /非双人音轨/);
  assert.equal(
    L.effectiveLineReadText(legacy.lines[0], { terms: [] }),
    '先看旧资料：良率等于良品数除以投入总数乘以百分之一百。',
  );
  const legacySettings = L.applyLectureSettings(legacy, { rate: 1.2 });
  assert.equal(legacySettings.settings.rate, 1.2);
  assert.equal(legacySettings.lines[0].text, legacy.lines[0].text);
  const legacyMd = exporter.serializeLecture(legacy);
  assert.match(legacyMd, /本地摘录编排（非 AI）/);
  assert.match(legacyMd, /规则串讲/);
  assert.match(legacyMd, /非双人音轨/);
  assert.match(legacyMd, /\[1\]/);
  assert.match(legacyMd, /rev-old-1/);

  const { docs, chunks, checkedIds } = makeFixture();
  const lecture = generators.buildLecture(docs, chunks, checkedIds, 'local_compose', 1, {
    targetDurationSec: 180,
    rate: 1.2,
    emphasis: true,
  });
  const edited = L.updateLectureLineRead(lecture, 0, '校对后的第一句读法：先慢读条件。');
  const md = exporter.serializeLecture(edited);
  assert.match(md, /规则串讲/);
  assert.match(md, /非双人音轨/);
  assert.match(md, /简听/);
  assert.match(md, /深讲/);
  assert.match(md, /讨论/);
  assert.match(md, /反驳/);
  assert.match(md, /目标时长/);
  assert.match(md, /语速/);
  assert.match(md, /重点/);
  assert.match(md, /校对后的第一句读法/);
  assert.match(md, /rev-a-2/);
  assert.match(md, /来源版本索引/);
});

test('R6-1 源码守卫：讲稿界面接入读法校对、设置、四类段落与诚实标识，语音不再直读原文', () => {
  const lectTab = read('src/components/tabs/LectureTab.tsx');
  const ctx = read('src/state/XunyeContext.tsx');
  const exportSrc = read('src/lib/export.ts');
  const pkg = read('package.json');
  assert.ok(lectTab.includes('effectiveLineReadText'), '朗读前应取校对后的读法');
  assert.ok(lectTab.includes('new SpeechSynthesisUtterance('), '应保留本地合成语音');
  assert.ok(!/new SpeechSynthesisUtterance\(line\.text\)/.test(lectTab), '不得直接朗读未校对原文');
  assert.ok(lectTab.includes('updateLectureSettings'));
  assert.ok(lectTab.includes('setLectureLineRead'));
  assert.ok(lectTab.includes('resetLectureLineRead'));
  assert.ok(lectTab.includes('targetDurationSec'));
  assert.ok(lectTab.includes('lecture.settings.rate') || lectTab.includes('settings.rate'));
  assert.ok(lectTab.includes('lecture.emphasis') || lectTab.includes('settings.emphasis'));
  assert.ok(lectTab.includes('lectureHonestLabel'));
  assert.ok(lectTab.includes('segmentKind') || lectTab.includes('segmentLabel'));
  assert.ok(lectTab.includes('aria-label="读法') || lectTab.includes('aria-label={`读法') || lectTab.includes('读法'));
  // 既有闭卷隔离守卫不得被破坏
  assert.ok(lectTab.includes('isQuizIsolationActive'));
  assert.ok(lectTab.includes('QUIZ_ISOLATION_EVENT'));
  assert.ok(lectTab.includes('onIsolation'));
  assert.ok(lectTab.includes('window.addEventListener(QUIZ_ISOLATION_EVENT, onIsolation)'));
  assert.ok(lectTab.includes('if (isQuizIsolationActive())'));

  assert.ok(ctx.includes('updateLectureSettings'));
  assert.ok(ctx.includes('setLectureLineRead'));
  assert.ok(ctx.includes('resetLectureLineRead'));
  assert.ok(ctx.includes('applyLectureSettings'));
  assert.ok(ctx.includes('updateLectureLineRead'));
  assert.ok(ctx.includes('serviceConnected'));
  assert.ok(exportSrc.includes('lectureHonestLabel'), '导出应与界面共用诚实标识');
  assert.ok(exportSrc.includes('读法'));
  assert.ok(exportSrc.includes('segmentLabel') || exportSrc.includes('lectureSegmentLabel'));
  assert.ok(pkg.includes('tests/lectureScript.test.mjs'), '新测试应纳入全测脚本');
});
