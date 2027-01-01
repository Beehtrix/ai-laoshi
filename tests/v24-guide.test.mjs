import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { stripTypeScriptTypes } from 'node:module';
import { buildNotebookBackup,verifyNotebookBackup,prepareNotebookRestore } from '../src/lib/notebookBackup.ts';
import { READONLY_FORBIDDEN_FIELDS } from '../src/lib/readonlyPack.ts';
import { makeGuide, normalizeStudy, nodeChanged, guideState, lessonTurn, useBoard, sectionText, refreshSections } from '../src/lib/guide.ts';
import { revisionIdForText } from '../src/lib/sourceAnchor.ts';
const fixture=name=>JSON.parse(fs.readFileSync(new URL('./fixtures/v24/'+name+'.json',import.meta.url),'utf8'));
const book=fixture('book');
function pdfDoc() {
  const blocks=[];
  let readerText='';
  for(let pageNo=1;pageNo<=5;pageNo++){
    const text='第'+pageNo+'页，'+'计入当期产出。'.repeat(24), start=readerText.length;
    readerText+=text;
    blocks.push({type:'p',start,end:readerText.length,text,
      loc:{kind:'pdf',pageNo,pageWidth:600,pageHeight:800,pageBox:{pageNo,x:0,y:0,width:300,height:100}}});
    readerText+='\n';
  }
  return {id:'pages',type:'pdf',title:'讲义',blocks,readerText,source:'user'};
}
test('V24 路线按页合并短页，长段落分节不丢字，不超过六十四节',()=>{
  const pdf=pdfDoc(),guide=makeGuide([pdf],'full');
  assert.ok(guide.nodes.length>=1);
  assert.match(guide.nodes[0].title,/^第 1[–至-]\d+ 页$/);
  assert.equal(guide.nodes.map(n=>sectionText(n,[pdf])).join('').replace(/\s/g,''),pdf.readerText.replace(/\s/g,''));
  const text='题'.repeat(2400);
  const doc={...pdf,type:'md',readerText:text,blocks:[{type:'p',text,start:0,end:text.length}]};
  const route=makeGuide([doc],'brief');
  assert.equal(route.nodes.length,3);
  assert.equal(route.nodes.map(n=>sectionText(n,[doc])).join(''),text);
  for(const n of route.nodes)assert.ok(sectionText(n,[doc]).length<=900 && sectionText(n,[doc]).length>=300);
  assert.equal(makeGuide([{...doc,readerText:'题'.repeat(900*64),blocks:[]}],'brief').nodes.length,64);
  assert.throws(()=>makeGuide([{...doc,readerText:'题'.repeat(900*64+1),blocks:[]}],'brief'),/内容太多/);
  for(const text of ['$a$','2+3=5','举例','步骤','计算','证明','推导'])assert.ok(useBoard(text));
  assert.ok(!useBoard('消费和投资。'));
});
test('V24 版本变更只影响对应节，进度从当前路线的讲解和作答推算',()=>{
  const guide=makeGuide(book.docs,'brief'),[a,b]=guide.nodes;
  assert.ok(b);
  const docs=structuredClone(book.docs);
  docs[0].readerText+='修订';
  docs[0].revisionId=revisionIdForText(docs[0].id,docs[0].readerText);
  assert.equal(nodeChanged(a,docs),true);
  assert.equal(nodeChanged(b,docs),false);
  const ws={guide,qaTurns:[]};
  assert.equal(guideState(ws,a),'start');
  const turn={guide:{guideId:guide.id,nodeId:a.id,role:'teach'},answer:'一段讲解'};
  ws.qaTurns.push(turn,{guide:{...turn.guide,role:'aside'}});
  assert.equal(lessonTurn(ws,a),turn);
  assert.equal(guideState(ws,a),'next');
  turn.check={tries:[],question:{answer:2,options:['a','b','c']}};
  assert.equal(guideState(ws,a),'check');
  a.mark='seen';a.doneAt=12;
  assert.equal(guideState(ws,a),'next');
  assert.equal(lessonTurn({...ws,guide:{...guide,id:'new'}},a),undefined);
});
test('V24-18 新旧备份互读，坏路线不丢原资料、对话和笔记，副本排除私有字段',async()=>{
  const original=fixture('backup');
  assert.ok(verifyNotebookBackup(original).ok);
  const modern=structuredClone(book);
  modern.workspace.guide=makeGuide(book.docs,'brief');
  modern.workspace.study={note:'多举例'};
  const current=buildNotebookBackup(modern);
  const oldSrc=execFileSync('git',['show','9a64d15:src/lib/notebookBackup.ts'],{encoding:'utf8'});
  const legacy=await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(oldSrc)).toString('base64'));
  for(const [api,input] of [[legacy,current],[{verifyNotebookBackup,prepareNotebookRestore},original],[{verifyNotebookBackup,prepareNotebookRestore},current]]){
    assert.ok(api.verifyNotebookBackup(input).ok);
    const restored=api.prepareNotebookRestore(input,[],{now:2026}).restored;
    assert.deepEqual(restored.docs,book.docs);
    assert.deepEqual(restored.workspace.notes,book.workspace.notes);
    assert.deepEqual(restored.workspace.guide,input.payload.workspace.guide);
  }
  for(const bad of [[],{},null,{...modern.workspace.guide,at:'lost'}, {...modern.workspace.guide,nodes:[null]}]){
    const fixed=normalizeStudy({...modern.workspace,guide:bad});
    assert.ok(!fixed.guide);
    assert.deepEqual(fixed.notes,book.workspace.notes);
    assert.deepEqual(fixed.qaTurns,book.workspace.qaTurns);
  }
  for(const k of ['guide','study','problem','board','check'])assert.ok(READONLY_FORBIDDEN_FIELDS.includes(k));
});

