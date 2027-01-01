import {LessonSketch} from './LessonSketch';
import { lazy, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {HighlightOverlay} from './HighlightOverlay';
import {officialCourse} from '../lib/courseIds';
import { MathText } from './MathText';
import type { ConceptLesson, ConceptQuickCheck, GlossaryEntry } from '../lib/conceptTypes';
import {loadConceptLesson} from '#study-bank';
import {bankLoaded} from '../lib/bank';
import { conceptCards, inlineParts, type Fragment } from '../lib/conceptText';
import '../styles/v27PaceConcept.css';

const FinalsLesson=lazy(()=>import('./FinalsLesson'));
const FinanceFigure=lazy(()=>import('./FinanceFigure'));

type Ask = { ink?:typeof import('./DrillLesson').DrillInkDrawer; onAskTerm?: (term: string) => void };
export type ConceptLessonViewProps = Ask & { lesson: ConceptLesson; drillOnly?:boolean; onMiss?:()=>void; onPass?: () => void };

// 长等式按等号排成演算步骤，避免在条件概率竖线或括号中间断开。
function DisplayFormula({ source }: { source: string }) {
  const tex = source.slice(2, -2);
  const steps = [...tex.matchAll(/\\text\{([①②③][^}]+)\}\s*(\[[^\]]+\])/g)];
  if (steps.length === 3) return <span className="v27-sequence">
    {steps.map(([, label, range], n) => <span key={label}>
      {n > 0 && <span aria-hidden="true"> → </span>}{label}<MathText text={'$' + range + '$'} />
    </span>)}
  </span>;
  const pair = tex.split(/,\s*\\qquad\s*/);
  if (pair.length === 2) return <MathText text={'$$\\begin{gathered}' + pair.join(' \\\\ ') + '\\end{gathered}$$'} />;
  const [lhs, first, ...rest] = tex.split(' = ');
  if (tex.length > 60 && rest.length && !/&|\\begin/.test(tex)) {
    const rows = lhs + ' &= ' + [first, ...rest].join(' \\\\ &= ');
    return <MathText text={'$$\\begin{aligned}' + rows + '\\end{aligned}$$'} />;
  }
  return <MathText text={source} />;
}

function Inline({ parts, onAskTerm }: Ask & { parts: Fragment[] }) {
  return parts.map(({ text, code, strong, entry }, i) => {
    if (entry) return <Term key={i} entry={entry} onAskTerm={onAskTerm} />;
    if (code) return <code key={i}>{text}</code>;
    if (/^\s*\$\$[^$]+\$\$\s*$/.test(text)) return <DisplayFormula key={i} source={text.trim()} />;
    return strong ? <strong key={i}><MathText text={text} /></strong> : <MathText key={i} text={text} />;
  });
}

function Rich({ text }: { text: string }) {
  return <Inline parts={inlineParts(text)} />;
}

function Term({ entry, onAskTerm }: Ask & { entry: GlossaryEntry }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  function dismiss() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    const node = bubble.current;
    const button = trigger.current;
    if (!open || !node || !button) return;
    const place = () => {
      const r = button.getBoundingClientRect();
      const w = document.documentElement.clientWidth;
      const h = window.innerHeight;
      const gap = 10;
      const above = r.top - 2 * gap;
      const below = h - r.bottom - 2 * gap;
      if (r.bottom <= 0 || r.top >= h) { setOpen(false); return; }
      node.style.maxWidth = Math.max(1, w - 2 * gap) + 'px';
      node.style.maxHeight = Math.max(1, Math.max(above, below)) + 'px';
      const left = Math.min(w - node.offsetWidth - gap, (r.left + r.right - node.offsetWidth) / 2);
      const up = below < node.offsetHeight && above > below;
      node.style.left = Math.max(gap, left) + 'px';
      node.style.top = (up ? r.top - node.offsetHeight - gap : r.bottom + gap) + 'px';
    };
    const outside = (event: Event) => {
      if (event.target instanceof Node && !node.contains(event.target) && !button.contains(event.target)) setOpen(false);
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        event.preventDefault();
        dismiss();
      }
    };
    place();
    node.querySelector('button')?.focus({ preventScroll: true });
    const observer = new ResizeObserver(place);
    observer.observe(node);
    observer.observe(button);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    document.addEventListener('keydown', keydown, true);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      document.removeEventListener('keydown', keydown, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
    };
  }, [open]);
  return <>
    <button type="button" className="v27-term" ref={trigger} aria-haspopup="dialog" aria-expanded={open}
      aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>{entry.term}</button>
    {open && createPortal(
      <div className="v27-bubble" role="dialog" id={id} aria-labelledby={id + '-label'} ref={bubble}>
        <div className="v27-bubble-head">
          <strong id={id + '-label'}>{entry.term}</strong>
          <button type="button" aria-label="关闭词条" onClick={dismiss}>×</button>
        </div>
        <dl>
          <dt>啥意思</dt><dd><Rich text={entry.plain} /></dd>
          <dt>学到哪一层</dt><dd><Rich text={entry.examDepth} /></dd>
          <dt>迷你例子</dt><dd><Rich text={entry.miniExample} /></dd>
        </dl>
        <button type="button" className="v27-ask" disabled={!onAskTerm}
          onClick={() => { dismiss(); onAskTerm?.(entry.term); }}>还有疑问？问 AI</button>
      </div>, document.body,
    )}
  </>;
}

