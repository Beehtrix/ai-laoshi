import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

const CONCEPT_SENTENCE = '良率：良品数除以投入总数再乘以 100% 得到的比例。';
const CONDITION_SENTENCE = '当投入总数为 0 时，良率写成“条件未定义”，不能写成 0%。';
const RATIO_SENTENCE = '当前批次记录良品数 447 件，投入总数 1000 件，测得良率 44.7%。';
const UNRELATED_SENTENCE = '无关段落：烧结炉门打开前必须泄压到 0 kPa，和本错因没有关系。';

let lectureLibPromise;
let reviewLibPromise;
async function lectureLib() {
  lectureLibPromise ??= import('../src/lib/wrongCauseLecture.ts');
  return lectureLibPromise;
}
async function reviewLib() {
  reviewLibPromise ??= import('../src/lib/wrongReview.ts');
  return reviewLibPromise;
}
async function variantLib() {
  return import('../src/lib/variantReview.ts');
}

function buildFixture() {
  const heading = '前提与公式';
  const paragraphs = [CONCEPT_SENTENCE, CONDITION_SENTENCE, RATIO_SENTENCE];
  let readerText = heading;
  const blocks = [{ type: 'h', text: heading, start: 0, end: heading.length }];
  for (const p of paragraphs) {
    readerText += '\n\n' + p;
    const start = readerText.length - p.length;
    blocks.push({ type: 'p', text: p, start, end: start + p.length });
  }
  readerText += '\n\n' + UNRELATED_SENTENCE;
  const unrelatedStart = readerText.length - UNRELATED_SENTENCE.length;
  blocks.push({
    type: 'p',
    text: UNRELATED_SENTENCE,
    start: unrelatedStart,
    end: unrelatedStart + UNRELATED_SENTENCE.length,
  });
  const doc = {
    id: 'doc-a',
    title: '热压工艺记录',
    type: 'md',
    size: 3000,
    addedAt: 1000,
    source: 'user',
    readerText,
    blocks,
    chunkCount: 2,
    charCount: readerText.length,
    revisionId: 'rev-a-2',
    revisionNo: 2,
  };
  const chunk = {
    id: 'chunk-a-1',
    docId: doc.id,
    order: 0,
    heading,
    text: paragraphs.join(''),
    start: blocks[1].start,
    end: blocks[blocks.length - 2].end,
    terms: ['良率', '条件未定义', '良品数'],
  };
  const unrelatedChunk = {
    id: 'chunk-a-2',
    docId: doc.id,
    order: 1,
    heading: '设备安全',
    text: UNRELATED_SENTENCE,
    start: unrelatedStart,
    end: unrelatedStart + UNRELATED_SENTENCE.length,
    terms: ['烧结炉', '泄压'],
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
      quote,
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
    calc: {
      kind: 'ratio_percent',
      numeratorLabel: '良品数',
      denominatorLabel: '投入总数',
      resultLabel: '良率',
    },
  };
  const attempt = {
    id: 'att-1',
    createdAt: 100,
    submitted: true,
    provenance: 'local_compose',
    idempotencyKey: 'quizsub-att-1',
    questions: [conceptQuestion, conditionQuestion, arithmeticQuestion],
    answers: [1, '0%', '44.8%'],
  };
  return { doc, chunk, unrelatedChunk, attempt };
}

async function buildGroups() {
  const W = await reviewLib();
  const fixture = buildFixture();
  const index = W.buildWrongAnswerIndex({
    notebookId: 'nb-test',
    docs: [fixture.doc],
    chunks: [fixture.chunk, fixture.unrelatedChunk],
    attempts: [fixture.attempt],
  });
  return { fixture, index };
}

test('R6-5 改前复现：缺少错因定向双人短篇、播完变式接线与昨日复查导入到期入口', async () => {
  assert.ok(exists('src/lib/wrongCauseLecture.ts'), '应新增错因定向双人短篇纯模块');
  const right = read('src/components/RightPanel.tsx');
  const ctx = read('src/state/XunyeContext.tsx');
  const vr = read('src/lib/variantReview.ts');
  const css = read('src/styles/app.css');
  assert.ok(right.includes('createWrongCauseLectureSession') || right.includes('buildWrongCauseShortLecture'));
  assert.ok(right.includes('data-cause-lecture'), '研习室应展示错因短篇与失败/解释文本状态');
  assert.ok(vr.includes('buildRecheckTaskFromTestRecord'));
  assert.ok(vr.includes('importReviewRechecksFromTestRecords'));
  assert.ok(ctx.includes('importReviewRechecksFromTestRecords'));
  assert.ok(css.includes('.review-cause-lecture'));
});

