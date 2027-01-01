import {SERIES,trialSlug} from './courseIds.ts';
const {prob:PROB,ds:DS}=SERIES;

export interface FirstLook<V> {
  packId: string;
  nodeId: string;
  ask: string;
  options: [string, string];
  say: string;
  slider: {min:number; max:number; step:number; start:number; label:(v:number)=>string};
  view: (v:number)=>V;
}

// SVG 坐标。纵向同时放大同一倍数，保留两块面积的相对关系。
export function bayesView(v: number) {
  if(!Number.isInteger(v)||v<5||v>60||v%5)throw new RangeError('产量档位越界');
  const bWidth=320*v/100, aWidth=320-bWidth, aHeight=9, bHeight=aHeight*6;
  const orange=bWidth*bHeight, blue=aWidth*aHeight;
  return {kind:'bayes' as const,aWidth,bWidth,aHeight,bHeight,bBar:320*orange/(orange+blue)};
}

// 这是独立例子。散列值域固定，当前键集不会绕回表头；表长变化时仍重新插入、逐槽探测。
export function hashView(size: number) {
  if(!Number.isInteger(size)||size<8||size>12)throw new RangeError('表长越界');
  const occupied:boolean[]=Array(size).fill(false), mod=7;
  for(const k of [7,1,8,5,4]) {
    let i=k%mod;
    while(occupied[i])i=(i+1)%size;
    occupied[i]=true;
  }
  const steps=Array.from({length:mod},(_,i)=>{
    let count=1;
    while(occupied[i]) { count++; i=(i+1)%size; }
    return count;
  });
  return {kind:'hash' as const,occupied,steps};
}
export type Geometry = ReturnType<typeof bayesView> | ReturnType<typeof hashView>;
export function firstLookFor(packId:string|undefined,nodeId:string,redo=false):FirstLook<Geometry>|undefined {return undefined}
