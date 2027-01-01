import {
  downloadText,
  serializeReport,
} from '../../lib/export';
import { formatDateTime, provenanceLabel, provenanceTagClass } from '../../lib/provenance';
import { useXunye } from '../../state/XunyeContext';
import { CitationChip } from '../CitationChip';
import { useTabScroll } from './useTabScroll';
import { useTabSelection } from './useTabSelection';

export function ReportTab({ tabId }: { tabId: string }) {
  const { ws, mutateWs, generateReport, openCitation } = useXunye();
  const { ref: scrollRef, onScroll } = useTabScroll(tabId);
  const { onMouseUp } = useTabSelection(tabId);
  const reports = ws.reports ?? [];
  const active =
    reports.find((item) => item.id === ws.activeReportId) ?? reports[0] ?? null;

  const handleExport = () => {
    if (!active) return;
    const name = active.title.replace(/[\\/:*?"<>|\s·]+/g, '_').slice(0, 40) || '报告';
    downloadText(`${name}.md`, serializeReport(active));
  };

  return (
    <div className="tab-scroll" ref={scrollRef} onScroll={onScroll} onMouseUp={onMouseUp}>
      <div
        className="tab-page tab-page--reading report-page"
        data-report-kind={active?.kind ?? ''}
      >
        {!active ? (
          <div className="emptystate">
            <p>还没有报告。用左侧已勾选资料生成一份带来源版本角标的学习指南。</p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => generateReport('study_guide')}
            >
              生成学习指南
            </button>
          </div>
        ) : (
          <>
            <div className="doc-toolbar">
              <div className="doc-toolbar-meta">
                <span className={provenanceTagClass(active.provenance)}>
                  {provenanceLabel(active.provenance, {
                    createdAt: active.createdAt,
                    model: active.model,
                  })}
                </span>
                <span className="t-meta mono">{formatDateTime(active.createdAt)}</span>
              </div>
              <div className="doc-toolbar-actions">
                {reports.length > 1 && (
                  <select
                    className="input report-select"
                    aria-label="选择已生成报告"
                    value={active.id}
                    onChange={(event) =>
                      mutateWs((prev) => ({
                        ...prev,
                        activeReportId: event.target.value,
                      }))
                    }
                  >
                    {reports.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.title}
                      </option>
                    ))}
                  </select>
                )}
                <button type="button" className="btn btn-sm" onClick={handleExport}>
                  导出 Markdown
                </button>
              </div>
            </div>
            <p className="t-meta honest-line">报告可导出 Markdown，暂不支持 PDF、DOCX、PPTX。</p>
            <h2 className="t-title report-title">{active.title}</h2>
            {active.summary && <p className="t-body report-summary">{active.summary}</p>}
            <div className="report-sections">
              {active.sections.map((section, i) => (
                <section className="report-sec" key={`${section.heading}-${i}`}>
                  <h3 className="t-section">{section.heading}</h3>
                  <ul className="report-points">
                    {section.points.map((point, j) => (
                      <li className="report-point" key={j}>
                        <p className="t-body">{point.text}</p>
                        {point.citation && (
                          <span className="outline-cite">
                            <CitationChip citation={point.citation} />
                            <button
                              type="button"
                              className="btn-link"
                              onClick={() => {
                                if (point.citation) {
                                  openCitation(point.citation);
                                }
                              }}
                            >
                              原文
                            </button>
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
            {active.practice && active.practice.length > 0 && (
              <section className="report-practice">
                <h3 className="t-section">练习（带参考答案）</h3>
                <ol className="report-practice-list">
                  {active.practice.map((item) => (
                    <li className="report-practice-item" key={item.id}>
                      <p className="t-body report-practice-q">
                        {item.question}
                        {item.citation && (
                          <span className="outline-cite">
                            <CitationChip citation={item.citation} />
                          </span>
                        )}
                      </p>
                      <p className="t-body report-practice-a">参考答案：{item.answer}</p>
                      {item.explanation && (
                        <p className="t-meta report-practice-expl">依据：{item.explanation}</p>
                      )}
                    </li>
                  ))}
                </ol>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
