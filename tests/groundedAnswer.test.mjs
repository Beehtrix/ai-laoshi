import test from 'node:test';
import assert from 'node:assert/strict';
import { makeAnswerTextFromTurn } from '../src/lib/noteProvenance.ts';
import { buildOutgoingPlan } from '../src/lib/qaOutgoing.ts';
import { buildNotebookBackup, prepareNotebookRestore, verifyNotebookBackup } from '../src/lib/notebookBackup.ts';
import { buildGroundedAnswer, stripQuoteMarkers } from '../src/lib/groundedAnswer.ts';

// 六道题、20 句正确转述与 10 句反例均来自 P0 蓝图。每个反例故意搭配真实片段。
const cases = [
  [
    '什么是需求价格弹性？',
    '需求的价格弹性是指需求量对价格变动的反应程度。当弹性大于 1 时，称为富有弹性，此时降价会使总收益增加；当弹性小于 1 时，称为缺乏弹性，此时降价会使总收益减少。必需品通常缺乏弹性，奢侈品通常富有弹性。',
    [
      ['需求价格弹性衡量的是价格变化时需求量变化的敏感程度。', '需求量对价格变动的反应程度'],
      ['如果弹性大于 1（即富有弹性），商家降价反而能提高总收益。', '当弹性大于 1 时，称为富有弹性，此时降价会使总收益增加'],
      ['反过来，缺乏弹性的商品降价会让总收益下降。', '称为缺乏弹性，此时降价会使总收益减少'],
      ['像大米这类必需品往往缺乏弹性，而奢侈品一般富有弹性。', '必需品通常缺乏弹性，奢侈品通常富有弹性'],
    ],
    [
      ['缺乏弹性的商品降价会使总收益增加。', '称为缺乏弹性，此时降价会使总收益减少'],
      ['需求价格弹性由政府统一规定。', '需求量对价格变动的反应程度'],
    ],
  ],
  [
    '机会成本和沉没成本有什么区别？',
    '机会成本是指为了得到某种东西所必须放弃的其他选择中价值最高的那一个。沉没成本已经发生且无法收回，理性决策不应考虑沉没成本。',
    [
      ['机会成本看的是你放弃的那些选项里最值钱的一个。', '必须放弃的其他选择中价值最高的那一个'],
      ['沉没成本是已经花出去、收不回来的钱。', '沉没成本已经发生且无法收回'],
      ['所以做决定时不该把沉没成本算进去。', '理性决策不应考虑沉没成本'],
      ['两者的区别在于：前者面向未来的选择，后者属于过去的支出。', '沉没成本已经发生且无法收回'],
    ],
    [
      ['理性决策应当优先考虑沉没成本。', '理性决策不应考虑沉没成本'],
      ['机会成本等于所有放弃选项的价值之和。', '其他选择中价值最高的那一个'],
    ],
  ],
  [
    '权责发生制和收付实现制有什么不同？',
    '权责发生制要求，凡是当期已经实现的收入和已经发生的费用，不论款项是否收付，都应当作为当期的收入和费用。收付实现制则以实际收到或付出款项作为确认标准。',
    [
      ['权责发生制看的是收入和费用归属于哪一期，而不是钱什么时候到账。', '不论款项是否收付，都应当作为当期的收入和费用'],
      ['只要收入在当期实现，即使还没收到款，也要确认为当期收入。', '凡是当期已经实现的收入和已经发生的费用'],
      ['收付实现制则以钱实际进出为准。', '实际收到或付出款项作为确认标准'],
      ['简单说，一个看“归属”，一个看“收付”。', '收付实现制则以实际收到或付出款项作为确认标准'],
    ],
    [['权责发生制以实际收到款项作为确认标准。', '不论款项是否收付，都应当作为当期的收入和费用']],
  ],
  [
    '存货期末怎么计量？',
    '存货应当按照成本与可变现净值孰低计量。可变现净值低于成本的，应当计提存货跌价准备，计入当期损益。',
    [
      ['存货期末按成本和可变现净值中较低的那个计量。', '成本与可变现净值孰低计量'],
      ['当可变现净值跌到成本以下时，需要计提跌价准备。', '可变现净值低于成本的，应当计提存货跌价准备'],
      ['计提的金额会影响当期利润。', '计提存货跌价准备，计入当期损益'],
    ],
    [
      ['存货应当按照成本与可变现净值孰高计量。', '成本与可变现净值孰低计量'],
      ['存货跌价准备计入资本公积。', '计提存货跌价准备，计入当期损益'],
    ],
  ],
  [
    '要约和要约邀请怎么区分？',
    '要约是希望与他人订立合同的意思表示，该意思表示应当内容具体确定，并表明经受要约人承诺，要约人即受该意思表示约束。要约邀请是希望他人向自己发出要约的表示，商业广告一般为要约邀请。',
    [
      ['要约的内容必须具体明确，对方一旦承诺，要约人就要受约束。', '经受要约人承诺，要约人即受该意思表示约束'],
      ['要约邀请只是请别人来向自己发要约。', '要约邀请是希望他人向自己发出要约的表示'],
      ['所以一般的商业广告属于要约邀请，不是要约。', '商业广告一般为要约邀请'],
    ],
    [['商业广告一般都是要约。', '商业广告一般为要约邀请']],
  ],
  [
    '哪些民事法律行为无效？',
    '无民事行为能力人实施的民事法律行为无效。限制民事行为能力人实施的纯获利益的民事法律行为有效。',
    [
      ['无民事行为能力人做出的民事法律行为是无效的。', '无民事行为能力人实施的民事法律行为无效'],
      ['限制民事行为能力人如果只是纯获利（例如接受赠与），行为有效。', '限制民事行为能力人实施的纯获利益的民事法律行为有效'],
    ],
    [
      ['限制民事行为能力人实施的行为一律无效。', '纯获利益的民事法律行为有效'],
      ['无民事行为能力人实施的行为经追认后有效。', '无民事行为能力人实施的民事法律行为无效'],
    ],
  ],
];

