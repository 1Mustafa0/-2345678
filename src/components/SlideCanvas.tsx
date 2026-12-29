import { useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';

interface SlideCanvasProps {
  pdf: PDFDocumentProxy | null;
  pageNumber: number;
  totalSlides: number;
  eager?: boolean;
  pdfStatus?: 'loading' | 'ready' | 'error' | 'missing';
  missingMessage?: string;
  retryLabel?: string;
  onRetryPdf?: () => void;
}

export function SlideCanvas({
  pdf,
  pageNumber,
  totalSlides,
  eager = false,
  pdfStatus,
  missingMessage,
  retryLabel,
  onRetryPdf,
}: SlideCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [visible, setVisible] = useState(eager || pageNumber <= 3);
  const [rendered, setRendered] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    if (eager) setVisible(true);
  }, [eager, pageNumber]);

  useEffect(() => {
    if (visible) return;
    const node = containerRef.current;
    if (!node) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: '800px 0px' }
    );
    io.observe(node);
    return () => io.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!pdf || !visible || !canvasRef.current) return;
    let cancelled = false;
    let renderTask: { cancel?: () => void } | null = null;
    setRendered(false);
    setFailed(false);

    (async () => {
      try {
        const page = await pdf.getPage(pageNumber);
        if (cancelled || !canvasRef.current) return;
        const canvas = canvasRef.current;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const base = page.getViewport({ scale: 1 });
        const cssWidth = Math.max(
          320,
          canvas.clientWidth || containerRef.current?.clientWidth || 640
        );
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const scale = Math.min(3, (cssWidth * dpr) / base.width);
        const viewport = page.getViewport({ scale });

        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);

        const task = page.render({ canvas, canvasContext: ctx, viewport });
        renderTask = task;
        await task.promise;
        if (!cancelled) setRendered(true);
      } catch (err) {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : '';
        if (/cancel/i.test(msg)) return;
        setFailed(true);
      }
    })();

    return () => {
      cancelled = true;
      renderTask?.cancel?.();
    };
  }, [pdf, visible, pageNumber, retryNonce]);

  const effectiveError = failed || pdfStatus === 'error';
  const effectiveMissing = !pdf && pdfStatus === 'missing';

  return (
    <div ref={containerRef} className="lg:sticky lg:top-20">
      <div className="relative overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs dark:border-slate-700/80 dark:bg-slate-900">
        <canvas
          ref={canvasRef}
          width={1280}
          height={720}
          className={`block h-auto w-full bg-white transition-opacity duration-200 ${
            rendered ? 'opacity-100' : 'opacity-40'
          }`}
        />
        {!rendered && !effectiveError && !effectiveMissing && (
          <div className="absolute inset-0 flex items-center justify-center text-sm text-slate-400">
            جاري تحميل سلايد {pageNumber}…
          </div>
        )}
        {effectiveMissing && !effectiveError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-slate-50/95 p-4 text-center text-xs text-slate-600 dark:bg-slate-900/95 dark:text-slate-300">
            <span>{missingMessage || 'ملف السلايدات مش محمّل حالياً.'}</span>
            {onRetryPdf && (
              <button
                type="button"
                onClick={onRetryPdf}
                className="cursor-pointer rounded-lg bg-indigo-600 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-indigo-700"
              >
                {retryLabel || 'تحميل من Drive'}
              </button>
            )}
          </div>
        )}
        {effectiveError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-slate-50/95 p-4 text-center text-xs text-slate-700 dark:bg-slate-900/95 dark:text-slate-200">
            <span>تعذّر عرض صورة سلايد {pageNumber}.</span>
            <button
              type="button"
              onClick={() => {
                setFailed(false);
                if (onRetryPdf) onRetryPdf();
                setRetryNonce((n) => n + 1);
              }}
              className="cursor-pointer rounded-lg bg-indigo-600 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-indigo-700"
            >
              إعادة المحاولة
            </button>
          </div>
        )}
      </div>
      <div className="mt-1.5 flex items-center justify-between px-1 text-xs font-medium text-slate-500 dark:text-slate-400">
        <span>
          سلايد {pageNumber} من {totalSlides}
        </span>
      </div>
    </div>
  );
}
