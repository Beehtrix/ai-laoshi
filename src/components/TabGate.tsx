import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { account, LIBRARY_KEY, readMark } from '../lib/account';

const NAME = 'xunye:tab:' + (account?.uid ?? 'guest');
/** 工作台登记：正忙时不让出；让出前把最后的改动写完。 */
export const tabGuard: { busy: () => boolean; flush: (reason?:'unlock'|'logout') => Promise<unknown> } = { busy: () => false, flush: async () => {} };

/** 同一套资料库只让一个标签页编辑。没有 Web Locks 的旧浏览器照旧直接打开。 */
export function TabGate({ children }: { children: ReactNode }) {
  const [state, set] = useState<'wait' | 'open' | 'away' | 'busy' | 'unsaved' | 'changed'>(() => navigator.locks ? 'wait' : 'open');
  const release = useRef<(() => void) | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const giveUp = useRef(() => {});
  const asking = useRef(''); // 只认对自己这次请求的回应，第三个标签页不会跟着抢
  const claim = useCallback((patience: number, then: 'away' | 'steal') => {
    const wait = new AbortController();
    let timer = 0;
    const hold = () => {
      clearTimeout(timer); asking.current = '';
      if(readMark()?.uid!==account?.uid){set('changed');return Promise.resolve()}
      set('open'); return new Promise<void>(done => { release.current = done; }); };
    const lost = () => { release.current = null; set('away'); };
    // 刷新时旧页面可能还没放手，先排队。到点后先查锁是不是真有人拿着：
    // 手机卡顿时排队回调会晚到，只看时间会误报“已在别处打开”。
    const late = async () => {
      const { held } = await navigator.locks.query();
      if (wait.signal.aborted || release.current) return;
      if (!held?.some(lock => lock.name === NAME)) { timer = window.setTimeout(late, patience); return; }
      wait.abort();
      if (then === 'steal') void navigator.locks.request(NAME, { steal: true }, hold).catch(lost);
      else set(now => now === 'open' ? now : 'away');
    };
    timer = window.setTimeout(late, patience);
    giveUp.current = () => { clearTimeout(timer); wait.abort(); };
    void navigator.locks.request(NAME, { signal: wait.signal }, hold).catch(() => { if (!wait.signal.aborted) lost(); });
  }, []);
  useEffect(() => {
    if (!navigator.locks) return;
    if (typeof BroadcastChannel === 'undefined') {
      claim(800,'away');
      return () => { giveUp.current(); release.current?.(); };
    }
    const link = channel.current = new BroadcastChannel(NAME);
    link.onmessage = async ({ data }) => {
      // 对方有回应就不能再按“卡死”处理：正忙就放弃这次接手，正在写盘就多等一会儿
      if (data.id && data.id === asking.current && data.type === 'unsaved') { asking.current = ''; giveUp.current(); set('unsaved'); return; }
      if (data.id === asking.current && data.type === 'busy') { asking.current = ''; giveUp.current(); set('busy'); return; }
      if (data.id === asking.current && data.type === 'saving') { giveUp.current(); claim(15_000, 'steal'); return; }
      if (data.type !== 'yield' || !release.current) return;
      if (tabGuard.busy()) { link.postMessage({ type: 'busy', id: data.id }); return; }
      link.postMessage({ type: 'saving', id: data.id });
      let saved;
      try { saved = await tabGuard.flush(); } catch { saved = false; }
      if (saved === false) { link.postMessage({ type:'unsaved', id:data.id }); return; }
      release.current?.(); release.current = null; set('away');
    };
    claim(800, 'away');
    return () => { giveUp.current(); release.current?.(); link.close(); };
  }, [claim]);
  useEffect(()=>{
    const check=()=>{
      if(readMark()?.uid!==account?.uid){
        giveUp.current();
        release.current?.();
        release.current=null;
        set('changed');
      }
    };
    const onChange=(e:StorageEvent)=>{if(e.key===LIBRARY_KEY||e.key===null)check()};
    window.addEventListener('storage',onChange);
    window.addEventListener('pageshow',check);
    return ()=>{window.removeEventListener('storage',onChange);window.removeEventListener('pageshow',check)};
  },[]);
  const takeOver = () => {
    asking.current = Math.random().toString(36).slice(2);
    set('wait');
    channel.current?.postMessage({ type: 'yield', id: asking.current });
    claim(2000, 'steal');
  };
  if (state === 'changed') return <div className="app-loading app-load-failed" role="alert">
    <p>登录状态已变化，请重新打开页面。</p>
    <button type="button" className="btn btn-primary" onClick={()=>location.reload()}>重新打开</button>
  </div>;
  if (state === 'open') return children;
  if (state === 'wait') return <div className="app-loading">正在打开本地资料库…</div>;
  return <div className="app-loading app-load-failed" data-tab-away>
    <p>{state === 'unsaved' ? '另一个标签页还有改动没存上，请先回去保存或备份。' : state === 'busy' ? '另一个标签页正在回答或导入，等它结束再试。' : '艾老师已在另一个标签页打开。'}</p>
    <button type="button" className="btn btn-primary" onClick={takeOver}>在这里继续</button>
  </div>;
}
