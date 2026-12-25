import { useEffect, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { formatTime } from '../lib/pdf';
import type {
  AnalyzedSegment,
  LectureDetail,
  PptSlideAsset,
  SlideSummary,
} from '../types/lecture';

interface StudyBookletPrintProps {
  lecture: LectureDetail;
  pdfDoc: PDFDocumentProxy | null;
  slideNotes: Record<string, string>;
  importantItems: { seg: AnalyzedSegment; index: number }[];
  unitLabel: string;
  unitPlural: string;
  active: boolean;
}

function buildMediaUrl(
  lectureId: string,
  filename: string,
  mediaToken?: string,
  mediaTokenExp?: number
): string {
  const base = `/files/${encodeURIComponent(lectureId)}/media/${encodeURIComponent(filename)}`;
  if (mediaToken && mediaTokenExp) {
    return `${base}?t=${encodeURIComponent(mediaToken)}&exp=${encodeURIComponent(String(mediaTokenExp))}`;
  }
  return base;
}

function PrintPdfSlideImage({
  pdf,
  pageNumber,
}: {
  pdf: PDFDocumentProxy;
  pageNumber: number;
}) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const page = await pdf.getPage(pageNumber);
        const baseViewport = page.getViewport({ scale: 1 });
        const targetWidth = 760;
        const scale = targetWidth / baseViewport.width;
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        await page.render({ canvasContext: ctx, viewport, canvas }).promise;
        if (!cancelled) {
          setDataUrl(canvas.toDataURL('image/jpeg', 0.84));
        }
      } catch {
        // Ignore render failure for individual page
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pdf, pageNumber]);

  if (!dataUrl) return null;
  return (
    <img
      src={dataUrl}
      alt={`سلايد ${pageNumber}`}
      className="block max-h-[260px] w-full rounded-lg border border-slate-300 bg-white object-contain"
    />
  );
}

