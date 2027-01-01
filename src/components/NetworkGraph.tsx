import { forwardRef, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { buildNetwork, layoutNetwork, placeLabels, type NetNode } from '../lib/conceptNetwork';
import { allPoints, type MapNode } from '../lib/knowledgePoints';
import { mapHierarchy, type MapProps } from './KnowledgeMap';
import { useGraphCamera, scaleLimit, type GraphApi } from './graphCamera';
import { IconClose } from './Icons';
import { MathText } from './MathText';

type Position = {x:number;y:number};
type Props = MapProps & { expand:()=>void; weak:(node:NetNode)=>boolean; extra?:(node:MapNode)=>ReactNode };

export const NetworkGraph=forwardRef<GraphApi,Props>(function NetworkGraph(props,ref){
  const { docs,chunks,select,selection,onZoom,expand,actions,weak }=props;
  const initial=useMemo(()=>layoutNetwork(buildNetwork(docs,chunks)),[docs,chunks]);
  const points=useMemo(()=>allPoints(mapHierarchy(docs,chunks)),[docs,chunks]);
  const links=useMemo(()=>{
    const groups=new Map(initial.nodes.map(n=>[n.id,new Set<string>()]));
    for(const edge of initial.edges) {
      groups.get(edge.from)?.add(edge.to);groups.get(edge.to)?.add(edge.from);
    }
    return groups;
  },[initial]);
  const [shifted,shift]=useState(new Map<string,Position>());
  const [moving,preview]=useState<{id:string;dx:number;dy:number}>();
  const frame=useRef(0);
  useLayoutEffect(()=>()=>cancelAnimationFrame(frame.current),[]);
  const moveNode=(id:string,dx:number,dy:number,done:boolean)=>{
    cancelAnimationFrame(frame.current);
    if(!done){frame.current=requestAnimationFrame(()=>preview({id,dx,dy}));return;}
    preview(undefined);
    shift(prev=>{
      const next=new Map(prev);
      for(const key of [id,...(links.get(id)??[])]) {
        const old=next.get(key)??{x:0,y:0}, multiplier=key===id?1:.25;
        next.set(key,{x:old.x+dx*multiplier,y:old.y+dy*multiplier});
      }
      return next;
    });
  };
  const net=useMemo(()=>({edges:initial.edges,nodes:initial.nodes.map(n=>{
    const d=shifted.get(n.id);
    const k=moving?.id===n.id?1:moving&&links.get(moving.id)?.has(n.id)?0.25:0;
    return {...n,x:n.x+(d?.x??0)+(moving?.dx??0)*k,y:n.y+(d?.y??0)+(moving?.dy??0)*k};
  })}),[initial,shifted,moving,links]);
  const camera=useGraphCamera(onZoom,false,moveNode);
  const {size,view,set}=camera;
  const [hover,highlight]=useState<string>();
  const [cursor,focus]=useState(0);
  const table=useMemo(()=>new Map(net.nodes.map(n=>[n.id,n])),[net]);
  const selected=selection && (table.get(selection.networkId??selection.id) ??
    net.nodes.find(n=>n.kind==='section'&&n.chunkId===selection.chunkId) ??
    net.nodes.find(n=>n.kind==='section' && n.docId===selection.docId &&
      n.label===chunks.find(c=>c.id===selection.chunkId)?.heading) ?? table.get('doc:'+selection.docId));
  const current=hover??selected?.id;
  const nearby=current?new Set([current,...(links.get(current)??[])]):undefined;
  const labels=placeLabels(net,view.z,nearby,current);
  const fit=()=>{
    if(!net.nodes.length||!size.w||!size.h)return;
    const x=Math.min(...net.nodes.map(n=>n.x-n.r)),y=Math.min(...net.nodes.map(n=>n.y-n.r));
    const w=Math.max(...net.nodes.map(n=>n.x+n.r))-x,h=Math.max(...net.nodes.map(n=>n.y+n.r))-y;
    const z=scaleLimit(Math.min((size.w-142)/w,(size.h-84-74)/h));
    set({z,x:size.w/2-(x+w/2)*z,y:(size.h-84)/2-(y+h/2)*z});
  };
  const api={fit,zoom:camera.zoom};
  useImperativeHandle(ref,()=>api);
  useLayoutEffect(fit,[size.w,size.h,initial]);
  function related(n:NetNode){
    const sections=n.kind==='term'?net.nodes.filter(m=>links.get(n.id)?.has(m.id)):[n];
    const ids=new Set(chunks.filter(c=>sections.some(s=>s.docId===c.docId &&
      (s.kind==='doc'||s.label===c.heading||s.chunkId===c.id))).map(c=>c.id));
    const pool=points.filter(p=>p.chunkId&&ids.has(p.chunkId));
    if(n.kind==='term'){
      const hits=pool.filter(p=>p.point!.quote.includes(n.label));
      if(hits.length)return hits.slice(0,3);
    }
    return pool.slice(0,3);
  }
  function choose(n:NetNode){
    const point=related(n)[0];
    select({id:n.id,networkId:n.id,docId:point?.docId??n.docId!,chunkId:point?.chunkId??n.chunkId,pointId:point?.id});
    focus(net.nodes.indexOf(n));highlight(undefined);
  }
  const matches=selected?related(selected):[];
  const first=matches.find(p=>p.id===selection?.pointId)??matches[0];
  const close=()=>{select(undefined);highlight(undefined);camera.viewport.current?.focus({preventScroll:true});};
  function keyDown(e:React.KeyboardEvent<HTMLDivElement>){
    if(camera.keys(e,api)||!net.nodes.length)return;
    if(e.key==='Escape')close();
    else if(e.key==='Enter'||e.key===' ')choose(net.nodes[cursor]??net.nodes[0]);
    else if(['ArrowDown','ArrowUp','ArrowLeft','ArrowRight'].includes(e.key)){
      const next=(cursor+(['ArrowUp','ArrowLeft'].includes(e.key)?-1:1)+net.nodes.length)%net.nodes.length;
      focus(next);highlight(net.nodes[next].id);
    } else return;
    e.preventDefault();e.stopPropagation();
  }
  return <>
    <div {...camera.surface} className="graph-viewport" data-view="network" role="listbox" aria-label="知识点关系"
      aria-activedescendant={'net-'+cursor} onKeyDown={keyDown} onBlur={()=>highlight(undefined)}
      onClick={e=>{if(!(e.target as Element).closest('[data-net-id]'))close();}}>
      <div {...camera.plane} className="graph-world">
        <div className="net-enter">
          <svg className="map-lines" width="1" height="1" aria-hidden="true">
            {net.edges.map(edge=>{
              const a=table.get(edge.from)!,b=table.get(edge.to)!;
              const near=edge.from===current||edge.to===current;
              return <path key={edge.from+'|'+edge.to} data-link d={['M',a.x,a.y,'L',b.x,b.y].join(' ')}
                vectorEffect="non-scaling-stroke" className={near?'connected':current?'faded':''}/>;
            })}
          </svg>
          {net.nodes.map((n,i)=><div key={n.id} id={'net-'+i} data-net-id={n.id} data-kind={n.kind}
            role="option" aria-selected={n.id===selected?.id} aria-label={n.label}
            className={'net-dot '+n.kind+(weak(n)?' weak':'')+(n.id===current?' chosen':nearby&&!nearby.has(n.id)?' faded':'')}
            style={{left:n.x-n.r,top:n.y-n.r,width:n.r*2,height:n.r*2}}
            onPointerEnter={e=>{if(!e.buttons&&e.pointerType!=='touch')highlight(n.id)}}
            onPointerLeave={()=>highlight(undefined)} onClick={()=>choose(n)}/>)}
          {labels.map(b=><span className={'net-label '+table.get(b.id)!.kind} aria-hidden="true"
            data-for={b.id} key={b.id} style={{left:b.x,top:b.y,width:b.w,height:b.h,
              fontSize:(table.get(b.id)!.kind==='doc'?14:13)/view.z}}>{b.text}</span>)}
        </div>
      </div>
    </div>
    {selected&&<aside className="net-info" aria-label="知识点摘要" onKeyDown={e=>{if(e.key==='Escape'){e.stopPropagation();close()}}}>
      <header><h3><MathText text={selected.label}/></h3><button className="icon-btn" aria-label="关闭知识点摘要" onClick={close}><IconClose size={16}/></button></header>
      <ul>{matches.map(p=><li key={p.id}><MathText text={p.point!.text}/></li>)}</ul>
      <button type="button" className="btn-link" data-expand-point onClick={expand}>展开知识点</button>
      {actions(first??{id:selected.id,docId:selected.docId!,label:selected.label,kind:'doc',chunkId:selected.chunkId,children:[]})}
    </aside>}
  </>;
});
