import { startTransition, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { User } from 'firebase/auth';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  AlertTriangle,
  ArrowRight,
  BookOpenText,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Cloud,
  Copy,
  Download,
  FileText,
  Film,
  Keyboard,
  Languages,
  LayoutGrid,
  Lightbulb,
  Link2,
  ListChecks,
  Loader2,
  PanelLeft,
  Pencil,
  PencilLine,
  Printer,
  RefreshCw,
  Search,
  Share2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Star,
  UploadCloud,
  X,
} from 'lucide-react';
import {
  deleteSharedLectureFromCloud,
  getCloudLectureDetail,
  getCloudLectureDriveMeta,
  loadCloudImportantOverrides,
  loadCloudSlideNotes,
  loadCloudSlideOverrides,
  saveCloudImportantOverrides,
  saveCloudLecture,
  saveCloudLectureDriveAudio,
  saveCloudLectureDriveSlides,
  saveCloudSlideNote,
  saveCloudSlideOverrides,
  saveCloudStudyKit,
  saveCloudSummaries,
  saveSharedLectureToCloud,
  updateCloudLectureMeta,
} from '../lib/cloudStore';
import { attachAudioChunked, reprocessVideoChunked } from '../lib/chunkUpload';
import {
  connectGoogleDrive,
  getDriveAccessToken,
  getIdTokenHeader,
  hasDriveAccessToken,
  subscribeDriveTokenChange,
} from '../lib/firebase';
import {
  DriveAuthError,
  downloadAudioFromDrive,
  downloadSlidesFromDrive,
  uploadAudioBlobToDrive,
  uploadSlidesBlobToDrive,
} from '../lib/googleDrive';
import {
  buildLecturePlainText,
  buildShareSummary,
  buildTranscriptBySlideText,
  downloadLectureMarkdown,
} from '../lib/exportMarkdown';
import {
  cacheCompactAudioFromUrl,
  cacheSlidesFromUrl,
  getLocalAudio,
  getLocalSlides,
  saveLocalAudio,
  saveLocalSlides,
} from '../lib/localMediaCache';
import { formatTime, loadPdfDocument } from '../lib/pdf';
import {
  findHighlightRanges,
  matchesSmartTokens,
  tokenizeSearchQuery,
} from '../lib/smartSearch';
import type { Theme } from '../lib/theme';
import type {
  AnalyzedSegment,
  ExtractionQuality,
  LectureDetail,
  LectureResult,
  SlideSummary,
  StudyKit,
} from '../types/lecture';
import { AudioTimelineBar } from './AudioTimelineBar';
import { PptSlideView } from './PptSlideView';
import { QualityBadgeBar } from './QualityBadgeBar';
import { SlideCanvas } from './SlideCanvas';
import { SlideNoteBox } from './SlideNoteBox';
import { StudyBookletPrint } from './StudyBookletPrint';
import { StudyKitPanel } from './StudyKitPanel';
import { ThemeToggle } from './ThemeToggle';

interface LectureViewerProps {
  lectureId: string;
  user: User | null;
  initialSlide?: number | null;
  initialTime?: number | null;
  theme: Theme;
  onToggleTheme: () => void;
  onBack: () => void;
}

type ViewMode = 'both' | 'summary' | 'transcript';
type LayoutMode = 'stage' | 'cards';

const PLAYBACK_RATES = [1, 1.25, 1.5, 2];

interface SegmentRun {
  items: { seg: AnalyzedSegment; index: number }[];
}

