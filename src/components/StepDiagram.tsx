import { useEffect, useMemo, useState } from 'react';
import {
  buildStepDiagram,
  createStepNav,
  stepBack,
  stepNavigate,
  stepNext,
  stepPrev,
  stepRestart,
  type StepDiagramData,
  type StepNavState,
} from '../lib/stepDiagram';
import { useXunye } from '../state/XunyeContext';
import { CitationChip } from './CitationChip';
import { MathText } from './MathText';

// R4-2 顺序步进图：面向非概率算法资料，按原句顺序步进并显示中间变量，不套百格
export function StepDiagram({ frozen }: { frozen?: StepDiagramData }) {
  const { docs, chunks, ws, activeNotebookId } = useXunye();
  const diagram = useMemo(
    () => frozen ?? buildStepDiagram(docs, chunks, ws.checkedDocIds, activeNotebookId),
    [frozen, docs, chunks, ws.checkedDocIds, activeNotebookId],
  );
  const [nav, setNav] = useState<StepNavState>(() => createStepNav());

  useEffect(() => {
    setNav(createStepNav());
  }, [diagram?.id]);

  if (!diagram || diagram.steps.length < 2) return null;

  const total = diagram.steps.length;
  const index = Math.min(Math.max(0, nav.index), total - 1);
  const step = diagram.steps[index];
  const canBack = nav.history.length > 0;

  return (
    <section
      className="step-diagram"
      aria-label="顺序步进图"
      data-step-diagram={diagram.id}
      data-step-index={index + 1}
      data-step-total={total}
    >
      <div className="sd-head">
        <div className="sd-titlewrap">
          <h3 className="t-panel sd-title">{diagram.title}</h3>
          <span className="tag tag-sunken">顺序步进</span>
          <span className="tag tag-sunken">
            第 <span className="mono">{index + 1}</span> / <span className="mono">{total}</span> 步
          </span>
        </div>
        <div className="sd-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={!canBack}
            onClick={() => setNav((prev) => stepBack(prev, total))}
            data-tip="退回上一次查看的步骤"
          >
            退回
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={index === 0 && !canBack}
            onClick={() => setNav(stepRestart(total))}
          >
            回到开头
          </button>
        </div>
      </div>
      <p className="t-meta sd-note">{diagram.note}</p>

      <ol className="sd-rail" aria-label="步骤顺序">
        {diagram.steps.map((item, itemIndex) => (
          <li key={item.id}>
            <button
              type="button"
              className={`sd-dot${itemIndex === index ? ' is-active' : ''}`}
              aria-current={itemIndex === index ? 'step' : undefined}
              aria-label={`跳到第 ${item.order} 步：${item.text}`}
              onClick={() =>
                setNav((prev) => stepNavigate(prev, itemIndex, total))
              }
            >
              <span className="mono">{item.order}</span>
            </button>
          </li>
        ))}
      </ol>

      <div className="sd-card">
        <div className="sd-step-head">
          <span className="tag tag-sunken">
            第 <span className="mono">{step.order}</span> 步
          </span>
          <span className="t-meta">
            《{step.docTitle}》{step.heading ? ` · ${step.heading}` : ''}
          </span>
        </div>

        <blockquote className="sd-quote"><MathText text={step.text} /></blockquote>

        <div className="sd-evidence">
          <span className="t-meta">原文证据：</span>
          <CitationChip
            citation={step.citation}
            label={`原文证据 ${step.citation.index}：${step.docTitle}`}
          />
        </div>

        <div className="sd-vars">
          <h4 className="t-small sd-vars-title">中间变量</h4>
          {step.variables.length === 0 ? (
            <p className="t-meta sd-vars-empty">
              {/[$\\]/.test(step.text) ? '本步含公式，请直接对照原文。' : '本步原文未出现可核对的赋值或变量。'}
            </p>
          ) : (
            <ul className="sd-var-list">
              {step.variables.map((variable) => (
                <li
                  key={variable.name}
                  className={`sd-var${variable.changed ? ' is-changed' : ''}`}
                >
                  <div className="sd-var-main">
                    <span className="mono sd-var-name">{variable.name}</span>
                    <span className="sd-var-eq">=</span>
                    <span className="mono sd-var-value">{variable.value}</span>
                    <span className={`tag ${variable.changed ? 'tag-mark' : 'tag-sunken'}`}>
                      {variable.changed ? '本步变化' : '沿用'}
                    </span>
                  </div>
                  <p className="t-meta sd-var-action">
                    {variable.action}
                    {variable.changed ? ` · 依据：${variable.quote}` : ''}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="sd-nav">
          <button
            type="button"
            className="btn btn-sm"
            disabled={index === 0}
            onClick={() => setNav((prev) => stepPrev(prev, total))}
          >
            上一步
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={index === total - 1}
            onClick={() => setNav((prev) => stepNext(prev, total))}
          >
            下一步
          </button>
          <span className="t-meta sd-nav-hint">
            按原句前后步进；条件更新只标条件，不伪造数值。
          </span>
        </div>
      </div>
    </section>
  );
}
