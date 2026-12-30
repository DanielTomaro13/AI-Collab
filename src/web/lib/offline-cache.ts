import type {
  AttachmentInfo,
  MessageRecord,
  RunRecord,
  RunRoundRecord,
  ThreadRecord,
  ThreadSummary,
  WorkItemRecord,
} from '../../shared/types.js';
import type { ChangeSet } from '../../shared/changes.js';
import type { LibraryEntry } from '../../shared/library.js';
import type { GoneAi } from '../../shared/linked.js';
import type { SavedTeam } from '../../shared/saved-teams.js';
import type { TeamQuestion } from '../../shared/workload.js';
import type { ConversationExtras } from './conversation-extras.js';

const CACHE_DB_NAME = 'ai-collab-cache';
const CACHE_DB_VERSION = 1;
const STORE_META = 'meta';
const STORE_SNAPSHOTS = 'snapshots';
const MAX_CACHED_THREADS = 25;
/** A device that has not seen the Mac for this long may be lost, so the copies on it go. */
const MAX_CACHE_AGE_MS = 14 * 24 * 60 * 60 * 1000;

const NAV_DB_NAME = 'ai-collab-nav';
const NAV_STORE = 'nav';
const PENDING_NAV_TTL_MS = 60_000;

export interface CachedThreadSnapshot {
  threadId: string;
  thread: ThreadRecord;
  runs: RunRecord[];
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  attachments?: AttachmentInfo[];
  workItems?: WorkItemRecord[];
  teamQuestions?: TeamQuestion[];
  /** Only what their cards show, see `forDevice`. */
  changeSets?: ChangeSet[];
  extras?: ConversationExtras;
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
  type CachedList = { threads?: ThreadSummary[]; cachedAt?: number };
  try {
    const db = await openCacheDb();
    const record = await new Promise<CachedList | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const req = tx.objectStore(STORE_META).get('threadsList');
      req.onsuccess = () => resolve(req.result as CachedList | undefined);
      req.onerror = () => reject(req.error);
    });
    db.close();
    // The list is saved whenever the Mac answers, so its age is the time without the Mac.
    if (record && Date.now() - (record.cachedAt ?? 0) > MAX_CACHE_AGE_MS) {
      await clearCachedConversations();
      return null;
    }
    return Array.isArray(record?.threads) ? record.threads : null;
  } catch {
    return null;
  }
}

async function saveMeta(record: { key: string } & Record<string, unknown>): Promise<void> {
  if (!hasIndexedDb()) return;
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readwrite');
      tx.objectStore(STORE_META).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

async function loadMeta<T>(key: string): Promise<T | undefined> {
  if (!hasIndexedDb()) return undefined;
  try {
    const db = await openCacheDb();
    const record = await new Promise<T | undefined>((resolve, reject) => {
      const req = db.transaction(STORE_META, 'readonly').objectStore(STORE_META).get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return record;
  } catch {
    return undefined;
  }
}

// Teams, linked AIs and the library go together with the saved conversations, so they need no time limit of their own.

export const saveCachedTeams = (teams: SavedTeam[]): Promise<void> => saveMeta({ key: 'savedTeams', teams });

export async function loadCachedTeams(): Promise<SavedTeam[]> {
  const teams = (await loadMeta<{ teams?: SavedTeam[] }>('savedTeams'))?.teams;
  return Array.isArray(teams) ? teams : [];
}

/** Kept so that the names in old answers are there without the Mac as well. */
export const saveCachedAiNames = (names: GoneAi[]): Promise<void> => saveMeta({ key: 'aiNames', names });

export async function loadCachedAiNames(): Promise<GoneAi[]> {
  const names = (await loadMeta<{ names?: GoneAi[] }>('aiNames'))?.names;
  return Array.isArray(names) ? names : [];
}

export const saveCachedLibrary = (entries: LibraryEntry[]): Promise<void> => saveMeta({ key: 'library', entries });

export async function loadCachedLibrary(): Promise<LibraryEntry[]> {
  const entries = (await loadMeta<{ entries?: LibraryEntry[] }>('library'))?.entries;
  return Array.isArray(entries) ? entries : [];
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

      // Enforce LRU cap. Reading every conversation is only worth it when one has to go.
      const countReq = store.count();
      countReq.onsuccess = () => {
        if (countReq.result <= MAX_CACHED_THREADS) return;
        const getAllReq = store.getAll();
        getAllReq.onsuccess = () => {
          const all = (getAllReq.result as CachedThreadSnapshot[]) || [];
          all.sort((a, b) => a.cachedAt - b.cachedAt);
          for (const item of all.slice(0, all.length - MAX_CACHED_THREADS)) {
            store.delete(item.threadId);
          }
        };
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore storage errors
  }
}

/** Null when this cannot be told. */
export async function listCachedThreadIds(): Promise<string[] | null> {
  if (!hasIndexedDb()) return null;
  try {
    const db = await openCacheDb();
    const ids = await new Promise<string[]>((resolve, reject) => {
      const req = db.transaction(STORE_SNAPSHOTS).objectStore(STORE_SNAPSHOTS).getAllKeys();
      req.onsuccess = () => resolve(req.result as string[]);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return ids;
  } catch {
    return null;
  }
}

/** A deleted conversation does not stay on the device either. */
export async function removeCachedThreadSnapshot(threadId: string): Promise<void> {
  if (!hasIndexedDb()) return;
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_SNAPSHOTS, 'readwrite');
      tx.objectStore(STORE_SNAPSHOTS).delete(threadId);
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

function deleteDb(name: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** Removes every conversation from this device, for when it may no longer read them. */
export async function clearCachedConversations(): Promise<void> {
  if (!hasIndexedDb()) return;
  await deleteDb(CACHE_DB_NAME);
  await deleteDb(NAV_DB_NAME);
}

/**
 * Wipes all cached threads/snapshots and tells the Service Worker to clear caches.
 * Called immediately on logout.
 */
export async function clearOfflineCache(): Promise<void> {
  await clearCachedConversations();
  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.controller?.postMessage({ type: 'CLEAR_CACHES' });
    }
  } catch {
    // Ignore
  }
}
