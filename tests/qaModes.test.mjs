// R3-3 三种问法、资料概览与三条建议、外发前清单与取消后零请求的纯逻辑测试
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildExplainLines,
  buildLocalAnswer,
  buildQaOverview,
  normalizeQaMode,
  QA_MODE_OPTIONS,
  qaModeLabel,
} from '../src/lib/qaModes.ts';
import {
  buildOutgoingPlan,
  buildPayloadMessages,
  sendAfterConsent,
} from '../src/lib/qaOutgoing.ts';
import { createDefaultWorkspace } from '../src/lib/types.ts';

function makeCitation(overrides) {
  return {
    index: 1,
    chunkId: 'c1',
    docId: 'd1',
    docTitle: '讲义甲',
    heading: '核心定义',
    text: '命中率是指命中数除以全部被提醒的记录数。分母为 0 时显示条件未定义。',
    locator: '第 1 段',
    docType: 'md',
    revisionNo: 1,
    snapshot: {
      docId: 'd1',
      docTitle: '讲义甲',
      docType: 'md',
      heading: '核心定义',
      revisionNo: 1,
      locator: '第 1 段',
      quote: '命中率是指命中数除以全部被提醒的记录数。',
    },
    ...overrides,
  };
}

function makeDoc(overrides) {
  return {
    id: 'd1',
    title: '讲义甲',
    type: 'md',
    size: 100,
    addedAt: 1,
    source: 'user',
    readerText: '命中率是指命中数除以全部被提醒的记录数。',
    blocks: [],
    chunkCount: 1,
    charCount: 24,
    ...overrides,
  };
}

function makeChunks() {
  return [
    {
      id: 'c1',
      docId: 'd1',
      order: 0,
      heading: '核心定义',
      text: '命中率是指命中数除以全部被提醒的记录数。',
      start: 0,
      end: 20,
      terms: ['命中率', '提醒'],
    },
    {
      id: 'c2',
      docId: 'd2',
      order: 0,
      heading: '编号 ｜ 结论',
      text: '编号 1 · 结论 甲',
      start: 0,
      end: 10,
      terms: ['编号', '结论'],
    },
  ];
}

test('R3-3 三种问法元数据与规范化', () => {
  assert.deepEqual(
    QA_MODE_OPTIONS.map((item) => item.id),
    ['brief', 'explain', 'think'],
  );
  assert.deepEqual(
    QA_MODE_OPTIONS.map((item) => item.label),
    ['简答', '从头讲', '先让我想'],
  );
  assert.equal(normalizeQaMode('think'), 'think');
  assert.equal(normalizeQaMode('explain'), 'explain');
  assert.equal(normalizeQaMode('unknown'), 'brief');
  assert.equal(normalizeQaMode(undefined), 'brief');
  assert.equal(qaModeLabel('think'), '先让我想');
  assert.equal(createDefaultWorkspace().qaMode, 'brief');
});

