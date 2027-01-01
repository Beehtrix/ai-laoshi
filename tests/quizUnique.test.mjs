// R5-1 题目唯一性检查：本地纯函数与 DOM 脱敏测试。仅使用项目内源码与已装依赖，不联网。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_QUIZ_CONFIG,
  QUIZ_ALL_TYPES,
  QUIZ_CHECK_LABELS,
  QUIZ_DIFFICULTY_LABELS,
  QUIZ_TYPE_LABELS,
  buildQuizWeakStats,
  collectQuizWeakSegments,
  evaluateQuizCalc,
  generateQuiz,
  getQuizQuestionType,
  initialQuizAnswer,
  isQuizAnswerAnswered,
  isQuizAnswerCorrect,
  normalizeQuizConfig,
  parseConditionalSentence,
  validateQuizQuestion,
} from '../src/lib/quiz.ts';
import { buildQuiz as legacyBuildQuiz } from '../src/lib/generators.ts';
import { QuizQuestionCard } from '../src/components/QuizQuestionCard.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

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
    charCount: 600,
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

const RATIO_SENTENCE = '当前批次记录良品数 447 件，投入总数 1000 件，测得良率 44.7%，设备压差 96.4 kPa。';
const CONDITIONAL_SENTENCE = '当投入总数等于 0 时，良率写成“条件未定义”，不能写成 0%。';

function buildFixture() {
  const docA = makeDoc('doc-a', '热压工艺记录', 'rev-a-2', 2);
  const docB = makeDoc('doc-b', '复核口径', 'rev-b-1', 1);
  const chunkA = makeChunk(
    'chunk-a-1',
    'doc-a',
    0,
    '前提与公式',
    [
      '良率：良品数除以投入总数再乘以 100% 得到的比例。',
      '良品数：抽检中确认合格的产品件数。',
      '投入总数：本次抽检投入的全部产品件数。',
      '保压时间：热压工序中保持压力的持续时间。',
      '压力上限：设备允许的最大压力，不得超过 0.8 MPa。',
      CONDITIONAL_SENTENCE,
      RATIO_SENTENCE,
    ].join(''),
    ['良率', '良品数', '投入总数', '保压时间', '压力上限'],
  );
  const chunkB = makeChunk(
    'chunk-b-1',
    'doc-b',
    0,
    '复核前提与辨析',
    [
      '良品率：全部检查件中合格品所占的比例。',
      '单位口径：百分比与压力单位分开记录，不得混用。',
      '复核结论：良率 44.7% 与台账一致，压差 96.4 kPa 需继续观测。',
    ].join(''),
    ['良品率', '单位口径', '压力上限'],
  );
  return { docs: [docA, docB], chunks: [chunkA, chunkB] };
}

function makeCitation(index, doc, chunk, quote) {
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
      quote: quote.replace(/\s+/g, ' ').trim().slice(0, 160),
    },
  };
}

function buildSingleDocFixture(text, terms = ['命中率', '误报', '漏提醒', '未提醒']) {
  const doc = makeDoc('doc-x', '唯一性反例资料', 'rev-x-1', 1);
  const chunk = makeChunk('chunk-x-1', 'doc-x', 0, '概念', text, terms);
  return { doc, chunk, docs: [doc], chunks: [chunk] };
}

function checkOf(result, key) {
  return result.checks.find((check) => check.key === key);
}

// 改前复现：旧 buildQuiz 只做字符串替换，没有题型/校验字段，遇到重复术语会产出双空歧义题。
function legacyReproduce(docs, chunks, checkedIds) {
  const activeChunks = chunks.filter((chunk) => checkedIds.includes(chunk.docId));
  const allTerms = [...new Set(activeChunks.flatMap((chunk) => chunk.terms ?? []))].filter(
    (term) => term.length >= 2,
  );
  const candidates = [];
  const usedTerms = new Set();
  for (const chunk of activeChunks) {
    for (const sentence of chunk.text.split(/(?<=[。！？；])/).map((s) => s.trim()).filter(Boolean)) {
      const present = allTerms.filter((term) => sentence.includes(term)).sort((a, b) => b.length - a.length);
      if (present.length === 0) continue;
      const target = present.find((term) => sentence.includes(`${term}：`)) ?? present[0];
      if (usedTerms.has(target)) continue;
      const stem = sentence.replaceAll(target, '____');
      if (!stem.includes('____')) continue;
      usedTerms.add(target);
      candidates.push({ stem, answer: target, options: [target, ...allTerms.filter((t) => t !== target).slice(0, 3)] });
    }
  }
  return candidates.slice(0, 6);
}

