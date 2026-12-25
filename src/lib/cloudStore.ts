import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import type {
  AnalyzedSegment,
  CourseFolder,
  LectureDetail,
  LectureMeta,
  PptSlideAsset,
  SharedLecturePayload,
  SlideSummary,
  StudyKit,
} from '../types/lecture';
import { db, handleFirestoreError, OperationType } from './firebase';
import type { Theme } from './theme';

function safeDocId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 120);
  return cleaned || 'item';
}

function stableCourseId(name: string): string {
  // Deterministic safe alphanumeric ID so duplicate course names never fork.
  let hash = 2166136261;
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `course_${(hash >>> 0).toString(16)}`;
}

export async function syncUserProfile(
  user: User,
  preferredTheme: Theme
): Promise<Theme | null> {
  if (!user.emailVerified) return null;
  const path = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  try {
    const snap = await getDoc(ref);
    const displayName = (user.displayName || user.email?.split('@')[0] || 'طالب').slice(0, 120);
    const photoURL = (user.photoURL || '').slice(0, 500);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        email: (user.email || '').slice(0, 254),
        displayName,
        ...(photoURL ? { photoURL } : {}),
        preferredTheme,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return preferredTheme;
    }
    const data = snap.data() as { preferredTheme?: Theme; displayName?: string; photoURL?: string };
    if (data.displayName !== displayName || (photoURL && data.photoURL !== photoURL)) {
      await updateDoc(ref, {
        displayName,
        ...(photoURL ? { photoURL } : {}),
        updatedAt: serverTimestamp(),
      });
    }
    return data.preferredTheme === 'dark' || data.preferredTheme === 'light'
      ? data.preferredTheme
      : null;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function saveCloudTheme(uid: string, theme: Theme): Promise<void> {
  const path = `users/${uid}`;
  try {
    await updateDoc(doc(db, 'users', uid), {
      preferredTheme: theme,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    // Non-fatal preference sync failure
    console.warn('Theme sync skipped:', error instanceof Error ? error.message : String(error));
  }
}

export async function listCloudCourses(uid: string): Promise<string[]> {
  const path = `users/${uid}/courses`;
  try {
    const q = query(
      collection(db, 'users', uid, 'courses'),
      where('ownerId', '==', uid),
      limit(100)
    );
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => String((d.data() as { name?: string }).name || '').trim())
      .filter(Boolean);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveCloudCourse(uid: string, name: string, folderId?: string): Promise<void> {
  const clean = name.trim().slice(0, 80);
  if (!clean) return;
  const courseId = stableCourseId(clean);
  const path = `users/${uid}/courses/${courseId}`;
  const ref = doc(db, 'users', uid, 'courses', courseId);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        name: clean,
        ...(folderId ? { folderId: safeDocId(folderId) } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else if (folderId !== undefined) {
      await updateDoc(ref, {
        folderId: folderId ? safeDocId(folderId) : '',
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteCloudCourse(uid: string, name: string): Promise<void> {
  const courseId = stableCourseId(name.trim());
  const path = `users/${uid}/courses/${courseId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'courses', courseId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function renameCloudCourse(
  uid: string,
  oldName: string,
  newName: string,
  fallbackFolderId?: string
): Promise<void> {
  const cleanOld = oldName.trim().slice(0, 80);
  const cleanNew = newName.trim().slice(0, 80);
  if (!cleanOld || !cleanNew || cleanOld === cleanNew || cleanOld === 'عام' || cleanNew === 'عام') {
    return;
  }
  const oldId = stableCourseId(cleanOld);
  const newId = stableCourseId(cleanNew);
  const oldRef = doc(db, 'users', uid, 'courses', oldId);
  const newRef = doc(db, 'users', uid, 'courses', newId);
  const path = `users/${uid}/courses/${oldId}`;
  try {
    const oldSnap = await getDoc(oldRef);
    const rawFolderId = oldSnap.exists()
      ? String((oldSnap.data() as { folderId?: string }).folderId || '').trim()
      : String(fallbackFolderId || '').trim();
    const preservedFolderId = rawFolderId ? safeDocId(rawFolderId) : '';

    if (newId !== oldId) {
      const newSnap = await getDoc(newRef);
      if (!newSnap.exists()) {
        await setDoc(newRef, {
          ownerId: uid,
          name: cleanNew,
          ...(preservedFolderId ? { folderId: preservedFolderId } : {}),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else if (preservedFolderId && !(newSnap.data() as { folderId?: string }).folderId) {
        await updateDoc(newRef, {
          folderId: preservedFolderId,
          updatedAt: serverTimestamp(),
        });
      }
      if (oldSnap.exists()) {
        await deleteDoc(oldRef);
      }
    } else if (oldSnap.exists()) {
      await updateDoc(oldRef, {
        name: cleanNew,
        updatedAt: serverTimestamp(),
      });
    }

    const lecSnap = await getDocs(
      query(
        collection(db, 'users', uid, 'lectures'),
        where('ownerId', '==', uid),
        limit(500)
      )
    );
    const toUpdate = lecSnap.docs.filter(
      (d) => String((d.data() as { course?: string }).course || '').trim() === cleanOld
    );
    for (let i = 0; i < toUpdate.length; i += 350) {
      const batch = writeBatch(db);
      for (const d of toUpdate.slice(i, i + 350)) {
        batch.update(d.ref, {
          course: cleanNew,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function listCloudCourseFolders(uid: string): Promise<CourseFolder[]> {
  const path = `users/${uid}/courseFolders`;
  try {
    const q = query(
      collection(db, 'users', uid, 'courseFolders'),
      where('ownerId', '==', uid),
      limit(100)
    );
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => {
        const data = d.data() as { name?: string; createdAt?: { toDate?: () => Date } };
        return {
          id: d.id,
          name: String(data.name || '').trim(),
          createdAt: data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : undefined,
        };
      })
      .filter((f) => Boolean(f.name));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function listCloudCourseFolderMap(uid: string): Promise<Record<string, string>> {
  const path = `users/${uid}/courses`;
  try {
    const q = query(
      collection(db, 'users', uid, 'courses'),
      where('ownerId', '==', uid),
      limit(100)
    );
    const snap = await getDocs(q);
    const map: Record<string, string> = {};
    for (const d of snap.docs) {
      const data = d.data() as { name?: string; folderId?: string };
      const name = String(data.name || '').trim();
      const folderId = String(data.folderId || '').trim();
      if (name && folderId) {
        map[name] = folderId;
      }
    }
    return map;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveCloudCourseFolder(
  uid: string,
  folder: CourseFolder
): Promise<void> {
  const fid = safeDocId(folder.id);
  const name = folder.name.trim().slice(0, 80);
  if (!name) return;
  const path = `users/${uid}/courseFolders/${fid}`;
  try {
    const ref = doc(db, 'users', uid, 'courseFolders', fid);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        name,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        name,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function renameCloudCourseFolder(
  uid: string,
  folderId: string,
  name: string
): Promise<void> {
  const fid = safeDocId(folderId);
  const clean = name.trim().slice(0, 80);
  if (!clean) return;
  const path = `users/${uid}/courseFolders/${fid}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'courseFolders', fid), {
      name: clean,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteCloudCourseFolder(uid: string, folderId: string): Promise<void> {
  const fid = safeDocId(folderId);
  const path = `users/${uid}/courseFolders/${fid}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'courseFolders', fid));
    // Safely unfile any courses referencing this folder without deleting courses or lectures.
    const q = query(
      collection(db, 'users', uid, 'courses'),
      where('ownerId', '==', uid),
      where('folderId', '==', fid),
      limit(100)
    );
    const snap = await getDocs(q);
    for (const d of snap.docs) {
      await updateDoc(d.ref, { folderId: '', updatedAt: serverTimestamp() }).catch(() => {});
    }
    // Safely clear direct folder assignment on lectures pointing to this folder.
    const lecQ = query(
      collection(db, 'users', uid, 'lectures'),
      where('ownerId', '==', uid),
      where('folderId', '==', fid),
      limit(100)
    );
    const lecSnap = await getDocs(lecQ);
    for (const d of lecSnap.docs) {
      await updateDoc(d.ref, { folderId: '', updatedAt: serverTimestamp() }).catch(() => {});
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

function resolveSourceType(lec: LectureMeta | LectureDetail): 'pdf' | 'pptx' | 'ppt' | 'audio' | 'video' {
  const st = lec.slidesSourceType || (lec as LectureDetail).result?.slidesSourceType;
  if (st === 'pptx') return 'pptx';
  if (st === 'ppt') return 'ppt';
  if (st === 'video') return 'video';
  if (lec.hasSlides !== false && (lec as LectureDetail).result?.hasSlides !== false) return 'pdf';
  return 'audio';
}

export interface CloudLectureSyncResult {
  segmentsSaved: number;
  summariesSaved: number;
  slideTextsSaved: number;
}

export async function saveCloudLecture(
  uid: string,
  lec: LectureDetail
): Promise<CloudLectureSyncResult> {
  const lecId = safeDocId(lec.id);
  const path = `users/${uid}/lectures/${lecId}`;
  const ref = doc(db, 'users', uid, 'lectures', lecId);
  const result = lec.result;

  const hasTranscript = Boolean((result?.segments?.length || 0) > 0 || lec.hasTranscript);
  const payloadBase = {
    title: (lec.title || 'محاضرة بدون عنوان').trim().slice(0, 120),
    course: (lec.course || 'عام').trim().slice(0, 80),
    status: lec.status,
    sourceType: resolveSourceType(lec),
    sectionMode: result?.sectionMode || lec.sectionMode || 'slides',
    slideCount: Math.min(600, Math.max(0, Number(result?.slideCount ?? lec.slideCount ?? 0))),
    embeddedVideoCount: Math.min(
      200,
      Math.max(0, Number(result?.embeddedVideoCount ?? lec.embeddedVideoCount ?? 0))
    ),
    hasAudio: Boolean(result?.hasAudio ?? lec.hasAudio ?? true),
    hasSlides: Boolean(result?.hasSlides ?? lec.hasSlides ?? false),
    importantCount: Math.min(
      2000,
      Math.max(
        0,
        Number(
          result?.segments
            ? result.segments.filter((s) => s.important).length
            : lec.importantCount ?? 0
        )
      )
    ),
    hasSummaries: Boolean((result?.slideSummaries?.length || 0) > 0 || lec.hasSummaries),
    hasStudyKit: Boolean(
      (result?.studyKit &&
        (result.studyKit.quiz.length > 0 || result.studyKit.flashcards.length > 0)) ||
        lec.hasStudyKit
    ),
    hasTranscript,
    duration: Math.min(43200, Math.max(0, Number(result?.duration ?? 0))),
    ...(result?.overview ? { overview: result.overview.slice(0, 1200) } : {}),
  };

  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        ...payloadBase,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        status: payloadBase.status,
        slideCount: payloadBase.slideCount,
        embeddedVideoCount: payloadBase.embeddedVideoCount,
        hasAudio: payloadBase.hasAudio,
        hasSlides: payloadBase.hasSlides,
        importantCount: payloadBase.importantCount,
        hasSummaries: payloadBase.hasSummaries,
        hasStudyKit: payloadBase.hasStudyKit,
        hasTranscript: payloadBase.hasTranscript,
        duration: payloadBase.duration,
        ...(payloadBase.overview ? { overview: payloadBase.overview } : {}),
        updatedAt: serverTimestamp(),
      });
    }

    // Write summaries subcollection (parent doc already exists -> Master Gate passes)
    // Merge extracted plain slide sourceText when available so slide text survives even without PDF/Drive.
    const assetTextMap = new Map<number, string>();
    for (const asset of result?.slideAssets || []) {
      const txt = String(asset.text || '').trim();
      if (asset.slide >= 1 && txt) {
        assetTextMap.set(Math.round(asset.slide), txt.slice(0, 2400));
      }
    }
    const existingSummaries = result?.slideSummaries || [];
    const seenSlides = new Set(existingSummaries.map((s) => Math.round(s.slide)));
    const summariesToSave: SlideSummary[] = existingSummaries.map((s) => {
      const slideNum = Math.round(s.slide);
      const srcTxt = s.sourceText || assetTextMap.get(slideNum);
      return srcTxt ? { ...s, sourceText: srcTxt.slice(0, 2400) } : s;
    });
    for (const [slideNum, srcTxt] of assetTextMap.entries()) {
      if (!seenSlides.has(slideNum)) {
        summariesToSave.push({ slide: slideNum, bullets: [], sourceText: srcTxt });
      }
    }
    if (summariesToSave.length > 0) {
      await saveCloudSummaries(uid, lecId, summariesToSave);
    }

    // Write full transcript segments into chunked subcollection so restarts never lose the transcript.
    let segmentsSaved = 0;
    if (result?.segments && result.segments.length > 0) {
      await saveCloudTranscriptChunks(uid, lecId, result.segments);
      segmentsSaved = result.segments.length;
    }

    // Write studyKit subcollection if present
    if (result?.studyKit && (result.studyKit.quiz.length || result.studyKit.flashcards.length)) {
      await saveCloudStudyKit(uid, lecId, result.studyKit);
    }

    return {
      segmentsSaved,
      summariesSaved: summariesToSave.filter((s) => s.bullets.length > 0 || Boolean(s.title) || Boolean(s.takeaway)).length,
      slideTextsSaved: summariesToSave.filter((s) => Boolean(s.sourceText)).length,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function updateCloudLectureMeta(
  uid: string,
  lectureId: string,
  patch: { title: string; course: string; folderId?: string }
): Promise<void> {
  const lecId = safeDocId(lectureId);
  const path = `users/${uid}/lectures/${lecId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'lectures', lecId), {
      title: patch.title.trim().slice(0, 120),
      course: (patch.course.trim() || 'عام').slice(0, 80),
      ...(patch.folderId !== undefined
        ? { folderId: patch.folderId ? safeDocId(patch.folderId) : '' }
        : {}),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateCloudLectureFolder(
  uid: string,
  lectureId: string,
  folderId: string
): Promise<void> {
  const lecId = safeDocId(lectureId);
  const path = `users/${uid}/lectures/${lecId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'lectures', lecId), {
      folderId: folderId ? safeDocId(folderId) : '',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function saveCloudLectureOrder(
  uid: string,
  items: Array<{ id: string; sortOrder: number }>
): Promise<void> {
  if (!items.length) return;
  const path = `users/${uid}/lectures`;
  try {
    for (let i = 0; i < items.length; i += 350) {
      const batch = writeBatch(db);
      for (const item of items.slice(i, i + 350)) {
        const lecId = safeDocId(item.id);
        const order = Math.max(0, Math.min(1000000, Math.round(item.sortOrder)));
        batch.update(doc(db, 'users', uid, 'lectures', lecId), {
          sortOrder: order,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function saveCloudLectureDriveAudio(
  uid: string,
  lectureId: string,
  driveAudioFileId: string,
  driveAudioName: string
): Promise<void> {
  const lecId = safeDocId(lectureId);
  const cleanId = driveAudioFileId.trim();
  if (cleanId && !/^[a-zA-Z0-9_\-]{1,128}$/.test(cleanId)) {
    throw new Error('Invalid Google Drive file ID');
  }
  const cleanName = driveAudioName.trim().slice(0, 160);
  const path = `users/${uid}/lectures/${lecId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'lectures', lecId), {
      driveAudioFileId: cleanId,
      ...(cleanName ? { driveAudioName: cleanName } : {}),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function saveCloudLectureDriveSlides(
  uid: string,
  lectureId: string,
  driveSlidesFileId: string,
  driveSlidesName: string
): Promise<void> {
  const lecId = safeDocId(lectureId);
  const cleanId = driveSlidesFileId.trim();
  if (cleanId && !/^[a-zA-Z0-9_\-]{1,128}$/.test(cleanId)) {
    throw new Error('Invalid Google Drive slides file ID');
  }
  const cleanName = driveSlidesName.trim().slice(0, 160);
  const path = `users/${uid}/lectures/${lecId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'lectures', lecId), {
      driveSlidesFileId: cleanId,
      ...(cleanName ? { driveSlidesName: cleanName } : {}),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function getCloudLectureDriveMeta(
  uid: string,
  lectureId: string
): Promise<{
  driveAudioFileId?: string;
  driveAudioName?: string;
  driveSlidesFileId?: string;
  driveSlidesName?: string;
}> {
  const lecId = safeDocId(lectureId);
  const path = `users/${uid}/lectures/${lecId}`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'lectures', lecId));
    if (!snap.exists()) return {};
    const data = snap.data() as {
      driveAudioFileId?: unknown;
      driveAudioName?: unknown;
      driveSlidesFileId?: unknown;
      driveSlidesName?: unknown;
    };
    const audioId = typeof data.driveAudioFileId === 'string' ? data.driveAudioFileId.trim() : '';
    const audioName = typeof data.driveAudioName === 'string' ? data.driveAudioName.trim() : '';
    const slidesId =
      typeof data.driveSlidesFileId === 'string' ? data.driveSlidesFileId.trim() : '';
    const slidesName = typeof data.driveSlidesName === 'string' ? data.driveSlidesName.trim() : '';
    return {
      ...(audioId ? { driveAudioFileId: audioId } : {}),
      ...(audioName ? { driveAudioName: audioName } : {}),
      ...(slidesId ? { driveSlidesFileId: slidesId } : {}),
      ...(slidesName ? { driveSlidesName: slidesName } : {}),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

const TRANSCRIPT_CHUNK_SIZE = 80;

export async function saveCloudTranscriptChunks(
  uid: string,
  lectureId: string,
  segments: AnalyzedSegment[]
): Promise<void> {
  const lecId = safeDocId(lectureId);
  const basePath = `users/${uid}/lectures/${lecId}/transcriptChunks`;
  if (!segments.length) return;
  try {
    const chunkCount = Math.min(200, Math.ceil(segments.length / TRANSCRIPT_CHUNK_SIZE));
    const batchWrites: Array<{ id: string; chunkIndex: number; segments: AnalyzedSegment[] }> = [];
    for (let c = 0; c < chunkCount; c++) {
      const slice = segments
        .slice(c * TRANSCRIPT_CHUNK_SIZE, (c + 1) * TRANSCRIPT_CHUNK_SIZE)
        .map((seg) => {
          const clean: AnalyzedSegment = {
            start: Number.isFinite(Number(seg.start)) ? Number(seg.start) : 0,
            end: Number.isFinite(Number(seg.end)) ? Number(seg.end) : 0,
            text: String(seg.text || '').slice(0, 1200),
            slide: Math.max(1, Math.min(600, Math.round(Number(seg.slide || 1)))),
            important: Boolean(seg.important),
          };
          if (seg.low) clean.low = true;
          if (typeof seg.pauseBefore === 'number' && seg.pauseBefore > 0) {
            clean.pauseBefore = Number(seg.pauseBefore.toFixed(1));
          }
          if (seg.kind === 'extra' || seg.kind === 'side') clean.kind = seg.kind;
          if (seg.why) clean.why = String(seg.why).slice(0, 260);
          if (seg.userPinned) clean.userPinned = true;
          return clean;
        });
      batchWrites.push({
        id: `c_${String(c).padStart(3, '0')}`,
        chunkIndex: c,
        segments: slice,
      });
    }

    for (let i = 0; i < batchWrites.length; i += 20) {
      const batch = writeBatch(db);
      for (const item of batchWrites.slice(i, i + 20)) {
        const ref = doc(db, 'users', uid, 'lectures', lecId, 'transcriptChunks', item.id);
        batch.set(ref, {
          ownerId: uid,
          chunkIndex: item.chunkIndex,
          segments: item.segments,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }

    await updateDoc(doc(db, 'users', uid, 'lectures', lecId), {
      hasTranscript: true,
      updatedAt: serverTimestamp(),
    }).catch(() => {});
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, basePath);
  }
}

export async function loadCloudTranscriptChunks(
  uid: string,
  lectureId: string
): Promise<AnalyzedSegment[]> {
  const lecId = safeDocId(lectureId);
  const path = `users/${uid}/lectures/${lecId}/transcriptChunks`;
  try {
    const snap = await getDocs(
      query(
        collection(db, 'users', uid, 'lectures', lecId, 'transcriptChunks'),
        where('ownerId', '==', uid),
        limit(200)
      )
    );
    const chunks = snap.docs
      .map((d) => {
        const data = d.data() as { chunkIndex?: number; segments?: AnalyzedSegment[] };
        return {
          chunkIndex: Number(data.chunkIndex ?? 0),
          segments: Array.isArray(data.segments) ? data.segments : [],
        };
      })
      .sort((a, b) => a.chunkIndex - b.chunkIndex);
    const out: AnalyzedSegment[] = [];
    for (const c of chunks) {
      for (const seg of c.segments) {
        if (seg && typeof seg.text === 'string') {
          out.push(seg);
        }
      }
    }
    return out;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveCloudSummaries(
  uid: string,
  lectureId: string,
  summaries: SlideSummary[],
  overview?: string
): Promise<void> {
  const lecId = safeDocId(lectureId);
  const basePath = `users/${uid}/lectures/${lecId}/summaries`;
  try {
    // Chunk batches safely under Firestore's 500-op limit
    for (let i = 0; i < summaries.length; i += 200) {
      const batch = writeBatch(db);
      for (const s of summaries.slice(i, i + 200)) {
        const slideDocId = `s_${Math.max(1, Math.min(600, Math.round(s.slide)))}`;
        const ref = doc(db, 'users', uid, 'lectures', lecId, 'summaries', slideDocId);
        const cleanBullets = (s.bullets || []).map((b) => String(b || '').slice(0, 600)).slice(0, 8);
        const cleanTerms = (s.keyTerms || []).map((t) => String(t || '').slice(0, 80)).slice(0, 8);
        batch.set(
          ref,
          {
            ownerId: uid,
            slide: Math.max(1, Math.min(600, Math.round(s.slide))),
            ...(s.title ? { title: String(s.title).slice(0, 160) } : {}),
            ...(s.takeaway ? { takeaway: String(s.takeaway).slice(0, 400) } : {}),
            bullets: cleanBullets,
            ...(cleanTerms.length ? { keyTerms: cleanTerms } : {}),
            ...(s.examTip ? { examTip: String(s.examTip).slice(0, 320) } : {}),
            ...(s.sourceText ? { sourceText: String(s.sourceText).slice(0, 2400) } : {}),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      }
      await batch.commit();
    }

    if (overview !== undefined) {
      await updateDoc(doc(db, 'users', uid, 'lectures', lecId), {
        hasSummaries: summaries.length > 0,
        ...(overview ? { overview: overview.slice(0, 1200) } : {}),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, basePath);
  }
}

export async function saveCloudStudyKit(
  uid: string,
  lectureId: string,
  studyKit: StudyKit
): Promise<void> {
  const lecId = safeDocId(lectureId);
  const path = `users/${uid}/lectures/${lecId}/studyKit/main`;
  try {
    await setDoc(doc(db, 'users', uid, 'lectures', lecId, 'studyKit', 'main'), {
      ownerId: uid,
      quiz: (studyKit.quiz || []).slice(0, 16),
      flashcards: (studyKit.flashcards || []).slice(0, 20),
      generatedAt: (studyKit.generatedAt || new Date().toISOString()).slice(0, 64),
      updatedAt: serverTimestamp(),
    });
    await updateDoc(doc(db, 'users', uid, 'lectures', lecId), {
      hasStudyKit: studyKit.quiz.length > 0 || studyKit.flashcards.length > 0,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function listCloudLectures(uid: string): Promise<LectureMeta[]> {
  const path = `users/${uid}/lectures`;
  try {
    const q = query(
      collection(db, 'users', uid, 'lectures'),
      where('ownerId', '==', uid),
      limit(100)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data() as {
        title?: string;
        course?: string;
        folderId?: string;
        sortOrder?: number;
        ownerId?: string;
        status?: LectureMeta['status'];
        sourceType?: 'pdf' | 'pptx' | 'ppt' | 'audio' | 'video';
        sectionMode?: LectureMeta['sectionMode'];
        slideCount?: number;
        embeddedVideoCount?: number;
        hasAudio?: boolean;
        hasSlides?: boolean;
        importantCount?: number;
        hasSummaries?: boolean;
        hasStudyKit?: boolean;
        hasTranscript?: boolean;
        driveAudioFileId?: string;
        driveAudioName?: string;
        driveSlidesFileId?: string;
        driveSlidesName?: string;
        createdAt?: { toDate?: () => Date };
      };
      const createdAt = data.createdAt?.toDate
        ? data.createdAt.toDate().toISOString()
        : new Date().toISOString();
      return {
        id: d.id,
        title: String(data.title || 'محاضرة'),
        course: String(data.course || 'عام'),
        ...(typeof data.folderId === 'string' && data.folderId ? { folderId: data.folderId } : {}),
        ...(typeof data.sortOrder === 'number' && Number.isFinite(data.sortOrder)
          ? { sortOrder: data.sortOrder }
          : {}),
        ownerUid: uid,
        status: data.status || 'done',
        sectionMode: data.sectionMode || 'slides',
        ...(data.sourceType === 'pptx' || data.sourceType === 'ppt' || data.sourceType === 'video'
          ? { slidesSourceType: data.sourceType }
          : {}),
        slideCount: Number(data.slideCount || 0),
        embeddedVideoCount: Number(data.embeddedVideoCount || 0),
        hasAudio: Boolean(data.hasAudio),
        hasSlides: Boolean(data.hasSlides),
        importantCount: Number(data.importantCount || 0),
        hasSummaries: Boolean(data.hasSummaries),
        hasStudyKit: Boolean(data.hasStudyKit),
        hasTranscript: Boolean(data.hasTranscript),
        ...(typeof data.driveAudioFileId === 'string' && data.driveAudioFileId
          ? { driveAudioFileId: data.driveAudioFileId }
          : {}),
        ...(typeof data.driveAudioName === 'string' && data.driveAudioName
          ? { driveAudioName: data.driveAudioName }
          : {}),
        ...(typeof data.driveSlidesFileId === 'string' && data.driveSlidesFileId
          ? { driveSlidesFileId: data.driveSlidesFileId }
          : {}),
        ...(typeof data.driveSlidesName === 'string' && data.driveSlidesName
          ? { driveSlidesName: data.driveSlidesName }
          : {}),
        ...(typeof (data as { shareId?: unknown }).shareId === 'string' &&
        (data as { shareId?: string }).shareId
          ? { shareId: String((data as { shareId?: string }).shareId) }
          : {}),
        createdAt,
        fromCloud: true,
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function getCloudLectureDetail(
  uid: string,
  lectureId: string
): Promise<LectureDetail | null> {
  const lecId = safeDocId(lectureId);
  const path = `users/${uid}/lectures/${lecId}`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'lectures', lecId));
    if (!snap.exists()) return null;
    const data = snap.data() as Record<string, unknown>;

    const [sumSnap, kitSnap, segments] = await Promise.all([
      getDocs(
        query(
          collection(db, 'users', uid, 'lectures', lecId, 'summaries'),
          where('ownerId', '==', uid),
          limit(600)
        )
      ),
      getDoc(doc(db, 'users', uid, 'lectures', lecId, 'studyKit', 'main')),
      loadCloudTranscriptChunks(uid, lecId).catch(() => [] as AnalyzedSegment[]),
    ]);

    const rawDocs = sumSnap.docs
      .map((sd) => sd.data() as SlideSummary)
      .sort((a, b) => Number(a.slide) - Number(b.slide));

    const slideSummaries: SlideSummary[] = rawDocs.map((s) => ({
      slide: Number(s.slide),
      ...(s.title ? { title: s.title } : {}),
      ...(s.takeaway ? { takeaway: s.takeaway } : {}),
      bullets: Array.isArray(s.bullets) ? s.bullets : [],
      ...(Array.isArray(s.keyTerms) && s.keyTerms.length ? { keyTerms: s.keyTerms } : {}),
      ...(s.examTip ? { examTip: s.examTip } : {}),
      ...(s.sourceText ? { sourceText: s.sourceText } : {}),
    }));

    const reconstructedAssets: PptSlideAsset[] = rawDocs
      .filter((s) => typeof s.sourceText === 'string' && s.sourceText.trim().length > 0)
      .map((s) => ({
        slide: Number(s.slide),
        ...(s.title ? { title: s.title } : {}),
        text: String(s.sourceText || '').trim(),
        media: [],
        externalLinks: [],
      }));

    const studyKit = kitSnap.exists() ? (kitSnap.data() as StudyKit) : undefined;
    const sourceType = String(data.sourceType || 'pdf');
    const createdAtTs = data.createdAt as { toDate?: () => Date } | undefined;

    return {
      id: lecId,
      title: String(data.title || 'محاضرة'),
      course: String(data.course || 'عام'),
      ...(typeof data.folderId === 'string' && data.folderId ? { folderId: data.folderId } : {}),
      ...(typeof data.sortOrder === 'number' && Number.isFinite(data.sortOrder)
        ? { sortOrder: data.sortOrder }
        : {}),
      ownerUid: uid,
      status: (data.status as LectureMeta['status']) || 'done',
      sectionMode: (data.sectionMode as LectureMeta['sectionMode']) || 'slides',
      ...(sourceType === 'pptx' || sourceType === 'ppt' || sourceType === 'video'
        ? { slidesSourceType: sourceType }
        : {}),
      slideCount: Number(data.slideCount || 0),
      embeddedVideoCount: Number(data.embeddedVideoCount || 0),
      hasAudio: Boolean(data.hasAudio),
      hasSlides: Boolean(data.hasSlides),
      importantCount: Number(data.importantCount || 0),
      hasSummaries: slideSummaries.some((s) => s.bullets.length > 0 || Boolean(s.title) || Boolean(s.takeaway)),
      hasStudyKit: Boolean(studyKit),
      hasTranscript: segments.length > 0 || Boolean(data.hasTranscript),
      ...(typeof data.driveAudioFileId === 'string' && data.driveAudioFileId
        ? { driveAudioFileId: data.driveAudioFileId }
        : {}),
      ...(typeof data.driveAudioName === 'string' && data.driveAudioName
        ? { driveAudioName: data.driveAudioName }
        : {}),
      ...(typeof data.driveSlidesFileId === 'string' && data.driveSlidesFileId
        ? { driveSlidesFileId: data.driveSlidesFileId }
        : {}),
      ...(typeof data.driveSlidesName === 'string' && data.driveSlidesName
        ? { driveSlidesName: data.driveSlidesName }
        : {}),
      ...(typeof data.shareId === 'string' && data.shareId
        ? { shareId: data.shareId }
        : {}),
      createdAt: createdAtTs?.toDate ? createdAtTs.toDate().toISOString() : new Date().toISOString(),
      fromCloud: true,
      result: {
        duration: Number(data.duration || 0),
        slideCount: Math.max(1, Number(data.slideCount || 1)),
        sectionMode: (data.sectionMode as LectureMeta['sectionMode']) || 'slides',
        ...(sourceType === 'pptx' || sourceType === 'ppt' || sourceType === 'video'
          ? { slidesSourceType: sourceType }
          : {}),
        embeddedVideoCount: Number(data.embeddedVideoCount || 0),
        hasAudio: Boolean(data.hasAudio),
        hasSlides: Boolean(data.hasSlides),
        ...(data.overview ? { overview: String(data.overview) } : {}),
        ...(reconstructedAssets.length > 0 ? { slideAssets: reconstructedAssets } : {}),
        segments,
        slideSummaries,
        ...(studyKit ? { studyKit } : {}),
      },
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveCloudSlideNote(
  uid: string,
  lectureId: string,
  slide: number,
  text: string
): Promise<void> {
  const lecId = safeDocId(lectureId);
  const cleanSlide = Math.max(1, Math.min(600, Math.round(slide)));
  const slideDocId = `n_${cleanSlide}`;
  const cleanText = String(text || '').slice(0, 4000);
  const path = `users/${uid}/lectures/${lecId}/notes/${slideDocId}`;
  try {
    const ref = doc(db, 'users', uid, 'lectures', lecId, 'notes', slideDocId);
    if (!cleanText.trim()) {
      await deleteDoc(ref).catch(() => {});
      return;
    }
    await setDoc(ref, {
      ownerId: uid,
      slide: cleanSlide,
      text: cleanText,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function loadCloudSlideNotes(
  uid: string,
  lectureId: string
): Promise<Record<string, string>> {
  const lecId = safeDocId(lectureId);
  const path = `users/${uid}/lectures/${lecId}/notes`;
  try {
    const snap = await getDocs(
      query(
        collection(db, 'users', uid, 'lectures', lecId, 'notes'),
        where('ownerId', '==', uid),
        limit(600)
      )
    );
    const notes: Record<string, string> = {};
    for (const d of snap.docs) {
      const data = d.data() as { slide?: number; text?: string };
      if (data.slide && typeof data.text === 'string' && data.text.trim()) {
        notes[String(Math.round(data.slide))] = data.text;
      }
    }
    return notes;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveCloudSlideOverrides(
  uid: string,
  lectureId: string,
  overrides: Record<string, number>
): Promise<void> {
  const lecId = safeDocId(lectureId);
  const path = `users/${uid}/lectures/${lecId}/overrides/main`;
  const clean: Record<string, number> = {};
  for (const [k, v] of Object.entries(overrides).slice(0, 1000)) {
    const num = Math.round(Number(v));
    if (/^\d+$/.test(k) && Number.isFinite(num) && num >= 1 && num <= 600) {
      clean[k] = num;
    }
  }
  try {
    const ref = doc(db, 'users', uid, 'lectures', lecId, 'overrides', 'main');
    if (Object.keys(clean).length === 0) {
      await deleteDoc(ref).catch(() => {});
      return;
    }
    await setDoc(ref, {
      ownerId: uid,
      overrides: clean,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function loadCloudSlideOverrides(
  uid: string,
  lectureId: string
): Promise<Record<string, number>> {
  const lecId = safeDocId(lectureId);
  const path = `users/${uid}/lectures/${lecId}/overrides/main`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'lectures', lecId, 'overrides', 'main'));
    if (!snap.exists()) return {};
    const data = snap.data() as { overrides?: Record<string, unknown> };
    const out: Record<string, number> = {};
    if (data.overrides && typeof data.overrides === 'object') {
      for (const [k, v] of Object.entries(data.overrides)) {
        const num = Math.round(Number(v));
        if (/^\d+$/.test(k) && Number.isFinite(num) && num >= 1 && num <= 600) {
          out[k] = num;
        }
      }
    }
    return out;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

// Encodes manual important-point overrides as numeric flags (1 = pinned important, 2 = unpinned)
// so they reuse the existing hardened overrides/{overrideId} Firestore security rule.
export async function saveCloudImportantOverrides(
  uid: string,
  lectureId: string,
  overrides: Record<string, number>
): Promise<void> {
  const lecId = safeDocId(lectureId);
  const path = `users/${uid}/lectures/${lecId}/overrides/important`;
  const clean: Record<string, number> = {};
  for (const [k, v] of Object.entries(overrides).slice(0, 1000)) {
    const num = Math.round(Number(v));
    if (/^\d+$/.test(k) && (num === 1 || num === 2)) {
      clean[k] = num;
    }
  }
  try {
    const ref = doc(db, 'users', uid, 'lectures', lecId, 'overrides', 'important');
    if (Object.keys(clean).length === 0) {
      await deleteDoc(ref).catch(() => {});
      return;
    }
    await setDoc(ref, {
      ownerId: uid,
      overrides: clean,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function loadCloudImportantOverrides(
  uid: string,
  lectureId: string
): Promise<Record<string, number>> {
  const lecId = safeDocId(lectureId);
  const path = `users/${uid}/lectures/${lecId}/overrides/important`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'lectures', lecId, 'overrides', 'important'));
    if (!snap.exists()) return {};
    const data = snap.data() as { overrides?: Record<string, unknown> };
    const out: Record<string, number> = {};
    if (data.overrides && typeof data.overrides === 'object') {
      for (const [k, v] of Object.entries(data.overrides)) {
        const num = Math.round(Number(v));
        if (/^\d+$/.test(k) && (num === 1 || num === 2)) {
          out[k] = num;
        }
      }
    }
    return out;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function deleteCloudLecture(uid: string, lectureId: string): Promise<void> {
  const lecId = safeDocId(lectureId);
  const path = `users/${uid}/lectures/${lecId}`;
  try {
    const sumSnap = await getDocs(
      query(
        collection(db, 'users', uid, 'lectures', lecId, 'summaries'),
        where('ownerId', '==', uid),
        limit(600)
      )
    );
    for (let i = 0; i < sumSnap.docs.length; i += 200) {
      const batch = writeBatch(db);
      for (const sd of sumSnap.docs.slice(i, i + 200)) {
        batch.delete(sd.ref);
      }
      await batch.commit();
    }
    const notesSnap = await getDocs(
      query(
        collection(db, 'users', uid, 'lectures', lecId, 'notes'),
        where('ownerId', '==', uid),
        limit(600)
      )
    ).catch(() => null);
    if (notesSnap) {
      for (let i = 0; i < notesSnap.docs.length; i += 200) {
        const batch = writeBatch(db);
        for (const nd of notesSnap.docs.slice(i, i + 200)) {
          batch.delete(nd.ref);
        }
        await batch.commit();
      }
    }
    const chunksSnap = await getDocs(
      query(
        collection(db, 'users', uid, 'lectures', lecId, 'transcriptChunks'),
        where('ownerId', '==', uid),
        limit(200)
      )
    ).catch(() => null);
    if (chunksSnap) {
      for (let i = 0; i < chunksSnap.docs.length; i += 100) {
        const batch = writeBatch(db);
        for (const cd of chunksSnap.docs.slice(i, i + 100)) {
          batch.delete(cd.ref);
        }
        await batch.commit();
      }
    }
    await deleteDoc(doc(db, 'users', uid, 'lectures', lecId, 'studyKit', 'main')).catch(() => {});
    await deleteDoc(doc(db, 'users', uid, 'lectures', lecId, 'overrides', 'main')).catch(() => {});
    await deleteDoc(doc(db, 'users', uid, 'lectures', lecId, 'overrides', 'important')).catch(() => {});
    await deleteDoc(doc(db, 'users', uid, 'lectures', lecId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function saveCloudLectureShareId(
  uid: string,
  lectureId: string,
  shareId: string
): Promise<void> {
  const lecId = safeDocId(lectureId);
  const cleanShareId = shareId.trim();
  if (cleanShareId && !/^[a-zA-Z0-9_\-]{20,64}$/.test(cleanShareId)) {
    throw new Error('Invalid share ID');
  }
  const path = `users/${uid}/lectures/${lecId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'lectures', lecId), {
      shareId: cleanShareId,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function saveSharedLectureToCloud(
  uid: string,
  shareId: string,
  lecture: LectureDetail
): Promise<void> {
  if (!/^[a-zA-Z0-9_\-]{20,64}$/.test(shareId)) {
    throw new Error('Invalid share ID');
  }
  const lecId = safeDocId(lecture.id);
  const res = lecture.result;
  const path = `sharedLectures/${shareId}`;
  const slideSummaries = (res?.slideSummaries || []).slice(0, 250).map((s) => ({
    slide: Math.max(1, Math.min(600, Math.round(s.slide))),
    ...(s.title ? { title: String(s.title).slice(0, 160) } : {}),
    ...(s.takeaway ? { takeaway: String(s.takeaway).slice(0, 400) } : {}),
    bullets: (s.bullets || []).slice(0, 8).map((b) => String(b || '').slice(0, 500)),
    ...(Array.isArray(s.keyTerms) && s.keyTerms.length
      ? { keyTerms: s.keyTerms.slice(0, 8).map((t) => String(t || '').slice(0, 80)) }
      : {}),
    ...(s.examTip ? { examTip: String(s.examTip).slice(0, 320) } : {}),
  }));
  const segments = (res?.segments || []).slice(0, 450).map((seg) => ({
    start: Number(seg.start || 0),
    end: Number(seg.end || 0),
    text: String(seg.text || '').slice(0, 600),
    slide: Math.max(1, Math.min(600, Math.round(Number(seg.slide || 1)))),
    important: Boolean(seg.important),
    ...(seg.why ? { why: String(seg.why).slice(0, 200) } : {}),
    ...(seg.pauseBefore ? { pauseBefore: Number(seg.pauseBefore) } : {}),
  }));
  const studyKit =
    res?.studyKit && (res.studyKit.quiz.length > 0 || res.studyKit.flashcards.length > 0)
      ? {
          quiz: (res.studyKit.quiz || []).slice(0, 16),
          flashcards: (res.studyKit.flashcards || []).slice(0, 20),
          generatedAt: String(res.studyKit.generatedAt || new Date().toISOString()).slice(0, 64),
        }
      : undefined;

  const payload = {
    ownerId: uid,
    lectureId: lecId,
    title: (lecture.title || 'محاضرة').trim().slice(0, 120),
    course: (lecture.course || 'عام').trim().slice(0, 80),
    sectionMode: (res?.sectionMode || lecture.sectionMode || 'slides') as 'slides' | 'topics',
    slideCount: Math.min(600, Math.max(0, Number(res?.slideCount ?? lecture.slideCount ?? 0))),
    duration: Math.min(43200, Math.max(0, Number(res?.duration ?? 0))),
    hasAudio: Boolean(res?.hasAudio ?? lecture.hasAudio ?? false),
    hasSlides: Boolean(res?.hasSlides ?? lecture.hasSlides ?? false),
    importantCount: Math.min(
      2000,
      Math.max(
        0,
        Number(
          res?.segments
            ? res.segments.filter((s) => s.important).length
            : lecture.importantCount ?? 0
        )
      )
    ),
    ...(res?.overview ? { overview: String(res.overview).slice(0, 1500) } : {}),
    slideSummaries,
    segments,
    ...(studyKit ? { studyKit } : {}),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  try {
    const ref = doc(db, 'sharedLectures', shareId);
    const snap = await getDoc(ref).catch(() => null);
    if (snap && snap.exists()) {
      await updateDoc(ref, {
        title: payload.title,
        course: payload.course,
        sectionMode: payload.sectionMode,
        slideCount: payload.slideCount,
        duration: payload.duration,
        hasAudio: payload.hasAudio,
        hasSlides: payload.hasSlides,
        importantCount: payload.importantCount,
        ...(payload.overview ? { overview: payload.overview } : {}),
        slideSummaries: payload.slideSummaries,
        segments: payload.segments,
        ...(payload.studyKit ? { studyKit: payload.studyKit } : {}),
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, payload);
    }
    await saveCloudLectureShareId(uid, lecId, shareId).catch(() => {});
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function getSharedLectureFromCloud(
  shareId: string
): Promise<SharedLecturePayload | null> {
  if (!/^[a-zA-Z0-9_\-]{20,64}$/.test(shareId)) return null;
  const path = `sharedLectures/${shareId}`;
  try {
    const snap = await getDoc(doc(db, 'sharedLectures', shareId));
    if (!snap.exists()) return null;
    const d = snap.data() as Record<string, unknown>;
    const createdAtTs = d.createdAt as { toDate?: () => Date } | undefined;
    const updatedAtTs = d.updatedAt as { toDate?: () => Date } | undefined;
    return {
      shareId,
      title: String(d.title || 'محاضرة'),
      course: String(d.course || 'عام'),
      sectionMode: d.sectionMode === 'topics' ? 'topics' : 'slides',
      slideCount: Number(d.slideCount || 0),
      duration: Number(d.duration || 0),
      hasAudio: Boolean(d.hasAudio),
      hasSlides: Boolean(d.hasSlides),
      importantCount: Number(d.importantCount || 0),
      ...(typeof d.overview === 'string' && d.overview ? { overview: d.overview } : {}),
      slideSummaries: Array.isArray(d.slideSummaries) ? (d.slideSummaries as SlideSummary[]) : [],
      segments: Array.isArray(d.segments)
        ? (d.segments as SharedLecturePayload['segments'])
        : [],
      ...(d.studyKit && typeof d.studyKit === 'object'
        ? { studyKit: d.studyKit as StudyKit }
        : {}),
      createdAt: createdAtTs?.toDate ? createdAtTs.toDate().toISOString() : new Date().toISOString(),
      ...(updatedAtTs?.toDate ? { updatedAt: updatedAtTs.toDate().toISOString() } : {}),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function deleteSharedLectureFromCloud(
  uid: string,
  lectureId: string,
  shareId: string
): Promise<void> {
  if (!/^[a-zA-Z0-9_\-]{20,64}$/.test(shareId)) return;
  try {
    await deleteDoc(doc(db, 'sharedLectures', shareId)).catch(() => {});
    await saveCloudLectureShareId(uid, lectureId, '').catch(() => {});
  } catch {
    // Non-fatal revoke cleanup
  }
}
