const DB_NAME = 'lecture-notes-media';
const DB_VERSION = 2;
const STORE_AUDIO = 'audio';
const STORE_SLIDES = 'slides';

export interface CachedAudioRecord {
  lectureId: string;
  blob: Blob;
  name: string;
  mimeType: string;
  size: number;
  savedAt: string;
  compact?: boolean;
}

export interface CachedSlidesRecord {
  lectureId: string;
  blob: Blob;
  name: string;
  mimeType: string;
  size: number;
  savedAt: string;
}

function isIndexedDbAvailable(): boolean {
  return typeof indexedDB !== 'undefined';
}

let persistRequested = false;

/**
 * Ask the browser to mark this origin's IndexedDB storage as persistent
 * so saved lecture recordings and slides are not evicted automatically under disk pressure.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  if (persistRequested) return false;
  persistRequested = true;
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
      const already = navigator.storage.persisted
        ? await navigator.storage.persisted().catch(() => false)
        : false;
      if (already) return true;
      return await navigator.storage.persist().catch(() => false);
    }
  } catch {
    // Ignore unsupported browser environments
  }
  return false;
}

function openMediaDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_AUDIO)) {
        db.createObjectStore(STORE_AUDIO, { keyPath: 'lectureId' });
      }
      if (!db.objectStoreNames.contains(STORE_SLIDES)) {
        db.createObjectStore(STORE_SLIDES, { keyPath: 'lectureId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}

export async function saveLocalAudio(
  lectureId: string,
  blob: Blob,
  name = 'audio.mp3',
  opts?: { compact?: boolean }
): Promise<boolean> {
  if (!isIndexedDbAvailable() || !lectureId || !blob || blob.size === 0) return false;
  try {
    await requestPersistentStorage();
    const db = await openMediaDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_AUDIO, 'readwrite');
      const record: CachedAudioRecord = {
        lectureId,
        blob,
        name,
        mimeType: blob.type || 'audio/mpeg',
        size: blob.size,
        savedAt: new Date().toISOString(),
        ...(opts?.compact ? { compact: true } : {}),
      };
      tx.objectStore(STORE_AUDIO).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to store local audio'));
    });
    db.close();
    return true;
  } catch {
    // Browser storage quota or private browsing restriction — fail softly
    return false;
  }
}

export async function getLocalAudio(lectureId: string): Promise<CachedAudioRecord | null> {
  if (!isIndexedDbAvailable() || !lectureId) return null;
  try {
    const db = await openMediaDb();
    const record = await new Promise<CachedAudioRecord | null>((resolve, reject) => {
      const tx = db.transaction(STORE_AUDIO, 'readonly');
      const req = tx.objectStore(STORE_AUDIO).get(lectureId);
      req.onsuccess = () => resolve((req.result as CachedAudioRecord) || null);
      req.onerror = () => reject(req.error || new Error('Failed to read local audio'));
    });
    db.close();
    return record;
  } catch {
    return null;
  }
}

/**
 * Automatically cache the server's compact speech MP3 into persistent IndexedDB.
 * Replaces huge raw video blobs (or missing entries) with the small audio.mp3 copy
 * so lectures survive server restarts on this browser without ever re-attaching.
 */
export async function cacheCompactAudioFromUrl(
  lectureId: string,
  url: string,
  name = 'audio.mp3'
): Promise<boolean> {
  if (!isIndexedDbAvailable() || !lectureId || !url) return false;
  try {
    const existing = await getLocalAudio(lectureId);
    // Already have a compact MP3 copy saved — skip network fetch completely.
    if (existing?.compact && existing.blob && existing.blob.size > 0) {
      return true;
    }
    const res = await fetch(url);
    if (!res.ok) return false;
    const blob = await res.blob();
    if (!blob || blob.size < 1024) return false;
    return await saveLocalAudio(lectureId, blob, name, { compact: true });
  } catch {
    return false;
  }
}

export async function deleteLocalAudio(lectureId: string): Promise<void> {
  if (!isIndexedDbAvailable() || !lectureId) return;
  try {
    const db = await openMediaDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_AUDIO, 'readwrite');
      tx.objectStore(STORE_AUDIO).delete(lectureId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
  } catch {
    // Ignore deletion error
  }
}

export async function saveLocalSlides(
  lectureId: string,
  blob: Blob,
  name = 'slides.pdf'
): Promise<boolean> {
  if (!isIndexedDbAvailable() || !lectureId || !blob || blob.size === 0) return false;
  try {
    await requestPersistentStorage();
    const db = await openMediaDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_SLIDES, 'readwrite');
      const record: CachedSlidesRecord = {
        lectureId,
        blob,
        name,
        mimeType: blob.type || 'application/pdf',
        size: blob.size,
        savedAt: new Date().toISOString(),
      };
      tx.objectStore(STORE_SLIDES).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to store local slides'));
    });
    db.close();
    return true;
  } catch {
    return false;
  }
}

export async function getLocalSlides(lectureId: string): Promise<CachedSlidesRecord | null> {
  if (!isIndexedDbAvailable() || !lectureId) return null;
  try {
    const db = await openMediaDb();
    const record = await new Promise<CachedSlidesRecord | null>((resolve, reject) => {
      const tx = db.transaction(STORE_SLIDES, 'readonly');
      const req = tx.objectStore(STORE_SLIDES).get(lectureId);
      req.onsuccess = () => resolve((req.result as CachedSlidesRecord) || null);
      req.onerror = () => reject(req.error || new Error('Failed to read local slides'));
    });
    db.close();
    return record;
  } catch {
    return null;
  }
}

export async function cacheSlidesFromUrl(
  lectureId: string,
  url: string,
  name = 'slides.pdf'
): Promise<boolean> {
  if (!isIndexedDbAvailable() || !lectureId || !url) return false;
  try {
    const existing = await getLocalSlides(lectureId);
    if (existing?.blob && existing.blob.size > 0) return true;
    const res = await fetch(url);
    if (!res.ok) return false;
    const blob = await res.blob();
    if (!blob || blob.size < 256) return false;
    return await saveLocalSlides(lectureId, blob, name);
  } catch {
    return false;
  }
}

export async function deleteLocalSlides(lectureId: string): Promise<void> {
  if (!isIndexedDbAvailable() || !lectureId) return;
  try {
    const db = await openMediaDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_SLIDES, 'readwrite');
      tx.objectStore(STORE_SLIDES).delete(lectureId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
  } catch {
    // Ignore deletion error
  }
}

/**
 * Fast key-only scan of local IndexedDB stores so the Home list can show accurate
 * "محفوظ محلياً" badges without loading large media blobs into memory.
 */
export async function listLocalMediaAvailability(): Promise<{
  audioIds: Set<string>;
  slideIds: Set<string>;
}> {
  const audioIds = new Set<string>();
  const slideIds = new Set<string>();
  if (!isIndexedDbAvailable()) return { audioIds, slideIds };
  try {
    const db = await openMediaDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction([STORE_AUDIO, STORE_SLIDES], 'readonly');
      const audioReq = tx.objectStore(STORE_AUDIO).getAllKeys();
      const slideReq = tx.objectStore(STORE_SLIDES).getAllKeys();
      audioReq.onsuccess = () => {
        for (const k of audioReq.result || []) {
          if (typeof k === 'string') audioIds.add(k);
        }
      };
      slideReq.onsuccess = () => {
        for (const k of slideReq.result || []) {
          if (typeof k === 'string') slideIds.add(k);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
  } catch {
    // Ignore IndexedDB unavailability
  }
  return { audioIds, slideIds };
}

