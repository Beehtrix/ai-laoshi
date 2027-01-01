import test from 'node:test';
import assert from 'node:assert/strict';
import * as qa from '../src/lib/qaModes.ts';
import { consumeChatStream } from '../src/lib/chatStream.ts';
import { buildGroundedAnswer } from '../src/lib/groundedAnswer.ts';
import { makeAnswerTextFromTurn, visibleAnswerItems } from '../src/lib/noteProvenance.ts';
import { buildOutgoingPlan } from '../src/lib/qaOutgoing.ts';
import { Bm25Index } from '../src/worker/indexer.ts';
import { loadSamples } from './w2-samples.mjs';

async function search(question) {
  const { docs, chunks } = await loadSamples();
  const index = new Bm25Index();
  for (const doc of docs) index.addDoc(doc.id, chunks.filter(c => c.docId === doc.id));
  return index.searchDetailed(question, docs.map(d => d.id)).hits.map((h, i) =>
    ({ ...h, index: i + 1, docTitle: h.docId }));
}

test('B4 只在要求改门槛或做推演时才展开百格图', () => {
  for (const q of ['命中率和召回率的分母有什么不同？','阈值是什么？','如果没有误报呢？','百格图是什么意思？','不改门槛会怎样？','推演是什么意思？','如何理解阈值和推演的区别？','什么是推演图？']) {
    assert.equal(qa.wantsDeduction(q), false, q);
  }
  for (const q of ['把阈值从 3 调到 4','把门槛降低到 2','请推演一下','用百格图展示一下','提高阈值会怎样？']) {
    assert.equal(qa.wantsDeduction(q), true, q);
  }
});

test('B4 done 原因穿过流式分帧，超长尾句不可当结论或存卡。早先完整句可保留', async () => {
  for (const finishReason of ['length','max_tokens','stop']) {
    const answer = '前一句写完了。回答末尾的部分';
    const data = ['data: ' + JSON.stringify({type:'delta',seq:1,text:answer}) + '\n\n',
      'data: ' + JSON.stringify({type:'done',seq:2,finishReason}) + '\n\ndata: [DONE]\n\n'];
    const res = await consumeChatStream({ read: async () => ({done:!data.length,value:data.shift()}) });
    assert.equal(res.finishReason, finishReason);
    const { verification } = buildGroundedAnswer({ question:'讲解',hits:[],answer:res.text,finishReason:res.finishReason });
    const turn = {mode:'live_ai', verification};
    const truncated = finishReason !== 'stop';
    const tail = verification.items.at(-1);
    assert.equal(tail.statusLabel === '未写完', truncated);
    assert.equal(visibleAnswerItems(turn).length, truncated ? 1 : 2);
    assert.equal(makeAnswerTextFromTurn(turn).includes('回答末尾'), !truncated);
    assert.equal(qa.hasUsableAnswer(turn), true);
    assert.equal(qa.hasUsableAnswer({...turn, verification:{...verification,items:[tail]}}), !truncated);
  }
});

test('B4 无来源、只含资料不足、仅撤回或没有完整句不展示存闪卡', () => {
  assert.equal(qa.hasUsableAnswer({mode:'local_retrieval',hits:[]}), false);
  for (const answer of ['','【资料不足】资料没有提到。','错误引句[99]。','1+1=4。']) {
    const { verification } = buildGroundedAnswer({question:'解释',hits:[],answer});
    assert.equal(qa.hasUsableAnswer({mode:'live_ai',answer,verification}),false,answer);
  }
});

test('B1 直接问推导步骤时先列步骤原句，不能用同一门课其他章节的定义抢首位', async () => {
  const question = '存款逐轮派生推导步骤是什么？';
  const answer = qa.buildLocalAnswer('brief',question,await search(question));
  assert.match(answer.lines[0].text,/第一家银行吸收存款/);
  assert.match(answer.lines.at(-1).text,/存入第二家银行/);
});

