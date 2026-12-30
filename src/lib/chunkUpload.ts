import { getIdTokenHeader } from './firebase';
import type { LectureLanguage, TranscriptSegment } from '../types/lecture';

const FALLBACK_CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB
const MAX_CHUNK_RETRIES = 3;

interface InitUploadResponse {
  uploadId: string;
  chunkSize: number;
}

function describeHttpError(status: number, fallback: string): string {
  if (status === 413) {
    return 'حجم الطلب أكبر من حد الخادم. حدّث الصفحة وجرّب الرفع تاني.';
  }
  if (status === 401 || status === 403) {
    return 'انتهت صلاحية الجلسة — سجّل دخولك بحساب Google وجرّب تاني.';
  }
  if (status === 429) {
    return 'في عدد كبير من عمليات الرفع في نفس الوقت. استنى شوية وجرّب تاني.';
  }
  if (status === 502 || status === 503 || status === 504) {
    return 'السيرفر مشغول أو حصل انقطاع مؤقت أثناء الرفع. جرّب تاني.';
  }
  return fallback;
}

async function parseErrorMessage(res: Response, fallback: string): Promise<string> {
  const text = await res.text().catch(() => '');
  if (text) {
    try {
      const parsed = JSON.parse(text) as { error?: string };
      if (parsed.error) return parsed.error;
    } catch {
      // non-JSON (e.g., nginx HTML error page)
    }
  }
  return describeHttpError(res.status, fallback);
}

function putChunkWithProgress(
  url: string,
  blob: Blob,
  authHeader: string | undefined,
  onProgress: (loadedBytes: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    if (authHeader) {
      xhr.setRequestHeader('Authorization', authHeader);
    }
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) onProgress(ev.loaded);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(blob.size);
        resolve();
        return;
      }
      let msg = '';
      try {
        const parsed = JSON.parse(xhr.responseText) as { error?: string };
        msg = parsed.error || '';
      } catch {
        // non-JSON response
      }
      const err = new Error(
        msg || describeHttpError(xhr.status, `حصلت مشكلة في رفع جزء من الملف (كود ${xhr.status}).`)
      ) as Error & { status?: number };
      err.status = xhr.status;
      reject(err);
    };
    xhr.onerror = () => {
      const err = new Error('الاتصال انقطع أثناء الرفع.') as Error & { status?: number };
      err.status = 0;
      reject(err);
    };
    xhr.send(blob);
  });
}

async function uploadFileInChunks(params: {
  uploadId: string;
  kind: 'media' | 'slides';
  file: File;
  chunkSize: number;
  baseUploadedBytes: number;
  totalBytes: number;
  onProgress: (pct: number, uploadedBytes: number) => void;
}): Promise<number> {
  const { uploadId, kind, file, chunkSize, baseUploadedBytes, totalBytes, onProgress } = params;
  const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
  let uploadedForFile = 0;

  for (let i = 0; i < totalChunks; i++) {
    const start = i * chunkSize;
    const end = Math.min(file.size, start + chunkSize);
    const chunkBlob = file.slice(start, end);

    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= MAX_CHUNK_RETRIES; attempt++) {
      try {
        // Refresh auth token before each chunk so 1GB+ uploads never expire mid-transfer
        const tokenHdr = await getIdTokenHeader();
        await putChunkWithProgress(
          `/api/uploads/${encodeURIComponent(uploadId)}/chunk?kind=${kind}&index=${i}`,
          chunkBlob,
          tokenHdr.Authorization,
          (chunkLoaded) => {
            const currentBytes = baseUploadedBytes + uploadedForFile + chunkLoaded;
            const pct = totalBytes > 0 ? Math.min(99, Math.round((currentBytes / totalBytes) * 100)) : 0;
            onProgress(pct, currentBytes);
          }
        );
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        const status = (e as { status?: number })?.status ?? 0;
        const retryable = status === 0 || status === 408 || status === 429 || status >= 500;
        if (!retryable || attempt === MAX_CHUNK_RETRIES) {
          throw e;
        }
        await new Promise((r) => window.setTimeout(r, 700 * attempt));
      }
    }
    if (lastErr) throw lastErr;
    uploadedForFile += chunkBlob.size;
  }

  return baseUploadedBytes + uploadedForFile;
}

