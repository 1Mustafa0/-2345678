import { clearDriveAccessToken, getDriveAccessToken } from './firebase';

export const DRIVE_FOLDER_NAME = 'ملخص المحاضرات — تسجيلات';
export const DRIVE_APP_TAG = 'lecture-notes';

export class DriveAuthError extends Error {
  constructor(message = 'انتهت جلسة Google Drive — أعد الربط للمتابعة.') {
    super(message);
    this.name = 'DriveAuthError';
  }
}

export interface DriveUploadResult {
  fileId: string;
  fileName: string;
  size: number;
}

const folderIdCacheByUid = new Map<string, string>();

function requireToken(uid?: string | null): string {
  const token = getDriveAccessToken(uid);
  if (!token) throw new DriveAuthError();
  return token;
}

const verifiedFileCache = new Map<string, boolean>();

export function isPdfFilename(name?: string | null): boolean {
  return Boolean(name && /\.pdf$/i.test(name.trim()));
}

export function isPptxFilename(name?: string | null): boolean {
  return Boolean(name && /\.(pptx|ppsx|potx|pptm|ppsm|potm|sldx|sldm|ppt|pps|pot)$/i.test(name.trim()));
}

function sanitizeAudioFileName(title: string, fallbackId: string, preferredName?: string): string {
  const extMatch = preferredName?.match(/(\.[a-z0-9]{2,5})$/i);
  const ext = extMatch ? extMatch[1].toLowerCase() : '.mp3';
  const clean = title
    .replace(/[\\/:*?"<>|\u0000-\u001F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 108);
  const base = clean || `lecture_${fallbackId.slice(0, 12)}`;
  return /\.(mp3|m4a|wav|aac|ogg|opus|flac|webm|mp4|mov|mkv|avi|3gp)$/i.test(base)
    ? base
    : `${base}${ext}`;
}

export function clearDriveFolderCache(): void {
  folderIdCacheByUid.clear();
}

/**
 * Find or create the app's dedicated folder inside the signed-in user's own Google Drive.
 * Uses the least-privilege drive.file scope so the app only ever sees files it created.
 */
export async function ensureAppDriveFolder(uid: string, tokenOverride?: string): Promise<string> {
  const token = tokenOverride || requireToken(uid);
  const cached = folderIdCacheByUid.get(uid);
  if (cached) {
    // Quickly verify the cached folder still exists and isn't trashed.
    try {
      const checkRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cached)}?fields=id,trashed`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (checkRes.status === 401) {
        clearDriveAccessToken();
        throw new DriveAuthError();
      }
      if (checkRes.ok) {
        const meta = (await checkRes.json()) as { id?: string; trashed?: boolean };
        if (meta.id && !meta.trashed) return meta.id;
      }
    } catch (err) {
      if (err instanceof DriveAuthError) throw err;
    }
    folderIdCacheByUid.delete(uid);
  }

  const query = encodeURIComponent(
    `mimeType = 'application/vnd.google-apps.folder' and trashed = false and appProperties has { key='app' and value='${DRIVE_APP_TAG}' }`
  );
  const listRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${query}&fields=files(id,name)&pageSize=5&spaces=drive`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (listRes.status === 401) {
    clearDriveAccessToken();
    throw new DriveAuthError();
  }
  if (!listRes.ok) {
    throw new Error('تعذّر الوصول لمجلد التطبيق على Google Drive.');
  }
  const listData = (await listRes.json()) as { files?: Array<{ id?: string; name?: string }> };
  const existingId = listData.files?.[0]?.id;
  if (existingId) {
    folderIdCacheByUid.set(uid, existingId);
    return existingId;
  }

  const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: DRIVE_FOLDER_NAME,
      mimeType: 'application/vnd.google-apps.folder',
      appProperties: { app: DRIVE_APP_TAG },
    }),
  });
  if (createRes.status === 401) {
    clearDriveAccessToken();
    throw new DriveAuthError();
  }
  if (!createRes.ok) {
    throw new Error('تعذّر إنشاء مجلد التسجيلات في Google Drive.');
  }
  const created = (await createRes.json()) as { id?: string };
  if (!created.id) {
    throw new Error('تعذّر إنشاء مجلد التسجيلات في Google Drive.');
  }
  folderIdCacheByUid.set(uid, created.id);
  return created.id;
}

/**
 * Upload a compact lecture audio blob to the current user's own Google Drive using
 * resumable upload so even 1-2 hour lectures upload reliably with live progress %.
 */