test('B5 先想只暴露小节和引导问题，原句待揭示，外发时从头讲且没有切词', async () => {
  const question = '基础货币由哪两部分构成？';
  const hits = await search(question);
  hits[0].matchedTerms = ['业银'];
  const localAnswer = qa.buildLocalAnswer('think', question, hits);
  const turn = { qaMode:'think', mode:'local_retrieval',hits,localAnswer };
  assert.equal(localAnswer.lines.length,0);
  assert.equal(localAnswer.clues.length,2);
  assert.match(localAnswer.clues[0], /基础货币/);
  assert.match(localAnswer.clues[1], /？$/);
  assert.doesNotMatch(JSON.stringify(localAnswer.clues), /业银|流通中现金|准备金/);
  assert.equal(qa.hasUsableAnswer(turn), false);
  assert.doesNotMatch(makeAnswerTextFromTurn(turn), /准备金/);
  const shown = {...turn,revealed:true};
  assert.equal(qa.hasUsableAnswer(shown), true);
  assert.match(makeAnswerTextFromTurn(shown), /流通中现金/);
  const payload = buildOutgoingPlan({originalQuestion:question,sendQuestion:question,mode:'explain',hits}).payload;
  assert.match(JSON.stringify(payload), /从头讲/);
  assert.doesNotMatch(JSON.stringify(payload), /不给答案|只给线索|不直接给出/);
});

test('B7 问题的显式条件用于原句排序，弱命中仍可读，无判断或拒绝', () => {
  const hit = {index:1,docId:'d',docTitle:'规定',text:'晴天时，工坊允许橙组学员使用烘箱。雨天时，工坊不允许橙组学员使用烘箱。'};
  const q = '雨天时，工坊允许橙组学员使用烘箱吗？';
  const result = qa.buildLocalAnswer('brief',q,[hit]);
  assert.match(result.lines[0].text,/雨天时/);
  assert.match(result.lines[1].text,/晴天时/);
  const sky = qa.buildLocalAnswer('brief',q,[{...hit,text:hit.text.split('。')[0]}]);
  assert.equal(sky.lines.length,1);
  assert.match(sky.note,/不一定直接回答问题/);
});
test('B7 保存原句时保留来源提示，不把同段另一句或旧版线索当作已核验结论', () => {
  const question = '雨天可以参观吗？';
  const hits = [{ index:1,docId:'d',docTitle:'参观规则',locator:'第 2 段',
    text:'晴天可以自由参观。雨天可以预约参观。',revisionNo:2,heading:'第二章' }];
  const localAnswer = qa.buildLocalAnswer('brief',question,hits);
  const saved = makeAnswerTextFromTurn({ mode:'local_retrieval',question,localAnswer });
  assert.match(saved, /不一定直接回答问题/);
  assert.match(saved,/参观规则.*v2.*第 2 段.*雨天可以预约参观/);
  assert.doesNotMatch(saved,/已核验|已拒答/);
  assert.equal(localAnswer.lines[0].text,'雨天可以预约参观。');
  const legacy = {...hits[0],text:'旧版原文含不同条件。', index:2};
  const think = qa.buildLocalAnswer('think',question,[legacy]);
  assert.equal(makeAnswerTextFromTurn({qaMode:'think',mode:'local_retrieval', localAnswer:think}), '');
});

test('B7 基础货币本地摘录最多三句，出处齐全，无命中才提示没找到', async () => {
  const question = '基础货币由哪两部分构成？';
  const hits = await search(question);
  for (const mode of ['brief','explain']) {
    const answer = qa.buildLocalAnswer(mode,question,hits);
    assert.ok(answer.lines.length > 0 && answer.lines.length <= 3);
    assert.ok(answer.lines.some(l => l.text.includes('现金') && l.text.includes('准备金')));
    assert.match(answer.note, /不一定直接回答问题/);
    assert.doesNotMatch(JSON.stringify(answer), /已拒答|核验|缺口|"业银"/);
    for (const line of answer.lines) {
      assert.ok(line.refs.length && line.label.includes(hits[line.refs[0]-1].docTitle));
      assert.ok(hits[line.refs[0]-1].text.includes(line.text));
    }
    assert.equal(qa.buildLocalAnswer(mode,'明年呢？',hits).lines.length > 0,true);
    assert.match(qa.buildLocalAnswer(mode,question,[]).note, /没找到/);
  }
});
