import { useMemo } from 'react';
import { downloadText } from '../../lib/export';
import {
  CONTROLLED_EXERCISE_NOTICE,
  CONTROLLED_EXERCISE_TEMPLATES,
  controlledExerciseTemplateLabel,
  inspectControlledExerciseExport,
  prepareControlledExerciseExport,
  renderControlledExerciseHtml,
  serializeControlledExerciseMarkdown,
} from '../../lib/controlledExercise';
import { formatDateTime, provenanceLabel, provenanceTagClass } from '../../lib/provenance';
import { useXunye } from '../../state/XunyeContext';
import { useTabScroll } from './useTabScroll';

const CHECK_ITEMS: {
  key: 'chinese' | 'sources' | 'isolation' | 'noArbitraryCode' | 'provenance';
  label: string;
}[] = [
  { key: 'chinese', label: '中文' },
  { key: 'sources', label: '来源' },
  { key: 'isolation', label: '隔离运算' },
  { key: 'noArbitraryCode', label: '无任意代码' },
  { key: 'provenance', label: '生成标识' },
];

export function ControlledExerciseTab({ tabId }: { tabId: string }) {
  const {
    controlledExercises,
    activeExerciseId,
    createControlledExercise,
    mutateWs,
    showToast,
  } = useXunye();
  const { ref: scrollRef, onScroll } = useTabScroll(tabId);
  const active =
    controlledExercises.find((item) => item.id === activeExerciseId) ??
    controlledExercises[0] ??
    null;
  const liveCheck = useMemo(
    () => (active ? inspectControlledExerciseExport(active) : null),
    [active],
  );
  const previewHtml = useMemo(
    () => (active ? renderControlledExerciseHtml(active) : ''),
    [active],
  );

  const handleExportHtml = () => {
    if (!active) return;
    const prepared = prepareControlledExerciseExport(active);
    if (!prepared.ok) {
      showToast(`导出前回读未通过：${prepared.check.issues[0] ?? '请先检查练习内容'}`);
      return;
    }
    downloadText(prepared.filename, prepared.html, 'text/html;charset=utf-8');
    showToast('已导出独立交互练习 HTML（受控模板 · 隔离运算 · 可离线打开）');
  };

  const handleExportMarkdown = () => {
    if (!active) return;
    if (!liveCheck?.ok) {
      showToast(`导出前自检未通过：${liveCheck?.issues[0] ?? '请先检查练习内容'}`);
      return;
    }
    const name = active.title.replace(/[\\/:*?"<>|\s·]+/g, '_').slice(0, 40) || '受控交互练习';
    downloadText(
      `${name}_练习说明.md`,
      serializeControlledExerciseMarkdown(active),
      'text/markdown;charset=utf-8',
    );
    showToast('已导出练习说明 Markdown（含来源与生成标识）');
  };

  return (
    <div className="tab-scroll" ref={scrollRef} onScroll={onScroll}>
      <div className="tab-page exercise-page" data-exercise-page-root="true">
        {!active ? (
          <div className="emptystate">
            <p>还没有受控交互练习。用已勾选资料生成独立模板练习，只用白名单运算，不执行任意代码。</p>
            <button
              type="button"
              className="btn btn-primary"
              data-exercise-create="true"
              onClick={createControlledExercise}
            >
              新建受控交互练习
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
                {controlledExercises.length > 1 && (
                  <select
                    className="input report-select"
                    aria-label="选择受控交互练习"
                    value={active.id}
                    onChange={(event) =>
                      mutateWs((prev) => ({ ...prev, activeExerciseId: event.target.value }))
                    }
                  >
                    {controlledExercises.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.title}
                      </option>
                    ))}
                  </select>
                )}
                <button type="button" className="btn btn-sm" onClick={createControlledExercise}>
                  重建受控练习
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  data-exercise-export-html="true"
                  onClick={handleExportHtml}
                >
                  导出独立交互练习 HTML
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-exercise-export-md="true"
                  onClick={handleExportMarkdown}
                >
                  导出练习说明 Markdown
                </button>
              </div>
            </div>

            <header className="exercise-head">
              <h2 className="video-title">{active.title}</h2>
              <p className="t-small">{CONTROLLED_EXERCISE_NOTICE}</p>
              <p className="t-meta">
                来源标识：{provenanceLabel(active.provenance, { createdAt: active.createdAt })} · 生成标识：艾老师 ·
                本地规则编排 · 受控模板 · 隔离运算 · 未调用在线模型
              </p>
              <p className="t-meta">受控模板：只接受预置模板与白名单算术，不执行任意代码；独立交互练习逐题可查证据来源。</p>
            </header>

            <div className="exercise-check-tags" aria-label="受控练习导出前自检">
              {CHECK_ITEMS.map((item) => {
                const passed = Boolean(liveCheck?.checks[item.key]);
                return (
                  <span
                    key={item.key}
                    className={`tag ${passed ? 'tag-ok' : 'tag-weak'}`}
                    data-exercise-check={item.key}
                    data-check-ok={passed ? 'true' : 'false'}
                  >
                    {item.label}：{passed ? '通过' : '待修正'}
                  </span>
                );
              })}
            </div>

            <section className="exercise-block">
              <h3 className="video-block-title">模板说明</h3>
              <ul className="exercise-template-list">
                {CONTROLLED_EXERCISE_TEMPLATES.map((template) => (
                  <li key={template.id} data-exercise-template={template.id}>
                    <strong>{template.label}</strong>
                    <span className="t-small">：{template.detail}</span>
                  </li>
                ))}
              </ul>
            </section>

            {(active.omissions ?? []).length > 0 && (
              <section className="exercise-block" data-exercise-omissions="true">
                <h3 className="video-block-title">已跳过与资料缺口</h3>
                <ul className="exercise-template-list">
                  {(active.omissions ?? []).map((omission) => (
                    <li key={`${omission.template}-${omission.reason}`} data-exercise-omission={omission.template}>
                      <strong>{controlledExerciseTemplateLabel(omission.template)}</strong>
                      <span className="t-small">：{omission.reason}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            <section className="exercise-block">
              <h3 className="video-block-title">题目与证据来源（{active.items.length} 题）</h3>
              <ol className="exercise-item-list">
                {active.items.map((item) => (
                  <li key={item.id} className="exercise-item-row" data-exercise-item={item.id} data-exercise-template-id={item.template}>
                    <div className="exercise-item-head">
                      <span className="tag tag-accent">{controlledExerciseTemplateLabel(item.template)}</span>
                      <span className="t-meta">
                        证据角标 [<span className="mono">{item.sourceRef.evidenceIndex}</span>]
                      </span>
                    </div>
                    <p className="exercise-item-prompt">{item.prompt}</p>
                    <p className="exercise-item-source">
                      来源：<span className="mono">[{item.sourceRef.evidenceIndex}]</span>《
                      {item.sourceRef.docTitle}》 v{item.sourceRef.revisionNo} · revisionId{' '}
                      <span className="mono">{item.sourceRef.revisionId}</span> · {item.sourceRef.locator}
                    </p>
                    <p className="t-meta">原句：{item.sourceRef.quote}</p>
                    <p className="t-meta">解析：{item.explain}</p>
                  </li>
                ))}
              </ol>
            </section>

            <section className="exercise-block">
              <h3 className="video-block-title">独立交互练习预览（沙箱隔离）</h3>
              <p className="t-meta">
                预览在沙箱 iframe 中隔离运行，只允许脚本，不放开同源权限；只使用受控模板与白名单算术，隔离运算、不执行任意代码。
              </p>
              <iframe
                className="exercise-frame"
                aria-label="受控交互练习预览（沙箱隔离）" data-tip="受控交互练习预览（沙箱隔离）"
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                srcDoc={previewHtml}
                data-exercise-preview-frame="true"
              />
            </section>

            <section className="exercise-block" data-exercise-evidence-index="true">
              <h3 className="video-block-title">证据索引</h3>
              <ol className="exercise-evidence-list">
                {active.evidence.map((entry) => (
                  <li key={entry.index}>
                    <span className="mono">[{entry.index}]</span> 《{entry.docTitle}》 v{entry.revisionNo} ·
                    revisionId <span className="mono">{entry.revisionId}</span> · {entry.locator || entry.heading}
                    {entry.quote ? ` · ${entry.quote}` : ''}
                  </li>
                ))}
              </ol>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
