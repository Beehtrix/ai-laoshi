import {gradeNumber} from './numeric.ts';

export function normalizeCloze(raw:string){
  return raw.normalize('NFKC').replace(/\s+/gu,'').replace(/[。；;、，,.!?！？]+$/u,'').toLowerCase();
}
export function matchesCloze(raw:string,accepted:readonly string[]){
  const value=normalizeCloze(raw);
  if(!value)return false;
  return accepted.some(answer=>{
    if(typeof answer!=='string')return false;
    const expected=normalizeCloze(answer);
    return !!expected&&(expected===value||gradeNumber(value,expected)===true);
  });
}