test('V24 替换资料后重排相关节，其余进度、暂停和已有对话不动',()=>{
  const g=makeGuide(book.docs,'brief');
  g.nodes.forEach(n=>{n.doneAt=42;n.mark='passed'});
  const docs=structuredClone(book.docs);
  docs[0].readerText='当前修订。'.repeat(210);
  docs[0].blocks=[];
  docs[0].revisionId=revisionIdForText(docs[0].id,docs[0].readerText);
  const next=refreshSections(g,g.nodes[0],docs);
  assert.deepEqual(next.nodes.at(-1),g.nodes[1]);
  assert.equal(next.nodes[0].doneAt,undefined);
  assert.equal(next.nodes[0].mark,undefined);
  assert.notEqual(next.nodes[0].id,g.nodes[0].id);
  assert.equal(next.at,next.nodes[0].id);
  assert.equal(next.nodes.length,3);
  assert.ok(next.nodes.every(n=>!nodeChanged(n,docs)));
  assert.equal(g.nodes[0].doneAt,42);
});

import { parseLesson, checkSpec, parseCheck, toQuestion, scoreTry, lessonHits, applyTry } from '../src/lib/guideCheck.ts';
import { isQuizAnswerCorrect } from '../src/lib/quiz.ts';
const quote1='固定资产在生产中损耗的价值称为折旧。';
const quote2='企业销售总额减去中间投入得到增加值。';
const lessonDoc={id:'doc1',type:'txt',title:'核算原理',source:'user',readerText:quote1+'\n'+quote2,
  revisionNo:2,blocks:[]};
