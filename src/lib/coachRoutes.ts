import type {Course} from './coach.ts';
import type {Study} from './guide.ts';

export function courseFor(pack?:Study['pack']):Course|undefined{
  const pt=pack?.ptpack;
  if(!pt)return;
  const pre=Object.fromEntries(Object.entries(pt.coach).map(([id,c])=>[id,c.prereq]));
  const first:string[]=[];
  function include(id:string){
    if(first.includes(id))return;
    for(const parent of pre[id]??[])include(parent);
    first.push(id);
  }
  for(const s of pt.lecture.sections)if(pt.coach[s.id].must_know)include(s.id);
  return {first,pre,includeAll:first.length===0};
}
export function courseForPlan(pack:Study['pack'],nodes?:readonly {id:string}[]){return courseFor(pack)}
