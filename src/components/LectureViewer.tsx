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
  Highlighter,
  Keyboard,
  Languages,
  LayoutGrid,
  Lightbulb,
  Link2,
  ListChecks,
  Loader2,
  MessageSquareText,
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
  loadCloudCheckpointChunks,
  loadCloudImportantOverrides,
  loadCloudSlideNotes,
  loadCloudSlideOverrides,
  saveCloudCheckpointChunk,
  saveCloudImportantOverrides,
  saveCloudLecture,
  saveCloudLectureDriveAudio,
  saveCloudLectureDriveSlides,
  saveCloudSlideNote,
  saveCloudSlideOverrides,
  saveCloudStudyKit,
  saveCloudSummaries,
  saveSharedLectureToCloud,
  updateCloudLectureImportantCount,
  updateCloudLectureMeta,
} from '../lib/cloudStore';
import { attachAudioChunked } from '../lib/chunkUpload';
import {
  FILE_DRIVE_STATUS_LABELS,
  resolveStrictFileStatus,
  uploadAndVerifyAudioToDrive,
  uploadAndVerifySlidesToDrive,
} from '../lib/driveSync';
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
  isPptxFilename,
  verifyDriveFileExists,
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
import { packSlideImagesToPdf } from '../lib/imagesToPdf';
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
  LectureQaHistoryTurn,
  LectureQaResponse,
  LectureResult,
  SlideSummary,
  StudyKit,
} from '../types/lecture';
import { AskLecturePanel } from './AskLecturePanel';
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
  initialAutoPlay?: boolean;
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
  initialAutoPlay = false,
  theme,
  onToggleTheme,
  onBack,
}: LectureViewerProps) {
  const [lecture, setLecture] = useState<LectureDetail | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [pdfLoadError, setPdfLoadError] = useState(false);
  const [pdfRetryKey, setPdfRetryKey] = useState(0);
  const [searchBarOpen, setSearchBarOpen] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [savingTitle, setSavingTitle] = useState(false);
  const autoTitleAttemptedRef = useRef<string | null>(null);
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState('');
  const [shareLinkCopied, setShareLinkCopied] = useState(false);
  const [shareIncludeNotes, setShareIncludeNotes] = useState(false);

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
    'quality' | 'overview' | 'studykit' | 'points' | 'ask' | null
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
  const [printBookletActive, setPrintBookletActive] = useState(false);

  const [generatingSummaries, setGeneratingSummaries] = useState(false);
  const [summaryError, setSummaryError] = useState('');

  const [generatingKit, setGeneratingKit] = useState(false);
  const [kitError, setKitError] = useState('');

  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState('');
  const [expandedPartialChunks, setExpandedPartialChunks] = useState<Record<number, boolean>>({});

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
  const pendingAutoPlayRef = useRef(false);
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
  const backedUpChunksRef = useRef<Set<string>>(new Set());
  const chunkBackupInFlightRef = useRef(false);

  const [localSlidesUrl, setLocalSlidesUrl] = useState<string | null>(null);
  const [driveSlidesSyncState, setDriveSlidesSyncState] = useState<'idle' | 'uploading' | 'downloading'>('idle');
  const [driveSlidesProgress, setDriveSlidesProgress] = useState<number>(0);
  const [driveSlidesError, setDriveSlidesError] = useState<string>('');
  const localSlidesCacheCheckedRef = useRef<string | null>(null);
  const driveSlidesAutoUploadAttemptedRef = useRef<string | null>(null);
  const driveSlidesAutoDownloadAttemptedRef = useRef<string | null>(null);
  const driveSlidesObjectUrlRef = useRef<string | null>(null);
  const attachSlidesInputRef = useRef<HTMLInputElement | null>(null);
  const pendingSlidesBlobRef = useRef<{ blob: Blob; name: string } | null>(null);
  const [verifiedDriveMap, setVerifiedDriveMap] = useState<Record<string, boolean>>({});
  const verifiedDriveCheckedRef = useRef<Set<string>>(new Set());
  const [driveAuthExpiredKind, setDriveAuthExpiredKind] = useState<'audio' | 'slides' | 'both' | null>(null);
  const [driveReconnectBusy, setDriveReconnectBusy] = useState(false);

  const [cloudSyncState, setCloudSyncState] = useState<'idle' | 'syncing' | 'synced' | 'error'>('idle');
  const [cloudSyncError, setCloudSyncError] = useState<string>('');
  const [cloudSyncCounts, setCloudSyncCounts] = useState<{
    segmentsSaved: number;
    summariesSaved: number;
    summariesFailed?: number;
    slideTextsSaved: number;
    notesSaved?: number;
    studyKitSaved?: boolean;
    verified?: boolean;
    warnings?: string[];
  } | null>(null);
  const cloudSyncedRef = useRef<string | null>(null);
  const cloudMetaLoadedRef = useRef<string | null>(null);
  const slideOverridesSafeRef = useRef<boolean>(false);
  const importantOverridesSafeRef = useRef<boolean>(false);
  const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());
  const [showTimingReport, setShowTimingReport] = useState(false);
  const [timingCopied, setTimingCopied] = useState(false);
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

  const signedMediaFileUrl = useCallback(
    (filename: string) => {
      const base = `/files/${encodeURIComponent(lectureId)}/media/${encodeURIComponent(filename)}`;
      if (lecture?.mediaToken && lecture?.mediaTokenExp) {
        return `${base}?t=${encodeURIComponent(lecture.mediaToken)}&exp=${encodeURIComponent(String(lecture.mediaTokenExp))}`;
      }
      return base;
    },
    [lectureId, lecture?.mediaToken, lecture?.mediaTokenExp]
  );

  const serverRenderedSlideAssets = useMemo(() => {
    if (isCloudOnly || !lecture?.result?.slideAssets?.length) return [];
    return lecture.result.slideAssets
      .filter((a) => Boolean(a.renderedImage))
      .slice()
      .sort((a, b) => a.slide - b.slide);
  }, [isCloudOnly, lecture?.result?.slideAssets]);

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
      setLecture((prev) => {
        if (!prev || prev.id !== data.id) return data;
        const mergedResult =
          data.result && prev.result?.slideNotes && !data.result.slideNotes
            ? { ...data.result, slideNotes: prev.result.slideNotes }
            : data.result && prev.result?.slideNotes && data.result.slideNotes
            ? { ...data.result, slideNotes: { ...data.result.slideNotes, ...prev.result.slideNotes } }
            : data.result;
        return {
          ...data,
          ...(mergedResult ? { result: mergedResult } : {}),
          ...(prev.driveAudioFileId && !data.driveAudioFileId
            ? { driveAudioFileId: prev.driveAudioFileId }
            : {}),
          ...(prev.driveAudioName && !data.driveAudioName
            ? { driveAudioName: prev.driveAudioName }
            : {}),
          ...(prev.driveSlidesFileId && !data.driveSlidesFileId
            ? { driveSlidesFileId: prev.driveSlidesFileId }
            : {}),
          ...(prev.driveSlidesName && !data.driveSlidesName
            ? { driveSlidesName: prev.driveSlidesName }
            : {}),
          ...(prev.shareId && !data.shareId ? { shareId: prev.shareId } : {}),
        };
      });
      document.title = `${data.title} · ملخص المحاضرات`;
      // Auto-sync finished lecture (metadata + summaries + sourceText + full transcript chunks + studyKit + notes)
      // Re-run whenever content counts or summariesStatus change so later-generated parts never stay unsaved.
      const syncSignature = `${data.id}:done:${data.summariesStatus || 'done'}:${data.result?.segments?.length || 0}:${data.result?.slideSummaries?.length || 0}:${data.result?.studyKit ? (data.result.studyKit.quiz?.length || 0) + (data.result.studyKit.flashcards?.length || 0) : 0}`;
      if (
        user?.uid &&
        data.status === 'done' &&
        data.result &&
        cloudSyncedRef.current !== syncSignature
      ) {
        cloudSyncedRef.current = syncSignature;
        setCloudSyncState('syncing');
        setCloudSyncError('');
        saveCloudLecture(user.uid, data)
          .then((counts) => {
            setCloudSyncCounts(counts);
            if (!counts.verified || counts.warnings.length > 0) {
              setCloudSyncState('error');
              setCloudSyncError(counts.warnings.join(' · ') || 'تعذّر تأكيد حفظ كل أجزاء المحاضرة.');
            } else {
              setCloudSyncState('synced');
            }
            setLecture((prev) =>
              prev && prev.id === data.id
                ? {
                    ...prev,
                    hasTranscript: counts.segmentsSaved > 0 || prev.hasTranscript,
                    hasSummaries: counts.summariesSaved > 0 || prev.hasSummaries,
                    hasStudyKit: counts.studyKitSaved || prev.hasStudyKit,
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
                : 'تعذّر حفظ المحاضرة في السحابة — جرّب إعادة المحاولة.'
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
    slideOverridesSafeRef.current = false;
    importantOverridesSafeRef.current = false;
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
    pendingSlidesBlobRef.current = null;
    audioRetriedRef.current = false;
    pendingSeekRef.current = null;
    pendingAutoPlayRef.current = false;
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
    Promise.allSettled([
      loadCloudSlideNotes(user.uid, lecture.id),
      loadCloudSlideOverrides(user.uid, lecture.id),
      loadCloudImportantOverrides(user.uid, lecture.id),
    ]).then(([notesRes, overridesRes, importantRes]) => {
      const cloudNotes = notesRes.status === 'fulfilled' ? notesRes.value : {};
      const cloudOverrides = overridesRes.status === 'fulfilled' ? overridesRes.value : {};
      const cloudImportant = importantRes.status === 'fulfilled' ? importantRes.value : {};

      // Track whether overrides loaded cleanly so a failed read never lets a later write wipe existing cloud edits.
      slideOverridesSafeRef.current = overridesRes.status === 'fulfilled';
      importantOverridesSafeRef.current = importantRes.status === 'fulfilled';

      if (notesRes.status === 'rejected' || overridesRes.status === 'rejected' || importantRes.status === 'rejected') {
        setCloudSyncError('تعذّر تحميل بعض الملاحظات أو التعديلات المحفوظة من السحابة.');
      }

      if (Object.keys(cloudNotes).length > 0) {
        setSlideNotes((prev) => ({ ...cloudNotes, ...prev }));
      }
      if (overridesRes.status === 'fulfilled' && Object.keys(cloudOverrides).length > 0) {
        slideOverridesRef.current = cloudOverrides;
      }
      if (importantRes.status === 'fulfilled' && Object.keys(cloudImportant).length > 0) {
        importantOverridesRef.current = cloudImportant;
      }
      if (Object.keys(cloudOverrides).length > 0 || Object.keys(cloudImportant).length > 0) {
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
    if (lecture.driveAudioFileId && (!hasSlides || lecture.driveSlidesFileId)) {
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
    async (opts?: { silent?: boolean; blobOverride?: Blob; tokenOverride?: string }) => {
      if (!lecture || !user?.uid || !hasAudio) return;
      if (driveSyncState !== 'idle') return;
      setDriveError('');
      try {
        let token = opts?.tokenOverride || getDriveAccessToken(user.uid);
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

        const uploaded = await uploadAndVerifyAudioToDrive({
          uid: user.uid,
          lectureId: lecture.id,
          title: lecture.title || 'lecture',
          blob: audioBlob,
          token,
          lectureStub: {
            id: lecture.id,
            title: lecture.title || 'محاضرة بدون عنوان',
            course: lecture.course,
            status: lecture.status,
            slidesSourceType: lecture.slidesSourceType,
            sectionMode: lecture.sectionMode,
            slideCount: lecture.slideCount ?? 0,
            hasAudio: lecture.hasAudio !== false,
            hasSlides: lecture.hasSlides !== false,
          },
          onProgress: (pct) => setDriveProgress(pct),
        });

        verifiedDriveCheckedRef.current.add(uploaded.fileId);
        setVerifiedDriveMap((prev) => ({ ...prev, [uploaded.fileId]: true }));
        setLecture((prev) =>
          prev && prev.id === lecture.id
            ? {
                ...prev,
                driveAudioFileId: uploaded.fileId,
                driveAudioName: uploaded.fileName,
              }
            : prev
        );
        setDriveAuthExpiredKind((cur) => (cur === 'both' ? 'slides' : cur === 'audio' ? null : cur));
        if (!opts?.silent) {
          flashToast('تم حفظ الصوت في Google Drive والتأكد منه في Firestore');
        }
      } catch (err) {
        const code = (err as { code?: string })?.code || '';
        if (err instanceof DriveAuthError) {
          setDriveConnected(false);
          setDriveAuthExpiredKind((cur) => (cur === 'slides' || cur === 'both' ? 'both' : 'audio'));
          setDriveError('انتهى تصريح Google Drive أثناء رفع الصوت — اضغط إعادة الربط لإكمال الحفظ.');
        } else if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
          setDriveError('تم إلغاء نافذة ربط Google Drive — الصوت لسه ما اتحفظش.');
        } else if (code === 'auth/popup-blocked') {
          setDriveError('المتصفح منع نافذة Google Drive — اسمح بالنوافذ المنبثقة وجرب تاني.');
        } else {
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

  // Automatically back up finished lecture audio to Google Drive (verified with Drive + Firestore read-back)
  // whenever Drive is connected. Local IndexedDB cache remains active alongside cloud storage.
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
    }, 1800);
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
    const isSummariesBg = lecture?.status === 'done' && lecture.summariesStatus === 'generating';
    if (!reconnecting && !isSummariesBg && (!lecture || lecture.status !== 'processing')) return;
    const timer = window.setTimeout(fetchLecture, reconnecting ? 3000 : isSummariesBg ? 3000 : 2500);
    return () => window.clearTimeout(timer);
  }, [lecture, reconnecting, notFound, fetchLecture]);

  useEffect(() => {
    const isActive =
      lecture?.status === 'processing' ||
      (lecture?.status === 'done' && lecture.summariesStatus === 'generating');
    if (!isActive) return;
    setLiveNowMs(Date.now());
    const id = window.setInterval(() => setLiveNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [lecture?.status, lecture?.summariesStatus]);

  // Continuously back up completed raw transcription chunks to Firestore so progress survives
  // server restarts, quota exhaustion, or container resets (auto-cleaned on final save).
  useEffect(() => {
    if (!user?.uid || !lecture || isCloudOnly) return;
    if (lecture.status !== 'processing' && lecture.status !== 'failed') return;
    const reportedDone = lecture.chunksDone ?? lecture.partialChunks?.length ?? 0;
    if (reportedDone <= 0) return;
    if (chunkBackupInFlightRef.current) return;

    let cancelled = false;
    chunkBackupInFlightRef.current = true;
    (async () => {
      try {
        const authHdr = await getIdTokenHeader();
        const res = await fetch(`/api/lectures/${encodeURIComponent(lecture.id)}/chunks-cache`, {
          headers: authHdr,
        });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {
          chunkCount?: number;
          segmentsByIndex?: Record<string, { start: number; end: number; text: string; low?: boolean }[]>;
          completedIndices?: number[];
        };
        const indices = Array.isArray(data.completedIndices) ? data.completedIndices : [];
        const stub = {
          id: lecture.id,
          title: lecture.title || 'محاضرة',
          course: lecture.course,
          status: lecture.status,
          slidesSourceType: lecture.slidesSourceType,
          sectionMode: lecture.sectionMode,
          slideCount: lecture.slideCount,
          hasAudio: Boolean(lecture.hasAudio),
          hasSlides: Boolean(lecture.hasSlides),
        };
        for (const idx of indices) {
          if (cancelled) break;
          const key = `${lecture.id}:${idx}`;
          if (backedUpChunksRef.current.has(key)) continue;
          const segs = data.segmentsByIndex?.[String(idx)];
          if (!Array.isArray(segs)) continue;
          const ok = await saveCloudCheckpointChunk(user.uid, lecture.id, idx, segs, stub).catch(
            () => false
          );
          if (ok) backedUpChunksRef.current.add(key);
        }
      } catch {
        // Silent background backup; will retry on next status poll.
      } finally {
        chunkBackupInFlightRef.current = false;
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    user?.uid,
    lecture?.id,
    lecture?.status,
    lecture?.chunksDone,
    lecture?.partialChunks?.length,
    isCloudOnly,
  ]);

  // Cache server slides.pdf OR auto-pack PPTX rendered slide images into a PDF in local IndexedDB
  // automatically right after extraction finishes so slides survive server restarts without Drive.
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !hasSlides || isCloudOnly) return;
    if (!isPptSlides) {
      const url = signedFileUrl('slides.pdf');
      if (!url) return;
      const timer = window.setTimeout(() => {
        cacheSlidesFromUrl(lecture.id, url, `${lecture.title || 'slides'}.pdf`).catch(() => {});
      }, 800);
      return () => window.clearTimeout(timer);
    }
    if (serverRenderedSlideAssets.length === 0) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const existing = await getLocalSlides(lecture.id);
        if (existing?.blob && existing.blob.size > 0) return;
        const urls = serverRenderedSlideAssets
          .map((a) => (a.renderedImage ? signedMediaFileUrl(a.renderedImage) : ''))
          .filter(Boolean);
        if (!urls.length || cancelled) return;
        const pdfBlob = await packSlideImagesToPdf(urls);
        if (cancelled || !pdfBlob || pdfBlob.size === 0) return;
        await saveLocalSlides(lecture.id, pdfBlob, `${lecture.title || 'slides'}.pdf`);
      } catch {
        // Silent background local cache — never interrupt reading
      }
    }, 1200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    lecture?.id,
    lecture?.status,
    lecture?.title,
    hasSlides,
    isPptSlides,
    isCloudOnly,
    signedFileUrl,
    signedMediaFileUrl,
    serverRenderedSlideAssets,
  ]);

  // Load IndexedDB cached slides PDF when lecture is cloud-only, PPTX/video, or server PDF failed.
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !hasSlides) return;
    if (!isCloudOnly && !isPptSlides && !pdfLoadError) return;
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
  }, [lecture?.id, lecture?.status, hasSlides, isCloudOnly, isPptSlides, pdfLoadError]);

  const handleSaveSlidesToDrive = useCallback(
    async (opts?: { silent?: boolean; blobOverride?: Blob; originalNameOverride?: string; tokenOverride?: string }) => {
      if (!lecture || !user?.uid || !hasSlides) return;
      if (driveSlidesSyncState !== 'idle') return;
      setDriveSlidesError('');
      try {
        let token = opts?.tokenOverride || getDriveAccessToken(user.uid);
        if (!token) {
          if (opts?.silent) return;
          token = await connectGoogleDrive(user.email);
          setDriveConnected(hasDriveAccessToken(user.uid));
        }
        setDriveSlidesSyncState('uploading');
        setDriveSlidesProgress(5);

        let pdfBlob: Blob | null = opts?.blobOverride || null;
        if (!pdfBlob) {
          const localRec = await getLocalSlides(lecture.id);
          if (localRec?.blob && localRec.blob.size > 0) {
            pdfBlob = localRec.blob;
          } else if (!isCloudOnly && !isPptSlides) {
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
          } else if (!isCloudOnly && isPptSlides && serverRenderedSlideAssets.length > 0) {
            const urls = serverRenderedSlideAssets
              .map((a) => (a.renderedImage ? signedMediaFileUrl(a.renderedImage) : ''))
              .filter(Boolean);
            if (urls.length > 0) {
              pdfBlob = await packSlideImagesToPdf(urls, (pct) => {
                setDriveSlidesProgress(Math.max(5, Math.min(55, Math.round(pct * 0.55))));
              });
              saveLocalSlides(lecture.id, pdfBlob, `${lecture.title || 'slides'}.pdf`).catch(() => {});
            }
          }
        }
        if (!pdfBlob || pdfBlob.size === 0) {
          throw new Error('ملف السلايدات (PDF) أو صور السلايدات مش متاحة حالياً للرفع إلى Google Drive.');
        }

        const packedFromImages = isPptSlides && !isCloudOnly && !opts?.blobOverride;
        const uploaded = await uploadAndVerifySlidesToDrive({
          uid: user.uid,
          lectureId: lecture.id,
          title: lecture.title || 'slides',
          blob: pdfBlob,
          originalName: opts?.originalNameOverride,
          token,
          lectureStub: {
            id: lecture.id,
            title: lecture.title || 'محاضرة بدون عنوان',
            course: lecture.course,
            status: lecture.status,
            slidesSourceType: lecture.slidesSourceType,
            sectionMode: lecture.sectionMode,
            slideCount: lecture.slideCount ?? 0,
            hasAudio: lecture.hasAudio !== false,
            hasSlides: lecture.hasSlides !== false,
          },
          onProgress: (pct) =>
            setDriveSlidesProgress(
              packedFromImages ? Math.min(100, 55 + Math.round(pct * 0.45)) : pct
            ),
        });

        pendingSlidesBlobRef.current = null;
        verifiedDriveCheckedRef.current.add(uploaded.fileId);
        setVerifiedDriveMap((prev) => ({ ...prev, [uploaded.fileId]: true }));
        setLecture((prev) =>
          prev && prev.id === lecture.id
            ? {
                ...prev,
                driveSlidesFileId: uploaded.fileId,
                driveSlidesName: uploaded.fileName,
              }
            : prev
        );
        setDriveAuthExpiredKind((cur) => (cur === 'both' ? 'audio' : cur === 'slides' ? null : cur));
        if (!opts?.silent) {
          flashToast('تم حفظ السلايدات في Google Drive والتأكد منها في Firestore');
        }
      } catch (err) {
        const code = (err as { code?: string })?.code || '';
        if (err instanceof DriveAuthError) {
          setDriveConnected(false);
          setDriveAuthExpiredKind((cur) => (cur === 'audio' || cur === 'both' ? 'both' : 'slides'));
          setDriveSlidesError('انتهى تصريح Google Drive أثناء رفع السلايدات — اضغط إعادة الربط لإكمال الحفظ.');
        } else if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
          setDriveSlidesError('تم إلغاء نافذة ربط Google Drive — السلايدات لسه ما اتحفظتش.');
        } else if (code === 'auth/popup-blocked') {
          setDriveSlidesError('المتصفح منع نافذة Google Drive — اسمح بالنوافذ المنبثقة وجرب تاني.');
        } else {
          setDriveSlidesError(
            err instanceof Error ? err.message : 'تعذّر حفظ السلايدات في Google Drive.'
          );
        }
      } finally {
        setDriveSlidesSyncState('idle');
        setDriveSlidesProgress(0);
      }
    },
    [
      lecture,
      user?.uid,
      user?.email,
      hasSlides,
      isPptSlides,
      isCloudOnly,
      driveSlidesSyncState,
      signedFileUrl,
      signedMediaFileUrl,
      serverRenderedSlideAssets,
      flashToast,
    ]
  );

  const handleLoadSlidesFromDrive = useCallback(
    async (opts?: { silent?: boolean; tokenOverride?: string }) => {
      if (!lecture?.driveSlidesFileId || !user?.uid) return;
      if (driveSlidesSyncState !== 'idle') return;
      setDriveSlidesError('');
      try {
        let token = opts?.tokenOverride || getDriveAccessToken(user.uid);
        if (!token) {
          if (opts?.silent) return;
          token = await connectGoogleDrive(user.email);
          setDriveConnected(hasDriveAccessToken(user.uid));
        }
        setDriveSlidesSyncState('downloading');
        setDriveSlidesProgress(30);
        const blob = await downloadSlidesFromDrive(lecture.driveSlidesFileId, user.uid, token);
        setDriveSlidesProgress(85);
        verifiedDriveCheckedRef.current.add(lecture.driveSlidesFileId);
        setVerifiedDriveMap((prev) => ({ ...prev, [lecture.driveSlidesFileId!]: true }));
        setDriveAuthExpiredKind((cur) => (cur === 'both' ? 'audio' : cur === 'slides' ? null : cur));
        const driveFileName = lecture.driveSlidesName || `${lecture.title || 'slides'}.pdf`;
        const isPptBlob =
          isPptxFilename(driveFileName) ||
          /presentation|powerpoint/i.test(blob.type || '');
        if (isPptBlob) {
          // Do NOT feed .pptx/.ppt backups into pdf.js — trigger a clean file download instead.
          if (!opts?.silent) {
            const dlUrl = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = dlUrl;
            a.download = driveFileName;
            document.body.appendChild(a);
            a.click();
            a.remove();
            window.setTimeout(() => URL.revokeObjectURL(dlUrl), 10000);
            flashToast('تم تحميل ملف PowerPoint الأصلي من Google Drive');
          }
          return;
        }
        await saveLocalSlides(lecture.id, blob, driveFileName);
        if (driveSlidesObjectUrlRef.current) {
          URL.revokeObjectURL(driveSlidesObjectUrlRef.current);
        }
        const objectUrl = URL.createObjectURL(blob);
        driveSlidesObjectUrlRef.current = objectUrl;
        setLocalSlidesUrl(objectUrl);
        setPdfLoadError(false);
        if (!opts?.silent) {
          flashToast('تم تحميل السلايدات من Google Drive');
        }
      } catch (err) {
        const code = (err as { code?: string })?.code || '';
        const errMsg = err instanceof Error ? err.message : '';
        if (err instanceof DriveAuthError) {
          setDriveConnected(false);
          setDriveAuthExpiredKind((cur) => (cur === 'audio' || cur === 'both' ? 'both' : 'slides'));
          setDriveSlidesError('انتهى تصريح Google Drive — اربط Drive لعرض السلايدات.');
        } else if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
          // User dismissed popup
        } else if (code === 'auth/popup-blocked') {
          if (!opts?.silent) {
            setDriveSlidesError('المتصفح منع نافذة Google Drive — اسمح بالنوافذ المنبثقة وجرب تاني.');
          }
        } else {
          if (lecture.driveSlidesFileId && /مش موجود في Google Drive|اتمسح/i.test(errMsg)) {
            verifiedDriveCheckedRef.current.add(lecture.driveSlidesFileId);
            setVerifiedDriveMap((prev) => ({ ...prev, [lecture.driveSlidesFileId!]: false }));
          }
          if (!opts?.silent) {
            setDriveSlidesError(errMsg || 'تعذّر تحميل السلايدات من Google Drive.');
          }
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
        setPdfLoadError(false);
        if (user?.uid) {
          if (getDriveAccessToken(user.uid)) {
            handleSaveSlidesToDrive({
              silent: false,
              blobOverride: file,
              originalNameOverride: file.name,
            }).catch(() => {});
          } else {
            pendingSlidesBlobRef.current = { blob: file, name: file.name };
            setDriveAuthExpiredKind((cur) => (cur === 'audio' || cur === 'both' ? 'both' : 'slides'));
            setDriveSlidesError(
              'السلايدات معروضة حالياً على جهازك فقط — اربط Google Drive لحفظها في حسابك قبل إغلاق الصفحة.'
            );
            flashToast('تم عرض السلايدات مؤقتاً — اربط Drive لحفظها نهائياً');
          }
        } else {
          flashToast('تم إرفاق السلايدات وحفظها محلياً');
        }
      } catch {
        setDriveSlidesError('تعذّر قراءة ملف السلايدات المرفق.');
      }
    },
    [lecture, user?.uid, flashToast, handleSaveSlidesToDrive]
  );

  // Automatically back up PDF slides, PPTX slides, AND extracted video slides right after processing finishes.
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !hasSlides || !user?.uid) return;
    if (!driveConnected || lecture.driveSlidesFileId) return;
    if (driveMetaLoadedRef.current !== lecture.id) return;
    if (isCloudOnly && !localSlidesUrl) return;
    if (!isCloudOnly && isPptSlides && serverRenderedSlideAssets.length === 0) return;
    if (driveSlidesAutoUploadAttemptedRef.current === lecture.id) return;
    if (driveSlidesSyncState !== 'idle') return;
    driveSlidesAutoUploadAttemptedRef.current = lecture.id;
    const delayMs = isVideoSlides ? 400 : 1200;
    const timer = window.setTimeout(() => {
      handleSaveSlidesToDrive({ silent: true }).catch(() => {});
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [
    lecture?.id,
    lecture?.status,
    lecture?.driveSlidesFileId,
    hasSlides,
    isPptSlides,
    isVideoSlides,
    isCloudOnly,
    localSlidesUrl,
    serverRenderedSlideAssets.length,
    user?.uid,
    driveConnected,
    driveSlidesSyncState,
    handleSaveSlidesToDrive,
  ]);

  // Auto-restore PDF slides from the user's Google Drive when missing on server & browser cache.
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !hasSlides || !user?.uid) return;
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
    isCloudOnly,
    localSlidesUrl,
    user?.uid,
    driveConnected,
    driveSlidesSyncState,
    handleLoadSlidesFromDrive,
  ]);

  // Live-verify recorded Drive file IDs whenever Drive is connected so badges strictly reflect reality.
  useEffect(() => {
    if (!driveConnected || !user?.uid || !lecture) return;
    const token = getDriveAccessToken(user.uid);
    if (!token) return;
    const ids = [lecture.driveAudioFileId, lecture.driveSlidesFileId].filter(
      (id): id is string => Boolean(id && !verifiedDriveCheckedRef.current.has(id))
    );
    if (!ids.length) return;
    for (const id of ids) verifiedDriveCheckedRef.current.add(id);

    let cancelled = false;
    (async () => {
      const next: Record<string, boolean> = {};
      for (const id of ids) {
        if (cancelled) break;
        try {
          next[id] = await verifyDriveFileExists(id, user.uid, token);
        } catch (err) {
          verifiedDriveCheckedRef.current.delete(id);
          if (err instanceof DriveAuthError) break;
        }
      }
      if (!cancelled && Object.keys(next).length > 0) {
        setVerifiedDriveMap((prev) => ({ ...prev, ...next }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [driveConnected, user?.uid, lecture?.id, lecture?.driveAudioFileId, lecture?.driveSlidesFileId]);

  const driveIsPptxBackup = isPptxFilename(lecture?.driveSlidesName);

  // Load PDF from server when available, or from IndexedDB/Drive blob URL on cloud-only lectures.
  // Never pass a .pptx backup to pdf.js.
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !hasSlides) return;
    if (!isCloudOnly && !isPptSlides && pdfLoadError && !localSlidesUrl) return;
    if (!isCloudOnly && isPptSlides && !localSlidesUrl) return;
    if (isCloudOnly && driveIsPptxBackup && !localSlidesUrl) return;
    const primaryUrl = isCloudOnly || isPptSlides
      ? localSlidesUrl
      : pdfLoadError && localSlidesUrl
      ? localSlidesUrl
      : signedFileUrl('slides.pdf');
    if (!primaryUrl) return;
    let active = true;
    let cleanupPdf: (() => Promise<void>) | null = null;
    if (!pdfLoadError || primaryUrl === localSlidesUrl) {
      setPdfLoadError(false);
    }
    const loadUrl =
      pdfRetryKey > 0 && !primaryUrl.startsWith('blob:')
        ? `${primaryUrl}${primaryUrl.includes('?') ? '&' : '?'}r=${pdfRetryKey}`
        : primaryUrl;
    loadPdfDocument(loadUrl)
      .then(({ pdf, destroy }) => {
        if (!active) {
          destroy().catch(() => {});
          return;
        }
        cleanupPdf = destroy;
        setPdfLoadError(false);
        setPdfDoc(pdf);
      })
      .catch(() => {
        if (active) setPdfLoadError(true);
      });
    return () => {
      active = false;
      cleanupPdf?.().catch(() => {});
    };
  }, [
    lecture?.status,
    hasSlides,
    isPptSlides,
    isCloudOnly,
    driveIsPptxBackup,
    localSlidesUrl,
    signedFileUrl,
    pdfRetryKey,
    pdfLoadError,
  ]);

  const audioDriveStatus = resolveStrictFileStatus({
    needed: Boolean(hasAudio),
    fileId: lecture?.driveAudioFileId,
    verifiedMap: verifiedDriveMap,
    runtimeOverride:
      driveSyncState === 'uploading'
        ? 'uploading'
        : driveError
        ? 'failed'
        : undefined,
  });

  const slidesDriveStatus = resolveStrictFileStatus({
    needed: Boolean(hasSlides),
    fileId: lecture?.driveSlidesFileId,
    verifiedMap: verifiedDriveMap,
    runtimeOverride:
      driveSlidesSyncState === 'uploading'
        ? 'uploading'
        : driveSlidesError
        ? 'failed'
        : undefined,
  });

  const needsDriveConnectForSlides = Boolean(
    hasSlides &&
      lecture?.driveSlidesFileId &&
      !pdfDoc &&
      !localSlidesUrl &&
      !driveIsPptxBackup &&
      slidesDriveStatus !== 'failed' &&
      (!driveConnected || driveAuthExpiredKind === 'slides' || driveAuthExpiredKind === 'both')
  );

  const slidePdfStatus: 'loading' | 'ready' | 'error' | 'missing' = pdfDoc
    ? 'ready'
    : pdfLoadError
    ? 'error'
    : driveSlidesSyncState === 'downloading'
    ? 'loading'
    : isCloudOnly && !localSlidesUrl
    ? 'missing'
    : isPptSlides && !localSlidesUrl
    ? 'missing'
    : 'loading';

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

  // Apply deep link from global search or Important Points (?slide=N&t=SECONDS&autoplay=1)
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
      if (typeof initialTime === 'number') {
        const segs = lecture.result?.segments || [];
        let matchedIdx = -1;
        let bestDiff = Infinity;
        for (let i = 0; i < segs.length; i++) {
          const diff = Math.abs(Number(segs[i].start || 0) - initialTime);
          if (diff < bestDiff) {
            bestDiff = diff;
            matchedIdx = i;
          }
        }
        if (matchedIdx >= 0 && bestDiff <= 5) {
          const prev = activeIndexRef.current;
          activeIndexRef.current = matchedIdx;
          applyDomActiveHighlight(prev, matchedIdx);
          if (segRefs.current[matchedIdx]) {
            scrollSegmentSmart(matchedIdx);
          } else {
            pendingScrollIdxRef.current = matchedIdx;
          }
          startTransition(() => setActiveIndex(matchedIdx));
        }
        timelineUpdaterRef.current?.(initialTime);
      }
      if (hasAudio && typeof initialTime === 'number') {
        const audio = audioRef.current;
        if (audio) {
          if (audio.readyState === 0) {
            pendingSeekRef.current = initialTime;
            pendingAutoPlayRef.current = Boolean(initialAutoPlay);
            audio.load();
          } else {
            audio.currentTime = initialTime;
            if (initialAutoPlay) {
              audio.play().catch(() => {});
            }
          }
        } else {
          pendingSeekRef.current = initialTime;
          pendingAutoPlayRef.current = Boolean(initialAutoPlay);
        }
      }
      setDeepLinkApplied(true);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [
    deepLinkApplied,
    lecture,
    initialSlide,
    initialTime,
    initialAutoPlay,
    hasAudio,
    applyDomActiveHighlight,
    scrollSegmentSmart,
  ]);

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
      if (pendingAutoPlayRef.current) {
        pendingAutoPlayRef.current = false;
        audio.play().catch(() => {});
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

  // Automatically suggest and apply an AI title once if a finished lecture still has autoTitlePending.
  useEffect(() => {
    if (!lecture || lecture.status !== 'done' || !lecture.autoTitlePending) return;
    if (autoTitleAttemptedRef.current === lecture.id) return;
    autoTitleAttemptedRef.current = lecture.id;
    let active = true;
    (async () => {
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
        if (!active || !res.ok) return;
        const body = (await res.json().catch(() => ({}))) as { title?: string };
        const nextTitle = body.title?.trim().slice(0, 120);
        if (!active || !nextTitle) return;
        setLecture((cur) =>
          cur && cur.id === lecture.id
            ? { ...cur, title: nextTitle, autoTitlePending: false }
            : cur
        );
        setTitleDraft(nextTitle);
        if (user?.uid) {
          updateCloudLectureMeta(user.uid, lecture.id, {
            title: nextTitle,
            course: lecture.course || 'عام',
          }).catch(() => {});
        }
      } catch {
        // Silent background naming — keep existing title on transient failure.
      }
    })();
    return () => {
      active = false;
    };
  }, [lecture, user?.uid]);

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
    const isUpdating = Boolean(lecture.shareId);
    setShareBusy(true);
    setShareError('');
    try {
      let resolvedShareId = lecture.shareId || '';
      let serverSharedOk = false;
      let serverErrorMsg = '';
      const authHdr = await getIdTokenHeader();
      if (!isCloudOnly) {
        const res = await fetch(`/api/lectures/${encodeURIComponent(lecture.id)}/share`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHdr },
          body: JSON.stringify({ includeNotes: shareIncludeNotes }),
        });
        const body = (await res.json().catch(() => ({}))) as {
          shareId?: string;
          error?: string;
        };
        if (res.ok && body.shareId) {
          resolvedShareId = body.shareId;
          serverSharedOk = true;
        } else {
          serverErrorMsg = body.error || 'تعذر إنشاء رابط المشاركة على السيرفر.';
          if (!user?.uid) {
            setShareError(serverErrorMsg);
            return;
          }
        }
      }
      if (!resolvedShareId) {
        resolvedShareId = generateLocalShareToken();
      }
      let cloudSharedOk = false;
      let cloudErrorMsg = '';
      if (user?.uid && lecture.result) {
        try {
          await saveSharedLectureToCloud(
            user.uid,
            resolvedShareId,
            {
              ...lecture,
              shareId: resolvedShareId,
            },
            {
              includeNotes: shareIncludeNotes,
              slideNotes,
            }
          );
          cloudSharedOk = true;
        } catch (err) {
          cloudErrorMsg =
            err instanceof Error && err.message
              ? err.message
              : 'تعذر حفظ نسخة المشاركة على السحابة.';
        }
      }
      if (!serverSharedOk && !cloudSharedOk) {
        setShareError(cloudErrorMsg || serverErrorMsg || 'تعذر إنشاء رابط المشاركة.');
        return;
      }
      setLecture((cur) => (cur ? { ...cur, shareId: resolvedShareId } : cur));
      if (cloudErrorMsg) {
        setShareError(`تم إنشاء الرابط على السيرفر، لكن تعذر تحديث النسخة السحابية: ${cloudErrorMsg}`);
      } else if (serverErrorMsg) {
        setShareError(`تم حفظ النصوص على السحابة، لكن تعذر ربط ملفات الصوت والسلايدات: ${serverErrorMsg}`);
      }
      flashToast(isUpdating ? 'تم تحديث رابط المشاركة' : 'تم إنشاء رابط المشاركة العام');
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
          saveCloudSummaries(user.uid, lectureId, body.slideSummaries, body.overview)
            .then((resSum) => {
              if (resSum.failed > 0) {
                setSummaryError(`تم حفظ الملخص لكن تعذّر حفظ ${resSum.failed} سلايد في السحابة.`);
                setCloudSyncState('error');
                setCloudSyncError(`تعذّر حفظ ${resSum.failed} سلايد من الملخص.`);
              } else {
                setCloudSyncCounts((prev) =>
                  prev
                    ? { ...prev, summariesSaved: resSum.saved, summariesFailed: 0 }
                    : {
                        segmentsSaved: lecture?.result?.segments?.length || 0,
                        summariesSaved: resSum.saved,
                        summariesFailed: 0,
                        slideTextsSaved: 0,
                        verified: true,
                      }
                );
              }
            })
            .catch(() => {
              setSummaryError('الملخص اتعمل على الشاشة، لكن فشل حفظه في السحابة — اضغط «إعادة المحاولة» فوق.');
              setCloudSyncState('error');
              setCloudSyncError('فشل حفظ الملخص في السحابة.');
            });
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
          saveCloudStudyKit(user.uid, lectureId, body.studyKit)
            .then(() => {
              setCloudSyncCounts((prev) => (prev ? { ...prev, studyKitSaved: true } : prev));
            })
            .catch(() => {
              setKitError('الأسئلة والبطاقات اتعملت، لكن فشل حفظها في السحابة — اضغط «إعادة المحاولة» فوق.');
              setCloudSyncState('error');
              setCloudSyncError('فشل حفظ الاختبار والبطاقات في السحابة.');
            });
        }
      }
    } catch {
      setKitError('حصلت مشكلة في الاتصال بالسيرفر.');
    } finally {
      setGeneratingKit(false);
    }
  }

  async function handleAskLecture(
    question: string,
    history: LectureQaHistoryTurn[]
  ): Promise<LectureQaResponse> {
    const authHdr = await getIdTokenHeader();
    const res = await fetch(`/api/lectures/${encodeURIComponent(lectureId)}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHdr },
      body: JSON.stringify({
        question,
        history,
        ...(lecture?.fromCloud && lecture.result
          ? {
              context: {
                title: lecture.title,
                sectionMode: lecture.result.sectionMode || lecture.sectionMode || 'slides',
                slideCount: lecture.result.slideCount || lecture.slideCount || 1,
                segments: lecture.result.segments || [],
                slideSummaries: lecture.result.slideSummaries || [],
                slideTexts: (lecture.result.slideAssets || []).map((a) => a.text || ''),
              },
            }
          : {}),
      }),
    });
    const body = (await res.json().catch(() => ({}))) as Partial<LectureQaResponse> & {
      error?: string;
    };
    if (!res.ok) {
      throw new Error(body.error || 'تعذّر الوصول للإجابة حالياً، جرّب تاني.');
    }
    return {
      answer: body.answer || 'ما لقيتش إجابة واضحة للسؤال ده داخل المحاضرة.',
      citations: Array.isArray(body.citations) ? body.citations : [],
      foundInLecture: body.foundInLecture !== false,
    };
  }

  function handleJumpToCitation(targetSlide: number, startSec: number) {
    const safeSlide = Math.min(Math.max(1, targetSlide), slideCount);
    if (hasAudioFile && startSec > 0) {
      const nearestIdx = segments.findIndex(
        (s) => s.slide === safeSlide && Math.abs(s.start - startSec) <= 12
      );
      seekTo(startSec, nearestIdx >= 0 ? nearestIdx : undefined, safeSlide);
    } else {
      jumpToSlide(safeSlide);
    }
  }

  async function handleRetry() {
    setRetrying(true);
    setRetryError('');
    try {
      const authHdr = await getIdTokenHeader();
      let checkpointChunks:
        | { segmentsByIndex: Record<string, { start: number; end: number; text: string; low?: boolean }[]> }
        | undefined;
      if (user?.uid) {
        const ckpt = await loadCloudCheckpointChunks(user.uid, lectureId).catch(() => null);
        if (ckpt && ckpt.completedIndices.length > 0) {
          checkpointChunks = { segmentsByIndex: ckpt.segmentsByIndex };
        }
      }
      const res = await fetch(`/api/lectures/${encodeURIComponent(lectureId)}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHdr },
        body: JSON.stringify(checkpointChunks ? { checkpointChunks } : {}),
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
        const updatedLecture: LectureDetail | null =
          lecture && lecture.result
            ? {
                ...lecture,
                importantCount: body.segments.filter((s) => s.important).length,
                hasSummaries: Boolean(body.slideSummaries?.length || lecture.hasSummaries),
                result: {
                  ...lecture.result,
                  segments: body.segments,
                  ...(body.slideSummaries ? { slideSummaries: body.slideSummaries } : {}),
                  ...(body.quality ? { quality: body.quality } : {}),
                },
              }
            : null;
        if (updatedLecture) {
          setLecture(updatedLecture);
        } else {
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
        }
        if (user?.uid && updatedLecture) {
          setCloudSyncState('syncing');
          setCloudSyncError('');
          try {
            const counts = await saveCloudLecture(user.uid, updatedLecture);
            setCloudSyncCounts(counts);
            slideOverridesRef.current = {};
            importantOverridesRef.current = {};
            slideOverridesSafeRef.current = true;
            importantOverridesSafeRef.current = true;
            await Promise.allSettled([
              saveCloudSlideOverrides(user.uid, lectureId, {}),
              saveCloudImportantOverrides(user.uid, lectureId, {}),
            ]);
            if (!counts.verified || counts.warnings.length > 0) {
              setCloudSyncState('error');
              setCloudSyncError(counts.warnings.join(' · ') || 'تعذّر تأكيد حفظ الربط الجديد.');
              flashToast('تمت إعادة الربط لكن في أجزاء ما اتحفظتش بالسحابة');
            } else {
              setCloudSyncState('synced');
              flashToast('تمت إعادة ربط السلايدات وحفظها في السحابة');
            }
          } catch {
            setCloudSyncState('error');
            setCloudSyncError('فشل حفظ الربط الجديد في السحابة — اضغط إعادة المحاولة.');
            flashToast('تمت إعادة الربط على الشاشة فقط — فشل الحفظ بالسحابة');
          }
        } else {
          flashToast('تمت إعادة ربط السلايدات بذكاء');
        }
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
          if (!counts.verified || counts.warnings.length > 0) {
            cloudSaveFailed = true;
            setCloudSyncState('error');
            setCloudSyncError(counts.warnings.join(' · ') || 'تعذر تأكيد حفظ التصحيح بالسحابة.');
          } else {
            setCloudSyncState('synced');
          }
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

      const ops: Array<{ label: string; promise: Promise<unknown> }> = [];
      if (!isCloudOnly) {
        ops.push({
          label: 'server',
          promise: getIdTokenHeader().then(async (authHdr) => {
            const r = await fetch(`/api/lectures/${encodeURIComponent(lectureId)}/segments`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', ...authHdr },
              body: JSON.stringify({ updates: [{ index: segIndex, slide: safeSlide }] }),
            });
            if (!r.ok) throw new Error('segment patch failed');
          }),
        });
      }
      if (user?.uid) {
        if (!slideOverridesSafeRef.current) {
          try {
            const existingOv = await loadCloudSlideOverrides(user.uid, lectureId);
            slideOverridesRef.current = { ...existingOv, [String(segIndex)]: safeSlide };
            slideOverridesSafeRef.current = true;
          } catch {
            flashToast('تم النقل على الشاشة فقط — تعذّر المزامنة مع السحابة');
            return;
          }
        }
        ops.push({
          label: 'cloud',
          promise: saveCloudSlideOverrides(user.uid, lectureId, slideOverridesRef.current),
        });
      }
      const results = await Promise.allSettled(ops.map((o) => o.promise));
      const cloudIdx = ops.findIndex((o) => o.label === 'cloud');
      if (cloudIdx >= 0 && results[cloudIdx].status === 'rejected') {
        flashToast('فشل حفظ نقل الجملة في السحابة — جرّب تاني');
      }
    },
    [slideCount, isCloudOnly, lectureId, user?.uid, flashToast, unitLabel]
  );

  const handleToggleImportant = useCallback(
    async (segIndex: number) => {
      const currentSeg = lecture?.result?.segments[segIndex];
      if (!currentSeg) return;
      const nextImp = !currentSeg.important;
      const nextWhy = nextImp ? 'حدّدتها بنفسك' : undefined;

      const currentSegs = lecture?.result?.segments || [];
      const nextImportantCount = currentSegs.reduce((acc, s, i) => {
        const isImp = i === segIndex ? nextImp : Boolean(s.important);
        return acc + (isImp ? 1 : 0);
      }, 0);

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

      const ops: Array<{ label: string; promise: Promise<unknown> }> = [];
      if (!isCloudOnly) {
        ops.push({
          label: 'server',
          promise: getIdTokenHeader().then(async (authHdr) => {
            const r = await fetch(`/api/lectures/${encodeURIComponent(lectureId)}/segments`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', ...authHdr },
              body: JSON.stringify({
                updates: [{ index: segIndex, important: nextImp, ...(nextWhy ? { why: nextWhy } : {}) }],
              }),
            });
            if (!r.ok) throw new Error('important patch failed');
          }),
        });
      }
      if (user?.uid) {
        if (!importantOverridesSafeRef.current) {
          try {
            const existingImp = await loadCloudImportantOverrides(user.uid, lectureId);
            importantOverridesRef.current = {
              ...existingImp,
              [String(segIndex)]: nextImp ? 1 : 2,
            };
            importantOverridesSafeRef.current = true;
          } catch {
            flashToast('تم التحديد على الشاشة فقط — تعذّر المزامنة مع السحابة');
            return;
          }
        }
        ops.push({
          label: 'cloud',
          promise: saveCloudImportantOverrides(user.uid, lectureId, importantOverridesRef.current),
        });
        ops.push({
          label: 'cloud-count',
          promise: updateCloudLectureImportantCount(user.uid, lectureId, nextImportantCount),
        });
      }
      const results = await Promise.allSettled(ops.map((o) => o.promise));
      const cloudIdx = ops.findIndex((o) => o.label === 'cloud');
      if (cloudIdx >= 0 && results[cloudIdx].status === 'rejected') {
        flashToast('فشل حفظ التحديد في السحابة — جرّب تاني');
      }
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
        const savedLocally = await saveLocalAudio(lectureId, file, file.name);
        setLocalAudioUrl(URL.createObjectURL(file));
        setAudioError(false);
        setAudioReloadKey((k) => k + 1);
        await fetchLecture();
        flashToast(
          savedLocally
            ? 'تم إرفاق الصوت وحفظه محلياً على جهازك'
            : 'تم إرفاق الصوت، لكن المتصفح ما حفظوش محلياً (المساحة أو الخصوصية)'
        );
      } catch (err) {
        setAttachError(err instanceof Error ? err.message : 'فشل إرفاق ملف الصوت.');
      } finally {
        setAttachingAudio(false);
        setAttachProgress(null);
        setAttachLabel('');
      }
    },
    [attachingAudio, lectureId, fetchLecture, flashToast]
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
          <div className="flex items-center justify-between gap-2 border-b border-slate-200/80 pb-2.5 dark:border-[#26324d]">
            <h2
              dir="auto"
              className="text-base font-bold text-slate-900 sm:text-[18px] dark:text-[#eef2ff]"
            >
              <span className="font-num ml-1.5 text-[#4f46e5] dark:text-[#818cf8]">
                {String(group.slideNumber).padStart(2, '0')}.
              </span>
              {sum.title || `ملخص ${unitLabel} ${group.slideNumber}`}
            </h2>
            {hasAudio && group.firstTime !== null && (
              <button
                type="button"
                dir="ltr"
                onClick={() => seekTo(group.firstTime!)}
                className="font-num shrink-0 cursor-pointer rounded-[10px] border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-indigo-700 transition hover:bg-slate-100 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]"
              >
                ▶ {formatTime(group.firstTime)}
              </button>
            )}
          </div>
        )}

        {/* Takeaway callout — calm surface contrast matching مهم المادة */}
        {sum.takeaway && (
          <div
            dir="auto"
            className="flex items-start gap-2.5 rounded-[14px] border border-indigo-200/80 bg-indigo-50/70 px-3.5 py-2.5 text-[0.9rem] font-semibold leading-relaxed text-indigo-950 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#eef2ff]"
          >
            <Lightbulb className="mt-0.5 h-4 w-4 shrink-0 text-[#4f46e5] dark:text-[#818cf8]" />
            <span>{sum.takeaway}</span>
          </div>
        )}

        {/* Clean scannable bullet points */}
        <ul className="space-y-2 text-[0.93rem] leading-[1.75] text-slate-700 dark:text-[#c7d2fe]">
          {sum.bullets.map((bullet, bi) => {
            const isExam = /مهم للامتحان|امتحان|ركز/.test(bullet);
            return (
              <li
                key={bi}
                dir="auto"
                className={
                  isExam
                    ? 'rounded-[12px] border border-amber-300 bg-amber-50/90 px-3.5 py-2.5 text-start font-semibold text-amber-950 dark:border-[#6b5417] dark:bg-[#241d0c] dark:text-[#fde68a]'
                    : 'relative ps-4 text-start before:absolute before:top-3 before:start-0 before:h-1.5 before:w-1.5 before:rounded-full before:bg-slate-400 dark:before:bg-[#8b97b3]'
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
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-[#0b1120] dark:text-[#eef2ff] print:bg-white print:text-black">
    <div
      className={`mx-auto px-4 py-4 sm:px-6 sm:py-6 print:hidden ${
        hasSlides ? 'max-w-[1160px]' : 'max-w-[880px]'
      } ${hasAudioFile ? 'pb-32 sm:pb-36' : 'pb-16'}`}
    >
      {/* Clean compact header matching مهم المادة */}
      <header className="mb-3 flex items-center justify-between gap-3 border-b border-slate-200/80 pb-3 dark:border-[#26324d]">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <button
            type="button"
            onClick={onBack}
            aria-label="العودة لكل المحاضرات"
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-[10px] border border-slate-300 bg-white text-slate-700 transition hover:bg-slate-100 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49] print:hidden"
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
                      const [res, cloudRes] = await Promise.allSettled([
                        fetch(`/api/lectures/${encodeURIComponent(lecture.id)}`, {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json', ...authHdr },
                          body: JSON.stringify({ title: clean }),
                        }),
                        user?.uid
                          ? updateCloudLectureMeta(user.uid, lecture.id, {
                              title: clean,
                              course: lecture.course || 'عام',
                            })
                          : Promise.resolve(),
                      ]);
                      const serverOk = res.status === 'fulfilled' && res.value.ok;
                      if (!serverOk && !lecture.fromCloud) {
                        setLecture((cur) => (cur ? { ...cur, title: prevTitle } : cur));
                      } else if (user?.uid && cloudRes.status === 'rejected') {
                        flashToast('تعذّر حفظ الاسم الجديد في السحابة');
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
                    const [res, cloudRes] = await Promise.allSettled([
                      fetch(`/api/lectures/${encodeURIComponent(lecture.id)}`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json', ...authHdr },
                        body: JSON.stringify({ title: clean }),
                      }),
                      user?.uid
                        ? updateCloudLectureMeta(user.uid, lecture.id, {
                            title: clean,
                            course: lecture.course || 'عام',
                          })
                        : Promise.resolve(),
                    ]);
                    const serverOk = res.status === 'fulfilled' && res.value.ok;
                    if (!serverOk && !lecture.fromCloud) {
                      setLecture((cur) => (cur ? { ...cur, title: prevTitle } : cur));
                    } else if (user?.uid && cloudRes.status === 'rejected') {
                      flashToast('تعذّر حفظ الاسم الجديد في السحابة');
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
                className="truncate text-[20px] font-bold leading-tight text-slate-900 sm:text-[24px] dark:text-[#eef2ff]"
              >
                {lecture?.title || 'جاري التحميل…'}
              </h1>
              {lecture && (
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
                  <span className="inline-flex flex-wrap items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-400">
                    <Check className="h-3 w-3 shrink-0" />
                    <span>
                      محمّل من السحابة (<span className="font-num">{lecture.result?.segments.length}</span> فقرة
                      {(lecture.result?.slideSummaries?.length || 0) > 0 && (
                        <>
                          {' '}· <span className="font-num">{lecture.result?.slideSummaries?.filter((s) => s.bullets?.length || s.title || s.takeaway).length}</span> ملخص
                        </>
                      )}
                      {lecture.result?.studyKit && ' · أسئلة وبطاقات'}
                      )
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
                  <span>جاري حفظ المحاضرة وتأكيدها بالسحابة…</span>
                </span>
              ) : cloudSyncState === 'synced' ? (
                <span className="inline-flex flex-wrap items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-400">
                  <Check className="h-3 w-3 shrink-0" />
                  <span>
                    {cloudSyncCounts ? (
                      <>
                        محفوظ ومؤكد بالسحابة (
                        <span className="font-num">{cloudSyncCounts.segmentsSaved}</span> فقرة ·{' '}
                        <span className="font-num">{cloudSyncCounts.summariesSaved}</span> ملخص
                        {cloudSyncCounts.studyKitSaved ? ' · أسئلة وبطاقات' : ''}
                        {(cloudSyncCounts.notesSaved || 0) > 0 ? ` · ${cloudSyncCounts.notesSaved} ملاحظة` : ''}
                        )
                      </>
                    ) : (
                      'محفوظ ومؤكد في السحابة'
                    )}
                  </span>
                </span>
              ) : cloudSyncState === 'error' ? (
                <span className="inline-flex flex-wrap items-center gap-1.5 font-semibold text-rose-600 dark:text-rose-400">
                  <AlertTriangle className="h-3 w-3 shrink-0" />
                  <span title={cloudSyncError}>{cloudSyncError || 'بعض أجزاء المحاضرة لم تُحفظ بالسحابة'}</span>
                  <button
                    type="button"
                    onClick={() => {
                      if (!user?.uid || !lecture?.result) return;
                      cloudSyncedRef.current = `${lecture.id}:retry:${Date.now()}`;
                      setCloudSyncState('syncing');
                      setCloudSyncError('');
                      saveCloudLecture(user.uid, lecture)
                        .then((counts) => {
                          setCloudSyncCounts(counts);
                          if (!counts.verified || counts.warnings.length > 0) {
                            setCloudSyncState('error');
                            setCloudSyncError(
                              counts.warnings.join(' · ') || 'تعذّر تأكيد حفظ كل أجزاء المحاضرة.'
                            );
                          } else {
                            setCloudSyncState('synced');
                          }
                          setLecture((prev) =>
                            prev && prev.id === lecture.id
                              ? {
                                  ...prev,
                                  hasTranscript: counts.segmentsSaved > 0 || prev.hasTranscript,
                                  hasSummaries: counts.summariesSaved > 0 || prev.hasSummaries,
                                  hasStudyKit: counts.studyKitSaved || prev.hasStudyKit,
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
                              : 'تعذّر حفظ المحاضرة في السحابة.'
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
        </div>
      )}

      {!lecture && (
        <div className="flex items-center justify-center gap-2 rounded-2xl border border-slate-200 bg-white p-10 text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
          <Loader2 className="h-5 w-5 animate-spin text-indigo-600 dark:text-indigo-400" />
          جاري فتح المحاضرة…
        </div>
      )}

      {lecture?.status === 'processing' && (() => {
        const startedMs = lecture.startedAt ? Date.parse(lecture.startedAt) : NaN;
        const liveElapsedSec = Number.isFinite(startedMs)
          ? Math.max(0, Math.floor((liveNowMs - startedMs) / 1000))
          : Math.max(0, lecture.elapsedSec || 0);
        const rateLimitRemSec =
          typeof lecture.rateLimitWaitUntil === 'number' && lecture.rateLimitWaitUntil > liveNowMs
            ? Math.ceil((lecture.rateLimitWaitUntil - liveNowMs) / 1000)
            : 0;
        const isWaitingRateLimit = rateLimitRemSec > 0 || (lecture.stage || '').includes('مستني حد الاستخدام');
        const partialChunks = lecture.partialChunks || [];
        return (
          <div className="space-y-4">
            <div className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 dark:border-slate-800 dark:bg-slate-900">
              <div className="mb-3 flex items-center gap-2 text-base font-bold text-slate-900 dark:text-slate-100">
                <Loader2
                  className={`h-5 w-5 shrink-0 animate-spin ${
                    isWaitingRateLimit
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-indigo-600 dark:text-indigo-400'
                  }`}
                />
                <span className="min-w-0 truncate">
                  {isWaitingRateLimit
                    ? rateLimitRemSec > 0
                      ? `مستني حد الاستخدام (متبقي ~${formatTime(rateLimitRemSec)})`
                      : 'مستني حد الاستخدام…'
                    : `${lecture.stage || 'بيتعالج'}…`}
                </span>
                <span className="font-num mr-auto text-sm font-semibold text-indigo-600 dark:text-indigo-400">
                  {lecture.progress || 2}%
                </span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                <div
                  className={`h-full transition-all duration-500 ${
                    isWaitingRateLimit ? 'bg-amber-500' : 'bg-indigo-600'
                  }`}
                  style={{ width: `${lecture.progress || 2}%` }}
                />
              </div>

              {isWaitingRateLimit && (
                <div className="mt-3 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <div className="min-w-0 flex-1 leading-relaxed">
                    <p className="font-bold">
                      مستني حد الاستخدام
                      {rateLimitRemSec > 0 ? (
                        <>
                          {' '}· الوقت المتوقع للرجوع:{' '}
                          <span dir="ltr" className="font-num">
                            {formatTime(rateLimitRemSec)}
                          </span>
                          {typeof lecture.rateLimitWaitUntil === 'number' &&
                            lecture.rateLimitWaitUntil > liveNowMs && (
                              <span className="font-medium opacity-90">
                                {' '}
                                (حوالي{' '}
                                {new Date(lecture.rateLimitWaitUntil).toLocaleTimeString('ar-EG', {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                                )
                              </span>
                            )}
                        </>
                      ) : null}
                    </p>
                    <p className="mt-0.5 text-[11px] opacity-90">
                      لو في موديل احتياطي متاح بيحوّل عليه فوراً، ولما الوقت يخلص هيكمل تلقائياً من غير أي تدخل. كل المقاطع اللي خلصت محفوظة وتقدر تقراها تحت دلوقتي.
                    </p>
                  </div>
                </div>
              )}

              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-300">
                <span>
                  الوقت المنقضي:{' '}
                  <strong dir="ltr" className="font-num text-slate-900 dark:text-slate-100">
                    {formatTime(liveElapsedSec)}
                  </strong>
                </span>
                <span className="font-semibold text-indigo-700 dark:text-indigo-300">
                  المرحلة:{' '}
                  {isWaitingRateLimit
                    ? rateLimitRemSec > 0
                      ? `مستني حد الاستخدام (~${formatTime(rateLimitRemSec)})`
                      : 'مستني حد الاستخدام'
                    : lecture.stage || 'في الانتظار'}
                  {!isWaitingRateLimit && lecture.etaLabel ? ` · المتبقي: ${lecture.etaLabel}` : ''}
                </span>
              </div>
              <p className="mt-2 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                أول ما التفريغ يخلص هيظهرلك فوراً والملخصات هتكمل في الخلفية من غير ما تستناها.
              </p>
              <div className="mt-2.5 flex items-start gap-2 rounded-xl border border-indigo-200/80 bg-indigo-50/70 px-3 py-2 text-[11px] font-medium leading-relaxed text-indigo-900 dark:border-indigo-900/70 dark:bg-indigo-950/40 dark:text-indigo-200">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-indigo-600 dark:text-indigo-400" />
                <span>
                  <strong>متقفلش الصفحة أثناء التفريغ</strong> عشان كل مقطع يخلص يتحفظ في السحابة أول بأول. لو قفلتها، المقاطع الجديدة هتفضل على السيرفر بس لحد ما تفتح الصفحة تاني.
                </span>
              </div>
            </div>

            {partialChunks.length > 0 && (
              <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-slate-800 dark:bg-slate-900">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-bold text-slate-900 dark:text-slate-100">
                    <FileText className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                    <span>
                      المقاطع اللي خلصت أول بأول ({lecture.chunksDone ?? partialChunks.length}
                      {lecture.chunksTotal ? `/${lecture.chunksTotal}` : ''})
                    </span>
                  </div>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    تقدر تقراها دلوقتي أثناء استكمال الباقي
                  </span>
                </div>
                <div className="max-h-[420px] space-y-2 overflow-y-auto pl-1">
                  {partialChunks.map((ch) => {
                    const isExpanded = Boolean(expandedPartialChunks[ch.index]);
                    const isLong = ch.text.length > 260;
                    return (
                      <div
                        key={ch.index}
                        className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/50"
                      >
                        <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
                          <span className="font-bold text-slate-800 dark:text-slate-200">
                            مقطع #{ch.index}{' '}
                            <span dir="ltr" className="font-num font-medium text-slate-500 dark:text-slate-400">
                              ({formatTime(ch.startSec)} – {formatTime(ch.endSec)})
                            </span>
                          </span>
                          <span className="font-num text-[11px] text-slate-500 dark:text-slate-400">
                            {ch.wordCount} كلمة
                          </span>
                        </div>
                        <p className="text-xs leading-relaxed text-slate-700 whitespace-pre-wrap dark:text-slate-300">
                          {isExpanded || !isLong ? ch.text : `${ch.text.slice(0, 260)}…`}
                        </p>
                        {isLong && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedPartialChunks((prev) => ({
                                ...prev,
                                [ch.index]: !prev[ch.index],
                              }))
                            }
                            className="mt-1.5 inline-flex cursor-pointer items-center gap-1 text-[11px] font-semibold text-indigo-600 hover:text-indigo-700 dark:text-indigo-400"
                          >
                            {isExpanded ? (
                              <>
                                <ChevronUp className="h-3.5 w-3.5" />
                                إخفاء
                              </>
                            ) : (
                              <>
                                <ChevronDown className="h-3.5 w-3.5" />
                                عرض المقطع كامل
                              </>
                            )}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {lecture?.status === 'failed' && (
        <div className="space-y-4">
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

                {typeof lecture.rateLimitWaitUntil === 'number' &&
                  lecture.rateLimitWaitUntil > liveNowMs && (
                    <p className="rounded-lg border border-amber-300/80 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-200">
                      وقت الرجوع المتوقع لحد الاستخدام:{' '}
                      <span dir="ltr" className="font-num">
                        {new Date(lecture.rateLimitWaitUntil).toLocaleString('ar-EG', {
                          hour: '2-digit',
                          minute: '2-digit',
                          day: 'numeric',
                          month: 'short',
                        })}
                      </span>{' '}
                      — أول ما يرجع اضغط «إعادة المحاولة بدون رفع تاني» وهيكمل من أول مقطع ناقص.
                    </p>
                  )}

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

          {lecture.partialChunks && lecture.partialChunks.length > 0 && (
            <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-slate-800 dark:bg-slate-900">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-bold text-slate-900 dark:text-slate-100">
                  <FileText className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                  <span>
                    المقاطع المحفوظة ({lecture.chunksDone ?? lecture.partialChunks.length}
                    {lecture.chunksTotal ? `/${lecture.chunksTotal}` : ''})
                  </span>
                </div>
                <span className="text-[11px] text-slate-500 dark:text-slate-400">
                  تقدر تقراها دلوقتي — ولما تعيد المحاولة هتكمل من بعدها
                </span>
              </div>
              <div className="max-h-[480px] space-y-2 overflow-y-auto pl-1">
                {lecture.partialChunks.map((ch) => {
                  const isExpanded = Boolean(expandedPartialChunks[ch.index]);
                  const isLong = ch.text.length > 260;
                  return (
                    <div
                      key={ch.index}
                      className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/50"
                    >
                      <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
                        <span className="font-bold text-slate-800 dark:text-slate-200">
                          مقطع #{ch.index}{' '}
                          <span dir="ltr" className="font-num font-medium text-slate-500 dark:text-slate-400">
                            ({formatTime(ch.startSec)} – {formatTime(ch.endSec)})
                          </span>
                        </span>
                        <span className="font-num text-[11px] text-slate-500 dark:text-slate-400">
                          {ch.wordCount} كلمة
                        </span>
                      </div>
                      <p className="text-xs leading-relaxed text-slate-700 whitespace-pre-wrap dark:text-slate-300">
                        {isExpanded || !isLong ? ch.text : `${ch.text.slice(0, 260)}…`}
                      </p>
                      {isLong && (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedPartialChunks((prev) => ({
                              ...prev,
                              [ch.index]: !prev[ch.index],
                            }))
                          }
                          className="mt-1.5 inline-flex cursor-pointer items-center gap-1 text-[11px] font-semibold text-indigo-600 hover:text-indigo-700 dark:text-indigo-400"
                        >
                          {isExpanded ? (
                            <>
                              <ChevronUp className="h-3.5 w-3.5" />
                              إخفاء
                            </>
                          ) : (
                            <>
                              <ChevronDown className="h-3.5 w-3.5" />
                              عرض المقطع كامل
                            </>
                          )}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {lecture?.status === 'done' && lecture.result && (
        <>
          {lecture.summariesStatus === 'generating' && (() => {
            const startedMs = lecture.startedAt ? Date.parse(lecture.startedAt) : NaN;
            const liveElapsedSec = Number.isFinite(startedMs)
              ? Math.max(0, Math.floor((liveNowMs - startedMs) / 1000))
              : Math.max(0, lecture.elapsedSec || 0);
            const pct = Math.max(84, Math.min(99, lecture.progress || 84));
            return (
              <div className="mb-4 rounded-xl border border-indigo-200 bg-indigo-50/85 px-4 py-3 text-xs text-indigo-950 dark:border-indigo-800/70 dark:bg-indigo-950/35 dark:text-indigo-100">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2 font-bold">
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin text-indigo-600 dark:text-indigo-400" />
                    <span className="truncate">
                      {lecture.stage || 'التفريغ جاهز — جاري تجهيز الملخصات في الخلفية'}
                    </span>
                  </div>
                  <div className="flex items-center gap-3 font-semibold text-indigo-700 dark:text-indigo-300">
                    <span dir="ltr" className="font-num">
                      {formatTime(liveElapsedSec)}
                    </span>
                    <span className="font-num">{pct}%</span>
                  </div>
                </div>
                <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-indigo-200/80 dark:bg-indigo-900">
                  <div
                    className="h-full bg-indigo-600 transition-all duration-500"
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <p className="mt-1.5 text-[11px] text-indigo-800/80 dark:text-indigo-200/80">
                  التفريغ جاهز وتقدر تذاكر وتسمع المحاضرة دلوقتي — الملخصات هتظهر تلقائياً أول ما تخلص.
                </p>
              </div>
            );
          })()}

          {lecture.summariesStatus === 'failed' && (
            <div className="mb-4 flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs font-medium text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-200">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>التفريغ جاهز ومحفوظ، لكن تعذّر إكمال الملخصات تلقائياً بسبب ضغط مؤقت.</span>
            </div>
          )}

          {(lecture.result.timing || lecture.timing) && (() => {
            const tm = lecture.result.timing || lecture.timing!;
            const fmtMs = (ms?: number) => {
              if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
              if (ms < 1000) return `${Math.round(ms)} ms`;
              const sec = ms / 1000;
              if (sec < 60) return `${sec.toFixed(1)} ث`;
              const m = Math.floor(sec / 60);
              const s = Math.round(sec % 60);
              return `${m} د ${s} ث`;
            };
            const handleCopyReport = () => {
              const lines = [
                `تقرير الأداء: ${lecture.title}`,
                `الإجمالي: ${fmtMs(tm.totalMs)} | جاهزية التفريغ: ${fmtMs(tm.transcriptReadyMs)} | رفع Drive: ${fmtMs(tm.driveUploadMs)}`,
                `Retry: ${tm.totalRetries} | 429: ${tm.total429} | Timeout: ${tm.totalTimeouts} | Models: ${tm.modelsUsed.join(', ') || '—'}`,
                typeof tm.terminologyPass2Lines === 'number'
                  ? `الجولة التانية لتصحيح المصطلحات: ${tm.terminologyPass2Lines}/${tm.terminologyTotalLines ?? '?'} سطر`
                  : '',
                '',
                '| المرحلة | الوقت | الموديل | Retry | 429 | Timeout | ملاحظات |',
                '| --- | --- | --- | --- | --- | --- | --- |',
                ...tm.stages.map(
                  (st) =>
                    `| ${st.label} | ${fmtMs(st.durationMs)} | ${st.model || st.models?.join(', ') || '—'} | ${st.retries ?? 0} | ${st.rateLimits429 ?? 0} | ${st.timeouts ?? 0} | ${st.note || '—'} |`
                ),
                ...(tm.chunks.length
                  ? [
                      '',
                      '| المقطع | الفترة | الوقت | الموديل | الكلمات | Retry | 429 | Timeout |',
                      '| --- | --- | --- | --- | --- | --- | --- | --- |',
                      ...tm.chunks.map(
                        (ch) =>
                          `| #${ch.index} | ${formatTime(ch.startSec)}–${formatTime(ch.endSec)} | ${fmtMs(ch.durationMs)} | ${ch.model} | ${ch.words ?? 0} | ${ch.retries} | ${ch.rateLimits429} | ${ch.timeouts} |`
                      ),
                    ]
                  : []),
              ].filter(Boolean);
              navigator.clipboard?.writeText(lines.join('\n')).then(() => {
                setTimingCopied(true);
                window.setTimeout(() => setTimingCopied(false), 1800);
              }).catch(() => {});
            };
            return (
              <div className="mb-4 rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
                <button
                  type="button"
                  onClick={() => setShowTimingReport((v) => !v)}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-2.5 text-right text-xs font-semibold text-slate-700 transition hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800/60"
                >
                  <span className="flex flex-wrap items-center gap-2">
                    <SlidersHorizontal className="h-3.5 w-3.5 text-slate-500" />
                    <span>تقرير الأداء وزمن المراحل</span>
                    <span className="font-num text-slate-500 dark:text-slate-400">
                      · الإجمالي {fmtMs(tm.totalMs)}
                      {typeof tm.transcriptReadyMs === 'number' ? ` · التفريغ ${fmtMs(tm.transcriptReadyMs)}` : ''}
                      {tm.total429 > 0 ? ` · 429: ${tm.total429}` : ''}
                    </span>
                  </span>
                  {showTimingReport ? (
                    <ChevronUp className="h-4 w-4 shrink-0 text-slate-400" />
                  ) : (
                    <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
                  )}
                </button>
                {showTimingReport && (
                  <div className="space-y-3 border-t border-slate-200 px-4 py-3 text-xs dark:border-slate-800">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap gap-3 text-[11px] text-slate-600 dark:text-slate-300">
                        <span>Retry: <strong className="font-num">{tm.totalRetries}</strong></span>
                        <span>429: <strong className="font-num">{tm.total429}</strong></span>
                        <span>Timeout: <strong className="font-num">{tm.totalTimeouts}</strong></span>
                        {tm.modelsUsed.length > 0 && (
                          <span>الموديلات: <strong dir="ltr">{tm.modelsUsed.join(', ')}</strong></span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={handleCopyReport}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        {timingCopied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                        {timingCopied ? 'اتنسخ' : 'نسخ الجدول'}
                      </button>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[540px] border-collapse text-right text-[11px]">
                        <thead>
                          <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400">
                            <th className="py-1.5 pl-2 font-semibold">المرحلة</th>
                            <th className="py-1.5 px-2 font-semibold">الوقت</th>
                            <th className="py-1.5 px-2 font-semibold">الموديل</th>
                            <th className="py-1.5 px-2 font-semibold">Retry</th>
                            <th className="py-1.5 px-2 font-semibold">429</th>
                            <th className="py-1.5 px-2 font-semibold">Timeout</th>
                            <th className="py-1.5 pr-2 font-semibold">ملاحظات</th>
                          </tr>
                        </thead>
                        <tbody>
                          {tm.stages.map((st, idx) => (
                            <tr key={`${st.key}-${idx}`} className="border-b border-slate-100 last:border-b-0 dark:border-slate-800/60">
                              <td className="py-1.5 pl-2 font-medium text-slate-800 dark:text-slate-100">{st.label}</td>
                              <td className="font-num py-1.5 px-2 whitespace-nowrap text-slate-700 dark:text-slate-200">{fmtMs(st.durationMs)}</td>
                              <td dir="ltr" className="py-1.5 px-2 text-right font-mono text-[10px] text-slate-600 dark:text-slate-300">
                                {st.model || st.models?.join(', ') || '—'}
                              </td>
                              <td className="font-num py-1.5 px-2">{st.retries ?? 0}</td>
                              <td className="font-num py-1.5 px-2">{st.rateLimits429 ?? 0}</td>
                              <td className="font-num py-1.5 px-2">{st.timeouts ?? 0}</td>
                              <td className="py-1.5 pr-2 text-slate-500 dark:text-slate-400">{st.note || '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {tm.chunks.length > 0 && (
                      <div className="overflow-x-auto pt-1">
                        <p className="mb-1 text-[11px] font-bold text-slate-700 dark:text-slate-200">
                          تفاصيل مقاطع التفريغ ({tm.chunks.length})
                        </p>
                        <table className="w-full min-w-[520px] border-collapse text-right text-[11px]">
                          <thead>
                            <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400">
                              <th className="py-1.5 pl-2 font-semibold">المقطع</th>
                              <th className="py-1.5 px-2 font-semibold">الفترة</th>
                              <th className="py-1.5 px-2 font-semibold">الوقت</th>
                              <th className="py-1.5 px-2 font-semibold">الموديل</th>
                              <th className="py-1.5 px-2 font-semibold">الكلمات</th>
                              <th className="py-1.5 px-2 font-semibold">Retry</th>
                              <th className="py-1.5 px-2 font-semibold">429</th>
                              <th className="py-1.5 pr-2 font-semibold">Timeout</th>
                            </tr>
                          </thead>
                          <tbody>
                            {tm.chunks.map((ch) => (
                              <tr key={ch.index} className="border-b border-slate-100 last:border-b-0 dark:border-slate-800/60">
                                <td className="font-num py-1.5 pl-2 font-medium">#{ch.index}</td>
                                <td dir="ltr" className="font-num py-1.5 px-2 text-right whitespace-nowrap text-slate-600 dark:text-slate-300">
                                  {formatTime(ch.startSec)}–{formatTime(ch.endSec)}
                                </td>
                                <td className="font-num py-1.5 px-2 whitespace-nowrap">{fmtMs(ch.durationMs)}</td>
                                <td dir="ltr" className="py-1.5 px-2 text-right font-mono text-[10px] text-slate-600 dark:text-slate-300">
                                  {ch.model}
                                </td>
                                <td className="font-num py-1.5 px-2">{ch.words ?? 0}</td>
                                <td className="font-num py-1.5 px-2">{ch.retries}</td>
                                <td className="font-num py-1.5 px-2">{ch.rateLimits429}</td>
                                <td className="font-num py-1.5 pr-2">{ch.timeouts}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })()}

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

          {user?.uid &&
            lecture.status === 'done' &&
            (driveAuthExpiredKind ||
              (isVideoSlides &&
                hasSlides &&
                !lecture.driveSlidesFileId &&
                !isCloudOnly &&
                serverRenderedSlideAssets.length > 0 &&
                (!driveConnected || Boolean(driveSlidesError)))) && (
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50/90 px-4 py-3 text-xs text-amber-950 dark:border-amber-700/70 dark:bg-amber-950/35 dark:text-amber-100">
                <div className="flex min-w-0 items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <div className="leading-relaxed">
                    {driveAuthExpiredKind ? (
                      <>
                        <strong>انتهى تصريح Google Drive</strong> — أعد الربط لإكمال حفظ{' '}
                        {driveAuthExpiredKind === 'both'
                          ? 'الصوت والسلايدات'
                          : driveAuthExpiredKind === 'audio'
                          ? 'التسجيل الصوتي'
                          : isVideoSlides
                          ? 'سلايدات الفيديو'
                          : 'السلايدات'}
                        .
                      </>
                    ) : (
                      <>
                        <strong>سلايدات الفيديو جاهزة</strong> ({serverRenderedSlideAssets.length} سلايد) ولسه ما اتحفظتش في Google Drive.
                      </>
                    )}
                    {(driveError || driveSlidesError) && (
                      <span className="mt-0.5 block font-semibold text-rose-700 dark:text-rose-300">
                        {driveError || driveSlidesError}
                      </span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={driveReconnectBusy || driveSyncState !== 'idle' || driveSlidesSyncState !== 'idle'}
                  onClick={async () => {
                    if (!user?.uid) return;
                    setDriveReconnectBusy(true);
                    try {
                      const token = await connectGoogleDrive(user.email);
                      setDriveConnected(hasDriveAccessToken(user.uid));
                      const needAudio =
                        hasAudio &&
                        !lecture.driveAudioFileId &&
                        (driveAuthExpiredKind === 'audio' || driveAuthExpiredKind === 'both');
                      const needSlidesUpload =
                        hasSlides &&
                        (!lecture.driveSlidesFileId || Boolean(pendingSlidesBlobRef.current)) &&
                        (driveAuthExpiredKind === 'slides' ||
                          driveAuthExpiredKind === 'both' ||
                          isVideoSlides);
                      const needSlidesDownload =
                        hasSlides &&
                        Boolean(lecture.driveSlidesFileId) &&
                        !localSlidesUrl &&
                        !pdfDoc &&
                        !pendingSlidesBlobRef.current;
                      if (needAudio) {
                        await handleSaveToDrive({ tokenOverride: token });
                      }
                      if (needSlidesUpload) {
                        await handleSaveSlidesToDrive({
                          tokenOverride: token,
                          ...(pendingSlidesBlobRef.current
                            ? {
                                blobOverride: pendingSlidesBlobRef.current.blob,
                                originalNameOverride: pendingSlidesBlobRef.current.name,
                              }
                            : {}),
                        });
                      } else if (needSlidesDownload) {
                        await handleLoadSlidesFromDrive({ tokenOverride: token });
                      }
                    } catch (err) {
                      const code = (err as { code?: string })?.code || '';
                      setDriveSlidesError(
                        code === 'auth/popup-blocked'
                          ? 'المتصفح منع نافذة ربط Google Drive — اسمح بالنوافذ المنبثقة وجرب تاني.'
                          : code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request'
                          ? 'تم إغلاق نافذة الربط قبل إكمال الحفظ.'
                          : err instanceof Error && err.message
                          ? err.message
                          : 'تعذّر إعادة ربط Google Drive.'
                      );
                    } finally {
                      setDriveReconnectBusy(false);
                    }
                  }}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-amber-600 px-3.5 py-2 text-xs font-bold text-white transition hover:bg-amber-700 disabled:opacity-50"
                >
                  {driveReconnectBusy || driveSyncState === 'uploading' || driveSlidesSyncState === 'uploading' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Cloud className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {driveAuthExpiredKind
                      ? 'إعادة الربط وإكمال الحفظ'
                      : driveSlidesError && driveConnected
                      ? 'إعادة محاولة حفظ السلايدات'
                      : 'ربط Drive وحفظ السلايدات الآن'}
                  </span>
                </button>
              </div>
            )}

          {hasSlides && !isPptSlides && !isCloudOnly && pdfLoadError && !pdfDoc && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
              <span>تعذّر تحميل ملف صور السلايدات (PDF) مؤقتاً.</span>
              <button
                type="button"
                onClick={() => {
                  setPdfLoadError(false);
                  setPdfRetryKey((k) => k + 1);
                  fetchLecture();
                }}
                className="cursor-pointer rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-700"
              >
                إعادة محاولة التحميل
              </button>
            </div>
          )}

          {/* Hidden PDF file input shared by banner & Tools drawer */}
          {hasSlides && (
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
          )}

          {hasSlides && isCloudOnly && !pdfDoc && (
            <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs leading-relaxed text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-start gap-2">
                  <FileText className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <span>
                    {lecture.driveSlidesFileId ? (
                      driveIsPptxBackup ? (
                        <>
                          ملف PowerPoint الأصلي محفوظ في <strong>Google Drive الخاص بك</strong> — اضغط لتحميله أو أرفق نسخة PDF لعرض صور السلايدات هنا.
                        </>
                      ) : slidesDriveStatus === 'failed' ? (
                        <>
                          ملف السلايدات المسجّل في Firestore مش موجود حالياً في Google Drive — تقدر ترفقه تاني وهيتحفظ في نفس المحاضرة من غير ما تفقد التفريغ أو الملاحظات.
                        </>
                      ) : slidesDriveStatus === 'saved' ? (
                        <>
                          صور السلايدات متأكدة ومحفوظة كـ PDF في <strong>Google Drive الخاص بك</strong> — اضغط لتحميلها وعرض كل السلايدات هنا من أي جهاز.
                        </>
                      ) : (
                        <>
                          ملف السلايدات مسجّل في Firestore ومحفوظ في <strong>Google Drive</strong> — تصريح الوصول انتهى بعد إعادة فتح الصفحة. اضغط الزرار لعرض السلايدات من غير ما ترفعها من جديد.
                        </>
                      )
                    ) : (
                      <>
                        {isPptSlides
                          ? 'صور سلايدات PowerPoint مش موجودة على السيرفر بعد إعادة تشغيله — '
                          : 'صور السلايدات (PDF) مش موجودة على السيرفر بعد إعادة تشغيله — '}
                        {hasTranscriptSegments
                          ? 'لكن التفريغ والملخص محفوظين.'
                          : 'لكن الملخص والأسئلة محفوظين.'}{' '}
                        ارفع ملف السلايدات (PDF) مرة واحدة وهيتحفظ في حسابك تلقائياً.
                      </>
                    )}
                  </span>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {lecture.driveSlidesFileId && slidesDriveStatus !== 'failed' && (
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
                        : driveIsPptxBackup
                        ? driveConnected
                          ? 'تحميل ملف PowerPoint الأصلي من Drive'
                          : 'اربط Drive لتحميل ملف PowerPoint'
                        : needsDriveConnectForSlides
                        ? 'اربط Drive لعرض السلايدات'
                        : 'تحميل السلايدات من Drive'}
                    </button>
                  )}
                  {(!lecture.driveSlidesFileId || slidesDriveStatus === 'failed' || driveIsPptxBackup) && (
                    <button
                      type="button"
                      disabled={driveSlidesSyncState !== 'idle'}
                      onClick={() => attachSlidesInputRef.current?.click()}
                      className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-lg bg-amber-600 px-3.5 py-1.5 text-xs font-bold text-white transition hover:bg-amber-700 disabled:opacity-50"
                    >
                      <UploadCloud className="h-3.5 w-3.5" />
                      إرفاق ملف السلايدات (PDF)
                    </button>
                  )}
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

          {/* Sticky Study Toolbar: strictly 4 items with ZERO horizontal scroll on mobile; full single row on md+ */}
          <div
            ref={exportMenuRef}
            className="sticky top-0 z-30 -mx-4 mb-3 border-b border-slate-200/90 bg-slate-50/95 px-2.5 py-2 backdrop-blur-md sm:mx-0 sm:top-2 sm:rounded-[14px] sm:border sm:border-slate-200 sm:bg-white/95 sm:px-3 dark:border-[#26324d] dark:bg-[#0b1120]/95 dark:sm:bg-[#121a2e]/95 print:hidden"
          >
            <div className="flex flex-nowrap items-center justify-between gap-1.5 md:justify-start md:overflow-x-auto md:no-scrollbar">
              {/* 1. View switcher (ALL viewports) */}
              {hasAudio ? (
                <div className="inline-flex shrink-0 rounded-[10px] border border-slate-200 bg-slate-100 p-0.5 text-[11px] font-bold sm:text-xs dark:border-[#33415f] dark:bg-[#172038]">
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
                      className={`min-h-[36px] shrink-0 cursor-pointer whitespace-nowrap rounded-[8px] px-2 py-1 transition sm:px-2.5 ${
                        viewMode === m.id
                          ? 'bg-[#4f46e5] text-white'
                          : 'text-slate-600 hover:text-slate-900 dark:text-[#c7d2fe] dark:hover:text-[#eef2ff]'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              ) : (
                <span className="shrink-0 whitespace-nowrap rounded-[10px] border border-slate-200 bg-slate-100 px-2.5 py-2 text-[11px] font-bold text-slate-700 sm:text-xs dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]">
                  ملخص
                </span>
              )}

              {/* Desktop-only: Single merged Mark Important / Highlight button (shown inside Tools on mobile) */}
              {segments.length > 0 && (
                <button
                  type="button"
                  aria-pressed={markImportantMode}
                  onClick={() => {
                    if (!markImportantMode && viewMode === 'summary') {
                      setViewMode('both');
                    }
                    setMarkImportantMode((v) => !v);
                  }}
                  className={`hidden min-h-[38px] shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[10px] border px-2.5 text-xs font-bold transition md:inline-flex ${
                    markImportantMode
                      ? 'border-amber-500 bg-amber-500 text-white hover:bg-amber-600 dark:border-[#fbbf24] dark:bg-[#d97706]'
                      : 'border-slate-300 bg-white text-indigo-700 hover:border-amber-400 hover:bg-amber-50/70 hover:text-amber-900 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:border-[#6b5417] dark:hover:bg-[#241d0c] dark:hover:text-[#fbbf24]'
                  }`}
                >
                  <Highlighter className="h-3.5 w-3.5 shrink-0" />
                  {markImportantMode ? 'إنهاء التحديد' : 'تحديد المهم'}
                </button>
              )}

              {/* 2. Important Points chip (Desktop only; inside Tools grid on mobile) */}
              <button
                type="button"
                aria-expanded={activeTopPanel === 'points'}
                onClick={() =>
                  setActiveTopPanel((cur) => (cur === 'points' ? null : 'points'))
                }
                className={`hidden min-h-[38px] shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[10px] border px-2.5 text-xs font-bold transition md:inline-flex ${
                  activeTopPanel === 'points'
                    ? 'border-amber-500 bg-amber-500 text-white dark:border-[#fbbf24] dark:bg-[#d97706]'
                    : importantItems.length > 0
                    ? 'border-amber-300 bg-amber-50/90 text-amber-900 hover:bg-amber-100/80 dark:border-[#6b5417] dark:bg-[#241d0c] dark:text-[#fbbf24] dark:hover:bg-[#2f250f]'
                    : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]'
                } ${importantItems.length === 0 ? 'md:hidden' : ''}`}
              >
                <Star
                  className={`h-3.5 w-3.5 shrink-0 ${
                    activeTopPanel === 'points'
                      ? 'fill-white text-white'
                      : importantItems.length > 0
                      ? 'fill-amber-400 text-amber-500'
                      : 'text-slate-400'
                  }`}
                />
                <span>المهم</span>
                {importantItems.length > 0 && (
                  <span className="font-num opacity-85">({importantItems.length})</span>
                )}
              </button>

              {/* Desktop-only: Overview & TOC chip */}
              {(overview || slideSummaries.length > 0) && (
                <button
                  type="button"
                  aria-expanded={activeTopPanel === 'overview'}
                  onClick={() =>
                    setActiveTopPanel((cur) => (cur === 'overview' ? null : 'overview'))
                  }
                  className={`hidden min-h-[38px] shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[10px] border px-2.5 text-xs font-bold transition md:inline-flex ${
                    activeTopPanel === 'overview'
                      ? 'border-[#4f46e5] bg-[#4f46e5] text-white'
                      : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]'
                  }`}
                >
                  <BookOpenText className="h-3.5 w-3.5 shrink-0" />
                  نظرة عامة
                </button>
              )}

              {/* 3. Study Kit / Review chip (Desktop only; inside Tools grid on mobile) */}
              <button
                type="button"
                aria-expanded={activeTopPanel === 'studykit'}
                onClick={() =>
                  setActiveTopPanel((cur) => (cur === 'studykit' ? null : 'studykit'))
                }
                className={`hidden min-h-[38px] shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[10px] border px-2.5 text-xs font-bold transition md:inline-flex ${
                  activeTopPanel === 'studykit'
                    ? 'border-[#4f46e5] bg-[#4f46e5] text-white'
                    : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]'
                }`}
              >
                <Sparkles className="h-3.5 w-3.5 shrink-0" />
                <span>المراجعة</span>
                {studyKit &&
                  (studyKit.quiz.length > 0 || studyKit.flashcards.length > 0) && (
                    <span className="font-num opacity-80">
                      ({studyKit.quiz.length + studyKit.flashcards.length})
                    </span>
                  )}
              </button>

              {/* Ask the Lecture chip (ALL viewports — primary mobile action) */}
              {(segments.length > 0 || slideSummaries.length > 0) && (
                <button
                  type="button"
                  aria-expanded={activeTopPanel === 'ask'}
                  onClick={() => {
                    setActiveTopPanel((cur) => (cur === 'ask' ? null : 'ask'));
                    setMobileToolsOpen(false);
                  }}
                  className={`inline-flex min-h-[40px] shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[10px] border px-3 text-xs font-bold transition md:min-h-[38px] md:px-2.5 ${
                    activeTopPanel === 'ask'
                      ? 'border-[#4f46e5] bg-[#4f46e5] text-white'
                      : 'border-indigo-300 bg-indigo-50/90 text-indigo-800 hover:bg-indigo-100 dark:border-[#4f46e5]/60 dark:bg-[#1a2544] dark:text-indigo-200 dark:hover:bg-[#233158]'
                  }`}
                >
                  <MessageSquareText className="h-3.5 w-3.5 shrink-0" />
                  <span>اسأل</span>
                </button>
              )}

              {/* Desktop-only: Quality Audit chip */}
              {lecture.result.quality && (
                <button
                  type="button"
                  aria-expanded={activeTopPanel === 'quality'}
                  onClick={() =>
                    setActiveTopPanel((cur) => (cur === 'quality' ? null : 'quality'))
                  }
                  className={`hidden min-h-[38px] shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[10px] border px-2.5 text-xs font-bold transition md:inline-flex ${
                    activeTopPanel === 'quality'
                      ? 'border-[#4f46e5] bg-[#4f46e5] text-white'
                      : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]'
                  }`}
                >
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                  الجودة{' '}
                  <span dir="ltr" className="font-num">
                    {lecture.result.quality.score}
                  </span>
                </button>
              )}

              {/* Desktop-only: Generate Summaries CTA (when missing) */}
              {slideSummaries.length === 0 && (
                <button
                  type="button"
                  disabled={generatingSummaries}
                  onClick={handleGenerateSummaries}
                  className="hidden min-h-[38px] shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[10px] bg-[#4f46e5] px-3 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50 md:inline-flex"
                >
                  {generatingSummaries ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ListChecks className="h-3.5 w-3.5" />
                  )}
                  {generatingSummaries ? 'جاري التلخيص…' : 'ولّد ملخص'}
                </button>
              )}

              {/* Desktop-only: Search toggle */}
              <button
                type="button"
                aria-expanded={searchBarOpen}
                onClick={() => {
                  setSearchBarOpen((v) => !v);
                  setExportMenuOpen(false);
                  setMobileToolsOpen(false);
                }}
                className={`hidden min-h-[38px] shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[10px] border px-2.5 text-xs font-bold transition md:inline-flex ${
                  searchBarOpen || normalizedQuery
                    ? 'border-[#4f46e5] bg-indigo-50 text-indigo-700 dark:border-[#818cf8] dark:bg-[#172038] dark:text-[#c7d2fe]'
                    : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]'
                }`}
              >
                <Search className="h-3.5 w-3.5 shrink-0" />
                بحث
              </button>

              {/* 4. Unified Tools toggle (ALL viewports) */}
              <button
                type="button"
                aria-expanded={mobileToolsOpen}
                onClick={() => {
                  setMobileToolsOpen((o) => !o);
                  setExportMenuOpen(false);
                  setSearchBarOpen(false);
                }}
                className={`inline-flex min-h-[40px] shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[10px] border px-3 text-xs font-bold transition md:mr-auto md:min-h-[38px] md:px-2.5 ${
                  mobileToolsOpen ||
                  editAlignment ||
                  realigning ||
                  fixingTerms ||
                  markImportantMode ||
                  driveSlidesSyncState !== 'idle'
                    ? 'border-indigo-400 bg-indigo-50 text-indigo-800 dark:border-[#4f46e5] dark:bg-[#172038] dark:text-[#c7d2fe]'
                    : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]'
                }`}
              >
                {realigning || fixingTerms || driveSlidesSyncState !== 'idle' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>أدوات</span>
                {importantItems.length > 0 && !mobileToolsOpen && (
                  <span className="h-2 w-2 rounded-full bg-amber-500 md:hidden" />
                )}
              </button>

              {/* Desktop-only: Export toggle */}
              <button
                type="button"
                aria-expanded={exportMenuOpen}
                onClick={() => {
                  setExportMenuOpen((v) => !v);
                  setMobileToolsOpen(false);
                  setSearchBarOpen(false);
                }}
                className={`hidden min-h-[38px] shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-[10px] border px-2.5 text-xs font-bold transition md:inline-flex ${
                  exportMenuOpen
                    ? 'border-indigo-400 bg-indigo-50 text-indigo-700 dark:border-[#4f46e5] dark:bg-[#172038] dark:text-[#c7d2fe]'
                    : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]'
                }`}
              >
                <Download className="h-3.5 w-3.5 shrink-0" />
                تصدير
              </button>

              {/* Desktop-only: Share primary button */}
              <button
                type="button"
                onClick={handleShareSummary}
                className="hidden min-h-[38px] shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[10px] bg-[#4f46e5] px-3 text-xs font-bold text-white transition hover:bg-indigo-700 md:inline-flex"
              >
                <Share2 className="h-3.5 w-3.5 shrink-0" />
                مشاركة
              </button>
            </div>

            {/* Inline expandable Search panel (unclipped on all screens) */}
            {searchBarOpen && (
              <div className="mt-2 flex items-center gap-1.5 border-t border-slate-200/80 pt-2 dark:border-[#26324d]">
                <div className="relative min-w-0 flex-1">
                  <Search className="pointer-events-none absolute top-1/2 right-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    autoFocus
                    dir="auto"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && searchMatches.length > 0) {
                        e.preventDefault();
                        jumpToSearchMatch(searchCursor + (e.shiftKey ? -1 : 1));
                      } else if (e.key === 'Escape') {
                        if (searchQuery) setSearchQuery('');
                        else setSearchBarOpen(false);
                      }
                    }}
                    placeholder="ابحث في كلام المحاضرة أو السلايدات..."
                    className="min-h-[40px] w-full rounded-[10px] border border-slate-300 bg-white pr-9 pl-8 text-sm text-slate-900 placeholder:text-right placeholder:text-slate-400 focus:border-[#4f46e5] focus:outline-none dark:border-[#33415f] dark:bg-[#172038] dark:text-[#eef2ff] dark:placeholder:text-[#8b97b3]"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      aria-label="مسح البحث"
                      className="absolute top-1/2 left-2.5 -translate-y-1/2 cursor-pointer text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </div>
                {normalizedQuery && (
                  <div className="flex shrink-0 items-center gap-0.5 rounded-[10px] border border-slate-200 bg-slate-100 px-2 py-1.5 text-xs font-bold text-slate-700 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]">
                    <span className="font-num px-1">
                      {searchMatches.length ? `${Math.min(searchCursor + 1, searchMatches.length)}/${searchMatches.length}` : '0'}
                    </span>
                    <button
                      type="button"
                      disabled={!searchMatches.length}
                      onClick={() => jumpToSearchMatch(searchCursor - 1)}
                      aria-label="النتيجة السابقة"
                      className="cursor-pointer rounded p-0.5 disabled:opacity-35"
                    >
                      <ChevronUp className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      disabled={!searchMatches.length}
                      onClick={() => jumpToSearchMatch(searchCursor + 1)}
                      aria-label="النتيجة التالية"
                      className="cursor-pointer rounded p-0.5 disabled:opacity-35"
                    >
                      <ChevronDown className="h-4 w-4" />
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Expandable Export drawer (unclipped on all screens) */}
            {exportMenuOpen && (
              <div
                className="mt-2 flex flex-wrap items-center gap-2 border-t border-slate-200/80 pt-2 dark:border-[#26324d]"
              >
                <button
                  type="button"
                  onClick={() => {
                    handleCopyFormatted();
                    setExportMenuOpen(false);
                  }}
                  className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-slate-300 bg-white px-3 text-xs font-bold text-slate-700 hover:bg-slate-100 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]"
                >
                  {copied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-500" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copied ? 'تم نسخ الملخص' : 'نسخ الملخص'}
                </button>
                {segments.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      handleCopyTranscriptBySlide();
                      setExportMenuOpen(false);
                    }}
                    className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-slate-300 bg-white px-3 text-xs font-bold text-slate-700 hover:bg-slate-100 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]"
                  >
                    {copiedTranscript ? (
                      <Check className="h-3.5 w-3.5 text-emerald-500" />
                    ) : (
                      <FileText className="h-3.5 w-3.5" />
                    )}
                    {copiedTranscript ? 'تم نسخ التفريغ' : `نسخ التفريغ بالـ${unitPlural}`}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    downloadLectureMarkdown(lecture);
                    setExportMenuOpen(false);
                  }}
                  className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-slate-300 bg-white px-3 text-xs font-bold text-slate-700 hover:bg-slate-100 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]"
                >
                  <Download className="h-3.5 w-3.5" />
                  تحميل Markdown
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setExportMenuOpen(false);
                    handleExportPdfBooklet();
                  }}
                  className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] bg-[#4f46e5] px-3 text-xs font-bold text-white hover:bg-indigo-700"
                >
                  <Printer className="h-3.5 w-3.5" />
                  ملزمة PDF
                </button>
              </div>
            )}

            {/* Unified collapsible Tools drawer (contains ALL hidden mobile actions + filters, layout, font size, alignment, terms & Drive slide sync) */}
            {mobileToolsOpen && (
              <div className="mt-2 space-y-2.5 border-t border-slate-200/80 pt-2.5 dark:border-[#26324d]">
                {/* Mobile-only controls organized as a clean 2-column grid */}
                <div className="grid grid-cols-2 gap-2 border-b border-slate-100 pb-3 text-xs md:hidden dark:border-[#26324d]">
                  <button
                    type="button"
                    aria-expanded={activeTopPanel === 'points'}
                    onClick={() => {
                      setActiveTopPanel((cur) => (cur === 'points' ? null : 'points'));
                      setMobileToolsOpen(false);
                    }}
                    className={`inline-flex min-h-[42px] cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border px-2.5 font-bold transition ${
                      activeTopPanel === 'points'
                        ? 'border-amber-500 bg-amber-500 text-white'
                        : importantItems.length > 0
                        ? 'border-amber-300 bg-amber-50/90 text-amber-900 dark:border-[#6b5417] dark:bg-[#241d0c] dark:text-[#fbbf24]'
                        : 'border-slate-300 bg-white text-slate-700 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]'
                    }`}
                  >
                    <Star
                      className={`h-3.5 w-3.5 shrink-0 ${
                        activeTopPanel === 'points'
                          ? 'fill-white text-white'
                          : importantItems.length > 0
                          ? 'fill-amber-400 text-amber-500'
                          : 'text-slate-400'
                      }`}
                    />
                    <span>المهم</span>
                    {importantItems.length > 0 && (
                      <span className="font-num opacity-85">({importantItems.length})</span>
                    )}
                  </button>

                  <button
                    type="button"
                    aria-expanded={activeTopPanel === 'studykit'}
                    onClick={() => {
                      setActiveTopPanel((cur) => (cur === 'studykit' ? null : 'studykit'));
                      setMobileToolsOpen(false);
                    }}
                    className={`inline-flex min-h-[42px] cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border px-2.5 font-bold transition ${
                      activeTopPanel === 'studykit'
                        ? 'border-[#4f46e5] bg-[#4f46e5] text-white'
                        : 'border-slate-300 bg-white text-slate-700 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]'
                    }`}
                  >
                    <Sparkles className="h-3.5 w-3.5 shrink-0" />
                    <span>المراجعة</span>
                    {studyKit &&
                      (studyKit.quiz.length > 0 || studyKit.flashcards.length > 0) && (
                        <span className="font-num opacity-80">
                          ({studyKit.quiz.length + studyKit.flashcards.length})
                        </span>
                      )}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setMobileToolsOpen(false);
                      setSearchBarOpen(true);
                    }}
                    className={`inline-flex min-h-[42px] cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border px-2.5 font-bold ${
                      normalizedQuery
                        ? 'border-[#4f46e5] bg-indigo-50 text-indigo-700 dark:border-[#818cf8] dark:bg-[#172038] dark:text-[#c7d2fe]'
                        : 'border-slate-300 bg-white text-slate-700 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]'
                    }`}
                  >
                    <Search className="h-3.5 w-3.5 shrink-0" />
                    بحث في المحاضرة
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setMobileToolsOpen(false);
                      handleShareSummary();
                    }}
                    className="inline-flex min-h-[42px] cursor-pointer items-center justify-center gap-1.5 rounded-[10px] bg-[#4f46e5] px-2.5 font-bold text-white"
                  >
                    <Share2 className="h-3.5 w-3.5 shrink-0" />
                    مشاركة
                  </button>

                  {segments.length > 0 && (
                    <button
                      type="button"
                      aria-pressed={markImportantMode}
                      onClick={() => {
                        if (!markImportantMode && viewMode === 'summary') {
                          setViewMode('both');
                        }
                        setMarkImportantMode((v) => !v);
                        setMobileToolsOpen(false);
                      }}
                      className={`inline-flex min-h-[42px] cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border px-2.5 font-bold transition ${
                        markImportantMode
                          ? 'border-amber-500 bg-amber-500 text-white'
                          : 'border-slate-300 bg-white text-indigo-700 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]'
                      }`}
                    >
                      <Highlighter className="h-3.5 w-3.5 shrink-0" />
                      {markImportantMode ? 'إنهاء التحديد' : 'تحديد المهم'}
                    </button>
                  )}

                  {(overview || slideSummaries.length > 0) && (
                    <button
                      type="button"
                      aria-expanded={activeTopPanel === 'overview'}
                      onClick={() => {
                        setActiveTopPanel((cur) => (cur === 'overview' ? null : 'overview'));
                        setMobileToolsOpen(false);
                      }}
                      className={`inline-flex min-h-[42px] cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border px-2.5 font-bold ${
                        activeTopPanel === 'overview'
                          ? 'border-[#4f46e5] bg-[#4f46e5] text-white'
                          : 'border-slate-300 bg-white text-slate-700 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]'
                      }`}
                    >
                      <BookOpenText className="h-3.5 w-3.5 shrink-0" />
                      نظرة عامة
                    </button>
                  )}

                  {lecture.result.quality && (
                    <button
                      type="button"
                      aria-expanded={activeTopPanel === 'quality'}
                      onClick={() => {
                        setActiveTopPanel((cur) => (cur === 'quality' ? null : 'quality'));
                        setMobileToolsOpen(false);
                      }}
                      className={`inline-flex min-h-[42px] cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border px-2.5 font-bold ${
                        activeTopPanel === 'quality'
                          ? 'border-[#4f46e5] bg-[#4f46e5] text-white'
                          : 'border-slate-300 bg-white text-slate-700 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]'
                      }`}
                    >
                      <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                      الجودة <span dir="ltr" className="font-num">{lecture.result.quality.score}</span>
                    </button>
                  )}

                  {slideSummaries.length === 0 && (
                    <button
                      type="button"
                      disabled={generatingSummaries}
                      onClick={() => {
                        setMobileToolsOpen(false);
                        handleGenerateSummaries();
                      }}
                      className="inline-flex min-h-[42px] cursor-pointer items-center justify-center gap-1.5 rounded-[10px] bg-[#4f46e5] px-2.5 font-bold text-white disabled:opacity-50"
                    >
                      {generatingSummaries ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <ListChecks className="h-3.5 w-3.5 shrink-0" />
                      )}
                      {generatingSummaries ? 'جاري التلخيص…' : 'ولّد ملخص'}
                    </button>
                  )}
                </div>

                {/* Mobile-only Export buttons right inside Tools */}
                <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-100 pb-2.5 text-xs md:hidden dark:border-[#26324d]">
                  <button
                    type="button"
                    onClick={() => {
                      handleCopyFormatted();
                      setMobileToolsOpen(false);
                    }}
                    className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-slate-300 bg-white px-3 font-bold text-slate-700 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]"
                  >
                    {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                    {copied ? 'تم نسخ الملخص' : 'نسخ الملخص'}
                  </button>
                  {segments.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        handleCopyTranscriptBySlide();
                        setMobileToolsOpen(false);
                      }}
                      className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-slate-300 bg-white px-3 font-bold text-slate-700 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]"
                    >
                      {copiedTranscript ? (
                        <Check className="h-3.5 w-3.5 text-emerald-500" />
                      ) : (
                        <FileText className="h-3.5 w-3.5" />
                      )}
                      {copiedTranscript ? 'تم نسخ التفريغ' : `نسخ التفريغ بالـ${unitPlural}`}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      downloadLectureMarkdown(lecture);
                      setMobileToolsOpen(false);
                    }}
                    className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-slate-300 bg-white px-3 font-bold text-slate-700 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]"
                  >
                    <Download className="h-3.5 w-3.5" />
                    تحميل Markdown
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMobileToolsOpen(false);
                      handleExportPdfBooklet();
                    }}
                    className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-indigo-300 bg-indigo-50 px-3 font-bold text-indigo-700 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]"
                  >
                    <Printer className="h-3.5 w-3.5" />
                    ملزمة PDF
                  </button>
                </div>

                {hasAudio && effectiveViewMode !== 'summary' && (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setOnlyImp((v) => !v)}
                      aria-pressed={onlyImp}
                      className={`inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border px-3 font-bold transition ${
                        onlyImp
                          ? 'border-amber-400 bg-amber-50 text-amber-800 dark:border-[#6b5417] dark:bg-[#241d0c] dark:text-[#fbbf24]'
                          : 'border-slate-300 bg-white text-slate-700 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]'
                      }`}
                    >
                      <Star className={`h-3.5 w-3.5 ${onlyImp ? 'fill-amber-500 text-amber-500' : 'text-slate-400'}`} />
                      المهم بس
                    </button>
                    <button
                      type="button"
                      onClick={() => setOnlyExtra((v) => !v)}
                      aria-pressed={onlyExtra}
                      className={`inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border px-3 font-bold transition ${
                        onlyExtra
                          ? 'border-[#4f46e5] bg-indigo-50 text-indigo-800 dark:border-[#818cf8] dark:bg-[#172038] dark:text-[#c7d2fe]'
                          : 'border-slate-300 bg-white text-slate-700 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]'
                      }`}
                    >
                      <Lightbulb className={`h-3.5 w-3.5 ${onlyExtra ? 'text-indigo-500 dark:text-[#818cf8]' : 'text-slate-400'}`} />
                      الشرح الزيادة
                    </button>
                    <button
                      type="button"
                      onClick={() => setHideSide((v) => !v)}
                      aria-pressed={hideSide}
                      className={`inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border px-3 font-bold transition ${
                        hideSide
                          ? 'border-slate-500 bg-slate-200 text-slate-900 dark:border-slate-500 dark:bg-slate-700 dark:text-white'
                          : 'border-slate-300 bg-white text-slate-700 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]'
                      }`}
                    >
                      اخفي الجانبي
                    </button>
                    <button
                      type="button"
                      onClick={() => setFollow((v) => !v)}
                      aria-pressed={follow}
                      className={`inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border px-3 font-bold transition ${
                        follow
                          ? 'border-[#4f46e5] bg-[#4f46e5] text-white'
                          : 'border-slate-300 bg-white text-slate-700 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]'
                      }`}
                    >
                      تابع الصوت
                    </button>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  {hasSlides && (
                    <div className="inline-flex rounded-[10px] border border-slate-200 bg-slate-100 p-0.5 text-xs font-bold dark:border-[#33415f] dark:bg-[#172038]">
                      <button
                        type="button"
                        onClick={() => setLayoutMode('stage')}
                        className={`inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-[8px] px-2.5 ${
                          layoutMode === 'stage'
                            ? 'bg-[#4f46e5] text-white'
                            : 'text-slate-600 dark:text-[#c7d2fe]'
                        }`}
                      >
                        <PanelLeft className="h-3.5 w-3.5" />
                        سلايد ثابت
                      </button>
                      <button
                        type="button"
                        onClick={() => setLayoutMode('cards')}
                        className={`inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-[8px] px-2.5 ${
                          layoutMode === 'cards'
                            ? 'bg-[#4f46e5] text-white'
                            : 'text-slate-600 dark:text-[#c7d2fe]'
                        }`}
                      >
                        <LayoutGrid className="h-3.5 w-3.5" />
                        كل البطاقات
                      </button>
                    </div>
                  )}

                  <div className="inline-flex h-9 items-center divide-x divide-x-reverse divide-slate-200 overflow-hidden rounded-[10px] border border-slate-300 bg-white dark:divide-[#33415f] dark:border-[#33415f] dark:bg-[#172038]">
                    <button
                      type="button"
                      onClick={() => setFontSize((s) => Math.max(0.88, Number((s - 0.1).toFixed(2))))}
                      aria-label="تصغير الخط"
                      className="h-full cursor-pointer px-3 text-xs font-bold text-slate-700 hover:bg-slate-100 dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]"
                    >
                      أ-
                    </button>
                    <button
                      type="button"
                      onClick={() => setFontSize((s) => Math.min(1.65, Number((s + 0.1).toFixed(2))))}
                      aria-label="تكبير الخط"
                      className="h-full cursor-pointer px-3 text-xs font-bold text-slate-700 hover:bg-slate-100 dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]"
                    >
                      أ+
                    </button>
                  </div>

                  {hasSlides && segments.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setEditAlignment((v) => !v)}
                      className={`inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border px-3 text-xs font-bold ${
                        editAlignment
                          ? 'border-amber-400 bg-amber-50 text-amber-900 dark:border-[#6b5417] dark:bg-[#241d0c] dark:text-[#fde68a]'
                          : 'border-slate-300 bg-white text-slate-700 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]'
                      }`}
                    >
                      <PencilLine className="h-3.5 w-3.5" />
                      {editAlignment ? 'إنهاء تعديل الربط' : 'تعديل الربط'}
                    </button>
                  )}

                  {hasSlides && !isCloudOnly && (
                    <button
                      type="button"
                      disabled={realigning}
                      onClick={() => {
                        setMobileToolsOpen(false);
                        handleRealign();
                      }}
                      className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-indigo-300 bg-indigo-50 px-3 text-xs font-bold text-indigo-700 disabled:opacity-50 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]"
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
                        setMobileToolsOpen(false);
                        handleFixTerms();
                      }}
                      className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-emerald-300 bg-emerald-50 px-3 text-xs font-bold text-emerald-700 disabled:opacity-50 dark:border-emerald-800/70 dark:bg-emerald-950/30 dark:text-emerald-300"
                    >
                      {fixingTerms ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Languages className="h-3.5 w-3.5" />
                      )}
                      {fixingTerms ? 'جاري الفحص…' : 'تصحيح المصطلحات الإنجليزية'}
                    </button>
                  )}
                </div>

                {/* Permanent Cloud Slide Images Storage (Google Drive) — accessible even for audio-less lectures */}
                {hasSlides && (
                  <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2.5 text-xs dark:border-[#26324d]">
                    {slidesDriveStatus !== null && (
                      <span
                        className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-[10px] border px-3 font-bold ${
                          slidesDriveStatus === 'saved'
                            ? 'border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-800/60 dark:bg-emerald-950/30 dark:text-emerald-300'
                            : slidesDriveStatus === 'failed'
                            ? 'border-rose-300 bg-rose-50 text-rose-800 dark:border-rose-800/60 dark:bg-rose-950/30 dark:text-rose-300'
                            : 'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-300'
                        }`}
                      >
                        {slidesDriveStatus === 'saved' && <Check className="h-3.5 w-3.5" />}
                        السلايدات في Drive: {FILE_DRIVE_STATUS_LABELS[slidesDriveStatus]}
                      </span>
                    )}
                    {user?.uid &&
                      (!isCloudOnly || Boolean(localSlidesUrl)) &&
                      slidesDriveStatus !== 'saved' && (
                        <button
                          type="button"
                          disabled={driveSlidesSyncState !== 'idle'}
                          onClick={() => handleSaveSlidesToDrive()}
                          className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-indigo-300 bg-indigo-50 px-3 font-bold text-indigo-700 disabled:opacity-50 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]"
                        >
                          {driveSlidesSyncState === 'uploading' ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Cloud className="h-3.5 w-3.5" />
                          )}
                          {driveSlidesSyncState === 'uploading'
                            ? `جاري حفظ الصور في Drive… ${driveSlidesProgress}%`
                            : slidesDriveStatus === 'failed'
                            ? 'إعادة المحاولة'
                            : 'حفظ صور السلايدات في Drive'}
                        </button>
                      )}
                    {user?.uid && lecture.driveSlidesFileId && isCloudOnly && !pdfDoc && slidesDriveStatus !== 'failed' && (
                      <button
                        type="button"
                        disabled={driveSlidesSyncState !== 'idle'}
                        onClick={() => handleLoadSlidesFromDrive()}
                        className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] bg-[#4f46e5] px-3 font-bold text-white disabled:opacity-50"
                      >
                        {driveSlidesSyncState === 'downloading' ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Cloud className="h-3.5 w-3.5" />
                        )}
                        {needsDriveConnectForSlides
                          ? 'اربط Drive لعرض السلايدات'
                          : 'تحميل السلايدات من Drive'}
                      </button>
                    )}
                    {isCloudOnly && !pdfDoc && (!lecture.driveSlidesFileId || slidesDriveStatus === 'failed' || driveIsPptxBackup) && (
                      <button
                        type="button"
                        disabled={driveSlidesSyncState !== 'idle'}
                        onClick={() => attachSlidesInputRef.current?.click()}
                        className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-amber-300 bg-amber-50 px-3 font-bold text-amber-800 disabled:opacity-50 dark:border-[#6b5417] dark:bg-[#241d0c] dark:text-[#fbbf24]"
                      >
                        <UploadCloud className="h-3.5 w-3.5" />
                        إرفاق السلايدات (PDF)
                      </button>
                    )}
                    {!user?.uid && (
                      <span className="text-[11px] text-slate-500 dark:text-slate-400">
                        سجّل دخولك بحساب Google لحفظ صور السلايدات في Drive.
                      </span>
                    )}
                    {driveSlidesError && (
                      <p className="w-full font-semibold text-rose-600 dark:text-rose-400">
                        {driveSlidesError}
                      </p>
                    )}
                  </div>
                )}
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
          </div>

          {/* Utility panels container below the single-row toolbar */}
          <div className="mb-3 print:hidden">

            {markImportantMode && (
              <div
                role="status"
                className="sticky top-[56px] z-20 mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-[14px] border border-amber-300 bg-amber-50/95 px-3.5 py-2.5 text-xs font-semibold text-amber-950 backdrop-blur dark:border-[#6b5417] dark:bg-[#241d0c]/95 dark:text-[#fde68a]"
              >
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <Highlighter className="h-4 w-4 shrink-0 text-amber-600 dark:text-[#fbbf24]" />
                  <span>
                    وضع الهايلايت شغّال — اضغط على أي جملة عشان تلونها كمهمة أو تشيل التحديد
                    {importantItems.length > 0 && (
                      <span className="font-num mr-1.5 opacity-80">
                        ({importantItems.length})
                      </span>
                    )}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setMarkImportantMode(false)}
                  className="inline-flex min-h-[36px] shrink-0 cursor-pointer items-center gap-1 rounded-[10px] bg-[#4f46e5] px-3.5 text-xs font-bold text-white transition hover:bg-indigo-700"
                >
                  <Check className="h-3.5 w-3.5" />
                  تم
                </button>
              </div>
            )}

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

            {activeTopPanel === 'ask' && (
              <div className="mt-3">
                <AskLecturePanel
                  unitLabel={unitLabel}
                  hasAudio={hasAudioFile}
                  onAsk={handleAskLecture}
                  onJumpToCitation={handleJumpToCitation}
                  onClose={() => setActiveTopPanel(null)}
                />
              </div>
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

            {activeTopPanel === 'points' && importantItems.length === 0 && (
              <section className="mt-3 rounded-2xl border border-amber-200/80 bg-amber-50/40 p-4 sm:p-5 dark:border-amber-800/50 dark:bg-amber-950/20">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2 text-sm font-bold text-slate-900 dark:text-slate-100">
                    <Star className="h-4 w-4 shrink-0 text-amber-500" />
                    مفيش نقاط محددة كمهمة لسه
                  </span>
                  <div className="flex items-center gap-2">
                    {segments.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          if (viewMode === 'summary') setViewMode('both');
                          setMarkImportantMode(true);
                          setActiveTopPanel(null);
                        }}
                        className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-[10px] bg-amber-500 px-3 text-xs font-bold text-white hover:bg-amber-600"
                      >
                        <Highlighter className="h-3.5 w-3.5" />
                        تحديد المهم
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setActiveTopPanel(null)}
                      aria-label="طي النقاط المهمة"
                      className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-slate-500 hover:bg-amber-100/70 dark:hover:bg-amber-900/40"
                    >
                      <ChevronUp className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              </section>
            )}

            {activeTopPanel === 'points' && importantItems.length > 0 && (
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

          {/* Pinned Single Slide Stage Mode (Single-elevation surface matching مهم المادة) */}
          {effectiveLayoutMode === 'stage' && currentGroup && (
            <section className="scroll-mt-24 grid gap-5 rounded-[14px] border border-slate-200 bg-white p-4 sm:p-5 md:grid-cols-12 md:items-start dark:border-[#26324d] dark:bg-[#121a2e]">
              {/* Pinned Slide Column + Personal Notes */}
              <div className="min-w-0 space-y-3 md:sticky md:top-20 md:col-span-6">
                {/* Slide Navigation Bar — hairline bottom border, zero nested card box */}
                <div className="relative z-10 flex min-w-0 items-center justify-between gap-2 border-b border-slate-200/80 pb-2.5 dark:border-[#26324d]">
                  <button
                    type="button"
                    disabled={safeCurrentSlide <= 1}
                    onClick={() => setCurrentSlide((s) => Math.max(1, s - 1))}
                    aria-label="السلايد السابق"
                    className="inline-flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-[10px] border border-slate-300 bg-white text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]"
                  >
                    <ChevronRight className="h-4 w-4" />
                  </button>

                  <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs font-bold text-slate-700 dark:text-[#eef2ff]">
                    <select
                      aria-label={`اختر ${unitLabel}`}
                      value={safeCurrentSlide}
                      onChange={(e) => setCurrentSlide(Number(e.target.value))}
                      className="min-h-[40px] w-full min-w-0 max-w-full flex-1 cursor-pointer truncate rounded-[10px] border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-800 focus:border-[#4f46e5] focus:outline-none dark:border-[#33415f] dark:bg-[#172038] dark:text-[#eef2ff]"
                    >
                      {slideGroups.map((g) => (
                        <option key={g.slideNumber} value={g.slideNumber}>
                          {g.slideNumber}. {g.summary?.title || `${unitLabel} ${g.slideNumber}`}
                        </option>
                      ))}
                    </select>
                    <span dir="ltr" className="font-num shrink-0 text-[11px] text-slate-500 dark:text-[#8b97b3]">
                      / {slideCount}
                    </span>
                  </div>

                  <button
                    type="button"
                    disabled={safeCurrentSlide >= slideCount}
                    onClick={() => setCurrentSlide((s) => Math.min(slideCount, s + 1))}
                    aria-label="السلايد التالي"
                    className="inline-flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-[10px] border border-slate-300 bg-white text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]"
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </button>
                </div>

                {(!isCloudOnly || Boolean(pdfDoc)) &&
                  (isPptSlides && !isCloudOnly ? (
                    <PptSlideView
                      disableSticky
                      eager
                      onRefreshToken={fetchLecture}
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
                      eager
                      pdfStatus={slidePdfStatus}
                      missingMessage={
                        needsDriveConnectForSlides
                          ? 'ملف السلايدات موجود في Google Drive — اربط Drive لعرض السلايدات.'
                          : undefined
                      }
                      retryLabel={
                        needsDriveConnectForSlides ? 'اربط Drive لعرض السلايدات' : 'تحميل من Drive'
                      }
                      onRetryPdf={() => {
                        if (isCloudOnly && lecture.driveSlidesFileId) {
                          handleLoadSlidesFromDrive();
                          return;
                        }
                        setPdfLoadError(false);
                        setPdfRetryKey((k) => k + 1);
                      }}
                    />
                  ))}

                {isCloudOnly && !pdfDoc && hasSlides && (
                  <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/80 p-4 dark:border-slate-700 dark:bg-slate-800/40">
                    <div className="mb-2 flex items-center justify-between gap-2 text-xs font-bold text-slate-600 dark:text-slate-300">
                      <span>
                        {unitLabel} {safeCurrentSlide} من {slideCount}
                      </span>
                      <span className="text-[11px] font-medium text-amber-700 dark:text-amber-300">
                        {needsDriveConnectForSlides
                          ? 'محفوظة في Drive (اربط للعرض)'
                          : 'صورة السلايد غير متاحة حالياً'}
                      </span>
                    </div>
                    {currentGroup.summary?.sourceText || slideAssetBySlide.get(safeCurrentSlide)?.text ? (
                      <p
                        dir="auto"
                        className="max-h-64 overflow-y-auto whitespace-pre-wrap rounded-lg bg-white p-3 text-xs leading-relaxed text-slate-700 dark:bg-slate-900/70 dark:text-slate-200"
                      >
                        {currentGroup.summary?.sourceText || slideAssetBySlide.get(safeCurrentSlide)?.text}
                      </p>
                    ) : needsDriveConnectForSlides ? (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-xs text-slate-600 dark:text-slate-300">
                          ملف السلايدات محفوظ بالفعل في حسابك على Google Drive — اربط Drive لعرض كل السلايدات من غير إعادة رفع.
                        </p>
                        <button
                          type="button"
                          disabled={driveSlidesSyncState !== 'idle'}
                          onClick={() => handleLoadSlidesFromDrive()}
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                        >
                          <Cloud className="h-3.5 w-3.5" />
                          اربط Drive لعرض السلايدات
                        </button>
                      </div>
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
                                            'bg-amber-200/85 font-semibold text-slate-900 px-1 dark:bg-[#3d2e0b] dark:text-[#fde68a]';
                                        } else if (seg.kind === 'extra') {
                                          tone =
                                            'bg-indigo-50 text-slate-900 px-0.5 dark:bg-[#172038] dark:text-[#c7d2fe]';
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
                                              onClick={() => {
                                                if (markImportantMode && !editAlignment) {
                                                  handleToggleImportant(index);
                                                } else {
                                                  seekTo(seg.start, index, seg.slide);
                                                }
                                              }}
                                              title={
                                                markImportantMode && !editAlignment
                                                  ? seg.important
                                                    ? 'اضغط لإزالة الهايلايت'
                                                    : 'اضغط لعمل هايلايت على الجملة'
                                                  : seg.important
                                                  ? seg.why || 'مهم'
                                                  : seg.low
                                                  ? 'الصوت هنا مش واضح'
                                                  : seg.kind === 'extra'
                                                  ? 'شرح أو مثال زيادة'
                                                  : undefined
                                              }
                                              className={`group/seg cursor-pointer rounded-sm transition-colors ${tone} ${
                                                markImportantMode && !editAlignment
                                                  ? 'hover:bg-amber-100/90 dark:hover:bg-amber-900/40'
                                                  : ''
                                              } ${activeClass}`}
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
                                                  className="mx-0.5 inline-flex cursor-pointer items-center justify-center rounded p-1 align-middle transition hover:bg-amber-100 dark:hover:bg-amber-900/50"
                                                >
                                                  <Star
                                                    className={`h-3.5 w-3.5 ${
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
                  className={`scroll-mt-28 rounded-[14px] border bg-white break-inside-avoid dark:bg-[#121a2e] ${
                    isDeepLinkedSlide
                      ? 'border-[#4f46e5] ring-2 ring-[#4f46e5]/25'
                      : 'border-slate-200 dark:border-[#26324d]'
                  } ${
                    hasSlides
                      ? 'grid gap-5 p-4 sm:p-5 lg:grid-cols-2 lg:items-start'
                      : 'p-4 sm:p-6'
                  }`}
                >
                  {hasSlides && (!isCloudOnly || Boolean(pdfDoc)) ? (
                    <div className="space-y-3 lg:sticky lg:top-20">
                      {isPptSlides && !isCloudOnly ? (
                        <PptSlideView
                          disableSticky
                          onRefreshToken={fetchLecture}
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
                          pdfStatus={slidePdfStatus}
                          missingMessage={
                            needsDriveConnectForSlides
                              ? 'ملف السلايدات موجود في Google Drive — اربط Drive لعرض السلايدات.'
                              : undefined
                          }
                          retryLabel={
                            needsDriveConnectForSlides ? 'اربط Drive لعرض السلايدات' : 'تحميل من Drive'
                          }
                          onRetryPdf={() => {
                            if (isCloudOnly && lecture.driveSlidesFileId) {
                              handleLoadSlidesFromDrive();
                              return;
                            }
                            setPdfLoadError(false);
                            setPdfRetryKey((k) => k + 1);
                          }}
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
                                        'bg-amber-200/85 font-semibold text-slate-900 px-1 dark:bg-[#3d2e0b] dark:text-[#fde68a]';
                                    } else if (seg.kind === 'extra') {
                                      tone =
                                        'bg-indigo-50 text-slate-900 px-0.5 dark:bg-[#172038] dark:text-[#c7d2fe]';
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
                                        onClick={() => {
                                          if (markImportantMode && !editAlignment) {
                                            handleToggleImportant(index);
                                          } else {
                                            seekTo(seg.start, index, seg.slide);
                                          }
                                        }}
                                        title={
                                          markImportantMode && !editAlignment
                                            ? seg.important
                                              ? 'اضغط لإزالة الهايلايت'
                                              : 'اضغط لعمل هايلايت على الجملة'
                                            : seg.important
                                            ? seg.why || 'مهم'
                                            : seg.low
                                            ? 'الصوت هنا مش واضح'
                                            : seg.kind === 'extra'
                                            ? 'شرح أو مثال زيادة'
                                            : undefined
                                        }
                                        className={`cursor-pointer rounded-sm transition-colors ${tone} ${
                                          markImportantMode && !editAlignment
                                            ? 'hover:bg-amber-100/90 dark:hover:bg-amber-900/40'
                                            : ''
                                        } ${activeClass}`}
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
                                            className="mx-0.5 inline-flex cursor-pointer items-center justify-center rounded p-1 align-middle transition hover:bg-amber-100 dark:hover:bg-amber-900/50"
                                          >
                                            <Star
                                              className={`h-3.5 w-3.5 ${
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

          {/* Compact Bottom Audio Player matching مهم المادة */}
          {hasAudioFile && effectiveAudioSrc && (
            <div className="fixed inset-x-0 bottom-0 z-30 border-t border-slate-200 bg-white/95 px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur dark:border-[#26324d] dark:bg-[#0b1120]/95 print:hidden">
              <div className="mx-auto max-w-[960px]">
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
                    className="font-num min-h-[40px] shrink-0 cursor-pointer rounded-[10px] border border-slate-300 bg-white px-3 text-xs font-bold text-slate-800 sm:hidden dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe]"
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
                        className={`font-num cursor-pointer rounded-[8px] border px-2 py-1 text-xs font-bold transition ${
                          playbackRate === rate
                            ? 'border-[#4f46e5] bg-[#4f46e5] text-white'
                            : 'border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]'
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
                      {audioDriveStatus === 'saved' ? (
                        <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-400">
                          <Check className="h-3.5 w-3.5" />
                          الصوت: محفوظ
                        </span>
                      ) : audioDriveStatus === 'uploading' ? (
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
                          الصوت: {audioDriveStatus ? FILE_DRIVE_STATUS_LABELS[audioDriveStatus] : 'لسه'} · إعادة المحاولة
                        </button>
                      )}
                      {hasSlides && (!isCloudOnly || Boolean(localSlidesUrl)) && (
                        slidesDriveStatus === 'saved' ? (
                          <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-400">
                            <Check className="h-3.5 w-3.5" />
                            السلايدات: محفوظ
                          </span>
                        ) : slidesDriveStatus === 'uploading' ? (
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
                            السلايدات: {slidesDriveStatus ? FILE_DRIVE_STATUS_LABELS[slidesDriveStatus] : 'لسه'} · إعادة المحاولة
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
                أي زميل معاه الرابط يقدر يفتح كل محتوى المحاضرة للقراءة فقط: الملخص، النظرة العامة، التفريغ الصوتي، الأسئلة والبطاقات، النصوص الأصلية للسلايدات،{' '}
                <span className="font-semibold text-slate-800 dark:text-slate-100">التسجيل الصوتي</span>، و
                <span className="font-semibold text-slate-800 dark:text-slate-100">السلايدات</span> (والملفات المرفقة إن وجدت).
              </p>

              {isCloudOnly && (
                <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50/80 px-2.5 py-2 text-[11px] leading-relaxed text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300">
                  تنبيه: هذه المحاضرة مفتوحة من السحابة فقط حاليًا. الملخص والتفريغ والأسئلة ونصوص السلايدات هتكون متاحة في الرابط، بينما تشغيل الصوت أو عرض/تحميل ملف PDF/PPTX يحتاج أن تكون الملفات موجودة على السيرفر.
                </p>
              )}

              <label className="mb-3 flex cursor-pointer items-center gap-2 rounded-lg border border-indigo-200/70 bg-white/80 px-2.5 py-2 text-[11px] font-semibold text-slate-700 dark:border-indigo-900/50 dark:bg-slate-900/60 dark:text-slate-200">
                <input
                  type="checkbox"
                  checked={shareIncludeNotes}
                  onChange={(e) => setShareIncludeNotes(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                />
                <span>تضمين ملاحظاتي الشخصية في الرابط</span>
              </label>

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
                      onClick={handleCreateShareLink}
                      className="inline-flex min-h-[36px] cursor-pointer items-center justify-center gap-1 rounded-lg border border-indigo-200 bg-white px-3 text-xs font-bold text-indigo-700 hover:bg-indigo-50 disabled:opacity-50 dark:border-indigo-900/60 dark:bg-slate-900 dark:text-indigo-300"
                    >
                      {shareBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                      تحديث المحتوى
                    </button>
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
