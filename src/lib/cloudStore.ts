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
  TranscriptSegment,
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

function finiteRange(value: unknown, min: number, max: number, fallback = 0): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function finiteIntRange(value: unknown, min: number, max: number, fallback = 0): number {
  return Math.round(finiteRange(value, min, max, fallback));
}

function sanitizeStudyKitForCloud(studyKit: StudyKit): StudyKit {
  const quiz = (Array.isArray(studyKit.quiz) ? studyKit.quiz : [])
    .filter((q) => q && typeof q === 'object' && typeof q.question === 'string' && q.question.trim())
    .slice(0, 16)
    .map((q) => {
      const options = (Array.isArray(q.options) ? q.options : [])
        .map((o) => String(o || '').slice(0, 300))
        .slice(0, 6);
      const maxIdx = Math.max(0, options.length - 1);
      return {
        question: String(q.question || '').slice(0, 500),
        options,
        correctIndex: finiteIntRange(q.correctIndex, 0, maxIdx, 0),
        explanation: String(q.explanation || '').slice(0, 600),
        slide: finiteIntRange(q.slide, 1, 600, 1),
      };
    });
  const flashcards = (Array.isArray(studyKit.flashcards) ? studyKit.flashcards : [])
    .filter((f) => f && typeof f === 'object' && typeof f.front === 'string' && f.front.trim())
    .slice(0, 20)
    .map((f) => ({
      front: String(f.front || '').slice(0, 400),
      back: String(f.back || '').slice(0, 800),
      slide: finiteIntRange(f.slide, 1, 600, 1),
    }));
  return {
    quiz,
    flashcards,
    generatedAt: String(studyKit.generatedAt || new Date().toISOString()).slice(0, 64),
  };
}

export interface CloudLectureSyncResult {
  segmentsSaved: number;
  summariesSaved: number;
  summariesFailed: number;
  slideTextsSaved: number;
  notesSaved: number;
  studyKitSaved: boolean;
  verified: boolean;
  warnings: string[];
}

