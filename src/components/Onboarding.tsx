import {useCallback, useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {onboarding, STEPS, type Step} from '../lib/onboarding';
import {requestGuidedTourStart} from '../lib/guidedTour';
import {useDismiss} from '../lib/useDismiss';
import {useXunye} from '../state/XunyeContext';

const instructions:Record<Step,[string,string]> = {
  material:['装进第一份材料','导入本地文件，或从「更多 → 现成课程」选一门课。'],
  citation:['看一次「有据可查」','勾选资料提问，点回答里的引用编号，看原文中标亮的那一句。'],
  selection:['试一次「划词就地讲」','选中原文或回答里的字，点「展开讲讲」或「记进笔记」。'],
  lesson:['体验「拍题板书」或「带我学」','发一张题图看解答，或在「带我学」里做完一节小题。'],
  save:['守住你的资料','从「更多」打开「备份与恢复」，下载本机副本。'],
};

export function Onboarding() {
  const {done,state}=useSyncExternalStore(onboarding.subscribe,onboarding.read);
  const {viewport,setDrawer,mutateWs,ensureTab,backToList,leftView,showToast}=useXunye();
  const [open,setOpen]=useState(false);
  const container=useRef<HTMLDivElement>(null);
  const close=useCallback(()=>setOpen(false),[]);
  const release=useRef<()=>void>();
  useDismiss(open,container,close);
  useEffect(()=>()=>release.current?.(),[]);
  useEffect(()=>{
    const reopen=()=>setOpen(true);
    window.addEventListener('xunye:onboarding-open',reopen);
    return ()=>window.removeEventListener('xunye:onboarding-open',reopen);
  },[]);
  useEffect(()=>{if(state!=='active')close()},[state,close]);

  function locate(step:Step) {
    close();
    release.current?.();
    const reader=step==='material'||(step==='selection'&&!document.querySelector('.qa-turn .qa-answer'));
    if(reader) {
      if(step==='material' && leftView.mode!=='list')backToList();
      if(viewport.width<870)setDrawer('left');
      else mutateWs(w=>({...w,panels:{...w.panels,left:true,focus:false}}));
    } else if(step!=='save') {
      setDrawer(null);
      ensureTab('qa');
    }
    const targets:Record<Step,string[]>={
      material:['[data-home-import]','[data-import]','[data-panel="left"]'],
      citation:['.qa-turn .cite:not([data-cite-invalid])','.qa-textarea'],
      selection:['.reader-scroll','.qa-turn .qa-answer','.doc-title','[data-import]','.qa-textarea'],
      lesson:['[data-guide-current]','[data-start-section]','[data-guide-open]','.home-courses [data-pack]','[data-home-import]','.qa-image-add','.qa-inputinner'],
      save:['[data-top-more]'],
    };
    showToast(instructions[step][1]);
    const frame=requestAnimationFrame(()=>{
      for(const selector of targets[step]) {
        const target=Array.from(document.querySelectorAll<HTMLElement>(selector)).reverse().find(el=>el.getClientRects().length);
        if(!target)continue;
        target.dataset.onboardingTarget=step;
        target.scrollIntoView({block:'nearest',inline:'nearest',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});
        const timer=window.setTimeout(()=>delete target.dataset.onboardingTarget,4600);
        release.current=()=>{clearTimeout(timer);delete target.dataset.onboardingTarget};
        break;
      }
    });
    release.current=()=>cancelAnimationFrame(frame);
  }

  if(state==='hidden')return null;
  const label=done.length+'/5';
  return <div className="onboarding" ref={container}>
    <button type="button" className="onboarding-ring" aria-expanded={open} aria-label={'上手引导，已完成 '+label}
      data-onboarding={label} onClick={()=>setOpen(!open)}>
      <svg viewBox="0 0 24 24" width="24" height="24" fill="none" strokeWidth="2.5" aria-hidden="true">
        <circle cx="12" cy="12" r="9.5" stroke="var(--line-strong)"/>
        <circle cx="12" cy="12" r="9.5" stroke="var(--accent)" pathLength="5" strokeDasharray={done.length+' 5'} transform="rotate(-90 12 12)"/>
      </svg>
      <span className="onboarding-ring-prefix" aria-hidden="true">上手</span>
      <span>{label}</span>
    </button>
    {open && <section className="onboarding-card popover" aria-label="5 步上手引导">
      <header><h2>艾老师上手指南</h2><span>已完成 {label}</span></header>
      <button type="button" className="onboarding-tour-entry" data-tour-replay onClick={()=>{
        close(); setDrawer(null); requestGuidedTourStart();
      }}>想 30 秒直观看懂？启动带逛 →</button>
      <ol>{STEPS.map((step,i)=>{
        const checked=done.includes(step);
        const [title,hint]=instructions[step];
        return <li key={step}>
          <button type="button" data-step={step} disabled={checked} onClick={()=>locate(step)}>
            <span className="step-number" aria-hidden="true">{checked?'✓':i+1}</span>
            <span><strong>{title}</strong><span className="step-hint">{checked?'已完成':hint}</span></span>
          </button>
        </li>;
      })}</ol>
      <footer><button type="button" className="btn-link" onClick={onboarding.dismiss}>跳过引导</button>
        <button type="button" className="btn btn-sm" onClick={close}>收起</button></footer>
    </section>}
  </div>;
}

export function OnboardingFinish() {
  const {state}=useSyncExternalStore(onboarding.subscribe,onboarding.read);
  return state==='complete' ? <section className="onboarding-finish popover" role="status">
    <div><strong>5/5 · 五步都完成了</strong><p>以后想再看，去「更多 → 入门教程与能力边界」。</p></div>
    <button type="button" className="btn btn-sm" onClick={onboarding.dismiss}>知道了</button>
  </section> : null;
}
