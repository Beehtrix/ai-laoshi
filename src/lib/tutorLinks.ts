import { GUIDE_NODE_LIMIT } from './guideLimits.ts';
import {SERIES,type PackSlug} from './courseIds.ts';
import {verifiedLevel} from '#study-bank';
import {dayKey} from './coach.ts';
import type {CourseInput} from './coursePack.ts';
import {type Guide,lessonTurn,nodeChanged} from './guide.ts';
import {lessonHits} from './guideCheck.ts';
import {uid} from './provenance.ts';
import type {Notebook,QaTurn,WorkspaceState} from './types.ts';

export type TutorLink={pack:PackSlug;mode:'challenge';step:string}|{pack:PackSlug;mode:'scope';off:string[]};
const invalid=()=>new Error('课程链接的范围或题目无效，请重新选课。');
const validSection=(s:string,pack:PackSlug)=>pack==='prob'
  ? /^prob-(?:0[1-7]-s[1-9]\d?|06-s3-(?:mle|min)|06-s5-freq)$/.test(s)
  : /^ds-(?:0[1-6]-s[1-9]\d?|02-s2-kmp|05-s6-aoe|06-s4-qsort|06-s5-heap|06-s13-shell)$/.test(s);
export function parseTutorLink(search:string):TutorLink|undefined{
  const params=new URLSearchParams(search);
  if(!params.has('pack'))return;
  if(search.length>2048||['pack','step','off','mode'].some(k=>params.getAll(k).length>1))throw invalid();
  const pack=params.get('pack');
  if(pack!=='prob'&&pack!=='ds')throw invalid();
  if(params.get('mode')==='challenge'){
    const step=params.get('step');
    if(!step||params.has('off')||!validSection(step,pack))throw invalid();
    return {pack,mode:'challenge',step};
  }
  if(params.has('step')||params.has('mode')&&params.get('mode')!=='scope')throw invalid();
  const off=params.get('off')?.split(',')??[];
  const chapter=pack==='prob'?/^(?:prob-0)?[1-7]$/:/^(?:ds-0)?[1-6]$/;
  if(off.length>GUIDE_NODE_LIMIT||off.some(k=>!chapter.test(k)&&!validSection(k,pack)))throw invalid();
  return {pack,mode:'scope',off:[...new Set(off)]};
}

export function shareCourse(address:string,link:TutorLink){
  const base=new URL(address);
  if(!['http:','https:'].includes(base.protocol))throw invalid();
  const url=new URL('/',base.origin);
  url.searchParams.set('pack',link.pack);
  if(link.mode==='challenge'){
    url.searchParams.set('step',link.step);
    url.searchParams.set('mode','challenge');
  }else if(link.off.length)url.searchParams.set('off',[...new Set(link.off)].join(','));
  parseTutorLink(url.search);
  return url.href;
}

export function scopeSelection(g:Guide,excluded:string[]){
  const skip=new Set<string>();
  for(const key of excluded){
    const found=g.nodes.filter(n=>n.id===key||n.spans.some(s=>s.docId===key||
      /^[1-7]$/.test(key)&&s.docId.endsWith('-0'+key)));
    if(!found.length)throw invalid();
    for(const n of found)skip.add(n.id);
  }
  if(skip.size===g.nodes.length)throw Error('至少保留一节课。');
  return g.nodes.filter(n=>skip.has(n.id)).map(n=>n.id);
}
export function applyScope(ws:WorkspaceState,selection:string[]):WorkspaceState {
  const g=ws.guide;
  if(!g)throw invalid();
  const off=scopeSelection(g,selection);
  const at=g.nodes.find(n=>!off.includes(n.id))!.id;
  // 已经学过的学习本需保留导师入口。只重排计划，所有章节、笔记和历史作答原样留下。
  const guide={...g,at,paused:false};
  if(g.plan||ws.qaTurns.length)guide.plan={v:1,day:dayKey(),days:g.plan?.days??3,goal:g.plan?.goal??'base',ids:[]};
  return {...ws,guide,learn:{...(ws.learn??{v:1,log:[]}),scope:{from:'hand',off}}};
}

export function challengeWorkspace(input:CourseInput&{notebook:Pick<Notebook,'id'>},link:Extract<TutorLink,{mode:'challenge'}>,now=Date.now()):WorkspaceState {
  const {workspace:ws,docs,chunks,notebook}=input;
  const g=ws.guide,pack=ws.study?.pack?.id;
  const n=g?.nodes.find(s=>s.id===link.step),d=n?.lesson?.drill;
  if(!g||!n||!d||pack!==SERIES[link.pack]||verifiedLevel(pack,n.id,d)===undefined||nodeChanged(n,docs))throw invalid();
  const guide:Guide={...g,at:n.id,paused:false,plan:{v:1,day:dayKey(now),days:0,goal:'drill',ids:[n.id]}};
  const existing=lessonTurn(ws,n);
  if(existing?.drill?.open&&!existing.drill.shown&&!existing.aborted&&existing.drill.drill.stem===d.stem&&existing.drill.drill.answer===d.answer)
    return {...ws,guide};
  const turn:QaTurn={id:uid('qa'),question:'单题挑战 · '+n.title,createdAt:now,mode:'live_ai',hits:lessonHits(n,docs,chunks,notebook.id),
    answer:d.example,board:1,guide:{guideId:g.id,nodeId:n.id,role:'teach',fromPack:true},drill:{drill:d,open:true,tries:[]}};
  return {...ws,guide,qaTurns:[...ws.qaTurns,turn]};
}
