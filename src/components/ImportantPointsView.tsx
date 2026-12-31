import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import { ArrowRight, Loader2, RefreshCw, Star, X } from 'lucide-react';
import {
  listCloudCourses,
  listCloudLectures,
  loadCloudImportantOverrides,
  loadCloudSlideOverrides,
  loadCloudStudiedOverrides,
  loadCloudTranscriptChunks,
  saveCloudStudiedOverrides,
  updateCloudLectureImportantCount,
} from '../lib/cloudStore';
import { getIdTokenHeader } from '../lib/firebase';
import {
  buildLectureImportantPoints,
  EXAM_CATEGORY_LABELS,
  matchesImportantSearch,
  normalizeArSearch,
  type ExamInfoCategory,
  type ImportantPointItem,
} from '../lib/importantPoints';
import { formatTime } from '../lib/pdf';
import type { Theme } from '../lib/theme';
import type { AnalyzedSegment, LectureDetail, LectureMeta } from '../types/lecture';
import { ThemeToggle } from './ThemeToggle';

interface ImportantPointsViewProps {
  user: User | null;
  initialCourse?: string | null;
  theme: Theme;
  onToggleTheme: () => void;
  onBack: () => void;
  onCourseChange?: (course: string | null) => void;
  onOpenPoint: (
    lectureId: string,
    opts: { slide: number; start: number; autoPlay: boolean; fromCourse?: string | null }
  ) => void;
}

type TabFilter = 'todo' | 'all' | 'exam' | 'study';

const DEFAULT_COURSE = 'عام';
const EXAM_CATEGORY_ORDER: ExamInfoCategory[] = ['schedule', 'location', 'format', 'grades'];
const USER_PINNED_DEFAULT_WHY = 'حدّدتها بنفسك';

function getLocalStudiedKey(uid: string | undefined, lectureId: string): string {
  return `important_studied_${uid || 'anon'}_${lectureId}`;
}

function readLocalStudied(uid: string | undefined, lectureId: string): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(getLocalStudiedKey(uid, lectureId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (/^\d+$/.test(k) && Number(v) === 1) out[k] = 1;
    }
    return out;
  } catch {
    return {};
  }
}

function writeLocalStudied(
  uid: string | undefined,
  lectureId: string,
  map: Record<string, number>
): void {
  try {
    const key = getLocalStudiedKey(uid, lectureId);
    if (Object.keys(map).length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(map));
    }
  } catch {
    // ignore storage quota errors
  }
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx]);
    }
  });
  await Promise.all(workers);
}

