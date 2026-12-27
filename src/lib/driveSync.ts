import {
  ensureCloudLectureDoc,
  getCloudLectureDriveMeta,
  saveCloudLectureDriveAudio,
  saveCloudLectureDriveSlides,
} from './cloudStore';
import {
  type DriveUploadResult,
  uploadAudioBlobToDrive,
  uploadSlidesBlobToDrive,
  verifyDriveFileExists,
} from './googleDrive';
import type { LectureMeta } from '../types/lecture';

export type FileDriveStatus = 'saved' | 'pending' | 'uploading' | 'failed';

export const FILE_DRIVE_STATUS_LABELS: Record<FileDriveStatus, string> = {
  saved: 'محفوظ',
  pending: 'لسه',
  uploading: 'جاري الحفظ…',
  failed: 'فشل',
};

export interface DriveLectureStub {
  id: string;
  title: string;
  course?: string;
  status?: LectureMeta['status'];
  slidesSourceType?: LectureMeta['slidesSourceType'];
  sectionMode?: LectureMeta['sectionMode'];
  slideCount?: number;
  hasAudio: boolean;
  hasSlides: boolean;
}

export interface VerifiedDriveUploadOpts {
  uid: string;
  lectureId: string;
  title: string;
  blob: Blob;
  originalName?: string;
  token?: string;
  lectureStub?: DriveLectureStub;
  onProgress?: (pct: number) => void;
  onStage?: (stage: 'uploading' | 'verifying' | 'saving') => void;
}

/**
 * Strict verified audio upload:
 * 1) Ensures the Firestore lecture document exists.
 * 2) Uploads audio to Google Drive.
 * 3) Verifies directly against Google Drive API that the file exists, isn't trashed, and has size > 0.
 * 4) Writes driveAudioFileId/driveAudioName to Firestore.
 * 5) Reads the ID back from Firestore to confirm it persisted before returning success.
 */
export async function uploadAndVerifyAudioToDrive(
  opts: VerifiedDriveUploadOpts
): Promise<DriveUploadResult> {
  if (!opts.blob || opts.blob.size === 0) {
    throw new Error('ملف الصوت فارغ ولا يمكن رفعه إلى Drive.');
  }

  if (opts.lectureStub) {
    await ensureCloudLectureDoc(opts.uid, opts.lectureStub);
  }

  opts.onStage?.('uploading');
  const uploaded = await uploadAudioBlobToDrive({
    uid: opts.uid,
    lectureId: opts.lectureId,
    title: opts.title,
    blob: opts.blob,
    originalName: opts.originalName,
    token: opts.token,
    onProgress: opts.onProgress,
  });

  opts.onStage?.('verifying');
  const existsInDrive = await verifyDriveFileExists(uploaded.fileId, opts.uid, opts.token, {
    bypassCache: true,
  });
  if (!existsInDrive) {
    throw new Error('الملف اترفع لكن لم يظهر بعد في Google Drive.');
  }

  opts.onStage?.('saving');
  await saveCloudLectureDriveAudio(opts.uid, opts.lectureId, uploaded.fileId, uploaded.fileName);
  const readBack = await getCloudLectureDriveMeta(opts.uid, opts.lectureId);
  if (readBack.driveAudioFileId !== uploaded.fileId) {
    throw new Error('تم رفع الصوت لـ Drive لكن فشل تأكيد تسجيل معرّفه في Firestore.');
  }

  return uploaded;
}

/**
 * Strict verified slides upload (PDF or original PPTX/PPT):
 * Same 5-step Drive-existence + Firestore-read-back contract as audio.
 */
export async function uploadAndVerifySlidesToDrive(
  opts: VerifiedDriveUploadOpts
): Promise<DriveUploadResult> {
  if (!opts.blob || opts.blob.size === 0) {
    throw new Error('ملف السلايدات فارغ ولا يمكن رفعه إلى Drive.');
  }

  if (opts.lectureStub) {
    await ensureCloudLectureDoc(opts.uid, opts.lectureStub);
  }

  opts.onStage?.('uploading');
  const uploaded = await uploadSlidesBlobToDrive({
    uid: opts.uid,
    lectureId: opts.lectureId,
    title: opts.title,
    blob: opts.blob,
    originalName: opts.originalName,
    token: opts.token,
    onProgress: opts.onProgress,
  });

  opts.onStage?.('verifying');
  const existsInDrive = await verifyDriveFileExists(uploaded.fileId, opts.uid, opts.token, {
    bypassCache: true,
  });
  if (!existsInDrive) {
    throw new Error('ملف السلايدات اترفع لكن لم يظهر بعد في Google Drive.');
  }

  opts.onStage?.('saving');
  await saveCloudLectureDriveSlides(opts.uid, opts.lectureId, uploaded.fileId, uploaded.fileName);
  const readBack = await getCloudLectureDriveMeta(opts.uid, opts.lectureId);
  if (readBack.driveSlidesFileId !== uploaded.fileId) {
    throw new Error('تم رفع السلايدات لـ Drive لكن فشل تأكيد تسجيل معرّفها في Firestore.');
  }

  return uploaded;
}

/**
 * Compute strict per-file status for UI badges.
 * Never returns 'saved' unless BOTH a Firestore fileId exists AND live Drive verification confirmed true.
 */
export function resolveStrictFileStatus(params: {
  needed: boolean;
  fileId?: string;
  verifiedMap: Record<string, boolean>;
  runtimeOverride?: 'uploading' | 'failed';
}): FileDriveStatus | null {
  if (!params.needed) return null;
  if (params.runtimeOverride === 'uploading') return 'uploading';
  if (params.runtimeOverride === 'failed') return 'failed';
  const cleanId = params.fileId?.trim();
  if (!cleanId) return 'pending';
  const check = params.verifiedMap[cleanId];
  if (check === true) return 'saved';
  if (check === false) return 'failed';
  return 'pending';
}
