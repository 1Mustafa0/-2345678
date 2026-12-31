import { useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  AlertCircle,
  BookOpen,
  Loader2,
  MessageSquareText,
  Play,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import { getCloudLectureDetail } from '../lib/cloudStore';
import { formatTime } from '../lib/pdf';
import type {
  CourseQaCitation,
  CourseQaResponse,
  LectureMeta,
  LectureQaHistoryTurn,
  SectionMode,
} from '../types/lecture';

interface AskCourseMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  citations?: CourseQaCitation[];
  foundInCourse?: boolean;
  searchedLectures?: number;
  error?: boolean;
}

interface CloudLecturePayload {
  id: string;
  title: string;
  sectionMode: SectionMode;
  slideCount: number;
  hasAudio: boolean;
  overview?: string;
  segments: {
    slide: number;
    start: number;
    end: number;
    text: string;
    important?: boolean;
  }[];
  slideSummaries: {
    slide: number;
    title?: string;
    takeaway?: string;
    bullets: string[];
    examTip?: string;
  }[];
  slideTexts: string[];
}

interface AskCoursePanelProps {
  courseName: string;
  readyLectures: LectureMeta[];
  serverLectureIds: Set<string>;
  user: User | null;
  getAuthHeaders: () => Promise<Record<string, string>>;
  onOpenCitation: (citation: CourseQaCitation) => void;
  onClose: () => void;
}

const STARTER_QUESTIONS = [
  'إيه أهم نقاط الامتحان في المادة كلها؟',
  'رتّب لي المواضيع الأساسية عبر كل المحاضرات',
  'إيه المصطلحات والتعريفات المهمة المتكررة في المادة؟',
];

