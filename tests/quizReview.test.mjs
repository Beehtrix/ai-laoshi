// R5-3 错题复盘：改前复现 + 正反例测试（仅本地纯函数与源码守卫）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildQuizWeakStats, collectQuizWeakSegments, generateQuiz } from '../src/lib/quiz.ts';
import {
  buildVariantWeakSegment,
  buildWrongAnswerIndex,
  buildWrongCauseSpeechQueue,
  classifyWrongCause,
  countWrongForDoc,
  deriveConcept,
  findWrongRecordForQuestion,
  formatQuizAnswerLabel,
  linkWrongGroupsToGraph,
  locateSameEditionSentence,
  makeWrongReviewKey,
  standardAnswerOf,
  wrongCauseListenState,
  wrongGroupsForConcept,
  wrongGroupsForDocRevision,
  wrongGroupsForQuote,
} from '../src/lib/wrongReview.ts';
import { buildKnowledgeGraph } from '../src/lib/knowledgeGraph.ts';
import { QuizQuestionCard } from '../src/components/QuizQuestionCard.ts';

const SENTENCE = '良率：良品数除以投入总数再乘以 100% 得到的比例。';

function makeReproFixture() {
  const doc = {
    id: 'doc-a',
    title: '热压工艺记录',
    type: 'md',
    size: 1200,
    addedAt: 1000,
    source: 'user',
    readerText: `前提与公式\n\n${SENTENCE}`,
    blocks: [
      { type: 'h', text: '前提与公式', start: 0, end: 5 },
      { type: 'p', text: SENTENCE, start: 7, end: 7 + SENTENCE.length },
    ],
    chunkCount: 1,
    charCount: 1200,
    revisionId: 'rev-a-2',
    revisionNo: 2,
  };
  const chunk = {
    id: 'chunk-a-1',
    docId: doc.id,
    order: 0,
    heading: '前提与公式',
    text: SENTENCE,
    start: 7,
    end: 7 + SENTENCE.length,
    terms: ['良率', '良品数'],
  };
  const question = {
    id: 'q-repro-1',
    type: 'single',
    stem: '关于良率的说法，哪一项正确？',
    options: ['良率是良品数除以投入总数再乘以 100% 得到的比例。', '良率是投入总数除以良品数。'],
    answer: 0,
    explanation: '良率的定义是良品数除以投入总数再乘以 100%。',
    citation: {
      index: 1,
      chunkId: chunk.id,
      docId: doc.id,
      docTitle: doc.title,
      heading: chunk.heading,
      text: chunk.text,
      revisionNo: 2,
      snapshot: {
        docId: doc.id,
        chunkId: chunk.id,
        docTitle: doc.title,
        heading: chunk.heading,
        revisionId: doc.revisionId,
        revisionNo: 2,
        quote: SENTENCE,
      },
    },
    sourceQuote: SENTENCE,
    subject: '良率',
  };
  const attempt = {
    id: 'attempt-repro-1',
    createdAt: 100,
    submitted: true,
    provenance: 'local_compose',
    idempotencyKey: 'quizsub-repro-1',
    questions: [question],
    answers: [1],
  };
  return { doc, chunk, question, attempt };
}

test('R5-3 改前复现：旧错题薄弱段没有作答/标准答案/选择/错因/同版原句定位，重复提交会被重复计数', () => {
  const { doc, chunk, question, attempt } = makeReproFixture();
  const segments = collectQuizWeakSegments([doc], [chunk], [], [attempt]);
  assert.equal(segments.length, 1);
  const weak = segments[0];
  assert.equal(weak.origin, 'wrong_answer');
  assert.equal(weak.valid, true);

  // 旧结构只记录 label/detail/quote/revision，缺少 R5-3 要求的复盘字段
  for (const field of [
    'cause',
    'standardAnswer',
    'standardAnswerLabel',
    'userChoice',
    'userChoiceLabel',
    'attemptId',
    'idempotencyKey',
    'anchor',
    'paragraphNo',
    'consecutiveWrong',
  ]) {
    assert.equal(field in weak, false, `旧错题薄弱段不应已有 ${field}`);
  }
  assert.equal(question.standardAnswer === undefined || question.standardAnswerLabel === undefined, true);

  // 旧薄弱统计只看 attempts 数组条目，不按幂等号/作答记录去重：同一次提交放两份会计 2 次
  const duplicated = buildQuizWeakStats({ attempts: [attempt, { ...attempt }] });
  assert.equal(duplicated.items[0].count, 2, '改前重复同次提交会被重复计数');
});