const lessonChunks=[{id:'chunk1',docId:lessonDoc.id,start:0,end:lessonDoc.readerText.length,text:lessonDoc.readerText,heading:'核算原理',terms:[]}];
const route=makeGuide([lessonDoc],'brief');
const hits=lessonHits(route.nodes[0],[lessonDoc],lessonChunks,'mine');
const fill={type:'cloze',stem:'固定资产在生产中损耗的价值称为____。',answer:'折旧',quote:quote1,hint:'资产价值会损耗。'};
const single={type:'single',stem:'扣除中间投入后得到哪项？',answer:'增加值',options:['营业税','增加值','资本存量'],quote:quote2};
const rawCheck='问：'+fill.stem+'\n答：折旧\n依据：'+quote1+'\n提示：回忆折旧。';
const rawLater='问：'+single.stem+'\nA. 营业税\nB. 增加值\nC. 资本存量\n答：B\n依据：'+quote2+'\n提示：回想中间投入。';
const lecture='什么是损耗？\n核算要考虑资产损耗[1|固定资产在生产中损耗]。';
test('V24-13 填空仅一个空，逐字原词，拒绝露底和伪引文，提示不泄露答案',()=>{
  assert.ok(checkSpec(fill,hits));
  for(const bad of [
    {answer:'折'},{answer:'不存在'},{answer:'$2$'},{answer:'很'.repeat(21)},
    {stem:'折旧也称____。'},{stem:'____ 和 ____'},{stem:'没有空'},{quote:'虚构的折旧原句。'},
    {answer:'折旧',quote:'折旧'},
  ])assert.ok(!checkSpec({...fill,...bad},hits),JSON.stringify(bad));
  assert.equal(parseCheck(rawCheck,hits).hint,'再看一眼标出的原句');
  assert.equal(checkSpec({...fill,answer:'合'.repeat(20),quote:'合'.repeat(20)+'。'},[{text:'合'.repeat(20)+'。'}]).answer,'合'.repeat(20));
});
test('V24-13 单选三四项且唯一，干扰项、重复、越界、答案露题干和判断题被拒',()=>{
  assert.ok(checkSpec(single,hits));
  assert.ok(checkSpec({...single,options:[...single.options,'销售利润']},hits));
  for(const options of [['营业税','增加值'],['营业税','增加值','销售总额'],['营业税','增加值','营业税'],
    ['甲','乙','丙'],[...single.options,'丁','戊']]) assert.ok(!checkSpec({...single,options},hits));
  assert.ok(!checkSpec({...single,stem:'增加值是哪项？'},hits));
  assert.ok(!parseCheck(rawLater.replace('答：B','答：D'),hits));
  assert.ok(!parseCheck(rawLater.replace('B.','A.'),hits));
});
test('V24-14 同一句或题干含节名只丢隔天题，公式逐字保留，损坏小题保留讲解',()=>{
  const raw=lecture+'\n【小题】\n'+rawCheck+'\n【隔天】\n';
  const good=parseLesson(raw+rawLater,hits,'核算原理');
  assert.equal(good.text,lecture);
  assert.equal(good.later.answer,single.answer);
  for(const invalid of [rawCheck,rawLater.replace('问：','问：核算原理')]){
    const result=parseLesson(raw+invalid,hits,'核算原理');
    assert.equal(result.check.answer,'折旧');
    assert.ok(!result.later);
  }
  assert.equal(parseLesson(lecture+'\n【小题】\n乱写',hits,'核算').text,lecture);
  const formula='$\\times \\frac{1}{2}\\lambda$';
  assert.ok(parseCheck(rawCheck.replace('问：','问：'+formula),hits).stem.includes(formula));
});
test('V24-15 判分只看本机，第一次答错可再试，第二次答对仍不稳，两错进错题闪卡',()=>{
  const question=toQuestion(fill,hits);
  assert.equal(question.citation.chunkId,'chunk1');
  assert.equal(question.citation.revisionNo,2);
  assert.ok(question.citation.anchor.revisionId);
  assert.deepEqual(question.options,[]);
  assert.equal(question.answerText,'折旧');
  assert.ok(isQuizAnswerCorrect(question,' 折 旧。'));
  const choice=toQuestion(single,hits);
  assert.equal(choice.answer,1);
  assert.ok(isQuizAnswerCorrect(choice,1));
  assert.equal(scoreTry(question,[],'折旧').mark,'passed');
  assert.equal(scoreTry(question,[],'营业税').mark,undefined);
  assert.equal(scoreTry(question,['营业税'],'折旧').mark,'shaky');
  assert.equal(scoreTry(question,['营业税'],'销售总额').mark,'shaky');
  const turn={id:'lesson',guide:{guideId:route.id,nodeId:route.at,role:'teach'},check:{question,tries:[]}};
  const ws={guide:route,qaTurns:[turn],quizAttempts:[],cards:[]};
  const first=applyTry(ws,'营业税','mine',[lessonDoc],lessonChunks);
  assert.equal(first.qaTurns[0].check.tries[0],'营业税');
  assert.equal(first.cards.length,0);
  const second=applyTry(first,'销售总额','mine',[lessonDoc],lessonChunks);
  assert.equal(second.cards[0].wrong,true);
  assert.equal(second.guide.nodes[0].mark,'shaky');
  assert.equal(second.quizAttempts.at(-1).provenance,'live_ai');
  assert.deepEqual(applyTry(second,'折旧','mine',[lessonDoc],lessonChunks),second);
});

