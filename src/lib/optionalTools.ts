import {useSyncExternalStore} from 'react'
import type {TabKind} from './types'
export const tools={graph:'知识图谱',cards:'闪卡',lecture:'朗读串讲（文字）',video:'视频概览',
  infographic:'信息图',reports:'报告',discover:'发现与研究',handout:'逐页讲义',compare:'对照表',outline:'复习提纲',exercise:'交互练习'} as const
export type Tool=keyof typeof tools
const key='pagetrace:optional-tools'
function read(){
  try{
    const raw=JSON.parse(localStorage.getItem(key)??'[]')
    return new Set<Tool>(Object.keys(tools).filter(k=>Array.isArray(raw)&&raw.includes(k)) as Tool[])
  }catch{return new Set<Tool>()}
}
let enabled=read()
const listeners=new Set<()=>void>()
export const allowsTool=(kind:TabKind|string)=>!Object.hasOwn(tools,kind)||enabled.has(kind as Tool)
export function setTool(kind:Tool,on:boolean){
  enabled=new Set(enabled)
  if(on)enabled.add(kind);else enabled.delete(kind)
  try{localStorage.setItem(key,JSON.stringify([...enabled]))}catch{}
  listeners.forEach(cb=>cb())
}
function subscribe(fn:()=>void){listeners.add(fn);return ()=>{listeners.delete(fn)}}
export function useTools(){return useSyncExternalStore(subscribe,()=>enabled)}
