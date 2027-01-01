import type { Citation, Chunk, Doc, QuizAnswer, QuizAttempt, QuizQuestion, WorkspaceState } from './types.ts';
import { activeNode, lessonTurn, nodeChanged, type GuideNode } from './guide.ts';
import { createSourceAnchor, locatorForChunk, sourceRevisionOf } from './sourceAnchor.ts';
import { DEFAULT_QUIZ_CONFIG, generateQuiz, isQuizAnswerAnswered, isQuizAnswerCorrect } from './quiz.ts';
import { buildWrongAnswerIndex } from './wrongReview.ts';
import { attachWrongAnswerCards } from './cardReview.ts';
import { uid } from './provenance.ts';

export type CheckSpec={type:'cloze'|'single';stem:string;options?:string[];answer:string;acceptedAnswers?:string[];quote:string;hint?:string};
const norm=(s:string)=>s.normalize('NFKC').replace(/\s/g,'').toLowerCase();
const includes=(s:string,sub:string)=>norm(s).includes(norm(sub));
const fallbackHint='再看一眼标出的原句';
const sentenceKey=(s:string)=>norm(s).replace(/[。！？!?.；;]+$/,'');

// 小题和讲解都只允许引用这一次实际发出的节，题目不接触资料的其他段落。
export function lessonHits(node:GuideNode,docs:Doc[],chunks:Chunk[],book:string):Citation[] {
  if(nodeChanged(node,docs))return [];
  return node.spans.map(({docId,start,end},i)=>{
    const doc=docs.find(d=>d.id===docId)!;
    const chunk=chunks.find(c=>c.docId===docId && c.start<end && c.end>start);
    return {docId,docTitle:doc.title,docType:doc.type,index:i+1,text:doc.readerText.slice(start,end),
      revisionNo:sourceRevisionOf(doc).revisionNo,chunkId:chunk?.id??doc.id+':section:'+start,
      sentStart:start,heading:node.title,anchor:createSourceAnchor(doc,book,start,end)??undefined,
      locator:locatorForChunk(doc,{start,end})};
  });
}

export function checkSpec(spec:CheckSpec|undefined,hits:Pick<Citation,'text'>[]):CheckSpec|undefined {
  if(!spec || ![spec.stem,spec.answer,spec.quote].every(x=>typeof x==='string' && x.trim() && x.length<=2000))return;
  const alternatives=spec.acceptedAnswers;
  if(alternatives!==undefined&&(!Array.isArray(alternatives)||alternatives.length>64||
    spec.type!=='cloze'||!alternatives.every(v=>typeof v==='string'&&v.trim()&&v.length<=1000)))return;
  const {type}=spec, stem=spec.stem.trim(), answer=spec.answer.trim(), quote=spec.quote.trim();
  if(!hits.some(h=>h.text.includes(quote)) || !quote.includes(answer) || quote===answer || includes(stem,answer))return;
  let options:string[]|undefined;
  if(type==='cloze'){
    if(!/^[^_]*____[^_]*$/.test(stem) || spec.options?.length || Array.from(answer).length<2 ||
      Array.from(answer).length>20 || answer.includes('$'))return;
  } else if(type==='single'){
    if(!Array.isArray(spec.options)||spec.options.length<3||spec.options.length>4||
      !spec.options.every(s=>typeof s==='string' && s.trim() && s.length<=500))return;
    options=spec.options.map(s=>s.trim());
    if(new Set(options.map(norm)).size!==options.length || !options.includes(answer) ||
      options.some(o=>o!==answer && quote.includes(o)))return;
  } else return;
  const hint=typeof spec.hint==='string'?spec.hint.trim().slice(0,500):'';
  const letter=options?String.fromCharCode(65+options.indexOf(answer)):'';
  const exposed=[answer,...(alternatives??[])].some(a=>includes(hint,a)) || (letter && new RegExp('(?:答案|选项?|应为|就是)\\s*[：:]?\\s*'+letter+'(?![a-z])','i').test(hint));
  return {type,stem,answer,quote,...(alternatives?.length?{acceptedAnswers:[...new Set(alternatives)]}:{}),...(options?{options}:{}),
    ...(hint?{hint:exposed?fallbackHint:hint}:{})};
}