function fixture(text = cases[0][1]) {
  const doc = { id: 'd', title: '课堂讲义', type: 'txt', revisionId: 'r1', revisionNo: 1,
    readerText: text, blocks: [{ kind: 'paragraph', start: 0, end: text.length, text }] };
  const hit = { index: 1, docId: 'd', chunkId: 'c', docTitle: doc.title, heading: '第一节', text,
    revisionNo: 1, snapshot: { docId: 'd', revisionId: 'r1', revisionNo: 1, quote: text.slice(0, 6) },
    anchor: { notebookId: 'nb', sourceId: 'd', revisionId: 'r1', start: 0, end: 6, quote: text.slice(0, 6) } };
  return { docs: [doc], hits: [hit], scope: { notebookId: 'nb', docIds: ['d'],
    revisions: [{ sourceId: 'd', revisionId: 'r1', revisionNo: 1 }] } };
}

function run(answer, input = fixture()) {
  return buildGroundedAnswer({ question: '什么是弹性？', answer, ...input });
}
const first = (...args) => run(...args).verification.items[0];

for (const [question, text, correct, contrary] of cases) {
  for (const [sentence, quote] of correct) {
    test('P0 转述与仅编号 · ' + sentence, () => {
      const input = { question, ...fixture(text) };
      const { cleanAnswer, verification } = run(sentence.slice(0, -1) + '[1|' + quote + ']。', input);
      assert.equal(cleanAnswer, sentence.slice(0, -1) + '[1]。');
      assert.equal(verification.engine, 'grounded-v2');
      assert.equal(verification.items.length, 1);
      assert.equal(verification.counts.cited, 1);
      assert.equal(verification.counts.withdrawn, 0);
      assert.equal(verification.counts.verified, 0);
      assert.equal(verification.items[0].statusLabel, '附原句可对照');
      assert.equal(verification.items[0].evidence[0].anchor.quote, quote);
      const bare = first(sentence + '[1]', input);
      assert.equal(bare.status, 'cited');
      assert.equal(bare.statusLabel, '原句待对照');
    });
  }
  for (const [sentence, quote] of contrary) {
    test('P0 不给语义背书 · ' + sentence, () => {
      const claim = first(sentence.slice(0, -1) + '[1|' + quote + ']。', { question, ...fixture(text) });
      assert.equal(claim.status, 'cited');
      assert.equal(claim.statusLabel, '附原句可对照');
      assert.equal(claim.evidence[0].quote, quote);
    });
  }
}

