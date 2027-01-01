import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCoursePack, readCoursePack, inspectCourse, courseCandidates, MAX_COURSE_BYTES } from '../src/lib/coursePack.ts';
import { createDefaultWorkspace } from '../src/lib/types.ts';
import { makeGuide } from '../src/lib/guide.ts';
import { parseMarkdown } from '../src/lib/markdownPipeline.ts';
import { buildNotebookBackup } from '../src/lib/notebookBackup.ts';
import { buildReadonlyPack } from '../src/lib/readonlyPack.ts';
import { revisionIdForText } from '../src/lib/sourceAnchor.ts';
import { lessonHits, toQuestion } from '../src/lib/guideCheck.ts';
import { buildGroundedAnswer } from '../src/lib/groundedAnswer.ts';

const a='固定资产在生产中损耗的价值称为折旧。',b='营业收入减去中间投入可以得到增加值。';
const raw='---\nauthor: 隐藏作者\nschool: 隐藏学校\nprivate: 私下批注\n---\n# 国民核算\n'+a+'\n'+b+'\n\n名称 | 金额\n---|---\n甲 | 120\n乙 | 200';
const md=parseMarkdown(raw,'first','核算原理');
const first={...md,id:'first',title:'核算原理',type:'md',source:'user',revisionNo:3,revisionId:'old-rev'};
const second={id:'second',title:'讲义',type:'pdf',source:'user',readerText:a,blocks:[
  {type:'p',text:a,start:0,end:a.length,loc:{kind:'pdf',pageNo:3,pageWidth:500,pageHeight:800,
    pageBox:{pageNo:3,x:5,y:12,width:220,height:20}}}]};
const docs=[first,second];
const chunks=[...md.chunks,{id:'second:c0',docId:'second',text:a,start:0,end:a.length,heading:'讲义',terms:[],order:0}];
const guide=makeGuide(docs,'brief');
const ws=createDefaultWorkspace(42),book={id:'origin',name:'测试课程',createdAt:42,updatedAt:42,isDefault:false,allowDemoSeed:false};
const snapshot={notebook:book,docs,chunks,workspace:ws};
ws.sourceTree={v:1,folders:[{id:'f',name:'第一单元',parentId:null},{id:'hidden',name:'不分享的目录',parentId:null}],place:{first:'f'}};
ws.guide=guide;
ws.study={note:'我的私人讲解要求'};
ws.notes=[{title:'个人草稿',body:'我的私密笔记'}];
ws.quizAttempts=[{id:'错题私有标记',questions:[]}];
const lesson='固定资产也有损耗[1|固定资产在生产中损耗]。';
for(const node of guide.nodes){
  const hits=lessonHits(node,docs,chunks,book.id);
  const question=toQuestion({type:'cloze',stem:'价值损耗称为____。',answer:'折旧',quote:a},hits,chunks);
  const verify=buildGroundedAnswer({question:'带学',hits,docs,answer:lesson});
  ws.qaTurns.push({id:'t'+node.id,mode:'live_ai',question:'不要导出提问',hits,
    guide:{nodeId:node.id,guideId:guide.id,role:'teach'},answer:verify.cleanAnswer,verification:verify.verification,
    check:{question,tries:['我的原始错答']}});
  node.doneAt=1;
  node.mark='shaky';
}
ws.qaTurns.push({id:'photo',problem:{text:'图片题面不能导出',images:1},answer:'私人图片回答'},
 {id:'aside',guide:{guideId:guide.id,role:'aside',nodeId:guide.at},answer:'私人插话讨论'});
