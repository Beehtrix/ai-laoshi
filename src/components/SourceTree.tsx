import {unfiled} from '../lib/organize';
import {contextRequest} from '../lib/qaContext';
import {NoteSources} from './NoteSources';
import { importDirectory } from '../lib/folderImport';
import {useEffect, useRef, useState, type ReactNode, type PointerEvent, type KeyboardEvent} from 'react';
import {useXunye} from '../state/XunyeContext';
import type {Doc} from '../lib/types';
import {descendants, folderDocs, moveSource, naturalOrder, normalizeSourceTree, sourcePath, withoutFolder, type SourceTree as Tree} from '../lib/sourceTree';
import { IconCheck, IconChevronRight } from './Icons';

type Item = {kind:'doc'|'folder';id:string};
type Menu = Item & {x:number;y:number;move?:boolean;remove?:boolean};
const unique = () => 'folder-'+crypto.randomUUID();

export function SourceTree({renderDoc, open, remove, add, scope, list, onScroll}: {
  renderDoc:(doc:Doc,menu:ReactNode,events:React.HTMLAttributes<HTMLLIElement>)=>ReactNode;open:(id:string)=>void;remove:(doc:Doc)=>void;
  add:ReactNode;scope:ReactNode;list:React.RefObject<HTMLDivElement>;onScroll:()=>void;
}) {
  const {ws,docs,mutateWs,removeDoc,activeNotebookId,showToast,viewport,importing,server,qaPending,setDrawer,ensureTab}=useXunye();
  const tree=normalizeSourceTree(ws.sourceTree);
  const change=(fn:(t:Tree)=>Tree)=>mutateWs(prev=>({...prev,sourceTree:fn(normalizeSourceTree(prev.sourceTree))}));
  const [menu,setMenu]=useState<Menu|null>(null);
  const [adding,setAdding]=useState(false);
  const [editing,setEditing]=useState<string>();
  const popup=useRef<HTMLDivElement>(null);
  const addRef=useRef<HTMLDivElement>(null);
  const editCancel=useRef(false);
  const drag=useRef<{item:Item;x:number;y:number;active:boolean;target?:string|null;frame?:number}>();
  const suppress=useRef(false);
  const [over,setOver]=useState<string|null>();
  const active=useRef(activeNotebookId);active.current=activeNotebookId;
  function close(){setAdding(false);setMenu(null)}
  useEffect(()=>{
    function outside(e:Event){
      if(!popup.current?.contains(e.target as Node)&&!addRef.current?.contains(e.target as Node)) close();
    }
    const key=(e:globalThis.KeyboardEvent)=>{if(e.key==='Escape')close()};
    document.addEventListener('pointerdown',outside,true);
    document.addEventListener('keydown',key,true);
    return ()=>{
      document.removeEventListener('pointerdown',outside,true);
      document.removeEventListener('keydown',key,true);
      if(drag.current?.frame)cancelAnimationFrame(drag.current.frame);
    };
  },[]);
  useEffect(()=>{popup.current?.querySelector('button')?.focus({preventScroll:true})},[menu]);
  function edit(id:string){editCancel.current=false;setEditing(id);close()}
  function create(parentId:string|null){
    const id=unique();
    change(t=>({...t,folders:[...t.folders,{id,parentId,name:'新建文件夹'}],closed:t.closed?.filter(x=>x!==parentId)}));
    edit(id);
  }
  function show(item:Item,el:Element){
    const r=el.getBoundingClientRect();
    setAdding(false);
    setMenu({...item,x:Math.max(8,Math.min(r.left,innerWidth-236)),y:Math.max(8,Math.min(r.bottom+3,innerHeight-302))});
  }
  function move(item:Item,target:string|null){
    change(t=>moveSource(t,item.kind,item.id,target));close();
  }
  function start(e:PointerEvent,item:Item){
    if(e.button!==0||e.pointerType==='touch'||(e.target as HTMLElement).closest('.tree-options,.tree-more,input,[role=checkbox],.doc-legacy'))return;
    drag.current={item,x:e.clientX,y:e.clientY,active:false};
    suppress.current=false;
  }
  function motion(e:PointerEvent<HTMLDivElement>){
    const current=drag.current, root=list.current;
    if(!root||!current||!(e.buttons&1))return;
    if(!current.active){
      if(Math.hypot(current.x-e.clientX,current.y-e.clientY)<=6)return;
      current.active=true;
    }
    if(!root.hasPointerCapture(e.pointerId))root.setPointerCapture(e.pointerId);
    const x=e.clientX,y=e.clientY;
    if(current.frame)cancelAnimationFrame(current.frame);
    function tick(){
      if(!root||!current||drag.current!==current)return;
      const r=root.getBoundingClientRect();
      const inside=x>=r.left&&x<=r.right&&y>=r.top&&y<=r.bottom;
      const dest=document.elementFromPoint(x,y)?.closest<HTMLElement>('[data-folder-id]');
      current.target=inside ? dest?.dataset.folderId??null : undefined;
      setOver(current.target);
      const step=y<r.top+28?-9:y>r.bottom-28?9:0;
      if(inside&&step){root.scrollTop+=step;current.frame=requestAnimationFrame(tick)}
    }
    tick();
  }
  function end(cancel=false){
    const current=drag.current;drag.current=undefined;
    if(current?.frame)cancelAnimationFrame(current.frame);
    if(current?.active&&!cancel){
      suppress.current=true;
      setTimeout(()=>{suppress.current=false},0);
      if(current.target!==undefined)move(current.item,current.target);
    }
    setOver(undefined);
  }
  const toggle=(id:string,hide:boolean)=>change(t=>({...t,closed:hide?[...new Set([...(t.closed??[]),id])]:(t.closed??[]).filter(x=>x!==id)}));
  function keys(e:KeyboardEvent,item:Item){
    if((e.target as HTMLElement).matches('input'))return;
    if(e.key==='ContextMenu'||e.key==='F10'&&e.shiftKey){e.preventDefault();show(item,e.currentTarget);return}
    if(item.kind!=='folder')return;
    if(e.key==='F2'){e.preventDefault();edit(item.id)}
    if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();toggle(item.id,e.key==='ArrowLeft')}
  }
  function more(item:Item,doc?:Doc){
    return <>
      <button className="tree-more" aria-label="更多操作" aria-haspopup="menu" type="button"
        onClick={e=>show(item,e.currentTarget)}>…</button>
      {doc && <div hidden={menu?.kind!=='doc'||menu.id!==doc.id} className="popover tree-options" role="menu"
        {...(menu?.kind==='doc'&&menu.id===doc.id?{ref:popup,'data-row-menu':true}:{})}
        style={{position:'fixed',top:menu?.y,left:menu?.x}}>
        {menu?.move?destinations(menu):<>
          <button className="menu-item" onClick={()=>{close();contextRequest({kind:'source',id:unique(),docIds:[doc.id],label:doc.title})}}>加入对话</button>
          <button className="menu-item" onClick={()=>{close();open(doc.id)}}>打开原文</button>
          <button className="menu-item" onClick={()=>setMenu(m=>m&&({...m,move:true}))}>移动到…</button>
          <button className="menu-item doc-remove" aria-label={`移除《${doc.title}》`} type="button" onClick={()=>{close();remove(doc)}}>移除</button>
        </>}
      </div>}
    </>;
  }
  const row=(item:Item)=>({
    onPointerDown:(e:PointerEvent)=>start(e,item),
    onKeyDown:(e:KeyboardEvent)=>keys(e,item),
    onContextMenu:(e:React.MouseEvent)=>{e.preventDefault();show(item,e.currentTarget)},
  });
  const render=(doc:Doc)=>{
    const item={kind:'doc' as const,id:doc.id};
    return renderDoc(doc,more(item,doc),row(item));
  };
  function branch(parentId:string|null, depth=0):ReactNode {
    const folders=tree.folders.filter(f=>f.parentId===parentId).sort((a,b)=>naturalOrder(a.name,b.name));
    const files=docs.filter(d=>(tree.place[d.id]??null)===parentId);
    const examples=parentId?[]:files.filter(d=>d.source==='demo');
    const local=parentId?files.sort((a,b)=>naturalOrder(a.title,b.title)):files.filter(d=>d.source!=='demo');
    return <ul className="doc-items">
      {folders.map(f=>{
        const ids=folderDocs(tree,f.id,docs);
        const count=ids.filter(id=>ws.checkedDocIds.includes(id)).length;
        const checked=!!count&&count===ids.length;
        const closed=tree.closed?.includes(f.id);
        const item:Item={kind:'folder',id:f.id};
        return <li key={f.id} data-folder-id={f.id}>
          <div className={'tree-row'+(over===f.id?' drop-here':'')} {...row(item)}>
            {editing===f.id ? <input maxLength={40} autoFocus defaultValue={f.name} aria-label="文件夹名称"
              onFocus={e=>{e.target.select();e.target.scrollIntoView({block:'nearest'})}}
              onKeyDown={e=>{
                if(e.nativeEvent.isComposing)return;
                if(e.key==='Escape'||e.key==='Enter'){
                  e.preventDefault();e.stopPropagation();editCancel.current=e.key==='Escape';e.currentTarget.blur();
                }
              }} onBlur={e=>{
                const name=e.target.value.trim();
                if(!editCancel.current&&name)change(t=>({...t,folders:t.folders.map(v=>v.id===f.id?{...v,name}:v)}));
                setEditing(undefined);
              }}/> :
              <button type="button" className="tree-name" aria-expanded={!closed} onClick={()=>toggle(f.id,!closed)}>
                <span aria-hidden="true"><span style={{display:"flex",transform:closed?undefined:"rotate(90deg)"}}><IconChevronRight size={16}/></span></span><span className="ellipsis">{f.name}</span>
                {closed&&<small>{ids.length}</small>}
              </button>}
            {more(item)}
            <button type="button" className="checkbox-hit" role="checkbox" aria-label={'勾选《'+f.name+'》'}
              aria-checked={checked?true:count?'mixed':false} disabled={!ids.length}
              onClick={()=>mutateWs(prev=>({...prev,checkedDocIds:checked?prev.checkedDocIds.filter(id=>!ids.includes(id)):
                [...new Set([...prev.checkedDocIds,...ids])]}))}>
              <span className={'checkbox-box'+(count?' is-checked':'')}>{checked?<IconCheck size={12}/>:count?'−':null}</span>
            </button>
          </div>
          {!closed && <div style={{paddingLeft:depth<4?16:0}}>{branch(f.id,depth+1)}</div>}
        </li>
      })}
      {!!examples.length&&!!local.length&&<li className="doc-group-head t-meta" data-doc-group="other">我的资料</li>}
      {local.map(render)}
      {!!examples.length&&!!(folders.length||local.length)&&<li className="doc-group-head t-meta" data-doc-group="preset">示例资料</li>}
      {examples.map(render)}
    </ul>;
  }
  function destinations(menu:Menu){return (<>
        <button className="menu-item" onClick={()=>move(menu,null)}>最外层</button>
        {tree.folders.filter(f=>menu.kind!=='folder'||!descendants(tree,menu.id).has(f.id)).map(f=>
          <button key={f.id} className="menu-item" onClick={()=>move(menu,f.id)}>{sourcePath(tree,f.id)}</button>)}
      </>)}
  const ids=menu?.kind==='folder'?folderDocs(tree,menu.id,docs):[];
  return <>
    <div className="tree-add" ref={addRef}>
      {add}
      {viewport.width>600&&<input type="file" {...{webkitdirectory:''}} hidden data-folder-picker
        onChange={e=>{if(e.target.files?.length)importDirectory(Array.from(e.target.files));e.target.value=''}}/>}
      <button className="tree-open" aria-label="添加方式" aria-expanded={adding} onClick={()=>setAdding(v=>!v)}><span style={{transform:"rotate(90deg)"}}><IconChevronRight size={16}/></span></button>
      {adding && <div className="popover tree-options">
        {viewport.width>600&&<button className="menu-item" disabled={importing} onClick={()=>{
          close();addRef.current?.querySelector<HTMLInputElement>('[data-folder-picker]')?.click();
        }}>选择文件夹</button>}
        <button type="button" className="menu-item" onClick={()=>create(null)}>新建文件夹</button>
        {unfiled(docs,tree).length>=4 && <button className="menu-item" data-organize
          disabled={!server.connected||!!qaPending} data-tip={!server.connected?'连上 AI 后可用':undefined}
          onClick={()=>{close();setDrawer(null);window.dispatchEvent(new Event('xunye:organize'))}}>让 AI 建议归类</button>}
      </div>}
    </div>
    {scope}
    <div className={'doc-list'+(over===null?' drop-here':'')} ref={list} onScroll={onScroll}
      onPointerMove={motion} onPointerUp={()=>end()} onPointerCancel={()=>end(true)} onLostPointerCapture={e=>{if(!(e.buttons&1))end(true)}}
      onClickCapture={e=>{if(suppress.current){e.preventDefault();e.stopPropagation()}}}>
      {!docs.length&&!tree.folders.length&&<div className="emptystate"><p>点“添加资料”导入讲义、笔记或表格。</p></div>}
      {branch(null)}
      <NoteSources/>
    </div>
    {menu?.kind==='folder' && <div className="popover tree-options" data-row-menu ref={popup} role="menu" style={{position:'fixed',top:menu.y,left:menu.x}}>
      {menu.move ? destinations(menu) : menu.remove ? <>
        <button className="menu-item" onClick={()=>{change(t=>withoutFolder(t,menu.id));close()}}>只删文件夹</button>
        {!!ids.length&&<button className="menu-item" onClick={async()=>{
          close();
          for(const id of ids) {if(active.current!==activeNotebookId)return;await removeDoc(id)}
          if(active.current!==activeNotebookId)return;
          change(t=>withoutFolder(t,menu.id,true));
        }}>连同 {ids.length} 份资料一起移除</button>}
      </> : <>
        <>
          <button className="menu-item" disabled={!ids.length} onClick={()=>{close();contextRequest({kind:'source',id:unique(),docIds:[],folderId:menu.id,label:tree.folders.find(f=>f.id===menu.id)!.name})}}>加入对话</button>
          <button className="menu-item" disabled={!ids.length||!!qaPending} onClick={()=>{
            close();setDrawer(null);mutateWs(prev=>({...prev,checkedDocIds:ids,checkedNoteIds:[]}));
            ensureTab('qa');requestAnimationFrame(()=>window.dispatchEvent(new Event('xunye:start-guide')));
          }}>带我学这个文件夹</button>
          <button className="menu-item" onClick={()=>create(menu.id)}>新建子文件夹</button>
          <button className="menu-item" onClick={()=>edit(menu.id)}>重命名</button>
        </>
        <button className="menu-item" onClick={()=>setMenu({...menu,move:true})}>移动到…</button>
        <button className="menu-item" onClick={()=>setMenu({...menu,remove:true})}>删除</button>
      </>}
    </div>}
  </>;
}
