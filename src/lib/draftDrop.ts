export const DRAFT_DROP_EVENT = 'xunye:draft-drop';
export const DRAFT_DRAG_EVENT = 'xunye:draft-drag';

export interface DraftDropDetail {
  file: File;
  extra: boolean;
  /** 随题手写只交给同一屏，普通拖放走原入口。 */
  draftTarget?: string;
}

export interface DraftDragDetail {
  active: boolean;
}

export function isLinkLikeDrag(types: readonly string[]): boolean {
  return types.includes('text/uri-list') || types.includes('text/html') || types.includes('URL');
}

export function shouldCapturePasteForDraft(active: {
  tagName?: string;
  closest?: (selector: string) => unknown;
  matches?: (selector: string) => boolean;
} | null | undefined): boolean {
  if (!active) return true;
  if (active.matches?.('[data-drill-input]')) return true;
  if (
    active.closest?.(
      '.qa-textarea, .qa-inputbar, .note-body, .note-title, .cm-editor, [data-coach-ask], [data-coach-ask-panel], [contenteditable="true"]',
    )
  ) {
    return false;
  }
  const tag = active.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return false;
  return true;
}

export function routeFileDrop<F>(input: {
  images: F[];
  docs: F[];
  hasDraftDrop: boolean;
  inAskArea: boolean;
  types: readonly string[];
}): {
  draftImage: F | null;
  multiImageNotice: boolean;
  askImages: F[];
  docs: F[];
  linkBlocked: boolean;
} {
  const { images, docs, hasDraftDrop, inAskArea, types } = input;
  if (images.length > 0 && hasDraftDrop && !inAskArea) {
    return {
      draftImage: images[0],
      multiImageNotice: images.length > 1,
      askImages: [],
      docs,
      linkBlocked: false,
    };
  }
  if (images.length > 0) {
    return {
      draftImage: null,
      multiImageNotice: false,
      askImages: images,
      docs,
      linkBlocked: false,
    };
  }
  if (docs.length === 0 && hasDraftDrop && !inAskArea && isLinkLikeDrag(types)) {
    return {
      draftImage: null,
      multiImageNotice: false,
      askImages: [],
      docs: [],
      linkBlocked: true,
    };
  }
  return {
    draftImage: null,
    multiImageNotice: false,
    askImages: [],
    docs,
    linkBlocked: false,
  };
}
