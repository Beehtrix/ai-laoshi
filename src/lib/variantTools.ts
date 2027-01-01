import {gradeNumber,type Drill,type DrillProgress} from './drill.ts';
import type {Trap} from './traps.ts';
import type {Level} from './learn.ts';
import {stemFingerprint} from './contentHash.ts';

export type {Trap};
export type Item={id:string;level:Exclude<Level,0>;stem:string;solution:string;answer?:string;hint:string;traps:Trap[];uses?:string[]};
export const LABELS=['原题','换个数','倒着问','合起来考'] as const;

export function itemOf(items:Item[],drill:Drill){
  return items.find(item=>stemFingerprint(item.stem)===stemFingerprint(drill.stem)&&item.answer===drill.answer);
}
export const toDrill=(item:Item,base:Drill):Drill=>({...base,stem:item.stem,answer:item.answer,solution:item.solution});
export const matches=(a:string,b:string)=>gradeNumber(a,b)===true&&gradeNumber(b,a)===true;
export function trapHit(input:string,traps:Trap[],answer?:string){
  if(gradeNumber(input,answer)!==false)return;
  const exact=traps.find(t=>matches(input,t.value));
  if(exact)return exact;
  const rounded=traps.filter(t=>gradeNumber(input,t.value)===true);
  return rounded.length===1?rounded[0]:undefined;
}

// 第一错只记录，不替学生打开步骤。第二、三阶不提供填空架。
export function supportAfterMiss(state:DrillProgress,input:string,ladder:boolean):DrillProgress{
  if(state.shown||gradeNumber(input,state.drill.answer)!==false)return state;
  const tries=[...state.tries,input.trim()].slice(-3);
  const done=tries.length>=(ladder&&!state.first?3:2);
  return {...state,open:true,input:'',tries,...(done?{shown:true,result:'shaky' as const}:{})};
}
