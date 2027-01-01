// 只滚动问答栏。顶栏和手机底栏保持不动，焦点单独处理。
export function revealLesson(target:HTMLElement) {
  const pane=target.closest<HTMLElement>('.qa-scroll');
  if(!pane || !target.getClientRects().length)return;
  const bar=pane.querySelector<HTMLElement>(':scope > .guide-bar, :scope > .coach-bar');
  const header=bar && getComputedStyle(bar).position==='sticky'?bar.offsetHeight:0;
  const turn=target.closest<HTMLElement>('.qa-turn');
  // 手机进入练习后，内层滚动区会复用成普通纸面。高度只属于本轮，避免继承旧滚动区的数值。
  turn?.style.setProperty('--lesson-room',Math.max(0,pane.clientHeight-header)+'px');
  const bridge=turn?.parentElement?.querySelector<HTMLElement>(':scope > .coach-bridge');
  const anchor=bridge && bridge.getClientRects().length && (target===turn || target.matches('[data-drill]')) ? bridge : target;
  const gap=anchor===bridge ? 12 : 16;
  const top=pane.scrollTop+anchor.getBoundingClientRect().top-pane.getBoundingClientRect().top-header-gap;
  pane.scrollTo({top:Math.max(0,top),behavior:'instant'});
}
export function lessonStart(controls:HTMLElement) {
  const article=controls.closest<HTMLElement>('.qa-turn');
  return article?.querySelector<HTMLElement>('[data-drill]') ?? article ?? controls;
}