export async function saveCloudLecture(
  uid: string,
  lec: LectureDetail
): Promise<CloudLectureSyncResult> {
  const lecId = safeDocId(lec.id);
  const path = `users/${uid}/lectures/${lecId}`;
  const ref = doc(db, 'users', uid, 'lectures', lecId);
  const result = lec.result;
  const warnings: string[] = [];

  const cleanTitle = (lec.title || 'محاضرة بدون عنوان').trim().slice(0, 120) || 'محاضرة بدون عنوان';
  const cleanCourse = (lec.course || 'عام').trim().slice(0, 80) || 'عام';
  const cleanOverview =
    typeof result?.overview === 'string' && result.overview.trim()
      ? result.overview.trim().slice(0, 1200)
      : '';

  const assetTextMap = new Map<number, string>();
  for (const asset of result?.slideAssets || []) {
    const txt = String(asset.text || '').trim();
    const sNum = finiteIntRange(asset.slide, 1, 600, 0);
    if (sNum >= 1 && txt) {
      assetTextMap.set(sNum, txt.slice(0, 2400));
    }
  }
  const existingSummaries = Array.isArray(result?.slideSummaries) ? result.slideSummaries : [];
  const seenSlides = new Set<number>();
  const summariesToSave: SlideSummary[] = [];
  for (const s of existingSummaries) {
    if (!s || typeof s !== 'object') continue;
    const slideNum = finiteIntRange(s.slide, 1, 600, 0);
    if (slideNum < 1) continue;
    seenSlides.add(slideNum);
    const srcTxt = s.sourceText || assetTextMap.get(slideNum);
    summariesToSave.push(
      srcTxt ? { ...s, slide: slideNum, sourceText: String(srcTxt).slice(0, 2400) } : { ...s, slide: slideNum }
    );
  }
  for (const [slideNum, srcTxt] of assetTextMap.entries()) {
    if (!seenSlides.has(slideNum)) {
      summariesToSave.push({ slide: slideNum, bullets: [], sourceText: srcTxt });
    }
  }

  const maxSummarySlide = summariesToSave.reduce((m, s) => Math.max(m, s.slide || 0), 0);
  const maxSegSlide = (result?.segments || []).reduce(
    (m, s) => Math.max(m, finiteIntRange(s?.slide, 0, 600, 0)),
    0
  );
  const rawSlideCount = finiteIntRange(result?.slideCount ?? lec.slideCount ?? 0, 0, 600, 0);
  const safeSlideCount = Math.min(600, Math.max(rawSlideCount, maxSummarySlide, maxSegSlide));

  const hasTranscript = Boolean((result?.segments?.length || 0) > 0 || lec.hasTranscript);
  const intendedHasSummaries = Boolean(
    summariesToSave.some((s) => (s.bullets?.length || 0) > 0 || Boolean(s.title) || Boolean(s.takeaway)) ||
      lec.hasSummaries
  );
  const hasStudyKitPayload = Boolean(
    result?.studyKit &&
      ((result.studyKit.quiz?.length || 0) > 0 || (result.studyKit.flashcards?.length || 0) > 0)
  );
  const payloadBase = {
    title: cleanTitle,
    course: cleanCourse,
    status: lec.status,
    sourceType: resolveSourceType(lec),
    sectionMode: result?.sectionMode || lec.sectionMode || 'slides',
    slideCount: safeSlideCount,
    embeddedVideoCount: finiteIntRange(
      result?.embeddedVideoCount ?? lec.embeddedVideoCount ?? 0,
      0,
      200,
      0
    ),
    hasAudio: Boolean(result?.hasAudio ?? lec.hasAudio ?? true),
    hasSlides: Boolean(result?.hasSlides ?? lec.hasSlides ?? false),
    importantCount: finiteIntRange(
      result?.segments
        ? result.segments.filter((s) => s.important).length
        : lec.importantCount ?? 0,
      0,
      2000,
      0
    ),
    hasSummaries: intendedHasSummaries,
    hasStudyKit: Boolean(hasStudyKitPayload || lec.hasStudyKit),
    hasTranscript,
    duration: finiteRange(result?.duration ?? 0, 0, 43200, 0),
    ...(cleanOverview ? { overview: cleanOverview } : {}),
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
      const existingData = snap.data() as Record<string, unknown>;
      const existingTitle = String(existingData.title || '').trim();
      const existingCourse = String(existingData.course || '').trim();

      // Update title/course separately so it matches Firestore rules affectedKeys() allowlist.
      const shouldUpdateTitle =
        Boolean(cleanTitle) &&
        cleanTitle !== 'محاضرة بدون عنوان' &&
        (existingTitle === '' || existingTitle === 'محاضرة بدون عنوان' || existingTitle === 'محاضرة');
      const shouldUpdateCourse =
        Boolean(cleanCourse) && existingCourse === '' && cleanCourse !== existingCourse;
      if (shouldUpdateTitle || shouldUpdateCourse) {
        await updateDoc(ref, {
          title: shouldUpdateTitle ? cleanTitle : existingTitle || cleanTitle,
          course: shouldUpdateCourse ? cleanCourse : existingCourse || cleanCourse,
          updatedAt: serverTimestamp(),
        }).catch(() => {});
      }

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

    // Write summaries subcollection with per-doc fallback so one bad slide never drops the whole batch.
    let summariesSaved = 0;
    let summariesFailed = 0;
    let slideTextsSaved = 0;
    if (summariesToSave.length > 0) {
      const sumRes = await saveCloudSummaries(uid, lecId, summariesToSave);
      summariesSaved = sumRes.saved;
      summariesFailed = sumRes.failed;
      slideTextsSaved = summariesToSave.filter((s) => Boolean(s.sourceText)).length;
      if (summariesFailed > 0) {
        warnings.push(`تعذّر حفظ ${summariesFailed} سلايد من الملخص.`);
      }
    }

    // Write full transcript segments into chunked subcollection AND remove stale leftover chunks.
    let segmentsSaved = 0;
    if (result?.segments && result.segments.length > 0) {
      await saveCloudTranscriptChunks(uid, lecId, result.segments);
      segmentsSaved = result.segments.length;
    }

    // Write studyKit subcollection if present
    let studyKitSaved = false;
    if (hasStudyKitPayload && result?.studyKit) {
      await saveCloudStudyKit(uid, lecId, result.studyKit);
      studyKitSaved = true;
    }

    // Persist any slide notes attached to the server lecture so restarts never drop notes.
    let notesSaved = 0;
    const noteEntries = Object.entries(result?.slideNotes || {}).filter(
      ([k, v]) => /^\d+$/.test(k) && typeof v === 'string' && v.trim().length > 0
    );
    for (const [k, text] of noteEntries) {
      try {
        await saveCloudSlideNote(uid, lecId, Number(k), text);
        notesSaved += 1;
      } catch {
        warnings.push(`تعذّر حفظ ملاحظة سلايد ${k}.`);
      }
    }

    // Read-back verification of parent lecture flags so UI never reports false "saved".
    const verifySnap = await getDoc(ref).catch(() => null);
    const verifiedData = verifySnap?.exists()
      ? (verifySnap.data() as Record<string, unknown>)
      : null;
    const verified = Boolean(
      verifiedData &&
        summariesFailed === 0 &&
        warnings.length === 0 &&
        (!result?.segments?.length || Boolean(verifiedData.hasTranscript)) &&
        (!hasStudyKitPayload || Boolean(verifiedData.hasStudyKit))
    );

    return {
      segmentsSaved,
      summariesSaved,
      summariesFailed,
      slideTextsSaved,
      notesSaved,
      studyKitSaved,
      verified,
      warnings,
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

/**
 * Create a minimal valid lecture document in Firestore right at upload time (if it doesn't exist yet)
 * so Drive file IDs can be recorded and read back immediately without waiting for server processing.
 */
export async function ensureCloudLectureDoc(
  uid: string,
  lec: {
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
): Promise<void> {
  const lecId = safeDocId(lec.id);
  const path = `users/${uid}/lectures/${lecId}`;
  const ref = doc(db, 'users', uid, 'lectures', lecId);
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) return;
    const sourceType: 'pdf' | 'pptx' | 'ppt' | 'audio' | 'video' =
      lec.slidesSourceType === 'pptx'
        ? 'pptx'
        : lec.slidesSourceType === 'ppt'
        ? 'ppt'
        : lec.slidesSourceType === 'video'
        ? 'video'
        : lec.hasSlides
        ? 'pdf'
        : 'audio';
    await setDoc(ref, {
      ownerId: uid,
      title: (lec.title || 'محاضرة بدون عنوان').trim().slice(0, 120),
      course: (lec.course || 'عام').trim().slice(0, 80),
      status: lec.status || 'processing',
      sourceType,
      sectionMode: lec.sectionMode || (lec.hasSlides ? 'slides' : 'topics'),
      slideCount: Math.min(600, Math.max(0, Number(lec.slideCount || 0))),
      embeddedVideoCount: 0,
      hasAudio: Boolean(lec.hasAudio),
      hasSlides: Boolean(lec.hasSlides),
      importantCount: 0,
      hasSummaries: false,
      hasStudyKit: false,
      hasTranscript: false,
      duration: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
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

    // Clean up any stale trailing chunks from a previous larger save so ghost segments never reappear.
    const existingChunks = await getDocs(
      query(
        collection(db, 'users', uid, 'lectures', lecId, 'transcriptChunks'),
        where('ownerId', '==', uid),
        limit(200)
      )
    ).catch(() => null);
    if (existingChunks) {
      const keepIds = new Set(batchWrites.map((b) => b.id));
      const stale = existingChunks.docs.filter((d) => !keepIds.has(d.id));
      for (let i = 0; i < stale.length; i += 100) {
        const delBatch = writeBatch(db);
        for (const sd of stale.slice(i, i + 100)) {
          delBatch.delete(sd.ref);
        }
        await delBatch.commit().catch(() => {});
      }
    }

    await updateDoc(doc(db, 'users', uid, 'lectures', lecId), {
      hasTranscript: true,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, basePath);
  }
}

export interface CheckpointChunksPayload {
  chunkCount?: number;
  segmentsByIndex: Record<string, TranscriptSegment[]>;
}

const CHECKPOINT_DOC_PREFIX = 'ckpt_';
const MAX_CHECKPOINT_SEGMENTS = 150;

function compactSegmentsForCheckpoint(raw: TranscriptSegment[]): TranscriptSegment[] {
  const valid = (raw || [])
    .filter((s) => s && typeof s.text === 'string' && s.text.trim().length > 0)
    .map((s) => ({
      start: Number.isFinite(Number(s.start)) ? Math.max(0, Number(s.start)) : 0,
      end: Number.isFinite(Number(s.end)) ? Math.max(0, Number(s.end)) : 0,
      text: String(s.text || '').trim().slice(0, 1200),
      ...(s.low ? { low: true } : {}),
    }));
  if (valid.length <= MAX_CHECKPOINT_SEGMENTS) return valid;
  // Merge adjacent segments so Firestore's 150-item rule is honored with zero lost text.
  const out: TranscriptSegment[] = [];
  const groupSize = Math.ceil(valid.length / MAX_CHECKPOINT_SEGMENTS);
  for (let i = 0; i < valid.length; i += groupSize) {
    const slice = valid.slice(i, i + groupSize);
    const mergedText = slice.map((x) => x.text).join(' ').trim().slice(0, 1200);
    if (!mergedText) continue;
    out.push({
      start: slice[0].start,
      end: slice[slice.length - 1].end,
      text: mergedText,
      ...(slice.some((x) => x.low) ? { low: true } : {}),
    });
  }
  return out.slice(0, MAX_CHECKPOINT_SEGMENTS);
}

/**
 * Persist a single completed raw transcription chunk outside the server disk
 * using the existing owner-locked `transcriptChunks` subcollection (`ckpt_000`..).
 * Automatically removed when `saveCloudTranscriptChunks` writes the final transcript.
 */
export async function saveCloudCheckpointChunk(
  uid: string,
  lectureId: string,
  chunkIndex: number,
  segments: TranscriptSegment[],
  lectureStub?: Parameters<typeof ensureCloudLectureDoc>[1]
): Promise<boolean> {
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 199) return false;
  const lecId = safeDocId(lectureId);
  const docId = `${CHECKPOINT_DOC_PREFIX}${String(chunkIndex).padStart(3, '0')}`;
  const path = `users/${uid}/lectures/${lecId}/transcriptChunks/${docId}`;
  const compact = compactSegmentsForCheckpoint(segments);
  try {
    if (lectureStub) {
      await ensureCloudLectureDoc(uid, lectureStub);
    }
    await setDoc(doc(db, 'users', uid, 'lectures', lecId, 'transcriptChunks', docId), {
      ownerId: uid,
      chunkIndex,
      segments: compact,
      updatedAt: serverTimestamp(),
    });
    return true;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

/**
 * Load any in-progress raw transcription chunk checkpoints saved to Firestore.
 */
export async function loadCloudCheckpointChunks(
  uid: string,
  lectureId: string
): Promise<{
  segmentsByIndex: Record<string, TranscriptSegment[]>;
  completedIndices: number[];
}> {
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
    const segmentsByIndex: Record<string, TranscriptSegment[]> = {};
    const indices: number[] = [];
    for (const d of snap.docs) {
      if (!d.id.startsWith(CHECKPOINT_DOC_PREFIX)) continue;
      const data = d.data() as { chunkIndex?: number; segments?: TranscriptSegment[] };
      const idx = Number(data.chunkIndex);
      if (!Number.isInteger(idx) || idx < 0 || idx > 199) continue;
      if (!Array.isArray(data.segments)) continue;
      segmentsByIndex[String(idx)] = data.segments
        .filter((s) => s && typeof s.text === 'string')
        .map((s) => ({
          start: Number.isFinite(Number(s.start)) ? Math.max(0, Number(s.start)) : 0,
          end: Number.isFinite(Number(s.end)) ? Math.max(0, Number(s.end)) : 0,
          text: String(s.text || ''),
          ...(s.low ? { low: true } : {}),
        }));
      indices.push(idx);
    }
    indices.sort((a, b) => a - b);
    return { segmentsByIndex, completedIndices: indices };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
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
      .filter((d) => !d.id.startsWith(CHECKPOINT_DOC_PREFIX))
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
): Promise<{ saved: number; failed: number }> {
  const lecId = safeDocId(lectureId);
  const basePath = `users/${uid}/lectures/${lecId}/summaries`;
  let saved = 0;
  let failed = 0;
  try {
    const cleanItems = summaries
      .filter((s) => s && typeof s === 'object')
      .map((s) => {
        const slideNum = finiteIntRange(s.slide, 1, 600, 0);
        if (slideNum < 1) return null;
        const cleanBullets = (Array.isArray(s.bullets) ? s.bullets : [])
          .map((b) => String(b || '').trim().slice(0, 600))
          .filter(Boolean)
          .slice(0, 8);
        const cleanTerms = (Array.isArray(s.keyTerms) ? s.keyTerms : [])
          .map((t) => String(t || '').trim().slice(0, 80))
          .filter(Boolean)
          .slice(0, 8);
        return {
          slideDocId: `s_${slideNum}`,
          slideNum,
          payload: {
            ownerId: uid,
            slide: slideNum,
            ...(s.title ? { title: String(s.title).trim().slice(0, 160) } : {}),
            ...(s.takeaway ? { takeaway: String(s.takeaway).trim().slice(0, 400) } : {}),
            bullets: cleanBullets,
            ...(cleanTerms.length ? { keyTerms: cleanTerms } : {}),
            ...(s.examTip ? { examTip: String(s.examTip).trim().slice(0, 320) } : {}),
            ...(s.sourceText ? { sourceText: String(s.sourceText).slice(0, 2400) } : {}),
            updatedAt: serverTimestamp(),
          },
          countsAsSummary:
            cleanBullets.length > 0 || Boolean(String(s.title || '').trim()) || Boolean(String(s.takeaway || '').trim()),
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    // Chunk batches safely under Firestore's 500-op limit; fall back per-doc if a batch fails
    // so one invalid slide can never silently drop all other slides in the lecture.
    for (let i = 0; i < cleanItems.length; i += 100) {
      const slice = cleanItems.slice(i, i + 100);
      try {
        const batch = writeBatch(db);
        for (const item of slice) {
          const ref = doc(db, 'users', uid, 'lectures', lecId, 'summaries', item.slideDocId);
          batch.set(ref, item.payload, { merge: true });
        }
        await batch.commit();
        saved += slice.filter((x) => x.countsAsSummary).length;
      } catch {
        for (const item of slice) {
          try {
            const ref = doc(db, 'users', uid, 'lectures', lecId, 'summaries', item.slideDocId);
            await setDoc(ref, item.payload, { merge: true });
            if (item.countsAsSummary) saved += 1;
          } catch {
            failed += 1;
          }
        }
      }
    }

    if (overview !== undefined) {
      const cleanOverview = String(overview || '').trim().slice(0, 1200);
      await updateDoc(doc(db, 'users', uid, 'lectures', lecId), {
        hasSummaries: saved > 0 || cleanItems.some((x) => x.countsAsSummary),
        ...(cleanOverview ? { overview: cleanOverview } : {}),
        updatedAt: serverTimestamp(),
      });
    }
    return { saved, failed };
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
  const cleanKit = sanitizeStudyKitForCloud(studyKit);
  try {
    await setDoc(doc(db, 'users', uid, 'lectures', lecId, 'studyKit', 'main'), {
      ownerId: uid,
      quiz: cleanKit.quiz,
      flashcards: cleanKit.flashcards,
      generatedAt: cleanKit.generatedAt,
      updatedAt: serverTimestamp(),
    });
    await updateDoc(doc(db, 'users', uid, 'lectures', lecId), {
      hasStudyKit: cleanKit.quiz.length > 0 || cleanKit.flashcards.length > 0,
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
        hasAudio: Boolean(data.hasAudio || (typeof data.driveAudioFileId === 'string' && data.driveAudioFileId)),
        hasSlides: Boolean(data.hasSlides || (typeof data.driveSlidesFileId === 'string' && data.driveSlidesFileId)),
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

    let transcriptLoadError = '';
    const [sumSnap, kitSnap, segments] = await Promise.all([
      getDocs(
        query(
          collection(db, 'users', uid, 'lectures', lecId, 'summaries'),
          where('ownerId', '==', uid),
          limit(600)
        )
      ),
      getDoc(doc(db, 'users', uid, 'lectures', lecId, 'studyKit', 'main')),
      loadCloudTranscriptChunks(uid, lecId).catch((err) => {
        transcriptLoadError = err instanceof Error ? err.message : 'تعذّر تحميل التفريغ من السحابة.';
        return [] as AnalyzedSegment[];
      }),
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

    const maxSumSlide = slideSummaries.reduce((m, s) => Math.max(m, Number(s.slide || 0)), 0);
    const maxSegSlide = segments.reduce((m, s) => Math.max(m, Number(s.slide || 0)), 0);
    const resolvedSlideCount = Math.max(1, Number(data.slideCount || 0), maxSumSlide, maxSegSlide);

    const studyKit = kitSnap.exists() ? (kitSnap.data() as StudyKit) : undefined;
    const sourceType = String(data.sourceType || 'pdf');
    const createdAtTs = data.createdAt as { toDate?: () => Date } | undefined;
    const cloudWarnings: string[] = [];
    if (transcriptLoadError) {
      cloudWarnings.push('تعذّر تحميل التفريغ من السحابة — جرّب إعادة تحميل الصفحة.');
    } else if (Boolean(data.hasTranscript) && segments.length === 0) {
      cloudWarnings.push('التفريغ مسجّل على السحابة لكن فقراته مش موجودة بالكامل — قد يكون انقطع الحفظ.');
    }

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
      slideCount: resolvedSlideCount,
      embeddedVideoCount: Number(data.embeddedVideoCount || 0),
      hasAudio: Boolean(data.hasAudio || (typeof data.driveAudioFileId === 'string' && data.driveAudioFileId)),
      hasSlides: Boolean(data.hasSlides || (typeof data.driveSlidesFileId === 'string' && data.driveSlidesFileId)),
      importantCount:
        segments.length > 0
          ? segments.filter((s) => s.important).length
          : Number(data.importantCount || 0),
      hasSummaries: slideSummaries.some((s) => s.bullets.length > 0 || Boolean(s.title) || Boolean(s.takeaway)),
      hasStudyKit: Boolean(studyKit && ((studyKit.quiz?.length || 0) > 0 || (studyKit.flashcards?.length || 0) > 0)),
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
        slideCount: resolvedSlideCount,
        sectionMode: (data.sectionMode as LectureMeta['sectionMode']) || 'slides',
        ...(sourceType === 'pptx' || sourceType === 'ppt' || sourceType === 'video'
          ? { slidesSourceType: sourceType }
          : {}),
        embeddedVideoCount: Number(data.embeddedVideoCount || 0),
        hasAudio: Boolean(data.hasAudio),
        hasSlides: Boolean(data.hasSlides),
        ...(data.overview ? { overview: String(data.overview) } : {}),
        ...(cloudWarnings.length > 0 ? { warnings: cloudWarnings } : {}),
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

// Encodes "studied" (ذاكرتها) state as numeric flag (1 = studied) inside overrides/studied
// so it reuses the existing hardened overrides/{overrideId} Firestore security rule.
export async function saveCloudStudiedOverrides(
  uid: string,
  lectureId: string,
  overrides: Record<string, number>
): Promise<void> {
  const lecId = safeDocId(lectureId);
  const path = `users/${uid}/lectures/${lecId}/overrides/studied`;
  const clean: Record<string, number> = {};
  for (const [k, v] of Object.entries(overrides).slice(0, 1000)) {
    const num = Math.round(Number(v));
    if (/^\d+$/.test(k) && num === 1) {
      clean[k] = 1;
    }
  }
  try {
    const ref = doc(db, 'users', uid, 'lectures', lecId, 'overrides', 'studied');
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

export async function loadCloudStudiedOverrides(
  uid: string,
  lectureId: string
): Promise<Record<string, number>> {
  const lecId = safeDocId(lectureId);
  const path = `users/${uid}/lectures/${lecId}/overrides/studied`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'lectures', lecId, 'overrides', 'studied'));
    if (!snap.exists()) return {};
    const data = snap.data() as { overrides?: Record<string, unknown> };
    const out: Record<string, number> = {};
    if (data.overrides && typeof data.overrides === 'object') {
      for (const [k, v] of Object.entries(data.overrides)) {
        const num = Math.round(Number(v));
        if (/^\d+$/.test(k) && num === 1) {
          out[k] = 1;
        }
      }
    }
    return out;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function updateCloudLectureImportantCount(
  uid: string,
  lectureId: string,
  count: number
): Promise<void> {
  const lecId = safeDocId(lectureId);
  const path = `users/${uid}/lectures/${lecId}`;
  const cleanCount = Math.max(0, Math.min(2000, Math.round(count)));
  try {
    await updateDoc(doc(db, 'users', uid, 'lectures', lecId), {
      importantCount: cleanCount,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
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
    await deleteDoc(doc(db, 'users', uid, 'lectures', lecId, 'overrides', 'studied')).catch(() => {});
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
  lecture: LectureDetail,
  opts?: { includeNotes?: boolean; slideNotes?: Record<string, string> }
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
    ...(s.sourceText ? { sourceText: String(s.sourceText).slice(0, 1800) } : {}),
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
  const slideAssets = (res?.slideAssets || []).slice(0, 250).map((a) => ({
    slide: Math.max(1, Math.min(600, Math.round(Number(a.slide || 1)))),
    ...(a.title ? { title: String(a.title).slice(0, 160) } : {}),
    text: String(a.text || '').slice(0, 1800),
    ...(a.notes ? { notes: String(a.notes).slice(0, 800) } : {}),
    media: [],
    externalLinks: Array.isArray(a.externalLinks)
      ? a.externalLinks
          .slice(0, 8)
          .filter((l) => l && typeof l.url === 'string' && /^https?:\/\//i.test(l.url))
          .map((l) => ({
            url: String(l.url).slice(0, 300),
            label: String(l.label || l.url).slice(0, 120),
          }))
      : [],
  }));

  const rawNotes = opts?.includeNotes ? (opts.slideNotes || res?.slideNotes || {}) : {};
  const slideNotes: Record<string, string> = {};
  if (opts?.includeNotes) {
    for (const [k, v] of Object.entries(rawNotes).slice(0, 250)) {
      if (/^\d+$/.test(k) && typeof v === 'string' && v.trim()) {
        slideNotes[k] = v.slice(0, 2000);
      }
    }
  }

  const studyKit =
    res?.studyKit && (res.studyKit.quiz.length > 0 || res.studyKit.flashcards.length > 0)
      ? {
          quiz: (res.studyKit.quiz || []).slice(0, 16),
          flashcards: (res.studyKit.flashcards || []).slice(0, 20),
          generatedAt: String(res.studyKit.generatedAt || new Date().toISOString()).slice(0, 64),
        }
      : undefined;

  const srcType = res?.slidesSourceType || lecture.slidesSourceType;
  const payload = {
    ownerId: uid,
    lectureId: lecId,
    title: (lecture.title || 'محاضرة').trim().slice(0, 120),
    course: (lecture.course || 'عام').trim().slice(0, 80),
    sectionMode: (res?.sectionMode || lecture.sectionMode || 'slides') as 'slides' | 'topics',
    ...(srcType === 'pdf' || srcType === 'pptx' || srcType === 'ppt' || srcType === 'video'
      ? { slidesSourceType: srcType }
      : {}),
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
    ...(slideAssets.length > 0 ? { slideAssets } : {}),
    ...(Object.keys(slideNotes).length > 0 ? { slideNotes } : {}),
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
        ...(payload.slidesSourceType ? { slidesSourceType: payload.slidesSourceType } : {}),
        slideCount: payload.slideCount,
        duration: payload.duration,
        hasAudio: payload.hasAudio,
        hasSlides: payload.hasSlides,
        importantCount: payload.importantCount,
        ...(payload.overview ? { overview: payload.overview } : {}),
        slideSummaries: payload.slideSummaries,
        segments: payload.segments,
        ...(payload.slideAssets ? { slideAssets: payload.slideAssets } : {}),
        slideNotes: Object.keys(slideNotes).length > 0 ? slideNotes : {},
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
    const srcType = String(d.slidesSourceType || '');
    return {
      shareId,
      title: String(d.title || 'محاضرة'),
      course: String(d.course || 'عام'),
      sectionMode: d.sectionMode === 'topics' ? 'topics' : 'slides',
      ...(srcType === 'pdf' || srcType === 'pptx' || srcType === 'ppt' || srcType === 'video'
        ? { slidesSourceType: srcType }
        : {}),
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
      ...(Array.isArray(d.slideAssets) && d.slideAssets.length > 0
        ? { slideAssets: d.slideAssets as PptSlideAsset[] }
        : {}),
      ...(d.slideNotes && typeof d.slideNotes === 'object' && Object.keys(d.slideNotes as object).length > 0
        ? { slideNotes: d.slideNotes as Record<string, string> }
        : {}),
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

export interface PriorityBoardState {
  pool: string[];
  c1: string[];
  c2: string[];
  c3: string[];
}

export function stablePriorityBoardId(courseName: string): string {
  const clean = (courseName || 'عام').trim().toLowerCase();
  let hash = 2166136261;
  for (let i = 0; i < clean.length; i++) {
    hash ^= clean.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `board_${(hash >>> 0).toString(16)}`;
}

function sanitizeIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id.slice(0, 128));
    if (out.length >= 250) break;
  }
  return out;
}

export async function loadCloudPriorityBoard(
  uid: string,
  courseName: string
): Promise<PriorityBoardState | null> {
  const boardId = stablePriorityBoardId(courseName);
  const path = `users/${uid}/priorityBoards/${boardId}`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'priorityBoards', boardId));
    if (!snap.exists()) return null;
    const data = snap.data() as Record<string, unknown>;
    return {
      pool: sanitizeIdList(data.pool),
      c1: sanitizeIdList(data.c1),
      c2: sanitizeIdList(data.c2),
      c3: sanitizeIdList(data.c3),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveCloudPriorityBoard(
  uid: string,
  courseName: string,
  state: PriorityBoardState
): Promise<void> {
  const cleanCourse = (courseName || 'عام').trim().slice(0, 80) || 'عام';
  const boardId = stablePriorityBoardId(cleanCourse);
  const path = `users/${uid}/priorityBoards/${boardId}`;
  const ref = doc(db, 'users', uid, 'priorityBoards', boardId);
  const payload = {
    ownerId: uid,
    courseName: cleanCourse,
    pool: sanitizeIdList(state.pool),
    c1: sanitizeIdList(state.c1),
    c2: sanitizeIdList(state.c2),
    c3: sanitizeIdList(state.c3),
    updatedAt: serverTimestamp(),
  };
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, payload);
    } else {
      await updateDoc(ref, {
        courseName: payload.courseName,
        pool: payload.pool,
        c1: payload.c1,
        c2: payload.c2,
        c3: payload.c3,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function migrateCloudPriorityBoard(
  uid: string,
  oldCourseName: string,
  newCourseName: string
): Promise<void> {
  const oldId = stablePriorityBoardId(oldCourseName);
  const newId = stablePriorityBoardId(newCourseName);
  if (oldId === newId) return;
  try {
    const existing = await loadCloudPriorityBoard(uid, oldCourseName);
    if (!existing) return;
    await saveCloudPriorityBoard(uid, newCourseName, existing);
    await deleteDoc(doc(db, 'users', uid, 'priorityBoards', oldId)).catch(() => {});
  } catch {
    // Non-fatal rename migration
  }
}
