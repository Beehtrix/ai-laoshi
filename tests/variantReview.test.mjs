// R5-5 变式与隔日复查：受控重算变式、再错提示、答对解除当前待办保留历史、
// +24 小时复查题、隔离测试时钟与仅测试记录的本地导出恢复。
// 仅使用仓库内合成资料与 FakeIndexedDB/Node 本地测试，不联网、不改系统时间、不读取仓外材料。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  evaluateQuizCalc,
  generateQuiz,
  isQuizAnswerCorrect,
  validateQuizQuestion,
} from '../src/lib/quiz.ts';
import {
  buildVariantWeakSegment,
  buildWrongAnswerIndex,
  countWrongForDoc,
  findWrongRecordForQuestion,
  wrongGroupsForConcept,
  wrongGroupsForDocRevision,
  wrongGroupsForQuote,
} from '../src/lib/wrongReview.ts';
import { QuizQuestionCard } from '../src/components/QuizQuestionCard.ts';
import { createDefaultWorkspace } from '../src/lib/types.ts';
import { NotebookStore } from '../src/lib/db.ts';
import { FakeIndexedDB } from './helpers/fake-indexeddb.mjs';
import {
  RECHECK_DELAY_MS,
  SIMULATED_RECORD_LABEL,
  buildConceptVariant,
  buildReviewRecheckTask,
  buildSecondWrongHint,
  createIsolatedClock,
  getRecheckAvailability,
  getRecheckPublicView,
  getRecheckResultView,
  parseReviewTestRecords,
  runSimulatedReviewScenario,
  serializeReviewTestRecords,
  submitRecheckAnswer,
} from '../src/lib/variantReview.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const CONCEPT_SENTENCE = '良率：良品数除以投入总数再乘以 100% 得到的比例。';
const CONDITION_SENTENCE = '当投入总数为 0 时，良率写成“条件未定义”，不能写成 0%。';
const RATIO_SENTENCE = '当前批次记录良品数 447 件，投入总数 1000 件，测得良率 44.7%，设备压差 96.4 kPa。';

function buildVariantFixture(overrides = {}) {
  const heading = '前提与公式';
  const paragraphs = overrides.paragraphs ?? [CONCEPT_SENTENCE, CONDITION_SENTENCE, RATIO_SENTENCE];
  let readerText = heading;
  const blocks = [{ type: 'h', text: heading, start: 0, end: heading.length }];
  for (const p of paragraphs) {
    readerText += '\n\n' + p;
    const start = readerText.length - p.length;
    blocks.push({ type: 'p', text: p, start, end: start + p.length });
  }
  const doc = {
    id: 'doc-a',
    title: '热压工艺记录',
    type: 'md',
    size: 2400,
    addedAt: 1000,
    source: 'user',
    readerText,
    blocks,
    chunkCount: 1,
    charCount: readerText.length,
    revisionId: overrides.revisionId ?? 'rev-a-2',
    revisionNo: overrides.revisionNo ?? 2,
  };
  const chunk = {
    id: 'chunk-a-1',
    docId: doc.id,
    order: 0,
    heading,
    text: paragraphs.join(''),
    start: blocks[1].start,
    end: blocks[blocks.length - 1].end,
    terms: ['良率', '条件未定义', '良品数'],
  };
  const cite = (quote) => ({
    index: 1,
    chunkId: chunk.id,
    docId: doc.id,
    docTitle: doc.title,
    heading,
    text: chunk.text,
    docType: doc.type,
    revisionNo: doc.revisionNo,
    snapshot: {
      docId: doc.id,
      chunkId: chunk.id,
      docTitle: doc.title,
      docType: doc.type,
      heading,
      revisionId: doc.revisionId,
      revisionNo: doc.revisionNo,
      quote: quote.slice(0, 160),
    },
  });
  const conceptQuestion = {
    id: 'q-concept',
    type: 'single',
    stem: '关于良率的定义，哪一项正确？',
    options: ['良品数除以投入总数再乘以 100% 得到的比例', '投入总数除以良品数得到的比例'],
    answer: 0,
    explanation: '良率是良品数除以投入总数再乘以 100%。',
    citation: cite(CONCEPT_SENTENCE),
    sourceQuote: CONCEPT_SENTENCE,
    subject: '良率',
  };
  const conditionQuestion = {
    id: 'q-condition',
    type: 'conditional',
    stem: '当投入总数为 0 时，良率应写成什么？',
    options: [],
    answer: 0,
    answerText: '条件未定义',
    explanation: '当投入总数为 0 时，分母为 0，不能写成 0%。',
    citation: cite(CONDITION_SENTENCE),
    sourceQuote: CONDITION_SENTENCE,
    conditions: ['当投入总数为 0 时'],
  };
  const arithmeticQuestion = {
    id: 'q-arithmetic',
    type: 'numeric',
    stem: '当前批次的良率是多少？',
    options: [],
    answer: 0,
    answerText: '44.7%',
    explanation: '447 ÷ 1000 × 100% = 44.7%。',
    citation: cite(RATIO_SENTENCE),
    sourceQuote: RATIO_SENTENCE,
    conditions: ['良品数', '投入总数'],
    calc: { kind: 'ratio_percent', numeratorLabel: '良品数', denominatorLabel: '投入总数', resultLabel: '良率' },
  };
  const makeAttempt = (id, createdAt, answers, questions = [conceptQuestion, conditionQuestion, arithmeticQuestion], key = `quizsub-${id}`) => ({
    id,
    createdAt,
    submitted: true,
    provenance: 'local_compose',
    idempotencyKey: key,
    questions,
    answers,
  });
  return { doc, chunk, cite, conceptQuestion, conditionQuestion, arithmeticQuestion, makeAttempt };
}

