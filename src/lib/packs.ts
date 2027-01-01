import {readCoursePack,type CoursePreview} from './coursePack.ts';

export const MAX_LISTED_BYTES = 2 * 1024 * 1024;

export const PACK_FILE = /^[a-z0-9][a-z0-9-]{0,63}\.(?:ai-laoshi|xunye)\.json$/;
export interface PackEntry {
  profile?:import('./catalogFilters.ts').Profile;
  file: string; id: string; rev: number; title: string; author?: string; rights: 'original' | 'open'; license?: string;
  drills?: number; docs: number; sections: number; lessons: number; chars: number; bytes: number; sha256: string;
}
export function readPackIndex(raw: unknown): PackEntry[] {
  const index = raw as { format?: unknown; version?: unknown; packs?: unknown };
  if ((index?.format !== 'ai-laoshi-pack-index' && index?.format !== 'xunye-pack-index') || index.version !== 1 || !Array.isArray(index.packs)) throw Error('现成课程目录无法读取');
  const text = (v: unknown, max: number) => typeof v === 'string' && !!v.trim() && v.length <= max;
  const count = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
  // 坏条目只跳过自己，不拖垮整份目录
  const seenFiles = new Set<string>(), seenIds = new Set<string>();
  return (index.packs as PackEntry[]).filter(p => {
    if (!p || typeof p.file !== 'string' || !PACK_FILE.test(p.file) || !text(p.title,60) || !text(p.id,160)
      || !count(p.rev) || !p.rev || (p.rights !== 'original' && p.rights !== 'open')
      || (p.author !== undefined && !text(p.author,30))
      || ((p.license !== undefined || p.rights === 'open') && !text(p.license,1000))
      || (p.drills!==undefined&&(!count(p.drills)||p.drills>p.lessons))
      || ![p.docs,p.sections,p.lessons,p.chars,p.bytes].every(count) || p.lessons > p.sections
      || !p.docs || !p.bytes || p.bytes > MAX_LISTED_BYTES
      || typeof p.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(p.sha256)
      || seenFiles.has(p.file) || seenIds.has(p.id)) return false;
    seenFiles.add(p.file);
    seenIds.add(p.id);
    return true;
  });
}

const url=(file:string)=>(import.meta.env?.BASE_URL??'./')+'packs/'+file
let pending:Promise<PackEntry[]>|undefined
export function loadPackIndex(refresh=false):Promise<PackEntry[]>{
  if(refresh)pending=undefined
  return pending??=fetch(url('index.json'),{credentials:'omit',redirect:'error',cache:'no-cache'})
    .then(async res=>{if(!res.ok)throw Error('课程目录暂时不可用');return readPackIndex(await res.json())})
    .catch(error=>{pending=undefined;throw error})
}
export const visibleCourses=(_access?:boolean,refresh=false)=>loadPackIndex(refresh)
export const loadFeatured=()=>loadPackIndex()
/** 标题可以由本人改名。同号时优先继续活动本，绝不把高版本降回静态目录里的旧版。 */
export function existingCourse<T extends {id:string;packId?:string;rev?:number}>(books:T[],packId:string,active:string) {
  const same=books.filter(n=>n.packId===packId);
  return same.find(n=>n.id===active) ?? same.sort((a,b)=>(b.rev??0)-(a.rev??0))[0];
}

export async function newerListedCourse(pack:{id:string;rev:number},refresh=false):Promise<CoursePreview|undefined>{
  const entry=(await loadPackIndex(refresh)).find(p=>p.id===pack.id && p.rev>pack.rev);
  if(!entry)return;
  const file=await fetchPack(entry);
  const view=readCoursePack(await file.text());
  // 开课时允许降为试看，升级时必须仍是本书的更高版本。
  const info=view.workspace.study?.pack;
  if(!canOpenListed(file,view,[])||info?.id!==pack.id||info.rev<=pack.rev)
    throw Error('课包未通过校验，原学习本已保留');
  return forListedCourse(view);
}

export function uniqueCourseName(name:string,notebooks:{name:string}[],suffix='V2.7'){
  const names=new Set(notebooks.map(n=>n.name.trim()));
  if(!names.has(name.trim()))return name;
  for(let index=1;;index++){
    const ending=' · '+suffix+(index===1?'':' '+index);
    const candidate=name.slice(0,60-ending.length)+ending;
    if(!names.has(candidate))return candidate;
  }
}


export function forListedCourse(view:CoursePreview){return view}
const verified = new WeakMap<File,PackEntry>();
export function canOpenListed(file:File,view:CoursePreview,notebooks:{name?:string;packId?:string}[]){
  const entry=verified.get(file),info=view.workspace.study?.pack;
  return !!entry && !!info && view.warnings.length===0 && view.rights===entry.rights &&
    entry.id===info.id && entry.rev===info.rev && entry.title===info.title &&
    entry.docs===view.docs.length && entry.sections===(view.workspace.guide?.nodes.length??0) &&
    !notebooks.some(n=>n.packId===entry.id);
}
const requestOptions = { credentials:'same-origin', redirect:'error' } as const;
async function readPackBytes(res:Response,expected:number) {
  if (Number(res.headers.get('content-length')) > MAX_LISTED_BYTES) throw Error();
  const reader = res.body?.getReader();
  if (!reader) throw Error();
  const out = new Uint8Array(expected);
  let offset = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (offset + value.length > out.length) { await reader.cancel(); return null; }
    out.set(value,offset);
    offset += value.length;
  }
  return offset === out.length ? out : null;
}

export async function fetchPack(entry:PackEntry):Promise<File>{
  if(!PACK_FILE.test(entry.file))throw Error('课程文件名无效')
  const res=await fetch(url(entry.file),{...requestOptions,credentials:'omit',cache:'no-cache'})
  if(!res?.ok)throw Error('没取到这门课，请检查网络后重试');
  const bytes=await readPackBytes(res,entry.bytes).catch(()=>{throw Error('没取到这门课，请检查网络后重试')});
  if (!bytes) throw Error('这门课刚更新过，刷新页面后再试');
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2,'0')).join('');
  if (hash !== entry.sha256) throw Error('这门课刚更新过，刷新页面后再试');
  const file=new File([bytes],entry.file,{type:'application/json'});
  verified.set(file,{...entry});
  return file;
}
