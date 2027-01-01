import { sourcePath } from '../lib/sourceTree';
import { SOURCE_DELAY, TIP_HOLD, TIP_EXIT } from './Tip';
import { studyNotice } from '../lib/studyCopy';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { CitationEvidenceResult } from '../lib/citation';
import { computePopoverBounds } from '../lib/mobileViewport';
import type { Citation } from '../lib/types';
import { useXunye } from '../state/XunyeContext';
import { MathText } from './MathText';

interface Props {
  citation: Citation;
  onJump?: (c: Citation) => void;
  label?: string;
  validIndices?: number[];
}

interface PreviewState {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  evidence: CitationEvidenceResult;
}

const PREVIEW_DELAY_MS = SOURCE_DELAY;

// 问答角标：接带版本原句接口；鼠标/键盘停留 180ms 预览，点击/回车/触控一次跳证据
export function CitationChip({ citation, onJump, label, validIndices }: Props) {
  const { resolveCitation, openCitation, leftView,ws,docs,drawer } = useXunye();
  const btnRef = useRef<HTMLButtonElement>(null);
  const timerRef = useRef<number | null>(null);
  const lastTouchAtRef = useRef(0);
  const pointerFocus = useRef(false);
  const held = useRef(false);
  const jumped = useRef(false);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const tooltipId = useId();

  const indexValid =
    typeof citation.index === 'number' &&
    Number.isInteger(citation.index) &&
    citation.index >= 1 &&
    (!validIndices || validIndices.includes(citation.index));

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearTimer(), [clearTimer]);

  const hidePreview = useCallback(() => {
    clearTimer();
    setPreview(null);
  }, [clearTimer]);

  // 移动端切栏会把焦点还给原角标，不能让它随即重新弹出预览。
  const previous=useRef({drawer,mode:leftView.mode,nonce:leftView.nonce,tab:ws.activeTabId});
  useEffect(() => {
    const before=previous.current;
    previous.current={drawer,mode:leftView.mode,nonce:leftView.nonce,tab:ws.activeTabId};
    if(before.drawer===drawer&&before.mode===leftView.mode&&before.nonce===leftView.nonce&&before.tab===ws.activeTabId)return;
    hidePreview();
    if(window.innerWidth<870 || jumped.current){
      lastTouchAtRef.current=Date.now();
      if(leftView.mode==='list')jumped.current=false;
    }
  }, [leftView.mode,leftView.nonce,drawer,ws.activeTabId,hidePreview]);

  const showPreview = useCallback(() => {
    const btn = btnRef.current;
    if (!btn) return;
    const evidence = resolveCitation(citation, { validIndices });
    const rect = btn.getBoundingClientRect();
    const estHeight =
      evidence.mode === 'invalid' ? 88 : evidence.timeLabel ? 206 : 186;
    const visual = typeof window !== 'undefined' ? window.visualViewport : null;
    const viewportWidth = visual && visual.width > 0 ? visual.width : window.innerWidth;
    const viewportHeight = visual && visual.height > 0 ? visual.height : window.innerHeight;
    const bounds = computePopoverBounds({
      anchorLeft: rect.left,
      anchorTop: rect.top,
      anchorBottom: rect.bottom,
      viewportWidth,
      viewportHeight,
      viewportOffsetTop: visual ? visual.offsetTop : 0,
      viewportOffsetLeft: visual ? visual.offsetLeft : 0,
      preferredWidth: 340,
      estimatedHeight: estHeight,
    });
    setPreview({
      left: bounds.left,
      top: bounds.top,
      width: bounds.width,
      maxHeight: bounds.maxHeight,
      evidence,
    });
  }, [citation, resolveCitation, validIndices]);

  useEffect(() => {
    if (!preview) return;
    const update = () => {
      const button = btnRef.current;
      const rect = button?.getBoundingClientRect();
      const scroller = button?.closest('.tab-scroll')?.getBoundingClientRect();
      // 键盘移焦会自动滚动，仍在视区的焦点应跟随原句，不应立刻丢失提示。
      if (button === document.activeElement && rect && rect.height > 0 &&
        rect.bottom > (scroller?.top ?? 0) && rect.top < (scroller?.bottom ?? window.innerHeight)) {
        showPreview();
      } else hidePreview();
    };
    window.addEventListener('resize', update);
    document.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      document.removeEventListener('scroll', update, true);
    };
  }, [preview, showPreview, hidePreview]);

  const schedulePreview = useCallback(() => {
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      showPreview();
    }, PREVIEW_DELAY_MS);
  }, [clearTimer, showPreview]);

  const recentlyTouched = () => Date.now() - lastTouchAtRef.current < 700;

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    held.current = false;
    pointerFocus.current = true;
    window.setTimeout(() => { pointerFocus.current = false; }, 0);
    if (event.pointerType === 'touch') {
      lastTouchAtRef.current = Date.now();
      hidePreview();
      touch.current = { x: event.clientX, y: event.clientY };
      timerRef.current = window.setTimeout(() => {
        held.current = true;
        showPreview();
      }, TIP_HOLD);
    }
  };

  // 栏宽改变会让静止的指针落到另一个角标上，不能把这种移动当成主动悬停。
  const handlePointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const start = touch.current;
    if (start && Math.hypot(start.x - event.clientX, start.y - event.clientY) > 10) {
      touch.current = null;
      hidePreview();
    }
    if (event.pointerType !== 'touch' && !recentlyTouched() && !preview && timerRef.current === null) schedulePreview();
  };

  const handlePointerEnter = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === 'touch' || leftView.mode !== 'list' || recentlyTouched()) return;
    schedulePreview();
  };

  const handleMouseEnter = () => {
    if (leftView.mode !== 'list' || recentlyTouched()) return;
    schedulePreview();
  };

  const delayHide = () => {
    clearTimer();
    timerRef.current = window.setTimeout(hidePreview, TIP_EXIT);
  };
  const handlePointerLeave = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.pointerType !== 'touch') delayHide();
  };
  const handleMouseLeave = () => { if (!recentlyTouched()) delayHide(); };
  const handleFocus = () => {
    if (!recentlyTouched() && !pointerFocus.current) {
      clearTimer();
      showPreview();
    }
  };

  const jump = () => {
    if (held.current) { held.current = false; return; }
    hidePreview();
    jumped.current=true;
    lastTouchAtRef.current=Date.now();
    // 阅读器要先记住键盘的返回位置，再让引用按钮失焦。
    btnRef.current?.focus({preventScroll:true});
    if (onJump) onJump(citation);
    else openCitation(citation, { validIndices, returnToQa: !!btnRef.current?.closest('.qa-turn') });
    btnRef.current?.blur();
  };

  const evidence = preview?.evidence;
  const position = leftView.anchor;
  const anchor = citation.anchor;
  const viewing = leftView.mode === 'reader' && leftView.docId === citation.docId &&
    (position && anchor
      ? position.notebookId === anchor.notebookId && position.sourceId === anchor.sourceId &&
        position.revisionId === anchor.revisionId && position.start === anchor.start && position.end === anchor.end
      : Boolean(citation.chunkId && leftView.highlightChunkId === citation.chunkId));

  return (
    <span className="cite-wrap">
      <button
        ref={btnRef}
        type="button"
        data-note-cite={citation.docId.startsWith("note-src-")||undefined} className={`cite${indexValid ? '' : ' cite-invalid'}`}
        aria-label={
          indexValid
            ? label ?? `引用 ${citation.index}：${citation.docTitle}`
            : `引用编号无效：${citation.index}`
        }
        aria-describedby={preview ? tooltipId : undefined}
        data-preview={preview ? 'true' : undefined}
        aria-current={viewing ? 'location' : undefined}
        data-cite-index={citation.index}
        data-cite-invalid={indexValid ? undefined : 'true'}
        onPointerDown={handlePointerDown}
        onContextMenu={e => { if (touch.current) e.preventDefault(); }}
        onPointerCancel={() => { touch.current = null; hidePreview(); }}
        onPointerUp={e => {
          if (e.pointerType !== 'touch') return;
          touch.current = null;
          lastTouchAtRef.current = Date.now();
          clearTimer();
          if (held.current) timerRef.current = window.setTimeout(hidePreview, 3000);
        }}
        onPointerEnter={handlePointerEnter}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onFocus={handleFocus}
        onBlur={hidePreview}
        onKeyDown={(event) => {
          held.current = false;
          if (event.key === 'Escape' && preview) {
            event.preventDefault();
            event.stopPropagation();
            hidePreview();
          }
        }}
        onClick={jump}
      >
        {citation.index}
      </button>
      {preview && evidence && (
        <span
          id={tooltipId}
          className={`popover cite-preview${evidence.mode === 'invalid' ? ' is-invalid' : ''}${evidence.mode === 'archived' ? ' is-archived' : ''}`}
          role="tooltip"
          data-cite-mode={evidence.mode}
          data-cite-can-jump={evidence.canJump ? 'true' : 'false'}
          style={{
            left: preview.left,
            top: preview.top,
            width: preview.width,
            maxHeight: preview.maxHeight,
          }}
        >
          {evidence.mode === 'invalid' ? (
            <>
              <span className="cite-preview-status t-meta">没能找到对应的原文</span>
              <span className="cite-preview-text">{studyNotice(evidence.message)}</span>
            </>
          ) : (
            <>
              <span className="cite-preview-source t-meta">
                来源：《{docs.filter(d=>d.title===citation.docTitle).length>1?
                  [sourcePath(ws.sourceTree,ws.sourceTree?.place[citation.docId]),evidence.sourceTitle].filter(Boolean).join(' / '):evidence.sourceTitle}》
                {evidence.heading ? ` · ${evidence.heading}` : ''}
              </span>
              <span className="cite-preview-meta t-meta">
                文件：{evidence.fileLabel} · 版本：<span className="mono">{evidence.versionLabel}</span>
              </span>
              <span className="cite-preview-meta t-meta">位置：{evidence.locator}</span>
              {evidence.timeLabel && (
                <span className="cite-preview-meta t-meta">起止：{evidence.timeLabel}</span>
              )}
              <span className="cite-preview-text">引句：<MathText
                text={/[$\\]/.test(evidence.quote) && evidence.quote.length <= 600 ? evidence.quote : evidence.shortQuote}
              /></span>
              {(evidence.mode === 'snapshot' || evidence.mode === 'archived') && (
                <span className="cite-preview-status t-meta">{studyNotice(evidence.message)}</span>
              )}
              <span className="cite-preview-hint t-meta">
                {evidence.canJump
                  ? evidence.mode === 'archived'
                    ? '点击、回车或轻触回读上一版本原文'
                    : '点击、回车或轻触跳到原文证据'
                  : '只能查看当时保存的引文，不跳转'}
              </span>
            </>
          )}
        </span>
      )}
    </span>
  );
}