test('R6-5 错因队列接成 20–90 秒定向双人短篇：证据仅原句与必要邻句，隔离无关段落', async () => {
  const L = await lectureLib();
  const W = await reviewLib();
  const { fixture, index } = await buildGroups();
  const queue = W.buildWrongCauseSpeechQueue(index.activeGroups);
  assert.equal(queue.length, 3);
  const groupsByKey = new Map(index.activeGroups.map((group) => [group.key, group]));

  for (const item of queue) {
    const group = groupsByKey.get(item.groupKey);
    assert.ok(group, '队列条目应能对应到真实错因组');
    const collected = L.collectWrongCauseEvidence({
      group,
      docs: [fixture.doc],
      chunks: [fixture.chunk, fixture.unrelatedChunk],
    });
    assert.equal(collected.enabled, true, collected.reason);
    assert.ok(collected.evidence);
    assert.equal(collected.evidence.quote, group.quote);
    assert.ok(
      collected.evidence.adjacentQuotes.every(
        (q) =>
          q === CONCEPT_SENTENCE ||
          q === CONDITION_SENTENCE ||
          q === RATIO_SENTENCE,
      ),
      '邻句只能是同一原句的直接相邻句，不能跨到无关段落',
    );
    assert.equal(
      collected.evidence.adjacentQuotes.some((q) => q.includes('烧结炉门')),
      false,
    );

    const built = L.buildWrongCauseShortLecture({
      group,
      docs: [fixture.doc],
      chunks: [fixture.chunk, fixture.unrelatedChunk],
    });
    assert.equal(built.enabled, true, built.reason);
    assert.ok(built.script, '应生成双人短篇脚本');
    const script = built.script;
    assert.ok(script.lines.length >= 4, '短篇应有多句双人问答');
    const speakers = new Set(script.lines.map((line) => line.speaker));
    assert.ok(speakers.has('甲') && speakers.has('乙'), '必须是甲、乙双人短篇');
    assert.ok(script.estimatedDurationSec >= 20, `时长不得低于 20 秒：${script.estimatedDurationSec}`);
    assert.ok(script.estimatedDurationSec <= 90, `时长不得超过 90 秒：${script.estimatedDurationSec}`);
    assert.ok(script.explanationText.includes(group.quote), '解释文本应保留错因原句');
    assert.ok(script.explanationText.includes(group.cause.label), '解释文本应保留错因标签');
    assert.equal(L.verifyWrongCauseLectureEvidence(script, collected.evidence), true);

    // 每条短篇声明的证据必须严格在原句/必要邻句集合内，且原句逐字存在于来源块
    const allowed = [collected.evidence.quote, ...collected.evidence.adjacentQuotes];
    assert.ok(script.evidence.originalQuote === collected.evidence.quote);
    assert.ok(
      script.evidence.adjacentQuotes.every((q) => collected.evidence.adjacentQuotes.includes(q)),
    );
    const evidenceLines = script.lines.filter((line) => line.evidenceQuote);
    assert.ok(evidenceLines.length >= 1);
    assert.ok(
      evidenceLines.some(
        (line) => line.evidenceQuote === collected.evidence.quote && line.evidenceRole === 'original',
      ),
      '短篇必须引用原句原文',
    );
    for (const line of evidenceLines) {
      assert.ok(allowed.includes(line.evidenceQuote), `出现越界证据：${line.evidenceQuote}`);
      const sourceText = fixture.doc.readerText.replace(/\s+/g, '');
      assert.ok(sourceText.includes(line.evidenceQuote.replace(/\s+/g, '')));
    }

    // 无关段落不得混入脚本正文或朗读文本
    const spoken = [
      script.title,
      script.explanationText,
      ...script.lines.flatMap((line) => [line.text, line.readText]),
    ].join('\n');
    assert.equal(spoken.includes('烧结炉门'), false, '不得把其他段落的证据混入短篇');
  }

  // 具体证据：概念错因只引原句；条件错因引用原句 + 必要邻句
  const conceptGroup = index.activeGroups.find((group) => group.cause.kind === 'concept');
  const conditionGroup = index.activeGroups.find((group) => group.cause.kind === 'condition');
  const conceptBuilt = L.buildWrongCauseShortLecture({
    group: conceptGroup,
    docs: [fixture.doc],
    chunks: [fixture.chunk, fixture.unrelatedChunk],
  });
  assert.equal(conceptBuilt.script.evidence.originalQuote, CONCEPT_SENTENCE);
  const conditionCollected = L.collectWrongCauseEvidence({
    group: conditionGroup,
    docs: [fixture.doc],
    chunks: [fixture.chunk, fixture.unrelatedChunk],
  });
  assert.ok(conditionCollected.evidence.adjacentQuotes.length >= 1);
  const conditionBuilt = L.buildWrongCauseShortLecture({
    group: conditionGroup,
    docs: [fixture.doc],
    chunks: [fixture.chunk, fixture.unrelatedChunk],
  });
  assert.equal(conditionBuilt.script.evidence.originalQuote, CONDITION_SENTENCE);
  assert.ok(
    conditionBuilt.script.lines.some((line) => line.evidenceRole === 'adjacent'),
    '条件错因应引用必要邻句解释前提',
  );
  assert.ok(
    conditionBuilt.script.lines
      .filter((line) => line.evidenceRole === 'adjacent')
      .every((line) => conditionCollected.evidence.adjacentQuotes.includes(line.evidenceQuote)),
  );

  // 反例：篡改证据行/邻句越界都不得通过证据校验
  const tampered = {
    ...conceptBuilt.script,
    lines: conceptBuilt.script.lines.map((line, i) =>
      i === 0
        ? { ...line, evidenceQuote: UNRELATED_SENTENCE, evidenceRole: 'original' }
        : line,
    ),
  };
  assert.equal(L.verifyWrongCauseLectureEvidence(tampered, conceptBuilt.script.evidence), false);
  const outOfScopeAdjacent = {
    ...conceptBuilt.script,
    evidence: { ...conceptBuilt.script.evidence, adjacentQuotes: [UNRELATED_SENTENCE] },
  };
  assert.equal(
    L.verifyWrongCauseLectureEvidence(outOfScopeAdjacent, conceptBuilt.script.evidence),
    false,
  );

  // 短句也能补足到 20 秒；超长原句不得硬塞进 >90 秒短篇，应保留解释文本并失败
  const shortDoc = {
    ...fixture.doc,
    id: 'doc-short',
    title: '短句记录',
    revisionId: 'rev-short-1',
    revisionNo: 1,
    readerText: '要求：先看分母。',
    blocks: [{ type: 'p', text: '要求：先看分母。', start: 0, end: 9 }],
  };
  const shortChunk = {
    id: 'chunk-short',
    docId: 'doc-short',
    order: 0,
    heading: '短句',
    text: '要求：先看分母。',
    start: 0,
    end: 9,
    terms: [],
  };
  const baseGroup = index.activeGroups[0];
  const shortGroup = {
    ...baseGroup,
    key: 'short-group',
    docId: 'doc-short',
    docTitle: '短句记录',
    revisionId: 'rev-short-1',
    revisionNo: 1,
    chunkId: 'chunk-short',
    heading: '短句',
    concept: '分母检查',
    quote: '要求：先看分母。',
    cause: { ...baseGroup.cause, kind: 'concept', label: '概念错因', detail: '漏看分母。' },
    anchor: { ...baseGroup.anchor, sourceId: 'doc-short', revisionId: 'rev-short-1', quote: '要求：先看分母。' },
    paragraphNo: 1,
  };
  const shortBuilt = L.buildWrongCauseShortLecture({
    group: shortGroup,
    docs: [shortDoc],
    chunks: [shortChunk],
  });
  assert.equal(shortBuilt.enabled, true, shortBuilt.reason);
  assert.ok(shortBuilt.script.estimatedDurationSec >= 20, '极短原句应补足到 20 秒以上');

  const longSentence = `超长原句：${'这是需要核对但过长的原文说明。'.repeat(30)}`;
  const longDoc = {
    ...shortDoc,
    id: 'doc-long',
    title: '超长记录',
    revisionId: 'rev-long-1',
    readerText: longSentence,
    blocks: [{ type: 'p', text: longSentence, start: 0, end: longSentence.length }],
  };
  const longChunk = {
    id: 'chunk-long',
    docId: 'doc-long',
    order: 0,
    heading: '超长',
    text: longSentence,
    start: 0,
    end: longSentence.length,
    terms: [],
  };
  const longGroup = {
    ...shortGroup,
    key: 'long-group',
    docId: 'doc-long',
    docTitle: '超长记录',
    revisionId: 'rev-long-1',
    chunkId: 'chunk-long',
    heading: '超长',
    quote: longSentence,
    anchor: { ...shortGroup.anchor, sourceId: 'doc-long', revisionId: 'rev-long-1', quote: longSentence },
  };
  const longBuilt = L.buildWrongCauseShortLecture({
    group: longGroup,
    docs: [longDoc],
    chunks: [longChunk],
  });
  assert.equal(longBuilt.enabled, false, '超长证据不得生成超过 90 秒的短篇');
  assert.match(longBuilt.reason ?? '', /90/);
  assert.ok(longBuilt.explanationText.includes(longSentence), '失败时必须保留解释文本');
});

