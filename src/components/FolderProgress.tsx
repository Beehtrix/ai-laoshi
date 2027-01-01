import {useEffect,useRef,useState} from 'react';
import {useXunye} from '../state/XunyeContext';
import {folderEvent,FolderBatch,readFolderEntries,selectedPaths} from '../lib/folderImport';
export function FolderProgress() {
  const {activeNotebookId,importFiles,importing,showToast,importConflict,cancelImportConflict}=useXunye();
  const job=useRef<FolderBatch>();
  const [progress,setProgress]=useState('');
  const [summary,setSummary]=useState<{text:string;reasons:string[]}>();
  useEffect(()=>()=>{ if(job.current)job.current.stopped=true;job.current=undefined },[activeNotebookId]);
  useEffect(()=>{
    const run=async(event:Event)=>{
      if(job.current||importing)return;
      const batch=new FolderBatch();
      job.current=batch;
      setSummary(undefined);
      try {
        const input=(event as CustomEvent<FileSystemEntry[]|File[]>).detail;
        const items=input[0]&&'isDirectory' in input[0]?await readFolderEntries(input as FileSystemEntry[],batch.failed):selectedPaths(input as File[]);
        if(job.current!==batch)return;
        if(items.length>300)return showToast('一次最多导入 300 份，请分批选择。');
        if(items.length>60&&!window.confirm('将导入 '+items.length+' 份资料，继续吗？'))return;
        for(const {file,dirs} of items)batch.dirs.set(file,dirs);
        batch.total=items.length;
        batch.changed=()=>setProgress('正在导入 '+batch.current+'/'+items.length);
        await importFiles(items.map(i=>i.file),undefined,batch);
        if(job.current!==batch)return;
        const skipped=items.length-batch.success;
        setSummary({text:(batch.stopped?'已停止 · ':'')+'导入 '+batch.success+' 份，'+skipped+' 份没导入',
          reasons:[...batch.failed,...(batch.stopped?['剩余文件已停止导入']:[])]});
      } finally {if(job.current===batch){job.current=undefined;setProgress('')}}
    };
    window.addEventListener(folderEvent,run);
    return ()=>window.removeEventListener(folderEvent,run);
  },[activeNotebookId,importFiles,importing,showToast]);
  if(importConflict&&job.current)return null;
  if (!progress&&!summary)return null;
  return <div className="popover folder-progress" role="status">
    {progress?<>{progress}<button type="button" className="btn" onClick={()=>{if(job.current)job.current.stopped=true}}>停止</button></>:
      <><details><summary>{summary?.text}</summary>{summary?.reasons.map((r,i)=><p key={i}>{r}</p>)}</details>
      <button className="icon-btn" aria-label="关闭导入结果" onClick={()=>setSummary(undefined)}>×</button></>}
  </div>;
}