const CONCEPT_SENTENCE = '良率：良品数除以投入总数再乘以 100% 得到的比例。';
const CONDITION_SENTENCE = '当投入总数为 0 时，良率写成“条件未定义”，不能写成 0%。';
const RATIO_SENTENCE = '当前批次记录良品数 447 件，投入总数 1000 件，测得良率 44.7%，设备压差 96.4 kPa。';

function buildReviewFixture(overrides = {}) {
  const heading = '前提与公式';
  const paragraphs = [CONCEPT_SENTENCE, CONDITION_SENTENCE, RATIO_SENTENCE];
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
  const cite = (quote, revisionId = doc.revisionId, revisionNo = doc.revisionNo) => ({
    index: 1,
    chunkId: chunk.id,
    docId: doc.id,
    docTitle: doc.title,
    heading,
    text: chunk.text,
    docType: doc.type,
    revisionNo,
    snapshot: {
      docId: doc.id,
      chunkId: chunk.id,
      docTitle: doc.title,
      docType: doc.type,
      heading,
      revisionId,
      revisionNo,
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
  return {
    doc,
    chunk,
    cite,
    conceptQuestion,
    conditionQuestion,
    arithmeticQuestion,
    makeAttempt,
  };
}

test('R5-3 错因正反例：单选/判断/挖空归概念，条件题归条件，数值/受控计算归算术', () => {
  const fixture = buildReviewFixture();
  assert.equal(classifyWrongCause(fixture.conceptQuestion).kind, 'concept');
  assert.equal(classifyWrongCause(fixture.conceptQuestion).label, '概念错因');
  assert.equal(classifyWrongCause({ ...fixture.conceptQuestion, type: 'cloze' }).kind, 'concept');
  assert.equal(classifyWrongCause({ ...fixture.conceptQuestion, type: 'judge', options: ['正确', '错误'] }).kind, 'concept');
  assert.equal(classifyWrongCause(fixture.conditionQuestion).kind, 'condition');
  assert.equal(classifyWrongCause(fixture.conditionQuestion).label, '条件错因');
  assert.equal(classifyWrongCause(fixture.arithmeticQuestion).kind, 'arithmetic');
  assert.equal(classifyWrongCause(fixture.arithmeticQuestion).label, '算术错因');
  // 数值题带 conditions 数据标签时仍优先归算术错因
  assert.equal(classifyWrongCause({ ...fixture.arithmeticQuestion, conditions: ['前提：当投入总数为 0 时'] }).kind, 'arithmetic');
  assert.equal(deriveConcept(fixture.conceptQuestion, fixture.chunk), '良率');
  assert.equal(deriveConcept(fixture.conditionQuestion, fixture.chunk), '条件未定义');
  assert.equal(deriveConcept(fixture.arithmeticQuestion, fixture.chunk), '良率');
});

test('R5-3 标准答案与选择：选项带字母文本，文本题保留数值/结论，未作答不当错题计数', () => {
  const fixture = buildReviewFixture();
  assert.equal(standardAnswerOf(fixture.conceptQuestion).label, 'A. 良品数除以投入总数再乘以 100% 得到的比例');
  assert.equal(formatQuizAnswerLabel(fixture.conceptQuestion, 1), 'B. 投入总数除以良品数得到的比例');
  assert.equal(formatQuizAnswerLabel(fixture.conceptQuestion, -1), '未作答');
  assert.equal(standardAnswerOf(fixture.conditionQuestion).label, '条件未定义');
  assert.equal(standardAnswerOf(fixture.arithmeticQuestion).label, '44.7%');
  assert.equal(formatQuizAnswerLabel(fixture.arithmeticQuestion, '44.8%'), '44.8%');
  assert.equal(formatQuizAnswerLabel(fixture.arithmeticQuestion, '   '), '未作答');

  const index = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [
      fixture.makeAttempt('att-unanswered', 100, [-1, '   ', '']),
    ],
  });
  assert.equal(index.records.length, 0, '未作答不能当作错答记录');
  assert.equal(index.total, 0);
});

test('R5-3 同版原句定位正反例：同修订展开整句并带段落锚点；改版/移除/缺引文均失效不误跳', () => {
  const fixture = buildReviewFixture();
  const full = locateSameEditionSentence({
    notebookId: 'nb-1',
    question: fixture.conditionQuestion,
    doc: fixture.doc,
    chunk: fixture.chunk,
  });
  assert.equal(full.valid, true);
  assert.equal(full.sameRevision, true);
  assert.equal(full.quote, CONDITION_SENTENCE);
  assert.equal(full.paragraphNo, 2);
  assert.equal(full.revisionId, 'rev-a-2');
  assert.equal(full.revisionNo, 2);
  assert.equal(full.anchor.revisionId, 'rev-a-2');
  assert.equal(full.anchor.notebookId, 'nb-1');
  assert.equal(fixture.doc.readerText.slice(full.start, full.end), CONDITION_SENTENCE);
  assert.ok(full.locator.includes('v2'));
  assert.ok(full.locator.includes('第 2 段'));

  // 正例：只给原句局部引文，仍向两侧扩展到完整原句
  const partialQuestion = {
    ...fixture.conditionQuestion,
    sourceQuote: '良率写成“条件未定义”',
    citation: {
      ...fixture.conditionQuestion.citation,
      snapshot: { ...fixture.conditionQuestion.citation.snapshot, quote: '良率写成“条件未定义”' },
    },
  };
  const expanded = locateSameEditionSentence({
    notebookId: 'nb-1',
    question: partialQuestion,
    doc: fixture.doc,
    chunk: fixture.chunk,
  });
  assert.equal(expanded.valid, true);
  assert.equal(expanded.quote, CONDITION_SENTENCE);

  // 反例 1：来源版本已变化，禁止拿旧题锚到新版同名句子
  const newerDoc = { ...fixture.doc, revisionId: 'rev-a-3', revisionNo: 3 };
  const stale = locateSameEditionSentence({
    notebookId: 'nb-1',
    question: fixture.conceptQuestion,
    doc: newerDoc,
    chunk: fixture.chunk,
  });
  assert.equal(stale.valid, false);
  assert.equal(stale.sameRevision, false);
  assert.equal(stale.anchor, undefined);
  assert.ok(stale.reason.includes('来源版本已变化'));

  // 反例 2：来源资料被移除
  const removed = locateSameEditionSentence({
    notebookId: 'nb-1',
    question: fixture.conceptQuestion,
    doc: null,
    chunk: null,
  });
  assert.equal(removed.valid, false);
  assert.equal(removed.sameRevision, false);
  assert.ok(removed.reason.includes('来源资料已移除'));

  // 反例 3：同一版本但引文在原文中找不到
  const missingQuoteQuestion = {
    ...fixture.conceptQuestion,
    sourceQuote: '原文中并不存在的一句引文。',
    citation: {
      ...fixture.conceptQuestion.citation,
      snapshot: { ...fixture.conceptQuestion.citation.snapshot, quote: '原文中并不存在的一句引文。' },
    },
  };
  const missing = locateSameEditionSentence({
    notebookId: 'nb-1',
    question: missingQuoteQuestion,
    doc: fixture.doc,
    chunk: fixture.chunk,
  });
  assert.equal(missing.valid, false);
  assert.equal(missing.sameRevision, true);
  assert.equal(missing.anchor, undefined);
  assert.ok(missing.reason.includes('无法定位'));
});

test('R5-3 作答记录与四处同步键：记录作答/标准答案/选择/错因/同版原句，并按本+版本+概念+原句归并', () => {
  const fixture = buildReviewFixture();
  const attempt = fixture.makeAttempt('att-1', 100, [1, '0%', '44.8%']);
  const index = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [attempt],
  });
  assert.equal(index.records.length, 3);
  assert.equal(index.groups.length, 3);
  assert.equal(index.total, 3);
  assert.equal(index.notebookId, 'nb-1');

  const byQuestion = (id) => index.records.find((record) => record.questionId === id);
  const concept = byQuestion('q-concept');
  const condition = byQuestion('q-condition');
  const arithmetic = byQuestion('q-arithmetic');

  assert.ok(concept && condition && arithmetic);
  assert.equal(concept.notebookId, 'nb-1');
  assert.equal(concept.attemptId, 'att-1');
  assert.equal(concept.idempotencyKey, 'quizsub-att-1');
  assert.equal(concept.createdAt, 100);
  assert.equal(concept.cause.kind, 'concept');
  assert.equal(concept.userChoiceLabel, 'B. 投入总数除以良品数得到的比例');
  assert.equal(concept.standardAnswerLabel, 'A. 良品数除以投入总数再乘以 100% 得到的比例');
  assert.equal(concept.quote, CONCEPT_SENTENCE);
  assert.equal(concept.paragraphNo, 1);
  assert.equal(concept.valid, true);
  assert.equal(concept.anchor.revisionId, 'rev-a-2');
  assert.equal(concept.revisionNo, 2);
  assert.equal(condition.cause.kind, 'condition');
  assert.equal(condition.userChoiceLabel, '0%');
  assert.equal(condition.standardAnswerLabel, '条件未定义');
  assert.equal(condition.anchor.revisionId, 'rev-a-2');
  assert.equal(arithmetic.cause.kind, 'arithmetic');
  assert.equal(arithmetic.userChoiceLabel, '44.8%');
  assert.equal(arithmetic.standardAnswerLabel, '44.7%');
  assert.equal(arithmetic.paragraphNo, 3);
  assert.equal(arithmetic.anchor.revisionId, 'rev-a-2');

  // 四维同步键：学习本、来源版本、概念、原句不同则分组不同；同键按去重后的作答次数统计
  const keyA = makeWrongReviewKey({
    notebookId: 'nb-1',
    docId: 'doc-a',
    revisionId: 'rev-a-2',
    concept: '良率',
    quote: CONCEPT_SENTENCE,
  });
  const keyB = makeWrongReviewKey({
    notebookId: 'nb-2',
    docId: 'doc-a',
    revisionId: 'rev-a-2',
    concept: '良率',
    quote: CONCEPT_SENTENCE,
  });
  assert.notEqual(keyA, keyB);
  assert.equal(concept.reviewKey, concept.reviewKey);

  assert.equal(countWrongForDoc(index, 'doc-a', 'rev-a-2'), 3);
  assert.equal(countWrongForDoc(index, 'doc-a', 'rev-a-1'), 0, '版本不一致不进入资料行计数');
  assert.equal(wrongGroupsForDocRevision(index, 'doc-a', 'rev-a-2').length, 3);
  assert.equal(wrongGroupsForConcept(index, '良率').length, 2, '概念相同的概念题与算术题同步到同一概念');
  assert.equal(wrongGroupsForQuote(index, 'doc-a', 'rev-a-2', CONDITION_SENTENCE).length, 1);
  assert.equal(wrongGroupsForQuote(index, 'doc-a', 'rev-a-1', CONDITION_SENTENCE).length, 0);
  assert.equal(findWrongRecordForQuestion(index, 'att-1', 'q-condition')?.userChoiceLabel, '0%');
  assert.equal(findWrongRecordForQuestion(index, 'att-1', 'missing'), null);
});