export function AskCoursePanel({
  courseName,
  readyLectures,
  serverLectureIds,
  user,
  getAuthHeaders,
  onOpenCitation,
  onClose,
}: AskCoursePanelProps) {
  const [messages, setMessages] = useState<AskCourseMessage[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [preparingCloud, setPreparingCloud] = useState(false);
  const cloudCacheRef = useRef<Map<string, CloudLecturePayload | null>>(new Map());
  const cloudInFlightRef = useRef<Promise<CloudLecturePayload[]> | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  async function buildCloudPayloads(showSpinner = true): Promise<CloudLecturePayload[]> {
    if (!user?.uid) return [];
    const cloudOnly = readyLectures
      .filter((l) => !serverLectureIds.has(l.id))
      .slice(0, 35);
    if (!cloudOnly.length) return [];

    const missing = cloudOnly.filter(
      (l) => !cloudCacheRef.current.has(`${user.uid}:${l.id}`)
    );
    if (missing.length > 0) {
      if (cloudInFlightRef.current) {
        if (showSpinner) setPreparingCloud(true);
        try {
          await cloudInFlightRef.current;
        } finally {
          if (showSpinner) setPreparingCloud(false);
        }
      } else {
        if (showSpinner) setPreparingCloud(true);
        const task = (async () => {
          await Promise.all(
            missing.map(async (lec) => {
              const cacheKey = `${user.uid}:${lec.id}`;
              try {
                const detail = await getCloudLectureDetail(user.uid, lec.id);
                const res = detail?.result;
                if (!detail || !res) {
                  cloudCacheRef.current.set(cacheKey, null);
                  return;
                }
                const slideCount = Math.max(1, res.slideCount || detail.slideCount || 1);
                const assetMap = new Map<number, string>();
                for (const a of res.slideAssets || []) {
                  const s = Number(a.slide);
                  if (Number.isFinite(s) && !assetMap.has(s)) {
                    assetMap.set(s, String(a.text || '').slice(0, 400));
                  }
                }
                const slideTexts = Array.from(
                  { length: Math.min(150, slideCount) },
                  (_, idx) => assetMap.get(idx + 1) || ''
                );
                const segments = (res.segments || [])
                  .filter((s) => s && s.text && s.text.trim().length > 0)
                  .slice(0, 260)
                  .map((s) => ({
                    slide: Math.max(1, Math.min(slideCount, Number(s.slide || 1))),
                    start: Math.max(0, Number(s.start || 0)),
                    end: Math.max(0, Number(s.end || s.start || 0)),
                    text: String(s.text || '').slice(0, 320),
                    important: Boolean(s.important),
                  }));
                const slideSummaries = (res.slideSummaries || [])
                  .slice(0, 150)
                  .map((s) => ({
                    slide: Math.max(1, Math.min(slideCount, Number(s.slide || 1))),
                    ...(s.title ? { title: String(s.title).slice(0, 140) } : {}),
                    ...(s.takeaway ? { takeaway: String(s.takeaway).slice(0, 320) } : {}),
                    bullets: Array.isArray(s.bullets)
                      ? s.bullets.slice(0, 5).map((b) => String(b || '').slice(0, 240))
                      : [],
                    ...(s.examTip ? { examTip: String(s.examTip).slice(0, 240) } : {}),
                  }));

                if (
                  !segments.length &&
                  !slideSummaries.length &&
                  !slideTexts.some((t) => t.trim())
                ) {
                  cloudCacheRef.current.set(cacheKey, null);
                  return;
                }
                cloudCacheRef.current.set(cacheKey, {
                  id: detail.id,
                  title: detail.title || lec.title || 'محاضرة',
                  sectionMode: res.sectionMode || detail.sectionMode || 'slides',
                  slideCount,
                  hasAudio: Boolean(res.hasAudio || detail.hasAudio),
                  ...(res.overview ? { overview: String(res.overview).slice(0, 600) } : {}),
                  segments,
                  slideSummaries,
                  slideTexts,
                });
              } catch {
                // skip unreadable cloud lecture and continue with the rest
              }
            })
          );
          return [] as CloudLecturePayload[];
        })();
        cloudInFlightRef.current = task;
        try {
          await task;
        } finally {
          cloudInFlightRef.current = null;
          if (showSpinner) setPreparingCloud(false);
        }
      }
    }

    const out: CloudLecturePayload[] = [];
    for (const lec of cloudOnly) {
      const cached = cloudCacheRef.current.get(`${user.uid}:${lec.id}`);
      if (cached) out.push(cached);
    }
    return out;
  }

  useEffect(() => {
    if (!user?.uid || readyLectures.length === 0) return;
    void buildCloudPayloads(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid, courseName, readyLectures.length]);

  async function submitQuestion(rawQ: string) {
    const question = rawQ.trim();
    if (!question || loading || readyLectures.length === 0) return;

    const userMsg: AskCourseMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      text: question,
    };
    const nextHistory: LectureQaHistoryTurn[] = messages
      .filter((m) => !m.error)
      .slice(-6)
      .map((m) => ({ role: m.role, text: m.text }));

    setMessages((prev) => [...prev, userMsg]);
    setInput('');
    setLoading(true);
    setTimeout(() => endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 50);

    try {
      const cloudLectures = await buildCloudPayloads();
      const headers = await getAuthHeaders();
      const res = await fetch('/api/courses/ask', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...headers,
        },
        body: JSON.stringify({
          course: courseName,
          question,
          history: nextHistory,
          ...(cloudLectures.length ? { cloudLectures } : {}),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as Partial<CourseQaResponse> & {
        error?: string;
      };
      if (!res.ok) {
        throw new Error(body.error || 'تعذّر الوصول للإجابة حالياً، جرّب تاني.');
      }

      setMessages((prev) => [
        ...prev,
        {
          id: `a_${Date.now()}`,
          role: 'assistant',
          text: String(body.answer || '').trim() || 'ما لقيتش إجابة واضحة داخل المادة.',
          citations: Array.isArray(body.citations) ? body.citations : [],
          foundInCourse: body.foundInCourse !== false,
          searchedLectures:
            typeof body.searchedLectures === 'number'
              ? body.searchedLectures
              : readyLectures.length,
        },
      ]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: `e_${Date.now()}`,
          role: 'assistant',
          text:
            err instanceof Error && err.message
              ? err.message
              : 'تعذّر الوصول للإجابة حالياً، جرّب تاني.',
          error: true,
        },
      ]);
    } finally {
      setLoading(false);
      setPreparingCloud(false);
      setTimeout(() => {
        endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        inputRef.current?.focus();
      }, 60);
    }
  }

  return (
    <section
      aria-label="اسأل المادة بالكامل"
      className="mb-6 rounded-xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-slate-700 dark:bg-slate-900"
    >
      <div className="mb-3 flex items-center justify-between gap-2 border-b border-slate-200 pb-3 dark:border-slate-700">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] bg-indigo-600 text-white dark:bg-indigo-400 dark:text-slate-950">
            <MessageSquareText className="h-4.5 w-4.5" />
          </div>
          <div className="min-w-0">
            <h3 dir="auto" className="truncate text-sm font-bold text-slate-900 dark:text-slate-100">
              اسأل في مادة «{courseName}» بالكامل
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              يرد من كل المحاضرات الجاهزة (
              <span className="font-num font-bold text-slate-700 dark:text-slate-300">
                {readyLectures.length}
              </span>{' '}
              محاضرة) مع ذكر اسم المحاضرة والسلايد والدقيقة
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {messages.length > 0 && (
            <button
              type="button"
              onClick={() => setMessages([])}
              aria-label="مسح المحادثة"
              className="inline-flex min-h-[44px] cursor-pointer items-center gap-1 rounded-[10px] border border-slate-200 bg-slate-50 px-3 text-xs font-bold text-slate-600 transition hover:text-rose-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:text-rose-400"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">مسح</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="إغلاق اسأل المادة"
            className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-[10px] text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {readyLectures.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/70 p-4 text-center text-xs font-medium text-slate-500 dark:border-slate-700 dark:bg-slate-800/50 dark:text-slate-400">
          لسه مفيش محاضرات جاهزة في المادة دي عشان أجاوب منها — بمجرد ما تخلص معالجة محاضرة أو أكتر تقدر تسأل هنا في المنهج كله.
        </div>
      ) : (
        <>
          {messages.length === 0 ? (
            <div className="mb-3 space-y-2">
              <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
                اسأل أي سؤال يجمع بين محاضرات المادة كلها أو جرّب سؤال سريع:
              </p>
              <div className="flex flex-wrap gap-1.5">
                {STARTER_QUESTIONS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    disabled={loading}
                    onClick={() => submitQuestion(q)}
                    className="min-h-[44px] cursor-pointer rounded-[10px] border border-slate-200 bg-slate-50 px-3 py-2 text-right text-xs font-semibold text-slate-800 transition hover:border-indigo-300 hover:bg-indigo-50/70 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:border-slate-600 dark:hover:bg-slate-700"
                  >
                    {q}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="mb-3 max-h-[380px] space-y-2.5 overflow-y-auto pl-1">
              {messages.map((m) => (
                <div
                  key={m.id}
                  className={`flex ${m.role === 'user' ? 'justify-start' : 'justify-end'}`}
                >
                  <div
                    className={`max-w-[94%] rounded-xl px-3.5 py-2.5 text-sm leading-relaxed sm:max-w-[85%] ${
                      m.role === 'user'
                        ? 'rounded-tr-sm bg-indigo-600 text-white dark:bg-indigo-400 dark:font-medium dark:text-slate-950'
                        : m.error
                        ? 'rounded-tl-sm border border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-800/70 dark:bg-rose-950/40 dark:text-rose-300'
                        : 'rounded-tl-sm border border-slate-200 bg-slate-50 text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
                    }`}
                  >
                    {m.error && (
                      <div className="mb-1 flex items-center gap-1.5 text-xs font-bold">
                        <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                        تعذّر جلب الإجابة
                      </div>
                    )}
                    {m.foundInCourse === false && !m.error && (
                      <p className="mb-1.5 text-[11px] font-bold text-amber-700 dark:text-amber-300">
                        النقطة دي غير مذكورة بشكل مباشر في محاضرات المادة
                      </p>
                    )}
                    <p dir="auto" className="whitespace-pre-wrap text-[13px] leading-7">
                      {m.text}
                    </p>

                    {m.citations && m.citations.length > 0 && (
                      <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-slate-200/80 pt-2 dark:border-slate-700">
                        {m.citations.map((c, idx) => {
                          const unitLabel = c.sectionMode === 'topics' ? 'المحور' : 'السلايد';
                          const hasTime = Boolean(c.hasAudio) && c.startSec > 0;
                          return (
                            <button
                              key={`${m.id}_c_${idx}`}
                              type="button"
                              onClick={() => onOpenCitation(c)}
                              className="inline-flex min-h-[36px] max-w-full cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-right text-xs font-bold text-indigo-700 transition hover:border-indigo-400 hover:bg-indigo-50 dark:border-slate-700 dark:bg-slate-900 dark:text-indigo-300 dark:hover:bg-slate-700"
                            >
                              <BookOpen className="h-3 w-3 shrink-0 opacity-80" />
                              <span dir="auto" className="max-w-[140px] truncate text-slate-700 dark:text-slate-200">
                                {c.lectureTitle}
                              </span>
                              <span className="shrink-0 opacity-60">·</span>
                              <Play className="h-3 w-3 shrink-0 fill-current" />
                              <span className="shrink-0">
                                {unitLabel} {c.slide}
                              </span>
                              {hasTime && (
                                <span dir="ltr" className="font-num shrink-0 opacity-80">
                                  · {formatTime(c.startSec)}
                                </span>
                              )}
                              {c.label && (
                                <span className="hidden truncate font-medium opacity-75 sm:inline">
                                  — {c.label}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {m.role === 'assistant' && !m.error && typeof m.searchedLectures === 'number' && (
                      <p className="mt-2 text-[10px] font-medium text-slate-400 dark:text-slate-500">
                        تم البحث داخل {m.searchedLectures} محاضرة في المادة
                      </p>
                    )}
                  </div>
                </div>
              ))}
              {loading && (
                <div className="flex justify-end">
                  <div className="inline-flex items-center gap-2 rounded-xl rounded-tl-sm border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs font-semibold text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                    <Loader2 className="h-4 w-4 animate-spin text-indigo-600 dark:text-indigo-400" />
                    {preparingCloud
                      ? 'بجهّز بيانات محاضرات المادة…'
                      : 'بدور في محاضرات المادة كلها…'}
                  </div>
                </div>
              )}
              <div ref={endRef} />
            </div>
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitQuestion(input);
            }}
            className="flex items-center gap-2"
          >
            <input
              ref={inputRef}
              type="text"
              dir="auto"
              maxLength={600}
              value={input}
              disabled={loading}
              onChange={(e) => setInput(e.target.value)}
              placeholder={`اسأل أي سؤال عن مادة «${courseName}» كلها…`}
              className="min-h-[44px] min-w-0 flex-1 rounded-[10px] border border-slate-200 bg-slate-50 px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none disabled:opacity-60 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:border-indigo-400 dark:focus:bg-slate-950"
            />
            <button
              type="submit"
              disabled={loading || input.trim().length < 2}
              aria-label="إرسال السؤال"
              className="inline-flex min-h-[44px] shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[10px] bg-indigo-600 px-4 text-sm font-bold text-white transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-indigo-400 dark:text-slate-950 dark:hover:bg-indigo-300"
            >
              {loading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Send className="h-4 w-4" />
              )}
              <span className="hidden sm:inline">اسأل</span>
            </button>
          </form>
        </>
      )}
    </section>
  );
}
