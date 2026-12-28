import type {
  MessageRecord,
  RunRecord,
  RunRoundRecord,
  ThreadRecord,
  ThreadSummary,
  WorkItemRecord,
} from '../../shared/types.js';
import type { TeamQuestion } from '../../shared/workload.js';

const CACHE_DB_NAME = 'ai-collab-cache';
const CACHE_DB_VERSION = 1;
const STORE_META = 'meta';
const STORE_SNAPSHOTS = 'snapshots';
const MAX_CACHED_THREADS = 25;

const NAV_DB_NAME = 'ai-collab-nav';
const NAV_STORE = 'nav';
const PENDING_NAV_TTL_MS = 60_000;

export interface CachedThreadSnapshot {
  threadId: string;
  thread: ThreadRecord;
  runs: RunRecord[];
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  workItems?: WorkItemRecord[];
  teamQuestions?: TeamQuestion[];
  latestSeq: number;
  cachedAt: number;
}

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined';
}

function openCacheDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(CACHE_DB_NAME, CACHE_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_SNAPSHOTS)) {
        db.createObjectStore(STORE_SNAPSHOTS, { keyPath: 'threadId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openNavDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(NAV_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(NAV_STORE)) {
        db.createObjectStore(NAV_STORE, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveCachedThreadsList(threads: ThreadSummary[]): Promise<void> {
  if (!hasIndexedDb()) return;
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readwrite');
      tx.objectStore(STORE_META).put({
        key: 'threadsList',
        threads,
        cachedAt: Date.now(),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export async function loadCachedThreadsList(): Promise<ThreadSummary[] | null> {
  if (!hasIndexedDb()) return null;
  try {
    const db = await openCacheDb();
    const record = await new Promise<{ threads?: ThreadSummary[] } | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const req = tx.objectStore(STORE_META).get('threadsList');
      req.onsuccess = () => resolve(req.result as { threads?: ThreadSummary[] } | undefined);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return Array.isArray(record?.threads) ? record.threads : null;
  } catch {
    return null;
  }
}

export async function saveCachedThreadSnapshot(
  snapshot: Omit<CachedThreadSnapshot, 'cachedAt'>
): Promise<void> {
  if (!hasIndexedDb()) return;
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_SNAPSHOTS, 'readwrite');
      const store = tx.objectStore(STORE_SNAPSHOTS);
      store.put({ ...snapshot, cachedAt: Date.now() });

      // Enforce LRU cap
      const getAllReq = store.getAll();
      getAllReq.onsuccess = () => {
        const all = (getAllReq.result as CachedThreadSnapshot[]) || [];
        if (all.length > MAX_CACHED_THREADS) {
          all.sort((a, b) => a.cachedAt - b.cachedAt);
          const toDelete = all.slice(0, all.length - MAX_CACHED_THREADS);
          for (const item of toDelete) {
            store.delete(item.threadId);
          }
        }
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore storage errors
  }
}

export async function loadCachedThreadSnapshot(
  threadId: string
): Promise<CachedThreadSnapshot | null> {
  if (!hasIndexedDb()) return null;
  try {
    const db = await openCacheDb();
    const result = await new Promise<CachedThreadSnapshot | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_SNAPSHOTS, 'readonly');
      const req = tx.objectStore(STORE_SNAPSHOTS).get(threadId);
      req.onsuccess = () => resolve(req.result as CachedThreadSnapshot | undefined);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (!result) return null;
    return {
      ...result,
      runs: Array.isArray(result.runs) ? result.runs : [],
      rounds: Array.isArray(result.rounds) ? result.rounds : [],
      messages: Array.isArray(result.messages) ? result.messages : [],
      workItems: Array.isArray(result.workItems) ? result.workItems : [],
      teamQuestions: Array.isArray(result.teamQuestions) ? result.teamQuestions : [],
      latestSeq: typeof result.latestSeq === 'number' ? result.latestSeq : 0,
    };
  } catch {
    return null;
  }
}

/**
 * Reads and consumes the iOS cold-start push deep-link target written by sw.js.
 */
export async function consumePendingThreadId(): Promise<string | null> {
  if (!hasIndexedDb()) return null;
  try {
    const db = await openNavDb();
    const record = await new Promise<
      { pendingThreadId?: string; ts?: number } | undefined
    >((resolve, reject) => {
      const tx = db.transaction(NAV_STORE, 'readwrite');
      const store = tx.objectStore(NAV_STORE);
      const req = store.get('pendingThreadId');
      req.onsuccess = () => {
        const val = req.result as { pendingThreadId?: string; ts?: number } | undefined;
        store.delete('pendingThreadId');
        resolve(val);
      };
      req.onerror = () => reject(req.error);
    });
    db.close();

    if (
      record &&
      typeof record.pendingThreadId === 'string' &&
      record.pendingThreadId.length > 0 &&
      typeof record.ts === 'number' &&
      Date.now() - record.ts <= PENDING_NAV_TTL_MS
    ) {
      return record.pendingThreadId;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Wipes all cached threads/snapshots and tells the Service Worker to clear caches.
 * Called immediately on logout.
 */
export async function clearOfflineCache(): Promise<void> {
  if (hasIndexedDb()) {
    try {
      await new Promise<void>((resolve) => {
        const req = indexedDB.deleteDatabase(CACHE_DB_NAME);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      });
    } catch {
      // Ignore
    }
    try {
      await new Promise<void>((resolve) => {
        const req = indexedDB.deleteDatabase(NAV_DB_NAME);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      });
    } catch {
      // Ignore
    }
  }

  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.controller?.postMessage({ type: 'CLEAR_CACHES' });
    }
  } catch {
    // Ignore
  }
}
