import { useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  HelpCircle,
  Layers,
  Loader2,
  RefreshCw,
  RotateCcw,
  Shuffle,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type { Flashcard, StudyKit } from '../types/lecture';

interface StudyKitPanelProps {
  studyKit: StudyKit | null;
  generating: boolean;
  error: string;
  unitLabel?: string;
  lectureTitle?: string;
  onGenerate: (regenerate?: boolean) => void;
  onJumpToSlide: (slide: number) => void;
}

function csvEscape(value: string): string {
  const clean = String(value ?? '').replace(/\r?\n/g, '<br>');
  if (/[",\n]/.test(clean)) {
    return `"${clean.replace(/"/g, '""')}"`;
  }
  return clean;
}

function downloadFlashcardsCsv(
  flashcards: Flashcard[],
  lectureTitle: string,
  unitLabel: string
) {
  if (!flashcards.length) return;
  const tagBase = lectureTitle
    .trim()
    .replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40) || 'lecture';
  const rows = [
    ['Front', 'Back', 'Tags'].join(','),
    ...flashcards.map((card) => {
      const slideTag = `${tagBase} ${unitLabel === 'محور' ? 'Topic' : 'Slide'}_${String(card.slide).padStart(2, '0')}`;
      return [csvEscape(card.front), csvEscape(card.back), csvEscape(slideTag)].join(',');
    }),
  ];
  // UTF-8 BOM ensures crisp Arabic text when opened in Excel or imported into Anki.
  const blob = new Blob([`\uFEFF${rows.join('\n')}`], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${tagBase}-anki-flashcards.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type StudyTab = 'quiz' | 'flashcards';

export function StudyKitPanel({
  studyKit,
  generating,
  error,
  unitLabel = 'سلايد',
  lectureTitle = 'lecture',
  onGenerate,
  onJumpToSlide,
}: StudyKitPanelProps) {
  const [tab, setTab] = useState<StudyTab>('quiz');
  const [answers, setAnswers] = useState<Record<number, number>>({});

  // Flashcard state
  const [cardOrder, setCardOrder] = useState<number[] | null>(null);
  const [cardCursor, setCardCursor] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [mastered, setMastered] = useState<Set<number>>(new Set());

  const quiz = studyKit?.quiz ?? [];
  const rawFlashcards = studyKit?.flashcards ?? [];

  const orderedCards = useMemo<{ card: Flashcard; originalIndex: number }[]>(() => {
    const idxs =
      cardOrder && cardOrder.length === rawFlashcards.length
        ? cardOrder
        : rawFlashcards.map((_, i) => i);
    return idxs.map((originalIndex) => ({
      card: rawFlashcards[originalIndex],
      originalIndex,
    }));
  }, [cardOrder, rawFlashcards]);

  const answeredCount = Object.keys(answers).length;
  const correctCount = quiz.reduce(
    (sum, q, i) => (answers[i] === q.correctIndex ? sum + 1 : sum),
    0
  );

  function shuffleCards() {
    const arr = rawFlashcards.map((_, i) => i);
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    setCardOrder(arr);
    setCardCursor(0);
    setFlipped(false);
  }

  function toggleMastered(originalIndex: number) {
    setMastered((prev) => {
      const next = new Set(prev);
      if (next.has(originalIndex)) next.delete(originalIndex);
      else next.add(originalIndex);
      return next;
    });
  }

  if (!studyKit) {
    return (
      <section className="mb-5 rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-700 dark:bg-slate-900 print:hidden">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="flex items-center gap-2 text-base font-bold text-slate-900 dark:text-slate-100">
              <Sparkles className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
              <span>جاهز للمراجعة قبل الامتحان؟</span>
            </h2>
            <p dir="auto" className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              ولّد أسئلة اختيار من متعدد (MCQ) مع الشرح وبطاقات مراجعة (Flashcards) من كلام الدكتور والسلايدات.
            </p>
          </div>
          <button
            type="button"
            disabled={generating}
            onClick={() => onGenerate(false)}
            className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-[10px] bg-indigo-600 px-4 text-sm font-bold text-white transition hover:bg-indigo-700 disabled:opacity-50 dark:bg-indigo-400 dark:text-slate-950 dark:hover:bg-indigo-300"
          >
            {generating ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                جاري التوليد…
              </>
            ) : (
              <>
                <Sparkles className="h-4 w-4" />
                ولّد أسئلة وبطاقات المراجعة
              </>
            )}
          </button>
        </div>
        {error && (
          <div className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700 dark:bg-rose-950/40 dark:text-rose-300">
            {error}
          </div>
        )}
      </section>
    );
  }

  const currentEntry = orderedCards[cardCursor];

  return (
    <section className="mb-5 rounded-xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-slate-700 dark:bg-slate-900 print:hidden">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-[10px] border border-slate-200 bg-slate-100 p-1 text-xs font-bold dark:border-slate-700 dark:bg-slate-800">
          <button
            type="button"
            onClick={() => setTab('quiz')}
            className={`inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg px-3 transition ${
              tab === 'quiz'
                ? 'bg-white text-indigo-700 dark:bg-slate-900 dark:text-indigo-300'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-slate-100'
            }`}
          >
            <HelpCircle className="h-3.5 w-3.5" />
            أسئلة MCQ (<span className="font-num">{quiz.length}</span>)
          </button>
          <button
            type="button"
            onClick={() => setTab('flashcards')}
            className={`inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg px-3 transition ${
              tab === 'flashcards'
                ? 'bg-white text-indigo-700 dark:bg-slate-900 dark:text-indigo-300'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-slate-100'
            }`}
          >
            <Layers className="h-3.5 w-3.5" />
            بطاقات المراجعة (<span className="font-num">{rawFlashcards.length}</span>)
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {tab === 'quiz' && answeredCount > 0 && (
            <span className="rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-bold text-indigo-700 dark:border-indigo-800/60 dark:bg-indigo-950/50 dark:text-indigo-300">
              النتيجة: <span className="font-num">{correctCount} / {answeredCount}</span>
            </span>
          )}
          {tab === 'quiz' && answeredCount > 0 && (
            <button
              type="button"
              onClick={() => setAnswers({})}
              className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-slate-200 bg-slate-50 px-3 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              إعادة الحل
            </button>
          )}
          {tab === 'flashcards' && rawFlashcards.length > 0 && (
            <button
              type="button"
              onClick={() => downloadFlashcardsCsv(rawFlashcards, lectureTitle, unitLabel)}
              className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-indigo-200 bg-indigo-50 px-3 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 dark:border-indigo-800/60 dark:bg-indigo-950/50 dark:text-indigo-300"
            >
              <Download className="h-3.5 w-3.5" />
              تصدير Anki (CSV)
            </button>
          )}
          <button
            type="button"
            disabled={generating}
            onClick={() => {
              setAnswers({});
              setCardOrder(null);
              setCardCursor(0);
              setFlipped(false);
              setMastered(new Set());
              onGenerate(true);
            }}
            className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-slate-200 bg-slate-50 px-3 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            {generating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            أسئلة جديدة
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-3 rounded-lg bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700 dark:bg-rose-950/40 dark:text-rose-300">
          {error}
        </div>
      )}

      {tab === 'quiz' ? (
        <div className="space-y-4">
          {quiz.length === 0 ? (
            <p className="text-sm text-slate-500">لا توجد أسئلة متاحة حالياً.</p>
          ) : (
            quiz.map((q, qi) => {
              const chosen = answers[qi];
              const isAnswered = typeof chosen === 'number';
              return (
                <div
                  key={qi}
                  className="rounded-xl border border-slate-200 bg-slate-50/50 p-4 dark:border-slate-700 dark:bg-slate-800/40"
                >
                  <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
                    <p
                      dir="auto"
                      className="text-sm font-bold leading-relaxed text-slate-900 dark:text-slate-100"
                    >
                      {qi + 1}. {q.question}
                    </p>
                    <button
                      type="button"
                      onClick={() => onJumpToSlide(q.slide)}
                      className="min-h-[32px] shrink-0 cursor-pointer rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 text-xs font-bold text-indigo-700 hover:bg-indigo-100 dark:border-indigo-800/60 dark:bg-indigo-950/50 dark:text-indigo-300"
                    >
                      {unitLabel} <span className="font-num">{q.slide}</span>
                    </button>
                  </div>

                  <div className="grid gap-2 sm:grid-cols-2">
                    {q.options.map((opt, oi) => {
                      const isCorrect = oi === q.correctIndex;
                      const isSelected = chosen === oi;
                      let cls =
                        'border-slate-200 bg-white text-slate-800 hover:border-indigo-300 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:border-slate-500';
                      if (isAnswered) {
                        if (isCorrect) {
                          cls =
                            'border-emerald-400 bg-emerald-50 text-emerald-900 font-semibold dark:border-emerald-600 dark:bg-emerald-950/50 dark:text-emerald-200';
                        } else if (isSelected) {
                          cls =
                            'border-rose-400 bg-rose-50 text-rose-900 dark:border-rose-600 dark:bg-rose-950/50 dark:text-rose-200';
                        } else {
                          cls = 'border-slate-200 bg-white opacity-60 dark:border-slate-700 dark:bg-slate-900';
                        }
                      }
                      return (
                        <button
                          key={oi}
                          type="button"
                          dir="auto"
                          disabled={isAnswered}
                          onClick={() => setAnswers((prev) => ({ ...prev, [qi]: oi }))}
                          className={`flex min-h-[44px] cursor-pointer items-center justify-between gap-2 rounded-[10px] border px-3 py-2 text-right text-sm transition disabled:cursor-default ${cls}`}
                        >
                          <span>{opt}</span>
                          {isAnswered && isCorrect && (
                            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                          )}
                          {isAnswered && isSelected && !isCorrect && (
                            <XCircle className="h-4 w-4 shrink-0 text-rose-600" />
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {isAnswered && q.explanation && (
                    <div
                      dir="auto"
                      className="mt-3 rounded-lg bg-white px-3 py-2 text-xs leading-relaxed text-slate-700 border border-slate-200/80 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                    >
                      <span className="font-bold text-indigo-700 dark:text-indigo-300">
                        الشرح:{' '}
                      </span>
                      {q.explanation}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      ) : (
        <div>
          {!currentEntry ? (
            <p className="text-sm text-slate-500">لا توجد بطاقات متاحة حالياً.</p>
          ) : (
            <div className="mx-auto max-w-2xl">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-slate-500 dark:text-slate-400">
                <span>
                  بطاقة <span className="font-num">{cardCursor + 1}</span> من{' '}
                  <span className="font-num">{orderedCards.length}</span> · متقن:{' '}
                  <span className="font-num">
                    {mastered.size}/{orderedCards.length}
                  </span>
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onJumpToSlide(currentEntry.card.slide)}
                    className="min-h-[36px] cursor-pointer rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 font-bold text-indigo-700 hover:bg-indigo-100 dark:border-indigo-800/60 dark:bg-indigo-950/50 dark:text-indigo-300"
                  >
                    {unitLabel} <span className="font-num">{currentEntry.card.slide}</span>
                  </button>
                  <button
                    type="button"
                    onClick={shuffleCards}
                    className="inline-flex min-h-[36px] cursor-pointer items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    <Shuffle className="h-3.5 w-3.5" />
                    خبط
                  </button>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setFlipped((f) => !f)}
                className={`flex min-h-[190px] w-full cursor-pointer flex-col items-center justify-center rounded-xl border p-6 text-center transition ${
                  flipped
                    ? 'border-indigo-400 bg-indigo-50/60 dark:border-indigo-400/70 dark:bg-indigo-950/35'
                    : 'border-slate-200 bg-slate-50 hover:border-indigo-300 dark:border-slate-700 dark:bg-slate-800/50 dark:hover:border-slate-500'
                }`}
              >
                <span className="mb-2 text-xs font-bold text-indigo-600 dark:text-indigo-400">
                  {flipped ? 'الإجابة' : 'السؤال (اضغط لإظهار الإجابة)'}
                </span>
                <p
                  dir="auto"
                  className="text-base font-bold leading-relaxed text-slate-900 sm:text-lg dark:text-slate-100"
                >
                  {flipped ? currentEntry.card.back : currentEntry.card.front}
                </p>
              </button>

              <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  disabled={cardCursor === 0}
                  onClick={() => {
                    setCardCursor((c) => Math.max(0, c - 1));
                    setFlipped(false);
                  }}
                  className="inline-flex min-h-[44px] cursor-pointer items-center gap-1 rounded-[10px] border border-slate-200 bg-slate-50 px-3.5 text-xs font-bold text-slate-700 hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  <ChevronRight className="h-4 w-4" />
                  السابقة
                </button>

                <button
                  type="button"
                  onClick={() => toggleMastered(currentEntry.originalIndex)}
                  className={`inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-[10px] border px-3.5 text-xs font-bold transition ${
                    mastered.has(currentEntry.originalIndex)
                      ? 'border-emerald-600 bg-emerald-600 text-white dark:border-emerald-400 dark:bg-emerald-400 dark:text-slate-950'
                      : 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-300'
                  }`}
                >
                  <CheckCircle2 className="h-4 w-4" />
                  {mastered.has(currentEntry.originalIndex) ? 'أتقنتها' : 'علّمها كمتقنة'}
                </button>

                <button
                  type="button"
                  disabled={cardCursor >= orderedCards.length - 1}
                  onClick={() => {
                    setCardCursor((c) => Math.min(orderedCards.length - 1, c + 1));
                    setFlipped(false);
                  }}
                  className="inline-flex min-h-[44px] cursor-pointer items-center gap-1 rounded-[10px] bg-indigo-600 px-3.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-40 dark:bg-indigo-400 dark:text-slate-950 dark:hover:bg-indigo-300"
                >
                  التالية
                  <ChevronLeft className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
