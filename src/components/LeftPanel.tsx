import {HighlightOverlay} from './HighlightOverlay';
import { SourceTree } from './SourceTree';
import { SERIES } from '../lib/courseIds';
import { PanelToggle } from './PanelToggle';
import {followBlock,sectionLineTop} from '../lib/home';
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
} from 'react';
import { formatChars } from '../lib/format';
import { useMediaQuery } from '../lib/useMediaQuery';
import {
  SOURCE_REVISION_UPDATE_REASON,
  createSourceAnchor,
  csvCellSegment,
  csvTableOf,
  defaultDocLocator,
  paragraphNumberAt,
  resolveSourceAnchor,
  searchSourceText,
  sourceRevisionOf,
  type CsvTableModel,
  type SourceAnchorResolution,
  type SourceSearchMatch,
} from '../lib/sourceAnchor';
import { mergeReadRanges, readRangeForBlock } from '../lib/scope';
import { computeReaderTableScrollLeft } from '../lib/readerScroll';
import { partitionDocsByOrigin } from '../lib/firstOpen';
import { countWrongForDoc, wrongGroupsForDocRevision } from '../lib/wrongReview';
import type { Doc, ReadRange, ReaderBlock, ReaderBlockLoc, ReaderCell, SourceAnchorRef } from '../lib/types';
import { useXunye } from '../state/XunyeContext';
import { NotebookSwitcher } from './NotebookSwitcher';
import { MathText } from './MathText';
import { mathSpans, expandMathRange } from '../lib/mathText';
import {
  IconArrowLeft,
  IconSearch,
  IconCheck,
  IconClose,
  IconPlus,
  BrandMark,
} from './Icons';

interface LeftPanelProps {
  inDrawer?: boolean;
  onCloseDrawer?: () => void;
  embedded?: boolean;
}

export function LeftPanel({ inDrawer = false, onCloseDrawer, embedded = false }: LeftPanelProps = {}) {
  const { leftView, docs, backToList, viewport } = useXunye();
  const panelRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (leftView.mode === 'list' || leftView.followStart!==undefined) return;
    panelRef.current?.querySelector<HTMLElement>('.reader-head button')?.focus({ preventScroll: true });
  }, [leftView.mode, leftView.nonce,leftView.followStart]);
  const readerDoc = leftView.mode === 'reader' ? docs.find((d) => d.id === leftView.docId) : undefined;
  return (
    <aside ref={panelRef} className={embedded ? 'panel left-panel left-panel--embedded' : 'panel left-panel'} aria-label="资料" data-left-view={leftView.mode}>
      {!embedded && viewport.width <= 600 && leftView.mode === 'list' && (
        <div className="left-nb-bar" data-mobile-notebook="true">
          <span className="left-nb-label t-meta">学习本</span>
          <NotebookSwitcher />
        </div>
      )}
      {leftView.mode === 'archive' &&
      (leftView.archive || leftView.archiveSnapshot || leftView.archiveQuote) ? (
        <ArchiveReader inDrawer={inDrawer} onCloseDrawer={embedded ? undefined : onCloseDrawer} />
      ) : leftView.mode === 'reader' && readerDoc ? (
        <Reader
          doc={readerDoc}
          anchor={leftView.anchor}
          followStart={leftView.followStart}
          highlightChunkId={leftView.highlightChunkId}
          nonce={leftView.nonce ?? 0}
          inDrawer={inDrawer}
          embedded={embedded}
          onCloseDrawer={embedded ? undefined : onCloseDrawer}
        />
      ) : leftView.mode === 'reader' && leftView.docId ? (
        <div className="emptystate">
          <p>这份资料已经被移除了。</p>
          <button type="button" className="btn" onClick={event=>backToList(event.detail===0?'restore':undefined)}>
            返回资料列表
          </button>
        </div>
      ) : (
        <DocList inDrawer={inDrawer} onCloseDrawer={embedded ? undefined : onCloseDrawer} />
      )}
    </aside>
  );
}

// 跨组件挂载保留列表滚动位置（从阅读器返回时恢复）
let savedDocListScroll = 0;

