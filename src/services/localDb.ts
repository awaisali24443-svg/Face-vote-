// ============================================================
// On-device database (IndexedDB) for Device Mode.
//
// Stores the full election locally: config, candidates, voters
// (including face embeddings + photos) and ballots. When
// IndexedDB is unavailable (tests, SSR), falls back to memory.
// ============================================================

export type LocalStoreName = 'meta' | 'voters' | 'candidates' | 'ballots';

const DB_NAME = 'facevote-device-db';
const DB_VERSION = 2;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
        let votersStore: IDBObjectStore;
        if (!db.objectStoreNames.contains('voters')) {
          votersStore = db.createObjectStore('voters', { keyPath: 'id', autoIncrement: true });
        } else {
          // Upgrading an existing v1 database: the store already exists.
          votersStore = req.transaction!.objectStore('voters');
        }
        // Index on the normalised (digits-only) CNIC. CNICs are stored
        // digits-only by localBackend, so this index is keyed on the
        // normalised value and backs the duplicate-CNIC lookup.
        // Non-unique on purpose: a unique index would make the version
        // upgrade itself fail on devices that already hold duplicate
        // CNICs, and IndexedDB cannot express "unique when present".
        // Enforcement is still check-then-insert (see localBackend
        // enroll): two enrolments racing in the same tick can both pass
        // the check — that residual race is honest and unavoidable
        // without a server-side unique constraint. Enrolment is
        // serialised in-process (localBackend enroll mutex), which
        // closes the race for calls through this app on this device.
        if (!votersStore.indexNames.contains('by_cnic')) {
          votersStore.createIndex('by_cnic', 'cnic', { unique: false });
        }
        if (!db.objectStoreNames.contains('candidates'))
          db.createObjectStore('candidates', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('ballots'))
          db.createObjectStore('ballots', { keyPath: 'id', autoIncrement: true });
      };
      req.onblocked = () => reject(new Error('IndexedDB upgrade blocked by another tab — close other FaceVote tabs and reload'));
      req.onsuccess = () => { const db=req.result; db.onversionchange=()=>{db.close(); dbPromise=null;}; resolve(db); };
      req.onerror = () => { dbPromise=null; reject(req.error); };
    });
  }
  return dbPromise;
}

function idbAvailable(): boolean {
  try {
    return typeof indexedDB !== 'undefined';
  } catch {
    return false;
  }
}

function tx<T>(
  store: LocalStoreName,
  mode: IDBTransactionMode,
  run: (objectStore: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(store, mode);
        const request = run(transaction.objectStore(store));
        let result:any; let reqErr:any;
        request.onsuccess = () => { result=request.result; };
        request.onerror = () => { reqErr=request.error; };
        transaction.oncomplete = () => resolve(result);
        transaction.onerror = () => reject(reqErr||transaction.error);
        transaction.onabort = () => reject(reqErr||transaction.error||new Error('IndexedDB transaction aborted'));
      })
  );
}

// A stored record must be a real object. Null / non-object values used to
// slip through the in-memory fallback and come back as empty `{id: N}`
// records (or crash on spread); reject them loudly at the write, never
// silently persist a placeholder.
function assertRecord(value: any, op: string): void {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`localDb ${op}: record must be a non-null object, got ${value === null ? 'null' : typeof value}`);
  }
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export interface LocalTxStore {
  add(value: any): Promise<any>;
  put(value: any, key?: IDBValidKey): Promise<any>;
  get(key: IDBValidKey): Promise<any>;
  delete(key: IDBValidKey): Promise<void>;
  clear(): Promise<void>;
}

// ---------- multi-store transaction ----------
// Runs `run` inside ONE IndexedDB transaction spanning `stores`, so a
// ballot insert + receipt update + voter has_voted update either all land
// or none do. Callers must do all async work (hashing, id reservation)
// BEFORE calling this: an IndexedDB transaction auto-commits if the task
// yields with no pending request, so no non-IDB await may sit between
// two store writes inside `run`.
// In-memory fallback (no IndexedDB, e.g. Node tests): there is no real
// transaction to join. Each wrapper applies its Map write synchronously
// at call time, so the caller's writes still land in one synchronous
// step with no interleaving await between them — but that is NOT a real
// atomic transaction: a throw halfway through leaves earlier writes
// applied. Documented honestly here because the fallback cannot do
// better; the real device path (IndexedDB) is atomic.
export async function localTransaction<T>(
  stores: LocalStoreName[],
  run: (txStores: Record<LocalStoreName, LocalTxStore>) => Promise<T>
): Promise<T> {
  if (!idbAvailable()) {
    const wrapped = {} as Record<LocalStoreName, LocalTxStore>;
    for (const name of stores) {
      const map = memoryStores[name];
      wrapped[name] = {
        add: async (value: any) => {
          assertRecord(value, 'tx.add');
          if (value.id !== undefined) {
            map.set(value.id, value);
            return value.id;
          }
          if (name !== 'voters' && name !== 'ballots') {
            throw new Error(`localDb tx.add: store '${name}' needs an explicit id`);
          }
          const k = ++memoryCounters[name];
          map.set(k, { ...value, id: k });
          return k;
        },
        put: async (value: any, key?: IDBValidKey) => {
          assertRecord(value, 'tx.put');
          let k = key !== undefined ? key : value.id;
          if (k === undefined) {
            if (name === 'voters' || name === 'ballots') {
              k = ++memoryCounters[name];
              value = { ...value, id: k };
            } else {
              throw new Error(`localDb tx.put: store '${name}' needs a key or an id`);
            }
          }
          if ((name === 'voters' || name === 'ballots') && typeof k === 'number') {
            memoryCounters[name] = Math.max(memoryCounters[name], k);
          }
          map.set(k, value);
          return k;
        },
        get: async (key: IDBValidKey) => map.get(key),
        delete: async (key: IDBValidKey) => {
          map.delete(key);
        },
        clear: async () => {
          map.clear();
        },
      };
    }
    return run(wrapped);
  }

  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(stores, 'readwrite');
    const wrapped = {} as Record<LocalStoreName, LocalTxStore>;
    for (const name of stores) {
      const os = transaction.objectStore(name);
      wrapped[name] = {
        add: (value: any) => {
          assertRecord(value, 'tx.add');
          return requestToPromise(os.add(value));
        },
        put: (value: any, key?: IDBValidKey) => {
          assertRecord(value, 'tx.put');
          return requestToPromise(key === undefined ? os.put(value) : os.put(value, key));
        },
        get: (key: IDBValidKey) => requestToPromise(os.get(key)),
        delete: (key: IDBValidKey) => requestToPromise(os.delete(key) as unknown as IDBRequest<void>),
        clear: () => requestToPromise(os.clear() as unknown as IDBRequest<void>),
      };
    }
    let settled = false;
    transaction.oncomplete = () => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    transaction.onerror = () => {
      if (!settled) {
        settled = true;
        reject(transaction.error || new Error('IndexedDB transaction failed'));
      }
    };
    transaction.onabort = () => {
      if (!settled) {
        settled = true;
        reject(transaction.error || new Error('IndexedDB transaction aborted'));
      }
    };
    let result!: T;
    run(wrapped).then(
      (r) => {
        result = r;
      },
      (err) => {
        if (!settled) {
          try {
            transaction.abort();
          } catch {}
          settled = true;
          reject(err);
        }
      }
    );
  });
}

