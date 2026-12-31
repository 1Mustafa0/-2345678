import { useEffect, useState } from 'react';
import {
  type DriveLectureStub,
  uploadAndVerifyAudioToDrive,
  uploadAndVerifySlidesToDrive,
} from './driveSync';
import { getDriveAccessToken } from './firebase';
import { DriveAuthError } from './googleDrive';

export type BackgroundDriveJobStatus = 'uploading' | 'done' | 'error' | 'auth_error';

export interface BackgroundDriveUploadJob {
  lectureId: string;
  uid: string;
  title: string;
  status: BackgroundDriveJobStatus;
  progressPct: number;
  label: string;
  errorMessage: string | null;
  audioDone: boolean;
  slidesDone: boolean;
  hasAudioFile: boolean;
  hasSlidesFile: boolean;
  driveUploadMs?: number;
  startedAtMs: number;
  updatedAtMs: number;
}

interface InternalJobState {
  snapshot: BackgroundDriveUploadJob;
  lectureStub: DriveLectureStub;
  audioFile: File | null;
  slidesFile: File | null;
  onFileVerified?: (fileId: string) => void;
  promise: Promise<void> | null;
}

const jobs = new Map<string, InternalJobState>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // Never break sibling subscribers
    }
  }
}

function updateJob(lectureId: string, patch: Partial<BackgroundDriveUploadJob>): void {
  const entry = jobs.get(lectureId);
  if (!entry) return;
  entry.snapshot = {
    ...entry.snapshot,
    ...patch,
    updatedAtMs: Date.now(),
  };
  emit();
}

export function getDriveUploadJob(lectureId?: string | null): BackgroundDriveUploadJob | null {
  if (!lectureId) return null;
  return jobs.get(lectureId)?.snapshot ?? null;
}

export function isDriveUploadJobActiveOrFailed(lectureId?: string | null): boolean {
  const snap = getDriveUploadJob(lectureId);
  if (!snap) return false;
  return snap.status === 'uploading' || snap.status === 'error' || snap.status === 'auth_error';
}