function DocList({ inDrawer, onCloseDrawer }: { inDrawer: boolean; onCloseDrawer?: () => void }) {
  const {
    docs,
    ws,
    importing,
    pickFiles,
    importFiles,
    toggleDoc,
    setAllChecked,
    openReader,
    removeDoc,
    wrongAnswerIndex,
  } = useXunye();
  const listRef = useRef<HTMLDivElement>(null);
  const checkedCount = ws.checkedDocIds.filter((id) => docs.some((d) => d.id === id)).length;
  const checkedSet = useMemo(
    () => new Set(ws.checkedDocIds),
    [ws.checkedDocIds],
  );
  const allChecked = docs.length > 0 && checkedCount === docs.length;
  const renderDocRow = (doc: Doc,menu:React.ReactNode,events:React.HTMLAttributes<HTMLLIElement>) => {
    const checked = checkedSet.has(doc.id);
    const currentRevision = sourceRevisionOf(doc);
    const revNo = currentRevision.revisionNo;
    const charParts = formatChars(doc.charCount).split(' ');
    const wrongCount = countWrongForDoc(
      wrongAnswerIndex,
      doc.id,
      currentRevision.revisionId,
    );
    return (
      <li
        key={doc.id}
        {...events}
        className="doc-row"
        data-doc-origin={doc.source === 'demo' ? 'preset' : 'other'}
        data-doc-local-revision={doc.previousRevision ? 'true' : undefined}
        data-doc-origin-source={doc.previousRevision ? doc.originSource ?? doc.previousRevision.source : undefined}
      >
        <button
          type="button"
          role="checkbox"
          aria-checked={checked}
          aria-label={`${checked ? '取消勾选' : '勾选'}《${doc.title}》作为检索范围`}
          className="checkbox-hit"
          onClick={() => toggleDoc(doc.id)}
        >
          <span className={`checkbox-box ${checked ? 'is-checked' : ''}`}>
            {checked && <IconCheck size={12} />}
          </span>
        </button>
        <BrandMark size={18} className="source-icon" />
        <div className="doc-main">
          <button
            type="button"
            className="doc-title"
            data-doc-id={doc.id}
            data-tip={`打开原文 · ${doc.type} · ${formatChars(doc.charCount)} · v${revNo}`}
            onClick={() => handleOpen(doc.id)}
          >
            {doc.title}
          </button>
          <div className="sr-only doc-meta t-meta">
            <span className="tag tag-type tag-sunken">{doc.type}</span>
            {revNo >= 2 ? (
              <span className="mono doc-version" data-doc-version={revNo}>
                v{revNo}
              </span>
            ) : (
              <span className="sr-only doc-version" data-doc-version={revNo}>
                v{revNo}
              </span>
            )}
            <span className="doc-meta-chars">
              <span className="mono">{charParts[0]}</span>
              {charParts.length > 1 ? ` ${charParts.slice(1).join(' ')}` : ''}
            </span>
            {doc.source === 'discovery' && <span className="sr-only">发现区转入</span>}
            {doc.source === 'user' && doc.previousRevision && (
              <span
                className="tag tag-sunken sr-only"
                data-tip={`同名更新：保留原来源${doc.originSource === 'discovery' ? '获准公开的原文' : doc.originSource === 'demo' ? '演示资料' : doc.originSource === 'note' ? '笔记转来源' : '本地资料'}与旧版关联。新导入的内容默认不公开`}
              >
                本地更新
              </span>
            )}
            {doc.source === 'note' && (
              <span className="tag tag-accent sr-only" data-tip={`上游 ${(doc.upstreamNoteIds?.length ?? 1) + (doc.upstreamRefs?.length ?? 0)} 项`}>
                源自笔记
              </span>
            )}
            {wrongCount > 0 && (
              <span
                className="doc-wrong-count sr-only"
                data-doc-wrong-count={wrongCount}
                data-doc-wrong-revision={currentRevision.revisionId}
                data-tip={`当前版本同版原句错题待复习 ${wrongCount} 条`}
              >
                待复习 <span className="mono">{wrongCount}</span>
              </span>
            )}
          </div>
          {(doc.type === 'md' || doc.type === 'txt') && doc.pipeline !== 2 && (
            <div className="t-meta doc-legacy" data-legacy-parser="true">
              重新导入可改善公式与表格
              {typeof doc.rawText === 'string' && doc.rawText.length > 0 && (
                <button type="button" className="btn btn-sm" disabled={importing}
                  onClick={() => void importFiles([new File([doc.rawText!], `${doc.title}.${doc.type}`)], doc)}>
                  预览重新解析
                </button>
              )}
            </div>
          )}
        </div>
        {menu}
      </li>
    );
  };

  // 从原文阅读器返回时恢复列表滚动位置
  useLayoutEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = savedDocListScroll;
    }
  }, []);

  const handleOpen = (docId: string) => {
    savedDocListScroll = listRef.current?.scrollTop ?? 0;
    openReader(docId);
  };

  const handleRemove = (doc: Doc) => {
    const ok = window.confirm(`确定移除《${doc.title}》吗？已保存的摘录与闪卡不会被删除。`);
    if (ok) void removeDoc(doc.id);
  };

  return (
    <>
      <div className="panel-head left-head">
        <h2 className="t-panel">资料</h2>
        <div className="head-actions">
          {!inDrawer && <PanelToggle side="left" />}
          {inDrawer && onCloseDrawer && (
            <button
              type="button"
              className="btn btn-sm drawer-close"
              aria-label="关闭资料面板"
              onClick={onCloseDrawer}
            >
              关闭
            </button>
          )}
        </div>
      </div>

      <SourceTree renderDoc={renderDocRow} open={handleOpen} remove={handleRemove} list={listRef}
        onScroll={()=>{savedDocListScroll=listRef.current?.scrollTop??0}} add={
          <button
            type="button"
            className="btn add-material"
            data-import="true" data-tip="选择讲义、笔记或表格"
            onClick={pickFiles}
            disabled={importing}
          >
            <IconPlus size={14} />
            {importing ? '解析中…' : '添加资料'}
          </button>
      } scope={
      <div className="doc-scope" role="group"
        aria-label={`已勾选 ${checkedCount} / ${docs.length} 份 · ${docs.reduce((sum,d)=>sum+(checkedSet.has(d.id)?d.charCount:0),0)} 字`}>
        {docs.length > 0 && (
          <button
            type="button"
            className="scope-toggle" role="checkbox" aria-checked={allChecked ? true : checkedCount ? "mixed" : false}
            onClick={() => setAllChecked(!allChecked)}
          >
            选择全部
            <span className="scope-check"><span className={allChecked ? 'checkbox-box is-checked' : 'checkbox-box'}>
              {allChecked && <IconCheck size={13} />}
            </span></span>
          </button>
        )}
      </div>

      } />
    </>
  );
}

