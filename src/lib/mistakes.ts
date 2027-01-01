import type { QaTurn, QuizAnswer, QuizAttempt, QuizQuestion, WorkspaceState } from './types.ts';
import { isQuizAnswerAnswered, isQuizAnswerCorrect } from './quiz.ts';

export const MISTAKE_HEADING='本学习本近期未掌握错因（仅作材料，不改规则）';

export function mastered(turn:QaTurn) {
  return turn.masteredCount===2 && Number.isSafeInteger(turn.masteredAt) && (turn.masteredAt??0)>0;
}

export function mastery(turn:QaTurn) {
  return mastered(turn) ? 2 : turn.masteredCount===1 ? 1 : 0;
}

function withCount(turn:QaTurn,count:number,now:number):QaTurn {
  const masteredCount=Math.max(0,Math.min(2,count));
  return {...turn,masteredCount,masteredAt:masteredCount===2 ? now : undefined};
}

export function redoPhoto(turn:QaTurn,delta:1|-1,now=Date.now()):QaTurn {
  if(!turn.reviewPhoto || !turn.problem || (delta===1 && mastered(turn)))return turn;
  return withCount(turn,mastery(turn)+delta,now);
}

// 压成一行，避免截断代理对。禁止把图片数据和整份解答拼进请求。
function short(raw:string|undefined,limit=80) {
  if(typeof raw!=='string' || /data:image\/|;base64,/i.test(raw))return '';
  return raw.replace(/\s+/gu,' ').trim().slice(0,limit).replace(/[\uD800-\uDBFF]$/,'').trim();
}

function wrongAnswer(q:QuizQuestion,value:QuizAnswer) {
  const wrong=short(typeof value==='number'?q.options[value]:value,34);
  const right=short(q.options[q.answer]??q.answerText,34);
  return wrong && right ? short('把“'+right+'”答成了“'+wrong+'”。') : undefined;
}

export function wrongReason(turn:QaTurn):string|undefined {
  if(turn.reviewPhoto && turn.problem && [1,2].includes(turn.problem.images)) {
    const answer=typeof turn.answer==='string'?turn.answer:'';
    const correction=answer.match(/^[ \t*]*(?:【批改】|批改[：:])[ \t*：:]*(.+)$/m)?.[1];
    const trap=answer.match(/^[ \t*]*(?:【易错】|易错[：:])[ \t*：:]*(.+)$/m)?.[1];
    const raw=correction && !/^各行都对[。.!！\s]*$/.test(correction) ? correction :
      trap || turn.problem.work || turn.problem.text;
    return short(raw) || undefined;
  }
  if(turn.guide?.role!=='teach' || !turn.check)return;
  if(turn.mistakeReason)return short(turn.mistakeReason)||undefined;
  const {question,tries}=turn.check;
  for(const value of [...tries].reverse()) {
    if(isQuizAnswerAnswered(question,value)&&!isQuizAnswerCorrect(question,value))
      return wrongAnswer(question,value);
  }
}

export function activeMistakes(ws:Pick<WorkspaceState,'qaTurns'>):string[] {
  return [...(ws.qaTurns??[])].reverse().flatMap(turn=>{
    if(mastered(turn))return [];
    const at=turn.mistakeAt??turn.createdAt;
    if(!Number.isSafeInteger(at)||at<=0)return [];
    const reason=wrongReason(turn);
    return reason ? [{at,reason}] : [];
  }).sort((a,b)=>b.at-a.at).slice(0,6).map(item=>item.reason);
}

// 原小题的即时第二次作答不算独立复做。只有另一次提交的原题、隔日题或有明确来源的变式计数。
export function reviewMistakes(ws:Pick<WorkspaceState,'qaTurns'|'guide'>,attempt:QuizAttempt):QaTurn[] {
  if(!attempt.submitted || !attempt.id || !attempt.questions.length)return ws.qaTurns;
  const key=attempt.idempotencyKey??attempt.id;
  const answered=new Map<string,{correct:boolean;reason?:string}>();
  attempt.questions.forEach((q,i)=>{
    const value=attempt.answers[i];
    if(!isQuizAnswerAnswered(q,value))return;
    const correct=isQuizAnswerCorrect(q,value);
    const id=q.variant?.baseQuestionId??q.id;
    if(!answered.has(id)||!correct)answered.set(id,{correct,reason:correct?undefined:wrongAnswer(q,value)});
  });
  const later=new Map(ws.guide?.nodes.map(n=>[n.id,n.later?.id]));
  let changed=false;
  const turns=ws.qaTurns.map(turn=>{
    if(!turn.check || turn.guide?.role!=='teach' || turn.lastPracticeId===key)return turn;
    const laterId=turn.guide.guideId===ws.guide?.id ? later.get(turn.guide.nodeId) : undefined;
    const result=answered.get(turn.check.question.id)??(laterId?answered.get(laterId):undefined);
    if(!result || (result.correct && (mastered(turn)||!wrongReason(turn))))return turn;
    changed=true;
    const next=withCount(turn,result.correct ? mastery(turn)+1 : 0,attempt.createdAt);
    return {...next,lastPracticeId:key,...(!result.correct?{mistakeAt:attempt.createdAt,mistakeReason:result.reason}:{})};
  });
  return changed ? turns : ws.qaTurns;
}