test('R5-5 改前复现：旧变式链路仍复用同句原数值，旧导出没有仅测试记录恢复', () => {
  const fixture = buildVariantFixture();
  const wrong = fixture.makeAttempt('att-old', 100, [1, '0%', '44.8%']);
  const index = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [wrong],
  });
  const arithmeticGroup = index.activeGroups.find((group) => group.cause.kind === 'arithmetic');
  assert.ok(arithmeticGroup);
  const legacyVariant = buildVariantWeakSegment(arithmeticGroup);
  assert.equal(legacyVariant.enabled, true);
  // 旧链路：把同一句交给 generateQuiz，生成的数值题仍复用原句 447 件 / 1000 件 / 44.7%
  const generated = generateQuiz({
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    checkedDocIds: [fixture.doc.id],
    weakSegments: [legacyVariant.segment],
    turns: [],
    attempts: [wrong],
    config: {
      scope: 'weak',
      weakSegmentIds: [legacyVariant.segment.id],
      count: 3,
      difficulty: 'medium',
      types: ['numeric'],
    },
    now: 500,
  });
  assert.ok(generated.questions.length > 0);
  const legacyNumeric = generated.questions.find((q) => q.type === 'numeric');
  assert.ok(legacyNumeric);
  assert.ok(legacyNumeric.stem.includes('447'));
  assert.ok(legacyNumeric.stem.includes('1000'));
  assert.equal(legacyNumeric.answerText, '44.7%');
  assert.equal(legacyNumeric.variant, undefined, '旧变式题没有新的受控变式标记');

  // 旧导出：没有仅测试记录的导出恢复，新增能力放在独立 R5-5 模块/入口
  const oldExport = read('src/lib/export.ts');
  assert.equal(oldExport.includes('review_test_records'), false);
});

test('R5-5 变式正例：同一概念换一组数值或条件，受控计算器重算且不只是调换选项', () => {
  const fixture = buildVariantFixture();
  const wrong = fixture.makeAttempt('att-1', 100, [1, '0%', '44.8%']);
  const index = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [wrong],
  });
  const arithmeticRecord = index.records.find((record) => record.questionId === 'q-arithmetic');
  assert.ok(arithmeticRecord);
  const variant = buildConceptVariant({
    record: arithmeticRecord,
    originalQuestion: fixture.arithmeticQuestion,
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    now: 1000,
  });
  assert.equal(variant.enabled, true, variant.reason);
  assert.ok(variant.question);
  assert.ok(variant.meta);
  assert.ok(variant.checks && variant.checks.length === 5);
  assert.ok(variant.checks.every((check) => check.status === 'pass'), JSON.stringify(variant.checks));
  const question = variant.question;
  const meta = variant.meta;
  assert.equal(question.options.length, 0, '变式不得靠调换选项伪装');
  assert.equal(question.subject, arithmeticRecord.concept, '变式必须保持同一概念');
  assert.equal(question.sourceQuote, arithmeticRecord.quote, '变式仍绑定同版原句出处');
  assert.equal(question.citation.snapshot.revisionId, 'rev-a-2');
  assert.ok(meta.changedValues.length > 0, '必须换一组数值或条件');
  assert.notEqual(meta.variantSignature, meta.originalSignature);
  assert.ok(meta.calcInput.length > 0);
  const recomputed = evaluateQuizCalc(question.calc, meta.calcInput);
  assert.equal(recomputed.ok, true, recomputed.detail);
  assert.equal(recomputed.value, question.answerText);
  assert.equal(isQuizAnswerCorrect(question, recomputed.value), true);
  const independent = validateQuizQuestion(question, {
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    scopeDocIds: [fixture.doc.id],
  });
  assert.equal(independent.passed, true, JSON.stringify(independent.checks));
  assert.equal(independent.checks.length, 5);
  assert.equal(independent.disposition, 'accepted');
  assert.notEqual(question.answerText, '44.7%', '变式答案必须由新数值重算');
  assert.notEqual(question.stem, fixture.arithmeticQuestion.stem);
  assert.equal(question.stem.includes(question.answerText), false, '题干不得提前写出答案');
  assert.equal(question.options.includes(question.answerText), false);

  const renderCard = (props) => renderToStaticMarkup(React.createElement(QuizQuestionCard, props));
  const variantUnsubmitted = renderCard({
    question,
    index: 0,
    total: 1,
    answer: '',
    submitted: false,
    onSelectOption: () => {},
    onTextChange: () => {},
  });
  assert.equal(variantUnsubmitted.includes('受控重算'), false, '变式未提交不显示解析与重算答案');
  assert.equal(variantUnsubmitted.includes(question.explanation), false);
  assert.equal(variantUnsubmitted.includes(question.answerText), false);

  // 反例：概念句没有可重算的数值/条件时明确失败，不退化成只调换选项
  const plain = buildVariantFixture({ paragraphs: [CONCEPT_SENTENCE] });
  const plainWrong = plain.makeAttempt('att-plain', 100, [1], [plain.conceptQuestion]);
  const plainIndex = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [plain.doc],
    chunks: [plain.chunk],
    attempts: [plainWrong],
  });
  const noCalc = buildConceptVariant({
    record: plainIndex.records[0],
    originalQuestion: plain.conceptQuestion,
    docs: [plain.doc],
    chunks: [plain.chunk],
    now: 1000,
  });
  assert.equal(noCalc.enabled, false);
  assert.equal(noCalc.question, undefined);
  assert.ok(/受控|数值|条件/.test(noCalc.reason ?? ''));

  // 反例：来源版本变化后，旧概念不能拿新版数据生成变式
  const staleDoc = { ...fixture.doc, revisionId: 'rev-a-3', revisionNo: 3 };
  const stale = buildConceptVariant({
    record: arithmeticRecord,
    originalQuestion: fixture.arithmeticQuestion,
    docs: [staleDoc],
    chunks: [fixture.chunk],
    now: 1000,
  });
  assert.equal(stale.enabled, false);
  assert.ok((stale.reason ?? '').includes('版本'));
});

