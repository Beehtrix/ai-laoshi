// R0-4 版本、任务与取消边界的纯契约辅助与持久化状态引擎
import type {
  Anchor,
  AnchorPosition,
  AnchorProjection,
  BoundaryRecord,
  BoundaryStamp,
  BoundaryWrite,
  CancelState,
  Claim,
  ClaimCitation,
  Job,
  JobKind,
  LineageRef,
  Query,
  ReadRange,
  Revision,
  Scope,
  ScopeRevisionRef,
  Source,
} from './types.ts';
import { BoundaryConflictError, NotebookStore, type BoundaryCommitResult } from './db.ts';

export { BoundaryConflictError };

export function isCancelledState(state: CancelState): boolean {
  return state === 'cancel_requested' || state === 'cancelled';
}

export function boundaryWrite<T extends BoundaryRecord>(
  collection: string,
  id: string,
  value: T,
): BoundaryWrite {
  return { collection, id, value };
}

export function lineageRef(
  stamp: BoundaryStamp,
  sourceId: string,
  revisionId: string,
  anchorIds: string[] = [],
): LineageRef {
  return {
    notebookId: stamp.notebookId,
    version: stamp.version,
    jobId: stamp.jobId,
    sourceId,
    revisionId,
    anchorIds: [...anchorIds],
  };
}

// —— Anchor 双向位置：position ↔ anchor，并校验修订范围与原文 ——
export function anchorToPosition(anchor: Anchor, revisionText?: string): AnchorPosition {
  if (!anchor || !anchor.revisionId) {
    throw new BoundaryConflictError('anchor_invalid', '锚点缺少修订标识');
  }
  if (anchor.start < 0 || anchor.end <= anchor.start) {
    throw new BoundaryConflictError('anchor_invalid', '锚点范围无效');
  }
  if (revisionText !== undefined) {
    if (anchor.end > revisionText.length) {
      throw new BoundaryConflictError('anchor_out_of_range', '锚点超出修订文本范围');
    }
    const actual = revisionText.slice(anchor.start, anchor.end);
    if (actual !== anchor.quote) {
      throw new BoundaryConflictError('anchor_drift', '锚点原文与修订内容不一致');
    }
  }
  return {
    notebookId: anchor.notebookId,
    sourceId: anchor.sourceId,
    revisionId: anchor.revisionId,
    start: anchor.start,
    end: anchor.end,
  };
}

export function positionToAnchor(
  stamp: BoundaryStamp,
  anchorId: string,
  position: AnchorPosition,
  revisionText: string,
  options: { createdAt?: number; context?: number; source?: Pick<Source, 'sourceId'> } = {},
): Anchor {
  if (!stamp || isCancelledState(stamp.cancelState)) {
    throw new BoundaryConflictError('cancelled', '已取消任务不能创建锚点');
  }
  if (position.notebookId !== stamp.notebookId) {
    throw new BoundaryConflictError('stamp_mismatch', '锚点学习本与任务不一致');
  }
  if (position.start < 0 || position.end <= position.start || position.end > revisionText.length) {
    throw new BoundaryConflictError('anchor_out_of_range', '锚点位置超出修订范围');
  }
  const context = options.context ?? 12;
  return {
    notebookId: stamp.notebookId,
    version: stamp.version,
    jobId: stamp.jobId,
    cancelState: stamp.cancelState,
    anchorId,
    sourceId: position.sourceId,
    revisionId: position.revisionId,
    start: position.start,
    end: position.end,
    quote: revisionText.slice(position.start, position.end),
    prefix:
      context > 0 ? revisionText.slice(Math.max(0, position.start - context), position.start) : '',
    suffix:
      context > 0 ? revisionText.slice(position.end, Math.min(revisionText.length, position.end + context)) : '',
    createdAt: options.createdAt ?? Date.now(),
  };
}

export function anchorProjection(anchor: Anchor): AnchorProjection {
  return {
    notebookId: anchor.notebookId,
    version: anchor.version,
    jobId: anchor.jobId,
    cancelState: anchor.cancelState,
    anchorId: anchor.anchorId,
    position: anchorToPosition(anchor),
    quote: anchor.quote,
  };
}

export function revisionRef(revision: Revision): ScopeRevisionRef {
  return {
    sourceId: revision.sourceId,
    revisionId: revision.revisionId,
    revisionNo: revision.revisionNo,
  };
}

// —— 提问快照：Scope/Query/Claim ——
export function createScopeSnapshot(
  stamp: BoundaryStamp,
  scopeId: string,
  docIds: string[],
  revisions: ScopeRevisionRef[],
  now = Date.now(),
  readRanges: ReadRange[] = [],
): Scope {
  return {
    ...stamp,
    scopeId,
    docIds: [...new Set(docIds)],
    revisions: revisions.map((item) => ({ ...item })),
    readRanges: (readRanges ?? []).map((item) => ({ ...item })),
    createdAt: now,
  };
}

