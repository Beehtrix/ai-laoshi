// R3-1 提问范围冻结：发送瞬间保存学习本、勾选来源、修订与已读范围，并汇总未读提示
import { createQuerySnapshot, createScopeSnapshot } from './boundary.ts';
import { resolveFollowUp, type FollowUpResolution } from './queryRewrite.ts';
import { sourceRevisionOf } from './sourceAnchor.ts';
import type {
  BoundaryStamp,
  Doc,
  QaScopeSummary,
  Query,
  ReadRange,
  Scope,
  ScopeRevisionRef,
} from './types.ts';

function rangeKey(range: { sourceId: string; revisionId: string }): string {
  return `${range.sourceId}\u0000${range.revisionId}`;
}

function isValidRange(range: ReadRange): boolean {
  return Boolean(
    range &&
      typeof range.sourceId === 'string' &&
      range.sourceId.length > 0 &&
      typeof range.revisionId === 'string' &&
      range.revisionId.length > 0 &&
      Number.isInteger(range.start) &&
      Number.isInteger(range.end) &&
      range.start >= 0 &&
      range.end > range.start,
  );
}

export function normalizeReadRanges(ranges: ReadRange[] | undefined): ReadRange[] {
  const valid = (Array.isArray(ranges) ? ranges : [])
    .filter(isValidRange)
    .map((range) => ({
      sourceId: range.sourceId,
      revisionId: range.revisionId,
      start: range.start,
      end: range.end,
    }));
  valid.sort(
    (a, b) =>
      a.sourceId.localeCompare(b.sourceId) ||
      a.revisionId.localeCompare(b.revisionId) ||
      a.start - b.start ||
      a.end - b.end,
  );
  const merged: ReadRange[] = [];
  for (const range of valid) {
    const last = merged[merged.length - 1];
    if (last && rangeKey(last) === rangeKey(range) && range.start <= last.end) {
      if (range.end > last.end) last.end = range.end;
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

export function isRangeCovered(ranges: ReadRange[] | undefined, target: ReadRange): boolean {
  if (!isValidRange(target) || !Array.isArray(ranges)) return false;
  const key = rangeKey(target);
  const relevant = ranges
    .filter((range) => isValidRange(range) && rangeKey(range) === key)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  let cursor = target.start;
  for (const range of relevant) {
    if (range.end <= cursor) continue;
    if (range.start > cursor) break;
    cursor = Math.max(cursor, range.end);
    if (cursor >= target.end) return true;
  }
  return false;
}

function clipIncomingRange(range: ReadRange, maxLength?: number): ReadRange | null {
  if (
    !range ||
    typeof range.sourceId !== 'string' ||
    range.sourceId.length === 0 ||
    typeof range.revisionId !== 'string' ||
    range.revisionId.length === 0 ||
    !Number.isInteger(range.start) ||
    !Number.isInteger(range.end) ||
    range.end <= range.start
  ) {
    return null;
  }
  let start = Math.max(0, range.start);
  let end = range.end;
  if (typeof maxLength === 'number' && Number.isFinite(maxLength)) {
    const max = Math.max(0, Math.floor(maxLength));
    start = Math.min(start, max);
    end = Math.min(end, max);
  }
  if (end <= start) return null;
  return { sourceId: range.sourceId, revisionId: range.revisionId, start, end };
}

export function mergeReadRange(
  ranges: ReadRange[] | undefined,
  next: ReadRange,
  maxLength?: number,
): ReadRange[] {
  const current = Array.isArray(ranges) ? ranges : [];
  const clipped = clipIncomingRange(next, maxLength);
  if (!clipped) return current;
  if (isRangeCovered(current, clipped)) return current;
  return normalizeReadRanges([...current, clipped]);
}

export function mergeReadRanges(
  ranges: ReadRange[] | undefined,
  additions: ReadRange[],
  maxLength?: number,
): ReadRange[] {
  const current = Array.isArray(ranges) ? ranges : [];
  let changed = false;
  const accepted: ReadRange[] = [];
  for (const addition of additions ?? []) {
    const clipped = clipIncomingRange(addition, maxLength);
    if (!clipped) continue;
    if (!isRangeCovered(current, clipped)) {
      changed = true;
      accepted.push(clipped);
    }
  }
  if (!changed) return current;
  return normalizeReadRanges([...current, ...accepted]);
}

export function rangesForRevision(
  ranges: ReadRange[] | undefined,
  sourceId: string,
  revisionId: string,
): ReadRange[] {
  return normalizeReadRanges(ranges).filter(
    (range) => range.sourceId === sourceId && range.revisionId === revisionId,
  );
}

function fullyCovered(ranges: ReadRange[], charCount: number): boolean {
  if (charCount <= 0) return true;
  const merged = normalizeReadRanges(ranges);
  let cursor = 0;
  for (const range of merged) {
    if (range.start > cursor) break;
    cursor = Math.max(cursor, range.end);
    if (cursor >= charCount) return true;
  }
  return cursor >= charCount;
}

export function summarizeReading(
  revisions: ScopeRevisionRef[],
  readRanges: ReadRange[] | undefined,
): QaScopeSummary {
  const normalized = normalizeReadRanges(readRanges);
  const unreadSourceIds: string[] = [];
  const partialSourceIds: string[] = [];
  const readSourceIds: string[] = [];
  const unreadTitles: string[] = [];
  const partialTitles: string[] = [];
  for (const revision of revisions ?? []) {
    const relevant = normalized.filter(
      (range) =>
        range.sourceId === revision.sourceId && range.revisionId === revision.revisionId,
    );
    const title = revision.title?.trim() || revision.sourceId;
    if (revision.charCount === 0) {
      readSourceIds.push(revision.sourceId);
      continue;
    }
    if (relevant.length === 0) {
      unreadSourceIds.push(revision.sourceId);
      unreadTitles.push(title);
      continue;
    }
    const charCount =
      typeof revision.charCount === 'number' && Number.isFinite(revision.charCount)
        ? Math.max(0, Math.floor(revision.charCount))
        : Math.max(...relevant.map((range) => range.end));
    if (fullyCovered(relevant, charCount)) {
      readSourceIds.push(revision.sourceId);
    } else {
      partialSourceIds.push(revision.sourceId);
      partialTitles.push(title);
    }
  }
  return {
    checkedCount: revisions.length,
    readCount: readSourceIds.length,
    unreadCount: unreadSourceIds.length,
    partialCount: partialSourceIds.length,
    incompleteCount: unreadSourceIds.length + partialSourceIds.length,
    unreadSourceIds,
    partialSourceIds,
    readSourceIds,
    unreadTitles,
    partialTitles,
  };
}

export function summarizeScopeReading(scope: Scope): QaScopeSummary {
  return summarizeReading(scope.revisions ?? [], scope.readRanges ?? []);
}

export function buildScopeRevisions(docs: Doc[], docIds: string[]): ScopeRevisionRef[] {
  const docMap = new Map(docs.map((doc) => [doc.id, doc]));
  const seen = new Set<string>();
  const revisions: ScopeRevisionRef[] = [];
  for (const docId of docIds ?? []) {
    if (seen.has(docId)) continue;
    seen.add(docId);
    const doc = docMap.get(docId);
    if (!doc) continue;
    const revision = sourceRevisionOf(doc);
    revisions.push({
      sourceId: doc.id,
      revisionId: revision.revisionId,
      revisionNo: revision.revisionNo,
      title: doc.title,
      docType: doc.type,
      charCount: doc.readerText.length,
    });
  }
  return revisions;
}

export function summarizeCurrentReading(
  docs: Doc[],
  checkedDocIds: string[],
  readRanges: ReadRange[] | undefined,
): QaScopeSummary {
  return summarizeReading(buildScopeRevisions(docs, checkedDocIds), readRanges);
}

// 阅读器可见块换算为修订内的字符区间：区间覆盖到下一块起点或文末，避免块间换行造成“永远未读”
export function readRangeForBlock(doc: Doc, blockIndex: number): ReadRange | null {
  const block = doc.blocks[blockIndex];
  if (!block || block.end <= block.start) return null;
  const revision = sourceRevisionOf(doc);
  const next = doc.blocks[blockIndex + 1];
  const end = next ? Math.max(block.end, next.start) : doc.readerText.length;
  const clippedEnd = Math.min(end, doc.readerText.length);
  if (clippedEnd <= block.start) return null;
  return {
    sourceId: doc.id,
    revisionId: revision.revisionId,
    start: block.start,
    end: clippedEnd,
  };
}

export interface FreezeQuestionInput {
  notebookId: string;
  jobId?: string;
  version?: number;
  docIds: string[];
  docs: Doc[];
  readRanges?: ReadRange[];
  question: string;
  previousQuestions?: string[];
  now?: number;
  scopeId?: string;
  queryId?: string;
}

export interface FrozenQuestion {
  stamp: BoundaryStamp;
  scope: Scope;
  query: Query;
  followUp: FollowUpResolution;
  resolvedQuestion: string;
  summary: QaScopeSummary;
}

let freezeSeq = 0;

function nextFreezeId(prefix: string, now: number): string {
  freezeSeq += 1;
  return `${prefix}-${now.toString(36)}-${freezeSeq.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 6)}`;
}

// 发送瞬间冻结：复制学习本、勾选来源、修订与匹配当前修订的已读范围，后续勾选变化不影响本次提问
export function freezeQuestionScope(input: FreezeQuestionInput): FrozenQuestion {
  const now = typeof input.now === 'number' ? input.now : Date.now();
  const docs = Array.isArray(input.docs) ? input.docs : [];
  const docMap = new Map(docs.map((doc) => [doc.id, doc]));
  const seen = new Set<string>();
  const chosenDocs: Doc[] = [];
  const docIds: string[] = [];
  for (const id of input.docIds ?? []) {
    if (seen.has(id)) continue;
    seen.add(id);
    const doc = docMap.get(id);
    if (!doc) continue;
    chosenDocs.push(doc);
    docIds.push(id);
  }
  const revisions: ScopeRevisionRef[] = chosenDocs.map((doc) => {
    const revision = sourceRevisionOf(doc);
    return {
      sourceId: doc.id,
      revisionId: revision.revisionId,
      revisionNo: revision.revisionNo,
      title: doc.title,
      docType: doc.type,
      charCount: doc.readerText.length,
    };
  });
  const lengths = new Map<string, number>();
  for (const doc of chosenDocs) {
    const revision = sourceRevisionOf(doc);
    lengths.set(`${doc.id}\u0000${revision.revisionId}`, doc.readerText.length);
  }
  const snapshotRanges = normalizeReadRanges(
    (input.readRanges ?? [])
      .filter((range) => lengths.has(rangeKey(range)))
      .map((range) => {
        const max = lengths.get(rangeKey(range)) as number;
        return {
          sourceId: range.sourceId,
          revisionId: range.revisionId,
          start: Math.min(range.start, max),
          end: Math.min(range.end, max),
        };
      })
      .filter((range) => range.end > range.start),
  );

  const stamp: BoundaryStamp = {
    notebookId: input.notebookId,
    version: typeof input.version === 'number' ? input.version : 0,
    jobId: input.jobId ?? nextFreezeId('job', now),
    cancelState: 'active',
  };
  const scope = createScopeSnapshot(
    stamp,
    input.scopeId ?? nextFreezeId('scope', now),
    docIds,
    revisions,
    now,
    snapshotRanges,
  );
  const followUp = resolveFollowUp(input.question, input.previousQuestions ?? []);
  const query = createQuerySnapshot(
    stamp,
    input.queryId ?? nextFreezeId('query', now),
    followUp.resolved,
    scope,
    now,
    { originalText: followUp.original, rewritten: followUp.rewritten },
  );
  return {
    stamp,
    scope,
    query,
    followUp,
    resolvedQuestion: query.text,
    summary: summarizeReading(revisions, snapshotRanges),
  };
}
