import {
  computeFreqMetrics,
  resolveQuestionFreqDeduce,
  updateQaTurnFreqDeduce,
  type FreqMetrics,
} from '../lib/freqDeduce';
import { parseThresholdChange } from '../lib/thresholdChange';
import type { QaTurn } from '../lib/types';
import { useXunye } from '../state/XunyeContext';

function formatThreshold(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(6)));
}

function ratioChangePhrase(
  label: string,
  from: number | null,
  to: number | null,
  toText: string,
): string {
  if (to === null) return `${label}的分母是 0，算不出来`;
  if (from === null) return `${label}变为 ${toText}`;
  if (to > from) return `${label}升到 ${toText}`;
  if (to < from) return `${label}降到 ${toText}`;
  return `${label}保持 ${toText} 不变`;
}

function countChangePhrase(
  label: string,
  from: number,
  to: number,
  unit: string,
): string {
  if (to > from) return `${label}从 ${from}${unit}增到 ${to}${unit}`;
  if (to < from) return `${label}从 ${from}${unit}减到 ${to}${unit}`;
  return `${label}保持 ${from}${unit} 不变`;
}

function ratioCell(metrics: FreqMetrics, kind: 'precision' | 'recall') {
  const text = kind === 'precision' ? metrics.precisionText : metrics.recallText;
  const num = kind === 'precision' ? metrics.precisionNum : metrics.recallNum;
  const den = kind === 'precision' ? metrics.precisionDen : metrics.recallDen;
  if (den <= 0 || text === '条件未定义') {
    return <td className="num">分母是 0，算不出来</td>;
  }
  return (
    <td className="num mono">
      <span>{text}</span> <span className="deduce-fraction">{num} ÷ {den}</span>
    </td>
  );
}

// 按原数据算出的结论卡：只用本问冻结来源与问题现场推导，不新增持久化字段
export function DeduceConclusion({ turn }: { turn: QaTurn }) {
  const { mutateWs } = useXunye();
  const resolved =
    turn.freqDeduce?.status === 'ready'
      ? resolveQuestionFreqDeduce(turn.freqDeduce)
      : null;
  if (!resolved || resolved.status !== 'ready') return null;
  const { source } = resolved;
  const change = parseThresholdChange(turn.question, source);
  if (!change) return null;

  const from = computeFreqMetrics(source, change.from);
  const to = computeFreqMetrics(source, change.to);
  const unit = source.unit ? ` ${source.unit}` : '';
  const fromLabel = change.fromIsBaseline ? '原始记录' : '假设推演';
  const toLabel = '假设推演';
  const conclusion = `${ratioChangePhrase(
    '命中率',
    from.precision,
    to.precision,
    to.precisionText,
  )}，${ratioChangePhrase('召回率', from.recall, to.recall, to.recallText)}。`;
  const cost = `${countChangePhrase('误报', from.fp, to.fp, unit)}，${countChangePhrase(
    '漏提醒',
    from.missed,
    to.missed,
    unit,
  )}。`;

  const jumpToGrid = () => {
    mutateWs((prev) => ({
      ...prev,
      qaTurns: updateQaTurnFreqDeduce(prev.qaTurns, turn.id, change.to, Date.now()),
    }));
    window.setTimeout(() => {
      const turnEl = Array.from(document.querySelectorAll('[data-qa-turn-id]')).find(
        (el) => el.getAttribute('data-qa-turn-id') === turn.id,
      );
      const gridEl = turnEl?.querySelector('.freq-deduce') as HTMLElement | null;
      if (gridEl && typeof gridEl.scrollIntoView === 'function') {
        const reduced =
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        gridEl.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
      }
    }, 0);
  };

  return (
    <section
      className="deduce-conclusion"
      aria-label="按原数据算出的结论"
      data-deduce-conclusion="true"
    >
      <div className="deduce-tagrow">
        <span className="tag tag-sunken" data-deduce-tag="true">
          按原数据算出
        </span>
      </div>
      <p className="t-section deduce-conclusion-text" data-deduce-conclusion-text="true">
        {conclusion}
      </p>
      <p className="t-body deduce-cost" data-deduce-cost="true">
        {cost}
      </p>
      <table className="deduce-table" data-deduce-table="true">
        <thead>
          <tr>
            <th scope="col">指标</th>
            <th scope="col" className="num">
              <span className="deduce-col-head">门槛 {formatThreshold(change.from)}</span>
              <span className="t-meta deduce-col-tag" data-deduce-col-tag="from">
                {fromLabel}
              </span>
            </th>
            <th scope="col" className="num">
              <span className="deduce-col-head">门槛 {formatThreshold(change.to)}</span>
              <span className="t-meta deduce-col-tag" data-deduce-col-tag="to">
                {toLabel}
              </span>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">命中率</th>
            {ratioCell(from, 'precision')}
            {ratioCell(to, 'precision')}
          </tr>
          <tr>
            <th scope="row">召回率</th>
            {ratioCell(from, 'recall')}
            {ratioCell(to, 'recall')}
          </tr>
          <tr>
            <th scope="row">误报</th>
            <td className="num mono">
              {from.fp}
              {unit}
            </td>
            <td className="num mono">
              {to.fp}
              {unit}
            </td>
          </tr>
          <tr>
            <th scope="row">漏提醒</th>
            <td className="num mono">
              {from.missed}
              {unit}
            </td>
            <td className="num mono">
              {to.missed}
              {unit}
            </td>
          </tr>
        </tbody>
      </table>
      <p className="t-small deduce-premise" data-deduce-premise="true">
        其余 <span className="mono">{source.total}</span>
        {unit}记录、{source.levelColumn}与真实情况都不变。
      </p>
      <div className="deduce-actions">
        <button
          type="button"
          className="btn btn-sm deduce-jump"
          data-deduce-jump={formatThreshold(change.to)}
          onClick={jumpToGrid}
        >
          在百格图上看门槛 {formatThreshold(change.to)}
        </button>
      </div>
    </section>
  );
}
