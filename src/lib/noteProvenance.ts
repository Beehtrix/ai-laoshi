import { accountKey } from './account.ts';
// R4-3 笔记保留出处：稳定摘录顺序、来源版本保留与回跳、分层笔记条目、
// 笔记转本内来源与循环引用校验、旧版保留、以及中断保存恢复的纯逻辑。
// 不联网、不执行生成脚本；所有数据均在本地确定性处理。
import { uid } from './provenance.ts';
import {
  createSourceAnchor,
  normalizeKnownRevisionNo,
  revisionMatchesKnown,
  sourceRevisionOf,
} from './sourceAnchor.ts';
import { formatExcerptBlock, resolveExcerptParagraphNo } from './excerptNote.ts';
import {
  computeFreqMetrics,
  resolveQuestionFreqDeduce,
  type QaFreqDeduceState,
} from './freqDeduce.ts';
import { parseThresholdChange } from './thresholdChange.ts';
import type {
  ArchivedSourceRevision,
  Chunk,
  Citation,
  ClaimEvidenceRef,
  Doc,
  Excerpt,
  FreqDeduceSnapshot,
  Note,
  NoteEntry,
  NoteEntryKind,
  NoteGenerationMeta,
  NoteHypothesisMeta,
  NoteSourceRef,
  NoteVersionSnapshot,
  ProvenanceKind,
  SourceAnchorRef,
  SourceLineageRecord,
  TurnVerification,
  WorkspaceState,
} from './types.ts';

// —— 1. 摘录稳定顺序：显式 seq 置顶，刷新/同毫秒不漂移 ——

function hasExcerptSeq(item: Excerpt): item is Excerpt & { seq: number } {
  return typeof item.seq === 'number' && Number.isFinite(item.seq);
}

export function nextExcerptSeq(excerpts: Excerpt[]): number {
  let max = 0;
  for (const item of excerpts) {
    if (hasExcerptSeq(item) && item.seq > max) max = item.seq;
  }
  return max + 1;
}

export function sortExcerptsStable(excerpts: Excerpt[]): Excerpt[] {
  return [...excerpts].sort((a, b) => {
    const sa = hasExcerptSeq(a) ? a.seq : null;
    const sb = hasExcerptSeq(b) ? b.seq : null;
    if (sa !== null && sb !== null && sa !== sb) return sb - sa;
    if (sa !== null && sb === null) return -1;
    if (sa === null && sb !== null) return 1;
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
    if (a.id !== b.id) return a.id < b.id ? 1 : -1;
    return 0;
  });
}

// 旧数据无 seq 时保持数组原有先后（旧数组已是新项在前），补上稳定 seq 后再排序
export function normalizeExcerptOrder(excerpts: Excerpt[]): Excerpt[] {
  const list = Array.isArray(excerpts) ? excerpts.filter((item) => Boolean(item)) : [];
  if (list.length === 0) return [];
  const existing = list.filter(hasExcerptSeq);
  const hasExisting = existing.length > 0;
  const minExisting = hasExisting ? Math.min(...existing.map((item) => item.seq)) : 0;
  let missingIndex = 0;
  const normalized = list.map((item, index) => {
    if (hasExcerptSeq(item)) return item;
    const seq = hasExisting ? minExisting - 1 - missingIndex++ : list.length - index;
    return { ...item, seq };
  });
  return sortExcerptsStable(normalized);
}

export function labelExcerptVersion(excerpt: Excerpt): string {
  const revNo =
    typeof excerpt.revisionNo === 'number' && excerpt.revisionNo > 0
      ? excerpt.revisionNo
      : typeof excerpt.sourceRef?.revisionNo === 'number' && excerpt.sourceRef.revisionNo > 0
        ? excerpt.sourceRef.revisionNo
        : 1;
  return `v${revNo}`;
}

// —— 2. 来源版本引用与旧版归档 ——

// 旧档兼容：v1 条目保持旧三段式键；v2+ 追加版本后缀，避免旧格式同 revisionId 的 v1/v3 键碰撞
export function archiveKey(
  notebookId: string,
  sourceId: string,
  revisionId: string,
  revisionNo?: number,
): string {
  const base = `${notebookId}::${sourceId}::${revisionId}`;
  const knownNo = normalizeKnownRevisionNo(revisionNo);
  return knownNo !== undefined && knownNo > 1 ? `${base}::v${knownNo}` : base;
}

// 归档同一版本只认学习本+来源+修订标识+修订序号，旧键相等不得单独判为同版本
export function isSameArchiveRevision(
  left: Pick<ArchivedSourceRevision, 'notebookId' | 'sourceId' | 'revisionId' | 'revisionNo'>,
  right: Pick<ArchivedSourceRevision, 'notebookId' | 'sourceId' | 'revisionId' | 'revisionNo'>,
): boolean {
  return (
    left.notebookId === right.notebookId &&
    left.sourceId === right.sourceId &&
    left.revisionId === right.revisionId &&
    (left.revisionNo ?? 1) === (right.revisionNo ?? 1)
  );
}

export function createArchiveEntry(
  doc: Doc,
  notebookId: string,
  now: number,
  reason: string,
  notebookName?: string,
): ArchivedSourceRevision {
  const revision = sourceRevisionOf(doc);
  return {
    key: archiveKey(notebookId, doc.id, revision.revisionId, revision.revisionNo),
    notebookId,
    ...(notebookName ? { notebookName } : {}),
    sourceId: doc.id,
    docTitle: doc.title,
    docType: doc.type,
    revisionId: revision.revisionId,
    revisionNo: revision.revisionNo,
    readerText: doc.readerText,
    blocks: doc.blocks.map((block) => ({ ...block })),
    chunkCount: doc.chunkCount,
    charCount: doc.charCount,
    ...(doc.rawText !== undefined ? { rawText: doc.rawText } : {}),
    archivedAt: now,
    reason,
    sourceKind: doc.source,
    originSource: doc.originSource ?? doc.source,
  };
}

// 只在来源、修订标识与修订序号均可核对时返回旧版归档；有冲突或歧义时宁可不认，也不冒认别版
export function findReliableArchiveRevision(
  archive: ArchivedSourceRevision[] | undefined,
  notebookId: string,
  sourceId: string,
  revisionId: string,
  revisionNo?: number,
): ArchivedSourceRevision | undefined {
  const candidates = (archive ?? []).filter(
    (item) =>
      item.notebookId === notebookId &&
      item.sourceId === sourceId &&
      item.revisionId === revisionId,
  );
  if (candidates.length === 0) return undefined;
  if (typeof revisionNo === 'number' && Number.isFinite(revisionNo) && revisionNo > 0) {
    const expected = Math.floor(revisionNo);
    return candidates.find((item) => (item.revisionNo ?? 1) === expected);
  }
  const byNo = new Map<number, ArchivedSourceRevision>();
  for (const item of candidates) byNo.set(item.revisionNo ?? 1, item);
  return byNo.size === 1 ? candidates[0] : undefined;
}

export function ensureArchiveEntry(
  archive: ArchivedSourceRevision[],
  entry: ArchivedSourceRevision,
  maxEntries = 100,
): ArchivedSourceRevision[] {
  if (archive.some((item) => isSameArchiveRevision(item, entry))) return archive;
  const next = [...archive, entry];
  return next.length > maxEntries ? next.slice(next.length - maxEntries) : next;
}

export interface SourceRefOptions {
  chunkId?: string | null;
  paragraphNo?: number | null;
  locator?: string;
  anchor?: SourceAnchorRef | null;
  quote?: string;
  snapshotText?: string;
  capturedAt?: number;
}

export function sourceRefFromDoc(
  doc: Doc,
  notebookId: string,
  options: SourceRefOptions = {},
): NoteSourceRef {
  const revision = sourceRevisionOf(doc);
  const now = options.capturedAt ?? Date.now();
  const anchor =
    options.anchor && options.anchor.sourceId === doc.id && options.anchor.notebookId === notebookId
      ? options.anchor
      : null;
  const quote = (options.quote ?? anchor?.quote ?? doc.readerText.slice(0, 200)).trim();
  return {
    notebookId,
    sourceId: doc.id,
    docTitle: doc.title,
    docType: doc.type,
    revisionId: anchor?.revisionId ?? revision.revisionId,
    revisionNo: revision.revisionNo,
    ...(options.chunkId !== undefined ? { chunkId: options.chunkId } : {}),
    ...(typeof options.paragraphNo === 'number' && options.paragraphNo > 0
      ? { paragraphNo: options.paragraphNo }
      : {}),
    ...(options.locator ? { locator: options.locator } : {}),
    ...(anchor ? { anchor } : {}),
    quote,
    snapshotText: (options.snapshotText ?? quote).slice(0, 600),
    capturedAt: now,
  };
}

