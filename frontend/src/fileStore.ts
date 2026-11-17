// Persists finished files in IndexedDB so a reload (F5, closed tab, dev-server
// reload) does not lose them. Without this, finished playlist files only lived in
// memory as blob: URLs, and the playlist ZIP silently came out with a few files.
// Every call is best-effort: if IndexedDB is unavailable or full, the queue still
// works in memory exactly as before.

const DB_NAME = "pb-media-fetch";
const STORE = "files";

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    dbPromise.catch(() => {
      dbPromise = null;
    });
  }
  return dbPromise;
}

function run<T>(
  mode: IDBTransactionMode,
  body: (store: IDBObjectStore) => IDBRequest<T> | void,
): Promise<T | undefined> {
  return openDb().then(
    (db) =>
      new Promise<T | undefined>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const request = body(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(request ? request.result : undefined);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }),
  );
}

export async function saveFile(id: string, blob: Blob): Promise<boolean> {
  try {
    await run("readwrite", (store) => store.put(blob, id));
    return true;
  } catch {
    return false; // e.g. quota exceeded: keep working in memory only
  }
}

export async function loadFiles(ids: string[]): Promise<Map<string, Blob>> {
  const found = new Map<string, Blob>();
  if (ids.length === 0) return found;
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const store = tx.objectStore(STORE);
      ids.forEach((id) => {
        const request = store.get(id);
        request.onsuccess = () => {
          if (request.result instanceof Blob) found.set(id, request.result);
        };
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Nothing restored; jobs keep their "done" status without a file.
  }
  return found;
}

export async function deleteFiles(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  try {
    await run("readwrite", (store) => {
      ids.forEach((id) => store.delete(id));
    });
  } catch {
    // ignore
  }
}

/** Remove stored files that no longer belong to any job (e.g. cleared elsewhere). */
export async function pruneFiles(keepIds: Set<string>): Promise<void> {
  try {
    const keys = (await run("readonly", (store) => store.getAllKeys())) ?? [];
    await deleteFiles(keys.map(String).filter((key) => !keepIds.has(key)));
  } catch {
    // ignore
  }
}

export type StorageUsage = {
  /** Finished files this app keeps in IndexedDB. */
  files: number;
  bytes: number;
  /** Origin quota from navigator.storage.estimate(). Its usage figure is left out:
   *  Chrome deliberately reports it imprecisely (measured 174 MB with 528 MB stored). */
  quotaBytes?: number;
};

/** How much the browser is holding for us, so it never grows unnoticed. */
export async function storageUsage(): Promise<StorageUsage> {
  const usage: StorageUsage = { files: 0, bytes: 0 };
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const cursor = tx.objectStore(STORE).openCursor();
      cursor.onsuccess = () => {
        const current = cursor.result;
        if (!current) return;
        if (current.value instanceof Blob) {
          usage.files += 1;
          usage.bytes += current.value.size;
        }
        current.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // IndexedDB unavailable: report zero files.
  }
  try {
    const estimate = await navigator.storage?.estimate?.();
    usage.quotaBytes = estimate?.quota;
  } catch {
    // estimate() is optional
  }
  return usage;
}
