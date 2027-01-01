import {useEffect,useRef,useState} from 'react';
import {useXunye} from '../state/XunyeContext';
import {requestChatStream,fetchServerStatus} from '../lib/api';
import {unfiled,organizeRequest,parseSuggestions,applySuggestions,type Suggestion} from '../lib/organize';
import type {SourceTree} from '../lib/sourceTree';

export function OrganizeDialog(){
  const {server,ws,docs,chunks,mutateWs,showToast,requestQaConsent,qaPending,activeNotebookId,directQa,refreshServerStatus}=useXunye();
  const [rows,setRows]=useState<Suggestion[]>([]);
  const [busy,setBusy]=useState(false);
  const [undo,setUndo]=useState<{count:number;before?:SourceTree;after?:SourceTree}>();
  const ref=useRef<HTMLDialogElement>(null);
  const active=useRef<AbortController>();
  const live=useRef({ws,docs,server});live.current={ws,docs,server};
  useEffect(()=>()=>active.current?.abort(),[activeNotebookId]);
  useEffect(()=>{
    const run=async()=>{
      if(active.current||qaPending||!server.connected||!server.model)return;
      const files=unfiled(docs,ws.sourceTree);
      if(files.length<4)return;
      const controller=new AbortController();
      const signal=controller.signal;
      active.current=controller;
      try {
        if(directQa){
          const fresh=await fetchServerStatus();
          if(signal.aborted)return;
          if(!fresh.connected||fresh.model!==server.model){
            await refreshServerStatus();
            return showToast('连接或接收模型已变，请重新确认');
          }
        }
        const id=crypto.randomUUID();
        const plan=await requestQaConsent(organizeRequest(files,chunks,server.model,id));
        if(!plan||signal.aborted||plan.tooLarge)return;
        if(live.current.server.model!==plan.model)return showToast('接收模型已变，请重新确认');
        setBusy(true);
        const response=await requestChatStream(plan.payload,{requestId:id,model:plan.model,signal});
        if(signal.aborted)return;
        const parsed=response.status==='completed'?parseSuggestions(response.text,files):[];
        if(!parsed.length)return showToast('这次没给出可用的建议');
        const available=parsed.filter(r=>!live.current.ws.sourceTree?.place[r.id]);
        if(!available.length)return showToast('可归类的资料已经移走');
        setRows(available);
      }catch{if(!signal.aborted)showToast('这次没给出可用的建议')}
      finally{active.current=undefined;setBusy(false)}
    };
    window.addEventListener('xunye:organize',run);
    return ()=>window.removeEventListener('xunye:organize',run);
  },[ws,docs,chunks,qaPending,server,directQa,refreshServerStatus,requestQaConsent,showToast]);
  const open=!!rows.length;
  useEffect(()=>{if(open)ref.current?.showModal()},[open]);
  useEffect(()=>{
    if(!undo)return;
    const timeout=setTimeout(()=>setUndo(undefined),7000);
    return ()=>clearTimeout(timeout);
  },[undo]);
  if(busy)return <div className="popover folder-progress">正在归类… <button className="btn" onClick={()=>active.current?.abort()}>停止</button></div>;
  if(!open)return undo&&ws.sourceTree===undo.after?<div className="popover folder-progress">已归类 {undo.count} 份
    <button className="btn" data-undo-organize onClick={()=>{
      mutateWs(prev=>prev.sourceTree===undo.after?{...prev,sourceTree:undo.before}:prev);
      setUndo(undefined);
    }}>撤销</button></div>:null;
  return <dialog className="public-dialog" ref={ref} data-organize-preview aria-label="归类建议" onCancel={()=>setRows([])}>
    <h2>归类建议 · AI 生成</h2>
    {rows.map(row=><label key={row.id} className="organize-row">
      <input type="checkbox" checked={row.checked} onChange={()=>setRows(rows.map(r=>r===row?{...r,checked:!r.checked}:r))}/>
      <span>{row.title}</span><span>{row.name}</span>
    </label>)}
    <div className="guide-actions">
      <button className="btn" onClick={()=>setRows([])}>取消</button>
      <button className="btn btn-primary" disabled={!rows.some(r=>r.checked)} onClick={()=>{
        const {tree,count}=applySuggestions(ws.sourceTree,docs,rows);
        if(count){setUndo({before:ws.sourceTree,after:tree,count});mutateWs(prev=>({...prev,sourceTree:tree}))}
        setRows([]);
      }}>应用归类</button>
    </div>
  </dialog>;
}
