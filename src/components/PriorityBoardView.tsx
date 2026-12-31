import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  ArrowRight,
  AlertTriangle,
  BookOpen,
  Check,
  ExternalLink,
  GripVertical,
  Loader2,
  Moon,
  RotateCcw,
  Sun,
} from 'lucide-react';
import {
  listCloudCourses,
  listCloudLectures,
  loadCloudPriorityBoard,
  saveCloudPriorityBoard,
  stablePriorityBoardId,
  type PriorityBoardState,
} from '../lib/cloudStore';
import { getIdTokenHeader } from '../lib/firebase';
import type { Theme } from '../lib/theme';
import type { LectureMeta } from '../types/lecture';

const DEFAULT_COURSE = 'عام';

type ColumnKey = keyof PriorityBoardState;

const COLUMNS: Array<{
  key: ColumnKey;
  title: string;
  headingClass: string;
}> = [
  {
    key: 'pool',
    title: 'لسه متصنفتش',
    headingClass: 'text-slate-900 dark:text-slate-100',
  },
  {
    key: 'c1',
    title: 'ضعيفة: ذاكرها الأول',
    headingClass: 'text-rose-700 dark:text-rose-400',
  },
  {
    key: 'c2',
    title: 'متوسطة: راجعها',
    headingClass: 'text-amber-700 dark:text-amber-400',
  },
  {
    key: 'c3',
    title: 'متقنة: مراجعة سريعة',
    headingClass: 'text-emerald-700 dark:text-emerald-400',
  },
];

function getLocalKey(uid: string | undefined, courseName: string): string {
  return `priority_board_${uid || 'anon'}_${stablePriorityBoardId(courseName)}`;
}

function readLocalBoard(uid: string | undefined, courseName: string): PriorityBoardState | null {
  try {
    const raw = window.localStorage.getItem(getLocalKey(uid, courseName));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PriorityBoardState>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      pool: Array.isArray(parsed.pool) ? parsed.pool.filter((x): x is string => typeof x === 'string') : [],
      c1: Array.isArray(parsed.c1) ? parsed.c1.filter((x): x is string => typeof x === 'string') : [],
      c2: Array.isArray(parsed.c2) ? parsed.c2.filter((x): x is string => typeof x === 'string') : [],
      c3: Array.isArray(parsed.c3) ? parsed.c3.filter((x): x is string => typeof x === 'string') : [],
    };
  } catch {
    return null;
  }
}

function writeLocalBoard(uid: string | undefined, courseName: string, state: PriorityBoardState) {
  try {
    window.localStorage.setItem(getLocalKey(uid, courseName), JSON.stringify(state));
  } catch {
    // Ignore localStorage quota/privacy errors
  }
}