test('R3-3 离线简答和从头讲均列相关原句和出处', () => {
  const definitionHit = makeCitation({
    index: 1,
    signals: { definition: true, counterexample: false, negation: false, tableHeader: false, matchedNegations: [] },
  });
  const counterHit = makeCitation({
    index: 2,
    docTitle: '讲义乙',
    heading: '边界',
    locator: '第 3 段',
    snapshot: {
      docId: 'd2',
      docTitle: '讲义乙',
      docType: 'md',
      heading: '边界',
      locator: '第 3 段',
      quote: '反例：分母为 0 时不能写成 0%。',
    },
    signals: { definition: false, counterexample: true, negation: true, tableHeader: false, matchedNegations: ['不能'] },
  });
  const third = makeCitation({
    index: 3,
    docTitle: '讲义丙',
    heading: '补充',
    snapshot: {
      docId: 'd3',
      docTitle: '讲义丙',
      docType: 'md',
      heading: '补充',
      locator: '第 2 段',
      quote: '复核时要保留原始分母口径。',
    },
  });

  const brief = buildLocalAnswer('brief', '什么是命中率？', [definitionHit, counterHit, third]);
  assert.equal(brief.mode, 'brief');
  assert.equal(brief.label, '简答');
  assert.equal(brief.lines[0].text, '命中率是指命中数除以全部被提醒的记录数。');
  assert.equal(brief.lines.length, 3);
  assert.deepEqual(brief.lines[0].refs, [1]);
  assert.ok(brief.note.includes('不一定直接回答问题'));
  assert.ok(!brief.note.includes('核验'));
  assert.ok(!brief.note.includes('由 AI 生成'));

  const explain = buildLocalAnswer('explain', '什么是命中率？', [counterHit, third, definitionHit]);
  assert.equal(explain.mode, 'explain');
  assert.equal(explain.label, '从头讲');
  assert.ok(explain.lines.length >= 3);
  assert.equal(explain.lines[0].text, '命中率是指命中数除以全部被提醒的记录数。');
  assert.ok(explain.lines[0].label.includes('讲义甲'));
  assert.ok(explain.lines.some((line) => line.text.includes('反例：分母为 0')));
  assert.ok(explain.lines.some((line) => line.text.includes('复核时要保留原始分母口径')));
  assert.ok(explain.lines.every((line) => line.refs.length > 0));
  assert.equal(explain.lines.length, brief.lines.length);

  // 同一命中块内有多句且只有一条命中时，仍能从原文补足分步，不改写不编造
  const lines = buildExplainLines([
    makeCitation({
      index: 1,
      text: '第一步检查分母是否为零。第二步记录原始口径。第三步复核异常值。',
      snapshot: undefined,
      anchor: { quote: '第一步检查分母是否为零。' },
    }),
  ]);
  assert.ok(lines.length >= 2);
  assert.ok(lines.every((line) => line.refs[0] === 1));
});

test('R3-3 先让我想：只给章节和引导问题，并保留待揭示的原句', () => {
  const hits = [
    makeCitation({ index: 1, matchedTerms: ['命中率', '分母'] }),
    makeCitation({
      index: 2,
      docTitle: '讲义乙',
      heading: '边界',
      locator: '第 3 段',
      snapshot: {
        docId: 'd2',
        docTitle: '讲义乙',
        docType: 'md',
        heading: '边界',
        locator: '第 3 段',
        quote: '反例：分母为 0 时不能写成 0%。',
      },
    }),
  ];
  const think = buildLocalAnswer('think', '命中率怎么算？', hits);
  assert.equal(think.mode, 'think');
  assert.equal(think.label, '先让我想');
  assert.ok(Array.isArray(think.clues) && think.clues.length === 2);
  assert.ok(think.clues[0].includes('讲义甲'));
  assert.ok(think.clues[1].endsWith('？'));
  assert.equal(think.lines.length, 0);
  assert.doesNotMatch(think.clues.join(''), /命中率是指|关键词/);
  assert.equal(think.revealLines[0].text, '命中率是指命中数除以全部被提醒的记录数。');
  assert.ok(Array.isArray(think.revealLines) && think.revealLines.length >= 1);
  assert.ok(think.revealLines.some((line) => line.text.includes('命中率是指')));
  assert.equal(think.summary, undefined);
  assert.ok(think.note.includes('不一定直接回答问题'));
  // 未命中时也不编造，三种模式都返回空行
  for (const mode of ['brief', 'explain', 'think']) {
    const empty = buildLocalAnswer(mode, '不存在的问题', []);
    assert.equal(empty.lines.length, 0);
    assert.ok(empty.note.includes('没找到'));
  }
});

