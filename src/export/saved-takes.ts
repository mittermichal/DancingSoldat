import type { PoseFrame } from '../types';

/** An analysed part of a video, kept in the browser so that it survives a reload. The video itself is not kept. */
export interface SavedTake {
  key: string;
  start: number;
  end: number;
  seconds: number;
  frames: PoseFrame[];
  /** Camera cuts, seconds; missing in older ones. */
  cuts?: number[];
  savedAt: number;
}

const STORE = 'takes';
const KEEP = 20;

export const videoKey = (file: Blob): string =>
  file instanceof File ? `${file.name}|${file.size}|${file.lastModified}` : `blob|${file.size}`;

function open(): Promise<IDBDatabase> {
  return new Promise((done, reject) => {
    const request = indexedDB.open('dancing-soldat', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'key' });
    request.onsuccess = () => done(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise((done, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = action(transaction.objectStore(STORE));
      transaction.oncomplete = () => done(request.result);
      transaction.onabort = transaction.onerror = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

/** The latest analysis of this video. Storage problems only cost the convenience, so they are not reported. */
export async function loadTake(key: string): Promise<SavedTake | null> {
  try {
    return (await run('readonly', (s) => s.get(key) as IDBRequest<SavedTake | undefined>)) ?? null;
  } catch {
    return null;
  }
}

export async function storeTake(take: SavedTake): Promise<void> {
  try {
    await run('readwrite', (s) => s.put(take));
    const all = await run('readonly', (s) => s.getAll() as IDBRequest<SavedTake[]>);
    for (const old of all.sort((a, b) => b.savedAt - a.savedAt).slice(KEEP)) await run('readwrite', (s) => s.delete(old.key));
  } catch (e) {
    console.warn('This analysis could not be remembered.', e);
  }
}
