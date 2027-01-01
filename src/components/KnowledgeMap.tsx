import { forwardRef, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { buildMap, flattenMap, layoutMap, pathTo, type MapNode, type PointKind, type Placed } from '../lib/knowledgePoints';
import type { Chunk, Doc } from '../lib/types';
import { useGraphCamera, scaleLimit, type GraphApi } from './graphCamera';
import { MathText } from './MathText';
import { IconChevronLeft, IconChevronRight } from './Icons';

export interface GraphSelection { id:string; chunkId?:string; docId:string; pointId?:string; networkId?:string }
export interface MapProps {
  docs:Doc[]; chunks:Chunk[]; phone:boolean; selection?:GraphSelection;
  select:(s?:GraphSelection)=>void; onZoom:(z:number)=>void;
  actions:(n:MapNode)=>ReactNode; marker:(n:MapNode)=>ReactNode;
}
const kind: Record<PointKind,string>={define:'定义',formula:'公式',row:'表格行',card:'闪卡',step:'步骤',gist:'要点'};
export function mapHierarchy(docs:Doc[],chunks:Chunk[]){
  return buildMap(docs,chunks,new Set(flattenMap(buildMap(docs,chunks)).map(n=>n.id)));
}

export const KnowledgeMap=forwardRef<GraphApi, MapProps>(function KnowledgeMap(props, ref){
  const {docs,chunks,phone,selection,select,onZoom,actions,marker}=props;
  const camera=useGraphCamera(onZoom,phone);
  const {size,view,set}=camera;
  const [all,show]=useState(new Set<string>());
  const [open,toggle]=useState(()=>new Set(docs[0]?['doc:'+docs[0].id]:[]));
  const [active,focus]=useState('doc:'+docs[0]?.id);
  const [heights,resize]=useState<Record<string,number>>({});
  const anchor=useRef<{id:string; x:number; y:number}>();
  const selectedEl=useRef<HTMLDivElement>(null);
  const roots=useMemo(()=>buildMap(docs,chunks,all),[docs,chunks,all]);
  const placements=useMemo(()=>layoutMap(roots,open,(n,expanded)=>({
    w: expanded&&n.point?392:Math.min(270,Math.max(96,Array.from(n.label).length*14+50)),
    h: expanded&&n.point?(heights[n.id]??136):36,
  }),46,12),[roots,open,heights]);
  const byId=useMemo(()=>new Map(placements.map(p=>[p.node.id,p])),[placements]);
  const bounds=useMemo(()=>placements.reduce((b,p)=>({w:Math.max(b.w,p.x+p.w),h:Math.max(b.h,p.y+p.h)}),{w:1,h:1}),[placements]);
  const api:GraphApi={
    fit:()=>{
      if(phone){camera.viewport.current?.scrollTo({top:0});set({...view,z:1});return;}
      const z=scaleLimit(Math.min((size.w-48)/bounds.w,(size.h-108)/bounds.h));
      set({z,x:(size.w-bounds.w*z)/2,y:(size.h-84-bounds.h*z)/2});
    },
    zoom:f=>{if(phone) set({...view,z:scaleLimit(view.z*f)}); else camera.zoom(f)},
  };
  useImperativeHandle(ref,()=>api);
  useLayoutEffect(()=>{
    onZoom(1);
    if(!selection)return;
    const full=mapHierarchy(docs,chunks);
    const nodes=flattenMap(full);
    const goal=nodes.find(n=>n.id===(selection.pointId??selection.id)) ??
      nodes.find(n=>n.point&&n.chunkId===selection.chunkId) ?? nodes.find(n=>n.docId===selection.docId);
    if(!goal)return;
    const path=pathTo(full,goal.id).map(n=>n.id);
    show(new Set(path));toggle(new Set(path));focus(goal.id);
  },[]);
  useLayoutEffect(()=>{
    const el=selectedEl.current;
    if(!el||phone)return;
    const id=el.dataset.mapId!;
    const update=()=>resize(old=>old[id]===el.offsetHeight?old:{...old,[id]:el.offsetHeight});
    const obs=new ResizeObserver(update);obs.observe(el);update();
    return ()=>obs.disconnect();
  },[active,open,phone]);
  useLayoutEffect(()=>{
    const item=byId.get(active);
    if(!item||!size.w)return;
    if(phone){
      camera.viewport.current?.querySelector<HTMLElement>('[data-map-active]')?.scrollIntoView({block:'nearest'});
      return;
    }
    const saved=anchor.current;
    let x=view.x,y=view.y;
    if(saved?.id===item.node.id){x=saved.x-item.x*view.z;y=saved.y-item.y*view.z;}
    const child=open.has(active)?byId.get(item.node.children[0]?.id):undefined;
    const right=child?child.x+child.w:item.x+item.w;
    const shift=(start:number,end:number,edge:number,offset:number)=>{
      const lo=start*view.z+offset,hi=end*view.z+offset;
      return offset+(lo<12?12-lo:hi>edge?Math.max(12-lo,edge-hi):0);
    };
    x=shift(item.x,right,size.w-16,x);y=shift(item.y,item.y+item.h,size.h-94,y);
    if(x!==view.x||y!==view.y)set({...view,x,y});
  },[placements,active,phone,size.w,size.h]);
  function change(p:Placed,expand=!p.open) {
    const n=p.node;
    if(n.kind==='more'){
      show(prev=>new Set(prev).add(p.parent!));focus(p.parent!);return;
    }
    anchor.current={id:n.id,x:p.x*view.z+view.x,y:p.y*view.z+view.y};
    focus(n.id);
    select({id:n.id,docId:n.docId,chunkId:n.chunkId,pointId:n.point?n.id:undefined});
    toggle(prev=>{
      const next=new Set(prev);
      for(const id of prev)if(byId.get(id)?.node.point)next.delete(id);
      if(expand)next.add(n.id);else next.delete(n.id);
      return next;
    });
  }
  function keyDown(e:React.KeyboardEvent<HTMLDivElement>){
    if(camera.keys(e,api)||e.currentTarget!==e.target)return;
    const p=byId.get(active)??placements[0];if(!p)return;
    const i=placements.indexOf(p);
    if(e.key==='Enter'||e.key===' ')change(p);
    else if(e.key==='ArrowRight'){if(!p.open)change(p,true);else if(p.node.children[0])focus(p.node.children[0].id)}
    else if(e.key==='ArrowLeft'||e.key==='Escape'){if(p.open)change(p,false);else if(p.parent)focus(p.parent)}
    else if(e.key==='ArrowUp'||e.key==='ArrowDown')focus(placements[i+(e.key==='ArrowUp'?-1:1)]?.node.id??active);
    else return;
    e.preventDefault();e.stopPropagation();
  }
  return <div {...camera.surface} className={'graph-viewport'+(phone?' vertical-map':'')} role="tree"
    data-view="map" aria-label="展开知识点" aria-activedescendant={'map-'+placements.findIndex(p=>p.node.id===active)} onKeyDown={keyDown}>
    <div {...camera.plane} className="graph-world" style={phone?{fontSize:Math.min(22,Math.max(13,view.z*15))}:camera.plane.style}>
      {!phone&&<svg aria-hidden="true" className="map-lines" width={bounds.w} height={bounds.h}>
        {placements.map(p=>{
          const a=byId.get(p.parent??'');if(!a)return null;
          const x=a.x+a.w,y=a.y+a.h/2,u=p.x,v=p.y+p.h/2;
          return <path data-link key={p.node.id} d={['M',x,y,'C',x+24,y,u-24,v,u,v].join(' ')}/>;
        })}
      </svg>}
      {placements.map((p,i)=>{
        const n=p.node,pt=n.point,card=Boolean(pt&&p.open);
        return <div id={'map-'+i} key={n.id} data-map-id={n.id} data-map-kind={n.kind} data-map-active={active===n.id||undefined}
          data-chunk={n.chunkId} data-point-kind={pt?.kind} role="treeitem" aria-label={n.label}
          aria-level={p.depth+1} aria-expanded={p.open} ref={card?selectedEl:null}
          className={'map-item '+n.kind+(card?' point-card':'')}
          style={phone?{marginLeft:card?0:Math.min(4,p.depth)*12}:{left:p.x,top:p.y,width:p.w}}
          onClick={e=>{if(!(e.target as Element).closest('button,details,.point-content'))change(p)}}>
          <span className="map-label"><span><MathText text={n.point && n.label.endsWith('…') && n.label.includes('$') ? n.point.text : n.label}/></span>{marker(n)}
            {n.children.length>0&&(p.open?<IconChevronLeft size={14}/>:<IconChevronRight size={14}/>)}
          </span>
          {card&&pt&&<div className="point-content">
            <span className="t-meta">{kind[pt.kind]}</span>
            <p><MathText text={pt.text}/></p>{actions(n)}
          </div>}
        </div>
      })}
    </div>
  </div>;
});
