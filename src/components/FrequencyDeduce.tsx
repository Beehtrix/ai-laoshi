import { ratioText, studyNotice } from '../lib/studyCopy';
import { useId, useMemo, useState } from 'react';
import { createSourceAnchor } from '../lib/sourceAnchor';
import {
  captureFreqDeduction,
  describeFreqCondition,
  FREQ_DEDUCE_CALC_VERSION,
  FREQ_DEDUCE_TOTAL_CELLS,
  resetQaTurnFreqDeduce,
  resolveFreqTraceTarget,
  resolveQuestionFreqDeduce,
  updateQaTurnFreqDeduce,
  type FreqObservation,
} from '../lib/freqDeduce';
import type { NoteSourceRef, QaTurn } from '../lib/types';
import { useXunye } from '../state/XunyeContext';

const COLS = 10;
const CELL = 22;
const GAP = 4;
const GRID_SIZE = COLS * CELL + (COLS - 1) * GAP;
const ROWS = FREQ_DEDUCE_TOTAL_CELLS / COLS;
const GRID_HEIGHT = ROWS * CELL + (ROWS - 1) * GAP + 2;

function categoryLabel(cat: 'hit' | 'fp' | 'unreminded'): string {
  return cat === 'hit' ? '命中' : cat === 'fp' ? '误报' : '未提醒';
}

