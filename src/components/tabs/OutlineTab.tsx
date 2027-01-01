import { downloadText, serializeOutline } from '../../lib/export';
import { formatDateTime, displayProvenance, provenanceTagClass } from '../../lib/provenance';
import { useXunye } from '../../state/XunyeContext';
import { CitationChip } from '../CitationChip';
import { MathText } from '../MathText';
import { useTabScroll } from './useTabScroll';
import { useTabSelection } from './useTabSelection';

export function OutlineTab({ tabId }: { tabId: string }) {
  const {
    ws,
    docs,
    server,
    generatingOutline,
    generateOutlineLocal,
    generateOutlineAI,
    stopOutlineAI,
    createOutlineSectionCards,
    pickFiles,
    openCitation,
  } = useXunye();
  const { ref: scrollRef, onScroll } = useTabScroll(tabId);
  const outline = ws.outline;
  const checkedCount = ws.checkedDocIds.filter((id) => docs.some((d) => d.id === id)).length;
  const { onMouseUp } = useTabSelection(tabId);

  const handleExport = () => {
    if (!outline) return;
    const name = outline.title.replace(/[\\/:*?"<>|\s·]+/g, '_').slice(0, 40) || '复习提纲';
    downloadText(`${name}.md`, serializeOutline(outline));
  };

  return (
    <div className="tab-scroll" ref={scrollRef} onScroll={onScroll} onMouseUp={onMouseUp}>
      <div className="tab-page tab-page--reading outline-page">
        {!outline ? (
          <div className="emptystate">
            <p>
              {checkedCount > 0
                ? '还没有复习提纲。可以由本地规则从已勾选资料里抽取定义句，也可以连接生成服务后让 AI 重写。'
                : '左侧还没有勾选资料。先勾选至少一份讲义或笔记，再来编排复习提纲。'}
            </p>
            {checkedCount > 0 ? (
              <button type="button" className="btn btn-primary" onClick={generateOutlineLocal}>
                用已勾选资料生成提纲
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
                <span className={provenanceTagClass(outline.provenance)}>
                  {displayProvenance(outline.provenance, {
                    createdAt: outline.createdAt,
                    model: outline.model,
                  })}
                </span>
                <span className="t-meta mono">{formatDateTime(outline.createdAt)}</span>
              </div>
              <div className="doc-toolbar-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={generateOutlineLocal}
                  disabled={generatingOutline}
                >
                  重新编排（本地）
                </button>
                {server.connected ? (
                  generatingOutline ? (
                    <button type="button" className="btn btn-sm" onClick={stopOutlineAI}>
                      停止生成
                    </button>
                  ) : (
                    <button type="button" className="btn btn-sm" onClick={() => void generateOutlineAI()}>
                      AI 重写
                    </button>
                  )
                ) : null}
                <button type="button" className="btn btn-sm" onClick={handleExport}>
                  导出 Markdown
                </button>
              </div>
            </div>

            {!server.connected && (
              <p className="t-meta honest-line">
                AI 暂时没连上。这份提纲由本机摘取原句整理。
              </p>
            )}
            {generatingOutline && (
              <p className="t-meta honest-line" aria-live="polite">
                AI 正在整理提纲，完成后会标明“AI 生成”。
              </p>
            )}
            <p className="t-meta honest-line">提纲可导出 Markdown，暂不支持 PDF、DOCX、PPTX。</p>

            <h2 className="t-title outline-title">{outline.title}</h2>

            {outline.provenance === 'live_ai' && outline.rawText ? (
              <div className="outline-raw t-body">
                <div className="outline-math-body"><MathText text={outline.rawText.replace(/^#{1,6}[ \t]*/gm, '').replace(/已中止 · 未完成核验$/, '已停止，内容还没核对完')} /></div>
              </div>
            ) : (
              <div className="outline-sections">
                {outline.sections.map((sec, i) => (
                  <section
                    className="outline-sec"
                    key={`${sec.docId}-${i}`}
                    data-outline-category={sec.category ?? 'legacy'}
                  >
                    <div className="outline-sec-head">
                      <h3 className="t-section"><MathText text={sec.heading} /></h3>
                      {sec.category ? (
                        <span className="t-meta">来源见各条角标</span>
                      ) : (
                        <span className="t-meta">《{sec.docTitle}》</span>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm outline-make-cards"
                        data-outline-make-cards={i}
                        onClick={() => createOutlineSectionCards(i)}
                      >
                        制卡
                      </button>
                    </div>
                    <ul className="outline-points">
                      {sec.points.map((p, j) => (
                        <li className="outline-point" key={j}>
                          <p className="t-body"><MathText text={p.text} /></p>
                          {p.citation && (
                            <span className="outline-cite">
                              <CitationChip citation={p.citation} />
                              <button
                                type="button"
                                className="btn-link"
                                onClick={() => {
                                  if (p.citation) openCitation(p.citation);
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
            )}
          </>
        )}
      </div>
    </div>
  );
}
