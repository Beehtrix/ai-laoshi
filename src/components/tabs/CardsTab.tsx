import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { MathText } from '../MathText';
import { displayProvenance } from '../../lib/provenance';
import { sourceRevisionOf } from '../../lib/sourceAnchor';
import type { Card, CardEvidence, CardRating, CardStatus } from '../../lib/types';
import {
  CARD_BOX_LABELS,
  CARD_ORIGIN_LABELS,
  cardBoxLabel,
  cardBoxOf,
  cardDueAtOf,
  cardOriginOf,
  countCardBoxes,
  formatCardDueDate,
  getRatingSchedulePreview,
  isWrongCard,
  serializeCardsCsv,
  shuffleCards,
} from '../../lib/cardReview';
import { useXunye } from '../../state/XunyeContext';
import { CitationChip } from '../CitationChip';
import { useTabScroll } from './useTabScroll';
import { useTabSelection } from './useTabSelection';

const STATUS_LABEL: Record<CardStatus, string> = {
  new: '未学习',
  review: '待复习',
  known: '已掌握',
};

function statusTagClass(status: CardStatus): string {
  if (status === 'review') return 'tag tag-weak';
  if (status === 'known') return 'tag tag-ok';
  return 'tag tag-sunken';
}

function boxTagClass(rating: CardRating): string {
  if (rating === 'known') return 'tag tag-ok';
  if (rating === 'unknown') return 'tag tag-weak';
  return 'tag tag-sunken';
}