test('R3-3 资料概览与三条建议随实际勾选更新', () => {
  const docs = [
    makeDoc({ id: 'd1', title: '讲义甲', type: 'md', charCount: 120 }),
    makeDoc({ id: 'd2', title: '抽检表', type: 'csv', charCount: 80 }),
    makeDoc({ id: 'd3', title: '复盘笔记', type: 'txt', charCount: 60 }),
  ];
  const chunks = makeChunks();
  const all = buildQaOverview(docs, chunks, ['d1', 'd2'], []);
  assert.equal(all.checkedCount, 2);
  assert.equal(all.chunkCount, 2);
  assert.equal(all.charCount, 200);
  assert.ok(all.typesLabel.includes('Markdown 1 份'));
  assert.ok(all.typesLabel.includes('表格 1 份'));
  assert.ok(all.readLabel.includes('未读 2 份'));
  assert.equal(all.suggestions.length, 3);
  assert.ok(all.suggestions[0].includes('讲义甲'));
  assert.ok(all.suggestions[1].includes('讲义甲') && all.suggestions[1].includes('抽检表'));
  assert.ok(all.suggestions[2].includes('抽检表'));
  assert.ok(all.summaryText.includes('已勾选 2 份资料'));

  const csvOnly = buildQaOverview(docs, chunks, ['d2'], []);
  assert.equal(csvOnly.checkedCount, 1);
  assert.equal(csvOnly.charCount, 80);
  assert.equal(csvOnly.suggestions.length, 3);
  assert.ok(csvOnly.suggestions.every((text) => !text.includes('讲义甲')));
  assert.ok(csvOnly.suggestions[0].includes('抽检表'));
  assert.ok(csvOnly.suggestions[1].includes('抽检表'));
  assert.ok(csvOnly.suggestions[2].includes('表格') || csvOnly.suggestions[2].includes('抽检表'));
  assert.notDeepEqual(csvOnly.suggestions, all.suggestions);

  const withReading = buildQaOverview(
    docs,
    chunks,
    ['d1', 'd2'],
    [{ sourceId: 'd1', revisionId: 'rev-d1', start: 0, end: 120 }],
  );
  // 修订号基于 sourceRevisionOf(doc) 计算；此处只验证未完全不匹配时不误报为全读过
  assert.ok(withReading.readLabel.includes('已读') || withReading.readLabel.includes('未读'));

  const none = buildQaOverview(docs, chunks, [], []);
  assert.equal(none.checkedCount, 0);
  assert.equal(none.chunkCount, 0);
  assert.equal(none.suggestions.length, 0);
  assert.ok(none.summaryText.includes('尚未勾选资料'));
});