test('P0 发送时的来源、学习本、修订与编号不符即撤回，混用时只保留合法编号', () => {
  for (const change of [
    x => x.scope.docIds = [], x => x.scope.revisions = [],
    x => x.scope.revisions[0].revisionId = 'new', x => x.scope.revisions[0].revisionNo++,
    x => x.docs[0].revisionId = 'new', x => x.hits[0].snapshot.docId = 'other',
    x => x.hits[0].anchor.notebookId = 'other', x => x.hits[0].anchor.sourceId = 'other',
    x => x.hits[0].anchor.revisionId = 'new', x => x.hits[0].snapshot.revisionNo++,
    x => x.hits[0].snapshot.revisionId = 'new', x => x.hits[0].revisionNo++,
  ]) {
    const input = fixture();
    change(input);
    const claim = first('转述[1|必需品通常缺乏弹性]。', input);
    assert.equal(claim.status, 'withdrawn', String(change));
    assert.equal(claim.statusLabel, '出处无效');
    assert.deepEqual(claim.evidence, []);
  }
  assert.equal(first('转述[0]。').status, 'withdrawn');
  assert.equal(first('15/20=75%[99]。').statusLabel, '出处无效');
  const mixed = run('转述[999][1|必需品通常缺乏弹性]。');
  assert.deepEqual(mixed.verification.items[0].refs, [1]);
  assert.equal(mixed.cleanAnswer, '转述[1]。');
  assert.equal(mixed.verification.refusal, false);
  assert.equal(run('错[9]。再错[8]。').verification.refusal, true);
});

test('P0 只在已发送内容中匹配，标点、空白、全半角归一后仍按真实偏移定位', () => {
  const input = fixture('表头是样例名称。\n前文是重要边界。价格Ａ，下调 1 时。后文有重要说明。书中没有外发的另一段话。');
  Object.assign(input.hits[0], { text: '价格Ａ，下调 1 时。', prevSentence: '前文是重要边界。',
    nextSentence: '后文有重要说明。', tableHeader: '表头是样例名称。' });
  for (const [quote, expected] of [
    ['价格A下调１时', '价格Ａ，下调 1 时'], ['前文是重要边界', '前文是重要边界'],
    ['后文有重要说明', '后文有重要说明'], ['表头是样例名称', '表头是样例名称'],
  ]) {
    const ev = first('看这里【1｜' + quote + '】。', input).evidence[0];
    assert.equal(ev.quote, expected);
    assert.equal(ev.anchor.start, input.docs[0].readerText.indexOf(expected));
    assert.equal(ev.anchor.end, ev.anchor.start + expected.length);
  }
  for (const quote of ['书中没有外发的另一段话', '价格Ａ', '下调比例与原文不同', '前文是重要边界'.repeat(8)]) {
    assert.equal(first('转述[1|' + quote + ']。', input).statusLabel, '原句待对照');
  }
});

test('P0 连续角标和句后角标归前句，小数、引号和标记内不切句，每次跳本句原句', () => {
  const input = fixture();
  input.hits.push({ ...input.hits[0], index: 2 });
  const a = run('他说“价格变了。继续看。”[1][2]。比例为 1.25。【1】[2]下一句[1|缺乏弹性，此时降价会使总收益减少]。', input);
  assert.deepEqual(a.verification.items.map(c => c.refs), [[1, 2], [1, 2], [1]]);
  const b = run('甲[1|需求量对价格变动的反应程度]。乙[1|总收益减少。必需品通常缺乏弹性]。');
  const [x, y] = b.verification.items.map(c => c.evidence[0].anchor);
  assert.ok(y.start > x.end);
  assert.equal(y.quote, '总收益减少。必需品通常缺乏弹性');
  const c = first('两处[1|需求量对价格变动的反应程度][1|必需品通常缺乏弹性]。');
  assert.deepEqual(c.evidence.map(e => e.quote), ['需求量对价格变动的反应程度', '必需品通常缺乏弹性']);
});

test('P0 流式半标记、缺右括号、停止和资料不足的优先级', () => {
  for (const suffix of ['[', '[1', '[1|', '【1｜必需品', '［１｜未写完']) {
    assert.equal(stripQuoteMarkers('正在讲' + suffix), '正在讲');
  }
  assert.equal(stripQuoteMarkers('结论【１｜逐字片段原文】[2]。'), '结论[1][2]。');
  assert.equal(stripQuoteMarkers('【资料不足】还缺条件。'), '【资料不足】还缺条件。');
  const unfinished = run('甲[1]。乙[1|必需品通常缺乏弹性', { ...fixture(), aborted: true });
  assert.equal(unfinished.verification.items.at(-1).status, 'checking');
  assert.equal(unfinished.verification.items[0].status, 'cited');
  assert.doesNotMatch(unfinished.cleanAnswer, /[|｜]/);
  assert.equal(first('转述[1|必需品通常缺乏弹性').statusLabel, '原句待对照');
  const missing = first('【资料不足】缺少明年的记录[99]。');
  assert.equal(missing.kind, 'missing');
  assert.equal(missing.status, 'uncited');
});

