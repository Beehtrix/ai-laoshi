import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  GUIDED_TOUR_DISMISS_EVENT,
  GUIDED_TOUR_KEY,
  GUIDED_TOUR_START_EVENT,
  GUIDED_TOUR_STEPS,
  inferReplayStartStep,
  parseTourRecord,
  readTourRecord,
  shouldAutoShowTour,
  transitionTour,
  writeTourRecord,
  type TourPlacement,
  type TourRecord,
} from '../lib/guidedTour';
import { useXunye } from '../state/XunyeContext';

function clamp(v: number, lo: number, hi: number): number {
  if (hi < lo) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function rectsOverlap(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  br: DOMRect | null,
  pad = 4,
): boolean {
  if (!br || br.width <= 0 || br.height <= 0) return false;
  return !(
    ax + aw <= br.left - pad ||
    ax >= br.right + pad ||
    ay + ah <= br.top - pad ||
    ay >= br.bottom + pad
  );
}

function findVisibleAnchor(
  selectors: string[],
  ox: number,
  oy: number,
  vw: number,
  vh: number,
): { node: HTMLElement; rect: DOMRect } | null {
  for (const sel of selectors) {
    const list = document.querySelectorAll<HTMLElement>(sel);
    for (const node of list) {
      if (node.closest('[hidden], [inert], dialog:not([open])')) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) continue;
      if (rect.bottom <= oy + 8 || rect.top >= oy + vh - 8) continue;
      if (rect.right <= ox + 4 || rect.left >= ox + vw - 4) continue;
      return { node, rect };
    }
  }
  return null;
}