export function listDriveUploadJobs(): BackgroundDriveUploadJob[] {
  return Array.from(jobs.values())
    .map((entry) => entry.snapshot)
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

export function dismissDriveUploadJob(lectureId: string): void {
  const entry = jobs.get(lectureId);
  if (!entry || entry.snapshot.status === 'uploading') return;
  jobs.delete(lectureId);
  emit();
}

async function runJob(lectureId: string, tokenOverride?: string): Promise<void> {
  const entry = jobs.get(lectureId);
  if (!entry) return;

  const { snapshot, lectureStub } = entry;
  const activeToken = tokenOverride || getDriveAccessToken(snapshot.uid);

  if (!activeToken) {
    updateJob(lectureId, {
      status: 'auth_error',
      progressPct: 0,
      label: 'انتهى تصريح Google Drive — الملفات لسه ما اتحفظتش سحابياً.',
      errorMessage: 'انتهى تصريح Google Drive. أعد الربط وحاول تاني لحفظ الملفات سحابياً (التفريغ شغال عادي).',
    });
    return;
  }

  const attemptStartedAt = performance.now();
  updateJob(lectureId, {
    status: 'uploading',
    errorMessage: null,
    progressPct: Math.max(snapshot.progressPct, 5),
    label: !snapshot.audioDone && entry.audioFile
      ? 'جاري حفظ التسجيل في Google Drive بالتوازي مع التفريغ…'
      : 'جاري حفظ السلايدات في Google Drive بالتوازي مع التفريغ…',
  });

  try {
    if (!entry.snapshot.audioDone && entry.audioFile) {
      updateJob(lectureId, {
        label: 'جاري حفظ التسجيل في Google Drive بالتوازي مع التفريغ…',
        progressPct: 5,
      });
      const up = await uploadAndVerifyAudioToDrive({
        uid: snapshot.uid,
        lectureId,
        title: snapshot.title,
        blob: entry.audioFile,
        originalName: entry.audioFile.name,
        token: activeToken,
        lectureStub,
        onProgress: (pct) => {
          updateJob(lectureId, {
            progressPct: entry.slidesFile && !entry.snapshot.slidesDone ? Math.round(pct * 0.65) : pct,
          });
        },
      });
      entry.onFileVerified?.(up.fileId);
      updateJob(lectureId, { audioDone: true });
    }

    if (!entry.snapshot.slidesDone && entry.slidesFile) {
      updateJob(lectureId, {
        label: 'جاري حفظ السلايدات في Google Drive بالتوازي مع التفريغ…',
        progressPct: entry.snapshot.audioDone && entry.audioFile ? 65 : 5,
      });
      const up = await uploadAndVerifySlidesToDrive({
        uid: snapshot.uid,
        lectureId,
        title: snapshot.title,
        blob: entry.slidesFile,
        originalName: entry.slidesFile.name,
        token: activeToken,
        lectureStub,
        onProgress: (pct) => {
          updateJob(lectureId, {
            progressPct: entry.audioFile ? Math.round(65 + pct * 0.35) : pct,
          });
        },
      });
      entry.onFileVerified?.(up.fileId);
      updateJob(lectureId, { slidesDone: true });
    }

    const totalDriveMs = Math.max(
      0,
      Math.round((entry.snapshot.driveUploadMs || 0) + (performance.now() - attemptStartedAt))
    );
    // Release heavy Blob references after confirmed Drive + Firestore verification.
    entry.audioFile = null;
    entry.slidesFile = null;
    updateJob(lectureId, {
      status: 'done',
      progressPct: 100,
      label: 'تم حفظ الملفات في Google Drive بنجاح',
      errorMessage: null,
      driveUploadMs: totalDriveMs,
    });
  } catch (err) {
    const partialMs = Math.max(
      0,
      Math.round((entry.snapshot.driveUploadMs || 0) + (performance.now() - attemptStartedAt))
    );
    if (err instanceof DriveAuthError) {
      updateJob(lectureId, {
        status: 'auth_error',
        driveUploadMs: partialMs,
        label: 'انتهى تصريح Google Drive أثناء الحفظ',
        errorMessage:
          'انتهى تصريح Google Drive قبل اكتمال الحفظ السحابي. التفريغ شغال عادي — أعد الربط عشان تكمل رفع الملفات.',
      });
      return;
    }
    const reason = err instanceof Error ? err.message : 'خطأ غير معروف';
    updateJob(lectureId, {
      status: 'error',
      driveUploadMs: partialMs,
      label: 'فشل حفظ الملفات في Google Drive',
      errorMessage: `فشل رفع الملفات لـ Google Drive: ${reason}. التفريغ شغال عادي — تقدر تعيد المحاولة.`,
    });
  }
}

export function startBackgroundDriveUpload(params: {
  uid: string;
  lectureId: string;
  title: string;
  lectureStub: DriveLectureStub;
  audioFile: File | null;
  slidesFile: File | null;
  tokenOverride?: string;
  onFileVerified?: (fileId: string) => void;
}): BackgroundDriveUploadJob | null {
  if (!params.audioFile && !params.slidesFile) return null;

  const existing = jobs.get(params.lectureId);
  if (existing && existing.snapshot.status === 'uploading') {
    return existing.snapshot;
  }

  const now = Date.now();
  const state: InternalJobState = {
    snapshot: {
      lectureId: params.lectureId,
      uid: params.uid,
      title: params.title,
      status: 'uploading',
      progressPct: 2,
      label: 'جاري حفظ الملفات في Google Drive بالتوازي مع التفريغ…',
      errorMessage: null,
      audioDone: !params.audioFile,
      slidesDone: !params.slidesFile,
      hasAudioFile: Boolean(params.audioFile),
      hasSlidesFile: Boolean(params.slidesFile),
      startedAtMs: now,
      updatedAtMs: now,
    },
    lectureStub: params.lectureStub,
    audioFile: params.audioFile,
    slidesFile: params.slidesFile,
    onFileVerified: params.onFileVerified,
    promise: null,
  };
  jobs.set(params.lectureId, state);
  emit();

  state.promise = runJob(params.lectureId, params.tokenOverride).finally(() => {
    const cur = jobs.get(params.lectureId);
    if (cur) cur.promise = null;
  });

  return state.snapshot;
}

export async function retryBackgroundDriveUpload(
  lectureId: string,
  tokenOverride?: string
): Promise<boolean> {
  const entry = jobs.get(lectureId);
  if (!entry) return false;
  if (entry.snapshot.status === 'uploading' && entry.promise) {
    await entry.promise;
    return jobs.get(lectureId)?.snapshot.status === 'done';
  }
  if (!entry.audioFile && !entry.slidesFile) return false;

  entry.promise = runJob(lectureId, tokenOverride).finally(() => {
    const cur = jobs.get(lectureId);
    if (cur) cur.promise = null;
  });
  await entry.promise;
  return entry.snapshot.status === 'done';
}

export function useDriveUploadJob(lectureId?: string | null): BackgroundDriveUploadJob | null {
  const [snap, setSnap] = useState<BackgroundDriveUploadJob | null>(() =>
    getDriveUploadJob(lectureId)
  );

  useEffect(() => {
    const sync = () => setSnap(getDriveUploadJob(lectureId));
    sync();
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
  }, [lectureId]);

  return snap;
}

export function useAllDriveUploadJobs(): BackgroundDriveUploadJob[] {
  const [items, setItems] = useState<BackgroundDriveUploadJob[]>(() => listDriveUploadJobs());

  useEffect(() => {
    const sync = () => setItems(listDriveUploadJobs());
    sync();
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
  }, []);

  return items;
}