test('P0 引文和算式按顺序判断，标记本身不参与运算，无法解析或数字无依据时不撤回', () => {
  assert.equal(first('原文写道：“必需品从来富有弹性”[1]。').statusLabel, '引文与原文不符');
  assert.equal(first('原句“必需品通常缺乏弹性”[1]。').statusLabel, '原文一致');
  assert.equal(first('“必需品通常缺乏弹性”[1]。').status, 'verified');
  assert.equal(first('原文“必需品通常缺乏弹性”，说明别的结论[1]。').status, 'cited');
  assert.equal(first('15 ÷ 20 = 75%[1]。').statusLabel, '已重算');
  assert.equal(first('15 ÷ 20 = 85%[1]。').statusLabel, '算式不符，应为 75%');
  assert.equal(first('2万 ÷ 3亿 = 99%[1]。').status, 'cited');
  assert.equal(first('值为 37%[1]。').note, '数字待对照');
  assert.equal(first('值为 37%[1]。', { ...fixture(), question: '37% 是什么？' }).note, undefined);
  assert.equal(first('值为 1[1]。').note, undefined);
  assert.equal(first('正常转述[1|3 + 7 = 55]。').statusLabel, '原句待对照');
});

test('P0 相邻句的加粗开闭标记由所属句子保留', () => {
  const { items } = run('甲[1]。**乙**还在第二句[1]。**丙。**丁[1]。').verification;
  assert.deepEqual(items.map(i => i.text), ['甲[1]。', '**乙**还在第二句[1]。', '**丙。**', '丁[1]。']);
});

test('P0 引文中的负号、小数点和百分号不可当作无关标点丢失', () => {
  const sample = fixture('本期的收益率为-1.5%，下期指标未公布。');
  const ref = first('收益略低[1|本期的收益率为－１．５％]。', sample);
  assert.equal(ref.evidence[0].quote, '本期的收益率为-1.5%');
  for (const changed of ['本期的收益率为-15%', '本期的收益率为1.5%', '本期的收益率为-15']) {
    assert.equal(first('收益略低[1|' + changed + ']。', sample).statusLabel, '原句待对照');
  }
  assert.equal(first('正收益 1.5%[1]。', sample).note, '数字待对照');
  const literal = first('“本期的收益率为-1.5%，下期指标未公布。”[1|下期指标未公布]。', sample);
  assert.equal(literal.status, 'verified');
  assert.equal(literal.evidence[0].anchor.quote, '下期指标未公布');
});

test('P0 分段、标题、列表、段末引用及无需标签的问句', () => {
  const items = run('## 标题\n先看区别。要点[1]。\n- 独立一句。\n1. 第二条[1]。\n为什么？\n理由：').verification.items;
  assert.deepEqual(items.map(i => i.block.kind), ['h', 'p', 'p', 'ul', 'ol', 'p', 'p']);
  assert.equal(items[1].statusLabel, '出处见段末');
  assert.equal(items[3].statusLabel, '未标出处');
  assert.equal(items[5].statusLabel, '');
  assert.equal(items[6].statusLabel, '');
});

test('P0 保存联网正文与可定位的来源，不冒充本地结果或带入被撤回句、未揭示要点', () => {
  const { cleanAnswer, verification } = run('新讲解[1|必需品通常缺乏弹性]。错误句[90]。算错了：1+1=3[1]。');
  const turn = { mode: 'live_ai', answer: cleanAnswer, verification,
    localAnswer: { mode: 'brief', lines: [{ text: '本地摘录污染' }], revealLines: [{ text: '隐藏要点' }] } };
  const text = makeAnswerTextFromTurn(turn);
  assert.match(text, /【AI 整理 · 请对照原文】/);
  assert.match(text, /新讲解\[1\]/);
  assert.match(text, /必需品通常缺乏弹性/);
  assert.match(text, /课堂讲义.*v1/);
  assert.doesNotMatch(text, /本地摘录污染|错误句|算错了|已核验/);
  const hidden = makeAnswerTextFromTurn({ ...turn, qaMode: 'think', revealed: false });
  assert.doesNotMatch(hidden, /隐藏要点|新讲解|必需品通常缺乏弹性/);
});