export function sourceRefFromCitation(
  citation: Citation,
  docs: Doc[],
  notebookId: string,
  now = Date.now(),
): NoteSourceRef {
  const doc = docs.find((item) => item.id === citation.docId);
  const snapshot = citation.snapshot;
  const quote = (citation.anchor?.quote ?? snapshot?.quote ?? citation.text ?? '').trim();
  const quoteInDoc = Boolean(
    doc &&
      quote &&
      doc.readerText.replace(/\s+/g, ' ').includes(quote.replace(/\s+/g, ' ').slice(0, 40)),
  );
  const revisionId =
    citation.anchor?.revisionId ??
    snapshot?.revisionId ??
    (doc
      ? quoteInDoc &&
        (citation.revisionNo === undefined ||
          citation.revisionNo === sourceRevisionOf(doc).revisionNo)
        ? sourceRevisionOf(doc).revisionId
        : 'rev-unavailable'
      : 'rev-unavailable');
  const currentRevision = doc ? sourceRevisionOf(doc) : null;
  const revisionNo =
    citation.revisionNo ??
    snapshot?.revisionNo ??
    (currentRevision && currentRevision.revisionId === revisionId ? currentRevision.revisionNo : 1);
  const anchor =
    citation.anchor &&
    citation.anchor.notebookId === notebookId &&
    citation.anchor.sourceId === citation.docId &&
    citation.anchor.revisionId === revisionId
      ? citation.anchor
      : null;
  return {
    notebookId,
    sourceId: citation.docId,
    docTitle: citation.docTitle || snapshot?.docTitle || doc?.title || '资料',
    ...(citation.docType ?? snapshot?.docType ?? doc?.type
      ? { docType: citation.docType ?? snapshot?.docType ?? doc?.type }
      : {}),
    revisionId,
    revisionNo,
    chunkId: citation.chunkId ?? snapshot?.chunkId ?? null,
    ...(citation.locator ?? snapshot?.locator
      ? { locator: citation.locator ?? snapshot?.locator }
      : {}),
    ...(anchor ? { anchor } : {}),
    quote,
    snapshotText: quote.slice(0, 600),
    capturedAt: now,
  };
}

export function sourceRefFromExcerpt(
  excerpt: Excerpt,
  doc: Doc | undefined,
  notebookId: string,
  now = Date.now(),
): NoteSourceRef {
  if (excerpt.sourceRef) return excerpt.sourceRef;
  const revisionId =
    excerpt.anchor?.revisionId ??
    excerpt.revisionId ??
    (doc ? sourceRevisionOf(doc).revisionId : 'rev-unavailable');
  const revisionNo =
    excerpt.revisionNo ??
    (doc ? sourceRevisionOf(doc).revisionNo : 1);
  return {
    notebookId: excerpt.notebookId ?? notebookId,
    sourceId: excerpt.docId,
    docTitle: excerpt.docTitle,
    ...(doc?.type ? { docType: doc.type } : {}),
    revisionId,
    revisionNo,
    chunkId: excerpt.chunkId ?? null,
    ...(typeof excerpt.paragraphNo === 'number' ? { paragraphNo: excerpt.paragraphNo } : {}),
    ...(excerpt.anchor ? { anchor: excerpt.anchor } : {}),
    quote: excerpt.text,
    snapshotText: excerpt.text.slice(0, 600),
    capturedAt: now,
  };
}

export type NoteSourceResolution =
  | {
      ok: true;
      kind: 'live';
      ref: NoteSourceRef;
      doc: Doc;
      anchor: SourceAnchorRef | null;
      message: string;
    }
  | {
      ok: true;
      kind: 'archived';
      ref: NoteSourceRef;
      archive: ArchivedSourceRevision;
      start: number | null;
      end: number | null;
      quote: string;
      reason: 'revision_changed' | 'notebook_mismatch' | 'missing_source';
      message: string;
    }
  | {
      ok: true;
      kind: 'snapshot';
      ref: NoteSourceRef;
      quote: string;
      message: string;
    }
  | {
      ok: false;
      kind: 'missing';
      ref: NoteSourceRef;
      reason: 'revision_changed' | 'notebook_mismatch' | 'missing_source';
      message: string;
    };

export function resolveNoteSource(
  ref: NoteSourceRef,
  context: {
    notebookId: string;
    docs: Doc[];
    archive?: ArchivedSourceRevision[];
    extraArchive?: ArchivedSourceRevision[];
  },
): NoteSourceResolution {
  const archive = [...(context.archive ?? []), ...(context.extraArchive ?? [])];
  const snapshotQuote = (ref.quote ?? ref.snapshotText ?? '').trim();
  const archived = findReliableArchiveRevision(
    archive,
    ref.notebookId,
    ref.sourceId,
    ref.revisionId,
    ref.revisionNo,
  );
  const buildArchived = (
    item: ArchivedSourceRevision,
    reason: 'revision_changed' | 'notebook_mismatch' | 'missing_source',
  ): NoteSourceResolution => {
    let start: number | null = null;
    let end: number | null = null;
    let quote = snapshotQuote || item.readerText.slice(0, 120);
    if (
      ref.anchor &&
      ref.anchor.notebookId === item.notebookId &&
      ref.anchor.sourceId === item.sourceId &&
      ref.anchor.revisionId === item.revisionId
    ) {
      const candidate = item.readerText.slice(ref.anchor.start, ref.anchor.end);
      if (
        ref.anchor.start >= 0 &&
        ref.anchor.end > ref.anchor.start &&
        ref.anchor.end <= item.readerText.length &&
        (!ref.anchor.quote || candidate === ref.anchor.quote)
      ) {
        start = ref.anchor.start;
        end = ref.anchor.end;
        quote = candidate;
      }
    }
    if (start === null && quote) {
      const found = item.readerText.indexOf(quote);
      if (found >= 0) {
        start = found;
        end = found + quote.length;
      }
    }
    const origin = item.notebookName ? `学习本《${item.notebookName}》` : `学习本 ${item.notebookId}`;
    return {
      ok: true,
      kind: 'archived',
      ref,
      archive: item,
      start,
      end,
      quote,
      reason,
      message:
        reason === 'notebook_mismatch'
          ? `原出处来自其他${origin}，已从保留的旧版来源找回，不会跳到当前本同名资料。`
          : reason === 'revision_changed'
            ? `来源已修订，已打开保留的旧版 v${item.revisionNo ?? 1} 原文，不会跳到新版（含同名新版）。`
            : `来源已不在当前资料列表，已从保留的旧版 v${item.revisionNo ?? 1} 原文找回，不会跳到新版（含同名新版）。`,
    };
  };

  if (ref.notebookId !== context.notebookId) {
    if (archived) return buildArchived(archived, 'notebook_mismatch');
    if (snapshotQuote) {
      return {
        ok: true,
        kind: 'snapshot',
        ref,
        quote: snapshotQuote,
        message: '原出处位于其他学习本且未保留旧版全文，已保留原文快照可核对，不会跳到当前本同名资料。',
      };
    }
    return {
      ok: false,
      kind: 'missing',
      ref,
      reason: 'notebook_mismatch',
      message: '原出处位于其他学习本，本机未找到该版本快照。',
    };
  }

  const doc = context.docs.find((item) => item.id === ref.sourceId);
  if (doc) {
    const revision = sourceRevisionOf(doc);
    if (revisionMatchesKnown(doc, ref.revisionId, ref.revisionNo)) {
      let anchor: SourceAnchorRef | null = null;
      if (ref.anchor) {
        const slice = doc.readerText.slice(ref.anchor.start, ref.anchor.end);
        const valid =
          ref.anchor.notebookId === context.notebookId &&
          ref.anchor.sourceId === doc.id &&
          ref.anchor.revisionId === revision.revisionId &&
          ref.anchor.start >= 0 &&
          ref.anchor.end > ref.anchor.start &&
          ref.anchor.end <= doc.readerText.length &&
          (!ref.anchor.quote || slice === ref.anchor.quote);
        if (valid) anchor = ref.anchor;
      }
      if (!anchor && ref.quote) {
        const found = doc.readerText.indexOf(ref.quote);
        if (found >= 0) {
          anchor = createSourceAnchor(
            doc,
            context.notebookId,
            found,
            found + ref.quote.length,
          );
        }
      }
      return {
        ok: true,
        kind: 'live',
        ref,
        doc,
        anchor,
        message: '已定位到当前来源版本。',
      };
    }
    if (archived) return buildArchived(archived, 'revision_changed');
    if (snapshotQuote) {
      return {
        ok: true,
        kind: 'snapshot',
        ref,
        quote: snapshotQuote,
        message: '来源已修订且旧版未保留全文，显示保存时的原文快照，不会误跳新版（含同名新版）。',
      };
    }
    return {
      ok: false,
      kind: 'missing',
      ref,
      reason: 'revision_changed',
      message: '来源已修订且旧版未保留，未定位到原出处。',
    };
  }
  if (archived) return buildArchived(archived, 'missing_source');
  if (snapshotQuote) {
    return {
      ok: true,
      kind: 'snapshot',
      ref,
      quote: snapshotQuote,
      message: '来源已不在当前资料列表，显示保存时的原文快照供核对，不会误跳同名资料。',
    };
  }
  return {
    ok: false,
    kind: 'missing',
    ref,
    reason: 'missing_source',
    message: '来源已不在当前资料列表，且没有保留原文快照。',
  };
}

// —— 3. 分层笔记条目：手写 / 引文 / 假设 / 生成身份 ——

export function generationLabel(
  provenance: ProvenanceKind,
  model?: string,
  detail?: string,
): string {
  switch (provenance) {
    case 'live_ai':
      return model ? `AI 生成 · ${model}` : 'AI 生成';
    case 'local_retrieval':
      return '本地原文检索（非 AI 生成）';
    case 'local_compose':
      return '本地模板生成（非 AI 生成）';
    case 'preset':
      return '预制演示内容';
    case 'calc':
      return detail ?? '受控计算';
    case 'excerpt':
      return '原文引文';
    case 'handwritten':
      return '用户手写';
  }
}

