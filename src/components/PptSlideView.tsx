import { useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Film,
  Image as ImageIcon,
  Maximize2,
  MessageSquareText,
  Volume2,
  X,
} from 'lucide-react';
import type { PptSlideAsset } from '../types/lecture';

interface PptSlideViewProps {
  asset: PptSlideAsset;
  lectureId: string;
  totalSlides?: number;
  mediaToken?: string;
  mediaTokenExp?: number;
  disableSticky?: boolean;
  eager?: boolean;
  onRefreshToken?: () => void;
}

function buildMediaUrl(
  lectureId: string,
  filename: string,
  mediaToken?: string,
  mediaTokenExp?: number,
  retryNonce?: number
): string {
  const base = `/files/${encodeURIComponent(lectureId)}/media/${encodeURIComponent(filename)}`;
  const params = new URLSearchParams();
  if (mediaToken && mediaTokenExp) {
    params.set('t', mediaToken);
    params.set('exp', String(mediaTokenExp));
  }
  if (retryNonce && retryNonce > 0) {
    params.set('r', String(retryNonce));
  }
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

function safeHref(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.toString();
    return null;
  } catch {
    return null;
  }
}

export function PptSlideView({
  asset,
  lectureId,
  totalSlides,
  mediaToken,
  mediaTokenExp,
  disableSticky,
  eager = false,
  onRefreshToken,
}: PptSlideViewProps) {
  const [notesOpen, setNotesOpen] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [imgLoaded, setImgLoaded] = useState(false);

  useEffect(() => {
    setImgFailed(false);
    setRetryCount(0);
    setImgLoaded(false);
  }, [asset.renderedImage, asset.slide, mediaToken]);

  const videos = asset.media.filter((m) => m.kind === 'video');
  const audios = asset.media.filter((m) => m.kind === 'audio');
  const images = asset.media.filter((m) => m.kind === 'image');
  const safeLinks = asset.externalLinks
    .map((l) => ({ ...l, href: safeHref(l.url) }))
    .filter((l): l is { url: string; label: string; href: string } => Boolean(l.href));

  const renderedUrl =
    asset.renderedImage && !imgFailed
      ? buildMediaUrl(lectureId, asset.renderedImage, mediaToken, mediaTokenExp, retryCount)
      : null;

  const handleImageError = () => {
    if (retryCount === 0) {
      setRetryCount(1);
      return;
    }
    if (retryCount === 1 && onRefreshToken) {
      setRetryCount(2);
      onRefreshToken();
      return;
    }
    setImgFailed(true);
  };

  return (
    <div className={disableSticky ? 'space-y-3' : 'space-y-3 lg:sticky lg:top-20'}>
      {/* Real rendered PowerPoint slide image (matching PDF SlideCanvas experience) */}
      {renderedUrl ? (
        <>
          <div className="group relative overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs dark:border-slate-700/80 dark:bg-slate-900">
            <button
              type="button"
              onClick={() => setZoomed(true)}
              aria-label={`تكبير سلايد ${asset.slide}`}
              className={`block w-full cursor-zoom-in bg-white text-right focus:outline-none ${
                imgLoaded ? '' : 'min-h-[180px]'
              }`}
            >
              <img
                loading={eager || asset.slide <= 3 ? 'eager' : 'lazy'}
                decoding="async"
                referrerPolicy="no-referrer"
                src={renderedUrl}
                alt={asset.title || `سلايد ${asset.slide}`}
                onLoad={() => setImgLoaded(true)}
                onError={handleImageError}
                className={`block h-auto w-full bg-white object-contain transition-opacity duration-200 ${
                  imgLoaded ? 'opacity-100' : 'opacity-0'
                }`}
              />
            </button>
            {!imgLoaded && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-slate-50 text-xs font-medium text-slate-400 dark:bg-slate-800 dark:text-slate-400">
                جاري تحميل سلايد {asset.slide}…
              </div>
            )}
            <button
              type="button"
              onClick={() => setZoomed(true)}
              aria-label="عرض السلايد بحجم كامل"
              className="absolute top-2.5 left-2.5 inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg bg-slate-900/65 text-white opacity-0 backdrop-blur transition group-hover:opacity-100 hover:bg-slate-900/85 focus:opacity-100"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex items-center justify-between px-1 text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>
              سلايد {asset.slide}
              {totalSlides ? ` من ${totalSlides}` : ''}
            </span>
            <button
              type="button"
              onClick={() => setZoomed(true)}
              className="cursor-pointer text-[11px] font-semibold text-indigo-600 hover:underline dark:text-indigo-400"
            >
              تكبير السلايد
            </button>
          </div>

          {zoomed && (
            <div
              role="dialog"
              aria-modal="true"
              aria-label={`سلايد ${asset.slide}`}
              onClick={() => setZoomed(false)}
              className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/90 p-3 backdrop-blur-sm sm:p-6"
            >
              <button
                type="button"
                onClick={() => setZoomed(false)}
                aria-label="إغلاق التكبير"
                className="absolute top-4 left-4 inline-flex h-10 w-10 cursor-pointer items-center justify-center rounded-full bg-white/15 text-white transition hover:bg-white/25"
              >
                <X className="h-5 w-5" />
              </button>
              <img
                src={renderedUrl}
                alt={asset.title || `سلايد ${asset.slide}`}
                referrerPolicy="no-referrer"
                onClick={(e) => e.stopPropagation()}
                className="max-h-[92vh] max-w-[96vw] rounded-lg bg-white border border-slate-700 object-contain"
              />
            </div>
          )}
        </>
      ) : (
        /* Graceful fallback when a deck could not be pre-rendered into slide images */
        <div className="space-y-3 rounded-xl border border-slate-200/90 bg-slate-50/70 p-3.5 dark:border-slate-700/70 dark:bg-slate-800/40">
          {asset.renderedImage && imgFailed && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
              <span>تعذّر تحميل صورة سلايد {asset.slide}.</span>
              <button
                type="button"
                onClick={() => {
                  setImgFailed(false);
                  setImgLoaded(false);
                  setRetryCount((c) => c + 1);
                  onRefreshToken?.();
                }}
                className="cursor-pointer rounded-md bg-amber-600 px-2.5 py-1 text-[11px] font-bold text-slate-950 hover:bg-amber-500"
              >
                إعادة المحاولة
              </button>
            </div>
          )}
          {images.length > 0 && (
            <div className={`grid gap-2 ${images.length === 1 ? 'grid-cols-1' : 'grid-cols-2'}`}>
              {images.map((img) => (
                <div
                  key={img.filename}
                  className="overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900"
                >
                  <img
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    src={buildMediaUrl(lectureId, img.filename, mediaToken, mediaTokenExp)}
                    alt={asset.title || `صورة من سلايد ${asset.slide}`}
                    className="max-h-64 w-full object-contain"
                  />
                </div>
              ))}
            </div>
          )}
          {asset.text && (
            <div
              dir="auto"
              className="space-y-1.5 rounded-lg bg-white px-3 py-2.5 text-xs leading-relaxed whitespace-pre-line text-slate-700 dark:bg-slate-900/70 dark:text-slate-200"
            >
              {asset.text}
            </div>
          )}
          {!asset.text && !images.length && !videos.length && !audios.length && !safeLinks.length && !imgFailed && (
            <div className="flex items-center gap-2 text-xs text-slate-400">
              <ImageIcon className="h-4 w-4" />
              <span>سلايد بدون محتوى قابل للعرض</span>
            </div>
          )}
        </div>
      )}

      {/* Embedded Videos inside this PowerPoint slide */}
      {videos.length > 0 && (
        <div className="space-y-2.5">
          {videos.map((v) => (
            <div
              key={v.filename}
              className="overflow-hidden rounded-xl border border-slate-200 bg-black dark:border-slate-700"
            >
              <div className="flex items-center gap-1.5 bg-slate-900/95 px-3 py-1.5 text-[11px] font-semibold text-slate-200">
                <Film className="h-3.5 w-3.5 text-indigo-400" />
                <span className="truncate">{v.originalName || 'فيديو مدمج في السلايد'}</span>
              </div>
              <video
                controls
                playsInline
                preload="metadata"
                className="max-h-[340px] w-full bg-black"
                src={buildMediaUrl(lectureId, v.filename, mediaToken, mediaTokenExp)}
              />
            </div>
          ))}
        </div>
      )}

      {/* Embedded Audio clips inside this PowerPoint slide */}
      {audios.length > 0 && (
        <div className="space-y-2">
          {audios.map((a) => (
            <div
              key={a.filename}
              className="rounded-xl border border-slate-200 bg-white p-2.5 dark:border-slate-700 dark:bg-slate-900/70"
            >
              <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                <Volume2 className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                <span className="truncate">{a.originalName || 'ملف صوت مدمج في السلايد'}</span>
              </div>
              <audio
                controls
                preload="metadata"
                className="h-9 w-full"
                src={buildMediaUrl(lectureId, a.filename, mediaToken, mediaTokenExp)}
              />
            </div>
          ))}
        </div>
      )}

      {/* Safe External Video Links (e.g. YouTube / Vimeo embedded in slide) */}
      {safeLinks.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {safeLinks.map((link) => (
            <a
              key={link.href}
              href={link.href}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-bold text-indigo-700 transition hover:bg-indigo-100 dark:border-indigo-800/70 dark:bg-indigo-950/50 dark:text-indigo-300"
            >
              <ExternalLink className="h-3.5 w-3.5 shrink-0" />
              <span>{link.label}</span>
            </a>
          ))}
        </div>
      )}

      {/* Collapsible Speaker Notes */}
      {asset.notes && (
        <div className="border-t border-slate-200/70 pt-2 dark:border-slate-700/70">
          <button
            type="button"
            onClick={() => setNotesOpen((v) => !v)}
            className="inline-flex min-h-[32px] cursor-pointer items-center gap-1.5 text-xs font-bold text-slate-600 hover:text-indigo-600 dark:text-slate-300 dark:hover:text-indigo-400"
          >
            <MessageSquareText className="h-3.5 w-3.5" />
            ملاحظات المحاضر في السلايد
            {notesOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </button>
          {notesOpen && (
            <p
              dir="auto"
              className="mt-1.5 rounded-lg bg-amber-50/70 px-3 py-2 text-xs leading-relaxed whitespace-pre-line text-amber-950 dark:bg-amber-950/30 dark:text-amber-100"
            >
              {asset.notes}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
