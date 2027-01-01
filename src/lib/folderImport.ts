import {normalizeSourceTree,sourcePath,type SourceTree} from './sourceTree.ts';
export type FileAtPath={file:File;dirs:string[]};
export const visibleName=(name:string)=>!!name&&!/^(?:\.|~\$|__MACOSX$)/i.test(name);
export function selectedPaths(files:File[]) {
  const items:FileAtPath[]=[];
  for(const file of files){
    const path=(file.webkitRelativePath||file.name).split('/');
    if(path.every(visibleName))items.push({file,dirs:path.slice(0,-1)});
  }
  return items;
}

export async function readFolderEntries(entries:FileSystemEntry[],failed:string[],limit=301) {
  const items: FileAtPath[]=[];
  async function visit(entry:FileSystemEntry,dirs:string[]) {
    if(!visibleName(entry.name)||items.length>=limit)return;
    try {
      if(entry.isFile){
        const file=await new Promise<File>((ok,no)=>(entry as FileSystemFileEntry).file(ok,no));
        items.push({file,dirs});
      } else if(entry.isDirectory) {
        const reader=(entry as FileSystemDirectoryEntry).createReader();
        while(items.length<limit){
          const batch=await new Promise<FileSystemEntry[]>((ok,no)=>reader.readEntries(ok,no));
          if(!batch.length)break;
          for(const child of batch) await visit(child,[...dirs,entry.name]);
        }
      }
    } catch {failed.push([...dirs,entry.name].join('/')+' 读取失败')}
  }
  for (const entry of entries) await visit(entry,[]);
  return items;
}
export function folderTarget(tree:SourceTree|undefined,dirs:string[],create=false){
  const next=normalizeSourceTree(tree);
  let parentId:string|null=null;
  for(const raw of dirs){
    const name=raw.trim().slice(0,40)||'未命名';
    const existing=next.folders.find(f=>f.parentId===parentId&&f.name===name);
    if(existing){parentId=existing.id;continue}
    if(!create)return {tree:next,id:undefined};
    const id='folder-'+crypto.randomUUID();
    next.folders.push({id,name,parentId});parentId=id;
  }
  return {tree:next,id:parentId};
}
export function placeImported(tree:SourceTree|undefined,dirs:string[],id:string){
  const located=folderTarget(tree,dirs,true);
  if(located.id)located.tree.place[id]=located.id;
  return located.tree;
}

export class FolderBatch {
  dirs=new Map<File,string[]>();
  deferred=new Set<File>();
  stopped=false;
  skipOthers=false;
  current=0;
  success=0;
  total=0;
  failed:string[]=[];
  changed=()=>{};
  siblings<T extends {id:string}>(file:File,tree:SourceTree|undefined,docs:T[]){
    const target=folderTarget(tree,this.dirs.get(file)??[]).id;
    return docs.filter(d=>(tree?.place[d.id]??null)===target);
  }
}
export const folderEvent='xunye:folder-files';
export function importDirectory(input:FileSystemEntry[]|File[]){
  window.dispatchEvent(new CustomEvent(folderEvent,{detail:input}));
}