export function LectureViewer({
  lectureId,
  user,
  initialSlide,
  initialTime,
  theme,
  onToggleTheme,
  onBack,
}: LectureViewerProps) {
  const [lecture, setLecture] = useState<LectureDetail | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [savingTitle, setSavingTitle] = useState(false);
  const [suggestingTitle, setSuggestingTitle] = useState(false);
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState('');
  const [shareLinkCopied, setShareLinkCopied] = useState(false);

  // Study controls
  const [viewMode, setViewMode] = useState<ViewMode>('both');
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('stage');
  const [currentSlide, setCurrentSlide] = useState<number>(() =>
    initialSlide && initialSlide >= 1 ? initialSlide : 1
  );
  const [stageTranscriptScope, setStageTranscriptScope] = useState<'slide' | 'all'>('slide');
  const [editAlignment, setEditAlignment] = useState(false);
  const [markImportantMode, setMarkImportantMode] = useState(false);

  const [onlyImp, setOnlyImp] = useState(false);
  const [onlyExtra, setOnlyExtra] = useState(false);
  const [hideSide, setHideSide] = useState(false);
  const [follow, setFollow] = useState(true);
  const [fontSize, setFontSize] = useState(1.02);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchCursor, setSearchCursor] = useState(0);
  const [activeTopPanel, setActiveTopPanel] = useState<
    'quality' | 'overview' | 'studykit' | 'points' | null
  >(null);
  const [tocOpen, setTocOpen] = useState(true);
  const [mobileToolsOpen, setMobileToolsOpen] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [audioDuration, setAudioDuration] = useState(0);
  const [copied, setCopied] = useState(false);
  const [copiedTranscript, setCopiedTranscript] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [editMenuOpen, setEditMenuOpen] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const editMenuRef = useRef<HTMLDivElement | null>(null);

  const [slideNotes, setSlideNotes] = useState<Record<string, string>>({});
  const slideOverridesRef = useRef<Record<string, number>>({});
  const importantOverridesRef = useRef<Record<string, number>>({});

  const [localAudioUrl, setLocalAudioUrl] = useState<string | null>(null);
  const [attachingAudio, setAttachingAudio] = useState(false);
  const [attachProgress, setAttachProgress] = useState<number | null>(null);
  const [attachLabel, setAttachLabel] = useState('');
  const [attachError, setAttachError] = useState('');
  const attachInputRef = useRef<HTMLInputElement | null>(null);
  const [reuploadingVideo, setReuploadingVideo] = useState(false);
  const [reuploadProgress, setReuploadProgress] = useState<number | null>(null);
  const [reuploadLabel, setReuploadLabel] = useState('');
  const [reuploadError, setReuploadError] = useState('');
  const reuploadVideoInputRef = useRef<HTMLInputElement | null>(null);
  const [printBookletActive, setPrintBookletActive] = useState(false);

  const [generatingSummaries, setGeneratingSummaries] = useState(false);
  const [summaryError, setSummaryError] = useState('');

  const [generatingKit, setGeneratingKit] = useState(false);
  const [kitError, setKitError] = useState('');

  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState('');

  const [realigning, setRealigning] = useState(false);
  const [realignError, setRealignError] = useState('');

  const [fixingTerms, setFixingTerms] = useState(false);
  const [fixTermsError, setFixTermsError] = useState('');

  const [shortcutToast, setShortcutToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const [activeIndex, setActiveIndex] = useState(-1);
  const [deepLinkApplied, setDeepLinkApplied] = useState(false);
  const [audioError, setAudioError] = useState(false);
  const [audioReloadKey, setAudioReloadKey] = useState(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioRetriedRef = useRef(false);
  const pendingSeekRef = useRef<number | null>(null);
  const segRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const stageTranscriptScrollRef = useRef<HTMLDivElement | null>(null);
  const timelineUpdaterRef = useRef<((time: number) => void) | null>(null);
  const activeIndexRef = useRef(-1);
  const currentSlideRef = useRef(currentSlide);
  const followRef = useRef(follow);
  const layoutModeRef = useRef<LayoutMode>('stage');
  const playbackRateRef = useRef<number>(1);
  const audioDurationRef = useRef<number>(0);
  const lastScrollAtRef = useRef<number>(0);
  const pendingScrollIdxRef = useRef<number | null>(null);
  const syncRafRef = useRef<number | null>(null);

  const [driveConnected, setDriveConnected] = useState<boolean>(() =>
    hasDriveAccessToken(user?.uid)
  );
  const [driveSyncState, setDriveSyncState] = useState<'idle' | 'uploading' | 'downloading'>('idle');
  const [driveProgress, setDriveProgress] = useState<number>(0);
  const [driveError, setDriveError] = useState<string>('');
  const driveMetaLoadedRef = useRef<string | null>(null);
  const localCacheCheckedRef = useRef<string | null>(null);
  const driveAutoUploadAttemptedRef = useRef<string | null>(null);
  const driveAutoDownloadAttemptedRef = useRef<string | null>(null);
  const driveObjectUrlRef = useRef<string | null>(null);

  const [localSlidesUrl, setLocalSlidesUrl] = useState<string | null>(null);
  const [driveSlidesSyncState, setDriveSlidesSyncState] = useState<'idle' | 'uploading' | 'downloading'>('idle');
  const [driveSlidesProgress, setDriveSlidesProgress] = useState<number>(0);
  const [driveSlidesError, setDriveSlidesError] = useState<string>('');
  const localSlidesCacheCheckedRef = useRef<string | null>(null);
  const driveSlidesAutoUploadAttemptedRef = useRef<string | null>(null);
  const driveSlidesAutoDownloadAttemptedRef = useRef<string | null>(null);
  const driveSlidesObjectUrlRef = useRef<string | null>(null);
  const attachSlidesInputRef = useRef<HTMLInputElement | null>(null);

  const [cloudSyncState, setCloudSyncState] = useState<'idle' | 'syncing' | 'synced' | 'error'>('idle');
  const [cloudSyncError, setCloudSyncError] = useState<string>('');
  const [cloudSyncCounts, setCloudSyncCounts] = useState<{
    segmentsSaved: number;
    summariesSaved: number;
    slideTextsSaved: number;
  } | null>(null);
  const cloudSyncedRef = useRef<string | null>(null);
  const cloudMetaLoadedRef = useRef<string | null>(null);
  const hasAudio = lecture?.result?.hasAudio !== false && lecture?.hasAudio !== false;
  const hasSlides = lecture?.result?.hasSlides !== false && lecture?.hasSlides !== false;
  const slidesSourceType = lecture?.result?.slidesSourceType || lecture?.slidesSourceType || 'pdf';
  const isVideoSlides = slidesSourceType === 'video';
  const isPptSlides = slidesSourceType === 'pptx' || slidesSourceType === 'ppt' || isVideoSlides;
  const isCloudOnly = Boolean(lecture?.fromCloud && !lecture?.mediaToken);
  const hasTranscriptSegments = Boolean(lecture?.result?.segments?.length);
  const hasServerAudioFile = hasAudio && !isCloudOnly && lecture?.hasAudioFile !== false && !audioError;
  const hasAudioFile = hasServerAudioFile || Boolean(localAudioUrl);
  const isTopics = (lecture?.result?.sectionMode || lecture?.sectionMode) === 'topics';
  const unitLabel = isTopics ? 'محور' : 'سلايد';
  const unitPlural = isTopics ? 'محاور' : 'سلايدات';

  const effectiveLayoutMode: LayoutMode = hasSlides ? layoutMode : 'cards';
  const effectiveViewMode: ViewMode =
    !hasAudio || (isCloudOnly && !hasTranscriptSegments) ? 'summary' : viewMode;

  const flashToast = useCallback((text: string) => {
    setShortcutToast(text);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setShortcutToast(null), 1300);
  }, []);

  const signedFileUrl = useCallback(
    (filename: string) => {
      const base = `/files/${encodeURIComponent(lectureId)}/${encodeURIComponent(filename)}`;
      if (lecture?.mediaToken && lecture?.mediaTokenExp) {
        return `${base}?t=${encodeURIComponent(lecture.mediaToken)}&exp=${encodeURIComponent(String(lecture.mediaTokenExp))}`;
      }
      return base;
    },
    [lectureId, lecture?.mediaToken, lecture?.mediaTokenExp]
  );

  const fetchLecture = useCallback(async () => {
    try {
      let authHdr = await getIdTokenHeader();
      let res = await fetch(`/api/lectures/${encodeURIComponent(lectureId)}`, {
        headers: authHdr,
      });
      if (res.status === 401) {
        authHdr = await getIdTokenHeader(true);
        res = await fetch(`/api/lectures/${encodeURIComponent(lectureId)}`, {
          headers: authHdr,
        });
      }
      if (!res.ok) {
        if (res.status === 404) {
          if (user?.uid) {
            const cloudDoc = await getCloudLectureDetail(user.uid, lectureId).catch(() => null);
            if (cloudDoc) {
              setReconnecting(false);
              setNotFound(false);
              setLecture(cloudDoc);
              document.title = `${cloudDoc.title} · ملخص المحاضرات`;
              return;
            }
          }
          setReconnecting(false);
          setNotFound(true);
          return;
        }
        // Transient server restart / 5xx / 429 — keep retrying instead of showing "deleted"
        setReconnecting(true);
        return;
      }
      const data = (await res.json()) as LectureDetail;
      setReconnecting(false);
      setNotFound(false);
      setLecture(data);
      document.title = `${data.title} · ملخص المحاضرات`;
      // Auto-sync finished lecture (metadata + summaries + sourceText + full transcript chunks) into Firestore.
      if (
        user?.uid &&
        data.status === 'done' &&
        data.result &&
        cloudSyncedRef.current !== `${data.id}:done`
      ) {
        cloudSyncedRef.current = `${data.id}:done`;
        setCloudSyncState('syncing');
        setCloudSyncError('');
        saveCloudLecture(user.uid, data)
          .then((counts) => {
            setCloudSyncState('synced');
            setCloudSyncCounts(counts);
            setLecture((prev) =>
              prev && prev.id === data.id
                ? {
                    ...prev,
                    hasTranscript: counts.segmentsSaved > 0 || prev.hasTranscript,
                  }
                : prev
            );
          })
          .catch((err) => {
            cloudSyncedRef.current = null;
            setCloudSyncState('error');
            setCloudSyncError(
              err instanceof Error && err.message.includes('permission')
                ? 'مرفوض من صلاحيات السحابة — تأكد من تسجيل الدخول بحسابك الموثّق.'
                : 'تعذّر حفظ التفريغ في السحابة — جرّب إعادة المحاولة.'
            );
          });
      }
    } catch {
      if (user?.uid) {
        const cloudDoc = await getCloudLectureDetail(user.uid, lectureId).catch(() => null);
        if (cloudDoc) {
          setReconnecting(false);
          setNotFound(false);
          setLecture(cloudDoc);
          document.title = `${cloudDoc.title} · ملخص المحاضرات`;
          return;
        }
      }
      // Network hiccup or server reboot — retry instead of declaring the lecture deleted
      setReconnecting(true);
    }
  }, [lectureId, user?.uid]);

  useEffect(() => {
    setLecture(null);
    setNotFound(false);
    setReconnecting(false);
    setPdfDoc(null);
    setActiveIndex(-1);
    setDeepLinkApplied(false);
    setSummaryError('');
    setKitError('');
    setAudioError(false);
    setAttachError('');
    setAttachProgress(null);
    setSlideNotes({});
    timelineUpdaterRef.current?.(0);
    activeIndexRef.current = -1;
    pendingScrollIdxRef.current = null;
    if (syncRafRef.current !== null) {
      cancelAnimationFrame(syncRafRef.current);
      syncRafRef.current = null;
    }
    setAudioDuration(0);
    setSearchCursor(0);
    setMarkImportantMode(false);
    slideOverridesRef.current = {};
    importantOverridesRef.current = {};
    cloudMetaLoadedRef.current = null;
    driveMetaLoadedRef.current = null;
    localCacheCheckedRef.current = null;
    driveAutoUploadAttemptedRef.current = null;
    driveAutoDownloadAttemptedRef.current = null;
    setDriveSyncState('idle');
    setDriveProgress(0);
    setDriveError('');
    localSlidesCacheCheckedRef.current = null;
    driveSlidesAutoUploadAttemptedRef.current = null;
    driveSlidesAutoDownloadAttemptedRef.current = null;
    setLocalSlidesUrl(null);
    setDriveSlidesSyncState('idle');
    setDriveSlidesProgress(0);
    setDriveSlidesError('');
    audioRetriedRef.current = false;
    pendingSeekRef.current = null;
    cloudSyncedRef.current = null;
    setCloudSyncState('idle');
    setCloudSyncError('');
    setCloudSyncCounts(null);
    setFixTermsError('');
    setCurrentSlide(initialSlide && initialSlide >= 1 ? initialSlide : 1);
    fetchLecture();
  }, [fetchLecture, initialSlide]);

  useEffect(() => {
    setDriveConnected(hasDriveAccessToken(user?.uid));
    return subscribeDriveTokenChange((connected) => {
      setDriveConnected(connected && hasDriveAccessToken(user?.uid));
    });
  }, [user?.uid]);

  // Load personal notes & manual segment-to-slide overrides once lecture is ready
  // Wait for the parent Firestore lecture doc to exist before reading subcollections
  // so Firestore's parentLectureOwnedBy rule never throws a race-condition permission error.
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !lecture.result) return;
    if (cloudMetaLoadedRef.current === lecture.id) return;

    const serverNotes = lecture.result.slideNotes || {};
    if (Object.keys(serverNotes).length > 0) {
      setSlideNotes((prev) => (Object.keys(prev).length > 0 ? prev : serverNotes));
    }

    if (!user?.uid) {
      cloudMetaLoadedRef.current = lecture.id;
      return;
    }

    const parentExistsInCloud =
      isCloudOnly || Boolean(lecture.fromCloud) || cloudSyncState === 'synced';
    if (!parentExistsInCloud) {
      return;
    }

    cloudMetaLoadedRef.current = lecture.id;
    Promise.all([
      loadCloudSlideNotes(user.uid, lecture.id).catch(() => ({} as Record<string, string>)),
      loadCloudSlideOverrides(user.uid, lecture.id).catch(() => ({} as Record<string, number>)),
      loadCloudImportantOverrides(user.uid, lecture.id).catch(() => ({} as Record<string, number>)),
    ]).then(([cloudNotes, cloudOverrides, cloudImportant]) => {
      if (Object.keys(cloudNotes).length > 0) {
        setSlideNotes((prev) => ({ ...cloudNotes, ...prev }));
      }
      if (Object.keys(cloudOverrides).length > 0 || Object.keys(cloudImportant).length > 0) {
        slideOverridesRef.current = cloudOverrides;
        importantOverridesRef.current = cloudImportant;
        setLecture((prev) => {
          if (!prev || !prev.result || !prev.result.segments.length) return prev;
          const maxS = Math.max(1, prev.result.slideCount || 1);
          let anyDiff = false;
          const nextSegs = prev.result.segments.map((seg, i) => {
            let updated = seg;
            const ov = cloudOverrides[String(i)];
            if (typeof ov === 'number' && ov >= 1 && ov <= maxS && ov !== updated.slide) {
              anyDiff = true;
              updated = { ...updated, slide: ov };
            }
            const impFlag = cloudImportant[String(i)];
            if (impFlag === 1 && !updated.important) {
              anyDiff = true;
              updated = { ...updated, important: true, userPinned: true, why: updated.why || 'حدّدتها بنفسك' };
            } else if (impFlag === 2 && updated.important) {
              anyDiff = true;
              const nextSeg = { ...updated, important: false };
              delete nextSeg.userPinned;
              delete nextSeg.why;
              updated = nextSeg;
            }
            return updated;
          });
          if (!anyDiff) return prev;
          return {
            ...prev,
            importantCount: nextSegs.filter((s) => s.important).length,
            result: { ...prev.result, segments: nextSegs },
          };
        });
      }
    });
  }, [lecture, user?.uid, isCloudOnly, cloudSyncState]);

  // Hydrate driveAudioFileId/driveAudioName and driveSlidesFileId/driveSlidesName from owner's Firestore record
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !user?.uid) return;
    if (lecture.driveAudioFileId && (!hasSlides || isPptSlides || lecture.driveSlidesFileId)) {
      driveMetaLoadedRef.current = lecture.id;
      return;
    }
    if (driveMetaLoadedRef.current === lecture.id) return;
    let active = true;
    getCloudLectureDriveMeta(user.uid, lecture.id)
      .then((meta) => {
        if (!active) return;
        driveMetaLoadedRef.current = lecture.id;
        if (meta.driveAudioFileId || meta.driveSlidesFileId) {
          setLecture((prev) =>
            prev && prev.id === lecture.id
              ? {
                  ...prev,
                  ...(meta.driveAudioFileId ? { driveAudioFileId: meta.driveAudioFileId } : {}),
                  ...(meta.driveAudioName ? { driveAudioName: meta.driveAudioName } : {}),
                  ...(meta.driveSlidesFileId ? { driveSlidesFileId: meta.driveSlidesFileId } : {}),
                  ...(meta.driveSlidesName ? { driveSlidesName: meta.driveSlidesName } : {}),
                }
              : prev
          );
        }
      })
      .catch(() => {
        if (active) driveMetaLoadedRef.current = lecture.id;
      });
    return () => {
      active = false;
    };
  }, [
    lecture?.id,
    lecture?.status,
    lecture?.driveAudioFileId,
    lecture?.driveSlidesFileId,
    hasSlides,
    isPptSlides,
    user?.uid,
  ]);

  // Automatically cache the compact server MP3 into persistent IndexedDB so restarts never force re-attaching.
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !hasAudio || !hasServerAudioFile) {
      return;
    }
    const url = signedFileUrl('audio.mp3');
    if (!url) return;
    const timer = window.setTimeout(() => {
      cacheCompactAudioFromUrl(lecture.id, url, `${lecture.title || 'audio'}.mp3`).catch(() => {});
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [lecture?.id, lecture?.status, lecture?.title, hasAudio, hasServerAudioFile, signedFileUrl]);

  // Fallback to browser IndexedDB cached audio when server file is missing, cloud-only, or fails playback.
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !hasAudio || (hasServerAudioFile && !audioError)) {
      return;
    }
    let active = true;
    let objectUrl: string | null = null;
    getLocalAudio(lecture.id).then((rec) => {
      if (!active) return;
      localCacheCheckedRef.current = lecture.id;
      if (!rec?.blob) return;
      objectUrl = URL.createObjectURL(rec.blob);
      setLocalAudioUrl(objectUrl);
    });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [lecture?.id, lecture?.status, hasAudio, hasServerAudioFile, audioError]);

  const handleSaveToDrive = useCallback(
    async (opts?: { silent?: boolean; blobOverride?: Blob }) => {
      if (!lecture || !user?.uid || !hasAudio) return;
      if (driveSyncState !== 'idle') return;
      setDriveError('');
      try {
        let token = getDriveAccessToken(user.uid);
        if (!token) {
          if (opts?.silent) return;
          token = await connectGoogleDrive(user.email);
        }
        setDriveSyncState('uploading');
        setDriveProgress(5);

        let audioBlob: Blob | null = opts?.blobOverride || null;
        if (!audioBlob) {
          const localRec = await getLocalAudio(lecture.id);
          if (localRec?.blob && (localRec.compact || !hasServerAudioFile)) {
            audioBlob = localRec.blob;
          } else if (hasServerAudioFile) {
            const url = signedFileUrl('audio.mp3');
            if (url) {
              const res = await fetch(url);
              if (res.ok) {
                const fetched = await res.blob();
                if (fetched.size > 0) {
                  audioBlob = fetched;
                  saveLocalAudio(lecture.id, fetched, `${lecture.title || 'audio'}.mp3`, {
                    compact: true,
                  }).catch(() => {});
                }
              }
            }
          }
          if (!audioBlob && localRec?.blob) {
            audioBlob = localRec.blob;
          }
        }
        if (!audioBlob || audioBlob.size === 0) {
          throw new Error('ملف الصوت مش متاح حالياً للرفع إلى Google Drive.');
        }

        const uploaded = await uploadAudioBlobToDrive({
          uid: user.uid,
          lectureId: lecture.id,
          title: lecture.title || 'lecture',
          blob: audioBlob,
          token,
          onProgress: (pct) => setDriveProgress(pct),
        });

        try {
          await saveCloudLectureDriveAudio(
            user.uid,
            lecture.id,
            uploaded.fileId,
            uploaded.fileName
          );
        } catch {
          // Ensure parent Firestore lecture document exists, then retry saving the Drive link.
          await saveCloudLecture(user.uid, lecture);
          await saveCloudLectureDriveAudio(
            user.uid,
            lecture.id,
            uploaded.fileId,
            uploaded.fileName
          );
        }

        setLecture((prev) =>
          prev && prev.id === lecture.id
            ? {
                ...prev,
                driveAudioFileId: uploaded.fileId,
                driveAudioName: uploaded.fileName,
              }
            : prev
        );
        if (!opts?.silent) {
          flashToast('تم حفظ الصوت في Google Drive الخاص بك');
        }
      } catch (err) {
        const code = (err as { code?: string })?.code || '';
        if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
          // User dismissed popup cleanly
        } else if (code === 'auth/popup-blocked') {
          if (!opts?.silent) {
            setDriveError('المتصفح منع نافذة Google Drive — اسمح بالنوافذ المنبثقة وجرب تاني.');
          }
        } else if (!opts?.silent || !(err instanceof DriveAuthError)) {
          setDriveError(
            err instanceof Error ? err.message : 'تعذّر حفظ الصوت في Google Drive.'
          );
        }
      } finally {
        setDriveSyncState('idle');
        setDriveProgress(0);
      }
    },
    [
      lecture,
      user?.uid,
      user?.email,
      hasAudio,
      driveSyncState,
      hasServerAudioFile,
      signedFileUrl,
      flashToast,
    ]
  );

  const handlePlayFromDrive = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!lecture?.driveAudioFileId || !user?.uid) return;
      if (driveSyncState !== 'idle') return;
      setDriveError('');
      try {
        let token = getDriveAccessToken(user.uid);
        if (!token) {
          if (opts?.silent) return;
          token = await connectGoogleDrive(user.email);
        }
        setDriveSyncState('downloading');
        setDriveProgress(25);
        const blob = await downloadAudioFromDrive(lecture.driveAudioFileId, user.uid, token);
        setDriveProgress(85);
        await saveLocalAudio(
          lecture.id,
          blob,
          lecture.driveAudioName || `${lecture.title || 'audio'}.mp3`,
          { compact: true }
        );
        if (driveObjectUrlRef.current) {
          URL.revokeObjectURL(driveObjectUrlRef.current);
        }
        const objectUrl = URL.createObjectURL(blob);
        driveObjectUrlRef.current = objectUrl;
        setLocalAudioUrl(objectUrl);
        if (!opts?.silent) {
          flashToast('تم تشغيل الصوت من Google Drive');
        }
      } catch (err) {
        const code = (err as { code?: string })?.code || '';
        if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
          // User dismissed popup cleanly
        } else if (code === 'auth/popup-blocked') {
          if (!opts?.silent) {
            setDriveError('المتصفح منع نافذة Google Drive — اسمح بالنوافذ المنبثقة وجرب تاني.');
          }
        } else if (!opts?.silent || !(err instanceof DriveAuthError)) {
          setDriveError(
            err instanceof Error ? err.message : 'تعذّر تحميل الصوت من Google Drive.'
          );
        }
      } finally {
        setDriveSyncState('idle');
        setDriveProgress(0);
      }
    },
    [lecture, user?.uid, user?.email, driveSyncState, flashToast]
  );

  // Auto-backup finished lecture audio into the signed-in user's own Google Drive once per session.
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !hasAudio || !user?.uid) return;
    if (!driveConnected || lecture.driveAudioFileId) return;
    if (driveMetaLoadedRef.current !== lecture.id) return;
    if (!hasServerAudioFile && !localAudioUrl) return;
    if (driveAutoUploadAttemptedRef.current === lecture.id) return;
    if (driveSyncState !== 'idle') return;
    driveAutoUploadAttemptedRef.current = lecture.id;
    const timer = window.setTimeout(() => {
      handleSaveToDrive({ silent: true }).catch(() => {});
    }, 2000);
    return () => window.clearTimeout(timer);
  }, [
    lecture?.id,
    lecture?.status,
    lecture?.driveAudioFileId,
    hasAudio,
    user?.uid,
    driveConnected,
    hasServerAudioFile,
    localAudioUrl,
    driveSyncState,
    handleSaveToDrive,
  ]);

  // Auto-restore from the user's Google Drive when audio isn't on server or cached locally.
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !hasAudio || !user?.uid) return;
    if (!lecture.driveAudioFileId || !driveConnected) return;
    if (hasServerAudioFile || localAudioUrl) return;
    if (localCacheCheckedRef.current !== lecture.id) return;
    if (driveAutoDownloadAttemptedRef.current === lecture.id) return;
    if (driveSyncState !== 'idle') return;
    driveAutoDownloadAttemptedRef.current = lecture.id;
    handlePlayFromDrive({ silent: true }).catch(() => {});
  }, [
    lecture?.id,
    lecture?.status,
    lecture?.driveAudioFileId,
    hasAudio,
    user?.uid,
    driveConnected,
    hasServerAudioFile,
    localAudioUrl,
    driveSyncState,
    handlePlayFromDrive,
  ]);

  // Cleanup localAudioUrl, localSlidesUrl & Drive object URLs when switching lectures
  useEffect(() => {
    return () => {
      if (driveObjectUrlRef.current) {
        URL.revokeObjectURL(driveObjectUrlRef.current);
        driveObjectUrlRef.current = null;
      }
      if (driveSlidesObjectUrlRef.current) {
        URL.revokeObjectURL(driveSlidesObjectUrlRef.current);
        driveSlidesObjectUrlRef.current = null;
      }
      setLocalAudioUrl(null);
      setLocalSlidesUrl(null);
    };
  }, [lectureId]);

  useEffect(() => {
    if (notFound) return;
    if (!reconnecting && (!lecture || lecture.status !== 'processing')) return;
    const timer = window.setTimeout(fetchLecture, reconnecting ? 3000 : 2500);
    return () => window.clearTimeout(timer);
  }, [lecture, reconnecting, notFound, fetchLecture]);

  // Cache server slides.pdf into IndexedDB automatically so slides survive container resets on this browser.
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !hasSlides || isPptSlides || isCloudOnly) return;
    const url = signedFileUrl('slides.pdf');
    if (!url) return;
    const timer = window.setTimeout(() => {
      cacheSlidesFromUrl(lecture.id, url, `${lecture.title || 'slides'}.pdf`).catch(() => {});
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [lecture?.id, lecture?.status, lecture?.title, hasSlides, isPptSlides, isCloudOnly, signedFileUrl]);

  // Fallback to IndexedDB cached slides PDF when lecture is cloud-only (or server file is gone).
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !hasSlides || isPptSlides || !isCloudOnly) return;
    let active = true;
    let objectUrl: string | null = null;
    getLocalSlides(lecture.id).then((rec) => {
      if (!active) return;
      localSlidesCacheCheckedRef.current = lecture.id;
      if (!rec?.blob) return;
      objectUrl = URL.createObjectURL(rec.blob);
      setLocalSlidesUrl(objectUrl);
    });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [lecture?.id, lecture?.status, hasSlides, isPptSlides, isCloudOnly]);

  const handleSaveSlidesToDrive = useCallback(
    async (opts?: { silent?: boolean; blobOverride?: Blob }) => {
      if (!lecture || !user?.uid || !hasSlides || isPptSlides) return;
      if (driveSlidesSyncState !== 'idle') return;
      setDriveSlidesError('');
      try {
        let token = getDriveAccessToken(user.uid);
        if (!token) {
          if (opts?.silent) return;
          token = await connectGoogleDrive(user.email);
        }
        setDriveSlidesSyncState('uploading');
        setDriveSlidesProgress(5);

        let pdfBlob: Blob | null = opts?.blobOverride || null;
        if (!pdfBlob) {
          const localRec = await getLocalSlides(lecture.id);
          if (localRec?.blob && localRec.blob.size > 0) {
            pdfBlob = localRec.blob;
          } else if (!isCloudOnly) {
            const url = signedFileUrl('slides.pdf');
            if (url) {
              const res = await fetch(url);
              if (res.ok) {
                const fetched = await res.blob();
                if (fetched.size > 0) {
                  pdfBlob = fetched;
                  saveLocalSlides(lecture.id, fetched, `${lecture.title || 'slides'}.pdf`).catch(() => {});
                }
              }
            }
          }
        }
        if (!pdfBlob || pdfBlob.size === 0) {
          throw new Error('ملف السلايدات (PDF) مش متاح حالياً للرفع إلى Google Drive.');
        }

        const uploaded = await uploadSlidesBlobToDrive({
          uid: user.uid,
          lectureId: lecture.id,
          title: lecture.title || 'slides',
          blob: pdfBlob,
          token,
          onProgress: (pct) => setDriveSlidesProgress(pct),
        });

        try {
          await saveCloudLectureDriveSlides(user.uid, lecture.id, uploaded.fileId, uploaded.fileName);
        } catch {
          await saveCloudLecture(user.uid, lecture);
          await saveCloudLectureDriveSlides(user.uid, lecture.id, uploaded.fileId, uploaded.fileName);
        }

        setLecture((prev) =>
          prev && prev.id === lecture.id
            ? {
                ...prev,
                driveSlidesFileId: uploaded.fileId,
                driveSlidesName: uploaded.fileName,
              }
            : prev
        );
        if (!opts?.silent) {
          flashToast('تم حفظ السلايدات في Google Drive الخاص بك');
        }
      } catch (err) {
        const code = (err as { code?: string })?.code || '';
        if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
          // User dismissed popup
        } else if (code === 'auth/popup-blocked') {
          if (!opts?.silent) {
            setDriveSlidesError('المتصفح منع نافذة Google Drive — اسمح بالنوافذ المنبثقة وجرب تاني.');
          }
        } else if (!opts?.silent || !(err instanceof DriveAuthError)) {
          setDriveSlidesError(
            err instanceof Error ? err.message : 'تعذّر حفظ السلايدات في Google Drive.'
          );
        }
      } finally {
        setDriveSlidesSyncState('idle');
        setDriveSlidesProgress(0);
      }
    },
    [lecture, user?.uid, user?.email, hasSlides, isPptSlides, isCloudOnly, driveSlidesSyncState, signedFileUrl, flashToast]
  );

  const handleLoadSlidesFromDrive = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!lecture?.driveSlidesFileId || !user?.uid) return;
      if (driveSlidesSyncState !== 'idle') return;
      setDriveSlidesError('');
      try {
        let token = getDriveAccessToken(user.uid);
        if (!token) {
          if (opts?.silent) return;
          token = await connectGoogleDrive(user.email);
        }
        setDriveSlidesSyncState('downloading');
        setDriveSlidesProgress(30);
        const blob = await downloadSlidesFromDrive(lecture.driveSlidesFileId, user.uid, token);
        setDriveSlidesProgress(85);
        await saveLocalSlides(
          lecture.id,
          blob,
          lecture.driveSlidesName || `${lecture.title || 'slides'}.pdf`
        );
        if (driveSlidesObjectUrlRef.current) {
          URL.revokeObjectURL(driveSlidesObjectUrlRef.current);
        }
        const objectUrl = URL.createObjectURL(blob);
        driveSlidesObjectUrlRef.current = objectUrl;
        setLocalSlidesUrl(objectUrl);
        if (!opts?.silent) {
          flashToast('تم تحميل السلايدات من Google Drive');
        }
      } catch (err) {
        const code = (err as { code?: string })?.code || '';
        if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
          // User dismissed popup
        } else if (code === 'auth/popup-blocked') {
          if (!opts?.silent) {
            setDriveSlidesError('المتصفح منع نافذة Google Drive — اسمح بالنوافذ المنبثقة وجرب تاني.');
          }
        } else if (!opts?.silent || !(err instanceof DriveAuthError)) {
          setDriveSlidesError(
            err instanceof Error ? err.message : 'تعذّر تحميل السلايدات من Google Drive.'
          );
        }
      } finally {
        setDriveSlidesSyncState('idle');
        setDriveSlidesProgress(0);
      }
    },
    [lecture, user?.uid, user?.email, driveSlidesSyncState, flashToast]
  );

  const handleAttachSlidesFile = useCallback(
    async (file: File | null) => {
      if (!file || !lecture) return;
      if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
        setDriveSlidesError('من فضلك اختر ملف PDF للسلايدات.');
        return;
      }
      setDriveSlidesError('');
      try {
        await saveLocalSlides(lecture.id, file, file.name);
        if (driveSlidesObjectUrlRef.current) {
          URL.revokeObjectURL(driveSlidesObjectUrlRef.current);
        }
        const objectUrl = URL.createObjectURL(file);
        driveSlidesObjectUrlRef.current = objectUrl;
        setLocalSlidesUrl(objectUrl);
        flashToast('تم إرفاق السلايدات وحفظها على المتصفح');
        if (user?.uid && hasDriveAccessToken(user.uid)) {
          handleSaveSlidesToDrive({ silent: true, blobOverride: file }).catch(() => {});
        }
      } catch {
        setDriveSlidesError('تعذّر قراءة ملف السلايدات المرفق.');
      }
    },
    [lecture, user?.uid, flashToast, handleSaveSlidesToDrive]
  );

  // Auto-backup PDF slides to the user's own Google Drive when Drive is connected.
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !hasSlides || isPptSlides || !user?.uid) return;
    if (!driveConnected || lecture.driveSlidesFileId) return;
    if (driveMetaLoadedRef.current !== lecture.id) return;
    if (isCloudOnly && !localSlidesUrl) return;
    if (driveSlidesAutoUploadAttemptedRef.current === lecture.id) return;
    if (driveSlidesSyncState !== 'idle') return;
    driveSlidesAutoUploadAttemptedRef.current = lecture.id;
    const timer = window.setTimeout(() => {
      handleSaveSlidesToDrive({ silent: true }).catch(() => {});
    }, 2800);
    return () => window.clearTimeout(timer);
  }, [
    lecture?.id,
    lecture?.status,
    lecture?.driveSlidesFileId,
    hasSlides,
    isPptSlides,
    isCloudOnly,
    localSlidesUrl,
    user?.uid,
    driveConnected,
    driveSlidesSyncState,
    handleSaveSlidesToDrive,
  ]);

  // Auto-restore PDF slides from the user's Google Drive when missing on server & browser cache.
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !hasSlides || isPptSlides || !user?.uid) return;
    if (!isCloudOnly || !lecture.driveSlidesFileId || !driveConnected) return;
    if (localSlidesUrl || localSlidesCacheCheckedRef.current !== lecture.id) return;
    if (driveSlidesAutoDownloadAttemptedRef.current === lecture.id) return;
    if (driveSlidesSyncState !== 'idle') return;
    driveSlidesAutoDownloadAttemptedRef.current = lecture.id;
    handleLoadSlidesFromDrive({ silent: true }).catch(() => {});
  }, [
    lecture?.id,
    lecture?.status,
    lecture?.driveSlidesFileId,
    hasSlides,
    isPptSlides,
    isCloudOnly,
    localSlidesUrl,
    user?.uid,
    driveConnected,
    driveSlidesSyncState,
    handleLoadSlidesFromDrive,
  ]);

  // Load PDF from server when available, or from IndexedDB/Drive blob URL on cloud-only lectures.
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !hasSlides || isPptSlides) return;
    const pdfUrl = isCloudOnly ? localSlidesUrl : signedFileUrl('slides.pdf');
    if (!pdfUrl) return;
    let active = true;
    let cleanupPdf: (() => Promise<void>) | null = null;
    loadPdfDocument(pdfUrl)
      .then(({ pdf, destroy }) => {
        if (!active) {
          destroy().catch(() => {});
          return;
        }
        cleanupPdf = destroy;
        setPdfDoc(pdf);
      })
      .catch(() => {
        // leave slides area graceful if PDF cannot load
      });
    return () => {
      active = false;
      cleanupPdf?.().catch(() => {});
    };
  }, [lecture?.status, hasSlides, isPptSlides, isCloudOnly, localSlidesUrl, signedFileUrl]);

  // Apply deep link from global search (?slide=N&t=SECONDS)
  useEffect(() => {
    if (deepLinkApplied || !lecture || lecture.status !== 'done') return;
    if (!initialSlide && typeof initialTime !== 'number') {
      setDeepLinkApplied(true);
      return;
    }
    const timer = window.setTimeout(() => {
      if (initialSlide) {
        setCurrentSlide(initialSlide);
        const el = document.getElementById(`s${initialSlide}`);
        el?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      }
      if (hasAudio && typeof initialTime === 'number' && audioRef.current) {
        audioRef.current.currentTime = initialTime;
      }
      setDeepLinkApplied(true);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [deepLinkApplied, lecture, initialSlide, initialTime, hasAudio]);

  // Keyboard shortcuts for audio playback (Space, ArrowLeft/Right ±5s, M mute, [ / ] speed)
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !hasAudio) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const audio = audioRef.current;
      if (!audio) return;

      if (e.code === 'Space') {
        e.preventDefault();
        if (audio.paused) {
          audio.play().catch(() => {});
          flashToast('تشغيل');
        } else {
          audio.pause();
          flashToast('إيقاف مؤقت');
        }
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        audio.currentTime = Math.max(0, audio.currentTime - 5);
        flashToast('ترجيع 5 ثواني');
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        const maxDur = Number.isFinite(audio.duration) ? audio.duration : Infinity;
        audio.currentTime = Math.min(maxDur, audio.currentTime + 5);
        flashToast('تقديم 5 ثواني');
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        audio.muted = !audio.muted;
        flashToast(audio.muted ? 'كتم الصوت' : 'تشغيل الصوت');
      } else if (e.key === '[') {
        e.preventDefault();
        const curIdx = PLAYBACK_RATES.indexOf(playbackRateRef.current);
        const safeIdx = curIdx === -1 ? 0 : curIdx;
        const next = PLAYBACK_RATES[Math.max(0, safeIdx - 1)];
        applyPlaybackRate(next, true);
      } else if (e.key === ']') {
        e.preventDefault();
        const curIdx = PLAYBACK_RATES.indexOf(playbackRateRef.current);
        const safeIdx = curIdx === -1 ? 0 : curIdx;
        const next = PLAYBACK_RATES[Math.min(PLAYBACK_RATES.length - 1, safeIdx + 1)];
        applyPlaybackRate(next, true);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, [lecture, hasAudio, flashToast]);

  useEffect(() => {
    if (!exportMenuOpen && !editMenuOpen) return;
    function handlePointerDown(e: MouseEvent) {
      const target = e.target as Node;
      if (exportMenuOpen && exportMenuRef.current && !exportMenuRef.current.contains(target)) {
        setExportMenuOpen(false);
      }
      if (editMenuOpen && editMenuRef.current && !editMenuRef.current.contains(target)) {
        setEditMenuOpen(false);
      }
    }
    function handleEsc(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setExportMenuOpen(false);
        setEditMenuOpen(false);
      }
    }
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [exportMenuOpen, editMenuOpen]);

  const segments = lecture?.result?.segments ?? [];
  const slideCount = Math.max(1, lecture?.result?.slideCount ?? 1);
  const slideSummaries = lecture?.result?.slideSummaries ?? [];
  const overview = lecture?.result?.overview ?? '';
  const studyKit = lecture?.result?.studyKit ?? null;
  const durationSec = lecture?.result?.duration ?? 0;

  const summaryBySlide = useMemo(() => {
    const map = new Map<number, SlideSummary>();
    for (const s of slideSummaries) {
      map.set(s.slide, s);
    }
    return map;
  }, [slideSummaries]);

  const dominantDir = useMemo<'rtl' | 'ltr'>(() => {
    if (!segments.length) return 'rtl';
    const joined = segments.map((s) => s.text).join(' ');
    const ar = (joined.match(/[\u0600-\u06FF]/g) || []).length;
    const lat = (joined.match(/[A-Za-z]/g) || []).length;
    return ar >= lat ? 'rtl' : 'ltr';
  }, [segments]);

  const lowRatio = useMemo(() => {
    if (!segments.length) return 0;
    return segments.filter((s) => s.low).length / segments.length;
  }, [segments]);

  const importantItems = useMemo(
    () => segments.map((seg, index) => ({ seg, index })).filter((x) => x.seg.important),
    [segments]
  );

  const slideAssets = lecture?.result?.slideAssets ?? [];

  const slideAssetBySlide = useMemo(() => {
    const map = new Map<number, { title?: string; text: string }>();
    for (const a of slideAssets) {
      map.set(a.slide, { title: a.title, text: a.text });
    }
    return map;
  }, [slideAssets]);

  const searchTokens = useMemo(() => tokenizeSearchQuery(searchQuery), [searchQuery]);
  const normalizedQuery = searchTokens.join(' ');
  const lastAutoJumpQueryRef = useRef<string>('');

  const searchMatches = useMemo(() => {
    if (!searchTokens.length) return [];
    const matches: {
      segIndex: number;
      slide: number;
      start: number;
      source: 'segment' | 'slide';
    }[] = [];
    const matchedSlides = new Set<number>();

    segments.forEach((seg, segIndex) => {
      const hay = seg.why ? `${seg.text} ${seg.why}` : seg.text;
      if (matchesSmartTokens(hay, searchTokens)) {
        const slideNum = Math.min(Math.max(seg.slide, 1), slideCount);
        matchedSlides.add(slideNum);
        matches.push({ segIndex, slide: slideNum, start: seg.start, source: 'segment' });
      }
    });

    for (let s = 1; s <= slideCount; s++) {
      if (matchedSlides.has(s)) continue;
      const summary = summaryBySlide.get(s);
      const asset = slideAssetBySlide.get(s);
      const slideHay = [
        asset?.title || '',
        asset?.text || '',
        summary?.title || '',
        summary?.takeaway || '',
        summary?.examTip || '',
        ...(summary?.keyTerms || []),
        ...(summary?.bullets || []),
      ]
        .filter(Boolean)
        .join(' ');
      if (slideHay && matchesSmartTokens(slideHay, searchTokens)) {
        const firstSeg = segments.find((seg) => Math.min(Math.max(seg.slide, 1), slideCount) === s);
        matches.push({ segIndex: -1, slide: s, start: firstSeg?.start ?? 0, source: 'slide' });
      }
    }

    matches.sort((a, b) => (a.slide !== b.slide ? a.slide - b.slide : a.segIndex - b.segIndex));
    return matches;
  }, [segments, searchTokens, slideCount, summaryBySlide, slideAssetBySlide]);

  useEffect(() => {
    setSearchCursor(0);
    if (!normalizedQuery) {
      lastAutoJumpQueryRef.current = '';
      return;
    }
    if (!searchMatches.length || lastAutoJumpQueryRef.current === normalizedQuery) return;
    lastAutoJumpQueryRef.current = normalizedQuery;
    const alreadyOnMatch = searchMatches.some((m) => m.slide === currentSlide);
    if (!alreadyOnMatch) {
      const first = searchMatches[0];
      setCurrentSlide(first.slide);
      if (first.segIndex >= 0) {
        window.setTimeout(() => {
          segRefs.current[first.segIndex]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }, 80);
      }
    }
  }, [normalizedQuery, searchMatches, currentSlide]);

  const activeSearchSegIndex = searchMatches.length
    ? searchMatches[Math.min(searchCursor, searchMatches.length - 1)]?.segIndex ?? -1
    : -1;

  const renderHighlighted = useCallback(
    (text: string, isCurrentMatch: boolean) => {
      if (!searchTokens.length || !text) return text;
      const ranges = findHighlightRanges(text, searchTokens);
      if (!ranges.length) return text;

      const nodes: ReactNode[] = [];
      let cursor = 0;
      ranges.forEach((r, idx) => {
        if (r.start > cursor) {
          nodes.push(text.slice(cursor, r.start));
        }
        nodes.push(
          <mark
            key={`${r.start}-${idx}`}
            className={`rounded px-0.5 text-slate-950 ${
              isCurrentMatch
                ? 'bg-amber-400 ring-2 ring-amber-600/70'
                : 'bg-amber-200/90 dark:bg-amber-400/60'
            }`}
          >
            {text.slice(r.start, r.end)}
          </mark>
        );
        cursor = r.end;
      });
      if (cursor < text.length) {
        nodes.push(text.slice(cursor));
      }
      return nodes;
    },
    [searchTokens]
  );

  const jumpToSearchMatch = useCallback(
    (nextIdx: number) => {
      if (!searchMatches.length) return;
      const wrapped = (nextIdx + searchMatches.length) % searchMatches.length;
      setSearchCursor(wrapped);
      const m = searchMatches[wrapped];
      setCurrentSlide(m.slide);
      if (m.segIndex >= 0) {
        window.setTimeout(() => {
          segRefs.current[m.segIndex]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }, 60);
      }
    },
    [searchMatches]
  );

  const slideGroups = useMemo(() => {
    const bySlide: { seg: AnalyzedSegment; index: number }[][] = Array.from(
      { length: slideCount },
      () => []
    );
    segments.forEach((seg, index) => {
      const k = Math.min(Math.max(seg.slide, 1), slideCount) - 1;
      if (bySlide[k]) bySlide[k].push({ seg, index });
    });

    return bySlide.map((entries, k) => {
      const slideNumber = k + 1;
      const runs: SegmentRun[] = [];
      let prevIdx = -2;
      for (const entry of entries) {
        if (entry.index !== prevIdx + 1) {
          runs.push({ items: [entry] });
        } else {
          runs[runs.length - 1].items.push(entry);
        }
        prevIdx = entry.index;
      }

      const summary = summaryBySlide.get(slideNumber) || null;
      const asset = slideAssetBySlide.get(slideNumber) || null;
      const hasImp = entries.some((e) => e.seg.important) || Boolean(summary?.examTip);
      const hasExtra = entries.some((e) => e.seg.kind === 'extra');
      const hasSegMatch = searchTokens.length
        ? entries.some((e) =>
            matchesSmartTokens(e.seg.why ? `${e.seg.text} ${e.seg.why}` : e.seg.text, searchTokens)
          )
        : true;
      const hasSlideMetaMatch = searchTokens.length
        ? matchesSmartTokens(
            [
              asset?.title || '',
              asset?.text || '',
              summary?.title || '',
              summary?.takeaway || '',
              summary?.examTip || '',
              ...(summary?.keyTerms || []),
              ...(summary?.bullets || []),
            ]
              .filter(Boolean)
              .join(' '),
            searchTokens
          )
        : true;
      const hasMatch = searchTokens.length ? hasSegMatch || hasSlideMetaMatch : true;

      return {
        slideNumber,
        entries,
        runs,
        summary,
        firstTime: entries[0]?.seg.start ?? null,
        hasImp,
        hasExtra,
        hasMatch,
        hasSegMatch,
      };
    });
  }, [segments, slideCount, summaryBySlide, slideAssetBySlide, searchTokens]);

  const applyDomActiveHighlight = useCallback((prevIdx: number, nextIdx: number) => {
    if (prevIdx >= 0 && prevIdx !== nextIdx) {
      const prevEl = segRefs.current[prevIdx];
      if (prevEl) {
        prevEl.classList.remove('ring-2', 'ring-amber-500', 'bg-sky-200/80', 'dark:bg-sky-700/60');
      }
    }
    if (nextIdx >= 0) {
      const nextEl = segRefs.current[nextIdx];
      if (nextEl) {
        if (nextEl.dataset.segImp === '1') {
          nextEl.classList.remove('bg-sky-200/80', 'dark:bg-sky-700/60');
          nextEl.classList.add('ring-2', 'ring-amber-500');
        } else {
          nextEl.classList.remove('ring-2', 'ring-amber-500');
          nextEl.classList.add('bg-sky-200/80', 'dark:bg-sky-700/60');
        }
      }
    }
  }, []);

  const scrollSegmentSmart = useCallback((idx: number) => {
    const el = segRefs.current[idx];
    if (!el) return;
    const now = performance.now();
    const rapidScroll = now - lastScrollAtRef.current < 420;
    const fastRate = playbackRateRef.current >= 1.5;

    if (layoutModeRef.current === 'stage') {
      const container = stageTranscriptScrollRef.current;
      if (container && container.contains(el)) {
        const cRect = container.getBoundingClientRect();
        const eRect = el.getBoundingClientRect();
        const topPad = Math.min(72, cRect.height * 0.18);
        const bottomPad = Math.min(96, cRect.height * 0.28);
        const comfortablyVisible =
          eRect.top >= cRect.top + topPad && eRect.bottom <= cRect.bottom - bottomPad;
        if (!comfortablyVisible) {
          const anchor = fastRate ? 0.3 : 0.35;
          const dist = Math.abs(eRect.top - (cRect.top + cRect.height * anchor));
          const targetTop =
            container.scrollTop + (eRect.top - cRect.top) - cRect.height * anchor;
          lastScrollAtRef.current = now;
          container.scrollTo({
            top: Math.max(0, targetTop),
            behavior: fastRate || rapidScroll || dist > cRect.height * 0.9 ? 'auto' : 'smooth',
          });
        }
        return;
      }
    }
    const eRect = el.getBoundingClientRect();
    const vh = window.innerHeight || 800;
    const topPad = Math.min(120, vh * 0.16);
    const bottomPad = Math.min(160, vh * 0.26);
    if (eRect.top < topPad || eRect.bottom > vh - bottomPad) {
      const anchor = fastRate ? 0.32 : 0.42;
      const dist = Math.abs(eRect.top - vh * anchor);
      lastScrollAtRef.current = now;
      window.scrollTo({
        top: Math.max(0, window.scrollY + eRect.top - vh * anchor),
        behavior: fastRate || rapidScroll || dist > vh * 0.9 ? 'auto' : 'smooth',
      });
    }
  }, []);

  useEffect(() => {
    activeIndexRef.current = activeIndex;
  }, [activeIndex]);

  useEffect(() => {
    currentSlideRef.current = currentSlide;
  }, [currentSlide]);

  useEffect(() => {
    followRef.current = follow;
  }, [follow]);

  useEffect(() => {
    layoutModeRef.current = effectiveLayoutMode;
  }, [effectiveLayoutMode]);

  useEffect(() => {
    audioDurationRef.current = audioDuration;
  }, [audioDuration]);

  useEffect(() => {
    const target = pendingScrollIdxRef.current;
    if (target === null || target !== activeIndex) return;
    const raf = requestAnimationFrame(() => {
      if (pendingScrollIdxRef.current === target) {
        pendingScrollIdxRef.current = null;
        applyDomActiveHighlight(-1, target);
        scrollSegmentSmart(target);
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [activeIndex, currentSlide, applyDomActiveHighlight, scrollSegmentSmart]);

  const stopSyncLoop = useCallback(() => {
    if (syncRafRef.current !== null) {
      cancelAnimationFrame(syncRafRef.current);
      syncRafRef.current = null;
    }
  }, []);

  useEffect(() => stopSyncLoop, [stopSyncLoop]);

  const seekTo = useCallback(
    (time: number, scrollIndex?: number, targetSlide?: number) => {
      if (typeof targetSlide === 'number' && targetSlide >= 1) {
        const safeSlide = Math.min(Math.max(1, targetSlide), slideCount);
        currentSlideRef.current = safeSlide;
        setCurrentSlide(safeSlide);
      }
      timelineUpdaterRef.current?.(time);
      if (typeof scrollIndex === 'number') {
        const prev = activeIndexRef.current;
        activeIndexRef.current = scrollIndex;
        applyDomActiveHighlight(prev, scrollIndex);
        if (followRef.current) {
          if (segRefs.current[scrollIndex]) {
            scrollSegmentSmart(scrollIndex);
          } else {
            pendingScrollIdxRef.current = scrollIndex;
          }
        }
        startTransition(() => setActiveIndex(scrollIndex));
      }
      if (!hasAudioFile) return;
      const audio = audioRef.current;
      if (audio) {
        if (audio.readyState === 0) {
          pendingSeekRef.current = time;
          audio.load();
        } else {
          audio.currentTime = time;
        }
        audio.play().catch(() => {});
      }
    },
    [hasAudioFile, slideCount, applyDomActiveHighlight, scrollSegmentSmart]
  );

  const handleAudioLoadedMetadata = useCallback(() => {
    setAudioError(false);
    audioRetriedRef.current = false;
    const audio = audioRef.current;
    if (audio) {
      const pitchAudio = audio as HTMLAudioElement & {
        preservesPitch?: boolean;
        mozPreservesPitch?: boolean;
        webkitPreservesPitch?: boolean;
      };
      pitchAudio.preservesPitch = true;
      pitchAudio.mozPreservesPitch = true;
      pitchAudio.webkitPreservesPitch = true;
      audio.playbackRate = playbackRateRef.current;
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        audioDurationRef.current = audio.duration;
        setAudioDuration(audio.duration);
      }
      if (pendingSeekRef.current !== null) {
        const target = pendingSeekRef.current;
        pendingSeekRef.current = null;
        audio.currentTime = target;
        timelineUpdaterRef.current?.(target);
      } else {
        timelineUpdaterRef.current?.(audio.currentTime || 0);
      }
    }
  }, []);

  const handleAudioError = useCallback(() => {
    if (!audioRetriedRef.current) {
      audioRetriedRef.current = true;
      fetchLecture().then(() => {
        setAudioReloadKey((k) => k + 1);
      });
      return;
    }
    setAudioError(true);
  }, [fetchLecture]);

  const handleManualAudioRetry = useCallback(() => {
    setAudioError(false);
    audioRetriedRef.current = false;
    fetchLecture().then(() => {
      setAudioReloadKey((k) => k + 1);
      window.setTimeout(() => {
        audioRef.current?.load();
      }, 60);
    });
  }, [fetchLecture]);

  const jumpToSlide = useCallback(
    (slide: number) => {
      const safe = Math.min(Math.max(1, slide), slideCount);
      currentSlideRef.current = safe;
      setCurrentSlide(safe);
      setActiveTopPanel((cur) => (cur === 'overview' ? null : cur));
      if (effectiveLayoutMode === 'cards') {
        const el = document.getElementById(`s${safe}`);
        el?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      }
    },
    [slideCount, effectiveLayoutMode]
  );

  const syncPlayback = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const t = audio.currentTime;
    timelineUpdaterRef.current?.(t);

    if (Number.isFinite(audio.duration) && audio.duration > 0 && audioDurationRef.current === 0) {
      audioDurationRef.current = audio.duration;
      setAudioDuration(audio.duration);
    }
    const len = segments.length;
    if (!len) return;

    // Slight speed-aware anticipation compensates for audio output + paint latency at 1.25x–2x.
    const rate = Math.max(0.5, Number.isFinite(audio.playbackRate) ? audio.playbackRate : 1);
    playbackRateRef.current = rate;
    const lead = audio.paused ? 0 : Math.min(0.14, Math.max(0, (rate - 1) * 0.06));
    const matchTime = t + lead;

    // Fast O(1) check against prev, prev+1, prev+2 before binary searching.
    const prev = activeIndexRef.current;
    let idx = prev;
    if (
      prev >= 0 &&
      prev < len &&
      segments[prev].start <= matchTime &&
      (prev === len - 1 || segments[prev + 1].start > matchTime)
    ) {
      return;
    }
    if (
      prev >= 0 &&
      prev + 1 < len &&
      segments[prev + 1].start <= matchTime &&
      (prev + 1 === len - 1 || segments[prev + 2].start > matchTime)
    ) {
      idx = prev + 1;
    } else if (
      prev >= 0 &&
      prev + 2 < len &&
      segments[prev + 2].start <= matchTime &&
      (prev + 2 === len - 1 || segments[prev + 3].start > matchTime)
    ) {
      idx = prev + 2;
    } else {
      let lo = 0;
      let hi = len - 1;
      idx = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (segments[mid].start <= matchTime) {
          idx = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
    }

    if (idx !== activeIndexRef.current) {
      activeIndexRef.current = idx;
      // Instant zero-lag highlight directly on the DOM node before React commits.
      applyDomActiveHighlight(prev, idx);

      if (followRef.current && idx >= 0 && segments[idx]) {
        const segSlide = Math.min(Math.max(1, segments[idx].slide), slideCount);
        const slideChanged = segSlide !== currentSlideRef.current;
        if (slideChanged) {
          currentSlideRef.current = segSlide;
          pendingScrollIdxRef.current = audio.paused ? null : idx;
          setCurrentSlide(segSlide);
        } else if (!audio.paused) {
          if (segRefs.current[idx]) {
            scrollSegmentSmart(idx);
          } else {
            pendingScrollIdxRef.current = idx;
          }
        }
      }
      startTransition(() => setActiveIndex(idx));
    }
  }, [segments, slideCount, applyDomActiveHighlight, scrollSegmentSmart]);

  const startSyncLoop = useCallback(() => {
    stopSyncLoop();
    const tick = () => {
      const audio = audioRef.current;
      if (!audio || audio.paused || audio.ended) {
        syncRafRef.current = null;
        return;
      }
      syncPlayback();
      syncRafRef.current = requestAnimationFrame(tick);
    };
    syncPlayback();
    syncRafRef.current = requestAnimationFrame(tick);
  }, [stopSyncLoop, syncPlayback]);

  const applyPlaybackRate = useCallback(
    (rate: number, showToast = false) => {
      const clamped = Math.max(0.5, Math.min(3, rate));
      playbackRateRef.current = clamped;
      setPlaybackRate(clamped);
      const audio = audioRef.current;
      if (audio) {
        const pitchAudio = audio as HTMLAudioElement & {
          preservesPitch?: boolean;
          mozPreservesPitch?: boolean;
          webkitPreservesPitch?: boolean;
        };
        pitchAudio.preservesPitch = true;
        pitchAudio.mozPreservesPitch = true;
        pitchAudio.webkitPreservesPitch = true;
        audio.playbackRate = clamped;
        syncPlayback();
        if (!audio.paused && !audio.ended && syncRafRef.current === null) {
          startSyncLoop();
        }
      }
      if (showToast) {
        flashToast(`السرعة ${clamped}x`);
      }
    },
    [syncPlayback, startSyncLoop, flashToast]
  );

  const handleAudioRateChange = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const rate = audio.playbackRate;
    if (Number.isFinite(rate) && rate > 0 && rate !== playbackRateRef.current) {
      playbackRateRef.current = rate;
      setPlaybackRate(rate);
      syncPlayback();
    }
  }, [syncPlayback]);

  useEffect(() => {
    playbackRateRef.current = playbackRate;
    if (audioRef.current && audioRef.current.playbackRate !== playbackRate) {
      audioRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate]);

  function cyclePlaybackRate() {
    const curIdx = PLAYBACK_RATES.indexOf(playbackRateRef.current);
    const next = PLAYBACK_RATES[(curIdx + 1) % PLAYBACK_RATES.length];
    applyPlaybackRate(next, true);
  }

  async function handleCopyFormatted() {
    if (!lecture) return;
    const text = buildLecturePlainText(lecture);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      flashToast('تم نسخ الملخص');
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      flashToast('ما قدرتش أنسخ تلقائياً');
    }
  }

  async function handleCopyTranscriptBySlide() {
    if (!lecture) return;
    const text = buildTranscriptBySlideText(lecture);
    if (!text) {
      flashToast('مفيش تفريغ صوتي للنسخ');
      return;
    }
    let ok = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        ta.remove();
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCopiedTranscript(true);
      flashToast(`تم نسخ التفريغ مقسّماً حسب كل ${unitLabel}`);
      window.setTimeout(() => setCopiedTranscript(false), 1800);
    } else {
      flashToast('ما قدرتش أنسخ تلقائياً');
    }
  }

  async function handleSuggestTitle() {
    if (!lecture || suggestingTitle) return;
    setSuggestingTitle(true);
    try {
      const authHdr = await getIdTokenHeader();
      const assetTexts = (lecture.result?.slideAssets || [])
        .map((a) => [a.title || '', a.text || ''].filter(Boolean).join('\n').trim())
        .filter(Boolean);
      const sourceTexts = (lecture.result?.slideSummaries || [])
        .map((s) => String(s.sourceText || '').trim())
        .filter(Boolean);
      const slideTexts = assetTexts.length
        ? assetTexts
        : sourceTexts.length
          ? sourceTexts
          : (lecture.result?.slideSummaries || []).map((s) =>
              [s.title, s.takeaway, ...(s.bullets || []).slice(0, 2)].filter(Boolean).join(' ')
            );
      const res = await fetch(`/api/lectures/${encodeURIComponent(lecture.id)}/suggest-title`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHdr },
        body: JSON.stringify({
          overview: lecture.result?.overview || '',
          slideTexts,
          currentTitle: lecture.title,
          language: lecture.language || 'auto',
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { title?: string; error?: string };
      if (!res.ok || !body.title) {
        flashToast(body.error || 'تعذر اقتراح عنوان الآن، جرّب تاني');
        return;
      }
      const nextTitle = body.title.trim().slice(0, 120);
      setLecture((cur) => (cur ? { ...cur, title: nextTitle, autoTitlePending: false } : cur));
      setTitleDraft(nextTitle);
      if (user?.uid) {
        updateCloudLectureMeta(user.uid, lecture.id, {
          title: nextTitle,
          course: lecture.course || 'عام',
        }).catch(() => {});
      }
      flashToast('تم تحديث العنوان بالذكاء الاصطناعي');
    } catch {
      flashToast('حصلت مشكلة في الاتصال بالسيرفر');
    } finally {
      setSuggestingTitle(false);
    }
  }

  function generateLocalShareToken(): string {
    const bytes = new Uint8Array(18);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    let bin = '';
    bytes.forEach((b) => {
      bin += String.fromCharCode(b);
    });
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function buildShareUrl(shareId: string): string {
    return `${window.location.origin}/share/${shareId}`;
  }

  async function handleCreateShareLink() {
    if (!lecture || shareBusy) return;
    setShareBusy(true);
    setShareError('');
    try {
      let resolvedShareId = lecture.shareId || '';
      const authHdr = await getIdTokenHeader();
      if (!lecture.fromCloud) {
        const res = await fetch(`/api/lectures/${encodeURIComponent(lecture.id)}/share`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHdr },
        });
        const body = (await res.json().catch(() => ({}))) as { shareId?: string; error?: string };
        if (res.ok && body.shareId) {
          resolvedShareId = body.shareId;
        } else if (!user?.uid) {
          setShareError(body.error || 'تعذر إنشاء رابط المشاركة.');
          return;
        }
      }
      if (!resolvedShareId) {
        resolvedShareId = generateLocalShareToken();
      }
      if (user?.uid && lecture.result) {
        await saveSharedLectureToCloud(user.uid, resolvedShareId, {
          ...lecture,
          shareId: resolvedShareId,
        }).catch(() => {});
      }
      setLecture((cur) => (cur ? { ...cur, shareId: resolvedShareId } : cur));
      flashToast('تم إنشاء رابط المشاركة العام');
    } catch {
      setShareError('حصلت مشكلة أثناء إنشاء رابط المشاركة.');
    } finally {
      setShareBusy(false);
    }
  }

  async function handleRevokeShareLink() {
    if (!lecture || !lecture.shareId || shareBusy) return;
    const activeShareId = lecture.shareId;
    setShareBusy(true);
    setShareError('');
    try {
      const authHdr = await getIdTokenHeader();
      await Promise.all([
        fetch(`/api/lectures/${encodeURIComponent(lecture.id)}/share`, {
          method: 'DELETE',
          headers: authHdr,
        }).catch(() => {}),
        user?.uid
          ? deleteSharedLectureFromCloud(user.uid, lecture.id, activeShareId).catch(() => {})
          : Promise.resolve(),
      ]);
      setLecture((cur) => (cur ? { ...cur, shareId: '' } : cur));
      setShareLinkCopied(false);
      flashToast('تم إلغاء رابط المشاركة');
    } catch {
      setShareError('تعذر إلغاء الرابط الآن.');
    } finally {
      setShareBusy(false);
    }
  }

  async function handleCopyShareLink() {
    if (!lecture?.shareId) return;
    const url = buildShareUrl(lecture.shareId);
    try {
      await navigator.clipboard.writeText(url);
      setShareLinkCopied(true);
      flashToast('تم نسخ رابط المشاركة — أي زميل يفتحه بدون تسجيل');
      window.setTimeout(() => setShareLinkCopied(false), 2000);
    } catch {
      setShareError('ما قدرتش أنسخ تلقائياً — انسخ الرابط من المربع.');
    }
  }

  function handleShareSummary() {
    if (!lecture) return;
    setShareError('');
    setShareModalOpen(true);
  }

  async function handleShareTextSummary() {
    if (!lecture) return;
    const text = buildShareSummary(lecture);
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: lecture.title, text });
        return;
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(text);
      flashToast('تم نسخ الملخص الجاهز للمشاركة');
    } catch {
      flashToast('ما قدرتش أنسخ الملخص');
    }
  }

  async function handleGenerateSummaries() {
    setGeneratingSummaries(true);
    setSummaryError('');
    try {
      const authHdr = await getIdTokenHeader();
      const res = await fetch(`/api/lectures/${encodeURIComponent(lectureId)}/summarize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHdr },
        body: JSON.stringify({}),
      });
      const body = (await res.json().catch(() => ({}))) as {
        slideSummaries?: SlideSummary[];
        overview?: string;
        quality?: ExtractionQuality;
        error?: string;
      };
      if (!res.ok) {
        setSummaryError(body.error || 'فشل توليد الملخص.');
      } else if (body.slideSummaries) {
        setLecture((prev) =>
          prev && prev.result
            ? {
                ...prev,
                hasSummaries: body.slideSummaries!.length > 0,
                result: {
                  ...prev.result,
                  slideSummaries: body.slideSummaries,
                  ...(body.overview ? { overview: body.overview } : {}),
                  ...(body.quality ? { quality: body.quality } : {}),
                },
              }
            : prev
        );
        if (user?.uid) {
          saveCloudSummaries(user.uid, lectureId, body.slideSummaries, body.overview).catch(() => {});
        }
      }
    } catch {
      setSummaryError('حصلت مشكلة في الاتصال بالسيرفر.');
    } finally {
      setGeneratingSummaries(false);
    }
  }

  async function handleGenerateStudyKit(regenerate = false) {
    setGeneratingKit(true);
    setKitError('');
    try {
      const authHdr = await getIdTokenHeader();
      const res = await fetch(`/api/lectures/${encodeURIComponent(lectureId)}/study-kit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHdr },
        body: JSON.stringify({ regenerate }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        studyKit?: StudyKit;
        error?: string;
      };
      if (!res.ok) {
        setKitError(body.error || 'فشل تجهيز أسئلة وبطاقات المراجعة.');
      } else if (body.studyKit) {
        setLecture((prev) =>
          prev && prev.result
            ? {
                ...prev,
                hasStudyKit: true,
                result: { ...prev.result, studyKit: body.studyKit },
              }
            : prev
        );
        if (user?.uid) {
          saveCloudStudyKit(user.uid, lectureId, body.studyKit).catch(() => {});
        }
      }
    } catch {
      setKitError('حصلت مشكلة في الاتصال بالسيرفر.');
    } finally {
      setGeneratingKit(false);
    }
  }

  async function handleRetry() {
    setRetrying(true);
    setRetryError('');
    try {
      const authHdr = await getIdTokenHeader();
      const res = await fetch(`/api/lectures/${encodeURIComponent(lectureId)}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHdr },
        body: JSON.stringify({}),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setRetryError(body.error || 'فشلت إعادة المحاولة.');
      } else {
        await fetchLecture();
      }
    } catch {
      setRetryError('حصلت مشكلة في الاتصال بالسيرفر.');
    } finally {
      setRetrying(false);
    }
  }

  async function handleRealign() {
    if (realigning) return;
    setRealigning(true);
    setRealignError('');
    try {
      const authHdr = await getIdTokenHeader();
      const res = await fetch(`/api/lectures/${encodeURIComponent(lectureId)}/realign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHdr },
        body: JSON.stringify({}),
      });
      const body = (await res.json().catch(() => ({}))) as {
        segments?: AnalyzedSegment[];
        slideSummaries?: SlideSummary[];
        quality?: ExtractionQuality;
        error?: string;
      };
      if (!res.ok) {
        setRealignError(body.error || 'فشلت إعادة ربط السلايدات.');
      } else if (body.segments) {
        slideOverridesRef.current = {};
        importantOverridesRef.current = {};
        if (user?.uid) {
          saveCloudSlideOverrides(user.uid, lectureId, {}).catch(() => {});
          saveCloudImportantOverrides(user.uid, lectureId, {}).catch(() => {});
        }
        setLecture((prev) =>
          prev && prev.result
            ? {
                ...prev,
                importantCount: body.segments!.filter((s) => s.important).length,
                hasSummaries: Boolean(body.slideSummaries?.length),
                result: {
                  ...prev.result,
                  segments: body.segments!,
                  ...(body.slideSummaries ? { slideSummaries: body.slideSummaries } : {}),
                  ...(body.quality ? { quality: body.quality } : {}),
                },
              }
            : prev
        );
        flashToast('تمت إعادة ربط السلايدات بذكاء');
      }
    } catch {
      setRealignError('حصلت مشكلة في الاتصال بالسيرفر.');
    } finally {
      setRealigning(false);
    }
  }

  async function handleFixTerms() {
    if (fixingTerms || !lecture || !lecture.result) return;
    setFixingTerms(true);
    setFixTermsError('');
    try {
      const authHdr = await getIdTokenHeader();
      const slideTexts = isCloudOnly
        ? [
            ...(lecture.result.slideAssets || []).map((a) =>
              [a.title || '', a.text || ''].filter(Boolean).join('\n').trim()
            ),
            ...(lecture.result.slideSummaries || []).map((s) =>
              [s.sourceText || '', s.title || '', s.takeaway || '', ...(s.bullets || [])]
                .filter(Boolean)
                .join(' ')
                .trim()
            ),
          ].filter(Boolean)
        : [];
      const res = await fetch(`/api/lectures/${encodeURIComponent(lectureId)}/fix-terms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHdr },
        body: JSON.stringify(
          isCloudOnly
            ? {
                segments: lecture.result.segments || [],
                slideSummaries: lecture.result.slideSummaries || [],
                overview: lecture.result.overview || undefined,
                studyKit: lecture.result.studyKit || undefined,
                slideTexts,
              }
            : {}
        ),
      });
      const rawText = await res.text();
      let body: {
        result?: LectureResult;
        segments?: AnalyzedSegment[];
        slideSummaries?: SlideSummary[];
        overview?: string;
        studyKit?: StudyKit;
        fixedCount?: number;
        passesRun?: number;
        failedBatches?: number;
        timedOutEarly?: boolean;
        step?: string;
        error?: string;
      } = {};
      try {
        body = rawText ? (JSON.parse(rawText) as typeof body) : {};
      } catch {
        body = {};
      }
      const nextResult: LectureResult | null = body.result
        ? body.result
        : Array.isArray(body.segments) || Array.isArray(body.slideSummaries) || body.overview !== undefined
          ? {
              ...lecture.result,
              ...(Array.isArray(body.segments) ? { segments: body.segments } : {}),
              ...(Array.isArray(body.slideSummaries) ? { slideSummaries: body.slideSummaries } : {}),
              ...(body.overview !== undefined ? { overview: body.overview } : {}),
              ...(body.studyKit ? { studyKit: body.studyKit } : {}),
            }
          : null;
      if (!res.ok) {
        const statusHint =
          res.status === 504 || res.status === 408
            ? `انتهت مهلة السيرفر (HTTP ${res.status}) — المحاضرة كبيرة، جرّب تاني`
            : res.status === 502 || res.status === 503
              ? `السيرفر غير متاح مؤقتاً (HTTP ${res.status}) — جرّب بعد ثواني`
              : res.status === 413
                ? 'حجم بيانات المحاضرة كبير جداً (HTTP 413)'
                : res.status === 401 || res.status === 403
                  ? `انتهت صلاحية الجلسة (HTTP ${res.status}) — سجّل الدخول تاني`
                  : `فشل تصحيح المصطلحات الإنجليزية (HTTP ${res.status})`;
        const snippet =
          !body.error && rawText && !/^\s*</.test(rawText)
            ? `: ${rawText.replace(/\s+/g, ' ').trim().slice(0, 140)}`
            : '';
        setFixTermsError(body.error || `${statusHint}${snippet}`);
        return;
      }
      if (!nextResult) {
        setFixTermsError(
          `رد السيرفر وصل غير مكتمل (HTTP ${res.status}) — جرّب تضغط تاني.`
        );
        return;
      }
      const fixedCount = Number(body.fixedCount || 0);
      const failedBatches = Number(body.failedBatches || 0);
      const timedOutEarly = Boolean(body.timedOutEarly);
      const updatedLecture: LectureDetail = {
        ...lecture,
        result: nextResult,
        importantCount: (nextResult.segments || []).filter((s) => s.important).length,
      };
      setLecture(updatedLecture);

      let cloudSaveFailed = false;
      if (fixedCount > 0 && user?.uid) {
        setCloudSyncState('syncing');
        setCloudSyncError('');
        try {
          const counts = await saveCloudLecture(user.uid, updatedLecture);
          setCloudSyncCounts(counts);
          setCloudSyncState('synced');
        } catch {
          cloudSaveFailed = true;
          setCloudSyncState('error');
          setCloudSyncError('تعذر تحديث النسخة السحابية بالتصحيح.');
        }
      }

      if (failedBatches > 0) {
        flashToast(
          fixedCount > 0
            ? `تم تصحيح ${fixedCount} موضع، وتعذّر فحص ${failedBatches} جزء — اضغط تاني لإكمال الباقي`
            : `تعذّر فحص ${failedBatches} جزء بسبب ضغط السيرفر — جرّب تاني بعد ثواني`
        );
      } else if (cloudSaveFailed) {
        flashToast(`تم تصحيح ${fixedCount} موضع لكن فشل الحفظ في السحابة — جرّب إعادة المزامنة`);
      } else if (timedOutEarly && fixedCount > 0) {
        flashToast(`تم تصحيح وحفظ ${fixedCount} موضع (الجولة الأولى) — اضغط تاني لمراجعة باقي المصطلحات`);
      } else if (fixedCount > 0) {
        flashToast(`تم تصحيح ${fixedCount} موضع في التفريغ والملخص وحفظها`);
      } else {
        flashToast('كل المصطلحات الإنجليزية مظبوطة في التفريغ والملخص');
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : '';
      setFixTermsError(
        detail
          ? `حصلت مشكلة في الاتصال بالسيرفر: ${detail}`
          : 'حصلت مشكلة في الاتصال بالسيرفر.'
      );
    } finally {
      setFixingTerms(false);
    }
  }

  const handleSaveSlideNote = useCallback(
    async (slide: number, text: string) => {
      const clean = text.slice(0, 4000);
      setSlideNotes((prev) => {
        const next = { ...prev };
        if (clean.trim()) next[String(slide)] = clean;
        else delete next[String(slide)];
        return next;
      });
      setLecture((prev) => {
        if (!prev || !prev.result) return prev;
        const nextNotes = { ...(prev.result.slideNotes || {}) };
        if (clean.trim()) nextNotes[String(slide)] = clean;
        else delete nextNotes[String(slide)];
        return { ...prev, result: { ...prev.result, slideNotes: nextNotes } };
      });

      const ops: Promise<unknown>[] = [];
      if (!isCloudOnly) {
        ops.push(
          getIdTokenHeader().then(async (authHdr) => {
            const res = await fetch(`/api/lectures/${encodeURIComponent(lectureId)}/notes`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', ...authHdr },
              body: JSON.stringify({ slide, text: clean }),
            });
            if (!res.ok) throw new Error('Note save failed');
          })
        );
      }
      if (user?.uid) {
        ops.push(saveCloudSlideNote(user.uid, lectureId, slide, clean));
      }
      if (ops.length > 0) {
        await Promise.all(ops);
      }
    },
    [isCloudOnly, lectureId, user?.uid]
  );

  const handleReassignSegment = useCallback(
    async (segIndex: number, targetSlide: number) => {
      const safeSlide = Math.min(Math.max(1, Math.round(targetSlide)), slideCount);
      setLecture((prev) => {
        if (!prev || !prev.result) return prev;
        const nextSegs = prev.result.segments.map((s, i) =>
          i === segIndex ? { ...s, slide: safeSlide } : s
        );
        return { ...prev, result: { ...prev.result, segments: nextSegs } };
      });
      const nextOverrides = { ...slideOverridesRef.current, [String(segIndex)]: safeSlide };
      slideOverridesRef.current = nextOverrides;
      flashToast(`تم نقل الجملة إلى ${unitLabel} ${safeSlide}`);

      const ops: Promise<unknown>[] = [];
      if (!isCloudOnly) {
        ops.push(
          getIdTokenHeader().then((authHdr) =>
            fetch(`/api/lectures/${encodeURIComponent(lectureId)}/segments`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', ...authHdr },
              body: JSON.stringify({ updates: [{ index: segIndex, slide: safeSlide }] }),
            })
          )
        );
      }
      if (user?.uid) {
        ops.push(saveCloudSlideOverrides(user.uid, lectureId, nextOverrides));
      }
      await Promise.allSettled(ops);
    },
    [slideCount, isCloudOnly, lectureId, user?.uid, flashToast, unitLabel]
  );

  const handleToggleImportant = useCallback(
    async (segIndex: number) => {
      const currentSeg = lecture?.result?.segments[segIndex];
      if (!currentSeg) return;
      const nextImp = !currentSeg.important;
      const nextWhy = nextImp ? 'حدّدتها بنفسك' : undefined;

      setLecture((prev) => {
        if (!prev || !prev.result) return prev;
        const nextSegs = prev.result.segments.map((s, i) => {
          if (i !== segIndex) return s;
          if (nextImp) return { ...s, important: true, userPinned: true, why: nextWhy };
          const cleared = { ...s, important: false };
          delete cleared.userPinned;
          delete cleared.why;
          return cleared;
        });
        return {
          ...prev,
          importantCount: nextSegs.filter((s) => s.important).length,
          result: { ...prev.result, segments: nextSegs },
        };
      });

      const nextImportantOverrides = {
        ...importantOverridesRef.current,
        [String(segIndex)]: nextImp ? 1 : 2,
      };
      importantOverridesRef.current = nextImportantOverrides;
      flashToast(nextImp ? 'تم تحديد الجملة كمهمة' : 'تم إزالة التحديد');

      const ops: Promise<unknown>[] = [];
      if (!isCloudOnly) {
        ops.push(
          getIdTokenHeader().then((authHdr) =>
            fetch(`/api/lectures/${encodeURIComponent(lectureId)}/segments`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', ...authHdr },
              body: JSON.stringify({
                updates: [{ index: segIndex, important: nextImp, ...(nextWhy ? { why: nextWhy } : {}) }],
              }),
            })
          )
        );
      }
      if (user?.uid) {
        ops.push(saveCloudImportantOverrides(user.uid, lectureId, nextImportantOverrides));
      }
      await Promise.allSettled(ops);
    },
    [lecture?.result?.segments, isCloudOnly, lectureId, user?.uid, flashToast]
  );

  const handleAttachAudioFile = useCallback(
    async (file: File | null) => {
      if (!file || attachingAudio) return;
      setAttachingAudio(true);
      setAttachError('');
      setAttachProgress(0);
      setAttachLabel('بجهّز رفع ملف الصوت…');
      try {
        await attachAudioChunked({
          lectureId,
          mediaFile: file,
          onProgress: (pct, label) => {
            setAttachProgress(pct);
            setAttachLabel(label);
          },
        });
        await saveLocalAudio(lectureId, file, file.name);
        setLocalAudioUrl(URL.createObjectURL(file));
        setAudioError(false);
        setAudioReloadKey((k) => k + 1);
        await fetchLecture();
        if (user?.uid && hasDriveAccessToken(user.uid)) {
          driveAutoUploadAttemptedRef.current = lectureId;
          handleSaveToDrive({ silent: true, blobOverride: file }).catch(() => {});
        }
        flashToast('تم إرفاق ملف الصوت بنجاح');
      } catch (err) {
        setAttachError(err instanceof Error ? err.message : 'فشل إرفاق ملف الصوت.');
      } finally {
        setAttachingAudio(false);
        setAttachProgress(null);
        setAttachLabel('');
      }
    },
    [attachingAudio, lectureId, fetchLecture, flashToast, user?.uid, handleSaveToDrive]
  );

  const handleReuploadVideoFile = useCallback(
    async (file: File | null) => {
      if (!file || reuploadingVideo || !lecture) return;
      setReuploadingVideo(true);
      setReuploadError('');
      setReuploadProgress(0);
      setReuploadLabel('بجهّز رفع الفيديو للمحاضرة…');
      try {
        await reprocessVideoChunked({
          lectureId,
          videoFile: file,
          title: lecture.title,
          course: lecture.course,
          language: lecture.language,
          onProgress: (pct, label) => {
            setReuploadProgress(pct);
            setReuploadLabel(label);
          },
        });
        // Reset per-lecture refs so the new slides/transcript sync fresh to Firestore & Drive.
        cloudSyncedRef.current = null;
        cloudMetaLoadedRef.current = null;
        driveAutoUploadAttemptedRef.current = null;
        setLocalAudioUrl(null);
        setAudioError(false);
        setLayoutMode('stage');
        setLecture((prev) =>
          prev
            ? {
                ...prev,
                status: 'processing',
                stage: 'بجهّز الفيديو لاستخراج السلايدات من جديد',
                progress: 4,
                hasSlides: false,
                slidesSourceType: 'video',
                result: undefined,
              }
            : prev
        );
        await fetchLecture();
      } catch (err) {
        setReuploadError(err instanceof Error ? err.message : 'فشل رفع الفيديو لإعادة المعالجة.');
      } finally {
        setReuploadingVideo(false);
        setReuploadProgress(null);
        setReuploadLabel('');
      }
    },
    [reuploadingVideo, lecture, lectureId, fetchLecture]
  );

  const handleExportPdfBooklet = useCallback(() => {
    setPrintBookletActive(true);
    const delay = isPptSlides || !pdfDoc ? 180 : 900;
    window.setTimeout(() => {
      window.print();
    }, delay);
  }, [isPptSlides, pdfDoc]);

  const renderSummaryBlock = (
    group: (typeof slideGroups)[number],
    standaloneHeader: boolean
  ) => {
    const sum = group.summary;
    if (!sum) {
      return effectiveViewMode === 'summary' ? (
        <p className="rounded-xl bg-slate-50 px-4 py-5 text-sm text-slate-400 dark:bg-slate-800/40">
          (لا يوجد ملخص لهذا {isTopics ? 'المحور' : 'السلايد'})
        </p>
      ) : null;
    }

    return (
      <div className="space-y-4">
        {!standaloneHeader && (
          <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-2.5 dark:border-slate-800">
            <h2
              dir="auto"
              className="text-sm font-bold text-slate-900 sm:text-base dark:text-slate-50"
            >
              <span className="font-num ml-1.5 text-indigo-600 dark:text-indigo-400">
                {String(group.slideNumber).padStart(2, '0')}.
              </span>
              {sum.title || `ملخص ${unitLabel} ${group.slideNumber}`}
            </h2>
            {hasAudio && group.firstTime !== null && (
              <button
                type="button"
                dir="ltr"
                onClick={() => seekTo(group.firstTime!)}
                className="font-num shrink-0 cursor-pointer text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
              >
                {formatTime(group.firstTime)}
              </button>
            )}
          </div>
        )}

        {/* Takeaway callout — calm surface contrast, no thick accent stripe */}
        {sum.takeaway && (
          <div
            dir="auto"
            className="flex items-start gap-2.5 rounded-xl border border-indigo-200/70 bg-indigo-50/70 px-3 py-2 text-[0.88rem] font-semibold leading-relaxed text-indigo-950 dark:border-indigo-800/50 dark:bg-indigo-950/35 dark:text-indigo-100"
          >
            <Lightbulb className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-300" />
            <span>{sum.takeaway}</span>
          </div>
        )}

        {/* Clean scannable bullet points */}
        <ul className="space-y-1.5 text-[0.9rem] leading-[1.65] text-slate-800 dark:text-slate-200">
          {sum.bullets.map((bullet, bi) => {
            const isExam = /مهم للامتحان|امتحان|ركز/.test(bullet);
            return (
              <li
                key={bi}
                dir="rtl"
                className={
                  isExam
                    ? 'rounded-xl border border-amber-200/90 bg-amber-50/80 px-3 py-2 text-right font-semibold text-amber-950 dark:border-amber-700/50 dark:bg-amber-950/30 dark:text-amber-100'
                    : 'relative pr-4 text-right before:absolute before:top-2.5 before:right-0 before:h-1.5 before:w-1.5 before:rounded-full before:bg-slate-400 dark:before:bg-slate-500'
                }
              >
                {bullet}
              </li>
            );
          })}
        </ul>

        {/* Exam Tip Box */}
        {sum.examTip && (
          <div
            dir="auto"
            className="flex items-start gap-2 rounded-xl border border-amber-200/90 bg-amber-50/70 px-3 py-2 text-xs font-semibold leading-relaxed text-amber-900 dark:border-amber-800/50 dark:bg-amber-950/25 dark:text-amber-200"
          >
            <Star className="mt-0.5 h-3.5 w-3.5 shrink-0 fill-amber-400 text-amber-500" />
            <span>
              <strong className="font-bold">تنبيه للامتحان:</strong> {sum.examTip}
            </span>
          </div>
        )}

        {/* Key Terms — unboxed typographic list */}
        {sum.keyTerms && sum.keyTerms.length > 0 && (
          <p className="pt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
            <span className="font-bold text-slate-700 dark:text-slate-300">مصطلحات مفتاحية: </span>
            <span dir="auto">{sum.keyTerms.join(' · ')}</span>
          </p>
        )}
      </div>
    );
  };

  if (notFound) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-10">
        <button
          type="button"
          onClick={onBack}
          className="mb-4 inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 text-sm font-semibold text-indigo-600 hover:underline dark:text-indigo-400"
        >
          <ArrowRight className="h-4 w-4" />
          كل المحاضرات
        </button>
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-6 text-sm font-semibold text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
          المحاضرة مش موجودة أو اتمسحت.
        </div>
      </div>
    );
  }

  if (!lecture && reconnecting) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-10">
        <button
          type="button"
          onClick={onBack}
          className="mb-4 inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 text-sm font-semibold text-indigo-600 hover:underline dark:text-indigo-400"
        >
          <ArrowRight className="h-4 w-4" />
          كل المحاضرات
        </button>
        <div className="flex items-center gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-6 text-sm font-semibold text-amber-800 dark:border-amber-900/70 dark:bg-amber-950/30 dark:text-amber-300">
          <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
          <span>جاري إعادة الاتصال بالسيرفر لعرض المحاضرة…</span>
        </div>
      </div>
    );
  }

  const safeCurrentSlide = Math.min(Math.max(1, currentSlide), slideCount);
  const currentGroup = slideGroups[safeCurrentSlide - 1] || slideGroups[0];
  const effectiveAudioSrc = hasServerAudioFile
    ? signedFileUrl('audio.mp3')
    : localAudioUrl || '';

  return (
    <>
    <div
      className={`mx-auto px-4 py-4 sm:px-6 sm:py-6 print:hidden ${
        hasSlides ? 'max-w-6xl' : 'max-w-3xl'
      } ${hasAudioFile ? 'pb-28 sm:pb-32' : 'pb-16'}`}
    >
      {/* Clean compact header */}
      <header className="mb-4 flex items-center justify-between gap-3 border-b border-slate-200/80 pb-3.5 dark:border-slate-800/80">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <button
            type="button"
            onClick={onBack}
            aria-label="العودة لكل المحاضرات"
            className="inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-700 transition hover:bg-slate-100 dark:border-slate-700/80 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800 print:hidden"
          >
            <ArrowRight className="h-[18px] w-[18px]" />
          </button>
          {editingTitle && lecture ? (
            <div className="flex min-w-0 flex-1 items-center gap-1.5 print:hidden">
              <input
                type="text"
                autoFocus
                maxLength={120}
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onKeyDown={async (e) => {
                  if (e.key === 'Escape') {
                    setEditingTitle(false);
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    const clean = titleDraft.trim().slice(0, 120);
                    if (!clean || savingTitle) return;
                    setSavingTitle(true);
                    const prevTitle = lecture.title;
                    setLecture((cur) => (cur ? { ...cur, title: clean } : cur));
                    setEditingTitle(false);
                    try {
                      const authHdr = await getIdTokenHeader();
                      const [res] = await Promise.all([
                        fetch(`/api/lectures/${encodeURIComponent(lecture.id)}`, {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json', ...authHdr },
                          body: JSON.stringify({ title: clean }),
                        }),
                        user?.uid
                          ? updateCloudLectureMeta(user.uid, lecture.id, {
                              title: clean,
                              course: lecture.course || 'عام',
                            }).catch(() => {})
                          : Promise.resolve(),
                      ]);
                      if (!res.ok && !lecture.fromCloud) {
                        setLecture((cur) => (cur ? { ...cur, title: prevTitle } : cur));
                      }
                    } catch {
                      if (!lecture.fromCloud) {
                        setLecture((cur) => (cur ? { ...cur, title: prevTitle } : cur));
                      }
                    } finally {
                      setSavingTitle(false);
                    }
                  }
                }}
                className="min-h-[40px] min-w-0 flex-1 rounded-xl border border-indigo-400 bg-white px-3 py-1.5 text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-indigo-600 dark:bg-slate-800 dark:text-slate-100"
              />
              <button
                type="button"
                aria-label="حفظ اسم المحاضرة"
                disabled={savingTitle || !titleDraft.trim()}
                onClick={async () => {
                  const clean = titleDraft.trim().slice(0, 120);
                  if (!clean || !lecture || savingTitle) return;
                  setSavingTitle(true);
                  const prevTitle = lecture.title;
                  setLecture((cur) => (cur ? { ...cur, title: clean } : cur));
                  setEditingTitle(false);
                  try {
                    const authHdr = await getIdTokenHeader();
                    const [res] = await Promise.all([
                      fetch(`/api/lectures/${encodeURIComponent(lecture.id)}`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json', ...authHdr },
                        body: JSON.stringify({ title: clean }),
                      }),
                      user?.uid
                        ? updateCloudLectureMeta(user.uid, lecture.id, {
                            title: clean,
                            course: lecture.course || 'عام',
                          }).catch(() => {})
                        : Promise.resolve(),
                    ]);
                    if (!res.ok && !lecture.fromCloud) {
                      setLecture((cur) => (cur ? { ...cur, title: prevTitle } : cur));
                    }
                  } catch {
                    if (!lecture.fromCloud) {
                      setLecture((cur) => (cur ? { ...cur, title: prevTitle } : cur));
                    }
                  } finally {
                    setSavingTitle(false);
                  }
                }}
                className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                <Check className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="إلغاء تغيير الاسم"
                onClick={() => setEditingTitle(false)}
                className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          ) : (
            <div className="flex min-w-0 items-center gap-1.5">
              <h1
                dir="auto"
                className="truncate text-lg font-bold text-slate-900 sm:text-xl dark:text-slate-50"
              >
                {lecture?.title || 'جاري التحميل…'}
              </h1>
              {lecture && (
                <>
                  <button
                    type="button"
                    aria-label="تعديل اسم المحاضرة"
                    title="تعديل اسم المحاضرة"
                    onClick={() => {
                      setTitleDraft(lecture.title);
                      setEditingTitle(true);
                    }}
                    className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-slate-400 transition hover:bg-indigo-50 hover:text-indigo-600 dark:hover:bg-indigo-950/50 dark:hover:text-indigo-400 print:hidden"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  {lecture.status === 'done' && (
                    <button
                      type="button"
                      disabled={suggestingTitle}
                      aria-label="اقتراح عنوان بالذكاء الاصطناعي"
                      title="اقتراح عنوان بالذكاء الاصطناعي"
                      onClick={handleSuggestTitle}
                      className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-indigo-200/80 bg-indigo-50/70 px-2 text-[11px] font-bold text-indigo-700 transition hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-800/70 dark:bg-indigo-950/40 dark:text-indigo-300 dark:hover:bg-indigo-900/50 print:hidden"
                    >
                      {suggestingTitle ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Sparkles className="h-3 w-3" />
                      )}
                      <span className="hidden sm:inline">اقتراح عنوان</span>
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2 print:hidden">
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
        </div>
      </header>

      {/* Quiet unboxed metadata line */}
      {lecture && (
        <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
          {lecture.course && <span>{lecture.course}</span>}
          {lecture.status === 'done' && (
            <>
              <span aria-hidden="true">·</span>
              <span>
                {hasAudio && hasSlides
                  ? isVideoSlides
                    ? 'فيديو وسلايدات'
                    : 'تسجيل وسلايدات'
                  : hasAudio
                  ? 'تسجيل فقط'
                  : isPptSlides
                  ? 'PowerPoint فقط'
                  : 'PDF فقط'}
              </span>
            </>
          )}
          {lecture.slideCount ? (
            <>
              <span aria-hidden="true">·</span>
              <span>
                <span className="font-num">{lecture.slideCount}</span> {unitPlural}
              </span>
            </>
          ) : null}
          {hasAudio && durationSec > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span dir="ltr" className="font-num">
                {formatTime(durationSec)}
              </span>
            </>
          )}
          {lecture.demo && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-semibold text-indigo-600 dark:text-indigo-400">وضع تجريبي</span>
            </>
          )}
          {user?.uid && lecture.status === 'done' && (
            <>
              <span aria-hidden="true">·</span>
              {isCloudOnly ? (
                hasTranscriptSegments ? (
                  <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-400">
                    <Check className="h-3 w-3 shrink-0" />
                    <span>
                      محمّل من السحابة (<span className="font-num">{lecture.result?.segments.length}</span> فقرة)
                    </span>
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 font-semibold text-amber-700 dark:text-amber-400">
                    <AlertTriangle className="h-3 w-3 shrink-0" />
                    <span>نسخة سحابية بدون تفريغ</span>
                  </span>
                )
              ) : cloudSyncState === 'syncing' ? (
                <span className="inline-flex items-center gap-1 font-semibold text-indigo-600 dark:text-indigo-400">
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                  <span>جاري حفظ التفريغ في السحابة…</span>
                </span>
              ) : cloudSyncState === 'synced' ? (
                <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-400">
                  <Check className="h-3 w-3 shrink-0" />
                  <span>
                    {cloudSyncCounts && cloudSyncCounts.segmentsSaved > 0 ? (
                      <>
                        التفريغ محفوظ في السحابة (<span className="font-num">{cloudSyncCounts.segmentsSaved}</span> فقرة)
                      </>
                    ) : (
                      'محفوظ في السحابة'
                    )}
                  </span>
                </span>
              ) : cloudSyncState === 'error' ? (
                <span className="inline-flex items-center gap-1.5 font-semibold text-rose-600 dark:text-rose-400">
                  <AlertTriangle className="h-3 w-3 shrink-0" />
                  <span title={cloudSyncError}>فشل حفظ التفريغ بالسحابة</span>
                  <button
                    type="button"
                    onClick={() => {
                      if (!user?.uid || !lecture?.result) return;
                      cloudSyncedRef.current = `${lecture.id}:done`;
                      setCloudSyncState('syncing');
                      setCloudSyncError('');
                      saveCloudLecture(user.uid, lecture)
                        .then((counts) => {
                          setCloudSyncState('synced');
                          setCloudSyncCounts(counts);
                          setLecture((prev) =>
                            prev && prev.id === lecture.id
                              ? {
                                  ...prev,
                                  hasTranscript: counts.segmentsSaved > 0 || prev.hasTranscript,
                                }
                              : prev
                          );
                        })
                        .catch((err) => {
                          cloudSyncedRef.current = null;
                          setCloudSyncState('error');
                          setCloudSyncError(
                            err instanceof Error
                              ? err.message
                              : 'تعذّر حفظ التفريغ في السحابة.'
                          );
                        });
                    }}
                    className="cursor-pointer underline hover:opacity-80"
                  >
                    إعادة المحاولة
                  </button>
                </span>
              ) : null}
            </>
          )}
          {lecture.status === 'done' && (
            <div className="mr-auto flex items-center gap-2 print:hidden">
              <input
                ref={reuploadVideoInputRef}
                type="file"
                accept="video/*,.mp4,.m4v,.mov,.mkv,.webm,.avi,.3gp"
                className="sr-only"
                onChange={(e) => {
                  const f = e.target.files?.[0] || null;
                  e.target.value = '';
                  handleReuploadVideoFile(f);
                }}
              />
              <button
                type="button"
                disabled={reuploadingVideo}
                onClick={() => reuploadVideoInputRef.current?.click()}
                className="inline-flex min-h-[34px] cursor-pointer items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50/70 px-2.5 py-1 text-[11px] font-bold text-indigo-700 transition hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-800/70 dark:bg-indigo-950/40 dark:text-indigo-300 dark:hover:bg-indigo-900/50"
              >
                {reuploadingVideo ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Film className="h-3.5 w-3.5" />
                )}
                {reuploadingVideo ? reuploadLabel || 'جاري رفع الفيديو…' : 'رفع الفيديو واستخراج السلايدات'}
              </button>
            </div>
          )}
        </div>
      )}

      {(reuploadProgress !== null || reuploadError) && (
        <div className="mb-4 rounded-xl border border-indigo-200 bg-indigo-50/70 px-4 py-3 text-xs dark:border-indigo-800/60 dark:bg-indigo-950/30 print:hidden">
          {reuploadProgress !== null && (
            <div className="space-y-1.5 text-indigo-900 dark:text-indigo-200">
              <div className="flex items-center justify-between font-bold">
                <span>{reuploadLabel || 'جاري رفع الفيديو…'}</span>
                <span className="font-num">{reuploadProgress}%</span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-indigo-200/80 dark:bg-indigo-900/60">
                <div
                  className="h-full bg-indigo-600 transition-all duration-200"
                  style={{ width: `${reuploadProgress}%` }}
                />
              </div>
            </div>
          )}
          {reuploadError && (
            <p className="font-semibold text-rose-600 dark:text-rose-400">{reuploadError}</p>
          )}
        </div>
      )}

      {!lecture && (
        <div className="flex items-center justify-center gap-2 rounded-2xl border border-slate-200 bg-white p-10 text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
          <Loader2 className="h-5 w-5 animate-spin text-indigo-600 dark:text-indigo-400" />
          جاري فتح المحاضرة…
        </div>
      )}

      {lecture?.status === 'processing' && (
        <div className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 dark:border-slate-800 dark:bg-slate-900">
          <div className="mb-3 flex items-center gap-2 text-base font-bold text-slate-900 dark:text-slate-100">
            <Loader2 className="h-5 w-5 shrink-0 animate-spin text-indigo-600 dark:text-indigo-400" />
            <span className="min-w-0 truncate">{lecture.stage || 'بيتعالج'}…</span>
            <span className="font-num mr-auto text-sm font-semibold text-indigo-600 dark:text-indigo-400">
              {lecture.progress || 2}%
            </span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
            <div
              className="h-full bg-indigo-600 transition-all duration-500"
              style={{ width: `${lecture.progress || 2}%` }}
            />
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-300">
            <span>
              {typeof lecture.elapsedSec === 'number' && lecture.elapsedSec > 0 ? (
                <>
                  مرّ{' '}
                  <strong dir="ltr" className="font-num">
                    {formatTime(lecture.elapsedSec)}
                  </strong>
                </>
              ) : (
                'بدأت المعالجة للتو…'
              )}
            </span>
            <span className="font-semibold text-indigo-700 dark:text-indigo-300">
              المتبقي: {lecture.etaLabel || 'بحسب الوقت الفعلي…'}
            </span>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
            الوقت المتبقي تقدير حي بيتحدث تلقائياً حسب سرعة كل مرحلة — ممكن تقفل الصفحة وترجع بعدين.
          </p>
        </div>
      )}

      {lecture?.status === 'failed' && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-5 sm:p-6 dark:border-rose-900 dark:bg-rose-950/40">
          <div className="flex items-start gap-2.5 text-sm font-bold text-rose-800 dark:text-rose-200">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-600 dark:text-rose-400" />
            <div className="min-w-0 flex-1 space-y-2">
              <p>المعالجة فشلت: {lecture.error || 'سبب غير معروف'}</p>
              <p className="text-xs font-medium leading-relaxed text-rose-700/90 dark:text-rose-300/90">
                {lecture.canRetry
                  ? 'ملفاتك لسه محفوظة على السيرفر — تقدر تعيد المحاولة فوراً بدون رفع من جديد.'
                  : 'المعالجة وقفت قبل حفظ الملفات — راجع صيغة وحجم الملف وحاول ترفعه من الصفحة الرئيسية.'}
              </p>

              {retryError && (
                <p className="rounded-lg bg-white/70 px-3 py-1.5 text-xs font-semibold text-rose-700 dark:bg-slate-900/60 dark:text-rose-300">
                  {retryError}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-1">
                {lecture.canRetry && (
                  <button
                    type="button"
                    disabled={retrying}
                    onClick={handleRetry}
                    className="inline-flex min-h-[42px] cursor-pointer items-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white hover:bg-rose-700 disabled:opacity-50"
                  >
                    {retrying ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" />
                    )}
                    إعادة المحاولة بدون رفع تاني
                  </button>
                )}
                <button
                  type="button"
                  onClick={onBack}
                  className="min-h-[42px] cursor-pointer rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                >
                  العودة للرئيسية
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {lecture?.status === 'done' && lecture.result && (
        <>
          {hasAudio && !isCloudOnly && lowRatio > 0.25 && (
            <div className="mb-4 flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-200">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>
                الصوت مش واضح في حوالي {Math.round(lowRatio * 100)}% من الكلام، راجع الأجزاء الباهتة بنفسك.
              </span>
            </div>
          )}

          {lecture.result.warnings && lecture.result.warnings.length > 0 && (
            <div className="mb-4 space-y-1.5 rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs font-medium text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
              {lecture.result.warnings.map((w, i) => (
                <p key={i} className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                  <span>{w}</span>
                </p>
              ))}
            </div>
          )}

          {hasAudio && !hasServerAudioFile && !localAudioUrl && lecture.driveAudioFileId && (
            <div className="mb-4 rounded-xl border border-indigo-200 bg-indigo-50/80 px-4 py-3 text-xs leading-relaxed text-indigo-900 dark:border-indigo-800/60 dark:bg-indigo-950/30 dark:text-indigo-200">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-start gap-2">
                  <Cloud className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
                  <span>
                    التسجيل الصوتي محفوظ في <strong>Google Drive الخاص بك</strong> — اضغط عشان يتحمل ويشتغل فوراً على الجهاز ده من غير ما تعيد إرفاقه.
                  </span>
                </div>
                <button
                  type="button"
                  disabled={driveSyncState !== 'idle'}
                  onClick={() => handlePlayFromDrive()}
                  className="inline-flex min-h-[38px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-bold text-white transition hover:bg-indigo-700 disabled:opacity-50"
                >
                  {driveSyncState === 'downloading' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Cloud className="h-3.5 w-3.5" />
                  )}
                  {driveSyncState === 'downloading'
                    ? 'جاري التحميل من Drive…'
                    : 'تشغيل من Google Drive'}
                </button>
              </div>
              {driveError && (
                <p className="mt-2 font-semibold text-rose-600 dark:text-rose-400">{driveError}</p>
              )}
            </div>
          )}

          {hasSlides && !isPptSlides && isCloudOnly && !pdfDoc && (
            <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs leading-relaxed text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
              <input
                ref={attachSlidesInputRef}
                type="file"
                accept="application/pdf,.pdf"
                className="sr-only"
                onChange={(e) => {
                  const f = e.target.files?.[0] || null;
                  e.target.value = '';
                  handleAttachSlidesFile(f);
                }}
              />
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-start gap-2">
                  <FileText className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <span>
                    {lecture.driveSlidesFileId ? (
                      <>
                        ملف السلايدات (PDF) محفوظ في <strong>Google Drive الخاص بك</strong> — اضغط لتحميله وعرض كل السلايدات هنا.
                      </>
                    ) : (
                      <>
                        صور السلايدات (PDF) مش موجودة على السيرفر بعد إعادة تشغيله —{' '}
                        {hasTranscriptSegments
                          ? 'لكن التفريغ والملخص محفوظين.'
                          : 'لكن الملخص والأسئلة محفوظين.'}{' '}
                        أرفق ملف السلايدات (PDF) مرة واحدة وهيتحفظ في متصفحك و Google Drive تلقائياً.
                      </>
                    )}
                  </span>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {lecture.driveSlidesFileId && (
                    <button
                      type="button"
                      disabled={driveSlidesSyncState !== 'idle'}
                      onClick={() => handleLoadSlidesFromDrive()}
                      className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-bold text-white transition hover:bg-indigo-700 disabled:opacity-50"
                    >
                      {driveSlidesSyncState === 'downloading' ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Cloud className="h-3.5 w-3.5" />
                      )}
                      {driveSlidesSyncState === 'downloading'
                        ? 'جاري تحميل السلايدات…'
                        : 'تحميل السلايدات من Drive'}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={driveSlidesSyncState !== 'idle'}
                    onClick={() => attachSlidesInputRef.current?.click()}
                    className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-lg bg-amber-600 px-3.5 py-1.5 text-xs font-bold text-white transition hover:bg-amber-700 disabled:opacity-50"
                  >
                    <UploadCloud className="h-3.5 w-3.5" />
                    إرفاق ملف السلايدات (PDF)
                  </button>
                </div>
              </div>
              {driveSlidesError && (
                <p className="mt-2 font-semibold text-rose-600 dark:text-rose-400">
                  {driveSlidesError}
                </p>
              )}
            </div>
          )}

          {isCloudOnly && !localAudioUrl && !lecture.driveAudioFileId && (
            <div className="mb-4 rounded-xl border border-indigo-200 bg-indigo-50/70 px-4 py-3 text-xs leading-relaxed font-medium text-indigo-900 dark:border-indigo-800/60 dark:bg-indigo-950/30 dark:text-indigo-200">
              {hasTranscriptSegments ? (
                <>
                  دي نسخة محفوظة في حسابك السحابي (<strong>التفريغ الكامل</strong> + النظرة العامة + الملخص المنظم + أسئلة وبطاقات المراجعة). ملف الصوت الأصلي بيتحفظ في المتصفح أو <strong>Google Drive الخاص بك</strong> عشان يشتغل من أي جهاز.
                </>
              ) : (
                <>
                  دي نسخة سحابية قديمة اتحفظت قبل تفعيل الحفظ التلقائي للتفريغ الكامل في السحابة — الملخص والنظرة العامة والأسئلة محفوظين، لكن التفريغ الصوتي مش موجود لأن مساحة السيرفر المؤقتة اتعملها إعادة تشغيل. أي محاضرة جديدة (أو مفتوحة أثناء وجودها على السيرفر) بيتحفظ تفريغها بالكامل في حسابك تلقائياً.
                </>
              )}
            </div>
          )}

          {hasAudio && !isCloudOnly && !hasServerAudioFile && !localAudioUrl && !lecture.driveAudioFileId && (
            <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs leading-relaxed text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <span>
                    ملف الصوت الأصلي مش موجود على السيرفر بعد إعادة تشغيله — لكن السلايدات والتفريغ والملخص وملاحظاتك محفوظين. أرفق ملف الصوت مرة واحدة وهيتحفظ تلقائياً في متصفحك وتقدر ترفعه لـ Google Drive الخاص بك.
                  </span>
                </div>
                <input
                  ref={attachInputRef}
                  type="file"
                  accept="audio/*,video/*"
                  className="sr-only"
                  onChange={(e) => {
                    const f = e.target.files?.[0] || null;
                    e.target.value = '';
                    handleAttachAudioFile(f);
                  }}
                />
                <button
                  type="button"
                  disabled={attachingAudio}
                  onClick={() => attachInputRef.current?.click()}
                  className="inline-flex min-h-[38px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-bold text-white transition hover:bg-amber-700 disabled:opacity-50"
                >
                  {attachingAudio ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <UploadCloud className="h-3.5 w-3.5" />
                  )}
                  {attachingAudio ? 'جاري الإرفاق…' : 'إرفاق ملف الصوت بدون تفريغ جديد'}
                </button>
              </div>
              {attachProgress !== null && (
                <div className="mt-2.5 space-y-1">
                  <div className="flex items-center justify-between text-[11px] font-semibold">
                    <span>{attachLabel}</span>
                    <span className="font-num">{attachProgress}%</span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-amber-200/80 dark:bg-amber-900/50">
                    <div
                      className="h-full bg-amber-600 transition-all duration-200"
                      style={{ width: `${attachProgress}%` }}
                    />
                  </div>
                </div>
              )}
              {attachError && (
                <p className="mt-2 font-semibold text-rose-600 dark:text-rose-400">{attachError}</p>
              )}
            </div>
          )}

          {/* Refined Sticky Study Toolbar — opaque on mobile so nothing bleeds beneath */}
          <div className="sticky top-0 z-30 -mx-4 mb-3 border-b border-slate-200/90 bg-white/95 px-3 py-2 shadow-sm backdrop-blur-md sm:mx-0 sm:top-2 sm:rounded-2xl sm:border sm:px-3 sm:py-2.5 dark:border-slate-800 dark:bg-slate-900/95 print:hidden">
            {/* Row 1: View switcher + flexible search + crisp action buttons */}
            <div className="flex flex-wrap items-center gap-2 md:flex-nowrap">
              {hasAudio ? (
                <div className="inline-flex shrink-0 rounded-xl bg-slate-100 p-0.5 text-xs font-bold dark:bg-slate-800/90">
                  {(
                    [
                      { id: 'both', label: 'الكل' },
                      { id: 'summary', label: 'ملخص' },
                      { id: 'transcript', label: 'نص' },
                    ] as { id: ViewMode; label: string }[]
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setViewMode(m.id)}
                      className={`min-h-[34px] cursor-pointer whitespace-nowrap rounded-lg px-3 py-1 transition ${
                        viewMode === m.id
                          ? 'bg-white text-indigo-700 shadow-xs dark:bg-slate-700 dark:text-slate-50'
                          : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              ) : (
                <span className="shrink-0 text-xs font-bold text-slate-600 dark:text-slate-300">
                  ملخص منظم
                </span>
              )}

              {/* Desktop inline search with match navigation */}
              <div className="relative hidden min-w-0 flex-1 items-center gap-1.5 md:flex">
                <div className="relative min-w-0 flex-1">
                  <Search className="pointer-events-none absolute top-1/2 right-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    dir="auto"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && searchMatches.length > 0) {
                        e.preventDefault();
                        jumpToSearchMatch(searchCursor + (e.shiftKey ? -1 : 1));
                      } else if (e.key === 'Escape' && searchQuery) {
                        setSearchQuery('');
                      }
                    }}
                    placeholder="دوّر في كلام المحاضرة أو السلايدات…"
                    className="h-9 w-full rounded-xl border border-slate-200 bg-slate-50 pr-8 pl-7 text-xs text-slate-900 placeholder:text-right placeholder:text-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none dark:border-slate-700/80 dark:bg-slate-800/70 dark:text-slate-100 dark:focus:border-indigo-500 dark:focus:bg-slate-800"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      aria-label="مسح البحث"
                      className="absolute top-1/2 left-1.5 -translate-y-1/2 cursor-pointer rounded p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                {normalizedQuery && (
                  <div className="flex shrink-0 items-center gap-0.5 rounded-xl bg-slate-100 px-1.5 py-1 text-[11px] font-bold text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                    <span className="font-num px-1">
                      {searchMatches.length ? `${Math.min(searchCursor + 1, searchMatches.length)}/${searchMatches.length}` : '0'}
                    </span>
                    <button
                      type="button"
                      disabled={!searchMatches.length}
                      onClick={() => jumpToSearchMatch(searchCursor - 1)}
                      aria-label="النتيجة السابقة"
                      className="cursor-pointer rounded p-0.5 hover:bg-white disabled:opacity-35 dark:hover:bg-slate-700"
                    >
                      <ChevronUp className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={!searchMatches.length}
                      onClick={() => jumpToSearchMatch(searchCursor + 1)}
                      aria-label="النتيجة التالية"
                      className="cursor-pointer rounded p-0.5 hover:bg-white disabled:opacity-35 dark:hover:bg-slate-700"
                    >
                      <ChevronDown className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>

              {/* Action buttons: Share + Tools on mobile; Copy Transcript + Export menu + Share on desktop */}
              <div className="mr-auto flex shrink-0 items-center gap-1.5">
                {segments.length > 0 && (
                  <button
                    type="button"
                    onClick={handleCopyTranscriptBySlide}
                    title={`نسخ التفريغ الصوتي مقسّماً حسب كل ${unitLabel}`}
                    className={`hidden h-9 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-xl border px-3 text-xs font-bold transition md:inline-flex ${
                      copiedTranscript
                        ? 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                        : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700/80 dark:bg-slate-800/80 dark:text-slate-200 dark:hover:bg-slate-800'
                    }`}
                  >
                    {copiedTranscript ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      <FileText className="h-3.5 w-3.5" />
                    )}
                    {copiedTranscript ? 'تم نسخ التفريغ' : 'نسخ التفريغ'}
                  </button>
                )}

                {/* Grouped Export / Copy dropdown menu */}
                <div ref={exportMenuRef} className="relative hidden md:block">
                  <button
                    type="button"
                    onClick={() => {
                      setExportMenuOpen((v) => !v);
                      setEditMenuOpen(false);
                    }}
                    aria-expanded={exportMenuOpen}
                    className={`inline-flex h-9 cursor-pointer items-center gap-1 whitespace-nowrap rounded-xl border px-3 text-xs font-bold transition ${
                      exportMenuOpen
                        ? 'border-indigo-400 bg-indigo-50 text-indigo-700 dark:border-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-200'
                        : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700/80 dark:bg-slate-800/80 dark:text-slate-200 dark:hover:bg-slate-800'
                    }`}
                  >
                    <Download className="h-3.5 w-3.5" />
                    تصدير
                    <ChevronDown className={`h-3.5 w-3.5 transition-transform ${exportMenuOpen ? 'rotate-180' : ''}`} />
                  </button>

                  {exportMenuOpen && (
                    <div className="absolute left-0 top-full z-30 mt-1.5 w-48 overflow-hidden rounded-xl border border-slate-200 bg-white p-1 shadow-xl dark:border-slate-700 dark:bg-slate-900">
                      <button
                        type="button"
                        onClick={() => {
                          handleCopyFormatted();
                          setExportMenuOpen(false);
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-right text-xs font-semibold text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        {copied ? (
                          <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                        ) : (
                          <Copy className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                        )}
                        {copied ? 'تم نسخ الملخص' : 'نسخ الملخص'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          downloadLectureMarkdown(lecture);
                          setExportMenuOpen(false);
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-right text-xs font-semibold text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        <Download className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                        تحميل Markdown
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setExportMenuOpen(false);
                          handleExportPdfBooklet();
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-right text-xs font-semibold text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        <Printer className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                        ملزمة PDF
                      </button>
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={handleShareSummary}
                  className="inline-flex h-9 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-xl bg-indigo-600 px-3.5 text-xs font-bold text-white shadow-xs transition hover:bg-indigo-700"
                >
                  <Share2 className="h-3.5 w-3.5" />
                  مشاركة
                </button>

                <button
                  type="button"
                  onClick={() => setMobileToolsOpen((o) => !o)}
                  aria-label="أدوات القراءة والتصفية"
                  className={`inline-flex h-9 cursor-pointer items-center gap-1 whitespace-nowrap rounded-xl px-2.5 text-xs font-bold transition md:hidden ${
                    mobileToolsOpen
                      ? 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950/70 dark:text-indigo-200'
                      : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200'
                  }`}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  أدوات
                </button>
              </div>
            </div>

            {/* Row 2 (Desktop): Clean filter toggles + Layout switch + Font stepper + Edit menu */}
            {((hasAudio && effectiveViewMode !== 'summary') || hasSlides) && (
              <div className="mt-2 hidden flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2 text-xs md:flex dark:border-slate-800/80">
                {/* Filter toggles */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {hasAudio && effectiveViewMode !== 'summary' && (
                    <>
                      <button
                        type="button"
                        onClick={() => setOnlyImp((v) => !v)}
                        aria-pressed={onlyImp}
                        className={`inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 text-[11px] font-bold transition ${
                          onlyImp
                            ? 'border-amber-400/70 bg-amber-50 text-amber-800 dark:border-amber-600/60 dark:bg-amber-950/50 dark:text-amber-200'
                            : 'border-transparent bg-slate-100/80 text-slate-600 hover:bg-slate-200/70 hover:text-slate-900 dark:bg-slate-800/70 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white'
                        }`}
                      >
                        <Star className={`h-3 w-3 ${onlyImp ? 'fill-amber-500 text-amber-500' : 'text-slate-400'}`} />
                        المهم بس
                      </button>

                      <button
                        type="button"
                        onClick={() => setOnlyExtra((v) => !v)}
                        aria-pressed={onlyExtra}
                        className={`inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 text-[11px] font-bold transition ${
                          onlyExtra
                            ? 'border-indigo-400/70 bg-indigo-50 text-indigo-800 dark:border-indigo-600/60 dark:bg-indigo-950/50 dark:text-indigo-200'
                            : 'border-transparent bg-slate-100/80 text-slate-600 hover:bg-slate-200/70 hover:text-slate-900 dark:bg-slate-800/70 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white'
                        }`}
                      >
                        <Lightbulb className={`h-3 w-3 ${onlyExtra ? 'text-indigo-500 dark:text-indigo-400' : 'text-slate-400'}`} />
                        الشرح الزيادة
                      </button>

                      <button
                        type="button"
                        onClick={() => setHideSide((v) => !v)}
                        aria-pressed={hideSide}
                        className={`inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 text-[11px] font-bold transition ${
                          hideSide
                            ? 'border-slate-400/70 bg-slate-200 text-slate-900 dark:border-slate-500/60 dark:bg-slate-700 dark:text-white'
                            : 'border-transparent bg-slate-100/80 text-slate-600 hover:bg-slate-200/70 hover:text-slate-900 dark:bg-slate-800/70 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white'
                        }`}
                      >
                        اخفي الجانبي
                      </button>

                      <button
                        type="button"
                        onClick={() => setFollow((v) => !v)}
                        aria-pressed={follow}
                        className={`inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 text-[11px] font-bold transition ${
                          follow
                            ? 'border-indigo-400/60 bg-indigo-50/90 text-indigo-700 dark:border-indigo-600/50 dark:bg-indigo-950/50 dark:text-indigo-200'
                            : 'border-transparent bg-slate-100/80 text-slate-600 hover:bg-slate-200/70 hover:text-slate-900 dark:bg-slate-800/70 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white'
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full transition ${
                            follow ? 'bg-indigo-500 dark:bg-indigo-400' : 'bg-slate-400'
                          }`}
                        />
                        تابع الصوت
                      </button>
                    </>
                  )}
                </div>

                {/* Layout + Font stepper + Edit tools menu */}
                <div className="flex shrink-0 items-center gap-1.5">
                  {hasSlides && (
                    <div className="inline-flex h-7 items-center rounded-lg bg-slate-100 p-0.5 text-[11px] font-bold dark:bg-slate-800/90">
                      <button
                        type="button"
                        onClick={() => setLayoutMode('stage')}
                        className={`inline-flex h-6 cursor-pointer items-center gap-1 whitespace-nowrap rounded-md px-2 transition ${
                          layoutMode === 'stage'
                            ? 'bg-white text-indigo-700 shadow-xs dark:bg-slate-700 dark:text-slate-50'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                        }`}
                      >
                        <PanelLeft className="h-3 w-3" />
                        سلايد ثابت
                      </button>
                      <button
                        type="button"
                        onClick={() => setLayoutMode('cards')}
                        className={`inline-flex h-6 cursor-pointer items-center gap-1 whitespace-nowrap rounded-md px-2 transition ${
                          layoutMode === 'cards'
                            ? 'bg-white text-indigo-700 shadow-xs dark:bg-slate-700 dark:text-slate-50'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                        }`}
                      >
                        <LayoutGrid className="h-3 w-3" />
                        كل البطاقات
                      </button>
                    </div>
                  )}

                  <div className="inline-flex h-7 items-center divide-x divide-x-reverse divide-slate-200 overflow-hidden rounded-lg border border-slate-200/80 bg-slate-50 dark:divide-slate-700 dark:border-slate-700/80 dark:bg-slate-800/80">
                    <button
                      type="button"
                      onClick={() => setFontSize((s) => Math.max(0.88, Number((s - 0.1).toFixed(2))))}
                      aria-label="تصغير الخط"
                      className="h-full cursor-pointer px-2 text-[11px] font-bold text-slate-700 transition hover:bg-slate-200/70 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      أ-
                    </button>
                    <button
                      type="button"
                      onClick={() => setFontSize((s) => Math.min(1.65, Number((s + 0.1).toFixed(2))))}
                      aria-label="تكبير الخط"
                      className="h-full cursor-pointer px-2 text-[11px] font-bold text-slate-700 transition hover:bg-slate-200/70 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      أ+
                    </button>
                  </div>

                  {((hasAudio && segments.length > 0) || (hasSlides && !isCloudOnly) || slideSummaries.length > 0 || Boolean(overview)) && (
                    <div ref={editMenuRef} className="relative">
                      <button
                        type="button"
                        onClick={() => {
                          setEditMenuOpen((v) => !v);
                          setExportMenuOpen(false);
                        }}
                        aria-expanded={editMenuOpen}
                        className={`inline-flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg border px-2.5 text-[11px] font-bold transition ${
                          markImportantMode || editAlignment
                            ? 'border-amber-400 bg-amber-50 text-amber-800 dark:border-amber-600/70 dark:bg-amber-950/60 dark:text-amber-200'
                            : editMenuOpen
                              ? 'border-indigo-400 bg-indigo-50 text-indigo-700 dark:border-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-200'
                              : 'border-slate-200/80 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700/80 dark:bg-slate-800/80 dark:text-slate-200 dark:hover:bg-slate-800'
                        }`}
                      >
                        {realigning || fixingTerms ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <PencilLine className="h-3 w-3" />
                        )}
                        {markImportantMode
                          ? 'جاري تحديد المهم'
                          : editAlignment
                            ? 'جاري تعديل الربط'
                            : realigning
                              ? 'جاري الربط…'
                              : fixingTerms
                                ? 'جاري تصحيح المصطلحات…'
                                : 'تعديل'}
                        <ChevronDown className={`h-3 w-3 transition-transform ${editMenuOpen ? 'rotate-180' : ''}`} />
                      </button>

                      {editMenuOpen && (
                        <div className="absolute left-0 top-full z-30 mt-1.5 w-52 overflow-hidden rounded-xl border border-slate-200 bg-white p-1 shadow-xl dark:border-slate-700 dark:bg-slate-900">
                          {hasAudio && segments.length > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                setMarkImportantMode((v) => !v);
                                setEditMenuOpen(false);
                              }}
                              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-right text-xs font-semibold text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                            >
                              <span className="inline-flex items-center gap-2">
                                <Star className={`h-3.5 w-3.5 ${markImportantMode ? 'fill-amber-500 text-amber-500' : 'text-slate-400'}`} />
                                {markImportantMode ? 'إنهاء تحديد المهم' : 'تحديد المهم يدوياً'}
                              </span>
                              {markImportantMode && <Check className="h-3.5 w-3.5 text-amber-500" />}
                            </button>
                          )}
                          {hasSlides && segments.length > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                setEditAlignment((v) => !v);
                                setEditMenuOpen(false);
                              }}
                              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-right text-xs font-semibold text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                            >
                              <span className="inline-flex items-center gap-2">
                                <PencilLine className={`h-3.5 w-3.5 ${editAlignment ? 'text-amber-500' : 'text-slate-400'}`} />
                                {editAlignment ? 'إنهاء تعديل الربط' : 'تعديل ربط السلايدات'}
                              </span>
                              {editAlignment && <Check className="h-3.5 w-3.5 text-amber-500" />}
                            </button>
                          )}
                          {hasSlides && !isCloudOnly && (
                            <button
                              type="button"
                              disabled={realigning}
                              onClick={() => {
                                setEditMenuOpen(false);
                                handleRealign();
                              }}
                              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-right text-xs font-semibold text-indigo-700 transition hover:bg-indigo-50 disabled:opacity-50 dark:text-indigo-300 dark:hover:bg-indigo-950/60"
                            >
                              {realigning ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Sparkles className="h-3.5 w-3.5" />
                              )}
                              {realigning ? 'جاري الربط…' : 'إعادة ربط السلايدات تلقائياً'}
                            </button>
                          )}
                          {(segments.length > 0 || slideSummaries.length > 0 || Boolean(overview)) && (
                            <button
                              type="button"
                              disabled={fixingTerms}
                              onClick={() => {
                                setEditMenuOpen(false);
                                handleFixTerms();
                              }}
                              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-right text-xs font-semibold text-emerald-700 transition hover:bg-emerald-50 disabled:opacity-50 dark:text-emerald-300 dark:hover:bg-emerald-950/60"
                            >
                              {fixingTerms ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Languages className="h-3.5 w-3.5" />
                              )}
                              {fixingTerms ? 'جاري الفحص والتصحيح…' : 'تصحيح المصطلحات الإنجليزية'}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
            {realignError && (
              <p className="mt-2 border-t border-slate-100 pt-2 text-xs font-semibold text-rose-600 dark:border-slate-800 dark:text-rose-400">
                {realignError}
              </p>
            )}
            {fixTermsError && (
              <p className="mt-2 border-t border-slate-100 pt-2 text-xs font-semibold text-rose-600 dark:border-slate-800 dark:text-rose-400">
                {fixTermsError}
              </p>
            )}

            {/* Collapsible mobile tools drawer */}
            {mobileToolsOpen && (
              <div className="mt-2.5 space-y-3 border-t border-slate-100 pt-3 md:hidden dark:border-slate-800">
                <div className="flex items-center gap-1.5">
                  <div className="relative min-w-0 flex-1">
                    <Search className="pointer-events-none absolute top-1/2 right-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
                    <input
                      type="text"
                      dir="auto"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && searchMatches.length > 0) {
                          e.preventDefault();
                          jumpToSearchMatch(searchCursor + (e.shiftKey ? -1 : 1));
                        }
                      }}
                      placeholder="دوّر في كلام المحاضرة أو السلايدات…"
                      className="min-h-[42px] w-full rounded-xl border border-slate-200 bg-slate-50 pr-9 pl-8 text-sm text-slate-900 placeholder:text-right placeholder:text-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:focus:bg-slate-800"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        onClick={() => setSearchQuery('')}
                        aria-label="مسح البحث"
                        className="absolute top-1/2 left-2.5 -translate-y-1/2 cursor-pointer text-slate-400"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                  {normalizedQuery && (
                    <div className="flex shrink-0 items-center gap-0.5 rounded-xl bg-slate-100 px-2 py-2 text-xs font-bold text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                      <span className="font-num px-1">
                        {searchMatches.length ? `${Math.min(searchCursor + 1, searchMatches.length)}/${searchMatches.length}` : '0'}
                      </span>
                      <button
                        type="button"
                        disabled={!searchMatches.length}
                        onClick={() => jumpToSearchMatch(searchCursor - 1)}
                        className="cursor-pointer rounded p-0.5 disabled:opacity-35"
                      >
                        <ChevronUp className="h-4 w-4" />
                      </button>
                      <button
                        type="button"
                        disabled={!searchMatches.length}
                        onClick={() => jumpToSearchMatch(searchCursor + 1)}
                        className="cursor-pointer rounded p-0.5 disabled:opacity-35"
                      >
                        <ChevronDown className="h-4 w-4" />
                      </button>
                    </div>
                  )}
                </div>

                {hasAudio && effectiveViewMode !== 'summary' && (
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => setOnlyImp((v) => !v)}
                      aria-pressed={onlyImp}
                      className={`flex min-h-[40px] cursor-pointer items-center justify-center gap-1.5 rounded-xl border font-bold transition ${
                        onlyImp
                          ? 'border-amber-400/80 bg-amber-50 text-amber-800 dark:border-amber-600/60 dark:bg-amber-950/50 dark:text-amber-200'
                          : 'border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-700/70 dark:bg-slate-800/70 dark:text-slate-200'
                      }`}
                    >
                      <Star className={`h-3.5 w-3.5 ${onlyImp ? 'fill-amber-500 text-amber-500' : 'text-slate-400'}`} />
                      المهم بس
                    </button>
                    <button
                      type="button"
                      onClick={() => setOnlyExtra((v) => !v)}
                      aria-pressed={onlyExtra}
                      className={`flex min-h-[40px] cursor-pointer items-center justify-center gap-1.5 rounded-xl border font-bold transition ${
                        onlyExtra
                          ? 'border-indigo-400/80 bg-indigo-50 text-indigo-800 dark:border-indigo-600/60 dark:bg-indigo-950/50 dark:text-indigo-200'
                          : 'border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-700/70 dark:bg-slate-800/70 dark:text-slate-200'
                      }`}
                    >
                      <Lightbulb className={`h-3.5 w-3.5 ${onlyExtra ? 'text-indigo-500 dark:text-indigo-400' : 'text-slate-400'}`} />
                      الشرح الزيادة
                    </button>
                    <button
                      type="button"
                      onClick={() => setHideSide((v) => !v)}
                      aria-pressed={hideSide}
                      className={`flex min-h-[40px] cursor-pointer items-center justify-center gap-1.5 rounded-xl border font-bold transition ${
                        hideSide
                          ? 'border-slate-400 bg-slate-200 text-slate-900 dark:border-slate-500 dark:bg-slate-700 dark:text-white'
                          : 'border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-700/70 dark:bg-slate-800/70 dark:text-slate-200'
                      }`}
                    >
                      اخفي الجانبي
                    </button>
                    <button
                      type="button"
                      onClick={() => setFollow((v) => !v)}
                      aria-pressed={follow}
                      className={`flex min-h-[40px] cursor-pointer items-center justify-center gap-1.5 rounded-xl border font-bold transition ${
                        follow
                          ? 'border-indigo-400/80 bg-indigo-50 text-indigo-800 dark:border-indigo-600/60 dark:bg-indigo-950/50 dark:text-indigo-200'
                          : 'border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-700/70 dark:bg-slate-800/70 dark:text-slate-200'
                      }`}
                    >
                      <span className={`h-2 w-2 rounded-full ${follow ? 'bg-indigo-500 dark:bg-indigo-400' : 'bg-slate-400'}`} />
                      تابع الصوت
                    </button>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  {hasAudio && effectiveViewMode !== 'summary' && (
                    <>
                      <button
                        type="button"
                        onClick={() => setFontSize((s) => Math.max(0.88, Number((s - 0.1).toFixed(2))))}
                        className="min-h-[40px] cursor-pointer rounded-xl bg-slate-100 px-3.5 text-xs font-bold text-slate-700 dark:bg-slate-800 dark:text-slate-200"
                      >
                        أ-
                      </button>
                      <button
                        type="button"
                        onClick={() => setFontSize((s) => Math.min(1.65, Number((s + 0.1).toFixed(2))))}
                        className="min-h-[40px] cursor-pointer rounded-xl bg-slate-100 px-3.5 text-xs font-bold text-slate-700 dark:bg-slate-800 dark:text-slate-200"
                      >
                        أ+
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={handleCopyFormatted}
                    className="inline-flex min-h-[40px] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-slate-100 px-3 text-xs font-bold text-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    {copied ? 'تم النسخ' : 'نسخ'}
                  </button>
                  {segments.length > 0 && (
                    <button
                      type="button"
                      onClick={handleCopyTranscriptBySlide}
                      className="inline-flex min-h-[40px] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-slate-100 px-3 text-xs font-bold text-slate-700 dark:bg-slate-800 dark:text-slate-200"
                    >
                      {copiedTranscript ? (
                        <Check className="h-3.5 w-3.5 text-emerald-600" />
                      ) : (
                        <FileText className="h-3.5 w-3.5" />
                      )}
                      {copiedTranscript ? 'تم النسخ' : `نسخ التفريغ بالـ${unitPlural}`}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => downloadLectureMarkdown(lecture)}
                    className="inline-flex min-h-[40px] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-slate-100 px-3 text-xs font-bold text-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Markdown
                  </button>
                  {hasSlides && (
                    <div className="flex w-full gap-2">
                      <button
                        type="button"
                        onClick={() => setLayoutMode('stage')}
                        className={`flex min-h-[40px] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl text-xs font-bold ${
                          layoutMode === 'stage'
                            ? 'bg-indigo-600 text-white'
                            : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200'
                        }`}
                      >
                        <PanelLeft className="h-3.5 w-3.5" />
                        سلايد ثابت
                      </button>
                      <button
                        type="button"
                        onClick={() => setLayoutMode('cards')}
                        className={`flex min-h-[40px] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl text-xs font-bold ${
                          layoutMode === 'cards'
                            ? 'bg-indigo-600 text-white'
                            : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200'
                        }`}
                      >
                        <LayoutGrid className="h-3.5 w-3.5" />
                        كل البطاقات
                      </button>
                    </div>
                  )}
                  {hasAudio && segments.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setMarkImportantMode((v) => !v)}
                      className={`inline-flex min-h-[40px] cursor-pointer items-center justify-center gap-1.5 rounded-xl px-3 text-xs font-bold ${
                        markImportantMode
                          ? 'bg-amber-100 text-amber-900 dark:bg-amber-900/60 dark:text-amber-100'
                          : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200'
                      }`}
                    >
                      <Star className={`h-3.5 w-3.5 ${markImportantMode ? 'fill-amber-500 text-amber-600' : ''}`} />
                      {markImportantMode ? 'إنهاء التحديد' : 'تحديد المهم'}
                    </button>
                  )}
                  {hasSlides && segments.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setEditAlignment((v) => !v)}
                      className={`inline-flex min-h-[40px] cursor-pointer items-center justify-center gap-1.5 rounded-xl px-3 text-xs font-bold ${
                        editAlignment
                          ? 'bg-amber-100 text-amber-900 dark:bg-amber-900/60 dark:text-amber-100'
                          : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200'
                      }`}
                    >
                      <PencilLine className="h-3.5 w-3.5" />
                      {editAlignment ? 'إنهاء التعديل' : 'تعديل الربط'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleExportPdfBooklet}
                    className="inline-flex min-h-[40px] cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-slate-100 px-3 text-xs font-bold text-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  >
                    <Printer className="h-3.5 w-3.5" />
                    ملزمة PDF
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Compact collapsible utility strip: all 4 chips visible on mobile with zero horizontal scroll */}
          <div className="mb-3 print:hidden">
            <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
              {lecture.result.quality && (
                <button
                  type="button"
                  aria-expanded={activeTopPanel === 'quality'}
                  onClick={() =>
                    setActiveTopPanel((cur) => (cur === 'quality' ? null : 'quality'))
                  }
                  className={`inline-flex min-h-[38px] w-full sm:w-auto cursor-pointer items-center justify-between sm:justify-start gap-1.5 rounded-xl border px-2.5 sm:px-3 text-xs font-bold transition ${
                    activeTopPanel === 'quality'
                      ? 'border-indigo-500 bg-indigo-600 text-white dark:border-indigo-400'
                      : 'border-slate-200/90 bg-white text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/50 dark:border-slate-700/80 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
                  }`}
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">
                      الجودة{' '}
                      <span dir="ltr" className="font-num">
                        {lecture.result.quality.score}/100
                      </span>
                    </span>
                  </span>
                  {activeTopPanel === 'quality' ? (
                    <ChevronUp className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60" />
                  )}
                </button>
              )}

              {(overview || slideSummaries.length > 0) && (
                <button
                  type="button"
                  aria-expanded={activeTopPanel === 'overview'}
                  onClick={() =>
                    setActiveTopPanel((cur) => (cur === 'overview' ? null : 'overview'))
                  }
                  className={`inline-flex min-h-[38px] w-full sm:w-auto cursor-pointer items-center justify-between sm:justify-start gap-1.5 rounded-xl border px-2.5 sm:px-3 text-xs font-bold transition ${
                    activeTopPanel === 'overview'
                      ? 'border-indigo-500 bg-indigo-600 text-white dark:border-indigo-400'
                      : 'border-slate-200/90 bg-white text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/50 dark:border-slate-700/80 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
                  }`}
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <BookOpenText className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">نظرة عامة والفهرس</span>
                  </span>
                  {activeTopPanel === 'overview' ? (
                    <ChevronUp className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60" />
                  )}
                </button>
              )}

              <button
                type="button"
                aria-expanded={activeTopPanel === 'studykit'}
                onClick={() =>
                  setActiveTopPanel((cur) => (cur === 'studykit' ? null : 'studykit'))
                }
                className={`inline-flex min-h-[38px] w-full sm:w-auto cursor-pointer items-center justify-between sm:justify-start gap-1.5 rounded-xl border px-2.5 sm:px-3 text-xs font-bold transition ${
                  activeTopPanel === 'studykit'
                    ? 'border-indigo-500 bg-indigo-600 text-white dark:border-indigo-400'
                    : 'border-slate-200/90 bg-white text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/50 dark:border-slate-700/80 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
                }`}
              >
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">
                    المراجعة
                    <span className="hidden sm:inline"> والاختبار</span>
                    {studyKit &&
                      (studyKit.quiz.length > 0 || studyKit.flashcards.length > 0) && (
                        <span className="font-num mr-1 opacity-80">
                          ({studyKit.quiz.length + studyKit.flashcards.length})
                        </span>
                      )}
                  </span>
                </span>
                {activeTopPanel === 'studykit' ? (
                  <ChevronUp className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60" />
                )}
              </button>

              {hasAudio && importantItems.length > 0 && (
                <button
                  type="button"
                  aria-expanded={activeTopPanel === 'points'}
                  onClick={() =>
                    setActiveTopPanel((cur) => (cur === 'points' ? null : 'points'))
                  }
                  className={`inline-flex min-h-[38px] w-full sm:w-auto cursor-pointer items-center justify-between sm:justify-start gap-1.5 rounded-xl border px-2.5 sm:px-3 text-xs font-bold transition ${
                    activeTopPanel === 'points'
                      ? 'border-amber-500 bg-amber-500 text-white dark:border-amber-400 dark:bg-amber-600'
                      : 'border-amber-200/90 bg-amber-50/70 text-amber-900 hover:border-amber-400 hover:bg-amber-100/70 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-200'
                  }`}
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <Star
                      className={`h-3.5 w-3.5 shrink-0 ${
                        activeTopPanel === 'points'
                          ? 'fill-white text-white'
                          : 'fill-amber-400 text-amber-500'
                      }`}
                    />
                    <span className="truncate">
                      النقاط المهمة (<span className="font-num">{importantItems.length}</span>)
                    </span>
                  </span>
                  {activeTopPanel === 'points' ? (
                    <ChevronUp className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-70" />
                  )}
                </button>
              )}

              {slideSummaries.length === 0 && (
                <button
                  type="button"
                  disabled={generatingSummaries}
                  onClick={handleGenerateSummaries}
                  className="col-span-2 sm:col-span-1 inline-flex min-h-[38px] cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-3 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {generatingSummaries ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      جاري التلخيص…
                    </>
                  ) : (
                    <>
                      <ListChecks className="h-3.5 w-3.5" />
                      ولّد ملخص منظم
                    </>
                  )}
                </button>
              )}
            </div>

            {summaryError && (
              <p className="mt-2 text-xs font-semibold text-rose-600 dark:text-rose-400">
                {summaryError}
              </p>
            )}

            {/* Expanded Panel Area */}
            {activeTopPanel === 'quality' && lecture.result.quality && (
              <div className="mt-3">
                <QualityBadgeBar
                  quality={lecture.result.quality}
                  hasAudio={hasAudio}
                  hasSlides={hasSlides}
                  canFixAlignment={hasSlides && !isCloudOnly}
                  realigning={realigning}
                  generatingSummaries={generatingSummaries}
                  onRealign={handleRealign}
                  onSummarize={handleGenerateSummaries}
                />
              </div>
            )}

            {activeTopPanel === 'overview' && (overview || slideSummaries.length > 0) && (
              <section className="mt-3 rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-slate-800 dark:bg-slate-900/90">
                {overview && (
                  <div>
                    <h2 className="mb-2 text-xs font-bold text-indigo-600 dark:text-indigo-400">
                      نظرة عامة
                    </h2>
                    <p
                      dir="auto"
                      className="text-[0.95rem] leading-[1.85] text-slate-800 dark:text-slate-100"
                    >
                      {overview}
                    </p>
                  </div>
                )}

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
                  <span>
                    <span className="font-num">{slideGroups.length}</span> {unitPlural}
                    {hasAudio && importantItems.length > 0
                      ? ` · ${importantItems.length} نقاط مهمة`
                      : ''}
                  </span>
                  {slideSummaries.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setTocOpen((o) => !o)}
                      className="inline-flex min-h-[34px] cursor-pointer items-center gap-1 font-bold text-indigo-600 hover:underline dark:text-indigo-400"
                    >
                      فهرس {isTopics ? 'المحاور' : 'السلايدات'}
                      {tocOpen ? (
                        <ChevronUp className="h-4 w-4" />
                      ) : (
                        <ChevronDown className="h-4 w-4" />
                      )}
                    </button>
                  )}
                </div>

                {tocOpen && slideSummaries.length > 0 && (
                  <nav className="mt-2 max-h-64 divide-y divide-slate-100 overflow-y-auto border-t border-slate-100 dark:divide-slate-800 dark:border-slate-800">
                    {slideGroups.map((group) => {
                      if (!group.summary) return null;
                      return (
                        <button
                          key={group.slideNumber}
                          type="button"
                          onClick={() => jumpToSlide(group.slideNumber)}
                          className="flex min-h-[42px] w-full cursor-pointer items-center justify-between gap-3 py-2 text-right text-sm text-slate-700 transition hover:text-indigo-600 dark:text-slate-200 dark:hover:text-indigo-400"
                        >
                          <span className="min-w-0 truncate">
                            <span className="font-num ml-2 text-xs text-slate-400">
                              {String(group.slideNumber).padStart(2, '0')}
                            </span>
                            <bdi>{group.summary.title || `${unitLabel} ${group.slideNumber}`}</bdi>
                          </span>
                          {hasAudio && group.firstTime !== null && (
                            <span dir="ltr" className="font-num shrink-0 text-xs text-slate-400">
                              {formatTime(group.firstTime)}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </nav>
                )}
              </section>
            )}

            {activeTopPanel === 'studykit' && (
              <div className="mt-3">
                <StudyKitPanel
                  studyKit={studyKit}
                  generating={generatingKit}
                  error={kitError}
                  unitLabel={unitLabel}
                  lectureTitle={lecture.title}
                  onGenerate={handleGenerateStudyKit}
                  onJumpToSlide={jumpToSlide}
                />
              </div>
            )}

            {activeTopPanel === 'points' && hasAudio && importantItems.length > 0 && (
              <section className="mt-3 rounded-2xl border border-amber-200/80 bg-amber-50/40 p-4 sm:p-5 dark:border-amber-800/50 dark:bg-amber-950/20">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2 text-sm font-bold text-slate-900 sm:text-base dark:text-slate-100">
                    <Star className="h-4 w-4 shrink-0 fill-amber-400 text-amber-500" />
                    النقاط المهمة للامتحان ({importantItems.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => setActiveTopPanel(null)}
                    aria-label="طي النقاط المهمة"
                    className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-slate-500 hover:bg-amber-100/70 dark:hover:bg-amber-900/40"
                  >
                    <ChevronUp className="h-4 w-4" />
                  </button>
                </div>

                <ol className="mt-3 list-decimal space-y-3 pr-5 text-sm leading-relaxed">
                  {importantItems.map(({ seg, index }) => (
                    <li key={index}>
                      <div className="flex flex-wrap items-baseline gap-2">
                        <button
                          type="button"
                          dir="ltr"
                          onClick={() => seekTo(seg.start, index, seg.slide)}
                          className="font-num cursor-pointer rounded bg-indigo-50 px-1.5 py-0.5 text-xs font-semibold text-indigo-700 hover:underline dark:bg-indigo-950/70 dark:text-indigo-300"
                        >
                          {formatTime(seg.start)}
                        </button>
                        <span
                          dir="auto"
                          className="font-semibold text-slate-800 dark:text-slate-100"
                        >
                          {seg.text}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                        {unitLabel} {seg.slide}
                        {seg.why ? ` · ${seg.why}` : ''}
                      </p>
                    </li>
                  ))}
                </ol>
              </section>
            )}
          </div>

          {/* Pinned Single Slide Stage Mode (Default when slides exist) */}
          {effectiveLayoutMode === 'stage' && currentGroup && (
            <section className="scroll-mt-24 grid gap-4 rounded-2xl border border-slate-200 bg-white p-3.5 sm:p-4 md:grid-cols-12 md:items-start dark:border-slate-800 dark:bg-slate-900/90">
              {/* Pinned Slide Column + Personal Notes */}
              <div className="min-w-0 space-y-3 md:sticky md:top-20 md:col-span-6">
                {/* Slide Navigation Bar */}
                <div className="relative z-10 flex min-w-0 items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50 px-2.5 py-1.5 dark:border-slate-700/70 dark:bg-slate-800/70">
                  <button
                    type="button"
                    disabled={safeCurrentSlide <= 1}
                    onClick={() => setCurrentSlide((s) => Math.max(1, s - 1))}
                    aria-label="السلايد السابق"
                    className="inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-white text-slate-700 shadow-xs transition hover:bg-indigo-50 hover:text-indigo-700 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    <ChevronRight className="h-4 w-4" />
                  </button>

                  <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs font-bold text-slate-700 dark:text-slate-200">
                    <select
                      aria-label={`اختر ${unitLabel}`}
                      value={safeCurrentSlide}
                      onChange={(e) => setCurrentSlide(Number(e.target.value))}
                      className="w-full min-w-0 max-w-full flex-1 cursor-pointer truncate rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-bold text-slate-800 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                    >
                      {slideGroups.map((g) => (
                        <option key={g.slideNumber} value={g.slideNumber}>
                          {g.slideNumber}. {g.summary?.title || `${unitLabel} ${g.slideNumber}`}
                        </option>
                      ))}
                    </select>
                    <span dir="ltr" className="font-num shrink-0 text-[11px] text-slate-500 dark:text-slate-400">
                      / {slideCount}
                    </span>
                  </div>

                  <button
                    type="button"
                    disabled={safeCurrentSlide >= slideCount}
                    onClick={() => setCurrentSlide((s) => Math.min(slideCount, s + 1))}
                    aria-label="السلايد التالي"
                    className="inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-white text-slate-700 shadow-xs transition hover:bg-indigo-50 hover:text-indigo-700 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </button>
                </div>

                {(!isCloudOnly || Boolean(pdfDoc)) &&
                  (isPptSlides ? (
                    <PptSlideView
                      disableSticky
                      asset={
                        lecture.result?.slideAssets?.find(
                          (a) => a.slide === safeCurrentSlide
                        ) || {
                          slide: safeCurrentSlide,
                          text: '',
                          media: [],
                          externalLinks: [],
                        }
                      }
                      lectureId={lectureId}
                      totalSlides={slideCount}
                      mediaToken={lecture.mediaToken}
                      mediaTokenExp={lecture.mediaTokenExp}
                    />
                  ) : (
                    <SlideCanvas
                      pdf={pdfDoc}
                      pageNumber={safeCurrentSlide}
                      totalSlides={slideCount}
                    />
                  ))}

                {isCloudOnly && !pdfDoc && hasSlides && (
                  <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/80 p-4 dark:border-slate-700 dark:bg-slate-800/40">
                    <div className="mb-2 flex items-center justify-between gap-2 text-xs font-bold text-slate-600 dark:text-slate-300">
                      <span>
                        {unitLabel} {safeCurrentSlide} من {slideCount}
                      </span>
                      <span className="text-[11px] font-medium text-amber-700 dark:text-amber-300">
                        صورة السلايد غير متاحة حالياً
                      </span>
                    </div>
                    {currentGroup.summary?.sourceText || slideAssetBySlide.get(safeCurrentSlide)?.text ? (
                      <p
                        dir="auto"
                        className="max-h-64 overflow-y-auto whitespace-pre-wrap rounded-lg bg-white p-3 text-xs leading-relaxed text-slate-700 dark:bg-slate-900/70 dark:text-slate-200"
                      >
                        {currentGroup.summary?.sourceText || slideAssetBySlide.get(safeCurrentSlide)?.text}
                      </p>
                    ) : (
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        ارفع ملف السلايدات (PDF) من الشريط فوق عشان تعرض صور السلايدات وتتحفظ في Google Drive.
                      </p>
                    )}
                  </div>
                )}

                <SlideNoteBox
                  slideNumber={safeCurrentSlide}
                  unitLabel={unitLabel}
                  value={slideNotes[String(safeCurrentSlide)] || ''}
                  onSave={handleSaveSlideNote}
                />
              </div>

              {/* Synchronized Summary + Transcript Column */}
              <div className="min-w-0 space-y-5 md:col-span-6">
                {effectiveViewMode !== 'transcript' && renderSummaryBlock(currentGroup, false)}

                {hasAudio && effectiveViewMode !== 'summary' && (
                  <div
                    className={
                      effectiveViewMode === 'both' && currentGroup.summary
                        ? 'border-t border-slate-100 pt-4 dark:border-slate-800'
                        : ''
                    }
                  >
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-xs font-bold text-slate-600 dark:text-slate-300">
                        <BookOpenText className="h-3.5 w-3.5" />
                        <span>التفريغ الصوتي</span>
                      </div>
                      <div className="inline-flex rounded-lg bg-slate-100 p-0.5 text-[11px] font-bold dark:bg-slate-800">
                        <button
                          type="button"
                          onClick={() => setStageTranscriptScope('slide')}
                          className={`cursor-pointer rounded-md px-2.5 py-1 transition ${
                            stageTranscriptScope === 'slide'
                              ? 'bg-white text-indigo-700 shadow-xs dark:bg-slate-700 dark:text-slate-50'
                              : 'text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          السلايد ده ({currentGroup.entries.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setStageTranscriptScope('all')}
                          className={`cursor-pointer rounded-md px-2.5 py-1 transition ${
                            stageTranscriptScope === 'all'
                              ? 'bg-white text-indigo-700 shadow-xs dark:bg-slate-700 dark:text-slate-50'
                              : 'text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          كل التفريغ
                        </button>
                      </div>
                    </div>

                    <div
                      ref={stageTranscriptScrollRef}
                      className="max-h-[68vh] overflow-y-auto pl-1 leading-[2]"
                      style={{ fontSize: `${fontSize}rem` }}
                    >
                      {(stageTranscriptScope === 'slide' ? [currentGroup] : slideGroups).map(
                        (grp) => {
                          if (stageTranscriptScope === 'all' && grp.entries.length === 0) return null;
                          if (onlyImp && !grp.hasImp) return null;
                          if (onlyExtra && !grp.hasExtra) return null;
                          if (normalizedQuery && !grp.hasMatch) return null;

                          return (
                            <div
                              key={grp.slideNumber}
                              className={
                                stageTranscriptScope === 'all'
                                  ? `mb-4 rounded-xl border p-3 transition ${
                                      grp.slideNumber === safeCurrentSlide
                                        ? 'border-indigo-300 bg-indigo-50/40 dark:border-indigo-700 dark:bg-indigo-950/25'
                                        : 'border-slate-100 bg-slate-50/40 dark:border-slate-800 dark:bg-slate-900/40'
                                    }`
                                  : ''
                              }
                            >
                              {stageTranscriptScope === 'all' && (
                                <button
                                  type="button"
                                  onClick={() => setCurrentSlide(grp.slideNumber)}
                                  className="mb-2 inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-bold text-indigo-600 hover:underline dark:text-indigo-400"
                                >
                                  <span className="font-num">
                                    {unitLabel} {grp.slideNumber}
                                  </span>
                                  {grp.summary?.title && (
                                    <span className="text-slate-500 dark:text-slate-400">
                                      · {grp.summary.title}
                                    </span>
                                  )}
                                </button>
                              )}

                              {grp.entries.length === 0 ? (
                                <p className="rounded-xl bg-slate-50 px-3 py-4 text-sm text-slate-400 dark:bg-slate-800/40">
                                  (مفيش كلام اتقال في {unitLabel} {grp.slideNumber})
                                </p>
                              ) : (
                                <>
                                {normalizedQuery && !grp.hasSegMatch && grp.hasMatch && (
                                  <p className="mb-3 rounded-lg bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                                    النتيجة موجودة في نص أو ملخص {unitLabel} {grp.slideNumber}
                                  </p>
                                )}
                                {grp.runs.map((run, rIdx) => {
                                  const visibleItems = run.items.filter(({ seg }) => {
                                    if (onlyImp && !seg.important) return false;
                                    if (onlyExtra && seg.kind !== 'extra') return false;
                                    if (hideSide && seg.kind === 'side' && !seg.important)
                                      return false;
                                    if (
                                      searchTokens.length &&
                                      grp.hasSegMatch &&
                                      !matchesSmartTokens(
                                        seg.why ? `${seg.text} ${seg.why}` : seg.text,
                                        searchTokens
                                      )
                                    ) {
                                      return false;
                                    }
                                    return true;
                                  });
                                  if (!visibleItems.length) return null;

                                  return (
                                    <p key={rIdx} dir={dominantDir} className="mb-4 last:mb-0">
                                      <button
                                        type="button"
                                        dir="ltr"
                                        onClick={() =>
                                          seekTo(
                                            visibleItems[0].seg.start,
                                            visibleItems[0].index,
                                            grp.slideNumber
                                          )
                                        }
                                        className="font-num me-2.5 inline-block cursor-pointer rounded bg-indigo-50 px-1.5 py-0.5 leading-none align-baseline text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100 hover:underline dark:bg-indigo-950/70 dark:text-indigo-300 dark:hover:bg-indigo-900/60"
                                      >
                                        {formatTime(visibleItems[0].seg.start)}
                                      </button>{' '}
                                      {visibleItems.map(({ seg, index }) => {
                                        const isActive = index === activeIndex;
                                        let tone = 'hover:underline hover:decoration-dotted';
                                        if (seg.important) {
                                          tone =
                                            'bg-amber-200/80 font-semibold text-slate-900 px-1 dark:bg-amber-500/30 dark:text-amber-50';
                                        } else if (seg.kind === 'extra') {
                                          tone =
                                            'bg-indigo-50 text-slate-900 px-0.5 dark:bg-indigo-950/60 dark:text-slate-100';
                                        } else if (seg.kind === 'side') {
                                          tone = 'opacity-60 text-[0.92em]';
                                        } else if (seg.low) {
                                          tone =
                                            'opacity-65 underline decoration-dotted decoration-slate-400';
                                        }
                                        const activeClass = isActive
                                          ? seg.important
                                            ? 'ring-2 ring-amber-500'
                                            : 'bg-sky-200/80 dark:bg-sky-700/60'
                                          : '';

                                        return (
                                            <span
                                              key={index}
                                              data-seg-imp={seg.important ? '1' : undefined}
                                              ref={(el) => {
                                                segRefs.current[index] = el;
                                              }}
                                              onClick={() =>
                                                seekTo(seg.start, index, seg.slide)
                                              }
                                              title={
                                                seg.important
                                                  ? seg.why || 'مهم'
                                                  : seg.low
                                                  ? 'الصوت هنا مش واضح'
                                                  : seg.kind === 'extra'
                                                  ? 'شرح أو مثال زيادة'
                                                  : undefined
                                              }
                                              className={`group/seg cursor-pointer rounded-sm ${tone} ${activeClass}`}
                                            >
                                              {seg.pauseBefore && seg.pauseBefore >= 5 && (
                                                <span className="mx-1 inline-block rounded bg-slate-100 px-1.5 py-0.5 align-middle text-[10px] font-medium text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                                                  سكتة {Math.round(seg.pauseBefore)}ث
                                                </span>
                                              )}
                                              {(markImportantMode || editAlignment || seg.userPinned) && (
                                                <button
                                                  type="button"
                                                  onClick={(e) => {
                                                    e.stopPropagation();
                                                    handleToggleImportant(index);
                                                  }}
                                                  title={seg.important ? 'إزالة من النقط المهمة' : 'تحديد كمهم للامتحان'}
                                                  aria-label={seg.important ? 'إزالة من النقط المهمة' : 'تحديد كمهم للامتحان'}
                                                  className="mx-0.5 inline-flex cursor-pointer items-center justify-center rounded p-0.5 align-middle transition hover:bg-amber-100 dark:hover:bg-amber-900/50"
                                                >
                                                  <Star
                                                    className={`h-3 w-3 ${
                                                      seg.important
                                                        ? 'fill-amber-500 text-amber-600'
                                                        : 'text-slate-400 hover:text-amber-500'
                                                    }`}
                                                  />
                                                </button>
                                              )}
                                              {editAlignment && (
                                                <select
                                                  aria-label={`نقل الجملة إلى ${unitLabel}`}
                                                  value={seg.slide}
                                                  onClick={(e) => e.stopPropagation()}
                                                  onChange={(e) => {
                                                    e.stopPropagation();
                                                    handleReassignSegment(
                                                      index,
                                                      Number(e.target.value)
                                                    );
                                                  }}
                                                  className="font-num mx-1 inline-block cursor-pointer rounded border border-amber-400 bg-amber-50 px-1 py-0.5 align-middle text-[10px] font-bold text-amber-900 dark:bg-amber-950 dark:text-amber-100"
                                                >
                                                  {Array.from(
                                                    { length: slideCount },
                                                    (_, si) => si + 1
                                                  ).map((sn) => (
                                                    <option key={sn} value={sn}>
                                                      س{sn}
                                                    </option>
                                                  ))}
                                                </select>
                                              )}
                                              {renderHighlighted(seg.text, index === activeSearchSegIndex)}{' '}
                                            </span>
                                        );
                                      })}
                                    </p>
                                  );
                                })
                                }
                                </>
                              )}
                            </div>
                          );
                        }
                      )}
                    </div>
                  </div>
                )}
              </div>
            </section>
          )}

          {/* Section / Slide Cards Mode */}
          {effectiveLayoutMode === 'cards' && (
          <div className="space-y-5">
            {slideGroups.map((group) => {
              if (onlyImp && effectiveViewMode !== 'summary' && !group.hasImp) return null;
              if (onlyExtra && effectiveViewMode !== 'summary' && !group.hasExtra) return null;
              if (normalizedQuery && !group.hasMatch) return null;

              const isDeepLinkedSlide = initialSlide === group.slideNumber;
              const isTopicCard = !hasSlides;

              return (
                <section
                  key={group.slideNumber}
                  id={`s${group.slideNumber}`}
                  className={`scroll-mt-28 rounded-2xl border bg-white break-inside-avoid dark:bg-slate-900/90 ${
                    isDeepLinkedSlide
                      ? 'border-indigo-400 ring-2 ring-indigo-500/20 dark:border-indigo-500'
                      : 'border-slate-200 dark:border-slate-800'
                  } ${
                    hasSlides
                      ? 'grid gap-5 p-4 sm:p-5 lg:grid-cols-2 lg:items-start'
                      : 'p-4 sm:p-6'
                  }`}
                >
                  {hasSlides && (!isCloudOnly || Boolean(pdfDoc)) ? (
                    <div className="space-y-3 lg:sticky lg:top-20">
                      {isPptSlides ? (
                        <PptSlideView
                          disableSticky
                          asset={
                            lecture.result?.slideAssets?.find(
                              (a) => a.slide === group.slideNumber
                            ) || {
                              slide: group.slideNumber,
                              text: '',
                              media: [],
                              externalLinks: [],
                            }
                          }
                          lectureId={lectureId}
                          totalSlides={slideCount}
                          mediaToken={lecture.mediaToken}
                          mediaTokenExp={lecture.mediaTokenExp}
                        />
                      ) : (
                        <SlideCanvas
                          pdf={pdfDoc}
                          pageNumber={group.slideNumber}
                          totalSlides={slideCount}
                        />
                      )}
                      <SlideNoteBox
                        slideNumber={group.slideNumber}
                        unitLabel={unitLabel}
                        value={slideNotes[String(group.slideNumber)] || ''}
                        onSave={handleSaveSlideNote}
                      />
                    </div>
                  ) : (
                    /* Clean editorial header for audio-only topic sections or cloud-only slides without PDF */
                    <div className="mb-4 space-y-2 border-b border-slate-100 pb-3 dark:border-slate-800">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <h2
                            dir="auto"
                            className="text-base font-bold text-slate-900 sm:text-lg dark:text-slate-50"
                          >
                            <span className="font-num ml-2 text-indigo-600 dark:text-indigo-400">
                              {String(group.slideNumber).padStart(2, '0')}.
                            </span>
                            {group.summary?.title || `${unitLabel} ${group.slideNumber}`}
                          </h2>
                        </div>
                        {hasAudio && group.firstTime !== null && (
                          <button
                            type="button"
                            dir="ltr"
                            onClick={() => seekTo(group.firstTime!)}
                            className="font-num inline-flex min-h-[36px] shrink-0 cursor-pointer items-center text-xs font-semibold text-indigo-600 hover:underline dark:text-indigo-400"
                          >
                            {formatTime(group.firstTime)}
                          </button>
                        )}
                      </div>
                      {hasSlides && isCloudOnly && !pdfDoc && (group.summary?.sourceText || slideAssetBySlide.get(group.slideNumber)?.text) && (
                        <p
                          dir="auto"
                          className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border border-slate-200/70 bg-slate-50/80 p-3 text-xs leading-relaxed text-slate-700 dark:border-slate-700/70 dark:bg-slate-800/40 dark:text-slate-200"
                        >
                          {group.summary?.sourceText || slideAssetBySlide.get(group.slideNumber)?.text}
                        </p>
                      )}
                    </div>
                  )}

                  <div className="min-w-0 space-y-5">
                    {effectiveViewMode !== 'transcript' && renderSummaryBlock(group, isTopicCard)}

                    {/* Personal note under topic cards (when no slide column exists) */}
                    {(!hasSlides || (isCloudOnly && !pdfDoc)) && (
                      <SlideNoteBox
                        slideNumber={group.slideNumber}
                        unitLabel={unitLabel}
                        value={slideNotes[String(group.slideNumber)] || ''}
                        onSave={handleSaveSlideNote}
                      />
                    )}

                    {/* Verbatim Transcript */}
                    {hasAudio && effectiveViewMode !== 'summary' && (
                      <div
                        className={
                          effectiveViewMode === 'both' && group.summary
                            ? 'border-t border-slate-100 pt-4 dark:border-slate-800'
                            : ''
                        }
                      >
                        {effectiveViewMode === 'both' && group.summary && (
                          <div className="mb-3 flex items-center gap-1.5 text-xs font-bold text-slate-500 dark:text-slate-400">
                            <BookOpenText className="h-3.5 w-3.5" />
                            <span>النص الكامل</span>
                          </div>
                        )}
                        <div className="leading-[2]" style={{ fontSize: `${fontSize}rem` }}>
                          {group.entries.length === 0 ? (
                            <p className="text-sm text-slate-400">
                              (مفيش كلام اتقال في الجزء ده)
                            </p>
                          ) : (
                            <>
                            {normalizedQuery && !group.hasSegMatch && group.hasMatch && (
                              <p className="mb-3 rounded-lg bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                                النتيجة موجودة في نص أو ملخص {unitLabel} {group.slideNumber}
                              </p>
                            )}
                            {group.runs.map((run, rIdx) => {
                              const visibleItems = run.items.filter(({ seg }) => {
                                if (onlyImp && !seg.important) return false;
                                if (onlyExtra && seg.kind !== 'extra') return false;
                                if (hideSide && seg.kind === 'side' && !seg.important) return false;
                                if (
                                  searchTokens.length &&
                                  group.hasSegMatch &&
                                  !matchesSmartTokens(
                                    seg.why ? `${seg.text} ${seg.why}` : seg.text,
                                    searchTokens
                                  )
                                ) {
                                  return false;
                                }
                                return true;
                              });
                              if (!visibleItems.length) return null;

                              return (
                                <p key={rIdx} dir={dominantDir} className="mb-4 last:mb-0">
                                  <button
                                    type="button"
                                    dir="ltr"
                                    onClick={() => seekTo(visibleItems[0].seg.start)}
                                    className="font-num me-2.5 inline-block cursor-pointer rounded bg-indigo-50 px-1.5 py-0.5 leading-none align-baseline text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100 hover:underline dark:bg-indigo-950/70 dark:text-indigo-300 dark:hover:bg-indigo-900/60"
                                  >
                                    {formatTime(visibleItems[0].seg.start)}
                                  </button>{' '}
                                  {visibleItems.map(({ seg, index }) => {
                                    const isActive = index === activeIndex;
                                    let tone = 'hover:underline hover:decoration-dotted';
                                    if (seg.important) {
                                      tone =
                                        'bg-amber-200/80 font-semibold text-slate-900 px-1 dark:bg-amber-500/30 dark:text-amber-50';
                                    } else if (seg.kind === 'extra') {
                                      tone =
                                        'bg-indigo-50 text-slate-900 px-0.5 dark:bg-indigo-950/60 dark:text-slate-100';
                                    } else if (seg.kind === 'side') {
                                      tone = 'opacity-60 text-[0.92em]';
                                    } else if (seg.low) {
                                      tone =
                                        'opacity-65 underline decoration-dotted decoration-slate-400';
                                    }
                                    const activeClass = isActive
                                      ? seg.important
                                        ? 'ring-2 ring-amber-500'
                                        : 'bg-sky-200/80 dark:bg-sky-700/60'
                                      : '';

                                    return (
                                      <span
                                        key={index}
                                        data-seg-imp={seg.important ? '1' : undefined}
                                        ref={(el) => {
                                          segRefs.current[index] = el;
                                        }}
                                        onClick={() => seekTo(seg.start, index, seg.slide)}
                                        title={
                                          seg.important
                                            ? seg.why || 'مهم'
                                            : seg.low
                                            ? 'الصوت هنا مش واضح'
                                            : seg.kind === 'extra'
                                            ? 'شرح أو مثال زيادة'
                                            : undefined
                                        }
                                        className={`cursor-pointer rounded-sm ${tone} ${activeClass}`}
                                      >
                                        {seg.pauseBefore && seg.pauseBefore >= 5 && (
                                          <span className="mx-1 inline-block rounded bg-slate-100 px-1.5 py-0.5 align-middle text-[10px] font-medium text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                                            سكتة {Math.round(seg.pauseBefore)}ث
                                          </span>
                                        )}
                                        {(markImportantMode || editAlignment || seg.userPinned) && (
                                          <button
                                            type="button"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              handleToggleImportant(index);
                                            }}
                                            title={seg.important ? 'إزالة من النقط المهمة' : 'تحديد كمهم للامتحان'}
                                            aria-label={seg.important ? 'إزالة من النقط المهمة' : 'تحديد كمهم للامتحان'}
                                            className="mx-0.5 inline-flex cursor-pointer items-center justify-center rounded p-0.5 align-middle transition hover:bg-amber-100 dark:hover:bg-amber-900/50"
                                          >
                                            <Star
                                              className={`h-3 w-3 ${
                                                seg.important
                                                  ? 'fill-amber-500 text-amber-600'
                                                  : 'text-slate-400 hover:text-amber-500'
                                              }`}
                                            />
                                          </button>
                                        )}
                                        {editAlignment && hasSlides && (
                                          <select
                                            aria-label={`نقل الجملة إلى ${unitLabel}`}
                                            value={seg.slide}
                                            onClick={(e) => e.stopPropagation()}
                                            onChange={(e) => {
                                              e.stopPropagation();
                                              handleReassignSegment(index, Number(e.target.value));
                                            }}
                                            className="font-num mx-1 inline-block cursor-pointer rounded border border-amber-400 bg-amber-50 px-1 py-0.5 align-middle text-[10px] font-bold text-amber-900 dark:bg-amber-950 dark:text-amber-100"
                                          >
                                            {Array.from(
                                              { length: slideCount },
                                              (_, si) => si + 1
                                            ).map((sn) => (
                                              <option key={sn} value={sn}>
                                                س{sn}
                                              </option>
                                            ))}
                                          </select>
                                        )}
                                        {renderHighlighted(seg.text, index === activeSearchSegIndex)}{' '}
                                      </span>
                                    );
                                  })}
                                </p>
                              );
                            })
                            }
                            </>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </section>
              );
            })}
          </div>
          )}

          {/* Floating Feedback Toast */}
          {shortcutToast && (
            <div className="pointer-events-none fixed bottom-24 left-1/2 z-40 -translate-x-1/2 whitespace-nowrap rounded-full bg-slate-900/90 px-4 py-1.5 text-xs font-bold text-white shadow-lg dark:bg-slate-100 dark:text-slate-900 print:hidden">
              {shortcutToast}
            </div>
          )}

          {/* Compact Bottom Audio Player (server stream OR permanent IndexedDB copy) */}
          {hasAudioFile && effectiveAudioSrc && (
            <div className="fixed inset-x-0 bottom-0 z-30 border-t border-slate-200 bg-white/95 px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur dark:border-slate-800 dark:bg-slate-900/95 print:hidden">
              <div className="mx-auto max-w-4xl">
                <AudioTimelineBar
                  segments={segments}
                  duration={audioDuration || durationSec}
                  unitLabel={unitLabel}
                  updaterRef={timelineUpdaterRef}
                  onSeek={(t, slide, segIndex) => seekTo(t, segIndex, slide)}
                />
                <div className="flex items-center gap-2">
                  <audio
                    key={`${audioReloadKey}:${hasServerAudioFile ? 'srv' : 'loc'}`}
                    ref={audioRef}
                    controls
                    preload="metadata"
                    src={effectiveAudioSrc}
                    onLoadedMetadata={handleAudioLoadedMetadata}
                    onCanPlay={hasServerAudioFile ? () => setAudioError(false) : undefined}
                    onError={hasServerAudioFile ? handleAudioError : undefined}
                    onPlay={startSyncLoop}
                    onPlaying={startSyncLoop}
                    onWaiting={syncPlayback}
                    onPause={stopSyncLoop}
                    onEnded={stopSyncLoop}
                    onSeeked={syncPlayback}
                    onTimeUpdate={syncPlayback}
                    onRateChange={handleAudioRateChange}
                    className="h-9 min-w-0 flex-1 sm:h-10"
                  />
                  {/* Mobile single cycle button */}
                  <button
                    type="button"
                    dir="ltr"
                    onClick={cyclePlaybackRate}
                    className="font-num min-h-[38px] shrink-0 cursor-pointer rounded-lg bg-slate-100 px-3 text-xs font-bold text-slate-800 sm:hidden dark:bg-slate-800 dark:text-slate-100"
                  >
                    {playbackRate}x
                  </button>
                  {/* Desktop speed buttons */}
                  <div className="hidden shrink-0 items-center gap-1 sm:flex" dir="ltr">
                    {PLAYBACK_RATES.map((rate) => (
                      <button
                        key={rate}
                        type="button"
                        aria-pressed={playbackRate === rate}
                        onClick={() => applyPlaybackRate(rate)}
                        className={`font-num cursor-pointer rounded-lg px-2 py-1 text-xs font-bold transition ${
                          playbackRate === rate
                            ? 'bg-indigo-600 text-white'
                            : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300'
                        }`}
                      >
                        {rate}x
                      </button>
                    ))}
                  </div>
                </div>
                {audioError && !localAudioUrl && (
                  <div className="mt-1.5 flex items-center justify-center gap-2 text-xs font-semibold text-rose-600 dark:text-rose-400">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>تعذّر تحميل الصوت مؤقتاً.</span>
                    <button
                      type="button"
                      onClick={handleManualAudioRetry}
                      className="cursor-pointer underline hover:opacity-80"
                    >
                      إعادة المحاولة
                    </button>
                  </div>
                )}
                <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                  <div className="hidden items-center gap-3 sm:flex">
                    <Keyboard className="h-3 w-3" />
                    <span>
                      <kbd className="rounded border border-slate-300 px-1 font-mono text-[10px] dark:border-slate-700">Space</kbd> تشغيل/إيقاف
                    </span>
                    <span>
                      <kbd className="rounded border border-slate-300 px-1 font-mono text-[10px] dark:border-slate-700">←</kbd> /{' '}
                      <kbd className="rounded border border-slate-300 px-1 font-mono text-[10px] dark:border-slate-700">→</kbd> ±5 ثواني
                    </span>
                    <span>
                      <kbd className="rounded border border-slate-300 px-1 font-mono text-[10px] dark:border-slate-700">M</kbd> كتم
                    </span>
                    <span>
                      <kbd className="rounded border border-slate-300 px-1 font-mono text-[10px] dark:border-slate-700">[</kbd> /{' '}
                      <kbd className="rounded border border-slate-300 px-1 font-mono text-[10px] dark:border-slate-700">]</kbd> السرعة
                    </span>
                  </div>
                  {user?.uid && (
                    <div className="mr-auto flex flex-wrap items-center gap-2">
                      {lecture?.driveAudioFileId ? (
                        <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-400">
                          <Check className="h-3.5 w-3.5" />
                          الصوت في Drive
                        </span>
                      ) : driveSyncState === 'uploading' ? (
                        <span className="inline-flex items-center gap-1.5 font-semibold text-indigo-600 dark:text-indigo-400">
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          جاري حفظ الصوت… <span className="font-num">{driveProgress}%</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleSaveToDrive()}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 font-bold text-indigo-700 transition hover:bg-indigo-100 dark:border-indigo-800/70 dark:bg-indigo-950/50 dark:text-indigo-300 dark:hover:bg-indigo-900/50"
                        >
                          <Cloud className="h-3 w-3" />
                          حفظ الصوت في Drive
                        </button>
                      )}
                      {hasSlides && !isPptSlides && (!isCloudOnly || Boolean(localSlidesUrl)) && (
                        lecture?.driveSlidesFileId ? (
                          <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-400">
                            <Check className="h-3.5 w-3.5" />
                            السلايدات في Drive
                          </span>
                        ) : driveSlidesSyncState === 'uploading' ? (
                          <span className="inline-flex items-center gap-1.5 font-semibold text-indigo-600 dark:text-indigo-400">
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            جاري حفظ السلايدات… <span className="font-num">{driveSlidesProgress}%</span>
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleSaveSlidesToDrive()}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 font-bold text-indigo-700 transition hover:bg-indigo-100 dark:border-indigo-800/70 dark:bg-indigo-950/50 dark:text-indigo-300 dark:hover:bg-indigo-900/50"
                          >
                            <FileText className="h-3 w-3" />
                            حفظ السلايدات في Drive
                          </button>
                        )
                      )}
                      {(driveError || driveSlidesError) && (
                        <span
                          className="max-w-[220px] truncate font-semibold text-rose-600 dark:text-rose-400"
                          title={driveError || driveSlidesError}
                        >
                          {driveError || driveSlidesError}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>

    {/* Public Share Link & Text Summary Modal */}
    {shareModalOpen && lecture && (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs print:hidden"
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-modal-title"
        onClick={() => setShareModalOpen(false)}
      >
        <div
          className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-xl dark:border-slate-700 dark:bg-slate-900"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 id="share-modal-title" className="inline-flex items-center gap-2 text-base font-bold text-slate-900 dark:text-slate-100">
              <Share2 className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
              مشاركة المحاضرة
            </h2>
            <button
              type="button"
              aria-label="إغلاق"
              onClick={() => setShareModalOpen(false)}
              className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="space-y-4">
            {/* Public link section */}
            <div className="rounded-xl border border-indigo-200/80 bg-indigo-50/50 p-3.5 dark:border-indigo-900/60 dark:bg-indigo-950/25">
              <div className="mb-1 flex items-center gap-1.5 text-xs font-bold text-indigo-900 dark:text-indigo-200">
                <Link2 className="h-3.5 w-3.5" />
                رابط لزملائك (بدون تسجيل دخول)
              </div>
              <p className="mb-3 text-[11px] leading-relaxed text-slate-600 dark:text-slate-300">
                أي زميل معاه الرابط يقدر يفتح الملخص والنظرة العامة والتفريغ والأسئلة للقراءة فقط — من غير ملاحظاتك الشخصية أو ملفات حسابك.
              </p>

              {lecture.shareId ? (
                <div className="space-y-2">
                  <input
                    type="text"
                    readOnly
                    dir="ltr"
                    value={buildShareUrl(lecture.shareId)}
                    onFocus={(e) => e.currentTarget.select()}
                    className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={handleCopyShareLink}
                      className="inline-flex min-h-[36px] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-indigo-600 px-3 text-xs font-bold text-white hover:bg-indigo-700"
                    >
                      {shareLinkCopied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      {shareLinkCopied ? 'تم النسخ' : 'نسخ الرابط'}
                    </button>
                    <a
                      href={`/share/${lecture.shareId}`}
                      className="inline-flex min-h-[36px] items-center justify-center rounded-lg border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                    >
                      معاينة
                    </a>
                    <button
                      type="button"
                      disabled={shareBusy}
                      onClick={handleRevokeShareLink}
                      className="inline-flex min-h-[36px] cursor-pointer items-center justify-center rounded-lg border border-rose-200 bg-white px-3 text-xs font-bold text-rose-600 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-900/60 dark:bg-slate-900 dark:text-rose-400"
                    >
                      إلغاء الرابط
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={shareBusy}
                  onClick={handleCreateShareLink}
                  className="inline-flex min-h-[38px] w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-indigo-600 px-3 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {shareBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Link2 className="h-3.5 w-3.5" />}
                  إنشاء رابط مشاركة
                </button>
              )}

              {shareError && (
                <p className="mt-2 text-xs font-semibold text-rose-600 dark:text-rose-400">
                  {shareError}
                </p>
              )}
            </div>

            {/* Classic plain text share preserved */}
            <div className="border-t border-slate-100 pt-3 dark:border-slate-800">
              <button
                type="button"
                onClick={handleShareTextSummary}
                className="inline-flex min-h-[38px] w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <Copy className="h-3.5 w-3.5" />
                نسخ أو مشاركة الملخص كنص
              </button>
            </div>
          </div>
        </div>
      </div>
    )}

    {/* Formatted A4 Printable PDF Study Booklet */}
    {lecture?.status === 'done' && lecture.result && (
      <StudyBookletPrint
        lecture={lecture}
        pdfDoc={pdfDoc}
        slideNotes={slideNotes}
        importantItems={importantItems}
        unitLabel={unitLabel}
        unitPlural={unitPlural}
        active={printBookletActive}
      />
    )}
    </>
  );
}