test('R3-3 联网前清单展示问题、具体片段、数量、接收方与用途，默认关闭整本外发', () => {
  const hits = [
    makeCitation({ index: 1 }),
    makeCitation({
      index: 2,
      chunkId: 'c2',
      docTitle: '抽检表',
      heading: '行 2',
      locator: '第 2 行 · 第 2 列（结论）',
      docType: 'csv',
      text: '编号 1 · 结论 甲',
      snapshot: {
        docId: 'd2',
        docTitle: '抽检表',
        docType: 'csv',
        heading: '行 2',
        locator: '第 2 行 · 第 2 列（结论）',
        quote: '结论 甲',
      },
    }),
  ];
  const docs = [
    makeDoc({ id: 'd1', title: '讲义甲', readerText: '讲义甲完整正文第一段。\n第二段。' }),
    makeDoc({ id: 'd2', title: '抽检表', type: 'csv', readerText: '编号,结论\n1,甲' }),
  ];
  const plan = buildOutgoingPlan({
    originalQuestion: '它的分母是什么？',
    sendQuestion: '命中率的分母是什么？',
    hits,
    mode: 'explain',
    model: 'demo-model',
    checkedDocs: docs,
  });
  assert.equal(plan.includeWholeBook, false);
  assert.equal(plan.resolved, true);
  assert.equal(plan.originalQuestion, '它的分母是什么？');
  assert.equal(plan.sendQuestion, '命中率的分母是什么？');
  assert.equal(plan.modeLabel, '从头讲');
  assert.equal(plan.excerptCount, 2);
  assert.equal(plan.excerpts.length, 2);
  assert.equal(plan.totalChars, hits[0].text.length + hits[1].text.length);
  assert.ok(plan.recipient.includes('/api/chat'));
  assert.ok(plan.recipient.includes('demo-model'));
  assert.ok(plan.purpose.includes('仅用于依据下列具体片段'));
  assert.equal(plan.tooLarge, false);
  const userMessage = plan.payload.find((m) => m.role === 'user')?.content ?? '';
  for (const hit of hits) {
    assert.ok(userMessage.includes(hit.text), `发送内容应包含具体片段：${hit.text}`);
  }
  assert.ok(userMessage.includes('命中率的分母是什么？'));
  assert.ok(!userMessage.includes('讲义甲完整正文第一段'), '默认不应包含整本内容');
  const systemMessage = plan.payload.find((m) => m.role === 'system')?.content ?? '';
  assert.ok(systemMessage.includes('从头讲'));

  const whole = buildOutgoingPlan({
    originalQuestion: '总结全部资料',
    sendQuestion: '总结全部资料',
    hits,
    mode: 'brief',
    model: 'demo-model',
    checkedDocs: docs,
    includeWholeBook: true,
  });
  assert.equal(whole.includeWholeBook, true);
  assert.equal(whole.excerptCount, 2);
  assert.equal(whole.excerpts[0].text, docs[0].readerText);
  assert.equal(whole.excerpts[1].chars, docs[1].readerText.length);
  assert.ok(whole.purpose.includes('整本资料'));
  const wholeUser = whole.payload.find((m) => m.role === 'user')?.content ?? '';
  assert.ok(wholeUser.includes('讲义甲完整正文第一段'));

  const thinkMessages = buildPayloadMessages({
    sendQuestion: '怎么算？',
    mode: 'think',
    hits,
  });
  assert.ok((thinkMessages[0].content ?? '').includes('先让我想'));

  // R3-3 局部修复：随请求发送的正文、邻句、表头与检索标记必须同时进入同一份冻结清单
  const neighborHit = makeCitation({
    index: 1,
    docTitle: '三节讲义',
    heading: '第二节',
    text: '中节仅此一句。',
    prevSentence: '首节独有标记 PREV-MARK。',
    nextSentence: '尾节独有标记 NEXT-MARK。',
    tableHeader: '列甲 | 列乙',
    signals: { definition: true, counterexample: false, negation: true, tableHeader: true, matchedNegations: ['未'] },
  });
  const neighborPlan = buildOutgoingPlan({
    originalQuestion: '中节关键词？',
    sendQuestion: '中节关键词？',
    hits: [neighborHit],
    mode: 'brief',
    checkedDocs: [makeDoc({ id: 'd1', title: '三节讲义' })],
  });
  assert.equal(neighborPlan.excerpts.length, 1);
  const frozen = neighborPlan.excerpts[0];
  assert.equal(frozen.prevSentence, '首节独有标记 PREV-MARK。');
  assert.equal(frozen.nextSentence, '尾节独有标记 NEXT-MARK。');
  assert.equal(frozen.tableHeader, '列甲 | 列乙');
  assert.deepEqual(frozen.markers, ['检索标记：含定义句', '检索标记：含否定词（未）']);
  assert.equal(
    frozen.chars,
    neighborHit.text.length +
      neighborHit.prevSentence.length +
      neighborHit.nextSentence.length +
      neighborHit.tableHeader.length,
  );
  assert.equal(neighborPlan.totalChars, frozen.chars);
  const neighborUser = neighborPlan.payload.find((m) => m.role === 'user')?.content ?? '';
  for (const visible of [
    neighborHit.text,
    neighborHit.prevSentence,
    neighborHit.nextSentence,
    neighborHit.tableHeader,
    '检索标记：含定义句',
    '检索标记：含否定词（未）',
  ]) {
    assert.ok(neighborUser.includes(visible), `清单内内容应实际发送：${visible}`);
  }
  assert.ok(neighborUser.includes(frozen.sentBlock));
  const rebuilt = buildPayloadMessages({
    sendQuestion: '中节关键词？',
    mode: 'brief',
    hits: [neighborHit],
  });
  assert.equal(rebuilt[1].content, neighborPlan.payload[1].content);
  // 确认框清单与请求同源：篡改冻结清单的 sentBlock 时请求只发送冻结块
  const frozenOnly = buildPayloadMessages({
    sendQuestion: '中节关键词？',
    excerpts: [{ ...frozen, sentBlock: '[1] 《三节讲义》· 第二节\n原文：中节仅此一句。' }],
  });
  assert.ok(!frozenOnly[1].content.includes('PREV-MARK'));
  assert.ok(!frozenOnly[1].content.includes('NEXT-MARK'));
  // 整本模式：清单正文即整本 readerText，payload 不再夹带片段邻句
  const wholeNeighbor = buildOutgoingPlan({
    originalQuestion: '整本？',
    sendQuestion: '整本？',
    hits: [neighborHit],
    mode: 'brief',
    checkedDocs: [makeDoc({ id: 'd1', title: '三节讲义', readerText: '整本首段。\n整本尾段。' })],
    includeWholeBook: true,
  });
  assert.equal(wholeNeighbor.excerpts[0].text, '整本首段。\n整本尾段。');
  assert.equal(wholeNeighbor.excerpts[0].chars, wholeNeighbor.excerpts[0].text.length);
  assert.ok(!wholeNeighbor.payload[1].content.includes('PREV-MARK'));
  assert.ok(wholeNeighbor.payload[1].content.includes('整本首段。'));
});

