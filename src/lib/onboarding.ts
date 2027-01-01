import { account } from './account.ts';

export const STEPS = ['material','citation','selection','lesson','save'] as const;
export type Step = typeof STEPS[number];
type Progress = {state:'active'|'complete'|'hidden'; done:Step[]};
export const progressKey = (uid?:string) => 'xunye:onboarding:v251' + (uid ? '@' + uid : '');

export function parseProgress(raw:string|null):Progress {
  try {
    const value=JSON.parse(raw ?? 'null');
    const done=STEPS.filter(step=>Array.isArray(value?.done) && value.done.includes(step));
    return {done,state:value?.state==='hidden'?'hidden':done.length===STEPS.length?'complete':'active'};
  } catch { return {done:[],state:'active'}; }
}

// 只记录五个动作名。每次写之前合并同设备另一个标签页的进度，存储不可用时保留本页状态。
export function createOnboarding(store:Pick<Storage,'getItem'|'setItem'>,key:string) {
  let localOnly=false;
  let current:Progress={state:'active',done:[]};
  const listeners=new Set<()=>void>();
  function load() {
    if (!localOnly) {
      try { return parseProgress(store.getItem(key)); }
      catch { localOnly=true; }
    }
    return current;
  }
  current=load();
  function publish(next:Progress) {
    if(current.state===next.state && current.done.join()===next.done.join())return;
    current=next;
    listeners.forEach(listener=>listener());
  }
  function save(next:Progress) {
    if (!localOnly) {
      try { store.setItem(key,JSON.stringify(next)); }
      catch { localOnly=true; }
    }
    publish(next);
  }
  return {
    read:()=>current,
    reload:()=>publish(load()),
    subscribe(listener:()=>void) {
      listeners.add(listener);
      return ()=>{listeners.delete(listener)};
    },
    record(step:Step) {
      const prev=load();
      if (prev.state!=='active'||prev.done.includes(step)) return publish(prev);
      const done=STEPS.filter(s=>s===step||prev.done.includes(s));
      save({state:done.length===STEPS.length?'complete':'active',done});
    },
    dismiss:()=>save({state:'hidden',done:load().done}),
    restart() {
      const {done}=load();
      save({state:'active',done:done.length===STEPS.length?[]:done});
    },
  };
}

const key=progressKey(account?.uid);
export const onboarding=createOnboarding({
  getItem:k=>localStorage.getItem(k),
  setItem:(k,v)=>localStorage.setItem(k,v),
},key);
if (typeof window!=='undefined') window.addEventListener('storage',e=>{
  if (e.key===key || e.key===null) onboarding.reload();
});
