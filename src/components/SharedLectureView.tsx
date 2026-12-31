import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  AlertTriangle,
  BookOpenText,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Headphones,
  Layers,
  ListChecks,
  Loader2,
  Play,
  Printer,
  Search,
  Share2,
  Sparkles,
  Star,
  StickyNote,
  Video,
} from 'lucide-react';
import { SlideCanvas } from './SlideCanvas';
import { StudyKitPanel } from './StudyKitPanel';
import { ThemeToggle } from './ThemeToggle';
import { getSharedLectureFromCloud } from '../lib/cloudStore';
import { loadPdfDocument } from '../lib/pdf';
import type { Theme } from '../lib/theme';
import type { PptSlideAsset, SharedLecturePayload } from '../types/lecture';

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

const SPEED_OPTIONS = [1, 1.25, 1.5, 2];

export function SharedLectureView({ shareId, theme, onToggleTheme }: SharedLectureViewProps) {
  const [data, setData] = useState<SharedLecturePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [activeTab, setActiveTab] = useState<'summary' | 'points' | 'transcript' | 'studykit' | 'files'>('summary');
  const [queryText, setQueryText] = useState('');
  const [copied, setCopied] = useState(false);

  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [pdfStatus, setPdfStatus] = useState<'loading' | 'ready' | 'error' | 'missing'>('missing');
  const [currentSlide, setCurrentSlide] = useState(1);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [currentTime, setCurrentTime] = useState(0);
  const [audioFailed, setAudioFailed] = useState(false);
  const [showOriginalText, setShowOriginalText] = useState(true);

  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    setAudioFailed(false);
    setCurrentSlide(1);
    (async () => {
      try {
        const res = await fetch(`/api/shares/${encodeURIComponent(shareId)}`);
        if (res.ok) {
          const json = (await res.json()) as SharedLecturePayload;
          if (!active) return;
          setData(json);
          document.title = `${json.title} — محاضرة مشارَكة`;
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
          document.title = `${cloud.title} — محاضرة مشارَكة`;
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

  const isPptSlides =
    data?.slidesSourceType === 'pptx' ||
    data?.slidesSourceType === 'ppt' ||
    data?.slidesSourceType === 'video';

  // Load shared PDF document when available on the server
  useEffect(() => {
    if (!data?.hasSlidesFile || !data.slidesUrl || isPptSlides) {
      setPdfDoc(null);
      setPdfStatus('missing');
      return;
    }
    let cancelled = false;
    let destroyPdf: (() => Promise<void>) | null = null;
    setPdfStatus('loading');
    loadPdfDocument(data.slidesUrl)
      .then(({ pdf, destroy }) => {
        if (cancelled) {
          void destroy();
          return;
        }
        destroyPdf = destroy;
        setPdfDoc(pdf);
        setPdfStatus('ready');
      })
      .catch(() => {
        if (!cancelled) {
          setPdfDoc(null);
          setPdfStatus('error');
        }
      });
    return () => {
      cancelled = true;
      if (destroyPdf) void destroyPdf();
    };
  }, [data?.hasSlidesFile, data?.slidesUrl, isPptSlides]);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate]);

  const isTopics = data?.sectionMode === 'topics';
  const unitLabel = isTopics ? 'محور' : 'سلايد';
  const unitPlural = isTopics ? 'محاور' : 'سلايدات';

  const totalSlides = useMemo(() => {
    if (!data) return 1;
    const maxSum = (data.slideSummaries || []).reduce((m, s) => Math.max(m, s.slide || 0), 0);
    const maxAsset = (data.slideAssets || []).reduce((m, a) => Math.max(m, a.slide || 0), 0);
    const maxSeg = (data.segments || []).reduce((m, s) => Math.max(m, s.slide || 0), 0);
    return Math.max(1, data.slideCount || 0, pdfDoc?.numPages || 0, maxSum, maxAsset, maxSeg);
  }, [data, pdfDoc]);

  const safeSlide = Math.min(Math.max(1, currentSlide), totalSlides);

  const assetBySlide = useMemo(() => {
    const map = new Map<number, PptSlideAsset>();
    for (const a of data?.slideAssets || []) {
      map.set(Math.round(a.slide), a);
    }
    return map;
  }, [data?.slideAssets]);

  const summaryBySlide = useMemo(() => {
    const map = new Map<number, SharedLecturePayload['slideSummaries'][number]>();
    for (const s of data?.slideSummaries || []) {
      map.set(Math.round(s.slide), s);
    }
    return map;
  }, [data?.slideSummaries]);

  const activeAsset = assetBySlide.get(safeSlide);
  const activeSummary = summaryBySlide.get(safeSlide);
  const activeNote = data?.slideNotes?.[String(safeSlide)] || '';

  const sharedMediaUrl = useCallback(
    (filename: string) =>
      `/api/shares/${encodeURIComponent(shareId)}/media/${encodeURIComponent(filename)}`,
    [shareId]
  );

  const hasAudioPlayer = Boolean(data?.hasAudioFile && data?.audioUrl && !audioFailed);

  const jumpTo = useCallback(
    (timeSec: number, slideNum?: number) => {
      if (slideNum && slideNum >= 1) {
        setCurrentSlide(Math.min(slideNum, totalSlides));
      }
      if (audioRef.current && hasAudioPlayer) {
        try {
          audioRef.current.currentTime = Math.max(0, timeSec);
          void audioRef.current.play().catch(() => {});
        } catch {
          // ignore seek error before metadata ready
        }
      }
    },
    [totalSlides, hasAudioPlayer]
  );

  const activeSegIdx = useMemo(() => {
    if (!hasAudioPlayer || !data?.segments?.length) return -1;
    let found = -1;
    for (let i = 0; i < data.segments.length; i++) {
      if (data.segments[i].start <= currentTime + 0.35) found = i;
      else break;
    }
    return found;
  }, [hasAudioPlayer, data?.segments, currentTime]);

  const importantItems = useMemo(
    () => (data?.segments || []).filter((s) => s.important),
    [data]
  );

  const filteredSegments = useMemo(() => {
    const segs = data?.segments || [];
    const q = queryText.trim().toLowerCase();
    if (!q) return segs.map((seg, i) => ({ seg, i }));
    return segs
      .map((seg, i) => ({ seg, i }))
      .filter(({ seg }) => seg.text.toLowerCase().includes(q));
  }, [data, queryText]);

  const embeddedMediaItems = useMemo(() => {
    const items: Array<{ slide: number; kind: 'video' | 'audio' | 'image'; filename: string; label: string }> = [];
    for (const a of data?.slideAssets || []) {
      for (const m of a.media || []) {
        if (m.filename) {
          items.push({
            slide: a.slide,
            kind: m.kind,
            filename: m.filename,
            label: m.originalName || m.filename,
          });
        }
      }
    }
    return items;
  }, [data?.slideAssets]);

  const externalLinkItems = useMemo(() => {
    const items: Array<{ slide: number; url: string; label: string }> = [];
    for (const a of data?.slideAssets || []) {
      for (const l of a.externalLinks || []) {
        if (l.url && /^https?:\/\//i.test(l.url)) {
          items.push({ slide: a.slide, url: l.url, label: l.label || l.url });
        }
      }
    }
    return items;
  }, [data?.slideAssets]);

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
      if (data.slideNotes?.[String(s.slide)]) {
        lines.push(`ملاحظة: ${data.slideNotes[String(s.slide)]}`);
      }
      lines.push('');
    }
    try {
      await navigator.clipboard.writeText(lines.join('\n').trim());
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
        <span>جاري فتح المحاضرة المشارَكة…</span>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center px-4 text-center">
        <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-rose-50 text-rose-600 dark:bg-rose-950/50 dark:text-rose-400">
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
          className="mt-5 inline-flex min-h-[44px] items-center justify-center rounded-[10px] bg-indigo-600 px-5 text-sm font-bold text-white transition hover:bg-indigo-700 dark:bg-indigo-400 dark:text-slate-950 dark:hover:bg-indigo-300"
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
  const hasAnyFiles = Boolean(
    data.hasAudioFile || data.hasSlidesFile || embeddedMediaItems.length > 0 || externalLinkItems.length > 0
  );
  const hasVisualSlideViewer = Boolean(
    data.hasSlides ||
      data.hasSlidesFile ||
      (data.slideAssets && data.slideAssets.length > 0) ||
      (data.slideSummaries && data.slideSummaries.some((s) => Boolean(s.sourceText)))
  );

  return (
    <div className="mx-auto max-w-5xl px-4 py-4 pb-20 sm:px-6 sm:py-6">
      <header className="mb-4 flex items-start justify-between gap-3 border-b border-slate-200 pb-4 dark:border-slate-700">
        <div className="min-w-0 flex-1">
          <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <a
              href="/"
              aria-label="ملخص المحاضرات"
              className="inline-flex items-center gap-1.5 font-bold text-slate-800 hover:text-indigo-600 dark:text-slate-200 dark:hover:text-indigo-300"
            >
              <img src="/icon.svg" alt="" className="h-5 w-5 shrink-0 rounded-md" />
              <span>ملخص المحاضرات</span>
            </a>
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1 rounded-md bg-indigo-50 px-2 py-0.5 font-bold text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300">
              <Share2 className="h-3 w-3" />
              محاضرة مشارَكة كاملة
            </span>
            {data.course && (
              <span dir="auto" className="font-semibold text-slate-700 dark:text-slate-300">
                {data.course}
              </span>
            )}
            {totalSlides > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  <span className="font-num">{totalSlides}</span> {unitPlural}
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
            {data.hasAudioFile && (
              <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-1.5 py-0.5 text-[11px] font-bold text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
                <Headphones className="h-3 w-3" />
                تسجيل صوتي
              </span>
            )}
            {(data.hasSlidesFile || (isPptSlides && (data.slideAssets || []).some((a) => a.renderedImage))) && (
              <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-bold text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                <FileText className="h-3 w-3" />
                سلايدات
              </span>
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

      {/* Audio Player bar when recording is available */}
      {hasAudioPlayer && data.audioUrl && (
        <section className="mb-4 rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-700 dark:bg-slate-900 print:hidden">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1.5 text-xs font-bold text-indigo-700 dark:text-indigo-300">
              <Headphones className="h-4 w-4" />
              التسجيل الصوتي للمحاضرة
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {SPEED_OPTIONS.map((spd) => (
                <button
                  key={spd}
                  type="button"
                  onClick={() => setPlaybackRate(spd)}
                  className={`font-num inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg px-2 text-xs font-bold transition ${
                    playbackRate === spd
                      ? 'bg-indigo-600 text-white dark:bg-indigo-400 dark:text-slate-950'
                      : 'border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                  }`}
                >
                  {spd}x
                </button>
              ))}
              <a
                href={`${data.audioUrl}?download=1`}
                className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-bold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <Download className="h-3.5 w-3.5" />
                MP3
              </a>
            </div>
          </div>
          <audio
            ref={audioRef}
            controls
            preload="metadata"
            src={data.audioUrl}
            onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
            onError={() => setAudioFailed(true)}
            className="w-full h-10"
          />
        </section>
      )}

      {/* Interactive Slide Stage (PDF / PPTX images / Extracted slide text) */}
      {hasVisualSlideViewer && (
        <section className="mb-4 rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-700 dark:bg-slate-900 print:hidden">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-bold text-slate-800 dark:bg-slate-800 dark:text-slate-100">
                {unitLabel} <span className="font-num">{safeSlide}</span> /{' '}
                <span className="font-num">{totalSlides}</span>
              </span>
              {activeSummary?.title && (
                <span dir="auto" className="truncate max-w-[260px] text-xs font-semibold text-slate-600 dark:text-slate-300">
                  {activeSummary.title}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={safeSlide <= 1}
                onClick={() => setCurrentSlide((s) => Math.max(1, s - 1))}
                className="inline-flex min-h-[44px] cursor-pointer items-center gap-1 rounded-[10px] border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <ChevronRight className="h-3.5 w-3.5" />
                السابق
              </button>
              <button
                type="button"
                disabled={safeSlide >= totalSlides}
                onClick={() => setCurrentSlide((s) => Math.min(totalSlides, s + 1))}
                className="inline-flex min-h-[44px] cursor-pointer items-center gap-1 rounded-[10px] border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                التالي
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              {data.slidesUrl && (
                <a
                  href={`${data.slidesUrl}?download=1`}
                  className="inline-flex min-h-[44px] items-center gap-1 rounded-[10px] border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  <Download className="h-3.5 w-3.5" />
                  PDF
                </a>
              )}
            </div>
          </div>

          {!isPptSlides && data.hasSlidesFile ? (
            <div className="overflow-hidden rounded-xl border border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-950">
              <SlideCanvas
                pdf={pdfDoc}
                pageNumber={safeSlide}
                totalSlides={totalSlides}
                eager
                pdfStatus={pdfStatus}
              />
            </div>
          ) : activeAsset?.renderedImage ? (
            <div className="overflow-hidden rounded-xl border border-slate-200 bg-slate-50 text-center dark:border-slate-700 dark:bg-slate-950">
              <img
                src={sharedMediaUrl(activeAsset.renderedImage)}
                alt={`${unitLabel} ${safeSlide}`}
                className="mx-auto max-h-[460px] w-auto object-contain"
              />
            </div>
          ) : (activeAsset?.text || activeSummary?.sourceText) ? (
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-700 dark:bg-slate-950/60">
              <p className="mb-1.5 text-[11px] font-bold text-slate-500 dark:text-slate-400">
                النص المستخرج من {unitLabel} {safeSlide}
              </p>
              <p
                dir="auto"
                className="whitespace-pre-wrap text-sm leading-relaxed text-slate-800 text-start dark:text-slate-200"
              >
                {activeAsset?.text || activeSummary?.sourceText}
              </p>
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/70 p-6 text-center text-xs text-slate-500 dark:border-slate-700 dark:bg-slate-950/40 dark:text-slate-400">
              ملف صورة {unitLabel} {safeSlide} غير متاح حالياً على السيرفر — تقدر تذاكر الملخص والتفريغ والأسئلة بالأسفل.
            </div>
          )}

          {/* Speaker notes & embedded links on the current slide */}
          {(activeAsset?.notes || activeNote || (activeAsset?.externalLinks && activeAsset.externalLinks.length > 0)) && (
            <div className="mt-3 space-y-2">
              {activeAsset?.notes && (
                <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-200">
                  <span className="font-bold">ملاحظات السلايد: </span>
                  <span dir="auto">{activeAsset.notes}</span>
                </div>
              )}
              {activeNote && (
                <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/35 dark:text-amber-200">
                  <span className="inline-flex items-center gap-1 font-bold">
                    <StickyNote className="h-3 w-3" />
                    ملاحظة صاحب المحاضرة:{' '}
                  </span>
                  <span dir="auto">{activeNote}</span>
                </div>
              )}
              {activeAsset?.externalLinks && activeAsset.externalLinks.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {activeAsset.externalLinks.map((lnk, idx) => (
                    <a
                      key={idx}
                      href={lnk.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50/60 px-2.5 py-1 text-[11px] font-bold text-indigo-700 hover:bg-indigo-100 dark:border-indigo-900/60 dark:bg-indigo-950/40 dark:text-indigo-300"
                    >
                      <ExternalLink className="h-3 w-3" />
                      {lnk.label || lnk.url}
                    </a>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Action bar & tabs */}
      <div className="mb-4 flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between print:hidden">
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => setActiveTab('summary')}
            className={`inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border px-3 text-xs font-bold transition ${
              activeTab === 'summary'
                ? 'border-indigo-600 bg-indigo-600 text-white dark:border-indigo-400 dark:bg-indigo-400 dark:text-slate-950'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
            }`}
          >
            <ListChecks className="h-3.5 w-3.5 shrink-0" />
            الملخص
          </button>
          {importantItems.length > 0 && (
            <button
              type="button"
              onClick={() => setActiveTab('points')}
              className={`inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border px-3 text-xs font-bold transition ${
                activeTab === 'points'
                  ? 'border-amber-500 bg-amber-500 text-slate-950'
                  : 'border-amber-200 bg-amber-50/70 text-amber-900 hover:bg-amber-100/70 dark:border-amber-800/60 dark:bg-amber-950/35 dark:text-amber-200'
              }`}
            >
              <Star className="h-3.5 w-3.5 shrink-0" />
              المهم (<span className="font-num">{importantItems.length}</span>)
            </button>
          )}
          {hasTranscript && (
            <button
              type="button"
              onClick={() => setActiveTab('transcript')}
              className={`inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border px-3 text-xs font-bold transition ${
                activeTab === 'transcript'
                  ? 'border-indigo-600 bg-indigo-600 text-white dark:border-indigo-400 dark:bg-indigo-400 dark:text-slate-950'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
              }`}
            >
              <BookOpenText className="h-3.5 w-3.5 shrink-0" />
              التفريغ (<span className="font-num">{data.segments.length}</span>)
            </button>
          )}
          {hasStudyKit && (
            <button
              type="button"
              onClick={() => setActiveTab('studykit')}
              className={`inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border px-3 text-xs font-bold transition ${
                activeTab === 'studykit'
                  ? 'border-indigo-600 bg-indigo-600 text-white dark:border-indigo-400 dark:bg-indigo-400 dark:text-slate-950'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
              }`}
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0" />
              المراجعة والاختبار
            </button>
          )}
          {hasAnyFiles && (
            <button
              type="button"
              onClick={() => setActiveTab('files')}
              className={`inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border px-3 text-xs font-bold transition ${
                activeTab === 'files'
                  ? 'border-indigo-600 bg-indigo-600 text-white dark:border-indigo-400 dark:bg-indigo-400 dark:text-slate-950'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
              }`}
            >
              <Download className="h-3.5 w-3.5 shrink-0" />
              الملفات
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleCopyText}
            className="inline-flex min-h-[44px] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 transition hover:bg-slate-50 sm:flex-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? 'تم النسخ' : 'نسخ الملخص'}
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex min-h-[44px] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 transition hover:bg-slate-50 sm:flex-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Printer className="h-3.5 w-3.5" />
            طباعة PDF
          </button>
        </div>
      </div>

      {/* Executive Overview */}
      {data.overview && activeTab === 'summary' && (
        <section className="mb-4 rounded-xl border border-indigo-200/80 bg-indigo-50/50 p-4 dark:border-indigo-900/60 dark:bg-indigo-950/25">
          <h2 className="mb-1.5 flex items-center gap-1.5 text-xs font-bold text-indigo-800 dark:text-indigo-300">
            <Layers className="h-3.5 w-3.5" />
            نظرة عامة على المحاضرة
          </h2>
          <p dir="auto" className="text-sm leading-relaxed text-slate-800 text-start dark:text-slate-200">
            {data.overview}
          </p>
        </section>
      )}

      {/* Structured Summaries + Original Slide Text + Optional Notes */}
      {activeTab === 'summary' && (
        <div className="space-y-3">
          {data.slideSummaries.some((s) => Boolean(s.sourceText)) && (
            <div className="flex justify-end print:hidden">
              <button
                type="button"
                onClick={() => setShowOriginalText((v) => !v)}
                className="min-h-[36px] cursor-pointer rounded-lg border border-slate-200 bg-white px-3 text-xs font-bold text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
              >
                {showOriginalText ? 'إخفاء نص السلايد الأصلي' : 'إظهار نص السلايد الأصلي'}
              </button>
            </div>
          )}
          {data.slideSummaries.length === 0 ? (
            <div className="rounded-xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400">
              مفيش ملخصات منشورة في النسخة دي.
            </div>
          ) : (
            data.slideSummaries.map((s) => {
              const noteText = data.slideNotes?.[String(s.slide)];
              return (
                <article
                  key={s.slide}
                  className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900"
                >
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setCurrentSlide(s.slide);
                          window.scrollTo({ top: 0, behavior: 'smooth' });
                        }}
                        className="inline-flex cursor-pointer items-center rounded-lg bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-700 hover:bg-indigo-100 hover:text-indigo-700 dark:bg-slate-800 dark:text-slate-200"
                      >
                        {unitLabel} <span className="font-num mr-1">{s.slide}</span>
                      </button>
                      {s.title && (
                        <h3 dir="auto" className="text-sm font-bold text-slate-900 dark:text-slate-100">
                          {s.title}
                        </h3>
                      )}
                    </div>
                  </div>
                  {s.takeaway && (
                    <p
                      dir="auto"
                      className="mb-2 text-xs font-semibold leading-relaxed text-indigo-800 text-start dark:text-indigo-300"
                    >
                      {s.takeaway}
                    </p>
                  )}
                  {s.bullets && s.bullets.length > 0 && (
                    <ul className="list-disc space-y-1.5 ps-4 text-sm leading-relaxed text-slate-700 dark:text-slate-300">
                      {s.bullets.map((b, idx) => (
                        <li key={idx} dir="auto" className="text-start">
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
                      dir="auto"
                      className="mt-3 rounded-xl border border-amber-200/80 bg-amber-50/70 px-3 py-2 text-xs font-semibold text-amber-900 text-start dark:border-amber-800/60 dark:bg-amber-950/35 dark:text-amber-200"
                    >
                      تنبيه امتحان: {s.examTip}
                    </p>
                  )}
                  {showOriginalText && s.sourceText && (
                    <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-700 dark:bg-slate-950/50">
                      <p className="mb-1 text-[10px] font-bold text-slate-400">
                        النص الأصلي من {unitLabel} {s.slide}
                      </p>
                      <p
                        dir="auto"
                        className="whitespace-pre-wrap text-xs leading-relaxed text-slate-600 text-start dark:text-slate-400"
                      >
                        {s.sourceText}
                      </p>
                    </div>
                  )}
                  {noteText && (
                    <div className="mt-3 rounded-xl border border-indigo-200/70 bg-indigo-50/50 px-3 py-2 text-xs text-indigo-900 dark:border-indigo-900/60 dark:bg-indigo-950/30 dark:text-indigo-200">
                      <span className="inline-flex items-center gap-1 font-bold">
                        <StickyNote className="h-3 w-3" />
                        ملاحظة:{' '}
                      </span>
                      <span dir="auto">{noteText}</span>
                    </div>
                  )}
                </article>
              );
            })
          )}
        </div>
      )}

      {/* Important Points (clickable timestamp jumps audio + slide) */}
      {activeTab === 'points' && (
        <div className="space-y-2.5">
          {importantItems.map((seg, idx) => (
            <div
              key={idx}
              className="rounded-xl border border-amber-200/90 bg-amber-50/50 p-3.5 dark:border-amber-900/60 dark:bg-amber-950/25"
            >
              <div className="mb-1.5 flex flex-wrap items-center gap-2 text-[11px] font-bold">
                <button
                  type="button"
                  onClick={() => jumpTo(seg.start, seg.slide)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-amber-100 px-1.5 py-0.5 text-amber-900 hover:bg-amber-200 dark:bg-amber-900/50 dark:text-amber-200"
                >
                  <Star className="h-3 w-3 fill-amber-500 text-amber-500" />
                  {unitLabel} <span className="font-num">{seg.slide}</span>
                </button>
                <button
                  type="button"
                  dir="ltr"
                  onClick={() => jumpTo(seg.start, seg.slide)}
                  className="font-num inline-flex cursor-pointer items-center gap-1 rounded-md bg-white/80 px-1.5 py-0.5 text-slate-700 hover:bg-indigo-50 hover:text-indigo-700 dark:bg-slate-900 dark:text-slate-300"
                >
                  {hasAudioPlayer && <Play className="h-2.5 w-2.5 fill-current" />}
                  {formatTime(seg.start)}
                </button>
                {seg.why && <span className="text-amber-800 dark:text-amber-300">{seg.why}</span>}
              </div>
              <p dir="auto" className="text-sm leading-relaxed text-slate-800 text-start dark:text-slate-200">
                {seg.text}
              </p>
            </div>
          ))}
        </div>
      )}

      {/* Searchable, clickable Transcript */}
      {activeTab === 'transcript' && (
        <section className="space-y-3">
          <div className="relative">
            <Search className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="search"
              value={queryText}
              onChange={(e) => setQueryText(e.target.value)}
              placeholder="ابحث داخل التفريغ الصوتي…"
              className="min-h-[44px] w-full rounded-[10px] border border-slate-200 bg-white py-2.5 pr-9 pl-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:focus:border-indigo-400"
            />
          </div>
          <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white dark:divide-slate-700 dark:border-slate-700 dark:bg-slate-900">
            {filteredSegments.map(({ seg, i }) => {
              const isPlayingHere = i === activeSegIdx;
              return (
                <div
                  key={i}
                  className={`p-3.5 transition ${
                    isPlayingHere
                      ? 'bg-indigo-50/80 ring-1 ring-inset ring-indigo-300/70 dark:bg-indigo-950/35 dark:ring-indigo-400/50'
                      : seg.important
                        ? 'bg-amber-50/40 dark:bg-amber-950/15'
                        : ''
                  }`}
                >
                  {seg.pauseBefore && seg.pauseBefore >= 5 && (
                    <div className="mb-1.5 flex items-center gap-2 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      <span className="inline-flex items-center rounded-md bg-slate-100 px-2 py-0.5 dark:bg-slate-800">
                        سكتة {Math.round(seg.pauseBefore)}ث
                      </span>
                    </div>
                  )}
                  <p dir="auto" className="text-sm leading-relaxed text-slate-800 text-start dark:text-slate-200">
                    <button
                      type="button"
                      dir="ltr"
                      onClick={() => jumpTo(seg.start, seg.slide)}
                      className="font-num me-2 inline-flex cursor-pointer items-center gap-1 rounded-md bg-slate-100 px-1.5 py-0.5 align-middle text-[11px] font-bold text-slate-700 hover:bg-indigo-100 hover:text-indigo-700 dark:bg-slate-800 dark:text-slate-300"
                    >
                      {hasAudioPlayer && <Play className="h-2.5 w-2.5 fill-current" />}
                      {formatTime(seg.start)}
                    </button>{' '}
                    <button
                      type="button"
                      onClick={() => jumpTo(seg.start, seg.slide)}
                      className="me-1.5 inline-flex cursor-pointer items-center rounded-md bg-indigo-50 px-1.5 py-0.5 align-middle text-[10px] font-bold text-indigo-700 hover:bg-indigo-100 dark:bg-indigo-950/50 dark:text-indigo-300"
                    >
                      {unitLabel} {seg.slide}
                    </button>{' '}
                    {seg.text}
                  </p>
                </div>
              );
            })}
            {filteredSegments.length === 0 && (
              <p className="p-6 text-center text-sm text-slate-500 dark:text-slate-400">
                مفيش نتائج مطابقة للبحث.
              </p>
            )}
          </div>
        </section>
      )}

      {/* Study Kit (interactive MCQ quiz + flashcards) */}
      {activeTab === 'studykit' && hasStudyKit && data.studyKit && (
        <StudyKitPanel
          studyKit={data.studyKit}
          generating={false}
          error=""
          unitLabel={unitLabel}
          onGenerate={() => {}}
          onJumpToSlide={(s) => {
            setCurrentSlide(s);
            setActiveTab('summary');
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
        />
      )}

      {/* Downloads & Embedded Media Tab */}
      {activeTab === 'files' && (
        <section className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {data.hasAudioFile && data.audioUrl && (
              <a
                href={`${data.audioUrl}?download=1`}
                className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 transition hover:border-indigo-400 dark:border-slate-700 dark:bg-slate-900"
              >
                <div className="flex items-center gap-3">
                  <div className="flex h-10 w-10 items-center justify-center rounded-[10px] bg-emerald-50 text-emerald-600 dark:bg-emerald-950/50 dark:text-emerald-400">
                    <Headphones className="h-5 w-5" />
                  </div>
                  <div>
                    <p className="text-sm font-bold text-slate-900 dark:text-slate-100">
                      التسجيل الصوتي
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">تحميل ملف MP3</p>
                  </div>
                </div>
                <Download className="h-4 w-4 text-slate-400" />
              </a>
            )}
            {data.hasSlidesFile && data.slidesUrl && (
              <a
                href={`${data.slidesUrl}?download=1`}
                className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 transition hover:border-indigo-400 dark:border-slate-700 dark:bg-slate-900"
              >
                <div className="flex items-center gap-3">
                  <div className="flex h-10 w-10 items-center justify-center rounded-[10px] bg-indigo-50 text-indigo-600 dark:bg-indigo-950/50 dark:text-indigo-400">
                    <FileText className="h-5 w-5" />
                  </div>
                  <div>
                    <p className="text-sm font-bold text-slate-900 dark:text-slate-100">
                      ملف السلايدات
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">تحميل ملف PDF</p>
                  </div>
                </div>
                <Download className="h-4 w-4 text-slate-400" />
              </a>
            )}
          </div>

          {embeddedMediaItems.length > 0 && (
            <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900">
              <h3 className="mb-3 flex items-center gap-1.5 text-xs font-bold text-slate-700 dark:text-slate-200">
                <Video className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                وسائط مدمجة داخل السلايدات
              </h3>
              <div className="space-y-3">
                {embeddedMediaItems.map((m, idx) => (
                  <div
                    key={idx}
                    className="rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-700 dark:bg-slate-950/50"
                  >
                    <p className="mb-2 text-xs font-bold text-slate-700 dark:text-slate-300">
                      {unitLabel} {m.slide} — {m.label}
                    </p>
                    {m.kind === 'video' ? (
                      <video
                        controls
                        preload="metadata"
                        src={sharedMediaUrl(m.filename)}
                        className="max-h-72 w-full rounded-lg bg-black"
                      />
                    ) : m.kind === 'audio' ? (
                      <audio controls preload="metadata" src={sharedMediaUrl(m.filename)} className="w-full" />
                    ) : (
                      <img
                        src={sharedMediaUrl(m.filename)}
                        alt={m.label}
                        className="max-h-72 rounded-lg object-contain"
                      />
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {externalLinkItems.length > 0 && (
            <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900">
              <h3 className="mb-2.5 text-xs font-bold text-slate-700 dark:text-slate-200">
                روابط خارجية من السلايدات
              </h3>
              <ul className="space-y-1.5">
                {externalLinkItems.map((l, idx) => (
                  <li key={idx}>
                    <a
                      href={l.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 text-xs font-semibold text-indigo-600 hover:underline dark:text-indigo-400"
                    >
                      <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        {unitLabel} {l.slide}: {l.label}
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      <footer className="mt-8 border-t border-slate-200 pt-4 text-center text-xs text-slate-500 dark:border-slate-700 dark:text-slate-400 print:hidden">
        تمت مشاركة هذه المحاضرة للقراءة فقط — لا تشمل ملفات حساب صاحب المحاضرة الخاصة.
      </footer>
    </div>
  );
}
