import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Loader2, NotebookPen } from 'lucide-react';

interface SlideNoteBoxProps {
  slideNumber: number;
  unitLabel: string;
  value: string;
  onSave: (slide: number, text: string) => Promise<void>;
}

const SAVE_DEBOUNCE_MS = 1000;

export function SlideNoteBox({ slideNumber, unitLabel, value, onSave }: SlideNoteBoxProps) {
  const [draft, setDraft] = useState(value);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const lastSavedRef = useRef(value);
  const timerRef = useRef<number | null>(null);
  const activeSlideRef = useRef(slideNumber);
  const draftRef = useRef(value);
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;

  // Flush pending note when switching slides in pinned stage mode
  useEffect(() => {
    if (activeSlideRef.current !== slideNumber) {
      const prevSlide = activeSlideRef.current;
      const prevDraft = draftRef.current;
      if (timerRef.current) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (prevDraft !== lastSavedRef.current) {
        onSaveRef.current(prevSlide, prevDraft).catch(() => {});
      }
      activeSlideRef.current = slideNumber;
      setDraft(value);
      draftRef.current = value;
      lastSavedRef.current = value;
      setStatus('idle');
    } else if (value !== lastSavedRef.current && draftRef.current === lastSavedRef.current) {
      // External load (e.g., cloud notes finished loading)
      setDraft(value);
      draftRef.current = value;
      lastSavedRef.current = value;
    }
  }, [slideNumber, value]);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const commitSave = async (slide: number, text: string) => {
    if (text === lastSavedRef.current) return;
    setStatus('saving');
    try {
      await onSaveRef.current(slide, text);
      if (activeSlideRef.current === slide) {
        lastSavedRef.current = text;
        setStatus('saved');
      }
    } catch {
      if (activeSlideRef.current === slide) {
        setStatus('error');
      }
    }
  };

  const handleChange = (next: string) => {
    const capped = next.slice(0, 4000);
    setDraft(capped);
    draftRef.current = capped;
    if (status === 'saved' || status === 'error') setStatus('idle');
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      commitSave(activeSlideRef.current, capped);
    }, SAVE_DEBOUNCE_MS);
  };

  const handleBlur = () => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (draftRef.current !== lastSavedRef.current) {
      commitSave(activeSlideRef.current, draftRef.current);
    }
  };

  const hasContent = draft.trim().length > 0;

  return (
    <div className="rounded-xl border border-slate-200/90 bg-slate-50/70 dark:border-slate-700/70 dark:bg-slate-800/40 print:hidden">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={`note-slide-panel-${slideNumber}`}
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-start transition hover:bg-slate-100/70 rounded-xl dark:hover:bg-slate-800/70"
      >
        <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-bold text-slate-700 dark:text-slate-200">
          <NotebookPen className="h-3.5 w-3.5 shrink-0 text-indigo-600 dark:text-indigo-400" />
          <span className="truncate">
            ملاحظاتك الشخصية على {unitLabel} <span className="font-num">{slideNumber}</span>
          </span>
          {!open && hasContent && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-indigo-50 px-1.5 py-0.5 text-[10px] font-bold text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300">
              <span className="h-1.5 w-1.5 rounded-full bg-indigo-500 dark:bg-indigo-400" />
              فيها ملاحظة
            </span>
          )}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium text-slate-500 dark:text-slate-400">
          {status === 'saving' && (
            <>
              <Loader2 className="h-3 w-3 animate-spin" />
              <span className="hidden sm:inline">جاري الحفظ…</span>
            </>
          )}
          {status === 'saved' && (
            <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
              <Check className="h-3 w-3" />
              <span className="hidden sm:inline">تم الحفظ</span>
            </span>
          )}
          {status === 'error' && (
            <span className="text-rose-600 dark:text-rose-400">تعذر الحفظ</span>
          )}
          {status === 'idle' && open && draft.length > 0 && (
            <span className="font-num">{draft.length}/4000</span>
          )}
          {open ? (
            <ChevronUp className="h-3.5 w-3.5 text-slate-400" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
          )}
        </span>
      </button>

      {open && (
        <div id={`note-slide-panel-${slideNumber}`} className="border-t border-slate-200/70 px-3 pt-2 pb-3 dark:border-slate-700/60">
          <label htmlFor={`note-slide-${slideNumber}`} className="sr-only">
            ملاحظاتك الشخصية على {unitLabel} {slideNumber}
          </label>
          <textarea
            id={`note-slide-${slideNumber}`}
            dir="auto"
            rows={3}
            maxLength={4000}
            value={draft}
            onChange={(e) => handleChange(e.target.value)}
            onBlur={handleBlur}
            placeholder="اكتب إضافات الدكتور أو الأسئلة المهمة أو أي تذكير لنفسك هنا…"
            className="w-full resize-y rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs leading-relaxed text-slate-800 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
          />
        </div>
      )}
    </div>
  );
}
