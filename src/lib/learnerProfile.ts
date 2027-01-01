import { accountKey } from './account.ts';
import { byTime, KIND_NAME, trapView, type LearnEvent, type TrapKind } from './learn.ts';

type Common = Exclude<TrapKind,'rule'>;
export const profileKey=accountKey('xunye:global-olm:v1');
export interface GlobalLearnerProfile {
  v:1;
  kinds:Partial<Record<Common,NonNullable<ReturnType<typeof trapView>>>>;
}
export function profileFrom(logs:LearnEvent[][]):GlobalLearnerProfile {
  // 恢复成副本、在书房合并、双标签重放时，同一条事实不能重复计入。
  const unique=new Map(logs.flatMap(log=>log.map(e=>[e.id,e] as const)));
  const log=[...unique.values()].sort(byTime);
  const kinds:GlobalLearnerProfile['kinds']={};
  for(const key of Object.keys(KIND_NAME) as TrapKind[]){
    if(key==='rule')continue;
    const view=trapView(log,key,()=>false);
    if(view)kinds[key]=view;
  }
  return {v:1,kinds};
}
export function writeProfile(profile:GlobalLearnerProfile){
  try{
    const raw=JSON.stringify(profile);
    if(localStorage.getItem(profileKey)===raw)return;
    if(Object.keys(profile.kinds).length)localStorage.setItem(profileKey,raw);
    else localStorage.removeItem(profileKey);
    window.dispatchEvent(new Event(profileKey));
  }catch{/* 浏览器阻止存储时，单本日志仍然有效。 */}
}
export function readProfile():GlobalLearnerProfile {
  try{
    const raw=JSON.parse(localStorage.getItem(profileKey)??'null');
    if(raw?.v===1&&raw.kinds&&typeof raw.kinds==='object')return raw;
  }catch{/* 不可信的本机缓存不会阻断练习。 */}
  return {v:1,kinds:{}};
}