test('R6-5 错因短篇失败分支：版本失效/伪造原句/不支持语音/播报失败/变式未接通均保留解释文本', async () => {
  const L = await lectureLib();
  const { fixture, index } = await buildGroups();
  const conceptGroup = index.activeGroups.find((group) => group.cause.kind === 'concept');

  // 版本变化
  const newDoc = { ...fixture.doc, revisionId: 'rev-a-3', revisionNo: 3 };
  const staleCollected = L.collectWrongCauseEvidence({
    group: conceptGroup,
    docs: [newDoc],
    chunks: [fixture.chunk, fixture.unrelatedChunk],
  });
  assert.equal(staleCollected.enabled, false);
  assert.match(staleCollected.reason ?? '', /版本/);
  const staleBuilt = L.buildWrongCauseShortLecture({
    group: conceptGroup,
    docs: [newDoc],
    chunks: [fixture.chunk, fixture.unrelatedChunk],
  });
  assert.equal(staleBuilt.enabled, false);
  assert.ok(staleBuilt.explanationText.includes(CONCEPT_SENTENCE), '版本失效仍保留解释文本');

  // 伪造原句不能生成
  const fakeGroup = { ...conceptGroup, quote: '伪造原句：这段话在资料里完全不存在。' };
  const fakeBuilt = L.buildWrongCauseShortLecture({
    group: fakeGroup,
    docs: [fixture.doc],
    chunks: [fixture.chunk, fixture.unrelatedChunk],
  });
  assert.equal(fakeBuilt.enabled, false);
  assert.match(fakeBuilt.reason ?? '', /找不到|无法|编造/);
  assert.ok(fakeBuilt.explanationText.includes('伪造原句'));

  // 正常建立短篇会话，但不支持本地语音：失败态 + 解释文本
  const baseSession = L.createWrongCauseLectureSession({
    group: conceptGroup,
    docs: [fixture.doc],
    chunks: [fixture.chunk, fixture.unrelatedChunk],
  });
  assert.equal(baseSession.status, 'ready');
  assert.ok(baseSession.explanationText.includes(CONCEPT_SENTENCE));
  assert.ok(baseSession.script);
  const noTts = L.beginWrongCauseLecture(baseSession, false);
  assert.equal(noTts.status, 'failed');
  assert.equal(noTts.failureStage, 'tts');
  assert.match(noTts.failureReason ?? '', /语音|接通|支持/);
  assert.equal(noTts.explanationText, baseSession.explanationText, '未接通必须保留解释文本');
  assert.equal(noTts.script?.lines.length, baseSession.script.lines.length, '未接通仍保留脚本文本');

  // 播报中途失败：保留解释文本，且不能打开变式
  let speaking = L.beginWrongCauseLecture(baseSession, true);
  assert.equal(speaking.status, 'speaking');
  assert.equal(speaking.activeLineIndex, 0);
  speaking = L.advanceWrongCauseLectureLine(speaking);
  assert.equal(speaking.activeLineIndex, 1);
  const broken = L.failWrongCauseLectureSpeaking(speaking, '本地语音中断');
  assert.equal(broken.status, 'failed');
  assert.equal(broken.failureStage, 'tts');
  assert.match(broken.failureReason ?? '', /中断/);
  assert.equal(broken.explanationText, baseSession.explanationText);
  const afterFail = L.completeWrongCauseLecture(broken, { enabled: true });
  assert.equal(afterFail.openVariant, false, '播报失败后不得假装已播完换变式');

  // 正常播完：直接请求换一道变式
  let done = L.beginWrongCauseLecture(baseSession, true);
  for (let i = 0; i < baseSession.script.lines.length - 1; i += 1) {
    done = L.advanceWrongCauseLectureLine(done);
    assert.equal(done.status, 'speaking');
  }
  done = L.advanceWrongCauseLectureLine(done);
  assert.equal(done.status, 'completed');
  const switchOk = L.completeWrongCauseLecture(done, { enabled: true });
  assert.equal(switchOk.openVariant, true);
  assert.equal(switchOk.session.status, 'variant_opened');
  assert.equal(switchOk.session.variantRequested, true);
  assert.equal(switchOk.session.explanationText, baseSession.explanationText);

  // 变式未接通：保留解释文本与失败状态，不得静默完成
  const switchFail = L.completeWrongCauseLecture(done, {
    enabled: false,
    reason: '同一概念缺少可重算数值/条件，变式入口已禁用',
  });
  assert.equal(switchFail.openVariant, false);
  assert.equal(switchFail.session.status, 'failed');
  assert.equal(switchFail.session.failureStage, 'variant');
  assert.match(switchFail.session.failureReason ?? '', /变式入口已禁用/);
  assert.equal(switchFail.session.explanationText, baseSession.explanationText, '变式未接通保留解释文本');
});

