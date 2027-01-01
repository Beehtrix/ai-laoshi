import {useEffect,useRef,useState} from 'react';
import {useXunye} from '../state/XunyeContext';
import {courseBooks,getNotebookSnapshot,idbWriteNotebookSnapshot} from '../lib/db';
import {uniqueCourseName,canOpenListed,existingCourse,fetchPack,loadFeatured} from '../lib/packs';
import {waitForLibrary} from '../lib/libraryEngine';
import {readCoursePack} from '../lib/coursePack';
import {SERIES,slugFor,type PackSlug} from '../lib/courseIds';
import {applyScope,challengeWorkspace,parseTutorLink,scopeSelection,shareCourse,type TutorLink} from '../lib/tutorLinks';
import {writeView} from '../lib/view';
import {onboarding} from '../lib/onboarding';

export function CopyCourseLink({link,label,disabled=false}:{link:TutorLink;label:string;disabled?:boolean}){
  const [manual,setManual]=useState('');
  const [copied,done]=useState('');
  const url=shareCourse(location.href,link);
  async function copy(){
    try{await navigator.clipboard.writeText(url);done(url);setManual('')}
    catch{setManual(url)}
  }
  return <>
    <button type="button" className="btn-link share-course" disabled={disabled} onClick={copy} data-share={link.mode}>
      {copied===url?'链接已复制':label}
    </button>
    {manual===url&&!disabled&&<input className="input manual-course-link" readOnly aria-label="长按复制链接"
      value={manual} onFocus={e=>e.target.select()}/>}
  </>;
}
function ScopeDialog({pack,off,close}:{pack:PackSlug;off:string[];close:()=>void}){
  const {ws,docs,mutateWs,ensureTab,qaPending}=useXunye();
  const [skip,set]=useState(new Set(off));
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    const el=dialog.current!;
    el.showModal();return ()=>el.close();
  },[]);
  const guide=ws.guide;
  if(!guide||ws.study?.pack?.id!==SERIES[pack])return null;
  const toggle=(ids:string[],yes:boolean)=>{
    const next=new Set(skip);
    for(const id of ids)if(yes)next.delete(id);else next.add(id);
    set(next);
  };
  const chosen=guide.nodes.filter(n=>!skip.has(n.id)).length;
  function confirm(){
    if(!chosen||qaPending)return;
    mutateWs(prev=>applyScope(prev,[...skip]));
    ensureTab('qa');writeView('coach');close();
  }
  return <dialog ref={dialog} className="program-scope" aria-labelledby="scope-title" onCancel={close}>
    <header><h2 id="scope-title">这次考哪些？</h2>
      <button type="button" className="btn-link" onClick={close}>取消</button></header>
    <p>按老师给的范围勾选。没选的章节仍然保留，可以随时加回。</p>
    <div className="scope-parts">
      {docs.map(doc=>{
        const nodes=guide.nodes.filter(n=>n.spans[0]?.docId===doc.id);
        if(!nodes.length)return null;
        const count=nodes.filter(n=>!skip.has(n.id)).length;
        return <details key={doc.id} data-scope-chapter={doc.id}>
          <summary><label onClick={e=>e.stopPropagation()}>
            <input type="checkbox" checked={count===nodes.length} ref={e=>{if(e)e.indeterminate=count>0&&count<nodes.length}}
              onChange={e=>toggle(nodes.map(n=>n.id),e.target.checked)}/>
            <span>{doc.title.replace(/（[^）]*版）$/,'')}</span></label>
            <span className="mono">{count}/{nodes.length}</span>
          </summary>
          {nodes.map(n=><label key={n.id}><input type="checkbox" data-scope-section={n.id}
            checked={!skip.has(n.id)} onChange={e=>toggle([n.id],e.target.checked)}/>{n.title}</label>)}
        </details>;
      })}
    </div>
    <p aria-live="polite" data-scope-count>{chosen?'已选 '+chosen+' / '+guide.nodes.length+' 节。链接只含课名代号和范围。':'至少保留一节课。'}</p>
    <footer>
      <CopyCourseLink link={{pack,mode:'scope',off:[...skip]}} label="复制本班范围链接" disabled={!chosen}/>
      <button type="button" data-scope-confirm className="btn btn-primary" disabled={!chosen||!!qaPending} onClick={confirm}>就按这个来</button>
    </footer>
  </dialog>;
}