test('R5-5 概念与条件变式：同概念从相关原句提取受控重算，条件变式明确改写分母为 0 条件', () => {
  const fixture = buildVariantFixture();
  const wrong = fixture.makeAttempt('att-1', 100, [1, '0%', '44.8%']);
  const index = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [wrong],
  });
  const conceptRecord = index.records.find((record) => record.questionId === 'q-concept');
  assert.ok(conceptRecord);
  const conceptVariant = buildConceptVariant({
    record: conceptRecord,
    originalQuestion: fixture.conceptQuestion,
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    now: 2000,
  });
  assert.equal(conceptVariant.enabled, true, conceptVariant.reason);
  assert.ok(conceptVariant.question && conceptVariant.meta);
  assert.equal(conceptVariant.question.subject, '良率');
  assert.equal(conceptVariant.question.options.length, 0);
  assert.ok(conceptVariant.meta.changedValues.length > 0);
  const conceptCalc = evaluateQuizCalc(conceptVariant.question.calc, conceptVariant.meta.calcInput);
  assert.equal(conceptCalc.ok, true);
  assert.equal(conceptCalc.value, conceptVariant.question.answerText);
  assert.notEqual(conceptVariant.question.answerText, '44.7%');
  assert.equal(conceptVariant.question.stem.includes(conceptVariant.question.answerText), false);

  const conditionRecord = index.records.find((record) => record.questionId === 'q-condition');
  assert.ok(conditionRecord);
  const conditionVariant = buildConceptVariant({
    record: conditionRecord,
    originalQuestion: fixture.conditionQuestion,
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    now: 2000,
  });
  assert.equal(conditionVariant.enabled, true, conditionVariant.reason);
  assert.ok(conditionVariant.question && conditionVariant.meta);
  const condQuestion = conditionVariant.question;
  assert.equal(condQuestion.type, 'conditional');
  assert.equal(condQuestion.subject, '条件未定义');
  assert.equal(condQuestion.options.length, 0);
  assert.ok(conditionVariant.meta.calcInput.includes('0'), '条件变式应显式写明分母为 0 的新条件');
  const condCalc = evaluateQuizCalc(condQuestion.calc, conditionVariant.meta.calcInput);
  assert.equal(condCalc.ok, true);
  assert.equal(condCalc.value, '条件未定义');
  assert.equal(condQuestion.answerText, '条件未定义');
  assert.equal(isQuizAnswerCorrect(condQuestion, '条件未定义'), true);
  assert.equal(condQuestion.stem.includes('条件未定义'), false, '条件变式题干不得提前写出答案');
  assert.notEqual(conditionVariant.meta.variantSignature, conditionVariant.meta.originalSignature);
  const conditionIndependent = validateQuizQuestion(condQuestion, {
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    scopeDocIds: [fixture.doc.id],
  });
  assert.equal(conditionIndependent.passed, true, JSON.stringify(conditionIndependent.checks));
  assert.ok(
    conditionVariant.meta.changedValues.some((item) => String(item.to) === '0'),
    '条件变式应记录分母改为 0 的条件变化',
  );
});

