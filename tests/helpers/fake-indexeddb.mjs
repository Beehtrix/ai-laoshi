// 测试用内存 IndexedDB：支持本项目数据层所需的数据库、事务、索引与回滚语义
const clone = (value) => (value === undefined ? undefined : structuredClone(value));

function keyId(key) {
  if (Array.isArray(key)) return `a:${JSON.stringify(key)}`;
  return `${typeof key}:${String(key)}`;
}

function extractKey(value, keyPath) {
  if (Array.isArray(keyPath)) return keyPath.map((part) => value?.[part]);
  return value?.[keyPath];
}

function keysEqual(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => item === b[index]);
  }
  return a === b;
}

function makeError(name, message) {
  const error = new Error(message);
  error.name = name;
  return error;
}

function createRequest() {
  return {
    result: undefined,
    error: null,
    onsuccess: null,
    onerror: null,
    onupgradeneeded: null,
    onblocked: null,
  };
}

function fire(handler, event) {
  if (typeof handler === 'function') {
    queueMicrotask(() => handler(event));
  }
}

function makeObjectStoreSchema(keyPath) {
  return { keyPath, records: new Map(), indexes: new Map() };
}

class FakeObjectStoreHandle {
  constructor(tx, name) {
    this._tx = tx;
    this._name = name;
  }

  _meta() {
    return this._tx._db._stores.get(this._name);
  }

  _records() {
    return this._tx._records.get(this._name);
  }

  _write(op, value, execute) {
    this._tx._db._factory._beforeWrite(this._name, op, value);
    const req = createRequest();
    this._tx._enqueue(req, execute);
    return req;
  }

  put(value) {
    return this._write('put', value, () => {
      const meta = this._meta();
      const key = extractKey(value, meta.keyPath);
      if (key === undefined || (Array.isArray(key) && key.some((part) => part === undefined))) {
        throw makeError('DataError', '缺少主键');
      }
      this._records().set(keyId(key), clone(value));
      return key;
    });
  }

  add(value) {
    return this._write('add', value, () => {
      const meta = this._meta();
      const key = extractKey(value, meta.keyPath);
      if (key === undefined) throw makeError('DataError', '缺少主键');
      const id = keyId(key);
      if (this._records().has(id)) throw makeError('ConstraintError', '主键已存在');
      this._records().set(id, clone(value));
      return key;
    });
  }

  delete(key) {
    return this._write('delete', key, () => {
      this._records().delete(keyId(key));
      return undefined;
    });
  }

  clear() {
    return this._write('clear', null, () => {
      this._records().clear();
      return undefined;
    });
  }

  get(key) {
    const req = createRequest();
    this._tx._enqueue(req, () => clone(this._records().get(keyId(key))));
    return req;
  }

  getAll() {
    const req = createRequest();
    this._tx._enqueue(req, () =>
      Array.from(this._records().values()).map((value) => clone(value)),
    );
    return req;
  }

  getAllKeys() {
    const req = createRequest();
    this._tx._enqueue(req, () => {
      const meta = this._meta();
      return Array.from(this._records().values()).map((value) =>
        extractKey(value, meta.keyPath),
      );
    });
    return req;
  }

  count() {
    const req = createRequest();
    this._tx._enqueue(req, () => this._records().size);
    return req;
  }

  index(indexName) {
    const meta = this._meta();
    if (!meta.indexes.has(indexName)) {
      throw makeError('NotFoundError', `索引不存在：${indexName}`);
    }
    return new FakeIndexHandle(this._tx, this._name, meta.indexes.get(indexName));
  }
}

class FakeIndexHandle {
  constructor(tx, storeName, indexMeta) {
    this._tx = tx;
    this._storeName = storeName;
    this._indexMeta = indexMeta;
  }

  _matches() {
    const storeMeta = this._tx._db._stores.get(this._storeName);
    const records = this._tx._records.get(this._storeName);
    const out = [];
    for (const value of records.values()) {
      out.push({
        value,
        primaryKey: extractKey(value, storeMeta.keyPath),
        indexKey: extractKey(value, this._indexMeta.keyPath),
      });
    }
    return out;
  }

  _filtered(query) {
    const matches = this._matches();
    if (query === undefined) return matches;
    return matches.filter((entry) => keysEqual(entry.indexKey, query));
  }

  getAll(query) {
    const req = createRequest();
    this._tx._enqueue(req, () =>
      this._filtered(query).map((entry) => clone(entry.value)),
    );
    return req;
  }

  getAllKeys(query) {
    const req = createRequest();
    this._tx._enqueue(req, () =>
      this._filtered(query).map((entry) => clone(entry.primaryKey)),
    );
    return req;
  }

  get(query) {
    const req = createRequest();
    this._tx._enqueue(req, () => {
      const found = this._filtered(query)[0];
      return found ? clone(found.value) : undefined;
    });
    return req;
  }
}

class FakeTransaction {
  constructor(db, storeNames, mode) {
    this._db = db;
    this._scope = storeNames;
    this._mode = mode;
    this._queue = [];
    this._records = new Map();
    for (const name of storeNames) {
      const meta = db._stores.get(name);
      this._records.set(name, mode === 'readwrite' ? new Map(meta.records) : new Map(meta.records));
    }
    this._finished = false;
    this._scheduled = false;
    this._completeTimer = null;
    this.error = null;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
  }

  objectStore(name) {
    if (!this._scope.includes(name)) {
      throw makeError('NotFoundError', `事务未包含对象仓库：${name}`);
    }
    if (this._finished) throw makeError('TransactionInactiveError', '事务已结束');
    return new FakeObjectStoreHandle(this, name);
  }

