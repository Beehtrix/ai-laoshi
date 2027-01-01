import { useEffect, useState, type FormEvent } from 'react';
import {
  addCustomCompareColumn,
  MAX_COMPARE_ITEMS,
  removeCustomCompareColumn,
  updateCustomCompareCell,
} from '../../lib/compareTable';
import {
  buildCompareXlsx,
  downloadBlob,
  downloadText,
  serializeCompare,
  serializeCompareCsv,
} from '../../lib/export';
import { formatDateTime, provenanceLabel, provenanceTagClass } from '../../lib/provenance';
import type { CompareDimensionCell, CompareDimensionColumn } from '../../lib/types';
import { useXunye } from '../../state/XunyeContext';
import { CitationChip } from '../CitationChip';
import { StepDiagram } from '../StepDiagram';
import { useTabScroll } from './useTabScroll';
import { useTabSelection } from './useTabSelection';

function statusLabel(cell: CompareDimensionCell): string {
  if (cell.status === 'zero') return '零';
  if (cell.status === 'missing') return '缺失 · 不补零';
  if (cell.status === 'conflict') return '冲突';
  return '值';
}

function statusTagClass(cell: CompareDimensionCell): string {
  if (cell.status === 'zero') return 'tag tag-accent';
  if (cell.status === 'missing') return 'tag tag-sunken';
  if (cell.status === 'conflict') return 'tag tag-weak';
  return 'tag tag-sunken';
}