function HighlightMatch({ text, query }: { text: string; query: string }) {
  const cleanQuery = query.trim();
  if (!cleanQuery) return <>{text}</>;
  const tokens = cleanQuery.split(/\s+/).filter((t) => t.length >= 2);
  if (tokens.length === 0) return <>{text}</>;

  const escaped = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(${escaped.join('|')})`, 'gi');
  const parts = text.split(re);
  if (parts.length === 1) return <>{text}</>;

  return (
    <>
      {parts.map((part, idx) => {
        const isHit = tokens.some((t) => part.toLowerCase() === t.toLowerCase());
        if (!isHit) return <span key={idx}>{part}</span>;
        return (
          <mark
            key={idx}
            className="rounded bg-amber-200/90 px-0.5 font-semibold text-slate-900 dark:bg-amber-500/35 dark:text-amber-50"
          >
            {part}
          </mark>
        );
      })}
    </>
  );
}

export function ImportantPointsView({
  user,
  initialCourse = null,
  theme,
  onToggleTheme,
  onBack,
  onCourseChange,
  onOpenPoint,
}: ImportantPointsViewProps) {
  const [selectedCourse, setSelectedCourse] = useState<string>(initialCourse || '');
  const [courses, setCourses] = useState<string[]>([]);
  const [points, setPoints] = useState<ImportantPointItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [failedLecturesCount, setFailedLecturesCount] = useState(0);

  const [searchQuery, setSearchQuery] = useState('');
  const [activeTab, setActiveTab] = useState<TabFilter>('todo');
  const [toast, setToast] = useState<{ text: string; tone: 'ok' | 'err' } | null>(null);
  const [savingIds, setSavingIds] = useState<Record<string, boolean>>({});

  const studiedByLectureRef = useRef<Record<string, Record<string, number>>>({});
  const toastTimerRef = useRef<number | null>(null);
  const fetchSeqRef = useRef(0);

  useEffect(() => {
    setSelectedCourse(initialCourse || '');
  }, [initialCourse]);

  const showToast = useCallback((text: string, tone: 'ok' | 'err' = 'ok') => {
    setToast({ text, tone });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2800);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const loadAllPoints = useCallback(
    async (isManualRefresh = false) => {
      const seq = ++fetchSeqRef.current;
      if (isManualRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setLoadError('');
      setFailedLecturesCount(0);

      try {
        const authHdr = await getIdTokenHeader();
        const [lecRes, courseRes, cloudLecs, cloudCourses] = await Promise.all([
          fetch('/api/lectures', { headers: authHdr }).catch(() => null),
          fetch('/api/courses', { headers: authHdr }).catch(() => null),
          user?.uid ? listCloudLectures(user.uid).catch(() => []) : Promise.resolve([]),
          user?.uid ? listCloudCourses(user.uid).catch(() => []) : Promise.resolve([]),
        ]);

        if (seq !== fetchSeqRef.current) return;

        const serverLectures: LectureMeta[] =
          lecRes && lecRes.ok ? ((await lecRes.json()) as LectureMeta[]) : [];
        const serverIdSet = new Set(serverLectures.map((s) => s.id));
        const cloudMap = new Map<string, LectureMeta>();
        for (const cl of cloudLecs) {
          cloudMap.set(cl.id, cl);
        }

        const mergedMap = new Map<string, LectureMeta>();
        for (const cl of cloudLecs) {
          mergedMap.set(cl.id, cl);
        }
        for (const sl of serverLectures) {
          const existing = mergedMap.get(sl.id);
          mergedMap.set(sl.id, existing ? { ...existing, ...sl, fromCloud: true } : sl);
        }

        const mergedLectures = [...mergedMap.values()].sort((a, b) => {
          const aHas = typeof a.sortOrder === 'number' && Number.isFinite(a.sortOrder);
          const bHas = typeof b.sortOrder === 'number' && Number.isFinite(b.sortOrder);
          if (aHas && bHas && a.sortOrder !== b.sortOrder) {
            return (a.sortOrder as number) - (b.sortOrder as number);
          }
          if (aHas !== bHas) return aHas ? 1 : -1;
          return String(b.createdAt).localeCompare(String(a.createdAt));
        });

        const serverCourses: string[] =
          courseRes && courseRes.ok ? ((await courseRes.json()) as string[]) : [];
        const courseSet = new Set<string>([DEFAULT_COURSE, ...cloudCourses, ...serverCourses]);
        for (const lec of mergedLectures) {
          if (lec.course) courseSet.add(lec.course);
        }
        setCourses([...courseSet]);

        const doneLectures = mergedLectures.filter((l) => l.status === 'done');
        const collected: ImportantPointItem[] = [];
        const nextStudiedMap: Record<string, Record<string, number>> = {};
        const countFixes: Array<{ lecId: string; count: number }> = [];
        let failedCount = 0;

        await runWithConcurrency(doneLectures, 5, async (lec) => {
          try {
            const onServer = serverIdSet.has(lec.id);
            const inCloud = Boolean(user?.uid && cloudMap.has(lec.id));

            const [detailRes, cloudSegs, slideOverrides, impOverrides, cloudStudied] =
              await Promise.all([
                onServer
                  ? fetch(`/api/lectures/${encodeURIComponent(lec.id)}`, { headers: authHdr })
                      .then(async (r) => (r.ok ? ((await r.json()) as LectureDetail) : null))
                      .catch(() => null)
                  : Promise.resolve(null),
                !onServer && inCloud && user?.uid
                  ? loadCloudTranscriptChunks(user.uid, lec.id).catch(() => [] as AnalyzedSegment[])
                  : Promise.resolve([] as AnalyzedSegment[]),
                inCloud && user?.uid
                  ? loadCloudSlideOverrides(user.uid, lec.id).catch(
                      () => ({}) as Record<string, number>
                    )
                  : Promise.resolve({} as Record<string, number>),
                inCloud && user?.uid
                  ? loadCloudImportantOverrides(user.uid, lec.id).catch(
                      () => ({}) as Record<string, number>
                    )
                  : Promise.resolve({} as Record<string, number>),
                inCloud && user?.uid
                  ? loadCloudStudiedOverrides(user.uid, lec.id).catch(
                      () => ({}) as Record<string, number>
                    )
                  : Promise.resolve({} as Record<string, number>),
              ]);

            let segments: AnalyzedSegment[] = detailRes?.result?.segments || cloudSegs || [];
            if (segments.length === 0 && onServer && inCloud && user?.uid) {
              segments = await loadCloudTranscriptChunks(user.uid, lec.id).catch(
                () => [] as AnalyzedSegment[]
              );
            }

            const studiedMap = user?.uid
              ? Object.keys(cloudStudied).length > 0
                ? cloudStudied
                : readLocalStudied(user.uid, lec.id)
              : readLocalStudied(undefined, lec.id);

            nextStudiedMap[lec.id] = { ...studiedMap };

            const mergedLectureMeta: LectureMeta = {
              ...lec,
              title: detailRes?.title || lec.title,
              course: detailRes?.course || lec.course || DEFAULT_COURSE,
              sectionMode: detailRes?.result?.sectionMode || detailRes?.sectionMode || lec.sectionMode,
              slideCount: detailRes?.result?.slideCount || detailRes?.slideCount || lec.slideCount,
              hasAudio: Boolean(
                detailRes?.result?.hasAudio ??
                  detailRes?.hasAudio ??
                  lec.hasAudio ??
                  lec.hasAudioFile ??
                  lec.driveAudioFileId
              ),
            };

            const { items, totalImportantCount } = buildLectureImportantPoints({
              lecture: mergedLectureMeta,
              segments,
              slideOverrides,
              importantOverrides: impOverrides,
              studiedOverrides: studiedMap,
              maxSlides: Math.max(1, mergedLectureMeta.slideCount || 600),
            });

            collected.push(...items);

            if (
              user?.uid &&
              inCloud &&
              typeof cloudMap.get(lec.id)?.importantCount === 'number' &&
              cloudMap.get(lec.id)?.importantCount !== totalImportantCount
            ) {
              countFixes.push({ lecId: lec.id, count: totalImportantCount });
            }
          } catch {
            failedCount += 1;
          }
        });

        if (seq !== fetchSeqRef.current) return;

        // Sort deterministically: lecture order from library, then slide asc, then start asc
        const lecOrder = new Map<string, number>();
        doneLectures.forEach((l, idx) => lecOrder.set(l.id, idx));
        collected.sort((a, b) => {
          const oa = lecOrder.get(a.lectureId) ?? 99999;
          const ob = lecOrder.get(b.lectureId) ?? 99999;
          if (oa !== ob) return oa - ob;
          return a.slide - b.slide || a.start - b.start || a.segIndex - b.segIndex;
        });

        studiedByLectureRef.current = nextStudiedMap;
        setPoints(collected);
        setFailedLecturesCount(failedCount);

        // Keep Firestore lecture importantCount badges 100% in sync with actual saved points
        if (user?.uid && countFixes.length > 0) {
          void Promise.allSettled(
            countFixes.map((fix) => updateCloudLectureImportantCount(user.uid, fix.lecId, fix.count))
          );
        }
      } catch {
        if (seq === fetchSeqRef.current) {
          setLoadError('تعذّر تحميل النقاط المهمة حالياً، جرّب إعادة التحميل.');
        }
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [user?.uid]
  );

  useEffect(() => {
    loadAllPoints(false);
  }, [loadAllPoints]);

  const handleToggleStudied = useCallback(
    async (item: ImportantPointItem) => {
      if (savingIds[item.id]) return;
      const nextStudied = !item.studied;
      const prevLecMap = { ...(studiedByLectureRef.current[item.lectureId] || {}) };
      const nextLecMap = { ...prevLecMap };
      if (nextStudied) {
        nextLecMap[String(item.segIndex)] = 1;
      } else {
        delete nextLecMap[String(item.segIndex)];
      }

      // Optimistic update
      studiedByLectureRef.current[item.lectureId] = nextLecMap;
      writeLocalStudied(user?.uid, item.lectureId, nextLecMap);
      setPoints((prev) =>
        prev.map((p) => (p.id === item.id ? { ...p, studied: nextStudied } : p))
      );

      if (!user?.uid) return;

      setSavingIds((prev) => ({ ...prev, [item.id]: true }));
      try {
        await saveCloudStudiedOverrides(user.uid, item.lectureId, nextLecMap);
      } catch {
        // Revert optimistic UI if cloud save failed
        studiedByLectureRef.current[item.lectureId] = prevLecMap;
        writeLocalStudied(user.uid, item.lectureId, prevLecMap);
        setPoints((prev) =>
          prev.map((p) => (p.id === item.id ? { ...p, studied: !nextStudied } : p))
        );
        showToast('ما قدرناش نحفظ علامة «ذاكرتها» دلوقتي، جرّب تاني.', 'err');
      } finally {
        setSavingIds((prev) => {
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
      }
    },
    [savingIds, user?.uid, showToast]
  );

  const handleCourseSelect = useCallback(
    (next: string) => {
      setSelectedCourse(next);
      onCourseChange?.(next || null);
    },
    [onCourseChange]
  );

  const handlePrintPdf = useCallback(() => {
    window.print();
  }, []);

  // Scoped strictly to selected course (or all courses when empty)
  const scopedPoints = useMemo(() => {
    if (!selectedCourse) return points;
    return points.filter((p) => (p.course || DEFAULT_COURSE) === selectedCourse);
  }, [points, selectedCourse]);

  const scopedTotals = useMemo(() => {
    const examCount = scopedPoints.filter((p) => p.examCategory !== null).length;
    const studyCount = scopedPoints.length - examCount;
    const studiedCount = scopedPoints.filter((p) => p.studied).length;
    return {
      total: scopedPoints.length,
      examCount,
      studyCount,
      studiedCount,
      remainingCount: scopedPoints.length - studiedCount,
    };
  }, [scopedPoints]);

  const normalizedQuery = useMemo(() => normalizeArSearch(searchQuery), [searchQuery]);

  const filteredPoints = useMemo(() => {
    return scopedPoints.filter((p) => {
      if (activeTab === 'todo' && p.studied) return false;
      if (activeTab === 'exam' && p.examCategory === null) return false;
      if (activeTab === 'study' && p.examCategory !== null) return false;
      return matchesImportantSearch(p, normalizedQuery);
    });
  }, [scopedPoints, activeTab, normalizedQuery]);

  const hasActiveFilters = Boolean(normalizedQuery) || activeTab !== 'all';

  // Section 1: Exam Info (grouped order: schedule -> location -> format -> grades)
  const examInfoAll = useMemo(() => {
    const items = filteredPoints.filter((p) => p.examCategory !== null);
    const catRank = (cat: ExamInfoCategory | null) =>
      cat ? EXAM_CATEGORY_ORDER.indexOf(cat) : 99;
    return [...items].sort(
      (a, b) =>
        catRank(a.examCategory) - catRank(b.examCategory) ||
        a.start - b.start ||
        a.slide - b.slide
    );
  }, [filteredPoints]);

  const examByCategory = useMemo(() => {
    const map: Record<ExamInfoCategory, ImportantPointItem[]> = {
      schedule: [],
      location: [],
      format: [],
      grades: [],
    };
    for (const item of examInfoAll) {
      if (item.examCategory) map[item.examCategory].push(item);
    }
    return map;
  }, [examInfoAll]);

  // Section 2: Study Content (grouped by Lecture, ordered inside by slide asc then start asc)
  const studyContentAll = useMemo(
    () => filteredPoints.filter((p) => p.examCategory === null),
    [filteredPoints]
  );

  const studyByLecture = useMemo(() => {
    const map = new Map<
      string,
      {
        lectureId: string;
        lectureTitle: string;
        course: string;
        sectionMode: 'slides' | 'topics';
        items: ImportantPointItem[];
      }
    >();
    for (const item of studyContentAll) {
      let group = map.get(item.lectureId);
      if (!group) {
        group = {
          lectureId: item.lectureId,
          lectureTitle: item.lectureTitle,
          course: item.course,
          sectionMode: item.sectionMode,
          items: [],
        };
        map.set(item.lectureId, group);
      }
      group.items.push(item);
    }
    return [...map.values()].map((g) => ({
      ...g,
      items: [...g.items].sort(
        (a, b) => a.slide - b.slide || a.start - b.start || a.segIndex - b.segIndex
      ),
    }));
  }, [studyContentAll]);

  const progressPct =
    scopedTotals.total > 0 ? Math.round((scopedTotals.studiedCount / scopedTotals.total) * 100) : 0;

  const unitLabel = (mode: 'slides' | 'topics') => (mode === 'topics' ? 'موضوع' : 'سلايد');

  const showExamSection = activeTab !== 'study' && examInfoAll.length > 0;
  const showStudySection = activeTab !== 'exam' && studyByLecture.length > 0;

  const actionBtnBase =
    'inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border px-3.5 text-sm transition disabled:cursor-not-allowed disabled:opacity-50';
  const secondaryBtnCls = `${actionBtnBase} border-slate-200 bg-white text-indigo-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700`;

  return (
    <>
      <div
        dir="rtl"
        className="min-h-screen bg-slate-50 px-4 py-6 text-slate-900 dark:bg-slate-950 dark:text-slate-100 print:hidden"
      >
        <main className="mx-auto flex max-w-[880px] flex-col gap-4">
          {/* Header */}
          <header className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <button
                type="button"
                onClick={onBack}
                aria-label="رجوع"
                title="رجوع"
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-[10px] border border-slate-200 bg-white text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
              >
                <ArrowRight className="h-4 w-4" />
              </button>
              <div className="min-w-0">
                <h1 className="m-0 text-[28px] font-bold leading-tight text-slate-900 dark:text-slate-100">
                  مهم المادة
                </h1>
                <span dir="auto" className="block truncate text-sm text-slate-500 dark:text-slate-300">
                  {selectedCourse || 'كل المواد'} · <span className="font-num">{scopedTotals.total}</span> نقطة
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => loadAllPoints(true)}
                disabled={refreshing || loading}
                aria-label="تحديث النقاط"
                title="تحديث النقاط"
                className="inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-[10px] border border-slate-200 bg-white text-slate-700 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
              >
                <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                onClick={handlePrintPdf}
                disabled={loading || filteredPoints.length === 0}
                className={secondaryBtnCls}
              >
                طباعة PDF
              </button>
              <ThemeToggle theme={theme} onToggle={onToggleTheme} />
            </div>
          </header>

          {/* Thin progress bar */}
          {!loading && (
            <div className="flex items-center gap-3">
              <div className="h-2 flex-1 overflow-hidden rounded-lg bg-slate-200 dark:bg-slate-800">
                <div
                  className="h-2 rounded-lg bg-emerald-500 transition-all duration-300 dark:bg-emerald-400"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
              <span className="shrink-0 text-sm text-slate-600 dark:text-slate-300">
                ذاكرت <span className="font-num">{scopedTotals.studiedCount}</span> من{' '}
                <span className="font-num">{scopedTotals.total}</span>
              </span>
            </div>
          )}

          {/* 4 Navigation filter tabs */}
          <nav aria-label="تصفية النقاط" className="flex flex-wrap gap-2">
            {(
              [
                { id: 'todo', label: 'لسه ما ذاكرتهاش' },
                { id: 'all', label: 'الكل' },
                { id: 'exam', label: 'معلومات الامتحان' },
                { id: 'study', label: 'المهم في الشرح' },
              ] as const
            ).map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  aria-pressed={active}
                  className={`min-h-[44px] cursor-pointer rounded-[10px] border px-3.5 text-sm transition ${
                    active
                      ? 'border-indigo-600 bg-indigo-600 font-semibold text-white dark:border-indigo-400 dark:bg-indigo-400 dark:text-slate-950'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </nav>

          {/* Search bar (+ compact course selector if multiple courses) */}
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative min-w-0 flex-1">
              <input
                type="search"
                aria-label="بحث في النقاط"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="ابحث في النقاط..."
                className="min-h-[44px] w-full cursor-text rounded-[10px] border border-slate-200 bg-white px-3.5 pl-11 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-400 dark:focus:border-indigo-400"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="مسح البحث"
                  className="absolute left-1 top-1/2 flex h-9 w-9 -translate-y-1/2 cursor-pointer items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:text-slate-300 dark:hover:bg-slate-700 dark:hover:text-slate-100"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>

            {courses.length > 1 && (
              <select
                value={selectedCourse}
                onChange={(e) => handleCourseSelect(e.target.value)}
                aria-label="تصفية حسب المادة"
                className="min-h-[44px] shrink-0 cursor-pointer rounded-[10px] border border-slate-200 bg-white px-3 text-sm text-slate-800 focus:border-indigo-500 focus:outline-none sm:max-w-[200px] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:focus:border-indigo-400"
              >
                <option value="">كل المواد</option>
                {courses.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            )}
          </div>

          {!loading && normalizedQuery && (
            <p className="m-0 text-xs text-slate-500 dark:text-slate-400">
              معروض <span className="font-num">{filteredPoints.length}</span> من{' '}
              <span className="font-num">{scopedTotals.total}</span>
            </p>
          )}

          {/* Partial load notice */}
          {failedLecturesCount > 0 && !loading && (
            <div className="rounded-[10px] border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs font-medium text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-400">
              تعذّر قراءة <span className="font-num font-bold">{failedLecturesCount}</span> محاضرة — جرّب زر التحديث لإعادة المحاولة.
            </div>
          )}

          {/* Content states */}
          {loading ? (
            <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-slate-200 bg-white py-16 text-sm text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300">
              <Loader2 className="h-6 w-6 animate-spin text-indigo-600 dark:text-indigo-400" />
              <span>جاري تحميل النقاط المهمة…</span>
            </div>
          ) : loadError ? (
            <div className="rounded-xl border border-rose-300 bg-rose-50 px-5 py-8 text-center dark:border-rose-900/60 dark:bg-rose-950/30">
              <p className="text-sm font-semibold text-rose-700 dark:text-rose-200">{loadError}</p>
              <button
                type="button"
                onClick={() => loadAllPoints(false)}
                className="mt-4 inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-[10px] bg-rose-600 px-4 text-sm font-bold text-white hover:bg-rose-700"
              >
                <RefreshCw className="h-4 w-4" />
                إعادة المحاولة
              </button>
            </div>
          ) : scopedTotals.total === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-300 bg-white px-5 py-14 text-center dark:border-slate-700 dark:bg-slate-900">
              <Star className="mx-auto mb-3 h-8 w-8 text-amber-400" />
              <p className="m-0 text-base font-bold text-slate-900 dark:text-slate-100">
                مفيش نقاط مهمة محفوظة{selectedCourse ? ` في «${selectedCourse}»` : ''} لسه
              </p>
              <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-300">
                علّم أي جملة بـ «مهم» جوه المحاضرة وهتظهر هنا فوراً.
              </p>
            </div>
          ) : activeTab === 'todo' && !normalizedQuery && scopedTotals.remainingCount === 0 ? (
            <div className="rounded-xl border border-emerald-300 bg-emerald-50/80 px-5 py-12 text-center dark:border-emerald-800/70 dark:bg-emerald-950/30">
              <p className="m-0 text-lg font-bold text-emerald-800 dark:text-emerald-400">
                خلصت كل النقاط!
              </p>
              <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-300">
                ذاكرت {scopedTotals.total} من {scopedTotals.total} نقطة.
              </p>
              <button
                type="button"
                onClick={() => setActiveTab('all')}
                className="mt-4 min-h-[44px] cursor-pointer rounded-[10px] border border-indigo-600 bg-indigo-600 px-4 text-sm font-semibold text-white hover:bg-indigo-700 dark:border-indigo-400 dark:bg-indigo-400 dark:text-slate-950 dark:hover:bg-indigo-300"
              >
                عرض الكل
              </button>
            </div>
          ) : filteredPoints.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-300 bg-white px-5 py-12 text-center dark:border-slate-700 dark:bg-slate-900">
              <p className="m-0 text-sm font-bold text-slate-800 dark:text-slate-100">
                {activeTab === 'exam' && !normalizedQuery
                  ? 'مفيش نقاط متصنّفة كمعلومات امتحان حالياً.'
                  : activeTab === 'study' && !normalizedQuery
                    ? 'مفيش نقاط شرح حالياً.'
                    : 'مفيش نتائج مطابقة للبحث أو التصفية الحالية.'}
              </p>
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setActiveTab('all');
                }}
                className={`${secondaryBtnCls} mt-3`}
              >
                عرض الكل ({scopedTotals.total})
              </button>
            </div>
          ) : (
            <>
              {/* Section 1: Exam info cards */}
              {showExamSection && (
                <>
                  <h2 className="mt-2 mb-0 text-[20px] font-bold text-slate-900 dark:text-slate-100">
                    قبل ما تذاكر: الامتحان
                  </h2>
                  <section aria-label="قبل ما تذاكر: الامتحان" className="flex flex-wrap gap-3">
                    {examInfoAll.map((item) => {
                      const catLabel = item.examCategory
                        ? EXAM_CATEGORY_LABELS[item.examCategory]
                        : 'الامتحان';
                      const saving = Boolean(savingIds[item.id]);
                      return (
                        <article
                          key={item.id}
                          className={`flex min-w-0 flex-[1_1_220px] flex-col gap-1.5 rounded-xl border p-4 transition ${
                            item.studied
                              ? 'border-emerald-300 bg-emerald-50/70 opacity-90 dark:border-emerald-800/60 dark:bg-emerald-950/30'
                              : 'border-amber-300 bg-amber-50/90 dark:border-amber-800/70 dark:bg-amber-950/35'
                          }`}
                        >
                          <span className="text-[13px] font-bold text-amber-700 dark:text-amber-400">
                            {catLabel}
                            {item.low ? ' · راجع الصوت' : ''}
                          </span>
                          <strong
                            dir="auto"
                            className="break-words text-[18px] font-bold leading-[1.6] text-slate-900 dark:text-slate-100"
                          >
                            <HighlightMatch text={item.text} query={searchQuery} />
                          </strong>
                          <div className="mt-1 flex flex-wrap items-center gap-2 self-start pt-0.5">
                            <button
                              type="button"
                              onClick={() =>
                                onOpenPoint(item.lectureId, {
                                  slide: item.slide,
                                  start: item.start,
                                  autoPlay: true,
                                  fromCourse: selectedCourse || null,
                                })
                              }
                              className={secondaryBtnCls}
                            >
                              <span dir="ltr" className="font-num">
                                ▶ {formatTime(item.start)}
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleToggleStudied(item)}
                              disabled={saving}
                              aria-pressed={item.studied}
                              className={`${actionBtnBase} ${
                                item.studied
                                  ? 'border-emerald-400 bg-emerald-100 text-emerald-800 dark:border-emerald-600/80 dark:bg-emerald-950/60 dark:text-emerald-400'
                                  : 'border-slate-200 bg-white text-indigo-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700'
                              }`}
                            >
                              ✓ ذاكرتها
                            </button>
                          </div>
                        </article>
                      );
                    })}
                  </section>
                </>
              )}

              {/* Section 2: Study content grouped by lecture */}
              {showStudySection &&
                studyByLecture.map((group) => (
                  <section
                    key={group.lectureId}
                    aria-label={group.lectureTitle}
                    className="flex flex-col gap-3"
                  >
                    <h2 className="mt-2 mb-0 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[20px] font-bold text-slate-900 dark:text-slate-100">
                      <span dir="auto">{group.lectureTitle}</span>
                      {!selectedCourse && (
                        <span dir="auto" className="text-xs font-normal text-slate-500 dark:text-slate-400">
                          {group.course}
                        </span>
                      )}
                    </h2>

                    {group.items.map((item) => {
                      const saving = Boolean(savingIds[item.id]);
                      const headingText =
                        item.why && item.why.trim() !== USER_PINNED_DEFAULT_WHY
                          ? item.why.trim()
                          : null;
                      return (
                        <article
                          key={item.id}
                          className={`flex flex-wrap items-center gap-3 rounded-xl border p-4 transition ${
                            item.studied
                              ? 'border-emerald-300 bg-emerald-50/50 opacity-85 dark:border-emerald-800/60 dark:bg-emerald-950/30'
                              : 'border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900'
                          }`}
                        >
                          <div className="flex min-w-0 flex-[1_1_260px] flex-col gap-1">
                            {headingText && (
                              <h3 dir="auto" className="m-0 break-words text-[17px] font-bold text-slate-900 dark:text-slate-100">
                                <HighlightMatch text={headingText} query={searchQuery} />
                              </h3>
                            )}
                            <p
                              dir="auto"
                              className="m-0 break-words text-[15px] leading-[1.8] text-slate-600 dark:text-slate-300"
                            >
                              <HighlightMatch text={item.text} query={searchQuery} />
                            </p>
                            <span className="max-w-full text-[13px] text-slate-500 dark:text-slate-400">
                              {unitLabel(item.sectionMode)}{' '}
                              <span className="font-num">{item.slide}</span>
                              {item.low ? ' · راجع الصوت' : ''}
                            </span>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() =>
                                onOpenPoint(item.lectureId, {
                                  slide: item.slide,
                                  start: item.start,
                                  autoPlay: true,
                                  fromCourse: selectedCourse || null,
                                })
                              }
                              className={secondaryBtnCls}
                            >
                              <span dir="ltr" className="font-num">
                                ▶ {formatTime(item.start)}
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleToggleStudied(item)}
                              disabled={saving}
                              aria-pressed={item.studied}
                              className={`${actionBtnBase} ${
                                item.studied
                                  ? 'border-emerald-400 bg-emerald-100 text-emerald-800 dark:border-emerald-600/80 dark:bg-emerald-950/60 dark:text-emerald-400'
                                  : 'border-slate-200 bg-white text-indigo-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700'
                              }`}
                            >
                              ✓ ذاكرتها
                            </button>
                          </div>
                        </article>
                      );
                    })}
                  </section>
                ))}
            </>
          )}

          {/* Toast feedback */}
          {toast && (
            <div
              role="status"
              className={`fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-[10px] border border-slate-700/80 px-4 py-2.5 text-xs font-bold dark:border-slate-300/80 ${
                toast.tone === 'err'
                  ? 'bg-rose-600 text-white'
                  : 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
              }`}
            >
              {toast.text}
            </div>
          )}
        </main>
      </div>

      {/* Dedicated A4 Print-Only Sheet */}
      <div className="important-points-print hidden" dir="rtl">
        <div className="border-b-2 border-slate-900 pb-3">
          <h1 className="text-xl font-bold text-black">
            {selectedCourse ? `مهم المادة — ${selectedCourse}` : 'مهم المادة'}
          </h1>
          <div className="mt-1 flex flex-wrap gap-4 text-xs text-slate-700">
            <span>إجمالي النقاط: {filteredPoints.length}</span>
            <span>معلومات الامتحان: {examInfoAll.length}</span>
            <span>المهم في الشرح: {studyContentAll.length}</span>
            <span>ذاكرت: {filteredPoints.filter((p) => p.studied).length}</span>
            {hasActiveFilters && <span>(نتيجة مصفّاة من أصل {scopedTotals.total})</span>}
          </div>
        </div>

        {showExamSection && (
          <section className="mt-5">
            <h2 className="mb-2 border-b border-slate-400 pb-1 text-base font-bold text-black">
              1. قبل ما تذاكر: الامتحان — {examInfoAll.length}
            </h2>
            {EXAM_CATEGORY_ORDER.map((cat) => {
              const catItems = examByCategory[cat];
              if (catItems.length === 0) return null;
              return (
                <div key={cat} className="mb-3">
                  <h3 className="mb-1 text-xs font-bold text-slate-800">
                    {EXAM_CATEGORY_LABELS[cat]} ({catItems.length})
                  </h3>
                  <ul className="space-y-2">
                    {catItems.map((item) => (
                      <li
                        key={item.id}
                        className="break-inside-avoid rounded border border-slate-300 px-3 py-2 text-xs"
                      >
                        <div className="flex items-start gap-2">
                          <span className="font-num font-bold">{item.studied ? '[✓]' : '[ ]'}</span>
                          <div className="min-w-0 flex-1">
                            <p dir="auto" className="font-semibold leading-relaxed text-black">
                              {item.text}
                            </p>
                            <p className="mt-1 text-[10px] text-slate-600">
                              {item.lectureTitle}
                              {!selectedCourse ? ` (${item.course})` : ''} • {unitLabel(item.sectionMode)}{' '}
                              {item.slide} • <span dir="ltr">{formatTime(item.start)}</span>
                              {item.low ? ' • راجع الصوت' : ''}
                            </p>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </section>
        )}

        {showStudySection && (
          <section className="mt-5">
            <h2 className="mb-2 border-b border-slate-400 pb-1 text-base font-bold text-black">
              2. المهم في الشرح — {studyContentAll.length}
            </h2>
            <div className="space-y-4">
              {studyByLecture.map((group) => (
                <div key={group.lectureId}>
                  <h3 className="mb-1.5 text-sm font-bold text-black">
                    {group.lectureTitle}
                    {!selectedCourse ? ` — ${group.course}` : ''} ({group.items.length})
                  </h3>
                  <ul className="space-y-1.5">
                    {group.items.map((item) => {
                      const headingText =
                        item.why && item.why.trim() !== USER_PINNED_DEFAULT_WHY
                          ? item.why.trim()
                          : null;
                      return (
                        <li
                          key={item.id}
                          className="break-inside-avoid rounded border border-slate-300 px-3 py-1.5 text-xs"
                        >
                          <div className="flex items-start gap-2">
                            <span className="font-num font-bold">{item.studied ? '[✓]' : '[ ]'}</span>
                            <div className="min-w-0 flex-1">
                              {headingText && (
                                <p className="font-bold text-black">{headingText}</p>
                              )}
                              <p dir="auto" className="leading-relaxed text-black">
                                {item.text}
                              </p>
                              <p className="mt-0.5 text-[10px] text-slate-600">
                                {unitLabel(item.sectionMode)} {item.slide} •{' '}
                                <span dir="ltr">{formatTime(item.start)}</span>
                                {item.low ? ' • راجع الصوت' : ''}
                              </p>
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </>
  );
}