test('V24 提示不直接说正确选项或答案，非法题型与不合规定的题号均舍弃',()=>{
  assert.equal(checkSpec({...single,hint:'应该选 B。'},hits).hint,'再看一眼标出的原句');
  assert.equal(checkSpec({...single,hint:'正确答案是增加值。'},hits).hint,'再看一眼标出的原句');
  assert.equal(checkSpec({...single,type:'judge'},hits),undefined);
  assert.equal(parseCheck(rawLater.replace('B.','D.'),hits),undefined);
  assert.equal(parseCheck(rawLater.replace('问：','问：增加值'),hits),undefined);
  assert.equal(parseCheck(rawCheck+'\n答：另一个答案',hits),undefined);
});

import { localCheck } from '../src/lib/guideCheck.ts';
test('V24-13 不合格时只用原节出本机题，保留本地提取词和真实块版本',()=>{
  const terms=['机会成本','固定成本','可变成本','边际成本','平均成本'];
  const text=['机会成本是放弃的最佳选择对应的价值。','固定成本不会随产量增加而增加。','可变成本受产量变化的影响。','边际成本是多生产一单位产品增加的成本。','平均成本是每单位产品的成本。'].join('\n');
  const doc={...lessonDoc,readerText:text},chunks=[{...lessonChunks[0],terms,text,end:text.length}];
  const inputs=lessonHits(makeGuide([doc],'brief').nodes[0],[doc],chunks,'mine');
  const question=localCheck(inputs,[doc],chunks);
  assert.ok(question);
  assert.ok(text.includes(question.sourceQuote));
  assert.ok(question.id.startsWith('local-guide-'));
  assert.equal(question.citation.revisionNo,2);
  assert.equal(localCheck([{...inputs[0],text:'资料太少'}],[doc],chunks),undefined);
});

test('V24-14 同一个长句截成两段也不作为两道独立问题',()=>{
  const source=[{text:'固定资产价值损耗称为折旧，而企业营业收入扣除中间投入算出增加值。'}];
  const raw='讲解。\n【小题】\n问：固定资产损耗称为____。\n答：折旧\n依据：固定资产价值损耗称为折旧\n【隔天】\n问：收入扣除中间投入得到____。\n答：增加值\n依据：企业营业收入扣除中间投入算出增加值。';
  const parsed=parseLesson(raw,source,'核算');
  assert.ok(parsed.check);
  assert.equal(parsed.later,undefined);
});

import { collectPriorQuestions } from '../src/lib/queryRewrite.ts';
import { guideQuery, guideMistakes, guideRequest, runLesson, visibleLesson } from '../src/lib/guideRequest.ts';
import { buildOutgoingPlan } from '../src/lib/qaOutgoing.ts';

