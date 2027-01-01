import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeBoard, boardSections, flattenMath, cutSafe } from '../src/lib/board.ts';
import { buildGroundedAnswer } from '../src/lib/groundedAnswer.ts';

const golden=JSON.parse(fs.readFileSync(new URL('./fixtures/v24/golden.json',import.meta.url),'utf8'));
const source=golden[0].input;
const answer=(text,board='photo')=>buildGroundedAnswer({...source,answer:text,board}).verification.items;
test('V24-08 星号、冒号、空行、CRLF 不改变行号，板书能来回还原',()=>{
  const input='【批改】：第 1 行减错\r\n**【题眼】**：求差\r\n\r\n**【步】：先列式**\r\n$1000-60$\r\n【依据】原文[1|二手房交易情况]\r\n【步】再相减\r\n【易错】少减一项\r\n【答案】940';
  const text=normalizeBoard(input);
  assert.equal(text.split('\n').length,input.split('\n').length);
  assert.equal(text,'批改：第 1 行减错\n题眼：求差\n\n### 第 1 步：先列式\n$1000-60$\n依据：原文[1|二手房交易情况]\n### 第 2 步：再相减\n易错：少减一项\n答案：940');
  const steps=boardSections(buildGroundedAnswer({...source,board:'photo',answer:text}).cleanAnswer).filter(s=>s.step);
  assert.deepEqual(steps.map(s=>s.step),[1,2]);
  assert.match(steps[0].text,/\$1000-60\$/);
  assert.equal(steps[0].start,3);
  assert.doesNotMatch(steps[1].text,/易错/);
  assert.equal(normalizeBoard('只是一段回答。'),'只是一段回答。');
  assert.equal(normalizeBoard('【步】**列式**：'),'### 第 1 步：列式');
});

test('V24-09 板书核对简单公式，跳过幂、函数、下标和连等式',()=>{
  assert.match(answer('$1000-60=950$')[0].statusLabel,/应为 940/);
  assert.equal(flattenMath('$\\frac{12}{3}\\times 4\\div 2=8$'),'(12)/(3)× 4÷ 2=8');
  for(const expr of ['$2^3=8$','$x_1-2=3$','$\\sqrt{16}+1=5$','$12-2=5+5=10$','$2^{10}-1=1023$','$\\log_2 8+1=4$']){
    assert.ok(answer(expr).every(i=>i.status!=='withdrawn'),expr);
  }
});
test('V24-10 只有依据行能共用行末编号，跨行不借',()=>{
  const items=answer('先相减。得差值。[1]\n根据两项求差。\n依据：扣除损耗。见原文[1]。');
  assert.equal(items[0].kind,'derived');
  assert.equal(items.find(i=>i.text.includes('根据两项')).kind,'derived');
  assert.equal(items.find(i=>i.text.includes('扣除损耗')).statusLabel,'出处见段末');
});
test('V24-11 未引原句的图片推导和普通讲解区分，错误优先',()=>{
  assert.equal(answer('换元求解。')[0].kind,'derived');
  assert.equal(answer('换元求解。','lesson')[0].statusLabel,'未标出处');
  assert.equal(answer('1000 - 60 = 950')[0].status,'withdrawn');
});
test('V24-12 快答安全截断，不割断公式、引用或字符',()=>{
  assert.equal(cutSafe('先看这里。然后继续讲',7),'先看这里。');
  assert.equal(cutSafe('已知 $1000-60=940$ 均衡',9),'已知');
  assert.equal(cutSafe('引文[1|一个很长的句子]再继续',8),'引文');
  assert.equal(cutSafe('均值[1|E[X]=0 是假设]很重要',10),'均值');
  assert.equal(cutSafe('没有标点的回答',4),'没有标点');
  assert.equal(cutSafe('完整 $x$ 结论',30),'完整 $x$ 结论');
  assert.equal(cutSafe('字😀后面',2),'字');
});
for(const {name,input,grounded} of golden) test('V24-33 普通核对保持冻结结果 '+name,()=>{
  assert.deepEqual(JSON.parse(JSON.stringify(buildGroundedAnswer(input))),grounded);
});

test('V24 本机分配的步号不产生多余数字提示，正文数字仍需对照',()=>{
  const items=answer('### 第 2 步：换元\n结果是 99999。');
  assert.equal(items[0].note,undefined);
  assert.equal(items[1].note,'数字待对照');
});
test('V24 公式百分号和引用的句号不作为快答截点',()=>{
  assert.equal(flattenMath('$12\\div 20 \\approx 60\\%$'),'12÷ 20 ≈ 60%');
  assert.equal(cutSafe('第一项 $x。y$ 说明[2|这。是引文]更长内容',17),'第一项 $x。y$ 说明');
  assert.equal(cutSafe('如 \\(a+b+1\\) 的结果',7),'如');
  assert.equal(cutSafe('如 $$\\frac{1}{3}$$ 的结果',13),'如');
});

import { rateCard, addLocalDays, getRatingSchedulePreview, nextDueAtForRating } from '../src/lib/cardReview.ts';

test('V24 闪卡连续会按 7/14/30/60 封顶，模糊和不会都重置，预告与保存同一天',()=>{
  const now=new Date(2026,2,6,15,58).getTime();
  let card={id:'test',status:'new',createdAt:now};
  for(const [rating,days] of [['known',7],['known',14],['known',30],['known',60],['known',60],
    ['fuzzy',3],['known',7],['known',14],['unknown',1],['known',7]]){
    const preview=getRatingSchedulePreview(now,card).find(p=>p.rating===rating);
    assert.equal(preview.intervalDays,days);
    assert.equal(preview.dueAt,addLocalDays(now,days));
    assert.equal(nextDueAtForRating(rating,now,card),preview.dueAt);
    card=rateCard(card,rating,now);
    assert.equal(card.dueAt,preview.dueAt);
    assert.equal(card.reviewHistory.at(-1).dueAt,preview.dueAt);
  }
  assert.equal(getRatingSchedulePreview(now)[0].intervalDays,7);
});