export function makeHandwrittenEntry(text: string, now: number, id?: string): NoteEntry {
  return {
    id: id ?? uid('ne'),
    kind: 'handwritten',
    text,
    createdAt: now,
    updatedAt: now,
    origin: 'manual',
    provenance: 'handwritten',
  };
}

export function makeCitationEntry(input: {
  text: string;
  sourceRef?: NoteSourceRef | null;
  sourceRefs?: NoteSourceRef[];
  origin?: 'selection' | 'excerpt' | 'manual';
  now: number;
  id?: string;
}): NoteEntry {
  const refs = [
    ...(input.sourceRef ? [input.sourceRef] : []),
    ...(input.sourceRefs ?? []),
  ];
  return {
    id: input.id ?? uid('ne'),
    kind: 'citation',
    text: input.text.trim(),
    createdAt: input.now,
    origin: input.origin ?? 'selection',
    provenance: 'excerpt',
    ...(refs.length > 0 ? { sourceRefs: refs } : {}),
  };
}

export function makeGeneratedEntry(input: {
  text: string;
  provenance: ProvenanceKind;
  generationLabel?: string;
  model?: string;
  prompt?: string;
  sourceRefs?: NoteSourceRef[];
  origin?: 'answer' | 'manual';
  now: number;
  id?: string;
}): NoteEntry {
  const label =
    input.generationLabel ??
    generationLabel(input.provenance, input.model);
  const generation: NoteGenerationMeta = {
    identity: input.provenance,
    label,
    ...(input.model ? { model: input.model } : {}),
    identified: true,
  };
  return {
    id: input.id ?? uid('ne'),
    kind: 'generated',
    text: input.text.trim(),
    createdAt: input.now,
    origin: input.origin ?? 'answer',
    provenance: input.provenance,
    ...(input.prompt ? { prompt: input.prompt } : {}),
    ...(input.sourceRefs && input.sourceRefs.length > 0
      ? { sourceRefs: input.sourceRefs }
      : {}),
    generation,
  };
}

export function makeHypothesisEntry(input: {
  isHypothesis: boolean;
  originalText: string;
  conditionText: string;
  hypothesisText: string;
  calculatorVersion: string;
  originalSnapshot?: FreqDeduceSnapshot;
  hypothesisSnapshot?: FreqDeduceSnapshot | null;
  sourceRefs?: NoteSourceRef[];
  sourceDocId: string;
  sourceRevisionId: string;
  sourceDocTitle: string;
  now: number;
  id?: string;
  origin?: 'deduction';
}): NoteEntry {
  const hypothesis: NoteHypothesisMeta = {
    isHypothesis: input.isHypothesis,
    originalText: input.originalText,
    conditionText: input.conditionText,
    hypothesisText: input.hypothesisText,
    calculatorVersion: input.calculatorVersion,
    ...(input.originalSnapshot ? { originalSnapshot: input.originalSnapshot } : {}),
    ...(input.hypothesisSnapshot !== undefined
      ? { hypothesisSnapshot: input.hypothesisSnapshot }
      : {}),
    sourceDocId: input.sourceDocId,
    sourceRevisionId: input.sourceRevisionId,
    sourceDocTitle: input.sourceDocTitle,
  };
  const label = input.isHypothesis ? '受控计算 · 假设推演' : '受控计算 · 原始记录';
  return {
    id: input.id ?? uid('ne'),
    kind: 'hypothesis',
    text: input.hypothesisText,
    createdAt: input.now,
    origin: input.origin ?? 'deduction',
    provenance: 'calc',
    ...(input.sourceRefs && input.sourceRefs.length > 0
      ? { sourceRefs: input.sourceRefs }
      : {}),
    generation: { identity: 'calc', label, identified: true },
    hypothesis,
  };
}

export function entryKindLabel(entry: NoteEntry): string {
  if (entry.kind === 'handwritten') return '手写';
  if (entry.kind === 'citation') return '引文';
  if (entry.kind === 'hypothesis') {
    return entry.hypothesis?.isHypothesis === false ? '受控计算' : '假设推演';
  }
  return `生成 · ${entry.generation?.label ?? generationLabel(entry.provenance)}`;
}

export function formatSourceVersionLabel(ref: NoteSourceRef): string {
  const parts: string[] = [`《${ref.docTitle}》`];
  if (typeof ref.paragraphNo === 'number' && ref.paragraphNo > 0) {
    parts.push(`第 ${ref.paragraphNo} 段`);
  } else if (ref.locator) {
    parts.push(ref.locator);
  }
  parts.push(`v${ref.revisionNo ?? 1}`);
  return parts.join(' · ');
}

export function formatNoteEntryBlock(entry: NoteEntry, calculationTitle = '受控计算快照'): string {
  if (entry.kind === 'citation') {
    const ref = entry.sourceRefs?.[0];
    const label = ref ? `《${ref.docTitle}》` : '资料';
    const position =
      ref && typeof ref.paragraphNo === 'number' && ref.paragraphNo > 0
        ? `第 ${ref.paragraphNo} 段`
        : ref?.locator ?? '段落位置未记录';
    const version = ref ? ` · v${ref.revisionNo ?? 1}` : '';
    return `【原文引文】${label} · ${position}${version}\n${entry.text}`;
  }
  if (entry.kind === 'hypothesis') {
    const meta = entry.hypothesis;
    const title = meta?.isHypothesis === false ? calculationTitle : '假设推演';
    const version = meta?.calculatorVersion ? ` · ${meta.calculatorVersion}` : '';
    const lines = [`【${title}${version}】`];
    if (meta) {
      lines.push(`条件：${meta.conditionText}`);
      lines.push(`原记录：${meta.originalText}`);
      lines.push(`${meta.isHypothesis === false ? '当前值' : '假设值'}：${meta.hypothesisText}`);
      const sourceRef = entry.sourceRefs?.[0];
      const sourceLabel = sourceRef
        ? formatSourceVersionLabel(sourceRef)
        : `《${meta.sourceDocTitle}》 · 版本 ${meta.sourceRevisionId.slice(0, 12)}`;
      lines.push(`来源版本：${sourceLabel}`);
    } else {
      lines.push(entry.text);
    }
    return lines.join('\n');
  }
  if (entry.kind === 'generated') {
    const label = entry.generation?.label ?? generationLabel(entry.provenance);
    const lines = [`【生成内容 · ${label}】`];
    if (entry.prompt) lines.push(`问题：${entry.prompt}`);
    lines.push(entry.text);
    const refs = entry.sourceRefs ?? [];
    if (refs.length > 0) {
      const labels = new Map(refs.map(ref =>
        [JSON.stringify([ref.sourceId, ref.revisionId]), `《${ref.docTitle}》v${ref.revisionNo ?? 1}`]));
      lines.push(`来源：${[...labels.values()].join('、')}`);
    }
    return lines.join('\n');
  }
  return entry.text;
}

export function ensureNoteEntries(note: Note, now = Date.now()): NoteEntry[] {
  if (Array.isArray(note.entries)) return note.entries;
  const text = (note.handwrittenText ?? note.body ?? '').trim();
  return [makeHandwrittenEntry(text, note.createdAt || now, `legacy-handwritten-${note.id}`)];
}

export function cloneNoteEntries(entries: NoteEntry[]): NoteEntry[] {
  return entries.map((entry) => ({
    ...entry,
    ...(entry.sourceRefs
      ? { sourceRefs: entry.sourceRefs.map((ref) => ({ ...ref, ...(ref.anchor ? { anchor: { ...ref.anchor } } : {}) })) }
      : {}),
    ...(entry.generation ? { generation: { ...entry.generation } } : {}),
    ...(entry.hypothesis ? { hypothesis: { ...entry.hypothesis } } : {}),
  }));
}

export function snapshotNoteVersion(note: Note, reason: string, now: number): Note {
  const entries = ensureNoteEntries(note, now);
  const snapshot: NoteVersionSnapshot = {
    version: note.version ?? 1,
    title: note.title,
    body: note.body,
    ...(note.handwrittenText !== undefined ? { handwrittenText: note.handwrittenText } : {}),
    entries: cloneNoteEntries(entries),
    savedAt: now,
    reason,
  };
  const versions = [...(note.versions ?? []), snapshot].slice(-20);
  return {
    ...note,
    handwrittenText: note.handwrittenText ?? note.body,
    entries,
    versions,
    version: (note.version ?? 1) + 1,
    updatedAt: now,
  };
}

export function createEmptyNote(now: number, id?: string): Note {
  const noteId = id ?? uid('note');
  return {
    id: noteId,
    title: '',
    body: '',
    createdAt: now,
    updatedAt: now,
    handwrittenText: '',
    entries: [makeHandwrittenEntry('', now, `handwritten-${noteId}`)],
    versions: [],
    version: 1,
  };
}

function appendBodyBlock(body: string, block: string): string {
  if (!block) return body;
  return body.length > 0 ? `${body}\n\n${block}` : block;
}

