import type {Doc,Chunk,QaTurn,SourceAnchorRef} from './types.ts';
import {createSourceAnchor,paragraphNumberAt} from './sourceAnchor.ts';
import {generatedLines} from './noteSource.ts';
import type {Note} from './types.ts';
import type {QaContextItem} from './qaContext.ts';
import type {QaOutgoingPlan} from './qaOutgoing.ts';

export type SelectionItem=Extract<QaContextItem,{kind:'quote'}>&{chunkId?:string|null;paragraphNo?:number|null;stemLabel?:string};
export const SELECTION_CONTAINER_SELECTOR='article.reader,.qa-turn .grounded .qa-answer,.qa-turn .v27-concept,.note-reading,.drill-stem,.coach-stem,.lesson-card,.drill-ladder,.drill-review';
export type Picked={item:SelectionItem;rect:DOMRect;touch:boolean;step?:true;trigger?:HTMLElement};
export interface QuickCallbacks{
  signal:AbortSignal;
  delta:(text:string)=>void;
  commit:(turn:QaTurn)=>void;
  ask:(plan:QaOutgoingPlan)=>Promise<boolean>;
}
export function popupPosition(r:Pick<DOMRect,'top'|'bottom'|'left'|'width'>,w:number,h:number,vw:number,vh:number,above:boolean){
  const top=r.top-h-8,bottom=r.bottom+8;
  const y=above?(top>=8?top:bottom):(bottom+h<=vh-8?bottom:top);
  const clamp=(v:number,max:number)=>Math.max(8,Math.min(v,max-8));
  return {left:clamp(r.left+r.width/2-w/2,vw-w),top:clamp(y,vh-h)};
}
export function readSelection(docs:Doc[],chunks:Chunk[],notes:Note[],noteId:string|null,turns:QaTurn[],book:string,touch:boolean):Picked|null{
  const id=crypto.randomUUID();
  const ta=document.activeElement;
  const note=notes.find(n=>n.id===noteId)??notes[0];
  if(ta instanceof HTMLTextAreaElement&&ta.matches('.note-body')&&note&&ta.selectionEnd>ta.selectionStart){
    const text=ta.value.slice(ta.selectionStart,ta.selectionEnd);
    if(text.trim().length<2)return null;
    return {touch,rect:ta.getBoundingClientRect(),item:{kind:'quote',id,origin:'note',noteId:note.id,label:text,text}};
  }
  const sel=window.getSelection();
  if(!sel||sel.isCollapsed||!sel.rangeCount)return null;
  const range=sel.getRangeAt(0);
  const container=(node:Node)=>(node instanceof Element?node:node.parentElement)?.closest<HTMLElement>(SELECTION_CONTAINER_SELECTOR);
  const region=container(range.startContainer);
  if(!region||region!==container(range.endContainer))return null;
  if(region.matches('article.reader')){
    const doc=docs.find(d=>d.id===region.dataset.sourceId);
    if(!doc)return null;
    const raw=readerSelection(doc,chunks,region,book,range);
    if(!raw)return null;
    return {touch,rect:range.getBoundingClientRect(),item:{kind:'quote',id,origin:'source',label:raw.text,...raw}};
  }
  const start=mathRoot(range.startContainer),end=mathRoot(range.endContainer);
  if(start)range.setStartBefore(start);
  if(end)range.setEndAfter(end);
  const fragment=range.cloneContents();
  fragment.querySelectorAll('.cite-wrap,.grounded-label,button,[aria-hidden=true]:not([data-math-source])').forEach(el=>el.remove());
  fragment.querySelectorAll<HTMLElement>('[data-math-source]').forEach(el=>el.replaceWith(el.dataset.mathSource??''));
  const text=(fragment.textContent??'').trim();
  if(text.length<2)return null;
  const rect=range.getBoundingClientRect();
  if(region.matches('.note-reading')&&note){
    const lines=generatedLines(note);
    const generated=[...lines].some(line=>line.length>1&&(line.includes(text)||text.includes(line)));
    return {touch,rect,item:{kind:'quote',id,origin:'note',text,label:text,noteId:note.id,generated}};
  }
  const turnId=region.closest<HTMLElement>('[data-qa-turn-id]')?.dataset.qaTurnId;
  const turn=turns.find(t=>t.id===turnId);
  if(!turn||turn.mode!=='live_ai')return null;
  const evidence:SourceAnchorRef[]=[];
  for(const el of region.querySelectorAll<HTMLElement>('[data-claim-id]')){
    if(!range.intersectsNode(el))continue;
    const claim=turn.verification?.items.find(c=>c.id===el.dataset.claimId);
    if(!claim||claim.incomplete||!['verified','cited'].includes(claim.status))continue;
    for(const ref of claim.evidence){
      const a=ref.anchor??turn.hits.find(h=>h.index===ref.index)?.anchor;
      if(a)evidence.push(a);
    }
  }
  const stemLabel = region.matches('.drill-stem')
    ? 'AI 编的题'
    : region.matches('.coach-stem')
      ? (region.dataset.stemOrigin === 'drill' ? 'AI 编的题' : turn.drill?.drill.own ? 'AI 编的例题' : '讲义例题')
      : region.matches('.lesson-card')
        ? '本节通式'
        : region.matches('.drill-ladder')
          ? '起手扶梯'
          : region.matches('.drill-review')
            ? 'AI 核对草稿'
            : undefined;
  return {touch,rect,item:{kind:'quote',id,origin:'answer',turnId,label:text,text,evidence,...(stemLabel?{stemLabel}:{})}};
}