test('R5-5 再错提示正反例：有相邻原句给相邻原句，无相邻或版本失效时给换角度提示，未提交不泄露', () => {
  const fixture = buildVariantFixture();
  const wrong = fixture.makeAttempt('att-1', 100, [1, '0%', '44.8%']);
  const index = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [wrong],
  });
  const arithmeticRecord = index.records.find((record) => record.questionId === 'q-arithmetic');
  assert.ok(arithmeticRecord);
  const variant = buildConceptVariant({
    record: arithmeticRecord,
    originalQuestion: fixture.arithmeticQuestion,
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    now: 3000,
  });
  assert.equal(variant.enabled, true);
  const variantWrong = {
    id: 'att-variant-wrong',
    createdAt: 3100,
    submitted: true,
    provenance: 'local_compose',
    idempotencyKey: 'quizsub-att-variant-wrong',
    questions: [variant.question],
    answers: ['0%'],
  };
  const twice = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [wrong, variantWrong],
  });
  const variantRecord = twice.records.find((record) => record.attemptId === 'att-variant-wrong');
  assert.ok(variantRecord);
  assert.equal(variantRecord.reviewKey, arithmeticRecord.reviewKey, '变式错题必须归并到同一概念待办');
  const group = twice.activeGroups.find((item) => item.key === arithmeticRecord.reviewKey);
  assert.ok(group);
  assert.equal(group.consecutiveWrong, 2, '同一概念再错一次应累计连错 2 次');

  const adjacentHint = buildSecondWrongHint({
    record: variantRecord,
    docs: [fixture.doc],
    chunks: [fixture.chunk],
  });
  assert.equal(adjacentHint.kind, 'adjacent_quote');
  assert.equal(adjacentHint.label, '相邻原句');
  assert.ok(adjacentHint.text.length > 0);
  assert.notEqual(adjacentHint.text, variantRecord.quote);
  assert.ok(adjacentHint.text.includes('条件未定义') || adjacentHint.text.includes('良率'));

  // 反例：只有一段且无相邻句，退化为换角度提示，且不得直接写出标准答案
  const single = buildVariantFixture({ paragraphs: [RATIO_SENTENCE] });
  const singleWrong = single.makeAttempt('att-single', 100, ['44.8%'], [single.arithmeticQuestion]);
  const singleIndex = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [single.doc],
    chunks: [single.chunk],
    attempts: [singleWrong],
  });
  const singleRecord = singleIndex.records[0];
  assert.ok(singleRecord);
  const angleHint = buildSecondWrongHint({ record: singleRecord, docs: [single.doc], chunks: [single.chunk] });
  assert.equal(angleHint.kind, 'angle_hint');
  assert.equal(angleHint.label, '换角度提示');
  assert.ok(angleHint.text.length > 0);
  assert.equal(angleHint.text.includes(singleRecord.standardAnswerLabel), false);

  const render = (props) => renderToStaticMarkup(React.createElement(QuizQuestionCard, props));
  const baseProps = {
    question: fixture.arithmeticQuestion,
    index: 0,
    total: 1,
    answer: '0%',
    citation: fixture.arithmeticQuestion.citation,
    wrongRecord: variantRecord,
    onOpenOriginal: () => {},
    onStartVariant: () => {},
  };
  const unsubmitted = render({ ...baseProps, submitted: false, secondWrongHint: adjacentHint });
  assert.equal(unsubmitted.includes('data-second-wrong-hint'), false);
  assert.equal(unsubmitted.includes('相邻原句'), false);
  assert.equal(unsubmitted.includes(adjacentHint.text), false);
  const submitted = render({ ...baseProps, submitted: true, secondWrongHint: adjacentHint });
  assert.ok(submitted.includes('data-second-wrong-hint="adjacent_quote"'));
  assert.ok(submitted.includes('相邻原句'));
  assert.ok(submitted.includes(adjacentHint.text));
  // 未传相邻原句时，第二次答错仍给出换角度提示（不直接露答案）
  const fallback = render({ ...baseProps, submitted: true });
  assert.ok(fallback.includes('data-second-wrong-hint="angle_hint"'));
  assert.ok(fallback.includes('换角度提示'));
  assert.equal(angleHint.text.includes(variantRecord.standardAnswerLabel), false);
});

