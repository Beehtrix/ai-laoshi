import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSettings } from '../src/lib/settings.ts';

test('S1 设置按字段回退，损坏或异常值不触发静默外发', () => {
  for (const raw of ['bad','null','[]','{"sendMode":true}']) assert.equal(parseSettings(raw).sendMode,'book');
  assert.deepEqual(parseSettings('{"strictness":"free","textDelta":7,"selection":false,"count":10}'),
    {strictness:'free',textDelta:0,selection:false,count:10,sendMode:'book',lessonQuiz:'off',difficulty:'medium'});
});

import { consentDecision, bookKey } from '../src/lib/sendGrants.ts';

for (const mode of ['always','book','direct']) {
  for (const scenario of ['普通提问','展开讲讲','提纲','归类','换学习本','本机首次','整份资料','换模型','超限','首次笔记','再次笔记','模型未知','强制']) {
    test('S2 发送确认 '+mode+' / '+scenario, () => {
      const settings = {sendMode:mode};
      const plan = {model:'m',kind:'qa',includeWholeBook:false,tooLarge:false,excerpts:[]};
      const grants = {lastModel:'m',books:[bookKey('a','m')],notes:[]};
      const flags = {notebookId:'a'};
      if (scenario==='提纲') plan.kind='outline';
      if (scenario==='归类') plan.kind='organize';
      if (scenario==='换学习本') flags.notebookId='b';
      if (scenario==='本机首次') grants.lastModel=undefined;
      if (scenario==='整份资料') plan.includeWholeBook=true;
      if (scenario==='换模型') plan.model='b';
      if (scenario==='模型未知') plan.model=undefined;
      if (scenario==='超限') plan.tooLarge=true;
      if (scenario.endsWith('笔记')) plan.excerpts.push({docId:'note-src-x'});
      if (scenario==='再次笔记') grants.notes=['a'];
      if (scenario==='强制') flags.force=true;
      const ok = (mode!=='always' && ['普通提问','展开讲讲','再次笔记'].includes(scenario)) ||
        (mode==='direct' && ['换学习本','提纲','归类'].includes(scenario));
      assert.equal(consentDecision(plan,settings,grants,flags),ok?'send':'ask');
    });
  }
}

