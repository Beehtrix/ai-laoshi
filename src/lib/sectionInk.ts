import { sourceContentHash } from './contentHash.ts';
import { changeNoteInk } from './notebookBackup.ts';
import type { InkDocV1 } from './inkCodec.ts';
import type { WorkspaceState } from './types.ts';

// 笔记和 ink:* 已在 IndexedDB 中按本隔离。用稳定的节号定位，不依赖可修改的标题、题面或顺序。
export const sectionInkId = (nodeId: string) => 'note-drill-' + sourceContentHash(nodeId);
export const isSectionInk = (id: string) => /^note-drill-[a-f0-9]{16}$/.test(id);

export function writeSectionInk(ws: WorkspaceState, nodeId: string, value: InkDocV1) {
  const node = ws.guide?.nodes.find(n=>n.id===nodeId);
  if (!node || ws.guide?.paused || ws.guide?.at!==nodeId) return;
  const id = sectionInkId(nodeId);
  let base = ws;
  if (!ws.notes.some(n=>n.id===id)) {
    if (!value.strokes.length && value.h===960) return;
    const now = Date.now();
    const note = {id,title:'演算 · '+node.title,body:'',createdAt:now,updatedAt:now};
    base = {...ws,notes:[...ws.notes,note]};
  }
  return {base,next:changeNoteInk(base,id,value)};
}
