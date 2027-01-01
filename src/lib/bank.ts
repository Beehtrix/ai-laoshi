import type {Drill} from './drill.ts';
import type {LessonCard} from './lessonCards.ts';
import type {Item,Trap} from './variantTools.ts';
import type {ExerciseMenu,Exercise} from './exerciseV27.ts';
import type {ConceptLesson} from './conceptTypes.ts';
import {drillFor,solution,type PTPack,type Problem} from './ptpack.ts';
import {numberValue} from './numeric.ts';

// Extension point for separately cleared v1 tables. No historical course is bundled.
type Legacy={stem:string;answer?:string;variants:Item[];traps:Trap[]}
export const legacyTables=new Map<string,Legacy>()
function fallback(pack:string|undefined,node:string,drill:Drill){
  const row=legacyTables.get(JSON.stringify([pack,node]))
  return row&&row.stem===drill.stem&&row.answer===drill.answer?row:undefined
}
function match(pt:PTPack|undefined,pack:string|undefined,node:string,d:Drill){
  if(!pt||pt.meta.id!==pack)return
  return pt.items.find(q=>q.section===node&&q.stem===d.stem&&drillFor(pt,q).answer===d.answer)
}
function feedback(q:Problem,pt:PTPack):Trap[]{
  return q.traps.map(t=>{
    return {value:t.value,kind:'rule',why:[t.why]}
  })
}
export const bankLoaded=()=>true
export async function prepareCourse(_pack:string){}
export async function clearUnlocked(){}
export async function loadBank(_access?:boolean){return true}
export function cardFor(pack:string|undefined,node:string,stem?:string,pt?:PTPack):LessonCard|undefined{
  const q=pt?.items.find(x=>x.section===node&&x.stem===stem)
  if(!pt||pt.meta.id!==pack||!q)return
  const c=pt.coach[node]
  return {say:c.say,core:{rule:c.misconceptions[0].mastered_when},src:q.source_quote,
    steps:[q.hint],hint:{known:[{quote:q.source_quote,as:'讲义依据'}],frame:q.hint,nudge:'先写出条件，再列式。'}}
}
export function verifiedLevel(pack:string|undefined,node:string,d:Drill,pt?:PTPack){return match(pt,pack,node,d)?.level}
export function itemsFor(pack:string|undefined,node:string,d:Drill,pt?:PTPack):Item[]{
  if(pt&&match(pt,pack,node,d)){
    const rows=pt.items.filter(q=>q.section===node&&q.level>0).sort((a,b)=>a.level-b.level)
    if(rows.length)return rows.map(q=>({id:q.id,level:q.level as 1|2|3,stem:q.stem,solution:solution(q),answer:drillFor(pt,q).answer,
      hint:q.hint,traps:feedback(q,pt)}))
  }
  return fallback(pack,node,d)?.variants??[]
}
export function trapsFor(pack:string|undefined,node:string,d:Drill,pt?:PTPack):Trap[]{
  const row=match(pt,pack,node,d)
  if(pt&&row?.traps.length)return feedback(row,pt)
  return fallback(pack,node,d)?.traps??[]
}
export const loadConceptLesson=async(_id:string|undefined,_node:string,_input:{text:string}):Promise<ConceptLesson|undefined>=>undefined
export function hasExerciseCatalog(pack:string|undefined,node:string,d:Drill,pt?:PTPack){
  return !!match(pt,pack,node,d)
}
export async function resolveExercise(pack:string|undefined,node:string,base:Drill,current:Drill,pt?:PTPack):Promise<ExerciseMenu|undefined>{
  const q=match(pt,pack,node,current)
  if(!q||!pt||q.kind==='open'||!match(pt,pack,node,base))return
  const labels=Array.isArray(q.params.labels)?q.params.labels:[]
  const option=q.options?.indexOf(q.answers[0])??-1
  const keys=q.kind==='single'&&option>=0?[String.fromCharCode(65+option)]:q.kind==='cloze'?q.answers.slice(0,1):q.answers
  const spec:Exercise['spec']={kind:'vector',slots:keys.map((a,i)=>({
    ...(q.kind==='cloze'?{cloze:true,format:'text' as const,aliases:q.answers.slice(1)}:{}),
    key:a,label:q.kind==='single'?'选项字母':q.kind==='cloze'?'填写答案':typeof labels[i]==='string'?labels[i]:'第 '+(i+1)+' 空',
    ...(q.kind==='single'?{aliases:[a.toLowerCase(),q.answers[0]]}:{}),
    ...(!numberValue(a)?{format:'text' as const}:{}),
    traps:q.traps.filter(t=>t.slot===undefined?true:t.slot===i+1).map(t=>({kind:'rule',value:t.value,why:t.why})),
  }))}
  const item:Exercise={key:q.level===0?'base':'variant',id:q.id,drill:current,hint:q.hint,spec}
  return {current:item,options:[item]}
}