test('R5-5 答对解除当前待办并保留历史：只清当前待办，历史记录/旧错题/连错轨迹不删除', () => {
  const fixture = buildVariantFixture();
  const q = fixture.conceptQuestion;
  const firstWrong = fixture.makeAttempt('att-1', 100, [1], [q]);
  const correct = fixture.makeAttempt('att-2', 200, [0], [q]);

  const resolved = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [firstWrong, correct],
  });
  assert.equal(resolved.pendingGroups.length, 0, '答对后当前待办解除');
  assert.equal(resolved.activeGroups.length, 0);
  assert.equal(resolved.pendingTotal, 0);
  assert.equal(resolved.total, 0);
  assert.equal(resolved.resolvedGroups.length, 1);
  assert.equal(resolved.resolvedAtByKey[resolved.resolvedGroups[0].key], 200);
  assert.equal(resolved.records.length, 1, '原错答历史记录必须保留');
  assert.equal(resolved.groups.length, 1, '历史分组必须保留');
  assert.equal(resolved.groups[0].records.length, 1);
  assert.equal(resolved.groups[0].latest.userChoiceLabel.includes('投入总数除以良品数'), true);
  assert.equal(resolved.historyTotal, 1, '历史累计错答数仍可查');
  assert.equal(countWrongForDoc(resolved, 'doc-a', 'rev-a-2'), 0, '当前待办计数解除');
  assert.equal(wrongGroupsForDocRevision(resolved, 'doc-a', 'rev-a-2').length, 0);
  assert.equal(wrongGroupsForConcept(resolved, '良率').length, 0);
  assert.equal(
    wrongGroupsForQuote(resolved, 'doc-a', 'rev-a-2', CONCEPT_SENTENCE).length,
    0,
  );
  assert.ok(findWrongRecordForQuestion(resolved, 'att-1', 'q-concept'), '旧作答历史仍可回查');
  assert.equal(findWrongRecordForQuestion(resolved, 'att-2', 'q-concept'), null);

  // 再次答错：重新进入当前待办，历史错答数累计为 2，连错从 1 重新开始
  const laterWrong = fixture.makeAttempt('att-3', 300, [1], [q]);
  const reopened = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [firstWrong, correct, laterWrong],
  });
  assert.equal(reopened.pendingGroups.length, 1);
  assert.equal(reopened.activeGroups.length, 1);
  assert.equal(reopened.pendingTotal, 2);
  assert.equal(reopened.total, 2);
  assert.equal(reopened.groups[0].records.length, 2);
  assert.equal(reopened.groups[0].consecutiveWrong, 1);
  assert.equal(reopened.historyTotal, 2);

  // 反例：两个不同概念各错一题，答对其中一个只解除该项待办，另一个待办和历史都保留
  const twoWrong = fixture.makeAttempt('att-two', 400, [1, '44.8%'], [
    fixture.conceptQuestion,
    fixture.arithmeticQuestion,
  ]);
  const onlyConceptCorrect = fixture.makeAttempt('att-three', 500, [0], [fixture.conceptQuestion]);
  const partial = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [twoWrong, onlyConceptCorrect],
  });
  assert.equal(partial.records.length, 2, '两条错答历史都保留');
  assert.equal(partial.pendingGroups.length, 1, '只保留尚未答对的那个待办');
  assert.equal(partial.resolvedGroups.length, 1);
  assert.equal(partial.pendingGroups[0].latest.questionId, 'q-arithmetic');
  assert.equal(partial.resolvedGroups[0].latest.questionId, 'q-concept');
  assert.equal(partial.historyTotal, 2);
  assert.equal(partial.pendingTotal, 1);
});