export function updateNoteTextPure(
  note: Note,
  patch: Partial<Pick<Note, 'title' | 'body'>>,
  now: number,
  snapshot = true,
): Note {
  const titleChanged = patch.title !== undefined && patch.title !== note.title;
  const bodyChanged = patch.body !== undefined && patch.body !== note.body;
  if (!titleChanged && !bodyChanged) return note;
  const withSnapshot = snapshot
    ? snapshotNoteVersion(note, bodyChanged ? '编辑正文前保留旧版' : '编辑标题前保留旧版', now)
    : note;
  const entries = ensureNoteEntries(withSnapshot, now).map((entry) => {
    if (entry.kind !== 'handwritten') return entry;
    if (!bodyChanged) return entry;
    return { ...entry, text: patch.body ?? '', updatedAt: now };
  });
  const hasHandwritten = entries.some((entry) => entry.kind === 'handwritten');
  const finalEntries = hasHandwritten
    ? entries
    : bodyChanged
      ? [makeHandwrittenEntry(patch.body ?? '', now, `handwritten-${note.id}`), ...entries]
      : entries;
  return {
    ...withSnapshot,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.body !== undefined ? { body: patch.body, handwrittenText: patch.body } : {}),
    entries: finalEntries,
    updatedAt: now,
  };
}

export function appendNoteEntryPure(
  note: Note,
  entry: NoteEntry,
  formattedBlock: string,
  now: number,
  reason = '追加上游内容前保留旧版',
): Note {
  const withSnapshot = snapshotNoteVersion(note, reason, now);
  const existingEntries = ensureNoteEntries(withSnapshot, now);
  const hasHandwritten = existingEntries.some((item) => item.kind === 'handwritten');
  const entries = hasHandwritten
    ? [...existingEntries, entry]
    : [
        makeHandwrittenEntry(withSnapshot.handwrittenText ?? '', withSnapshot.createdAt, `handwritten-${note.id}`),
        ...existingEntries,
        entry,
      ];
  return {
    ...withSnapshot,
    body: appendBodyBlock(withSnapshot.body, formattedBlock),
    entries,
    updatedAt: now,
  };
}

export interface NoteAppendUndoAnchor {
  insertOffset: number;
  priorCount: number;
}

function isWholeBlockAt(body: string, idx: number, len: number): boolean {
  if (idx < 0 || idx + len > body.length) return false;
  const beforeOk = idx === 0 || body[idx - 1] === '\n';
  const afterIdx = idx + len;
  const afterOk = afterIdx === body.length || body[afterIdx] === '\n';
  return beforeOk && afterOk;
}

export function countAppendedBlockOccurrences(body: string, block: string): number {
  if (!block) return 0;
  let count = 0;
  let pos = 0;
  while (pos <= body.length - block.length) {
    const idx = body.indexOf(block, pos);
    if (idx < 0) break;
    if (isWholeBlockAt(body, idx, block.length)) {
      count++;
      pos = idx + block.length;
    } else {
      pos = idx + 1;
    }
  }
  return count;
}

export function makeAppendUndoAnchor(prevBody: string, block: string): NoteAppendUndoAnchor {
  return {
    insertOffset: prevBody.length > 0 ? prevBody.length + 2 : 0,
    priorCount: countAppendedBlockOccurrences(prevBody, block),
  };
}

function lastWholeBlockIndex(body: string, block: string): number {
  if (!block) return -1;
  let pos = body.length - block.length;
  while (pos >= 0) {
    const idx = body.lastIndexOf(block, pos);
    if (idx < 0) return -1;
    if (isWholeBlockAt(body, idx, block.length)) return idx;
    pos = idx - 1;
  }
  return -1;
}

export function removeAppendedBlockPure(
  note: Note,
  block: string,
  entryId: string,
  now: number,
  anchor?: Partial<NoteAppendUndoAnchor>,
): { ok: true; note: Note } | { ok: false; reason: 'modified' } {
  if (!block) return { ok: false, reason: 'modified' };
  let insertOffset = anchor?.insertOffset;
  let priorCount = anchor?.priorCount;
  if (insertOffset === undefined || priorCount === undefined) {
    const versions = note.versions ?? [];
    for (let i = versions.length - 1; i >= 0; i--) {
      if (!versions[i].entries.some((e) => e.id === entryId)) {
        const prevBody = versions[i].body;
        if (insertOffset === undefined) insertOffset = prevBody.length > 0 ? prevBody.length + 2 : 0;
        if (priorCount === undefined) priorCount = countAppendedBlockOccurrences(prevBody, block);
        break;
      }
    }
  }
  let idx = -1;
  if (
    insertOffset !== undefined &&
    note.body.startsWith(block, insertOffset) &&
    isWholeBlockAt(note.body, insertOffset, block.length)
  ) {
    idx = insertOffset;
  } else {
    idx = lastWholeBlockIndex(note.body, block);
    if (idx < 0) return { ok: false, reason: 'modified' };
    if (priorCount !== undefined && priorCount > 0) {
      const earlierCount = countAppendedBlockOccurrences(note.body.slice(0, idx), block);
      if (earlierCount < priorCount) return { ok: false, reason: 'modified' };
    }
  }
  const before = note.body.slice(0, idx);
  const after = note.body.slice(idx + block.length);
  let nextBody: string;
  if (before.endsWith('\n\n') && after.startsWith('\n\n')) {
    nextBody = before + after.slice(2);
  } else if (before.endsWith('\n\n')) {
    nextBody = before.slice(0, -2) + after;
  } else if (after.startsWith('\n\n')) {
    nextBody = before + after.slice(2);
  } else {
    nextBody = before + after;
  }
  const nextEntries = (note.entries ?? []).filter((item) => item.id !== entryId);
  return {
    ok: true,
    note: {
      ...note,
      body: nextBody,
      handwrittenText: nextBody,
      entries: nextEntries,
      updatedAt: now,
    },
  };
}

export function restoreNoteVersionPure(
  note: Note,
  versionNumber: number,
  now: number,
): Note {
  const target = (note.versions ?? []).find((item) => item.version === versionNumber);
  if (!target) return note;
  const withSnapshot = snapshotNoteVersion(note, `恢复旧版 v${versionNumber} 前保留当前版`, now);
  return {
    ...withSnapshot,
    title: target.title,
    body: target.body,
    handwrittenText: target.handwrittenText ?? target.body,
    entries: cloneNoteEntries(target.entries),
    updatedAt: now,
  };
}

export function noteHasContent(note: Note): boolean {
  return Boolean(
    note.title.trim() ||
      note.body.trim() ||
      ensureNoteEntries(note).some((entry) => entry.text.trim()),
  );
}

// 笔记引文格式兼容：复用原摘录格式，保持既有 smoke 与导出字段
export function formatExcerptForNote(excerpt: Excerpt, doc?: Doc): string {
  const paragraphNo = resolveExcerptParagraphNo(excerpt, doc);
  const prepared =
    typeof paragraphNo === 'number' && paragraphNo > 0 ? { ...excerpt, paragraphNo } : excerpt;
  return formatExcerptBlock(prepared);
}

// —— 4. 循环引用图：三层引用环、直接/间接环 ——

export interface ProvenanceEdge {
  from: string;
  to: string;
  kind: 'note_cites_source' | 'source_from_note' | 'source_from_source';
}

export function noteNodeId(notebookId: string, noteId: string): string {
  return `note:${notebookId}:${noteId}`;
}

export function sourceNodeId(notebookId: string, sourceId: string): string {
  return `source:${notebookId}:${sourceId}`;
}

