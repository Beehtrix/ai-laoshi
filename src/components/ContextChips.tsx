import {useEffect} from 'react';
import { useXunye } from '../state/XunyeContext';
import {addContext,questionScope,type QaContextItem} from '../lib/qaContext';
import {createSourceAnchor} from '../lib/sourceAnchor';
import {showNote} from '../lib/noteSource';

export function useContextActions(){
  const {ws,docs,mutateWs,setDrawer,ensureTab,showToast}=useXunye();
  useEffect(()=>{
    const add=(event:Event)=>{
      const item=(event as CustomEvent<QaContextItem>).detail;
      const change=addContext(ws.qaContext??[],item,ws.sourceTree,docs);
      if(change.error)return showToast(change.error);
      mutateWs(prev=>({...prev,qaContext:change.items}));
      setDrawer(null);ensureTab('qa');
      requestAnimationFrame(()=>document.querySelector<HTMLElement>('.qa-textarea')?.focus());
    };
    window.addEventListener('xunye:add-context',add);
    return ()=>window.removeEventListener('xunye:add-context',add);
  },[docs,ws,mutateWs,setDrawer,ensureTab,showToast]);
}
export function ContextChips(){
  const {ws,docs,activeNotebookId,mutateWs,viewport,openSourceAnchor,openReader,setDrawer,backToList,showToast}=useXunye();
  if(!ws.qaContext?.length)return null;
  function remove(id:string){
    mutateWs(prev=>({...prev,qaContext:prev.qaContext?.filter(q=>q.id!==id)}));
    requestAnimationFrame(()=>document.querySelector<HTMLElement>('.qa-textarea')?.focus());
  }
  function jump(item:QaContextItem){
    if(item.kind==='quote'){
      if(item.origin==='answer'){
        document.querySelector('[data-qa-turn-id="'+CSS.escape(item.turnId??'')+'"]')?.scrollIntoView({block:'center'});
      }else if(item.noteId)showNote(item.noteId,item.text);
      else if(item.anchor){
        const d=docs.find(doc=>doc.id===item.anchor?.sourceId);
        if(!d)return showToast('资料已移除');
        if(questionScope(ws,docs,activeNotebookId,undefined,[item]).blocked){
          const start=d.readerText.indexOf(item.text);
          if(start<0||d.readerText.indexOf(item.text,start+1)>=0){
            openReader(d.id);showToast('请在新版原文中重新选择');return;
          }
          const anchor=createSourceAnchor(d,activeNotebookId,start,start+item.text.length)!;
          mutateWs(prev=>({...prev,qaContext:prev.qaContext?.map(q=>q.id===item.id?{...item,anchor}:q)}));
          openSourceAnchor(anchor);
        }else openSourceAnchor(item.anchor);
      }
      return;
    }
    backToList();
    if(viewport.width<870)setDrawer('left');
    const id=item.folderId??item.noteId??item.docIds[0];
    mutateWs(prev=>({...prev,panels:{...prev.panels,left:true,focus:false},
      ...(prev.sourceTree?{sourceTree:{...prev.sourceTree,closed:[]}}:{})}));
    requestAnimationFrame(()=>{
      const key=item.folderId?'folder-id':item.noteId?'note-row':'doc-id';
      const node=document.querySelector<HTMLElement>('[data-'+key+'="'+CSS.escape(id)+'"]');
      node?.scrollIntoView({block:'center'});node?.classList.add('drop-here');
      setTimeout(()=>node?.classList.remove('drop-here'),1200);
    });
  }
  return <div className="context-chips">{ws.qaContext.map(item=>{
    const error=questionScope(ws,docs,activeNotebookId,undefined,[item]).blocked;
    return <div key={item.id} data-context={item.kind} tabIndex={0} onKeyDown={e=>{
      if(e.key==='Delete'&&!e.nativeEvent.isComposing){e.preventDefault();remove(item.id)}
    }}>
      <button type="button" onClick={()=>jump(item)} data-tip={item.label}>
        {item.kind==='quote'?'☰ ':'› '}{error||item.label}
      </button>
      <button type="button" aria-label="移除上下文" onClick={()=>remove(item.id)}>×</button>
    </div>;
  })}</div>;
}