function reconcileBoard(
  raw: PriorityBoardState | null,
  lectureIds: string[]
): PriorityBoardState {
  const validSet = new Set(lectureIds);
  const seen = new Set<string>();
  const cleanCol = (arr?: string[]) => {
    const out: string[] = [];
    for (const id of arr || []) {
      if (validSet.has(id) && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  };
  const next: PriorityBoardState = {
    pool: cleanCol(raw?.pool),
    c1: cleanCol(raw?.c1),
    c2: cleanCol(raw?.c2),
    c3: cleanCol(raw?.c3),
  };
  // Automatically place any newly added course lecture into "لسه متصنفتش"
  for (const id of lectureIds) {
    if (!seen.has(id)) {
      seen.add(id);
      next.pool.push(id);
    }
  }
  return next;
}

interface PriorityBoardViewProps {
  user: User | null;
  initialCourse: string | null;
  theme: Theme;
  onToggleTheme: () => void;
  onBack: () => void;
  onCourseChange: (course: string) => void;
  onOpenLecture: (lectureId: string, opts?: { fromCourse?: string | null }) => void;
}

export function PriorityBoardView({
  user,
  initialCourse,
  theme,
  onToggleTheme,
  onBack,
  onCourseChange,
  onOpenLecture,
}: PriorityBoardViewProps) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [courses, setCourses] = useState<string[]>([DEFAULT_COURSE]);
  const [lectures, setLectures] = useState<LectureMeta[]>([]);
  const [selectedCourse, setSelectedCourse] = useState<string>(initialCourse || DEFAULT_COURSE);

  const [board, setBoard] = useState<PriorityBoardState>({ pool: [], c1: [], c2: [], c3: [] });
  const [boardLoading, setBoardLoading] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [saveError, setSaveError] = useState('');

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [overCol, setOverCol] = useState<ColumnKey | null>(null);
  const [overCardId, setOverCardId] = useState<string | null>(null);
  const [resetArmed, setResetArmed] = useState(false);

  const resetTimerRef = useRef<number | null>(null);
  const boardRef = useRef<PriorityBoardState>(board);
  boardRef.current = board;

  useEffect(() => {
    return () => {
      if (resetTimerRef.current) window.clearTimeout(resetTimerRef.current);
    };
  }, []);

  // Load merged courses and lectures from server + Firestore
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setLoadError('');
      try {
        const authHdr = await getIdTokenHeader();
        const [lecRes, courseRes, cloudLecs, cloudCourses] = await Promise.all([
          fetch('/api/lectures', { headers: authHdr }).catch(() => null),
          fetch('/api/courses', { headers: authHdr }).catch(() => null),
          user?.uid ? listCloudLectures(user.uid).catch(() => []) : Promise.resolve([]),
          user?.uid ? listCloudCourses(user.uid).catch(() => []) : Promise.resolve([]),
        ]);
        if (cancelled) return;

        const serverLectures = lecRes?.ok ? ((await lecRes.json()) as LectureMeta[]) : [];
        const mergedMap = new Map<string, LectureMeta>();
        for (const cl of cloudLecs) mergedMap.set(cl.id, cl);
        for (const sl of serverLectures) {
          const ex = mergedMap.get(sl.id);
          mergedMap.set(sl.id, ex ? { ...ex, ...sl, fromCloud: true } : sl);
        }
        const mergedLectures = [...mergedMap.values()].sort((a, b) =>
          String(b.createdAt).localeCompare(String(a.createdAt))
        );
        setLectures(mergedLectures);

        const serverCourses = courseRes?.ok ? ((await courseRes.json()) as string[]) : [];
        const courseSet = new Set<string>([...cloudCourses, ...serverCourses]);
        for (const l of mergedLectures) {
          courseSet.add(l.course || DEFAULT_COURSE);
        }
        if (courseSet.size === 0) courseSet.add(DEFAULT_COURSE);
        const courseList = [...courseSet];
        setCourses(courseList);

        const targetCourse =
          initialCourse && courseSet.has(initialCourse)
            ? initialCourse
            : courseList[0] || DEFAULT_COURSE;
        setSelectedCourse(targetCourse);
        if (targetCourse !== initialCourse) {
          onCourseChange(targetCourse);
        }
      } catch {
        if (!cancelled) {
          setLoadError('تعذّر تحميل المواد والمحاضرات. جرّب إعادة تحميل الصفحة.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user?.uid, initialCourse, onCourseChange]);

  const courseLectures = useMemo(() => {
    return lectures.filter((l) => (l.course || DEFAULT_COURSE) === selectedCourse);
  }, [lectures, selectedCourse]);

  const lectureMap = useMemo(() => {
    const map = new Map<string, LectureMeta>();
    for (const l of courseLectures) map.set(l.id, l);
    return map;
  }, [courseLectures]);

  const courseLectureIds = useMemo(() => courseLectures.map((l) => l.id), [courseLectures]);

  // Load saved priority board for the active course (instant local cache + Firestore source of truth)
  useEffect(() => {
    if (loading) return;
    let cancelled = false;
    setSelectedId(null);
    setDragId(null);
    setOverCol(null);
    setOverCardId(null);
    setSaveState('idle');
    setSaveError('');

    const local = readLocalBoard(user?.uid, selectedCourse);
    setBoard(reconcileBoard(local, courseLectureIds));

    if (!user?.uid) return;
    setBoardLoading(true);
    loadCloudPriorityBoard(user.uid, selectedCourse)
      .then((cloud) => {
        if (cancelled) return;
        const reconciled = reconcileBoard(cloud || local, courseLectureIds);
        setBoard(reconciled);
        writeLocalBoard(user.uid, selectedCourse, reconciled);
      })
      .catch(() => {
        if (!cancelled) {
          setSaveState('error');
          setSaveError('تعذّر تحميل الترتيب المحفوظ من السحابة — معروضة النسخة المحلية.');
        }
      })
      .finally(() => {
        if (!cancelled) setBoardLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [loading, selectedCourse, user?.uid, courseLectureIds]);

  const persistBoard = useCallback(
    async (next: PriorityBoardState, course: string) => {
      writeLocalBoard(user?.uid, course, next);
      if (!user?.uid) return;
      setSaveState('saving');
      setSaveError('');
      try {
        await saveCloudPriorityBoard(user.uid, course, next);
        setSaveState('saved');
      } catch {
        setSaveState('error');
        setSaveError('تعذّر حفظ الترتيب في السحابة — اضغط إعادة المحاولة.');
      }
    },
    [user?.uid]
  );

  const moveCard = useCallback(
    (id: string, targetCol: ColumnKey, beforeId?: string | null) => {
      const prev = boardRef.current;
      const next: PriorityBoardState = {
        pool: prev.pool.filter((x) => x !== id),
        c1: prev.c1.filter((x) => x !== id),
        c2: prev.c2.filter((x) => x !== id),
        c3: prev.c3.filter((x) => x !== id),
      };
      const arr = [...next[targetCol]];
      const idx = beforeId ? arr.indexOf(beforeId) : -1;
      if (idx < 0) arr.push(id);
      else arr.splice(idx, 0, id);
      next[targetCol] = arr;

      setBoard(next);
      setSelectedId(null);
      void persistBoard(next, selectedCourse);
    },
    [persistBoard, selectedCourse]
  );

  const handleReset = () => {
    if (!resetArmed) {
      setResetArmed(true);
      if (resetTimerRef.current) window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = window.setTimeout(() => setResetArmed(false), 3000);
      return;
    }
    setResetArmed(false);
    if (resetTimerRef.current) window.clearTimeout(resetTimerRef.current);
    const fresh: PriorityBoardState = {
      pool: [...courseLectureIds],
      c1: [],
      c2: [],
      c3: [],
    };
    setSelectedId(null);
    setBoard(fresh);
    void persistBoard(fresh, selectedCourse);
  };

  const handleSwitchCourse = (nextCourse: string) => {
    setSelectedCourse(nextCourse);
    onCourseChange(nextCourse);
  };

  const totalCount = courseLectures.length;
  const masteredCount = board.c3.length;
  const pct = totalCount > 0 ? Math.round((masteredCount / totalCount) * 100) : 0;
  const studyNextId = board.c1[0] || board.c2[0] || board.pool[0] || board.c3[0] || null;
  const studyNextLecture = studyNextId ? lectureMap.get(studyNextId) || null : null;
  const selectedLecture = selectedId ? lectureMap.get(selectedId) || null : null;

  return (
    <div className="mx-auto max-w-[1360px] px-4 py-5 sm:px-6 sm:py-7">
      {/* Top toolbar */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <ArrowRight className="h-4 w-4 shrink-0" />
            <span>رجوع للمادة</span>
          </button>

          <label className="sr-only" htmlFor="priority-course-select">
            اختر المادة
          </label>
          <select
            id="priority-course-select"
            value={selectedCourse}
            onChange={(e) => handleSwitchCourse(e.target.value)}
            className="min-h-[44px] max-w-full cursor-pointer rounded-[10px] border border-slate-200 bg-white ps-3.5 pe-8 text-sm font-semibold text-slate-800 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
          >
            {courses.map((c) => {
              const cnt = lectures.filter((l) => (l.course || DEFAULT_COURSE) === c).length;
              return (
                <option key={c} value={c}>
                  {c} ({cnt})
                </option>
              );
            })}
          </select>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {saveState === 'saving' && (
            <span className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[10px] border border-indigo-200 bg-indigo-50 px-3 text-xs font-semibold text-indigo-700 dark:border-indigo-800/70 dark:bg-indigo-950/50 dark:text-indigo-300">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              جاري الحفظ…
            </span>
          )}
          {saveState === 'saved' && (
            <span className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[10px] border border-emerald-200 bg-emerald-50 px-3 text-xs font-semibold text-emerald-700 dark:border-emerald-800/70 dark:bg-emerald-950/40 dark:text-emerald-300">
              <Check className="h-3.5 w-3.5" />
              محفوظ في السحابة
            </span>
          )}
          {saveState === 'error' && (
            <button
              type="button"
              onClick={() => void persistBoard(board, selectedCourse)}
              title={saveError}
              className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-rose-200 bg-rose-50 px-3 text-xs font-semibold text-rose-700 hover:bg-rose-100 dark:border-rose-800/70 dark:bg-rose-950/40 dark:text-rose-300"
            >
              <AlertTriangle className="h-3.5 w-3.5" />
              إعادة الحفظ
            </button>
          )}
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? 'الوضع الفاتح' : 'الوضع الداكن'}
            className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-[10px] border border-slate-200 bg-white text-slate-600 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>
        </div>
      </div>

      {/* Page heading */}
      <header className="mb-4">
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-[26px] dark:text-slate-50">
          ترتيب أولويات المحاضرات
        </h1>
        <p className="mt-1 text-xs text-slate-500 sm:text-sm dark:text-slate-400">
          <span dir="auto" className="font-semibold text-slate-700 dark:text-slate-300">
            {selectedCourse}
          </span>
          <span className="mx-1.5 text-slate-300 dark:text-slate-600">·</span>
          <span>اسحب كل محاضرة للعمود المناسب، أو على الموبايل المس المحاضرة ثم المس العمود.</span>
        </p>
      </header>

      {loading ? (
        <div className="flex items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white p-12 text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
          <Loader2 className="h-5 w-5 animate-spin text-indigo-600 dark:text-indigo-400" />
          جاري تحميل محاضرات المادة…
        </div>
      ) : loadError ? (
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-6 text-center text-sm text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-300">
          {loadError}
        </div>
      ) : totalCount === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-700 dark:bg-slate-900">
          <BookOpen className="mx-auto mb-3 h-8 w-8 text-slate-400" />
          <p className="text-sm font-bold text-slate-800 dark:text-slate-100">
            لسه مفيش محاضرات في «{selectedCourse}»
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            أول ما ترفع محاضرات للمادة دي، هتظهر هنا تلقائيًا عشان ترتب أولوياتها.
          </p>
          <button
            type="button"
            onClick={onBack}
            className="mt-4 inline-flex min-h-[44px] cursor-pointer items-center justify-center rounded-[10px] bg-indigo-600 px-5 text-sm font-bold text-white transition hover:bg-indigo-700 dark:bg-indigo-400 dark:text-slate-950 dark:hover:bg-indigo-300"
          >
            ارجع لصفحة المادة
          </button>
        </div>
      ) : (
        <>
          {/* "Study now" highlight card */}
          <div className="mb-4 flex flex-col gap-3 rounded-xl border border-slate-200 border-s-4 border-s-indigo-600 bg-white px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5 dark:border-slate-700 dark:border-s-indigo-400 dark:bg-slate-900">
            <div className="min-w-0 text-[15px] leading-snug sm:text-base">
              <span className="font-bold text-slate-900 dark:text-slate-50">ذاكر دلوقتي: </span>
              <span dir="auto" className="break-words font-semibold text-slate-800 dark:text-slate-100">
                {studyNextLecture?.title || '—'}
              </span>
              <span className="ms-2 inline-block text-xs font-normal text-slate-500 dark:text-slate-400">
                (متقن <span className="font-num font-semibold text-slate-700 dark:text-slate-300">{masteredCount}</span> من{' '}
                <span className="font-num font-semibold text-slate-700 dark:text-slate-300">{totalCount}</span>)
              </span>
            </div>

            {studyNextLecture && (
              <button
                type="button"
                onClick={() => onOpenLecture(studyNextLecture.id, { fromCourse: selectedCourse })}
                className="inline-flex min-h-[44px] w-full shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[10px] bg-indigo-600 px-5 text-sm font-bold text-white transition hover:bg-indigo-700 sm:w-auto dark:bg-indigo-400 dark:text-slate-950 dark:hover:bg-indigo-300"
              >
                <span>افتح المحاضرة</span>
              </button>
            )}
          </div>

          {/* Slim mastery progress bar */}
          <div className="mb-4 flex items-center gap-3">
            <div
              className="h-2 flex-1 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700"
              role="progressbar"
              aria-valuenow={pct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={`نسبة الإتقان ${pct}%`}
            >
              <div
                className="h-full rounded-full bg-emerald-500 transition-all duration-300 dark:bg-emerald-400"
                style={{ width: `${pct}%` }}
              />
            </div>
            <span className="font-num shrink-0 text-xs font-semibold text-slate-500 dark:text-slate-400">
              {pct}%
            </span>
          </div>

          {boardLoading && (
            <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">
              جاري تحديث الترتيب من السحابة…
            </p>
          )}

          {/* Kanban 4-column board (stacks cleanly on mobile) */}
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            {COLUMNS.map((col) => {
              const ids = board[col.key];
              const isDropTarget = overCol === col.key;
              const isTapTarget = Boolean(selectedId);
              const showEmptyHint = ids.length === 0 && (isTapTarget || isDropTarget || Boolean(dragId));
              return (
                <section
                  key={col.key}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setOverCol(col.key);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                      setOverCol((cur) => (cur === col.key ? null : cur));
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setOverCol(null);
                    setOverCardId(null);
                    if (dragId) {
                      moveCard(dragId, col.key);
                      setDragId(null);
                    }
                  }}
                  onClick={() => {
                    if (selectedId) moveCard(selectedId, col.key);
                  }}
                  className={`flex min-h-[120px] flex-col rounded-xl border bg-white p-3.5 transition lg:min-h-[460px] dark:bg-slate-900 ${
                    isDropTarget
                      ? 'border-indigo-500 bg-indigo-50/30 dark:border-indigo-400 dark:bg-indigo-950/20'
                      : isTapTarget
                        ? 'cursor-pointer border-dashed border-indigo-400/80 hover:bg-indigo-50/30 dark:border-indigo-400/70 dark:hover:bg-indigo-950/20'
                        : 'border-slate-200 dark:border-slate-700'
                  }`}
                >
                  <div className="mb-3 flex items-center justify-between gap-2 px-0.5">
                    <h2 className={`text-[15px] font-bold leading-snug ${col.headingClass}`}>
                      {col.title}
                    </h2>
                    <span className="font-num shrink-0 text-sm font-medium text-slate-500 dark:text-slate-400">
                      {ids.length}
                    </span>
                  </div>

                  <div className="flex flex-1 flex-col gap-2.5">
                    {showEmptyHint ? (
                      <div className="flex min-h-[68px] flex-1 items-center justify-center rounded-[10px] border border-dashed border-slate-300 px-3 py-4 text-center text-xs text-slate-500 dark:border-slate-700 dark:text-slate-400">
                        {isTapTarget ? 'المس هنا لنقل المحاضرة' : 'اسحب محاضرة لهنا'}
                      </div>
                    ) : (
                      ids.map((id, idx) => {
                        const lec = lectureMap.get(id);
                        if (!lec) return null;
                        const isSelected = selectedId === id;
                        const isDragging = dragId === id;
                        const isOverBefore = overCardId === id && dragId !== id;
                        return (
                          <div
                            key={id}
                            draggable
                            onDragStart={(e) => {
                              setDragId(id);
                              try {
                                e.dataTransfer.setData('text/plain', id);
                                e.dataTransfer.effectAllowed = 'move';
                              } catch {
                                // ignore unsupported browsers
                              }
                            }}
                            onDragEnd={() => {
                              setDragId(null);
                              setOverCol(null);
                              setOverCardId(null);
                            }}
                            onDragOver={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              setOverCol(col.key);
                              setOverCardId(id);
                            }}
                            onDrop={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              setOverCol(null);
                              setOverCardId(null);
                              if (dragId && dragId !== id) {
                                moveCard(dragId, col.key, id);
                              }
                              setDragId(null);
                            }}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedId((cur) => (cur === id ? null : id));
                            }}
                            className={`group flex min-h-[48px] cursor-grab flex-col rounded-[10px] border ps-3 pe-1 py-1 text-sm transition select-none active:cursor-grabbing ${
                              isSelected
                                ? 'border-indigo-500 bg-indigo-50/70 dark:border-indigo-400 dark:bg-indigo-950/40'
                                : isOverBefore
                                  ? 'border-slate-200 border-t-indigo-600 bg-slate-100 dark:border-slate-700 dark:border-t-indigo-400 dark:bg-slate-800'
                                  : 'border-slate-200 bg-slate-50 hover:border-slate-300 dark:border-slate-700 dark:bg-slate-950 dark:hover:border-slate-600'
                            } ${isDragging ? 'opacity-40' : ''}`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex min-w-0 flex-1 items-center gap-2 py-1.5">
                                <GripVertical
                                  className="h-3.5 w-3.5 shrink-0 text-slate-400 opacity-70 transition group-hover:opacity-100 dark:text-slate-500"
                                  aria-hidden="true"
                                />
                                <div dir="auto" className="min-w-0 flex-1">
                                  <div className="break-words text-[14px] font-medium leading-snug text-slate-900 dark:text-slate-100">
                                    {lec.title}
                                  </div>
                                  {col.key !== 'pool' && (
                                    <span className="font-num mt-0.5 block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                                      #{idx + 1}
                                    </span>
                                  )}
                                </div>
                              </div>

                              <button
                                type="button"
                                title="افتح المحاضرة"
                                aria-label={`افتح محاضرة ${lec.title}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onOpenLecture(lec.id, { fromCourse: selectedCourse });
                                }}
                                className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-200/70 hover:text-indigo-600 dark:text-slate-500 dark:hover:bg-slate-800 dark:hover:text-indigo-400"
                              >
                                <ExternalLink className="h-4 w-4" />
                              </button>
                            </div>

                            {isSelected && (
                              <div
                                className="mt-1 grid grid-cols-4 gap-1.5 border-t border-indigo-200/80 pe-2 pt-2 pb-1.5 lg:hidden dark:border-indigo-800/70"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {(
                                  [
                                    { key: 'c1', label: 'ضعيفة', active: 'border-rose-500 bg-rose-50 text-rose-700 dark:border-rose-400 dark:bg-rose-950/60 dark:text-rose-300', idle: 'border-slate-200 bg-white text-rose-700 dark:border-slate-700 dark:bg-slate-900 dark:text-rose-400' },
                                    { key: 'c2', label: 'متوسطة', active: 'border-amber-500 bg-amber-50 text-amber-800 dark:border-amber-400 dark:bg-amber-950/60 dark:text-amber-300', idle: 'border-slate-200 bg-white text-amber-700 dark:border-slate-700 dark:bg-slate-900 dark:text-amber-400' },
                                    { key: 'c3', label: 'متقنة', active: 'border-emerald-500 bg-emerald-50 text-emerald-700 dark:border-emerald-400 dark:bg-emerald-950/60 dark:text-emerald-300', idle: 'border-slate-200 bg-white text-emerald-700 dark:border-slate-700 dark:bg-slate-900 dark:text-emerald-400' },
                                    { key: 'pool', label: 'لسه', active: 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:border-indigo-400 dark:bg-indigo-950/60 dark:text-indigo-300', idle: 'border-slate-200 bg-white text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300' },
                                  ] as const
                                ).map((opt) => {
                                  const isCurrent = col.key === opt.key;
                                  return (
                                    <button
                                      key={opt.key}
                                      type="button"
                                      onClick={() => moveCard(id, opt.key)}
                                      className={`flex min-h-[44px] cursor-pointer items-center justify-center rounded-lg border px-1 text-xs font-bold transition ${
                                        isCurrent ? opt.active : opt.idle
                                      }`}
                                    >
                                      {opt.label}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </section>
              );
            })}
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-slate-500 sm:text-[13px] dark:text-slate-400">
              {selectedLecture ? (
                <>
                  <span>اتحددت: </span>
                  <span dir="auto" className="font-semibold text-slate-800 dark:text-slate-200">
                    «{selectedLecture.title}»
                  </span>
                  <span>. المس العمود اللي عايز تنقلها له.</span>
                </>
              ) : (
                'الترتيب جوه كل عمود هو ترتيب المذاكرة: اللي فوق الأول.'
              )}
            </p>

            <button
              type="button"
              onClick={handleReset}
              className={`inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-[10px] border px-4 text-xs font-semibold transition sm:text-sm ${
                resetArmed
                  ? 'border-rose-400 bg-rose-50 text-rose-700 hover:bg-rose-100 dark:border-rose-500/70 dark:bg-rose-950/40 dark:text-rose-300'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
              }`}
            >
              <RotateCcw className="h-4 w-4" />
              {resetArmed ? 'اضغط تاني للتأكيد' : 'إعادة الترتيب'}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
