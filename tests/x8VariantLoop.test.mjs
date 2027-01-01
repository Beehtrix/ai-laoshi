// X8-C 答错以后真的能换一道：四概念换数重算、同源禁用、文字修复、结果下一步与 A 轮漏口封堵。
// 仅使用仓库内默认资料与本地纯函数/Fake 数据，不联网、不读取仓外材料。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getDemoSeeds } from '../src/lib/demo.ts';
import { Bm25Index } from '../src/worker/indexer.ts';
import { sourceRevisionOf } from '../src/lib/sourceAnchor.ts';
import {
  computeFreqMetrics,
  extractFreqDeduceSource,
  freezeFreqDeduceScan,
  scanFreqDeduceSource,
} from '../src/lib/freqDeduce.ts';
import {
  buildVariantWeakSegment,
  buildWrongAnswerIndex,
} from '../src/lib/wrongReview.ts';
import {
  RECHECK_DELAY_MS,
  buildConceptVariant,
  buildReviewRecheckTask,
} from '../src/lib/variantReview.ts';
import { evaluateQuizCalc, generateQuiz, isQuizAnswerCorrect } from '../src/lib/quiz.ts';
import { buildWrongCauseShortLecture } from '../src/lib/wrongCauseLecture.ts';
import { makeAnswerTextFromTurn } from '../src/lib/noteProvenance.ts';
import {
  collectPriorQuestions,
  resolveFollowUp,
  stripSourceTitlePrefix,
} from '../src/lib/queryRewrite.ts';
import { buildNotebookBackup, prepareNotebookRestore, verifyNotebookBackup } from '../src/lib/notebookBackup.ts';
import { createDefaultWorkspace } from '../src/lib/types.ts';
import { QuizQuestionCard } from '../src/components/QuizQuestionCard.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const CONCEPTS = ['命中', '误报', '漏提醒', '未提醒'];

function makeDocFromText(seed, index) {
  const isRawCsv = seed.type === 'csv';
  const cleaned = isRawCsv
    ? seed.text
    : seed.text
        .replace(/\*\*/g, '')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/^[-*+]\s+/gm, '')
        .trim();
  const blocks = [];
  let readerText = '';
  const paragraphs = cleaned.split(/\n{2,}/).map((item) => item.trim()).filter(Boolean);
  for (const paragraph of paragraphs) {
    if (readerText) readerText += '\n\n';
    const start = readerText.length;
    readerText += paragraph;
    blocks.push({ type: 'p', text: paragraph, start, end: start + paragraph.length });
  }
  const chunks = blocks.map((block, order) => ({
    id: `${seed.key}-chunk-${order + 1}`,
    docId: seed.key,
    order,
    heading: '正文',
    text: block.text,
    start: block.start,
    end: block.end,
    terms: ['命中', '误报', '漏提醒', '未提醒', '命中率', '召回率', '风险分'],
  }));
  const doc = {
    id: seed.key,
    notebookId: 'nb-c',
    title: seed.title,
    type: seed.type,
    size: seed.text.length,
    addedAt: index + 1,
    source: 'demo',
    readerText,
    ...(isRawCsv ? { rawText: seed.text } : {}),
    blocks,
    chunkCount: chunks.length,
    charCount: readerText.length,
    revisionId: `rev-${seed.key}-1`,
    revisionNo: 1,
  };
  return { doc, chunks };
}

