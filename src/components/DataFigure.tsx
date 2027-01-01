import { ratioText } from '../lib/studyCopy';
import { useMemo } from 'react';
import {
  computeGridMetrics,
  formatRatio,
} from '../lib/calc';
import { useXunye } from '../state/XunyeContext';

// 可改数图例：实心为原始记录，描边为假设推演；推演值与原始值分开存储，不篡改原文
export function DataFigure() {
  const { dataset, gridThreshold, setGridThreshold, resetGridThreshold } = useXunye();

  const view = useMemo(() => {
    if (!dataset) return null;
    const baseline = dataset.baseline ?? 3;
    const threshold = gridThreshold ?? baseline;
    const isHypothesis = gridThreshold !== null && threshold !== baseline;
    const original = computeGridMetrics(dataset.records, null);
    const active = isHypothesis ? computeGridMetrics(dataset.records, threshold) : original;
    return { baseline, threshold, isHypothesis, original, active };
  }, [dataset, gridThreshold]);

  if (!dataset || !view) return null;

  const { records } = dataset;
  const { baseline, threshold, isHypothesis, original, active } = view;
  const cols = 10;
  const cell = 22;
  const gap = 4;
  const gridSize = cols * cell + (cols - 1) * gap;
  const rows = Math.ceil(records.length / cols);
  const gridHeight = rows * cell + Math.max(0, rows - 1) * gap + 2;
  const conditionText =
    threshold <= 5 ? `风险分 ≥ ${threshold} 才提醒` : '关闭规则提醒（不提醒任何记录）';
  const baselineText =
    baseline !== null ? `风险分 ≥ ${baseline} 才提醒` : '按原记录“规则提醒”列';

  return (
    <section className="data-figure" aria-label="抽检规则百格推演">
      <div className="df-head">
        <div className="df-titlewrap">
          <h3 className="t-panel df-title">抽检规则 · 百格推演</h3>
          <span className="tag tag-sunken">按原数据算出</span>
          {isHypothesis ? (
            <span className="tag tag-mark">假设推演</span>
          ) : (
            <span className="tag tag-sunken">原始记录</span>
          )}
        </div>
        <div className="t-meta df-premise">
          固定前提：{records.length} 条合成抽检记录 · 批次、每条记录的风险分与真实情况不变
        </div>
      </div>

      <div className="df-body">
        <div className="df-gridwrap">
          <svg
            className="df-grid"
            viewBox={`0 0 ${gridSize} ${gridHeight}`}
            width={gridSize}
            height={gridHeight}
            role="img"
            aria-label={`百格图：共 ${records.length} 条记录，命中 ${active.hitCount} 条，误报 ${active.fpCount} 条，未提醒 ${active.unremindedCount} 条`}
          >
            <defs>
              <pattern
                id="xunye-hatch-base"
                width="6"
                height="6"
                patternUnits="userSpaceOnUse"
                patternTransform="rotate(45)"
              >
                <line x1="0" y1="0" x2="0" y2="6" stroke="var(--surface)" strokeWidth="1.6" />
              </pattern>
              <pattern
                id="xunye-hatch-hyp"
                width="6"
                height="6"
                patternUnits="userSpaceOnUse"
                patternTransform="rotate(45)"
              >
                <line x1="0" y1="0" x2="0" y2="6" stroke="var(--ink-2)" strokeWidth="1.6" />
              </pattern>
            </defs>
            {records.map((r, i) => {
              const x = (i % cols) * (cell + gap);
              const y = Math.floor(i / cols) * (cell + gap);
              const cat = active.categories[i];
              let body;
              if (cat === 'hit') {
                body = isHypothesis ? (
                  <rect
                    x={x}
                    y={y}
                    width={cell}
                    height={cell}
                    rx={4}
                    fill="var(--accent-soft)"
                    stroke="var(--accent)"
                    strokeWidth="1.6"
                  />
                ) : (
                  <rect x={x} y={y} width={cell} height={cell} rx={4} fill="var(--accent)" />
                );
              } else if (cat === 'fp') {
                body = isHypothesis ? (
                  <>
                    <rect
                      x={x}
                      y={y}
                      width={cell}
                      height={cell}
                      rx={4}
                      fill="var(--surface-sunken)"
                      stroke="var(--ink-2)"
                      strokeWidth="1.6"
                    />
                    <rect
                      x={x}
                      y={y}
                      width={cell}
                      height={cell}
                      rx={4}
                      fill="url(#xunye-hatch-hyp)"
                    />
                  </>
                ) : (
                  <>
                    <rect x={x} y={y} width={cell} height={cell} rx={4} fill="var(--ink-2)" />
                    <rect
                      x={x}
                      y={y}
                      width={cell}
                      height={cell}
                      rx={4}
                      fill="url(#xunye-hatch-base)"
                    />
                  </>
                );
              } else {
                body = (
                  <rect
                    x={x}
                    y={y}
                    width={cell}
                    height={cell}
                    rx={4}
                    fill="var(--surface)"
                    stroke="var(--control)"
                    strokeWidth="1.5"
                  />
                );
              }
              const catText = cat === 'hit' ? '命中' : cat === 'fp' ? '误报' : '未提醒';
              return (
                <g key={r.id}>
                  {body}
                  <title>
                    {`第 ${r.id} 条 · 批次 ${r.batch || '—'} · 风险分 ${r.score} · 真实问题：${r.isProblem ? '是' : '否'} · ${catText}`}
                  </title>
                </g>
              );
            })}
          </svg>
          <div className="df-legend" aria-label="图例">
            <span className="df-legend-item">
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                <rect width="14" height="14" rx="4" fill="var(--accent)" />
              </svg>
              命中
            </span>
            <span className="df-legend-item">
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                <rect width="14" height="14" rx="4" fill="var(--ink-2)" />
                <path
                  d="M-2 4L4-2M-2 11L11-2M3 14L14 3M10 14L14 10"
                  stroke="var(--surface)"
                  strokeWidth="1.5"
                />
              </svg>
              误报
            </span>
            <span className="df-legend-item">
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                <rect
                  x="1"
                  y="1"
                  width="12"
                  height="12"
                  rx="4"
                  fill="var(--surface)"
                  stroke="var(--control)"
                  strokeWidth="1.5"
                />
              </svg>
              未提醒
            </span>
            <span className="df-legend-identity">
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                <rect width="14" height="14" rx="4" fill="var(--accent)" />
              </svg>
              实心：原始记录
            </span>
            <span className="df-legend-identity">
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                <rect
                  width="13"
                  height="13"
                  x="0.5"
                  y="0.5"
                  rx="4"
                  fill="var(--accent-soft)"
                  stroke="var(--accent)"
                  strokeWidth="1.6"
                />
              </svg>
              描边：假设推演
            </span>
          </div>
        </div>

        <div className="df-panel">
          <div className="df-metrics">
            <div className="df-metric">
              <div className="t-meta df-metric-label">
                命中率 <span>命中 ÷ 提醒总数</span>
              </div>
              <div
                className={`df-metric-value mono ${active.precision === null ? 'is-undef' : ''}`}
              >
                {ratioText(formatRatio(active.precision))}
              </div>
              <div className="t-meta">
                {active.precision === null
                  ? `命中 ${active.hitCount} ÷ 提醒 ${active.alertCount} · 分母为 0`
                  : `${active.hitCount} ÷ ${active.alertCount}`}
              </div>
            </div>
            <div className="df-metric">
              <div className="t-meta df-metric-label">
                召回率 <span>命中 ÷ 真实问题总数</span>
              </div>
              <div className={`df-metric-value mono ${active.recall === null ? 'is-undef' : ''}`}>
                {ratioText(formatRatio(active.recall))}
              </div>
              <div className="t-meta">
                {active.recall === null
                  ? `命中 ${active.hitCount} ÷ 真实问题 ${active.problemCount} · 分母为 0`
                  : `${active.hitCount} ÷ ${active.problemCount}`}
              </div>
            </div>
          </div>

          <div className="df-counts t-meta">
            命中 <span className="mono">{active.hitCount}</span> · 误报{' '}
            <span className="mono">{active.fpCount}</span> · 漏提醒{' '}
            <span className="mono">{active.missedCount}</span> · 未提醒{' '}
            <span className="mono">{active.unremindedCount}</span>
          </div>

          <div className="df-control">
            <label className="df-control-label t-small" htmlFor="df-threshold">
              {isHypothesis ? '假设条件' : '原记录条件'}：
              <span className="df-cond">{conditionText}</span>
            </label>
            <input
              id="df-threshold"
              className="df-slider"
              type="range"
              min={1}
              max={6}
              step={1}
              value={threshold}
              aria-valuetext={conditionText}
              onChange={(e) => {
                const next = Number(e.target.value);
                if (baseline !== null && next === baseline) resetGridThreshold();
                else setGridThreshold(next);
              }}
            />
            <div
              className="df-ticks t-meta"
              aria-hidden="true"
              data-tip="带下划线的刻度是原记录门槛"
            >
              {[1, 2, 3, 4, 5, 6].map((t) => {
                const cls = [t === threshold ? 'is-current' : '', t === baseline ? 'is-base' : '']
                  .filter(Boolean)
                  .join(' ');
                return (
                  <span key={t} className={cls}>
                    {t === 6 ? '关' : <span className="mono">{t}</span>}
                  </span>
                );
              })}
            </div>
          </div>

          <div className="df-baseline t-meta">
            <span>
              原记录基准（{baselineText}）：命中率 {ratioText(formatRatio(original.precision))} · 召回率{' '}
              {ratioText(formatRatio(original.recall))} · 命中 {original.hitCount} · 误报 {original.fpCount} ·
              漏提醒 {original.missedCount}
            </span>
          </div>

          <div className="df-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={resetGridThreshold}
              disabled={!isHypothesis}
            >
              复原
            </button>
            <span className="t-meta">
              {isHypothesis
                ? '推演值单独存放，原文与原始记录未被改动。'
                : '拖动上面的门槛，查看命中率与召回率怎样此消彼长。'}
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
