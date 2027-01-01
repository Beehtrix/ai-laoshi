// R2 资料修订：同名改数导入前的差异确认，取消不改记录，确认后同一来源保留旧版追加新版
import { useEffect, useMemo } from 'react';
import { buildTextDiff, type DiffSegment } from '../lib/sourceImport';
import { useXunye } from '../state/XunyeContext';

const MAX_FULL_ROWS = 120;

function SegmentText({ segments }: { segments: DiffSegment[] }) {
  return (
    <>
      {segments.map((seg, index) => {
        if (seg.kind === 'same') return <span key={index}>{seg.text}</span>;
        return (
          <span
            key={index}
            className={seg.kind === 'removed' ? 'diff-seg diff-seg-removed' : 'diff-seg diff-seg-added'}
            data-diff-seg={seg.kind}
          >
            {seg.text}
          </span>
        );
      })}
    </>
  );
}

export function ImportRevisionDialog() {
  const { importConflict, confirmImportConflict, cancelImportConflict } = useXunye();

  useEffect(() => {
    if (!importConflict) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelImportConflict();
        return;
      }
      // 确认层打开时屏蔽全局组合快捷键与“/”聚焦，保留 Tab/Enter 供对话框自身使用
      if (event.ctrlKey || event.metaKey || event.altKey || event.key === '/') {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [importConflict, cancelImportConflict]);

  const diff = useMemo(
    () =>
      importConflict
        ? buildTextDiff(importConflict.existingText, importConflict.incomingText)
        : null,
    [importConflict],
  );

  if (!importConflict || !diff) return null;
  const nextRevisionNo = importConflict.existingRevisionNo + 1;
  const rowsWithIndex = diff.rows.map((row, index) => ({ row, index }));
  let visibleRows = rowsWithIndex;
  let trimmed = false;
  if (diff.rows.length > MAX_FULL_ROWS) {
    const keep = new Set<number>();
    rowsWithIndex.forEach(({ row, index }) => {
      if (row.kind !== 'same') {
        for (let offset = -1; offset <= 1; offset += 1) {
          const target = index + offset;
          if (target >= 0 && target < diff.rows.length) keep.add(target);
        }
      }
    });
    visibleRows = rowsWithIndex.filter(({ index }) => keep.has(index));
    trimmed = true;
  }

  return (
    <div
      className="nb-confirm-layer qa-consent-layer import-revision-layer"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) cancelImportConflict();
      }}
    >
      <div
        className="qa-consent import-revision popover"
        role="dialog"
        aria-modal="true"
        aria-label="确认更新同名资料"
        data-import-conflict={importConflict.existingDocId}
        data-import-conflict-revision={importConflict.existingRevisionNo}
      >
        <h2 className="t-section">
          {importConflict.existingText === importConflict.incomingText
            ? '正文一致，是否升级解析并更新为'
            : '同名资料内容有变化，是否更新为'} v{nextRevisionNo}？
        </h2>
        <p className="t-body">
          《{importConflict.title}》在这个学习本里已有同名资料（v{importConflict.existingRevisionNo}
          ）。确认后同一来源保留 v{importConflict.existingRevisionNo} 历史并追加 v
          {nextRevisionNo}，后续新问只查最新版；取消则不改动任何记录。
        </p>
        <div className="t-meta" data-import-conflict-file="true">
          导入文件：{importConflict.fileName} · 现有 v{importConflict.existingRevisionNo} → 新版本 v
          {nextRevisionNo}
        </div>
        <div className="import-diff" data-import-diff="true" aria-label="新旧正文差异">
          {visibleRows.map(({ row, index }) => {
            if (row.kind === 'same') {
              return (
                <div className="import-diff-row is-same" data-diff-kind="same" key={index}>
                  <span className="import-diff-sign" aria-hidden="true">
                    {' '}
                  </span>
                  <span className="import-diff-line">{row.oldText || ' '}</span>
                </div>
              );
            }
            return (
              <div className="import-diff-pair" key={index}>
                {row.kind !== 'added' && (
                  <div
                    className="import-diff-row is-old"
                    data-diff-kind={row.kind}
                    data-diff-side="old"
                  >
                    <span className="import-diff-sign import-diff-sign-old" aria-hidden="true">
                      −
                    </span>
                    <span className="import-diff-line">
                      <SegmentText segments={row.oldSegments} />
                    </span>
                  </div>
                )}
                {row.kind !== 'removed' && (
                  <div
                    className="import-diff-row is-new"
                    data-diff-kind={row.kind}
                    data-diff-side="new"
                  >
                    <span className="import-diff-sign import-diff-sign-new" aria-hidden="true">
                      +
                    </span>
                    <span className="import-diff-line">
                      <SegmentText segments={row.newSegments} />
                    </span>
                  </div>
                )}
              </div>
            );
          })}
          {trimmed && (
            <div className="import-diff-trim t-meta">
              正文较长，仅显示改动行及相邻一行；确认后仍按完整新正文更新。
            </div>
          )}
        </div>
        <div className="t-meta" data-import-diff-summary="true">
          改动 <span className="mono">{diff.changedRows}</span> 行 · 删除{' '}
          <span className="mono">{diff.removedRows}</span> 行 · 新增{' '}
          <span className="mono">{diff.addedRows}</span> 行
        </div>
        <div className="qa-consent-actions">
          {importConflict.skipOthers && <button className="btn" onClick={()=>{importConflict.skipOthers?.();cancelImportConflict()}}>其余都跳过</button>}
          <button
            type="button"
            className="btn import-conflict-cancel"
            autoFocus
            onClick={cancelImportConflict}
          >
            取消，不改动记录
          </button>
          <button
            type="button"
            className="btn btn-primary import-conflict-confirm"
            onClick={confirmImportConflict}
          >
            确认更新为 v{nextRevisionNo}
          </button>
        </div>
      </div>
    </div>
  );
}