import fs from 'node:fs';
import {buildPayloadMessages,buildOutgoingPlan} from '../src/lib/qaOutgoing.ts';
import {buildGroundedAnswer} from '../src/lib/groundedAnswer.ts';
import {cardTurn} from '../src/lib/strictness.ts';
const fixture = name=>JSON.parse(fs.readFileSync(new URL('./fixtures/v221-'+name+'.json',import.meta.url),'utf8'));
test('S3 默认档与 bf59340 双消息逐字相同，自由档无命中只发问题',()=>{
  assert.deepEqual(buildPayloadMessages({sendQuestion:'二手房交易怎么计入？',strictness:'strict'}),fixture('strict'));
  const plan=buildOutgoingPlan({sendQuestion:'合成问题',originalQuestion:'合成问题',strictness:'free',hits:[]});
  assert.equal(plan.payload[1].content,'合成问题');
  assert.match(plan.payload[0].content,/不能上网/);
});
test('S3 补充段不能冒充原文或进入闪卡，也不计入漏标',()=>{
  const hit={index:1,text:'二手房买卖只是资产所有权转移。',docId:'a'};
  const out=buildGroundedAnswer({strictness:'assist',hits:[hit],question:'二手房？',answer:'【补充】无依据[1|二手房买卖只是资产所有权转移]。另一个说法[1]。'});
  assert.ok(out.verification.items.length>0);
  assert.ok(out.verification.items.every(i=>i.kind==='supplement'&&!i.refs.length));
  assert.equal(out.verification.counts.uncited+out.verification.counts.cited+out.verification.counts.verified,0);
  assert.doesNotMatch(out.cleanAnswer,/\[1/);
  assert.equal(cardTurn({verification:out.verification,strictness:'assist',mode:'live_ai'}),null);
});

import { normalizeSourceTree, moveSource, folderDocs, withoutFolder, naturalOrder } from '../src/lib/sourceTree.ts';
import { buildNotebookBackup,verifyNotebookBackup,prepareNotebookRestore } from '../src/lib/notebookBackup.ts';
import { READONLY_FORBIDDEN_FIELDS } from '../src/lib/readonlyPack.ts';
import { execFileSync } from 'node:child_process';
import {stripTypeScriptTypes} from 'node:module';
test('S4 孤儿、父级成环与缺失资料不阻塞，移动不能成环，删除上移',()=>{
  const tree=normalizeSourceTree({folders:[['a','b'],['b','a'],['c','x']].map(([id,parentId])=>({id,parentId,name:id})),
    place:{x:'b',y:'not-found',hidden:'a'},closed:['b','unknown']});
  assert.equal(tree.folders[0].parentId,null);
  assert.equal(tree.folders[2].parentId,null);
  assert.deepEqual(tree.place,{x:'b',hidden:'a'});
  assert.deepEqual(folderDocs(tree,'a',[{id:'x'}]),['x']);
  assert.deepEqual(moveSource(tree,'folder','a','b'),tree);
  assert.equal(withoutFolder(tree,'b').place.x,'a');
  assert.ok(naturalOrder('第2章','第十章')<0);
});
test('S4 基线备份双向恢复不丢资料、笔记、分块和 ID，副本禁止私有树与引文',async()=>{
  const before=fixture('book'), backup=fixture('backup');
  assert.deepEqual(backup.payload,before);
  assert.ok(verifyNotebookBackup(backup).ok);
  const copy=structuredClone(before);
  copy.workspace.sourceTree={v:1,folders:[{id:'f',name:'个人目录',parentId:null}],place:{[copy.docs[0].id]:'f'}};
  copy.workspace.checkedNoteIds=[copy.workspace.notes[1].id];
  const saved=buildNotebookBackup(copy);
  const old=execFileSync('git',['show','bf59340:src/lib/notebookBackup.ts'],{encoding:'utf8'});
  const legacy=await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(old)).toString('base64'));
  for(const [impl,input] of [[legacy,saved],[{verifyNotebookBackup,prepareNotebookRestore},backup]]){
    assert.equal(impl.verifyNotebookBackup(input).ok,true);
    const plan=impl.prepareNotebookRestore(input,[],{now:12345});
    const restored=plan.restored;
    assert.deepEqual(restored.docs,before.docs);
    assert.deepEqual(restored.chunks,before.chunks);
    assert.deepEqual(restored.workspace.notes,before.workspace.notes);
    assert.deepEqual(restored.workspace.sourceTree,input.payload.workspace.sourceTree);
    assert.deepEqual(legacy.verifyNotebookBackup(buildNotebookBackup(restored)).ok,true);
  }
  for(const k of ['sourceTree','qaContext','checkedNoteIds','context'])assert.ok(READONLY_FORBIDDEN_FIELDS.includes(k));
});

import {planSourceImport} from '../src/lib/sourceImport.ts';
import {readFolderEntries,placeImported,FolderBatch} from '../src/lib/folderImport.ts';
test('S5 同名仅看路径兄弟，内容重复仍查全本，路径合并',()=>{
 const docs=[{id:'a',title:'讲义',readerText:'甲版本'}];
 const candidate={title:'讲义',readerText:'乙版本'};
 const batch=new FolderBatch(),file={};
 const tree=placeImported(undefined,['根','一','三'],'a');
 batch.dirs.set(file,['根','二','三']);
 assert.equal(planSourceImport(candidate,docs,batch.siblings(file,tree,docs)).kind,'new');
 assert.equal(planSourceImport(candidate,docs).kind,'conflict');
 assert.equal(planSourceImport({...candidate,readerText:'甲版本'},docs,[]).kind,'duplicate');
 assert.equal(placeImported(tree,['根','一','三'],'b').folders.length,3);
});
test('S5 目录按批读到空，跳过隐藏项和临时文件',async()=>{
 const file=name=>({isFile:true,name,file:cb=>cb({name})});
 const batches=[Array.from({length:100},(_,i)=>file(i+'.txt')),[file('101.txt'),file('.DS_Store'),file('~$a'),file('__MACOSX')],[]];
 const entries=await readFolderEntries([{isDirectory:true,name:'目录',createReader:()=>({readEntries:cb=>cb(batches.shift())})}],[]);
 assert.equal(entries.length,101);
 assert.equal(batches.length,0);
});

