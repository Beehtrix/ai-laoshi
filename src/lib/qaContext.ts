import type {Citation,Doc,Note,QaTurn,SourceAnchorRef,WorkspaceState} from './types.ts';
import {revisionMatchesKnown,createSourceAnchor} from './sourceAnchor.ts';
import {folderDocs,normalizeSourceTree,type SourceTree} from './sourceTree.ts';
import {noteDocId,noteIdOf,noteInputs,generatedLines} from './noteSource.ts';

type Quote = {kind:'quote';id:string;origin:'source'|'note'|'answer';label:string;text:string;
  anchor?:SourceAnchorRef;evidence?:SourceAnchorRef[];noteId?:string;turnId?:string;generated?:boolean;problem?:true};
type Source = {kind:'source';id:string;label:string;docIds:string[];folderId?:string;noteId?:string;frozen?:boolean};
export type QaContextItem=Quote|Source;
export function canBackspace(value:string,composing:boolean,keyCode:number){
  return !value&&!composing&&keyCode!==229;
}
const quoteKey=(q:Quote)=>q.anchor ? JSON.stringify([q.anchor.sourceId,q.anchor.revisionId,q.anchor.start,q.anchor.end]):
  JSON.stringify([q.origin,q.noteId,q.turnId,q.text]);
export function addContext(items:QaContextItem[],item:QaContextItem,tree:SourceTree|undefined,docs:Doc[]){
  if(item.kind==='quote'&&item.text.length>2000)return {items,error:'引文最多 2000 字，请改为加入整份资料'};
  for(const prior of items){
    if(item.kind==='quote'&&prior.kind==='quote'&&quoteKey(item)===quoteKey(prior))return {items,error:'这段已经加入对话'};
    if(item.kind==='source'&&prior.kind==='source'){
      const ids=prior.folderId?folderDocs(normalizeSourceTree(tree),prior.folderId,docs):prior.docIds;
      if((item.folderId&&item.folderId===prior.folderId)||(item.noteId&&item.noteId===prior.noteId)||
        (!item.folderId&&!item.noteId&&ids.includes(item.docIds[0])))return {items,error:'已包含在《'+prior.label+'》里'};
    }
  }
  if(items.length>=5)return {items,error:'最多加入 5 枚，请先移除一枚'};
  return {items:[...items,item]};
}
export function resolveQuestionScope({items=[],checkedDocIds,checkedNoteIds=[],tree,docs,notes,notebookId,frozenIds}:{
  items?:QaContextItem[];checkedDocIds:string[];checkedNoteIds?:string[];tree?:SourceTree;docs:Doc[];notes:Note[];
  notebookId?:string;frozenIds?:string[];
}){
  const folders=normalizeSourceTree(tree);
  const sources=items.filter((q):q is Source=>q.kind==='source');
  const quotes=items.filter((q):q is Quote=>q.kind==='quote');
  let blocked=items.length>5?'最多加入 5 枚':'';
  const frozen=items.map(q=>{
    if(q.kind!=='source')return q;
    const docIds=q.frozen?q.docIds:q.folderId?folderDocs(folders,q.folderId,docs):q.noteId?[noteDocId(q.noteId)]:q.docIds;
    if(!docIds.length)blocked='选中的文件夹里没有资料';
    return {...q,docIds:[...docIds],frozen:true};
  });
  const selected=frozenIds??(sources.length?frozen.flatMap(q=>q.kind==='source'?q.docIds:[]):[...checkedDocIds,...checkedNoteIds.map(noteDocId)]);
  const noteIds=[...selected.map(noteIdOf),...quotes.flatMap(q=>[q.noteId,...(q.evidence??[]).map(a=>noteIdOf(a.sourceId))])].filter((id):id is string=>!!id);
  const shadows=noteInputs(notes,noteIds);
  const all=[...docs,...shadows.map(s=>s.doc)];
  const searchDocIds=[...new Set(selected)].filter(id=>all.some(d=>d.id===id));
  if((sources.length||frozenIds)&&searchDocIds.length!==new Set(selected).size)blocked='来源不存在或不可用，请重新选择';
  const scope=new Set(searchDocIds),pinned:Citation[]=[],background:string[]=[];
  let withNotes=false;
  let problem:string|undefined;
  for(const item of quotes){
    if(!item.text.trim()||item.text.length>2000||items.length>5){blocked='请重新选择引文';continue}
    if(item.problem){problem=item.text;continue}
    const note=notes.find(n=>n.id===item.noteId);
    if(item.origin==='note'&&(!note||!note.body.includes(item.text))){blocked='原文已更新';continue}
    if(note)withNotes=true;
    const generated=item.generated||item.origin==='answer'||(note&&[...generatedLines(note)].some(line=>
       line.length>1&&(line.includes(item.text)||item.text.includes(line))));
    if(generated)background.push(item.text);
    let anchor=item.anchor;
    if(note&&!generated&&!anchor){
      const d=all.find(d=>d.id===noteDocId(note.id));
      const start=d?.readerText.indexOf(item.text)??-1;
      if(d&&start>=0)anchor=createSourceAnchor(d,notebookId??'',start,start+item.text.length)??undefined;
    }
    const anchors=generated?(item.evidence??[]):anchor?[anchor]:[];
    if(!generated&&!anchors.length)blocked='原文已更新';
    for(const a of anchors){
      const d=all.find(d=>d.id===a.sourceId);
      if(!d||(notebookId&&a.notebookId!==notebookId)||!revisionMatchesKnown(d,a.revisionId)||
        a.start<0||a.end<=a.start||a.end>d.readerText.length){blocked='原文已更新';continue}
      const text=d.readerText.slice(a.start,a.end);
      if((a.quote&&text!==a.quote)||(!generated&&item.text!==text)){blocked='原文已更新';continue}
      scope.add(d.id);
      if(pinned.some(p=>p.docId===d.id&&p.sentStart===a.start&&p.text===text))continue;
      pinned.push({index:pinned.length+1,chunkId:'quote-'+a.start,docId:d.id,docTitle:d.title,heading:'选中的原句',
        text,anchor:a,sentStart:a.start,docType:d.type,revisionNo:d.revisionNo,locator:'选中的原句'});
    }
  }
  const n=searchDocIds.filter(noteIdOf).length;
  const label=sources.length?'只查 '+searchDocIds.length+' 份':!searchDocIds.length&&quotes.length?'只看这段':
    (searchDocIds.length-n)+' 份资料'+(n?' · '+n+' 篇笔记':'');
  return {searchDocIds,scopeDocIds:[...scope],pinned,background,problem,withNotes,label,blocked,frozen,docs:all,shadows,
    queryText:quotes.map(q=>q.text).join(' ').slice(0,200)};
}
export function questionScope(ws:WorkspaceState,docs:Doc[],notebookId:string,prior?:QaTurn,items?:QaContextItem[]){
  const scope=resolveQuestionScope({items:items??(prior?prior.context??[]:ws.qaContext),checkedDocIds:ws.checkedDocIds,
    checkedNoteIds:ws.checkedNoteIds,docs,notebookId,notes:ws.notes,tree:ws.sourceTree,
    frozenIds:prior?.searchDocIds??prior?.scope?.docIds});
  if(!scope.problem){
    const item=scope.frozen.find(q=>q.kind==='quote' && q.origin==='answer' && q.turnId);
    if(item?.kind==='quote')scope.problem=ws.qaTurns?.find(t=>t.id===item.turnId)?.problem?.text;
  }
  return scope;
}
export function mergePinned(hits:Citation[],pins:Citation[]){
  if(!pins.length)return hits;
  return [...pins,...hits.filter(h=>!pins.some(p=>p.docId===h.docId&&p.text===h.text))]
    .map((h,i)=>({...h,index:i+1}));
}
export const contextRequest=(item:QaContextItem)=>window.dispatchEvent(new CustomEvent('xunye:add-context',{detail:item}));

export function questionText(question:string,scope:ReturnType<typeof resolveQuestionScope>,previousQuestions:string[]){
  return { previousQuestions:scope.frozen.length?[]:previousQuestions,
    search:(question+' '+scope.queryText).trim() };
}
