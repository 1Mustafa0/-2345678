import { memo, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { formatTime } from '../lib/pdf';
import type { AnalyzedSegment } from '../types/lecture';

interface AudioTimelineBarProps {
  segments: AnalyzedSegment[];
  duration: number;
  unitLabel: string;
  updaterRef?: MutableRefObject<((time: number) => void) | null>;
  onSeek: (time: number, slide?: number, segIndex?: number) => void;
}

interface HoverInfo {
  pct: number;
  time: number;
  label: string;
}

export const AudioTimelineBar = memo(function AudioTimelineBar({
  segments,
  duration,
  unitLabel,
  updaterRef,
  onSeek,
}: AudioTimelineBarProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const progressBarRef = useRef<HTMLDivElement | null>(null);
  const dotRef = useRef<HTMLDivElement | null>(null);
  const timeTextRef = useRef<HTMLSpanElement | null>(null);
  const lastTimeSecRef = useRef<number>(-1);
  const [hover, setHover] = useState<HoverInfo | null>(null);

  const safeDuration = useMemo(() => {
    if (Number.isFinite(duration) && duration > 0) return duration;
    const last = segments[segments.length - 1];
    return last && last.end > 0 ? last.end : 1;
  }, [duration, segments]);

  const safeDurationText = useMemo(() => formatTime(safeDuration), [safeDuration]);

  useEffect(() => {
    const updateDom = (time: number) => {
      const clamped = Number.isFinite(time) ? Math.max(0, time) : 0;
      const pct = Math.min(100, Math.max(0, (clamped / safeDuration) * 100));
      if (progressBarRef.current) {
        progressBarRef.current.style.width = `${pct}%`;
      }
      if (dotRef.current) {
        dotRef.current.style.left = `${pct}%`;
      }
      const sec = Math.floor(clamped);
      if (sec !== lastTimeSecRef.current) {
        lastTimeSecRef.current = sec;
        if (timeTextRef.current) {
          timeTextRef.current.textContent = `${formatTime(sec)} / ${safeDurationText}`;
        }
        if (trackRef.current) {
          trackRef.current.setAttribute('aria-valuenow', String(sec));
        }
      }
    };

    if (updaterRef) {
      updaterRef.current = updateDom;
      return () => {
        if (updaterRef.current === updateDom) {
          updaterRef.current = null;
        }
      };
    }
    return undefined;
  }, [updaterRef, safeDuration, safeDurationText]);

  const { slideMarkers, importantMarkers, pauseBands } = useMemo(() => {
    const slides: { time: number; slide: number; segIndex: number }[] = [];
    const importants: { time: number; slide: number; segIndex: number; why?: string; pinned?: boolean }[] = [];
    const pauses: { start: number; end: number; dur: number }[] = [];

    let prevSlide = -1;
    segments.forEach((seg, idx) => {
      if (seg.slide !== prevSlide && seg.start >= 0) {
        if (prevSlide !== -1) {
          slides.push({ time: seg.start, slide: seg.slide, segIndex: idx });
        }
        prevSlide = seg.slide;
      }
      if (seg.important) {
        importants.push({
          time: seg.start,
          slide: seg.slide,
          segIndex: idx,
          why: seg.why,
          pinned: seg.userPinned,
        });
      }
      if (seg.pauseBefore && seg.pauseBefore >= 4) {
        const start = Math.max(0, seg.start - seg.pauseBefore);
        if (seg.start > start) {
          pauses.push({ start, end: seg.start, dur: seg.pauseBefore });
        }
      }
    });

    return { slideMarkers: slides, importantMarkers: importants, pauseBands: pauses };
  }, [segments]);

  function slideAtTime(t: number): number | undefined {
    if (!segments.length) return undefined;
    let lo = 0;
    let hi = segments.length - 1;
    let found = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (segments[mid].start <= t) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return segments[found]?.slide;
  }

  function pointerToTime(clientX: number): { pct: number; time: number } | null {
    const el = trackRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return { pct: ratio * 100, time: ratio * safeDuration };
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const res = pointerToTime(e.clientX);
    if (!res) return;
    const slide = slideAtTime(res.time);
    setHover({
      pct: res.pct,
      time: res.time,
      label: slide ? `${unitLabel} ${slide} · ${formatTime(res.time)}` : formatTime(res.time),
    });
  }

  function handleTrackClick(e: React.MouseEvent<HTMLDivElement>) {
    const res = pointerToTime(e.clientX);
    if (!res) return;
    onSeek(res.time, slideAtTime(res.time));
  }

  if (!segments.length) return null;

  return (
    <div className="mb-1.5 select-none">
      <div
        ref={trackRef}
        dir="ltr"
        role="slider"
        tabIndex={0}
        aria-label="شريط وقت المحاضرة مع علامات السلايدات والنقاط المهمة"
        aria-valuemin={0}
        aria-valuemax={Math.round(safeDuration)}
        aria-valuenow={0}
        onPointerMove={handlePointerMove}
        onPointerLeave={() => setHover(null)}
        onClick={handleTrackClick}
        className="group relative h-5 w-full cursor-pointer touch-none pt-2"
      >
        {/* Hover tooltip */}
        {hover && (
          <div
            style={{ left: `${Math.min(92, Math.max(8, hover.pct))}%` }}
            className="pointer-events-none absolute -top-6 z-20 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-0.5 text-[10px] font-semibold text-white shadow-sm dark:bg-slate-100 dark:text-slate-900"
          >
            {hover.label}
          </div>
        )}

        {/* Base track */}
        <div className="relative h-2 w-full overflow-hidden rounded-full bg-slate-200/90 dark:bg-slate-700/80">
          {/* Silence / pause bands */}
          {pauseBands.map((p, i) => {
            const left = (p.start / safeDuration) * 100;
            const width = Math.max(0.35, ((p.end - p.start) / safeDuration) * 100);
            return (
              <div
                key={`p-${i}`}
                style={{ left: `${left}%`, width: `${width}%` }}
                title={`سكتة ${Math.round(p.dur)}ث`}
                className="absolute inset-y-0 bg-slate-400/55 dark:bg-slate-500/50"
              />
            );
          })}

          {/* Playback progress (updated directly via ref at 60fps without React re-renders) */}
          <div
            ref={progressBarRef}
            style={{ width: '0%' }}
            className="absolute inset-y-0 left-0 bg-indigo-600/85 will-change-[width] dark:bg-indigo-500"
          />

          {/* Slide transition ticks */}
          {slideMarkers.map((m, i) => {
            const left = (m.time / safeDuration) * 100;
            return (
              <button
                key={`s-${i}`}
                type="button"
                aria-label={`انتقل إلى ${unitLabel} ${m.slide} عند ${formatTime(m.time)}`}
                title={`${unitLabel} ${m.slide} · ${formatTime(m.time)}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onSeek(m.time, m.slide, m.segIndex);
                }}
                style={{ left: `${left}%` }}
                className="absolute inset-y-0 w-[2px] -translate-x-1/2 cursor-pointer bg-white/90 transition hover:w-[3px] hover:bg-indigo-300 dark:bg-slate-950/85"
              />
            );
          })}
        </div>

        {/* Important point markers (above/on track) */}
        {importantMarkers.map((m, i) => {
          const left = (m.time / safeDuration) * 100;
          return (
            <button
              key={`imp-${i}`}
              type="button"
              aria-label={`نقطة مهمة في ${unitLabel} ${m.slide} عند ${formatTime(m.time)}`}
              title={`مهم · ${unitLabel} ${m.slide} · ${formatTime(m.time)}${m.why ? ` — ${m.why}` : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                onSeek(m.time, m.slide, m.segIndex);
              }}
              style={{ left: `${left}%` }}
              className={`absolute top-1.5 h-2.5 w-2.5 -translate-x-1/2 cursor-pointer rounded-full border border-white shadow-xs transition hover:scale-125 dark:border-slate-900 ${
                m.pinned ? 'bg-amber-500 ring-1 ring-amber-300' : 'bg-amber-400'
              }`}
            />
          );
        })}

        {/* Current position dot (updated directly via ref at 60fps) */}
        <div
          ref={dotRef}
          style={{ left: '0%' }}
          className="pointer-events-none absolute top-[11px] h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-indigo-600 shadow-sm will-change-[left] dark:border-slate-900 dark:bg-indigo-400"
        />
      </div>

      {/* Quiet legend on desktop */}
      <div className="hidden items-center justify-between text-[10px] text-slate-500 sm:flex dark:text-slate-400">
        <div className="flex items-center gap-3">
          {slideMarkers.length > 0 && (
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-2.5 w-[2px] rounded bg-slate-500 dark:bg-slate-400" />
              تغيير {unitLabel} ({slideMarkers.length + 1})
            </span>
          )}
          {importantMarkers.length > 0 && (
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-2 w-2 rounded-full bg-amber-400" />
              نقاط مهمة ({importantMarkers.length})
            </span>
          )}
          {pauseBands.length > 0 && (
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-2 w-3 rounded-xs bg-slate-400/60" />
              سكتات طويلة
            </span>
          )}
        </div>
        <span ref={timeTextRef} dir="ltr" className="font-num">
          0:00 / {safeDurationText}
        </span>
      </div>
    </div>
  );
});