test('R6-5 昨日复查导入：按记录原到期时间接通复查任务，未到期锁定不揭示，到期可答且不改历史/时钟', async () => {
  const V = await variantLib();
  const record = V.runSimulatedReviewScenario(1767225600000);
  const raw = V.serializeReviewTestRecords([record], record.createdAt + 2 * V.RECHECK_DELAY_MS);
  const parsed = V.parseReviewTestRecords(raw);
  assert.equal(parsed.ok, true);
  const parsedRecord = parsed.records[0];
  assert.equal(parsedRecord.dueAt, parsedRecord.createdAt + V.RECHECK_DELAY_MS);

  const snapshotBefore = JSON.stringify(record);
  const built = V.buildRecheckTaskFromTestRecord(record, { notebookId: 'nb-test' });
  assert.equal(built.enabled, true, built.reason);
  const task = built.task;
  assert.ok(task);
  assert.equal(task.id, record.recheck.taskId);
  assert.equal(task.origin, 'test_record_import');
  assert.equal(task.testOnly, true);
  assert.equal(task.simulated, true);
  assert.equal(task.testRecordId, record.id);
  assert.equal(task.notebookId, 'nb-test');
  assert.equal(task.createdAt, record.createdAt, '导入不改写创建时间');
  assert.equal(task.dueAt, record.dueAt, '导入不改写原到期时间');
  assert.equal(task.dueAt - task.createdAt, V.RECHECK_DELAY_MS);
  assert.equal(task.question.stem, record.recheck.stem);
  assert.equal(task.question.answerText, record.recheck.answerText);
  assert.equal(task.question.explanation, record.recheck.explanation);
  assert.equal(task.quote, record.quote);
  assert.equal(JSON.stringify(record), snapshotBefore, '导入不得篡改测试记录');

  // 未到期：锁定视图不包含题干/答案/解析，不能提前提交
  const clock = V.createIsolatedClock(record.createdAt + 3600 * 1000);
  const beforeNow = clock.now();
  const lockedView = V.getRecheckPublicView(task, clock);
  assert.equal(lockedView.state, 'locked');
  assert.equal(lockedView.canOpen, false);
  const lockedJson = JSON.stringify(lockedView);
  assert.equal(lockedJson.includes(record.recheck.stem), false, '未到期视图不得提前揭示题干');
  assert.equal(lockedJson.includes(record.recheck.answerText), false, '未到期视图不得提前揭示答案');
  assert.equal(lockedJson.includes(record.recheck.explanation), false, '未到期视图不得提前揭示解析');
  assert.equal(JSON.stringify(lockedView).includes(record.quote), false, '未到期视图不得提前揭示原句');
  const earlySubmit = V.submitRecheckAnswer(task, record.recheck.answerText, clock);
  assert.equal(earlySubmit.ok, false);
  assert.match(earlySubmit.reason ?? '', /尚未到期/);
  assert.equal(task.answeredAt, undefined);
  assert.equal(clock.now(), beforeNow, '检查到期状态不得推进或修改时钟');

  // 到期：到期入口可打开并提交，历史任务不被原地改写
  clock.set(record.dueAt - 1);
  assert.equal(V.getRecheckPublicView(task, clock).state, 'locked', '到期前 1ms 仍锁定');
  clock.set(record.dueAt);
  const dueView = V.getRecheckPublicView(task, clock);
  assert.equal(dueView.state, 'due');
  assert.equal(dueView.canOpen, true);
  assert.equal(dueView.question.stem, record.recheck.stem);
  const wrongSubmit = V.submitRecheckAnswer(task, '0%', clock);
  assert.equal(wrongSubmit.ok, true);
  assert.equal(wrongSubmit.result.correct, false);
  const submit = V.submitRecheckAnswer(task, record.recheck.answerText, clock);
  assert.equal(submit.ok, true);
  assert.equal(submit.result.correct, true);
  assert.equal(submit.task.answeredAt, record.dueAt);
  assert.equal(task.answeredAt, undefined, '提交复查不得修改传入的历史任务对象');
  assert.equal(JSON.stringify(record), snapshotBefore, '到期复查不得改写历史测试记录');
  assert.equal(clock.now(), record.dueAt);

  // 负例：非测试记录、到期时间被篡改、复查字段缺失都拒绝导入
  const notTestOnly = V.buildRecheckTaskFromTestRecord(
    { ...record, id: 'bad-1', testOnly: false },
    { notebookId: 'nb-test' },
  );
  assert.equal(notTestOnly.enabled, false);
  const notSimulated = V.buildRecheckTaskFromTestRecord(
    { ...record, id: 'bad-2', simulated: false },
    { notebookId: 'nb-test' },
  );
  assert.equal(notSimulated.enabled, false);
  const wrongDelay = V.buildRecheckTaskFromTestRecord(
    {
      ...record,
      id: 'bad-3',
      dueAt: record.dueAt + 1,
      recheck: { ...record.recheck, taskId: 'recheck-bad-3', dueAt: record.dueAt + 1 },
    },
    { notebookId: 'nb-test' },
  );
  assert.equal(wrongDelay.enabled, false);
  assert.match(wrongDelay.reason ?? '', /24|到期/);
  const mismatchedRecheckDue = V.buildRecheckTaskFromTestRecord(
    {
      ...record,
      id: 'bad-4',
      recheck: { ...record.recheck, taskId: 'recheck-bad-4', dueAt: record.dueAt - 1 },
    },
    { notebookId: 'nb-test' },
  );
  assert.equal(mismatchedRecheckDue.enabled, false);
  const missingStem = V.buildRecheckTaskFromTestRecord(
    { ...record, id: 'bad-5', recheck: { ...record.recheck, taskId: 'recheck-bad-5', stem: '' } },
    { notebookId: 'nb-test' },
  );
  assert.equal(missingStem.enabled, false);

  // 合并导入：重复导入同一条幂等，不覆盖已作答复查，不改动已有其他历史任务
  const first = V.importReviewRechecksFromTestRecords({
    records: [record, record],
    existingTasks: [],
    notebookId: 'nb-test',
  });
  assert.equal(first.imported.length, 1);
  assert.equal(first.tasks.length, 1);
  assert.equal(first.skipped.length, 1);
  assert.equal(first.tasks[0].id, record.recheck.taskId);

  const existingAnswered = {
    ...first.tasks[0],
    answeredAt: record.dueAt + 500,
    userAnswer: record.recheck.answerText,
    correct: true,
  };
  const otherTask = {
    ...first.tasks[0],
    id: 'recheck-other-history',
    testRecordId: 'other-record',
    origin: 'variant_resolved',
    testOnly: undefined,
    simulated: undefined,
    answeredAt: 123456,
    userAnswer: '保留历史',
    correct: false,
  };
  const existingBefore = JSON.stringify([existingAnswered, otherTask]);
  const second = V.importReviewRechecksFromTestRecords({
    records: [record],
    existingTasks: [existingAnswered, otherTask],
    notebookId: 'nb-other',
  });
  assert.equal(second.imported.length, 0);
  assert.equal(second.skipped.length, 1);
  assert.equal(second.tasks.length, 2);
  assert.equal(second.tasks[0].id, existingAnswered.id);
  assert.equal(second.tasks[0].answeredAt, existingAnswered.answeredAt, '不得覆盖已作答复查历史');
  assert.equal(second.tasks[0].correct, true);
  assert.ok(second.tasks.some((t) => t.id === 'recheck-other-history' && t.answeredAt === 123456));
  assert.equal(JSON.stringify([existingAnswered, otherTask]), existingBefore, '合并不修改原任务数组/对象');
});