function buildDemoFixture() {
  const seeds = getDemoSeeds();
  const noteSeed = seeds.find((seed) => seed.key === 'demo-note');
  const gridSeed = seeds.find((seed) => seed.key === 'demo-grid');
  const docs = [];
  const chunks = [];
  for (let i = 0; i < seeds.length; i += 1) {
    const built = makeDocFromText(seeds[i], i);
    docs.push(built.doc);
    chunks.push(...built.chunks);
  }
  const noteDoc = docs.find((doc) => doc.id === noteSeed.key);
  const gridDoc = docs.find((doc) => doc.id === gridSeed.key);
  const reviewDoc = docs.find((doc) => doc.id === 'demo-review');
  const conceptQuote = (concept) => {
    const line = noteSeed.text.split('\n').find((item) => item.includes(`**${concept}**：`));
    return (line ?? '').replace(/\*\*/g, '').trim();
  };
  const makeConceptCitation = (quote) => {
    const chunk = chunks.find(
      (item) => item.docId === noteDoc.id && item.text.includes(quote),
    );
    assert.ok(chunk, `默认笔记应包含「${quote}」片段`);
    const rev = sourceRevisionOf(noteDoc);
    return {
      index: 1,
      chunkId: chunk.id,
      docId: noteDoc.id,
      docTitle: noteDoc.title,
      heading: chunk.heading,
      text: chunk.text,
      locator: '第 1 段',
      docType: noteDoc.type,
      revisionNo: rev.revisionNo,
      snapshot: {
        docId: noteDoc.id,
        chunkId: chunk.id,
        docTitle: noteDoc.title,
        docType: noteDoc.type,
        heading: chunk.heading,
        revisionId: rev.revisionId,
        revisionNo: rev.revisionNo,
        locator: '第 1 段',
        quote,
      },
    };
  };
  const questions = Object.fromEntries(
    CONCEPTS.map((concept) => {
      const quote = conceptQuote(concept);
      const citation = makeConceptCitation(quote);
      const question = {
        id: `q-${concept}`,
        type: 'single',
        stem: `关于「${concept}」，哪一项符合原文口径？`,
        options: [`符合「${concept}」口径的说法`, `与「${concept}」口径不一致的说法`],
        answer: 0,
        explanation: quote,
        citation,
        sourceQuote: quote,
        subject: concept,
      };
      return [concept, question];
    }),
  );
  const attempt = {
    id: 'att-demo-all-wrong',
    createdAt: 1000,
    submitted: true,
    provenance: 'local_compose',
    idempotencyKey: 'quizsub-att-demo-all-wrong',
    questions: CONCEPTS.map((concept) => questions[concept]),
    answers: CONCEPTS.map(() => 1),
  };
  const index = buildWrongAnswerIndex({
    notebookId: 'nb-c',
    docs,
    chunks,
    attempts: [attempt],
  });
  const recordFor = (concept) => {
    const group = index.activeGroups.find((item) => item.concept === concept);
    assert.ok(group, `默认资料全错后应形成「${concept}」待复习组`);
    assert.ok(group.latest.valid && group.latest.sameRevision && group.latest.anchor);
    return { group, record: group.latest, question: questions[concept] };
  };
  return { seeds, noteSeed, gridSeed, noteDoc, gridDoc, reviewDoc, docs, chunks, questions, attempt, index, recordFor, conceptQuote };
}

function metricForConcept(metrics, concept) {
  if (concept === '命中') return metrics.hit;
  if (concept === '误报') return metrics.fp;
  if (concept === '漏提醒') return metrics.missed;
  return metrics.unreminded;
}

function variantFor(fixture, concept, seedNonce = 0, extra = {}) {
  const { record, question } = fixture.recordFor(concept);
  return buildConceptVariant({
    record,
    originalQuestion: question,
    docs: extra.docs ?? fixture.docs,
    chunks: extra.chunks ?? fixture.chunks,
    now: extra.now ?? 2000 + seedNonce,
    seedNonce,
  });
}