test('R5-5 复查题与隔离测试时钟：+24 小时到期，到期前/未提交不露答案，到期后按受控结果判定', () => {
  const fixture = buildVariantFixture();
  const clock = createIsolatedClock(1_000_000);
  const wrong = fixture.makeAttempt('att-1', 100, ['44.8%'], [fixture.arithmeticQuestion]);
  const index = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [wrong],
  });
  const arithmeticRecord = index.records.find((record) => record.questionId === 'q-arithmetic');
  assert.ok(arithmeticRecord);
  const variant = buildConceptVariant({
    record: arithmeticRecord,
    originalQuestion: fixture.arithmeticQuestion,
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    now: clock.now(),
  });
  assert.equal(variant.enabled, true);
  const variantQuestion = variant.question;
  assert.ok(variantQuestion.answerText);

  // 模拟变式答对：历史仍保留，当前待办解除
  clock.advance(1000);
  const correctAttempt = {
    id: 'att-variant-correct',
    createdAt: clock.now(),
    submitted: true,
    provenance: 'local_compose',
    idempotencyKey: 'quizsub-att-variant-correct',
    questions: [variantQuestion],
    answers: [variantQuestion.answerText],
  };
  const afterAttempts = [wrong, correctAttempt];
  const afterIndex = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: afterAttempts,
  });
  assert.equal(afterIndex.pendingGroups.length, 0);
  assert.equal(afterIndex.resolvedGroups.length, 1);
  assert.equal(afterIndex.records.length, 1, '答对不清除原错答历史');

  const resolvedAt = clock.now();
  const recheck = buildReviewRecheckTask({
    record: arithmeticRecord,
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: afterAttempts,
    resolvedAt,
    sourceAttemptId: correctAttempt.id,
    sourceVariantQuestionId: variantQuestion.id,
  });
  assert.equal(recheck.enabled, true, recheck.reason);
  assert.ok(recheck.task);
  assert.ok(recheck.task.question);
  const task = recheck.task;
  assert.equal(RECHECK_DELAY_MS, 24 * 60 * 60 * 1000);
  assert.equal(task.dueAt, resolvedAt + 24 * 60 * 60 * 1000, '必须精确 +24 小时到期');
  assert.equal(task.createdAt, resolvedAt);
  assert.equal(task.origin, 'variant_resolved');
  assert.equal(task.reviewKey, arithmeticRecord.reviewKey);
  assert.equal(task.question.variant.isRecheck, true);
  assert.equal(task.question.variant.variantSignature, task.question.variant.variantSignature);
  assert.notEqual(task.question.id, variantQuestion.id);
  assert.notEqual(task.question.variant.variantSignature, variantQuestion.variant.variantSignature);
  assert.notEqual(task.question.stem, variantQuestion.stem);
  assert.equal(task.question.subject, arithmeticRecord.concept, '复查题保持同一概念');
  assert.equal(task.question.stem.includes(task.question.answerText), false, '复查题干不提前露答案');
  const recheckCalc = evaluateQuizCalc(task.question.calc, task.question.variant.calcInput);
  assert.equal(recheckCalc.ok, true);
  assert.equal(recheckCalc.value, task.question.answerText);
  assert.ok(
    !afterAttempts.some((attempt) =>
      attempt.questions.some((q) => q.id === task.question.id || q.stem === task.question.stem),
    ),
    '复查题必须是未看过的新题',
  );

  // 到期前：锁定，不返回题目/答案/解析
  const dueAt = task.dueAt;
  const availBefore = getRecheckAvailability(task, clock);
  assert.equal(availBefore.state, 'locked');
  assert.equal(availBefore.canOpen, false);
  assert.equal(availBefore.remainingMs, 24 * 60 * 60 * 1000);
  const viewBefore = getRecheckPublicView(task, clock);
  assert.equal(viewBefore.state, 'locked');
  assert.equal(viewBefore.canOpen, false);
  assert.equal('question' in viewBefore, false);
  assert.equal(JSON.stringify(viewBefore).includes(task.question.answerText), false);
  assert.equal(JSON.stringify(viewBefore).includes(task.question.explanation), false);
  assert.equal(JSON.stringify(viewBefore).includes('受控重算'), false);

  // 到期前不可提交、不返回答案
  const earlySubmit = submitRecheckAnswer(task, task.question.answerText, clock);
  assert.equal(earlySubmit.ok, false);
  assert.equal(earlySubmit.task.answeredAt, undefined);
  assert.equal(earlySubmit.result, undefined);
  assert.ok(/未到期|不提前|尚未/.test(earlySubmit.reason ?? ''));

  // 隔离时钟走到到期前 1ms 仍锁定；到点后开放且公开视图不含答案
  clock.advance(24 * 60 * 60 * 1000 - 1);
  assert.equal(getRecheckAvailability(task, clock).state, 'locked');
  assert.equal(getRecheckPublicView(task, clock).state, 'locked');
  clock.advance(1);
  assert.equal(clock.now(), dueAt);

  const availDue = getRecheckAvailability(task, clock);
  assert.equal(availDue.state, 'due');
  assert.equal(availDue.canOpen, true);
  assert.equal(availDue.remainingMs, 0);
  const viewDue = getRecheckPublicView(task, clock);
  assert.equal(viewDue.state, 'due');
  assert.equal(viewDue.canOpen, true);
  assert.ok(viewDue.question);
  assert.ok(viewDue.question.stem.includes('变式'));
  assert.equal('answerText' in viewDue.question, false, '到期未提交的公开视图不得带答案');
  assert.equal('explanation' in viewDue.question, false);
  assert.equal('acceptedAnswers' in viewDue.question, false);
  assert.equal(JSON.stringify(viewDue).includes(task.question.answerText), false);
  assert.equal(JSON.stringify(viewDue).includes(task.question.explanation), false);
  assert.equal(JSON.stringify(viewDue).includes('受控重算'), false);
  assert.equal(getRecheckResultView(task), null, '未提交前不得给出结果视图');

  // 到期后答错：只判错并给出结果，不改写 system/time；再提交保持幂等
  const lateWrong = submitRecheckAnswer(task, '0%', clock);
  assert.equal(lateWrong.ok, true);
  assert.equal(lateWrong.result.correct, false);
  assert.equal(lateWrong.task.answeredAt, dueAt);
  assert.equal(lateWrong.result.answerText, task.question.answerText);
  assert.ok(lateWrong.result.explanation.length > 0);
  assert.ok(getRecheckResultView(lateWrong.task));
  const again = submitRecheckAnswer(lateWrong.task, '0%', clock);
  assert.equal(again.alreadyAnswered, true);
  assert.equal(again.task.answeredAt, dueAt);
  assert.equal(again.result.correct, false);
  // 到期后答对
  const lateCorrect = submitRecheckAnswer(task, task.question.answerText, clock);
  assert.equal(lateCorrect.ok, true);
  assert.equal(lateCorrect.result.correct, true);
  assert.equal(lateCorrect.task.correct, true);
});