export function collectNoteSourceRefs(note: Note): NoteSourceRef[] {
  const refs: NoteSourceRef[] = [];
  const seen = new Set<string>();
  for (const entry of ensureNoteEntries(note)) {
    for (const ref of entry.sourceRefs ?? []) {
      if (!ref || !ref.sourceId) continue;
      const key = `${ref.notebookId}::${ref.sourceId}::${ref.revisionId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push(ref);
    }
  }
  return refs;
}

export function buildProvenanceEdges(
  ws: Pick<WorkspaceState, 'notes' | 'sourceLineage'>,
  docs: Doc[],
  currentNotebookId: string,
): ProvenanceEdge[] {
  const edges: ProvenanceEdge[] = [];
  const seen = new Set<string>();
  const add = (edge: ProvenanceEdge) => {
    if (!edge.from || !edge.to || edge.from === edge.to) return;
    const key = `${edge.from}->${edge.to}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push(edge);
  };
  for (const note of ws.notes ?? []) {
    const from = noteNodeId(currentNotebookId, note.id);
    for (const ref of collectNoteSourceRefs(note)) {
      add({
        from,
        to: sourceNodeId(ref.notebookId || currentNotebookId, ref.sourceId),
        kind: 'note_cites_source',
      });
    }
    for (const legacy of note.lineage ?? []) {
      if (!legacy.sourceId) continue;
      add({
        from,
        to: sourceNodeId(legacy.notebookId || currentNotebookId, legacy.sourceId),
        kind: 'note_cites_source',
      });
    }
  }
  for (const record of ws.sourceLineage ?? []) {
    const from = sourceNodeId(record.notebookId || currentNotebookId, record.sourceId);
    add({
      from,
      to: noteNodeId(record.notebookId || currentNotebookId, record.noteId),
      kind: 'source_from_note',
    });
    for (const noteId of record.upstreamNoteIds ?? []) {
      add({
        from,
        to: noteNodeId(record.notebookId || currentNotebookId, noteId),
        kind: 'source_from_note',
      });
    }
    for (const ref of record.upstreamSources ?? []) {
      add({
        from,
        to: sourceNodeId(ref.notebookId || record.notebookId || currentNotebookId, ref.sourceId),
        kind: 'source_from_source',
      });
    }
  }
  for (const doc of docs) {
    const from = sourceNodeId(currentNotebookId, doc.id);
    if (doc.derivedFromNoteId) {
      add({
        from,
        to: noteNodeId(doc.originNotebookId || currentNotebookId, doc.derivedFromNoteId),
        kind: 'source_from_note',
      });
    }
    for (const noteId of doc.upstreamNoteIds ?? []) {
      add({
        from,
        to: noteNodeId(doc.originNotebookId || currentNotebookId, noteId),
        kind: 'source_from_note',
      });
    }
    for (const ref of doc.upstreamRefs ?? []) {
      add({
        from,
        to: sourceNodeId(ref.notebookId || doc.originNotebookId || currentNotebookId, ref.sourceId),
        kind: 'source_from_source',
      });
    }
  }
  return edges;
}

export function findPath(
  edges: ProvenanceEdge[],
  start: string,
  target: string,
): string[] | null {
  if (start === target) return [start];
  const adj = new Map<string, string[]>();
  for (const edge of edges) {
    const list = adj.get(edge.from) ?? [];
    list.push(edge.to);
    adj.set(edge.from, list);
  }
  const visited = new Set<string>();
  const dfs = (node: string, path: string[]): string[] | null => {
    if (node === target) return [...path, node];
    if (visited.has(node)) return null;
    visited.add(node);
    for (const next of adj.get(node) ?? []) {
      const found = dfs(next, [...path, node]);
      if (found) return found;
    }
    return null;
  };
  return dfs(start, []);
}

// 添加 from -> to 是否成环：若已存在 to -> ... -> from 的路径则拒绝
export function wouldCreateCycle(
  edges: ProvenanceEdge[],
  from: string,
  to: string,
): string[] | null {
  if (from === to) return [from, to];
  const path = findPath(edges, to, from);
  if (!path) return null;
  return [from, ...path];
}

export function detectCycleInGraph(edges: ProvenanceEdge[]): string[] | null {
  const adj = new Map<string, string[]>();
  const nodes = new Set<string>();
  for (const edge of edges) {
    nodes.add(edge.from);
    nodes.add(edge.to);
    const list = adj.get(edge.from) ?? [];
    list.push(edge.to);
    adj.set(edge.from, list);
  }
  const color = new Map<string, number>();
  const stack: string[] = [];
  const dfs = (node: string): string[] | null => {
    color.set(node, 1);
    stack.push(node);
    for (const next of adj.get(node) ?? []) {
      const state = color.get(next) ?? 0;
      if (state === 0) {
        const found = dfs(next);
        if (found) return found;
      } else if (state === 1) {
        const idx = stack.indexOf(next);
        return [...stack.slice(idx), next];
      }
    }
    stack.pop();
    color.set(node, 2);
    return null;
  };
  for (const node of nodes) {
    if ((color.get(node) ?? 0) === 0) {
      const found = dfs(node);
      if (found) return found;
    }
  }
  return null;
}

export interface CycleCheckResult {
  ok: boolean;
  cycle?: string[];
  message?: string;
}

export function validateNoteSourceRefs(
  ws: Pick<WorkspaceState, 'notes' | 'sourceLineage'>,
  docs: Doc[],
  currentNotebookId: string,
  noteId: string,
  refs: NoteSourceRef[],
): CycleCheckResult {
  if (refs.length === 0) return { ok: true };
  let edges = buildProvenanceEdges(ws, docs, currentNotebookId);
  const from = noteNodeId(currentNotebookId, noteId);
  for (const ref of refs) {
    const to = sourceNodeId(ref.notebookId || currentNotebookId, ref.sourceId);
    const cycle = wouldCreateCycle(edges, from, to);
    if (cycle) {
      return {
        ok: false,
        cycle,
        message: `引用会形成循环引用（${cycle.join(' → ')}），已拒绝写入`,
      };
    }
    edges = [...edges, { from, to, kind: 'note_cites_source' }];
  }
  return { ok: true };
}

export function validateNoteSourceLink(
  ws: Pick<WorkspaceState, 'notes' | 'sourceLineage'>,
  docs: Doc[],
  currentNotebookId: string,
  noteId: string,
  ref: NoteSourceRef,
): CycleCheckResult {
  return validateNoteSourceRefs(ws, docs, currentNotebookId, noteId, [ref]);
}

export function collectNoteUpstream(
  ws: Pick<WorkspaceState, 'notes' | 'sourceLineage'>,
  docs: Doc[],
  currentNotebookId: string,
  noteId: string,
): { upstreamNoteIds: string[]; upstreamSources: NoteSourceRef[] } {
  const note = (ws.notes ?? []).find((item) => item.id === noteId);
  const upstreamNoteIds = new Set<string>();
  const sourceMap = new Map<string, NoteSourceRef>();
  if (note) {
    upstreamNoteIds.add(note.id);
    for (const ref of collectNoteSourceRefs(note)) {
      sourceMap.set(`${ref.notebookId}::${ref.sourceId}`, ref);
    }
    for (const legacy of note.lineage ?? []) {
      if (!legacy.sourceId) continue;
      const key = `${legacy.notebookId}::${legacy.sourceId}`;
      if (!sourceMap.has(key)) {
        sourceMap.set(key, {
          notebookId: legacy.notebookId || currentNotebookId,
          sourceId: legacy.sourceId,
          docTitle: legacy.sourceId,
          revisionId: legacy.revisionId,
          quote: '',
          snapshotText: '',
        });
      }
    }
  }
  // 沿来源谱系展开上游笔记与来源
  const queue = Array.from(sourceMap.values());
  const visitedSources = new Set<string>();
  while (queue.length > 0) {
    const current = queue.shift()!;
    const key = `${current.notebookId}::${current.sourceId}`;
    if (visitedSources.has(key)) continue;
    visitedSources.add(key);
    for (const record of ws.sourceLineage ?? []) {
      if (record.sourceId !== current.sourceId) continue;
      if (record.notebookId && record.notebookId !== current.notebookId) continue;
      upstreamNoteIds.add(record.noteId);
      for (const id of record.upstreamNoteIds ?? []) upstreamNoteIds.add(id);
      for (const ref of record.upstreamSources ?? []) {
        const refKey = `${ref.notebookId}::${ref.sourceId}`;
        if (!sourceMap.has(refKey)) {
          sourceMap.set(refKey, ref);
          queue.push(ref);
        }
      }
    }
    for (const doc of docs) {
      if (doc.id !== current.sourceId) continue;
      if (doc.derivedFromNoteId) upstreamNoteIds.add(doc.derivedFromNoteId);
      for (const id of doc.upstreamNoteIds ?? []) upstreamNoteIds.add(id);
    }
  }
  return {
    upstreamNoteIds: Array.from(upstreamNoteIds),
    upstreamSources: Array.from(sourceMap.values()),
  };
}

export type NoteConversionPlan =
  | {
      ok: true;
      title: string;
      markdown: string;
      upstreamNoteIds: string[];
      upstreamSources: NoteSourceRef[];
      lineage: SourceLineageRecord;
    }
  | {
      ok: false;
      reason: 'not_found' | 'empty' | 'duplicate_source' | 'cycle';
      message: string;
      cycle?: string[];
    };

export function planNoteSourceConversion(input: {
  ws: Pick<WorkspaceState, 'notes' | 'sourceLineage' | 'sourceArchive'>;
  docs: Doc[];
  notebookId: string;
  noteId: string;
  newSourceId?: string;
  now?: number;
}): NoteConversionPlan {
  const { ws, docs, notebookId, noteId } = input;
  const now = input.now ?? Date.now();
  const note = (ws.notes ?? []).find((item) => item.id === noteId);
  if (!note) return { ok: false, reason: 'not_found', message: '找不到要转为来源的笔记' };
  if (!noteHasContent(note)) {
    return { ok: false, reason: 'empty', message: '笔记内容为空，无法转为来源' };
  }
  const newSourceId = input.newSourceId ?? uid('note-src');
  if (
    docs.some((doc) => doc.id === newSourceId) ||
    (ws.sourceLineage ?? []).some((item) => item.sourceId === newSourceId)
  ) {
    return {
      ok: false,
      reason: 'duplicate_source',
      message: '新来源标识与现有来源冲突，请重试',
    };
  }
  const upstream = collectNoteUpstream(ws, docs, notebookId, noteId);
  const existingEdges = buildProvenanceEdges(ws, docs, notebookId);
  let edges = existingEdges;
  const newSourceNode = sourceNodeId(notebookId, newSourceId);
  const targets = [
    noteNodeId(notebookId, noteId),
    ...upstream.upstreamSources.map((ref) => sourceNodeId(ref.notebookId || notebookId, ref.sourceId)),
    ...upstream.upstreamNoteIds
      .filter((id) => id !== noteId)
      .map((id) => noteNodeId(notebookId, id)),
  ];
  for (const target of targets) {
    const cycle = wouldCreateCycle(edges, newSourceNode, target);
    if (cycle) {
      return {
        ok: false,
        reason: 'cycle',
        message: `笔记转为来源会形成循环引用（${cycle.join(' → ')}），已拒绝`,
        cycle,
      };
    }
    edges = [...edges, { from: newSourceNode, to: target, kind: 'source_from_note' }];
  }
  const existingCycle = detectCycleInGraph(edges);
  if (existingCycle) {
    return {
      ok: false,
      reason: 'cycle',
      message: `上游谱系已存在循环引用（${existingCycle.join(' → ')}），已拒绝`,
      cycle: existingCycle,
    };
  }
  const title = note.title.trim() || '未命名笔记';
  const markdown = `# ${title}\n\n${note.body.trim()}`;
  const lineage: SourceLineageRecord = {
    sourceId: newSourceId,
    docTitle: title,
    noteId,
    noteTitle: title,
    notebookId,
    upstreamNoteIds: upstream.upstreamNoteIds,
    upstreamSources: upstream.upstreamSources,
    createdAt: now,
  };
  return {
    ok: true,
    title,
    markdown,
    upstreamNoteIds: upstream.upstreamNoteIds,
    upstreamSources: upstream.upstreamSources,
    lineage,
  };
}

// —— 5. 载入时归一化与旧版回填 ——

export function normalizeNoteState(
  ws: WorkspaceState,
  docs: Doc[],
  notebookId: string,
  notebookName?: string,
  now = Date.now(),
): WorkspaceState {
  let archive = [...(ws.sourceArchive ?? [])];
  const ensureDocArchive = (doc: Doc | undefined, reason: string) => {
    if (!doc) return;
    const entry = createArchiveEntry(doc, notebookId, now, reason, notebookName);
    archive = ensureArchiveEntry(archive, entry);
  };
  const normalizeRef = (ref: NoteSourceRef | undefined): NoteSourceRef | undefined => {
    if (!ref) return undefined;
    const doc = docs.find((item) => item.id === ref.sourceId);
    if (doc && revisionMatchesKnown(doc, ref.revisionId, ref.revisionNo)) {
      ensureDocArchive(doc, 'note_reference');
    }
    return {
      ...ref,
      notebookId: ref.notebookId || notebookId,
      revisionId: ref.revisionId || (doc ? sourceRevisionOf(doc).revisionId : 'rev-unavailable'),
      quote: ref.quote ?? ref.snapshotText ?? ref.anchor?.quote ?? '',
      snapshotText: ref.snapshotText ?? ref.quote ?? ref.anchor?.quote ?? '',
    };
  };
  const normalizedExcerpts = (ws.excerpts ?? []).map((excerpt) => {
    const doc = docs.find((item) => item.id === excerpt.docId);
    const ref =
      normalizeRef(excerpt.sourceRef) ??
      sourceRefFromExcerpt(excerpt, doc, notebookId, excerpt.createdAt || now);
    if (doc && revisionMatchesKnown(doc, ref.revisionId, ref.revisionNo)) {
      ensureDocArchive(doc, 'excerpt_reference');
    }
    const revision = doc ? sourceRevisionOf(doc) : null;
    return {
      ...excerpt,
      seq: hasExcerptSeq(excerpt) ? excerpt.seq : undefined,
      notebookId: excerpt.notebookId ?? ref.notebookId ?? notebookId,
      revisionId: excerpt.revisionId ?? ref.revisionId ?? revision?.revisionId,
      revisionNo: excerpt.revisionNo ?? ref.revisionNo ?? revision?.revisionNo,
      sourceRef: ref,
    } as Excerpt;
  });
  const excerpts = normalizeExcerptOrder(normalizedExcerpts).slice(0, 60);
  const notes = (ws.notes ?? []).map((note) => {
    const entries = ensureNoteEntries(note, now).map((entry) => ({
      ...entry,
      ...(entry.sourceRefs
        ? {
            sourceRefs: entry.sourceRefs
              .map((ref) => normalizeRef(ref))
              .filter((ref): ref is NoteSourceRef => Boolean(ref)),
          }
        : {}),
    }));
    return {
      ...note,
      handwrittenText: note.handwrittenText ?? note.body,
      entries,
      versions: note.versions ?? [],
      version: note.version ?? 1,
    };
  });
  const sourceLineage = ws.sourceLineage ?? [];
  return {
    ...ws,
    excerpts,
    notes,
    sourceArchive: archive,
    sourceLineage,
    noteStateVersion: ws.noteStateVersion ?? 1,
  };
}

// —— 6. 中断保存恢复：完整快照信封 + 指纹校验 + 原子恢复 ——

export interface NoteRecoveryEnvelope {
  version: 1;
  notebookId: string;
  seq: number;
  savedAt: number;
  baseFingerprint: string;
  pendingFingerprint: string;
  notes: Note[];
  excerpts: Excerpt[];
  sourceArchive: ArchivedSourceRevision[];
  sourceLineage: SourceLineageRecord[];
}

export type NoteStateSlice = Pick<
  WorkspaceState,
  'notes' | 'excerpts' | 'sourceArchive' | 'sourceLineage'
>;

export function pickNoteState(ws: Partial<WorkspaceState>): NoteStateSlice {
  return {
    notes: ws.notes ?? [],
    excerpts: normalizeExcerptOrder(ws.excerpts ?? []),
    sourceArchive: ws.sourceArchive ?? [],
    sourceLineage: ws.sourceLineage ?? [],
  };
}

function fnv1a(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function noteStateFingerprint(ws: Partial<WorkspaceState>): string {
  const slice = pickNoteState(ws);
  const canonical = JSON.stringify({
    notes: slice.notes,
    excerpts: slice.excerpts,
    // archivedAt 仅为归档时刻，不参与“笔记/摘录状态是否已落盘”的指纹判断
    sourceArchive: (slice.sourceArchive ?? []).map((item) => ({ ...item, archivedAt: 0 })),
    sourceLineage: slice.sourceLineage,
  });
  return fnv1a(canonical);
}

export function noteRecoveryStorageKey(notebookId: string): string {
  return accountKey(`xunye.noteRecovery.v1:${notebookId}`);
}

export function createNoteRecoveryEnvelope(
  ws: Partial<WorkspaceState>,
  notebookId: string,
  seq: number,
  now: number,
  baseFingerprint = '',
): NoteRecoveryEnvelope {
  const slice = pickNoteState(ws);
  const cloned = JSON.parse(JSON.stringify(slice)) as NoteStateSlice;
  return {
    version: 1,
    notebookId,
    seq,
    savedAt: now,
    baseFingerprint,
    pendingFingerprint: noteStateFingerprint(cloned),
    notes: cloned.notes ?? [],
    excerpts: cloned.excerpts ?? [],
    sourceArchive: cloned.sourceArchive ?? [],
    sourceLineage: cloned.sourceLineage ?? [],
  };
}

export function serializeNoteRecoveryEnvelope(envelope: NoteRecoveryEnvelope): string {
  return JSON.stringify(envelope);
}

export function parseNoteRecoveryEnvelope(raw: string | null | undefined): NoteRecoveryEnvelope | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const data = JSON.parse(raw) as Partial<NoteRecoveryEnvelope> | null;
    if (!data || data.version !== 1) return null;
    if (typeof data.notebookId !== 'string' || !data.notebookId) return null;
    if (!Array.isArray(data.notes) || !Array.isArray(data.excerpts)) return null;
    if (!Array.isArray(data.sourceArchive) || !Array.isArray(data.sourceLineage)) return null;
    if (typeof data.seq !== 'number' || !Number.isFinite(data.seq)) return null;
    if (typeof data.savedAt !== 'number' || !Number.isFinite(data.savedAt)) return null;
    return {
      version: 1,
      notebookId: data.notebookId,
      seq: data.seq,
      savedAt: data.savedAt,
      baseFingerprint: typeof data.baseFingerprint === 'string' ? data.baseFingerprint : '',
      pendingFingerprint:
        typeof data.pendingFingerprint === 'string' ? data.pendingFingerprint : '',
      notes: data.notes,
      excerpts: data.excerpts,
      sourceArchive: data.sourceArchive,
      sourceLineage: data.sourceLineage,
    };
  } catch {
    return null;
  }
}