function assertFreqVariantValid(fixture, concept, result, originalMetrics, unit) {
  assert.equal(result.enabled, true, result.reason);
  const { question, meta, checks } = result;
  assert.ok(question && meta && checks);
  assert.equal(checks.length, 5);
  assert.ok(checks.every((check) => check.status === 'pass'), JSON.stringify(checks));
  assert.ok(question.stem.includes('换一组记录：'), question.stem);
  assert.equal(/变式重算|已知.*与.*的差/.test(question.stem), false, question.stem);
  assert.equal(/为为|。。|。；/.test(question.stem), false, question.stem);
  assert.equal(question.sourceQuote, fixture.conceptQuote(concept));
  assert.equal(question.citation.snapshot.revisionId, fixture.noteDoc.revisionId);
  assert.equal(question.citation.docId, fixture.noteDoc.id);
  assert.ok(question.answerText.endsWith(` ${unit}`), question.answerText);
  const answerNum = Number((question.answerText.match(/\d+/) ?? [])[0]);
  assert.ok(Number.isInteger(answerNum) && answerNum >= 1);
  assert.equal(question.stem.includes(question.answerText), false, '题干不得出现答案文本');
  assert.equal(
    new RegExp(`(^|\\D)${answerNum}(\\D|$)`).test(question.stem),
    false,
    `题干不得泄露答案数字 ${answerNum}：${question.stem}`,
  );
  const evaluated = evaluateQuizCalc(question.calc, meta.calcInput);
  assert.equal(evaluated.ok, true, evaluated.detail);
  assert.equal(evaluated.value, question.answerText);
  assert.equal(isQuizAnswerCorrect(question, evaluated.value), true);
  const operands = [...meta.calcInput.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
  assert.equal(operands.length, 2, meta.calcInput);
  assert.equal(operands[0] - operands[1], answerNum, '答案应等于独立重算的差');
  const changed = (label) => meta.changedValues.find((item) => item.label === label);
  const total = Number(changed('总记录数')?.to);
  const problemTotal = Number(changed('真实问题总数')?.to);
  const hit = Number(changed('命中')?.to);
  const fp = Number(changed('误报')?.to);
  const missed = Number(changed('漏提醒')?.to);
  const unreminded = Number(changed('未提醒')?.to);
  for (const value of [total, problemTotal, hit, fp, missed, unreminded]) {
    assert.ok(Number.isInteger(value) && value > 0, JSON.stringify(meta.changedValues));
  }
  assert.ok(hit <= problemTotal);
  assert.ok(hit + fp <= total, '提醒总数不得大于总记录数');
  assert.equal(hit + missed, problemTotal);
  assert.equal(total, hit + fp + unreminded);
  assert.equal(unreminded, total - hit - fp);
  assert.ok(unreminded - missed > 0, '非问题且未提醒数需为正整数');
  const expectedByFormula = {
    命中: hit + fp - fp,
    误报: hit + fp - hit,
    漏提醒: problemTotal - hit,
    未提醒: total - (hit + fp),
  }[concept];
  assert.equal(answerNum, expectedByFormula);
  assert.notEqual(answerNum, metricForConcept(originalMetrics, concept));
  assert.equal(Number(changed('命中')?.from), originalMetrics.hit);
  assert.equal(Number(changed('误报')?.from), originalMetrics.fp);
  assert.equal(Number(changed('漏提醒')?.from), originalMetrics.missed);
  assert.equal(Number(changed('未提醒')?.from), originalMetrics.unreminded);
}

test('X8-C 结论卡保存优先于逐句撤回：保留受控计算结论、数值与固定前提', async () => {
  const fixture = await buildDemoFixture();
  const grid = fixture.gridDoc;
  const extracted = extractFreqDeduceSource(grid);
  assert.equal(extracted.status, 'ready');
  const freqDeduce = freezeFreqDeduceScan(extracted, fixture.docs, 5000);
  const metricsFrom = computeFreqMetrics(extracted.source, 3);
  const metricsTo = computeFreqMetrics(extracted.source, 4);
  const turn = {
    question: '把抽检规则的阈值从 3 调到 4，命中率和召回率会怎么变？',
    mode: 'local_retrieval',
    qaMode: 'brief',
    freqDeduce,
    answer: '命中率会上升。',
    hits: [],
    verification: {
      items: [
        {
          id: 'c1',
          order: 1,
          text: '命中率会上升。',
          kind: 'numeric',
          kindLabel: '数值',
          status: 'withdrawn',
          statusLabel: '已撤回',
          refs: [],
          checks: [],
          evidence: [],
          conflictEvidence: [],
          missing: [],
          howToFix: [],
          note: '逐句核验有 1 条撤回',
        },
      ],
      counts: { verified: 0, checking: 0, conflict: 0, withdrawn: 1 },
      refusal: true,
      missing: [],
      howToFix: [],
    },
  };
  const saved = makeAnswerTextFromTurn(turn);
  assert.equal(saved.includes('已撤回'), false, saved);
  assert.equal(saved.includes('不作答'), false, saved);
  assert.ok(saved.includes('受控计算'), saved);
  assert.ok(saved.includes(`命中率升到 ${metricsTo.precisionText}`), saved);
  assert.ok(saved.includes(`召回率降到 ${metricsTo.recallText}`), saved);
  assert.ok(saved.includes(String(metricsFrom.fp)) && saved.includes(String(metricsTo.fp)), saved);
  assert.ok(saved.includes('固定前提'), saved);
  assert.ok(saved.includes('其余 100 条记录'), saved);
  assert.ok(saved.includes(extracted.source.docTitle), saved);

  // 未命中结论卡时保持原有撤回保存逻辑
  const nonCard = makeAnswerTextFromTurn({
    ...turn,
    question: '命中率和召回率的分母有什么不同？',
  });
  assert.ok(nonCard.includes('已撤回') || nonCard.includes('不作答'), nonCard);
});

test('X8-C 点名资料前缀收窄检索与下一轮追问主语清洗', async () => {
  const fixture = await buildDemoFixture();
  const index = new Bm25Index();
  index.addDoc(fixture.noteDoc.id, [
    {
      id: 'note-c1',
      docId: fixture.noteDoc.id,
      order: 0,
      heading: '一、先把四个格子摆清楚',
      text: fixture.conceptQuote('漏提醒'),
      start: 0,
      end: fixture.conceptQuote('漏提醒').length,
      terms: ['漏提醒'],
    },
  ]);
  for (let i = 0; i < 10; i += 1) {
    index.addDoc(`distract-${i}`, [
      {
        id: `d-${i}`,
        docId: `distract-${i}`,
        order: 0,
        heading: '干扰段落',
        text: '漏提醒：漏提醒漏提醒漏提醒漏提醒。',
        start: 0,
        end: 40,
        terms: ['漏提醒', '误报'],
      },
    ]);
  }
  const checked = fixture.docs.map((doc) => ({ id: doc.id, title: doc.title }));
  const rawQuestion = `《${fixture.noteDoc.title}》里，什么是漏提醒？`;
  const stripped = stripSourceTitlePrefix(rawQuestion, checked);
  assert.equal(stripped.stripped, true);
  assert.equal(stripped.docId, fixture.noteDoc.id);
  const unfiltered = index.searchDetailed(
    stripped.question,
    [fixture.noteDoc.id, ...Array.from({ length: 10 }, (_, i) => `distract-${i}`)],
    8,
  );
  assert.ok(unfiltered.hits.length > 0);
  assert.equal(
    unfiltered.hits.some((hit) => hit.docId === fixture.noteDoc.id),
    false,
    '未收窄前非目标资料应占满 TOP_K',
  );
  const narrowed = index.searchDetailed(stripped.question, [stripped.docId], 8);
  assert.ok(narrowed.hits.some((hit) => hit.docId === fixture.noteDoc.id));

  const ctx = read('src/state/XunyeContext.tsx');
  assert.ok(ctx.includes('const searchDocIds = sourcePrefixStrip.docId'));
  assert.ok(ctx.includes('? [sourcePrefixStrip.docId]'));
  assert.ok(ctx.includes('const searchQuestion = sourcePrefixStrip.docId'));
  assert.ok(ctx.includes('stripSourceTitlePrefix(prior, docsAtSend).question'));

  const prior = collectPriorQuestions([
    { question: rawQuestion, resolvedQuestion: rawQuestion, answer: '', hits: [] },
  ]).map((item) => stripSourceTitlePrefix(item, fixture.docs).question);
  assert.deepEqual(prior, ['什么是漏提醒？']);
  const follow = resolveFollowUp('那它和误报有什么区别？', prior);
  assert.equal(follow.rewritten, true);
  assert.equal(follow.resolved.includes('什么是漏提醒和'), false, follow.resolved);
  assert.ok(follow.resolved.includes('漏提醒和误报'), follow.resolved);
});

test('X8-C 四个基础概念各 30 个种子可换数重算，数值约束、无泄露、无重复签名', async () => {
  const fixture = await buildDemoFixture();
  const scan = scanFreqDeduceSource(fixture.docs, fixture.docs.map((doc) => doc.id));
  assert.equal(scan.status, 'ready');
  const originalMetrics = computeFreqMetrics(scan.source, scan.source.baseline);
  for (const concept of CONCEPTS) {
    const signatures = new Map();
    for (let seedNonce = 0; seedNonce < 30; seedNonce += 1) {
      const result = variantFor(fixture, concept, seedNonce);
      assertFreqVariantValid(fixture, concept, result, originalMetrics, scan.source.unit);
      assert.equal(
        signatures.has(result.meta.variantSignature),
        false,
        `${concept} 签名重复 seed=${seedNonce} prev=${signatures.get(result.meta.variantSignature)} sig=${result.meta.variantSignature} stem=${result.question.stem}`,
      );
      signatures.set(result.meta.variantSignature, seedNonce);
    }
    assert.equal(signatures.size, 30);
  }
});

test('X8-C 另一份单位与数字不同的频数资料：结果随资料变化', async () => {
  const fixture = await buildDemoFixture();
  const altSeed = {
    key: 'alt-freq',
    title: '紧急度分层抽检表',
    type: 'md',
    text: `# 紧急度分层抽检表

| 等级 | 真实问题（件） | 非真实问题（件） | 规则提醒 |
| --- | --- | --- | --- |
| 1 | 5 | 15 | 否 |
| 2 | 10 | 10 | 否 |
| 3 | 15 | 15 | 是 |
| 4 | 10 | 10 | 是 |
| 合计 | 40 | 50 | — |
`,
  };
  const altBuilt = makeDocFromText(altSeed, 3);
  const altDoc = altBuilt.doc;
  const docs = [fixture.noteDoc, altDoc];
  const chunks = [
    ...fixture.chunks.filter((chunk) => chunk.docId === fixture.noteDoc.id),
    ...altBuilt.chunks,
  ];
  const extracted = extractFreqDeduceSource(altDoc);
  assert.equal(extracted.status, 'ready');
  const altMetrics = computeFreqMetrics(extracted.source, extracted.source.baseline);
  assert.equal(extracted.source.unit, '件');
  assert.notEqual(extracted.source.unit, '条');
  const altResult = variantFor(fixture, '命中', 0, { docs, chunks });
  const defaultResult = variantFor(fixture, '命中', 0);
  assertFreqVariantValid(fixture, '命中', altResult, altMetrics, '件');
  assert.ok(altResult.question.stem.includes('件'), altResult.question.stem);
  assert.notEqual(
    altResult.question.answerText.replace(/\s*件$/, ''),
    defaultResult.question.answerText.replace(/\s*条$/, ''),
  );
  assert.notEqual(altResult.question.stem, defaultResult.question.stem);
});

test('X8-C 没有频数资料与来源版本变化：仍禁用并给出原因', async () => {
  const fixture = await buildDemoFixture();
  const noFreqDocs = [fixture.noteDoc];
  const noFreqChunks = fixture.chunks.filter((chunk) => chunk.docId === fixture.noteDoc.id);
  const noFreq = variantFor(fixture, '命中', 0, { docs: noFreqDocs, chunks: noFreqChunks });
  assert.equal(noFreq.enabled, false);
  assert.equal(noFreq.question, undefined);
  assert.ok(/受控|数值|条件/.test(noFreq.reason ?? ''), noFreq.reason);

  const staleNote = {
    ...fixture.noteDoc,
    revisionId: 'rev-demo-note-2',
    revisionNo: 2,
  };
  const stale = variantFor(fixture, '命中', 0, {
    docs: [staleNote, fixture.gridDoc],
  });
  assert.equal(stale.enabled, false);
  assert.equal(stale.question, undefined);
  assert.ok((stale.reason ?? '').includes('版本'), stale.reason);
});

test('X8-C 变式答对解除当前待办、保留历史并生成隔日题；答错不解除', async () => {
  const fixture = await buildDemoFixture();
  const { record, question: originalQuestion } = fixture.recordFor('命中');
  const variant = variantFor(fixture, '命中', 0);
  assert.equal(variant.enabled, true, variant.reason);
  const variantQuestion = variant.question;
  const resolvedAt = 9000;
  const correctAttempt = {
    id: 'att-variant-correct',
    createdAt: resolvedAt,
    submitted: true,
    provenance: 'local_compose',
    idempotencyKey: 'quizsub-att-variant-correct',
    questions: [variantQuestion],
    answers: [variantQuestion.answerText],
  };
  const afterCorrect = buildWrongAnswerIndex({
    notebookId: 'nb-c',
    docs: fixture.docs,
    chunks: fixture.chunks,
    attempts: [fixture.attempt, correctAttempt],
  });
  assert.equal(afterCorrect.pendingGroups.some((group) => group.concept === '命中'), false);
  assert.equal(afterCorrect.resolvedGroups.some((group) => group.concept === '命中'), true);
  assert.equal(afterCorrect.records.some((item) => item.id === record.id), true, '历史记录必须保留');
  const recheck = buildReviewRecheckTask({
    record,
    originalQuestion,
    docs: fixture.docs,
    chunks: fixture.chunks,
    attempts: [fixture.attempt, correctAttempt],
    resolvedAt,
    sourceAttemptId: correctAttempt.id,
    sourceVariantQuestionId: variantQuestion.id,
  });
  assert.equal(recheck.enabled, true, recheck.reason);
  assert.ok(recheck.task);
  assert.equal(recheck.task.dueAt, resolvedAt + RECHECK_DELAY_MS);
  assert.equal(recheck.task.reviewKey, record.reviewKey);
  assert.equal(recheck.task.question.variant?.isRecheck, true);
  assert.equal(recheck.task.question.stem.includes(recheck.task.question.answerText), false);
  assert.equal(evaluateQuizCalc(recheck.task.question.calc, recheck.task.question.variant.calcInput).ok, true);

  const wrongAttempt = {
    id: 'att-variant-wrong',
    createdAt: resolvedAt,
    submitted: true,
    provenance: 'local_compose',
    idempotencyKey: 'quizsub-att-variant-wrong',
    questions: [variantQuestion],
    answers: ['0 条'],
  };
  const afterWrong = buildWrongAnswerIndex({
    notebookId: 'nb-c',
    docs: fixture.docs,
    chunks: fixture.chunks,
    attempts: [fixture.attempt, wrongAttempt],
  });
  assert.equal(afterWrong.pendingGroups.some((group) => group.concept === '命中'), true);
  assert.equal(afterWrong.resolvedGroups.some((group) => group.concept === '命中'), false);
  assert.equal(afterWrong.records.some((item) => item.id === record.id), true);
});

test('X8-C 导出备份再恢复后，新变式记录可读', async () => {
  const fixture = await buildDemoFixture();
  const variant = variantFor(fixture, '命中', 0);
  assert.equal(variant.enabled, true, variant.reason);
  const variantQuestion = variant.question;
  const workspace = createDefaultWorkspace(1000);
  workspace.quizAttempts = [
    {
      id: 'att-backup',
      createdAt: 3000,
      submitted: true,
      provenance: 'local_compose',
      idempotencyKey: 'quizsub-att-backup',
      questions: [variantQuestion],
      answers: [variantQuestion.answerText],
    },
  ];
  const snapshot = {
    notebook: {
      id: 'nb-c',
      name: 'C轮变式学习本',
      createdAt: 1,
      updatedAt: 2,
      isDefault: true,
      allowDemoSeed: false,
    },
    docs: fixture.docs.map((doc) => ({ ...doc, notebookId: 'nb-c' })),
    chunks: fixture.chunks.map((chunk) => ({ ...chunk, notebookId: 'nb-c' })),
    workspace,
  };
  const backup = buildNotebookBackup(snapshot, { now: 4000 });
  const verified = verifyNotebookBackup(JSON.stringify(backup));
  assert.equal(verified.ok, true, verified.issues.join('；'));
  const plan = prepareNotebookRestore(verified.backup, [], { now: 5000 });
  const restoredAttempt = plan.restored.workspace.quizAttempts[0];
  assert.ok(restoredAttempt);
  const restoredQuestion = restoredAttempt.questions[0];
  assert.ok(restoredQuestion.variant, '恢复后变式元数据应可读');
  assert.equal(restoredQuestion.variant.calcInput, variant.meta.calcInput);
  assert.equal(restoredQuestion.variant.variantSignature, variant.meta.variantSignature);
  assert.equal(restoredQuestion.answerText, variantQuestion.answerText);
  assert.equal(
    evaluateQuizCalc(restoredQuestion.calc, restoredQuestion.variant.calcInput).value,
    restoredQuestion.answerText,
  );
  assert.equal(restoredQuestion.stem, variantQuestion.stem);
});

test('X8-C 变式题干、错因短篇与数值题干：无「为为」「。。」「。；」，数值题带条件与单位', async () => {
  const fixture = await buildDemoFixture();
  for (const concept of CONCEPTS) {
    for (let seedNonce = 0; seedNonce < 8; seedNonce += 1) {
      const result = variantFor(fixture, concept, seedNonce);
      assert.equal(result.enabled, true, result.reason);
      assert.equal(/为为|。。|。；/.test(result.question.stem), false, result.question.stem);
      assert.equal(/为为|。。|。；/.test(result.question.explanation), false, result.question.explanation);
    }
    const { group } = fixture.recordFor(concept);
    const lecture = buildWrongCauseShortLecture({
      group,
      docs: fixture.docs,
      chunks: fixture.chunks,
    });
    assert.equal(lecture.enabled, true, lecture.reason);
    assert.equal(/为为|。。|。；/.test(lecture.explanationText), false, lecture.explanationText);
    for (const line of lecture.script.lines) {
      assert.equal(/为为|。。|。；/.test(line.text), false, line.text);
      assert.equal(/为为|。。|。；/.test(line.readText), false, line.readText);
    }
  }

  // candidateFromDocs 分数标签提取：不得把“命中率为”整段当标签
  const quote = '命中率为 36/75，命中 36 条。';
  const fracSeed = {
    key: 'doc-frac',
    title: '命中口径资料',
    type: 'md',
    text: `# 命中口径\n\n${quote}`,
  };
  const fracBuilt = makeDocFromText(fracSeed, 4);
  const doc = fracBuilt.doc;
  const chunks = fracBuilt.chunks;
  const rev = sourceRevisionOf(doc);
  const chunk = chunks.find((item) => item.text.includes('36/75'));
  const citation = {
    index: 1,
    chunkId: chunk.id,
    docId: doc.id,
    docTitle: doc.title,
    heading: chunk.heading,
    text: chunk.text,
    docType: doc.type,
    revisionNo: 1,
    snapshot: {
      docId: doc.id,
      chunkId: chunk.id,
      docTitle: doc.title,
      docType: doc.type,
      heading: chunk.heading,
      revisionId: rev.revisionId,
      revisionNo: 1,
      locator: '第 1 段',
      quote,
    },
  };
  const fracQuestion = {
    id: 'q-frac',
    type: 'single',
    stem: '命中率怎么算？',
    options: ['命中数除以提醒总数', '提醒总数除以命中数'],
    answer: 0,
    explanation: quote,
    citation,
    sourceQuote: quote,
    subject: '命中率',
  };
  const fracIndex = buildWrongAnswerIndex({
    notebookId: 'nb-c',
    docs: [doc],
    chunks,
    attempts: [
      {
        id: 'att-frac',
        createdAt: 1000,
        submitted: true,
        provenance: 'local_compose',
        idempotencyKey: 'quizsub-att-frac',
        questions: [fracQuestion],
        answers: [1],
      },
    ],
  });
  const fracRecord = fracIndex.records[0];
  const fracVariant = buildConceptVariant({
    record: fracRecord,
    originalQuestion: fracQuestion,
    docs: [doc],
    chunks,
    now: 2000,
  });
  assert.equal(fracVariant.enabled, true, fracVariant.reason);
  assert.equal(fracVariant.question.stem.includes('命中率为为'), false, fracVariant.question.stem);
  assert.equal(fracVariant.question.explanation.includes('为为'), false, fracVariant.question.explanation);
  assert.ok(fracVariant.question.explanation.includes('命中率'));
  assert.equal(/。。|。；/.test(fracVariant.question.explanation), false);

  // 数值题：原句数字前有括号条件时带条件与单位，不泄露答案
  const numericQuiz = generateQuiz({
    docs: [fixture.reviewDoc],
    chunks: fixture.chunks.filter((chunk) => chunk.docId === fixture.reviewDoc.id),
    checkedDocIds: [fixture.reviewDoc.id],
    turns: [],
    attempts: [],
    config: {
      scope: 'current',
      count: 20,
      difficulty: 'medium',
      types: ['numeric'],
    },
    now: 6000,
  });
  const hitQuestion = numericQuiz.questions.find(
    (question) => question.calc?.kind === 'literal' && question.calc.label === '命中',
  );
  assert.ok(hitQuestion, '默认抽检记录应生成「命中」数值题');
  assert.ok(hitQuestion.stem.includes('风险分 ≥ 3 才提醒'), hitQuestion.stem);
  assert.ok(hitQuestion.stem.includes('条'), hitQuestion.stem);
  assert.equal(hitQuestion.stem.includes(hitQuestion.answerText), false, hitQuestion.stem);
  const conditionalLiteral = numericQuiz.questions.find(
    (question) => question.calc?.kind === 'literal' && question.stem.includes('的条件下'),
  );
  assert.ok(conditionalLiteral, '应能生成带条件的数值题');
  assert.ok(conditionalLiteral.stem.includes(conditionalLiteral.calc.unit));
  assert.equal(conditionalLiteral.stem.includes(conditionalLiteral.answerText), false);
});

test('X8-C 默认资料故意全错后「命中」「漏提醒」两组都能换题，右栏/答题页/只听错因同源', async () => {
  const fixture = await buildDemoFixture();
  for (const concept of ['命中', '漏提醒']) {
    const { group, record, question } = fixture.recordFor(concept);
    const base = buildVariantWeakSegment(group);
    assert.equal(base.enabled, true, base.reason);
    const result = buildConceptVariant({
      record,
      originalQuestion: question,
      docs: fixture.docs,
      chunks: fixture.chunks,
      now: 3000,
    });
    assert.equal(result.enabled, true, result.reason);
    assert.ok(result.question && result.question.stem.includes('换一组记录：'));
  }
  const ctx = read('src/state/XunyeContext.tsx');
  const right = read('src/components/RightPanel.tsx');
  const graph = read('src/components/tabs/GraphTab.tsx');
  const overlay = read('src/components/QuizOverlay.tsx');
  const card = read('src/components/QuizQuestionCard.ts');
  assert.ok(ctx.includes('buildConceptVariant({'));
  assert.ok(ctx.includes('docs: docsRef.current'));
  assert.ok(ctx.includes('chunks: chunksRef.current'));
  assert.ok(right.includes('checkConceptVariant(group)'));
  assert.ok(right.includes('openVariantQuiz(group)'));
  assert.ok(graph.includes('checkConceptVariant(group)'));
  assert.ok(overlay.includes('checkConceptVariant(wrongRecord)'));
  assert.ok(overlay.includes('variantCheck={wrongRecord ? checkConceptVariant(wrongRecord) : undefined}'));
  assert.ok(card.includes('props.variantCheck ? props.variantCheck.enabled : true'));
  assert.ok(card.includes('13px'));
  assert.ok(card.includes('换一道再试'));
  assert.equal(ctx.includes('变式练习'), false);
  assert.equal(overlay.includes('变式练习'), false);
  assert.equal(right.includes('变式练习'), false);
  assert.equal(graph.includes('变式练习'), false);
  assert.equal(card.includes('变式练习'), false);
});

test('X8-C 答题卡按钮说真话、每题只留一处原句；结果区先给下一步', async () => {
  const fixture = await buildDemoFixture();
  const { record, question: originalQuestion } = fixture.recordFor('命中');
  const variant = variantFor(fixture, '命中', 0);
  assert.equal(variant.enabled, true, variant.reason);
  const baseProps = {
    question: variant.question,
    index: 0,
    total: 1,
    answer: '0 条',
    submitted: true,
    wrongRecord: record,
    citation: variant.question.citation,
    onOpenOriginal: () => {},
    onStartVariant: () => {},
    renderSource: () => null,
  };
  const disabledHtml = renderToStaticMarkup(
    React.createElement(QuizQuestionCard, {
      ...baseProps,
      variantCheck: { enabled: false, reason: '没有可重算的频数资料，换一道验证已禁用' },
    }),
  );
  assert.doesNotMatch(disabledHtml, /data-wrong-action="variant"|换一道再试/);
  assert.ok(disabledHtml.includes('这道题暂时不能换题，可以回看原句。'));
  assert.ok(disabledHtml.includes('font-size:13px') || disabledHtml.includes('font-size: 13px'));
  assert.ok(disabledHtml.includes('看原句'));
  const enabledHtml = renderToStaticMarkup(
    React.createElement(QuizQuestionCard, {
      ...baseProps,
      variantCheck: { enabled: true },
    }),
  );
  assert.ok(enabledHtml.includes('data-wrong-action="variant"') && enabledHtml.indexOf('换一道再试') > enabledHtml.indexOf('看原句'));
  assert.equal(enabledHtml.includes('disabled="" data-wrong-action="variant"'), false);
  // 解析区与错因区重复同一句时只保留一处，角标、版本、段号与错因标签仍保留
  const quote = record.quote;
  const occurrences = disabledHtml.split(quote).length - 1;
  assert.ok(occurrences <= 1, `原句应只出现一处，实际 ${occurrences} 次`);
  assert.ok(disabledHtml.includes('错题解析 · 原文依据'));
  assert.ok(disabledHtml.includes('同版原句'));
  assert.ok(disabledHtml.includes(record.cause.label));
  assert.ok(disabledHtml.includes('错因定位：'));

  const overlay = read('src/components/QuizOverlay.tsx');
  assert.ok(overlay.includes('先看第一处错因'));
  assert.match(overlay, /wrongRecord && checkConceptVariant\(wrongRecord\).enabled\s*\? '错题已放进待复习。看完原句，可以换一道再试。'\s*: '错题已放进待复习。先看错因和原句。'/);
  assert.ok(overlay.includes('这处错因已解除，24 小时后再复查一次。'));
  assert.ok(overlay.includes('这处错因已解除。'));
  assert.ok(overlay.includes('data-result-action="first-wrong"'));
  assert.ok(overlay.includes('focusFirstWrong'));
  assert.ok(overlay.includes('reviewRechecks'));
  assert.ok(originalQuestion);
});