import {noteSource,noteInputs,searchWithNotes,separateNoteRefs,preferOriginal} from '../src/lib/noteSource.ts';
import {validateNoteSourceRefs,makeGeneratedEntry,appendNoteEntryPure,formatNoteEntryBlock} from '../src/lib/noteProvenance.ts';
test('S6 AI 原句和假设不可检索，用户改写可查，影子索引不污染其他来源',()=>{
 const ws=fixture('book').workspace;
 const g=makeGeneratedEntry({text:'桃花源的虚构参数是九千三百。',provenance:'live_ai',generationLabel:'AI 生成',sourceRefs:[],origin:'answer',now:1});
 const n={...ws.notes[0],entries:[g],body:formatNoteEntryBlock(g)};
 assert.equal(noteSource(n),undefined);
 const changed={...n,body:n.body.replace('九千三百','八十五')};
 const result=noteInputs([changed],[n.id])[0];
 assert.ok(result.doc.readerText.includes('八十五')&&!result.doc.readerText.includes('九千三百'));
 const hits=searchWithNotes(result.chunks,'桃花源的虚构参数',[result.doc.id],4).hits;
 assert.ok(hits.length);
 assert.equal(preferOriginal([hits[0],{...hits[0],docId:'real'}])[0].docId,'real');
 assert.ok(!ws.checkedDocIds.includes(result.doc.id));
 assert.ok(!buildGroundedAnswer({hits:[],answer:'结论[1|桃花源的虚构参数]。',question:'参数'}).verification.items.some(i=>i.status==='cited'));
 const plan=buildOutgoingPlan({originalQuestion:'参数',sendQuestion:'参数',hits:[{...hits[0],index:1}]});
 assert.match(plan.payload[1].content,/〔用户笔记〕/);
 assert.match(plan.payload[0].content,/可能有错/);
});
test('S6 引用自己笔记的回答可写回，保留文字不形成循环',()=>{
 const {workspace:ws,docs,notebook}=fixture('book'),note=ws.notes[0];
 const {refs,labels}=separateNoteRefs([{sourceId:'note-src-'+note.id,docTitle:note.title}]);
 assert.equal(refs.length,0);
 assert.ok(validateNoteSourceRefs(ws,docs,notebook.id,note.id,refs).ok);
 const entry=makeGeneratedEntry({text:'回答 '+labels[0],origin:'answer',sourceRefs:refs,now:3,provenance:'live_ai'});
 const result=appendNoteEntryPure(note,entry,formatNoteEntryBlock(entry),4);
 assert.ok(result.body.startsWith(note.body)&&result.body.includes('用户笔记《'+note.title+'》'));
 assert.deepEqual(result.entries.at(-1).sourceRefs,undefined);
});

