import { useState, type ReactNode } from 'react';
import { contextRequest } from '../lib/qaContext';
import { uid } from '../lib/provenance';
import type { QaTurn } from '../lib/types';
import { useXunye } from '../state/XunyeContext';
import { MathText } from './MathText';

export function PhotoTurn({turn,children}:{turn:QaTurn;children:ReactNode}) {
  const {askPhoto,explainTurn,retryTurn,qaPending,mutateWs,showToast}=useXunye();
  const [edit,setEdit]=useState<string>();
  const problem=turn.problem!;
  const busy=!!qaPending;
  return <>
    <div className="photo-prompt" data-problem>
      <div className="t-meta">{problem.edited?'已改题面':'识别出的题面'}
        {edit===undefined && <button type="button" className="btn-link" disabled={busy}
          onClick={()=>setEdit(problem.text)}>改题面</button>}
      </div>
      {edit!==undefined ? <>
        <textarea autoFocus className="textarea" aria-label="改题面" value={edit}
          onChange={e=>setEdit(e.target.value)} rows={3} maxLength={2000}/>
        <button type="button" className="btn btn-sm" onClick={()=>setEdit(undefined)}>取消</button>
        <button type="button" className="btn btn-sm" disabled={busy||!edit.trim()} onClick={()=>{
          void askPhoto(turn.question,{turn,edit});setEdit(undefined);
        }}>重新解答 · 用 1 次</button>
      </> : <MathText text={problem.text}/>}
      {problem.work && <div><b>作答　</b><MathText text={problem.work}/></div>}
    </div>
    {turn.weakMatch && <div className="zero-hit" data-weak-match="true">
      <p>资料里没有直接写到</p>
      <button type="button" className="btn btn-sm" disabled={busy} onClick={()=>explainTurn(turn.id,true)}>不靠资料，直接问 AI</button>
    </div>}
    {turn.answer && <p className="t-meta" data-photo-origin>{turn.scope?.docIds.length
      ? '带编号的句子来自你的资料，其余是 AI 推导，请自己核对'
      : '没有对照资料，全部是 AI 推导，请自己核对'}</p>}
    {children}
    <div className="photo-follow">
      <button type="button" className="btn-link" disabled={busy} aria-pressed={!!turn.reviewPhoto} data-keep-photo
        onClick={()=>{
          const now=Date.now();
          mutateWs(prev=>({...prev,qaTurns:prev.qaTurns.map(t=>t.id===turn.id?{...t,reviewPhoto:t.reviewPhoto?undefined:true,
            masteredCount:t.reviewPhoto?undefined:0,masteredAt:undefined,mistakeAt:t.reviewPhoto?undefined:now}:t)}));
          showToast(turn.reviewPhoto?'已移出错题':'已收进「复习」里的图片错题');
        }}>{turn.reviewPhoto?'移出错题':'收进错题'}</button>
      {turn.aborted && !busy && <button className="btn btn-sm" type="button" data-qa-retry={turn.id}
        onClick={()=>void retryTurn(turn.id)}>继续解答 · 用 1 次</button>}
      <button type="button" className="btn-link" disabled={busy}
        onClick={()=>contextRequest({id:uid('problem'),kind:'quote',origin:'answer',problem:true,
          label:'题面',turnId:turn.id,text:problem.text})}>接着问这题</button>
    </div>
  </>;
}
