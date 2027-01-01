import type {Doc,WorkspaceState} from './types.ts';

// 只有显式要求从示例起步的本地资料库才沿用首次预置；已有的资料和记录始终照常加载。
export function showSampleAtStartup(){
  try{return location.hostname==='127.0.0.1' && localStorage.getItem('xunye:examples-on-first-open')==='1'}
  catch{return false}
}
export function blankHome(ws:Pick<WorkspaceState,'qaTurns'|'notes'|'guide'>,docs:Doc[],examples=showSampleAtStartup()){
  return !examples && !docs.length && !ws.qaTurns.length && !ws.notes.length && !ws.guide;
}
export function followBlock(blocks:{start:number;end:number}[],start:number){
  return blocks.findIndex(block=>block.end>start);
}

// 一段很长的原文可能跨两节。公式节点显示后字符数会变，定位时仍按原始串的长度前进。
export function sectionLineTop(el:HTMLElement,offset:number) {
  if(offset<=0)return el.getBoundingClientRect().top;
  const visit=(node:Node):number|undefined=>{
    if(node instanceof HTMLElement && node.hasAttribute('data-math-source')){
      const length=node.dataset.mathSource?.length??0;
      if(offset<length)return node.getBoundingClientRect().top;
      offset-=length;
    }else if(node.nodeType===Node.TEXT_NODE){
      const length=node.textContent?.length??0;
      if(offset<length){
        const range=document.createRange();
        range.setStart(node,offset);range.setEnd(node,offset+1);
        const rect=range.getClientRects()[0];
        if(rect)return rect.top;
      }
      offset-=length;
    }else{
      for(const child of node.childNodes){
        const top=visit(child);
        if(top!==undefined)return top;
      }
    }
  };
  return visit(el)??el.getBoundingClientRect().top;
}
