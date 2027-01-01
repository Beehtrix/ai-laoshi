// R2 资料修订：本册内容去重、同名改数差异预览、同一来源保留旧版并追加新修订
import type { ArchivedSourceRevision, Chunk, Doc, DocType, ReaderBlock, TextImportFields } from './types.ts';
import {
  SOURCE_REVISION_UPDATE_REASON,
  revisionIdForRevision,
  sourceRevisionOf,
} from './sourceAnchor.ts';
import { createArchiveEntry, isSameArchiveRevision } from './noteProvenance.ts';

export interface ImportCandidate {
  pipeline?: 2;
  title: string;
  docType: DocType;
  readerText: string;
}

export type SourceImportPlan =
  | { kind: 'new' }
  | { kind: 'duplicate'; existing: Doc }
  | { kind: 'conflict'; existing: Doc }
  | { kind: 'ambiguous'; existing: Doc[] };

import {sourceContentHash} from './contentHash.ts';
export {sourceContentHash};

// 只在当前学习本的现有资料范围内判断：内容相同去重；同名不同内容进入差异确认
export function planSourceImport(candidate: ImportCandidate, docs: Doc[], siblings = docs): SourceImportPlan {
  const hash = sourceContentHash(candidate.readerText);
  const duplicate = docs.find((doc) => sourceContentHash(doc.readerText) === hash);
  const title = candidate.title.trim();
  if (siblings !== docs && duplicate) return {kind:"duplicate",existing:duplicate};
  const sameTitle = siblings.filter((doc) => doc.title.trim() === title);
  // 已有旧资料没有结构数据。手动重导同名同类型文件时，即使净正文相同也先预览升级。
  if (candidate.pipeline === 2 && sameTitle.length === 1 && sameTitle[0].pipeline !== 2 &&
      sameTitle[0].type === candidate.docType && sameTitle[0].readerText === candidate.readerText) {
    return { kind: 'conflict', existing: sameTitle[0] };
  }
  if (duplicate) return { kind: 'duplicate', existing: duplicate };
  if (sameTitle.length === 1) return { kind: 'conflict', existing: sameTitle[0] };
  if (sameTitle.length > 1) return { kind: 'ambiguous', existing: sameTitle };
  return { kind: 'new' };
}

export interface DiffSegment {
  kind: 'same' | 'removed' | 'added';
  text: string;
}

export type DiffRow =
  | {
      kind: 'same';
      oldText: string;
      newText: string;
      oldSegments: DiffSegment[];
      newSegments: DiffSegment[];
    }
  | {
      kind: 'changed';
      oldText: string;
      newText: string;
      oldSegments: DiffSegment[];
      newSegments: DiffSegment[];
    }
  | {
      kind: 'removed';
      oldText: string;
      oldSegments: DiffSegment[];
    }
  | {
      kind: 'added';
      newText: string;
      newSegments: DiffSegment[];
    };

export interface TextDiffResult {
  rows: DiffRow[];
  changedRows: number;
  removedRows: number;
  addedRows: number;
}

type LineOp = { kind: 'same' | 'removed' | 'added'; text: string };

function splitDiffLines(text: string): string[] {
  return text.replace(/\r\n?/g, '\n').split('\n');
}

function lineOps(oldLines: string[], newLines: string[]): LineOp[] {
  const m = oldLines.length;
  const n = newLines.length;
  if (m === 0) return newLines.map((text) => ({ kind: 'added', text }));
  if (n === 0) return oldLines.map((text) => ({ kind: 'removed', text }));
  if (m * n > 40000) {
    let pre = 0;
    while (pre < m && pre < n && oldLines[pre] === newLines[pre]) pre += 1;
    let suf = 0;
    while (
      suf < m - pre &&
      suf < n - pre &&
      oldLines[m - 1 - suf] === newLines[n - 1 - suf]
    ) {
      suf += 1;
    }
    const ops: LineOp[] = [];
    for (let i = 0; i < pre; i += 1) ops.push({ kind: 'same', text: oldLines[i] });
    for (let i = pre; i < m - suf; i += 1) ops.push({ kind: 'removed', text: oldLines[i] });
    for (let i = pre; i < n - suf; i += 1) ops.push({ kind: 'added', text: newLines[i] });
    for (let i = m - suf; i < m; i += 1) ops.push({ kind: 'same', text: oldLines[i] });
    return ops;
  }
  const dp: Uint32Array[] = [];
  for (let i = 0; i <= m; i += 1) dp.push(new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] =
        oldLines[i] === newLines[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: LineOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ kind: 'same', text: oldLines[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: 'removed', text: oldLines[i] });
      i += 1;
    } else {
      ops.push({ kind: 'added', text: newLines[j] });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ kind: 'removed', text: oldLines[i] });
    i += 1;
  }
  while (j < n) {
    ops.push({ kind: 'added', text: newLines[j] });
    j += 1;
  }
  return ops;
}

