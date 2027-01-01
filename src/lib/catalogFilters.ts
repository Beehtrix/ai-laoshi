export type Profile={school:string;textbook:string;assessment:string;target_score:string;hours:number}
export type Filters=Partial<Record<keyof Profile,string>>
export const assessmentText:Record<string,string>={closed:'闭卷',open:'开卷',calculator_banned:'禁用计算器'}
export function matchesProfile(p:Profile|undefined,filters:Filters){
  const includes=(text?:string,value?:string)=>!value||!!text?.normalize('NFKC').toLowerCase().includes(value.normalize('NFKC').trim().toLowerCase())
  if(!includes(p?.school,filters.school)||!includes(p?.textbook,filters.textbook))return false
  if(filters.assessment&&p?.assessment!==filters.assessment)return false
  if(filters.hours&&(!p?.hours||p.hours>Number(filters.hours)))return false
  if(filters.target_score){
    const range=String(p?.target_score??'').normalize('NFKC').match(/\d+(?:\.\d+)?/g)?.map(Number)
    if(!range?.length||Number(filters.target_score)<Math.min(...range)||Number(filters.target_score)>Math.max(...range))return false
  }
  return true
}