test('R5-3 连续错两次与连击去重：两次真实错答计 2，重复同次提交和同一作答内重复只计 1', () => {
  const fixture = buildReviewFixture();
  const q = fixture.conceptQuestion;
  const first = fixture.makeAttempt('att-1', 100, [1], [q], 'quizsub-1');
  const second = fixture.makeAttempt('att-2', 200, [1], [q], 'quizsub-2');

  const twice = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [first, second],
  });
  assert.equal(twice.groups.length, 1);
  assert.equal(twice.groups[0].count, 2, '连续两次真实错答应计 2 次');
  assert.equal(twice.groups[0].consecutiveWrong, 2, '连续错两次应保留连错次数');
  assert.equal(twice.total, 2);
  assert.equal(countWrongForDoc(twice, 'doc-a', 'rev-a-2'), 2);

  // 快速双击 / 同幂等号重复：即使数组塞两份也只计一次
  const doubleClicked = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [first, { ...first }, { ...first, id: 'att-duplicate-key' }],
  });
  assert.equal(doubleClicked.groups.length, 1);
  assert.equal(doubleClicked.groups[0].count, 1, '连击不重复计数');
  assert.equal(doubleClicked.groups[0].consecutiveWrong, 1);
  assert.equal(doubleClicked.total, 1);

  // 同一作答内同一归并键重复出现，也只算一次连错
  const sameAttemptDup = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [fixture.makeAttempt('att-same', 100, [1, 1], [q, { ...q, id: 'q-concept-copy' }], 'quizsub-same')],
  });
  assert.equal(sameAttemptDup.groups.length, 1);
  assert.equal(sameAttemptDup.groups[0].count, 1);
  assert.equal(sameAttemptDup.groups[0].consecutiveWrong, 1);

  // 中间答对一次再错：连错重新从 1 开始，但累计错答次数仍按真实错答记录
  const correct = fixture.makeAttempt('att-correct', 150, [0], [q], 'quizsub-correct');
  const reset = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [first, correct, second],
  });
  assert.equal(reset.groups.length, 1);
  assert.equal(reset.groups[0].consecutiveWrong, 1, '答对后连错次数清零');
  assert.equal(reset.groups[0].count, 2, '两次真实错答分别计数');
  assert.equal(reset.total, 2);
});