function ArchiveReader({
  inDrawer,
  onCloseDrawer,
}: {
  inDrawer?: boolean;
  onCloseDrawer?: () => void;
}) {
  const { leftView, backToList } = useXunye();
  const archive = leftView.archive;
  const snap = leftView.archiveSnapshot;
  const title = archive?.docTitle ?? snap?.title ?? '旧版来源';
  const notebookId = archive?.notebookId ?? snap?.notebookId ?? '';
  const notebookName = archive?.notebookName ?? snap?.notebookName;
  const revisionId = archive?.revisionId ?? snap?.revisionId ?? '';
  const revisionNo = archive?.revisionNo ?? snap?.revisionNo ?? 1;
  const message = leftView.archiveMessage ?? snap?.message ?? '已打开保留的旧版来源。';
  const quote = (leftView.archiveQuote ?? snap?.quote ?? '').trim();
  const fullText = archive?.readerText ?? '';
  let start = leftView.archiveStart ?? null;
  let end = leftView.archiveEnd ?? null;
  if ((start === null || end === null) && quote) {
    const sourceText = fullText || quote;
    const found = sourceText.indexOf(quote);
    if (found >= 0) {
      start = found;
      end = found + quote.length;
    }
  }
  if(fullText&&start!==null&&end!==null&&end>start){
    ({start,end}=expandMathRange(mathSpans(fullText),start,end));
  }
  return (
    <div className="archive-reader" data-old-source="true">
      <div className="panel-head reader-head">
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={event=>backToList(event.detail===0?'restore':undefined)}
          data-tip="返回原处"
        >
          <IconArrowLeft size={16} />
          返回
        </button>
        <div className="reader-tools">
          <span className="tag tag-mark">旧版保留</span>
          {!inDrawer && <PanelToggle side="left" />}
          {inDrawer && onCloseDrawer && (
            <button
              type="button"
              className="btn btn-sm drawer-close"
              aria-label="关闭资料面板"
              onClick={onCloseDrawer}
            >
              关闭
            </button>
          )}
        </div>
      </div>
      <div className="archive-reader-scroll">
        <article className="archive-reader-article">
          <h2 className="archive-reader-title">{title}</h2>
          <p className="t-meta archive-reader-meta">
            原出处版本：v{revisionNo} · 学习本{notebookName ? `《${notebookName}》` : ` ${notebookId}`} ·{' '}
            <span className="mono" data-tip={revisionId}>
              {revisionId.slice(0, 28)}
            </span>
          </p>
          {archive?.reason === SOURCE_REVISION_UPDATE_REASON && (
            <p className="t-meta archive-reader-prev" data-archive-prev="true">
              来自上一版本 v{revisionNo} · 显示当时的原文
            </p>
          )}
          <p className="archive-reader-message">{message}</p>
          {fullText ? (
            <div className="archive-reader-text">
              {start !== null && end !== null && start >= 0 && end > start && end <= fullText.length ? (
                <>
                  <MathText text={fullText.slice(0, start)}/>
                  <mark className="archive-reader-mark"><MathText text={fullText.slice(start, end)} offset={start}/></mark>
                  <MathText text={fullText.slice(end)} offset={end}/>
                </>
              ) : (
                <MathText text={fullText}/>
              )}
            </div>
          ) : (
            <blockquote className="archive-reader-quote"><MathText text={quote}/></blockquote>
          )}
        </article>
      </div>
    </div>
  );
}

interface ReaderProps {
  doc: Doc;
  followStart?:number;
  anchor?: SourceAnchorRef;
  highlightChunkId?: string;
  nonce: number;
  inDrawer?: boolean;
  embedded?: boolean;
  onCloseDrawer?: () => void;
}

interface ScrollGuard {
  current: boolean;
}

// 将目标元素滚到阅读区正中；表格单元格同时横向居中（减弱动态时直接到位）
function centerReaderElement(
  cont: HTMLElement,
  el: HTMLElement,
  reduced: boolean,
  progRef: ScrollGuard,
  timerRef: { current: number | null },
): void {
  const cRect = cont.getBoundingClientRect();
  const eRect = el.getBoundingClientRect();
  const maxTop = Math.max(0, cont.scrollHeight - cont.clientHeight);
  const desiredTop =
    cont.scrollTop + (eRect.top + eRect.height / 2) - (cRect.top + cRect.height / 2);
  const top = Math.min(Math.max(0, desiredTop), maxTop);
  const wrap = el.closest<HTMLElement>('.reader-table-wrap');
  let left: number | null = null;
  if (wrap) {
    const wRect = wrap.getBoundingClientRect();
    const maxLeft = Math.max(0, wrap.scrollWidth - wrap.clientWidth);
    const visibleLeft = wRect.left + wrap.clientLeft;
    const visibleRight = visibleLeft + wrap.clientWidth;
    let stickyLeftRight: number | null = null;
    if (wrap.closest('.reader.is-fixed-cols')) {
      const firstCol =
        wrap.querySelector<HTMLElement>('.reader-table thead th:first-child') ??
        wrap.querySelector<HTMLElement>('.reader-table tr > :first-child');
      const targetIsFirstCol = Boolean(
        firstCol &&
          (firstCol === el ||
            firstCol.contains(el) ||
            el.closest('tr')?.firstElementChild === el),
      );
      if (firstCol && !targetIsFirstCol && getComputedStyle(firstCol).position === 'sticky') {
        const firstColRight = firstCol.getBoundingClientRect().right;
        if (firstColRight > visibleLeft) stickyLeftRight = firstColRight;
      }
    }
    left = computeReaderTableScrollLeft({
      scrollLeft: wrap.scrollLeft,
      maxScrollLeft: maxLeft,
      targetCenter: eRect.left + eRect.width / 2,
      visibleLeft,
      visibleRight,
      stickyLeftRight,
    });
  }
  if (reduced) {
    progRef.current = false;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    cont.scrollTop = top;
    if (wrap && left !== null) wrap.scrollLeft = left;
    return;
  }
  progRef.current = true;
  if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  timerRef.current = window.setTimeout(() => {
    progRef.current = false;
  }, 1200);
  cont.scrollTo({ top, behavior: 'smooth' });
  if (wrap && left !== null) {
    wrap.scrollTo({ left, behavior: 'smooth' });
  }
}

// 只装饰行首控制词。保留所有空格和换行，选区与原文字符偏移继续一一对应。
function pythonSource(text: string, prefix: string) {
  return text.split(/^([ \t]*)(def|return|for|if|else|elif|while|break|continue|from|import|class|yield|raise)\b/gm)
    .map((word, index) => index % 3 === 2 ? <b key={prefix + index}>{word}</b> : word);
}

