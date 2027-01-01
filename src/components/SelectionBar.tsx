import {useLayoutEffect, useEffect, useRef, useState} from 'react';
import {useXunye} from '../state/XunyeContext';
import { onboarding } from '../lib/onboarding';
import {popupPosition,readSelection,type Picked} from '../lib/selection';
import {readSettings} from '../lib/settings';
import {contextRequest} from '../lib/qaContext';
import {selectionBarActions} from '../lib/coachDesk';
import {HighlightControls} from './HighlightOverlay';
import {QuickAnswer} from './QuickAnswer';

export function SelectionBar({coachStep=false,hasLeftPane=false}:{coachStep?:boolean;hasLeftPane?:boolean}={}){
  const {ws,docs,chunks,activeNotebookId,qaPending,savePicked,quiz}=useXunye();
  const [pick,set]=useState<Picked|null>(null);
  const [quick,expand]=useState(false);
  const bar=useRef<HTMLDivElement>(null);
  const cache=useRef(new Map());
  const close=()=>{expand(false);set(null)};
  useEffect(()=>{close()},[ws.activeTabId,quiz]);
  useEffect(()=>{
    let timer=0,lastTouch=0;
    function show(touch:boolean){
      if(!readSettings().selection||quiz||quick||document.querySelector('dialog[open]'))return;
      set(readSelection(docs,chunks,ws.notes,ws.activeNoteId,ws.qaTurns,activeNotebookId,touch));
    }
    function pickStep(event:Event) {
      const {element,text,touch,keyboard}=(event as CustomEvent).detail??{};
      if (quiz || quick || document.querySelector('dialog[open]') || !(element instanceof HTMLElement) ||
        !element.closest('.qa-turn .grounded .qa-answer') || typeof text!=='string') return;
      clearTimeout(timer);
      const range=document.createRange(), selection=window.getSelection();
      if(!selection)return;
      range.selectNodeContents(element);
      selection.removeAllRanges();
      selection.addRange(range);
      const found=readSelection(docs,chunks,ws.notes,ws.activeNoteId,ws.qaTurns,activeNotebookId,!!touch);
      if(!found)return;
      const label=text.split('\n',1)[0].replace(/^### /,'');
      const trigger=keyboard?element.parentElement?.querySelector<HTMLElement>('[data-board-step]')??undefined:undefined;
      set({...found,step:true,trigger,item:{...found.item,text,label}});
      if(keyboard)requestAnimationFrame(()=>bar.current?.querySelector('button')?.focus({preventScroll:true}));
    }
    // 操作格式按钮会恢复文本选区，不能把撤销或重做当作新划词。
    const isControl=(e:Event)=>e.target instanceof Element&&e.target.closest('[data-board-step],.notes-toolbar,.note-heading,.note-footer');
    function mouse(e:MouseEvent){
      if(isControl(e))return;
      if(!bar.current?.contains(e.target as Node)&&Date.now()-lastTouch>600)show(matchMedia('(pointer:coarse)').matches);
    }
    function touch(e:TouchEvent){
      if(isControl(e))return;
      if(bar.current?.contains(e.target as Node))return;
      lastTouch=Date.now();clearTimeout(timer);
      timer=window.setTimeout(()=>show(true),300);
    }
    function key(e:KeyboardEvent){
      if(e.shiftKey&&e.key.startsWith('Arrow'))show(false);
    }
    function escape(e:KeyboardEvent){
      if(e.key==='Escape'&&pick){
        e.preventDefault();close();
        if(pick.trigger) {
          window.getSelection()?.removeAllRanges();
          pick.trigger.focus({preventScroll:true});
        }
      }
    }
    function outside(e:Event){
      if(bar.current?.contains(e.target as Node))return;
      if(e.type==='pointerdown')clearTimeout(timer);
      if(e.type==='scroll'){
        if(quick)return;
        // 别栏回到保存的位置，或选中之前发生的滚动刚刚派发，都不应撤销仍在原处的划词。
        if(pick?.item.origin==='source'){
          const selection=window.getSelection();
          if(selection?.rangeCount && !selection.isCollapsed) {
            const range=selection.getRangeAt(0);
            if(e.target instanceof Element && !e.target.contains(range.commonAncestorContainer))return;
            const now=range.getBoundingClientRect();
            if(Math.abs(now.top-pick.rect.top)<.5 && Math.abs(now.left-pick.rect.left)<.5)return;
          }
        }
      }
      close();
    }
    function clear(){
      if(!quick&&window.getSelection()?.isCollapsed&&!document.activeElement?.matches('.note-body'))set(null);
    }
    window.addEventListener('xunye:pick-step',pickStep);
    document.addEventListener('mouseup',mouse);
    document.addEventListener('touchend',touch);
    document.addEventListener('keyup',key);
    window.addEventListener('keydown',escape,true);
    window.addEventListener('scroll',outside,true);
    document.addEventListener('pointerdown',outside,true);
    document.addEventListener('selectionchange',clear);
    return ()=>{
      window.removeEventListener('xunye:pick-step',pickStep);
      clearTimeout(timer);document.removeEventListener('mouseup',mouse);
      document.removeEventListener('touchend',touch);document.removeEventListener('keyup',key);
      window.removeEventListener('keydown',escape,true);window.removeEventListener('scroll',outside,true);
      document.removeEventListener('pointerdown',outside,true);document.removeEventListener('selectionchange',clear);
    };
  },[docs,chunks,ws.notes,ws.activeNoteId,ws.qaTurns,activeNotebookId,pick,quick,quiz]);
  useLayoutEffect(()=>{
    const node=bar.current;
    if(!node||!pick)return;
    function place(){
      if(!node||!pick)return;
      if(innerWidth<=600&&quick||!quick&&pick.touch){
        const input=document.querySelector('.qa-inputbar')?.getBoundingClientRect();
        const tabs=document.querySelector('.mobile-tabs')?.getBoundingClientRect();
        const footer=pick.item.origin==='note' ? document.querySelector('.notes-page .note-footer')?.getBoundingClientRect() : undefined;
        const anchor=pick.step?input:footer;
        const r=anchor&&anchor.top>node.offsetHeight+20&&anchor.top<(tabs?.top??innerHeight)
          ? anchor : tabs??input;
        node.style.left='12px';node.style.top='auto';
        node.style.bottom=(quick?12:Math.max(12,innerHeight-(r?.top??innerHeight)+8))+'px';
      }else{
        const pos=popupPosition(pick.rect,node.offsetWidth,node.offsetHeight,innerWidth,innerHeight,!quick);
        node.style.left=pos.left+'px';node.style.top=pos.top+'px';node.style.bottom='auto';
      }
    }
    place();const observer=new ResizeObserver(place);observer.observe(node);
    window.addEventListener('resize',place);
    return ()=>{observer.disconnect();window.removeEventListener('resize',place)};
  },[quick,pick]);
  if(!pick)return null;
  const {item}=pick;
  function finish(restore=false){
    close();window.getSelection()?.removeAllRanges();
    if(restore && pick?.trigger?.isConnected)pick.trigger.focus({preventScroll:true});
  }
  const actions = selectionBarActions(coachStep, hasLeftPane, item.origin !== 'note');
  return <div ref={bar} className={quick?'quick-answer':'selection-bar'} role={quick?'dialog':'toolbar'}
    aria-label={quick?'展开讲讲':'划词操作'} data-touch={pick.touch||undefined} onMouseDown={e=>{if(!quick)e.preventDefault()}}>
    {quick?<QuickAnswer item={item} cache={cache.current} keyboard={!!pick.trigger} close={()=>finish(true)}/>:<>
      <HighlightControls onDone={()=>finish()}/>
      {actions.map(action => {
        if (action.kind === 'explain') {
          return <button key="explain" disabled={!!qaPending} data-tip={qaPending?'等这条回答写完':undefined} onClick={()=>{expand(true);onboarding.record('selection')}}>{action.label}</button>;
        }
        if (action.kind === 'save') {
          return <button key="save" data-save-picked onClick={()=>{if(savePicked(item)){onboarding.record('selection');finish()}}}>{action.label}</button>;
        }
        return <button key="ask" onClick={()=>{contextRequest(item);finish()}}>{action.label}</button>;
      })}
    </>}
  </div>
}