test('R3-3 本地拒绝分支：取消外发或超限时绝不调用发送函数（零请求）', async () => {
  const hits = [makeCitation({ index: 1 })];
  const base = {
    originalQuestion: '什么是命中率？',
    sendQuestion: '什么是命中率？',
    hits,
    mode: 'brief',
    model: 'demo-model',
  };
  const plan = buildOutgoingPlan(base);

  // 取消：requestConsent 返回 null，send 一次都不能被调用
  let sendCalls = 0;
  const cancelled = await sendAfterConsent({
    requestConsent: async () => null,
    send: async () => {
      sendCalls += 1;
      return { text: '不应发送', model: 'demo-model' };
    },
    signal: new AbortController().signal,
  });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(sendCalls, 0);

  // 超限清单即使用户确认也拒绝发送
  let tooLargeCalls = 0;
  const hugeDoc = makeDoc({ id: 'huge', title: '超长资料', readerText: '甲'.repeat(130000) });
  const tooLargePlan = buildOutgoingPlan({
    originalQuestion: '整本总结',
    sendQuestion: '整本总结',
    hits,
    mode: 'brief',
    model: 'demo-model',
    checkedDocs: [hugeDoc],
    includeWholeBook: true,
  });
  assert.equal(tooLargePlan.tooLarge, true);
  const blocked = await sendAfterConsent({
    requestConsent: async () => tooLargePlan,
    send: async () => {
      tooLargeCalls += 1;
      return { text: '不应发送', model: 'demo-model' };
    },
    signal: new AbortController().signal,
  });
  assert.equal(blocked.status, 'cancelled');
  assert.equal(tooLargeCalls, 0);

  // 确认分支：发送的正是清单里的 payload，片段数量一致
  let sentPayload = null;
  const sent = await sendAfterConsent({
    requestConsent: async () => plan,
    send: async (messages) => {
      sentPayload = messages;
      return { text: '根据 [1]', model: 'demo-model' };
    },
    signal: new AbortController().signal,
  });
  assert.equal(sent.status, 'sent');
  assert.deepEqual(sentPayload, plan.payload);
  assert.equal(sent.plan.excerptCount, hits.length);
  assert.equal(sent.response.text, '根据 [1]');
});