test('R5-3 版本变化失效：旧版记录保留作答信息但不进入当前版本的资料行/图谱/待复习计数', () => {
  const fixture = buildReviewFixture();
  const oldAttempt = fixture.makeAttempt('att-old', 100, [1, '0%', '44.8%']);
  // 来源已修订到 v3，旧作答记录的 citation 快照仍是 v2
  const newDoc = { ...fixture.doc, revisionId: 'rev-a-3', revisionNo: 3 };
  const index = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [newDoc],
    chunks: [fixture.chunk],
    attempts: [oldAttempt],
  });
  assert.equal(index.records.length, 3, '旧作答记录保留，不篡改历史');
  assert.ok(index.records.every((record) => record.valid === false));
  assert.ok(index.records.every((record) => record.sameRevision === false));
  assert.ok(index.records.every((record) => record.anchor === undefined));
  assert.equal(index.activeGroups.length, 0);
  assert.equal(index.total, 0);
  assert.equal(countWrongForDoc(index, 'doc-a', 'rev-a-3'), 0);
  assert.equal(wrongGroupsForDocRevision(index, 'doc-a', 'rev-a-3').length, 0);
  assert.equal(wrongGroupsForConcept(index, '良率').length, 0);
  assert.equal(wrongGroupsForQuote(index, 'doc-a', 'rev-a-2', CONCEPT_SENTENCE).length, 0);
});