export async function uploadAudioBlobToDrive(opts: {
  uid: string;
  lectureId: string;
  title: string;
  blob: Blob;
  originalName?: string;
  token?: string;
  onProgress?: (pct: number) => void;
}): Promise<DriveUploadResult> {
  const token = opts.token || requireToken(opts.uid);
  const folderId = await ensureAppDriveFolder(opts.uid, token);
  const fileName = sanitizeAudioFileName(opts.title, opts.lectureId, opts.originalName);
  const mimeType = opts.blob.type || 'audio/mpeg';

  // Step 1: initiate resumable upload session
  const initRes = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(opts.blob.size),
      },
      body: JSON.stringify({
        name: fileName,
        parents: [folderId],
        mimeType,
        appProperties: {
          app: DRIVE_APP_TAG,
          lectureId: opts.lectureId,
        },
      }),
    }
  );
  if (initRes.status === 401) {
    clearDriveAccessToken();
    throw new DriveAuthError();
  }
  if (!initRes.ok) {
    throw new Error('تعذّر بدء رفع الملف الصوتي إلى Google Drive.');
  }
  const uploadUrl = initRes.headers.get('Location');
  if (!uploadUrl) {
    throw new Error('لم يصل رابط الرفع من Google Drive.');
  }

  // Step 2: PUT binary payload via XHR for reliable progress updates
  const uploaded = await new Promise<{ id?: string; name?: string; size?: string }>(
    (resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', uploadUrl, true);
      xhr.setRequestHeader('Content-Type', mimeType);
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && opts.onProgress) {
          const pct = Math.min(99, Math.max(1, Math.round((ev.loaded / ev.total) * 100)));
          opts.onProgress(pct);
        }
      };
      xhr.onload = () => {
        if (xhr.status === 401) {
          clearDriveAccessToken();
          reject(new DriveAuthError());
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText || '{}') as { id?: string; name?: string; size?: string });
          } catch {
            reject(new Error('استجابة غير صالحة من Google Drive بعد الرفع.'));
          }
          return;
        }
        reject(new Error('فشل رفع الملف الصوتي إلى Google Drive.'));
      };
      xhr.onerror = () => reject(new Error('انقطع الاتصال أثناء رفع الصوت إلى Google Drive.'));
      xhr.send(opts.blob);
    }
  );

  if (!uploaded.id) {
    throw new Error('لم يتم استلام معرّف الملف من Google Drive.');
  }
  opts.onProgress?.(100);
  return {
    fileId: uploaded.id,
    fileName: uploaded.name || fileName,
    size: Number(uploaded.size || opts.blob.size),
  };
}

/**
 * Download an audio recording from the current user's own Google Drive.
 */
export async function downloadAudioFromDrive(
  fileId: string,
  uid?: string | null,
  tokenOverride?: string
): Promise<Blob> {
  const token = tokenOverride || requireToken(uid);
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (res.status === 401) {
    clearDriveAccessToken();
    throw new DriveAuthError();
  }
  if (res.status === 404) {
    throw new Error('ملف الصوت مش موجود في Google Drive (ممكن يكون اتمسح من حسابك).');
  }
  if (!res.ok) {
    throw new Error('تعذّر تحميل الصوت من Google Drive.');
  }
  const blob = await res.blob();
  if (!blob || blob.size === 0) {
    throw new Error('ملف الصوت المحمّل من Google Drive فارغ.');
  }
  return blob;
}

/**
 * Delete any lecture file (audio, video, PDF, or slides) from the user's own Google Drive.
 * Treats 404 (already deleted) as success.
 */
export async function deleteFileFromDrive(
  fileId: string,
  uid?: string | null,
  tokenOverride?: string
): Promise<boolean> {
  if (!fileId) return false;
  const token = tokenOverride || requireToken(uid);
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }
  );
  if (res.status === 401) {
    clearDriveAccessToken();
    throw new DriveAuthError();
  }
  if (res.status === 404 || res.status === 204 || res.ok) {
    return true;
  }
  throw new Error('تعذّر حذف الملف من Google Drive.');
}

/**
 * Delete a lecture's audio copy from the user's own Google Drive.
 */
export async function deleteAudioFromDrive(
  fileId: string,
  uid?: string | null,
  tokenOverride?: string
): Promise<boolean> {
  return deleteFileFromDrive(fileId, uid, tokenOverride);
}