export async function uploadLectureChunked(params: {
  lectureId?: string;
  title: string;
  course: string;
  language: LectureLanguage;
  mediaFile: File | null;
  slidesFile: File | null;
  slideTexts?: string[];
  extractVideoSlides?: boolean;
  driveUploadMs?: number;
  checkpointChunks?: {
    chunkCount?: number;
    segmentsByIndex: Record<string, TranscriptSegment[]>;
  };
  onProgress: (pct: number, label: string) => void;
}): Promise<string> {
  const {
    lectureId,
    title,
    course,
    language,
    mediaFile,
    slidesFile,
    slideTexts,
    extractVideoSlides,
    driveUploadMs,
    checkpointChunks,
    onProgress,
  } = params;
  const totalBytes = (mediaFile?.size || 0) + (slidesFile?.size || 0);

  for (let sessionAttempt = 1; sessionAttempt <= 2; sessionAttempt++) {
    onProgress(0, sessionAttempt === 1 ? 'بجهّز رفع الملفات…' : 'بجدّد جلسة الرفع تلقائياً…');

    const initHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(await getIdTokenHeader()),
    };
    const initRes = await fetch('/api/uploads/init', {
      method: 'POST',
      headers: initHeaders,
      body: JSON.stringify({
        ...(lectureId ? { lectureId } : {}),
        ...(typeof driveUploadMs === 'number' && Number.isFinite(driveUploadMs) && driveUploadMs >= 0
          ? { driveUploadMs: Math.round(driveUploadMs) }
          : {}),
        title,
        course,
        language,
        ...(extractVideoSlides === false ? { extractVideoSlides: false } : {}),
        media: mediaFile
          ? { name: mediaFile.name, size: mediaFile.size, type: mediaFile.type || '' }
          : undefined,
        slides: slidesFile
          ? { name: slidesFile.name, size: slidesFile.size, type: slidesFile.type || '' }
          : undefined,
        slideTexts: slideTexts && slideTexts.length ? slideTexts : undefined,
      }),
    });
    if (!initRes.ok) {
      throw new Error(await parseErrorMessage(initRes, 'ما قدرتش أبدأ رفع الملفات، جرب تاني.'));
    }
    const initData = (await initRes.json()) as InitUploadResponse;
    const uploadId = initData.uploadId;
    const chunkSize = initData.chunkSize || FALLBACK_CHUNK_SIZE;

    try {
      let uploadedBytes = 0;
      if (mediaFile) {
        uploadedBytes = await uploadFileInChunks({
          uploadId,
          kind: 'media',
          file: mediaFile,
          chunkSize,
          baseUploadedBytes: uploadedBytes,
          totalBytes,
          onProgress: (pct) => {
            onProgress(pct, `برفع الملفات… ${pct}%`);
          },
        });
      }
      if (slidesFile) {
        uploadedBytes = await uploadFileInChunks({
          uploadId,
          kind: 'slides',
          file: slidesFile,
          chunkSize,
          baseUploadedBytes: uploadedBytes,
          totalBytes,
          onProgress: (pct) => {
            onProgress(pct, `برفع الملفات… ${pct}%`);
          },
        });
      }

      onProgress(100, 'بأكّد استلام الملفات وبدأ المعالجة…');
      const completeHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(await getIdTokenHeader()),
      };
      const completeRes = await fetch(`/api/uploads/${encodeURIComponent(uploadId)}/complete`, {
        method: 'POST',
        headers: completeHeaders,
        ...(checkpointChunks && Object.keys(checkpointChunks.segmentsByIndex || {}).length > 0
          ? { body: JSON.stringify({ checkpointChunks }) }
          : {}),
      });
      if (!completeRes.ok) {
        const msg = await parseErrorMessage(
          completeRes,
          'حصلت مشكلة أثناء تجهيز الملفات بعد الرفع.'
        );
        const err = new Error(msg) as Error & { status?: number };
        err.status = completeRes.status;
        throw err;
      }
      const body = (await completeRes.json()) as { id?: string };
      if (!body.id) {
        throw new Error('السيرفر مرجعش رقم المحاضرة بعد الرفع.');
      }
      return body.id;
    } catch (err) {
      // Best-effort server cleanup of partial chunks
      getIdTokenHeader()
        .then((h) =>
          fetch(`/api/uploads/${encodeURIComponent(uploadId)}`, {
            method: 'DELETE',
            headers: h,
          })
        )
        .catch(() => {});

      const status = (err as { status?: number })?.status;
      if (status === 404 && sessionAttempt === 1) {
        await new Promise((r) => window.setTimeout(r, 800));
        continue;
      }
      throw err;
    }
  }

  throw new Error('تعذر إتمام رفع الملفات، جرّب تاني.');
}