function refineChangedLine(
  oldLine: string,
  newLine: string,
): { oldSegments: DiffSegment[]; newSegments: DiffSegment[] } {
  const minLen = Math.min(oldLine.length, newLine.length);
  let pre = 0;
  while (pre < minLen && oldLine[pre] === newLine[pre]) pre += 1;
  let suf = 0;
  while (
    suf < oldLine.length - pre &&
    suf < newLine.length - pre &&
    oldLine[oldLine.length - 1 - suf] === newLine[newLine.length - 1 - suf]
  ) {
    suf += 1;
  }
  const prefix = oldLine.slice(0, pre);
  const suffix = suf > 0 ? oldLine.slice(oldLine.length - suf) : '';
  const oldMid = oldLine.slice(pre, oldLine.length - suf);
  const newMid = newLine.slice(pre, newLine.length - suf);
  const oldSegments: DiffSegment[] = [];
  const newSegments: DiffSegment[] = [];
  if (prefix) {
    oldSegments.push({ kind: 'same', text: prefix });
    newSegments.push({ kind: 'same', text: prefix });
  }
  if (oldMid) oldSegments.push({ kind: 'removed', text: oldMid });
  if (newMid) newSegments.push({ kind: 'added', text: newMid });
  if (suffix) {
    oldSegments.push({ kind: 'same', text: suffix });
    newSegments.push({ kind: 'same', text: suffix });
  }
  return { oldSegments, newSegments };
}

// 行级差异 + 改动行的公共前后缀细化：预览里直接标出被替换的旧数字与新数字
export function buildTextDiff(oldText: string, newText: string): TextDiffResult {
  const ops = lineOps(splitDiffLines(oldText), splitDiffLines(newText));
  const rows: DiffRow[] = [];
  let changedRows = 0;
  let removedRows = 0;
  let addedRows = 0;
  let index = 0;
  while (index < ops.length) {
    const op = ops[index];
    if (op.kind === 'same') {
      const seg: DiffSegment = { kind: 'same', text: op.text };
      rows.push({
        kind: 'same',
        oldText: op.text,
        newText: op.text,
        oldSegments: [seg],
        newSegments: [{ ...seg }],
      });
      index += 1;
      continue;
    }
    const removed: string[] = [];
    const added: string[] = [];
    while (index < ops.length && ops[index].kind !== 'same') {
      if (ops[index].kind === 'removed') removed.push(ops[index].text);
      else added.push(ops[index].text);
      index += 1;
    }
    const pairs = Math.max(removed.length, added.length);
    for (let i = 0; i < pairs; i += 1) {
      const oldLine = removed[i];
      const newLine = added[i];
      if (oldLine !== undefined && newLine !== undefined) {
        const refined = refineChangedLine(oldLine, newLine);
        rows.push({
          kind: 'changed',
          oldText: oldLine,
          newText: newLine,
          oldSegments: refined.oldSegments,
          newSegments: refined.newSegments,
        });
        changedRows += 1;
      } else if (oldLine !== undefined) {
        rows.push({
          kind: 'removed',
          oldText: oldLine,
          oldSegments: [{ kind: 'removed', text: oldLine }],
        });
        removedRows += 1;
      } else if (newLine !== undefined) {
        rows.push({
          kind: 'added',
          newText: newLine,
          newSegments: [{ kind: 'added', text: newLine }],
        });
        addedRows += 1;
      }
    }
  }
  return { rows, changedRows, removedRows, addedRows };
}

