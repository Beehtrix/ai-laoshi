import type { Doc } from './types.ts';
export interface Folder { id:string; name:string; parentId:string|null }
export interface SourceTree { v:1; folders:Folder[]; place:Record<string,string>; closed?:string[] }
export function normalizeSourceTree(input?:SourceTree):SourceTree {
  const ids=new Set<string>();
  const folders: Folder[]=[];
  for (const f of Array.isArray(input?.folders)?input.folders:[]) {
    if (!f || typeof f.id!=='string'|| !f.id || ids.has(f.id) || typeof f.name!=='string') continue;
    ids.add(f.id);
    folders.push({id:f.id,name:f.name.trim().slice(0,40)||'未命名',parentId:f.parentId});
  }
  const byId=new Map(folders.map(f=>[f.id,f]));
  for(const f of folders){
    if (!byId.has(f.parentId??'')) f.parentId=null;
    const seen=new Set([f.id]);
    for(let id=f.parentId;id;id=byId.get(id)?.parentId??null){
      if(seen.has(id)){f.parentId=null;break}
      seen.add(id);
    }
  }
  return {v:1,folders,place:Object.fromEntries(Object.entries(input?.place??{}).filter(([,id])=>ids.has(id))),
    closed:Array.isArray(input?.closed)?[...new Set(input.closed.filter(id=>ids.has(id)))]:[]};
}
export function descendants(tree:SourceTree,id:string) {
  const ids=new Set([id]);
  for (const parent of ids) for (const f of tree.folders) if(f.parentId===parent) ids.add(f.id);
  return ids;
}
export function folderDocs(tree:SourceTree,id:string,docs:Doc[]) {
  const ids=descendants(tree,id);
  return docs.filter(d=>ids.has(tree.place[d.id])).map(d=>d.id);
}
export function withoutFolder(tree:SourceTree,id:string,removeChildren=false) {
  const parent=tree.folders.find(f=>f.id===id)?.parentId??null;
  const remove=removeChildren?descendants(tree,id):new Set([id]);
  const place={...tree.place};
  for (const [doc,folder] of Object.entries(place)) if(remove.has(folder)){
    if(parent&&!removeChildren) place[doc]=parent;
    else delete place[doc];
  }
  return normalizeSourceTree({...tree,place,folders:tree.folders.filter(f=>!remove.has(f.id))
    .map(f=>f.parentId===id?{...f,parentId:parent}:f)});
}
export function sourcePath(tree:SourceTree|undefined,id?:string){
  const parts:string[]=[];
  const seen=new Set<string>();
  while(id&&!seen.has(id)){
    seen.add(id);
    const folder=tree?.folders.find(f=>f.id===id);
    if(!folder)break;
    parts.unshift(folder.name);id=folder.parentId??undefined;
  }
  return parts.join(' / ');
}
const digits='零一二三四五六七八九';
function numerals(s:string){
  return s.replace(/[零〇一二两三四五六七八九十百千万]+/gu,raw=>{
    let value=0,n=0;
    for(const ch of raw.replaceAll('两','二').replaceAll('〇','零')){
      const unit=({'十':10,'百':100,'千':1000,'万':10000} as Record<string,number>)[ch];
      if(unit){value=unit===10000?(value+n||1)*unit:value+(n||1)*unit;n=0}
      else n=n*10+digits.indexOf(ch);
    }
    return String(value+n);
  });
}
const collator=new Intl.Collator('zh-CN',{numeric:true});
export const naturalOrder=(a:string,b:string)=>collator.compare(numerals(a),numerals(b));
export function moveSource(tree:SourceTree,kind:'doc'|'folder',id:string,target:string|null) {
  if (target && !tree.folders.some(f=>f.id===target)) return tree;
  if(kind==='folder' && target && descendants(tree,id).has(target))return tree;
  const next=normalizeSourceTree(tree);
  if(kind==='doc'){
    if(target) next.place[id]=target; else delete next.place[id];
  } else {
    const f=next.folders.find(f=>f.id===id);
    if(f) f.parentId=target;
  }
  if(target)next.closed=next.closed?.filter(x=>x!==target);
  return next;
}