function formatReviewTime(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function CardsTab({ tabId }: { tabId: string }) {
  const {
    ws,
    docs,
    generateCards,
    rateCard,
    removeCard,
    citationOf,
    setTabState,
    pickFiles,
    importCardsFromCsv,
    openCardSource,
  } = useXunye();
  const { ref: scrollRef, onScroll } = useTabScroll(tabId);
  const { onMouseUp } = useTabSelection(tabId);
  const savedTabState = ws.tabStates[tabId];
  const cards = ws.cards;
  const [filter, setFilter] = useState<'all' | 'wrong'>(() =>
    savedTabState?.cardsFilter === 'wrong' ? 'wrong' : 'all',
  );
  const [shuffled, setShuffled] = useState<boolean>(() => Boolean(savedTabState?.cardsShuffled));
  const [shuffleSeed, setShuffleSeed] = useState<number>(() => savedTabState?.cardsShuffleSeed ?? 1);
  const [reduceMotion, setReduceMotion] = useState<boolean>(() =>
    Boolean(savedTabState?.cardsReduceMotion),
  );
  const [index, setIndex] = useState<number>(() => Math.max(0, savedTabState?.cardsIndex ?? 0));
  const [flipped, setFlipped] = useState(false);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const paperRef = useRef<HTMLDivElement>(null);
  const tools = useRef<HTMLDetailsElement>(null);
  const paperOpenBtnRef = useRef<HTMLElement>(null);
  const face = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const dismiss = (event: Event) => {
      const menu = tools.current;
      if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, []);

  const checkedCount = ws.checkedDocIds.filter((id) => docs.some((d) => d.id === id)).length;

  const baseDeck = useMemo(
    () => (filter === 'wrong' ? cards.filter(isWrongCard) : cards),
    [cards, filter],
  );
  const deck = useMemo(
    () => (shuffled ? shuffleCards(baseDeck, shuffleSeed) : baseDeck),
    [baseDeck, shuffled, shuffleSeed],
  );
  const wrongCount = useMemo(() => cards.filter(isWrongCard).length, [cards]);

  const stats = useMemo(() => {
    const boxCounts = countCardBoxes(cards);
    let fresh = 0;
    for (const card of cards) {
      if (card.status === 'new' && !card.box) fresh += 1;
    }
    return { ...boxCounts, fresh, wrong: wrongCount };
  }, [cards, wrongCount]);

  const safeIndex = deck.length > 0 ? Math.min(index, deck.length - 1) : 0;
  const card: Card | undefined = deck[safeIndex];
  useEffect(() => { if (face.current) face.current.scrollTop = 0; }, [card?.id, flipped]);

  useEffect(() => {
    if (index >= deck.length) {
      const next = deck.length > 0 ? deck.length - 1 : 0;
      setIndex(next);
      setFlipped(false);
    }
  }, [deck.length, index]);

  useEffect(() => {
    if (overlayOpen && !card) setOverlayOpen(false);
  }, [overlayOpen, card]);

  useEffect(() => {
    if (!overlayOpen) return;
    paperRef.current?.focus();
  }, [overlayOpen, safeIndex]);

  const goTo = useCallback(
    (next: number) => {
      if (deck.length === 0) return;
      const safe = ((next % deck.length) + deck.length) % deck.length;
      setIndex(safe);
      setFlipped(false);
      setTabState(tabId, { cardsIndex: safe });
    },
    [deck.length, setTabState, tabId],
  );

  const closePaper = useCallback(() => {
    setOverlayOpen(false);
    paperOpenBtnRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('.palette-overlay, .quiz-curtain')) return;
      const t = e.target as HTMLElement | null;
      const interactive = Boolean(
        t &&
          (t.tagName === 'INPUT' ||
            t.tagName === 'TEXTAREA' ||
            t.tagName === 'SELECT' ||
            t.tagName === 'BUTTON' ||
            t.tagName === 'A' ||
            t.isContentEditable),
      );
      if (e.key === 'Escape' && overlayOpen) {
        e.preventDefault();
        e.stopPropagation();
        closePaper();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (interactive) return;
      if (e.code === 'Space') {
        e.preventDefault();
        setFlipped((f) => !f);
      } else if (e.key === 'ArrowRight' && deck.length > 0) {
        e.preventDefault();
        goTo(safeIndex + 1);
      } else if (e.key === 'ArrowLeft' && deck.length > 0) {
        e.preventDefault();
        goTo(safeIndex - 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closePaper, deck.length, goTo, overlayOpen, safeIndex]);

  const cite = card?.chunkId ? citationOf(card.chunkId, 1) : null;
  const schedule = getRatingSchedulePreview(Date.now(),card ?? undefined);

  const sourceView = (target: Card) => {
    const evidence = target.evidence ?? [];
    const evidenceWithAnchor = evidence.find((item) => item.anchor);
    const anchor = target.anchor ?? evidenceWithAnchor?.anchor;
    const docId = target.docId || evidence[0]?.docId || '';
    const doc = docs.find((item) => item.id === docId);
    const sameRevision =
      !target.revisionId || !doc || sourceRevisionOf(doc).revisionId === target.revisionId;
    const canReturn = Boolean(anchor) || Boolean(doc && sameRevision);
    const returnTitle = canReturn
      ? anchor
        ? '回到同版原句位置'
        : '打开资料原文位置'
      : '这张卡没有可回跳的同版原文出处';
    const sourceQuote =
      target.sourceQuote || evidence.find((item) => item.quote)?.quote || '';
    const docTitle = target.docTitle || evidence[0]?.docTitle || '未记录出处';
    const heading = evidence[0]?.heading || '';
    const originLabel = CARD_ORIGIN_LABELS[cardOriginOf(target)];
    const targetHistory = target.reviewHistory ?? [];
    const targetCite = target.chunkId ? citationOf(target.chunkId, 1) : null;
    const multiEvidence = evidence.length > 1;
    const evidenceCanReturn = (item: CardEvidence) => {
      if (item.anchor) return true;
      const itemDoc = docs.find((docItem) => docItem.id === item.docId);
      if (!itemDoc) return false;
      return !item.revisionId || sourceRevisionOf(itemDoc).revisionId === item.revisionId;
    };
    const anyEvidenceCanReturn =
      evidence.length > 0 ? evidence.some(evidenceCanReturn) : canReturn;
    if (multiEvidence) {
      return (
        <div
          className="flashcard-source"
          data-card-source={target.id}
          data-can-return={anyEvidenceCanReturn ? 'true' : 'false'}
          data-card-evidence-count={evidence.length}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flashcard-source-meta t-meta">
            <span>
              出处：{originLabel} · 共 <span className="mono">{evidence.length}</span> 条原句
            </span>
            <span>{displayProvenance(target.provenance, { createdAt: target.createdAt })}</span>
          </div>
          <div className="flashcard-evidence-list">
            {evidence.map((item, evidenceIndex) => {
              const itemCanReturn = evidenceCanReturn(item);
              const itemAnchor = item.anchor;
              const itemTitle = itemCanReturn
                ? itemAnchor
                  ? '回到同版原句位置'
                  : '打开资料原文位置'
                : '这张卡没有可回跳的同版原文出处';
              return (
                <div
                  key={`${target.id}-evidence-${evidenceIndex}`}
                  className="flashcard-evidence-item"
                  data-card-evidence-index={evidenceIndex}
                >
                  <div className="flashcard-source-meta t-meta">
                    <span>
                      原句 <span className="mono">{evidenceIndex + 1}</span> · 《
                      {item.docTitle || docTitle}》
                    </span>
                    {item.revisionNo !== undefined && (
                      <span className="mono">v{item.revisionNo}</span>
                    )}
                    {item.heading && <span>{item.heading}</span>}
                  </div>
                  {item.quote ? (
                    <blockquote
                      className="flashcard-quote"
                      data-card-quote={target.id}
                    >
                      <MathText text={item.quote} />
                    </blockquote>
                  ) : (
                    <p className="t-meta">未记录原文原句。</p>
                  )}
                  <div className="flashcard-source-actions">
                    <button
                      type="button"
                      className="btn btn-sm"
                      data-card-open-source={
                        evidenceIndex === 0 ? target.id : `${target.id}-${evidenceIndex}`
                      }
                      data-card-evidence-index={evidenceIndex}
                      disabled={!itemCanReturn}
                      data-tip={itemTitle}
                      onClick={(e) => {
                        e.stopPropagation();
                        openCardSource(target, evidenceIndex);
                      }}
                    >
                      回原句 {evidenceIndex + 1}
                    </button>
                    {evidenceIndex === 0 && targetCite && <CitationChip citation={targetCite} />}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      );
    }
    return (
      <div
        className="flashcard-source"
        data-card-source={target.id}
        data-can-return={canReturn ? 'true' : 'false'}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flashcard-source-meta t-meta">
          <span>
            出处：{originLabel} · 《{docTitle}》
          </span>
          {target.revisionNo !== undefined && <span className="mono">v{target.revisionNo}</span>}
          <span>{displayProvenance(target.provenance, { createdAt: target.createdAt })}</span>
        </div>
        {sourceQuote ? (
          <blockquote className="flashcard-quote" data-card-quote={target.id}>
            <MathText text={sourceQuote} />
          </blockquote>
        ) : (
          <p className="t-meta">未记录原文原句。</p>
        )}
        {heading && <p className="t-meta flashcard-heading">位置：{heading}</p>}
        <div className="flashcard-source-actions">
          <button
            type="button"
            className="btn btn-sm"
            data-card-open-source={target.id}
            data-card-evidence-index={0}
            disabled={!canReturn}
            data-tip={returnTitle}
            onClick={(e) => {
              e.stopPropagation();
              openCardSource(target);
            }}
          >
            回原句
          </button>
          {targetCite && <CitationChip citation={targetCite} />}
        </div>
        {targetHistory.length > 0 && (
          <div className="flashcard-history" data-card-history={targetHistory.length}>
            <span className="t-meta">
              复习历史 <span className="mono">{targetHistory.length}</span> 次
            </span>
            <ul>
              {targetHistory
                .slice(-3)
                .reverse()
                .map((event) => (
                  <li key={event.id} className="t-meta">
                    <span className="mono">{formatReviewTime(event.at)}</span> ·{' '}
                    {CARD_BOX_LABELS[event.rating]} · 下次{' '}
                    <span className="mono">{formatCardDueDate(event.dueAt)}</span>
                  </li>
                ))}
            </ul>
          </div>
        )}
      </div>
    );
  };

  const ratingButtons = (target: Card) => (
    <div className="cards-rating" role="group" aria-label="三箱评分并排不同到期日">
      {schedule.map((item) => (
        <button
          key={item.rating}
          type="button"
          className={`btn card-rate card-rate--${item.rating}`}
          data-card-rate={item.rating}
          data-due-date={item.dueDate}
          data-tip={`${item.label}：${item.intervalDays} 天后复习（${item.dueDate}）`}
          onClick={() => handleRate(target, item.rating)}
        >
          <span className="card-rate-label">{item.label}</span>
          <span className="card-rate-due mono">{item.dueDate}</span>
        </button>
      ))}
    </div>
  );

  const handleRate = (target: Card, rating: CardRating) => {
    rateCard(target.id, rating);
    setNotice(`「${target.front.slice(0, 16)}${target.front.length > 16 ? '…' : ''}」已排入「${CARD_BOX_LABELS[rating]}」箱`);
    const leavesWrongDeck =
      filter === 'wrong' && rating === 'known' && !target.wrong && target.origin !== 'wrong';
    if (leavesWrongDeck) {
      setFlipped(false);
      if (deck.length <= 1) setIndex(0);
      return;
    }
    if (deck.length > 1) goTo(safeIndex + 1);
    else setFlipped(false);
  };

  const switchFilter = (next: 'all' | 'wrong') => {
    setFilter(next);
    setFlipped(false);
    setIndex(0);
    setOverlayOpen(false);
    setTabState(tabId, { cardsIndex: 0, cardsFilter: next });
  };

  const toggleShuffle = () => {
    const next = !shuffled;
    const nextSeed = next ? (Date.now() % 2147483646) + 1 : 1;
    setShuffled(next);
    setShuffleSeed(nextSeed);
    setFlipped(false);
    setIndex(0);
    setTabState(tabId, {
      cardsIndex: 0,
      cardsShuffled: next,
      cardsShuffleSeed: nextSeed,
    });
  };

  const toggleReduceMotion = () => {
    const next = !reduceMotion;
    setReduceMotion(next);
    setTabState(tabId, { cardsReduceMotion: next });
  };

  const exportCsv = () => {
    const csv = serializeCardsCsv(cards, Date.now());
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `艾老师-闪卡-${formatCardDueDate(Date.now()).replace(/-/g, '')}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    setNotice(`已导出 ${cards.length} 张闪卡 CSV，含到期日与出处。`);
  };

  const handleImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const text = await file.text();
    const result = importCardsFromCsv(text);
    if (result.added + result.updated === 0) {
      setNotice('未读到可回读的闪卡行，请确认 CSV 由本应用导出。');
      return;
    }
    setNotice(
      `已回读 CSV：新增 ${result.added} 张，更新 ${result.updated} 张；原有旧卡与历史保留。`,
    );
    setFilter('all');
    setFlipped(false);
    setIndex(0);
    setTabState(tabId, { cardsIndex: 0, cardsFilter: 'all' });
  };

  const handleRemove = () => {
    if (!card) return;
    if (window.confirm(`确定移除闪卡「${card.front}」吗？`)) {
      removeCard(card.id);
    }
  };

  return (
    <>
      <div
        className={`tab-scroll cards-scope${reduceMotion ? ' cards-reduce-motion' : ''}`}
        data-cards-reduce-motion={reduceMotion ? 'true' : 'false'}
        ref={scrollRef}
        onScroll={onScroll}
        onMouseUp={onMouseUp}
      >
        <div className="tab-page tab-page--reading cards-page">
          {cards.length === 0 ? (
            <div className="emptystate">
              <p>
                {checkedCount > 0
                  ? '还没有闪卡。可以从已勾选资料里按定义句提取术语闪卡，之后在右栏「闪卡」随时翻看。'
                  : '还没有闪卡。先在左侧勾选至少一份带定义的讲义或笔记，再提取术语闪卡。'}
              </p>
              {checkedCount > 0 ? (
                <button type="button" className="btn btn-primary" onClick={generateCards}>
                  从已勾选资料生成闪卡
                </button>
              ) : (
                <button type="button" className="btn" onClick={pickFiles}>
                  导入资料
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="tab-page-head">
                <h2 className="t-section">闪卡</h2>
                <span className="t-meta" data-cards-stats>
                  未学习 <span className="mono">{stats.fresh}</span> · 不会{' '}
                  <span className="mono">{stats.unknown}</span> · 模糊{' '}
                  <span className="mono">{stats.fuzzy}</span> · 会{' '}
                  <span className="mono">{stats.known}</span> · 错卡{' '}
                  <span className="mono">{stats.wrong}</span>
                </span>
              </div>

              <div className="cards-toolbar">
                <div className="seg" role="group" aria-label="闪卡筛选">
                  <button
                    type="button"
                    className={`seg-btn focus-inset ${filter === 'all' ? 'is-active' : ''}`}
                    data-cards-filter="all"
                    aria-pressed={filter === 'all'}
                    onClick={() => switchFilter('all')}
                  >
                    全部 ({cards.length})
                  </button>
                  <button
                    type="button"
                    className={`seg-btn focus-inset ${filter === 'wrong' ? 'is-active' : ''}`}
                    data-cards-filter="wrong"
                    aria-pressed={filter === 'wrong'}
                    onClick={() => switchFilter('wrong')}
                  >
                    只练错卡 ({wrongCount})
                  </button>
                </div>
                <details className="cards-tools" ref={tools} onKeyDown={event => {
                  if (event.key === 'Escape' && event.currentTarget.open) {
                    event.stopPropagation();
                    event.currentTarget.open = false;
                    paperOpenBtnRef.current?.focus();
                  }
                }}>
                  <summary className="btn" ref={paperOpenBtnRef}>工具</summary>
                  <div className="cards-toolbar-actions popover" onClick={event => {
                    if (event.target instanceof Element && event.target.closest('button') && tools.current) {
                      tools.current.open = false;
                      paperOpenBtnRef.current?.focus();
                    }
                  }}>
                  <button
                    type="button"
                    className={`btn btn-sm focus-inset ${shuffled ? 'is-pressed' : ''}`}
                    data-cards-shuffle
                    aria-pressed={shuffled}
                    onClick={toggleShuffle}
                  >
                    乱序：{shuffled ? '开' : '关'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm focus-inset"
                    data-cards-paper data-card-overlay-open
                    onClick={() => {
                      if (!card) return;
                      setFlipped(false);
                      setOverlayOpen(true);
                    }}
                    disabled={!card}
                  >
                    纸卡模式
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm focus-inset"
                    data-cards-export
                    onClick={exportCsv}
                  >
                    导出 CSV
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm focus-inset"
                    data-cards-import
                    onClick={() => fileInputRef.current?.click()}
                  >
                    回读 CSV
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".csv,text/csv"
                    data-cards-file
                    className="cards-file-input sr-only"
                    tabIndex={-1}
                    aria-label="选择要回读的闪卡 CSV 文件"
                    onChange={handleImportFile}
                  />
                  <button
                    type="button"
                    className={`btn btn-sm focus-inset ${reduceMotion ? 'is-pressed' : ''}`}
                    data-cards-reduce-motion
                    aria-pressed={reduceMotion}
                    onClick={toggleReduceMotion}
                  >
                    减弱动态
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={generateCards}
                    disabled={checkedCount === 0}
                    data-tip={checkedCount === 0 ? '先在左侧勾选资料' : '从已勾选资料补充闪卡'}
                  >
                    补充闪卡
                  </button>
                  {card && <button type="button" className="btn-link cards-remove" onClick={handleRemove}>移除这张闪卡</button>}
                  </div>
                </details>
              </div>

              {notice && (
                <p className="t-meta cards-notice" role="status" data-cards-notice>
                  {notice}
                </p>
              )}

              {!card ? (
                <div className="emptystate">
                  <p>
                    {filter === 'wrong'
                      ? '当前没有错卡。可以先做一组闭卷自测，答错的题会自动写入这里。'
                      : '当前筛选下没有闪卡。'}
                  </p>
                  <button type="button" className="btn" onClick={() => switchFilter('all')}>
                    查看全部闪卡
                  </button>
                </div>
              ) : (
                <>
                  <div
                    className={`flashcard${flipped ? ' is-flipped' : ''}`}
                    role="button"
                    tabIndex={0}
                    data-flashcard-card={card.id}
                    ref={face}
                    data-flipped={flipped ? 'true' : 'false'}
                    data-card-box={cardBoxOf(card)}
                    data-card-origin={cardOriginOf(card)}
                    aria-label={`闪卡，第 ${safeIndex + 1} 张，共 ${deck.length} 张，${flipped ? '背面' : '正面'}，点击或按空格翻面`}
                    aria-expanded={flipped}
                    onClick={() => setFlipped((f) => !f)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && e.target === e.currentTarget) {
                        e.preventDefault();
                        setFlipped((f) => !f);
                      }
                    }}
                  >
                    <div className="flashcard-top">
                      <span className="t-meta mono">
                        {String(safeIndex + 1).padStart(2, '0')} /{' '}
                        {String(deck.length).padStart(2, '0')}
                      </span>
                      <span className="flashcard-tags">
                        {card.fromNote && <span className="tag tag-sunken">笔记自带</span>}
                        {isWrongCard(card) && <span className="tag tag-weak">错卡</span>}
                        <span className={boxTagClass(cardBoxOf(card))}>{cardBoxLabel(card)}</span>
                        {card.status !== 'new' && (
                          <span className={statusTagClass(card.status)}>
                            {STATUS_LABEL[card.status]}
                          </span>
                        )}
                        <span className="t-meta mono" data-card-due={formatCardDueDate(cardDueAtOf(card))}>
                          到期 {formatCardDueDate(cardDueAtOf(card))}
                        </span>
                      </span>
                    </div>
                    <div
                      className="flashcard-front t-title"
                      data-long={card.front.length > 18 ? 'true' : 'false'}
                    >
                      <MathText text={card.front} />
                    </div>
                    {flipped ? (
                      <>
                        <div className="flashcard-sep" role="presentation" />
                        <p className="t-body flashcard-back"><MathText text={card.back} /></p>
                        {sourceView(card)}
                      </>
                    ) : (
                      <p className="t-meta flashcard-hint">
                        点击卡片或按空格翻面，按左右键切换。
                      </p>
                    )}
                  </div>

                  <footer className="cards-dock">
                  {ratingButtons(card)}
                  <div className="cards-actions">
                    <button
                      type="button"
                      className="btn focus-inset"
                      data-card-flip
                      onClick={() => setFlipped((f) => !f)}
                    >
                      {flipped ? '收起背面' : '翻面'}
                    </button>
                    <button
                      type="button"
                      className="btn focus-inset"
                      data-card-prev
                      onClick={() => goTo(safeIndex - 1)}
                      disabled={deck.length <= 1}
                    >
                      上一张
                    </button>
                    <button
                      type="button"
                      className={`btn focus-inset${overlayOpen ? '' : ' btn-primary'}`}
                      data-card-next
                      onClick={() => goTo(safeIndex + 1)}
                      disabled={deck.length <= 1}
                    >
                      下一张
                    </button>
                  </div>
                  </footer>
                </>
              )}
            </>
          )}
        </div>
      </div>

      {overlayOpen && card && (
        <div
          className={`flashcard-overlay${reduceMotion ? ' cards-reduce-motion' : ''}`}
          data-flashcard-overlay="true"
          role="dialog"
          aria-modal="true"
          aria-label="纸卡复习浮层"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closePaper();
          }}
        >
          <div className="flashcard-overlay-sheet">
            <div className="flashcard-overlay-head">
              <span className="t-meta mono">
                纸卡 {String(safeIndex + 1).padStart(2, '0')} /{' '}
                {String(deck.length).padStart(2, '0')} · 到期{' '}
                {formatCardDueDate(cardDueAtOf(card))}
              </span>
              <div className="flashcard-overlay-head-actions">
                <button
                  type="button"
                  className="btn btn-sm focus-inset"
                  data-card-overlay-flip
                  onClick={() => setFlipped((f) => !f)}
                >
                  {flipped ? '收起背面' : '翻面'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm focus-inset"
                  data-card-overlay-close
                  onClick={closePaper}
                >
                  关闭
                </button>
              </div>
            </div>

            <div
              ref={paperRef}
              className={`flashcard-paper${flipped ? ' is-flipped' : ''}`}
              role="button"
              tabIndex={0}
              data-flashcard-paper="true"
              data-flipped={flipped ? 'true' : 'false'}
              aria-label={`纸卡，第 ${safeIndex + 1} 张，共 ${deck.length} 张，${flipped ? '背面' : '正面'}，点击或按空格翻面`}
              aria-expanded={flipped}
              onClick={() => setFlipped((f) => !f)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && e.target === e.currentTarget) {
                  e.preventDefault();
                  setFlipped((f) => !f);
                }
              }}
            >
              <div className="flashcard-top">
                <span className="t-meta mono">
                  {String(safeIndex + 1).padStart(2, '0')} /{' '}
                  {String(deck.length).padStart(2, '0')}
                </span>
                <span className="flashcard-tags">
                  {card.fromNote && <span className="tag tag-sunken">笔记自带</span>}
                  {isWrongCard(card) && <span className="tag tag-weak">错卡</span>}
                  <span className={boxTagClass(cardBoxOf(card))}>{cardBoxLabel(card)}</span>
                  <span className="t-meta mono" data-card-due={formatCardDueDate(cardDueAtOf(card))}>
                    到期 {formatCardDueDate(cardDueAtOf(card))}
                  </span>
                </span>
              </div>
              <div
                className="flashcard-front t-title"
                data-long={card.front.length > 18 ? 'true' : 'false'}
              >
                <MathText text={card.front} />
              </div>
              {flipped ? (
                <>
                  <div className="flashcard-sep" role="presentation" />
                  <p className="t-body flashcard-back"><MathText text={card.back} /></p>
                  {sourceView(card)}
                </>
              ) : (
                <p className="t-meta flashcard-hint">点击纸卡或按空格翻面；背面可回原句。</p>
              )}
            </div>

            {ratingButtons(card)}

            <div className="cards-actions cards-actions--overlay">
              <button
                type="button"
                className="btn focus-inset"
                data-card-prev
                onClick={() => goTo(safeIndex - 1)}
                disabled={deck.length <= 1}
              >
                上一张
              </button>
              <button
                type="button"
                className="btn btn-primary focus-inset"
                data-card-next
                onClick={() => goTo(safeIndex + 1)}
                disabled={deck.length <= 1}
              >
                下一张
              </button>
              <span className="t-meta">点击纸卡或按空格翻面 · Esc 关闭</span>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