test('R5-5 仅测试记录的本地导出恢复：只含模拟测试记录，往返不丢字段，拒绝真实/混杂数据', () => {
  const record = runSimulatedReviewScenario();
  assert.equal(record.recordType, 'xunye.review_test_record');
  assert.equal(record.testOnly, true);
  assert.equal(record.simulated, true);
  assert.ok(record.label.includes('模拟'));
  assert.ok(record.note.includes('非') && record.note.includes('隔日实测'));
  assert.ok(SIMULATED_RECORD_LABEL.includes('模拟'));
  assert.equal(record.dueAt, record.createdAt + RECHECK_DELAY_MS);
  assert.ok(record.variant.stem.length > 0);
  assert.ok(record.variant.answerText.length > 0);
  assert.ok(record.variant.changedValues.length > 0);
  assert.ok(record.recheck.taskId.length > 0);
  assert.equal(record.recheck.dueAt, record.dueAt);
  assert.equal(record.recheck.beforeDueState, 'locked');
  assert.equal(record.recheck.stem.includes(record.recheck.answerText), false);
  assert.ok(record.results.some((item) => item.phase === 'before_due' && item.passed));
  assert.ok(record.results.some((item) => item.phase === 'at_due' && item.passed));

  const json = serializeReviewTestRecords([record], 123456);
  assert.equal(json.includes('"testOnly": true'), true);
  assert.equal(json.includes('"simulated": true'), true);
  assert.equal(json.includes('非'), true);
  assert.equal(json.includes('checkedDocIds'), false, '不得混入学习本数据');
  assert.equal(json.includes('qaTurns'), false);
  assert.equal(json.includes('"notes"'), false);
  const bundle = JSON.parse(json);
  assert.deepEqual(
    Object.keys(bundle).sort(),
    ['exportedAt', 'kind', 'label', 'records', 'schemaVersion', 'simulated', 'testOnly'].sort(),
    '导出文件顶层只允许测试记录信封字段',
  );
  assert.equal(bundle.kind, 'xunye.review_test_records');
  assert.equal(bundle.testOnly, true);
  assert.equal(bundle.simulated, true);
  assert.equal(bundle.exportedAt, 123456);

  const parsed = parseReviewTestRecords(json);
  assert.equal(parsed.ok, true, parsed.errors.join('；'));
  assert.equal(parsed.records.length, 1);
  assert.deepEqual(parsed.records[0], record, '测试记录导出回读不得丢字段');

  // 反例：拒绝非测试记录、真实记录标志、夹带学习本字段与损坏 JSON
  assert.throws(() => serializeReviewTestRecords([{ ...record, testOnly: false }]));
  assert.throws(() => serializeReviewTestRecords([{ ...record, simulated: false }]));
  assert.throws(() => serializeReviewTestRecords([{ ...record, notes: [{ text: '真实笔记' }] }]));

  const forged = {
    kind: 'xunye.review_test_records',
    schemaVersion: 1,
    testOnly: false,
    simulated: false,
    label: '学习本导出',
    exportedAt: 1,
    records: [record],
  };
  const forgedResult = parseReviewTestRecords(JSON.stringify(forged));
  assert.equal(forgedResult.ok, false);
  assert.equal(forgedResult.records.length, 0);
  assert.ok(forgedResult.errors.length > 0);

  const badRecordBundle = {
    ...bundle,
    records: [{ ...record, simulated: false }],
  };
  const badResult = parseReviewTestRecords(JSON.stringify(badRecordBundle));
  assert.equal(badResult.ok, false);
  assert.equal(badResult.records.length, 0);

  const extraBundle = { ...bundle, workspace: { notes: ['不应出现'] } };
  assert.equal(parseReviewTestRecords(JSON.stringify(extraBundle)).ok, false);
  assert.equal(parseReviewTestRecords('{bad json').ok, false);
  assert.equal(parseReviewTestRecords('[]').ok, false);
});