// 旧版归档可能先由笔记/摘录保存过同一修订；修订更新时把该修订条目标记为“资料已更新”
// 并去重保留一条，确保旧答角标能按上一版本回读，且不重复堆积历史。
export function upsertRevisionArchive(
  archive: ArchivedSourceRevision[],
  entry: ArchivedSourceRevision,
  maxEntries = 100,
): ArchivedSourceRevision[] {
  // 仅按学习本+来源+修订标识+修订序号判断同一版本；旧键相等不能覆盖不同修订序号的旧档
  const sameRevision = (item: ArchivedSourceRevision) => isSameArchiveRevision(item, entry);
  const existing = archive.find(sameRevision);
  const merged: ArchivedSourceRevision =
    existing?.notebookName && !entry.notebookName
      ? { ...entry, notebookName: existing.notebookName }
      : entry;
  const rest = archive.filter((item) => !sameRevision(item));
  const next = [...rest, merged];
  return next.length > maxEntries ? next.slice(next.length - maxEntries) : next;
}

/** 新建和修订共用同一个白名单，不把解析返回的 chunks 写进 Doc。 */
export function textImportFields(input: TextImportFields): TextImportFields {
  return {
    ...(input.rawText !== undefined ? { rawText: input.rawText } : {}),
    ...(input.pipeline === 2 ? {
      pipeline: 2,
      meta: input.meta,
      cards: input.cards,
      skippedImages: input.skippedImages,
    } : {}),
  };
}

export interface IncomingSourceContent extends TextImportFields {
  title: string;
  docType: DocType;
  size: number;
  readerText: string;
  blocks: ReaderBlock[];
  chunks: Chunk[];
  // 新正文的实际来源；文件导入路径恒为本地用户资料，确认更新不等于同意公开
  source?: Doc['source'];
}

export interface RevisionUpdateResult {
  doc: Doc;
  chunks: Chunk[];
  archiveEntry: ArchivedSourceRevision;
}

export function remapChunksToDoc(chunks: Chunk[], docId: string): Chunk[] {
  return chunks.map((chunk) => ({
    ...chunk,
    docId,
    id: `${docId}:c${chunk.order}`,
  }));
}

// 同一来源保留旧修订归档，在当前资料上追加新修订；不改写旧对象，也不新建第二条来源。
// 新正文按实际来源（本地导入为用户资料）与授权重新判定，不继承旧公开身份；原来源与旧修订关联保留。
export function buildRevisionUpdate(
  existing: Doc,
  incoming: IncomingSourceContent,
  notebookId: string,
  now: number,
): RevisionUpdateResult {
  const previousRevision = sourceRevisionOf(existing);
  const archiveEntry = createArchiveEntry(
    existing,
    notebookId,
    now,
    SOURCE_REVISION_UPDATE_REASON,
  );
  const nextRevisionNo = previousRevision.revisionNo + 1;
  const nextSource: Doc['source'] = incoming.source ?? 'user';
  const {
    rawText: _previousRawText,
    pipeline: _previousPipeline, meta: _previousMeta, cards: _previousCards, skippedImages: _previousImages,
    publicShare: _previousPublicShare,
    originSource: _previousOriginSource,
    previousRevision: _previousPreviousRevision,
    ...rest
  } = existing;
  void _previousRawText;
  void _previousPublicShare;
  void _previousOriginSource;
  void _previousPreviousRevision;
  const nextDoc: Doc = {
    ...rest,
    title: incoming.title,
    type: incoming.docType,
    size: incoming.size,
    readerText: incoming.readerText,
    blocks: incoming.blocks.map((block) => ({
      ...block,
      ...(block.loc
        ? { loc: { ...block.loc, pageBox: { ...block.loc.pageBox } } }
        : {}),
    })),
    chunkCount: incoming.chunks.length,
    charCount: incoming.readerText.length,
    source: nextSource,
    originSource: existing.originSource ?? existing.source,
    previousRevision: {
      source: existing.source,
      revisionId: previousRevision.revisionId,
      revisionNo: previousRevision.revisionNo,
    },
    revisionId: revisionIdForRevision(existing.id, incoming.readerText, nextRevisionNo),
    revisionNo: nextRevisionNo,
    ...textImportFields(incoming),
  };
  return {
    doc: nextDoc,
    chunks: remapChunksToDoc(incoming.chunks, existing.id),
    archiveEntry,
  };
}