export function CompareTab({ tabId }: { tabId: string }) {
  const { ws, docs, openCompare, openReader, pickFiles, mutateWs, showToast } = useXunye();
  const { ref: scrollRef, onScroll } = useTabScroll(tabId);
  const compare = ws.compare;
  const checkedCount = ws.checkedDocIds.filter((id) => docs.some((d) => d.id === id)).length;
  const { onMouseUp } = useTabSelection(tabId);
  const closedBook = Boolean(compare?.closedBook);
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const [customLabel, setCustomLabel] = useState('');
  const [exportingXlsx, setExportingXlsx] = useState(false);

  useEffect(() => {
    setRevealed(new Set());
  }, [compare?.id, closedBook]);

  const handleExport = () => {
    if (!compare) return;
    downloadText('对照表.md', serializeCompare(compare));
  };

  const handleExportCsv = () => {
    if (!compare) return;
    downloadText('对照表.csv', serializeCompareCsv(compare, docs), 'text/csv;charset=utf-8');
    showToast('已导出对照表 CSV（保留中文、单位、数字与引用）');
  };

  const handleExportXlsx = async () => {
    if (!compare || exportingXlsx) return;
    setExportingXlsx(true);
    try {
      const bytes = await buildCompareXlsx(compare, docs);
      downloadBlob(
        '对照表.xlsx',
        new Blob([bytes], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        }),
      );
      showToast('已导出真实 XLSX（含维度对照、关键词对照与来源版本索引）');
    } catch {
      showToast('当前环境无法生成 XLSX；未生成或改名任何文件');
    } finally {
      setExportingXlsx(false);
    }
  };

  const toggleClosedBook = () => {
    mutateWs((prev) => {
      if (!prev.compare) return prev;
      return {
        ...prev,
        compare: {
          ...prev.compare,
          closedBook: !prev.compare.closedBook,
        },
      };
    });
    setRevealed(new Set());
  };

  const toggleReveal = (key: string) => {
    setRevealed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleAddCustomColumn = (event: FormEvent) => {
    event.preventDefault();
    const label = customLabel.trim();
    if (!label) {
      showToast('先填写自定义列名');
      return;
    }
    if (!compare?.dimensions) return;
    if (compare.dimensions.columns.length + compare.rows.length >= MAX_COMPARE_ITEMS) {
      showToast('对照表最多保留 12 项。');
      return;
    }
    if (compare.dimensions.columns.some((col) => col.label === label)) {
      showToast('已有同名列，请换一个名字');
      return;
    }
    mutateWs((prev) => {
      if (!prev.compare?.dimensions) return prev;
      const added = addCustomCompareColumn(prev.compare.dimensions, label);
      return {
        ...prev,
        compare: {
          ...prev.compare,
          dimensions: added.table,
        },
      };
    });
    setCustomLabel('');
  };

  const handleCustomCellChange = (columnId: string, rowId: string, raw: string) => {
    mutateWs((prev) => {
      if (!prev.compare?.dimensions) return prev;
      return {
        ...prev,
        compare: {
          ...prev.compare,
          dimensions: updateCustomCompareCell(prev.compare.dimensions, columnId, rowId, raw),
        },
      };
    });
  };

  const handleRemoveCustomColumn = (column: CompareDimensionColumn) => {
    mutateWs((prev) => {
      if (!prev.compare?.dimensions) return prev;
      return {
        ...prev,
        compare: {
          ...prev.compare,
          dimensions: removeCustomCompareColumn(prev.compare.dimensions, column.id),
        },
      };
    });
  };

  const renderRevealButton = (key: string, label: string) => (
    <button
      type="button"
      className="btn btn-sm compare-reveal"
      onClick={() => toggleReveal(key)}
      aria-label={`揭示 ${label}`}
    >
      点击揭示
    </button>
  );

  const renderDimensionCell = (
    cell: CompareDimensionCell,
    rowId: string,
    rowDocId: string,
    rowLabel: string,
    col: CompareDimensionColumn,
    rowIndex: number,
    colIndex: number,
  ) => {
    const key = `dim-${rowIndex}-${colIndex}`;
    if (closedBook && !revealed.has(key)) {
      return renderRevealButton(key, `${rowLabel} · ${col.label}`);
    }
    const docExists = docs.some((doc) => doc.id === rowDocId);
    const valueText = cell.status === 'missing' ? '' : cell.text ?? cell.rawValue ?? '';
    return (
      <div className="compare-cell compare-dim-cell" data-cell-status={cell.status}>
        <div className="compare-cell-top">
          <span className={statusTagClass(cell)}>{statusLabel(cell)}</span>
          {cell.custom && <span className="tag tag-sunken">自定义列 · 手写</span>}
        </div>
        {col.custom && !closedBook ? (
          <input
            type="text"
            className="input compare-custom-input"
            value={cell.rawValue ?? ''}
            placeholder="填数值、文字或留空"
            aria-label={`自定义列 ${col.label} · ${rowLabel}`}
            onChange={(event) => handleCustomCellChange(col.id, rowId, event.target.value)}
          />
        ) : cell.status === 'missing' ? (
          <p className="t-meta compare-missing-note">
            {cell.rawValue ? `原文标记：${cell.rawValue}` : '原文未提供该字段，不补零'}
          </p>
        ) : (
          <p className="compare-cell-value">{valueText}</p>
        )}
        {cell.status === 'conflict' && (
          <p className="t-meta compare-conflict-note">
            {cell.conflictWith?.some(label=>label.startsWith('同一来源')) ? '同一份资料里，前后写法不一致' : cell.conflictWith && cell.conflictWith.length > 0
              ? `与${cell.conflictWith.map((label) => `《${label}》`).join('、')}不一致`
              : cell.note ?? '来源之间取值不一致'}
          </p>
        )}
        {cell.status === 'missing' && cell.note && cell.rawValue && !cell.custom && (
          <p className="t-meta compare-missing-note">{cell.note}</p>
        )}
        {!cell.custom && cell.citations.length > 0 && (
          <div className="compare-cell-evidence">
            {cell.citations.map((citation, idx) => (
              <CitationChip
                key={`${key}-cite-${idx}`}
                citation={citation}
                label={`证据 ${citation.index}：${citation.docTitle}`}
              />
            ))}
          </div>
        )}
        {!cell.custom && cell.citations.length === 0 && (
          <div className="compare-cell-evidence">
            {docExists ? (
              <button
                type="button"
                className="btn btn-sm compare-evidence-btn"
                onClick={() => openReader(rowDocId)}
              >
                回原文
              </button>
            ) : (
              <span className="t-meta">原文不在当前学习本</span>
            )}
          </div>
        )}
        {cell.custom && (
          <p className="t-meta compare-custom-note">手写值，非原文证据；留空按缺失处理，不补零。</p>
        )}
      </div>
    );
  };

  const dimensions = compare?.dimensions;

  return (
    <div className="tab-scroll" ref={scrollRef} onScroll={onScroll} onMouseUp={onMouseUp}>
      <div className="tab-page compare-page">
        {!compare ? (
          <div className="emptystate">
            <p>
              {checkedCount > 0
                ? '这几份资料没有可对照的共同概念。'
                : '左侧还没有勾选资料。先勾选至少两份有共同概念的文字资料。'}
            </p>
            {checkedCount > 0 ? (
              <button type="button" className="btn btn-primary" onClick={() => openCompare(true)}>
                用已勾选资料生成对照表
              </button>
            ) : (
              <button type="button" className="btn" onClick={pickFiles}>
                导入资料
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="doc-toolbar">
              <div className="doc-toolbar-meta">
                <span className={provenanceTagClass(compare.provenance)}>
                  {provenanceLabel(compare.provenance, { createdAt: compare.createdAt })}
                </span>
                <span className="t-meta mono">{formatDateTime(compare.createdAt)}</span>
              </div>
              <div className="doc-toolbar-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  aria-pressed={closedBook}
                  onClick={toggleClosedBook}
                >
                  {closedBook ? '展开对照' : '折起转闭卷'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => openCompare(true)}
                >
                  重新生成
                </button>
                <button type="button" className="btn btn-sm" onClick={handleExport}>
                  导出 Markdown
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-compare-export="csv"
                  onClick={handleExportCsv}
                >
                  导出 CSV
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-compare-export="xlsx"
                  onClick={() => void handleExportXlsx()}
                  disabled={exportingXlsx}
                >
                  {exportingXlsx ? '正在打包 XLSX…' : '导出 XLSX'}
                </button>
              </div>
            </div>
            <p className="t-meta honest-line">对照表可导出 Markdown、CSV、XLSX，暂不支持 PDF、DOCX、PPTX。</p>

            <h2 className="t-title compare-title">{compare.title}</h2>
            <p className="t-meta compare-hint">
              按资料对照共有概念。零、缺失、冲突分开标注，缺失不补零。折起后为闭卷自测，可逐格揭示。
            </p>

            {dimensions && dimensions.columns.length > 0 && (
              <section className="compare-dimensions" aria-label="证据维度对照表">
                <div className="compare-section-head">
                  <h3 className="t-panel">证据维度对照</h3>
                  <span className="t-meta">
                    {dimensions.rows.length} 份资料 · {dimensions.columns.length} 个维度
                  </span>
                </div>

                {!closedBook && (
                  <form className="compare-custom-form" onSubmit={handleAddCustomColumn}>
                    <label className="t-meta compare-custom-label" htmlFor="compare-custom-column">
                      自定义列
                    </label>
                    <input
                      id="compare-custom-column"
                      type="text"
                      className="input compare-custom-input"
                      value={customLabel}
                      placeholder="如：统计口径 / 备注"
                      maxLength={24}
                      onChange={(event) => setCustomLabel(event.target.value)}
                    />
                    <button type="submit" className="btn btn-sm">
                      添加自定义列
                    </button>
                  </form>
                )}

                <div
                  className="compare-scroll compare-dim-scroll"
                  role="region"
                  aria-label="证据维度对照表，可左右滚动"
                  tabIndex={0}
                >
                  <table className="compare-table compare-dim-table">
                    <thead>
                      <tr>
                        <th scope="col" className="compare-sticky">
                          {dimensions.rows.some(row => row.period) ? '来源 / 时段' : '资料'}
                        </th>
                        {dimensions.columns.map((col) => (
                          <th scope="col" key={col.id}>
                            <div className="compare-col-head">
                              <span>{col.label}</span>
                              {col.custom && (
                                <>
                                  <span className="tag tag-sunken">自定义</span>
                                  <button
                                    type="button"
                                    className="btn btn-sm compare-col-remove"
                                    aria-label={`删除自定义列 ${col.label}`}
                                    onClick={() => handleRemoveCustomColumn(col)}
                                  >
                                    删除列
                                  </button>
                                </>
                              )}
                            </div>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {dimensions.rows.map((row, r) => (
                        <tr key={row.id}>
                          <th scope="row" className="compare-sticky compare-term">
                            {row.label}
                          </th>
                          {dimensions.columns.map((col, c) => (
                            <td key={col.id}>
                              {renderDimensionCell(
                                dimensions.cells[r]?.[c] ?? {
                                  status: 'missing',
                                  text: null,
                                  rawValue: null,
                                  numeric: null,
                                  unit: null,
                                  citations: [],
                                  sourceDocId: row.docId,
                                  sourceDocTitle: row.docTitle,
                                },
                                row.id,
                                row.docId,
                                row.label,
                                col,
                                r,
                                c,
                              )}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {compare.rows.length > 0 && (
              <section className="compare-keywords" aria-label="关键词对照表">
                <div className="compare-section-head">
                  <h3 className="t-panel">关键词对照</h3>
                  <span className="t-meta">保留既有词频/术语用途：列为资料、行为关键词，未提及表示该资料未找到定义。</span>
                </div>
                <div
                  className="compare-scroll"
                  role="region"
                  aria-label="关键词对照表，可左右滚动"
                  tabIndex={0}
                >
                  <table className="compare-table">
                    <thead>
                      <tr>
                        <th scope="col" className="compare-sticky">
                          关键词
                        </th>
                        {compare.columns.map((col) => (
                          <th scope="col" key={col.docId}>
                            《{col.docTitle}》
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {compare.rows.map((row, rowIndex) => (
                        <tr key={row.term}>
                          <th scope="row" className="compare-sticky compare-term">
                            {row.term}
                          </th>
                          {row.cells.map((cell, i) => {
                            const key = `kw-${rowIndex}-${i}`;
                            if (closedBook && !revealed.has(key)) {
                              return (
                                <td key={i}>
                                  {renderRevealButton(
                                    key,
                                    `${row.term} · ${compare.columns[i]?.docTitle ?? ''}`,
                                  )}
                                </td>
                              );
                            }
                            return (
                              <td key={i}>
                                {cell.text ? (
                                  <div className="compare-cell">
                                    <p>{cell.text}</p>
                                    {cell.citation && <CitationChip citation={cell.citation} />}
                                  </div>
                                ) : (
                                  <span className="compare-missing">未提及</span>
                                )}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
          </>
        )}
        <div className="compare-step-section">
          <details className="compare-step-details" data-compare-step-details="true">
            <summary className="t-small compare-step-summary">按步骤看原文</summary>
            <StepDiagram />
          </details>
        </div>
      </div>
    </div>
  );
}