import { questionText, resolveQuestionScope,mergePinned,addContext,canBackspace,questionScope } from '../src/lib/qaContext.ts';
import { createSourceAnchor } from '../src/lib/sourceAnchor.ts';
import {freezeQuestionScope} from '../src/lib/scope.ts';
const {docs:sampleDocs,notes,notebook:sampleBook,workspace:sampleWs}=fixture('book');
const [d1,d2]=sampleDocs;
const ref=createSourceAnchor(d1,sampleBook.id,0,16);
const quote={kind:'quote',id:'q',label:'选择',origin:'source',text:ref.quote,anchor:ref};
const tree=placeImported(undefined,['核算'],d2.id);
const folder={kind:'source',id:'s',label:'核算',folderId:tree.folders[0].id,docIds:[]};
const scopeFor=(items,checkedDocIds=[])=>resolveQuestionScope({docs:sampleDocs,notes:sampleWs.notes,items,checkedDocIds,tree,notebookId:sampleBook.id});
test('S7 统一范围未勾选资料的引文仍有效，只看这段时可以提问',()=>{
 const chosen=[d2.id], scope=scopeFor([quote],chosen);
 assert.deepEqual(scope.scopeDocIds,[d2.id,d1.id]); assert.deepEqual(scope.searchDocIds,[d2.id]);
 assert.equal(scopeFor([quote]).label,'只看这段');
 assert.ok(!scopeFor([quote]).blocked);
 const frozen=freezeQuestionScope({docIds:scope.scopeDocIds,docs:sampleDocs,question:'为什么？',notebookId:sampleBook.id,jobId:'j',version:0,now:1});
 const result=buildGroundedAnswer({answer:'所有权转移[1|'+ref.quote.slice(0,12)+']。',hits:scope.pinned,docs:sampleDocs,scope:frozen.scope,question:'为什么？'});
 assert.deepEqual(result.verification.items[0].refs,[1]);
 assert.deepEqual(chosen,[d2.id]);
});
test('S7 文件夹并集只在发送时展开，重试只用冻结值，跳过上轮改写',()=>{
 const items=[folder,quote], input={...sampleWs,sourceTree:tree,qaContext:items,checkedDocIds:[d1.id]};
 const scope=questionScope(input,sampleDocs,sampleBook.id);
 assert.deepEqual(scope.searchDocIds,[d2.id]);assert.equal(scope.label,'只查 1 份');
 const next=questionScope({...input,sourceTree:undefined},sampleDocs,sampleBook.id,{searchDocIds:scope.searchDocIds,context:scope.frozen});
 assert.deepEqual(next.searchDocIds,[d2.id]);
 assert.deepEqual(next.pinned,scope.pinned);
 const query=questionText('为什么不算？',scope,['上一轮谈论国内生产总值']);
 assert.deepEqual(query.previousQuestions,[]);assert.equal(query.search,'为什么不算？ '+ref.quote);
 assert.deepEqual(mergePinned(scope.pinned,scope.pinned),scope.pinned);
});
test('S7 引文与文件夹去重，子项提示，五枚和两千字上限',()=>{
 assert.ok(addContext([quote],{...quote,id:'b'},tree,sampleDocs).error);
 assert.ok(addContext([folder],folder,tree,sampleDocs).error);
 assert.match(addContext([folder],{...folder,folderId:undefined,docIds:[d2.id]},tree,sampleDocs).error,/已包含/);
 assert.ok(addContext([],{...quote,text:'x'.repeat(2001)},tree,sampleDocs).error);
 assert.ok(addContext(Array(5).fill(folder),quote,tree,sampleDocs).error);
});
test('S7 原文换版本不发；中文组词退格不删',()=>{
 assert.equal(scopeFor([{...quote,anchor:{...ref,revisionId:'old'}}]).blocked,'原文已更新');
 assert.equal(canBackspace('',true,8),false);
 assert.equal(canBackspace('',false,229),false);
 assert.equal(canBackspace('还没删完',false,8),false);
 assert.equal(canBackspace('',false,8),true);
});
test('S7 AI 上文在发送清单可见，与其背后原文分开',()=>{
 const thought='这句是 AI 对原文的解释';
 const wrapped=scopeFor([{...quote,origin:'answer',text:thought,evidence:[ref]}]);
 assert.deepEqual(wrapped.background,[thought]);assert.equal(wrapped.pinned[0].text,ref.quote);
 const plan=buildOutgoingPlan({originalQuestion:'问',sendQuestion:'问',hits:wrapped.pinned,background:wrapped.background});
 assert.deepEqual(plan.background,[thought]);assert.ok(plan.payload[1].content.includes(thought));
 assert.ok(!JSON.stringify(plan.excerpts).includes(thought));
 assert.match(plan.payload[1].content,/AI 生成，不是依据/);
});
test('S7 笔记的生成段只能作上文',()=>{
 const n=sampleWs.notes[0];
 const out=resolveQuestionScope({checkedDocIds:[],docs:sampleDocs,notes:[{...n,entries:[{kind:'generated',text:n.body}]}],
   items:[{...quote,origin:'note',anchor:undefined,noteId:n.id,text:n.body}]});
 assert.deepEqual(out.background,[n.body]);assert.deepEqual(out.pinned,[]);assert.equal(out.withNotes,true);
});
test('S7 无胶囊的六种载荷与 S6 完全相同',()=>{
 const baseline=JSON.parse(fs.readFileSync(new URL('./fixtures/v23-s6.json',import.meta.url),'utf8'));
 for(const {input,wire} of baseline){
   const scope=scopeFor([],sampleWs.checkedDocIds);
   const plan=buildOutgoingPlan({...input,hits:mergePinned(input.hits,scope.pinned),background:scope.background});
   assert.equal(JSON.stringify(plan.payload),wire);
 }
});