// R4-1 资料推演：每一问只按提问时冻结的来源与独立阈值推演百格，原始值与推演值分开存放
export function FrequencyDeduce({ turn }: { turn: QaTurn }) {
  const {
    docs,
    mutateWs,
    activeNotebookId,
    openNoteSource,
    saveDeductionToNote,
    saveDeductionToExcerpt,
  } = useXunye();
  const rawId = useId();
  const idPrefix = `fd${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const sliderId = `${idPrefix}-threshold`;
  const formulaId = `${idPrefix}-formulas`;
  const narrationId = `${idPrefix}-narration`;
  const [traceGap, setTraceGap] = useState<string | null>(null);

  const resolved = useMemo(
    () => resolveQuestionFreqDeduce(turn.freqDeduce),
    [turn.freqDeduce],
  );

  if (resolved.status === 'gap') {
    const frozen = turn.freqDeduce;
    const frozenTitle =
      frozen?.status === 'ready'
        ? `提问时的资料：《${frozen.source.docTitle}》v${frozen.source.revisionNo ?? 1}（${frozen.source.unit}）`
        : null;
    return (
      <section
        className="freq-deduce"
        aria-label="用百格图试一试"
        data-fd-state="gap"
        data-fd-gap={resolved.reason}
      >
        <div className="fd-head">
          <div className="fd-titlewrap">
            <h3 className="t-panel fd-title">用百格图试一试</h3>
            <span className="tag tag-sunken">按原数据算出</span>
            <span className="tag tag-sunken" data-fd-state-tag="gap">
              来源缺口
            </span>
          </div>
        </div>
        <div className="fd-refuse" role="status">
          <p className="fd-refuse-title t-panel">来源缺口</p>
          <p className="fd-refuse-text t-small" data-fd-gap-message="true">
            {studyNotice(resolved.message)}
          </p>
          {frozenTitle && <p className="t-meta fd-refuse-missing">{frozenTitle}</p>}
        </div>
      </section>
    );
  }

  if (resolved.status === 'refused') {
    const refused = resolved.refused;
    return (
      <section
        className="freq-deduce"
        aria-label="用百格图试一试"
        data-fd-state="refused"
      >
        <div className="fd-head">
          <div className="fd-titlewrap">
            <h3 className="t-panel fd-title">用百格图试一试</h3>
            <span className="tag tag-sunken">按原数据算出</span>
            <span className="tag tag-sunken">还缺数据</span>
          </div>
        </div>
        <div className="fd-refuse" role="status">
          <p className="fd-refuse-title t-panel">还缺数据</p>
          <p className="fd-refuse-text t-small">{ratioText(studyNotice(refused.message))}</p>
          <p className="t-meta fd-refuse-missing">
            缺少字段：{refused.missing.join('；')}
          </p>
          <p className="t-meta fd-refuse-missing">
            提问时的资料：《{refused.docTitle}》v{refused.revisionNo ?? 1} · 按提问时范围保存，未改用当前勾选资料。
          </p>
        </div>
      </section>
    );
  }

  const { source, frozen } = resolved;
  const view = {
    ...resolved.view,
    narration: ratioText(resolved.view.narration),
    formulas: resolved.view.formulas.map(ratioText),
  };
  const { active, original, manifest, limits } = view;
  const cells = view.grid.categories;
  const tickValues: number[] = [];
  const tickCount = (limits.max - limits.min) / limits.step;
  if (Number.isFinite(tickCount) && tickCount >= 0 && tickCount <= 8 && Number.isInteger(tickCount)) {
    for (let i = 0; i <= tickCount; i++) {
      tickValues.push(Number((limits.min + i * limits.step).toFixed(6)));
    }
  }

  const moveThreshold = (next: number) => {
    if (!Number.isFinite(next)) return;
    mutateWs((prev) => ({
      ...prev,
      qaTurns: updateQaTurnFreqDeduce(prev.qaTurns, turn.id, next, Date.now()),
    }));
  };

  const resetThreshold = () => {
    mutateWs((prev) => ({
      ...prev,
      qaTurns: resetQaTurnFreqDeduce(prev.qaTurns, turn.id, Date.now()),
    }));
  };

  const traceToSource = (obs: FreqObservation) => {
    const target = resolveFreqTraceTarget(source, docs);
    let anchor: ReturnType<typeof createSourceAnchor> = null;
    if (target.status === 'live' && obs.anchorRange) {
      anchor = createSourceAnchor(
        target.doc,
        activeNotebookId,
        obs.anchorRange.start,
        obs.anchorRange.end,
      );
    }
    const fallbackQuote = obs.quote || `《${source.docTitle}》${obs.locator}`;
    const ref: NoteSourceRef = {
      notebookId: activeNotebookId,
      sourceId: source.docId,
      docTitle: source.docTitle,
      docType: source.docType,
      revisionId: source.revisionId,
      revisionNo: source.revisionNo ?? 1,
      locator: obs.locator,
      ...(anchor ? { anchor } : {}),
      quote: fallbackQuote,
      snapshotText: fallbackQuote.slice(0, 600),
      capturedAt: frozen.capturedAt,
    };
    const resolution = openNoteSource(ref);
    if (resolution.ok && (resolution.kind === 'live' || resolution.kind === 'archived')) {
      setTraceGap(null);
      return;
    }
    if (resolution.ok && resolution.kind === 'snapshot') {
      setTraceGap(
        `原问来源《${source.docTitle}》v${source.revisionNo ?? 1} 的当前版本不可用，仅显示当时保存的内容（${obs.locator}），未跳转到当前勾选资料或同名新文件。`,
      );
      return;
    }
    if (target.status === 'gone') {
      setTraceGap(studyNotice(target.message));
      return;
    }
    setTraceGap(
      `无法按提问时的版本定位《${source.docTitle}》：${
        resolution.ok ? '当前版本和旧版都无法查看' : studyNotice(resolution.message)
      }`,
    );
  };

  const baselineCondition = describeFreqCondition(source, source.baseline);

  const captureDeduction = () =>
    captureFreqDeduction(frozen, activeNotebookId, Date.now());

  return (
    <section
      className="freq-deduce"
      aria-label="用百格图试一试"
      data-fd-state={view.isHypothesis ? 'hypothesis' : 'original'}
    >
      <div className="fd-head">
        <div className="fd-titlewrap">
          <h3 className="t-panel fd-title">用百格图试一试</h3>
          <span className="tag tag-sunken">按原数据算出</span>
          {view.isHypothesis ? (
            <span className="tag tag-mark" data-fd-state-tag="hypothesis">
              假设推演
            </span>
          ) : (
            <span className="tag tag-sunken" data-fd-state-tag="original">
              原始记录
            </span>
          )}
        </div>
      </div>

      <div className="fd-body">
        <div className="fd-gridwrap">
          <svg
            className="fd-grid"
            viewBox={`0 0 ${GRID_SIZE} ${GRID_HEIGHT}`}
            width={GRID_SIZE}
            height={GRID_HEIGHT}
            role="img"
            aria-label={view.narration}
            aria-describedby={`${formulaId} ${narrationId}`}
            data-fd-grid="true"
            data-fd-total-cells={cells.length}
            data-fd-fill={view.isHypothesis ? 'outline' : 'solid'}
          >
            <defs>
              <pattern
                id={`${idPrefix}-hatch-base`}
                width="6"
                height="6"
                patternUnits="userSpaceOnUse"
                patternTransform="rotate(45)"
              >
                <line x1="0" y1="0" x2="0" y2="6" stroke="var(--surface)" strokeWidth="1.6" />
              </pattern>
              <pattern
                id={`${idPrefix}-hatch-hyp`}
                width="6"
                height="6"
                patternUnits="userSpaceOnUse"
                patternTransform="rotate(45)"
              >
                <line x1="0" y1="0" x2="0" y2="6" stroke="var(--ink-2)" strokeWidth="1.6" />
              </pattern>
            </defs>
            {cells.map((cat, i) => {
              const x = (i % COLS) * (CELL + GAP);
              const y = Math.floor(i / COLS) * (CELL + GAP);
              let body;
              if (cat === 'hit') {
                body = view.isHypothesis ? (
                  <rect
                    x={x}
                    y={y}
                    width={CELL}
                    height={CELL}
                    rx={4}
                    fill="var(--accent-soft)"
                    stroke="var(--accent)"
                    strokeWidth="1.6"
                  />
                ) : (
                  <rect x={x} y={y} width={CELL} height={CELL} rx={4} fill="var(--accent)" />
                );
              } else if (cat === 'fp') {
                body = view.isHypothesis ? (
                  <>
                    <rect
                      x={x}
                      y={y}
                      width={CELL}
                      height={CELL}
                      rx={4}
                      fill="var(--surface-sunken)"
                      stroke="var(--ink-2)"
                      strokeWidth="1.6"
                    />
                    <rect
                      x={x}
                      y={y}
                      width={CELL}
                      height={CELL}
                      rx={4}
                      fill={`url(#${idPrefix}-hatch-hyp)`}
                    />
                  </>
                ) : (
                  <>
                    <rect x={x} y={y} width={CELL} height={CELL} rx={4} fill="var(--ink-2)" />
                    <rect
                      x={x}
                      y={y}
                      width={CELL}
                      height={CELL}
                      rx={4}
                      fill={`url(#${idPrefix}-hatch-base)`}
                    />
                  </>
                );
              } else {
                body = (
                  <rect
                    x={x}
                    y={y}
                    width={CELL}
                    height={CELL}
                    rx={4}
                    fill="var(--surface)"
                    stroke="var(--control)"
                    strokeWidth="1.5"
                  />
                );
              }
              return (
                <g key={i} data-fd-cell={cat}>
                  {body}
                  <title>{`第 ${i + 1} 格 · ${categoryLabel(cat)}`}</title>
                </g>
              );
            })}
          </svg>
          <div className="fd-legend" aria-label="百格图例">
            <span className="fd-legend-item">
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                <rect width="14" height="14" rx="4" fill="var(--accent)" />
              </svg>
              命中（黛蓝）
            </span>
            <span className="fd-legend-item">
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                <rect width="14" height="14" rx="4" fill="var(--ink-2)" />
                <path
                  d="M-2 4L4-2M-2 11L11-2M3 14L14 3M10 14L14 10"
                  stroke="var(--surface)"
                  strokeWidth="1.5"
                />
              </svg>
              误报（琥珀斜线）
            </span>
            <span className="fd-legend-item">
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
              未提醒（描边）
            </span>
            <span className="fd-legend-identity">
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                <rect width="14" height="14" rx="4" fill="var(--accent)" />
              </svg>
              实心：原始记录
            </span>
            <span className="fd-legend-identity">
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                <rect
                  x="0.5"
                  y="0.5"
                  width="13"
                  height="13"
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

        <div className="fd-panel">
          <div className="fd-metrics">
            <div className="fd-metric">
              <div className="t-meta fd-metric-label">
                命中率 <span>命中 ÷ 提醒总数</span>
              </div>
              <div
                className={`fd-metric-value mono ${active.precision === null ? 'is-undef' : ''}`}
                data-fd-metric="precision"
              >
                {ratioText(active.precisionText)}
              </div>
              <div className="t-meta fd-metric-detail">
                {active.alertTotal === 0
                  ? `命中 ${active.hit} ${active.unit} ÷ 提醒总数 0 ${active.unit} · 分母为 0`
                  : `命中 ${active.hit} ${active.unit} ÷ 提醒总数 ${active.alertTotal} ${active.unit}`}
              </div>
            </div>
            <div className="fd-metric">
              <div className="t-meta fd-metric-label">
                召回率 <span>命中 ÷ 真实问题总数</span>
              </div>
              <div
                className={`fd-metric-value mono ${active.recall === null ? 'is-undef' : ''}`}
                data-fd-metric="recall"
              >
                {ratioText(active.recallText)}
              </div>
              <div className="t-meta fd-metric-detail">
                {active.problemTotal === 0
                  ? `命中 ${active.hit} ${active.unit} ÷ 真实问题总数 0 ${active.unit} · 分母为 0`
                  : `命中 ${active.hit} ${active.unit} ÷ 真实问题总数 ${active.problemTotal} ${active.unit}`}
              </div>
            </div>
          </div>

          <div className="fd-counts t-meta" data-fd-counts="true">
            命中 <span className="mono">{active.hit}</span> {active.unit} · 误报{' '}
            <span className="mono">{active.fp}</span> {active.unit} · 漏提醒{' '}
            <span className="mono">{active.missed}</span> {active.unit} · 未提醒{' '}
            <span className="mono">{active.unreminded}</span> {active.unit}
          </div>

          <div className="fd-control">
            <label className="t-small fd-control-label" htmlFor={sliderId}>
              {view.isHypothesis ? '假设条件' : '原记录条件'}：
              <span className="fd-cond" data-fd-condition="true">
                {view.conditionText}
              </span>
            </label>
            <input
              id={sliderId}
              className="fd-slider"
              type="range"
              min={limits.min}
              max={limits.max}
              step={limits.step}
              value={view.threshold}
              aria-valuetext={view.conditionText}
              data-fd-threshold="true"
              onChange={(e) => moveThreshold(Number(e.target.value))}
            />
            {tickValues.length > 0 && (
              <div className="fd-ticks t-meta" aria-hidden="true">
                {tickValues.map((value) => {
                  const cls = [
                    Math.abs(value - view.threshold) < 1e-9 ? 'is-current' : '',
                    Math.abs(value - source.baseline) < 1e-9 ? 'is-base' : '',
                  ]
                    .filter(Boolean)
                    .join(' ');
                  return (
                    <span key={value} className={cls}>
                      {value >= limits.offThreshold ? '关' : <span className="mono">{value}</span>}
                    </span>
                  );
                })}
              </div>
            )}
          </div>

          <div className="fd-baseline t-meta" data-fd-baseline="true">
            原记录基准（{baselineCondition}）：命中率 {ratioText(original.precisionText)} · 召回率{' '}
            {ratioText(original.recallText)} · 命中 {original.hit} {original.unit} · 误报 {original.fp}{' '}
            {original.unit} · 漏提醒 {original.missed} {original.unit} · 未提醒{' '}
            {original.unreminded} {original.unit} · 百格 {original.cellCounts.hit}/
            {original.cellCounts.fp}/{original.cellCounts.unreminded}
          </div>

          <div className="fd-actions">
            <button
              type="button"
              className="btn btn-sm"
              data-fd-reset="true"
              onClick={resetThreshold}
              disabled={!view.isHypothesis}
            >
              复原
            </button>
            <button
              type="button"
              className="btn btn-sm"
              data-fd-save-note="true"
              onClick={() => {
                const captured = captureDeduction();
                if (captured) saveDeductionToNote(captured);
              }}
            >
              存笔记
            </button>
            <button
              type="button"
              className="btn btn-sm"
              data-fd-save-excerpt="true"
              onClick={() => {
                const captured = captureDeduction();
                if (captured) saveDeductionToExcerpt(captured);
              }}
            >
              存摘录
            </button>
            <span className="t-meta">
              {view.isHypothesis
                ? '推演值单独存放，原文与原始频数未被改动。'
                : '拖动阈值改一个条件，原始值与百格原样保留。'}
            </span>
          </div>
        </div>
      </div>

      <div className="sr-only" id={formulaId} data-fd-formulas="true">
        {view.formulas.map((formula, i) => (
          <div key={i} data-fd-formula={i}>
            {formula}
          </div>
        ))}
      </div>
      <p className="sr-only" id={narrationId} data-fd-narration="true">
        {view.narration}
      </p>
      <div className="sr-only" aria-live="polite" data-fd-live="true">
        {view.narration}
      </div>

      <details className="fd-details" data-fd-details="true">
        <summary className="t-small fd-details-summary">算式、前提与逐格出处</summary>
        <div className="fd-details-body">
          <div className="t-meta fd-source-line">
            频数来源：《{source.docTitle}》v{source.revisionNo ?? 1} ·{' '}
            {source.kind === 'grid_csv'
              ? `逐条记录按${source.levelColumn}与真实问题汇总为互斥观测频数`
              : `互斥观测频数表按${source.levelColumn}分层`}{' '}
            · 共 <span className="mono">{source.total}</span> {source.unit} · 单位{' '}
            <span>{source.unit}</span> · 计算器版本{' '}
            <span className="mono">{FREQ_DEDUCE_CALC_VERSION}</span>
          </div>

          <div className="fd-formulas">
            <div className="t-meta fd-block-label">算式</div>
            {view.formulas.map((formula, i) => (
              <div key={i} className="t-small fd-formula">
                {formula}
              </div>
            ))}
          </div>

          <div className="fd-narration-wrap">
            <div className="t-meta fd-block-label">读一读结果</div>
            <p className="t-small fd-narration">{view.narration}</p>
          </div>

          {view.sameValueNotes.length > 0 && (
            <div className="fd-notes" data-fd-same-denominator-notes="true">
              {view.sameValueNotes.map((note, i) => (
                <p key={i} className="t-small fd-note">
                  {note}
                </p>
              ))}
            </div>
          )}

          <div className="t-meta fd-range-meta" data-fd-limits="true">
            下限 <span className="mono">{limits.min}</span> · 上限{' '}
            <span className="mono">{limits.max}</span>
            {limits.offThreshold === limits.max ? '（关）' : ''} · 步长{' '}
            <span className="mono">{limits.step}</span> · 单位 {limits.countUnit}
          </div>

          <div className="fd-manifest-wrap">
            <h4 className="t-panel fd-subtitle">计算器参数与固定前提</h4>
            <dl className="fd-manifest" data-fd-manifest="true">
              <dt>参数</dt>
              <dd>{manifest.parameterLabel}</dd>
              <dt>当前值</dt>
              <dd>
                <span className="mono">{manifest.currentValue}</span>（{manifest.currentValueText}）
              </dd>
              <dt>上下限与步长</dt>
              <dd>
                下限 <span className="mono">{manifest.min}</span> · 上限{' '}
                <span className="mono">{manifest.max}</span>
                {manifest.max === manifest.offThreshold ? '（关闭提醒）' : ''} · 步长{' '}
                <span className="mono">{manifest.step}</span>
              </dd>
              <dt>计数单位</dt>
              <dd>{manifest.countUnit}</dd>
              <dt>固定前提</dt>
              <dd>
                {manifest.premises.map((premise, i) => (
                  <span key={i} className="fd-premise-line">
                    {premise}
                  </span>
                ))}
              </dd>
              <dt>原始基准</dt>
              <dd>{manifest.baselineSource}</dd>
              <dt>舍入规则</dt>
              <dd>{manifest.roundingRule}</dd>
              <dt>计算器版本</dt>
              <dd className="mono" data-fd-version="true">
                {manifest.calculatorVersion}
              </dd>
            </dl>
          </div>

          <div className="fd-trace">
            <h4 className="t-panel fd-subtitle">每个数字与单位的原文追溯</h4>
            <p className="t-meta fd-trace-hint">
              点击任一频数可按提问时版本 v{source.revisionNo ?? 1} 定位《{source.docTitle}》原文；共{' '}
              {source.observations.length} 个互斥频数格，单位均为 {source.unit}。
            </p>
            {traceGap && (
              <p className="t-small fd-refuse-text fd-trace-gap" role="status" data-fd-trace-gap="true">
                {traceGap}
              </p>
            )}
            <ul className="fd-trace-list" aria-label="互斥观测频数原文追溯">
              {[...source.levels].reverse().map((level) => (
                <li key={level.value} className="fd-trace-row">
                  <span className="t-meta fd-trace-level">
                    {source.levelColumn} {level.label}
                  </span>
                  <div className="fd-trace-cells">
                    {source.observations
                      .filter((obs) => obs.levelValue === level.value)
                      .map((obs) => (
                        <button
                          key={obs.id}
                          type="button"
                          className={`btn btn-sm fd-trace-btn${obs.count === 0 ? ' is-zero' : ''}`}
                          data-fd-trace={`${obs.levelValue}:${obs.outcome}`}
                          data-tip={obs.locator}
                          aria-label={`追溯原文：${obs.locator}；${source.levelColumn} ${obs.levelLabel} ${obs.outcomeLabel} ${obs.count} ${obs.unit}`}
                          onClick={() => traceToSource(obs)}
                        >
                          <span className="fd-trace-count">
                            <span className="mono">{obs.count}</span> {obs.unit}
                          </span>
                          <span className="fd-trace-outcome">{obs.outcomeLabel}</span>
                          <span className="t-meta fd-trace-locator">{obs.locator}</span>
                        </button>
                      ))}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </details>
    </section>
  );
}