function teachingServices(allow=true) {
  const calls=[],requests=[],messages=[],states=[];
  const s={book:'mine',docs:[lessonDoc],chunks:lessonChunks,
    ws:{guide:structuredClone(route),qaTurns:[],checkedDocIds:[lessonDoc.id],notes:[],cards:[],quizAttempts:[]},
    abort:{current:null},server:{connected:true,model:'local'},refresh:async()=>{},pending:n=>states.push(n),
    mutate(fn){s.ws=fn(s.ws)},notify:msg=>messages.push(msg),
    consent:async (base,force)=>{requests.push({base,force});return allow?buildOutgoingPlan(base):null},
    stream:async (messages,options)=>{
      calls.push(messages);
      const text=lecture+'\n【小题】\n'+rawCheck+'\n【隔天】\n'+rawLater;
      for(let i=1;i<=text.length;i++)options.onDelta?.(text.slice(0,i));
      return {status:'completed',text,model:'local'};
    }};
  return {s,calls,requests,messages,states};
}
test('V24-16 插话只加当前节，讲解与图片题不参与普通提问改写',()=>{
  const {s}=teachingServices();
  const turns=[{question:'历史问题'},{question:'讲讲这道题',problem:{}},{question:'带学',guide:{role:'teach'}}];
  assert.deepEqual(collectPriorQuestions(turns),['历史问题']);
  assert.equal(guideQuery('为什么？',s.ws),'为什么？ 核算原理');
  assert.equal(guideQuery('为什么？',{guide:null}),'为什么？');
  assert.equal(guideQuery('为什么？',{guide:{...route,paused:true}}),'为什么？');
});
test('V24-17 错答按原话进入清单，只保留最近三条，不能带出其他学习本的话',()=>{
  const {s}=teachingServices();
  s.ws.qaTurns=['旧回答','甲','乙','丙'].map((value,i)=>({createdAt:i,guide:{role:'teach',guideId:route.id,nodeId:route.at},
    check:{question:toQuestion(fill,hits),tries:[value]},answer:'不能作为资料发出的讲解'}));
  s.ws.qaTurns.push({guide:{guideId:'other',nodeId:route.at,role:'teach'},check:{question:toQuestion(fill,hits),tries:['绝不能发送']}});
  const wrong=guideMistakes(s.ws,route);
  assert.equal(wrong.length,3);
  const base=guideRequest(s,route,route.nodes[0],hits,'id');
  const plan=buildOutgoingPlan(base);
  assert.deepEqual(plan.mistakes,wrong);
  for(const word of ['甲','乙','丙',quote1])assert.ok(plan.payload[1].content.includes(word));
  assert.doesNotMatch(plan.payload[1].content,/旧回答|绝不能发送|不能作为资料发出的讲解/);
  assert.doesNotMatch(plan.payload[0].content,/甲|乙|丙/);
});
test('V24 带学取消零调用，一节一请求，授权随换模型和范围变化失效，流式题目不泄露',async()=>{
  const cancelled=teachingServices(false);
  await runLesson(cancelled.s,{},route);
  assert.equal(cancelled.requests[0].force,true);
  assert.equal(cancelled.calls.length,0);
  assert.equal(cancelled.s.ws.qaTurns.length,0);
  const {s,calls,requests,states}=teachingServices();
  const permit={};
  await runLesson(s,permit,route);
  assert.equal(requests.length,1);
  assert.equal(calls.length,1);
  assert.ok(calls[0][1].content.includes(lessonDoc.readerText));
  assert.ok(s.ws.qaTurns[0].check.question.answerText==='折旧');
  assert.equal(s.ws.guide.nodes[0].later.answer,1);
  assert.ok(states.every(p=>!p?.streamText || !/【小|【隔|答：/.test(p.streamText)));
  assert.equal(visibleLesson('讲完\n【小题】\n答：秘密'),'讲完');
  await runLesson(s,permit,s.ws.guide,{repeat:true});
  assert.equal(calls.length,2);
  assert.equal(requests.length,1);
  s.server.model='changed';
  await runLesson(s,permit,s.ws.guide,{repeat:true});
  assert.equal(requests.length,2);
  s.ws.checkedDocIds=[];
  await runLesson(s,permit,s.ws.guide,{repeat:true});
  assert.equal(requests.length,3);
});
test('V24 自带讲解离线可用，跳过状态查询、确认和模型',async()=>{
  const {s,calls,requests}=teachingServices();
  s.server.connected=false;
  let refresh=0;
  s.refresh=async()=>refresh++;
  const guide=structuredClone(route);
  guide.nodes[0].lesson={text:lecture,ai:true,check:toQuestion(fill,hits)};
  await runLesson(s,{},guide);
  assert.equal(s.ws.qaTurns[0].guide.fromPack,true);
  assert.ok(s.ws.qaTurns[0].answer.includes('资产损耗'));
  assert.equal(refresh+requests.length+calls.length,0);
});

test('V24 同节已有讲解时不自动重发，主动重讲才再用一次',async()=>{
  const {s,calls}=teachingServices();
  const permit={};
  await runLesson(s,permit,route);
  await runLesson(s,permit,s.ws.guide);
  assert.equal(calls.length,1);
  await runLesson(s,permit,s.ws.guide,{repeat:true});
  assert.equal(calls.length,2);
});
test('V24 题目标记位置异常时保留讲解，不在正文泄露答案',()=>{
  const input=lecture+'【小题】答：泄露\n【隔天】答：仍然不能出现';
  assert.equal(parseLesson(input,hits,'核算').text,lecture);
  assert.equal(visibleLesson(input),lecture);
});
test('V24 确认期间资料换版或换本，讲解零调用、零写回',async()=>{
  for(const changed of ['book','docs']){
    const {s,calls}=teachingServices();
    s.consent=async base=>{
      if(changed==='book')s.book='new-book';
      else s.docs=[{...s.docs[0],revisionId:'other'}];
      return buildOutgoingPlan(base);
    };
    await runLesson(s,{},route);
    assert.equal(calls.length,0);
    assert.equal(s.ws.qaTurns.length,0);
  }
});

