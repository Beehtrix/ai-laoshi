import {useId, useState} from 'react';
import type {StudySketch} from '../lib/conceptTypes';

// 只渲染签发题库提供的几何和纯文本，不读取课程文件中的 HTML。
export function LessonSketch({items}:{items:StudySketch[]}){
  const [page,set]=useState(0);
  const sketch=items[page]??items[0];
  const marker='arrow'+useId().replace(/[^a-zA-Z0-9]/g,'');
  if(!sketch)return null;
  return <figure data-lesson-sketch={sketch.name} style={{minWidth:0,margin:'14px 0 6px'}}>
    {items.length>1&&<div className="coach-pills" aria-label="切换结构图">
      {items.map((s,i)=><button key={s.name} type="button" className={'coach-pill'+(i===page?' is-active':'')}
        aria-pressed={i===page} onClick={()=>set(i)}>{s.name}</button>)}
    </div>}
    <div style={{maxWidth:'100%',overflowX:'auto',paddingBlock:4}}>
      <svg viewBox={'0 0 580 '+sketch.height} role="img" aria-label={sketch.name+' 结构示意图'}
        style={{width:'100%',height:'auto',minWidth:428,display:'block'}}>
        <defs><marker id={marker} refX="5.6" refY="3" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M0 0L6 3L0 6Z" fill="var(--ink-2)"/>
        </marker></defs>
        {sketch.edges.map(([d,arrow],i)=><path key={i} d={d} fill="none" stroke="var(--ink-2)"
          strokeWidth={arrow?1.7:1.2} markerEnd={arrow?'url(#'+marker+')':undefined}/>)}
        {sketch.circles?.map(([x,y],i)=><circle key={i} cx={x} cy={y} r={9}
          fill="var(--surface)" stroke="var(--accent)" strokeWidth={2}/>)}
        {sketch.blocks.map(([x,y,w,h,label,tone],i)=>{
          const color=['var(--line-strong)','var(--accent)','var(--ok)','var(--line-strong)'][tone];
          return <g key={i}><rect x={x} y={y} width={w} height={h} rx={label?8:3} stroke={color} strokeWidth={1.4}
            fill={color} fillOpacity={!label&&tone===1?.72:tone===0?.07:.12}/>
            {label&&<text x={x+w/2} y={y+h/2+5} fontSize={15} fontWeight={540} textAnchor="middle" fill="var(--ink)">{label}</text>}
          </g>;
        })}
      </svg>
    </div>
    <figcaption className="t-meta" style={{lineHeight:1.65}}>{sketch.caption}</figcaption>
  </figure>;
}