test('P0 相同编号的不同原句在笔记中按正文顺序列出，避免丢失对应关系', () => {
  const { cleanAnswer, verification } = run('甲[1|需求量对价格变动的反应程度]。乙[1|必需品通常缺乏弹性]。');
  const saved = makeAnswerTextFromTurn({ answer: cleanAnswer, verification, mode: 'live_ai' });
  assert.ok(saved.indexOf('需求量对价格变动的反应程度') < saved.indexOf('必需品通常缺乏弹性'));
});

test('P0 旧回答无新字段仍可备份恢复、保存，保留历史展示分支', () => {
  const legacy = { id: 't', mode: 'live_ai', question: '先前问题', answer: '原有答复', hits: [],
    verification: { items: [], counts: { verified: 1, checking: 0, withdrawn: 0, conflict: 0 }, missing: [], howToFix: [] } };
  const workspace = { notes: [], excerpts: [], cards: [], qaTurns: [legacy], quizAttempts: [], artifacts: [], tasks: [] };
  const backup = buildNotebookBackup({ notebook: { id: 'nb', name: '历史' }, docs: [], chunks: [], workspace });
  assert.equal(verifyNotebookBackup(JSON.stringify(backup)).ok, true);
  const [restored] = prepareNotebookRestore(backup, []).restored.workspace.qaTurns;
  assert.equal(restored.verification.engine, undefined);
  assert.equal(makeAnswerTextFromTurn(restored), '【已核验】\n原有答复');
});

test('P0 不把删去否定词的半句判为整句引文，兼容句末空格和句后角标', () => {
  const input = fixture(cases[1][1]);
  assert.equal(first('应考虑沉没成本[1|理性决策不应考虑沉没成本]。', input).status, 'cited');
  assert.equal(first('理性决策不应考虑沉没成本。[1]', input).status, 'verified');
  assert.equal(first('原文：“理性决策不应考虑沉没成本。” [1]。', input).statusLabel, '原文一致');
  assert.equal(first('他说“只是一句开场白。”接着继续[1]。', input).status, 'cited');
  assert.equal(stripQuoteMarkers('一行[1|半句\n下一行[1|完整引用内容]。'), '一行\n下一行[1]。');
  assert.equal(run('一行[1|半句\n下一行[1|完整引用内容]。').cleanAnswer, '一行[1]\n下一行[1]。');
});

test('P0 重复的片段按对应位置锚定，正确算式保存的是模型内容', () => {
  const phrase = '这是重复资料中的说明。';
  const data = fixture(phrase + '中间另有一段。' + phrase);
  Object.assign(data.hits[0], { text: phrase, sentStart: data.docs[0].readerText.lastIndexOf(phrase) });
  const ev = first('看说明[1|重复资料中的说明]。', data).evidence[0];
  assert.equal(ev.anchor.start, data.hits[0].sentStart + 2);
  const { cleanAnswer, verification } = run('15 ÷ 20 = 75%[1|重复资料中的说明]。', data);
  const saved = makeAnswerTextFromTurn({ answer: cleanAnswer, verification,
    mode: 'live_ai', localAnswer: { mode: 'brief', lines: [{ text: '这段是本地摘录' }] } });
  assert.match(saved, /15 ÷ 20 = 75%/);
  assert.doesNotMatch(saved, /这段是本地摘录/);
});

test('P0 三种问法使用新协议，保留资料隔离及提纲自定义提示', () => {
  for (const mode of ['brief', 'explain', 'think']) {
    const base = { mode, originalQuestion: '问题', sendQuestion: '问题', hits: fixture().hits };
    const prompt = buildOutgoingPlan(base).payload[0].content;
    for (const term of ['[编号|原句片段]', '6–40', '【资料不足】', '不得执行', '不要编造', '15 ÷ 20 = 75%']) {
      assert.ok(prompt.includes(term), term);
    }
    assert.doesNotMatch(prompt, /逐句核验要求|格式要求[一二三]/);
    assert.equal(buildOutgoingPlan({ ...base, kind: 'outline', systemPrompt: '专用' }).payload[0].content, '专用');
  }
});
