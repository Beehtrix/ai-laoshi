import {contextRequest} from '../lib/qaContext';
import {useEffect,useState} from 'react';
import {useXunye} from '../state/XunyeContext';
import {noteSource,showNote} from '../lib/noteSource';
import {IconCheck} from './Icons';

export function NoteSources(){
  const {ws,mutateWs}=useXunye();
  const [menu,setMenu]=useState('');
  useEffect(()=>{
    const close=()=>setMenu('');
    window.addEventListener('blur',close);
    return ()=>window.removeEventListener('blur',close);
  },[]);
  if(!ws.notes.length)return null;
  return <ul className="doc-items" data-note-sources-list>
    <li className="doc-group-head t-meta" data-doc-group="notes">我的笔记</li>
    {ws.notes.map(n=>{
      const usable=!!noteSource(n);
      const hint=usable?'把这篇笔记作为问答来源':n.body.trim()?'这篇都是 AI 生成的，不能当来源':'还没有写内容';
      const checked=usable&&ws.checkedNoteIds?.includes(n.id);
      const toggle=()=>mutateWs(prev=>({...prev,checkedNoteIds:checked?(prev.checkedNoteIds??[]).filter(id=>id!==n.id):[...prev.checkedNoteIds??[],n.id]}));
      const open=()=>{setMenu('');showNote(n.id)};
      return <li key={n.id} className="tree-row" data-note-row={n.id}
        onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))setMenu('')}}
        onKeyDown={e=>{
          if(e.key==='Escape')setMenu('');
          if(e.key==='ContextMenu'||e.shiftKey&&e.key==='F10'){e.preventDefault();setMenu(n.id)}
        }} onContextMenu={e=>{e.preventDefault();e.currentTarget.querySelector('button')?.focus();setMenu(n.id)}}>
        <button className="tree-name" onClick={open}><span>✎</span><span>{n.title||'未命名笔记'}</span></button>
        <button className="tree-more" aria-label="笔记操作" onClick={()=>setMenu(menu===n.id?'':n.id)}>…</button>
        <button className="checkbox-hit" role="checkbox" aria-label={hint} data-tip={hint} aria-checked={!!checked} disabled={!usable} onClick={toggle}>
          <span className={'checkbox-box'+(checked?' is-checked':'')}>{checked&&<IconCheck size={12}/>}</span>
        </button>
        {menu===n.id&&<div className="popover tree-options">
          <button className="menu-item" disabled={!usable} onClick={()=>{setMenu('');contextRequest({kind:'source',id:crypto.randomUUID(),docIds:[],noteId:n.id,label:n.title||'笔记'})}}>加入对话</button>
          <button className="menu-item" onClick={open}>打开</button></div>}
      </li>
    })}
  </ul>;
}