export function StudyBookletPrint({
  lecture,
  pdfDoc,
  slideNotes,
  importantItems,
  unitLabel,
  unitPlural,
  active,
}: StudyBookletPrintProps) {
  const result = lecture.result;
  if (!result) return null;

  const slideCount = Math.max(1, result.slideCount || 1);
  const summariesBySlide = new Map<number, SlideSummary>();
  for (const s of result.slideSummaries || []) {
    summariesBySlide.set(s.slide, s);
  }
  const assetsBySlide = new Map<number, PptSlideAsset>();
  for (const a of result.slideAssets || []) {
    assetsBySlide.set(a.slide, a);
  }
  const hasSlides = result.hasSlides !== false && lecture.hasSlides !== false;
  const isPptSlides =
    result.slidesSourceType === 'pptx' ||
    result.slidesSourceType === 'ppt' ||
    result.slidesSourceType === 'video' ||
    lecture.slidesSourceType === 'pptx' ||
    lecture.slidesSourceType === 'ppt' ||
    lecture.slidesSourceType === 'video';

  const slides = Array.from({ length: slideCount }, (_, i) => i + 1);
  const printedDate = new Date().toLocaleDateString('ar-EG', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  return (
    <article
      dir="rtl"
      className="study-booklet-print hidden bg-white text-slate-900 print:block"
    >
      {/* Booklet Header / Cover Block */}
      <header className="mb-6 border-b-2 border-slate-900 pb-4">
        <p className="mb-1 text-xs font-bold tracking-wide text-slate-500">
          ملزمة مراجعة · {lecture.course || 'عام'} · {printedDate}
        </p>
        <h1 className="text-2xl font-extrabold leading-tight text-slate-950">
          {lecture.title}
        </h1>
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs font-semibold text-slate-600">
          <span>
            {slideCount} {unitPlural}
          </span>
          {result.duration > 0 && (
            <span dir="ltr" className="font-num">
              المدة: {formatTime(result.duration)}
            </span>
          )}
          {importantItems.length > 0 && (
            <span>{importantItems.length} نقطة مهمة للامتحان</span>
          )}
          {Object.keys(slideNotes).length > 0 && (
            <span>{Object.keys(slideNotes).length} ملاحظة شخصية</span>
          )}
        </div>
      </header>

      {/* Executive Overview */}
      {result.overview && (
        <section className="mb-6 rounded-xl border border-slate-300 bg-slate-50 p-4 break-inside-avoid">
          <h2 className="mb-1.5 text-sm font-bold text-slate-900">نظرة عامة على المحاضرة</h2>
          <p dir="auto" className="text-[11pt] leading-relaxed text-slate-800">
            {result.overview}
          </p>
        </section>
      )}

      {/* High-Yield Exam Points */}
      {importantItems.length > 0 && (
        <section className="mb-6 rounded-xl border border-slate-300 p-4 break-inside-avoid">
          <h2 className="mb-2 text-sm font-bold text-slate-900">
            أهم النقاط المتوقعة للامتحان ({importantItems.length})
          </h2>
          <ol className="list-decimal space-y-1.5 pr-5 text-[10pt] leading-relaxed text-slate-800">
            {importantItems.map(({ seg, index }) => (
              <li key={index} dir="auto">
                <span className="font-semibold">{seg.text}</span>
                <span className="mr-1.5 text-[9pt] text-slate-500">
                  ({unitLabel} {seg.slide}
                  {seg.why ? ` · ${seg.why}` : ''})
                </span>
              </li>
            ))}
          </ol>
        </section>
      )}

      {/* Slide-by-Slide Study Booklet */}
      <div className="space-y-5">
        {slides.map((slideNum) => {
          const sum = summariesBySlide.get(slideNum);
          const asset = assetsBySlide.get(slideNum);
          const note = (slideNotes[String(slideNum)] || '').trim();
          const renderedUrl =
            isPptSlides && asset?.renderedImage
              ? buildMediaUrl(
                  lecture.id,
                  asset.renderedImage,
                  lecture.mediaToken,
                  lecture.mediaTokenExp
                )
              : null;
          const hasAnyContent = Boolean(sum || renderedUrl || note || (active && pdfDoc && !isPptSlides));
          if (!hasAnyContent) return null;

          return (
            <section
              key={slideNum}
              className="rounded-xl border border-slate-300 p-4 break-inside-avoid"
            >
              <h3
                dir="auto"
                className="mb-3 border-b border-slate-200 pb-2 text-sm font-extrabold text-slate-950"
              >
                <span className="font-num ml-1.5 text-slate-500">
                  {String(slideNum).padStart(2, '0')}.
                </span>
                {sum?.title || asset?.title || `${unitLabel} ${slideNum}`}
              </h3>

              <div
                className={
                  hasSlides && (renderedUrl || (active && pdfDoc && !isPptSlides))
                    ? 'grid grid-cols-12 items-start gap-4'
                    : ''
                }
              >
                {hasSlides && renderedUrl && (
                  <div className="col-span-5">
                    <img
                      src={renderedUrl}
                      alt={sum?.title || asset?.title || `سلايد ${slideNum}`}
                      className="block max-h-[260px] w-full rounded-lg border border-slate-300 bg-white object-contain"
                    />
                  </div>
                )}

                {hasSlides && !isPptSlides && active && pdfDoc && (
                  <div className="col-span-5">
                    <PrintPdfSlideImage pdf={pdfDoc} pageNumber={slideNum} />
                  </div>
                )}

                <div
                  className={
                    hasSlides && (renderedUrl || (active && pdfDoc && !isPptSlides))
                      ? 'col-span-7 space-y-2.5'
                      : 'space-y-2.5'
                  }
                >
                  {sum?.takeaway && (
                    <p
                      dir="auto"
                      className="rounded-lg border border-slate-300 bg-slate-100 px-3 py-2 text-[10pt] font-bold leading-relaxed text-slate-900"
                    >
                      {sum.takeaway}
                    </p>
                  )}

                  {sum?.bullets && sum.bullets.length > 0 && (
                    <ul className="list-disc space-y-1.5 pr-4 text-[9.5pt] leading-relaxed text-slate-800">
                      {sum.bullets.map((b, bi) => (
                        <li key={bi} dir="auto">
                          {b}
                        </li>
                      ))}
                    </ul>
                  )}

                  {sum?.examTip && (
                    <p
                      dir="auto"
                      className="rounded-lg border border-slate-400 bg-slate-50 px-3 py-1.5 text-[9pt] font-bold text-slate-900"
                    >
                      تنبيه للامتحان: {sum.examTip}
                    </p>
                  )}

                  {sum?.keyTerms && sum.keyTerms.length > 0 && (
                    <p dir="auto" className="text-[8.5pt] text-slate-600">
                      <strong>مصطلحات مفتاحية:</strong> {sum.keyTerms.join(' · ')}
                    </p>
                  )}
                </div>
              </div>

              {note && (
                <div className="mt-3 rounded-lg border border-dashed border-slate-400 bg-slate-50 px-3 py-2">
                  <p className="mb-0.5 text-[8.5pt] font-bold text-slate-700">ملاحظاتي الشخصية:</p>
                  <p
                    dir="auto"
                    className="whitespace-pre-line text-[9.5pt] leading-relaxed text-slate-900"
                  >
                    {note}
                  </p>
                </div>
              )}
            </section>
          );
        })}
      </div>
    </article>
  );
}