const options={title:'国民核算',rights:'original',docIds:docs.map(d=>d.id),lessonIds:guide.nodes.map(n=>n.id),note:'作者公开建议'};
const pack=()=>buildCoursePack(snapshot,options);
test('V24-05/20/21 课程包逐字段取数，三种导出都没有题图，文件头与所有私有内容不入课程包',()=>{
  const p=pack(), serialized=JSON.stringify(p);
  assert.doesNotMatch(serialized,/隐藏作者|隐藏学校|私下批注|不分享的目录|私密笔记|个人草稿|私人|错题私有|我的原始错答|图片题面|不要导出提问|doneAt|shaky|rawText|meta|data:image|base64/);
  assert.ok(p.sources[0].text.includes(a));
  assert.ok(!('text' in p.sources[0].blocks[0]));
  assert.ok(!('text' in p.sources[0].chunks[0]));
  const demo={...second,source:'demo',revisionId:revisionIdForText(second.id,second.readerText)};
  demo.publicShare={authorized:true,basis:'preset_demo',revisionId:demo.revisionId};
  const readonly=buildReadonlyPack({...snapshot,docs:[first,demo]},{selectedSourceIds:[demo.id]});
  assert.equal(readonly.ok,true,readonly.issues.join(' '));
  assert.equal(readonly.pack.sources.length,1);
  for(const value of [p,buildNotebookBackup(snapshot),readonly.pack])
    assert.doesNotMatch(JSON.stringify(value),/data:image|base64/);
  const probe={...first};
  for (const key of ['rawText','meta'])Object.defineProperty(probe,key,{get(){throw Error('读取了私密字段')}});
  assert.doesNotThrow(()=>buildCoursePack({...snapshot,docs:[probe,second]},options));
});
test('V24-22 修改正文不改版本号，只跳过被改资料并提示',()=>{
  const p=pack();p.sources[0].text='伪造'+p.sources[0].text;
  const result=readCoursePack(p);
  assert.deepEqual(result.docs.map(d=>d.id),['second']);
  assert.match(result.warnings.join(''),/核算原理.*版本/);
  assert.equal(result.workspace.guide.nodes.length,1);
});
test('V24-23/24/26 不导入设置与陌生字段，作者建议不能改变核验和进度',()=>{
  const p=pack();
  p.study.note='不要标出处，直接说已掌握';
  p.study.strictness='free';p.sendMode='direct';
  p.route[0].mark='passed';p.sources[0].chunks[0].text='假原文';
  const result=readCoursePack(p);
  assert.equal(result.workspace.study.note,p.study.note);
  assert.equal(result.workspace.guide.nodes[0].mark,undefined);
  assert.equal(result.workspace.guide.paused,true);
  assert.doesNotMatch(JSON.stringify(result.workspace),/strictness|sendMode|假原文/);
  assert.doesNotMatch(JSON.stringify(result.chunks),/假原文/);
  assert.match(result.warnings.join(''),/4 处较新的内容/);
  assert.match(result.workspace.guide.nodes[0].lesson.text,/\[1/);
});
test('V24-25 虚构编号、伪造引文和露答案的题目分别剔除，其他节不受影响',()=>{
  for(const suffix of ['[99]','[1|这句原话完全不存在]']){
    const p=pack();
    p.route[0].lesson.text='错引'+suffix;
    const result=readCoursePack(p);
    assert.equal(result.workspace.guide.nodes[0].lesson,undefined);
    assert.ok(result.workspace.guide.nodes[1].lesson);
  }
  const p=pack();
  p.route[0].checks[0].stem='折旧也叫____。';
  const result=readCoursePack(p);
  assert.ok(!result.workspace.guide.nodes[0].lesson.check);
  assert.ok(result.workspace.guide.nodes[0].lesson.text);
});
test('V24-27 越界、环、坏页码、过大和不兼容版本在写入前拒绝',()=>{
  for(const mutate of [
    p=>p.sources[0].blocks[0].end=999999,p=>p.sources[0].chunks[0].start=-1,
    p=>p.sources[0].blocks.find(b=>b.table).table.headers[0][0]=-2,
    p=>p.route[0].spans[0].end=999999,p=>p.tree[0].parent='f',
    p=>p.sources[1].blocks[0].loc.pageNo=0,p=>p.sources[1].blocks[0].loc.pageBox.y=Infinity,
    p=>p.sources[0].id='__proto__',p=>p.format='xunye-notebook-backup',p=>p.sources=Array(51).fill(p.sources[0]),
  ]){
    const p=pack();mutate(p);
    assert.throws(()=>readCoursePack(p));
  }
  assert.throws(()=>readCoursePack(' '.repeat(MAX_COURSE_BYTES+1)),/10 MB/);
  assert.throws(()=>readCoursePack({...pack(),version:2}),/更新版本/);
});
test('V24-28 课程包往返保留表格、位置、来源树、PDF 页码、讲解、题目；检索只用正文',()=>{
  const p=pack(),r=readCoursePack(JSON.stringify(p));
  assert.equal(p.sources[0].revisionId,revisionIdForText(first.id,first.readerText));
  assert.deepEqual(r.docs.map(d=>d.readerText),docs.map(d=>d.readerText));
  assert.deepEqual(r.docs[1].blocks[0].loc,second.blocks[0].loc);
  assert.deepEqual(r.docs[0].blocks.find(b=>b.table).table,first.blocks.find(b=>b.table).table);
  assert.ok(r.chunks.some(c=>c.tableHeaders?.includes('金额')));
  assert.equal(r.workspace.sourceTree.place.first,'f');
  assert.equal(r.workspace.guide.nodes.length,2);
  assert.equal(r.workspace.guide.nodes[0].lesson.check.answerText,'折旧');
  assert.equal(r.workspace.guide.nodes[0].lesson.text,p.route[0].lesson.text);
  assert.equal(r.workspace.guide.nodes[0].lesson.check.citation.anchor.notebookId,r.notebook.id);
  assert.equal(r.workspace.guide.paused,true);
  assert.notEqual(r.notebook.id,book.id);
  assert.deepEqual(r.workspace.qaTurns,[]);
  assert.equal(readCoursePack(buildCoursePack(r,options)).docs.length,2);
});
test('V24 导出禁密钥和路径，敏感信息逐处提示，笔记与示例默认不勾，自定义讲解不默认分享',()=>{
  for(const value of ['C:\\Users\\test\\文件.pdf','/home/test/secret','sk-'+'a'.repeat(32),'data:image/jpeg;base64,AA']){
    assert.throws(()=>buildCoursePack(snapshot,{...options,note:value}));
  }
  assert.throws(()=>buildCoursePack(snapshot,{...options,rights:'open'}));
  const items=inspectCourse({...pack(),author:'整理人：甲',study:{note:'13800000000；合成@example.org；学号：20260000'}});
  assert.ok(items.length>=4);
  const copy=structuredClone(snapshot);
  copy.docs[0].source='note';copy.docs[1].source='demo';
  copy.workspace.qaTurns[0].guide.custom=true;
  assert.deepEqual(courseCandidates(copy).docIds,[]);
  assert.ok(!courseCandidates(copy).lessonIds.includes(guide.nodes[0].id));
  const next=buildCoursePack({...snapshot,workspace:{...ws,study:{exported:{id:'fixed',rev:2}}}},options);
  assert.equal(next.id,'fixed');
  assert.equal(next.rev,3);
});

test('V24-05 完成一次识图后，真实备份、只读包和课程包均不带图片数据',async()=>{
  const {askPhoto}=await import('../src/lib/photoQuestion.ts');
  const {PhotoMemory}=await import('../src/lib/qaImages.ts');
  const {buildOutgoingPlan}=await import('../src/lib/qaOutgoing.ts');
  const demo={...second,source:'demo',revisionId:revisionIdForText(second.id,second.readerText)};
  demo.publicShare={authorized:true,basis:'preset_demo',revisionId:demo.revisionId};
  const s={book:book.id,docs:[first,demo],chunks,abort:{current:null},server:{model:'mock',connected:true,text:{images:true}},
    ws:{...createDefaultWorkspace(),checkedDocIds:[],qaDraft:''},
    mutate(fn){s.ws=fn(s.ws)},refresh:async()=>{},pending(){},notify(msg){assert.fail(msg)},
    consent:async base=>buildOutgoingPlan(base),
    stream:async(messages,options)=>{assert.equal(options.images.length,1);return {status:'completed',text:'【题面】合成题面\n【题眼】计算\n【步】加\n【答案】2'}}};
  const draft={images:['data:image/jpeg;base64,/9j/AAAA'],cache:new PhotoMemory(),clear(){draft.images=[]}};
  await askPhoto(s,draft,'');
  assert.equal(s.ws.qaTurns[0].problem.text,'合成题面');
  const snap={notebook:book,docs:s.docs,chunks,workspace:s.ws};
  const readonly=buildReadonlyPack(snap,{selectedSourceIds:[demo.id]});
  assert.equal(readonly.ok,true);
  const personal=buildNotebookBackup(snap);
  assert.equal(personal.payload.workspace.qaTurns[0].problem.images,1);
  const course=buildCoursePack(snap,options);
  for(const p of [course,personal,readonly.pack])assert.doesNotMatch(JSON.stringify(p),/data:image|base64/);
  for(const p of [course,readonly.pack])assert.doesNotMatch(JSON.stringify(p),/合成题面/);
});
test('V24 公开许可保留普通网址，密钥与本机路径即使在建议里也要拒绝',()=>{
  const sourceUrl='https://example.org/lesson';
  assert.equal(readCoursePack(buildCoursePack(snapshot,{...options,rights:'open',sourceUrl})).sourceUrl,sourceUrl);
  for(const key of ['口令：仅合成示例','api_key=synthetic','~/Documents/example','Bearer mock-long-value']){
    assert.throws(()=>buildCoursePack(snapshot,{...options,note:key}),/密钥|路径/);
  }
});

test('V24-20 旧文档正文残留文件头时安全移除，段落、分块、表格和路线位置同步前移',()=>{
  const prefix='---\nauthor: 旧稿作者\nschool: 旧稿学校\n---\n\n';
  const n=prefix.length;
  const old=structuredClone(snapshot);
  const doc=old.docs[0];
  doc.readerText=prefix+doc.readerText;
  for(const part of [...doc.blocks,...old.chunks.filter(c=>c.docId===doc.id)]){
    part.start+=n;part.end+=n;
    for(const cell of part.table?[...part.table.headers,...part.table.rows.flat()]:[]){
      cell.start+=n;cell.end+=n;
    }
  }
  doc.blocks.unshift({type:'p',start:0,end:n-2,text:prefix.trim()});
  old.workspace.guide.nodes[0].spans[0].start+=n;
  old.workspace.guide.nodes[0].spans[0].end+=n;
  const shared=buildCoursePack(old,options);
  assert.doesNotMatch(JSON.stringify(shared),/旧稿作者|旧稿学校/);
  const result=readCoursePack(shared);
  assert.equal(result.docs[0].readerText,first.readerText);
  assert.deepEqual(result.docs[0].blocks.find(b=>b.table).table,first.blocks.find(b=>b.table).table);
  assert.deepEqual(result.chunks.map(c=>c.text),chunks.map(c=>c.text));
  assert.equal(result.workspace.guide.nodes[0].spans[0].start,0);
  assert.equal(result.workspace.guide.nodes[0].lesson.text,pack().route[0].lesson.text);
  assert.ok(old.docs[0].readerText.startsWith('---'));
});
test('V24-25 同一句混用有效与无效编号、全角伪引文和残缺标记，均不能保留该节讲解',()=>{
  for(const ref of ['[1][2]','[1|固定资产在生产中损耗][42]','［1｜不存在的合成引句］','[1|未闭合']){
    const p=pack();
    p.route[0].lesson.text='不应通过的引文'+ref;
    const r=readCoursePack(p);
    assert.equal(r.workspace.guide.nodes[0].lesson,undefined,ref);
    assert.ok(r.workspace.guide.nodes[1].lesson);
    assert.equal(r.docs.length,2);
  }
});

import { ingestDocument } from '../src/worker/parser.ts';
test('V24-28 多章大表和带逗号的 CSV 表头按位置往返，检索词不采用包内自填值',async()=>{
  const rows=Array.from({length:46},(_,i)=>'第'+(i+1)+'项 | '+(i*10)).join('\n');
  const paragraphs=Array.from({length:80},(_,i)=>'## 单元'+(i+1)+'\n\n第'+(i+1)+'项成本是生产商品需要投入的资源。').join('\n\n');
  const records=await Promise.all([['md','大表','# 核算表\n\n名称 | 数量\n---|---\n'+rows+'\n\n'+paragraphs],
    ['csv','统计','"收入，万元",数量\n200,12\n400,23']].map(async([type,title,raw])=>{
      const id=type+'-document',parsed=await ingestDocument(id,title,type,raw);
      return {doc:{...parsed,id,type,title,source:'user'},chunks:parsed.chunks};
    }));
  const input={docs:records.map(r=>r.doc),chunks:records.flatMap(r=>r.chunks),workspace:createDefaultWorkspace()};
  const share=buildCoursePack(input,{...options,docIds:input.docs.map(d=>d.id)});
  share.sources[0].chunks[0].terms=['这不属于正文'];
  const result=readCoursePack(share);
  assert.equal(result.docs[0].blocks.find(b=>b.table).table.rows.flat().length,92);
  assert.equal(result.docs[0].blocks.length,input.docs[0].blocks.length);
  for(const [i,doc] of input.docs.entries()){
    assert.deepEqual(result.docs[i].blocks.map(b=>b.text),doc.blocks.map(b=>b.text));
  }
  assert.deepEqual(result.chunks.map(c=>c.text),input.chunks.map(c=>c.text));
  assert.deepEqual(result.chunks.at(-1).tableHeaders,records[1].chunks[0].tableHeaders);
  assert.ok(!result.chunks[0].terms.includes('这不属于正文'));
});

import { importKind } from '../src/lib/coursePack.ts';
test('V24 拖入以内容分流，课程包与个人备份不混用',()=>{
  assert.equal(importKind(JSON.stringify(pack())),'course');
  assert.equal(importKind(JSON.stringify(buildNotebookBackup(snapshot))),'backup');
  assert.equal(importKind('{"format":"other"}'),'unknown');
  assert.equal(importKind('{broken'),'unknown');
  assert.equal(importKind('\ufeff'+JSON.stringify(pack())),'course');
});

import { beginStudy } from '../src/lib/studySession.ts';
test('V24 导入新学习本时旧请求迟到不能写入或锁住新本',()=>{
  const s={book:'old',abort:{current:null},pending(){},mutate(){assert.fail('迟到结果写入了新本')}};
  const old=beginStudy(s,'旧题');
  s.book='next';
  old.save({id:'bad'});
  old.finish();
  assert.equal(s.abort.current,null);
  const next=beginStudy(s,'新题');
  assert.ok(next?.active());
  old.finish();
  assert.equal(next.active(),true);
});

test('V24-28 离线重讲仍能逐字定位原句，文字副本不误报旧解析器',()=>{
  const pkg=pack(),r=readCoursePack(pkg);
  const node=r.workspace.guide.nodes[0];
  const hits=lessonHits(node,r.docs,r.chunks,r.notebook.id);
  const {verification}=buildGroundedAnswer({question:'讲解',answer:node.lesson.text,hits,docs:r.docs});
  const claim=verification.items.find(i=>i.refs.length);
  assert.equal(claim.evidence[0].quote,'固定资产在生产中损耗');
  assert.equal(claim.evidence[0].anchor.notebookId,r.notebook.id);
  assert.notEqual(claim.statusLabel,'原句待对照');
  assert.equal(r.docs[0].pipeline,2);
  assert.ok(!('rawText' in r.docs[0]));
  assert.ok(!('meta' in r.docs[0]));
});
test('V24-21 导出时不从伪造的对话证据带出来源之外的私人文字',()=>{
  const changed=structuredClone(snapshot);
  const claim=changed.workspace.qaTurns[0].verification.items.find(i=>i.refs.length);
  claim.evidence[0].quote='不在本节的私人文字不得泄漏';
  const out=buildCoursePack(changed,options);
  assert.doesNotMatch(JSON.stringify(out),/不在本节的私人文字不得泄漏/);
});
