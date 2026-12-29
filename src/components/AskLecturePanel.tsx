import { useRef, useState } from 'react';
import {
  AlertCircle,
  Loader2,
  MessageSquareText,
  Play,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import { formatTime } from '../lib/pdf';
import type {
  LectureQaCitation,
  LectureQaHistoryTurn,
  LectureQaResponse,
} from '../types/lecture';

interface AskMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  citations?: LectureQaCitation[];
  foundInLecture?: boolean;
  error?: boolean;
}

interface AskLecturePanelProps {
  unitLabel: string;
  hasAudio: boolean;
  onAsk: (
    question: string,
    history: LectureQaHistoryTurn[]
  ) => Promise<LectureQaResponse>;
  onJumpToCitation: (slide: number, startSec: number) => void;
  onClose: () => void;
}

const STARTER_QUESTIONS = [
  'إيه أهم نقاط الامتحان في المحاضرة؟',
  'لخّص المحاضرة في 5 نقاط بسيطة',
  'إيه التعريفات والمصطلحات المهمة اللي الدكتور شرحها؟',
];

export function AskLecturePanel({
  unitLabel,
  hasAudio,
  onAsk,
  onJumpToCitation,
  onClose,
}: AskLecturePanelProps) {
  const [messages, setMessages] = useState<AskMessage[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  async function submitQuestion(rawQ: string) {
    const question = rawQ.trim();
    if (!question || loading) return;

    const userMsg: AskMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      text: question,
    };
    const nextHistory: LectureQaHistoryTurn[] = messages
      .filter((m) => !m.error)
      .slice(-6)
      .map((m) => ({ role: m.role, text: m.text }));

    setMessages((prev) => [...prev, userMsg]);
    setInput('');
    setLoading(true);
    setTimeout(() => endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 50);

    try {
      const res = await onAsk(question, nextHistory);
      setMessages((prev) => [
        ...prev,
        {
          id: `a_${Date.now()}`,
          role: 'assistant',
          text: res.answer,
          citations: res.citations,
          foundInLecture: res.foundInLecture,
        },
      ]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: `e_${Date.now()}`,
          role: 'assistant',
          text:
            err instanceof Error && err.message
              ? err.message
              : 'تعذّر الوصول للإجابة حالياً، جرّب تاني.',
          error: true,
        },
      ]);
    } finally {
      setLoading(false);
      setTimeout(() => {
        endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        inputRef.current?.focus();
      }, 60);
    }
  }

  return (
    <section
      aria-label="اسأل المحاضرة"
      className="rounded-2xl border border-indigo-200/80 bg-white p-3.5 sm:p-5 dark:border-[#33415f] dark:bg-[#121a2e]"
    >
      <div className="mb-3 flex items-center justify-between gap-2 border-b border-slate-100 pb-2.5 dark:border-[#26324d]">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-indigo-600 text-white">
            <MessageSquareText className="h-4 w-4" />
          </div>
          <div>
            <h3 className="text-sm font-extrabold text-slate-900 dark:text-slate-100">
              اسأل المحاضرة
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              إجابات من الشرح فقط مع رقم {unitLabel} والدقيقة
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {messages.length > 0 && (
            <button
              type="button"
              onClick={() => setMessages([])}
              aria-label="مسح المحادثة"
              className="inline-flex min-h-[34px] cursor-pointer items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-[11px] font-bold text-slate-600 transition hover:text-rose-600 dark:border-[#33415f] dark:bg-[#172038] dark:text-slate-300 dark:hover:text-rose-400"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">مسح</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="إغلاق لوحة السؤال"
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-[#1f2b49] dark:hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {messages.length === 0 ? (
        <div className="mb-3 space-y-2">
          <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
            اكتب أي سؤال عن الشرح أو جرّب واحد من الأسئلة السريعة:
          </p>
          <div className="flex flex-wrap gap-1.5">
            {STARTER_QUESTIONS.map((q) => (
              <button
                key={q}
                type="button"
                disabled={loading}
                onClick={() => submitQuestion(q)}
                className="cursor-pointer rounded-xl border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-right text-xs font-semibold text-indigo-800 transition hover:bg-indigo-100 disabled:opacity-50 dark:border-[#33415f] dark:bg-[#172038] dark:text-[#c7d2fe] dark:hover:bg-[#1f2b49]"
              >
                {q}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="mb-3 max-h-[340px] space-y-2.5 overflow-y-auto pl-1">
          {messages.map((m) => (
            <div
              key={m.id}
              className={`flex ${m.role === 'user' ? 'justify-start' : 'justify-end'}`}
            >
              <div
                className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed sm:max-w-[85%] ${
                  m.role === 'user'
                    ? 'rounded-tr-sm bg-indigo-600 text-white'
                    : m.error
                    ? 'rounded-tl-sm border border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-800/70 dark:bg-rose-950/40 dark:text-rose-300'
                    : 'rounded-tl-sm border border-slate-200 bg-slate-50 text-slate-800 dark:border-[#2c3a58] dark:bg-[#172038] dark:text-slate-100'
                }`}
              >
                {m.error && (
                  <div className="mb-1 flex items-center gap-1.5 text-xs font-bold">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    تعذّر جلب الإجابة
                  </div>
                )}
                {m.foundInLecture === false && !m.error && (
                  <p className="mb-1.5 text-[11px] font-bold text-amber-700 dark:text-amber-300">
                    النقطة دي غير مذكورة بشكل مباشر في المحاضرة
                  </p>
                )}
                <p dir="auto" className="whitespace-pre-wrap text-[13px] leading-7">
                  {m.text}
                </p>

                {m.citations && m.citations.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-slate-200/80 pt-2 dark:border-[#2c3a58]">
                    {m.citations.map((c, idx) => {
                      const hasTime = hasAudio && c.startSec > 0;
                      return (
                        <button
                          key={`${m.id}_c_${idx}`}
                          type="button"
                          onClick={() => onJumpToCitation(c.slide, c.startSec)}
                          className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-lg border border-indigo-200 bg-white px-2.5 py-1.5 text-right text-[11px] font-bold text-indigo-700 transition hover:border-indigo-400 hover:bg-indigo-50 dark:border-[#3b4d74] dark:bg-[#0f172a] dark:text-indigo-300 dark:hover:bg-[#1f2b49]"
                        >
                          <Play className="h-3 w-3 shrink-0 fill-current" />
                          <span className="shrink-0">
                            {unitLabel} {c.slide}
                          </span>
                          {hasTime && (
                            <span dir="ltr" className="font-num shrink-0 opacity-80">
                              · {formatTime(c.startSec)}
                            </span>
                          )}
                          {c.label && (
                            <span className="truncate font-medium opacity-80">
                              — {c.label}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ))}
          {loading && (
            <div className="flex justify-end">
              <div className="inline-flex items-center gap-2 rounded-2xl rounded-tl-sm border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs font-semibold text-slate-600 dark:border-[#2c3a58] dark:bg-[#172038] dark:text-slate-300">
                <Loader2 className="h-4 w-4 animate-spin text-indigo-600 dark:text-indigo-400" />
                بدور جوه المحاضرة…
              </div>
            </div>
          )}
          <div ref={endRef} />
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          submitQuestion(input);
        }}
        className="flex items-center gap-2"
      >
        <input
          ref={inputRef}
          type="text"
          dir="auto"
          maxLength={600}
          value={input}
          disabled={loading}
          onChange={(e) => setInput(e.target.value)}
          placeholder="اسأل عن أي نقطة أو مصطلح في المحاضرة…"
          className="min-h-[44px] min-w-0 flex-1 rounded-xl border border-slate-300 bg-slate-50 px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60 dark:border-[#33415f] dark:bg-[#0f172a] dark:text-slate-100 dark:focus:border-indigo-400"
        />
        <button
          type="submit"
          disabled={loading || input.trim().length < 2}
          aria-label="إرسال السؤال"
          className="inline-flex min-h-[44px] shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-4 text-sm font-bold text-white transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {loading ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Send className="h-4 w-4" />
          )}
          <span className="hidden sm:inline">اسأل</span>
        </button>
      </form>
    </section>
  );
}
