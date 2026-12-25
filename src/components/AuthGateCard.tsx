import { BookOpen, Cloud, Film, Loader2, Mic, ShieldCheck } from 'lucide-react';
import type { Theme } from '../lib/theme';
import { ThemeToggle } from './ThemeToggle';

interface AuthGateCardProps {
  signingIn: boolean;
  error: string;
  theme: Theme;
  onToggleTheme: () => void;
  onSignIn: () => void;
}

export function AuthGateCard({
  signingIn,
  error,
  theme,
  onToggleTheme,
  onSignIn,
}: AuthGateCardProps) {
  return (
    <div className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center px-4 py-10 sm:px-6">
      <div className="mb-6 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-600 text-white">
            <BookOpen className="h-5 w-5" />
          </div>
          <span className="text-lg font-bold text-slate-900 dark:text-slate-50">
            ملخص المحاضرات
          </span>
        </div>
        <ThemeToggle theme={theme} onToggle={onToggleTheme} />
      </div>

      <section className="rounded-3xl border border-slate-200/90 bg-white p-6 shadow-md shadow-slate-200/50 sm:p-10 dark:border-slate-800 dark:bg-slate-900 dark:shadow-none">
        <div className="sm:text-center">
          <h1 className="text-2xl font-bold leading-snug text-slate-900 sm:text-3xl dark:text-slate-50">
            محاضراتك وملخصاتك محفوظة في حسابك السحابي
          </h1>
          <p className="mx-auto mt-3 max-w-xl text-sm leading-relaxed text-slate-600 sm:text-base dark:text-slate-400">
            سجّل دخولك بحساب Google لتفريغ التسجيلات الصوتية وملفات PDF و PowerPoint (بكل أنواعها والفيديوهات المدمجة جواها)، ومزامنة المواد والملخصات وأسئلة المراجعة عبر كل أجهزتك.
          </p>
        </div>

        <div className="mt-6 grid gap-3 sm:grid-cols-3">
          <div className="rounded-2xl border border-slate-200/80 bg-slate-50/70 p-3.5 text-xs dark:border-slate-800 dark:bg-slate-800/40">
            <Cloud className="mb-2 h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <p className="font-bold text-slate-800 dark:text-slate-100">تخزين سحابي</p>
            <p className="mt-1 text-slate-500 dark:text-slate-400">
              موادك وملخصاتك وكروت المراجعة متزامنة دايماً.
            </p>
          </div>
          <div className="rounded-2xl border border-slate-200/80 bg-slate-50/70 p-3.5 text-xs dark:border-slate-800 dark:bg-slate-800/40">
            <Film className="mb-2 h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <p className="font-bold text-slate-800 dark:text-slate-100">دعم PowerPoint كامل</p>
            <p className="mt-1 text-slate-500 dark:text-slate-400">
              PPTX, PPSX, POTX, PPTM, PPT مع تشغيل وتفريغ الفيديو المدمج.
            </p>
          </div>
          <div className="rounded-2xl border border-slate-200/80 bg-slate-50/70 p-3.5 text-xs dark:border-slate-800 dark:bg-slate-800/40">
            <Mic className="mb-2 h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <p className="font-bold text-slate-800 dark:text-slate-100">صوت مباشر وسريع</p>
            <p className="mt-1 text-slate-500 dark:text-slate-400">
              ارفع ملفاً أو سجّل من المايك مباشرة وشارك الملخص بضغطة.
            </p>
          </div>
        </div>

        {error && (
          <div className="mt-5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-700 sm:text-center dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
            {error}
          </div>
        )}

        <div className="mt-7 flex flex-col items-center">
          <button
            type="button"
            disabled={signingIn}
            onClick={onSignIn}
            className="inline-flex min-h-[48px] w-full cursor-pointer items-center justify-center gap-2.5 rounded-2xl bg-indigo-600 px-8 py-3 text-sm font-bold text-white shadow-xs transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto"
          >
            {signingIn ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                جاري تسجيل الدخول…
              </>
            ) : (
              <>
                <ShieldCheck className="h-4 w-4" />
                المتابعة بحساب Google
              </>
            )}
          </button>

          <p className="mt-4 text-center text-xs text-slate-400 dark:text-slate-500">
            كل محاضراتك وبياناتك الخاصة بتكون محمية ومقصورة على حسابك فقط.
          </p>
        </div>
      </section>
    </div>
  );
}
