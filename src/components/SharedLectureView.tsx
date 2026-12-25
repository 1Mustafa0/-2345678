import { useEffect, useMemo, useState } from 'react';
import {
  BookOpenText,
  Check,
  Clock,
  Copy,
  Layers,
  ListChecks,
  Loader2,
  Printer,
  Search,
  Sparkles,
  Star,
  AlertTriangle,
  Share2,
} from 'lucide-react';
import { StudyKitPanel } from './StudyKitPanel';
import { ThemeToggle } from './ThemeToggle';
import { getSharedLectureFromCloud } from '../lib/cloudStore';
import type { Theme } from '../lib/theme';
import type { SharedLecturePayload } from '../types/lecture';

interface SharedLectureViewProps {
  shareId: string;
  theme: Theme;
  onToggleTheme: () => void;
}

function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

export function SharedLectureView({ shareId, theme, onToggleTheme }: SharedLectureViewProps) {
  const [data, setData] = useState<SharedLecturePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [activeTab, setActiveTab] = useState<'summary' | 'transcript' | 'studykit' | 'points'>('summary');
  const [queryText, setQueryText] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    (async () => {
      try {
        const res = await fetch(`/api/shares/${encodeURIComponent(shareId)}`);
        if (res.ok) {
          const json = (await res.json()) as SharedLecturePayload;
          if (!active) return;
          setData(json);
          document.title = `${json.title} — ملخص مشارَك`;
          setLoading(false);
          return;
        }
      } catch {
        // Fallback to cloud public share snapshot below
      }
      try {
        const cloud = await getSharedLectureFromCloud(shareId);
        if (!active) return;
        if (cloud) {
          setData(cloud);
          document.title = `${cloud.title} — ملخص مشارَك`;
        } else {
          setError('رابط المشاركة غير موجود أو تم إلغاؤه من صاحب المحاضرة.');
        }
      } catch {
        if (!active) return;
        setError('رابط المشاركة غير موجود أو تم إلغاؤه من صاحب المحاضرة.');
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [shareId]);

  const isTopics = data?.sectionMode === 'topics';
  const unitLabel = isTopics ? 'محور' : 'سلايد';
  const unitPlural = isTopics ? 'محاور' : 'سلايدات';

  const importantItems = useMemo(
    () => (data?.segments || []).filter((s) => s.important),
    [data]
  );

  const filteredSegments = useMemo(() => {
    const segs = data?.segments || [];
    const q = queryText.trim().toLowerCase();
    if (!q) return segs;
    return segs.filter((s) => s.text.toLowerCase().includes(q));
  }, [data, queryText]);

  const handleCopyText = async () => {
    if (!data) return;
    const lines: string[] = [
      data.title,
      data.course ? `المادة: ${data.course}` : '',
      data.overview ? `\nنظرة عامة:\n${data.overview}` : '',
      '',
    ];
    for (const s of data.slideSummaries || []) {
      lines.push(`${unitLabel} ${s.slide}${s.title ? ` — ${s.title}` : ''}`);
      if (s.takeaway) lines.push(`الفكرة الأساسية: ${s.takeaway}`);
      for (const b of s.bullets || []) lines.push(`• ${b}`);
      if (s.examTip) lines.push(`تنبيه امتحان: ${s.examTip}`);
      lines.push('');
    }
    try {
      await navigator.clipboard.writeText(lines.filter((l) => l !== undefined).join('\n').trim());
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted browsers
    }
  };

  if (loading) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 px-4 text-sm text-slate-600 dark:text-slate-300">
        <Loader2 className="h-6 w-6 animate-spin text-indigo-600 dark:text-indigo-400" />
        <span>جاري فتح الملخص المشارَك…</span>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center px-4 text-center">
        <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-rose-50 text-rose-600 dark:bg-rose-950/50 dark:text-rose-400">
          <AlertTriangle className="h-6 w-6" />
        </div>
        <h1 className="text-lg font-bold text-slate-900 dark:text-slate-100">
          تعذّر فتح رابط المشاركة
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-400">
          {error || 'الرابط غير متاح حالياً.'}
        </p>
        <a
          href="/"
          className="mt-5 inline-flex items-center justify-center rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-bold text-white transition hover:bg-indigo-700"
        >
          الذهاب للصفحة الرئيسية
        </a>
      </div>
    );
  }

  const hasTranscript = (data.segments || []).length > 0;
  const hasStudyKit = Boolean(
    data.studyKit && (data.studyKit.quiz.length > 0 || data.studyKit.flashcards.length > 0)
  );

  return (
    <div className="mx-auto max-w-4xl px-4 py-4 sm:px-6 sm:py-6 pb-16">
      <header className="mb-4 flex items-start justify-between gap-3 border-b border-slate-200/80 pb-4 dark:border-slate-800">
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span className="inline-flex items-center gap-1 rounded-md bg-indigo-50 px-2 py-0.5 font-bold text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300">
              <Share2 className="h-3 w-3" />
              ملخص مشارَك للقراءة فقط
            </span>
            {data.course && <span dir="auto" className="font-semibold text-slate-700 dark:text-slate-300">{data.course}</span>}
            {data.slideCount > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  <span className="font-num">{data.slideCount}</span> {unitPlural}
                </span>
              </>
            )}
            {data.duration > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span dir="ltr" className="inline-flex items-center gap-1 font-num">
                  <Clock className="h-3 w-3" />
                  {formatTime(data.duration)}
                </span>
              </>
            )}
          </div>
          <h1 dir="auto" className="text-xl font-bold leading-snug text-slate-900 sm:text-2xl dark:text-slate-50">
            {data.title}
          </h1>
        </div>
        <div className="flex shrink-0 items-center gap-2 print:hidden">
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
        </div>
      </header>

      {/* Action bar & tabs */}
      <div className="mb-4 flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between print:hidden">
        <div className="grid grid-cols-2 gap-1.5 sm:flex sm:flex-wrap">
          <button
            type="button"
            onClick={() => setActiveTab('summary')}
            className={`inline-flex min-h-[38px] cursor-pointer items-center justify-center gap-1.5 rounded-xl border px-3 text-xs font-bold transition ${
              activeTab === 'summary'
                ? 'border-indigo-500 bg-indigo-600 text-white dark:border-indigo-400'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200'
            }`}
          >
            <ListChecks className="h-3.5 w-3.5 shrink-0" />
            الملخص
          </button>
          {importantItems.length > 0 && (
            <button
              type="button"
              onClick={() => setActiveTab('points')}
              className={`inline-flex min-h-[38px] cursor-pointer items-center justify-center gap-1.5 rounded-xl border px-3 text-xs font-bold transition ${
                activeTab === 'points'
                  ? 'border-amber-500 bg-amber-500 text-white'
                  : 'border-amber-200 bg-amber-50/70 text-amber-900 hover:bg-amber-100/70 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-200'
              }`}
            >
              <Star className="h-3.5 w-3.5 shrink-0" />
              النقاط المهمة (<span className="font-num">{importantItems.length}</span>)
            </button>
          )}
          {hasTranscript && (
            <button
              type="button"
              onClick={() => setActiveTab('transcript')}
              className={`inline-flex min-h-[38px] cursor-pointer items-center justify-center gap-1.5 rounded-xl border px-3 text-xs font-bold transition ${
                activeTab === 'transcript'
                  ? 'border-indigo-500 bg-indigo-600 text-white dark:border-indigo-400'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200'
              }`}
            >
              <BookOpenText className="h-3.5 w-3.5 shrink-0" />
              التفريغ الصوتي
            </button>
          )}
          {hasStudyKit && (
            <button
              type="button"
              onClick={() => setActiveTab('studykit')}
              className={`inline-flex min-h-[38px] cursor-pointer items-center justify-center gap-1.5 rounded-xl border px-3 text-xs font-bold transition ${
                activeTab === 'studykit'
                  ? 'border-indigo-500 bg-indigo-600 text-white dark:border-indigo-400'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200'
              }`}
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0" />
              المراجعة والاختبار
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleCopyText}
            className="inline-flex min-h-[36px] flex-1 sm:flex-none cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? 'تم النسخ' : 'نسخ الملخص'}
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex min-h-[36px] flex-1 sm:flex-none cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
          >
            <Printer className="h-3.5 w-3.5" />
            طباعة PDF
          </button>
        </div>
      </div>

      {/* Executive Overview */}
      {data.overview && activeTab === 'summary' && (
        <section className="mb-4 rounded-2xl border border-indigo-200/80 bg-indigo-50/50 p-4 dark:border-indigo-900/60 dark:bg-indigo-950/25">
          <h2 className="mb-1.5 flex items-center gap-1.5 text-xs font-bold text-indigo-800 dark:text-indigo-300">
            <Layers className="h-3.5 w-3.5" />
            نظرة عامة على المحاضرة
          </h2>
          <p dir="rtl" className="text-sm leading-relaxed text-slate-800 text-right dark:text-slate-200">
            {data.overview}
          </p>
        </section>
      )}

      {/* Structured Summaries */}
      {activeTab === 'summary' && (
        <div className="space-y-3">
          {data.slideSummaries.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
              مفيش ملخصات منشورة في النسخة دي.
            </div>
          ) : (
            data.slideSummaries.map((s) => (
              <article
                key={s.slide}
                className="rounded-2xl border border-slate-200/90 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900"
              >
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center rounded-lg bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                    {unitLabel} <span className="font-num mr-1">{s.slide}</span>
                  </span>
                  {s.title && (
                    <h3 dir="auto" className="text-sm font-bold text-slate-900 dark:text-slate-100">
                      {s.title}
                    </h3>
                  )}
                </div>
                {s.takeaway && (
                  <p dir="rtl" className="mb-2 text-xs font-semibold leading-relaxed text-indigo-800 text-right dark:text-indigo-300">
                    {s.takeaway}
                  </p>
                )}
                {s.bullets && s.bullets.length > 0 && (
                  <ul className="space-y-1.5 ps-4 text-sm leading-relaxed text-slate-700 list-disc dark:text-slate-300">
                    {s.bullets.map((b, idx) => (
                      <li key={idx} dir="rtl" className="text-right">
                        {b}
                      </li>
                    ))}
                  </ul>
                )}
                {s.keyTerms && s.keyTerms.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {s.keyTerms.map((term, idx) => (
                      <span
                        key={idx}
                        dir="auto"
                        className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700 dark:bg-slate-800 dark:text-slate-300"
                      >
                        {term}
                      </span>
                    ))}
                  </div>
                )}
                {s.examTip && (
                  <p
                    dir="rtl"
                    className="mt-3 rounded-xl border border-amber-200/80 bg-amber-50/70 px-3 py-2 text-xs font-semibold text-amber-900 text-right dark:border-amber-800/60 dark:bg-amber-950/35 dark:text-amber-200"
                  >
                    تنبيه امتحان: {s.examTip}
                  </p>
                )}
              </article>
            ))
          )}
        </div>
      )}

      {/* Important Points */}
      {activeTab === 'points' && (
        <div className="space-y-2.5">
          {importantItems.map((seg, idx) => (
            <div
              key={idx}
              className="rounded-2xl border border-amber-200/90 bg-amber-50/50 p-3.5 dark:border-amber-900/60 dark:bg-amber-950/25"
            >
              <div className="mb-1.5 flex flex-wrap items-center gap-2 text-[11px] font-bold">
                <span className="inline-flex items-center gap-1 rounded-md bg-amber-100 px-1.5 py-0.5 text-amber-900 dark:bg-amber-900/50 dark:text-amber-200">
                  <Star className="h-3 w-3 fill-amber-500 text-amber-500" />
                  {unitLabel} <span className="font-num">{seg.slide}</span>
                </span>
                <span dir="ltr" className="font-num rounded-md bg-white/80 px-1.5 py-0.5 text-slate-600 dark:bg-slate-900 dark:text-slate-300">
                  {formatTime(seg.start)}
                </span>
                {seg.why && <span className="text-amber-800 dark:text-amber-300">{seg.why}</span>}
              </div>
              <p dir="rtl" className="text-sm leading-relaxed text-slate-800 text-right dark:text-slate-200">
                {seg.text}
              </p>
            </div>
          ))}
        </div>
      )}

      {/* Read-only Transcript */}
      {activeTab === 'transcript' && (
        <section className="space-y-3">
          <div className="relative">
            <Search className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="search"
              value={queryText}
              onChange={(e) => setQueryText(e.target.value)}
              placeholder="ابحث داخل التفريغ الصوتي…"
              className="w-full rounded-xl border border-slate-200 bg-white py-2.5 pr-9 pl-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
            />
          </div>
          <div className="divide-y divide-slate-100 rounded-2xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900">
            {filteredSegments.map((seg, idx) => (
              <div
                key={idx}
                className={`p-3.5 ${
                  seg.important ? 'bg-amber-50/40 dark:bg-amber-950/15' : ''
                }`}
              >
                {seg.pauseBefore && seg.pauseBefore >= 5 && (
                  <div className="mb-1.5 flex items-center gap-2 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    <span className="inline-flex items-center rounded-md bg-slate-100 px-2 py-0.5 dark:bg-slate-800">
                      سكتة {Math.round(seg.pauseBefore)}ث
                    </span>
                  </div>
                )}
                <p dir="rtl" className="text-sm leading-relaxed text-slate-800 text-right dark:text-slate-200">
                  <span
                    dir="ltr"
                    className="font-num me-2.5 inline-flex items-center rounded-md bg-slate-100 px-1.5 py-0.5 align-middle text-[11px] font-bold text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                  >
                    {formatTime(seg.start)}
                  </span>{' '}
                  <span className="me-1.5 inline-flex items-center rounded-md bg-indigo-50 px-1.5 py-0.5 align-middle text-[10px] font-bold text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300">
                    {unitLabel} {seg.slide}
                  </span>{' '}
                  {seg.text}
                </p>
              </div>
            ))}
            {filteredSegments.length === 0 && (
              <p className="p-6 text-center text-sm text-slate-500 dark:text-slate-400">
                مفيش نتائج مطابقة للبحث.
              </p>
            )}
          </div>
        </section>
      )}

      {/* Study Kit (local interactive mode — no login required) */}
      {activeTab === 'studykit' && hasStudyKit && data.studyKit && (
        <StudyKitPanel
          studyKit={data.studyKit}
          generating={false}
          error=""
          unitLabel={unitLabel}
          onGenerate={() => {}}
          onJumpToSlide={() => setActiveTab('summary')}
        />
      )}

      <footer className="mt-8 border-t border-slate-200/80 pt-4 text-center text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400 print:hidden">
        تمت مشاركة هذا الملخص للقراءة فقط — لا يشمل الملاحظات الشخصية أو ملفات الحساب الخاصة.
      </footer>
    </div>
  );
}
