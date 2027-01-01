import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {useXunye} from '../state/XunyeContext';
import type {QaTurn} from '../lib/types';
import {readSettings,studyRequirements} from '../lib/settings';
import type {SelectionItem} from '../lib/selection';
import type {QaOutgoingPlan} from '../lib/qaOutgoing';
import {cutSafe} from '../lib/board';
import {stripQuoteMarkers} from '../lib/groundedAnswer';
import {quickAnswerSavePayload} from '../lib/noteProvenance';
import {MathText} from './MathText';
import {promoteQuickTurn,stepContext} from '../lib/stepContext';
import {coachOn} from '../lib/coach';
import {readView} from '../lib/view';
import {AID} from '../lib/learn';
import {markAid,practiceScope} from '../lib/practiceLog';
import {includesNotes} from '../lib/sendGrants';
import {Excerpts,recipient} from './QaConsentDialog';
import {GroundedAnswer} from './GroundedAnswer';

export function QuickAnswer({item,cache,close,keyboard}:{keyboard?:boolean;item:SelectionItem;cache:Map<string,QaTurn>;close:()=>void}){
  const {runQuick,savePicked,mutateWs,ensureTab,setDrawer,server,ws,activeNotebookId}=useXunye();
  const [request,setRequest]=useState<{plan:QaOutgoingPlan;resolve:(ok:boolean)=>void}>();
  const [turn,setTurn]=useState<QaTurn>();
  const [stream,setStream]=useState('');
  const [failed,setFailed]=useState(false);
  const [attempt,retry]=useState(0);
  const [now,time]=useState(Date.now());
  const dismiss=useRef<HTMLButtonElement>(null);
  useLayoutEffect(()=>{
    if(!keyboard)return;
    const active=document.activeElement;
    if(!active||active===document.body||active.closest('.selection-bar')||active.matches('[data-board-step]')){
      dismiss.current?.focus({preventScroll:true});
    }
  },[keyboard,request,turn]);
  const onCardScreen = item.stemLabel === '本节通式' || Boolean(document.querySelector('[data-coach-page="card"]'));
  const stepText=stepContext(ws,readView(),item.turnId,Date.now(),{onCardScreen})?.text??'';
  const practice=practiceScope(ws);
  const key=JSON.stringify([activeNotebookId,practice,item.origin,item.text,item.anchor,item.noteId,item.turnId,stepText,server.model,readSettings().strictness,studyRequirements(ws),ws.checkedDocIds,ws.checkedNoteIds]);
  useEffect(()=>{
    const hit=cache.get(key);
    if(hit&&!attempt){
      if(practice)mutateWs(prev=>markAid(prev,AID.ai,practice));
      setTurn(hit);return;
    }
    const control=new AbortController();
    const signal=control.signal;
    setTurn(undefined);setStream('');setFailed(false);
    let done=false;
    void runQuick(item,{
      signal,delta:text=>{if(!signal.aborted)setStream(cutSafe(stripQuoteMarkers(text),400))},
      ask:plan=>new Promise(resolve=>{
        if(signal.aborted)return resolve(false);
        setRequest({plan,resolve});
        signal.addEventListener('abort',()=>resolve(false),{once:true});
      }),
      commit:t=>{
        done=true;
        if(signal.aborted)return;
        setTurn(t);
        if(t.mode==='live_ai'&&!t.aborted){
          cache.set(key,t);
          if(cache.size>5)cache.delete(cache.keys().next().value!);
        }
      },
    }).finally(()=>{if(!done&&!signal.aborted)setFailed(true)});
    return ()=>control.abort();
  },[attempt]);
  useEffect(()=>{
    if(!turn?.retryAt)return;
    const timer=window.setInterval(()=>time(Date.now()),1000);
    return ()=>clearInterval(timer);
  },[turn?.retryAt]);
  const live=turn?.mode==='live_ai';
  const savePayload=quickAnswerSavePayload(turn);
  const wait=Math.max(0,Math.ceil(((turn?.retryAt??0)-now)/1000));
  return <>
    <header><span><MathText text={item.text.startsWith('### 第 ')?item.text.split('\n',1)[0].slice(4):item.text}/></span><button ref={dismiss} className="icon-btn" aria-label="关闭快答" onClick={close}>×</button></header>
    {request ? <>
      <p>{request.plan.step
        ? <>会把题干、当前步骤和 {request.plan.excerptCount} 段相关原文发给 AI，不发整份资料。</>
        : <>会把选中的句子和 {request.plan.excerptCount} 段相关原文发给 AI，不发整份资料。</>}{includesNotes(request.plan)?'含你选中的笔记。':''}
        {readSettings().sendMode==='book'?'这本以后直接发，设置里可以改回每次问。':''}</p>
      <details><summary>看内容</summary>
        <p>{recipient(request.plan)}</p><p><MathText text={request.plan.sendQuestion}/></p>
        {request.plan.problem && <p><MathText text={request.plan.problem}/></p>}
        {request.plan.step && <div data-consent-step><b>当前题目与步骤</b><p><MathText text={request.plan.step}/></p></div>}
        {request.plan.background?.map((v,i)=><p key={i}><MathText text={v}/></p>)}
        {request.plan.requirements?.map((v,i)=><p key={i}>{v}</p>)}
        <Excerpts plan={request.plan}/>
        <p>另附艾老师固定的讲解规则。</p>
      </details>
      {request.plan.tooLarge&&<p>超出发送上限，请缩短选区。</p>}
      <footer><button className="btn" onClick={close}>取消</button>
        <button className="btn btn-primary" data-quick-send disabled={request.plan.tooLarge}
          onClick={()=>{request.resolve(true);setRequest(undefined)}}>发送</button></footer>
    </> : <>
      {!turn&&!failed&&<p data-quick-stream>{stream||'正在查找原句…'}</p>}
      {failed && <p>这次没有生成回答。</p>}
      {turn&&!live&&<>
        <p className="t-meta">{wait?'额度已用完，'+wait+' 秒后可再试':
          turn.notice?.endsWith('budget_exceeded')?'今日额度已用完，明天可再试':'没连上 AI，先看原句'}</p>
        {turn.hits.slice(0,3).map(h=><p key={h.index}><MathText text={h.text}/></p>)}
      </>}
      {live&&turn.verification&&<GroundedAnswer verification={turn.verification} hits={turn.hits}/>}
      {(failed||turn?.aborted)&&<p>没写完 <button className="btn-link" onClick={()=>retry(v=>v+1)}>重试</button></p>}
      <footer>
        <button disabled={!turn} data-quick-keep onClick={()=>{
          if(!turn)return;
          const inCoach=coachOn(readView(),ws.guide,ws.qaTurns.length>0);
          const tagged=promoteQuickTurn(ws,turn);
          mutateWs(prev=>prev.qaTurns.some(t=>t.id===tagged.id)?prev:{...prev,qaTurns:[...prev.qaTurns,tagged]});
          setDrawer(null);
          if(!inCoach)ensureTab('qa');
          close();
        }}>{coachOn(readView(),ws.guide,ws.qaTurns.length>0)?'留在这一节':'转入主对话'}</button>
        <button disabled={savePayload.disabled} data-quick-save onClick={()=>{
          if(!turn||savePayload.disabled)return;
          if(turn.mode!=='live_ai'){
             const original=turn.hits.find(h=>h.anchor);
             if(original?.anchor && savePicked({kind:'quote',id:turn.id,origin:'source',label:item.text,
               text:original.anchor.quote??original.text,anchor:original.anchor,chunkId:original.chunkId}))close();
             return;
           }
          if(savePicked({kind:'quote',id:turn.id,origin:'answer',label:item.text,text:savePayload.text,evidence:savePayload.evidence}))close();
        }}>记进笔记</button>
        {(live||!turn)&&<span className="t-meta">AI 生成</span>}
      </footer>
    </>}
  </>;
}