export function ScopeButton(){
  const {ws}=useXunye();
  const [open,setOpen]=useState(false);
  const pack=slugFor(ws.study?.pack?.id);
  if(!pack||!ws.guide)return null;
  return <>
    <button className="btn-link scope-launch" data-scope-open onClick={()=>setOpen(true)}>按老师的范围选章节</button>
    {open&&<ScopeDialog pack={pack} off={ws.learn?.scope?.off??[]} close={()=>setOpen(false)}/>}
  </>;
}

// 入口只认识本机发布的两个课包，链接不能指定文件路径，也不能携带题目和答案。
export function CourseLinkEntry(){
  const {ready,server,notebooks,activeNotebookId,ws,docs,chunks,mutateWs,notebookSwitching,switchNotebook,showToast,ensureTab}=useXunye();
  const started=useRef(false);
  const [arrival,arrive]=useState<{id:string;link:TutorLink}>();
  const [scope,preview]=useState<{id:string;pack:PackSlug;off:string[]}>();
  useEffect(()=>{
    if(started.current||!ready||notebookSwitching)return;
    started.current=true;
    const url=new URL(location.href);
    if(!url.searchParams.has('pack'))return;
    const search=url.search;
    for(const key of ['pack','mode','step','off','conv'])url.searchParams.delete(key);
    history.replaceState(history.state,'',url);
    async function receive(){
      const link=parseTutorLink(search);
      if(!link)return;
      const entry=(await loadFeatured()).find(p=>p.id===SERIES[link.pack]);
      if(!entry)throw Error('没有找到这门课，先从首页选课吧。');
      const file=await fetchPack(entry);
      const view=readCoursePack(await file.text());
      if(!canOpenListed(file,view,[])||!view.workspace.guide)throw Error('这门课暂未通过校验，请稍后重试。');
      if(link.mode==='scope')scopeSelection(view.workspace.guide,link.off);
      else challengeWorkspace(view,link);
      await waitForLibrary();
      const books=await courseBooks();
      const saved=existingCourse(books,entry.id,activeNotebookId);
      const course=saved&&(saved.rev??0)<entry.rev?view:undefined;
      let target=saved?.id;
      if(saved&&!course){
        const snapshot=await getNotebookSnapshot(saved.id);
        if(!snapshot.workspace.guide)throw Error('没有找到学习路线');
        if(link.mode==='challenge')challengeWorkspace(snapshot,link);
        else scopeSelection(snapshot.workspace.guide,link.off);
      }
      if(!target){
        if(link.mode==='challenge')view.workspace=challengeWorkspace(view,link);
        view.notebook.name=uniqueCourseName(view.notebook.name,books);
        await idbWriteNotebookSnapshot({...view,cacheKeys:[]},{activate:false});
        onboarding.record('material');
        target=view.notebook.id;
      }
      if(course||target!==activeNotebookId)await switchNotebook(target,{announce:false,course});
      arrive({id:target,link});
    }
    void receive().catch(()=>showToast('课程链接无法使用。请从首页重新选择课程，原有学习本会保留。'));
  },[ready,server.courseAccess,notebookSwitching,notebooks,activeNotebookId,switchNotebook,showToast]);
  useEffect(()=>{
    if(!arrival||notebookSwitching)return;
    const {id,link}=arrival;
    arrive(undefined);
    if(id!==activeNotebookId||!ws.guide||ws.study?.pack?.id!==SERIES[link.pack]){
      showToast('没有切换课程，原学习本已保留。');return;
    }
    try{
      if(link.mode==='challenge'){
        const next=challengeWorkspace({workspace:ws,notebook:{id},docs,chunks},link);
        mutateWs(()=>next);
        ensureTab('qa');writeView('coach');
      }else preview({id,pack:link.pack,off:scopeSelection(ws.guide,link.off)});
    }catch{showToast('这节课有更新，请重新选择。')}
  },[arrival,notebookSwitching,activeNotebookId,ws,docs,chunks,mutateWs,ensureTab,showToast]);
  return scope&&scope.id===activeNotebookId?
    <ScopeDialog pack={scope.pack} off={scope.off} close={()=>preview(undefined)}/>:null;
}
