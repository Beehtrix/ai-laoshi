import { createDefaultWorkspace, DOC_TYPES, type Chunk, type Citation, type Doc, type DocType, type Notebook, type QuizQuestion,
  type ReaderBlock, type ReaderBlockLoc, type ReaderCell, type WorkspaceState } from './types.ts';
import { revisionIdForText } from './sourceAnchor.ts';
import { normalizeSourceTree, type Folder } from './sourceTree.ts';
import { extractTermsLoose } from './terms.ts';
import { uid } from './provenance.ts';
import { mathSpans } from './mathText.ts';
import {convert,validatePack,type PTPack} from './ptpack.ts';
import { GUIDE_NODE_LIMIT } from './guideLimits.ts';
import { BOOK_NOTE_LIMIT, lessonTurn, nodeChanged, type GuideNode, type Depth } from './guide.ts';
import { lessonHits, checkSpec, independentCheck, toQuestion, type CheckSpec } from './guideCheck.ts';
import { hasBoard, normalizeBoard } from './board.ts';
import { validateDrill, type Drill } from './drill.ts';
import { answerReferences, buildGroundedAnswer, restoreEvidenceQuotes } from './groundedAnswer.ts';

export const MAX_COURSE_BYTES=10*1024*1024;
type Span=[number,number];
type Block={type:'h'|'p';level?:number;code?:true;start:number;end:number;
  table?:{headers:Span[];rows:Span[][]};loc?:ReaderBlockLoc};
type Source={id:string;title:string;type:DocType;folder?:string;revisionId:string;text:string;
  blocks:Block[];chunks:{heading:string;path:string[];start:number;end:number}[]};
type Section={id:string;title:string;spans:{source:string;start:number;end:number}[];
  lesson?:{text:string;ai:boolean;drill?:Drill};checks?:CheckSpec[]};
export type Rights='original'|'open'|'restricted';
export interface CoursePack {
  format:'ai-laoshi-course-pack';version:1;id:string;rev:number;title:string;author?:string;
  rights:Rights;license?:string;sourceUrl?:string;
  tree:{id:string;name:string;parent:string|null}[];sources:Source[];
  study?:{ptpack?:PTPack;start:'ask'|'guide';depth:Depth;note?:string;tip?:string};route?:Section[];
}
export type CourseInput={docs:Doc[];chunks:Chunk[];workspace:WorkspaceState};
export type CoursePreview=CourseInput & {notebook:Notebook;warnings:string[];rights:Rights;sourceUrl?:string;license?:string};
export type CourseOptions={title:string;author?:string;rights:Rights;sourceUrl?:string;license?:string;
  docIds:string[];lessonIds:string[];note?:string;tip?:string};
function guard(ok:unknown,reason='课程包格式不正确'):asserts ok {
  if(!ok)throw Error(reason);
}
const byteLength=(text:string)=>new TextEncoder().encode(text).byteLength;
function limit(raw:string) {
  guard(raw.length<=MAX_COURSE_BYTES && byteLength(raw)<=MAX_COURSE_BYTES,'课程包不能超过 10 MB');
}
const span=(cell:ReaderCell):Span=>[cell.start,cell.end];
function pdfLocation(loc:ReaderBlockLoc):ReaderBlockLoc {
  const {pageNo,pageWidth,pageHeight,pageBox:b}=loc;
  return {kind:'pdf',pageNo,pageWidth,pageHeight,pageBox:{pageNo:b.pageNo,x:b.x,y:b.y,width:b.width,height:b.height}};
}
// 旧版资料可能把 YAML 一同放进正文。只处理开头成对且含字段的文件头，其他分隔线照原文保留。
function headerLength(text:string,type:DocType) {
  if(type!=='md' && type!=='txt')return 0;
  const header=text.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)(?:\r?\n)*/);
  return header && /^[^:#\s][^:\r\n]*:[ \t]*\S/m.test(header[1])?header[0].length:0;
}
function blockEntry(b:ReaderBlock,pdf:boolean,offset:number):Block {
  const rebase=(cell:ReaderCell):Span=>{
    const [a,b]=span(cell);
    guard(a>=offset,'文件头与表格交叠，请先核对资料');
    return [a-offset,b-offset];
  };
  return {type:b.type,start:Math.max(0,b.start-offset),end:b.end-offset,...(b.level!==undefined?{level:b.level}:{}),...(b.code?{code:true}:{}),
    ...(b.table?{table:{headers:b.table.headers.map(rebase),rows:b.table.rows.map(row=>row.map(rebase))}}:{}),
    ...(pdf&&b.loc?{loc:pdfLocation(b.loc)}:{})};
}
function questionEntry(q:QuizQuestion,hint?:string):CheckSpec {
  return {type:q.options.length?'single':'cloze',stem:q.stem,...(q.options.length?{options:[...q.options]}:{}),
    answer:q.options[q.answer]??q.answerText??'',...(q.acceptedAnswers?.length?{acceptedAnswers:q.acceptedAnswers.slice()}:{}),quote:q.sourceQuote??q.citation.text,...(hint?{hint}:{})};
}