test('R5-1 改前复现：旧挖空对重复术语产出双空歧义题，缺少题型/题量/难度与独立校验', () => {
  const { docs, chunks } = buildSingleDocFixture(
    '命中率：命中率是命中数除以全部被提醒的记录数。误报：规则提醒了但复核确认没有问题。漏提醒：复核确认有真实问题但规则没有提醒。未提醒：规则没有提醒的记录。',
  );
  const legacy = legacyReproduce(docs, chunks, ['doc-x']);
  assert.ok(legacy.length >= 1, '旧实现应能产出题目');
  const blankCounts = legacy.map((item) => (item.stem.match(/_{2,}/g) ?? []).length);
  assert.ok(blankCounts.some((count) => count > 1), '旧实现把重复术语全部挖空，存在双空歧义');
  assert.equal('type' in legacy[0], false, '旧题目没有题型字段');
  assert.equal('checks' in legacy[0], false, '旧题目没有出题前校验结果');

  // 新实现不会把双空歧义题放进可作答列表；独立校验器会把它移入待复核
  const generated = generateQuiz({
    docs,
    chunks,
    checkedDocIds: ['doc-x'],
    config: { scope: 'current', count: 4, difficulty: 'medium', types: ['cloze'] },
    now: 1700000000000,
  });
  for (const question of generated.questions) {
    assert.equal((question.stem.match(/_{2,}/g) ?? []).length, 1, '可作答题干只能有一个空');
    assert.equal(question.checks.some((check) => check.status === 'fail'), false);
  }
});

test('R5-1 正例：保留原文挖空，按当前来源/题量/难度覆盖五种题型并逐题通过五项独立校验', () => {
  const { docs, chunks } = buildFixture();
  const beforeDocs = JSON.stringify(docs);
  const beforeChunks = JSON.stringify(chunks);
  assert.deepEqual(QUIZ_ALL_TYPES, ['cloze', 'single', 'judge', 'numeric', 'conditional']);
  assert.deepEqual(Object.values(QUIZ_TYPE_LABELS), ['原文挖空', '单选', '判断', '简短数值', '条件题']);
  assert.deepEqual(Object.values(QUIZ_DIFFICULTY_LABELS), ['基础', '进阶', '挑战']);
  assert.deepEqual(Object.values(QUIZ_CHECK_LABELS), [
    '条件齐全',
    '计算正确',
    '答案唯一',
    '干扰项不重复',
    '出处可回',
  ]);

  const result = generateQuiz({
    docs,
    chunks,
    checkedDocIds: ['doc-a', 'doc-b'],
    config: {
      scope: 'current',
      count: 5,
      difficulty: 'medium',
      types: ['cloze', 'single', 'judge', 'numeric', 'conditional'],
    },
    now: 1700000000000,
  });
  assert.equal(result.questions.length, 5);
  assert.deepEqual(
    result.questions.map((q) => q.type),
    ['cloze', 'single', 'judge', 'numeric', 'conditional'],
    '题量足够时应按题型轮询覆盖全部已选题型',
  );
  assert.equal(result.pendingReview.length + result.blocked.length, 0, '正例素材不应产生待复核或拦截');
  assert.equal(result.generatedAt, 1700000000000);
  assert.equal(result.config.count, 5);

  for (const question of result.questions) {
    assert.equal(question.difficulty, 'medium');
    assert.ok(question.id && question.stem);
    assert.equal(question.citation.docId.startsWith('doc-'), true);
    assert.equal(question.citation.revisionNo, question.citation.docId === 'doc-a' ? 2 : 1);
    assert.ok(question.citation.snapshot?.revisionId);
    assert.equal(question.citation.snapshot.quote.length > 0, true);
    assert.deepEqual(
      question.checks.map((check) => check.key),
      ['conditions', 'calculation', 'unique_answer', 'distractors', 'source'],
    );
    for (const check of question.checks) {
      assert.ok(['pass', 'skip'].includes(check.status), `${question.type} 的 ${check.key} 应为通过/跳过：${check.detail}`);
    }
    const recheck = validateQuizQuestion(question, {
      docs,
      chunks,
      scopeDocIds: ['doc-a', 'doc-b'],
    });
    assert.equal(recheck.passed, true, `${question.type} 应通过独立复检`);
    assert.equal(recheck.disposition, 'accepted');
  }

  const cloze = result.questions.find((q) => q.type === 'cloze');
  assert.equal((cloze.stem.match(/_{2,}/g) ?? []).length, 1);
  assert.ok(cloze.options.length >= 4);
  assert.equal(cloze.options[cloze.answer], cloze.answerText);
  assert.equal(cloze.options.filter((opt) => opt === cloze.answerText).length, 1);

  const single = result.questions.find((q) => q.type === 'single');
  assert.equal(single.stem.includes('「'), true);
  assert.ok(single.options.length >= 3);
  assert.equal(single.options[single.answer], single.answerText);

  const judge = result.questions.find((q) => q.type === 'judge');
  assert.deepEqual(judge.options, ['正确', '错误']);
  assert.ok(['正确', '错误'].includes(judge.answerText));
  assert.ok(judge.statement && judge.stem.includes(judge.statement));

  const numeric = result.questions.find((q) => q.type === 'numeric');
  assert.equal(numeric.options.length, 0);
  assert.equal(numeric.answerText, '44.7%');
  assert.equal(numeric.answer, -1);
  assert.equal(numeric.calc?.kind, 'ratio_percent');
  assert.deepEqual(numeric.conditions, ['良品数', '投入总数']);

  const conditional = result.questions.find((q) => q.type === 'conditional');
  assert.equal(conditional.answerText, '条件未定义');
  assert.deepEqual(conditional.conditions, ['投入总数等于 0']);
  assert.ok(conditional.stem.includes('投入总数等于 0'));
  assert.equal(conditional.stem.includes('条件未定义'), false, '条件题题干不得提前露出答案');

  // 原数据与原文保持不变
  assert.equal(JSON.stringify(docs), beforeDocs);
  assert.equal(JSON.stringify(chunks), beforeChunks);
});