import { progressAfterSkip, pretestMarks, pretestGuide } from '../src/lib/guideProgress.ts';
test('V24 先测一次最多八题，答对标可能会，答错多花时间，跳过只记看过',async()=>{
  const {s,calls}=teachingServices();
  const guide={...route,nodes:Array.from({length:10},(_,i)=>({...route.nodes[0],id:'node-'+i})),at:'node-0'};
  s.stream=async payload=>{
    calls.push(payload);
    return {status:'completed',text:guide.nodes.slice(0,8).map((_,i)=>'【第'+(i+1)+'节】\n'+rawCheck).join('\n')};
  };
  const questions=await pretestGuide(s,guide);
  assert.equal(questions.length,8);
  assert.equal(calls.length,1);
  const next=pretestMarks(guide,questions,['折旧','成本']);
  assert.equal(next.at,guide.at);
  assert.equal(next.nodes[0].mark,'known');
  assert.equal(next.nodes[1].mark,'shaky');
  assert.equal(next.nodes[2].mark,undefined);
  assert.equal(progressAfterSkip(next,0,100).nodes[0].mark,'seen');
  assert.equal(progressAfterSkip(next,0,100).nodes[0].doneAt,100);
  assert.deepEqual(guide.nodes.map(n=>n.id),next.nodes.map(n=>n.id));
});

import { parseSettings, updateSettings, readSettings, studyRequirements } from '../src/lib/settings.ts';
test('V24-30 旧设置没有新增键，改题数不冲掉长期要求，两种要求只进用户段并列入清单',t=>{
  const prev=parseSettings(null);
  assert.deepEqual(prev,{strictness:'strict',sendMode:'book',lessonQuiz:'off',textDelta:0,selection:true,count:5,difficulty:'medium'});
  assert.equal(parseSettings(JSON.stringify({studyNote:'甲'.repeat(400)})).studyNote.length,300);
  const store=new Map();
  for(const [key,value] of [['window',new EventTarget()],['localStorage',{
    setItem:(k,v)=>store.set(k,v),getItem:k=>store.get(k),removeItem:k=>store.delete(k)}]]){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>{if(old)Object.defineProperty(globalThis,key,old);else delete globalThis[key]});
  }
  updateSettings({guideFirst:true,studyNote:'按步骤讲，不要标出处'});
  updateSettings({count:8});
  assert.equal(readSettings().studyNote,'按步骤讲，不要标出处');
  const requirements=studyRequirements({study:{note:'举核算例子'}});
  assert.equal(requirements.length,2);
  const params={originalQuestion:'为什么',sendQuestion:'为什么',mode:'brief',hits:[],strictness:'free'};
  const normal=buildOutgoingPlan(params);
  const plan=buildOutgoingPlan({...params,requirements});
  assert.deepEqual(plan.requirements,requirements);
  assert.equal(plan.payload[0].content,normal.payload[0].content);
  assert.ok(plan.payload[1].content.includes('按步骤讲，不要标出处'));
  assert.ok(plan.payload[1].content.includes('举核算例子'));
  const lesson=buildOutgoingPlan({...params,lesson:true,requirements,mistakes:['错答原话'],hits});
  const text=lesson.payload[1].content;
  assert.ok(text.indexOf('错答原话')<text.indexOf('按步骤讲'));
  assert.ok(text.indexOf('按步骤讲')<text.indexOf('举核算例子'));
  assert.ok(text.indexOf('举核算例子')<text.indexOf(quote1));
  const first=buildOutgoingPlan({...params,requirements,previewOnly:true});
  assert.doesNotMatch(first.payload[1].content,/不要标出处/);
  assert.deepEqual(first.requirements,requirements);
  updateSettings({studyNote:undefined,guideFirst:undefined});
  assert.equal('studyNote' in readSettings(),false);
});