function QuickCheck({ check, onPass }: { check: ConceptQuickCheck; onPass?: () => void }) {
  const [picked, setPicked] = useState<number | null>(null);
  const passed = picked === check.answerIndex;
  const reason = passed ? check.whyRight : check.whyWrong.find(w => w.optionIndex === picked)?.reason;
  const id = useId();
  const feedback = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (picked !== null) feedback.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [picked]);
  return (
    <section className="v27-check" aria-labelledby={id}>
      <h3 id={id}>5 秒随堂快判</h3>
      <p id={id + '-stem'}><Rich text={check.stem} /></p>
      <div className="v27-options" role="group" aria-labelledby={id + '-stem'}>
        {check.options.map((option, i) => (
          <button type="button" key={i} aria-pressed={i === picked} aria-disabled={passed}
            data-result={i === picked ? passed ? 'right' : 'wrong' : undefined}
            onClick={() => {
              if (passed) return;
              setPicked(i);
              if (i === check.answerIndex) onPass?.();
            }}>
            <span className="v27-letter">{'ABCD'[i]}</span>
            <span><Rich text={option} /></span>
          </button>
        ))}
      </div>
      <div ref={feedback} role="status" aria-live="polite" aria-atomic="true" className="v27-feedback"
        data-result={picked === null ? undefined : passed ? 'right' : 'wrong'}>
        {picked !== null && <>
          <strong>{passed ? '✓ 答对了' : '再试一次'}</strong>
          {reason && <p><Rich text={reason} /></p>}
        </>}
      </div>
    </section>
  );
}

function Lesson({ lesson, onAskTerm, onPass, onMiss, drillOnly, ink }: ConceptLessonViewProps) {
  const cards = useMemo(() => conceptCards(lesson), [lesson]);
  const reading=(<>
      {cards.map((card, i) => (
        <section className="v27-point" key={i}>
          <h3><span className="v27-number">{String(i + 1).padStart(2, '0')}</span>
            <span><Inline parts={card.title} onAskTerm={onAskTerm} /></span></h3>
          {card.lines.map(({ parts, bullet }, j) =>
            <p key={j} className={bullet ? 'v27-bullet' : undefined}><Inline parts={parts} onAskTerm={onAskTerm} /></p>)}
          {i===0&&lesson.sketches&&<LessonSketch items={lesson.sketches}/>}
          {!!card.quotes.length && <details className="v27-quotes">
            <summary>对照原句 · {card.quotes.length}</summary>
            {card.quotes.map((quote, j) => <blockquote key={j}><MathText text={quote} /></blockquote>)}
          </details>}
        </section>
      ))}
      <aside className="v27-depth">
        <h3>学到哪一层</h3>
        {lesson.masteryBoundary.split('；').map((line, i) => <p key={i}><Rich text={line} /></p>)}
      </aside>
    </>);
  return (
    <article className="v27-concept" aria-label={lesson.title} data-concept-node={lesson.nodeId}>
      {lesson.finals?<Suspense fallback={reading}>
        <FinalsLesson ink={ink} lesson={lesson} onPass={onPass} onMiss={onMiss} drillOnly={drillOnly}>{reading}</FinalsLesson>
      </Suspense>:<>{reading}<QuickCheck check={lesson.quickCheck} onPass={onPass}/></>}
    </article>
  );
}

/** 不写学习记录，不请求 AI。换课或换节时清空答题状态和气泡。 */
export function ConceptLessonView(props: ConceptLessonViewProps) {
  return <Lesson key={props.lesson.packId + '/' + props.lesson.nodeId} {...props} />;
}

/** 接线用。无匹配、未加载、旧讲解、练题节或离线缺块时继续走原视图。 */
export function ConceptLessonSlot({ packId, node, courseAccess, notice, children, ...actions }: Ask & {
  packId?: string;
  courseAccess?: boolean;
  notice: React.ReactNode;
  node: { id: string; lesson?: { text: string; drill?: unknown } };
  children: React.ReactNode;
  onPass?: () => void;
  onMiss?:()=>void;
  drillOnly?:boolean;
}) {
  const [loaded, setLoaded] = useState<{ lesson: ConceptLesson; text: string }>();
  const locked=officialCourse(packId) && courseAccess===false;
  const ready=bankLoaded();
  const { id, lesson } = node;
  const text = lesson?.text;
  const drill = !!lesson?.drill;
  useEffect(() => {
    if (locked || !text || drill) { setLoaded(undefined); return; }
    let active = true;
    void loadConceptLesson(packId, id, { text })
      .then(item => { if (active && item) setLoaded({ lesson: item, text }); })
      .catch(() => { if (active) setLoaded(undefined); });
    return () => { active = false; };
  }, [packId, id, text, drill, locked, courseAccess, ready]);
  if (locked) return <>{notice}{children}</>;
  if (drill || !loaded || loaded.text !== text || loaded.lesson.packId !== packId || loaded.lesson.nodeId !== id) {
    return <>{children}</>;
  }
  return <HighlightOverlay packId={loaded.lesson.packId} nodeId={id} surface="lesson">
    <ConceptLessonView lesson={loaded.lesson} {...actions} />
  </HighlightOverlay>;
}