test('R5-1 配置：题量、难度、题型与当前勾选来源真实生效，非法配置被约束', () => {
  const { docs, chunks } = buildFixture();
  const normalized = normalizeQuizConfig({
    scope: 'weak',
    count: 999,
    difficulty: 'hard',
    types: ['numeric', 'numeric', 'cloze', 'bogus'],
    weakSegmentIds: ['a', 'a', 'b'],
  });
  assert.equal(normalized.scope, 'weak');
  assert.equal(normalized.count, 20);
  assert.equal(normalized.difficulty, 'hard');
  assert.deepEqual(normalized.types, ['numeric', 'cloze']);
  assert.deepEqual(normalized.weakSegmentIds, ['a', 'b']);
  assert.equal(normalizeQuizConfig({ count: 0, difficulty: 'unknown' }).count, 1);
  assert.equal(normalizeQuizConfig({ count: 0 }).difficulty, 'medium');
  assert.deepEqual(DEFAULT_QUIZ_CONFIG.types, ['cloze', 'single', 'judge', 'numeric', 'conditional']);

  const easyLiteral = generateQuiz({
    docs,
    chunks,
    checkedDocIds: ['doc-a', 'doc-b'],
    config: { scope: 'current', count: 2, difficulty: 'easy', types: ['numeric'] },
    now: 1,
  });
  assert.equal(easyLiteral.questions.length, 2);
  assert.ok(easyLiteral.questions.every((q) => q.difficulty === 'easy'));
  assert.ok(easyLiteral.questions.some((q) => q.calc?.kind === 'literal'), '基础数值题优先原文短数值');

  const hard = generateQuiz({
    docs,
    chunks,
    checkedDocIds: ['doc-a', 'doc-b'],
    config: { scope: 'current', count: 4, difficulty: 'hard', types: ['cloze', 'judge'] },
    now: 2,
  });
  assert.equal(hard.questions.length, 4);
  assert.ok(hard.questions.every((q) => q.difficulty === 'hard'));
  assert.ok(hard.questions.every((q) => ['cloze', 'judge'].includes(q.type)));

  const onlyB = generateQuiz({
    docs,
    chunks,
    checkedDocIds: ['doc-b'],
    config: { scope: 'current', count: 5, difficulty: 'medium', types: ['cloze', 'single', 'judge'] },
    now: 3,
  });
  assert.ok(onlyB.questions.length >= 1);
  assert.ok(onlyB.questions.every((q) => q.citation.docId === 'doc-b'), '只从当前勾选来源出题');
  assert.ok(onlyB.questions.every((q) => q.checks.every((c) => c.status !== 'fail')));

  const none = generateQuiz({
    docs,
    chunks,
    checkedDocIds: [],
    config: { scope: 'current', count: 3, difficulty: 'medium', types: ['cloze'] },
    now: 4,
  });
  assert.equal(none.questions.length, 0, '未勾选任何来源不得出题');

  // buildQuiz 旧入口仍保留原文挖空，并走同一套唯一性校验
  const legacyNow = legacyBuildQuiz(docs, chunks, ['doc-a', 'doc-b'], 5);
  assert.ok(legacyNow.length >= 1);
  assert.ok(
    legacyNow.every(
      (q) =>
        (q.stem.match(/_{2,}/g) ?? []).length === 1 &&
        q.checks?.some((check) => check.key === 'unique_answer' && check.status === 'pass'),
    ),
  );
});