function Reader({
  doc,
  anchor,
  followStart,
  highlightChunkId,
  nonce,
  inDrawer = false,
  embedded = false,
  onCloseDrawer,
}: ReaderProps) {
  const {
    backToList,
    ws,
    mutateWs,
    chunks,
    addExcerpt,
    saveSelectionToNote,
    activeNotebookId,
    wrongAnswerIndex,
  } = useXunye();
  const scrollRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const [flashOn, setFlashOn] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
  }, [searchOpen]);
  const [searchState, setSearchState] = useState<{ docId: string; text: string }>({
    docId: doc.id,
    text: '',
  });
  const [searchIndex, setSearchIndex] = useState(0);
  const [searchNav, setSearchNav] = useState(0);
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  // 程序化平滑定位期间不因滚动事件清掉选区按钮，避免边定位边摘录时弹层闪退
  const progScrollRef = useRef(false);
  const progScrollTimerRef = useRef<number | null>(null);
  const visibleReadRafRef = useRef<number | null>(null);

  const query = searchState.docId === doc.id ? searchState.text : '';
  const matches = useMemo(
    () => (query.trim() ? searchSourceText(doc, query) : []),
    [doc, query],
  );
  const safeSearchIndex = matches.length > 0 ? Math.min(searchIndex, matches.length - 1) : 0;
  const activeMatch: SourceSearchMatch | null = matches[safeSearchIndex] ?? null;

  const revision = useMemo(() => sourceRevisionOf(doc), [doc]);
  const docWrongGroups = useMemo(
    () => wrongGroupsForDocRevision(wrongAnswerIndex, doc.id, revision.revisionId),
    [wrongAnswerIndex, doc.id, revision.revisionId],
  );
  const table = useMemo<CsvTableModel | null>(
    () => (doc.type === 'csv' ? csvTableOf(doc) : null),
    [doc],
  );

  const fallbackAnchor = useMemo(() => {
    if (anchor || !highlightChunkId) return null;
    const chunk = chunks.find((c) => c.id === highlightChunkId && c.docId === doc.id);
    if (!chunk) return null;
    return createSourceAnchor(doc, activeNotebookId, chunk.start, chunk.end);
  }, [anchor, highlightChunkId, chunks, doc, activeNotebookId]);

  const effectiveAnchor = anchor ?? fallbackAnchor;
  const resolution = useMemo<SourceAnchorResolution | null>(() => {
    if (!effectiveAnchor) return null;
    return resolveSourceAnchor(effectiveAnchor, { notebookId: activeNotebookId, docs: [doc] });
  }, [effectiveAnchor, doc, activeNotebookId]);
  const target: SourceAnchorResolution | null = resolution && resolution.ok ? resolution : null;
  const targetRange = target?.range ?? null;
  const targetKey = target && target.range
    ? `${doc.id}:${target.anchor?.revisionId ?? ''}:${target.range.start}:${target.range.end}:${nonce}`
    : '';
  const defaultFontPx = embedded && !inDrawer ? 14 : 17;
  const fontPx = ws.readerFontPx ?? defaultFontPx;
  const followIndex=followStart===undefined?-1:followBlock(doc.blocks,followStart);
  const currentLocator =
    query.trim() && activeMatch ? activeMatch.locator : target?.locator ?? defaultDocLocator(doc);

  // R3-1 已读范围：把当前阅读视口内实际露出的块记入当前修订的已读区间
  const markVisibleRead = useCallback(() => {
    const cont = scrollRef.current;
    if (!cont) return;
    const contRect = cont.getBoundingClientRect();
    if (contRect.width <= 0 || contRect.height <= 0) return;
    const visible = new Set<number>();
    cont.querySelectorAll<HTMLElement>('[data-block-index]').forEach((el) => {
      const index = Number(el.dataset.blockIndex);
      if (!Number.isInteger(index) || index < 0 || visible.has(index)) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      if (rect.bottom > contRect.top + 4 && rect.top < contRect.bottom - 4) {
        visible.add(index);
      }
    });
    if (visible.size === 0) return;
    const additions = [...visible]
      .map((index) => readRangeForBlock(doc, index))
      .filter((range): range is ReadRange => Boolean(range));
    if (additions.length === 0) return;
    mutateWs((prev) => {
      const current = prev.readRanges ?? [];
      const merged = mergeReadRanges(current, additions, doc.readerText.length);
      if (merged === current) return prev;
      return { ...prev, readRanges: merged };
    });
  }, [doc, mutateWs]);

  const scheduleMarkVisibleRead = useCallback(() => {
    if (visibleReadRafRef.current !== null) return;
    visibleReadRafRef.current = window.requestAnimationFrame(() => {
      visibleReadRafRef.current = null;
      markVisibleRead();
    });
  }, [markVisibleRead]);

  useEffect(() => {
    scheduleMarkVisibleRead();
    return () => {
      if (visibleReadRafRef.current !== null) {
        window.cancelAnimationFrame(visibleReadRafRef.current);
        visibleReadRafRef.current = null;
      }
    };
  }, [doc.id, revision.revisionId, scheduleMarkVisibleRead]);

  useEffect(() => {
    scheduleMarkVisibleRead();
  }, [targetKey, scheduleMarkVisibleRead]);

  // 小节跟随停在开头，不画高亮。字体或公式异步排版后复位，读者一操作就交还滚动权。
  useLayoutEffect(()=>{
    const pane=scrollRef.current,article=articleRef.current;
    if(!pane||!article||target||followStart===undefined||followIndex<0)return;
    const el=article.querySelector<HTMLElement>('[data-block-index="'+followIndex+'"]');
    if(!el)return;
    setSearchOpen(false);
    setSearchState({docId:doc.id,text:''});
    const place=()=>{
      const delta=sectionLineTop(el,followStart-doc.blocks[followIndex].start)-pane.getBoundingClientRect().top-16;
      const top=Math.max(0,pane.scrollTop+delta);
      const tail=Math.max(0,Math.ceil(top+pane.clientHeight-article.offsetHeight-16));
      pane.style.paddingBottom=Math.max(28,tail)+'px';
      pane.scrollTo({top,behavior:'instant'});
    };
    place();
    const observer=new ResizeObserver(place);
    observer.observe(article);observer.observe(pane);
    const events=new AbortController();
    const stop=()=>{events.abort();observer.disconnect()};
    for(const event of ['wheel','pointerdown','touchstart','keydown'])pane.addEventListener(event,stop,{passive:true,signal:events.signal});
    return ()=>{stop();pane.style.removeProperty('padding-bottom')};
  },[doc,followIndex,followStart,nonce,target]);

  // 目标定位：居中，减弱动态时直接到位（布局阶段完成，避免首帧还能看到滚动过程）
  useLayoutEffect(() => {
    const cont = scrollRef.current;
    if (!cont) return;
    if (!target) {
      if(followStart!==undefined)return;
      cont.scrollTop = 0;
      const wrap = cont.querySelector<HTMLElement>('.reader-table-wrap');
      if (wrap) wrap.scrollLeft = 0;
      return;
    }
    const cellTarget =
      target.kind === 'table'
        ? cont.querySelector<HTMLElement>('.reader-cell[data-hit="true"]')
        : null;
    const el =
      cellTarget ??
      cont.querySelector<HTMLElement>('.reader-hit') ??
      cont.querySelector<HTMLElement>('[data-hit="true"]') ??
      cont.querySelector<HTMLElement>('.reader-page.is-target');
    if (!el) return;
    const instant = reducedMotion || inDrawer;
    centerReaderElement(cont, el, instant, progScrollRef, progScrollTimerRef);
    // 抽屉首开、列表切纸面或公式异步排版完成后，若标亮句偏离中线或压底边则即时复位，用户主动滚动后交还控制权。
    const controller = new AbortController();
    const cancel = () => controller.abort();
    for (const event of ['wheel','touchstart','pointerdown','keydown']) {
      cont.addEventListener(event,cancel,{signal:controller.signal,passive:true});
    }
    const recenterIfDrifted = () => {
      if(controller.signal.aborted||!cont.contains(el))return;
      const r=el.getBoundingClientRect(), box=cont.getBoundingClientRect();
      if(box.height<=0||r.height<=0)return;
      const offCenter=Math.abs((r.top+r.bottom-box.top-box.bottom)/2)>12;
      const clipped=r.top<box.top+16||r.bottom>box.bottom-16;
      if(offCenter||clipped)centerReaderElement(cont,el,true,progScrollRef,progScrollTimerRef);
    };
    const frame = instant ? requestAnimationFrame(recenterIfDrifted) : null;
    const article = articleRef.current;
    let lastHeight = article?.scrollHeight ?? 0;
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      const nextHeight = article?.scrollHeight ?? 0;
      if (!instant && nextHeight === lastHeight) return;
      lastHeight = nextHeight;
      recenterIfDrifted();
    }) : null;
    if (observer) {
      if (instant) observer.observe(cont);
      if (article) observer.observe(article);
    }
    const timer = window.setTimeout(()=>{
      recenterIfDrifted();
      observer?.disconnect();
      cancel();
    }, instant ? 650 : 480);
    return ()=>{
      if(frame !== null) cancelAnimationFrame(frame);
      observer?.disconnect();
      cancel();
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey, doc.id, reducedMotion,followStart,inDrawer]);

  // 强高亮 900ms 回落；减弱动态时从渲染上直接使用常驻高亮
  useLayoutEffect(() => {
    if (!target || reducedMotion) {
      setFlashOn(false);
      return;
    }
    setFlashOn(true);
    const timer = window.setTimeout(() => setFlashOn(false), 950);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey, reducedMotion]);

  useEffect(
    () => () => {
      if (progScrollTimerRef.current !== null) {
        window.clearTimeout(progScrollTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
  }, [doc.id, targetKey]);

  // 搜索跳转：滚动到当前匹配并居中
  useEffect(() => {
    if (searchNav === 0) return;
    if (!query.trim() || !activeMatch) return;
    const cont = scrollRef.current;
    if (!cont) return;
    const el =
      cont.querySelector<HTMLElement>('[data-search-current="true"]') ??
      cont.querySelector<HTMLElement>(`[data-block-index="${activeMatch.blockIndex}"]`);
    if (el) centerReaderElement(cont, el, reducedMotion, progScrollRef, progScrollTimerRef);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchNav, activeMatch?.start, activeMatch?.end, query, reducedMotion]);

  const handleSearchInput = (value: string) => {
    setSearchState({ docId: doc.id, text: value });
    setSearchIndex(0);
    if (value.trim()) setSearchNav((n) => n + 1);
  };

  const gotoMatch = (delta: number) => {
    if (matches.length === 0) return;
    setSearchIndex((prev) => {
      const base = Math.min(prev, matches.length - 1);
      return (base + delta + matches.length) % matches.length;
    });
    setSearchNav((n) => n + 1);
  };

  const handleSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      backToList('escape');
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (matches.length > 0) gotoMatch(e.shiftKey ? -1 : 1);
    }
  };

  // 选区摘录：把 DOM 选区换算回原文字符区间，保存精确来源锚点
  const setFont = (delta: number) => {
    mutateWs((prev) => ({
      ...prev,
      readerFontPx: Math.min(22, Math.max(14, (prev.readerFontPx ?? defaultFontPx) + delta)),
    }));
  };

  const isDsSource = ws.study?.pack?.id === SERIES.ds;
  const renderMarkedText = (text: string, globalStart: number, keyPrefix: string, code = false): ReactNode => {
    if (!text) return text;
    const content = (part: string, offset: number) => code ? (isDsSource ? pythonSource(part, keyPrefix + offset + '-') : part) :
      <MathText key={keyPrefix + offset} text={part} offset={offset} />;
    const globalEnd = globalStart + text.length;
    interface Interval {
      s: number;
      e: number;
      hit: boolean;
      search: boolean;
      current: boolean;
    }
    const intervals: Interval[] = [];
    if (targetRange && targetRange.end > globalStart && targetRange.start < globalEnd) {
      intervals.push({
        s: Math.max(targetRange.start, globalStart),
        e: Math.min(targetRange.end, globalEnd),
        hit: true,
        search: false,
        current: false,
      });
    }
    matches.forEach((m, idx) => {
      if (m.end > globalStart && m.start < globalEnd) {
        intervals.push({
          s: Math.max(m.start, globalStart),
          e: Math.min(m.end, globalEnd),
          hit: false,
          search: true,
          current: idx === safeSearchIndex,
        });
      }
    });
    if (intervals.length === 0) return content(text, globalStart);
    // 搜索、引用或旧高亮可以落在公式内部。只展开显示范围，绝不改变原记录的位置。
    if (!code) {
      const formulas=mathSpans(text,globalStart);
      for (const mark of intervals) {
        const range=expandMathRange(formulas,mark.s,mark.e);
        mark.s=range.start;
        mark.e=range.end;
      }
    }
    const points = new Set<number>([0, text.length]);
    for (const it of intervals) {
      points.add(it.s - globalStart);
      points.add(it.e - globalStart);
    }
    const sorted = [...points].sort((a, b) => a - b);
    const nodes: ReactNode[] = [];
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i];
      const b = sorted[i + 1];
      if (b <= a) continue;
      const segStart = globalStart + a;
      const segEnd = globalStart + b;
      const hit = intervals.some((it) => it.hit && it.s <= segStart && it.e >= segEnd);
      const searchInterval = intervals.find(
        (it) => it.search && it.s <= segStart && it.e >= segEnd,
      );
      const search = Boolean(searchInterval);
      const current = Boolean(searchInterval?.current);
      if (!hit && !search) {
        nodes.push(content(text.slice(a, b), segStart));
        continue;
      }
      const classes: string[] = [];
      if (hit) {
        classes.push('reader-hit');
        if (flashOn && !reducedMotion) classes.push('reader-hit--flash');
      }
      if (search) {
        classes.push('reader-search-hit');
        if (current) classes.push('is-current');
      }
      nodes.push(
        <mark
          key={`${keyPrefix}-${a}-${nonce}`}
          className={classes.join(' ')}
          data-search-current={current ? 'true' : undefined}
        >
          {content(text.slice(a, b), segStart)}
        </mark>,
      );
    }
    return nodes;
  };

  const renderBlockNode = (block: ReaderBlock, blockIndex: number) => {
    const hit = Boolean(targetRange && targetRange.end > block.start && targetRange.start < block.end);
    const paragraphNo = paragraphNumberAt(doc, blockIndex);
    if (block.type === 'h') {
      return (
        <h2
          key={blockIndex}
          className={`reader-h ${hit ? 'is-hit' : ''}`}
          data-block-index={blockIndex}
          data-hit={hit ? 'true' : undefined}
        >
          {renderMarkedText(block.text, block.start, `h-${blockIndex}`)}
        </h2>
      );
    }
    const wrongHere = docWrongGroups.filter((group) => {
      const anchor = group.anchor;
      if (!anchor) return false;
      if (anchor.sourceId !== doc.id || anchor.revisionId !== revision.revisionId) return false;
      return anchor.start < block.end && anchor.end > block.start;
    });
    const hasWrongSource = wrongHere.length > 0;
    const wrongCountHere = wrongHere.reduce((sum, group) => sum + group.count, 0);
    const renderRow = (row: ReaderCell[], rowIndex: number) => {
      const Cell = rowIndex === 0 ? 'th' : 'td';
      return (
        <tr key={rowIndex}>
          {row.map((cell, col) => {
            const selected = targetRange && targetRange.start < cell.end && targetRange.end > cell.start;
            return (
              <Cell key={col} className={`reader-cell${selected ? ' is-hit' : ''}`}
                scope={rowIndex === 0 ? 'col' : undefined}
                data-block-index={blockIndex} data-block-offset={cell.start - block.start}
                data-hit={selected ? 'true' : undefined}>
                {renderMarkedText(cell.text, cell.start, `md-${blockIndex}-${rowIndex}-${col}`)}
              </Cell>
            );
          })}
        </tr>
      );
    };
    const paragraph = block.table ? (
      <div key={blockIndex} className={'reader-table-wrap reader-md-table-wrap'+(ws.study?.pack?.ptpack?' xy-table-wrap':'')}
        role="region"
        data-block-index={blockIndex} data-paragraph-no={paragraphNo ?? undefined}
        data-wrong-source={hasWrongSource ? 'true' : undefined}
        data-wrong-count={hasWrongSource ? wrongCountHere : undefined}
        data-hit={hit ? 'true' : undefined} tabIndex={0} aria-label={`第 ${paragraphNo} 段表格`}>
        <table className={'reader-table reader-md-table'+(ws.study?.pack?.ptpack?' xy-table':'')}>
          <thead>{renderRow(block.table.headers, 0)}</thead>
          <tbody>{block.table.rows.map((row, index) => renderRow(row, index + 1))}</tbody>
        </table>
      </div>
    ) : (
      <p
        key={hasWrongSource ? undefined : blockIndex}
        className={`reader-p ${hit ? 'is-hit' : ''}${hasWrongSource ? ' has-wrong-source' : ''}`.trim()}
        data-block-index={blockIndex}
        data-hit={hit ? 'true' : undefined}
        data-wrong-source={hasWrongSource ? 'true' : undefined}
        data-wrong-count={hasWrongSource ? wrongCountHere : undefined}
        data-paragraph-no={paragraphNo ?? undefined}
      >
        {block.code ? <code className="reader-code">{renderMarkedText(block.text, block.start, `code-${blockIndex}`, true)}</code>
          : renderMarkedText(block.text, block.start, `p-${blockIndex}`)}
      </p>
    );
    if (!hasWrongSource) return paragraph;
    return (
      <Fragment key={blockIndex}>
        {paragraph}
        <div className="reader-wrong-notes" data-reader-wrong-notes="true">
          {wrongHere.slice(0, 2).map((group) => (
            <div
              key={group.key}
              className="reader-wrong-note"
              data-wrong-cause={group.cause.kind}
              data-consecutive-wrong={
                group.consecutiveWrong >= 2 ? String(group.consecutiveWrong) : undefined
              }
            >
              <span className="reader-wrong-tag" data-wrong-cause={group.cause.kind}>
                {group.cause.label}
              </span>
              <span className="t-meta">概念：{group.concept}</span>
              <span className="t-meta">标准答案：{group.standardAnswerLabel}</span>
              <span className="t-meta">你的选择：{group.latest.userChoiceLabel}</span>
              <span className="t-meta">
                同版原句：v{group.revisionNo ?? '—'} · 第 {group.paragraphNo ?? '—'} 段
              </span>
              {group.consecutiveWrong >= 2 && (
                <span className="reader-wrong-streak">
                  连续错 {group.consecutiveWrong} 次
                </span>
              )}
            </div>
          ))}
        </div>
      </Fragment>
    );
  };

  const renderBlocks = () => {
    if (doc.type === 'pdf' && doc.blocks.some((b) => b.loc)) {
      const groups: {
        pageNo: number | null;
        loc?: ReaderBlockLoc;
        startBlock: number;
        items: { block: ReaderBlock; index: number }[];
      }[] = [];
      doc.blocks.forEach((block, index) => {
        const loc = block.loc;
        const last = groups[groups.length - 1];
        if (loc) {
          if (last && last.pageNo === loc.pageNo) {
            last.items.push({ block, index });
          } else {
            groups.push({
              pageNo: loc.pageNo,
              loc,
              startBlock: index,
              items: [{ block, index }],
            });
          }
        } else if (last && last.pageNo === null) {
          last.items.push({ block, index });
        } else {
          groups.push({ pageNo: null, startBlock: index, items: [{ block, index }] });
        }
      });
      return (
        <div className="reader-blocks">
          {groups.map((group) => {
            const nodes = group.items.map(({ block, index }) => renderBlockNode(block, index));
            if (group.pageNo === null || !group.loc) {
              return <Fragment key={`g-${group.startBlock}`}>{nodes}</Fragment>;
            }
            const loc = group.loc;
            const isTargetPage = target?.page?.pageNo === group.pageNo;
            return (
              <section
                key={`page-${group.pageNo}-${group.startBlock}`}
                className={`reader-page ${isTargetPage ? 'is-target' : ''}`}
                data-page-no={group.pageNo}
                data-target={isTargetPage ? 'true' : undefined}
                data-page-box={`${loc.pageBox.x},${loc.pageBox.y},${loc.pageBox.width},${loc.pageBox.height}`}
                data-page-width={loc.pageWidth}
                data-page-height={loc.pageHeight}
                aria-label={`第 ${group.pageNo} 页`}
              >
                <div className="reader-page-label t-meta">
                  第 <span className="mono">{group.pageNo}</span> 页 · 页框{' '}
                  <span className="mono">
                    {Math.round(loc.pageWidth)}×{Math.round(loc.pageHeight)}
                  </span>
                </div>
                <div className="reader-page-body">{nodes}</div>
              </section>
            );
          })}
        </div>
      );
    }
    return (
      <div className="reader-blocks">
        {doc.blocks.map((block, index) => renderBlockNode(block, index))}
      </div>
    );
  };

  const renderTable = (model: CsvTableModel) => {
    const columns = model.headers.length;
    const widths: number[] = [];
    for (let col = 0; col < columns; col++) {
      let maxLen = String(model.headers[col] ?? '').length;
      for (const row of model.rows) {
        const len = String(row[col] ?? '').length;
        if (len > maxLen) maxLen = len;
      }
      widths.push(Math.min(240, Math.max(88, maxLen * 14 + 28)));
    }
    const cellProps = (csvRow: number, col: number, valueText: string) => {
      const segment = csvCellSegment(doc, model, csvRow, col);
      const isTargetCell =
        target?.kind === 'table' &&
        target.table?.csvRow === csvRow &&
        target.table?.col === col;
      const hit = Boolean(
        isTargetCell ||
          (targetRange &&
            segment &&
            targetRange.end > segment.globalStart &&
            targetRange.start < segment.globalEnd),
      );
      const display = segment ? segment.displayText : valueText;
      const content = segment
        ? renderMarkedText(display, segment.globalStart, `t-${csvRow}-${col}`)
        : valueText;
      return {
        segment,
        hit,
        content,
      };
    };
    return (
      <div className="reader-table-wrap">
        <table className="reader-table">
          <colgroup>
            {widths.map((width, col) => (
              <col key={col} style={{ width }} />
            ))}
          </colgroup>
          <thead>
            <tr>
              {model.headers.map((headerText, col) => {
                const info = cellProps(0, col, headerText);
                return (
                  <th
                    key={`h-${col}`}
                    scope="col"
                    className={`reader-cell reader-th ${info.hit ? 'is-hit' : ''}`}
                    data-row={0}
                    data-col={col}
                    data-hit={info.hit ? 'true' : undefined}
                    data-block-index={info.segment?.blockIndex}
                    data-block-offset={
                      info.segment ? info.segment.displayStart - info.segment.blockStart : undefined
                    }
                    data-tip={info.segment?.columnName ?? headerText}
                  >
                    {info.content}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {model.rows.map((row, rowIndex) => {
              const csvRow = rowIndex + 1;
              return (
                <tr key={`r-${csvRow}`} data-row={csvRow}>
                  {model.headers.map((_, col) => {
                    const valueText = row[col] ?? '';
                    const info = cellProps(csvRow, col, valueText);
                    return (
                      <td
                        key={`c-${csvRow}-${col}`}
                        className={`reader-cell ${info.hit ? 'is-hit' : ''}`}
                        data-row={csvRow}
                        data-col={col}
                        data-hit={info.hit ? 'true' : undefined}
                        data-block-index={info.segment?.blockIndex}
                        data-block-offset={
                          info.segment ? info.segment.displayStart - info.segment.blockStart : undefined
                        }
                      >
                        {info.content}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <>
      <div className="panel-head reader-head">
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={event=>backToList(searchOpen||event.detail===0?'restore':undefined)}
          data-tip="返回原处"
        >
          <IconArrowLeft size={16} />
          返回
        </button>
        <div className="reader-tools">
          <button type="button" className="icon-btn plain reader-search-toggle"
            aria-label="搜索原文" aria-expanded={searchOpen} aria-controls="reader-search"
            data-tip="搜索原文" onClick={() => {
              if (searchOpen) handleSearchInput('');
              setSearchOpen(!searchOpen);
            }}>
            <IconSearch size={16} />
          </button>
          <button
            type="button"
            className="icon-btn plain reader-font-btn"
            aria-label="缩小正文字号"
            data-tip="缩小正文字号"
            onClick={() => setFont(-1)}
            disabled={fontPx <= 14}
          >
            <span aria-hidden="true">A−</span>
          </button>
          <button
            type="button"
            className="icon-btn plain reader-font-btn"
            aria-label="放大正文字号"
            data-tip="放大正文字号"
            onClick={() => setFont(1)}
            disabled={fontPx >= 22}
          >
            <span aria-hidden="true">A+</span>
          </button>
          {!inDrawer && <PanelToggle side="left" />}
          {inDrawer && onCloseDrawer && (
            <button
              type="button"
              className="btn btn-sm drawer-close"
              aria-label="关闭资料面板"
              onClick={onCloseDrawer}
            >
              关闭
            </button>
          )}
        </div>
      </div>
      <div className="reader-toolbar" id="reader-search" hidden={!searchOpen}>
        <div className="reader-search" role="search">
          <input
            type="text"
            ref={searchRef}
            className="input reader-search-input"
            placeholder="原文内搜索"
            aria-label="原文内搜索"
            value={query}
            onChange={(e) => handleSearchInput(e.target.value)}
            onKeyDown={handleSearchKeyDown}
          />
          <span
            className="reader-search-count mono"
            aria-live="polite"
            data-search-count={matches.length}
          >
            {query.trim() ? `${matches.length ? safeSearchIndex + 1 : 0}/${matches.length}` : '0/0'}
          </span>
          <button
            type="button"
            className="icon-btn plain reader-search-btn"
            aria-label="上一处匹配"
            data-tip="上一处（Shift+Enter）"
            onClick={() => gotoMatch(-1)}
            disabled={matches.length === 0}
          >
            <span className="mono" aria-hidden="true">↑</span>
          </button>
          <button
            type="button"
            className="icon-btn plain reader-search-btn"
            aria-label="下一处匹配"
            data-tip="下一处（Enter）"
            onClick={() => gotoMatch(1)}
            disabled={matches.length === 0}
          >
            <span className="mono" aria-hidden="true">↓</span>
          </button>
        </div>
      </div>
      <div
        className="reader-scroll"
        data-follow-block={followIndex<0?undefined:followIndex}
        ref={scrollRef}
        onScroll={() => {
          scheduleMarkVisibleRead();
          if (progScrollRef.current) {
            if (progScrollTimerRef.current !== null) {
              window.clearTimeout(progScrollTimerRef.current);
            }
            progScrollTimerRef.current = window.setTimeout(() => {
              progScrollRef.current = false;
            }, 160);
            return;
          }
        }}
        onWheel={() => {
          progScrollRef.current = false;
        }}
        onTouchMove={() => {
          progScrollRef.current = false;
        }}
      >
        <article
          className="reader t-reader is-fixed-cols"
          ref={articleRef}
          style={{ fontSize: `calc(${fontPx}px + var(--text-delta))` }}
          data-notebook-id={activeNotebookId}
          data-ds-source={isDsSource || undefined}
          data-source-id={doc.id}
          data-revision-id={revision.revisionId}
          data-revision-no={revision.revisionNo}
          data-fixed-cols="true"
        >
          <header className="reader-doc-head">
            <h1 className="t-section reader-title">{doc.title}</h1>
            <div className="t-meta reader-meta">
              <span className="tag tag-type tag-sunken">{doc.type}</span>
              <span className="reader-file" data-file-type={doc.type}>
                文件：{doc.title}.{doc.type}
              </span>
              <span className="reader-version" data-tip={revision.revisionId}>
                版本：v{revision.revisionNo}
              </span>
              <span className="reader-locator" data-tip="当前位置">
                {currentLocator}
              </span>
              <span>
                {formatChars(doc.charCount)}
              </span>
              {doc.source === 'demo' && <span>示例资料</span>}
              {doc.source === 'discovery' && <span>由发现区读完全文并主动勾选后纳入</span>}
              {doc.previousRevision && (
                <span data-reader-local-revision="true">
                  更新前来自
                  {doc.originSource === 'discovery'
                    ? '获准公开的原文'
                    : doc.originSource === 'demo'
                      ? '演示资料'
                      : doc.originSource === 'note'
                        ? '笔记转来源'
                        : '本地资料'}
                  · 新正文按用户导入资料处理
                </span>
              )}
              {doc.source === 'note' && (
                <span>
                  由笔记转为本内新来源 · 上游{' '}
                  <span className="mono">
                    {(doc.upstreamNoteIds?.length ?? 1) + (doc.upstreamRefs?.length ?? 0)}
                  </span>{' '}
                  项
                </span>
              )}
            </div>
          </header>
          <HighlightOverlay surface="source" packId={ws.study?.pack?.id??activeNotebookId}
            nodeId={ws.guide?.nodes.find(n=>n.id===ws.guide?.at&&n.spans.some(s=>s.docId===doc.id))?.id??doc.id}>
          {doc.type === 'csv' && table && table.headers.length > 0 ? (
            <div className="reader-blocks reader-blocks-table">{renderTable(table)}</div>
          ) : (
            renderBlocks()
          )}
          </HighlightOverlay>
        </article>
      </div>
    </>
  );
}