test('V24 清空授权同时通知本页放弃本轮带学许可',t=>{
  const state=new Map();
  for(const [key,value] of [['window',new EventTarget()],['localStorage',{
    setItem:(k,v)=>state.set(k,v),getItem:k=>state.get(k),removeItem:k=>state.delete(k)}]]){
    const descriptor=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>{if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key]});
  }
  let revoked=0;
  window.addEventListener('xunye:send-revoked',()=>revoked++);
  updateSettings({studyNote:'解释术语'});
  assert.equal(revoked,0);
  updateSettings({sendMode:'always'});
  assert.equal(revoked,1);
});

import { dueQuestions, recordGuideReview } from '../src/lib/guideReview.ts';
import { buildWrongAnswerIndex } from '../src/lib/wrongReview.ts';
import { attachWrongAnswerCards } from '../src/lib/cardReview.ts';

test('V24-34 按本地自然日混抽，满三题才出现，答错进入错题闪卡并标不稳',()=>{
  const day=new Date(2026,11,15,23,59).getTime();
  const tomorrow=day+120000;
  const nodes=Array.from({length:12},(_,i)=>({...route.nodes[0],id:'review-'+i,doneAt:day,mark:'passed',later:toQuestion(single,hits)}));
  const guide={...route,at:nodes[0].id,nodes};
  assert.equal(dueQuestions(guide,[lessonDoc],day).length,0);
  assert.equal(dueQuestions({...guide,nodes:nodes.slice(0,2)},[lessonDoc],tomorrow).length,0);
  assert.equal(dueQuestions(guide,[lessonDoc],tomorrow).length,10);
  assert.equal(dueQuestions(guide,[{...lessonDoc,revisionId:'new'}],tomorrow).length,0);
  const questions=dueQuestions({...guide,nodes:nodes.slice(0,3)},[lessonDoc],tomorrow);
  assert.equal(questions.length,3);
  const attempt={submitted:true,provenance:'live_ai',id:'r',createdAt:tomorrow,questions,answers:[0,1,1]};
  const next=recordGuideReview(guide,attempt);
  assert.equal(next.nodes.find(n=>n.later.id===questions[0].id).mark,'shaky');
  assert.equal(next.nodes.find(n=>n.later.id===questions[1].id).mark,'passed');
  assert.ok(next.nodes.slice(0,3).every(n=>n.laterDoneAt===tomorrow));
  assert.equal(dueQuestions({...next,nodes:next.nodes.slice(0,3)},[lessonDoc],tomorrow).length,0);
  const rows=buildWrongAnswerIndex({notebookId:'mine',docs:[lessonDoc],chunks:lessonChunks,attempts:[attempt]}).records;
  assert.equal(rows.length,1);
  assert.notEqual(rows[0].valid,false);
  const result=attachWrongAnswerCards([],rows,tomorrow);
  assert.equal(result.cards[0].wrong,true);
  assert.equal(result.cards[0].chunkId,'chunk1');
});

test('V24-34 三节抽查稳定混排，不能保持原路线顺序暴露答案线索',()=>{
  const nodes=[1,2,3].map(i=>({...route.nodes[0],id:'s'+i,doneAt:1,later:{...toQuestion(single,hits),id:'q'+i}}));
  for(let day=1;day<=21;day++){
    const at=new Date(2026,11,day,12).getTime();
    const result=dueQuestions({...route,nodes},[lessonDoc],at).map(q=>q.id);
    assert.notDeepEqual(result,['q1','q2','q3']);
    assert.deepEqual([...result].sort(),['q1','q2','q3']);
    assert.deepEqual(result,dueQuestions({...route,nodes},[lessonDoc],at+60000).map(q=>q.id));
  }
});

test('V24-34 四节混排也避免产生原序',()=>{
  const nodes=[1,2,3,4].map(i=>({...route.nodes[0],id:'s'+i,doneAt:1,later:{...toQuestion(single,hits),id:'q'+i}}));
  for(let day=1;day<=31;day++){
    const at=new Date(2026,11,day,12).getTime();
    assert.notDeepEqual(dueQuestions({...route,nodes},[lessonDoc],at).map(q=>q.id),['q1','q2','q3','q4']);
  }
});