function mathRoot(node: Node) {
  return (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-math-start]');
}

// KaTeX 的 MathML 和可见字形会重复 DOM 文字，整个节点只按定界符在内的源码长度计一次。
function sourceLength(node: Node): number {
  if (node instanceof HTMLElement && node.dataset.mathStart !== undefined) {
    return Number(node.dataset.mathEnd) - Number(node.dataset.mathStart);
  }
  if (node.nodeType === Node.TEXT_NODE) return node.textContent?.length ?? 0;
  return Array.from(node.childNodes).reduce((n, child) => n + sourceLength(child), 0);
}

function offsetWithinElement(root: Element, node: Node, offset: number, end = false): number {
  const formula = mathRoot(node);
  let current: Node = formula ?? node;
  let count = formula ? (end ? sourceLength(formula) : 0) :
    node.nodeType === Node.TEXT_NODE ? offset :
      Array.from(node.childNodes).slice(0, offset).reduce((n, child) => n + sourceLength(child), 0);
  while (current !== root && current.parentNode) {
    for (let prev = current.previousSibling; prev; prev = prev.previousSibling) count += sourceLength(prev);
    current = current.parentNode;
  }
  return count;
}


export function readerSelection(doc:Doc,chunks:Chunk[],article:HTMLElement,activeNotebookId:string,range:Range) {
    const startNode = range.startContainer;
    const endNode = range.endContainer;
    const startEl = (startNode.nodeType === 1 ? (startNode as Element) : startNode.parentElement)?.closest<HTMLElement>('[data-block-index]');
    const endEl = (endNode.nodeType === 1 ? (endNode as Element) : endNode.parentElement)?.closest<HTMLElement>('[data-block-index]');
    if (!startEl || !endEl || !article.contains(startEl) || !article.contains(endEl)) {

      return null;
    }
    const startBlockIdx = Number(startEl.dataset.blockIndex ?? '-1');
    const endBlockIdx = Number(endEl.dataset.blockIndex ?? '-1');
    const startBlock = doc.blocks[startBlockIdx];
    const endBlock = doc.blocks[endBlockIdx];
    if (!startBlock || !endBlock) {

      return null;
    }
    const startOffset = startEl.classList.contains('reader-cell')
      ? Number(startEl.dataset.blockOffset ?? '0')
      : 0;
    const endOffset = endEl.classList.contains('reader-cell')
      ? Number(endEl.dataset.blockOffset ?? '0')
      : 0;
    const localStart = startOffset + offsetWithinElement(startEl, startNode, range.startOffset);
    const localEnd = endOffset + offsetWithinElement(endEl, endNode, range.endOffset, true);
    let globalStart = startBlock.start + Math.min(Math.max(localStart, 0), startBlock.text.length);
    let globalEnd = endBlock.start + Math.min(Math.max(localEnd, 0), endBlock.text.length);
    if (globalEnd < globalStart) {
      const swap = globalStart;
      globalStart = globalEnd;
      globalEnd = swap;
    }
    const anchorRef =
      globalEnd > globalStart
        ? createSourceAnchor(doc, activeNotebookId, globalStart, globalEnd)
        : null;
    if (!anchorRef) {  return null; }
    const text = doc.readerText.slice(anchorRef.start, anchorRef.end);
    if (text.trim().length < 2) {  return null; }
    const firstFormula = mathRoot(startNode), lastFormula = mathRoot(endNode);
    if (firstFormula) range.setStartBefore(firstFormula);
    if (lastFormula) range.setEndAfter(lastFormula);
    const holderIdx = startBlockIdx;
    const c = chunks.find(
      x => x.docId === doc.id && x.start < anchorRef.end && x.end > anchorRef.start,
    );
    const paragraphNo = paragraphNumberAt(doc, holderIdx);
    return {text,chunkId:c?.id??null,paragraphNo,anchor:anchorRef};
}