export function parseCheck(raw:string,hits:Citation[]):CheckSpec|undefined {
  // 不解析 JSON，不执行反斜杠转义，避免损坏 LaTeX。
  const parts=new Map<string,string>(),options:string[]=[];
  for(const line of raw.trim().split(/\r?\n/)){
    if(!line.trim())continue;
    const field=line.trim().match(/^(问|答|依据|提示)\s*[：:]\s*(.+)$/);
    if(field){
      if(parts.has(field[1]))return;
      parts.set(field[1],field[2].trim());
      continue;
    }
    const option=line.trim().match(/^([A-D])[.．、]\s*(.+)$/);
    if(!option || option[1]!==String.fromCharCode(65+options.length))return;
    options.push(option[2].trim());
  }
  const answer=parts.get('答')??'';
  if(options.length&&!/^[A-D]$/i.test(answer))return;
  return checkSpec({stem:parts.get('问')??'',quote:parts.get('依据')??'',hint:parts.get('提示'),
    ...(options.length?{type:'single',options,answer:options[answer.toUpperCase().charCodeAt(0)-65]}:
      {type:'cloze',answer})},hits);
}
export function independentCheck(first:CheckSpec|undefined,later:CheckSpec|undefined,title:string,hits:Pick<Citation,'text'>[]=[]) {
  if(!first || !later || includes(later.stem,title))return;
  const a=sentenceKey(first.quote), b=sentenceKey(later.quote);
  const shared=hits.some(hit=>hit.text.split(/[。！？!?；;\n]/u).some(sentence=>{
    const key=sentenceKey(sentence);
    return key.includes(a)&&key.includes(b);
  }));
  return shared||a.includes(b)||b.includes(a)?undefined:later;
}
export function parseLesson(raw:string,hits:Citation[],title:string) {
  const [body,now,later]=raw.split(/【(?:小题|隔天)】[：:* \t]*/);
  const text=body.replace(/\n[ \t]*\*\*[ \t]*$/,'');
  const check=now && raw.indexOf('【小题】')===body.length?parseCheck(now,hits):undefined;
  return {text:text.trim(),check,later:independentCheck(check,later?parseCheck(later,hits):undefined,title,hits)};
}
export function toQuestion(spec:CheckSpec,hits:Citation[],chunks:Chunk[]=[]):QuizQuestion {
  const hit=hits.find(h=>h.text.includes(spec.quote))!;
  const offset=hit.text.indexOf(spec.quote);
  const start=(hit.sentStart??0)+offset,end=start+spec.quote.length;
  const chunk=chunks.find(c=>c.docId===hit.docId&&c.start<=start&&c.end>=end);
  const citation={...hit,chunkId:chunk?.id??hit.chunkId,text:spec.quote,sentStart:start,
    ...(hit.anchor?{anchor:{...hit.anchor,start,end,quote:spec.quote}}:{})};
  return {id:uid('guide-q'),type:spec.type,stem:spec.stem,options:spec.options??[],
    answer:spec.options?.indexOf(spec.answer)??-1,answerText:spec.answer,...(spec.acceptedAnswers?{acceptedAnswers:spec.acceptedAnswers.slice()}:{}),explanation:spec.quote,
    sourceQuote:spec.quote,citation};
}
export function scoreTry(question:QuizQuestion,previous:QuizAnswer[],answer:QuizAnswer){
  const correct=isQuizAnswerCorrect(question,answer);
  const tries=[...previous,answer];
  const mark=tries.length>=2?'shaky' as const:correct?'passed' as const:undefined;
  return {tries,mark,correct};
}

export function localCheck(hits:Citation[],docs:Doc[],chunks:Chunk[]) {
  for(const hit of hits){
    const doc=docs.find(d=>d.id===hit.docId);
    if(!doc)continue;
    // 只向已有出题器提供这一段，不带入整本正文或上一节的错题。
    const localDoc:Doc={...doc,readerText:hit.text,rawText:undefined,cards:undefined,blocks:[],charCount:hit.text.length};
    const from=hit.sentStart??0;
    const terms=chunks.filter(c=>c.docId===hit.docId && c.start<from+hit.text.length && c.end>from)
      .flatMap(c=>c.terms??[]).filter(term=>hit.text.includes(term));
    const chunk:Chunk={id:hit.chunkId,docId:hit.docId,text:hit.text,heading:hit.heading,start:0,end:hit.text.length,
      order:0,terms:[...new Set(terms)]};
    const generated=generateQuiz({docs:[localDoc],chunks:[chunk],checkedDocIds:[doc.id],
      config:{...DEFAULT_QUIZ_CONFIG,types:['cloze','single']}});
    for(const candidate of generated.questions){
      const quote=candidate.sourceQuote??candidate.citation.text;
      if(!quote || !hit.text.includes(quote))continue;
      const answer=candidate.options[candidate.answer]??candidate.answerText;
      if(!answer)continue;
      const fill=checkSpec({type:'cloze',quote,answer,stem:candidate.stem},[hit]);
      if(fill)return {...toQuestion(fill,[hit],chunks),id:uid('local-guide')};
      const spec=checkSpec({type:'single',quote,answer,stem:candidate.stem,options:candidate.options},[hit]);
      if(spec)return {...toQuestion(spec,[hit],chunks),id:uid('local-guide')};
    }
  }
}
export function applyTry(ws:WorkspaceState,answer:QuizAnswer,book:string,docs:Doc[],chunks:Chunk[],now=Date.now()):WorkspaceState {
  const node=activeNode(ws);
  if(!node||!ws.guide||node.doneAt||nodeChanged(node,docs))return ws;
  const turn=lessonTurn(ws,node);
  if(!turn?.check || turn.check.tries.length>=2)return ws;
  const {question,tries:prev}=turn.check;
  if(!isQuizAnswerAnswered(question,answer))return ws;
  const {tries,correct,mark}=scoreTry(question,prev,answer);
  let {cards,quizAttempts}=ws;
  if(!correct && tries.length===2){
    const attempt:QuizAttempt={id:uid('guide-wrong'),createdAt:now,questions:[question],answers:[answer],submitted:true,
      provenance:question.id.startsWith('local-guide-')?'local_compose':'live_ai'};
    quizAttempts=[...quizAttempts,attempt];
    const wrong=buildWrongAnswerIndex({docs,chunks,notebookId:book,attempts:[attempt]}).records
      .filter(r=>r.valid!==false && r.sameRevision!==false);
    cards=attachWrongAnswerCards(cards,wrong,now).cards;
  }
  return {...ws,cards,quizAttempts,
    guide:{...ws.guide,nodes:ws.guide.nodes.map(n=>n===node&&mark?{...n,mark,doneAt:now}:n)},
    qaTurns:ws.qaTurns.map(t=>t===turn?{...t,check:{...turn.check!,tries},
      ...(!correct?{masteredCount:0,masteredAt:undefined,mistakeAt:now,mistakeReason:undefined}:{})}:t)};
}