export function applyNoteRecovery(
  saved: WorkspaceState,
  raw: string | null | undefined,
  notebookId: string,
): { ws: WorkspaceState; recovered: boolean; reason: string; envelope: NoteRecoveryEnvelope | null } {
  const envelope = parseNoteRecoveryEnvelope(raw);
  if (!envelope) return { ws: saved, recovered: false, reason: 'none_or_corrupt', envelope: null };
  if (envelope.notebookId !== notebookId) {
    return { ws: saved, recovered: false, reason: 'notebook_mismatch', envelope };
  }
  const savedFingerprint = noteStateFingerprint(saved);
  const pendingFingerprint = noteStateFingerprint(envelope);
  if (savedFingerprint === pendingFingerprint) {
    return { ws: saved, recovered: false, reason: 'already_saved', envelope };
  }
  if (envelope.baseFingerprint && savedFingerprint !== envelope.baseFingerprint) {
    return { ws: saved, recovered: false, reason: 'superseded', envelope };
  }
  const recoveredWs: WorkspaceState = {
    ...saved,
    notes: envelope.notes,
    excerpts: normalizeExcerptOrder(envelope.excerpts).slice(0, 60),
    sourceArchive: envelope.sourceArchive,
    sourceLineage: envelope.sourceLineage,
    noteStateVersion: (saved.noteStateVersion ?? 1) + 1,
  };
  return { ws: recoveredWs, recovered: true, reason: 'recovered', envelope };
}

// —— 7. 展示用身份与源版本辅助 ——

export function noteEntryIdentityVisible(entry: NoteEntry): string {
  if (entry.kind === 'handwritten') return '用户手写';
  if (entry.kind === 'citation') return '原文引文 · 非 AI';
  if (entry.kind === 'hypothesis') return entry.hypothesis?.isHypothesis === false ? '受控计算快照' : '假设推演 · 受控计算';
  return entry.generation?.label ?? generationLabel(entry.provenance);
}

