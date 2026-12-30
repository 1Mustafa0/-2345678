import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Clock,
  Cloud,
  FileAudio,
  FileText,
  Film,
  GripVertical,
  Info,
  ListChecks,
  Loader2,
  LogOut,
  MessageSquareText,
  Mic,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  deleteCloudCourse,
  deleteCloudLecture,
  listCloudCourses,
  listCloudLectures,
  loadCloudCheckpointChunks,
  migrateCloudPriorityBoard,
  renameCloudCourse,
  saveCloudCourse,
  saveCloudLecture,
  saveCloudLectureOrder,
  updateCloudLectureMeta,
} from '../lib/cloudStore';
import { attachAudioChunked, uploadLectureChunked } from '../lib/chunkUpload';
import {
  type DriveLectureStub,
  uploadAndVerifyAudioToDrive,
  uploadAndVerifySlidesToDrive,
} from '../lib/driveSync';
import {
  connectGoogleDrive,
  formatDriveAuthError,
  getDriveAccessToken,
  getIdTokenHeader,
  hasDriveAccessToken,
  subscribeDriveTokenChange,
} from '../lib/firebase';
import {
  DriveAuthError,
  deleteFileFromDrive,
  downloadAudioFromDrive,
  downloadSlidesFromDrive,
  verifyDriveFileExists,
} from '../lib/googleDrive';
import { packSlideImagesToPdf } from '../lib/imagesToPdf';
import {
  deleteLocalAudio,
  deleteLocalSlides,
  getLocalAudio,
  getLocalSlides,
  listLocalMediaAvailability,
  saveLocalAudio,
  saveLocalSlides,
} from '../lib/localMediaCache';
import { formatBytes, formatTime } from '../lib/pdf';
import {
  detectSlidesSourceType,
  estimateProcessingRange,
  formatMinutesLabel,
  inspectMediaFile,
  inspectPdfFile,
  isSupportedSlidesFile,
  type MediaInspection,
  type PdfInspection,
} from '../lib/preflight';
import type { Theme } from '../lib/theme';
import { clearVoiceDraft } from '../lib/voiceDraft';
import type {
  AppConfig,
  LectureDetail,
  LectureLanguage,
  LectureMeta,
  SearchHit,
} from '../types/lecture';
import { AskCoursePanel } from './AskCoursePanel';
import { ThemeToggle } from './ThemeToggle';
import { VoiceRecorder } from './VoiceRecorder';

interface HomeViewProps {
  config: AppConfig;
  user: User | null;
  theme: Theme;
  activeCourse: string | null;
  onToggleTheme: () => void;
  onSignOut: () => void;
  onOpenLecture: (
    id: string,
    opts?: { slide?: number; start?: number; autoPlay?: boolean; fromCourse?: string | null }
  ) => void;
  onOpenCourse: (course: string) => void;
  onOpenImportant: (course?: string | null) => void;
  onOpenPriorities: (course?: string | null) => void;
  onBackToHome: () => void;
  onCourseRenamed: (nextCourse: string) => void;
}

const DEFAULT_COURSE = 'عام';
const STATUS_LABELS: Record<LectureMeta['status'], string> = {
  processing: 'بيتعالج',
  done: 'جاهزة',
  failed: 'فشلت',
};

