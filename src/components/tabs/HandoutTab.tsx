import { useMemo } from 'react';
import { downloadText } from '../../lib/export';
import {
  HANDOUT_EXPORT_NOTICE,
  HANDOUT_LAYOUTS,
  editHandoutBlock,
  editHandoutPage,
  editHandoutTitle,
  handoutLayoutLabel,
  inspectHandoutOfflineExport,
  prepareHandoutOfflineExport,
  reviseHandoutPage,
  serializeHandoutMarkdown,
  setHandoutLayout,
} from '../../lib/handout';
import { printOfflineHtml } from '../../lib/offlinePrint';
import { formatDateTime, provenanceLabel, provenanceTagClass } from '../../lib/provenance';
import type { HandoutArtifact } from '../../lib/types';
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

export function HandoutTab({ tabId }: { tabId: string }) {
  const {
    ws,
    mutateWs,
    docs,
    chunks,
    handouts,
    activeHandoutId,
    generateHandout,
    showToast,
  } = useXunye();
  const { ref: scrollRef, onScroll } = useTabScroll(tabId);
  const active =
    handouts.find((item) => item.id === activeHandoutId) ?? handouts[0] ?? null;
  const liveCheck = useMemo(
    () => (active ? inspectHandoutOfflineExport(active) : null),
    [active],
  );

  const replaceActive = (updater: (handout: HandoutArtifact) => HandoutArtifact) => {
    if (!active) return;
    mutateWs((prev) => ({
      ...prev,
      handouts: (prev.handouts ?? []).map((item) =>
        item.id === active.id ? updater(item) : item,
      ),
      activeHandoutId: active.id,
    }));
  };

  const handleExportHtml = () => {
    if (!active) return;
    const prepared = prepareHandoutOfflineExport(active);
    if (!prepared.ok) {
      showToast(`导出前自检未通过：${prepared.check.issues[0] ?? '请先修正自检项'}`);
      return;
    }
    downloadText(prepared.filename, prepared.html, 'text/html;charset=utf-8');
    showToast('已导出离线 HTML（自包含样式，可离线打开和打印）');
  };

  const handleExportMarkdown = () => {
    if (!active) return;
    if (!liveCheck?.ok) {
      showToast(`导出前自检未通过：${liveCheck?.issues[0] ?? '请先修正自检项'}`);
      return;
    }
    const name = active.title.replace(/[\\/:*?"<>|\s·]+/g, '_').slice(0, 40) || '逐页讲义';
    downloadText(`${name}.md`, serializeHandoutMarkdown(active), 'text/markdown;charset=utf-8');
    showToast('已导出 Markdown（含证据索引与生成标识）');
  };

  const handlePrint = () => {
    if (!active) return;
    const prepared = prepareHandoutOfflineExport(active);
    if (!prepared.ok) {
      showToast(`打印前自检未通过：${prepared.check.issues[0] ?? '请先修正自检项'}`);
      return;
    }
    printOfflineHtml(prepared.html);
  };

  const handleLayout = (layout: HandoutArtifact['layout']) => {
    if (!active || active.layout === layout) return;
    replaceActive((handout) => setHandoutLayout(handout, layout, Date.now()));
    showToast(`已切换为${handoutLayoutLabel(layout)}`);
  };

  const handleRedo = (pageIndex: number) => {
    if (!active) return;
    const result = reviseHandoutPage(
      active,
      pageIndex,
      docs,
      chunks,
      active.checkedDocIds,
      Date.now(),
    );
    if (!result.ok || !result.handout) {
      showToast(result.message ?? '单页重做失败');
      return;
    }
    const next = result.handout;
    mutateWs((prev) => ({
      ...prev,
      handouts: (prev.handouts ?? []).map((item) => (item.id === active.id ? next : item)),
      activeHandoutId: active.id,
    }));
    showToast(`已单页重做第 ${pageIndex + 1} 页，仅该页按原文重新编排`);
  };

  return (
    <div className="tab-scroll" ref={scrollRef} onScroll={onScroll}>
      <div
        className="tab-page handout-page"
        data-handout-page-root="true"
        data-handout-provenance={active?.provenance ?? 'none'}
      >
        <HandoutJobPanel kind="handout" />
        {!active ? (
          <div className="emptystate">
            <p>还没有逐页讲义。用左侧已勾选资料新建一份，正文只取原文并附证据索引。</p>
            <button
              type="button"
              className="btn btn-primary"
              data-handout-create="true"
              onClick={generateHandout}
            >
              新建逐页讲义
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
                {handouts.length > 1 && (
                  <select
                    className="input report-select"
                    aria-label="选择逐页讲义"
                    value={active.id}
                    onChange={(event) =>
                      mutateWs((prev) => ({ ...prev, activeHandoutId: event.target.value }))
                    }
                  >
                    {handouts.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.title}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  className="btn btn-sm"
                  data-handout-export-html="true"
                  onClick={handleExportHtml}
                >
                  导出离线 HTML
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-handout-export-md="true"
                  onClick={handleExportMarkdown}
                >
                  导出 Markdown
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-handout-print="true"
                  onClick={handlePrint}
                >
                  打印讲义
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-handout-create="true"
                  onClick={generateHandout}
                >
                  新建逐页讲义
                </button>
              </div>
            </div>
            <p className="t-meta honest-line">
              逐页讲义为本地规则编排（非 AI）；每页可编辑、可单页重做，导出前自动回读检查中文、来源、单位、生成标识与裁切。
            </p>

            <section className="handout-checks" aria-label="导出前回读自检" data-handout-self-check="true">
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
                      data-handout-check={item.key}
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

            <div className="handout-editor-bar">
              <label className="handout-title-edit">
                <span className="t-meta">讲义标题（可编辑）</span>
                <input
                  type="text"
                  className="input handout-edit-input"
                  data-handout-edit="title"
                  value={active.title}
                  onChange={(event) =>
                    replaceActive((handout) =>
                      editHandoutTitle(handout, event.target.value, Date.now()),
                    )
                  }
                />
              </label>
              <div className="handout-layout-group" role="group" aria-label="纸本版式">
                <span className="t-meta">纸本版式</span>
                <div className="handout-layout-buttons">
                  {HANDOUT_LAYOUTS.map((layout) => (
                    <button
                      key={layout.id}
                      type="button"
                      className={`btn btn-sm handout-layout-btn${active.layout === layout.id ? ' is-active' : ''}`}
                      aria-pressed={active.layout === layout.id}
                      data-handout-layout={layout.id}
                      data-tip={layout.detail}
                      onClick={() => handleLayout(layout.id)}
                    >
                      {layout.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <p className="t-meta">
              当前版式：{handoutLayoutLabel(active.layout)} · 共{' '}
              <span className="mono">{active.pages.length}</span> 页 · 证据索引{' '}
              <span className="mono">{active.evidence.length}</span> 条 · 已在左侧勾选资料{' '}
              <span className="mono">{active.checkedDocIds.length}</span> 份
            </p>

            <div className="handout-pages">
              {active.pages.map((page, pageIndex) => {
                const pageEntries = active.evidence.filter((entry) =>
                  page.blocks.some((block) => block.citation?.index === entry.index),
                );
                return (
                  <article
                    key={page.id}
                    className={`handout-sheet layout-${active.layout}`}
                    data-handout-page={page.pageNo}
                    data-handout-page-id={page.id}
                  >
                    <div className="handout-sheet-head">
                      <span className="t-meta mono">
                        {page.kicker} · 第 {page.pageNo} 页
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        data-handout-redo-page={page.pageNo}
                        data-tip="只重做本页，保留其他页的手改"
                        onClick={() => handleRedo(pageIndex)}
                      >
                        单页重做
                      </button>
                    </div>
                    <label className="handout-field">
                      <span className="t-meta">页标题</span>
                      <input
                        type="text"
                        className="input handout-edit-input handout-page-title"
                        aria-label={`第 ${page.pageNo} 页标题`}
                        data-handout-edit="page-title"
                        value={page.title}
                        onChange={(event) =>
                          replaceActive((handout) =>
                            editHandoutPage(
                              handout,
                              page.id,
                              { title: event.target.value },
                              Date.now(),
                            ),
                          )
                        }
                      />
                    </label>
                    <label className="handout-field">
                      <span className="t-meta">导语</span>
                      <textarea
                        className="input handout-edit-area"
                        rows={2}
                        aria-label={`第 ${page.pageNo} 页导语`}
                        data-handout-edit="page-lead"
                        value={page.lead}
                        onChange={(event) =>
                          replaceActive((handout) =>
                            editHandoutPage(
                              handout,
                              page.id,
                              { lead: event.target.value },
                              Date.now(),
                            ),
                          )
                        }
                      />
                    </label>
                    <div className="handout-page-grid">
                      <div className="handout-main-col">
                        {page.blocks.map((block) => (
                          <div
                            key={block.id}
                            className="handout-block"
                            data-handout-block={block.id}
                          >
                            <label className="handout-field">
                              <span className="t-meta">
                                要点小标题
                                {block.edited && <span className="tag tag-mark">已手改</span>}
                              </span>
                              <input
                                type="text"
                                className="input handout-edit-input"
                                aria-label={`${block.id} 小标题`}
                                data-handout-edit="block-heading"
                                value={block.heading}
                                onChange={(event) =>
                                  replaceActive((handout) =>
                                    editHandoutBlock(
                                      handout,
                                      page.id,
                                      block.id,
                                      { heading: event.target.value },
                                      Date.now(),
                                    ),
                                  )
                                }
                              />
                            </label>
                            <label className="handout-field">
                              <span className="t-meta">要点正文</span>
                              <textarea
                                className="input handout-edit-area"
                                rows={3}
                                aria-label={`${block.id} 正文`}
                                data-handout-edit="block-body"
                                value={block.body}
                                onChange={(event) =>
                                  replaceActive((handout) =>
                                    editHandoutBlock(
                                      handout,
                                      page.id,
                                      block.id,
                                      { body: event.target.value },
                                      Date.now(),
                                    ),
                                  )
                                }
                              />
                            </label>
                            {block.citation && (
                              <div className="handout-cite-row">
                                <CitationChip
                                  citation={block.citation}
                                  validIndices={active.evidence.map((entry) => entry.index)}
                                />
                                <span className="t-meta">
                                  {block.citation.docTitle} · v{block.citation.revisionNo}
                                </span>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                      <aside
                        className="handout-evidence-rail"
                        data-handout-page-evidence={page.pageNo}
                      >
                        <h4 className="handout-rail-title">本页证据索引</h4>
                        {pageEntries.length > 0 ? (
                          <ol>
                            {pageEntries.map((entry) => (
                              <li key={entry.index} value={entry.index}>
                                <span className="mono">[{entry.index}]</span> 《{entry.docTitle}》 v
                                {entry.revisionNo} · {entry.locator || entry.heading}
                              </li>
                            ))}
                          </ol>
                        ) : (
                          <p className="t-meta">本页暂无角标。</p>
                        )}
                      </aside>
                    </div>
                  </article>
                );
              })}
            </div>

            <section className="handout-index" aria-label="证据索引" data-handout-evidence-index="true">
              <div className="handout-section-head">
                <h3 className="t-panel">证据索引</h3>
                <span className="t-meta">与正文角标 [n] 一一对应，保留来源版本与原文摘录</span>
              </div>
              <ol className="handout-index-list">
                {active.evidence.map((entry) => (
                  <li key={entry.index} value={entry.index} className="handout-index-row">
                    <span className="mono handout-index-no">[{entry.index}]</span>
                    <div className="handout-index-body">
                      <p className="t-small">
                        <strong>《{entry.docTitle}》</strong> · v{entry.revisionNo} ·{' '}
                        <span className="mono">{entry.revisionId}</span> ·{' '}
                        {entry.locator || entry.heading}
                      </p>
                      <p className="t-meta">原文摘录：{entry.quote}</p>
                    </div>
                  </li>
                ))}
              </ol>
            </section>
            {ws.checkedDocIds.length === 0 && (
              <p className="t-meta">左侧当前未勾选任何资料；已生成讲义保留原证据快照，不会自动改写。</p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
