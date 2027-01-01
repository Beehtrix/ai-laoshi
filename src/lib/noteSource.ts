import type { Note, Doc, Citation, Chunk, NoteSourceRef } from './types.ts';
import {assembleDoc} from './markdownPipeline.ts';
import {formatNoteEntryBlock} from './noteProvenance.ts';
import {Bm25Index} from '../worker/indexer.ts';

export const noteDocId=(id:string)=>'note-src-'+id;
export function noteIdOf(id:string){return id.startsWith('note-src-')?id.slice(9):''}
const cache = new WeakMap<Note,{doc:Doc;chunks:Chunk[]}>();
export function generatedLines(note:Note){
  const excluded = new Set<string>();
  for(const e of note.entries??[])if(e.kind==='generated'||e.kind==='hypothesis'){
    for(const text of [e.text,formatNoteEntryBlock(e,'按原数据算出')])for(const line of text.split(/\r?\n/))excluded.add(line.trim());
  }
  return excluded;
}
export function noteLines(note:Note){
  const excluded=generatedLines(note);
  return note.body.split(/\r?\n/).filter(line=>line.trim()&&!excluded.has(line.trim()));
}
export function noteSource(note:Note){
  const cached=cache.get(note);
  if(cached)return cached;
  const lines=noteLines(note);
  if(!lines.length)return;
  const title=note.title.trim()||'未命名笔记', id=noteDocId(note.id);
  const {chunks,...base}=assembleDoc(id,title,[{heading:'',paragraphs:lines,terms:[]}]);
  const doc: Doc={...base,id,title,type:'txt',source:'note',size:base.readerText.length,addedAt:note.createdAt,
    chunkCount:chunks.length,charCount:base.readerText.length};
  const result={doc,chunks};
  cache.set(note,result);
  return result;
}
export function noteInputs(notes:Note[],ids:string[]){
  return notes.filter(n=>ids.includes(n.id)).flatMap(n=>noteSource(n)??[]);
}
export function searchWithNotes(chunks:Chunk[],query:string,ids:string[],k:number){
  const index=new Bm25Index();
  const grouped = new Map<string,Chunk[]>(ids.map(id=>[id,[]]));
  for(const c of chunks)grouped.get(c.docId)?.push(c);
  for (const [key,parts] of grouped)index.addDoc(key,parts);
  return index.searchDetailed(query,ids,k);
}
export function preferOriginal(hits:Citation[]){
  const text=hits.filter(h=>!noteIdOf(h.docId)).map(h=>h.text.trim());
  return hits.filter(h=>!noteIdOf(h.docId)||!text.some(t=>t.includes(h.text.trim())))
    .map((h,i)=>({...h,index:i+1}));
}
export function noteEvidenceLabel(hits:Citation[]){
  const n=hits.filter(h=>noteIdOf(h.docId)).length;
  return !n?'依据 '+hits.length+' 处原文':n===hits.length?'只依据你的笔记':(hits.length-n)+' 处原文 · '+n+' 处笔记';
}
export function separateNoteRefs(refs:NoteSourceRef[]){
  return {refs:refs.filter(r=>!noteIdOf(r.sourceId)),labels:[...new Set(refs.filter(r=>noteIdOf(r.sourceId)).map(r=>'用户笔记《'+r.docTitle+'》'))]};
}
export const NOTE_JUMP='xunye:note-jump';
export function showNote(id:string,quote?:string){
  window.dispatchEvent(new CustomEvent(NOTE_JUMP,{detail:{id,quote}}));
}
