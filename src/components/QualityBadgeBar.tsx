import { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type { ExtractionQuality } from '../types/lecture';

interface QualityBadgeBarProps {
  quality: ExtractionQuality;
  hasAudio: boolean;
  hasSlides: boolean;
  canFixAlignment: boolean;
  realigning: boolean;
  generatingSummaries: boolean;
  onRealign?: () => void;
  onSummarize?: () => void;
}

const GRADE_META: Record<
  ExtractionQuality['grade'],
  { label: string; ring: string; badge: string; iconColor: string }
> = {
  excellent: {
    label: 'ممتازة',
    ring: 'border-emerald-200/80 bg-emerald-50/50 dark:border-emerald-800/50 dark:bg-emerald-950/20',
    badge: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/60 dark:text-emerald-200',
    iconColor: 'text-emerald-600 dark:text-emerald-400',
  },
  good: {
    label: 'جيدة',
    ring: 'border-indigo-200/80 bg-indigo-50/40 dark:border-indigo-800/50 dark:bg-indigo-950/20',
    badge: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/60 dark:text-indigo-200',
    iconColor: 'text-indigo-600 dark:text-indigo-400',
  },
  fair: {
    label: 'مقبولة',
    ring: 'border-amber-200/80 bg-amber-50/50 dark:border-amber-800/50 dark:bg-amber-950/20',
    badge: 'bg-amber-100 text-amber-800 dark:bg-amber-900/60 dark:text-amber-200',
    iconColor: 'text-amber-600 dark:text-amber-400',
  },
  review: {
    label: 'تحتاج مراجعة',
    ring: 'border-rose-200/80 bg-rose-50/50 dark:border-rose-800/50 dark:bg-rose-950/20',
    badge: 'bg-rose-100 text-rose-800 dark:bg-rose-900/60 dark:text-rose-200',
    iconColor: 'text-rose-600 dark:text-rose-400',
  },
};

export function QualityBadgeBar({
  quality,
  hasAudio,
  hasSlides,
  canFixAlignment,
  realigning,
  generatingSummaries,
  onRealign,
  onSummarize,
}: QualityBadgeBarProps) {
  const [open, setOpen] = useState(quality.grade === 'fair' || quality.grade === 'review');
  const meta = GRADE_META[quality.grade];
  const needsSummary = quality.summaryCoveragePct < 80 && Boolean(onSummarize);
  const needsRealign = quality.jumpAnomalies > 0 && canFixAlignment && Boolean(onRealign);

  return (
    <section
      className={`mb-5 rounded-2xl border px-4 py-3 transition ${meta.ring} print:hidden`}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full cursor-pointer items-center justify-between gap-3 text-right"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {quality.grade === 'excellent' || quality.grade === 'good' ? (
            <ShieldCheck className={`h-4 w-4 shrink-0 ${meta.iconColor}`} />
          ) : (
            <AlertTriangle className={`h-4 w-4 shrink-0 ${meta.iconColor}`} />
          )}
          <span className="text-xs font-bold text-slate-900 sm:text-sm dark:text-slate-100">
            تقرير جودة الاستخراج
          </span>
          <span className={`font-num rounded-full px-2.5 py-0.5 text-[11px] font-bold ${meta.badge}`}>
            {quality.score}/100 · {meta.label}
          </span>
          {quality.retriedChunks > 0 && (
            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
              (أُعيد تصحيح {quality.retriedChunks} جزء تلقائياً)
            </span>
          )}
        </div>
        {open ? (
          <ChevronUp className="h-4 w-4 shrink-0 text-slate-500" />
        ) : (
          <ChevronDown className="h-4 w-4 shrink-0 text-slate-500" />
        )}
      </button>

      {open && (
        <div className="mt-3 space-y-3 border-t border-slate-200/70 pt-3 dark:border-slate-700/60">
          <div className="grid grid-cols-2 gap-2.5 text-xs sm:grid-cols-4">
            {hasAudio && (
              <div className="rounded-xl bg-white/80 px-3 py-2 dark:bg-slate-900/60">
                <p className="text-[11px] text-slate-500 dark:text-slate-400">كثافة التفريغ</p>
                <p className="font-num mt-0.5 font-bold text-slate-900 dark:text-slate-100">
                  {quality.wordsPerMin} كلمة/د
                </p>
              </div>
            )}
            <div className="rounded-xl bg-white/80 px-3 py-2 dark:bg-slate-900/60">
              <p className="text-[11px] text-slate-500 dark:text-slate-400">تغطية الملخص</p>
              <p className="font-num mt-0.5 font-bold text-slate-900 dark:text-slate-100">
                {quality.summaryCoveragePct}%
              </p>
            </div>
            {hasSlides && hasAudio && (
              <div className="rounded-xl bg-white/80 px-3 py-2 dark:bg-slate-900/60">
                <p className="text-[11px] text-slate-500 dark:text-slate-400">ثبات ربط السلايدات</p>
                <p className="font-num mt-0.5 font-bold text-slate-900 dark:text-slate-100">
                  {quality.jumpAnomalies === 0 ? 'ممتاز' : `${quality.jumpAnomalies} قفزات`}
                </p>
              </div>
            )}
            {hasAudio && (
              <div className="rounded-xl bg-white/80 px-3 py-2 dark:bg-slate-900/60">
                <p className="text-[11px] text-slate-500 dark:text-slate-400">مصطلحات إنجليزية</p>
                <p className="font-num mt-0.5 font-bold text-slate-900 dark:text-slate-100">
                  {quality.englishTermsPreserved} مصطلح
                </p>
              </div>
            )}
          </div>

          {quality.notes.length > 0 && (
            <ul className="space-y-1.5 text-xs leading-relaxed text-slate-700 dark:text-slate-300">
              {quality.notes.map((note, idx) => (
                <li key={idx} className="flex items-start gap-2">
                  <CheckCircle2 className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${meta.iconColor}`} />
                  <span>{note}</span>
                </li>
              ))}
            </ul>
          )}

          {(needsRealign || needsSummary) && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {needsRealign && (
                <button
                  type="button"
                  disabled={realigning}
                  onClick={onRealign}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${realigning ? 'animate-spin' : ''}`} />
                  {realigning ? 'جاري إعادة الربط…' : 'إعادة ربط السلايدات لتحسين الدقة'}
                </button>
              )}
              {needsSummary && (
                <button
                  type="button"
                  disabled={generatingSummaries}
                  onClick={onSummarize}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-slate-100 dark:text-slate-900"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  {generatingSummaries ? 'جاري التلخيص…' : 'توليد/تكميل الملخص'}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