function HighlightText({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const lowerText = text.toLowerCase();
  const lowerQ = q.toLowerCase();
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  let matchIndex = lowerText.indexOf(lowerQ, cursor);
  let key = 0;

  while (matchIndex !== -1) {
    if (matchIndex > cursor) {
      parts.push(<span key={key++}>{text.slice(cursor, matchIndex)}</span>);
    }
    parts.push(
      <mark
        key={key++}
        className="rounded bg-amber-200 px-0.5 font-semibold text-slate-900 dark:bg-amber-500/40 dark:text-amber-50"
      >
        {text.slice(matchIndex, matchIndex + q.length)}
      </mark>
    );
    cursor = matchIndex + q.length;
    matchIndex = lowerText.indexOf(lowerQ, cursor);
  }
  if (cursor < text.length) {
    parts.push(<span key={key++}>{text.slice(cursor)}</span>);
  }
  return <>{parts}</>;
}

export function HomeView({
  config,
  user,
  theme,
  activeCourse,
  onToggleTheme,
  onSignOut,
  onOpenLecture,
  onOpenCourse,
  onOpenImportant,
  onOpenPriorities,
  onBackToHome,
  onCourseRenamed,
}: HomeViewProps) {
  const [title, setTitle] = useState('');
  const [titleError, setTitleError] = useState('');
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const [course, setCourse] = useState(DEFAULT_COURSE);
  const [newUploadCourse, setNewUploadCourse] = useState('');
  const [addingUploadCourse, setAddingUploadCourse] = useState(false);

  const [audioInputMode, setAudioInputMode] = useState<'file' | 'record'>('file');
  const [language, setLanguage] = useState<LectureLanguage>('auto');
  const [extractVideoSlides, setExtractVideoSlides] = useState(true);
  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [slidesFile, setSlidesFile] = useState<File | null>(null);
  const [mediaCheck, setMediaCheck] = useState<MediaInspection | null>(null);
  const [pdfCheck, setPdfCheck] = useState<PdfInspection | null>(null);
  const [inspectingMedia, setInspectingMedia] = useState(false);
  const [inspectingPdf, setInspectingPdf] = useState(false);
  const [draggingMedia, setDraggingMedia] = useState(false);
  const [draggingSlides, setDraggingSlides] = useState(false);
  const [draggingForm, setDraggingForm] = useState(false);
  const mediaDragDepth = useRef(0);
  const slidesDragDepth = useRef(0);
  const formDragDepth = useRef(0);

  const [submitting, setSubmitting] = useState(false);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [msg, setMsg] = useState('');
  const [isErr, setIsErr] = useState(false);

  const [lectures, setLectures] = useState<LectureMeta[]>([]);
  const [courses, setCourses] = useState<string[]>([DEFAULT_COURSE]);
  const isCoursePage = activeCourse !== null;
  const selectedCourse = activeCourse ?? '__all__';
  const [showAddCourse, setShowAddCourse] = useState(false);
  const [newCourseName, setNewCourseName] = useState('');
  const [renamingCourseTarget, setRenamingCourseTarget] = useState<string | null>(null);
  const [renamingCourseDraft, setRenamingCourseDraft] = useState('');
  const [renamingLectureId, setRenamingLectureId] = useState<string | null>(null);
  const [renamingLectureTitle, setRenamingLectureTitle] = useState('');

  const [showAskCourse, setShowAskCourse] = useState(false);

  // Keep the upload composer aligned with whichever course page is open
  useEffect(() => {
    setCourse(activeCourse || DEFAULT_COURSE);
    setAddingUploadCourse(false);
    setNewUploadCourse('');
    setSearchQuery('');
    setRenamingCourseTarget(null);
    setRenamingCourseDraft('');
    setConfirmDeleteId(null);
    setActionError('');
    setShowAskCourse(false);
  }, [activeCourse]);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  const [loadingList, setLoadingList] = useState(true);
  const [mobileComposerOpen, setMobileComposerOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [driveDeleteTarget, setDriveDeleteTarget] = useState<LectureMeta | null>(null);
  const [alsoDeleteDriveCopy, setAlsoDeleteDriveCopy] = useState(true);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [moveToast, setMoveToast] = useState('');
  const moveToastTimerRef = useRef<number | null>(null);
  const serverLectureIdsRef = useRef<Set<string>>(new Set());
  const bgSyncAttemptedRef = useRef<Set<string>>(new Set());
  const bgSyncRunningRef = useRef(false);
  const [cloudBgSyncMap, setCloudBgSyncMap] = useState<
    Record<string, 'syncing' | 'synced' | 'error'>
  >({});

  const [localMediaIds, setLocalMediaIds] = useState<{
    audioIds: Set<string>;
    slideIds: Set<string>;
  }>(() => ({ audioIds: new Set(), slideIds: new Set() }));

  const [driveConnected, setDriveConnected] = useState(() => hasDriveAccessToken(user?.uid));
  const [verifiedDriveMap, setVerifiedDriveMap] = useState<Record<string, boolean>>({});
  const verifiedDriveAttemptedRef = useRef<Set<string>>(new Set());
  const [syncingAllCloud, setSyncingAllCloud] = useState(false);
  const [syncProgressText, setSyncProgressText] = useState('');
  const [driveSkipConfirmOpen, setDriveSkipConfirmOpen] = useState(false);
  const [driveRetryBusy, setDriveRetryBusy] = useState(false);
  const [driveConnectWarnMsg, setDriveConnectWarnMsg] = useState('');
  const [reuploadingMap, setReuploadingMap] = useState<Record<string, boolean>>({});
  const [resumingMap, setResumingMap] = useState<Record<string, string>>({});
  const reuploadAudioInputRef = useRef<HTMLInputElement | null>(null);
  const reuploadSlidesInputRef = useRef<HTMLInputElement | null>(null);
  const reuploadTargetRef = useRef<{ lec: LectureMeta; kind: 'audio' | 'slides' } | null>(null);
  const [driveReconnectBusy, setDriveReconnectBusy] = useState(false);
  const [driveReconnectState, setDriveReconnectState] = useState<{
    mode: 'upload' | 'sync_all' | 'reupload';
    message: string;
    lectureId?: string;
    title?: string;
    lectureStub?: DriveLectureStub;
    audioFile?: File | null;
    slidesFile?: File | null;
    saveWarnings?: string[];
    startProcessingAfter?: boolean;
    serverUploadParams?: {
      title: string;
      course: string;
      language: LectureLanguage;
      mediaFile: File | null;
      slidesFile: File | null;
      slideTexts?: string[];
      extractVideoSlides?: boolean;
    };
    reuploadLecture?: LectureMeta;
    reuploadKind?: 'audio' | 'slides';
    reuploadFile?: File;
  } | null>(null);

  useEffect(() => {
    setDriveConnected(hasDriveAccessToken(user?.uid));
    return subscribeDriveTokenChange((connected) => {
      setDriveConnected(connected && hasDriveAccessToken(user?.uid));
    });
  }, [user?.uid]);

  useEffect(() => {
    let active = true;
    listLocalMediaAvailability().then((res) => {
      if (active) setLocalMediaIds(res);
    });
    return () => {
      active = false;
    };
  }, [lectures.length]);

  useEffect(() => {
    if (!driveConnected || !user?.uid || !lectures.length) return;
    const token = getDriveAccessToken(user.uid);
    if (!token) return;
    const idsToCheck: string[] = [];
    for (const lec of lectures) {
      if (lec.driveAudioFileId && !verifiedDriveAttemptedRef.current.has(lec.driveAudioFileId)) {
        idsToCheck.push(lec.driveAudioFileId);
      }
      if (lec.driveSlidesFileId && !verifiedDriveAttemptedRef.current.has(lec.driveSlidesFileId)) {
        idsToCheck.push(lec.driveSlidesFileId);
      }
    }
    if (!idsToCheck.length) return;
    const uniqueIds = [...new Set(idsToCheck)];
    for (const id of uniqueIds) verifiedDriveAttemptedRef.current.add(id);

    let cancelled = false;
    (async () => {
      const updates: Record<string, boolean> = {};
      for (const id of uniqueIds) {
        if (cancelled) break;
        try {
          updates[id] = await verifyDriveFileExists(id, user.uid, token);
        } catch (err) {
          verifiedDriveAttemptedRef.current.delete(id);
          if ((err as { name?: string })?.name === 'DriveAuthError') {
            setDriveConnected(false);
            break;
          }
        }
      }
      if (!cancelled && Object.keys(updates).length > 0) {
        setVerifiedDriveMap((prev) => ({ ...prev, ...updates }));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [driveConnected, user?.uid, lectures]);

  const [draggedLectureId, setDraggedLectureId] = useState<string | null>(null);
  const [dropTargetLectureId, setDropTargetLectureId] = useState<string | null>(null);
  const [dropPosition, setDropPosition] = useState<'before' | 'after'>('before');
  const [dropTargetCourse, setDropTargetCourse] = useState<string | null>(null);

  const showMoveToast = useCallback((text: string) => {
    setMoveToast(text);
    if (moveToastTimerRef.current) {
      window.clearTimeout(moveToastTimerRef.current);
    }
    moveToastTimerRef.current = window.setTimeout(() => {
      setMoveToast('');
    }, 2400);
  }, []);

  useEffect(() => {
    return () => {
      if (moveToastTimerRef.current) window.clearTimeout(moveToastTimerRef.current);
    };
  }, []);

  const sortLecturesList = useCallback((list: LectureMeta[]): LectureMeta[] => {
    return [...list].sort((a, b) => {
      const aHas = typeof a.sortOrder === 'number' && Number.isFinite(a.sortOrder);
      const bHas = typeof b.sortOrder === 'number' && Number.isFinite(b.sortOrder);
      if (aHas && bHas && a.sortOrder !== b.sortOrder) {
        return (a.sortOrder as number) - (b.sortOrder as number);
      }
      if (aHas !== bHas) {
        return aHas ? 1 : -1;
      }
      return String(b.createdAt).localeCompare(String(a.createdAt));
    });
  }, []);

  const loadLecturesAndCourses = useCallback(async () => {
    try {
      const authHdr = await getIdTokenHeader();
      const [lecRes, courseRes, cloudLecs, cloudCourses] = await Promise.all([
        fetch('/api/lectures', { headers: authHdr }),
        fetch('/api/courses', { headers: authHdr }),
        user?.uid ? listCloudLectures(user.uid).catch(() => []) : Promise.resolve([]),
        user?.uid ? listCloudCourses(user.uid).catch(() => []) : Promise.resolve([]),
      ]);

      const serverLectures = lecRes.ok ? ((await lecRes.json()) as LectureMeta[]) : [];
      serverLectureIdsRef.current = new Set(serverLectures.map((s) => s.id));
      const mergedMap = new Map<string, LectureMeta>();
      for (const cl of cloudLecs) {
        mergedMap.set(cl.id, cl);
      }
      for (const sl of serverLectures) {
        const existing = mergedMap.get(sl.id);
        mergedMap.set(
          sl.id,
          existing
            ? {
                ...existing,
                ...sl,
                fromCloud: true,
                ...(existing.driveAudioFileId && !sl.driveAudioFileId
                  ? { driveAudioFileId: existing.driveAudioFileId }
                  : {}),
                ...(existing.driveAudioName && !sl.driveAudioName
                  ? { driveAudioName: existing.driveAudioName }
                  : {}),
                ...(existing.driveSlidesFileId && !sl.driveSlidesFileId
                  ? { driveSlidesFileId: existing.driveSlidesFileId }
                  : {}),
                ...(existing.driveSlidesName && !sl.driveSlidesName
                  ? { driveSlidesName: existing.driveSlidesName }
                  : {}),
              }
            : sl
        );
      }
      const mergedLectures = sortLecturesList([...mergedMap.values()]);
      setLectures(mergedLectures);

      const serverCourses = courseRes.ok ? ((await courseRes.json()) as string[]) : [];
      const courseSet = new Set<string>([DEFAULT_COURSE, ...cloudCourses, ...serverCourses]);
      for (const l of mergedLectures) {
        if (l.course) courseSet.add(l.course);
      }
      setCourses([...courseSet]);
    } catch {
      // retry silently on next poll
    } finally {
      setLoadingList(false);
    }
  }, [user?.uid, sortLecturesList]);

  useEffect(() => {
    loadLecturesAndCourses();
  }, [loadLecturesAndCourses]);

  const isOrphanedProcessing = useCallback((l: LectureMeta) => {
    if (l.status !== 'processing') return false;
    if (!l.fromCloud) return false;
    if (serverLectureIdsRef.current.has(l.id)) return false;
    const ageMs = l.createdAt ? Date.now() - new Date(l.createdAt).getTime() : Infinity;
    return !Number.isFinite(ageMs) || ageMs >= 45_000;
  }, []);

  useEffect(() => {
    if (
      !lectures.some(
        (l) =>
          (l.status === 'processing' && !isOrphanedProcessing(l)) ||
          l.summariesStatus === 'generating'
      )
    ) {
      return;
    }
    const timer = window.setTimeout(loadLecturesAndCourses, 3000);
    return () => window.clearTimeout(timer);
  }, [lectures, loadLecturesAndCourses, isOrphanedProcessing]);

  async function handleResumeFromDrive(lec: LectureMeta, tokenOverride?: string) {
    if (!user?.uid) return;
    if (!lec.driveAudioFileId && !lec.driveSlidesFileId) {
      showMoveToast('مفيش ملف محفوظ في Drive للاستكمال — احذف المحاضرة وارفعها تاني.');
      return;
    }
    if (resumingMap[lec.id]) return;

    setResumingMap((prev) => ({ ...prev, [lec.id]: 'جاري الاتصال بـ Drive…' }));
    try {
      let token = tokenOverride || getDriveAccessToken(user.uid);
      if (!token) {
        token = await connectGoogleDrive(user.email);
        setDriveConnected(true);
      }

      let mediaFile: File | null = null;
      let slidesFile: File | null = null;

      if (lec.driveAudioFileId) {
        setResumingMap((prev) => ({ ...prev, [lec.id]: 'جاري تحميل الفيديو/الصوت من Drive…' }));
        const blob = await downloadAudioFromDrive(lec.driveAudioFileId, user.uid, token);
        const rawName = (lec.driveAudioName || lec.title || `lecture-${lec.id}.mp4`).trim();
        const ext = /\.(mp4|m4v|mkv|mov|webm|avi|mp3|m4a|wav|ogg|opus|flac)$/i.test(rawName)
          ? ''
          : lec.slidesSourceType === 'video'
          ? '.mp4'
          : '.mp3';
        const fileName = `${rawName}${ext}`;
        const mime =
          blob.type ||
          (/\.mp4$/i.test(fileName)
            ? 'video/mp4'
            : /\.webm$/i.test(fileName)
            ? 'audio/webm'
            : 'application/octet-stream');
        mediaFile = new File([blob], fileName, { type: mime });
        saveLocalAudio(lec.id, mediaFile).catch(() => {});
      }

      if (lec.driveSlidesFileId) {
        setResumingMap((prev) => ({ ...prev, [lec.id]: 'جاري تحميل السلايدات من Drive…' }));
        const sBlob = await downloadSlidesFromDrive(lec.driveSlidesFileId, user.uid, token);
        const sName = (lec.driveSlidesName || `${lec.title || lec.id}.pdf`).trim();
        slidesFile = new File([sBlob], sName, { type: sBlob.type || 'application/pdf' });
        saveLocalSlides(lec.id, slidesFile).catch(() => {});
      }

      if (!mediaFile && !slidesFile) {
        throw new Error('تعذّر تحميل الملفات من Google Drive.');
      }

      const rawResumeTitle = String(lec.title || '').trim();
      const resumeTitleLooksLikeFile =
        !rawResumeTitle ||
        /\.(mp4|mov|mkv|avi|webm|mp3|m4a|wav|ogg|pdf|pptx?)$/i.test(rawResumeTitle) ||
        /^(?:document|doc|video|vid|audio|aud|voice|rec|recording|file|img|clip)[\s_\-]*\d*/i.test(
          rawResumeTitle
        ) ||
        /^محاضرة\s*(?:بدون عنوان|مستعادة|مسجلة|قيد التسمية)?…?\s*$/.test(rawResumeTitle);

      const ckpt = await loadCloudCheckpointChunks(user.uid, lec.id).catch(() => null);
      const startedId = await uploadLectureChunked({
        lectureId: lec.id,
        title: resumeTitleLooksLikeFile ? '' : rawResumeTitle,
        course: lec.course || DEFAULT_COURSE,
        language: lec.language || 'auto',
        mediaFile,
        slidesFile,
        extractVideoSlides: lec.slidesSourceType === 'video' || !lec.hasSlides,
        ...(ckpt && ckpt.completedIndices.length > 0
          ? { checkpointChunks: { segmentsByIndex: ckpt.segmentsByIndex } }
          : {}),
        onProgress: (pct) => {
          setResumingMap((prev) => ({
            ...prev,
            [lec.id]:
              ckpt && ckpt.completedIndices.length > 0
                ? `جاري الاستكمال من ${ckpt.completedIndices.length} جزء محفوظ · ${pct}%`
                : `جاري الإرسال للمعالجة ${pct}%`,
          }));
        },
      });

      setResumingMap((prev) => {
        const next = { ...prev };
        delete next[lec.id];
        return next;
      });
      await loadLecturesAndCourses();
      onOpenLecture(startedId);
    } catch (err) {
      if (err instanceof DriveAuthError && !tokenOverride) {
        try {
          const fresh = await connectGoogleDrive(user.email);
          setDriveConnected(true);
          setResumingMap((prev) => {
            const next = { ...prev };
            delete next[lec.id];
            return next;
          });
          await handleResumeFromDrive(lec, fresh);
          return;
        } catch {
          // user cancelled or reconnect failed
        }
      }
      setResumingMap((prev) => {
        const next = { ...prev };
        delete next[lec.id];
        return next;
      });
      showMoveToast(err instanceof Error ? err.message : 'تعذّر استكمال المعالجة من Drive.');
    }
  }

  // Background auto-backup: sync finished server lectures that are missing ANY cloud part
  // (transcript, summaries, slide count, or doc itself) so lectures stay complete across restarts.
  useEffect(() => {
    if (!user?.uid || bgSyncRunningRef.current) return;
    const pending = lectures.filter((l) => {
      if (l.status !== 'done' || l.summariesStatus === 'generating' || !serverLectureIdsRef.current.has(l.id)) return false;
      if (bgSyncAttemptedRef.current.has(l.id)) return false;
      const missingCore =
        !l.fromCloud ||
        !l.hasTranscript ||
        !l.hasSummaries ||
        !l.hasStudyKit ||
        !l.slideCount ||
        l.title === 'محاضرة بدون عنوان' ||
        l.title === 'محاضرة قيد التسمية…';
      return missingCore;
    });
    if (!pending.length) return;
    let cancelled = false;
    bgSyncRunningRef.current = true;
    (async () => {
      try {
        for (const item of pending.slice(0, 5)) {
          if (cancelled) break;
          bgSyncAttemptedRef.current.add(item.id);
          setCloudBgSyncMap((prev) => ({ ...prev, [item.id]: 'syncing' }));
          try {
            const authHdr = await getIdTokenHeader();
            const res = await fetch(`/api/lectures/${encodeURIComponent(item.id)}`, {
              headers: authHdr,
            });
            if (!res.ok) throw new Error('fetch failed');
            const detail = (await res.json()) as LectureDetail;
            if (!detail.result) throw new Error('empty result');
            const counts = await saveCloudLecture(user.uid, detail);
            if (cancelled) break;
            setCloudBgSyncMap((prev) => ({
              ...prev,
              [item.id]: counts.verified ? 'synced' : 'error',
            }));
            setLectures((prev) =>
              prev.map((l) =>
                l.id === item.id
                  ? {
                      ...l,
                      fromCloud: true,
                      hasTranscript: counts.segmentsSaved > 0 || l.hasTranscript,
                      hasSummaries: counts.summariesSaved > 0 || l.hasSummaries,
                      hasStudyKit: counts.studyKitSaved || l.hasStudyKit,
                      slideCount: Math.max(l.slideCount || 0, detail.result?.slideCount || 0),
                    }
                  : l
              )
            );
          } catch {
            if (!cancelled) {
              setCloudBgSyncMap((prev) => ({ ...prev, [item.id]: 'error' }));
            }
          }
        }
      } finally {
        bgSyncRunningRef.current = false;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [lectures, user?.uid]);

  const courseCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of courses) map.set(c, 0);
    for (const l of lectures) {
      const c = l.course || DEFAULT_COURSE;
      map.set(c, (map.get(c) || 0) + 1);
    }
    return map;
  }, [courses, lectures]);

  const courseStatsMap = useMemo(() => {
    const map = new Map<string, { lectures: number; slides: number; important: number }>();
    for (const c of courses) {
      map.set(c, { lectures: 0, slides: 0, important: 0 });
    }
    for (const l of lectures) {
      const c = l.course || DEFAULT_COURSE;
      const cur = map.get(c) || { lectures: 0, slides: 0, important: 0 };
      cur.lectures += 1;
      if (typeof l.slideCount === 'number' && l.slideCount > 0) cur.slides += l.slideCount;
      if (typeof l.importantCount === 'number' && l.importantCount > 0) {
        cur.important += l.importantCount;
      }
      map.set(c, cur);
    }
    return map;
  }, [courses, lectures]);

  // Debounced global search across titles, summaries, and spoken transcripts
  useEffect(() => {
    const q = searchQuery.trim();
    if (q.length < 2) {
      setSearchHits([]);
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q });
        if (selectedCourse !== '__all__') params.set('course', selectedCourse);
        const authHdr = await getIdTokenHeader();
        const res = await fetch(`/api/search?${params.toString()}`, {
          signal: controller.signal,
          headers: authHdr,
        });
        if (res.ok) {
          const hits = (await res.json()) as SearchHit[];
          setSearchHits(hits);
        }
      } catch {
        // ignore aborted fetch
      } finally {
        setSearching(false);
      }
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [searchQuery, selectedCourse]);

  const filteredLectures = useMemo(() => {
    if (activeCourse !== null) {
      return lectures.filter((l) => (l.course || DEFAULT_COURSE) === activeCourse);
    }
    return lectures;
  }, [lectures, activeCourse]);

  const readyCourseLectures = useMemo(
    () => filteredLectures.filter((l) => l.status === 'done'),
    [filteredLectures]
  );

  const homeStats = useMemo(() => {
    let totalSlides = 0;
    let totalImportant = 0;
    for (const lec of lectures) {
      if (typeof lec.slideCount === 'number' && lec.slideCount > 0) {
        totalSlides += lec.slideCount;
      }
      if (typeof lec.importantCount === 'number' && lec.importantCount > 0) {
        totalImportant += lec.importantCount;
      }
    }
    const activeCourses = new Set(lectures.map((l) => l.course || DEFAULT_COURSE)).size;
    return {
      totalLectures: lectures.length,
      totalCourses: Math.max(courseCounts.size, activeCourses),
      totalSlides,
      totalImportant,
    };
  }, [lectures, courseCounts]);

  const selectedCourseStats = useMemo(() => {
    let totalSlides = 0;
    let totalImportant = 0;
    for (const lec of filteredLectures) {
      if (typeof lec.slideCount === 'number' && lec.slideCount > 0) {
        totalSlides += lec.slideCount;
      }
      if (typeof lec.importantCount === 'number' && lec.importantCount > 0) {
        totalImportant += lec.importantCount;
      }
    }
    return {
      totalLectures: filteredLectures.length,
      totalSlides,
      totalImportant,
    };
  }, [filteredLectures]);

  function renderCourseOptions() {
    return courses.map((c) => (
      <option key={c} value={c}>
        {c}
      </option>
    ));
  }

  const authHeaders = useCallback(async (): Promise<Record<string, string>> => {
    return {
      'Content-Type': 'application/json',
      ...(await getIdTokenHeader()),
    };
  }, []);

  async function handleCreateCourse(nameToAdd: string, selectInUpload = false) {
    const clean = nameToAdd.trim();
    if (!clean) return;
    setActionError('');
    try {
      const headers = await authHeaders();
      const [res] = await Promise.all([
        fetch('/api/courses', {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: clean }),
        }),
        user?.uid ? saveCloudCourse(user.uid, clean).catch(() => {}) : Promise.resolve(),
      ]);
      const body = (await res.json().catch(() => ({}))) as {
        name?: string;
        courses?: string[];
        error?: string;
      };
      if (!res.ok) {
        setActionError(body.error || 'ما قدرتش أضيف المادة.');
        return;
      }
      if (body.courses) setCourses(body.courses);
      if (selectInUpload && body.name) {
        setCourse(body.name);
        setAddingUploadCourse(false);
        setNewUploadCourse('');
      } else {
        setShowAddCourse(false);
        setNewCourseName('');
        if (body.name) {
          onOpenCourse(body.name);
        }
      }
    } catch {
      setActionError('حصلت مشكلة في الاتصال بالسيرفر.');
    }
  }

  async function handleDeleteCourse(name: string) {
    if (name === DEFAULT_COURSE) return;
    setActionError('');
    try {
      const tokenHdr = await getIdTokenHeader();
      const [res] = await Promise.all([
        fetch(`/api/courses?name=${encodeURIComponent(name)}`, {
          method: 'DELETE',
          headers: tokenHdr,
        }),
        user?.uid ? deleteCloudCourse(user.uid, name).catch(() => {}) : Promise.resolve(),
      ]);
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setActionError(body.error || 'ما قدرتش أمسح المادة.');
        return;
      }
      if (activeCourse === name) onBackToHome();
      await loadLecturesAndCourses();
    } catch {
      setActionError('حصلت مشكلة في الاتصال بالسيرفر.');
    }
  }

  async function handleRenameCourse(oldName: string, nextName: string) {
    if (oldName === DEFAULT_COURSE) return;
    const clean = nextName.trim().slice(0, 80);
    if (!clean) {
      setActionError('اكتب اسم المادة الجديد الأول.');
      return;
    }
    if (clean === DEFAULT_COURSE) {
      setActionError('اختار اسم مختلف عن «عام».');
      return;
    }
    if (clean === oldName) {
      setRenamingCourseTarget(null);
      setRenamingCourseDraft('');
      return;
    }
    const conflict = courses.find(
      (c) => c !== oldName && c.toLowerCase() === clean.toLowerCase()
    );
    if (conflict) {
      setActionError('في مادة تانية بنفس الاسم ده.');
      return;
    }

    setActionError('');
    const prevCourses = courses;
    const prevLectures = lectures;
    const prevUploadCourse = course;
    const wasActiveCourse = activeCourse === oldName;

    setCourses((prev) => prev.map((c) => (c === oldName ? clean : c)));
    setLectures((prev) =>
      prev.map((l) => ((l.course || DEFAULT_COURSE) === oldName ? { ...l, course: clean } : l))
    );
    if (wasActiveCourse) onCourseRenamed(clean);
    if (course === oldName) setCourse(clean);
    setRenamingCourseTarget(null);
    setRenamingCourseDraft('');

    try {
      const headers = await authHeaders();
      const [res] = await Promise.all([
        fetch('/api/courses', {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ oldName, newName: clean }),
        }),
        user?.uid
          ? renameCloudCourse(user.uid, oldName, clean)
              .then(() => migrateCloudPriorityBoard(user.uid, oldName, clean))
              .catch(() => {})
          : Promise.resolve(),
      ]);
      const body = (await res.json().catch(() => ({}))) as {
        courses?: string[];
        error?: string;
      };
      if (res.status === 409 || (!res.ok && !user?.uid)) {
        setCourses(prevCourses);
        setLectures(prevLectures);
        if (wasActiveCourse) onCourseRenamed(oldName);
        setCourse(prevUploadCourse);
        setActionError(body.error || 'ما قدرتش أغيّر اسم المادة.');
        return;
      }
      if (body.courses && body.courses.length) {
        setCourses((prev) => [
          DEFAULT_COURSE,
          ...[...new Set([...prev, ...(body.courses || [])])].filter(
            (c) => c !== DEFAULT_COURSE && c !== oldName
          ),
        ]);
      }
      showMoveToast(`تم تغيير اسم المادة إلى «${clean}»`);
    } catch {
      if (!user?.uid) {
        setCourses(prevCourses);
        setLectures(prevLectures);
        if (wasActiveCourse) onCourseRenamed(oldName);
        setCourse(prevUploadCourse);
        setActionError('حصلت مشكلة في الاتصال بالسيرفر.');
      } else {
        showMoveToast(`تم تغيير اسم المادة إلى «${clean}» في السحاب`);
      }
    }
  }

  async function handleRenameLecture(id: string, nextTitle: string) {
    const clean = nextTitle.trim().slice(0, 120);
    if (!clean) {
      setActionError('اكتب اسم المحاضرة الأول.');
      return;
    }
    const existingLec = lectures.find((l) => l.id === id);
    if (!existingLec) return;
    if (clean === existingLec.title.trim()) {
      setRenamingLectureId(null);
      setRenamingLectureTitle('');
      return;
    }

    setActionError('');
    const prevLectures = lectures;
    setLectures((prev) => prev.map((l) => (l.id === id ? { ...l, title: clean } : l)));
    setRenamingLectureId(null);
    setRenamingLectureTitle('');

    try {
      const headers = await authHeaders();
      const [res] = await Promise.all([
        fetch(`/api/lectures/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ title: clean }),
        }),
        user?.uid
          ? updateCloudLectureMeta(user.uid, id, {
              title: clean,
              course: existingLec.course || DEFAULT_COURSE,
            }).catch(() => {})
          : Promise.resolve(),
      ]);
      if (!res.ok && !existingLec.fromCloud) {
        setLectures(prevLectures);
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setActionError(body.error || 'ما قدرتش أغيّر اسم المحاضرة.');
        return;
      }
      showMoveToast('تم تغيير اسم المحاضرة');
    } catch {
      if (!existingLec.fromCloud) {
        setLectures(prevLectures);
        setActionError('حصلت مشكلة في الاتصال بالسيرفر.');
      } else {
        showMoveToast('تم تغيير اسم المحاضرة في السحاب');
      }
    }
  }

  async function handleMoveLecture(id: string, nextCourse: string) {
    setActionError('');
    try {
      const existingLec = lectures.find((l) => l.id === id);
      if (!existingLec) return;
      const prevLectures = lectures;
      setLectures((prev) =>
        prev.map((l) => (l.id === id ? { ...l, course: nextCourse } : l))
      );
      const headers = await authHeaders();
      const [res] = await Promise.all([
        fetch(`/api/lectures/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ course: nextCourse }),
        }),
        user?.uid
          ? updateCloudLectureMeta(user.uid, id, {
              title: existingLec.title,
              course: nextCourse,
            }).catch(() => {})
          : Promise.resolve(),
      ]);
      if (!res.ok && !existingLec.fromCloud) {
        setLectures(prevLectures);
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setActionError(body.error || 'ما قدرتش أنقل المحاضرة.');
        return;
      }
      showMoveToast(`اتنقلت لمادة «${nextCourse}»`);
    } catch {
      setActionError('حصلت مشكلة في الاتصال بالسيرفر.');
      await loadLecturesAndCourses();
    }
  }

  async function handleReorderLectures(
    sourceId: string,
    targetId: string,
    position: 'before' | 'after'
  ) {
    if (!sourceId || !targetId || sourceId === targetId) return;
    const fromIdx = lectures.findIndex((l) => l.id === sourceId);
    const toIdx = lectures.findIndex((l) => l.id === targetId);
    if (fromIdx === -1 || toIdx === -1) return;

    const prevLectures = lectures;
    const nextList = [...lectures];
    const [moved] = nextList.splice(fromIdx, 1);
    const adjustedTargetIdx = nextList.findIndex((l) => l.id === targetId);
    const insertIdx = position === 'after' ? adjustedTargetIdx + 1 : adjustedTargetIdx;
    nextList.splice(insertIdx, 0, moved);

    const orderPayload = nextList.map((l, idx) => ({ id: l.id, sortOrder: idx }));
    const updatedLectures = nextList.map((l, idx) => ({ ...l, sortOrder: idx }));
    setLectures(updatedLectures);
    setActionError('');

    try {
      const headers = await authHeaders();
      const [res] = await Promise.all([
        fetch('/api/lectures/reorder', {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ order: orderPayload }),
        }),
        user?.uid ? saveCloudLectureOrder(user.uid, orderPayload).catch(() => {}) : Promise.resolve(),
      ]);
      if (!res.ok && !moved.fromCloud) {
        setLectures(prevLectures);
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setActionError(body.error || 'ما قدرتش أحفظ الترتيب الجديد.');
        return;
      }
      showMoveToast('تم حفظ ترتيب المحاضرات');
    } catch {
      setLectures(prevLectures);
      setActionError('حصلت مشكلة في الاتصال بالسيرفر.');
    }
  }

  function clearLectureDragState() {
    setDraggedLectureId(null);
    setDropTargetLectureId(null);
    setDropTargetCourse(null);
  }

  async function handleMediaChange(file: File | null) {
    setMediaFile(file);
    setMediaCheck(null);
    setMsg('');
    setIsErr(false);
    if (!file) return;
    setInspectingMedia(true);
    try {
      const result = await inspectMediaFile(file);
      setMediaCheck(result);
    } finally {
      setInspectingMedia(false);
    }
  }

  async function handleSlidesChange(file: File | null) {
    setSlidesFile(file);
    setPdfCheck(null);
    setMsg('');
    setIsErr(false);
    if (!file) return;
    setInspectingPdf(true);
    try {
      const result = await inspectPdfFile(file);
      setPdfCheck(result);
    } finally {
      setInspectingPdf(false);
    }
  }

  const isVideoFileSelected = Boolean(
    mediaFile &&
      !mediaFile.type.toLowerCase().startsWith('audio/') &&
      (mediaFile.type.toLowerCase().startsWith('video/') ||
        /\.(mp4|m4v|mkv|mov|webm|avi|wmv|flv|ts|mpg|mpeg|ogv|3gp)$/i.test(mediaFile.name))
  );
  const hasBlockingIssue = Boolean(mediaCheck?.error || pdfCheck?.error);
  const preflightWarnings = [
    ...(mediaCheck?.warnings || []),
    ...(pdfCheck?.warnings || []),
  ];

  const preflightEstimate = useMemo(() => {
    if (hasBlockingIssue || (!mediaFile && !slidesFile)) return null;
    return estimateProcessingRange({
      mediaFile,
      mediaDurationSec: mediaCheck?.durationSec ?? null,
      slideCount: pdfCheck?.slideCount ?? 0,
      slidesSourceType: pdfCheck?.sourceType ?? (slidesFile ? detectSlidesSourceType(slidesFile) : null),
      extractVideoSlides: isVideoFileSelected && !slidesFile ? extractVideoSlides : false,
    });
  }, [hasBlockingIssue, mediaFile, slidesFile, mediaCheck, pdfCheck, isVideoFileSelected, extractVideoSlides]);

  const unsavedDriveSummary = useMemo(() => {
    let missingCount = 0;
    let failedVerifyCount = 0;
    let unverifiedCount = 0;
    let affectedLectures = 0;
    for (const lec of lectures) {
      let lecMissing = false;
      if (lec.hasAudio !== false) {
        if (!lec.driveAudioFileId) {
          missingCount += 1;
          lecMissing = true;
        } else if (verifiedDriveMap[lec.driveAudioFileId] === false) {
          missingCount += 1;
          failedVerifyCount += 1;
          lecMissing = true;
        } else if (verifiedDriveMap[lec.driveAudioFileId] !== true) {
          unverifiedCount += 1;
        }
      }
      if (lec.hasSlides !== false) {
        if (!lec.driveSlidesFileId) {
          missingCount += 1;
          lecMissing = true;
        } else if (verifiedDriveMap[lec.driveSlidesFileId] === false) {
          missingCount += 1;
          failedVerifyCount += 1;
          lecMissing = true;
        } else if (verifiedDriveMap[lec.driveSlidesFileId] !== true) {
          unverifiedCount += 1;
        }
      }
      if (lecMissing) affectedLectures += 1;
    }
    return { missingCount, failedVerifyCount, unverifiedCount, affectedLectures };
  }, [lectures, verifiedDriveMap]);

  function generateClientLectureId(): string {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function startReuploadPicker(lec: LectureMeta, kind: 'audio' | 'slides') {
    reuploadTargetRef.current = { lec, kind };
    const input = kind === 'audio' ? reuploadAudioInputRef.current : reuploadSlidesInputRef.current;
    if (input) {
      input.value = '';
      input.click();
    }
  }

  async function finalizeReuploadSave(params: {
    lec: LectureMeta;
    kind: 'audio' | 'slides';
    file: File;
    token: string;
  }): Promise<void> {
    const { lec, kind, file, token } = params;
    if (!user?.uid) return;
    const lectureStub: DriveLectureStub = {
      id: lec.id,
      title: lec.title || 'محاضرة بدون عنوان',
      course: lec.course || DEFAULT_COURSE,
      status: lec.status,
      slidesSourceType: lec.slidesSourceType,
      sectionMode: lec.sectionMode,
      slideCount: lec.slideCount ?? 0,
      hasAudio: lec.hasAudio !== false || kind === 'audio',
      hasSlides: lec.hasSlides !== false || kind === 'slides',
    };

    if (kind === 'audio') {
      const up = await uploadAndVerifyAudioToDrive({
        uid: user.uid,
        lectureId: lec.id,
        title: lec.title || 'lecture',
        blob: file,
        originalName: file.name,
        token,
        lectureStub,
      });
      verifiedDriveAttemptedRef.current.add(up.fileId);
      setVerifiedDriveMap((prev) => ({ ...prev, [up.fileId]: true }));
      setLectures((prev) =>
        prev.map((item) =>
          item.id === lec.id
            ? { ...item, driveAudioFileId: up.fileId, driveAudioName: up.fileName }
            : item
        )
      );
      if (serverLectureIdsRef.current.has(lec.id)) {
        attachAudioChunked({
          lectureId: lec.id,
          mediaFile: file,
          onProgress: () => {},
        }).catch(() => {});
      }
      showMoveToast(`تم حفظ صوت «${lec.title || 'المحاضرة'}» في Google Drive بدون إعادة التفريغ`);
    } else {
      const up = await uploadAndVerifySlidesToDrive({
        uid: user.uid,
        lectureId: lec.id,
        title: lec.title || 'slides',
        blob: file,
        originalName: file.name,
        token,
        lectureStub,
      });
      verifiedDriveAttemptedRef.current.add(up.fileId);
      setVerifiedDriveMap((prev) => ({ ...prev, [up.fileId]: true }));
      setLectures((prev) =>
        prev.map((item) =>
          item.id === lec.id
            ? { ...item, driveSlidesFileId: up.fileId, driveSlidesName: up.fileName }
            : item
        )
      );
      showMoveToast(`تم حفظ سلايدات «${lec.title || 'المحاضرة'}» في Google Drive بدون إعادة التفريغ`);
    }
  }

  async function handleReuploadMissingFile(lec: LectureMeta, kind: 'audio' | 'slides', file: File) {
    if (!user?.uid) return;
    if (kind === 'slides' && !isSupportedSlidesFile(file)) {
      setActionError('ملف السلايدات لازم يكون PDF أو PowerPoint (PPT / PPTX).');
      return;
    }
    const key = `${lec.id}:${kind}`;
    setReuploadingMap((prev) => ({ ...prev, [key]: true }));
    setActionError('');
    try {
      // Cache locally on this device right away (never re-runs transcription).
      if (kind === 'audio' && !file.type.startsWith('video/') && file.size <= 250 * 1024 * 1024) {
        const saved = await saveLocalAudio(lec.id, file, file.name);
        if (saved) {
          setLocalMediaIds((prev) => {
            const nextAudio = new Set(prev.audioIds);
            nextAudio.add(lec.id);
            return { audioIds: nextAudio, slideIds: prev.slideIds };
          });
        }
      } else if (kind === 'slides' && detectSlidesSourceType(file) === 'pdf' && file.size <= 250 * 1024 * 1024) {
        const saved = await saveLocalSlides(lec.id, file, file.name);
        if (saved) {
          setLocalMediaIds((prev) => {
            const nextSlides = new Set(prev.slideIds);
            nextSlides.add(lec.id);
            return { audioIds: prev.audioIds, slideIds: nextSlides };
          });
        }
      }

      let token = getDriveAccessToken(user.uid);
      if (!token) {
        try {
          token = await connectGoogleDrive(user.email);
          setDriveConnected(hasDriveAccessToken(user.uid));
        } catch {
          setDriveConnected(false);
          setDriveReconnectState({
            mode: 'reupload',
            message: `اربط Google Drive لحفظ ${kind === 'audio' ? 'ملف الصوت' : 'ملف السلايدات'} في محاضرة «${lec.title || 'بدون عنوان'}» بدون إعادة التفريغ.`,
            lectureId: lec.id,
            title: lec.title,
            reuploadLecture: lec,
            reuploadKind: kind,
            reuploadFile: file,
          });
          return;
        }
      }

      await finalizeReuploadSave({ lec, kind, file, token });
    } catch (err) {
      if (err instanceof DriveAuthError) {
        setDriveConnected(false);
        setDriveReconnectState({
          mode: 'reupload',
          message: `انتهى تصريح Google Drive أثناء رفع ${kind === 'audio' ? 'ملف الصوت' : 'ملف السلايدات'} لمحاضرة «${lec.title || 'بدون عنوان'}». أعد الربط لإكمال الحفظ.`,
          lectureId: lec.id,
          title: lec.title,
          reuploadLecture: lec,
          reuploadKind: kind,
          reuploadFile: file,
        });
        return;
      }
      setActionError(
        `فشل رفع ${kind === 'audio' ? 'ملف الصوت' : 'ملف السلايدات'} لـ Google Drive: ${
          err instanceof Error ? err.message : 'خطأ غير معروف'
        }`
      );
    } finally {
      setReuploadingMap((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  }

  async function performLectureUpload(opts?: { skipDrive?: boolean; tokenOverride?: string | null }) {
    setSubmitting(true);
    setIsErr(false);
    setUploadPct(null);

    let slideTexts: string[] = [];
    const slidesType =
      pdfCheck?.sourceType || (slidesFile ? detectSlidesSourceType(slidesFile) : null) || 'pdf';
    if (slidesFile && slidesType === 'pdf') {
      slideTexts = pdfCheck?.texts || [];
      if (!slideTexts.length) {
        setMsg('بقرا السلايدات من ملف الـ PDF…');
        const checked = await inspectPdfFile(slidesFile);
        setPdfCheck(checked);
        if (checked.error || (checked.sourceType === 'pdf' && !checked.texts.length)) {
          setIsErr(true);
          setMsg(checked.error || 'ما قدرتش أقرا ملف الـ PDF.');
          setSubmitting(false);
          return;
        }
        slideTexts = checked.texts;
      }
    }

    const chosenCourse =
      addingUploadCourse && newUploadCourse.trim() ? newUploadCourse.trim() : course;

    if (user?.uid && chosenCourse && chosenCourse !== DEFAULT_COURSE) {
      saveCloudCourse(user.uid, chosenCourse).catch(() => {});
    }

    const lectureId = generateClientLectureId();
    const lecTitle = title.trim() || mediaFile?.name || slidesFile?.name || 'محاضرة بدون عنوان';
    const serverUploadParams = {
      title: title.trim(),
      course: chosenCourse || DEFAULT_COURSE,
      language,
      mediaFile,
      slidesFile,
      slideTexts: slidesFile && slidesType === 'pdf' ? slideTexts : undefined,
      extractVideoSlides: isVideoFileSelected && !slidesFile ? extractVideoSlides : undefined,
    };

    try {
      const saveWarnings: string[] = [];
      let driveUploadMs: number | undefined;

      // 1) Save & verify files in Google Drive FIRST, BEFORE server processing begins.
      if (user?.uid && !opts?.skipDrive) {
        const driveUploadStartedAt = performance.now();
        const activeToken = opts?.tokenOverride || getDriveAccessToken(user.uid);
        const lectureStub: DriveLectureStub = {
          id: lectureId,
          title: lecTitle,
          course: chosenCourse || DEFAULT_COURSE,
          status: 'processing',
          slidesSourceType: slidesFile ? slidesType : isVideoFileSelected ? 'video' : undefined,
          sectionMode: slidesFile || isVideoFileSelected ? 'slides' : 'topics',
          slideCount: pdfCheck?.slideCount ?? 0,
          hasAudio: Boolean(mediaFile),
          hasSlides: Boolean(slidesFile),
        };

        if (!activeToken) {
          setDriveConnected(false);
          setSubmitting(false);
          setUploadPct(null);
          setDriveReconnectState({
            mode: 'upload',
            message: 'انتهى تصريح Google Drive قبل بدء الحفظ. أعد الربط عشان نحفظ الملفات في Drive أولاً قبل بدء المعالجة.',
            lectureId,
            title: lecTitle,
            lectureStub,
            audioFile: mediaFile,
            slidesFile,
            saveWarnings,
            startProcessingAfter: true,
            serverUploadParams,
          });
          return;
        }

        let audioDone = !mediaFile;
        let slidesDone = !slidesFile;

        if (mediaFile) {
          setMsg('جاري حفظ الملف في Google Drive قبل بدء المعالجة…');
          setUploadPct(5);
          try {
            const up = await uploadAndVerifyAudioToDrive({
              uid: user.uid,
              lectureId,
              title: lecTitle,
              blob: mediaFile,
              originalName: mediaFile.name,
              token: activeToken,
              lectureStub,
              onProgress: (pct) => setUploadPct(pct),
            });
            audioDone = true;
            verifiedDriveAttemptedRef.current.add(up.fileId);
            setVerifiedDriveMap((prev) => ({ ...prev, [up.fileId]: true }));
          } catch (err) {
            if (err instanceof DriveAuthError) {
              setDriveConnected(false);
              setSubmitting(false);
              setUploadPct(null);
              setDriveReconnectState({
                mode: 'upload',
                message: 'انتهى تصريح Google Drive أثناء حفظ التسجيل. أعد الربط عشان نحفظ الملفات أولاً قبل بدء المعالجة.',
                lectureId,
                title: lecTitle,
                lectureStub,
                audioFile: mediaFile,
                slidesFile,
                saveWarnings,
                startProcessingAfter: true,
                serverUploadParams,
              });
              return;
            }
            setIsErr(true);
            setMsg(
              `فشل حفظ التسجيل في Google Drive قبل بدء المعالجة: ${
                err instanceof Error ? err.message : 'خطأ غير معروف'
              }. لم تبدأ المعالجة — جرّب تاني.`
            );
            setSubmitting(false);
            setUploadPct(null);
            return;
          }
        }

        if (slidesFile) {
          setMsg('جاري حفظ السلايدات في Google Drive قبل بدء المعالجة…');
          setUploadPct(5);
          try {
            const up = await uploadAndVerifySlidesToDrive({
              uid: user.uid,
              lectureId,
              title: lecTitle,
              blob: slidesFile,
              originalName: slidesFile.name,
              token: activeToken,
              lectureStub,
              onProgress: (pct) => setUploadPct(pct),
            });
            slidesDone = true;
            verifiedDriveAttemptedRef.current.add(up.fileId);
            setVerifiedDriveMap((prev) => ({ ...prev, [up.fileId]: true }));
          } catch (err) {
            if (err instanceof DriveAuthError) {
              setDriveConnected(false);
              setSubmitting(false);
              setUploadPct(null);
              setDriveReconnectState({
                mode: 'upload',
                message: 'انتهى تصريح Google Drive أثناء حفظ السلايدات. أعد الربط عشان نحفظها أولاً قبل بدء المعالجة.',
                lectureId,
                title: lecTitle,
                lectureStub,
                audioFile: audioDone ? null : mediaFile,
                slidesFile: slidesDone ? null : slidesFile,
                saveWarnings,
                startProcessingAfter: true,
                serverUploadParams,
              });
              return;
            }
            setIsErr(true);
            setMsg(
              `فشل حفظ السلايدات في Google Drive قبل بدء المعالجة: ${
                err instanceof Error ? err.message : 'خطأ غير معروف'
              }. لم تبدأ المعالجة — جرّب تاني.`
            );
            setSubmitting(false);
            setUploadPct(null);
            return;
          }
        }
        if (mediaFile || slidesFile) {
          driveUploadMs = Math.max(0, Math.round(performance.now() - driveUploadStartedAt));
        }
      } else if (opts?.skipDrive && user?.uid) {
        saveWarnings.push('تم الرفع بدون حفظ الملفات في Google Drive (لسه مش محفوظة سحابياً)');
      }

      // 2) Save local IndexedDB cache for instant offline playback/viewing.
      if (mediaFile && !mediaFile.type.startsWith('video/') && mediaFile.size <= 250 * 1024 * 1024) {
        const savedAudio = await saveLocalAudio(lectureId, mediaFile, mediaFile.name);
        if (!savedAudio) saveWarnings.push('الصوت ما اتحفظش على الجهاز (المساحة أو المتصفح)');
      }
      if (slidesFile && slidesType === 'pdf' && slidesFile.size <= 250 * 1024 * 1024) {
        const savedSlides = await saveLocalSlides(lectureId, slidesFile, slidesFile.name);
        if (!savedSlides) saveWarnings.push('السلايدات ما اتحفظتش على الجهاز (المساحة أو المتصفح)');
      }

      // 3) ONLY AFTER Drive save & verification succeeded, upload to server and start processing with the exact same lectureId.
      setMsg('تم حفظ الملفات في Drive — جاري رفعها للسيرفر وبدء المعالجة…');
      setUploadPct(0);
      const startedId = await uploadLectureChunked({
        lectureId,
        ...serverUploadParams,
        driveUploadMs,
        onProgress: (pct, label) => {
          setUploadPct(pct);
          setMsg(label);
        },
      });

      if (saveWarnings.length > 0) {
        showMoveToast(saveWarnings.join(' · '));
      }

      if (/^recording-\d{4}-\d{2}-\d{2}/i.test(serverUploadParams.mediaFile?.name || '')) {
        clearVoiceDraft().catch(() => {});
      }

      onOpenLecture(startedId);
    } catch (err) {
      setIsErr(true);
      setMsg(err instanceof Error ? err.message : 'حصلت مشكلة في الرفع، جرب تاني.');
      setSubmitting(false);
      setUploadPct(null);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setTitleError('');

    if ((!mediaFile && !slidesFile) || submitting || inspectingMedia || inspectingPdf) {
      if (!mediaFile && !slidesFile) {
        setIsErr(true);
        setMsg('ارفع ملف تسجيل (صوت أو فيديو) أو ملف PDF / PowerPoint على الأقل عشان يبدأ الاستخراج.');
      }
      return;
    }
    if (hasBlockingIssue) {
      setIsErr(true);
      setMsg(mediaCheck?.error || pdfCheck?.error || 'راجع ملاحظات الملفات قبل الرفع.');
      return;
    }

    // Request Drive connection directly inside the upload button click gesture if token is empty.
    if (user?.uid && !getDriveAccessToken(user.uid)) {
      try {
        const freshToken = await connectGoogleDrive(user.email);
        setDriveConnected(hasDriveAccessToken(user.uid));
        await performLectureUpload({ tokenOverride: freshToken });
      } catch (err) {
        setDriveConnectWarnMsg(formatDriveAuthError(err));
        setDriveSkipConfirmOpen(true);
      }
      return;
    }

    await performLectureUpload({ tokenOverride: user?.uid ? getDriveAccessToken(user.uid) : null });
  }

  async function handleReconnectAndResume() {
    if (!user?.uid || !driveReconnectState || driveReconnectBusy) return;
    setDriveReconnectBusy(true);
    try {
      const freshToken = await connectGoogleDrive(user.email);
      setDriveConnected(hasDriveAccessToken(user.uid));
      const pending = driveReconnectState;

      if (pending.mode === 'sync_all') {
        setDriveReconnectState(null);
        setDriveReconnectBusy(false);
        await handleConnectAndSyncCloud(freshToken);
        return;
      }

      if (pending.mode === 'reupload') {
        if (!pending.reuploadLecture || !pending.reuploadKind || !pending.reuploadFile) {
          setDriveReconnectState(null);
          return;
        }
        try {
          await finalizeReuploadSave({
            lec: pending.reuploadLecture,
            kind: pending.reuploadKind,
            file: pending.reuploadFile,
            token: freshToken,
          });
          setDriveReconnectState(null);
        } catch (err) {
          if (err instanceof DriveAuthError) {
            setDriveConnected(false);
            setDriveReconnectState({
              ...pending,
              message: 'انتهى تصريح Google Drive مرة تانية — أعد الربط لإكمال الحفظ.',
            });
            return;
          }
          setDriveReconnectState(null);
          setActionError(err instanceof Error ? err.message : 'فشل رفع الملف لـ Google Drive.');
        }
        return;
      }

      if (!pending.lectureId || !pending.lectureStub) {
        setDriveReconnectState(null);
        return;
      }

      const warnings = [...(pending.saveWarnings || [])];
      let remainingAudio = pending.audioFile || null;
      let remainingSlides = pending.slidesFile || null;

      if (remainingAudio) {
        setMsg('جاري إكمال حفظ الصوت في Google Drive…');
        try {
          const up = await uploadAndVerifyAudioToDrive({
            uid: user.uid,
            lectureId: pending.lectureId,
            title: pending.title || 'محاضرة بدون عنوان',
            blob: remainingAudio,
            originalName: remainingAudio.name,
            token: freshToken,
            lectureStub: pending.lectureStub,
            onProgress: (pct) => setUploadPct(pct),
          });
          verifiedDriveAttemptedRef.current.add(up.fileId);
          setVerifiedDriveMap((prev) => ({ ...prev, [up.fileId]: true }));
          remainingAudio = null;
        } catch (err) {
          if (err instanceof DriveAuthError) {
            setDriveConnected(false);
            setDriveReconnectState({
              ...pending,
              audioFile: remainingAudio,
              slidesFile: remainingSlides,
              message: 'انتهى التصريح مرة تانية أثناء رفع الصوت — أعد الربط لإكمال الحفظ.',
            });
            return;
          }
          if (pending.startProcessingAfter) {
            setDriveReconnectState(null);
            setIsErr(true);
            setMsg(
              `فشل حفظ التسجيل في Google Drive: ${
                err instanceof Error ? err.message : 'خطأ غير معروف'
              }. لم تبدأ المعالجة.`
            );
            return;
          }
          warnings.push(`فشل رفع الصوت: ${err instanceof Error ? err.message : 'خطأ غير معروف'}`);
          remainingAudio = null;
        }
      }

      if (remainingSlides) {
        setMsg('جاري إكمال حفظ السلايدات في Google Drive…');
        try {
          const up = await uploadAndVerifySlidesToDrive({
            uid: user.uid,
            lectureId: pending.lectureId,
            title: pending.title || 'slides',
            blob: remainingSlides,
            originalName: remainingSlides.name,
            token: freshToken,
            lectureStub: pending.lectureStub,
            onProgress: (pct) => setUploadPct(pct),
          });
          verifiedDriveAttemptedRef.current.add(up.fileId);
          setVerifiedDriveMap((prev) => ({ ...prev, [up.fileId]: true }));
          remainingSlides = null;
        } catch (err) {
          if (err instanceof DriveAuthError) {
            setDriveConnected(false);
            setDriveReconnectState({
              ...pending,
              audioFile: null,
              slidesFile: remainingSlides,
              message: 'انتهى التصريح مرة تانية أثناء رفع السلايدات — أعد الربط لإكمال الحفظ.',
            });
            return;
          }
          if (pending.startProcessingAfter) {
            setDriveReconnectState(null);
            setIsErr(true);
            setMsg(
              `فشل حفظ السلايدات في Google Drive: ${
                err instanceof Error ? err.message : 'خطأ غير معروف'
              }. لم تبدأ المعالجة.`
            );
            return;
          }
          warnings.push(`فشل رفع السلايدات: ${err instanceof Error ? err.message : 'خطأ غير معروف'}`);
          remainingSlides = null;
        }
      }

      setDriveReconnectState(null);

      // If Drive save happened BEFORE server processing, start server upload/processing now.
      if (pending.startProcessingAfter && pending.serverUploadParams) {
        setSubmitting(true);
        setIsErr(false);
        try {
          const p = pending.serverUploadParams;
          if (p.mediaFile && !p.mediaFile.type.startsWith('video/') && p.mediaFile.size <= 250 * 1024 * 1024) {
            const savedAudio = await saveLocalAudio(pending.lectureId, p.mediaFile, p.mediaFile.name);
            if (!savedAudio) warnings.push('الصوت ما اتحفظش على الجهاز (المساحة أو المتصفح)');
          }
          if (p.slidesFile && detectSlidesSourceType(p.slidesFile) === 'pdf' && p.slidesFile.size <= 250 * 1024 * 1024) {
            const savedSlides = await saveLocalSlides(pending.lectureId, p.slidesFile, p.slidesFile.name);
            if (!savedSlides) warnings.push('السلايدات ما اتحفظتش على الجهاز (المساحة أو المتصفح)');
          }
          setMsg('تم حفظ الملفات في Drive — جاري رفعها للسيرفر وبدء المعالجة…');
          const startedId = await uploadLectureChunked({
            lectureId: pending.lectureId,
            ...p,
            onProgress: (pct, label) => {
              setUploadPct(pct);
              setMsg(label);
            },
          });
          if (warnings.length > 0) {
            showMoveToast(warnings.join(' · '));
          } else {
            showMoveToast('تم حفظ ملفات المحاضرة وتأكيدها في Google Drive وبدأت المعالجة');
          }
          onOpenLecture(startedId);
          return;
        } catch (err) {
          setIsErr(true);
          setMsg(err instanceof Error ? err.message : 'تم الحفظ في Drive لكن فشل بدء المعالجة على السيرفر.');
          setSubmitting(false);
          setUploadPct(null);
          return;
        }
      }

      if (warnings.length > 0) {
        showMoveToast(warnings.join(' · '));
      } else {
        showMoveToast('تم حفظ ملفات المحاضرة وتأكيدها في Google Drive');
      }
      onOpenLecture(pending.lectureId);
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      const msgText =
        code === 'auth/popup-blocked'
          ? 'المتصفح منع نافذة ربط Google Drive — اسمح بالنوافذ المنبثقة وجرب تاني.'
          : code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request'
          ? 'تم إغلاق نافذة الربط قبل إكمال الحفظ — اضغط إعادة الربط للمتابعة.'
          : err instanceof Error && err.message
          ? err.message
          : 'تعذّر إعادة ربط Google Drive.';
      setDriveReconnectState((cur) => (cur ? { ...cur, message: msgText } : cur));
    } finally {
      setDriveReconnectBusy(false);
      setUploadPct(null);
    }
  }

  async function handleConnectAndSyncCloud(tokenOverride?: string) {
    if (!user?.uid || syncingAllCloud) return;
    setSyncingAllCloud(true);
    setSyncProgressText('');
    setActionError('');
    try {
      let token = tokenOverride || getDriveAccessToken(user.uid);
      if (!token) {
        token = await connectGoogleDrive(user.email);
        setDriveConnected(hasDriveAccessToken(user.uid));
      }

      const pendingTasks: Array<{ lec: LectureMeta; kind: 'audio' | 'slides' }> = [];
      for (const lec of lectures) {
        if (lec.hasAudio !== false && (!lec.driveAudioFileId || verifiedDriveMap[lec.driveAudioFileId] !== true)) {
          pendingTasks.push({ lec, kind: 'audio' });
        }
        if (
          lec.hasSlides !== false &&
          !(lec.status === 'processing' && lec.slidesSourceType === 'video') &&
          (!lec.driveSlidesFileId || verifiedDriveMap[lec.driveSlidesFileId] !== true)
        ) {
          pendingTasks.push({ lec, kind: 'slides' });
        }
      }

      let uploadedCount = 0;
      let verifiedExistingCount = 0;
      let failedCount = 0;
      let unavailableCount = 0;
      const totalTasks = pendingTasks.length;
      const failureDetails: string[] = [];

      for (let i = 0; i < pendingTasks.length; i += 1) {
        const { lec, kind } = pendingTasks[i];
        setSyncProgressText(`جاري مزامنة ${i + 1} من ${totalTasks}…`);

        const lectureStub: DriveLectureStub = {
          id: lec.id,
          title: lec.title || 'محاضرة بدون عنوان',
          course: lec.course || DEFAULT_COURSE,
          status: lec.status,
          slidesSourceType: lec.slidesSourceType,
          sectionMode: lec.sectionMode,
          slideCount: lec.slideCount ?? 0,
          hasAudio: lec.hasAudio !== false,
          hasSlides: lec.hasSlides !== false,
        };

        // First verify existing Drive ID if present and not yet confirmed false.
        const existingId = kind === 'audio' ? lec.driveAudioFileId : lec.driveSlidesFileId;
        if (existingId && verifiedDriveMap[existingId] !== false) {
          try {
            const exists = await verifyDriveFileExists(existingId, user.uid, token, {
              bypassCache: true,
            });
            verifiedDriveAttemptedRef.current.add(existingId);
            setVerifiedDriveMap((prev) => ({ ...prev, [existingId]: exists }));
            if (exists) {
              verifiedExistingCount += 1;
              continue;
            }
          } catch (err) {
            if (err instanceof DriveAuthError) {
              setDriveConnected(false);
              setDriveReconnectState({
                mode: 'sync_all',
                message: `انتهى تصريح Google Drive أثناء المزامنة (اتحفظ ${uploadedCount} ملف). أعد الربط لمتابعة باقي الملفات.`,
              });
              return;
            }
          }
        }

        if (kind === 'audio') {
          let blob: Blob | null = null;
          let origName = `${lec.title || 'audio'}.mp3`;
          const local = await getLocalAudio(lec.id);
          if (local?.blob && local.blob.size > 0) {
            blob = local.blob;
            origName = local.name || origName;
          } else if (serverLectureIdsRef.current.has(lec.id)) {
            const authHdr = await getIdTokenHeader();
            const res = await fetch(`/files/${encodeURIComponent(lec.id)}/audio.mp3`, { headers: authHdr });
            if (res.ok) {
              const fetched = await res.blob();
              if (fetched.size > 0) {
                blob = fetched;
                saveLocalAudio(lec.id, fetched, origName, { compact: true }).catch(() => {});
              }
            }
          }
          if (!blob) {
            unavailableCount += 1;
            continue;
          }
          try {
            const up = await uploadAndVerifyAudioToDrive({
              uid: user.uid,
              lectureId: lec.id,
              title: lec.title || 'lecture',
              blob,
              originalName: origName,
              token,
              lectureStub,
            });
            verifiedDriveAttemptedRef.current.add(up.fileId);
            setVerifiedDriveMap((prev) => ({ ...prev, [up.fileId]: true }));
            setLectures((prev) =>
              prev.map((item) =>
                item.id === lec.id
                  ? { ...item, driveAudioFileId: up.fileId, driveAudioName: up.fileName }
                  : item
              )
            );
            uploadedCount += 1;
          } catch (err) {
            if (err instanceof DriveAuthError) {
              setDriveConnected(false);
              setDriveReconnectState({
                mode: 'sync_all',
                message: `انتهى تصريح Google Drive أثناء رفع صوت «${lec.title || 'محاضرة'}» (اتحفظ ${uploadedCount} ملف). أعد الربط لإكمال باقي الملفات.`,
              });
              return;
            }
            failedCount += 1;
            failureDetails.push(`صوت «${lec.title || 'محاضرة'}»`);
          }
        } else {
          let blob: Blob | null = null;
          let origName = `${lec.title || 'slides'}.pdf`;
          const local = await getLocalSlides(lec.id);
          if (local?.blob && local.blob.size > 0) {
            blob = local.blob;
            origName = local.name || origName;
          } else if (serverLectureIdsRef.current.has(lec.id)) {
            const authHdr = await getIdTokenHeader();
            const isRenderedSlides =
              lec.slidesSourceType === 'pptx' ||
              lec.slidesSourceType === 'ppt' ||
              lec.slidesSourceType === 'video';
            if (!isRenderedSlides) {
              const res = await fetch(`/files/${encodeURIComponent(lec.id)}/slides.pdf`, { headers: authHdr });
              if (res.ok) {
                const fetched = await res.blob();
                if (fetched.size > 0) {
                  blob = fetched;
                  saveLocalSlides(lec.id, fetched, origName).catch(() => {});
                }
              }
            } else {
              const detailRes = await fetch(`/api/lectures/${encodeURIComponent(lec.id)}`, { headers: authHdr });
              if (detailRes.ok) {
                const detail = (await detailRes.json()) as LectureDetail;
                const mediaToken = detail.mediaToken ? `?token=${encodeURIComponent(detail.mediaToken)}` : '';
                const urls = (detail.result?.slideAssets || [])
                  .map((a) =>
                    a.renderedImage
                      ? `/files/${encodeURIComponent(lec.id)}/media/${encodeURIComponent(a.renderedImage)}${mediaToken}`
                      : ''
                  )
                  .filter(Boolean);
                if (urls.length > 0) {
                  blob = await packSlideImagesToPdf(urls);
                  saveLocalSlides(lec.id, blob, origName).catch(() => {});
                }
              }
              if (!blob) {
                const res = await fetch(`/files/${encodeURIComponent(lec.id)}/slides.pdf`, { headers: authHdr });
                if (res.ok) {
                  const fetched = await res.blob();
                  if (fetched.size > 0) {
                    blob = fetched;
                    saveLocalSlides(lec.id, fetched, origName).catch(() => {});
                  }
                }
              }
            }
          }
          if (!blob) {
            unavailableCount += 1;
            continue;
          }
          try {
            const up = await uploadAndVerifySlidesToDrive({
              uid: user.uid,
              lectureId: lec.id,
              title: lec.title || 'slides',
              blob,
              originalName: origName,
              token,
              lectureStub,
            });
            verifiedDriveAttemptedRef.current.add(up.fileId);
            setVerifiedDriveMap((prev) => ({ ...prev, [up.fileId]: true }));
            setLectures((prev) =>
              prev.map((item) =>
                item.id === lec.id
                  ? { ...item, driveSlidesFileId: up.fileId, driveSlidesName: up.fileName }
                  : item
              )
            );
            uploadedCount += 1;
          } catch (err) {
            if (err instanceof DriveAuthError) {
              setDriveConnected(false);
              setDriveReconnectState({
                mode: 'sync_all',
                message: `انتهى تصريح Google Drive أثناء رفع سلايدات «${lec.title || 'محاضرة'}» (اتحفظ ${uploadedCount} ملف). أعد الربط لإكمال باقي الملفات.`,
              });
              return;
            }
            failedCount += 1;
            failureDetails.push(`سلايدات «${lec.title || 'محاضرة'}»`);
          }
        }
      }

      if (uploadedCount > 0 || verifiedExistingCount > 0) {
        const parts: string[] = [];
        if (uploadedCount > 0) parts.push(`تم رفع وتأكيد ${uploadedCount} ملف`);
        if (verifiedExistingCount > 0) parts.push(`تم التحقق من ${verifiedExistingCount} ملف محفوظ`);
        showMoveToast(parts.join(' · '));
      }
      if (failedCount > 0 || unavailableCount > 0) {
        const errParts: string[] = [];
        if (failedCount > 0) {
          errParts.push(
            `فشل رفع ${failedCount} ملف (${failureDetails.slice(0, 3).join('، ')}${failureDetails.length > 3 ? '…' : ''})`
          );
        }
        if (unavailableCount > 0) {
          errParts.push(`${unavailableCount} ملف غير متاح على الجهاز أو السيرفر لإعادة رفعه`);
        }
        setActionError(errParts.join(' · '));
      } else if (uploadedCount === 0 && verifiedExistingCount === 0) {
        showMoveToast('كل الملفات محفوظة ومؤكدة في Google Drive');
      }
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      if (code === 'auth/popup-blocked') {
        setActionError('المتصفح منع نافذة ربط Google Drive — اسمح بالنوافذ المنبثقة وجرب تاني.');
      } else if (code !== 'auth/popup-closed-by-user' && code !== 'auth/cancelled-popup-request') {
        setActionError(err instanceof Error ? err.message : 'تعذّر ربط Google Drive.');
      }
    } finally {
      setSyncingAllCloud(false);
      setSyncProgressText('');
    }
  }

  async function handleDelete(
    id: string,
    opts?: { driveFileIds?: string[]; deleteFromDrive?: boolean }
  ) {
    setDeletingId(id);
    setActionError('');
    try {
      const targetLecture = lectures.find((l) => l.id === id);
      const uniqueDriveIds = Array.from(
        new Set(
          (
            opts?.driveFileIds ?? [
              targetLecture?.driveAudioFileId,
              targetLecture?.driveSlidesFileId,
            ]
          ).filter((fid): fid is string => Boolean(fid && fid.trim()))
        )
      );
      const shouldDeleteFromDrive = opts?.deleteFromDrive !== false && uniqueDriveIds.length > 0 && Boolean(user?.uid);
      let deletedDriveCount = 0;

      if (shouldDeleteFromDrive && user?.uid) {
        let token = getDriveAccessToken(user.uid);
        if (!token) {
          token = await connectGoogleDrive(user.email);
          setDriveConnected(true);
        }
        let retriedAuth = false;
        for (const fid of uniqueDriveIds) {
          try {
            await deleteFileFromDrive(fid, user.uid, token);
            deletedDriveCount += 1;
          } catch (driveErr) {
            if (driveErr instanceof DriveAuthError && !retriedAuth) {
              retriedAuth = true;
              setDriveConnected(false);
              token = await connectGoogleDrive(user.email);
              setDriveConnected(true);
              await deleteFileFromDrive(fid, user.uid, token);
              deletedDriveCount += 1;
            } else {
              throw driveErr;
            }
          }
        }
      }

      const tokenHdr = await getIdTokenHeader();
      const [res] = await Promise.all([
        fetch(`/api/lectures/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          headers: tokenHdr,
        }),
        user?.uid ? deleteCloudLecture(user.uid, id).catch(() => {}) : Promise.resolve(),
        deleteLocalAudio(id),
        deleteLocalSlides(id),
      ]);
      if (!res.ok && res.status !== 404) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setActionError(body.error || 'ما قدرتش أمسح المحاضرة.');
      } else {
        if (uniqueDriveIds.length > 0) {
          setVerifiedDriveMap((prev) => {
            const next = { ...prev };
            for (const fid of uniqueDriveIds) delete next[fid];
            return next;
          });
        }
        setConfirmDeleteId(null);
        setDriveDeleteTarget(null);
        setAlsoDeleteDriveCopy(true);
        await loadLecturesAndCourses();
        if (deletedDriveCount > 0) {
          showMoveToast(
            deletedDriveCount === 1
              ? 'تم حذف المحاضرة وملفها من Google Drive.'
              : `تم حذف المحاضرة و${deletedDriveCount} ملفات من Google Drive.`
          );
        }
      }
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        setActionError('تم إلغاء ربط Google Drive — المحاضرة وملفاتها لسه موجودة.');
      } else if (err instanceof DriveAuthError) {
        setDriveConnected(false);
        setActionError('انتهى تصريح Google Drive — أعد الربط عشان تتحذف الملفات من Drive كمان.');
      } else {
        setActionError(
          err instanceof Error && err.message
            ? err.message
            : 'حصلت مشكلة في الاتصال أثناء المسح.'
        );
      }
    } finally {
      setDeletingId(null);
    }
  }

  const isPdfLike = (f: File) => isSupportedSlidesFile(f);

  const isMediaLike = (f: File) => {
    const lower = f.name.toLowerCase();
    return (
      f.type.startsWith('audio/') ||
      f.type.startsWith('video/') ||
      /\.(mp3|wav|m4a|aac|ogg|opus|flac|webm|mp4|mov|mkv|avi|wma|3gp)$/.test(lower)
    );
  };

  const hasFiles = (e: React.DragEvent) =>
    Array.from(e.dataTransfer?.types || []).includes('Files');

  const routeDroppedFiles = (fileList: FileList | null, target: 'form' | 'media' | 'slides') => {
    const files = Array.from(fileList || []);
    if (!files.length) return;

    if (target === 'media') {
      const f = files.find(isMediaLike) || files[0];
      if (!isMediaLike(f)) {
        if (isPdfLike(f)) {
          handleSlidesChange(f);
          return;
        }
        setIsErr(true);
        setMsg('الملف ده مش صوت أو فيديو — اسحب ملف التسجيل هنا أو ملف PDF / PowerPoint في خانة الشرح.');
        return;
      }
      handleMediaChange(f);
      return;
    }

    if (target === 'slides') {
      const f = files.find(isPdfLike) || files[0];
      if (!isPdfLike(f)) {
        if (isMediaLike(f)) {
          handleMediaChange(f);
          return;
        }
        setIsErr(true);
        setMsg('صيغة الملف غير مدعومة — ارفع ملف PDF أو PowerPoint (PPTX, PPSX, POTX, PPTM, PPSM, POTM, PPT).');
        return;
      }
      handleSlidesChange(f);
      return;
    }

    // Smart whole-form routing: supports dropping both audio/video + PDF/PowerPoint together.
    let matchedAny = false;
    const droppedPdf = files.find(isPdfLike);
    const droppedMedia = files.find(isMediaLike);
    if (droppedMedia) {
      handleMediaChange(droppedMedia);
      matchedAny = true;
    }
    if (droppedPdf) {
      handleSlidesChange(droppedPdf);
      matchedAny = true;
    }
    if (!matchedAny) {
      setIsErr(true);
      setMsg('اسحب ملف تسجيل (صوت أو فيديو) و/أو ملف شرح PDF أو PowerPoint.');
    }
  };

  const handleFormDragEnter = (e: React.DragEvent<HTMLFormElement>) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    formDragDepth.current += 1;
    setDraggingForm(true);
  };

  const handleFormDragOver = (e: React.DragEvent<HTMLFormElement>) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleFormDragLeave = (e: React.DragEvent<HTMLFormElement>) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    formDragDepth.current = Math.max(0, formDragDepth.current - 1);
    if (formDragDepth.current === 0) setDraggingForm(false);
  };

  const handleFormDrop = (e: React.DragEvent<HTMLFormElement>) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    formDragDepth.current = 0;
    mediaDragDepth.current = 0;
    slidesDragDepth.current = 0;
    setDraggingForm(false);
    setDraggingMedia(false);
    setDraggingSlides(false);
    routeDroppedFiles(e.dataTransfer.files, 'form');
  };

  const handleZoneDragEnter = (
    e: React.DragEvent<HTMLElement>,
    zone: 'media' | 'slides'
  ) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (zone === 'media') {
      mediaDragDepth.current += 1;
      setDraggingMedia(true);
    } else {
      slidesDragDepth.current += 1;
      setDraggingSlides(true);
    }
  };

  const handleZoneDragOver = (e: React.DragEvent<HTMLElement>) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleZoneDragLeave = (
    e: React.DragEvent<HTMLElement>,
    zone: 'media' | 'slides'
  ) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (zone === 'media') {
      mediaDragDepth.current = Math.max(0, mediaDragDepth.current - 1);
      if (mediaDragDepth.current === 0) setDraggingMedia(false);
    } else {
      slidesDragDepth.current = Math.max(0, slidesDragDepth.current - 1);
      if (slidesDragDepth.current === 0) setDraggingSlides(false);
    }
  };

  const handleZoneDrop = (
    e: React.DragEvent<HTMLElement>,
    zone: 'media' | 'slides'
  ) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    formDragDepth.current = 0;
    mediaDragDepth.current = 0;
    slidesDragDepth.current = 0;
    setDraggingForm(false);
    setDraggingMedia(false);
    setDraggingSlides(false);
    routeDroppedFiles(e.dataTransfer.files, zone);
  };

  const isGlobalSearchActive = searchQuery.trim().length >= 2;
  const showComposerBody =
    mobileComposerOpen || lectures.length === 0 || draggingForm || Boolean(mediaFile || slidesFile);

  return (
    <div className="mx-auto max-w-7xl px-4 py-5 pb-20 sm:px-6 lg:px-8">
      {/* Clean single-row top header */}
      <header className="mb-6 flex items-center justify-between gap-4 border-b border-slate-200/80 pb-4 dark:border-slate-800/80">
        <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
          {isCoursePage && (
            <button
              type="button"
              onClick={onBackToHome}
              className="inline-flex min-h-[38px] shrink-0 cursor-pointer items-center gap-1.5 rounded-xl border border-slate-200/90 bg-white px-3 text-xs font-bold text-slate-700 transition hover:border-indigo-300 hover:bg-indigo-50/50 hover:text-indigo-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:border-indigo-700 dark:hover:bg-indigo-950/40 dark:hover:text-indigo-300"
            >
              <ArrowRight className="h-4 w-4" />
              <span>الرئيسية</span>
            </button>
          )}
          <button
            type="button"
            onClick={isCoursePage ? onBackToHome : undefined}
            className={`flex min-w-0 items-center gap-3 text-right ${
              isCoursePage ? 'cursor-pointer hover:opacity-85' : 'cursor-default'
            }`}
          >
            <img
              src="/icon-192.png"
              alt="ملخص المحاضرات"
              className="h-10 w-10 shrink-0 rounded-xl shadow-xs"
            />
            <h1 className="truncate text-lg font-bold tracking-tight text-slate-900 sm:text-xl dark:text-slate-50">
              ملخص المحاضرات
            </h1>
          </button>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {user && (
            <div className="flex items-center gap-2 rounded-xl border border-slate-200/90 bg-white px-2 py-1 dark:border-slate-800 dark:bg-slate-900">
              {user.photoURL ? (
                <img
                  src={user.photoURL}
                  alt={user.displayName || 'الحساب'}
                  referrerPolicy="no-referrer"
                  className="h-7 w-7 rounded-full object-cover"
                />
              ) : (
                <span className="flex h-7 w-7 items-center justify-center rounded-full bg-indigo-50 text-xs font-bold text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300">
                  {(user.displayName || user.email || 'U').slice(0, 1).toUpperCase()}
                </span>
              )}
              <span className="hidden max-w-[130px] truncate text-xs font-semibold text-slate-700 sm:inline dark:text-slate-200">
                {user.displayName || user.email?.split('@')[0]}
              </span>
              <button
                type="button"
                onClick={onSignOut}
                title="تسجيل الخروج"
                aria-label="تسجيل الخروج"
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-slate-500 transition hover:bg-rose-50 hover:text-rose-600 dark:text-slate-400 dark:hover:bg-rose-950/40 dark:hover:text-rose-400"
              >
                <LogOut className="h-4 w-4" />
              </button>
            </div>
          )}
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
        </div>
      </header>

      {/* Distinct Hero Banner: Standalone Course Page vs Home Library */}
      {isCoursePage && activeCourse ? (
        <div className="mb-6 rounded-2xl border border-slate-200/90 bg-white p-5 sm:p-6 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-col gap-5 md:flex-row md:items-center md:justify-between">
            <div className="flex min-w-0 items-start gap-3.5">
              <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 dark:bg-indigo-950/70 dark:text-indigo-400">
                <BookOpen className="h-6 w-6" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-[11px] font-semibold text-indigo-600 dark:text-indigo-400">
                  صفحة المادة
                </p>
                {renamingCourseTarget === activeCourse ? (
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <input
                      type="text"
                      autoFocus
                      dir="auto"
                      value={renamingCourseDraft}
                      onChange={(e) => setRenamingCourseDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleRenameCourse(activeCourse, renamingCourseDraft);
                        } else if (e.key === 'Escape') {
                          setRenamingCourseTarget(null);
                          setRenamingCourseDraft('');
                        }
                      }}
                      maxLength={80}
                      aria-label="الاسم الجديد للمادة"
                      className="min-h-[38px] w-full max-w-xs rounded-xl border border-indigo-400 bg-slate-50 px-3 py-1 text-base font-bold text-slate-900 focus:bg-white focus:outline-none dark:border-indigo-600 dark:bg-slate-800 dark:text-slate-100"
                    />
                    <button
                      type="button"
                      onClick={() => handleRenameCourse(activeCourse, renamingCourseDraft)}
                      className="inline-flex min-h-[38px] cursor-pointer items-center gap-1 rounded-xl bg-indigo-600 px-3.5 text-xs font-bold text-white hover:bg-indigo-700"
                    >
                      <Check className="h-4 w-4" />
                      حفظ
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRenamingCourseTarget(null);
                        setRenamingCourseDraft('');
                      }}
                      className="inline-flex min-h-[38px] cursor-pointer items-center gap-1 rounded-xl bg-slate-100 px-3 text-xs font-semibold text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300"
                    >
                      إلغاء
                    </button>
                  </div>
                ) : (
                  <div className="mt-0.5 flex flex-wrap items-center gap-2">
                    <h2 className="truncate text-2xl font-bold tracking-tight text-slate-900 sm:text-[28px] dark:text-slate-50">
                      {activeCourse}
                    </h2>
                    {activeCourse !== DEFAULT_COURSE && (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            setRenamingCourseTarget(activeCourse);
                            setRenamingCourseDraft(activeCourse);
                          }}
                          aria-label="تعديل اسم المادة"
                          title="تعديل اسم المادة"
                          className="cursor-pointer rounded-lg p-1.5 text-slate-400 transition hover:bg-indigo-50 hover:text-indigo-600 dark:hover:bg-indigo-950/40 dark:hover:text-indigo-400"
                        >
                          <Pencil className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteCourse(activeCourse)}
                          aria-label="حذف المادة"
                          title="حذف المادة (المحاضرات هتتنقل لعام)"
                          className="cursor-pointer rounded-lg p-1.5 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/40 dark:hover:text-rose-400"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    )}
                  </div>
                )}
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  كل محاضرات المادة دي وإحصائياتها في مكان واحد — وأي رفع جديد من اللوحة الجانبية هيتحفظ فيها تلقائي.
                </p>
              </div>
            </div>

            {!loadingList && (
              <dl className="flex shrink-0 flex-wrap items-center gap-x-6 gap-y-2 border-t border-slate-200/70 pt-3.5 md:border-t-0 md:pt-0 dark:border-slate-800/80">
                <div>
                  <dt className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    المحاضرات
                  </dt>
                  <dd className="font-num text-2xl font-bold text-slate-900 dark:text-slate-50">
                    {selectedCourseStats.totalLectures}
                  </dd>
                </div>
                <div className="h-8 w-px bg-slate-200/80 dark:bg-slate-800" aria-hidden="true" />
                <div>
                  <dt className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    السلايدات
                  </dt>
                  <dd className="font-num text-2xl font-bold text-slate-900 dark:text-slate-50">
                    {selectedCourseStats.totalSlides}
                  </dd>
                </div>
                <div className="h-8 w-px bg-slate-200/80 dark:bg-slate-800" aria-hidden="true" />
                <div>
                  <button
                    type="button"
                    onClick={() => onOpenImportant(activeCourse)}
                    className="group -m-1.5 cursor-pointer rounded-xl p-1.5 text-right transition hover:bg-amber-50/80 dark:hover:bg-amber-950/30"
                    title="افتح كل النقاط المهمة في المادة دي"
                  >
                    <dt className="text-[11px] font-medium text-slate-500 transition group-hover:text-amber-700 dark:text-slate-400 dark:group-hover:text-amber-300">
                      نقاط مهمة ↗
                    </dt>
                    <dd
                      className={`font-num text-2xl font-bold ${
                        selectedCourseStats.totalImportant > 0
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-slate-900 dark:text-slate-50'
                      }`}
                    >
                      {selectedCourseStats.totalImportant}
                    </dd>
                  </button>
                </div>
                <div className="h-8 w-px bg-slate-200/80 dark:bg-slate-800" aria-hidden="true" />
                <div>
                  <button
                    type="button"
                    onClick={() => onOpenPriorities(activeCourse)}
                    className="group -m-1.5 cursor-pointer rounded-xl p-1.5 text-right transition hover:bg-indigo-50/80 dark:hover:bg-indigo-950/30"
                    title="افتح لوحة ترتيب أولويات مذاكرة المادة دي"
                  >
                    <dt className="text-[11px] font-medium text-slate-500 transition group-hover:text-indigo-700 dark:text-slate-400 dark:group-hover:text-indigo-300">
                      الأولويات ↗
                    </dt>
                    <dd className="text-sm font-bold text-indigo-600 dark:text-indigo-400">
                      رتّب المذاكرة
                    </dd>
                  </button>
                </div>
                <div className="hidden h-8 w-px bg-slate-200/80 sm:block dark:bg-slate-800" aria-hidden="true" />
                <div>
                  <button
                    type="button"
                    onClick={() => setShowAskCourse((v) => !v)}
                    aria-expanded={showAskCourse}
                    className={`inline-flex min-h-[42px] cursor-pointer items-center gap-2 rounded-xl px-4 text-xs font-extrabold transition ${
                      showAskCourse
                        ? 'bg-indigo-700 text-white shadow-sm ring-2 ring-indigo-500/30'
                        : 'bg-indigo-600 text-white hover:bg-indigo-700'
                    }`}
                    title="اسأل أي سؤال يجاوب عليه من كل محاضرات المادة"
                  >
                    <MessageSquareText className="h-4 w-4 shrink-0" />
                    <span>اسأل المادة</span>
                  </button>
                </div>
              </dl>
            )}
          </div>
        </div>
      ) : (
        <div className="mb-6 flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
          <div className="min-w-0">
            <h2 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-[28px] dark:text-slate-50">
              مكتبتك الدراسية
            </h2>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
              اختار مادة لفتح صفحتها الخاصة، أو ارفع محاضرة جديدة من اللوحة الجانبية.
            </p>
          </div>

          {!loadingList && homeStats.totalLectures > 0 && (
            <dl className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-slate-200/70 pt-3 md:border-t-0 md:pt-0 dark:border-slate-800/80">
              <div>
                <dt className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  المحاضرات
                </dt>
                <dd className="font-num text-xl font-bold text-slate-900 dark:text-slate-50">
                  {homeStats.totalLectures}
                </dd>
              </div>
              <div className="h-7 w-px bg-slate-200/80 dark:bg-slate-800" aria-hidden="true" />
              <div>
                <dt className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  المواد
                </dt>
                <dd className="font-num text-xl font-bold text-slate-900 dark:text-slate-50">
                  {homeStats.totalCourses}
                </dd>
              </div>
              {homeStats.totalSlides > 0 && (
                <>
                  <div className="h-7 w-px bg-slate-200/80 dark:bg-slate-800" aria-hidden="true" />
                  <div>
                    <dt className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      السلايدات
                    </dt>
                    <dd className="font-num text-xl font-bold text-slate-900 dark:text-slate-50">
                      {homeStats.totalSlides}
                    </dd>
                  </div>
                </>
              )}
              {homeStats.totalImportant > 0 && (
                <>
                  <div className="h-7 w-px bg-slate-200/80 dark:bg-slate-800" aria-hidden="true" />
                  <div>
                    <button
                      type="button"
                      onClick={() => onOpenImportant(null)}
                      className="group -m-1.5 cursor-pointer rounded-xl p-1.5 text-right transition hover:bg-amber-50/80 dark:hover:bg-amber-950/30"
                      title="افتح صفحة كل النقاط المهمة ومعلومات الامتحان"
                    >
                      <dt className="text-[11px] font-medium text-slate-500 transition group-hover:text-amber-700 dark:text-slate-400 dark:group-hover:text-amber-300">
                        نقاط مهمة ↗
                      </dt>
                      <dd className="font-num text-xl font-bold text-amber-600 dark:text-amber-400">
                        {homeStats.totalImportant}
                      </dd>
                    </button>
                  </div>
                </>
              )}
            </dl>
          )}
        </div>
      )}

      {isCoursePage && activeCourse && showAskCourse && (
        <AskCoursePanel
          courseName={activeCourse}
          readyLectures={readyCourseLectures}
          serverLectureIds={serverLectureIdsRef.current}
          user={user}
          getAuthHeaders={authHeaders}
          onOpenCitation={(c) => {
            onOpenLecture(c.lectureId, {
              slide: c.slide,
              start: c.startSec > 0 ? c.startSec : undefined,
              autoPlay: Boolean(c.hasAudio) && c.startSec > 0,
              fromCourse: activeCourse,
            });
          }}
          onClose={() => setShowAskCourse(false)}
        />
      )}

      {config.mock && (
        <div className="mb-5 flex items-center gap-2 rounded-xl border border-indigo-200/80 bg-indigo-50/70 px-4 py-2.5 text-xs font-medium text-indigo-800 dark:border-indigo-900/60 dark:bg-indigo-950/40 dark:text-indigo-200">
          <Sparkles className="h-4 w-4 shrink-0" />
          <span>الوضع التجريبي شغال: النص والملخص تجريبيان ومش من التسجيل الحقيقي.</span>
        </div>
      )}

      {/* Main 2-column workspace: Composer sidebar + Library canvas */}
      <div className="grid gap-6 lg:grid-cols-12 lg:items-start">
        {/* Upload / Record Composer */}
        <form
          noValidate
          onSubmit={handleSubmit}
          onDragEnter={handleFormDragEnter}
          onDragOver={handleFormDragOver}
          onDragLeave={handleFormDragLeave}
          onDrop={handleFormDrop}
          className={`relative rounded-2xl border p-4 transition sm:p-5 lg:col-span-4 lg:sticky lg:top-6 dark:bg-slate-900 ${
            draggingForm && !draggingMedia && !draggingSlides
              ? 'border-indigo-500 bg-indigo-50/40 ring-2 ring-indigo-500/20 dark:border-indigo-400 dark:bg-indigo-950/20'
              : 'border-slate-200/90 bg-white dark:border-slate-800'
          }`}
        >
          {/* Mobile collapsible header */}
          <div className="flex items-center justify-between gap-2 lg:mb-4">
            <button
              type="button"
              onClick={() => setMobileComposerOpen((v) => !v)}
              className="flex flex-1 cursor-pointer items-center gap-2 text-right lg:pointer-events-none lg:flex-initial lg:cursor-default"
            >
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600 dark:bg-indigo-950/70 dark:text-indigo-400">
                <Plus className="h-4 w-4" />
              </span>
              <span className="text-[15px] font-bold text-slate-900 dark:text-slate-100">
                محاضرة جديدة
              </span>
              {lectures.length > 0 && (
                <span className="mr-auto text-slate-400 lg:hidden">
                  {showComposerBody ? (
                    <ChevronUp className="h-4 w-4" />
                  ) : (
                    <ChevronDown className="h-4 w-4" />
                  )}
                </span>
              )}
            </button>

            <div className={`${showComposerBody ? 'inline-flex' : 'hidden'} lg:inline-flex rounded-lg bg-slate-100 p-0.5 text-[11px] font-bold dark:bg-slate-800`}>
              <button
                type="button"
                onClick={() => setAudioInputMode('file')}
                className={`inline-flex min-h-[30px] cursor-pointer items-center gap-1 whitespace-nowrap rounded-md px-2.5 py-1 transition ${
                  audioInputMode === 'file'
                    ? 'bg-white text-indigo-700 shadow-xs dark:bg-slate-700 dark:text-slate-50'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                }`}
              >
                <Upload className="h-3 w-3" />
                رفع ملف
              </button>
              <button
                type="button"
                onClick={() => setAudioInputMode('record')}
                className={`inline-flex min-h-[30px] cursor-pointer items-center gap-1 whitespace-nowrap rounded-md px-2.5 py-1 transition ${
                  audioInputMode === 'record'
                    ? 'bg-white text-indigo-700 shadow-xs dark:bg-slate-700 dark:text-slate-50'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                }`}
              >
                <Mic className="h-3 w-3" />
                تسجيل
              </button>
            </div>
          </div>

          <div className={`${showComposerBody ? 'mt-4 block' : 'hidden'} space-y-3.5 lg:mt-0 lg:block`}>
            <div>
              <label
                htmlFor="title"
                className="mb-1 flex flex-wrap items-center justify-between gap-1 text-xs font-semibold text-slate-700 dark:text-slate-300"
              >
                <span>اسم المحاضرة</span>
                <span className="inline-flex items-center gap-1 text-[10px] font-bold text-indigo-600 dark:text-indigo-400">
                  <Sparkles className="h-3 w-3" />
                  اختياري — الذكاء الاصطناعي هيكتبه تلقائي
                </span>
              </label>
              <input
                ref={titleInputRef}
                id="title"
                type="text"
                aria-invalid={Boolean(titleError)}
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  if (titleError) setTitleError('');
                }}
                placeholder="سيبه فاضي وهيتسمّى تلقائي من محتوى المحاضرة…"
                maxLength={120}
                className={`min-h-[40px] w-full rounded-xl border bg-slate-50/70 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 transition focus:bg-white focus:outline-none focus:ring-2 dark:bg-slate-800/70 dark:text-slate-100 dark:focus:bg-slate-800 ${
                  titleError
                    ? 'border-rose-400 focus:border-rose-500 focus:ring-rose-500/20 dark:border-rose-500'
                    : 'border-slate-200 focus:border-indigo-500 focus:ring-indigo-500/20 dark:border-slate-700'
                }`}
              />
              {titleError && (
                <p className="mt-1 text-xs font-semibold text-rose-600 dark:text-rose-400">
                  {titleError}
                </p>
              )}
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between">
                <label
                  htmlFor="course"
                  className="text-xs font-semibold text-slate-700 dark:text-slate-300"
                >
                  المادة
                </label>
                <button
                  type="button"
                  onClick={() => setAddingUploadCourse((v) => !v)}
                  className="cursor-pointer text-[11px] font-bold text-indigo-600 hover:underline dark:text-indigo-400"
                >
                  {addingUploadCourse ? 'اختيار من الموجود' : '+ مادة جديدة'}
                </button>
              </div>
              {addingUploadCourse ? (
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={newUploadCourse}
                    onChange={(e) => setNewUploadCourse(e.target.value)}
                    placeholder="مثلًا: Database Systems"
                    maxLength={80}
                    className="min-h-[40px] min-w-0 flex-1 rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-100 dark:focus:bg-slate-800"
                  />
                  <button
                    type="button"
                    onClick={() => handleCreateCourse(newUploadCourse, true)}
                    className="min-h-[40px] cursor-pointer rounded-xl bg-indigo-50 px-3.5 text-xs font-bold text-indigo-700 transition hover:bg-indigo-100 dark:bg-indigo-950/70 dark:text-indigo-300"
                  >
                    حفظ
                  </button>
                </div>
              ) : (
                <select
                  id="course"
                  value={course}
                  onChange={(e) => setCourse(e.target.value)}
                  className="min-h-[40px] w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-100 dark:focus:bg-slate-800"
                >
                  {renderCourseOptions()}
                </select>
              )}
            </div>

            {audioInputMode === 'record' && (
              <div>
                <VoiceRecorder
                  disabled={submitting}
                  onRecorded={(file) => {
                    handleMediaChange(file);
                  }}
                />
              </div>
            )}

            {/* Compact side-by-side dropzones */}
            <div className={audioInputMode === 'file' ? 'grid grid-cols-2 gap-2.5' : 'block'}>
              {audioInputMode === 'file' && (
                <div
                  onDragEnter={(e) => handleZoneDragEnter(e, 'media')}
                  onDragOver={handleZoneDragOver}
                  onDragLeave={(e) => handleZoneDragLeave(e, 'media')}
                  onDrop={(e) => handleZoneDrop(e, 'media')}
                  className="relative"
                >
                  <label
                    htmlFor="media"
                    className={`group flex h-full min-h-[112px] cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed px-2.5 py-3.5 text-center transition ${
                      draggingMedia
                        ? 'border-indigo-500 bg-indigo-50/90 ring-2 ring-indigo-500/20 dark:border-indigo-400 dark:bg-indigo-950/50'
                        : mediaCheck?.error
                        ? 'border-rose-400 bg-rose-50/50 dark:border-rose-500 dark:bg-rose-950/20'
                        : mediaFile
                        ? 'border-indigo-400 bg-indigo-50/50 dark:border-indigo-500 dark:bg-indigo-950/30'
                        : 'border-slate-300 bg-slate-50/70 hover:border-indigo-400 hover:bg-indigo-50/30 dark:border-slate-700 dark:bg-slate-800/40 dark:hover:border-indigo-500/60'
                    }`}
                  >
                    <FileAudio
                      className={`mb-1.5 h-5 w-5 transition ${
                        draggingMedia || mediaFile
                          ? 'text-indigo-600 dark:text-indigo-400'
                          : 'text-slate-400 group-hover:text-indigo-600 dark:text-slate-500 dark:group-hover:text-indigo-400'
                      }`}
                    />
                    <span className="text-xs font-bold text-slate-800 dark:text-slate-100">
                      {draggingMedia ? 'أفلت هنا' : 'صوت أو فيديو'}
                    </span>
                    {mediaFile && !draggingMedia ? (
                      <span
                        title={mediaFile.name}
                        className="mt-1 max-w-full truncate text-[11px] font-medium text-indigo-700 dark:text-indigo-300"
                      >
                        {mediaFile.name}
                      </span>
                    ) : (
                      <span className="mt-0.5 text-[10px] leading-snug text-slate-500 dark:text-slate-400">
                        MP3, M4A, MP4
                      </span>
                    )}
                    {mediaFile && !draggingMedia && (
                      <span className="font-num mt-0.5 text-[10px] text-slate-500 dark:text-slate-400">
                        {formatBytes(mediaFile.size)}
                      </span>
                    )}
                    <input
                      id="media"
                      type="file"
                      accept="audio/*,video/*"
                      className="sr-only"
                      onChange={(e) => {
                        handleMediaChange(e.target.files?.[0] || null);
                        e.target.value = '';
                      }}
                    />
                  </label>
                  {mediaFile && (
                    <button
                      type="button"
                      aria-label="إزالة ملف التسجيل"
                      onClick={() => handleMediaChange(null)}
                      className="absolute top-1.5 left-1.5 cursor-pointer rounded-md bg-white/95 p-1 text-slate-500 shadow-xs hover:bg-rose-50 hover:text-rose-600 dark:bg-slate-800 dark:text-slate-300"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              )}

              <div
                onDragEnter={(e) => handleZoneDragEnter(e, 'slides')}
                onDragOver={handleZoneDragOver}
                onDragLeave={(e) => handleZoneDragLeave(e, 'slides')}
                onDrop={(e) => handleZoneDrop(e, 'slides')}
                className="relative"
              >
                <label
                  htmlFor="slides"
                  className={`group flex h-full min-h-[112px] cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed px-2.5 py-3.5 text-center transition ${
                    draggingSlides
                      ? 'border-indigo-500 bg-indigo-50/90 ring-2 ring-indigo-500/20 dark:border-indigo-400 dark:bg-indigo-950/50'
                      : pdfCheck?.error
                      ? 'border-rose-400 bg-rose-50/50 dark:border-rose-500 dark:bg-rose-950/20'
                      : slidesFile
                      ? 'border-indigo-400 bg-indigo-50/50 dark:border-indigo-500 dark:bg-indigo-950/30'
                      : 'border-slate-300 bg-slate-50/70 hover:border-indigo-400 hover:bg-indigo-50/30 dark:border-slate-700 dark:bg-slate-800/40 dark:hover:border-indigo-500/60'
                  }`}
                >
                  <FileText
                    className={`mb-1.5 h-5 w-5 transition ${
                      draggingSlides || slidesFile
                        ? 'text-indigo-600 dark:text-indigo-400'
                        : 'text-slate-400 group-hover:text-indigo-600 dark:text-slate-500 dark:group-hover:text-indigo-400'
                    }`}
                  />
                  <span className="text-xs font-bold text-slate-800 dark:text-slate-100">
                    {draggingSlides ? 'أفلت هنا' : 'ملف الشرح'}
                  </span>
                  {slidesFile && !draggingSlides ? (
                    <span
                      title={slidesFile.name}
                      className="mt-1 max-w-full truncate text-[11px] font-medium text-indigo-700 dark:text-indigo-300"
                    >
                      {slidesFile.name}
                    </span>
                  ) : (
                    <span className="mt-0.5 text-[10px] leading-snug text-slate-500 dark:text-slate-400">
                      PDF, PPTX, PPT
                    </span>
                  )}
                  {slidesFile && !draggingSlides && (
                    <span className="font-num mt-0.5 text-[10px] text-slate-500 dark:text-slate-400">
                      {formatBytes(slidesFile.size)}
                    </span>
                  )}
                  <input
                    id="slides"
                    type="file"
                    accept="application/pdf,.pdf,.pptx,.ppsx,.potx,.pptm,.ppsm,.potm,.sldx,.sldm,.ppt,.pps,.pot,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation,application/vnd.openxmlformats-officedocument.presentationml.slideshow,application/vnd.openxmlformats-officedocument.presentationml.template,application/vnd.ms-powerpoint.presentation.macroEnabled.12,application/vnd.ms-powerpoint.slideshow.macroEnabled.12,application/vnd.ms-powerpoint.template.macroEnabled.12"
                    className="sr-only"
                    onChange={(e) => {
                      handleSlidesChange(e.target.files?.[0] || null);
                      e.target.value = '';
                    }}
                  />
                </label>
                {slidesFile && (
                  <button
                    type="button"
                    aria-label="إزالة ملف الشرح"
                    onClick={() => handleSlidesChange(null)}
                    className="absolute top-1.5 left-1.5 cursor-pointer rounded-md bg-white/95 p-1 text-slate-500 shadow-xs hover:bg-rose-50 hover:text-rose-600 dark:bg-slate-800 dark:text-slate-300"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>

            <div>
              <label
                htmlFor="language"
                className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-300"
              >
                لغة المحاضرة
              </label>
              <select
                id="language"
                value={language}
                onChange={(e) => setLanguage(e.target.value as LectureLanguage)}
                className="min-h-[40px] w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-100 dark:focus:bg-slate-800"
              >
                <option value="auto">عربي وإنجليزي مخلوطين (تلقائي)</option>
                <option value="ar">عربي أغلب الوقت</option>
                <option value="en">إنجليزي</option>
              </select>
            </div>

            {isVideoFileSelected && !slidesFile && (
              <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-indigo-200/80 bg-indigo-50/50 px-3 py-2.5 text-xs leading-relaxed text-slate-700 transition hover:bg-indigo-50 dark:border-indigo-900/60 dark:bg-indigo-950/25 dark:text-slate-200">
                <input
                  type="checkbox"
                  checked={extractVideoSlides}
                  onChange={(e) => setExtractVideoSlides(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-slate-300 accent-indigo-600"
                />
                <span>
                  <strong className="font-bold text-slate-900 dark:text-slate-100">
                    استخراج السلايدات من الفيديو تلقائياً
                  </strong>{' '}
                  — يلتقط كل سلايد جديدة ويزامنها مع الشرح.
                </span>
              </label>
            )}

            {/* Live Pre-Upload Inspection Panel */}
            {(inspectingMedia || inspectingPdf || mediaCheck || pdfCheck) && (
              <div
                className={`rounded-xl border p-3 text-xs ${
                  hasBlockingIssue
                    ? 'border-rose-200 bg-rose-50/70 dark:border-rose-900 dark:bg-rose-950/30'
                    : preflightWarnings.length > 0
                    ? 'border-amber-200 bg-amber-50/70 dark:border-amber-900/60 dark:bg-amber-950/25'
                    : 'border-emerald-200 bg-emerald-50/60 dark:border-emerald-900/60 dark:bg-emerald-950/25'
                }`}
              >
                <div className="mb-1.5 flex items-center gap-1.5 font-bold text-slate-800 dark:text-slate-100">
                  {inspectingMedia || inspectingPdf ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600" />
                      <span>بفحص الملفات قبل الرفع…</span>
                    </>
                  ) : hasBlockingIssue ? (
                    <>
                      <AlertCircle className="h-4 w-4 text-rose-600 dark:text-rose-400" />
                      <span className="text-rose-700 dark:text-rose-300">
                        لازم تعدّل الملف قبل الرفع
                      </span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                      <span className="text-emerald-800 dark:text-emerald-300">جاهز للرفع</span>
                    </>
                  )}
                </div>

                {!hasBlockingIssue && (mediaCheck || pdfCheck) && (
                  <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-700 dark:text-slate-200">
                    {mediaCheck && (
                      <span>
                        الحجم: <strong className="font-num">{formatBytes(mediaCheck.size)}</strong>
                      </span>
                    )}
                    {mediaCheck?.durationSec !== null && mediaCheck?.durationSec !== undefined && (
                      <span>
                        المدة:{' '}
                        <strong className="font-num">
                          {formatMinutesLabel(mediaCheck.durationSec)}
                        </strong>
                      </span>
                    )}
                    {(preflightEstimate?.label || mediaCheck?.estimatedLabel) && (
                      <span className="text-indigo-700 dark:text-indigo-300">
                        الوقت التقريبي:{' '}
                        <strong className="font-num">
                          {preflightEstimate?.label || mediaCheck?.estimatedLabel}
                        </strong>
                        <span className="mr-1 text-[10px] opacity-80">(يتحدث فعلياً أثناء المعالجة)</span>
                      </span>
                    )}
                    {pdfCheck && pdfCheck.slideCount > 0 && (
                      <span>
                        السلايدات: <strong className="font-num">{pdfCheck.slideCount}</strong> (
                        <span className="font-num">{pdfCheck.textCoveragePct}%</span> نص)
                      </span>
                    )}
                  </div>
                )}

                {(mediaCheck?.error || pdfCheck?.error) && (
                  <ul className="mt-1.5 space-y-1 font-semibold text-rose-700 dark:text-rose-300">
                    {mediaCheck?.error && <li>• {mediaCheck.error}</li>}
                    {pdfCheck?.error && <li>• {pdfCheck.error}</li>}
                  </ul>
                )}

                {!hasBlockingIssue && preflightWarnings.length > 0 && (
                  <ul className="mt-2 space-y-1 text-amber-900 dark:text-amber-200">
                    {preflightWarnings.map((w, i) => (
                      <li key={i} className="flex items-start gap-1.5">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                        <span>{w}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="pt-1">
              <button
                type="submit"
                disabled={
                  submitting ||
                  inspectingMedia ||
                  inspectingPdf ||
                  hasBlockingIssue ||
                  (!mediaFile && !slidesFile)
                }
                className="inline-flex min-h-[42px] w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-bold text-white shadow-xs transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-45"
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>جاري الرفع…</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="h-4 w-4" />
                    <span>ابدأ الاستخراج</span>
                  </>
                )}
              </button>

              {!msg && (mediaFile || slidesFile) && !hasBlockingIssue && (
                <p className="mt-2 text-center text-[11px] font-medium text-indigo-700 dark:text-indigo-300">
                  {mediaFile && slidesFile
                    ? 'وضع كامل: تفريغ + ربط بالسلايدات + ملخص'
                    : mediaFile
                    ? 'تسجيل فقط: تفريغ + محاور + ملخص'
                    : pdfCheck?.sourceType === 'pptx' || pdfCheck?.sourceType === 'ppt'
                    ? 'PowerPoint: سلايدات + فيديوهات مدمجة + ملخص'
                    : 'PDF: استخراج + ملخص + أسئلة مراجعة'}
                </p>
              )}

              {msg && (
                <p
                  className={`mt-2 text-center text-xs font-medium ${
                    isErr
                      ? 'text-rose-600 dark:text-rose-400'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  {msg}
                </p>
              )}

              {uploadPct !== null && (
                <div className="mt-2.5 space-y-1">
                  <div className="h-1.5 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                    <div
                      className="h-full bg-indigo-600 transition-all duration-200"
                      style={{ width: `${uploadPct}%` }}
                    />
                  </div>
                  <p className="font-num text-center text-[11px] font-semibold text-indigo-600 dark:text-indigo-400">
                    {Math.round(uploadPct)}%
                  </p>
                </div>
              )}
            </div>

            <p className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 border-t border-slate-100 pt-3 text-[11px] text-slate-400 dark:border-slate-800/80 dark:text-slate-500">
              <Info className="h-3 w-3 shrink-0" />
              <span>حتى</span>
              <span className="inline-flex items-center gap-1 whitespace-nowrap">
                <span dir="ltr" className="font-num">1.5 GB</span>
                <span>تسجيل</span>
              </span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 whitespace-nowrap">
                <span dir="ltr" className="font-num">1 GB</span>
                <span dir="ltr">PDF/PPTX</span>
              </span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 whitespace-nowrap">
                <span className="font-num">600</span>
                <span>سلايد</span>
              </span>
            </p>
          </div>
        </form>

        {/* Library Canvas: Courses Cards + Recent Lectures on Home, or Scoped Lectures on Course Page */}
        <section className="rounded-2xl border border-slate-200/90 bg-white p-4 sm:p-6 lg:col-span-8 dark:border-slate-800 dark:bg-slate-900">
          <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-baseline gap-2">
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                {isCoursePage ? `محاضرات ${activeCourse}` : 'المواد والمكتبة'}
              </h2>
              <span className="font-num text-xs font-medium text-slate-500 dark:text-slate-400">
                {isCoursePage ? filteredLectures.length : courses.length}
              </span>
            </div>

            <div className="relative w-full sm:max-w-sm">
              <Search className="pointer-events-none absolute top-1/2 right-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="search"
                dir="auto"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={
                  isCoursePage
                    ? `ابحث داخل محاضرات «\u2068${activeCourse}\u2069»…`
                    : 'ابحث في المحاضرات والملخصات…'
                }
                className="min-h-[40px] w-full rounded-xl border border-slate-200 bg-slate-50/70 py-2 pr-9 pl-9 text-sm text-slate-900 placeholder:text-slate-400 transition focus:border-indigo-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-100 dark:focus:bg-slate-800"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="مسح البحث"
                  onClick={() => setSearchQuery('')}
                  className="absolute top-1/2 left-1.5 flex h-8 w-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>

          {/* Courses Card Grid (Home page only) */}
          {!isCoursePage && !isGlobalSearchActive && (
            <div className="mb-6 border-b border-slate-100 pb-6 dark:border-slate-800/80">
              <div className="mb-3 flex items-center justify-between gap-2">
                <span className="min-w-0 truncate text-xs font-bold text-slate-500 dark:text-slate-400">
                  اختر مادة لفتح صفحتها المنفصلة
                </span>
                {showAddCourse ? (
                  <div className="inline-flex flex-wrap items-center gap-1.5">
                    <input
                      type="text"
                      autoFocus
                      value={newCourseName}
                      onChange={(e) => setNewCourseName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleCreateCourse(newCourseName, false);
                        } else if (e.key === 'Escape') {
                          setShowAddCourse(false);
                          setNewCourseName('');
                        }
                      }}
                      placeholder="اسم المادة الجديدة…"
                      maxLength={80}
                      className="min-h-[34px] w-40 rounded-lg border border-indigo-300 bg-white px-2.5 py-1 text-xs text-slate-900 focus:outline-none dark:border-indigo-700 dark:bg-slate-800 dark:text-slate-100"
                    />
                    <button
                      type="button"
                      onClick={() => handleCreateCourse(newCourseName, false)}
                      className="min-h-[34px] cursor-pointer rounded-lg bg-indigo-600 px-3 text-xs font-bold text-white hover:bg-indigo-700"
                    >
                      إضافة
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowAddCourse(false);
                        setNewCourseName('');
                      }}
                      className="min-h-[34px] cursor-pointer rounded-lg bg-slate-100 px-2.5 text-xs font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                    >
                      إلغاء
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setShowAddCourse(true)}
                    className="inline-flex min-h-[34px] shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg bg-indigo-50 px-3 text-xs font-bold text-indigo-700 transition hover:bg-indigo-100 dark:bg-indigo-950/60 dark:text-indigo-300 dark:hover:bg-indigo-950"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    مادة جديدة
                  </button>
                )}
              </div>

              <div
                className={`grid gap-3 sm:grid-cols-2 ${
                  courses.length >= 3 ? 'xl:grid-cols-3' : ''
                }`}
              >
                {courses.map((c) => {
                  const stats = courseStatsMap.get(c) || { lectures: 0, slides: 0, important: 0 };
                  const isDropHover = dropTargetCourse === c;
                  const isRenaming = renamingCourseTarget === c;

                  if (isRenaming) {
                    return (
                      <div
                        key={c}
                        className="flex flex-col gap-2 rounded-xl border border-indigo-400 bg-indigo-50/30 p-3.5 dark:border-indigo-600 dark:bg-indigo-950/20"
                      >
                        <input
                          type="text"
                          autoFocus
                          dir="auto"
                          value={renamingCourseDraft}
                          onChange={(e) => setRenamingCourseDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleRenameCourse(c, renamingCourseDraft);
                            } else if (e.key === 'Escape') {
                              setRenamingCourseTarget(null);
                              setRenamingCourseDraft('');
                            }
                          }}
                          maxLength={80}
                          aria-label="الاسم الجديد للمادة"
                          className="min-h-[36px] w-full rounded-lg border border-indigo-300 bg-white px-2.5 py-1 text-sm font-bold text-slate-900 focus:outline-none dark:border-indigo-700 dark:bg-slate-800 dark:text-slate-100"
                        />
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleRenameCourse(c, renamingCourseDraft)}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1 text-xs font-bold text-white hover:bg-indigo-700"
                          >
                            <Check className="h-3.5 w-3.5" />
                            حفظ
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setRenamingCourseTarget(null);
                              setRenamingCourseDraft('');
                            }}
                            className="cursor-pointer rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300"
                          >
                            إلغاء
                          </button>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={c}
                      onDragOver={(e) => {
                        if (!draggedLectureId) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = 'move';
                        if (dropTargetCourse !== c) setDropTargetCourse(c);
                      }}
                      onDragLeave={() => {
                        if (dropTargetCourse === c) setDropTargetCourse(null);
                      }}
                      onDrop={(e) => {
                        if (!draggedLectureId) return;
                        e.preventDefault();
                        const lecId = draggedLectureId;
                        clearLectureDragState();
                        handleMoveLecture(lecId, c);
                      }}
                      className={`group relative flex flex-col justify-between gap-3 rounded-xl border p-4 transition ${
                        isDropHover
                          ? 'scale-[1.01] border-indigo-500 bg-indigo-50/70 ring-2 ring-indigo-500/20 dark:border-indigo-400 dark:bg-indigo-950/40'
                          : draggedLectureId
                          ? 'border-dashed border-indigo-300 bg-indigo-50/30 dark:border-indigo-700 dark:bg-indigo-950/20'
                          : 'border-slate-200/90 bg-slate-50/60 hover:border-indigo-300 hover:bg-white dark:border-slate-800 dark:bg-slate-800/40 dark:hover:border-indigo-700 dark:hover:bg-slate-800/70'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => onOpenCourse(c)}
                        className="flex w-full min-w-0 cursor-pointer items-center gap-2.5 text-right"
                      >
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600 transition group-hover:bg-indigo-600 group-hover:text-white dark:bg-indigo-950/70 dark:text-indigo-400">
                          <BookOpen className="h-4 w-4" />
                        </span>
                        <span
                          dir="auto"
                          className="min-w-0 flex-1 text-sm font-bold leading-snug text-slate-900 transition group-hover:text-indigo-600 dark:text-slate-100 dark:group-hover:text-indigo-400"
                        >
                          {c}
                        </span>
                      </button>

                      <div className="flex items-center justify-between gap-2 border-t border-slate-200/70 pt-2.5 dark:border-slate-700/60">
                        <button
                          type="button"
                          onClick={() => onOpenCourse(c)}
                          className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 text-right text-xs"
                        >
                          <span className="text-slate-500 dark:text-slate-400">
                            <span className="font-num font-bold text-slate-900 dark:text-slate-100">
                              {stats.lectures}
                            </span>{' '}
                            محاضرة
                          </span>
                          <span className="text-slate-500 dark:text-slate-400">
                            <span className="font-num font-bold text-slate-900 dark:text-slate-100">
                              {stats.slides}
                            </span>{' '}
                            سلايد
                          </span>
                          <span
                            className={
                              stats.important > 0
                                ? 'text-amber-600 dark:text-amber-400'
                                : 'text-slate-500 dark:text-slate-400'
                            }
                          >
                            <span className="font-num font-bold">{stats.important}</span> مهمة
                          </span>
                        </button>

                        <div className="flex shrink-0 items-center gap-0.5">
                          {c !== DEFAULT_COURSE && (
                            <>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setRenamingCourseTarget(c);
                                  setRenamingCourseDraft(c);
                                }}
                                aria-label="تعديل اسم المادة"
                                title="تعديل اسم المادة"
                                className="cursor-pointer rounded-md p-1 text-slate-400 transition hover:bg-indigo-50 hover:text-indigo-600 dark:hover:bg-indigo-950/50 dark:hover:text-indigo-300"
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleDeleteCourse(c);
                                }}
                                aria-label="حذف المادة"
                                title="حذف المادة (المحاضرات هتتنقل لعام)"
                                className="cursor-pointer rounded-md p-1 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/50 dark:hover:text-rose-400"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            onClick={() => onOpenCourse(c)}
                            aria-label={`فتح صفحة ${c}`}
                            className="cursor-pointer rounded-md p-1 text-slate-400 transition group-hover:text-indigo-600 dark:group-hover:text-indigo-400"
                          >
                            <ChevronLeft className="h-4 w-4" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {!isCoursePage && !isGlobalSearchActive && filteredLectures.length > 0 && (
            <div className="mb-3 flex items-baseline gap-2">
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                أحدث المحاضرات
              </h3>
              <span className="font-num text-xs font-medium text-slate-500 dark:text-slate-400">
                {filteredLectures.length}
              </span>
            </div>
          )}

          {user?.uid && !isGlobalSearchActive && (
            <div
              className={`mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-xs ${
                unsavedDriveSummary.missingCount > 0
                  ? 'border-amber-300 bg-amber-50/90 text-amber-950 dark:border-amber-700/70 dark:bg-amber-950/35 dark:text-amber-100'
                  : driveConnected
                  ? 'border-emerald-200 bg-emerald-50/70 text-emerald-900 dark:border-emerald-800/60 dark:bg-emerald-950/30 dark:text-emerald-200'
                  : 'border-indigo-200 bg-indigo-50/70 text-indigo-900 dark:border-indigo-800/60 dark:bg-indigo-950/30 dark:text-indigo-200'
              }`}
            >
              <div className="flex min-w-0 items-center gap-2">
                {unsavedDriveSummary.missingCount > 0 ? (
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                ) : (
                  <Cloud className="h-4 w-4 shrink-0" />
                )}
                <span className="font-semibold leading-relaxed">
                  {unsavedDriveSummary.missingCount > 0 ? (
                    <>
                      عندك <span className="font-num font-bold">{unsavedDriveSummary.missingCount}</span>{' '}
                      {unsavedDriveSummary.missingCount === 1 ? 'ملف' : 'ملفات'} (في{' '}
                      <span className="font-num font-bold">{unsavedDriveSummary.affectedLectures}</span>{' '}
                      {unsavedDriveSummary.affectedLectures === 1 ? 'محاضرة' : 'محاضرات'}) لسه ما اتحفظتش في Google Drive
                      {unsavedDriveSummary.failedVerifyCount > 0
                        ? ` — منها ${unsavedDriveSummary.failedVerifyCount} مفقود من Drive`
                        : ''}
                      .
                    </>
                  ) : !driveConnected && unsavedDriveSummary.unverifiedCount > 0 ? (
                    <>
                      Google Drive غير مربوط حالياً — عندك{' '}
                      <span className="font-num font-bold">{unsavedDriveSummary.unverifiedCount}</span> ملف بانتظار التحقق عند إعادة الربط.
                    </>
                  ) : driveConnected ? (
                    'كل ملفاتك محفوظة ومؤكدة في Google Drive.'
                  ) : (
                    'اربط Google Drive لتخزين الصوت والسلايدات سحابياً وفتحها من أي جهاز.'
                  )}
                </span>
              </div>
              <button
                type="button"
                disabled={syncingAllCloud}
                onClick={() => handleConnectAndSyncCloud()}
                className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-bold text-white transition disabled:opacity-60 ${
                  unsavedDriveSummary.missingCount > 0
                    ? 'bg-amber-600 hover:bg-amber-700'
                    : driveConnected
                    ? 'bg-emerald-600 hover:bg-emerald-700'
                    : 'bg-indigo-600 hover:bg-indigo-700'
                }`}
              >
                {syncingAllCloud ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                <span>
                  {syncingAllCloud
                    ? syncProgressText || 'جاري المزامنة…'
                    : unsavedDriveSummary.missingCount > 0
                    ? 'مزامنة الكل'
                    : driveConnected
                    ? 'مزامنة الكل'
                    : 'ربط ومزامنة الكل'}
                </span>
              </button>
            </div>
          )}

          {moveToast && (
            <div className="mb-3 inline-flex items-center gap-1.5 rounded-lg bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
              <CheckCircle2 className="h-3.5 w-3.5" />
              <span>{moveToast}</span>
            </div>
          )}

          {actionError && (
            <div className="mb-3 rounded-lg bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700 dark:bg-rose-950/40 dark:text-rose-300">
              {actionError}
            </div>
          )}

          {/* Global Search Results */}
          {isGlobalSearchActive ? (
            <div>
              <div className="mb-3 flex items-center gap-2 text-xs font-bold text-slate-500 dark:text-slate-400">
                {searching ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600" />
                    <span>بيدوّر في كل المحاضرات…</span>
                  </>
                ) : (
                  <span>
                    نتائج البحث: <span className="font-num">{searchHits.length}</span>
                  </span>
                )}
              </div>

              {!searching && searchHits.length === 0 ? (
                <div className="rounded-xl bg-slate-50/80 py-10 text-center text-sm text-slate-500 dark:bg-slate-800/40 dark:text-slate-400">
                  مفيش نتائج مطابقة لكلمة «{searchQuery}».
                </div>
              ) : (
                <ul className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {searchHits.map((hit, idx) => (
                    <li key={`${hit.lectureId}-${hit.source}-${hit.slide ?? 0}-${idx}`}>
                      <button
                        type="button"
                        onClick={() =>
                          onOpenLecture(hit.lectureId, {
                            slide: hit.slide,
                            start: hit.start,
                          })
                        }
                        className="flex w-full cursor-pointer flex-col items-start rounded-xl px-2 py-3 text-right transition hover:bg-indigo-50/50 dark:hover:bg-slate-800/50"
                      >
                        <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                          <span className="font-bold text-slate-900 dark:text-slate-100">
                            {hit.lectureTitle}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{hit.course}</span>
                          {hit.source === 'summary' && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-semibold text-indigo-600 dark:text-indigo-400">
                                ملخص
                              </span>
                            </>
                          )}
                          {hit.important && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-semibold text-amber-700 dark:text-amber-300">
                                مهم للامتحان
                              </span>
                            </>
                          )}
                          {hit.slide && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>
                                {hit.sectionMode === 'topics' ? 'محور' : 'سلايد'}{' '}
                                <span className="font-num">{hit.slide}</span>
                              </span>
                            </>
                          )}
                          {typeof hit.start === 'number' && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span
                                dir="ltr"
                                className="font-num font-medium text-indigo-600 dark:text-indigo-400"
                              >
                                {formatTime(hit.start)}
                              </span>
                            </>
                          )}
                        </div>
                        <p
                          dir="auto"
                          className="text-sm leading-relaxed text-slate-700 dark:text-slate-200"
                        >
                          <HighlightText text={hit.text} query={searchQuery} />
                        </p>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : loadingList ? (
            /* Crisp matching skeleton rows */
            <div className="divide-y divide-slate-100 dark:divide-slate-800/80" aria-busy="true">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="flex animate-pulse items-center gap-3 py-4">
                  <div className="h-10 w-10 shrink-0 rounded-xl bg-slate-100 dark:bg-slate-800" />
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="h-3.5 w-2/3 rounded bg-slate-100 dark:bg-slate-800" />
                    <div className="h-2.5 w-2/5 rounded bg-slate-100 dark:bg-slate-800/70" />
                  </div>
                  <div className="hidden h-7 w-24 rounded-lg bg-slate-100 sm:block dark:bg-slate-800" />
                </div>
              ))}
            </div>
          ) : filteredLectures.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl bg-slate-50/70 px-4 py-12 text-center dark:bg-slate-800/30">
              <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 dark:bg-indigo-950/60 dark:text-indigo-400">
                <BookOpen className="h-6 w-6" />
              </div>
              <p className="text-sm font-bold text-slate-800 dark:text-slate-100">
                {isCoursePage
                  ? `لسه مفيش محاضرات في «${activeCourse}»`
                  : lectures.length === 0
                  ? 'مكتبتك لسه فاضية'
                  : 'مفيش محاضرات هنا لسه'}
              </p>
              <p className="mt-1 max-w-xs text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                {isCoursePage
                  ? 'ارفع أول محاضرة للمادة دي من اللوحة الجانبية وهتظهر هنا فوراً مع الملخص والنقاط المهمة.'
                  : 'ارفع أول محاضرة من اللوحة الجانبية وهتظهر هنا فوراً مع الملخص والنقاط المهمة.'}
              </p>
            </div>
          ) : (
            <div>
              {filteredLectures.length > 1 && (
                <p className="mb-1.5 flex items-center gap-1.5 text-[11px] text-slate-400 dark:text-slate-500">
                  <GripVertical className="h-3.5 w-3.5" />
                  <span>
                    {isCoursePage
                      ? 'اسحب المحاضرة لإعادة ترتيبها داخل المادة.'
                      : 'اسحب المحاضرة لإعادة الترتيب أو نقلها لمادة تانية.'}
                  </span>
                </p>
              )}
              <ul className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {filteredLectures.map((lec) => {
                  const hasLocalAudio = localMediaIds.audioIds.has(lec.id);
                  const hasLocalSlides = localMediaIds.slideIds.has(lec.id);
                  const statusTextClasses =
                    lec.status === 'done'
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : lec.status === 'failed'
                      ? 'text-rose-600 dark:text-rose-400'
                      : 'text-indigo-600 dark:text-indigo-400';

                  const SourceIcon =
                    lec.slidesSourceType === 'video'
                      ? Film
                      : lec.hasAudio === false
                      ? FileText
                      : FileAudio;
                  const sourceIconTint =
                    lec.status === 'failed'
                      ? 'bg-rose-50 text-rose-600 dark:bg-rose-950/50 dark:text-rose-400'
                      : lec.slidesSourceType === 'video'
                      ? 'bg-indigo-50 text-indigo-600 dark:bg-indigo-950/60 dark:text-indigo-400'
                      : lec.hasAudio === false
                      ? 'bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-400'
                      : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300';

                  const isDragging = draggedLectureId === lec.id;
                  const isDropTarget =
                    dropTargetLectureId === lec.id &&
                    draggedLectureId !== null &&
                    draggedLectureId !== lec.id;

                  return (
                    <li
                      key={lec.id}
                      draggable={confirmDeleteId !== lec.id && renamingLectureId !== lec.id}
                      onDragStart={(e) => {
                        setDraggedLectureId(lec.id);
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData('text/plain', lec.id);
                      }}
                      onDragEnd={clearLectureDragState}
                      onDragOver={(e) => {
                        if (!draggedLectureId || draggedLectureId === lec.id) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = 'move';
                        const rect = e.currentTarget.getBoundingClientRect();
                        const pos: 'before' | 'after' =
                          e.clientY - rect.top > rect.height / 2 ? 'after' : 'before';
                        if (dropTargetLectureId !== lec.id || dropPosition !== pos) {
                          setDropTargetLectureId(lec.id);
                          setDropPosition(pos);
                        }
                      }}
                      onDragLeave={(e) => {
                        if (
                          dropTargetLectureId === lec.id &&
                          !e.currentTarget.contains(e.relatedTarget as Node | null)
                        ) {
                          setDropTargetLectureId(null);
                        }
                      }}
                      onDrop={(e) => {
                        if (!draggedLectureId || draggedLectureId === lec.id) return;
                        e.preventDefault();
                        const src = draggedLectureId;
                        const pos = dropPosition;
                        clearLectureDragState();
                        handleReorderLectures(src, lec.id, pos);
                      }}
                      className={`group relative -mx-2 flex flex-col gap-2.5 rounded-xl px-2 py-3.5 transition sm:flex-row sm:items-center sm:justify-between ${
                        isDragging
                          ? 'bg-indigo-50/70 opacity-50 dark:bg-indigo-950/30'
                          : 'hover:bg-slate-50/90 dark:hover:bg-slate-800/40'
                      }`}
                    >
                      {isDropTarget && (
                        <div
                          aria-hidden="true"
                          className={`pointer-events-none absolute right-2 left-2 z-10 h-0.5 rounded-full bg-indigo-500 ${
                            dropPosition === 'before' ? 'top-0' : 'bottom-0'
                          }`}
                        />
                      )}

                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        <span
                          title={
                            isCoursePage
                              ? 'اسحب لإعادة ترتيب المحاضرة داخل المادة'
                              : 'اسحب لترتيب المحاضرة أو نقلها لمادة تانية'
                          }
                          className="flex h-8 w-5 shrink-0 cursor-grab items-center justify-center rounded-md text-slate-300 transition hover:text-slate-500 active:cursor-grabbing dark:text-slate-600 dark:hover:text-slate-300"
                        >
                          <GripVertical className="h-4 w-4" />
                        </span>

                        <span
                          aria-hidden="true"
                          className={`hidden h-10 w-10 shrink-0 items-center justify-center rounded-xl sm:flex ${sourceIconTint}`}
                        >
                          <SourceIcon className="h-4 w-4" />
                        </span>

                        {renamingLectureId === lec.id ? (
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            <input
                              type="text"
                              autoFocus
                              value={renamingLectureTitle}
                              onChange={(e) => setRenamingLectureTitle(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  handleRenameLecture(lec.id, renamingLectureTitle);
                                } else if (e.key === 'Escape') {
                                  setRenamingLectureId(null);
                                  setRenamingLectureTitle('');
                                }
                              }}
                              maxLength={120}
                              aria-label="الاسم الجديد للمحاضرة"
                              className="min-h-[36px] min-w-0 flex-1 rounded-lg border border-indigo-400 bg-white px-2.5 py-1 text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-indigo-600 dark:bg-slate-800 dark:text-slate-100"
                            />
                            <button
                              type="button"
                              aria-label="حفظ اسم المحاضرة"
                              onClick={() => handleRenameLecture(lec.id, renamingLectureTitle)}
                              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-indigo-600 text-white hover:bg-indigo-700"
                            >
                              <Check className="h-4 w-4" />
                            </button>
                            <button
                              type="button"
                              aria-label="إلغاء تغيير الاسم"
                              onClick={() => {
                                setRenamingLectureId(null);
                                setRenamingLectureTitle('');
                              }}
                              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300"
                            >
                              <X className="h-4 w-4" />
                            </button>
                          </div>
                        ) : (
                          <div className="flex min-w-0 flex-1 flex-col items-start">
                          <button
                            type="button"
                            onClick={() => onOpenLecture(lec.id)}
                            className="flex w-full min-w-0 cursor-pointer flex-col items-start text-right"
                          >
                            <span className="max-w-full truncate text-[15px] font-bold text-slate-900 transition group-hover:text-indigo-600 dark:text-slate-100 dark:group-hover:text-indigo-400">
                              {lec.title}
                            </span>
                            <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                              <span className="inline-flex items-center gap-1">
                                <Clock className="h-3 w-3 opacity-70" />
                                {new Date(lec.createdAt).toLocaleDateString('ar-EG', {
                                  day: 'numeric',
                                  month: 'short',
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                              </span>
                              {lec.slideCount ? (
                                <span>
                                  · <span className="font-num">{lec.slideCount}</span>{' '}
                                  {lec.sectionMode === 'topics' ? 'محاور' : 'سلايد'}
                                </span>
                              ) : null}
                              {lec.slidesSourceType === 'pptx' ||
                              lec.slidesSourceType === 'ppt' ? (
                                <span className="text-indigo-600 dark:text-indigo-400">
                                  · {lec.slidesSourceType === 'pptx' ? 'PowerPoint' : 'PPT'}
                                </span>
                              ) : lec.slidesSourceType === 'video' ? (
                                <span className="inline-flex items-center gap-0.5 text-indigo-600 dark:text-indigo-400">
                                  · <Film className="h-3 w-3" />
                                  فيديو
                                </span>
                              ) : lec.hasSlides === false ? (
                                <span>· صوت فقط</span>
                              ) : lec.hasAudio === false ? (
                                <span>· PDF فقط</span>
                              ) : null}
                              {lec.embeddedVideoCount && lec.embeddedVideoCount > 0 ? (
                                <span className="inline-flex items-center gap-0.5 text-indigo-600 dark:text-indigo-400">
                                  · <Film className="h-3 w-3" />
                                  <span className="font-num">{lec.embeddedVideoCount}</span>
                                </span>
                              ) : null}
                              {typeof lec.importantCount === 'number' && lec.importantCount > 0 ? (
                                <span className="inline-flex items-center gap-0.5 text-amber-600 dark:text-amber-400">
                                  · <Star className="h-3 w-3 fill-amber-400 text-amber-500" />
                                  <span className="font-num">{lec.importantCount}</span> مهمة
                                </span>
                              ) : null}
                              {lec.hasSummaries ? (
                                <span className="inline-flex items-center gap-0.5 text-indigo-600 dark:text-indigo-400">
                                  · <ListChecks className="h-3 w-3" />
                                  ملخص
                                </span>
                              ) : null}
                              {cloudBgSyncMap[lec.id] === 'syncing' ? (
                                <span className="inline-flex items-center gap-0.5 text-indigo-600 dark:text-indigo-400">
                                  · <Loader2 className="h-3 w-3 animate-spin" />
                                  جاري حفظ التفريغ…
                                </span>
                              ) : cloudBgSyncMap[lec.id] === 'error' ? (
                                <span className="inline-flex items-center gap-0.5 text-rose-600 dark:text-rose-400">
                                  · <AlertCircle className="h-3 w-3" />
                                  فشل حفظ التفريغ
                                </span>
                              ) : lec.driveAudioFileId ? (
                                <span className="inline-flex items-center gap-0.5 text-emerald-700 dark:text-emerald-400">
                                  · <Cloud className="h-3 w-3" />
                                  Drive{lec.hasTranscript ? ' · تفريغ' : ''}
                                </span>
                              ) : lec.fromCloud ? (
                                lec.hasTranscript ? (
                                  <span className="inline-flex items-center gap-0.5 text-emerald-600 dark:text-emerald-400">
                                    · <Cloud className="h-3 w-3" />
                                    سحابي · تفريغ
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-0.5 text-amber-700 dark:text-amber-400">
                                    · <Cloud className="h-3 w-3" />
                                    سحابي بلا تفريغ
                                  </span>
                                )
                              ) : null}
                              {lec.demo ? <span>· تجريبي</span> : null}
                            </span>
                            </button>
                            {(lec.hasAudio !== false || lec.hasSlides !== false) && (
                              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
                                {lec.hasAudio !== false && (() => {
                                  const audioSaved = Boolean(lec.driveAudioFileId && verifiedDriveMap[lec.driveAudioFileId] === true);
                                  const audioFailed = Boolean(lec.driveAudioFileId && verifiedDriveMap[lec.driveAudioFileId] === false);
                                  const audioUnverified = Boolean(lec.driveAudioFileId && verifiedDriveMap[lec.driveAudioFileId] === undefined);
                                  const audioBusy = Boolean(reuploadingMap[`${lec.id}:audio`]);
                                  return (
                                    <span className="inline-flex items-center gap-1">
                                      {audioSaved ? (
                                        <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-2 py-0.5 font-semibold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
                                          <Cloud className="h-3 w-3" />
                                          الصوت: محفوظ
                                        </span>
                                      ) : audioFailed ? (
                                        <span className="inline-flex items-center gap-1 rounded-md bg-rose-50 px-2 py-0.5 font-semibold text-rose-700 dark:bg-rose-950/40 dark:text-rose-300">
                                          <AlertCircle className="h-3 w-3" />
                                          الصوت: فشل
                                        </span>
                                      ) : audioUnverified ? (
                                        <span className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-0.5 font-semibold text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                                          <Cloud className="h-3 w-3" />
                                          الصوت: {driveConnected ? 'جاري التحقق…' : 'في Drive (اربط للعرض)'}
                                        </span>
                                      ) : hasLocalAudio ? (
                                        <span className="inline-flex items-center gap-1 rounded-md bg-sky-50 px-2 py-0.5 font-semibold text-sky-700 dark:bg-sky-950/40 dark:text-sky-300">
                                          <FileAudio className="h-3 w-3" />
                                          الصوت: لسه (محلي)
                                        </span>
                                      ) : (
                                        <span className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-0.5 font-semibold text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                                          <AlertTriangle className="h-3 w-3" />
                                          الصوت: لسه
                                        </span>
                                      )}
                                      {!audioSaved && !audioUnverified && (
                                        <button
                                          type="button"
                                          disabled={audioBusy}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            startReuploadPicker(lec, 'audio');
                                          }}
                                          className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-indigo-200 bg-white px-2 py-0.5 text-[10px] font-bold text-indigo-700 transition hover:bg-indigo-50 disabled:opacity-50 dark:border-indigo-800/70 dark:bg-slate-900 dark:text-indigo-300 dark:hover:bg-indigo-950/40"
                                        >
                                          {audioBusy ? (
                                            <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                          ) : (
                                            <Upload className="h-2.5 w-2.5" />
                                          )}
                                          {audioBusy ? 'جاري الحفظ…' : 'ارفع الملف تاني'}
                                        </button>
                                      )}
                                    </span>
                                  );
                                })()}
                                {lec.hasSlides !== false && (() => {
                                  const slidesSaved = Boolean(lec.driveSlidesFileId && verifiedDriveMap[lec.driveSlidesFileId] === true);
                                  const slidesFailed = Boolean(lec.driveSlidesFileId && verifiedDriveMap[lec.driveSlidesFileId] === false);
                                  const slidesUnverified = Boolean(lec.driveSlidesFileId && verifiedDriveMap[lec.driveSlidesFileId] === undefined);
                                  const slidesBusy = Boolean(reuploadingMap[`${lec.id}:slides`]);
                                  return (
                                    <span className="inline-flex items-center gap-1">
                                      {slidesSaved ? (
                                        <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-2 py-0.5 font-semibold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
                                          <Cloud className="h-3 w-3" />
                                          السلايدات: محفوظ
                                        </span>
                                      ) : slidesFailed ? (
                                        <span className="inline-flex items-center gap-1 rounded-md bg-rose-50 px-2 py-0.5 font-semibold text-rose-700 dark:bg-rose-950/40 dark:text-rose-300">
                                          <AlertCircle className="h-3 w-3" />
                                          السلايدات: فشل
                                        </span>
                                      ) : slidesUnverified ? (
                                        <>
                                          <span className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-0.5 font-semibold text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                                            <Cloud className="h-3 w-3" />
                                            السلايدات: {driveConnected ? 'جاري التحقق…' : 'في Drive'}
                                          </span>
                                          {!driveConnected && (
                                            <button
                                              type="button"
                                              disabled={syncingAllCloud}
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                void handleConnectAndSyncCloud();
                                              }}
                                              className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-indigo-200 bg-white px-2 py-0.5 text-[10px] font-bold text-indigo-700 transition hover:bg-indigo-50 disabled:opacity-50 dark:border-indigo-800/70 dark:bg-slate-900 dark:text-indigo-300 dark:hover:bg-indigo-950/40"
                                            >
                                              <Cloud className="h-2.5 w-2.5" />
                                              اربط Drive لعرض السلايدات
                                            </button>
                                          )}
                                        </>
                                      ) : hasLocalSlides ? (
                                        <span className="inline-flex items-center gap-1 rounded-md bg-sky-50 px-2 py-0.5 font-semibold text-sky-700 dark:bg-sky-950/40 dark:text-sky-300">
                                          <FileText className="h-3 w-3" />
                                          السلايدات: لسه (محلي)
                                        </span>
                                      ) : (
                                        <span className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-0.5 font-semibold text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                                          <AlertTriangle className="h-3 w-3" />
                                          السلايدات: لسه
                                        </span>
                                      )}
                                      {!slidesSaved && !slidesUnverified && (
                                        <button
                                          type="button"
                                          disabled={slidesBusy}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            startReuploadPicker(lec, 'slides');
                                          }}
                                          className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-indigo-200 bg-white px-2 py-0.5 text-[10px] font-bold text-indigo-700 transition hover:bg-indigo-50 disabled:opacity-50 dark:border-indigo-800/70 dark:bg-slate-900 dark:text-indigo-300 dark:hover:bg-indigo-950/40"
                                        >
                                          {slidesBusy ? (
                                            <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                          ) : (
                                            <Upload className="h-2.5 w-2.5" />
                                          )}
                                          {slidesBusy ? 'جاري الحفظ…' : 'ارفع الملف تاني'}
                                        </button>
                                      )}
                                    </span>
                                  );
                                })()}
                              </div>
                            )}
                          </div>
                        )}
                      </div>

                      <div
                        className="flex flex-wrap items-center gap-1.5 pr-7 sm:shrink-0 sm:flex-nowrap sm:pr-0"
                        onDragStart={(e) => e.stopPropagation()}
                      >

                        <select
                          aria-label="نقل لمادة"
                          dir="auto"
                          value={lec.course || DEFAULT_COURSE}
                          onChange={(e) => handleMoveLecture(lec.id, e.target.value)}
                          className="min-w-[144px] max-w-[196px] sm:max-w-[216px] cursor-pointer rounded-lg border border-slate-200/90 bg-white ps-2.5 pe-7 py-1.5 text-[11px] font-semibold text-slate-600 focus:border-indigo-400 focus:outline-none dark:border-slate-700/80 dark:bg-slate-800/80 dark:text-slate-300"
                        >
                          {renderCourseOptions()}
                        </select>

                        {(() => {
                          const orphaned = isOrphanedProcessing(lec);
                          const resumeLabel = resumingMap[lec.id];
                          if (orphaned) {
                            const canResumeDrive = Boolean(lec.driveAudioFileId || lec.driveSlidesFileId);
                            return (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-md bg-amber-50 px-2 py-1 text-[11px] font-bold text-amber-800 dark:bg-amber-950/50 dark:text-amber-300">
                                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                                  {resumeLabel || 'توقفت المعالجة'}
                                </span>
                                {canResumeDrive && (
                                  <button
                                    type="button"
                                    disabled={Boolean(resumeLabel)}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleResumeFromDrive(lec);
                                    }}
                                    className="inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-bold text-white transition hover:bg-indigo-700 disabled:opacity-60"
                                  >
                                    {resumeLabel ? (
                                      <Loader2 className="h-3 w-3 animate-spin" />
                                    ) : (
                                      <RefreshCw className="h-3 w-3" />
                                    )}
                                    {resumeLabel ? 'جاري…' : 'استكمل من Drive'}
                                  </button>
                                )}
                              </div>
                            );
                          }
                          return (
                            <span
                              className={`inline-flex items-center gap-1 whitespace-nowrap px-1.5 py-1 text-xs font-semibold ${statusTextClasses}`}
                            >
                              {lec.status === 'done' && <CheckCircle2 className="h-3.5 w-3.5" />}
                              {lec.status === 'failed' && <AlertCircle className="h-3.5 w-3.5" />}
                              {lec.status === 'processing' && (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              )}
                              {lec.status === 'processing' ? (
                                (() => {
                                  const waitRem =
                                    typeof lec.rateLimitWaitUntil === 'number' &&
                                    lec.rateLimitWaitUntil > Date.now()
                                      ? Math.ceil((lec.rateLimitWaitUntil - Date.now()) / 1000)
                                      : 0;
                                  const waitingQuota =
                                    waitRem > 0 || (lec.stage || '').includes('مستني حد الاستخدام');
                                  return (
                                    <span
                                      className={`inline-flex items-center gap-1.5 ${
                                        waitingQuota ? 'text-amber-700 dark:text-amber-300' : ''
                                      }`}
                                    >
                                      <span className="font-num">{lec.progress || 0}%</span>
                                      {waitingQuota ? (
                                        <span className="text-[10px] font-semibold">
                                          · مستني حد الاستخدام
                                          {waitRem > 0 ? ` (~${waitRem} ث)` : ''}
                                        </span>
                                      ) : (
                                        <>
                                          {typeof lec.elapsedSec === 'number' && lec.elapsedSec > 0 && (
                                            <span dir="ltr" className="font-num text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
                                              · {Math.floor(lec.elapsedSec / 60)}:{String(lec.elapsedSec % 60).padStart(2, '0')}
                                            </span>
                                          )}
                                          {lec.stage && (
                                            <span className="hidden max-w-[140px] truncate text-[10px] font-medium text-indigo-600/85 sm:inline dark:text-indigo-300/85">
                                              · {lec.stage}
                                            </span>
                                          )}
                                        </>
                                      )}
                                    </span>
                                  );
                                })()
                              ) : lec.status === 'done' && lec.summariesStatus === 'generating' ? (
                                <span className="inline-flex items-center gap-1 text-indigo-700 dark:text-indigo-300">
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                  <span>التفريغ جاهز · ملخصات</span>
                                </span>
                              ) : (
                                <span>{STATUS_LABELS[lec.status]}</span>
                              )}
                            </span>
                          );
                        })()}

                        {confirmDeleteId !== lec.id && (
                          <button
                            type="button"
                            onClick={() => {
                              setRenamingLectureId(lec.id);
                              setRenamingLectureTitle(lec.title);
                            }}
                            aria-label="تعديل اسم المحاضرة"
                            title="تعديل اسم المحاضرة"
                            className="cursor-pointer rounded-lg p-1.5 text-slate-400 transition hover:bg-indigo-50 hover:text-indigo-600 dark:hover:bg-indigo-950/40 dark:hover:text-indigo-400"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                        )}

                        {confirmDeleteId === lec.id ? (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={deletingId === lec.id}
                              onClick={() => handleDelete(lec.id)}
                              className="cursor-pointer rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-bold text-white hover:bg-rose-700 disabled:opacity-50"
                            >
                              {deletingId === lec.id ? 'بيمسح…' : 'تأكيد'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="cursor-pointer rounded-lg bg-slate-100 px-2 py-1 text-xs font-semibold text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300"
                            >
                              إلغاء
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              if (lec.driveAudioFileId || lec.driveSlidesFileId) {
                                setAlsoDeleteDriveCopy(true);
                                setDriveDeleteTarget(lec);
                              } else {
                                setConfirmDeleteId(lec.id);
                              }
                            }}
                            aria-label="حذف المحاضرة"
                            className="cursor-pointer rounded-lg p-1.5 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/40 dark:hover:text-rose-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>

                      {lec.status === 'processing' && !isOrphanedProcessing(lec) && (
                        <div
                          aria-hidden="true"
                          className="absolute right-2 bottom-0 left-2 h-0.5 overflow-hidden rounded-full bg-indigo-100 dark:bg-indigo-950"
                        >
                          <div
                            className="h-full bg-indigo-500 transition-all duration-300"
                            style={{ width: `${Math.max(4, Math.min(100, lec.progress || 0))}%` }}
                          />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </section>
      </div>

      {driveDeleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="drive-delete-title"
        >
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-xl dark:border-slate-700 dark:bg-slate-900">
            <h3
              id="drive-delete-title"
              className="text-base font-bold text-slate-900 dark:text-slate-50"
            >
              تأكيد حذف المحاضرة
            </h3>
            <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
              هل أنت متأكد من حذف محاضرة{' '}
              <strong className="text-slate-900 dark:text-slate-100">
                «{driveDeleteTarget.title}»
              </strong>
              ؟
            </p>
            <label className="mt-4 flex cursor-pointer items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50/70 p-3 text-xs leading-relaxed text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
              <input
                type="checkbox"
                checked={alsoDeleteDriveCopy}
                onChange={(e) => setAlsoDeleteDriveCopy(e.target.checked)}
                className="mt-0.5 h-4 w-4 accent-rose-600"
              />
              <span>
                احذف تلقائياً ملفات المحاضرة المحفوظة في{' '}
                <strong>Google Drive الخاص بك</strong>
                {(() => {
                  const items = [
                    driveDeleteTarget.driveAudioFileId
                      ? `الصوت/الفيديو${driveDeleteTarget.driveAudioName ? ` (${driveDeleteTarget.driveAudioName})` : ''}`
                      : '',
                    driveDeleteTarget.driveSlidesFileId
                      ? `السلايدات${driveDeleteTarget.driveSlidesName ? ` (${driveDeleteTarget.driveSlidesName})` : ''}`
                      : '',
                  ].filter(Boolean);
                  return items.length ? `: ${items.join(' + ')}` : '';
                })()}
                .
                <span className="mt-0.5 block opacity-80">
                  لو شيلت العلامة، الملفات هتفضل محفوظة في Google Drive بتاعك.
                </span>
              </span>
            </label>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={deletingId === driveDeleteTarget.id}
                onClick={() => {
                  setDriveDeleteTarget(null);
                  setAlsoDeleteDriveCopy(true);
                }}
                className="cursor-pointer rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                إلغاء
              </button>
              <button
                type="button"
                disabled={deletingId === driveDeleteTarget.id}
                onClick={() =>
                  handleDelete(driveDeleteTarget.id, {
                    driveFileIds: [
                      driveDeleteTarget.driveAudioFileId,
                      driveDeleteTarget.driveSlidesFileId,
                    ].filter((fid): fid is string => Boolean(fid)),
                    deleteFromDrive: alsoDeleteDriveCopy,
                  })
                }
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white hover:bg-rose-700 disabled:opacity-50"
              >
                {deletingId === driveDeleteTarget.id && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                )}
                تأكيد الحذف
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Warning modal when user refuses/fails Drive connect right before uploading */}
      {driveSkipConfirmOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          onClick={() => setDriveSkipConfirmOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-amber-200 bg-white p-5 shadow-2xl dark:border-amber-800/70 dark:bg-slate-900"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">
                <AlertTriangle className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  Google Drive مش مربوط — الملفات مش هتتحفظ
                </h3>
                <p className="mt-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                  لو كمّلت الرفع من غير ربط Google Drive، الملفات الأصلية (الصوت والسلايدات) <strong>مش هتتحفظ في حسابك على Drive</strong>، وممكن تضيع بعد إعادة تشغيل السيرفر أو لو فتحت من جهاز تاني.
                </p>
                {driveConnectWarnMsg && (
                  <p className="mt-2 rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                    {driveConnectWarnMsg}
                  </p>
                )}
              </div>
            </div>
            <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setDriveSkipConfirmOpen(false)}
                className="cursor-pointer rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                إلغاء
              </button>
              <button
                type="button"
                onClick={() => {
                  setDriveSkipConfirmOpen(false);
                  void performLectureUpload({ skipDrive: true });
                }}
                className="cursor-pointer rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-bold text-amber-900 hover:bg-amber-100 dark:border-amber-700/70 dark:bg-amber-950/40 dark:text-amber-200"
              >
                كمّل بدون حفظ في Drive
              </button>
              <button
                type="button"
                disabled={driveRetryBusy}
                onClick={async () => {
                  if (!user?.uid || driveRetryBusy) return;
                  setDriveRetryBusy(true);
                  try {
                    const freshToken = await connectGoogleDrive(user.email);
                    setDriveConnected(hasDriveAccessToken(user.uid));
                    setDriveSkipConfirmOpen(false);
                    await performLectureUpload({ tokenOverride: freshToken });
                  } catch (err) {
                    setDriveConnectWarnMsg(formatDriveAuthError(err));
                  } finally {
                    setDriveRetryBusy(false);
                  }
                }}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {driveRetryBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Cloud className="h-3.5 w-3.5" />
                )}
                {driveRetryBusy ? 'جاري الربط…' : 'ربط Drive والرفع'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Reconnect-and-resume modal when Drive token expires mid-upload or mid-sync */}
      {driveReconnectState && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-2xl border border-rose-200 bg-white p-5 shadow-2xl dark:border-rose-800/70 dark:bg-slate-900">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300">
                <AlertCircle className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  انتهى تصريح Google Drive
                </h3>
                <p className="mt-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                  {driveReconnectState.message}
                </p>
              </div>
            </div>
            <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                disabled={driveReconnectBusy}
                onClick={() => {
                  const targetLectureId = driveReconnectState.lectureId;
                  const mode = driveReconnectState.mode;
                  const pausedBeforeProcessing = Boolean(driveReconnectState.startProcessingAfter);
                  setDriveReconnectState(null);
                  if (mode === 'upload' && pausedBeforeProcessing) {
                    showMoveToast('تم إيقاف بدء المعالجة لأن الملفات لسه ما اتحفظتش في Drive.');
                  } else if (mode === 'upload' && targetLectureId) {
                    showMoveToast('الملفات لسه ما اتحفظتش في Drive — تقدر تحفظها من زرار «مزامنة الكل».');
                    onOpenLecture(targetLectureId);
                  }
                }}
                className="cursor-pointer rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                {driveReconnectState.mode === 'upload' && !driveReconnectState.startProcessingAfter
                  ? 'افتح المحاضرة (لسه مش محفوظة)'
                  : 'لاحقاً'}
              </button>
              <button
                type="button"
                disabled={driveReconnectBusy}
                onClick={handleReconnectAndResume}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {driveReconnectBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                إعادة الربط وإكمال الحفظ
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Hidden pickers for re-uploading missing audio or slides directly to the same lecture */}
      <input
        ref={reuploadAudioInputRef}
        type="file"
        accept="audio/*,video/*,.mp3,.wav,.m4a,.ogg,.webm,.aac,.flac,.mp4,.mov,.mkv,.avi,.m4v"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          const target = reuploadTargetRef.current;
          reuploadTargetRef.current = null;
          if (file && target && target.kind === 'audio') {
            void handleReuploadMissingFile(target.lec, 'audio', file);
          }
          e.target.value = '';
        }}
      />
      <input
        ref={reuploadSlidesInputRef}
        type="file"
        accept="application/pdf,.pdf,.ppt,.pptx,.pps,.ppsx,.pot,.potx,.pptm,.ppsm,.potm"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          const target = reuploadTargetRef.current;
          reuploadTargetRef.current = null;
          if (file && target && target.kind === 'slides') {
            void handleReuploadMissingFile(target.lec, 'slides', file);
          }
          e.target.value = '';
        }}
      />
    </div>
  );
}