test('R6-5 源码守卫：错因短篇播完自动接变式、失败保留文本；昨日复查导入接线、到期入口与锁定不揭示', () => {
  const right = read('src/components/RightPanel.tsx');
  const ctx = read('src/state/XunyeContext.tsx');
  const vr = read('src/lib/variantReview.ts');
  const lib = read('src/lib/wrongCauseLecture.ts');
  const css = read('src/styles/app.css');
  const pkg = read('package.json');

  // 错因短篇接线与既有 R5-3 入口保留
  assert.ok(right.includes('buildWrongCauseSpeechQueue'));
  assert.ok(right.includes('wrongCauseListenState'));
  assert.ok(right.includes('data-review-action="listen-causes"'));
  assert.ok(right.includes('disabled={!causeListenState.enabled}'));
  assert.ok(right.includes('createWrongCauseLectureSession'));
  assert.ok(right.includes('beginWrongCauseLecture'));
  assert.ok(right.includes('completeWrongCauseLecture'));
  assert.ok(right.includes('openVariantQuiz'));
  assert.ok(right.includes('window.speechSynthesis.cancel()'));
  assert.ok(right.includes('data-cause-lecture'));
  assert.ok(right.includes('data-cause-lecture-status'));
  assert.ok(right.includes('失败'));
  assert.ok(right.includes('解释文本'));
  assert.ok(right.includes('review-cause-lecture'));
  assert.ok(right.includes('data-wrong-action="listen-cause-lecture"'));
  // 播完直接换变式：completeWrongCauseLecture -> openVariantQuiz 的真实调用
  const completeCall = right.indexOf('completeWrongCauseLecture(');
  const openCall = right.indexOf('openVariantQuiz(', completeCall);
  assert.ok(completeCall > 0 && openCall > completeCall, '播完应直接进入变式题');
  // 不支持语音时仍保留解释文本与失败状态
  assert.ok(lib.includes('未接通'));
  assert.ok(lib.includes('explanationText'));
  assert.ok(lib.includes('20'));
  assert.ok(lib.includes('90'));

  // 昨日复查导入与到期入口接线
  assert.ok(ctx.includes('importReviewRechecksFromTestRecords'));
  assert.ok(ctx.includes('reviewRechecks'));
  assert.ok(ctx.includes('importedRechecks'));
  assert.ok(right.includes('data-test-recheck-entry'));
  assert.ok(right.includes('data-recheck-origin'));
  assert.ok(right.includes('到期入口'));
  assert.ok(right.includes('未到期'));
  assert.ok(right.includes('getRecheckPublicView'));
  assert.ok(vr.includes('buildRecheckTaskFromTestRecord'));
  assert.ok(vr.includes('importReviewRechecksFromTestRecords'));

  // 导入只更新测试记录/复查任务，不碰历史作答与系统时钟
  const restoreStart = ctx.indexOf('const restoreReviewTestRecords = useCallback(');
  const restoreEnd = ctx.indexOf('const value = useMemo<XunyeContextValue>', restoreStart);
  assert.ok(restoreStart > 0 && restoreEnd > restoreStart);
  const restoreBlock = ctx.slice(restoreStart, restoreEnd);
  assert.equal(restoreBlock.includes('quizAttempts'), false, '恢复测试记录不得修改历史作答');
  assert.equal(/Date\.now\s*=/.test(restoreBlock), false, '不得修改系统时钟');
  assert.equal(/https?:\/\//.test(ctx), false);
  assert.equal(/https?:\/\//.test(lib), false);
  assert.equal(/https?:\/\//.test(vr), false);

  // 源码静态检查：样式只用令牌，不用渐变/硬编码颜色
  assert.match(css, /\.review-cause-lecture\s*\{/);
  assert.match(css, /\.review-test-recheck-entry\s*\{/);
  const r65Start = css.indexOf('/* R6-5');
  assert.ok(r65Start > 0, 'R6-5 样式块应存在');
  const r65Css = css.slice(r65Start);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(r65Css), false, 'R6-5 样式不得硬编码色值');
  assert.equal(/rgba?\(/.test(r65Css), false);
  assert.equal(/gradient\(/.test(r65Css), false);
  assert.ok(pkg.includes('tests/wrongCauseLecture.test.mjs'));
});
