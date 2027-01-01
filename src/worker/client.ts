import type { Chunk, DocType, SearchHit, SearchResponse } from '../lib/types';
import type { IngestResult, WorkerBoundary, WorkerRequest, WorkerResponse } from './protocol';

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

export class XunyeWorkerClient {
  private worker?: Worker;
  private seq = 1;
  // 脚本可能在第一个请求发出前就加载失败，这时没有等待项可拒绝，后面的请求会一直等
  private dead = false;
  private pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (reason: Error) => void;
      boundary: WorkerBoundary;
    }
  >();

  constructor() {
    try {
      this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    } catch {
      this.dead = true;
      return;
    }
    this.worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      const msg = ev.data;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      const meta = msg.meta;
      if (
        meta &&
        (meta.notebookId !== entry.boundary.notebookId ||
          meta.version !== entry.boundary.version ||
          meta.jobId !== entry.boundary.jobId)
      ) {
        entry.reject(new Error('stale_worker_message'));
        return;
      }
      if (msg.ok) entry.resolve(msg.data);
      else entry.reject(new Error(msg.error));
    };
    this.worker.onerror = () => {
      this.dead = true;
      for (const [, entry] of this.pending) entry.reject(new Error('后台解析线程出错'));
      this.pending.clear();
    };
  }

  private call<T>(
    boundary: WorkerBoundary,
    req: DistributiveOmit<WorkerRequest, 'id'>,
    transfer: Transferable[] = [],
  ): Promise<T> {
    const id = this.seq++;
    if (this.dead) return Promise.reject(new Error('后台解析线程没有启动'));
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        boundary,
      });
      this.worker!.postMessage({ ...req, id } as WorkerRequest, transfer);
    });
  }

  ingest(
    boundary: WorkerBoundary,
    docId: string,
    title: string,
    docType: DocType,
    data: string | ArrayBuffer,
  ): Promise<IngestResult> {
    const transfer = data instanceof ArrayBuffer ? [data] : [];
    return this.call<IngestResult>(
      boundary,
      { type: 'ingest', payload: { ...boundary, docId, title, docType, data } },
      transfer,
    );
  }

  indexAdd(
    boundary: WorkerBoundary,
    docId: string,
    chunks: Chunk[],
  ): Promise<{ ok: boolean }> {
    return this.call(boundary, { type: 'indexAdd', payload: { ...boundary, docId, chunks } });
  }

  indexRemove(boundary: WorkerBoundary, docId: string): Promise<{ ok: boolean }> {
    return this.call(boundary, { type: 'indexRemove', payload: { ...boundary, docId } });
  }

  indexRemoveNotebook(boundary: WorkerBoundary): Promise<{ ok: boolean }> {
    return this.call(boundary, { type: 'indexRemoveNotebook', payload: { ...boundary } });
  }

  cancelJob(boundary: WorkerBoundary): Promise<{ cancelled: boolean }> {
    return this.call(boundary, {
      type: 'cancel',
      payload: { ...boundary, cancelState: 'cancelled' },
    });
  }

  searchDetailed(
    boundary: WorkerBoundary,
    query: string,
    docIds: string[],
    k = 8,
  ): Promise<SearchResponse> {
    return this.call<SearchResponse>(boundary, {
      type: 'search',
      payload: { ...boundary, query, docIds, k },
    });
  }

  async search(
    boundary: WorkerBoundary,
    query: string,
    docIds: string[],
    k = 8,
  ): Promise<SearchHit[]> {
    const result = await this.searchDetailed(boundary, query, docIds, k);
    return result.hits;
  }

  terminate(): void {
    this.worker?.terminate();
  }
}
