import { useEffect, useRef, useState } from 'react';
import { useXunye } from '../state/XunyeContext';
import { splitImageFiles } from '../lib/qaImages';
import {
  DRAFT_DRAG_EVENT,
  DRAFT_DROP_EVENT,
  shouldCapturePasteForDraft,
  type DraftDragDetail,
  type DraftDropDetail,
} from '../lib/draftDrop';

export function DraftDrop({
  disabled,
  working,
  numeric = true,
  draftTarget,
  inkOnly = false,
  onFile,
}: {
  disabled: boolean;
  working: boolean;
  numeric?: boolean;
  draftTarget?: string;
  inkOnly?: boolean;
  onFile: (file: File, ink?: boolean) => void | Promise<void>;
}) {
  const { viewport, showToast } = useXunye();
  const picker = useRef<HTMLInputElement>(null);
  const [dropping, setDropping] = useState(false);
  const phone = viewport.width <= 600;
  const busy = disabled || working;

  const pickFirst = (files: File[]) => {
    const { images } = splitImageFiles(files);
    if (!images.length) return false;
    if (images.length > 1) showToast('一次看一张，先看第一张');
    void onFile(images[0]);
    return true;
  };

  useEffect(() => {
    const onDrag = (event: Event) => {
      const detail = (event as CustomEvent<DraftDragDetail>).detail;
      setDropping(Boolean(detail?.active) && !busy);
    };
    const onDrop = (event: Event) => {
      setDropping(false);
      if (busy) return;
      const detail = (event as CustomEvent<DraftDropDetail>).detail;
      if (!detail?.file || (detail.draftTarget ? detail.draftTarget!==draftTarget : inkOnly)) return;
      if (detail.draftTarget) event.preventDefault();
      if (detail.extra) showToast('一次看一张，先看第一张');
      void onFile(detail.file,!!detail.draftTarget);
    };
    const onPaste = (event: ClipboardEvent) => {
      if (busy || document.querySelector('dialog[open]')) return;
      if (!shouldCapturePasteForDraft(document.activeElement)) return;
      const rawFiles: File[] = [];
      const clip = event.clipboardData;
      if (clip?.files?.length) rawFiles.push(...Array.from(clip.files));
      else if (clip?.items?.length) {
        for (const item of Array.from(clip.items)) {
          if (item.kind === 'file') {
            const f = item.getAsFile();
            if (f) rawFiles.push(f);
          }
        }
      }
      const { images } = splitImageFiles(rawFiles);
      if (!images.length) return;
      event.preventDefault();
      if (images.length > 1) showToast('一次看一张，先看第一张');
      void onFile(images[0]);
    };
    window.addEventListener(DRAFT_DROP_EVENT, onDrop);
    if (inkOnly) return () => window.removeEventListener(DRAFT_DROP_EVENT, onDrop);
    window.addEventListener(DRAFT_DRAG_EVENT, onDrag);
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener(DRAFT_DRAG_EVENT, onDrag);
      window.removeEventListener(DRAFT_DROP_EVENT, onDrop);
      window.removeEventListener('paste', onPaste);
    };
  }, [busy, onFile, showToast, inkOnly, draftTarget]);

  if (inkOnly) return null;

  return (
    <div
      className="draft-drop"
      data-draft-drop
      data-disabled={busy ? 'true' : undefined}
      data-dropping={dropping ? 'true' : undefined}
    >
      <input
        hidden
        ref={picker}
        type="file"
        data-draft-file
        accept="image/*"
        multiple
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          if (files.length) pickFirst(files);
        }}
      />
      {phone ? (
        <button
          type="button"
          className="btn draft-drop-phone-btn"
          data-draft-check
          disabled={busy}
          onClick={() => picker.current?.click()}
        >
          {working ? '正在核对…' : '拍草稿，看错在哪步'}
        </button>
      ) : dropping ? (
        <span className="draft-drop-hint" role="status">
          松开就核对草稿
        </span>
      ) : (
        <>
          <span className="draft-drop-text">
            {working
              ? '正在核对草稿…'
              : numeric
                ? '在纸上算好，把照片拖到这里，或按 Ctrl+V'
                : '在纸上写好，把照片拖到这里，或按 Ctrl+V'}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            data-draft-check
            disabled={busy}
            onClick={() => picker.current?.click()}
          >
            {working ? '正在核对…' : '选图片'}
          </button>
        </>
      )}
    </div>
  );
}
