import { useMemo } from 'react';
import { downloadText } from '../../lib/export';
import {
  HANDOUT_EXPORT_NOTICE,
  handoutProvenanceMark,
  inspectInfographicOfflineExport,
  prepareInfographicOfflineExport,
  serializeInfographicMarkdown,
} from '../../lib/handout';
import { printOfflineHtml } from '../../lib/offlinePrint';
import { formatDateTime, provenanceLabel, provenanceTagClass } from '../../lib/provenance';
import { useXunye } from '../../state/XunyeContext';
import { CitationChip } from '../CitationChip';
import { HandoutJobPanel } from '../HandoutJobPanel';
import { useTabScroll } from './useTabScroll';

const CHECK_ITEMS: { key: 'chinese' | 'sources' | 'units' | 'provenance' | 'clipping'; label: string }[] = [
  { key: 'chinese', label: '中文' },
  { key: 'sources', label: '来源' },
  { key: 'units', label: '单位' },
  { key: 'provenance', label: '生成标识' },
  { key: 'clipping', label: '裁切' },
];

export function InfographicTab({ tabId }: { tabId: string }) {
  const {
    mutateWs,
    infographics,
    activeInfographicId,
    generateInfographic,
    showToast,
  } = useXunye();
  const { ref: scrollRef, onScroll } = useTabScroll(tabId);
  const active =
    infographics.find((item) => item.id === activeInfographicId) ?? infographics[0] ?? null;
  const liveCheck = useMemo(
    () => (active ? inspectInfographicOfflineExport(active) : null),
    [active],
  );
  const evidenceIndices = useMemo(
    () => (active ? active.evidence.map((entry) => entry.index) : []),
    [active],
  );

  const handleExportHtml = () => {
    if (!active) return;
    const prepared = prepareInfographicOfflineExport(active);
    if (!prepared.ok) {
      showToast(`导出前自检未通过：${prepared.check.issues[0] ?? '请先修正自检项'}`);
      return;
    }
    downloadText(prepared.filename, prepared.html, 'text/html;charset=utf-8');
    showToast('已导出单页信息图离线 HTML（自包含样式，可离线打开和打印）');
  };

  const handleExportMarkdown = () => {
    if (!active) return;
    if (!liveCheck?.ok) {
      showToast(`导出前自检未通过：${liveCheck?.issues[0] ?? '请先修正自检项'}`);
      return;
    }
    const name = active.title.replace(/[\\/:*?"<>|\s·]+/g, '_').slice(0, 40) || '单页信息图';
    downloadText(`${name}.md`, serializeInfographicMarkdown(active), 'text/markdown;charset=utf-8');
    showToast('已导出单页信息图 Markdown');
  };

  const handlePrint = () => {
    if (!active) return;
    const prepared = prepareInfographicOfflineExport(active);
    if (!prepared.ok) {
      showToast(`打印前自检未通过：${prepared.check.issues[0] ?? '请先修正自检项'}`);
      return;
    }
    printOfflineHtml(prepared.html);
  };

  return (
    <div className="tab-scroll" ref={scrollRef} onScroll={onScroll}>
      <div className="tab-page info-page" data-infographic-page-root="true">
        <HandoutJobPanel kind="infographic" />
        {!active ? (
          <div className="emptystate">
            <p>还没有单页信息图。用左侧已勾选资料新建一张独立单页，只抽取原文里的真实指标与要点。</p>
            <button
              type="button"
              className="btn btn-primary"
              data-infographic-create="true"
              onClick={generateInfographic}
            >
              新建单页信息图
            </button>
          </div>
        ) : (
          <>
            <div className="doc-toolbar">
              <div className="doc-toolbar-meta">
                <span className={provenanceTagClass(active.provenance)}>
                  {provenanceLabel(active.provenance, { createdAt: active.createdAt })}
                </span>
                <span className="t-meta mono">{formatDateTime(active.updatedAt)}</span>
              </div>
              <div className="doc-toolbar-actions">
                {infographics.length > 1 && (
                  <select
                    className="input report-select"
                    aria-label="选择单页信息图"
                    value={active.id}
                    onChange={(event) =>
                      mutateWs((prev) => ({ ...prev, activeInfographicId: event.target.value }))
                    }
                  >
                    {infographics.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.title}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  className="btn btn-sm"
                  data-infographic-export-html="true"
                  onClick={handleExportHtml}
                >
                  导出离线 HTML
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-infographic-export-md="true"
                  onClick={handleExportMarkdown}
                >
                  导出 Markdown
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-infographic-print="true"
                  onClick={handlePrint}
                >
                  打印单页
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-infographic-create="true"
                  onClick={generateInfographic}
                >
                  新建单页信息图
                </button>
              </div>
            </div>
            <p className="t-meta honest-line">
              单页信息图可以独立打印，数字和单位均取自原文。
            </p>

            <section className="handout-checks" aria-label="单页信息图回读自检">
              <div className="handout-section-head">
                <h3 className="t-panel">导出前自检</h3>
                <span className="t-meta">中文 / 来源 / 单位 / 生成标识 / 裁切</span>
              </div>
              <div className="handout-check-tags">
                {CHECK_ITEMS.map((item) => {
                  const passed = Boolean(liveCheck?.checks[item.key]);
                  return (
                    <span
                      key={item.key}
                      className={passed ? 'tag tag-sunken' : 'tag tag-weak'}
                      data-infographic-check={item.key}
                      data-check-ok={passed ? 'true' : 'false'}
                    >
                      {item.label} · {passed ? '通过' : '待修正'}
                    </span>
                  );
                })}
              </div>
              {liveCheck && liveCheck.issues.length > 0 && (
                <ul className="handout-issues" role="status">
                  {liveCheck.issues.map((issue, index) => (
                    <li key={index} className="t-small">
                      {issue}
                    </li>
                  ))}
                </ul>
              )}
              <p className="t-meta">{HANDOUT_EXPORT_NOTICE}</p>
            </section>

            <article className="info-sheet" data-infographic-sheet={active.id}>
              <header className="info-sheet-head">
                <span className="t-meta">独立单页信息图 · 可打印</span>
                <h3 className="info-sheet-title">{active.title}</h3>
                <p className="t-meta">{active.subtitle}</p>
              </header>
              <p className="info-takeaway">
                {active.takeaway}
                {active.takeawayCitation && (
                  <CitationChip
                    citation={active.takeawayCitation}
                    validIndices={evidenceIndices}
                  />
                )}
              </p>
              {active.metrics.length > 0 ? (
                <div className="info-metrics" data-infographic-metrics="true">
                  {active.metrics.map((metric) => (
                    <div
                      key={metric.id}
                      className="info-metric"
                      data-infographic-metric={metric.id}
                      data-metric-value={metric.value}
                      data-metric-unit={metric.unit}
                    >
                      <p className="t-meta">{metric.label}</p>
                      <p className="info-metric-number">
                        <span className="mono info-metric-value">{metric.value}</span>
                        <span className="info-metric-unit">{metric.unit}</span>
                        <CitationChip
                          citation={metric.citation}
                          validIndices={evidenceIndices}
                        />
                      </p>
                      <p className="t-meta info-metric-note">{metric.note}</p>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="info-empty-note">
                  资料未检出带单位数字，本页不虚构指标；可回原文核对或补充资料后再生成。
                </p>
              )}
              <ul className="info-points">
                {active.points.map((point) => (
                  <li key={point.id} className="info-point">
                    <p className="info-point-head">
                      <strong>{point.heading}</strong>
                      <CitationChip citation={point.citation} validIndices={evidenceIndices} />
                    </p>
                    <p className="info-point-text">{point.text}</p>
                  </li>
                ))}
              </ul>
              <section className="info-evidence" aria-label="信息图证据索引">
                <h4 className="t-panel">证据索引</h4>
                <ol>
                  {active.evidence.map((entry) => (
                    <li key={entry.index} value={entry.index}>
                      <span className="mono">[{entry.index}]</span> 《{entry.docTitle}》 v
                      {entry.revisionNo} · <span className="mono">{entry.revisionId}</span> ·{' '}
                      {entry.locator || entry.heading} · {entry.quote}
                    </li>
                  ))}
                </ol>
              </section>
              <footer className="info-sheet-footer">
                {handoutProvenanceMark(active.provenance, active.createdAt).map((line) => (
                  <div key={line}>{line}</div>
                ))}
              </footer>
            </article>
          </>
        )}
      </div>
    </div>
  );
}