test('R5-1 反例：缺前提、算错、干扰项重复、双空歧义、冲突定义与来源失效均被独立校验拦截', () => {
  const { docs, chunks } = buildFixture();
  const positive = generateQuiz({
    docs,
    chunks,
    checkedDocIds: ['doc-a', 'doc-b'],
    config: { scope: 'current', count: 5, difficulty: 'medium', types: ['cloze', 'numeric'] },
    now: 10,
  });
  const cloze = positive.questions.find((q) => q.type === 'cloze');
  const numeric = positive.questions.find((q) => q.type === 'numeric');
  assert.ok(cloze && numeric);

  // 1) 缺前提：原文只有良品数，缺少投入总数，数值题不得放行
  const missing = buildSingleDocFixture('当前批次记录良品数 447 件，测得良率 44.7%。', ['良品数', '良率']);
  const missingNumeric = {
    id: 'q-missing-premise',
    type: 'numeric',
    difficulty: 'medium',
    stem: '按原文数据，已知良品数 447 件、投入总数 1000 件，良率是多少（保留一位小数）？',
    options: [],
    answer: -1,
    answerText: '44.7%',
    explanation: '当前批次记录良品数 447 件，测得良率 44.7%。',
    citation: makeCitation(1, missing.doc, missing.chunk, '当前批次记录良品数 447 件，测得良率 44.7%。'),
    sourceQuote: '当前批次记录良品数 447 件，测得良率 44.7%。',
    conditions: ['良品数', '投入总数'],
    calc: {
      kind: 'ratio_percent',
      numeratorLabel: '良品数',
      denominatorLabel: '投入总数',
      resultLabel: '良率',
      decimals: 1,
    },
  };
  const missingResult = validateQuizQuestion(missingNumeric, {
    docs: missing.docs,
    chunks: missing.chunks,
    scopeDocIds: ['doc-x'],
  });
  assert.equal(missingResult.passed, false);
  assert.equal(missingResult.disposition, 'blocked');
  assert.equal(checkOf(missingResult, 'conditions').status, 'fail');
  assert.equal(checkOf(missingResult, 'conditions').issue, 'missing_premise');
  assert.match(checkOf(missingResult, 'conditions').detail, /投入总数/);

  const missingConditional = {
    id: 'q-missing-cond',
    type: 'conditional',
    difficulty: 'medium',
    stem: '当“温度升高”时，良率写成什么？',
    options: [],
    answer: -1,
    answerText: '条件未定义',
    explanation: '当温度升高时，良率会变化。',
    citation: makeCitation(1, missing.doc, missing.chunk, '当前批次记录良品数 447 件，测得良率 44.7%。'),
    sourceQuote: '当前批次记录良品数 447 件，测得良率 44.7%。',
    conditions: ['投入总数'],
  };
  const missingCondResult = validateQuizQuestion(missingConditional, {
    docs: missing.docs,
    chunks: missing.chunks,
    scopeDocIds: ['doc-x'],
  });
  assert.equal(missingCondResult.disposition, 'blocked');
  assert.equal(checkOf(missingCondResult, 'conditions').issue, 'missing_premise');

  // 2) 计算错误：答案写 45.0%，受控重算应为 44.7%
  const wrongCalc = { ...numeric, id: 'q-wrong-calc', answerText: '45.0%' };
  const wrongCalcResult = validateQuizQuestion(wrongCalc, {
    docs,
    chunks,
    scopeDocIds: ['doc-a', 'doc-b'],
  });
  assert.equal(wrongCalcResult.passed, false);
  assert.equal(wrongCalcResult.disposition, 'blocked');
  assert.equal(checkOf(wrongCalcResult, 'calculation').status, 'fail');
  assert.equal(checkOf(wrongCalcResult, 'calculation').issue, 'calc_mismatch');
  assert.match(checkOf(wrongCalcResult, 'calculation').detail, /44\.7%/);

  // 分母为 0 必须写“条件未定义”，不能写成 0%
  const zeroDen = evaluateQuizCalc(
    { kind: 'ratio_percent', numeratorLabel: '命中', denominatorLabel: '提醒', resultLabel: '命中率', decimals: 1 },
    '提醒 0 条，命中 0 条，命中率为 0%。',
  );
  assert.equal(zeroDen.ok, true);
  assert.equal(zeroDen.value, '条件未定义');
  assert.notEqual(zeroDen.value, '0%');

  // 3) 干扰项重复：同一干扰项出现两次被拦截
  const correctOpt = cloze.options[cloze.answer];
  const others = cloze.options.filter((opt) => opt !== correctOpt);
  const duplicateDraft = {
    ...cloze,
    id: 'q-dup-distractor',
    options: [correctOpt, others[0], others[0], others[1] ?? others[0]],
    answer: 0,
    answerText: correctOpt,
  };
  const duplicateResult = validateQuizQuestion(duplicateDraft, {
    docs,
    chunks,
    scopeDocIds: ['doc-a', 'doc-b'],
  });
  assert.equal(duplicateResult.disposition, 'blocked');
  assert.equal(checkOf(duplicateResult, 'distractors').status, 'fail');
  assert.equal(checkOf(duplicateResult, 'distractors').issue, 'duplicate_distractor');

  // 4) 有歧义：双空挖空题应移入待复核，而不是被当成正常题目
  const amb = buildSingleDocFixture(
    '命中率：命中率是命中数除以全部被提醒的记录数。误报：规则提醒了但复核确认没有问题。漏提醒：复核确认有真实问题但规则没有提醒。未提醒：规则没有提醒的记录。',
  );
  const doubleBlank = {
    id: 'q-amb-cloze',
    type: 'cloze',
    difficulty: 'medium',
    stem: '____：____是命中数除以全部被提醒的记录数。',
    options: ['命中率', '误报', '漏提醒', '未提醒'],
    answer: 0,
    answerText: '命中率',
    explanation: '命中率：命中率是命中数除以全部被提醒的记录数。',
    citation: makeCitation(1, amb.doc, amb.chunk, '命中率：命中率是命中数除以全部被提醒的记录数。'),
    sourceQuote: '命中率：命中率是命中数除以全部被提醒的记录数。',
    conditions: [],
  };
  const doubleBlankResult = validateQuizQuestion(doubleBlank, {
    docs: amb.docs,
    chunks: amb.chunks,
    scopeDocIds: ['doc-x'],
  });
  assert.equal(doubleBlankResult.disposition, 'pending_review');
  assert.equal(checkOf(doubleBlankResult, 'unique_answer').issue, 'ambiguous');
  assert.match(checkOf(doubleBlankResult, 'unique_answer').detail, /挖空数量/);

  // 5) 有歧义：同一术语在原文存在两种不同定义，判断/单选答案不唯一 -> 待复核
  const conflict = buildSingleDocFixture(
    '命中率：命中数除以全部被提醒的记录数。命中率：命中数除以全部真实问题记录数。误报：规则提醒了但复核确认没有问题。漏提醒：复核确认有真实问题但规则没有提醒。',
  );
  const conflictingStatement = '命中率：命中数除以全部被提醒的记录数。';
  const conflictJudge = {
    id: 'q-amb-judge',
    type: 'judge',
    difficulty: 'medium',
    stem: `判断：下面这句话与原文一致吗？“${conflictingStatement}”`,
    options: ['正确', '错误'],
    answer: 0,
    answerText: '正确',
    explanation: conflictingStatement,
    citation: makeCitation(1, conflict.doc, conflict.chunk, conflictingStatement),
    sourceQuote: conflictingStatement,
    conditions: [],
    subject: '命中率',
    statement: conflictingStatement,
  };
  const conflictJudgeResult = validateQuizQuestion(conflictJudge, {
    docs: conflict.docs,
    chunks: conflict.chunks,
    scopeDocIds: ['doc-x'],
  });
  assert.equal(conflictJudgeResult.disposition, 'pending_review');
  assert.equal(checkOf(conflictJudgeResult, 'unique_answer').issue, 'ambiguous');
  assert.match(checkOf(conflictJudgeResult, 'unique_answer').detail, /多种不同说明/);

  const conflictGenerated = generateQuiz({
    docs: conflict.docs,
    chunks: conflict.chunks,
    checkedDocIds: ['doc-x'],
    config: { scope: 'current', count: 3, difficulty: 'medium', types: ['single', 'judge'] },
    now: 11,
  });
  assert.ok(conflictGenerated.pendingReview.length >= 1, '歧义候选题应进入待复核');
  assert.ok(conflictGenerated.pendingReview.every((item) => item.kind === 'pending_review'));
  assert.ok(
    conflictGenerated.pendingReview.some((item) =>
      item.failedChecks.some((check) => check.issue === 'ambiguous'),
    ),
  );
  const pendingIds = new Set(conflictGenerated.pendingReview.map((item) => item.id));
  assert.ok(conflictGenerated.questions.every((question) => !pendingIds.has(question.id)));
  assert.ok(conflictGenerated.questions.every((question) => question.checks.every((c) => c.status !== 'fail')));

  // 6) 来源失效：段落移除、修订变化、资料移除都应移入待复核
  const sourceInvalid = {
    ...positive.questions[0],
    id: 'q-source-invalid',
    citation: { ...positive.questions[0].citation, chunkId: 'chunk-missing' },
  };
  const sourceInvalidResult = validateQuizQuestion(sourceInvalid, {
    docs,
    chunks,
    scopeDocIds: ['doc-a', 'doc-b'],
  });
  assert.equal(sourceInvalidResult.disposition, 'pending_review');
  assert.equal(checkOf(sourceInvalidResult, 'source').status, 'fail');
  assert.equal(checkOf(sourceInvalidResult, 'source').issue, 'source_invalid');

  const staleRevision = {
    ...positive.questions[0],
    id: 'q-stale-revision',
    citation: {
      ...positive.questions[0].citation,
      snapshot: { ...positive.questions[0].citation.snapshot, revisionId: 'rev-old' },
    },
  };
  const staleResult = validateQuizQuestion(staleRevision, {
    docs,
    chunks,
    scopeDocIds: ['doc-a', 'doc-b'],
  });
  assert.equal(staleResult.disposition, 'pending_review');
  assert.equal(checkOf(staleResult, 'source').issue, 'source_invalid');
  assert.match(checkOf(staleResult, 'source').detail, /修订/);
});

