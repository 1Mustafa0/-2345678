import { Component, useCallback, useEffect, useState, type ReactNode } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import { Loader2 } from 'lucide-react';
import { AuthGateCard } from './components/AuthGateCard';
import { HomeView } from './components/HomeView';
import { LectureViewer } from './components/LectureViewer';
import { SharedLectureView } from './components/SharedLectureView';
import { saveCloudTheme, syncUserProfile } from './lib/cloudStore';
import {
  auth,
  clearDriveAccessToken,
  signInWithGoogle,
  signOutAccount,
  testConnection,
} from './lib/firebase';
import { clearDriveFolderCache } from './lib/googleDrive';
import { useTheme } from './lib/theme';
import type { AppConfig } from './types/lecture';

interface RouteState {
  lectureId: string | null;
  shareId: string | null;
  courseName: string | null;
  initialSlide: number | null;
  initialTime: number | null;
}

function parseLocation(): RouteState {
  const params = new URLSearchParams(window.location.search);
  const slideRaw = Number(params.get('slide'));
  const timeRaw = Number(params.get('t'));
  const initialSlide = Number.isInteger(slideRaw) && slideRaw > 0 ? slideRaw : null;
  const initialTime = Number.isFinite(timeRaw) && timeRaw >= 0 && params.has('t') ? timeRaw : null;

  const shareMatch = window.location.pathname.match(/^\/share\/([a-zA-Z0-9_\-]{16,64})\/?$/);
  if (shareMatch) {
    return {
      lectureId: null,
      shareId: shareMatch[1],
      courseName: null,
      initialSlide: null,
      initialTime: null,
    };
  }
  const pathMatch = window.location.pathname.match(/^\/lecture\/([a-zA-Z0-9_\-]{6,64})\/?$/);
  if (pathMatch) {
    return { lectureId: pathMatch[1], shareId: null, courseName: null, initialSlide, initialTime };
  }
  const courseMatch = window.location.pathname.match(/^\/course\/(.+?)\/?$/);
  if (courseMatch) {
    try {
      const decoded = decodeURIComponent(courseMatch[1]).trim();
      if (decoded) {
        return { lectureId: null, shareId: null, courseName: decoded, initialSlide: null, initialTime: null };
      }
    } catch {
      // fall through to home on malformed URI component
    }
  }
  const qsId = params.get('id');
  if (qsId && /^[a-zA-Z0-9_\-]{6,64}$/.test(qsId)) {
    return { lectureId: qsId, shareId: null, courseName: null, initialSlide, initialTime };
  }
  return { lectureId: null, shareId: null, courseName: null, initialSlide: null, initialTime: null };
}

class AppErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean }> {
  state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center px-4 text-center">
          <p className="text-base font-bold text-slate-900 dark:text-slate-100">
            حصلت مشكلة غير متوقعة في عرض الصفحة.
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-4 cursor-pointer rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-indigo-700"
          >
            إعادة تحميل الصفحة
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  const { theme, toggleTheme } = useTheme();
  const [config, setConfig] = useState<AppConfig>({
    requiresCode: false,
    mock: false,
    cloudAuth: true,
  });
  const [route, setRoute] = useState<RouteState>(() => parseLocation());
  const [lastCourse, setLastCourse] = useState<string | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState('');

