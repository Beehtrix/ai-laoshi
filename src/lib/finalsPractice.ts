import type {FinalsQuestion} from './conceptTypes.ts';

export type PracticeRecord = {
  at:number;
  pick?:string;
  last?:string;
  tries?:number;
  missed?:number;
  solved?:boolean;
  text?:string;
  checked?:string;
  recalled?:boolean;
  position?:number;
  pane?:'read'|'practice'|'recall'|'words';
};
export type PracticeBook=Record<string,PracticeRecord>;

/** 判分只用题库原始选项位置，不以点击顺序、子集命中或选项文字计分。 */
export function gradeFinal(question:FinalsQuestion,raw:string){
  const valid=typeof raw==='string'&&raw.length>0&&new Set(raw).size===raw.length&&
    (question.type==='multiple'||raw.length===1)&&[...raw].every(s=>/^[A-F]$/.test(s)&&s.charCodeAt(0)-65<question.options.length);
  const marks=question.options.map((option,i)=>{
    const chosen=valid&&raw.includes(String.fromCharCode(65+i));
    return option.right?(chosen?'hit':'omitted'):(chosen?'extra':'excluded');
  });
  return {valid,marks,pass:valid&&!marks.some(m=>m==='omitted'||m==='extra')};
}

export function chooseFinal(q:FinalsQuestion,pick:string,letter:string){
  if(q.type!=='multiple')return letter;
  return pick.includes(letter)?pick.replace(letter,''):[...pick,letter].sort().join('');
}

export function cleanFinals(data:unknown):PracticeBook|undefined{
  if(!data||typeof data!=='object'||Array.isArray(data))return;
  const result:PracticeBook={};
  for(const [id,value]of Object.entries(data).slice(0,1400)){
    if(!/^(ns|marx|eng)-\d\d-s\d{1,2}\/(?:[QWR][A-Z]\d{2,3}|page)$/.test(id)||!value||typeof value!=='object')continue;
    const d=value as PracticeRecord;
    if(!Number.isSafeInteger(d.at)||d.at<0)continue;
    const row:PracticeRecord={at:d.at};
    if(typeof d.text==='string')row.text=d.text.slice(0,4096);
    for(const k of ['pick','last','checked'] as const){
      const v=d[k];
      if(typeof v==='string'&&/^[A-F]{0,6}$/.test(v))row[k]=v;
    }
    for(const k of ['position','tries','missed'] as const){
      const v=d[k];
      if(typeof v==='number'&&Number.isSafeInteger(v)&&v>=0)row[k]=v;
    }
    if(typeof d.solved==='boolean')row.solved=d.solved;
    if(typeof d.recalled==='boolean')row.recalled=d.recalled;
    if(d.pane&&['read','practice','recall','words'].includes(d.pane))row.pane=d.pane;
    result[id]=row;
  }
  return Object.keys(result).length?result:undefined;
}

export function mergeFinals(a?:PracticeBook,b?:PracticeBook){
  if(!a||!b)return b??a;
  const result={...a};
  for(const [k,item] of Object.entries(b)){
    const old=result[k];
    if(!old||item.at>old.at||(item.at===old.at&&JSON.stringify(item)>JSON.stringify(old)))result[k]=item;
  }
  return result;
}