export function sourceRefFromAnchorDoc(
  doc: Doc,
  notebookId: string,
  start: number,
  end: number,
  quote: string,
  options: Omit<SourceRefOptions, 'anchor' | 'quote'> = {},
): NoteSourceRef {
  const anchor = createSourceAnchor(doc, notebookId, start, end);
  return sourceRefFromDoc(doc, notebookId, {
    ...options,
    anchor,
    quote: options.snapshotText ?? quote,
  });
}

export function makeSelectionChunkRef(
  doc: Doc,
  chunk: Chunk | undefined,
  notebookId: string,
  text: string,
  paragraphNo?: number | null,
  anchor?: SourceAnchorRef | null,
  now = Date.now(),
): NoteSourceRef {
  return sourceRefFromDoc(doc, notebookId, {
    chunkId: chunk?.id ?? null,
    paragraphNo: paragraphNo ?? undefined,
    locator: chunk?.heading,
    anchor: anchor ?? null,
    quote: text,
    snapshotText: text,
    capturedAt: now,
  });
}

export interface DeductionCaptureInput {
  isHypothesis: boolean;
  conditionText: string;
  originalText: string;
  hypothesisText: string;
  calculatorVersion: string;
  originalSnapshot?: FreqDeduceSnapshot;
  hypothesisSnapshot?: FreqDeduceSnapshot | null;
  sourceDocId: string;
  sourceDocTitle: string;
  sourceRevisionId: string;
  sourceRevisionNo?: number;
  sourceDocType?: Doc['type'];
  sourceRef?: NoteSourceRef | null;
  now?: number;
}

function normalizeSavedText(text: string): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

function uniqueSavedLines(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const clean = normalizeSavedText(item);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function savedEvidenceLabel(ev: ClaimEvidenceRef): string {
  const title = ev.docTitle || '资料';
  const suffix =
    ev.docType && !title.toLowerCase().endsWith(`.${ev.docType.toLowerCase()}`)
      ? `.${ev.docType}`
      : '';
  const version = typeof ev.revisionNo === 'number' ? `v${ev.revisionNo}` : 'v?';
  const locator = ev.locator ? ` · ${ev.locator}` : '';
  return `《${title}${suffix}》${version}${locator}`;
}

function savedEvidenceKey(ev: ClaimEvidenceRef): string {
  return [
    ev.docId,
    ev.index,
    ev.revisionNo ?? '',
    ev.anchor?.start ?? '',
    ev.anchor?.end ?? '',
    normalizeSavedText(ev.quote),
  ].join('|');
}

function sortSavedEvidence(list: ClaimEvidenceRef[]): ClaimEvidenceRef[] {
  return [...list].sort((a, b) => {
    const titleCmp = (a.docTitle || '').localeCompare(b.docTitle || '', 'zh-Hans-CN');
    if (titleCmp !== 0) return titleCmp;
    const revCmp = (a.revisionNo ?? 0) - (b.revisionNo ?? 0);
    if (revCmp !== 0) return revCmp;
    const locCmp = (a.locator || '').localeCompare(b.locator || '', 'zh-Hans-CN');
    if (locCmp !== 0) return locCmp;
    return normalizeSavedText(a.quote).localeCompare(normalizeSavedText(b.quote), 'zh-Hans-CN');
  });
}

function collectSavedEvidence(verification: TurnVerification): ClaimEvidenceRef[] {
  const seen = new Set<string>();
  const out: ClaimEvidenceRef[] = [];
  for (const item of verification.items) {
    for (const ev of [...item.evidence, ...item.conflictEvidence]) {
      const key = savedEvidenceKey(ev);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(ev);
    }
  }
  return sortSavedEvidence(out);
}

function savedGaps(verification: TurnVerification): { missing: string[]; fixes: string[] } {
  const missing = uniqueSavedLines([
    ...(verification.missing ?? []),
    ...verification.items.flatMap((item) => item.missing),
  ]);
  const fixes = uniqueSavedLines([
    ...(verification.howToFix ?? []),
    ...verification.items.flatMap((item) => item.howToFix),
  ]);
  return { missing, fixes };
}

function appendSavedGaps(lines: string[], verification: TurnVerification): void {
  const { missing, fixes } = savedGaps(verification);
  if (missing.length > 0) lines.push(`缺口：${missing.join('；')}`);
  if (fixes.length > 0) lines.push(`补齐：${fixes.join('；')}`);
}

function localVisibleConclusionLines(
  local: {
    summary?: string;
    clues?: string[];
    lines?: Array<{ label?: string; text: string }>;
    revealLines?: Array<{ label?: string; text: string }>;
  },
  options: { think: boolean; revealed: boolean },
): string[] {
  const lines: string[] = [];
  if (options.think) {
    for (const clue of local.clues ?? []) {
      const clean = normalizeSavedText(clue);
      if (clean) lines.push(`线索：${clean}`);
    }
    const visibleLineTexts = uniqueSavedLines((local.lines ?? []).map((line) => line.text));
    for (const text of visibleLineTexts) lines.push(text);
    if (options.revealed) {
      for (const text of uniqueSavedLines((local.revealLines ?? []).map((line) => line.text))) {
        if (!visibleLineTexts.includes(text)) lines.push(`参考要点（已揭示）：${text}`);
      }
    }
    return lines;
  }
  return uniqueSavedLines([
    local.summary ?? '',
    ...(local.lines ?? []).map((line) => line.text),
  ]);
}

function formatConflictSavedText(verification: TurnVerification): string {
  const lines = [
    '【证据冲突 · 待核】',
    '状态：已勾选资料对同一问题给出了相反或互不一致的原句，当前不能给出单边结论。',
  ];
  const sides = collectSavedEvidence(verification);
  if (sides.length > 0) {
    lines.push('待核原句：');
    sides.forEach((ev, index) => {
      lines.push(
        `${index + 1}. ${savedEvidenceLabel(ev)}：“${normalizeSavedText(ev.quote)}”`,
      );
    });
  }
  appendSavedGaps(lines, verification);
  return lines.join('\n');
}

function formatWithdrawnSavedText(verification: TurnVerification): string {
  const lines = [
    '【已撤回 · 不作答】',
    '状态：逐句核验未通过，已撤回的内容不能作为结论。',
  ];
  const withdrawnTexts = uniqueSavedLines(
    verification.items
      .filter((item) => item.status === 'withdrawn')
      .map((item) => item.text),
  );
  if (withdrawnTexts.length > 0) {
    lines.push(`撤回原文：${withdrawnTexts.join('；')}`);
  }
  const sides = collectSavedEvidence(verification);
  if (sides.length > 0) {
    lines.push('相关原文：');
    sides.forEach((ev, index) => {
      lines.push(
        `${index + 1}. ${savedEvidenceLabel(ev)}：“${normalizeSavedText(ev.quote)}”`,
      );
    });
  }
  appendSavedGaps(lines, verification);
  return lines.join('\n');
}

function formatCheckingSavedText(
  verification: TurnVerification,
  partialAnswer: string,
): string {
  const lines = [
    '【核对中 · 暂不作答】',
    '状态：逐句核验尚未完成，以下内容保留待核。',
  ];
  const cleanPartial = normalizeSavedText(partialAnswer);
  if (cleanPartial) lines.push(`待核原文：${cleanPartial}`);
  const sides = collectSavedEvidence(verification);
  if (sides.length > 0) {
    lines.push('待核出处：');
    sides.forEach((ev, index) => {
      lines.push(
        `${index + 1}. ${savedEvidenceLabel(ev)}：“${normalizeSavedText(ev.quote)}”`,
      );
    });
  }
  appendSavedGaps(lines, verification);
  return lines.join('\n');
}

function formatVerifiedSavedText(
  turn: {
    answer?: string;
    qaMode?: string;
    revealed?: boolean;
    localAnswer?: {
      mode?: string;
      summary?: string;
      clues?: string[];
      lines?: Array<{ label?: string; text: string }>;
      revealLines?: Array<{ label?: string; text: string }>;
    };
  },
  verification: TurnVerification,
): string {
  const local = turn.localAnswer;
  const isThink = local?.mode === 'think' || turn.qaMode === 'think';
  let bodyLines: string[] = [];
  if (local) {
    bodyLines = localVisibleConclusionLines(local, {
      think: isThink,
      revealed: Boolean(turn.revealed),
    });
  } else if ((turn.answer ?? '').trim()) {
    bodyLines = [turn.answer!.trim()];
  }
  if (bodyLines.length === 0) {
    bodyLines = uniqueSavedLines(
      verification.items
        .filter((item) => item.status === 'verified')
        .map((item) => item.text),
    );
  }
  const header = isThink
    ? turn.revealed
      ? '【先让我想 · 已核验可见原句】'
      : '【先让我想 · 已核验可见原句 · 参考要点未揭示】'
    : '【已核验】';
  const lines = [header, ...bodyLines];
  if (isThink && !turn.revealed) {
    lines.push('说明：参考要点尚未揭示，未随保存写入。');
  }
  const evidence = collectSavedEvidence(verification);
  const labels = uniqueSavedLines(evidence.map(savedEvidenceLabel));
  if (labels.length > 0) lines.push(`依据：${labels.join('；')}`);
  return lines.join('\n');
}

function formatThresholdValue(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(6)));
}

