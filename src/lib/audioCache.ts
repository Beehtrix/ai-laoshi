import { accountKey } from './account.ts';
// R6-2 本机音频分片缓存：IndexedDB 持久化（测试可注入 FakeIndexedDB），仅存同源合成音频字节
export const AUDIO_CACHE_DB_NAME = accountKey('xunye-audio-cache');
export const AUDIO_CACHE_STORE = 'segments';
export const AUDIO_CACHE_VERSION = 1;

export interface CachedAudioRecord {
  key: string;
  voiceId: string;
  text: string;
  contentType: string;
  bytes: ArrayBuffer;
  createdAt: number;
  synthetic: true;
  disclosure: string;
}

export interface AudioCache {
  get: (key: string) => Promise<CachedAudioRecord | undefined>;
  put: (record: CachedAudioRecord) => Promise<void>;
  delete: (key: string) => Promise<void>;
  clear: () => Promise<void>;
  close: () => void;
}

export interface IndexedDbAudioCacheOptions {
  factory?: IDBFactory;
  name?: string;
}

function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function audioCacheKey(voiceId: string, text: string): string {
  const normalizedText = String(text ?? '');
  return `audio-v${AUDIO_CACHE_VERSION}:${voiceId}:${normalizedText.length}:${fnv1a(`${voiceId}\u0000${normalizedText}`)}`;
}

function isValidRecord(value: unknown): value is CachedAudioRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<CachedAudioRecord>;
  return (
    typeof record.key === 'string' &&
    record.key.length > 0 &&
    typeof record.voiceId === 'string' &&
    typeof record.text === 'string' &&
    typeof record.contentType === 'string' &&
    record.bytes instanceof ArrayBuffer &&
    record.bytes.byteLength > 0 &&
    record.synthetic === true &&
    typeof record.disclosure === 'string' &&
    record.disclosure.includes('合成')
  );
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('音频缓存请求失败'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('音频缓存事务失败'));
    tx.onabort = () => reject(tx.error ?? new Error('音频缓存事务中止'));
  });
}

export function createIndexedDbAudioCache(options: IndexedDbAudioCacheOptions = {}): AudioCache {
  const dbName = options.name ?? AUDIO_CACHE_DB_NAME;
  let dbPromise: Promise<IDBDatabase> | null = null;

  const openDb = (): Promise<IDBDatabase> => {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const factory =
        options.factory ?? (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
      if (!factory) {
        reject(new Error('当前环境不支持 IndexedDB'));
        return;
      }
      const request = factory.open(dbName, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(AUDIO_CACHE_STORE)) {
          db.createObjectStore(AUDIO_CACHE_STORE, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); dbPromise = null; };
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error('打开音频缓存失败'));
      request.onblocked = () => reject(new Error('音频缓存被其他页面占用'));
    });
    dbPromise.catch(() => {
      dbPromise = null;
    });
    return dbPromise;
  };

  const get = async (key: string): Promise<CachedAudioRecord | undefined> => {
    const db = await openDb();
    const tx = db.transaction(AUDIO_CACHE_STORE, 'readonly');
    const done = transactionDone(tx);
    const value = await requestToPromise(tx.objectStore(AUDIO_CACHE_STORE).get(key));
    await done;
    return isValidRecord(value) ? value : undefined;
  };

  const put = async (record: CachedAudioRecord): Promise<void> => {
    const db = await openDb();
    const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
    const done = transactionDone(tx);
    await requestToPromise(tx.objectStore(AUDIO_CACHE_STORE).put(record));
    await done;
  };

  const remove = async (key: string): Promise<void> => {
    const db = await openDb();
    const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
    const done = transactionDone(tx);
    await requestToPromise(tx.objectStore(AUDIO_CACHE_STORE).delete(key));
    await done;
  };

  const clear = async (): Promise<void> => {
    const db = await openDb();
    const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
    const done = transactionDone(tx);
    await requestToPromise(tx.objectStore(AUDIO_CACHE_STORE).clear());
    await done;
  };

  const close = (): void => {
    if (dbPromise) {
      dbPromise
        .then((db) => db.close())
        .catch(() => {
          // 未成功打开时无需关闭
        });
      dbPromise = null;
    }
  };

  return { get, put, delete: remove, clear, close };
}

export function createMemoryAudioCache(): AudioCache {
  const store = new Map<string, CachedAudioRecord>();
  return {
    get: async (key) => {
      const value = store.get(key);
      return isValidRecord(value) ? value : undefined;
    },
    put: async (record) => {
      store.set(record.key, record);
    },
    delete: async (key) => {
      store.delete(key);
    },
    clear: async () => {
      store.clear();
    },
    close: () => {
      // 内存缓存无需释放连接
    },
  };
}

export function createDefaultAudioCache(): AudioCache {
  if (typeof indexedDB !== 'undefined') {
    return createIndexedDbAudioCache();
  }
  return createMemoryAudioCache();
}
