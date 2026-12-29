const DB_NAME = 'lecture-notes-voice-drafts';
const DB_VERSION = 1;
const STORE_NAME = 'drafts';
const DRAFT_KEY = 'active-recording-draft';

export interface VoiceDraftRecord {
  key: string;
  chunks: Blob[];
  mimeType: string;
  elapsedSec: number;
  updatedAt: number;
}

function openDraftDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveVoiceDraft(params: {
  chunks: Blob[];
  mimeType: string;
  elapsedSec: number;
}): Promise<void> {
  if (!params.chunks.length) return;
  const db = await openDraftDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const record: VoiceDraftRecord = {
        key: DRAFT_KEY,
        chunks: params.chunks,
        mimeType: params.mimeType,
        elapsedSec: params.elapsedSec,
        updatedAt: Date.now(),
      };
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function loadVoiceDraft(): Promise<VoiceDraftRecord | null> {
  const db = await openDraftDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(DRAFT_KEY);
      req.onsuccess = () => {
        db.close();
        const rec = req.result as VoiceDraftRecord | undefined;
        if (!rec || !Array.isArray(rec.chunks) || !rec.chunks.length) {
          resolve(null);
          return;
        }
        const totalBytes = rec.chunks.reduce((sum, b) => sum + (b?.size || 0), 0);
        resolve(totalBytes >= 1024 ? rec : null);
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

export async function clearVoiceDraft(): Promise<void> {
  const db = await openDraftDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(DRAFT_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}