// ---------- In-memory fallback (no IndexedDB, e.g. Node tests) ----------
const memoryStores: Record<LocalStoreName, Map<any, any>> = {
  meta: new Map(),
  voters: new Map(),
  candidates: new Map(),
  ballots: new Map(),
};
const memoryCounters: Record<string, number> = { voters: 0, ballots: 0 };

export async function localGetAll<T = any>(store: LocalStoreName): Promise<T[]> {
  if (!idbAvailable()) return structuredClone(Array.from(memoryStores[store].values())) as T[];
  return tx<T[]>(store, 'readonly', (os) => os.getAll() as IDBRequest<T[]>);
}

export async function localGet<T = any>(store: LocalStoreName, key: IDBValidKey): Promise<T | undefined> {
  if (!idbAvailable()) { const v=memoryStores[store].get(key); return v===undefined?undefined:structuredClone(v); }
  return tx<T | undefined>(store, 'readonly', (os) => os.get(key) as IDBRequest<T | undefined>);
}

// Find voters by normalised (digits-only) CNIC via the 'by_cnic' index
// when IndexedDB is available; the in-memory fallback scans the store.
// Used by the duplicate-CNIC check in localBackend enrolment.
export async function localFindByCnic(cnicDigits: string): Promise<any[]> {
  if (!cnicDigits) return [];
  if (!idbAvailable()) {
    return Array.from(memoryStores.voters.values()).filter(
      (v: any) => v && typeof v.cnic === 'string' && v.cnic.replace(/\D/g, '') === cnicDigits
    );
  }
  return tx<any[]>( 'voters', 'readonly', (os) =>
    os.index('by_cnic').getAll(cnicDigits) as IDBRequest<any[]>
  );
}

export async function localPut(store: LocalStoreName, value: any, key?: IDBValidKey): Promise<any> {
  assertRecord(value, 'put');
  if (!idbAvailable()) {
    let k = key;
    if (k === undefined) {
      if (value && value.id !== undefined) {
        k = value.id;
      } else if (store === 'voters' || store === 'ballots') {
        k = ++memoryCounters[store];
        value = { ...value, id: k };
      }
    }
    if ((store === 'voters' || store === 'ballots') && typeof k === 'number') {
      memoryCounters[store] = Math.max(memoryCounters[store], k);
    }
    memoryStores[store].set(k, value);
    return k;
  }
  return tx(store, 'readwrite', (os) => (key === undefined ? os.put(value) : os.put(value, key)));
}

export async function localAdd(store: LocalStoreName, value: any): Promise<number> {
  assertRecord(value, 'add');
  if (!idbAvailable()) {
    const k = ++memoryCounters[store];
    memoryStores[store].set(k, { ...value, id: k });
    return k;
  }
  const key = await tx(store, 'readwrite', (os) => os.add(value));
  return Number(key);
}

export async function localDelete(store: LocalStoreName, key: IDBValidKey): Promise<void> {
  if (!idbAvailable()) {
    memoryStores[store].delete(key);
    return;
  }
  await tx(store, 'readwrite', (os) => os.delete(key));
}

export async function localClear(store: LocalStoreName): Promise<void> {
  if (!idbAvailable()) {
    memoryStores[store].clear();
    return;
  }
  await tx(store, 'readwrite', (os) => os.clear());
}

export async function localMetaGet(key: string): Promise<any> {
  const row = await localGet<any>('meta', key);
  return row && typeof row === 'object' && 'value' in row ? row.value : undefined;
}

export async function localMetaSet(key: string, value: any): Promise<void> {
  await localPut('meta', { key, value }, key);
}