  _enqueue(req, execute) {
    if (this._finished) {
      throw makeError('TransactionInactiveError', '事务已结束');
    }
    this._queue.push({ req, execute });
    this._scheduleRun();
    return req;
  }

  _scheduleRun() {
    if (this._scheduled || this._finished) return;
    this._scheduled = true;
    queueMicrotask(() => {
      this._scheduled = false;
      this._runNext();
    });
  }

  _runNext() {
    if (this._finished) return;
    const op = this._queue.shift();
    if (!op) {
      this._scheduleComplete();
      return;
    }
    try {
      op.req.result = op.execute();
    } catch (err) {
      op.req.error = err;
      fire(op.req.onerror, { target: op.req });
      this._abort(err);
      return;
    }
    fire(op.req.onsuccess, { target: op.req });
    this._scheduleRun();
  }

  _scheduleComplete() {
    if (this._finished || this._completeTimer) return;
    this._completeTimer = setTimeout(() => {
      this._completeTimer = null;
      if (this._finished) return;
      if (this._queue.length > 0) {
        this._runNext();
        return;
      }
      this._commit();
    }, 0);
  }

  _commit() {
    if (this._finished) return;
    if (this._mode === 'readwrite') {
      for (const [name, records] of this._records) {
        const meta = this._db._stores.get(name);
        meta.records = records;
      }
    }
    this._finished = true;
    fire(this.oncomplete, { target: this });
  }

  _abort(error) {
    if (this._finished) return;
    this._finished = true;
    if (this._completeTimer) clearTimeout(this._completeTimer);
    this._completeTimer = null;
    this._queue = [];
    this.error = error;
    fire(this.onerror, { target: this });
    fire(this.onabort, { target: this });
  }

  abort() {
    this._abort(makeError('AbortError', '事务已中止'));
  }
}

class FakeDatabase {
  constructor(factory, name, version) {
    this._factory = factory;
    this.name = name;
    this.version = version;
    this._stores = new Map();
    this._closed = false;
    this._canUpgrade = false;
    this.onversionchange = null;
    this.objectStoreNames = {
      contains: (storeName) => this._stores.has(storeName),
      get length() {
        return 0;
      },
    };
  }

  createObjectStore(name, options = {}) {
    if (!this._canUpgrade) throw makeError('InvalidStateError', '仅升级事务可创建仓库');
    if (this._stores.has(name)) throw makeError('ConstraintError', `仓库已存在：${name}`);
    const schema = makeObjectStoreSchema(options.keyPath ?? 'id');
    this._stores.set(name, schema);
    return {
      createIndex: (indexName, keyPath, indexOptions = {}) => {
        schema.indexes.set(indexName, {
          keyPath,
          unique: Boolean(indexOptions.unique),
        });
        return { name: indexName };
      },
    };
  }

  deleteObjectStore(name) {
    if (!this._canUpgrade) throw makeError('InvalidStateError', '仅升级事务可删除仓库');
    if (!this._stores.has(name)) throw makeError('NotFoundError', `仓库不存在：${name}`);
    this._stores.delete(name);
  }

  transaction(storeNames, mode = 'readonly') {
    if (this._closed) throw makeError('InvalidStateError', '数据库连接已关闭');
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    for (const name of names) {
      if (!this._stores.has(name)) throw makeError('NotFoundError', `仓库不存在：${name}`);
    }
    return new FakeTransaction(this, names, mode);
  }

  close() {
    this._closed = true;
    this._meta?.connections.delete(this);
  }

  _refreshObjectStoreNames() {
    const names = [...this._stores.keys()];
    this.objectStoreNames = {
      contains: (storeName) => this._stores.has(storeName),
      get length() {
        return names.length;
      },
      item: (index) => names[index] ?? null,
      [Symbol.iterator]: () => names[Symbol.iterator](),
    };
  }
}

export class FakeIndexedDB {
  constructor() {
    this._dbs = new Map();
    this.stats = { writes: 0 };
    this.beforeWrite = null;
  }

  _beforeWrite(storeName, op, value) {
    this.stats.writes += 1;
    if (typeof this.beforeWrite === 'function') {
      this.beforeWrite(storeName, op, value);
    }
  }

  open(name, version) {
    const req = createRequest();
    const requested =
      version === undefined ? (this._dbs.get(name)?.version ?? 1) : version;
    setTimeout(() => {
      const existing = this._dbs.get(name);
      const oldVersion = existing ? existing.version : 0;
      if (existing && requested < oldVersion) {
        req.error = makeError('VersionError', '请求版本低于现有版本');
        fire(req.onerror, { target: req });
        return;
      }
      const workingStores = new Map(existing ? existing.stores : []);
      const db = new FakeDatabase(this, name, requested);
      db._stores = workingStores;
      db._refreshObjectStoreNames();
      db._canUpgrade = requested > oldVersion;
      try {
        if (requested > oldVersion && typeof req.onupgradeneeded === 'function') {
          req.result = db;
          req.onupgradeneeded({ oldVersion, newVersion: requested, target: req });
        }
      } catch (err) {
        db._closed = true;
        req.error = err;
        fire(req.onerror, { target: req });
        return;
      }
      db._canUpgrade = false;
      db._refreshObjectStoreNames();
      const meta = existing ?? { version: 0, stores: new Map(), connections: new Set() };
      meta.version = requested;
      meta.stores = workingStores;
      meta.connections.add(db);
      db._meta = meta;
      this._dbs.set(name, meta);
      req.result = db;
      fire(req.onsuccess, { target: req });
    }, 0);
    return req;
  }

  deleteDatabase(name) {
    const req = createRequest();
    setTimeout(() => {
      this._dbs.delete(name);
      req.result = undefined;
      fire(req.onsuccess, { target: req });
    }, 0);
    return req;
  }
}
