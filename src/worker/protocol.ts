import type { CancelState, Chunk, DocType, ReaderBlock, SearchHit, TextImportFields } from '../lib/types';

export interface IngestResult extends TextImportFields {
  readerText: string;
  blocks: ReaderBlock[];
  chunks: Chunk[];
}

export interface WorkerBoundary {
  notebookId: string;
  version: number;
  jobId: string;
  cancelState: CancelState;
}

export interface WorkerResponseMeta extends WorkerBoundary {
  stale?: boolean;
  cancelled?: boolean;
}

export type WorkerRequest =
  | {
      id: number;
      type: 'ingest';
      payload: WorkerBoundary & {
        docId: string;
        title: string;
        docType: DocType;
        data: string | ArrayBuffer;
      };
    }
  | {
      id: number;
      type: 'indexAdd';
      payload: WorkerBoundary & { docId: string; chunks: Chunk[] };
    }
  | { id: number; type: 'indexRemove'; payload: WorkerBoundary & { docId: string } }
  | { id: number; type: 'indexRemoveNotebook'; payload: WorkerBoundary }
  | {
      id: number;
      type: 'search';
      payload: WorkerBoundary & { query: string; docIds: string[]; k: number };
    }
  | { id: number; type: 'cancel'; payload: WorkerBoundary };

export type WorkerResponse =
  | { id: number; ok: true; data: unknown; meta: WorkerResponseMeta }
  | { id: number; ok: false; error: string; meta: WorkerResponseMeta };

export type { IngestResult as IngestOutput, SearchHit };