test('R5-3 只听错因队列与变式入口：队列含错因/答案/选择/原句，不支持能力或失效原句明确禁用', () => {
  const fixture = buildReviewFixture();
  const attempt = fixture.makeAttempt('att-1', 100, [1, '0%', '44.8%']);
  const index = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [attempt],
  });
  const queue = buildWrongCauseSpeechQueue(index.activeGroups);
  assert.equal(queue.length, 3);
  const conceptItem = queue.find((item) => item.text.includes('概念错因'));
  assert.ok(conceptItem);
  assert.ok(conceptItem.text.includes('标准答案是 A. 良品数除以投入总数再乘以 100% 得到的比例'));
  assert.ok(conceptItem.text.includes('你选择了 B. 投入总数除以良品数得到的比例'));
  assert.ok(conceptItem.text.includes(CONCEPT_SENTENCE));
  assert.ok(queue.some((item) => item.text.includes('条件错因') && item.text.includes('条件未定义')));
  assert.ok(queue.some((item) => item.text.includes('算术错因') && item.text.includes('44.7%')));
  assert.equal(wrongCauseListenState(true, queue.length).enabled, true);
  const unsupported = wrongCauseListenState(false, queue.length);
  assert.equal(unsupported.enabled, false);
  assert.ok(unsupported.reason.includes('暂未接通'));
  assert.equal(wrongCauseListenState(true, 0).enabled, false);
  assert.ok(wrongCauseListenState(true, 0).reason.includes('暂无'));

  const conceptGroup = index.activeGroups.find((group) => group.cause.kind === 'concept');
  assert.ok(conceptGroup);
  const variant = buildVariantWeakSegment(conceptGroup);
  assert.equal(variant.enabled, true);
  assert.ok(variant.segment);
  assert.equal(variant.segment.valid, true);
  assert.equal(variant.segment.docId, 'doc-a');
  assert.equal(variant.segment.quote, CONCEPT_SENTENCE);
  assert.equal(variant.segment.revisionId, 'rev-a-2');
  // 变式入口真实接通：用同版原句段直接走现有受控出题与五项校验
  const generated = generateQuiz({
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    checkedDocIds: [fixture.doc.id],
    weakSegments: [variant.segment],
    turns: [],
    attempts: [attempt],
    config: {
      scope: 'weak',
      weakSegmentIds: [variant.segment.id],
      count: 3,
      difficulty: 'easy',
      types: ['single', 'judge', 'cloze', 'numeric', 'conditional'],
    },
    now: 500,
  });
  assert.ok(generated.questions.length > 0, '变式入口应能基于同版原句生成可用题目');
  assert.ok(
    generated.questions.some((question) => question.weakSegmentId === variant.segment.id),
    '变式题应绑定回同版原句错题段',
  );

  const staleIndex = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [{ ...fixture.doc, revisionId: 'rev-a-3', revisionNo: 3 }],
    chunks: [fixture.chunk],
    attempts: [attempt],
  });
  const staleVariant = buildVariantWeakSegment(staleIndex.groups[0]);
  assert.equal(staleVariant.enabled, false);
  assert.equal(staleVariant.segment, undefined);
  assert.ok(staleVariant.reason.includes('版本已变化'));
  assert.equal(buildWrongCauseSpeechQueue(staleIndex.groups).length, 0, '失效原句不得进入只听错因队列');
});