export function GuidedTour({
  quizOpen,
  onActiveChange,
}: {
  quizOpen: boolean;
  onActiveChange?: (active: boolean) => void;
}) {
  const { firstVisit, viewport } = useXunye();
  const [record, setRecord] = useState<TourRecord>(() => readTourRecord());
  const recordRef = useRef<TourRecord>(record);
  recordRef.current = record;

  const spotlightRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLElement>(null);
  const [fallbackHint, setFallbackHint] = useState<string>('');
  const [place, setPlace] = useState<TourPlacement>('bottom');

  const commitRecord = useCallback((next: TourRecord) => {
    const saved = writeTourRecord(next);
    recordRef.current = saved;
    setRecord(saved);
  }, []);

  const active = record.status === 'active' && !quizOpen;

  useEffect(() => {
    onActiveChange?.(active);
  }, [active, onActiveChange]);

  // 跨标签页状态同步
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== GUIDED_TOUR_KEY) return;
      const next = parseTourRecord(e.newValue);
      recordRef.current = next;
      setRecord(next);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // 显式手动启动与全局 Esc 收口事件
  useEffect(() => {
    const onStart = (event: Event) => {
      const detail = (event as CustomEvent<{ step?: number }>).detail;
      const explicitStep =
        typeof detail?.step === 'number'
          ? detail.step
          : inferReplayStartStep({
              cleanHome: Boolean(document.querySelector('[data-clean-home]')?.getClientRects().length),
              onRouteCard: Boolean(
                document.querySelector('[data-coach-card="route"]')?.getClientRects().length,
              ),
              onCoachStep: Boolean(document.querySelector('[data-coach-bar]')?.getClientRects().length),
            });
      commitRecord(transitionTour(recordRef.current, { type: 'start', step: explicitStep }));
    };
    const onDismiss = () => {
      if (recordRef.current.status !== 'active') return;
      commitRecord(transitionTour(recordRef.current, { type: 'skip' }));
    };
    window.addEventListener(GUIDED_TOUR_START_EVENT, onStart);
    window.addEventListener(GUIDED_TOUR_DISMISS_EVENT, onDismiss);
    return () => {
      window.removeEventListener(GUIDED_TOUR_START_EVENT, onStart);
      window.removeEventListener(GUIDED_TOUR_DISMISS_EVENT, onDismiss);
    };
  }, [commitRecord]);

  // 首次访问（或 ?tour=1 / xunye:tour:force=1）在首页稳定渲染 600ms 后轻触发第 1 步
  useEffect(() => {
    if (quizOpen || record.status !== 'idle') return;
    if (!shouldAutoShowTour(firstVisit, record)) return;
    const timer = window.setTimeout(() => {
      if (recordRef.current.status !== 'idle') return;
      if (document.querySelector('dialog[open]')) return;
      const homeEl = document.querySelector('[data-clean-home]');
      if (!homeEl || !homeEl.getClientRects().length) return;
      commitRecord(transitionTour(recordRef.current, { type: 'start', step: 0 }));
    }, 600);
    return () => window.clearTimeout(timer);
  }, [commitRecord, firstVisit, quizOpen, record]);

  // 非阻塞自然交互联动：用户边操作边自动推进导览步骤，绝不拦截真实点击
  useEffect(() => {
    if (!active) return;

    const checkSceneProgress = () => {
      const cur = recordRef.current;
      if (cur.status !== 'active') return;
      if (
        cur.step === 0 &&
        document.querySelector('[data-coach-card="route"]')?.getClientRects().length
      ) {
        commitRecord(transitionTour(cur, { type: 'goto', step: 1 }));
        return;
      }
      if (cur.step === 1 && document.querySelector('[data-coach-bar]')?.getClientRects().length) {
        commitRecord(transitionTour(cur, { type: 'goto', step: 2 }));
        return;
      }
      if (
        cur.step === 2 &&
        document.querySelector('[data-coach-page] .cite:not([data-cite-invalid])')?.getClientRects().length
      ) {
        commitRecord(transitionTour(cur, { type: 'goto', step: 3 }));
      }
    };

    const onClickCapture = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target || cardRef.current?.contains(target)) return;
      const cur = recordRef.current;
      if (cur.status !== 'active') return;
      if (cur.step === 2 && target.closest('.drill-form button, [data-drill-self-check]')) {
        window.setTimeout(() => {
          if (recordRef.current.status === 'active' && recordRef.current.step === 2) {
            commitRecord(transitionTour(recordRef.current, { type: 'goto', step: 3 }));
          }
        }, 80);
      } else if (cur.step === 3 && target.closest('.cite, [data-save-picked]')) {
        window.setTimeout(() => {
          if (recordRef.current.status === 'active' && recordRef.current.step === 3) {
            commitRecord(transitionTour(recordRef.current, { type: 'goto', step: 4 }));
          }
        }, 80);
      }
    };

    checkSceneProgress();
    const observer = new MutationObserver(checkSceneProgress);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden', 'data-coach-page', 'data-coach-card'],
    });
    document.addEventListener('click', onClickCapture, true);
    return () => {
      observer.disconnect();
      document.removeEventListener('click', onClickCapture, true);
    };
  }, [active, commitRecord]);

  const mobile = viewport.width <= 600;
  const stepSpec = GUIDED_TOUR_STEPS[record.step] ?? GUIDED_TOUR_STEPS[0];
  const copy = mobile ? stepSpec.mobile : stepSpec.desktop;
  const isLast = record.step >= GUIDED_TOUR_STEPS.length - 1;

  // 四向防裁切与防遮挡定位（合并进单次 requestAnimationFrame）
  useLayoutEffect(() => {
    if (!active) return;
    const card = cardRef.current;
    const spot = spotlightRef.current;
    if (!card || !spot) return;

    let rafId = 0;
    let anchorRo: ResizeObserver | null = null;
    let observedAnchor: HTMLElement | null = null;

    const placeNow = () => {
      if (!card.isConnected || !spot.isConnected) return;
      const drawerLayer = document.querySelector<HTMLElement>('.drawer-layer');
      const drawerOpen = Boolean(drawerLayer && drawerLayer.getClientRects().length);

      const vv = window.visualViewport;
      const vw = vv ? vv.width : window.innerWidth;
      const vh = vv ? vv.height : window.innerHeight;
      const ox = vv ? vv.offsetLeft : 0;
      const oy = vv ? vv.offsetTop : 0;

      const topbarRect = document.querySelector('.topbar')?.getBoundingClientRect();
      const safeLeft = ox + 12;
      const safeRight = ox + vw - 12;
      const safeTop = Math.max(oy + 12, (topbarRect?.bottom ?? 56) + 8);
      let safeBottom = oy + vh - 12;

      const found = drawerOpen
        ? null
        : findVisibleAnchor(stepSpec.targets(vw <= 600, vw), ox, oy, vw, vh);
      if (found?.node !== observedAnchor) {
        anchorRo?.disconnect();
        observedAnchor = found?.node ?? null;
        if (observedAnchor) {
          anchorRo = new ResizeObserver(schedule);
          anchorRo.observe(observedAnchor);
        }
      }

      // 手机端若底部有粘底主按钮栏、提问栏或移动导航且并非当前锚点，主动让出其高度防止遮挡关键按钮
      if (vw <= 600) {
        for (const dockSel of ['.coach-cta-dock', '.qa-inputbar', '.mobile-tabs']) {
          const dock = document.querySelector<HTMLElement>(dockSel);
          if (!dock || !dock.getClientRects().length) continue;
          if (found && (dock.contains(found.node) || found.node.contains(dock))) continue;
          const dr = dock.getBoundingClientRect();
          if (dr.top > safeTop + 140 && dr.top < safeBottom) {
            safeBottom = Math.min(safeBottom, dr.top - 8);
          }
        }
      }

      const bw = card.offsetWidth;
      const bh = card.offsetHeight;

      if (!found) {
        spot.hidden = true;
        setFallbackHint(drawerOpen ? '' : stepSpec.fallbackHint);
        setPlace('dock');
        card.style.left = `${Math.round(clamp(safeRight - bw, safeLeft, safeRight - bw))}px`;
        card.style.top = `${Math.round(clamp(safeBottom - bh, safeTop, safeBottom - bh))}px`;
        return;
      }

      setFallbackHint('');
      const ar = found.rect;
      spot.hidden = false;
      spot.style.left = `${Math.round(ar.left)}px`;
      spot.style.top = `${Math.round(ar.top)}px`;
      spot.style.width = `${Math.round(ar.width)}px`;
      spot.style.height = `${Math.round(ar.height)}px`;
      spot.style.borderRadius = getComputedStyle(found.node).borderRadius || '12px';

      const gap = 14;
      const guardSelectors =
        vw <= 600
          ? ['[data-coach-go]', '.drill-form', '.coach-screen-actions']
          : ['[data-coach-go]', '.drill-form', '.coach-screen-actions', '.qa-welcome-actions'];
      const guardRects: DOMRect[] = [];
      for (const sel of guardSelectors) {
        for (const g of document.querySelectorAll<HTMLElement>(sel)) {
          if (!g.getClientRects().length || g.closest('[hidden], [inert]')) continue;
          if (g.contains(found.node) || found.node.contains(g)) continue;
          guardRects.push(g.getBoundingClientRect());
        }
      }
      const hitsGuards = (x: number, y: number) =>
        guardRects.some((gr) => rectsOverlap(x, y, bw, bh, gr, 4));

      if (vw <= 600) {
        const x = clamp(ox + (vw - bw) / 2, safeLeft, safeRight - bw);
        const anchorMidY = ar.top + ar.height / 2;
        const bottomY = clamp(safeBottom - bh, safeTop, safeBottom - bh);
        const topY = safeTop;
        const bottomNoAnchor = !rectsOverlap(x, bottomY, bw, bh, ar, 4);
        const topNoAnchor = !rectsOverlap(x, topY, bw, bh, ar, 4);
        const bottomClear = bottomNoAnchor && !hitsGuards(x, bottomY);
        const topClear = topNoAnchor && !hitsGuards(x, topY);

        let y = bottomY;
        let nextPlace: TourPlacement = 'dock';
        if (anchorMidY < oy + vh * 0.52) {
          if (bottomClear) {
            y = bottomY;
            nextPlace = 'top';
          } else if (topClear) {
            y = topY;
            nextPlace = 'bottom';
          } else if (bottomNoAnchor) {
            y = bottomY;
            nextPlace = 'top';
          } else if (topNoAnchor) {
            y = topY;
            nextPlace = 'bottom';
          }
        } else {
          if (topClear) {
            y = topY;
            nextPlace = 'bottom';
          } else if (bottomClear) {
            y = bottomY;
            nextPlace = 'top';
          } else if (topNoAnchor) {
            y = topY;
            nextPlace = 'bottom';
          } else if (bottomNoAnchor) {
            y = bottomY;
            nextPlace = 'top';
          }
        }
        // data-place 表示气泡相对于锚点的方位：气泡在下方用 bottom（箭头在顶边），气泡在上方用 top（箭头在底边）
        const resolvedPlace: TourPlacement =
          nextPlace === 'dock' ? 'dock' : y > ar.top ? 'bottom' : 'top';
        setPlace(resolvedPlace);
        card.style.left = `${Math.round(x)}px`;
        card.style.top = `${Math.round(y)}px`;
        const arrowX = clamp(ar.left + ar.width / 2 - x, 24, Math.max(24, bw - 24));
        card.style.setProperty('--gt-arrow-x', `${Math.round(arrowX)}px`);
        return;
      }

      const maxBelowBottom = guardRects.reduce(
        (acc, gr) => (gr.top >= ar.bottom - 8 && gr.bottom < safeBottom ? Math.max(acc, gr.bottom) : acc),
        ar.bottom,
      );
      const candidates: Array<{ dir: 'top' | 'bottom' | 'left' | 'right'; x: number; y: number }> = [];
      const pushDir = (dir: 'top' | 'bottom' | 'left' | 'right') => {
        if (dir === 'bottom') {
          candidates.push({ dir, x: ar.left + ar.width / 2 - bw / 2, y: ar.bottom + gap });
          if (maxBelowBottom > ar.bottom) {
            candidates.push({ dir, x: ar.left + ar.width / 2 - bw / 2, y: maxBelowBottom + 10 });
          }
        } else if (dir === 'top') {
          candidates.push({ dir, x: ar.left + ar.width / 2 - bw / 2, y: ar.top - bh - gap });
        } else if (dir === 'right') {
          candidates.push({ dir, x: ar.right + gap, y: ar.top + ar.height / 2 - bh / 2 });
        } else {
          candidates.push({ dir, x: ar.left - bw - gap, y: ar.top + ar.height / 2 - bh / 2 });
        }
      };
      const seen = new Set<string>();
      for (const dir of [...stepSpec.prefer, 'bottom', 'top', 'right', 'left'] as const) {
        if (seen.has(dir)) continue;
        seen.add(dir);
        pushDir(dir);
      }
      let chosen: { dir: TourPlacement; x: number; y: number } | null = null;
      for (const c of candidates) {
        const cx = clamp(c.x, safeLeft, safeRight - bw);
        const cy = clamp(c.y, safeTop, safeBottom - bh);
        if (!rectsOverlap(cx, cy, bw, bh, ar, 4) && !hitsGuards(cx, cy)) {
          chosen = { dir: c.dir, x: cx, y: cy };
          break;
        }
      }
      if (!chosen) {
        for (const c of candidates) {
          const cx = clamp(c.x, safeLeft, safeRight - bw);
          const cy = clamp(c.y, safeTop, safeBottom - bh);
          if (!rectsOverlap(cx, cy, bw, bh, ar, 4)) {
            chosen = { dir: c.dir, x: cx, y: cy };
            break;
          }
        }
      }
      if (!chosen) {
        chosen = {
          dir: 'dock',
          x: clamp(safeRight - bw, safeLeft, safeRight - bw),
          y: clamp(safeBottom - bh, safeTop, safeBottom - bh),
        };
      }
      setPlace(chosen.dir);
      card.style.left = `${Math.round(chosen.x)}px`;
      card.style.top = `${Math.round(chosen.y)}px`;
      if (chosen.dir === 'bottom' || chosen.dir === 'top') {
        const arrowX = clamp(ar.left + ar.width / 2 - chosen.x, 22, Math.max(22, bw - 22));
        card.style.setProperty('--gt-arrow-x', `${Math.round(arrowX)}px`);
      } else if (chosen.dir === 'left' || chosen.dir === 'right') {
        const arrowY = clamp(ar.top + ar.height / 2 - chosen.y, 22, Math.max(22, bh - 22));
        card.style.setProperty('--gt-arrow-y', `${Math.round(arrowY)}px`);
      }
    };

    function schedule() {
      window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(placeNow);
    }

    placeNow();
    const cardRo = new ResizeObserver(schedule);
    cardRo.observe(card);
    const domMo = new MutationObserver(schedule);
    domMo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden', 'open', 'data-coach-desk', 'data-mobile-page'],
    });
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    window.visualViewport?.addEventListener('resize', schedule);
    window.visualViewport?.addEventListener('scroll', schedule);
    return () => {
      window.cancelAnimationFrame(rafId);
      cardRo.disconnect();
      anchorRo?.disconnect();
      domMo.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      window.visualViewport?.removeEventListener('resize', schedule);
      window.visualViewport?.removeEventListener('scroll', schedule);
    };
  }, [active, record.step, stepSpec, viewport.width, viewport.height]);

  if (!active) return null;

  return (
    <>
      <div
        ref={spotlightRef}
        className="gt-spotlight"
        data-gt-spotlight={stepSpec.id}
        aria-hidden="true"
      />
      <section
        ref={cardRef}
        className="gt-coachmark"
        data-gt-coachmark
        data-gt-step={record.step + 1}
        data-place={place}
        role="region"
        aria-labelledby="gt-tour-title"
        aria-live="polite"
      >
        <div className="gt-arrow" aria-hidden="true" />
        <div className="gt-head">
          <span className="gt-step-pill" data-gt-step-pill>
            {record.step + 1}/{GUIDED_TOUR_STEPS.length}
          </span>
          <h2 className="gt-title" id="gt-tour-title">
            {copy.title}
          </h2>
        </div>
        <p className="gt-body" data-gt-body>
          {copy.body}
        </p>
        {fallbackHint ? (
          <p className="gt-fallback-hint" data-gt-fallback>
            {fallbackHint}
          </p>
        ) : null}
        <div className="gt-actions">
          <button
            type="button"
            className="gt-skip"
            data-gt-skip
            onClick={() => commitRecord(transitionTour(recordRef.current, { type: 'skip' }))}
          >
            跳过
          </button>
          {record.step > 0 && (
            <button
              type="button"
              className="gt-prev"
              data-gt-prev
              onClick={() => commitRecord(transitionTour(recordRef.current, { type: 'prev' }))}
            >
              上一步
            </button>
          )}
          <button
            type="button"
            className="gt-next"
            data-gt-next
            onClick={() =>
              commitRecord(
                transitionTour(recordRef.current, { type: isLast ? 'finish' : 'next' }),
              )
            }
          >
            {isLast ? '开始学习' : '下一步'}
          </button>
        </div>
      </section>
    </>
  );
}
