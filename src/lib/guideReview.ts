import type { Doc, QuizAttempt, QuizQuestion, WorkspaceState } from './types.ts';
import { type Guide, lessonTurn, nodeChanged } from './guide.ts';
import { isQuizAnswerCorrect } from './quiz.ts';

export function dueQuestions(guide:Guide|null|undefined,docs:Doc[],now=Date.now()) {
  const today=new Date(now);
  today.setHours(0,0,0,0);
  const list=(guide?.nodes??[]).flatMap(node=>node.doneAt && node.doneAt<today.getTime() &&
    node.later && !node.laterDoneAt && !nodeChanged(node,docs) ? [node.later]:[]);
  if(list.length<3)return [];
  // 同一天的入口和开始按钮使用同一顺序。到期以本地日历为准，不按 24 小时计。
  const order=list.slice(0,10);
  let seed=today.getTime()/1000;
  for(let i=list.length-1;i>0;i--){
    seed=(Math.imul(1664525,seed)+1013904223)>>>0;
    const j=seed%(i+1);
    [list[i],list[j]]=[list[j],list[i]];
  }
  if(order.every((q,i)=>q.id===list[i]?.id))list.push(list.shift()!);
  return list.slice(0,10);
}
export function recordGuideReview(guide:Guide,attempt:QuizAttempt):Guide {
  const answered=new Map(attempt.questions.map((q,i)=>[q.id,isQuizAnswerCorrect(q,attempt.answers[i])]));
  return {...guide,nodes:guide.nodes.map(node=>{
    if(!node.later || node.laterDoneAt || !answered.has(node.later.id))return node;
    return {...node,laterDoneAt:attempt.createdAt,...(!answered.get(node.later.id)?{mark:'shaky' as const}:{})};
  })};
}
export function finishQuestions(ws:WorkspaceState,docs:Doc[]):QuizQuestion[] {
  const valid=ws.guide?.nodes.filter(n=>!nodeChanged(n,docs))??[];
  const shaky=valid.filter(n=>n.mark==='shaky');
  return (shaky.length?shaky:valid).flatMap(n=>{
    const q=lessonTurn(ws,n)?.check?.question;
    return q?[q]:[];
  }).slice(0,10);
}