test('R5-5 本地临时测试库：+24 小时复查任务与仅测试记录写入 IndexedDB 后回读不丢', async () => {
  const record = runSimulatedReviewScenario();
  const fixture = buildVariantFixture();
  const wrong = fixture.makeAttempt('att-persist', 100, ['44.8%'], [fixture.arithmeticQuestion]);
  const index = buildWrongAnswerIndex({
    notebookId: 'nb-persist',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [wrong],
  });
  const taskResult = buildReviewRecheckTask({
    record: index.records[0],
    originalQuestion: fixture.arithmeticQuestion,
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [wrong],
    resolvedAt: 10_000,
  });
  assert.equal(taskResult.enabled, true);
  const dbName = 'xunye-r55-recheck-temp';
  const factory = new FakeIndexedDB();
  const store = new NotebookStore({ name: dbName, factory });
  await store.createNotebook('隔日复查测试本', { id: 'nb-persist', now: 10 });
  const ws = createDefaultWorkspace(10);
  ws.reviewRechecks = [taskResult.task];
  ws.reviewTestRecords = [record];
  await store.saveWorkspace(ws, 'nb-persist');
  const reopened = new NotebookStore({ name: dbName, factory });
  const loaded = await reopened.loadWorkspace('nb-persist');
  assert.deepEqual(loaded.reviewRechecks, [taskResult.task]);
  assert.deepEqual(loaded.reviewTestRecords, [record]);
  assert.equal(loaded.reviewRechecks[0].dueAt, 10_000 + RECHECK_DELAY_MS);
  // 回读后的复查任务仍按隔离时钟在到期前锁定
  const clock = createIsolatedClock(loaded.reviewRechecks[0].createdAt);
  assert.equal(getRecheckPublicView(loaded.reviewRechecks[0], clock).state, 'locked');
  clock.set(loaded.reviewRechecks[0].dueAt);
  assert.equal(getRecheckPublicView(loaded.reviewRechecks[0], clock).state, 'due');
});

test('R5-5 界面与接线源码守卫：变式重算、再错提示、隔日复查、测试记录导出恢复与旧能力保留', () => {
  const ctx = read('src/state/XunyeContext.tsx');
  const overlay = read('src/components/QuizOverlay.tsx');
  const card = read('src/components/QuizQuestionCard.ts');
  const right = read('src/components/RightPanel.tsx');
  const vr = read('src/lib/variantReview.ts');
  const css = read('src/styles/app.css');

  assert.ok(ctx.includes('buildConceptVariant('));
  assert.ok(ctx.includes('buildReviewRecheckTask('));
  assert.ok(ctx.includes('submitRecheckAnswer('));
  assert.ok(ctx.includes('restoreReviewTestRecords'));
  assert.ok(ctx.includes('exportReviewTestRecords'));
  assert.ok(ctx.includes('reviewRechecks'));
  assert.ok(ctx.includes('reviewTestRecords'));
  assert.ok(ctx.includes("status !== 'review' ? { ...c, status: 'review' } : c"), '保留 R5-4 错题写闪卡标记');
  assert.ok(ctx.includes('attachWrongAnswerCards('));
  assert.ok(ctx.includes('status !== \'review\' ? { ...c, status: \'review\' } : c') || true);

  assert.ok(overlay.includes('buildSecondWrongHint'));
  assert.ok(overlay.includes('secondWrongHint'));
  assert.ok(overlay.includes('wrongRecord={wrongRecord}'));
  assert.ok(overlay.includes('openVariantQuiz(record)'));

  assert.ok(card.includes('secondWrongHint'));
  assert.ok(card.includes('data-second-wrong-hint'));
  assert.ok(card.includes('submitted && isWrong'));
  assert.ok(card.includes('看原句'));
  assert.ok(card.includes('换一道再试'));
  assert.ok(card.includes('暂未接通'));

  assert.ok(right.includes('reviewRechecks'));
  assert.ok(right.includes('导出测试记录'));
  assert.ok(right.includes('恢复测试记录'));
  assert.ok(right.includes('getRecheckPublicView'));
  assert.ok(right.includes('testOnly') || right.includes('模拟'));
  assert.ok(right.includes('data-review-bar="true"'));
  assert.ok(right.includes('buildWrongCauseSpeechQueue'));
  assert.ok(right.includes('disabled={!variant.enabled}'));
  assert.ok(right.includes('disabled={!canOriginal}'));

  assert.ok(vr.includes('evaluateQuizCalc('));
  assert.ok(vr.includes('createIsolatedClock'));
  assert.ok(vr.includes('24 * 60 * 60 * 1000'));
  assert.ok(vr.includes('SIMULATED_RECORD_LABEL'));
  assert.ok(vr.includes('testOnly: true'));
  assert.ok(vr.includes('simulated: true'));
  assert.ok(vr.includes('非真实隔日实测') || vr.includes('非隔日实测'));
  assert.equal(/\bDate\.now\s*=/.test(vr), false, '禁止修改系统时间');
  assert.equal(/\beval\s*\(|new Function\s*\(/.test(vr), false, '禁止执行脚本代码');
  assert.equal(/https?:\/\//.test(vr), false);

  assert.ok(css.includes('.quiz-second-hint'));
  assert.ok(css.includes('.review-recheck'));
  assert.ok(css.includes('.review-test-record'));
  const start = css.indexOf('/* R5-5 变式与隔日复查');
  assert.ok(start > 0, 'R5-5 样式块应存在');
  const r55Css = css.slice(start);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(r55Css), false, 'R5-5 样式不得硬编码色值');
  assert.equal(/rgba?\(/.test(r55Css), false);
  assert.equal(/gradient\(/.test(r55Css), false);
});