function savedRatioChange(label: string, from: number | null, to: number | null, toText: string): string {
  if (to === null) return `${label}为条件未定义`;
  if (from === null) return `${label}变为 ${toText}`;
  if (to > from) return `${label}升到 ${toText}`;
  if (to < from) return `${label}降到 ${toText}`;
  return `${label}保持 ${toText} 不变`;
}

function savedCountChange(label: string, from: number, to: number, unit: string): string {
  if (to > from) return `${label}从 ${from}${unit}增到 ${to}${unit}`;
  if (to < from) return `${label}从 ${from}${unit}减到 ${to}${unit}`;
  return `${label}保持 ${from}${unit} 不变`;
}

function formatFreqConclusionSavedText(turn: {
  question?: string;
  freqDeduce?: QaFreqDeduceState;
  verification?: TurnVerification;
}, calculationTitle = '受控计算 · 非 AI 生成（受控计算结论卡）'): string | null {
  const freq = turn.freqDeduce;
  if (!freq || freq.status !== 'ready') return null;
  const resolved = resolveQuestionFreqDeduce(freq);
  if (resolved.status !== 'ready') return null;
  const source = resolved.source;
  const change = parseThresholdChange(turn.question ?? '', source);
  if (!change) return null;
  const from = computeFreqMetrics(source, change.from);
  const to = computeFreqMetrics(source, change.to);
  const unit = source.unit ? ` ${source.unit}` : '';
  const conclusion = `${savedRatioChange(
    '命中率',
    from.precision,
    to.precision,
    to.precisionText,
  )}，${savedRatioChange('召回率', from.recall, to.recall, to.recallText)}。`;
  const cost = `${savedCountChange('误报', from.fp, to.fp, unit)}，${savedCountChange(
    '漏提醒',
    from.missed,
    to.missed,
    unit,
  )}。`;
  const lines = [
    calculationTitle,
    conclusion,
    cost,
    `固定前提：其余 ${source.total}${unit}记录、${source.levelColumn}与真实情况都不变（门槛 ${formatThresholdValue(change.from)} → ${formatThresholdValue(change.to)}）。`,
  ];
  const evidence = turn.verification ? collectSavedEvidence(turn.verification) : [];
  const labels = uniqueSavedLines(evidence.map(savedEvidenceLabel));
  if (labels.length > 0) {
    lines.push(`来源引用：${labels.join('；')}`);
  } else {
    lines.push(`来源引用：《${source.docTitle}》${source.revisionNo ? `（v${source.revisionNo}）` : ''}`);
  }
  return lines.join('\n');
}

/** 文字和可回看的来源共用同一个可见范围。未揭示时不从模型回复或证据补写答案。 */
export function visibleAnswerItems(turn: {
  mode?: string; qaMode?: string; localAnswer?: { mode?: string };
  revealed?: boolean; verification?: TurnVerification;
}) {
  const items = turn.verification?.items ?? [];
  if (turn.mode !== 'live_ai' || turn.verification?.engine !== 'grounded-v2') return items;
  if ((turn.qaMode === 'think' || turn.localAnswer?.mode === 'think') && !turn.revealed) return [];
  return items.filter(item => item.status !== 'withdrawn' && item.status !== 'checking');
}

/** 快答「记进笔记」仅保留未被撤回且已写完的可见句及对应锚点；整条全撤回时禁用保存。 */
export function quickAnswerSavePayload(turn?: {
  mode?: string;
  answer?: string;
  hits?: Array<{ text: string }>;
  qaMode?: string;
  localAnswer?: { mode?: string };
  revealed?: boolean;
  verification?: TurnVerification;
}): { text: string; evidence: SourceAnchorRef[]; disabled: boolean } {
  if (!turn) return { text: '', evidence: [], disabled: true };
  if (turn.mode !== 'live_ai') {
    const offline = (turn.hits ?? []).slice(0, 3).map((h) => h.text).join('\n');
    return { text: offline, evidence: [], disabled: !offline };
  }
  if (turn.verification?.refusal) return { text: '', evidence: [], disabled: true };
  if (turn.verification?.engine === 'grounded-v2') {
    const kept = visibleAnswerItems(turn);
    if (!kept.length) return { text: '', evidence: [], disabled: true };
    const lines: string[] = [];
    let prev: number | undefined;
    let ordinal = 0;
    for (const item of kept) {
      const kind = item.block?.kind;
      if (prev === undefined || prev !== item.block?.line) {
        ordinal = kind === 'ol' ? ordinal + 1 : 0;
        lines.push(kind === 'ol' ? ordinal + '. ' : kind === 'ul' ? '• ' : '');
      }
      lines[lines.length - 1] += item.text;
      prev = item.block?.line;
    }
    const text = lines.join('\n').trim();
    const evidence = kept.flatMap((i) => i.evidence.flatMap((e) => (e.anchor ? [e.anchor] : [])));
    return { text, evidence, disabled: !text };
  }
  const text = (turn.answer ?? '').trim();
  const evidence = turn.verification?.items.flatMap((i) => i.evidence.flatMap((e) => (e.anchor ? [e.anchor] : []))) ?? [];
  return { text, evidence, disabled: !text };
}

function formatGroundedText(verification: TurnVerification): string {
  const lines: string[] = ['【AI 整理 · 请对照原文】'];
  let prev: number | undefined;
  let ordinal = 0;
  for (const item of verification.items) {
    const kind = item.block?.kind;
    if (prev === undefined || prev !== item.block?.line) {
      ordinal = kind === 'ol' ? ordinal + 1 : 0;
      lines.push(kind === 'ol' ? ordinal + '. ' : kind === 'ul' ? '• ' : '');
    }
    lines[lines.length - 1] += item.text;
    prev = item.block?.line;
  }
  if (lines.length === 1) lines.push('没有可保存的完整回答。');
  const byOccurrence = new Map<string, ClaimEvidenceRef>();
  for (const item of verification.items) {
    for (const ev of item.evidence) byOccurrence.set(savedEvidenceKey(ev), ev);
  }
  const evidence = [...byOccurrence.values()];
  if (evidence.length) lines.push('', '原句与出处');
  for (const ev of evidence) {
    const quote = ev.quote ? `“${ev.quote}”` : '原句待对照';
    lines.push(`[${ev.index}] ${savedEvidenceLabel(ev)} · ${quote}`);
  }
  return lines.join('\n');
}

export function makeAnswerTextFromTurn(turn: {
  answer?: string;
  question?: string;
  mode?: string;
  qaMode?: string;
  revealed?: boolean;
  verification?: TurnVerification;
  freqDeduce?: QaFreqDeduceState;
  localAnswer?: {
    format?: 'excerpts';
    note?: string;
    mode?: string;
    label?: string;
    summary?: string;
    clues?: string[];
    lines?: Array<{ label?: string; text: string }>;
    revealLines?: Array<{ label?: string; text: string }>;
  };
}, calculationTitle?: string): string {
  if (turn.mode === 'live_ai' && turn.verification?.engine === 'grounded-v2') {
    if ((turn.qaMode === 'think' || turn.localAnswer?.mode === 'think') && !turn.revealed) {
      const visible = localVisibleConclusionLines(turn.localAnswer ?? {}, { think: true, revealed: false });
      return ['【先让我想 · 参考要点未揭示】', ...visible].join('\n');
    }
    const kept = { ...turn.verification, items: visibleAnswerItems(turn) };
    const controlled = formatFreqConclusionSavedText({ ...turn, verification: kept }, calculationTitle);
    return [formatGroundedText(kept), controlled].filter(Boolean).join('\n\n');
  }
  const conclusionSaved = formatFreqConclusionSavedText(turn, calculationTitle);
  if (conclusionSaved) return conclusionSaved;
  const verification = turn.verification;
  if (
    verification &&
    (verification.items.length > 0 ||
      verification.counts.conflict +
        verification.counts.withdrawn +
        verification.counts.checking +
        verification.counts.verified >
        0)
  ) {
    const counts = verification.counts;
    if (counts.conflict > 0) {
      return formatConflictSavedText(verification);
    }
    const blocks: string[] = [];
    if (counts.withdrawn > 0) {
      blocks.push(formatWithdrawnSavedText(verification));
    } else if (counts.verified > 0) {
      blocks.push(formatVerifiedSavedText(turn, verification));
    }
    if (counts.checking > 0) {
      const pendingTexts = uniqueSavedLines(
        verification.items
          .filter((item) => item.status === 'checking')
          .map((item) => item.text),
      );
      const partial =
        pendingTexts.length > 0
          ? pendingTexts.join('；')
          : (turn.answer ?? '').trim() || turn.localAnswer?.summary || '';
      blocks.push(formatCheckingSavedText(verification, partial));
    }
    if (blocks.length > 0) return blocks.join('\n\n');
  }
  const direct = (turn.answer ?? '').trim();
  if (direct) return direct;
  const local = turn.localAnswer;
  if (!local) return '';
  const seen = new Set<string>();
  const lines: string[] = [];
  const add = (value: string, label?: string) => {
    const clean = normalizeSavedText(value);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    lines.push(label ? `${label}${clean}` : clean);
  };
  add(local.summary ?? '');
  const linesToSave = local.mode === 'think' && turn.revealed ? local.revealLines : local.lines;
  if (local.format === 'excerpts' && linesToSave?.length) {
    lines.push('【资料里最相关的原句】', local.note ?? '不一定直接回答问题。');
  }
  for (const line of linesToSave ?? []) add(line.text, line.label ? line.label + ' · ' : undefined);
  return lines.join('\n').trim();
}