  useEffect(() => {
    testConnection();
    fetch('/api/config')
      .then((r) => r.json())
      .then((c: AppConfig) => setConfig(c))
      .catch(() => {});
  }, []);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
      if (nextUser) {
        syncUserProfile(nextUser, theme).catch(() => {});
      } else {
        clearDriveAccessToken();
        clearDriveFolderCache();
      }
    });
    return () => unsub();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleToggleTheme = useCallback(() => {
    const next = theme === 'dark' ? 'light' : 'dark';
    toggleTheme();
    if (user?.uid) {
      saveCloudTheme(user.uid, next).catch(() => {});
    }
  }, [theme, toggleTheme, user]);

  const handleSignIn = useCallback(async () => {
    setSigningIn(true);
    setAuthError('');
    try {
      await signInWithGoogle();
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        setAuthError('');
      } else if (code === 'auth/popup-blocked') {
        setAuthError('المتصفح منع نافذة تسجيل الدخول — اسمح بالنوافذ المنبثقة وجرب تاني.');
      } else {
        setAuthError('تعذّر تسجيل الدخول بحساب Google، جرب مرة تانية.');
      }
    } finally {
      setSigningIn(false);
    }
  }, []);

  const handleSignOut = useCallback(async () => {
    clearDriveAccessToken();
    clearDriveFolderCache();
    await signOutAccount();
    window.history.pushState({}, '', '/');
    setLastCourse(null);
    setRoute({ lectureId: null, shareId: null, courseName: null, initialSlide: null, initialTime: null });
    document.title = 'ملخص المحاضرات';
  }, []);

  useEffect(() => {
    const onPopState = () => {
      const next = parseLocation();
      setRoute(next);
      if (next.courseName) {
        document.title = `${next.courseName} — ملخص المحاضرات`;
      } else if (!next.lectureId) {
        document.title = 'ملخص المحاضرات';
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    if (route.courseName) {
      document.title = `${route.courseName} — ملخص المحاضرات`;
    } else if (!route.lectureId) {
      document.title = 'ملخص المحاضرات';
    }
  }, [route.courseName, route.lectureId]);

  const openCourse = useCallback((name: string) => {
    const clean = name.trim();
    if (!clean) return;
    window.history.pushState({}, '', `/course/${encodeURIComponent(clean)}`);
    setLastCourse(clean);
    setRoute({ lectureId: null, shareId: null, courseName: clean, initialSlide: null, initialTime: null });
    document.title = `${clean} — ملخص المحاضرات`;
    window.scrollTo({ top: 0 });
  }, []);

  const replaceCourseUrl = useCallback((nextName: string) => {
    const clean = nextName.trim();
    if (!clean) return;
    window.history.replaceState({}, '', `/course/${encodeURIComponent(clean)}`);
    setLastCourse(clean);
    setRoute({ lectureId: null, shareId: null, courseName: clean, initialSlide: null, initialTime: null });
    document.title = `${clean} — ملخص المحاضرات`;
  }, []);

  const openLecture = useCallback(
    (id: string, opts?: { slide?: number; start?: number; fromCourse?: string | null }) => {
      const qs = new URLSearchParams();
      if (opts?.slide) qs.set('slide', String(opts.slide));
      if (typeof opts?.start === 'number') qs.set('t', String(Math.floor(opts.start)));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      if (opts && 'fromCourse' in opts) {
        setLastCourse(opts.fromCourse ?? null);
      } else {
        setLastCourse(route.courseName);
      }
      window.history.pushState({}, '', `/lecture/${id}${suffix}`);
      setRoute({
        lectureId: id,
        shareId: null,
        courseName: null,
        initialSlide: opts?.slide ?? null,
        initialTime: typeof opts?.start === 'number' ? opts.start : null,
      });
      if (!opts?.slide) {
        window.scrollTo({ top: 0 });
      }
    },
    [route.courseName]
  );

  const goHome = useCallback(() => {
    window.history.pushState({}, '', '/');
    setLastCourse(null);
    setRoute({ lectureId: null, shareId: null, courseName: null, initialSlide: null, initialTime: null });
    document.title = 'ملخص المحاضرات';
    window.scrollTo({ top: 0 });
  }, []);

  const backFromLecture = useCallback(() => {
    if (lastCourse) {
      openCourse(lastCourse);
    } else {
      goHome();
    }
  }, [lastCourse, openCourse, goHome]);

  const needsSignIn = config.cloudAuth !== false && !user;

  return (
    <AppErrorBoundary>
      <main className="min-h-screen bg-slate-50 text-slate-900 transition-colors duration-200 dark:bg-[#0b1120] dark:text-slate-100">
        {route.shareId ? (
          <SharedLectureView
            shareId={route.shareId}
            theme={theme}
            onToggleTheme={handleToggleTheme}
          />
        ) : !authReady ? (
          <div className="flex min-h-screen items-center justify-center gap-2 text-sm text-slate-500 dark:text-slate-400">
            <Loader2 className="h-5 w-5 animate-spin text-indigo-600 dark:text-indigo-400" />
            جاري تجهيز حسابك السحابي…
          </div>
        ) : needsSignIn ? (
          <AuthGateCard
            signingIn={signingIn}
            error={authError}
            theme={theme}
            onToggleTheme={handleToggleTheme}
            onSignIn={handleSignIn}
          />
        ) : route.lectureId ? (
          <LectureViewer
            lectureId={route.lectureId}
            user={user}
            initialSlide={route.initialSlide}
            initialTime={route.initialTime}
            theme={theme}
            onToggleTheme={handleToggleTheme}
            onBack={backFromLecture}
          />
        ) : (
          <HomeView
            config={config}
            user={user}
            theme={theme}
            activeCourse={route.courseName}
            onToggleTheme={handleToggleTheme}
            onSignOut={handleSignOut}
            onOpenLecture={openLecture}
            onOpenCourse={openCourse}
            onBackToHome={goHome}
            onCourseRenamed={replaceCourseUrl}
          />
        )}
      </main>
    </AppErrorBoundary>
  );
}