function sanitizeSlidesFileName(title: string, fallbackId: string, preferredName?: string): string {
  const extMatch = preferredName?.match(/(\.[a-z0-9]{2,5})$/i);
  const ext = extMatch ? extMatch[1].toLowerCase() : '.pdf';
  const clean = title
    .replace(/[\\/:*?"<>|\u0000-\u001F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 102);
  const base = clean || `slides_${fallbackId.slice(0, 12)}`;
  if (/\.(pdf|pptx|ppsx|potx|pptm|ppsm|potm|sldx|sldm|ppt|pps|pot)$/i.test(base)) {
    return base;
  }
  return ext === '.pdf' ? `${base} — slides.pdf` : `${base}${ext}`;
}

/**
 * Upload a lecture's slides file (PDF or original PPTX/PPT) to the current user's own Google Drive folder
 * using resumable upload so slides survive server restarts and sync across devices.
 */
export async function uploadSlidesBlobToDrive(opts: {
  uid: string;
  lectureId: string;
  title: string;
  blob: Blob;
  originalName?: string;
  token?: string;
  onProgress?: (pct: number) => void;
}): Promise<DriveUploadResult> {
  const token = opts.token || requireToken(opts.uid);
  const folderId = await ensureAppDriveFolder(opts.uid, token);
  const fileName = sanitizeSlidesFileName(opts.title, opts.lectureId, opts.originalName);
  const isPpt = isPptxFilename(fileName);
  const mimeType =
    opts.blob.type ||
    (isPpt
      ? 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
      : 'application/pdf');

  const initRes = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(opts.blob.size),
      },
      body: JSON.stringify({
        name: fileName,
        parents: [folderId],
        mimeType,
        appProperties: {
          app: DRIVE_APP_TAG,
          lectureId: opts.lectureId,
          kind: 'slides',
        },
      }),
    }
  );
  if (initRes.status === 401) {
    clearDriveAccessToken();
    throw new DriveAuthError();
  }
  if (!initRes.ok) {
    throw new Error('تعذّر بدء رفع ملف السلايدات إلى Google Drive.');
  }
  const uploadUrl = initRes.headers.get('Location');
  if (!uploadUrl) {
    throw new Error('لم يصل رابط رفع السلايدات من Google Drive.');
  }

  const uploaded = await new Promise<{ id?: string; name?: string; size?: string }>(
    (resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', uploadUrl, true);
      xhr.setRequestHeader('Content-Type', mimeType);
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && opts.onProgress) {
          const pct = Math.min(99, Math.max(1, Math.round((ev.loaded / ev.total) * 100)));
          opts.onProgress(pct);
        }
      };
      xhr.onload = () => {
        if (xhr.status === 401) {
          clearDriveAccessToken();
          reject(new DriveAuthError());
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(
              JSON.parse(xhr.responseText || '{}') as { id?: string; name?: string; size?: string }
            );
          } catch {
            reject(new Error('استجابة غير صالحة من Google Drive بعد رفع السلايدات.'));
          }
          return;
        }
        reject(new Error('فشل رفع ملف السلايدات إلى Google Drive.'));
      };
      xhr.onerror = () => reject(new Error('انقطع الاتصال أثناء رفع السلايدات إلى Google Drive.'));
      xhr.send(opts.blob);
    }
  );

  if (!uploaded.id) {
    throw new Error('لم يتم استلام معرّف ملف السلايدات من Google Drive.');
  }
  opts.onProgress?.(100);
  return {
    fileId: uploaded.id,
    fileName: uploaded.name || fileName,
    size: Number(uploaded.size || opts.blob.size),
  };
}

/**
 * Download a slides PDF from the current user's own Google Drive.
 */
export async function downloadSlidesFromDrive(
  fileId: string,
  uid?: string | null,
  tokenOverride?: string
): Promise<Blob> {
  const token = tokenOverride || requireToken(uid);
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (res.status === 401) {
    clearDriveAccessToken();
    throw new DriveAuthError();
  }
  if (res.status === 404) {
    throw new Error('ملف السلايدات مش موجود في Google Drive (ممكن يكون اتمسح من حسابك).');
  }
  if (!res.ok) {
    throw new Error('تعذّر تحميل السلايدات من Google Drive.');
  }
  const blob = await res.blob();
  if (!blob || blob.size === 0) {
    throw new Error('ملف السلايدات المحمّل من Google Drive فارغ.');
  }
  return blob;
}

export function clearDriveVerificationCache(fileId?: string): void {
  if (fileId) verifiedFileCache.delete(fileId);
  else verifiedFileCache.clear();
}

/**
 * Live check against Google Drive API to verify a file really exists, is not trashed,
 * and has non-zero size before ever displaying it as "محفوظ".
 */
export async function verifyDriveFileExists(
  fileId: string,
  uid?: string | null,
  tokenOverride?: string,
  opts?: { bypassCache?: boolean }
): Promise<boolean> {
  const cleanId = fileId.trim();
  if (!cleanId) return false;
  if (!opts?.bypassCache && verifiedFileCache.has(cleanId)) {
    return verifiedFileCache.get(cleanId) === true;
  }
  const token = tokenOverride || requireToken(uid);
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cleanId)}?fields=id,trashed,size`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (res.status === 401) {
    clearDriveAccessToken();
    throw new DriveAuthError();
  }
  if (res.status === 404) {
    verifiedFileCache.set(cleanId, false);
    return false;
  }
  if (!res.ok) {
    throw new Error('تعذّر التحقق من وجود الملف على Google Drive.');
  }
  const meta = (await res.json()) as { id?: string; trashed?: boolean; size?: string | number };
  const exists = Boolean(
    meta.id && !meta.trashed && (meta.size === undefined || Number(meta.size) > 0)
  );
  verifiedFileCache.set(cleanId, exists);
  return exists;
}
