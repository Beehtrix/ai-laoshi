import { useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent, MouseEvent } from 'react';

type XY = { x:number; y:number };
export type View = XY & { z:number };
export interface GraphApi { fit():void; zoom(factor:number):void }
const distance = (a:XY,b:XY) => Math.hypot(b.x-a.x,b.y-a.y);
export const scaleLimit = (v:number) => Math.max(.3,Math.min(3,v));
const transform = (v:View) => 'translate('+v.x+'px,'+v.y+'px) scale('+v.z+')';

export function useGraphCamera(report:(z:number)=>void, vertical=false,
  moveNode?: (id:string,dx:number,dy:number,done:boolean)=>void) {
  const viewport = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  const [size,measure] = useState({w:0,h:0});
  const [view,commit] = useState<View>({x:24,y:24,z:1});
  const current = useRef(view);
  const pointers = useRef(new Map<number,XY>());
  const gesture = useRef<{start:XY; origin:View; distance:number; moved:boolean; node?:string}>();
  const frame = useRef(0);
  const dragged = useRef(false);
  const set = (v:View,final=true) => {
    current.current=v;
    if(final) {
      cancelAnimationFrame(frame.current); frame.current=0;
      commit(v); report(v.z);
    } else if (!frame.current) frame.current=requestAnimationFrame(() => {
      frame.current=0;
      if(world.current) world.current.style.transform=transform(current.current);
    });
  };
  function zoom(factor:number,at:XY={x:size.w/2,y:(size.h-84)/2}) {
    const v=current.current,z=scaleLimit(v.z*factor);
    set({x:at.x-(at.x-v.x)*z/v.z,y:at.y-(at.y-v.y)*z/v.z,z});
  }
  useLayoutEffect(()=>{
    const el=viewport.current;
    if(!el) return;
    const update=()=>measure({w:el.clientWidth,h:el.clientHeight});
    const observer=new ResizeObserver(update);observer.observe(el);update();
    const wheel=(e:WheelEvent)=>{
      if ((e.target as Element).closest('.point-content') && !e.ctrlKey) return;
      e.preventDefault();
      const r=el.getBoundingClientRect();
      zoom(Math.exp(-e.deltaY*(e.deltaMode ? .036 : .0016)),{x:e.clientX-r.left,y:e.clientY-r.top});
    };
    if(!vertical)el.addEventListener('wheel',wheel,{passive:false});
    return ()=>{observer.disconnect();el.removeEventListener('wheel',wheel);cancelAnimationFrame(frame.current)};
  },[vertical]);
  function position(e:PointerEvent<HTMLDivElement>) {
    const b=e.currentTarget.getBoundingClientRect();
    return {x:e.clientX-b.left,y:e.clientY-b.top};
  }
  function contact(){
    const [a,b]=pointers.current.values();
    return b ? {at:{x:(a.x+b.x)/2,y:(a.y+b.y)/2},span:Math.max(1,distance(a,b))} : {at:a,span:0};
  }
  function start(e:PointerEvent<HTMLDivElement>) {
    const hit=e.target as Element;
    if(vertical||e.button!==0||hit.closest('button,details,input,textarea,.point-content'))return;
    const node=hit.closest<HTMLElement>('[data-net-id]')?.dataset.netId;
    pointers.current.set(e.pointerId,position(e));
    const {at,span}=contact();
    dragged.current=false;
    gesture.current={start:at,origin:current.current,distance:span,moved:false,node:span?undefined:node};
    e.currentTarget.focus({preventScroll:true});
  }
  function move(e:PointerEvent<HTMLDivElement>){
    const d=gesture.current;
    if(!d||!pointers.current.has(e.pointerId))return;
    pointers.current.set(e.pointerId,position(e));
    const {at,span}=contact();
    if(!d.moved&&!span&&distance(at,d.start)<4)return;
    d.moved=true; dragged.current=true;
    if(e.currentTarget.hasPointerCapture(e.pointerId)===false)e.currentTarget.setPointerCapture(e.pointerId);
    const v=d.origin;
    if(d.node && moveNode){moveNode(d.node,(at.x-d.start.x)/v.z,(at.y-d.start.y)/v.z,false);return;}
    const z=d.distance && span ? scaleLimit(v.z*span/d.distance) : v.z;
    set({x:at.x-(d.start.x-v.x)*z/v.z,y:at.y-(d.start.y-v.y)*z/v.z,z},false);
  }
  function end(e:PointerEvent<HTMLDivElement>){
    const d=gesture.current;
    if(!d||!pointers.current.delete(e.pointerId))return;
    if(d.moved&&d.node&&moveNode){
      const at=position(e);
      moveNode(d.node,(at.x-d.start.x)/d.origin.z,(at.y-d.start.y)/d.origin.z,true);
    }
    if(d.moved)set(current.current);
    const {at,span}=contact();
    gesture.current=at?{start:at,distance:span,origin:current.current,moved:false}:undefined;
    if(!at)window.setTimeout(()=>{dragged.current=false},0);
  }
  function keys(e:KeyboardEvent,api:GraphApi) {
    if(e.target!==viewport.current)return false;
    if(e.key==='0')api.fit();
    else if(e.key==='+'||e.key==='=')api.zoom(1.15);
    else if(e.key==='-')api.zoom(1/1.15);
    else return false;
    e.preventDefault();return true;
  }
  return {view,set,size,viewport,zoom,keys,
    surface:{ref:viewport,tabIndex:0,onPointerDown:start,onPointerMove:move,onPointerUp:end,onPointerCancel:end,
      'data-graph-zoom':view.z,'data-graph-pan-x':view.x,'data-graph-pan-y':view.y,
      onPointerLeave:(e:PointerEvent<HTMLDivElement>)=>{if(!e.currentTarget.hasPointerCapture(e.pointerId))end(e)},
      onClickCapture:(e:MouseEvent)=>{if(dragged.current){e.preventDefault();e.stopPropagation()}}},
    plane:{ref:world,style:{transform:transform(view)}}};
}