function makeWeakTurn(quote) {
  return {
    id: 'turn-weak-1',
    question: '良率怎么随投入总数变化？',
    createdAt: 1700000000000,
    mode: 'local_retrieval',
    hits: [],
    verification: {
      items: [
        {
          id: 'claim-weak-1',
          order: 1,
          text: '良率会随着投入总数变化而变化。',
          kind: 'hypothesis',
          kindLabel: '假设推演',
          status: 'verified',
          statusLabel: '已核验',
          refs: [1],
          checks: [{ key: 'support', label: '原句支撑', status: 'fail', detail: '原句没有给出该推导' }],
          evidence: [
            {
              index: 1,
              docId: 'doc-a',
              docTitle: '热压工艺记录',
              heading: '前提与公式',
              revisionNo: 2,
              quote,
            },
          ],
          conflictEvidence: [],
          missing: ['缺少推导依据'],
          howToFix: ['回到原句核对'],
          incomplete: false,
        },
      ],
      counts: { verified: 0, checking: 0, conflict: 0, withdrawn: 0 },
      refusal: false,
      missing: [],
      howToFix: [],
    },
  };
}

test('R5-1 薄弱段：支持按指定薄弱段出题，失效薄弱段移入待复核并排除在薄弱统计外', () => {
  const { docs, chunks } = buildFixture();
  const turn = makeWeakTurn(RATIO_SENTENCE);
  const segments = collectQuizWeakSegments(docs, chunks, [turn], []);
  assert.equal(segments.length, 1);
  const segment = segments[0];
  assert.equal(segment.valid, true);
  assert.equal(segment.origin, 'weak_record');
  assert.equal(segment.docId, 'doc-a');
  assert.equal(segment.chunkId, 'chunk-a-1');
  assert.ok(segment.quote.includes('良品数 447 件'));

  const generated = generateQuiz({
    docs,
    chunks,
    checkedDocIds: [],
    weakSegments: segments,
    turns: [turn],
    config: {
      scope: 'weak',
      weakSegmentIds: [segment.id],
      count: 2,
      difficulty: 'medium',
      types: ['cloze', 'numeric', 'conditional', 'single', 'judge'],
    },
    now: 20,
  });
  assert.ok(generated.questions.length >= 1, '指定薄弱段应能出题，即使当前未勾选资料');
  assert.ok(generated.questions.every((q) => q.weakSegmentId === segment.id));
  assert.ok(generated.questions.every((q) => q.citation.docId === 'doc-a'));
  assert.ok(generated.questions.every((q) => q.citation.chunkId === 'chunk-a-1'));
  assert.ok(generated.questions.every((q) => q.checks.every((c) => c.status !== 'fail')));
  const numeric = generated.questions.find((q) => q.type === 'numeric');
  assert.ok(numeric);
  assert.equal(numeric.answerText, '44.7%');

  // 错题也可成为薄弱段，且能回指原段落
  const wrongQuiz = {
    ...generated.questions[0],
    id: 'wrong-q-1',
  };
  const wrongAnswer = wrongQuiz.options.length
    ? (wrongQuiz.answer + 1) % wrongQuiz.options.length
    : '错误答案';
  const attempt = {
    id: 'attempt-weak-1',
    createdAt: 100,
    questions: [wrongQuiz],
    answers: [wrongAnswer],
    submitted: true,
    provenance: 'local_compose',
  };
  const wrongSegments = collectQuizWeakSegments(docs, chunks, [], [attempt]);
  assert.ok(wrongSegments.some((item) => item.origin === 'wrong_answer' && item.valid));

  // 来源失效的薄弱段：不出可答题，移入待复核，且不计入薄弱统计
  const missingSegments = collectQuizWeakSegments([], [], [turn], []);
  assert.equal(missingSegments[0].valid, false);
  assert.equal(missingSegments[0].reason, '来源资料已移除');
  const missingGenerated = generateQuiz({
    docs: [],
    chunks: [],
    weakSegments: missingSegments,
    turns: [turn],
    config: {
      scope: 'weak',
      weakSegmentIds: [missingSegments[0].id],
      count: 3,
      difficulty: 'medium',
      types: ['cloze', 'numeric'],
    },
    now: 21,
  });
  assert.equal(missingGenerated.questions.length, 0);
  assert.equal(missingGenerated.pendingReview.length, 1);
  assert.equal(missingGenerated.pendingReview[0].kind, 'pending_review');
  assert.ok(
    missingGenerated.pendingReview[0].failedChecks.some((check) => check.issue === 'source_invalid'),
  );
  assert.equal(missingGenerated.stats.total, 0, '待复核薄弱段必须排除在薄弱统计外');
  assert.ok(missingGenerated.stats.excludedPending >= 1);

  // 薄弱统计：普通错题计 1；同一题被移入待复核后不再计入
  const statsBefore = buildQuizWeakStats({ attempts: [attempt] });
  assert.equal(statsBefore.total, 1);
  assert.equal(statsBefore.items[0].count, 1);
  const pendingAttemptItem = {
    id: wrongQuiz.id,
    kind: 'pending_review',
    question: wrongQuiz,
    failedChecks: [
      { key: 'unique_answer', label: '答案唯一', status: 'fail', detail: '歧义', issue: 'ambiguous' },
    ],
    createdAt: 101,
  };
  const statsAfter = buildQuizWeakStats({ attempts: [attempt], pendingReview: [pendingAttemptItem] });
  assert.equal(statsAfter.total, 0, '待复核题目不得计入薄弱统计');
  assert.equal(statsAfter.excludedPending, 1);
});