export function createQuerySnapshot(
  stamp: BoundaryStamp,
  queryId: string,
  text: string,
  scope: Scope,
  now = Date.now(),
  options: { originalText?: string; rewritten?: boolean } = {},
): Query {
  const trimmed = text.trim();
  if (!trimmed) throw new BoundaryConflictError('query_empty', '提问不能为空');
  if (scope.notebookId !== stamp.notebookId) {
    throw new BoundaryConflictError('stamp_mismatch', '提问快照与范围学习本不一致');
  }
  return {
    ...stamp,
    queryId,
    scopeId: scope.scopeId,
    text: trimmed,
    ...(options.originalText !== undefined ? { originalText: options.originalText } : {}),
    ...(options.rewritten !== undefined ? { rewritten: options.rewritten } : {}),
    scope: {
      ...scope,
      docIds: [...scope.docIds],
      revisions: scope.revisions.map((item) => ({ ...item })),
      readRanges: (scope.readRanges ?? []).map((item) => ({ ...item })),
    },
    createdAt: now,
  };
}

export function createClaimSnapshot(
  stamp: BoundaryStamp,
  claimId: string,
  query: Query,
  text: string,
  citations: ClaimCitation[],
  provenance: Claim['provenance'],
  now = Date.now(),
): Claim {
  if (query.notebookId !== stamp.notebookId || query.version !== stamp.version) {
    throw new BoundaryConflictError('stamp_mismatch', '结论快照与提问版本不一致');
  }
  return {
    ...stamp,
    claimId,
    queryId: query.queryId,
    text,
    citations: citations.map((item) => ({ ...item })),
    provenance,
    createdAt: now,
  };
}

export interface BoundaryExpectation {
  notebookId: string;
  version: number;
  jobId: string;
  cancelState?: CancelState;
}

export function acceptBoundaryMessage(
  message: BoundaryStamp,
  expected: BoundaryExpectation,
  currentVersion: number,
): boolean {
  if (!message || !expected) return false;
  if (isCancelledState(message.cancelState)) return false;
  if (expected.cancelState && isCancelledState(expected.cancelState)) return false;
  if (message.notebookId !== expected.notebookId) return false;
  if (message.jobId !== expected.jobId) return false;
  if (message.version !== expected.version) return false;
  if (currentVersion !== expected.version) return false;
  return true;
}

export class BoundaryEngine {
  private readonly store: NotebookStore;

  constructor(store: NotebookStore) {
    this.store = store;
  }

  async switchNotebook(id: string): Promise<{ version: number; switchSeq: number }> {
    const { meta } = await this.store.switchBoundaryNotebook(id);
    return { version: meta.version, switchSeq: meta.switchSeq };
  }

  async getActiveNotebookId(): Promise<string> {
    return this.store.getActiveNotebookId();
  }

  async getMeta(notebookId?: string) {
    return this.store.getBoundaryMeta(notebookId);
  }

  async beginJob(input: {
    notebookId?: string;
    kind: JobKind;
    requestKey?: string;
    jobId?: string;
    now?: number;
  }): Promise<{ job: Job; deduplicated: boolean }> {
    const notebookId = input.notebookId ?? (await this.store.getActiveNotebookId());
    const meta = await this.store.getBoundaryMeta(notebookId);
    const now = input.now ?? Date.now();
    const jobId =
      input.jobId ?? `job-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const job: Job = {
      notebookId,
      version: meta.version,
      jobId,
      cancelState: 'active',
      kind: input.kind,
      status: 'running',
      ...(input.requestKey ? { requestKey: input.requestKey } : {}),
      createdAt: now,
      updatedAt: now,
    };
    return this.store.createBoundaryJob(job);
  }

  async cancelJob(notebookId: string, jobId: string): Promise<Job> {
    return this.store.cancelBoundaryJob(notebookId, jobId);
  }

  async commitJob(job: Job, writes: BoundaryWrite[], result?: unknown): Promise<BoundaryCommitResult> {
    try {
      return await this.store.commitBoundaryJob({ job, writes, result });
    } catch (err) {
      if (!(err instanceof BoundaryConflictError)) {
        try {
          await this.store.failBoundaryJob(
            job.notebookId,
            job.jobId,
            err instanceof Error ? err.message : String(err),
          );
        } catch {
          // 标记失败本身失败时保留原始异常
        }
      }
      throw err;
    }
  }

  async getJob(notebookId: string, jobId: string): Promise<Job | undefined> {
    return this.store.getBoundaryJob(notebookId, jobId);
  }

  async listJobs(notebookId?: string): Promise<Job[]> {
    return this.store.listBoundaryJobs(notebookId);
  }

  async getRecord<T = BoundaryRecord>(
    collection: string,
    id: string,
    notebookId?: string,
  ): Promise<T | undefined> {
    return this.store.getBoundaryRecord<T>(collection, id, notebookId);
  }

  async listRecords<T = BoundaryRecord>(collection: string, notebookId?: string): Promise<T[]> {
    return this.store.listBoundaryRecords<T>(collection, notebookId);
  }
}
