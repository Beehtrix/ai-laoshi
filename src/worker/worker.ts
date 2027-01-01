// 独立 Web Worker：文档解析、切块、索引与检索重算（按学习本隔离索引，带任务/版本/取消边界）
import { ingestDocument } from './parser';
import { NotebookBm25Index } from './indexer';
import { isCancelledState } from '../lib/boundary';
import type { WorkerBoundary, WorkerRequest, WorkerResponse, WorkerResponseMeta } from './protocol';

const index = new NotebookBm25Index();
const cancelledJobs = new Set<string>();
const latestVersions = new Map<string, number>();

const jobKey = (notebookId: string, jobId: string) => `${notebookId}::${jobId}`;

function buildMeta(boundary: WorkerBoundary, extra: Partial<WorkerResponseMeta> = {}): WorkerResponseMeta {
  return {
    notebookId: boundary.notebookId,
    version: boundary.version,
    jobId: boundary.jobId,
    cancelState: boundary.cancelState,
    ...extra,
  };
}

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: WorkerResponse) => void;
};

ctx.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  const boundary = req.payload;
  const meta = buildMeta(boundary);
  try {
    if (req.type === 'cancel') {
      cancelledJobs.add(jobKey(boundary.notebookId, boundary.jobId));
      ctx.postMessage({
        id: req.id,
        ok: true,
        data: { cancelled: true },
        meta: buildMeta({ ...boundary, cancelState: 'cancelled' }, { cancelled: true }),
      });
      return;
    }
    if (
      isCancelledState(boundary.cancelState) ||
      cancelledJobs.has(jobKey(boundary.notebookId, boundary.jobId))
    ) {
      ctx.postMessage({
        id: req.id,
        ok: false,
        error: 'cancelled',
        meta: buildMeta({ ...boundary, cancelState: 'cancelled' }, { cancelled: true }),
      });
      return;
    }
    const latest = latestVersions.get(boundary.notebookId);
    if (latest !== undefined && boundary.version < latest) {
      ctx.postMessage({
        id: req.id,
        ok: false,
        error: 'stale_version',
        meta: buildMeta(boundary, { stale: true }),
      });
      return;
    }
    if (latest === undefined || boundary.version > latest) {
      latestVersions.set(boundary.notebookId, boundary.version);
    }

    let data: unknown = null;
    switch (req.type) {
      case 'ingest': {
        const result = await ingestDocument(
          req.payload.docId,
          req.payload.title,
          req.payload.docType,
          req.payload.data,
        );
        if (cancelledJobs.has(jobKey(boundary.notebookId, boundary.jobId))) {
          ctx.postMessage({
            id: req.id,
            ok: false,
            error: 'cancelled',
            meta: buildMeta({ ...boundary, cancelState: 'cancelled' }, { cancelled: true }),
          });
          return;
        }
        data = result;
        break;
      }
      case 'indexAdd':
        index.addDoc(boundary.notebookId, req.payload.docId, req.payload.chunks);
        data = { ok: true };
        break;
      case 'indexRemove':
        index.removeDoc(boundary.notebookId, req.payload.docId);
        data = { ok: true };
        break;
      case 'indexRemoveNotebook':
        index.removeNotebook(boundary.notebookId);
        data = { ok: true };
        break;
      case 'search':
        data = index.searchDetailed(
          boundary.notebookId,
          req.payload.query,
          req.payload.docIds,
          req.payload.k,
        );
        break;
    }
    ctx.postMessage({ id: req.id, ok: true, data, meta });
  } catch (err) {
    const message = err instanceof Error ? err.message : '处理资料时出错';
    ctx.postMessage({ id: req.id, ok: false, error: message, meta });
  }
};
