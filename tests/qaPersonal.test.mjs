import test from 'node:test';
import assert from 'node:assert/strict';
import * as modes from '../src/lib/qaModes.ts';
import * as outgoing from '../src/lib/qaOutgoing.ts';

function doc(id, source, title, type = 'txt') {
  return { id, source, title, type, readerText: title, blocks: [], charCount: title.length, revisionId: id + '-r' };
}
const grid = doc('a', 'demo', '抽检记录_100条', 'csv');
const review = doc('b', 'demo', '筛查规则复盘笔记');
const user = doc('c', 'user', '合同法讲义');
const note = doc('d', 'note', '课堂整理');
const original = [grid, review, note];

test('P0 首次成功导入只取消示例，保留其他勾选；批量后续、手动勾回、移除后重传均不重复切换', () => {
  const start = { checkedDocIds: ['a', 'b', 'd'] };
  const first = modes.selectionAfterUserImport(start, original, user.id);
  assert.equal(first.switched, true);
  assert.deepEqual(first.checkedDocIds, ['d', 'c']);
  assert.deepEqual(start.checkedDocIds, ['a', 'b', 'd']);
  const next = modes.selectionAfterUserImport({ userImportSeen: true, checkedDocIds: ['a', 'c'] }, [...original, user], 'e');
  assert.deepEqual(next.checkedDocIds, ['a', 'c', 'e']);
  assert.equal(next.switched, false);
  assert.deepEqual(modes.selectionAfterUserImport({ ...start, userImportSeen: true }, original, 'e').checkedDocIds,
    ['a', 'b', 'd', 'e']);
  assert.deepEqual(modes.selectionAfterUserImport(start, [...original, user], 'e').checkedDocIds, ['a', 'b', 'd', 'e']);
});

test('P0 同名修订把示例转为第一份用户资料，之后修订尊重已有选择', () => {
  const first = modes.selectionAfterUserImport({ checkedDocIds: ['a', 'b'] }, original, 'b', true);
  assert.deepEqual(first.checkedDocIds, ['b']);
  const later = modes.selectionAfterUserImport({ checkedDocIds: ['a'] }, [...original, user], 'c', true);
  assert.deepEqual(later.checkedDocIds, ['a']);
});

test('P0 手动混选时概览照实计数，三问只用用户资料，不借用示例标题、表格或关键词', () => {
  const overview = modes.buildQaOverview([...original, user], [
    { docId: 'a', heading: '抽检指标' }, { docId: 'c', heading: '要约邀请' },
  ], ['a', 'd', 'b', 'c'], []);
  assert.equal(overview.checkedCount, 4);
  assert.equal(overview.chunkCount, 2);
  assert.equal(overview.suggestions.length, 3);
  assert.ok(overview.suggestions.every(q => q.includes('合同法讲义') && !/抽检|筛查|课堂整理|表格/.test(q)));
  assert.match(overview.suggestions[0], /要约邀请/);
  const demo = modes.buildQaOverview([...original, user], [], ['a', 'b'], []);
  assert.match(demo.suggestions[0], /阈值/);
});

test('P0 仅能记住本学习本同模型的问答片段，未选择、超限、整本、提纲及未知模型逐次确认', () => {
  const plan = { kind: 'qa', includeWholeBook: false, tooLarge: false };
  const key = outgoing.qaConsentScope('nb-甲', '课堂模型');
  assert.ok(key);
  assert.equal(outgoing.qaConsentScope('nb-甲', ''), null);
  assert.equal(outgoing.qaConsentScope('', '课堂模型'), null);
  assert.equal(outgoing.canSendExcerpts(plan, null, key), false);
  assert.equal(outgoing.canSendExcerpts(plan, key, key), true);
  assert.equal(outgoing.canSendExcerpts(plan, key, outgoing.qaConsentScope('nb-乙', '课堂模型')), false);
  assert.equal(outgoing.canSendExcerpts(plan, key, outgoing.qaConsentScope('nb-甲', '另一模型')), false);
  assert.equal(outgoing.canSendExcerpts(plan, null, null), false);
  for (const patch of [{ includeWholeBook: true }, { tooLarge: true }, { kind: 'outline' }]) {
    assert.equal(outgoing.canSendExcerpts({ ...plan, ...patch }, key, key), false);
  }
});

test('W2-C 展示用语保留 AI 身份和出处，零分母不显示为百分数，原文不替换', async () => {
  const { displayProvenance, provenanceLabel } = await import('../src/lib/provenance.ts');
  const { studyNotice, ratioText } = await import('../src/lib/studyCopy.ts');
  assert.equal(displayProvenance('live_ai', { model: '课堂模型' }), 'AI 生成 · 课堂模型');
  assert.match(displayProvenance('preset', { createdAt: 1700000000000 }), /^示例（2023-11-\d\d）$/);
  assert.equal(displayProvenance('calc'), '按原数据算出');
  assert.equal(provenanceLabel('calc'), '受控计算');
  assert.equal(ratioText('条件未定义'), '分母是 0，算不出来');
  assert.equal(ratioText('0.0%'), '0.0%');
  assert.equal(studyNotice('来源版本已变化'), '这份资料更新过，这里是旧版原文');
  const quote = '数据库的快照和冻结机制。';
  const plan = outgoing.buildOutgoingPlan({
    originalQuestion: '如何冻结？', sendQuestion: '如何冻结？', mode: 'brief', hits: [],
    checkedDocs: [doc('q','user',quote)], includeWholeBook: true, model: '课堂模型',
  });
  assert.equal(plan.excerpts[0].text, quote);
  assert.ok(plan.payload[1].content.includes(quote) && plan.payload[1].content.includes('如何冻结？'));
  assert.ok(plan.recipient.includes('课堂模型') && plan.recipient.includes('/api/chat/stream'));
});