test('R5-1 答案判定：五种题型可作答、数值容差与条件题文本判分正确', () => {
  const { docs, chunks } = buildFixture();
  const result = generateQuiz({
    docs,
    chunks,
    checkedDocIds: ['doc-a', 'doc-b'],
    config: {
      scope: 'current',
      count: 5,
      difficulty: 'medium',
      types: ['cloze', 'single', 'judge', 'numeric', 'conditional'],
    },
    now: 30,
  });
  for (const question of result.questions) {
    assert.equal(initialQuizAnswer(question), ['numeric', 'conditional'].includes(question.type) ? '' : -1);
    assert.equal(isQuizAnswerAnswered(question, initialQuizAnswer(question)), false);
    if (question.options.length > 0) {
      assert.equal(isQuizAnswerCorrect(question, question.answer), true);
      const wrong = (question.answer + 1) % question.options.length;
      assert.equal(isQuizAnswerCorrect(question, wrong), false);
      assert.equal(isQuizAnswerAnswered(question, wrong), true);
    } else {
      assert.equal(isQuizAnswerCorrect(question, question.answerText), true);
      assert.equal(isQuizAnswerCorrect(question, ''), false);
      assert.equal(isQuizAnswerAnswered(question, question.answerText), true);
      assert.equal(isQuizAnswerCorrect(question, '完全错误'), false);
    }
  }
  const numeric = result.questions.find((q) => q.type === 'numeric');
  assert.equal(isQuizAnswerCorrect(numeric, '44.7%'), true);
  assert.equal(isQuizAnswerCorrect(numeric, '44.7'), true);
  assert.equal(isQuizAnswerCorrect(numeric, '44.7％'), true);
  assert.equal(isQuizAnswerCorrect(numeric, '44.8%'), false);
  assert.equal(isQuizAnswerCorrect(numeric, '0.447'), false);
  const conditional = result.questions.find((q) => q.type === 'conditional');
  assert.equal(isQuizAnswerCorrect(conditional, '条件未定义'), true);
  assert.equal(isQuizAnswerCorrect(conditional, ' 条件未定义 '), true);
  assert.equal(isQuizAnswerCorrect(conditional, '0%'), false);
  assert.equal(getQuizQuestionType({ type: undefined, options: ['a', 'b'] }), 'cloze');
  assert.equal(parseConditionalSentence(CONDITIONAL_SENTENCE)?.expected, '条件未定义');
});

