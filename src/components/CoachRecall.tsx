import { useEffect, useRef } from 'react';
import type { RecallPrompt } from '../lib/coach';
import { RECALL_HANDS_HINT } from '../lib/coachCopy';
import { MathText } from './MathText';

export function CoachRecall({
  prompt,
  phase,
  hasNext,
  disabled,
  onReveal,
  onSkip,
  onDone,
}: {
  prompt: RecallPrompt;
  phase: 1 | 2;
  hasNext: boolean;
  disabled?: boolean;
  onReveal: () => void;
  onSkip: () => void;
  onDone: (mark: 'seen' | 'shaky') => void;
}) {
  const titleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    requestAnimationFrame(() => {
      titleRef.current?.focus({ preventScroll: true });
    });
  }, [phase]);

  return (
    <section className="coach-recall" data-coach-recall={phase} aria-label="合上，说一句">
      <div className="coach-screen-head">
        <h2 className="coach-screen-title" ref={titleRef} tabIndex={-1} data-coach-screen-title>
          {phase === 1 ? '合上讲解，试着说一句' : '对照答案与原句'}
        </h2>
        <span className="coach-screen-step mono">{phase === 1 ? '2/3' : '3/3'}</span>
      </div>

      <p className="coach-recall-stem" data-coach-recall-stem>
        <MathText text={prompt.stem} />
      </p>

      {phase === 1 ? (
        <>
          <p className="coach-recall-hint" data-coach-recall-hint>{RECALL_HANDS_HINT}</p>
          <div className="coach-screen-actions">
            <button
              type="button"
              className="btn btn-primary coach-main-btn"
              data-coach-recall-reveal
              disabled={disabled}
              onClick={onReveal}
            >
              看答案
            </button>
            <button
              type="button"
              className="btn-link"
              data-coach-recall-skip
              disabled={disabled}
              onClick={onSkip}
            >
              {hasNext ? '下一步' : '今天收工'}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="coach-recall-answer" data-coach-recall-answer>
            <div className="coach-recall-label">参考答案</div>
            <p className="coach-recall-val">
              <MathText text={prompt.answer} />
            </p>
            {prompt.quote && (
              <blockquote className="coach-recall-quote">
                <MathText text={prompt.quote} />
              </blockquote>
            )}
          </div>
          <div className="coach-screen-actions">
            <button
              type="button"
              className="btn btn-primary coach-main-btn"
              data-coach-recall-ok
              disabled={disabled}
              onClick={() => onDone('seen')}
            >
              说出来了
            </button>
            <button
              type="button"
              className="btn"
              data-coach-recall-shaky
              disabled={disabled}
              onClick={() => onDone('shaky')}
            >
              卡住了
            </button>
          </div>
        </>
      )}
    </section>
  );
}