import {popupPosition} from '../src/lib/selection.ts';
test('S8 浮条和快答四角定位至少留八像素',()=>{
  for(const left of [0,1023])for(const top of [0,767])for(const above of [true,false]){
    const {top:y,left:x}=popupPosition({top,bottom:top+1,left,width:1},360,320,1024,768,above);
    assert.ok(x>=8&&y>=8&&x+360<=1016&&y+320<=760);
  }
});
test('S8 旧版样本确有两条置顶摘录，原文和段落完全一致',()=>{
 const rows=fixture('excerpts');
 assert.equal(rows.length,2);
 assert.ok(rows[0].seq>rows[1].seq);
 for(const row of rows){
  const doc=sampleDocs.find(d=>d.id===row.docId);
  assert.equal(row.text,doc.readerText.slice(row.anchor.start,row.anchor.end));
  assert.equal(row.sourceRef.anchor.quote,row.text);
 }
});

import {applySuggestions,parseSuggestions,organizeRequest} from '../src/lib/organize.ts';
test('S9 只发标题和六个小标题，未知序号、重复、已归档和坏 JSON 无写入',()=>{
 const ds=Array.from({length:70},(_,i)=>({...d1,id:'private-'+i,title:'标题'+i}));
 const plan=buildOutgoingPlan(organizeRequest(ds,Array.from({length:7},(_,i)=>({docId:ds[0].id,heading:'小标题'+i,text:'隐藏内容'})),'m','r'));
 assert.equal(plan.kind,'organize');
 assert.equal(plan.excerptCount,60);
 assert.doesNotMatch(JSON.stringify(plan.payload),/小标题6|private-|隐藏内容|二手房/);
 assert.deepEqual(parseSuggestions('错误',ds),[]);
 const rows=parseSuggestions(JSON.stringify([{name:'类别',items:[1,2,2,61,0,'3']}]),ds);
 assert.equal(rows.length,2);
 const before=placeImported(undefined,['已有'],ds[0].id);
 const {tree,count}=applySuggestions(before,ds,rows);
 assert.equal(count,1);
 assert.equal(tree.place[ds[0].id],before.place[ds[0].id]);
 assert.equal(before.folders.length,1);
 assert.equal(applySuggestions(before,ds,[]).tree,before);
});

import {ingestDocument} from '../src/worker/parser.ts';
import {generateQuiz} from '../src/lib/quiz.ts';
test('S10 复习材料不以残缺冒号、举例或整理人作答',async()=>{
 const raw=fs.readFileSync(new URL('./fixtures/refusal.txt',import.meta.url),'utf8');
 const {chunks,...doc}=await ingestDocument('quiz-fixture','会计','txt',raw);
 const questions=generateQuiz({docs:[{...doc,id:'quiz-fixture',title:'会计',type:'txt'}],chunks,
    checkedDocIds:['quiz-fixture'],config:{count:20,difficulty:'medium'}}).questions;
 assert.ok(questions.length>=10);
 for(const q of questions){
   assert.doesNotMatch(q.answerText??'',/[：:]$/);
   assert.doesNotMatch(q.sourceQuote,/^(?:比如|举例|例如|整理人[：:])/);
 }
});