test('R5-1 DOM 脱敏：未提交时答案、解析与出处不进入渲染结果，提交后才显示', () => {
  const { docs, chunks } = buildFixture();
  const result = generateQuiz({
    docs,
    chunks,
    checkedDocIds: ['doc-a', 'doc-b'],
    config: {
      scope: 'current',
      count: 5,
      difficulty: 'medium',
      types: ['cloze', 'single', 'judge', 'numeric', 'conditional'],
    },
    now: 40,
  });
  const numeric = result.questions.find((q) => q.type === 'numeric');
  const cloze = result.questions.find((q) => q.type === 'cloze');
  const conditional = result.questions.find((q) => q.type === 'conditional');
  assert.ok(numeric && cloze && conditional);

  const markerQuestion = (question) => ({
    ...question,
    explanation: 'LEAK_EXPLANATION_MARKER_ANSWER',
    citation: {
      ...question.citation,
      docTitle: 'LEAK_DOC_TITLE_MARKER',
      heading: 'LEAK_HEADING_MARKER',
      snapshot: { ...question.citation.snapshot, docTitle: 'LEAK_DOC_TITLE_MARKER' },
    },
  });

  const render = (props) => renderToStaticMarkup(React.createElement(QuizQuestionCard, props));

  // 数值题：未提交时不得出现答案字符串、解析、出处或正确标记
  const numericHtml = render({
    question: markerQuestion(numeric),
    index: 0,
    total: 3,
    answer: '',
    submitted: false,
  });
  assert.equal(numericHtml.includes('44.7%'), false, '题干与 DOM 属性不得提前出现数值答案');
  for (const forbidden of [
    'LEAK_EXPLANATION_MARKER_ANSWER',
    'LEAK_DOC_TITLE_MARKER',
    'LEAK_HEADING_MARKER',
    '参考答案',
    '正确答案',
    '错题解析',
    '原文依据',
    'is-correct',
    'data-answer',
    'data-correct',
  ]) {
    assert.equal(numericHtml.includes(forbidden), false, `未提交 DOM 不应包含 ${forbidden}`);
  }
  assert.ok(numericHtml.includes('placeholder="填写数值结果"'));
  assert.ok(numericHtml.includes('type="text"'));
  assert.ok(numericHtml.includes('value=""'), '输入框初始值必须为空');
  assert.equal(/value="[^"]*44\.7/.test(numericHtml), false);

  const numericSubmittedHtml = render({
    question: markerQuestion(numeric),
    index: 0,
    total: 3,
    answer: '44.7%',
    submitted: true,
    citation: markerQuestion(numeric).citation,
  });
  assert.ok(numericSubmittedHtml.includes('参考答案：44.7%'));
  assert.ok(numericSubmittedHtml.includes('LEAK_EXPLANATION_MARKER_ANSWER'));
  assert.ok(numericSubmittedHtml.includes('LEAK_DOC_TITLE_MARKER'));
  assert.ok(numericSubmittedHtml.includes('is-correct'));

  // 条件题：未提交不得露出“条件未定义”
  const conditionalHtml = render({
    question: markerQuestion(conditional),
    index: 1,
    total: 3,
    answer: '',
    submitted: false,
  });
  assert.equal(conditionalHtml.includes('条件未定义'), false);
  assert.equal(conditionalHtml.includes('参考答案'), false);
  assert.ok(conditionalHtml.includes('placeholder="填写结论"'));

  // 选择题：只标出用户自己的选择，未提交不标正确项，不渲染解析/出处
  const wrongChoice = (cloze.answer + 1) % cloze.options.length;
  const choiceHtml = render({
    question: markerQuestion(cloze),
    index: 2,
    total: 3,
    answer: wrongChoice,
    submitted: false,
  });
  assert.equal(choiceHtml.includes('正确答案'), false);
  assert.equal(choiceHtml.includes('is-correct'), false);
  assert.equal(choiceHtml.includes('LEAK_EXPLANATION_MARKER_ANSWER'), false);
  assert.equal(choiceHtml.includes('LEAK_DOC_TITLE_MARKER'), false);
  assert.equal((choiceHtml.match(/aria-checked="true"/g) ?? []).length, 1, '只有用户当前选择为选中态');
  assert.ok(choiceHtml.includes('is-selected'));

  const untouchedChoiceHtml = render({
    question: markerQuestion(cloze),
    index: 2,
    total: 3,
    answer: -1,
    submitted: false,
  });
  assert.equal(untouchedChoiceHtml.includes('aria-checked="true"'), false);
  assert.equal(untouchedChoiceHtml.includes('is-selected'), false);

  const submittedChoiceHtml = render({
    question: markerQuestion(cloze),
    index: 2,
    total: 3,
    answer: wrongChoice,
    submitted: true,
    citation: markerQuestion(cloze).citation,
  });
  assert.ok(submittedChoiceHtml.includes('正确答案'));
  assert.ok(submittedChoiceHtml.includes('错题解析 · 原文依据'));
  assert.ok(submittedChoiceHtml.includes('is-correct'));
  assert.ok(submittedChoiceHtml.includes('is-wrong'));
  assert.ok(submittedChoiceHtml.includes('你的选择'));

  // 组件与幕布源码不引入答案类 DOM 属性；出处仅在提交后解析传入
  const cardSrc = read('src/components/QuizQuestionCard.ts');
  const overlaySrc = read('src/components/QuizOverlay.tsx');
  assert.equal(/data-(?:answer|correct)/i.test(cardSrc + overlaySrc), false);
  assert.ok(overlaySrc.includes('submitted={quiz.submitted}'));
  assert.ok(overlaySrc.includes('quiz.submitted ? citationOf('));
  assert.ok(cardSrc.includes('const citation = submitted ? props.citation ?? question.citation : undefined;'));
});

