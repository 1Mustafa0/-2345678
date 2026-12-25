import { useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';

interface SlideCanvasProps {
  pdf: PDFDocumentProxy | null;
  pageNumber: number;
  totalSlides: number;
}

export function SlideCanvas({ pdf, pageNumber, totalSlides }: SlideCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [visible, setVisible] = useState(pageNumber <= 3);
  const [rendered, setRendered] = useState(false);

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

    (async () => {
      try {
        const page = await pdf.getPage(pageNumber);
        if (cancelled || !canvasRef.current) return;
        const canvas = canvasRef.current;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const base = page.getViewport({ scale: 1 });
        const cssWidth = canvas.clientWidth || 600;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const scale = Math.min(3, (cssWidth * dpr) / base.width);
        const viewport = page.getViewport({ scale });

        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);

        const task = page.render({ canvas, canvasContext: ctx, viewport });
        renderTask = task;
        await task.promise;
        if (!cancelled) setRendered(true);
      } catch {
        // Ignore cancelled render tasks during rapid unmount
      }
    })();

    return () => {
      cancelled = true;
      renderTask?.cancel?.();
    };
  }, [pdf, visible, pageNumber]);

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
        {!rendered && (
          <div className="absolute inset-0 flex items-center justify-center text-sm text-slate-400">
            جاري تحميل سلايد {pageNumber}…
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