export function courseCandidates({docs,workspace:ws}:CourseInput) {
  const docIds=docs.filter(d=>d.source!=='demo'&&d.source!=='note'&&!d.derivedFromNoteId).map(d=>d.id);
  const lessons=(ws.guide?.nodes??[]).flatMap(node=>{
    if(nodeChanged(node,docs))return [];
    const t=lessonTurn(ws,node);
    const text=t?.answer&&!t.aborted&&!t.problem&&!(t.drill&&t.guide?.fromPack)?t.answer:node.lesson?.text;
    return text?[{id:node.id,title:node.title,text,custom:!!t?.guide?.custom}]:[];
  });
  return {docIds,lessons,lessonIds:lessons.filter(l=>!l.custom).map(l=>l.id)};
}

const LOCAL_PATH=/(?:(?:^|[^a-z0-9])(?:[a-z]:[\\/]|~\/)|file:\/\/|\\\\[^\\/]+\\|(?:^|[\s"'(])\/(?:Users|home|private|var|mnt|root|Volumes|tmp)\/)/i;
// 公式里也绝不会出现的写法，整段文字都查
const HOME_PATH=/[a-z]:[\\/]+(?:Users|Windows|Program Files|ProgramData)[\\/]|file:\/\/|(?:^|[\s"'($])\/(?:Users|home|Volumes)\//i;
// 公式换行写作两个反斜杠，f:\mathbb 又像盘符，都不是路径
function outsideMath(text:string) {
  let out='',cursor=0;
  for(const span of mathSpans(text)){out+=text.slice(cursor,span.start)+' ';cursor=span.end}
  return (out+text.slice(cursor)).replace(/\\begin\{([a-z]+\*?)\}[\s\S]*?\\end\{\1\}/gi,' ');
}

export const MIN_SINGLE_CHOICE_FOR_BALANCE=6;
export const MAX_SINGLE_OPTION_SHARE=0.45;
export interface SingleChoiceBalanceReport {
  totalSingle:number;
  counts:number[];
  shares:number[];
  maxIndex:number;
  maxLetter:string;
  maxCount:number;
  maxShare:number;
  unmatched:number;
  imbalanced:boolean;
  warning:string|null;
}

export function inspectSingleChoiceBalance(pack:unknown):SingleChoiceBalanceReport {
  const counts=[0,0,0,0];
  let totalSingle=0,unmatched=0;
  const route=pack&&typeof pack==='object'&&Array.isArray((pack as {route?:unknown}).route)
    ?(pack as {route:unknown[]}).route:[];
  for(const section of route){
    const checks=section&&typeof section==='object'&&Array.isArray((section as {checks?:unknown}).checks)
      ?(section as {checks:unknown[]}).checks:[];
    for(const item of checks){
      if(!item||typeof item!=='object')continue;
      const c=item as {type?:unknown;options?:unknown;answer?:unknown};
      if(c.type!=='single')continue;
      if(!Array.isArray(c.options)||typeof c.answer!=='string'){unmatched++;continue}
      const answer=c.answer.trim();
      const idx=c.options.findIndex(o=>typeof o==='string'&&o.trim()===answer);
      if(idx<0){unmatched++;continue}
      while(counts.length<=idx)counts.push(0);
      counts[idx]++;
      totalSingle++;
    }
  }
  const maxCount=totalSingle>0?Math.max(...counts):0;
  const maxIndex=totalSingle>0?counts.indexOf(maxCount):-1;
  const maxLetter=maxIndex>=0?String.fromCharCode(65+maxIndex):'';
  const maxShare=totalSingle>0?maxCount/totalSingle:0;
  const shares=counts.map(n=>totalSingle>0?n/totalSingle:0);
  // 整数交叉相乘严格等价于 maxCount / totalSingle > 0.45，消除 45.0% 边界浮点误差
  const imbalanced=totalSingle>=MIN_SINGLE_CHOICE_FOR_BALANCE && maxCount*100>totalSingle*45;
  const warning=imbalanced
    ?`课程包单选题标答位次失衡：共 ${totalSingle} 道单选，选项 ${maxLetter}（options[${maxIndex}]）占 ${maxCount} 道（${(maxShare*100).toFixed(1)}% > 45%），请打散选项顺序`
    :null;
  return {totalSingle,counts,shares,maxIndex,maxLetter,maxCount,maxShare,unmatched,imbalanced,warning};
}

// format 是固定常量。其余 12 个字段为 v1 的完整边界，sourceUrl 与 license 单独保留。
export const PACK_FIELDS=new Set(['version','id','rev','title','author','rights','license','sourceUrl','tree','sources','study','route']);
export const FORBIDDEN_PACK_KEYS=new Set([
  'studyPrefs','scoreTier','customPace','highlights','replan','lessonPages','ink','inkMeta',
  'learn','qaTurns','notes','photos','apiKey','accessToken','refreshToken','secret','password','readRanges','tasks','discovery',
]);
const privateKeys=new Set([...FORBIDDEN_PACK_KEYS,'globalolm','xunyeglobalolmv1','globallearnerprofile',
  'workspace','studentnotes','token','storedtoken','authorization','cookie','sessionkey','raw','tries','useranswer','aidmask',
].map(k=>k.toLowerCase()));
const allowed:Record<string,string>={
  tree:'id name parent',sources:'id title type folder revisionId text blocks chunks',
  blocks:'type level code start end table loc',table:'headers rows',loc:'kind pageNo pageWidth pageHeight pageBox',
  pageBox:'pageNo x y width height',chunks:'heading path start end',
  study:'start depth note tip ptpack',route:'id title spans lesson checks',spans:'source start end',
  lesson:'text ai drill',drill:'example own stem solution answer',checks:'type stem options answer acceptedAnswers quote hint',
};
const childFields=new Map(Object.entries(allowed).map(([k,v])=>[k,new Set(v.split(' '))]));
function privateKey(key:string){
  const k=key.normalize('NFKC').replace(/[\s_:\-]/g,'').toLowerCase();
  return privateKeys.has(k)||/^ink:/i.test(key.normalize('NFKC'))||k.startsWith('xunyeglobalolmv1');
}

// 只检查已经构造出的允许清单，位置可定位，日志和错误消息不回显命中值。
export function inspectCourse(pack:CoursePack) {
  const warnings:string[]=[];
  function visit(value:unknown,path:string,field='',depth=0) {
    guard(depth<24,'课程包层级过深，无法导出');
    if(typeof value==='string'){
      guard(!/(?:\b(?:sk|rk|pk|ak)-[A-Za-z0-9_-]{8,}|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd|authorization|token|密钥|口令|密码|令牌)\s*["']?\s*[:=：]\s*\S+|\bBearer\s+[A-Za-z0-9._-]{8,}|-----BEGIN [\w ]*PRIVATE KEY-----)/i.test(value),
        path+' 含疑似密钥，无法导出');
      guard(!LOCAL_PATH.test(outsideMath(value))&&!HOME_PATH.test(value),path+' 含本机路径，无法导出');
      guard(!/data:image\/|;base64,/i.test(value),path+' 含图片或内嵌文件，无法导出');
      for(const [kind,regex] of [
        ['手机号',/(?<!\d)1[3-9]\d{9}(?!\d)/g],['邮箱',/[^\s@；，。]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,63}/ig],
        ['学号',/学号\s*[:：]?\s*[a-z0-9-]+/ig],['整理人',/整理人\s*[:：]/g],
      ] as const){
        if(kind==='邮箱'&&!value.includes('@'))continue;
        for(const match of value.matchAll(regex))warnings.push(path+' 第 '+(match.index+1)+' 字附近有'+kind);
      }
    } else if(Array.isArray(value))value.forEach((v,i)=>visit(v,path+'['+(i+1)+']',field,depth+1));
    else if(value&&typeof value==='object'){
      guard(Object.getPrototypeOf(value)===Object.prototype||Object.getPrototypeOf(value)===null,path+' 格式不支持');
      for(const [key,v] of Object.entries(value)){
        const child=path+'.'+key;
        guard(!privateKey(key),child+' 属于私人记录，禁止导出');
        if(field==='study'&&key==='ptpack'){validatePack(v);continue}
        visit(v,child,key,depth+1);
        const ok=field?childFields.get(field)?.has(key):PACK_FIELDS.has(key)||key==='format'&&(v==='xunye-course-pack'||v==='ai-laoshi-course-pack');
        guard(ok,child+' 不在课包允许字段内');
      }
    }else guard(typeof value!=='function',path+' 格式不支持');
  }
  visit(pack,'课程包');
  const balance=inspectSingleChoiceBalance(pack);
  if(balance.warning)warnings.push(balance.warning);
  return warnings;
}

export function buildCoursePack({docs,chunks,workspace:ws}:CourseInput,options:CourseOptions):CoursePack {
  if (options.note!==undefined) word(options.note,BOOK_NOTE_LIMIT,true);
  if (options.tip!==undefined) word(options.tip,BOOK_NOTE_LIMIT,true);
  const selected=docs.filter(d=>options.docIds.includes(d.id));
  guard(selected.length>0 && selected.length<=50,'请选择 1–50 份资料');
  guard(!selected.some(d=>d.source==='note'||d.derivedFromNoteId),'个人笔记资料不能装进课程包');
  const tree=normalizeSourceTree(ws.sourceTree);
  const folders=new Set<string>(),ids=new Set(selected.map(d=>d.id));
  const offsets=new Map<string,number>();
  const sources=selected.map((d):Source=>{
    const folder=tree.place[d.id];
    for(let id:string|null=folder;id && !folders.has(id);id=tree.folders.find(f=>f.id===id)?.parentId??null)folders.add(id);
    // readerText 是解析后的可见正文。取数时不展开文档对象，不读取文件头、旧修订和原文件。
    const offset=headerLength(d.readerText,d.type);
    offsets.set(d.id,offset);
    const text=d.readerText.slice(offset),header=d.readerText.slice(0,offset);
    const visible=(value:string)=>!header||!header.includes(value);
    guard(text.trim(),'《'+d.title+'》移除文件头后没有正文');
    return {id:d.id,title:d.title,type:d.type,...(folder?{folder}:{}),revisionId:revisionIdForText(d.id,text),text,
      blocks:d.blocks.filter(b=>b.end>offset).map(b=>blockEntry(b,d.type==='pdf',offset)),
      chunks:chunks.filter(c=>c.docId===d.id&&c.end>offset).map(c=>({
        heading:visible(c.heading)?c.heading:d.title,path:(c.path??[]).filter(visible),
        start:Math.max(0,c.start-offset),end:c.end-offset}))};
  });
  const route:Section[]=[];
  for(const n of ws.guide?.nodes??[]){
    if(nodeChanged(n,selected)||!n.spans.every(p=>ids.has(p.docId)))continue;
    const overlaps=n.spans.some(p=>p.start<(offsets.get(p.docId)??0));
    const spans=n.spans.flatMap(p=>{
      const base=offsets.get(p.docId)??0;
      return p.end>base?[{source:p.docId,start:Math.max(0,p.start-base),end:p.end-base}]:[];
    });
    if(!spans.length)continue;
    const item:Section={id:n.id,title:overlaps?selected.find(d=>d.id===spans[0].source)!.title:n.title,spans};
    if(!overlaps&&options.lessonIds.includes(n.id)){
      const t=lessonTurn(ws,n);
      const saved=t?.answer&&!t.aborted&&!t.problem?t:undefined;
      const text=saved?.answer && !(saved.drill&&saved.guide?.fromPack)
        ? restoreEvidenceQuotes(saved.answer,saved.verification,lessonHits(n,selected,chunks,'export'))
        : n.lesson?.text;
      const q=saved?.check?.question??n.lesson?.check;
      if(text){
        item.lesson={text,ai:saved&&!saved.guide?.fromPack?true:n.lesson?.ai??true};
        const rawDrill=saved&&!saved.guide?.fromPack?saved.drill?.drill:n.lesson?.drill;
        const drill=validateDrill(rawDrill,lessonHits(n,selected,chunks,'export'),selected);
        if(drill)item.lesson.drill=drill;
        if(q)item.checks=[questionEntry(q,saved?.check?.hint),...(n.later?[questionEntry(n.later)]:[])];
      }
    }
    route.push(item);
  }
  const last=ws.study?.exported;
  const pack:CoursePack={format:'ai-laoshi-course-pack',version:1,id:last?.id??uid('course'),rev:(last?.rev??0)+1,
    title:options.title.trim(),rights:options.rights,...(options.author?.trim()?{author:options.author.trim()}:{}),
    ...(options.license?.trim()?{license:options.license.trim()}:{}),...(options.sourceUrl?.trim()?{sourceUrl:options.sourceUrl.trim()}:{}),
    tree:tree.folders.filter(f=>folders.has(f.id)).map(f=>({id:f.id,name:f.name,parent:f.parentId})),sources,
    study:{start:route.length?'guide':'ask',depth:ws.guide?.depth??'brief',...(options.note?.trim()?{note:options.note}: {}),...(options.tip?.trim()?{tip:options.tip}:{})},
    ...(route.length?{route}:{})};
  limit(JSON.stringify(pack));
  inspectCourse(pack);
  readCoursePack(pack);
  return pack;
}

type Data=Record<string,unknown>;
function collection(raw:unknown,max:number,min=0) {
  guard(Array.isArray(raw)&&raw.length<=max&&raw.length>=min,'课程包中有缺少或超量的项目');
  return raw as unknown[];
}
function word(raw:unknown,max:number,allowEmpty=false):string {
  guard(typeof raw==='string'&&raw.length<=max&&(allowEmpty||raw.trim().length>0),'课程包文字字段缺失或过长');
  guard(!/data:image\/|;base64,/i.test(raw),'课程包只支持文字内容');
  return raw;
}
function identifier(raw:unknown) {
  const id=word(raw,160);
  guard(!/[\u0000-\u001f]/u.test(id) && !['__proto__','prototype','constructor'].includes(id),'课程包标识无效');
  return id;
}
function positive(raw:unknown):number {
  guard(typeof raw==='number' && Number.isSafeInteger(raw)&&raw>0,'课程包数字无效');
  return raw;
}
function bounds(a:unknown,b:unknown,size:number,min=0,empty=false):Span {
  guard(typeof a==='number'&&typeof b==='number'&&Number.isSafeInteger(a)&&Number.isSafeInteger(b)&&
    a>=min&&(empty?b>=a:b>a)&&b<=size,'课程包文字位置越界');
  return [a,b];
}
function finite(raw:unknown) {
  guard(typeof raw==='number'&&Number.isFinite(raw),'PDF 版面数据无效');
  return raw;
}

export function readCoursePack(input:unknown):CoursePreview {
  const raw=typeof input==='string'?input:JSON.stringify(input);
  guard(typeof raw==='string');
  limit(raw);
  let parsed:unknown=input;
  if(typeof input==='string'){
    try{parsed=JSON.parse(input.replace(/^\uFEFF/,''))}catch{throw Error('无法读取课程包，请检查 JSON 文件')}
  }
  if(['pagetrace-pack','ai-laoshi-pack'].includes((parsed as {format?:string})?.format??''))parsed=convert(parsed);
  const warnings:string[]=[];
  let newer=0;
  function row(value:unknown,allowed:string):Data {
    guard(value!==null&&typeof value==='object'&&!Array.isArray(value));
    const keys=new Set(allowed.split(' '));
    for(const k of Object.keys(value))if(!keys.has(k))newer++;
    return value as Data;
  }
  const p=row(parsed,'format version id rev title author rights license sourceUrl tree sources study route');
  guard(p.format==='ai-laoshi-course-pack'||p.format==='xunye-course-pack','请选择 .ai-laoshi.json 课程包');
  guard(p.version===1,typeof p.version==='number'&&p.version>1?'这个包需要更新版本的艾老师':'课程包版本无法识别');
  const id=identifier(p.id),rev=positive(p.rev),title=word(p.title,60);
  const author=p.author===undefined?undefined:word(p.author,30,true);
  const license=p.license===undefined?undefined:word(p.license,1000,true);
  const sourceUrl=p.sourceUrl===undefined?undefined:word(p.sourceUrl,2048,true);
  const rights=p.rights;
  guard(rights==='open'||rights==='original'||rights==='restricted','请选择资料的使用权利');
  if(rights==='open')guard(sourceUrl&&/^https?:\/\/[^\s]+$/i.test(sourceUrl),'公开资料需要填写来源网址');
  const folders:Folder[]=[],parents=new Map<string,string|null>();
  for(const value of collection(p.tree,2048)){
    const f=row(value,'id name parent'),key=identifier(f.id);
    const parentId=f.parent===null?null:identifier(f.parent);
    guard(!parents.has(key),'目录编号重复');
    parents.set(key,parentId);
    folders.push({id:key,name:word(f.name,40),parentId});
  }
  const verified=new Set<string>();
  for(const f of folders) {
    const seen=new Set<string>();
    for(let parent:string|null=f.id;parent&&!verified.has(parent);parent=parents.get(parent)??null) {
      guard(!seen.has(parent)&&parents.has(parent),'文件夹成环或上级目录不存在');
      seen.add(parent);
    }
    for(const key of seen)verified.add(key);
  }

  function location(value:unknown):ReaderBlockLoc {
    const loc=row(value,'kind pageNo pageWidth pageHeight pageBox');
    const box=row(loc.pageBox,'pageNo x y width height');
    const pageNo=positive(loc.pageNo),pageWidth=finite(loc.pageWidth),pageHeight=finite(loc.pageHeight);
    const x=finite(box.x),y=finite(box.y),width=finite(box.width),height=finite(box.height);
    guard(loc.kind==='pdf'&&pageNo===positive(box.pageNo)&&pageWidth>0&&pageHeight>0&&width>=0&&height>=0,'PDF 页码或版面无效');
    return {kind:'pdf',pageNo,pageWidth,pageHeight,pageBox:{pageNo,x,y,width,height}};
  }
  function decodeBlocks(values:unknown,text:string,pdf:boolean) {
    const blocks:ReaderBlock[]=[];
    let previous=0;
    for(const value of collection(values,150000)){
      const block=row(value,'type level code start end table loc');
      guard(block.type==='p'||block.type==='h');
      const [start,end]=bounds(block.start,block.end,text.length,previous);
      previous=end;
      const out:ReaderBlock={type:block.type,text:text.slice(start,end),start,end};
      if(block.level!==undefined){
        guard(typeof block.level==='number'&&Number.isInteger(block.level)&&block.level>=0&&block.level<=12);
        out.level=block.level;
      }
      if(block.code===true)out.code=true;
      if(block.loc!==undefined){guard(pdf,'页码只适用于 PDF');out.loc=location(block.loc)}
      if(block.table!==undefined){
        const grid=row(block.table,'headers rows');
        let cursor=start;
        const cells=(raw:unknown):ReaderCell[]=>collection(raw,2048,1).map(pair=>{
          const [a,b]=collection(pair,2,2);
          const [from,to]=bounds(a,b,end,cursor,true);
          cursor=to;
          return {start:from,end:to,text:text.slice(from,to)};
        });
        const headers=cells(grid.headers),rows=collection(grid.rows,100000).map(cells);
        guard(rows.every(r=>r.length===headers.length),'表格列数不一致');
        out.table={headers,rows};
      }
      blocks.push(out);
    }
    return blocks;
  }

  const docs:Doc[]=[],chunks:Chunk[]=[],place:Record<string,string>={};
  const versions=new Map<string,string>(), skipped=new Set<string>();
  const now=Date.now();
  for(const value of collection(p.sources,50,1)){
    const d=row(value,'id title type folder revisionId text blocks chunks');
    const key=identifier(d.id),name=word(d.title,500),text=word(d.text,MAX_COURSE_BYTES);
    guard(!versions.has(key)&&!skipped.has(key)&&!key.startsWith('note-src-'),'资料编号重复或不可用');
    guard(DOC_TYPES.includes(d.type as DocType));
    const revisionId=revisionIdForText(key,text);
    if(revisionId!==d.revisionId){
      skipped.add(key);
      warnings.push('《'+name+'》正文与版本号不符，已跳过这份资料。');
      continue;
    }
    if(d.folder!==undefined){
      const parent=identifier(d.folder);guard(parents.has(parent),'资料所在文件夹不存在');place[key]=parent;
    }
    versions.set(key,revisionId);
    const blocks=decodeBlocks(d.blocks,text,d.type==='pdf');
    // 原 CSV 导入器已经把表头拼为「列名 ｜ 列名」，原字段内部的逗号必须保留。
    const csvHeaders=d.type==='csv'?text.split('\n',1)[0].split(' ｜ ').map(s=>s.trim()):undefined;
    let order=0,previous=0,blockIndex=0,title:ReaderBlock|undefined;
    for(const part of collection(d.chunks,150000)){
      const c=row(part,'heading path start end');
      const [start,end]=bounds(c.start,c.end,text.length,previous);
      previous=end;
      const content=text.slice(start,end),heading=word(c.heading,2000,true);
      const path=collection(c.path,80).map(q=>word(q,1000,true));
      for(;blockIndex<blocks.length&&blocks[blockIndex].end<=start;blockIndex++)
        if(blocks[blockIndex].type==='h')title=blocks[blockIndex];
      // 层级不进包格式，从正文标题取回。旧包因此也能恢复
      const level=title?.text===heading?title.level:undefined;
      let tableHeaders:string[]|undefined;
      for(let i=blockIndex;i<blocks.length&&blocks[i].start<end;i++){
        if(blocks[i].table){tableHeaders=blocks[i].table!.headers.map(cell=>cell.text);break}
      }
      tableHeaders??=csvHeaders;
      chunks.push({id:key+':c'+order,docId:key,heading,path,order:order++,start,end,text:content,
        ...(level?{level}:{}),terms:[...new Set(extractTermsLoose(content))],...(tableHeaders?.length?{tableHeaders}:{})});
    }
    docs.push({id:key,title:name,type:d.type as DocType,readerText:text,source:'user',blocks,addedAt:now,
      ...(d.type==='txt'||d.type==='md'?{pipeline:2 as const}:{}),
      size:byteLength(text),charCount:text.length,chunkCount:order,revisionId,revisionNo:1});
  }
  guard(docs.length,warnings.join(' ')||'课程包没有可导入的资料');
  const notebook:Notebook={id:uid('course-book'),name:title,createdAt:now,updatedAt:now,isDefault:false,allowDemoSeed:false};
  const workspace=createDefaultWorkspace(now);
  workspace.checkedDocIds=docs.map(d=>d.id);
  workspace.sourceTree=normalizeSourceTree({v:1,folders,place});
  workspace.userImportSeen=true;
  const study=p.study===undefined?undefined:row(p.study,'start depth note tip ptpack');
  if(study)guard((study.depth==='brief'||study.depth==='full')&&(study.start==='ask'||study.start==='guide'));
  const note=study?.note===undefined?undefined:word(study.note,BOOK_NOTE_LIMIT,true);
  const tip=study?.tip===undefined?undefined:word(study.tip,BOOK_NOTE_LIMIT,true);
  const ptpack=study?.ptpack?validatePack(study.ptpack):undefined;
  if(ptpack)guard(ptpack.meta.id===id && ptpack.meta.version===rev,'教案的课程编号或版本不符');
  workspace.study={note,...(tip?.trim()?{tip}:{}),pack:{title,id,rev,author,note,...(ptpack?{ptpack}:{}),...(license?{license}:{})}};

  function check(value:unknown,hits:Citation[],section:string) {
    if(value===undefined)return;
    const data=row(value,'type stem options answer acceptedAnswers quote hint');
    guard(data.type==='single'||data.type==='cloze');
    const spec:CheckSpec={type:data.type,stem:word(data.stem,2000),answer:word(data.answer,1000),
      ...(data.acceptedAnswers===undefined?{}:{acceptedAnswers:collection(data.acceptedAnswers,64).map(a=>word(a,1000))}),
      quote:word(data.quote,2000),...(data.options===undefined?{}:{options:collection(data.options,4).map(o=>word(o,500))}),
      ...(data.hint===undefined?{}:{hint:word(data.hint,500,true)})};
    // A sourced conceptual cloze can have an answer paraphrased by the teacher.
    // Accept that exception only for the validated lesson with the same full answer list.
    const authored=ptpack?.items.find(q=>q.section===section&&q.kind==='cloze'&&q.stem===spec.stem)
    if(authored&&spec.type==='cloze'&&spec.answer===authored.answers[0]&&
      JSON.stringify(spec.acceptedAnswers)===JSON.stringify(authored.answers)&&hits.some(h=>h.text.includes(spec.quote)))return spec;
    const single=ptpack?.items.find(q=>q.section===section&&q.kind==='single'&&q.stem===spec.stem)
    if(single?.options&&spec.type==='single'&&JSON.stringify(spec.options)===JSON.stringify(single.options)&&
      spec.answer===single.answers[0]&&
      hits.some(h=>h.text.includes(spec.quote)))return spec
    return checkSpec(spec,hits);
  }
  const nodes:GuideNode[]=[],seen=new Set<string>();
  let spanBudget=MAX_COURSE_BYTES;
  for(const value of p.route===undefined?[]:collection(p.route,GUIDE_NODE_LIMIT)){
    const part=row(value,'id title spans lesson checks'),key=identifier(part.id);
    guard(!seen.has(key),'章节编号重复');seen.add(key);
    const name=word(part.title,160);
    let unavailable=false;
    const spans=collection(part.spans,50,1).flatMap(rawSpan=>{
      const span=row(rawSpan,'source start end'),docId=identifier(span.source);
      if(skipped.has(docId)){unavailable=true;return []}
      const doc=docs.find(d=>d.id===docId);
      guard(doc,'章节引用了不存在的资料');
      const [start,end]=bounds(span.start,span.end,doc.readerText.length);
      spanBudget-=end-start;
      guard(spanBudget>=0,'章节范围过大');
      return [{docId,revisionId:doc.revisionId!,start,end}];
    });
    if(unavailable)continue;
    const node:GuideNode={id:key,title:name,spans,mustKnow:ptpack?.coach[key]?.must_know};
    const hits=lessonHits(node,docs,chunks,notebook.id);
    if(part.lesson!==undefined){
      try{
        const lesson=row(part.lesson,'text ai drill');
        const text=normalizeBoard(word(lesson.text,20000));
        guard(typeof lesson.ai==='boolean');
        for(const ref of answerReferences(text)){
          const hit=hits.find(h=>h.index===ref.index);
          guard(hit && ref.closed && (ref.quote===undefined || (ref.quote.length>0 && hit.text.includes(ref.quote))));
        }
        const {verification}=buildGroundedAnswer({question:name,answer:text,hits,docs,
          board:hasBoard(text)?'lesson':undefined});
        guard(!verification.items.some(i=>i.status==='withdrawn'||(i.statusLabel==='原句待对照'&&/\[\d+\s*\|/.test(text))));
        node.lesson={text,ai:lesson.ai};
        if(lesson.drill!==undefined){
          const drill=validateDrill(lesson.drill,hits,docs);
          if(drill)node.lesson.drill=drill;
          else warnings.push('《'+name+'》的例题或练习未通过核对，已保留讲解。');
        }
      }catch{warnings.push('《'+name+'》的讲解未通过原句核对，已移除该段讲解。')}
    }
    if(part.checks!==undefined && node.lesson){
      try{
        const list=collection(part.checks,2,1);
        const first=check(list[0],hits,key);
        guard(first);
        node.lesson.check=toQuestion(first,hits,chunks);
        if(list.length>1){
          const later=independentCheck(first,check(list[1],hits,key),name,hits);
          guard(later);
          node.later=toQuestion(later,hits,chunks);
        }
      }catch{warnings.push('《'+name+'》有小题未通过核对，已跳过该题。')}
    }
    nodes.push(node);
  }
  if(nodes.length)workspace.guide={v:1,id:uid('guide'),depth:study?.depth==='full'?'full':'brief',
    nodes,at:nodes[0].id,paused:true};
  if(newer)warnings.push('这个包有 '+newer+' 处较新的内容，当前版本没有显示');
  return {notebook,docs,chunks,workspace,warnings,rights,sourceUrl,license};
}

export function importKind(raw:string) {
  try {
    const value=JSON.parse(raw.replace(/^\uFEFF/,''));
    if(['ai-laoshi-course-pack','ai-laoshi-pack','xunye-course-pack','pagetrace-pack'].includes(value?.format))return 'course';
    if(['xunye-notebook-backup','ai-laoshi-notebook-backup'].includes(value?.format))return 'backup';
  } catch { /* 不把任意 JSON 当作学习资料 */ }
  return 'unknown';
}
export function openCourseDialog(mode:'import'|'export'|'browse',file?:File) {
  window.dispatchEvent(new CustomEvent('xunye:course',{detail:{mode,file}}));
}