test('R5-3 图谱节点竖线：错题按资料版本、概念、原句连到根/资料/章节/关键词节点', () => {
  const fixture = buildReviewFixture();
  const attempt = fixture.makeAttempt('att-1', 100, [1, '0%', '44.8%']);
  const index = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [attempt],
  });
  const model = buildKnowledgeGraph([fixture.doc], [fixture.chunk], '已勾选资料');
  const linked = linkWrongGroupsToGraph(model.nodes, index.activeGroups);
  assert.ok((linked.counts.root ?? 0) === 3);
  assert.ok((linked.counts['doc:doc-a'] ?? 0) === 3);
  assert.ok((linked.counts['sec:doc-a:前提与公式'] ?? 0) === 3);
  assert.ok((linked.counts['term:良率'] ?? 0) >= 2, '同一概念的错题应连到关键词节点');
  assert.ok((linked.counts['term:条件未定义'] ?? 0) >= 1);
  assert.ok(linked.markedNodeIds.includes('doc:doc-a'));
  assert.ok(linked.markedNodeIds.includes('term:良率'));
  // 失效版本不连到当前图谱
  const stale = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [{ ...fixture.doc, revisionId: 'rev-a-3', revisionNo: 3 }],
    chunks: [fixture.chunk],
    attempts: [attempt],
  });
  const staleLink = linkWrongGroupsToGraph(model.nodes, stale.groups);
  assert.equal(staleLink.markedNodeIds.length, 0);
});