export async function attachAudioChunked(params: {
  lectureId: string;
  mediaFile: File;
  onProgress: (pct: number, label: string) => void;
}): Promise<{ duration: number }> {
  const { lectureId, mediaFile, onProgress } = params;
  const totalBytes = mediaFile.size;

  for (let sessionAttempt = 1; sessionAttempt <= 2; sessionAttempt++) {
    onProgress(0, sessionAttempt === 1 ? 'بجهّز إرفاق ملف الصوت…' : 'بجدّد جلسة الرفع تلقائياً…');

    const initHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(await getIdTokenHeader()),
    };
    const initRes = await fetch('/api/uploads/init', {
      method: 'POST',
      headers: initHeaders,
      body: JSON.stringify({
        media: { name: mediaFile.name, size: mediaFile.size, type: mediaFile.type || '' },
      }),
    });
    if (!initRes.ok) {
      throw new Error(await parseErrorMessage(initRes, 'ما قدرتش أبدأ رفع ملف الصوت.'));
    }
    const initData = (await initRes.json()) as InitUploadResponse;
    const uploadId = initData.uploadId;
    const chunkSize = initData.chunkSize || FALLBACK_CHUNK_SIZE;

    try {
      await uploadFileInChunks({
        uploadId,
        kind: 'media',
        file: mediaFile,
        chunkSize,
        baseUploadedBytes: 0,
        totalBytes,
        onProgress: (pct) => {
          onProgress(pct, `برفق ملف الصوت… ${pct}%`);
        },
      });

      onProgress(100, 'بحوّل الصوت وبربطه بالمحاضرة بدون تفريغ جديد…');
      const attachHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(await getIdTokenHeader()),
      };
      const attachRes = await fetch(
        `/api/uploads/${encodeURIComponent(uploadId)}/attach-audio/${encodeURIComponent(lectureId)}`,
        {
          method: 'POST',
          headers: attachHeaders,
        }
      );
      if (!attachRes.ok) {
        const msg = await parseErrorMessage(attachRes, 'حصلت مشكلة أثناء إرفاق ملف الصوت.');
        const err = new Error(msg) as Error & { status?: number };
        err.status = attachRes.status;
        throw err;
      }
      const body = (await attachRes.json()) as { duration?: number };
      return { duration: Number(body.duration || 0) };
    } catch (err) {
      getIdTokenHeader()
        .then((h) =>
          fetch(`/api/uploads/${encodeURIComponent(uploadId)}`, {
            method: 'DELETE',
            headers: h,
          })
        )
        .catch(() => {});

      const status = (err as { status?: number })?.status;
      if (status === 404 && sessionAttempt === 1) {
        await new Promise((r) => window.setTimeout(r, 800));
        continue;
      }
      throw err;
    }
  }

  throw new Error('تعذر إرفاق ملف الصوت، جرّب تاني.');
}

export async function reprocessVideoChunked(params: {
  lectureId: string;
  videoFile: File;
  title: string;
  course?: string;
  language?: LectureLanguage;
  onProgress: (pct: number, label: string) => void;
}): Promise<string> {
  const { lectureId, videoFile, title, course, language, onProgress } = params;
  const totalBytes = videoFile.size;

  for (let sessionAttempt = 1; sessionAttempt <= 2; sessionAttempt++) {
    onProgress(0, sessionAttempt === 1 ? 'بجهّز رفع الفيديو للمحاضرة…' : 'بجدّد جلسة الرفع تلقائياً…');

    const initHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(await getIdTokenHeader()),
    };
    const initRes = await fetch('/api/uploads/init', {
      method: 'POST',
      headers: initHeaders,
      body: JSON.stringify({
        title,
        course,
        language: language || 'auto',
        extractVideoSlides: true,
        media: { name: videoFile.name, size: videoFile.size, type: videoFile.type || '' },
      }),
    });
    if (!initRes.ok) {
      throw new Error(await parseErrorMessage(initRes, 'ما قدرتش أبدأ رفع الفيديو.'));
    }
    const initData = (await initRes.json()) as InitUploadResponse;
    const uploadId = initData.uploadId;
    const chunkSize = initData.chunkSize || FALLBACK_CHUNK_SIZE;

    try {
      await uploadFileInChunks({
        uploadId,
        kind: 'media',
        file: videoFile,
        chunkSize,
        baseUploadedBytes: 0,
        totalBytes,
        onProgress: (pct) => {
          onProgress(pct, `برفع الفيديو… ${pct}%`);
        },
      });

      onProgress(100, 'ببدأ استخراج السلايدات من الفيديو تلقائياً…');
      const finishHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(await getIdTokenHeader()),
      };
      const finishRes = await fetch(
        `/api/uploads/${encodeURIComponent(uploadId)}/reprocess-video/${encodeURIComponent(lectureId)}`,
        {
          method: 'POST',
          headers: finishHeaders,
          body: JSON.stringify({
            title,
            course,
            language: language || 'auto',
          }),
        }
      );
      if (!finishRes.ok) {
        const msg = await parseErrorMessage(finishRes, 'حصلت مشكلة أثناء بدء معالجة الفيديو.');
        const err = new Error(msg) as Error & { status?: number };
        err.status = finishRes.status;
        throw err;
      }
      return lectureId;
    } catch (err) {
      getIdTokenHeader()
        .then((h) =>
          fetch(`/api/uploads/${encodeURIComponent(uploadId)}`, {
            method: 'DELETE',
            headers: h,
          })
        )
        .catch(() => {});

      const status = (err as { status?: number })?.status;
      if (status === 404 && sessionAttempt === 1) {
        await new Promise((r) => window.setTimeout(r, 800));
        continue;
      }
      throw err;
    }
  }

  throw new Error('تعذر رفع الفيديو للمعالجة، جرّب تاني.');
}

