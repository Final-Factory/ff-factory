// IndexedDB for the page's saved copy of its last state (w6763, shared/pageCache.ts). Every call fails soft: a browser
// without IndexedDB (or a private window that refuses it) loads as before, from the socket's whole first state.
import type { PageCacheRecord } from '../../shared/pageCache';
import { keyProject, storeKey } from './base';

const DB = 'ff-page';
const STORE = 'cache';
// w8913 (F9): each project's page keeps its own copy (`last@wingman`); Final Factory's key is unchanged.
const NAME = 'last';
/** This page's key, read at each call: a tab switch moves the page to another project's copy. `project`: another tab's. */
const key = (project?: string) => storeKey(NAME, project);

let db: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  db ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('blocked'));
  });
  db.catch(() => (db = undefined));
  return db;
}

/** The saved copy (this page's, or `project`'s: w8913 reads the other tabs' ahead), or undefined (none, unreadable, or not read within `waitMs`). */
export async function readPageCache(waitMs: number, project?: string): Promise<unknown> {
  try {
    const read = open().then(
      (d) =>
        new Promise<unknown>((resolve, reject) => {
          const req = d.transaction(STORE, 'readonly').objectStore(STORE).get(key(project));
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        }),
    );
    return await Promise.race([read, new Promise<undefined>((r) => setTimeout(() => r(undefined), waitMs))]);
  } catch {
    return undefined;
  }
}

export function writePageCache(rec: PageCacheRecord) {
  void open()
    .then((d) => d.transaction(STORE, 'readwrite').objectStore(STORE).put(rec, key()))
    .catch(() => {});
}

/**
 * Signed out (or refused): the copy goes, so the next person on this browser never sees it. `all` (w8913): signed out
 * of the hub, every project's copy goes too, since one sign-in covers them all.
 */
export function clearPageCache(all = false) {
  void open()
    .then((d) => {
      const store = d.transaction(STORE, 'readwrite').objectStore(STORE);
      if (all) store.clear();
      else store.delete(key());
    })
    .catch(() => {});
}

/** w8913 (F9): drop the saved copies of projects this login no longer lists (Final Factory's own copy is never one). */
export function forgetPageCaches(listed: ReadonlySet<string>) {
  void open()
    .then((d) => {
      const store = d.transaction(STORE, 'readwrite').objectStore(STORE);
      const req = store.getAllKeys();
      req.onsuccess = () => {
        for (const k of req.result) {
          const p = typeof k === 'string' ? keyProject(k, [NAME]) : undefined;
          if (p && !listed.has(p)) store.delete(k);
        }
      };
    })
    .catch(() => {});
}