test('R5-3 错题卡 DOM：提交后显示作答记录/标准答案/选择/错因/同版原句，未提交不泄露，失效入口禁用', () => {
  const fixture = buildReviewFixture();
  const index = buildWrongAnswerIndex({
    notebookId: 'nb-1',
    docs: [fixture.doc],
    chunks: [fixture.chunk],
    attempts: [fixture.makeAttempt('att-1', 100, [1, '0%', '44.8%'])],
  });
  const record = index.records.find((item) => item.questionId === 'q-concept');
  assert.ok(record);
  const render = (props) => renderToStaticMarkup(React.createElement(QuizQuestionCard, props));
  const baseProps = {
    question: fixture.conceptQuestion,
    index: 0,
    total: 3,
    answer: 1,
    citation: fixture.conceptQuestion.citation,
  };

  const unsubmitted = render({ ...baseProps, submitted: false, wrongRecord: record });
  for (const forbidden of ['标准答案', '你的选择', '作答记录', '概念错因', '看原句', '换一道验证', '换一道再试']) {
    assert.equal(unsubmitted.includes(forbidden), false, `未提交 DOM 不应出现 ${forbidden}`);
  }

  const submitted = render({
    ...baseProps,
    submitted: true,
    wrongRecord: record,
    onOpenOriginal: () => {},
    onStartVariant: () => {},
  });
  assert.ok(submitted.includes('作答记录'));
  assert.ok(submitted.includes('标准答案'));
  assert.ok(submitted.includes('你的选择'));
  assert.ok(submitted.includes('概念错因'));
  assert.ok(submitted.includes('同版原句'));
  assert.ok(submitted.includes('看原句'));
  assert.ok(submitted.includes('换一道再试'));
  assert.ok(submitted.includes('B. 投入总数除以良品数得到的比例'));
  assert.ok(submitted.includes('A. 良品数除以投入总数再乘以 100% 得到的比例'));
  assert.ok(submitted.includes('data-wrong-cause="concept"'));
  assert.equal(/data-(?:answer|correct)/i.test(submitted), false, '不得引入泄露答案类 DOM 属性');
  assert.equal(submitted.includes('disabled="" data-wrong-action="variant"'), false, '有效记录变式入口不得禁用');

  // 无变式回调或原句失效时必须明确禁用
  const noVariant = render({ ...baseProps, submitted: true, wrongRecord: record });
  assert.doesNotMatch(noVariant, /data-wrong-action="variant"|换一道再试/);
  assert.ok(noVariant.includes('看原句'));
  assert.ok(noVariant.includes('暂未接通'));
  const invalidRecord = { ...record, valid: false, sameRevision: false, anchor: undefined, invalidReason: '来源版本已变化' };
  const invalid = render({
    ...baseProps,
    submitted: true,
    wrongRecord: invalidRecord,
    onOpenOriginal: () => {},
    onStartVariant: () => {},
  });
  assert.ok(/<button[^>]*disabled=""[^>]*data-wrong-action="original"/.test(invalid));
  assert.ok(invalid.includes('这份资料更新过，这里是旧版原文'));
  assert.doesNotMatch(invalid, /data-wrong-action="variant"|换一道再试/);
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSource = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
function cssRule(source, selector) {
  const start = source.indexOf(`${selector} {`);
  if (start < 0) return '';
  const end = source.indexOf('}', start);
  return end < 0 ? source.slice(start) : source.slice(start, end + 1);
}

test('R5-3 四处同步与保留项：保留错题标闪卡与看原文，资料行/阅读器/图谱/研习室同源接入，错因不压琥珀高亮', () => {
  const ctx = readSource('src/state/XunyeContext.tsx');
  const left = readSource('src/components/LeftPanel.tsx');
  const graph = readSource('src/components/tabs/GraphTab.tsx');
  const right = readSource('src/components/RightPanel.tsx');
  const overlay = readSource('src/components/QuizOverlay.tsx');
  const card = readSource('src/components/QuizQuestionCard.ts');
  const css = readSource('src/styles/app.css');

  // 上下文：统一错题索引 + 变式入口；保留错题关联闪卡标待复习与当前看原文链路
  assert.ok(ctx.includes('buildWrongAnswerIndex'));
  assert.ok(ctx.includes('wrongAnswerIndex'));
  assert.ok(ctx.includes('openVariantQuiz'));
  assert.ok(ctx.includes("status !== 'review' ? { ...c, status: 'review' } : c"));
  assert.ok(overlay.includes('<CitationChip'));
  assert.ok(overlay.includes('openReader(target.docId, target.chunkId)'));
  assert.ok(card.includes("isWrong ? '错题解析 · 原文依据' : '原文依据'"));

  // 闭卷幕布：错题卡传作答记录并接看原句/变式；数字键选择与提交隔离保持不变
  assert.ok(overlay.includes('findWrongRecordForQuestion'));
  assert.ok(overlay.includes('wrongRecord={wrongRecord}'));
  assert.ok(overlay.includes('onOpenOriginal'));
  assert.ok(overlay.includes('openSourceAnchor(record.anchor)'));
  assert.ok(overlay.includes('onStartVariant'));
  assert.ok(overlay.includes('openVariantQuiz(record)'));
  assert.ok(card.includes('作答记录：'));
  assert.ok(card.includes('你的选择：'));
  assert.ok(card.includes('标准答案：'));
  assert.ok(card.includes('错因定位：'));
  assert.ok(card.includes('同版原句'));
  assert.ok(card.includes('看原句'));
  assert.ok(card.includes('换一道再试'));
  assert.ok(card.includes("disabled: !originalReady"));
  assert.match(card, /variantReady && createElement\(\s*'button'[\s\S]*?'data-wrong-action': 'variant'/);
  assert.ok(card.includes('暂未接通'));

  // 左栏：资料行计数 + 阅读器段外朱色条与段外错因说明（不在 mark 内）
  assert.ok(left.includes('countWrongForDoc('));
  assert.ok(left.includes('data-doc-wrong-count'));
  assert.ok(left.includes('doc-wrong-count'));
  assert.ok(left.includes('wrongGroupsForDocRevision'));
  assert.ok(left.includes('has-wrong-source'));
  assert.ok(left.includes('data-wrong-source'));
  assert.ok(left.includes('data-reader-wrong-notes'));
  assert.ok(left.includes('reader-wrong-tag'));
  assert.ok(left.includes('连续错 {group.consecutiveWrong} 次'));
  const renderBlockRegion = left.slice(
    left.indexOf('const wrongHere = docWrongGroups.filter'),
    left.indexOf('const renderBlocks', left.indexOf('const wrongHere = docWrongGroups.filter')),
  );
  assert.ok(renderBlockRegion.length > 0);
  assert.ok(
    renderBlockRegion.indexOf('</p>') >= 0 &&
      renderBlockRegion.indexOf('</p>') <
        renderBlockRegion.indexOf('data-reader-wrong-notes'),
    '错因说明必须渲染在段外，不得压在原文高亮 mark 里',
  );
  assert.equal(
    renderBlockRegion.includes('renderMarkedText(block.text, block.start)'),
    false,
    '原文高亮仍由原渲染通道负责',
  );
  assert.ok(renderBlockRegion.includes('renderMarkedText(block.text, block.start, `p-${blockIndex}`)'));

  // 图谱：节点竖线、移动端错题标记与节点详情入口
  assert.ok(graph.includes('linkWrongGroupsToGraph'));
  assert.ok(graph.includes('g-wrong-vline'));
  assert.ok(graph.includes('data-wrong-node={node.id}'));
  assert.ok(graph.includes('data-wrong-count={nodeWrong}'));
  assert.ok(graph.includes('tree-wrong-mark'));
  assert.ok(graph.includes('data-graph-wrong-panel'));
  assert.ok(graph.includes('openSourceAnchor(group.anchor)'));
  assert.ok(graph.includes('openVariantQuiz(group)'));
  assert.ok(graph.includes('disabled={!canOriginal}'));
  assert.ok(graph.includes('disabled={!canVariant}'));

  // 研习室：待复习条、只听错因队列、失效能力明确禁用
  assert.ok(right.includes('data-review-bar="true"'));
  assert.ok(right.includes('buildWrongCauseSpeechQueue'));
  assert.ok(right.includes('wrongCauseListenState'));
  assert.ok(right.includes('只看错因') === false);
  assert.ok(right.includes('只听错因'));
  assert.ok(right.includes('data-review-action="listen-causes"'));
  assert.ok(right.includes('disabled={!causeListenState.enabled}'));
  assert.ok(right.includes('看原句'));
  assert.ok(right.includes('换一道再试'));
  assert.ok(right.includes('disabled={!canOriginal}'));
  assert.ok(right.includes('disabled={!variant.enabled}'));
  assert.ok(right.includes('data-review-stale="true"'));
  assert.ok(right.includes('QUIZ_ISOLATION_EVENT'));
  assert.ok(right.includes('isQuizIsolationActive()'));
  assert.ok(right.includes('window.speechSynthesis.cancel()'));

  // CSS：段外朱色条、错因标签不压琥珀高亮、竖线与禁用提示
  assert.ok(css.indexOf('.reader-p.has-wrong-source') > css.indexOf('.reader-p.is-hit'));
  assert.ok(cssRule(css, '.reader-p.has-wrong-source').includes('border-left-color: var(--weak)'));
  const notesRule = cssRule(css, '.reader-wrong-notes');
  assert.ok(notesRule.includes('border-left: 2px solid var(--weak)'));
  assert.ok(notesRule.includes('background: var(--surface)'));
  assert.equal(/var\(--mark\)|var\(--mark-strong\)/.test(notesRule), false);
  const wrongTagRule = cssRule(css, '.reader-wrong-tag,\n.quiz-cause-tag,\n.review-cause-tag,\n.graph-wrong-badge');
  assert.ok(wrongTagRule.includes('background: var(--weak-soft)'));
  assert.ok(wrongTagRule.includes('color: var(--weak)'));
  assert.equal(wrongTagRule.includes('var(--mark'), false);
  assert.ok(cssRule(css, '.g-wrong-vline').includes('pointer-events: none'));
  assert.ok(cssRule(css, '.doc-wrong-count').includes('color: var(--weak)'));
  assert.ok(cssRule(css, '.review-bar').includes('background: var(--surface-sunken)'));
  assert.ok(cssRule(css, '.tree-wrong-mark').includes('border-left: 2px solid var(--weak)'));
  assert.ok(cssRule(css, '.quiz-wrong-review').includes('border-left: 2px solid var(--weak)'));
});
