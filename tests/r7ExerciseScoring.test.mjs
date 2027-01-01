// R7 独立交互练习判分收尾：单选显示文字去重、否定/缺失百分数不入题、逐项判分与跳过说明。
// 仅使用本地原创合成夹具，不联网、不读取仓外资料。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildControlledExerciseArtifact,
  computeControlledExpected,
  evaluateControlledExerciseItem,
  inspectControlledExerciseExport,
  renderControlledExerciseHtml,
  serializeControlledExerciseMarkdown,
  validateControlledExerciseArtifact,
} from '../src/lib/controlledExercise.ts';

function makeDoc(id, title, revisionId, revisionNo, type = 'txt') {
  return {
    id,
    title,
    type,
    size: 600,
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

function makeChunk(id, docId, text, heading = '原文') {
  return {
    id,
    docId,
    order: 0,
    heading,
    text,
    start: 0,
    end: text.length,
    terms: [],
  };
}

function buildOneDoc(id, title, revisionId, text) {
  const doc = makeDoc(id, title, revisionId, 1);
  const chunk = makeChunk(`${id}-c1`, id, text);
  return buildControlledExerciseArtifact([doc], [chunk], [id], {
    now: 5000,
    id: `exercise-${id}`,
  });
}

function gradeByDisplay(item) {
  const options = item.options ?? [];
  const labels = options.map((opt) => opt.label);
  const outcomes = options.map((opt) => ({
    id: opt.id,
    label: opt.label,
    result: evaluateControlledExerciseItem(item, opt.id),
  }));
  return { labels, outcomes };
}

test('R7 单选按最终展示文字去重：重复候选被替换，逐项判分只有一个正确', () => {
  const a =
    '前提口径：本批复核要先固定分母与单位再记录原始数字，不能把缺失字段改写成零，也不要跳过来源版本，确保每一步都能回到原文核对。';
  const b = '复核记录：本批共抽检 100 条，缺失字段待补。';
  const c = '结论：缺失字段不得改写成零，待补后再复核。';
  const exercise = buildOneDoc('doc-dup', '复核样张', 'rev-dup-1', a + b + c);
  assert.ok(exercise, '应生成受控练习');
  const single = exercise.items.find((item) => item.template === 'single_choice');
  assert.ok(single, '应保留原文辨析单选题');
  const { labels, outcomes } = gradeByDisplay(single);
  assert.equal(new Set(labels).size, labels.length, `选项显示文字不得重复：${JSON.stringify(labels)}`);
  assert.ok(labels.length >= 2);
  const expected = computeControlledExpected(single).display;
  assert.equal(labels.filter((label) => label === expected).length, 1, '正确选项文字只能出现一次');
  const correctOutcomes = outcomes.filter((entry) => entry.result.correct);
  assert.equal(correctOutcomes.length, 1, '逐项实际选择时必须只有一个正确项');
  assert.equal(correctOutcomes[0].label, expected);
  for (const entry of outcomes) {
    if (entry.result.correct) continue;
    assert.ok(entry.result.message.includes('回答不正确'));
    assert.ok(entry.result.message.includes(`参考答案：${expected}`), '错误项解释必须给出正确选项文字');
    assert.ok(!entry.result.message.includes('回答正确'));
  }
  const html = renderControlledExerciseHtml(exercise);
  assert.equal(inspectControlledExerciseExport(exercise, html).ok, true);
  for (const label of labels) assert.ok(html.includes(label.replaceAll('&', '&amp;')), `导出 HTML 缺少选项文字：${label}`);
  const md = serializeControlledExerciseMarkdown(exercise);
  for (const label of labels) assert.ok(md.includes(label));
});

test('R7 否定/缺失语境的百分数不入题：0% 与 31% 不再作为参考答案', () => {
  const negZero =
    '前提与口径：只要分母为 0，这个比例就写成“条件未定义”，不能硬写成 0%。本批共抽检 100 条，复核记录保留来源版本。';
  const zeroExercise = buildOneDoc('doc-zero', '口径笔记', 'rev-zero-1', negZero);
  assert.ok(zeroExercise, '应保留其他有效题');
  assert.equal(zeroExercise.items.some((item) => item.template === 'ratio_check'), false, '否定语境的 0% 不得生成比值题');
  const zeroOmission = (zeroExercise.omissions ?? []).find((item) => item.template === 'ratio_check');
  assert.ok(zeroOmission && zeroOmission.reason.includes('0%'), '应说明 0% 被判定为非观测语境并跳过');
  assert.equal(validateControlledExerciseArtifact(zeroExercise).ok, true);

  const pineText =
    '松塔调查每次都要先量直径再分组，样本仅供练习。每一轮均独立汇总，不与上轮混合。没有样本时，命中率不可记为 31%，应当标记为缺失。';
  const pine = buildOneDoc('doc-pine', '松塔调查', 'rev-pine-1', pineText);
  assert.ok(pine, '松塔调查应保留有效题并给出缺口说明');
  assert.equal(pine.items.some((item) => item.template === 'ratio_check'), false, '31% 处于缺失/否定语境，不得生成比值题');
  assert.equal(
    pine.items.some((item) => item.template === 'ratio_check' && (item.numerator === 31 || String(item.prompt).includes('31%'))),
    false,
  );
  const pineOmission = (pine.omissions ?? []).find((item) => item.template === 'ratio_check');
  assert.ok(pineOmission && pineOmission.reason.includes('31%'), '应说明 31% 未作为观测值并给出资料缺口');
  const pineSingle = pine.items.find((item) => item.template === 'single_choice');
  assert.ok(pineSingle, '松塔调查应保留原文辨析题');
  const pineGrade = gradeByDisplay(pineSingle);
  assert.equal(new Set(pineGrade.labels).size, pineGrade.labels.length, '松塔单选选项不得重复');
  assert.equal(pineGrade.outcomes.filter((entry) => entry.result.correct).length, 1);
  assert.equal(validateControlledExerciseArtifact(pine).ok, true);
  const pineHtml = renderControlledExerciseHtml(pine);
  assert.equal(inspectControlledExerciseExport(pine, pineHtml).ok, true);
  assert.ok(pineHtml.includes('data-exercise-omission'));
  assert.ok(pineHtml.includes('31%'));
  const pineMd = serializeControlledExerciseMarkdown(pine);
  assert.ok(pineMd.includes('已跳过与资料缺口'));
  assert.ok(pineMd.includes('31%'));

  const counterExample = buildOneDoc(
    'doc-counter',
    '反例记录',
    'rev-counter-1',
    '反例：命中率写成 31% 是错的。本批共抽检 100 条，复核记录保留来源版本。',
  );
  assert.ok(counterExample);
  assert.equal(counterExample.items.some((item) => item.template === 'ratio_check'), false, '反例百分数不得当作观测值');
  assert.ok((counterExample.omissions ?? []).some((item) => item.template === 'ratio_check' && item.reason.includes('31%')));
});

test('R7 百分数取值按原句语境过滤：有效观测仍可入题，公式百分数不入题', () => {
  const mixed =
    '前提与口径：只要分母为 0，这个比例就写成“条件未定义”，不能硬写成 0%。当前批次测得良率 44.7%，设备压差 96.4 kPa。';
  const mixedExercise = buildOneDoc('doc-mixed', '良率记录', 'rev-mixed-1', mixed);
  assert.ok(mixedExercise);
  const ratio = mixedExercise.items.find((item) => item.template === 'ratio_check');
  assert.ok(ratio, '同文中的有效观测百分数 44.7% 应继续入题');
  assert.equal(ratio.numerator, 44.7);
  assert.equal(ratio.denominator, 100);
  assert.ok(String(ratio.prompt).includes('44.7%'));
  assert.equal(evaluateControlledExerciseItem(ratio, '44.7%').correct, true);
  assert.equal(evaluateControlledExerciseItem(ratio, '0%').correct, false);

  const formula = '良率公式：良率 = 良品数 ÷ 投入总数 × 100%。复核结论保留原始记录。';
  const formulaExercise = buildOneDoc('doc-formula', '公式记录', 'rev-formula-1', formula);
  assert.ok(formulaExercise);
  assert.equal(formulaExercise.items.some((item) => item.template === 'ratio_check'), false, '公式中的 100% 不得作为观测值');
  assert.ok((formulaExercise.omissions ?? []).some((item) => item.template === 'ratio_check'));
});

test('R7 候选去重后不足时跳过单选并说明；重复选项校验与判分不放宽', () => {
  const prefix = `前提口径：${'甲乙丙丁戊己庚辛壬癸'.repeat(8)}，`;
  const duplicatePrefixDoc = `${prefix}结论甲。${prefix}结论乙。${prefix}本批测得良率 44.7%，共抽检 100 条。`;
  const exercise = buildOneDoc('doc-skip', '同前缀资料', 'rev-skip-1', duplicatePrefixDoc);
  assert.ok(exercise, '其他有效题应保留');
  assert.equal(exercise.items.some((item) => item.template === 'single_choice'), false, '无足够不同候选时应跳过单选题');
  const omission = (exercise.omissions ?? []).find((item) => item.template === 'single_choice');
  assert.ok(omission && /跳过|唯一/.test(omission.reason), '跳过单选题必须说明原因');
  assert.ok(exercise.items.some((item) => item.template === 'ratio_check'), '有效百分数题应保留');
  assert.equal(validateControlledExerciseArtifact(exercise).ok, true);

  const base = buildOneDoc('doc-base', '基础样张', 'rev-base-1', '前提：复核要先固定口径再记录原始数字。本批共抽检 100 条，测得良率 44.7%。');
  assert.ok(base);
  const single = base.items.find((item) => item.template === 'single_choice');
  assert.ok(single);
  const ambiguous = {
    ...single,
    options: [
      { id: 'opt-1', label: single.options[0].label },
      { id: 'opt-2', label: single.options[0].label },
    ],
    correctOptionId: 'opt-1',
  };
  const ambiguousArtifact = { ...base, items: [ambiguous] };
  const validation = validateControlledExerciseArtifact(ambiguousArtifact);
  assert.equal(validation.ok, false, '重复显示文字的单选必须被校验拦截');
  assert.ok(validation.issues.some((issue) => issue.includes('重复')));
  assert.equal(evaluateControlledExerciseItem(ambiguous, 'opt-1').correct, true);
  assert.equal(evaluateControlledExerciseItem(ambiguous, 'opt-2').correct, false, '不得把重复选项都判对');
});