test('V2.6.1 UX-6：自测参考答案走 renderText 渲染公式，且离线过滤脱离上下文的机械数值与条件坏题', () => {
  // 1) QuizQuestionCard 参考答案必须走 renderText（避免 $0 \ne p_X p_Y$ 源码外露）
  const renderedTokens = [];
  const mathQ = {
    id: 'q-math-ref',
    type: 'conditional',
    difficulty: 'medium',
    stem: '当独立条件成立时，联合分布满足什么等式？',
    options: [],
    answer: -1,
    answerText: '立刻出现 $0 \\ne p_X p_Y$',
    explanation: '说明独立性不成立。',
    citation: { index: 1, chunkId: 'c1', docId: 'd1', docTitle: '概率论', heading: '二维分布', text: '原文' },
    checks: [],
  };
  const html = renderToStaticMarkup(
    React.createElement(QuizQuestionCard, {
      question: mathQ,
      index: 0,
      total: 1,
      answer: '不独立',
      submitted: true,
      renderText: (text) => {
        renderedTokens.push(text);
        return React.createElement('span', { 'data-rendered-math': '1' }, text);
      },
    }),
  );
  assert.ok(renderedTokens.includes('立刻出现 $0 \\ne p_X p_Y$'), '参考答案必须经过 renderText');
  assert.ok(html.includes('data-rendered-math="1"'));

  // 2) 离线规则出题过滤「不放回依次取是多少件」与「该格对应行和与列和均大于 0 -> 立刻出现 $0 \ne p_X p_Y$」
  const doc = makeDoc('doc-prob-bad', '概率论讲义', 'rev-p1', 1);
  const text = [
    '例 1：100 件产品含 10 件次品，不放回依次取 3 件，求次品数分布。',
    '当该格对应行和与列和均大于 0 时，立刻出现 $0 \\ne p_X p_Y$。',
    '样本空间是指随机试验所有可能结果组成的集合，记为 Ω。',
  ].join('\n');
  const chunk = makeChunk('c-prob-bad', 'doc-prob-bad', 0, '基础', text, ['样本空间']);
  const generated = generateQuiz({
    docs: [doc],
    chunks: [chunk],
    checkedDocIds: ['doc-prob-bad'],
    config: { scope: 'current', count: 5, difficulty: 'medium', types: ['numeric', 'conditional', 'cloze'] },
    now: 50,
  });
  assert.equal(
    generated.questions.some((q) => q.stem.includes('不放回依次取')),
    false,
    '不得生成脱上下文抽样坏数值题',
  );
  assert.equal(
    generated.questions.some((q) => q.stem.includes('该格对应行和与列和')),
    false,
    '不得生成指代不明或含裸 LaTeX 答案的坏条件题',
  );
});

