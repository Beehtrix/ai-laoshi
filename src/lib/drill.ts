import {gradeNumber,numberValue} from './numeric.ts';
export {gradeNumber} from './numeric.ts';
import type {Citation,Doc,WorkspaceState} from './types.ts';
import {boardSections,hasBoard,normalizeBoard} from './board.ts';
import {answerReferences,buildGroundedAnswer} from './groundedAnswer.ts';

export interface Drill {
  example:string;
  own?:true;
  stem:string;
  solution:string;
  answer?:string;
}
export interface DrillProgress {
  drill:Drill;
  tries:string[];
  open?:true;
  hint?:true;
  first?:true;
  shown?:true;
  result?:'passed'|'shaky';
  input?:string;
}

function answerMatches(line:string,answer:string){
  const key=numberValue(answer);
  if(!key)return false;
  const plain=line.replace(/^答案：/,'').replace(/\$/g,'').replace(/\\%/g,'%')
    .replace(/\\(?:d?frac)\{(-?\d+)\}\{(\d+)\}/g,'$1/$2');
  const values=plain.match(/[+−-]?(?:\d+\s*\/\s*\d+|(?:\d*\.)?\d+\s*[%％]?)/gu);
  const last=numberValue(values?.at(-1));
  return !!last && last.n*key.d===key.n*last.d;
}

const field=(s:unknown,size:number):s is string=>typeof s==='string'&&s.length<=size&&!!s.trim()&&!/data:image\/|;base64,/i.test(s);

export function normalizeExample(raw:string) {
  return normalizeBoard(raw.trim().replace(/^(?:\*\*)?【(?:自编)?例题】[：:*\s]*/u,'例题：'));
}
export function firstStep(solution:string){
  const text=normalizeBoard(solution);
  return boardSections(text).find(s=>s.step===1)?.text.trim()??'';
}
function complete(text:string) {
  if(!hasBoard(text) || !/^答案：\s*\S/.test(text.split('\n').at(-1)??''))return false;
  const steps=boardSections(text).filter(s=>s.step!==undefined);
  return steps.length>=2 && steps.length<=7 && steps.every((s,i)=>s.step===i+1&&/^### 第 \d+ 步：\s*\S/.test(s.text));
}

export function readDrill(input:unknown):Drill|undefined {
  if(!input||typeof input!=='object'||Array.isArray(input))return;
  const data=input as Record<string,unknown>;
  if(Object.keys(data).some(k=>!['example','own','stem','solution','answer'].includes(k)))return;
  if(!field(data.example,16000)||!field(data.solution,16000)||!field(data.stem,4000)||
    (data.own!==undefined&&typeof data.own!=='boolean'))return;
  const example=normalizeExample(data.example), solution=normalizeBoard(data.solution.trim());
  if(!complete(example)||!complete(solution))return;
  const answer=data.answer;
  if(answer!==undefined && (!field(answer,90)||!answerMatches(solution.split('\n').at(-1)!,answer)))return;
  return {example,stem:data.stem.trim(),solution,...(data.own?{own:true}:{}),...(typeof answer==='string'?{answer:answer.trim()}:{})};
}

export function validBoard(raw:string,hits:Citation[],docs:Doc[]){
  const text=normalizeBoard(raw);
  if(!hasBoard(text))return false;
  for(const ref of answerReferences(text)){
    const hit=hits.find(h=>h.index===ref.index);
    if(!hit || !ref.closed || (ref.quote!==undefined && (!ref.quote.trim()||!hit.text.includes(ref.quote))))return false;
  }
  const {verification}=buildGroundedAnswer({question:'讲解',answer:text,hits,docs,board:'lesson'});
  return !verification.items.some(i=>i.status==='withdrawn'||(i.statusLabel==='原句待对照'&&/\[\d+\s*\|/.test(text)));
}
export function validateDrill(value:unknown,hits:Citation[],docs:Doc[]){
  const d=readDrill(value);
  return d && validBoard(d.example,hits,docs) && validBoard(d.solution,hits,docs)?d:undefined;
}

// 云端、备份与旧学习本都走同一个白名单。AI 现编的同型题不能从本地存档获得自动判分权限。
export function restoreDrill(raw:unknown,fromPack:boolean):DrillProgress|undefined{
  if(!raw||typeof raw!=='object')return;
  const value=raw as Partial<DrillProgress>,drill=readDrill(value.drill);
  if(!drill||!Array.isArray(value.tries))return;
  if(!fromPack)delete drill.answer;
  const next:DrillProgress={drill,tries:value.tries.filter(s=>field(s,120)).slice(0,3)};
  if(value.open===true)next.open=true;
  if(value.hint===true)next.hint=true;
  if(value.first===true)next.first=true;
  if(value.shown===true)next.shown=true;
  if(next.shown && (value.result==='passed'||value.result==='shaky'))next.result=value.result;
  if(typeof value.input==='string' && value.input.length<=120)next.input=value.input;
  return next;
}

export function submitDrill(state:DrillProgress,raw:string,ladder=false):DrillProgress{
  if(state.shown)return state;
  const input=raw.trim(),correct=gradeNumber(input,state.drill.answer);
  if(correct===null)return {...state,open:true,shown:true};
  const tries=[...state.tries,input].slice(-(ladder?3:2));
  if(correct)return {...state,tries,open:true,shown:true,result:'passed'};
  if(ladder){
    if(!state.hint && !state.first)return {...state,tries,open:true,hint:true,input:''};
    if(!state.first)return {...state,tries,open:true,hint:true,first:true,input:''};
    if(tries.length>=2)return {...state,tries,open:true,shown:true,result:'shaky'};
    return {...state,tries,open:true,first:true,input:''};
  }
  if(tries.length>=2)return {...state,tries,open:true,shown:true,result:'shaky'};
  return {...state,tries,open:true,first:true,input:''};
}

export function updatePractice(ws:WorkspaceState,id:string,update:(p:DrillProgress)=>DrillProgress,now=Date.now()):WorkspaceState{
  const turn=ws.qaTurns.find(t=>t.id===id),guide=ws.guide;
  if(!turn?.drill||!guide||turn.guide?.guideId!==guide.id||turn.guide.nodeId!==guide.at)return ws;
  const next=update(turn.drill);
  const node=guide.nodes.find(n=>n.id===guide.at);
  const base=node?.lesson?.drill;
  const result=(!base || base.stem===next.drill.stem)?next.result:undefined;
  return {...ws,qaTurns:ws.qaTurns.map(t=>t===turn?{...turn,drill:next}:t),
    ...(result && !turn.drill.result?{guide:{...guide,nodes:guide.nodes.map(n=>n.id===guide.at?{...n,mark:result,doneAt:now}:n)}}:{})};
}
