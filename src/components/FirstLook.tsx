import { useEffect, useId, useRef, useState, type Ref, type ReactNode } from 'react';
import { firstLookFor, type Geometry, type FirstLook as Look } from '../lib/firstLook.ts';
import './FirstLook.css';

const blue='var(--fl-blue)', orange='var(--fl-orange)', line='var(--line-strong)';
function Bayes({v,guessed}:{v:Extract<Geometry,{kind:'bayes'}>;guessed:boolean}) {
  const a=320-v.bBar;
  const more=v.bBar>160?'B 线的次品更多':'A 线的次品更多';
  return <svg viewBox="0 0 320 154" role="img"
    aria-label={'左蓝为 A 线，右橙为 B 线。宽度代表产量，底部色块的高度按同一倍数放大。'+
      (guessed ? '下方单独比较次品，'+more+'。' : '先看宽度和高度，再猜哪一块面积大。')}>
    <rect x="0" y="5" width="10" height="10" rx="3" fill={blue}/>
    <text x="15" y="15">A 线</text>
    <text x="160" y="15" textAnchor="middle">宽度看产量 · 色块看次品</text>
    <rect x="279" y="5" width="10" height="10" rx="3" fill={orange}/>
    <text x="320" y="15" textAnchor="end">B 线</text>
    <rect y="25" width={v.aWidth} height="67" fill={blue} opacity=".09"/>
    <rect x={v.aWidth} y="25" width={v.bWidth} height="67" fill={orange} opacity=".1"/>
    <rect y={92-v.aHeight} width={v.aWidth} height={v.aHeight} fill={blue}/>
    <rect x={v.aWidth} y={92-v.bHeight} width={v.bWidth} height={v.bHeight} fill={orange}/>
    <path d={`M${v.aWidth} 25v67`} stroke="var(--ink-2)" strokeDasharray="3 3"/>
    <path d="M0 95H320" stroke={line}/>
    <text x="0" y="116">只看次品</text>
    {guessed && <text x="320" y="116" textAnchor="end">{more}</text>}
    {guessed ? <>
      <rect y="126" width={a-1} height="21" rx="4" fill={blue}/>
      <rect x={a+1} y="126" width={v.bBar-1} height="21" rx="4" fill={orange}/>
    </> : <>
      <rect x="1" y="124" width="318" height="26" rx="4" fill="var(--surface-sunken)" stroke={line} strokeDasharray="5 4"/>
      <text x="160" y="142" textAnchor="middle">选一条线，再对比次品</text>
    </>}
  </svg>;
}
function Hash({v}:{v:Extract<Geometry,{kind:'hash'}>}) {
  const cell=320/12;
  return <svg viewBox="0 0 320 154" role="img"
    aria-label="蓝格已经占用，每块橙条代表一次探测，直到遇见空格。前 7 格可以作起点，新增的格子只增加表长。">
    <rect x="0" y="5" width="10" height="10" rx="3" fill={orange}/>
    <text x="16" y="15">从每个起点探测的次数</text>
    <rect x="258" y="5" width="10" height="10" rx="3" fill={blue}/>
    <text x="320" y="15" textAnchor="end">已占用</text>
    {v.steps.map((count,i)=> <g key={i}>
      {Array.from({length:count},(_,j)=><rect key={j} x={i*cell+5} y={78-j*17} width={cell-10} height="14" rx="3" fill={orange}/>)}
    </g>)}
    {v.occupied.map((used,i)=><rect key={i} x={i*cell+1.5} y="98" width={cell-3} height="23" rx="4"
      fill={used?blue:'var(--surface-sunken)'} stroke={used?blue:line} strokeDasharray={i>=7?'3 2':undefined}/>)}
    <path d={`M2 126v5h${7*cell-4}v-5`} fill="none" stroke="var(--ink-2)" strokeWidth="1.4"/>
    <text x={3.5*cell} y="148" textAnchor="middle">只从前 7 格出发</text>
    <text x="318" y="148" textAnchor="end">虚线格不作起点</text>
  </svg>;
}

function colored(text:string) {
  return text.split(/([AB] 线)/).map((s,i)=>i%2 ? <span key={i} style={{color:s==='A 线'?blue:orange,fontWeight:600}}>{s}</span> : s);
}
type FrameProps={
  item:Look<Geometry>; value:number; guessed:boolean;
  choose:()=>void; change:(value:number)=>void; control?:Ref<HTMLInputElement>;
};
export function FirstLookFrame({item,value,guessed,choose,change,control}:FrameProps) {
  const id=useId(),visual=item.view(value),s=item.slider;
  return <section className="xy-first" aria-labelledby={id}>
    <div className="fl-head"><h2 id={id}>先懂这点</h2><span>1 / 4</span></div>
    <p className="fl-ask" id={id+'-ask'}>{colored(item.ask)}</p>
    <div className="fl-choice" role="group" aria-labelledby={id+'-ask'}>
      {guessed ? <p id={id+'-say'} role="status">{colored(item.say)}</p> :
        item.options.map(o=><button type="button" key={o} onClick={choose}>{colored(o)}</button>)}
    </div>
    {visual.kind==='bayes'?<Bayes v={visual} guessed={guessed}/>:<Hash v={visual}/>}
    <label className="fl-drag">
      <span>{s.label(value)}</span>
      <input type="range" ref={control} disabled={!guessed} min={s.min} max={s.max} step={s.step} value={value}
        aria-label={visual.kind==='bayes'?'B 线占产量':'表长'} aria-valuetext={s.label(value)}
        aria-describedby={guessed?id+'-say':undefined} onChange={e=>change(e.currentTarget.valueAsNumber)}/>
    </label>
  </section>;
}

function TryIt({item}:{item:Look<Geometry>}) {
  const [guessed,setGuessed]=useState(false);
  const [value,setValue]=useState(item.slider.start);
  const ref=useRef<HTMLInputElement>(null);
  useEffect(()=>{if(guessed)ref.current?.focus({preventScroll:true});},[guessed]);
  // 两个选项共用同一回调，不采集选项、不判正误、不保存。
  return <FirstLookFrame item={item} value={value} guessed={guessed} choose={()=>setGuessed(true)}
    change={setValue} control={ref}/>;
}

// 接线处用 React.lazy(() => import('./FirstLook'))。切题或进入做题态时卸载。
export function FirstLook({packId,nodeId,redo=false}:{packId?:string;nodeId:string;redo?:boolean}) {
  const item=firstLookFor(packId,nodeId,redo);
  return item?<TryIt key={item.packId+':'+item.nodeId} item={item}/>:null;
}
export default FirstLook;

type CardProps={
  packId:string;
  nodeId:string;
  card:ReactNode;
  lookup?:typeof firstLookFor;
};

// 撤回某节的微件注册时直接显示原卡，不增加屏数。
export function FirstLookOrCard({packId,nodeId,card,lookup=firstLookFor}:CardProps) {
  const [expanded,setExpanded]=useState(false);
  const item=lookup(packId,nodeId);
  if(!item)return <>{card}</>;
  return <div className="first-look-card">
    {expanded?card:<TryIt key={item.packId+':'+item.nodeId} item={item}/>}
    <button className="btn-link first-look-toggle" data-first-look-toggle type="button"
      aria-expanded={expanded} onClick={()=>setExpanded(v=>!v)}>
      {expanded?'回到小实验':'看通式和步骤'}
    </button>
  </div>;
}
