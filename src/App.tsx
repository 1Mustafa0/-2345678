import { Component, useCallback, useEffect, useState, type ReactNode } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import { Loader2 } from 'lucide-react';
import { AuthGateCard } from './components/AuthGateCard';
import { HomeView } from './components/HomeView';
import { ImportantPointsView } from './components/ImportantPointsView';
import { LectureViewer } from './components/LectureViewer';
import { PriorityBoardView } from './components/PriorityBoardView';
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
  importantView: boolean;
  importantCourse: string | null;
  prioritiesView: boolean;
  prioritiesCourse: string | null;
  initialSlide: number | null;
  initialTime: number | null;
  initialAutoPlay: boolean;
}

function emptyRoute(overrides?: Partial<RouteState>): RouteState {
  return {
    lectureId: null,
    shareId: null,
    courseName: null,
    importantView: false,
    importantCourse: null,
    prioritiesView: false,
    prioritiesCourse: null,
    initialSlide: null,
    initialTime: null,
    initialAutoPlay: false,
    ...overrides,
  };
}

function parseLocation(): RouteState {
  const params = new URLSearchParams(window.location.search);
  const slideRaw = Number(params.get('slide'));
  const timeRaw = Number(params.get('t'));
  const initialSlide = Number.isInteger(slideRaw) && slideRaw > 0 ? slideRaw : null;
  const initialTime = Number.isFinite(timeRaw) && timeRaw >= 0 && params.has('t') ? timeRaw : null;
  const initialAutoPlay = params.get('autoplay') === '1';

  const shareMatch = window.location.pathname.match(/^\/share\/([a-zA-Z0-9_\-]{16,64})\/?$/);
  if (shareMatch) {
    return emptyRoute({ shareId: shareMatch[1] });
  }
  if (/^\/important\/?$/.test(window.location.pathname)) {
    const courseParam = params.get('course')?.trim() || null;
    return emptyRoute({ importantView: true, importantCourse: courseParam });
  }
  if (/^\/priorities\/?$/.test(window.location.pathname)) {
    const courseParam = params.get('course')?.trim() || null;
    return emptyRoute({ prioritiesView: true, prioritiesCourse: courseParam });
  }
  const pathMatch = window.location.pathname.match(/^\/lecture\/([a-zA-Z0-9_\-]{6,64})\/?$/);
  if (pathMatch) {
    return emptyRoute({ lectureId: pathMatch[1], initialSlide, initialTime, initialAutoPlay });
  }
  const courseMatch = window.location.pathname.match(/^\/course\/(.+?)\/?$/);
  if (courseMatch) {
    try {
      const decoded = decodeURIComponent(courseMatch[1]).trim();
      if (decoded) {
        return emptyRoute({ courseName: decoded });
      }
    } catch {
      // fall through to home on malformed URI component
    }
  }
  const qsId = params.get('id');
  if (qsId && /^[a-zA-Z0-9_\-]{6,64}$/.test(qsId)) {
    return emptyRoute({ lectureId: qsId, initialSlide, initialTime, initialAutoPlay });
  }
  return emptyRoute();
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
  const [returnToImportant, setReturnToImportant] = useState<{ active: boolean; course: string | null }>({
    active: false,
    course: null,
  });
  const [returnToPriorities, setReturnToPriorities] = useState<{ active: boolean; course: string | null }>({
    active: false,
    course: null,
  });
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
    setReturnToImportant({ active: false, course: null });
    setReturnToPriorities({ active: false, course: null });
    setRoute(emptyRoute());
    document.title = 'ملخص المحاضرات';
  }, []);

  useEffect(() => {
    const onPopState = () => {
      const next = parseLocation();
      setRoute(next);
      if (next.importantView) {
        document.title = next.importantCourse
          ? `مهم المادة — ${next.importantCourse} — ملخص المحاضرات`
          : 'مهم المادة — ملخص المحاضرات';
      } else if (next.prioritiesView) {
        document.title = next.prioritiesCourse
          ? `الأولويات — ${next.prioritiesCourse} — ملخص المحاضرات`
          : 'ترتيب أولويات المحاضرات — ملخص المحاضرات';
      } else if (next.courseName) {
        document.title = `${next.courseName} — ملخص المحاضرات`;
      } else if (!next.lectureId) {
        document.title = 'ملخص المحاضرات';
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    if (route.importantView) {
      document.title = route.importantCourse
        ? `مهم المادة — ${route.importantCourse} — ملخص المحاضرات`
        : 'مهم المادة — ملخص المحاضرات';
    } else if (route.prioritiesView) {
      document.title = route.prioritiesCourse
        ? `الأولويات — ${route.prioritiesCourse} — ملخص المحاضرات`
        : 'ترتيب أولويات المحاضرات — ملخص المحاضرات';
    } else if (route.courseName) {
      document.title = `${route.courseName} — ملخص المحاضرات`;
    } else if (!route.lectureId) {
      document.title = 'ملخص المحاضرات';
    }
  }, [route.importantView, route.importantCourse, route.prioritiesView, route.prioritiesCourse, route.courseName, route.lectureId]);

  const openCourse = useCallback((name: string) => {
    const clean = name.trim();
    if (!clean) return;
    window.history.pushState({}, '', `/course/${encodeURIComponent(clean)}`);
    setLastCourse(clean);
    setReturnToImportant({ active: false, course: null });
    setRoute(emptyRoute({ courseName: clean }));
    document.title = `${clean} — ملخص المحاضرات`;
    window.scrollTo({ top: 0 });
  }, []);

  const replaceCourseUrl = useCallback((nextName: string) => {
    const clean = nextName.trim();
    if (!clean) return;
    window.history.replaceState({}, '', `/course/${encodeURIComponent(clean)}`);
    setLastCourse(clean);
    setRoute(emptyRoute({ courseName: clean }));
    document.title = `${clean} — ملخص المحاضرات`;
  }, []);

  const openImportant = useCallback((course?: string | null) => {
    const clean = course?.trim() || null;
    const qs = clean ? `?course=${encodeURIComponent(clean)}` : '';
    window.history.pushState({}, '', `/important${qs}`);
    setLastCourse(clean);
    setReturnToImportant({ active: false, course: null });
    setRoute(emptyRoute({ importantView: true, importantCourse: clean }));
    document.title = clean
      ? `مهم المادة — ${clean} — ملخص المحاضرات`
      : 'مهم المادة — ملخص المحاضرات';
    window.scrollTo({ top: 0 });
  }, []);

  const updateImportantCourseUrl = useCallback((course: string | null) => {
    const clean = course?.trim() || null;
    const qs = clean ? `?course=${encodeURIComponent(clean)}` : '';
    window.history.replaceState({}, '', `/important${qs}`);
    setRoute((prev) =>
      prev.importantView ? { ...prev, importantCourse: clean } : prev
    );
  }, []);

  const openPriorities = useCallback((course?: string | null) => {
    const clean = course?.trim() || null;
    const qs = clean ? `?course=${encodeURIComponent(clean)}` : '';
    window.history.pushState({}, '', `/priorities${qs}`);
    setLastCourse(clean);
    setReturnToImportant({ active: false, course: null });
    setReturnToPriorities({ active: false, course: null });
    setRoute(emptyRoute({ prioritiesView: true, prioritiesCourse: clean }));
    document.title = clean
      ? `الأولويات — ${clean} — ملخص المحاضرات`
      : 'ترتيب أولويات المحاضرات — ملخص المحاضرات';
    window.scrollTo({ top: 0 });
  }, []);

  const updatePrioritiesCourseUrl = useCallback((course: string) => {
    const clean = course.trim();
    const qs = clean ? `?course=${encodeURIComponent(clean)}` : '';
    window.history.replaceState({}, '', `/priorities${qs}`);
    setRoute((prev) =>
      prev.prioritiesView ? { ...prev, prioritiesCourse: clean } : prev
    );
  }, []);

  const openLecture = useCallback(
    (
      id: string,
      opts?: {
        slide?: number;
        start?: number;
        autoPlay?: boolean;
        fromCourse?: string | null;
        fromImportant?: boolean;
        fromPriorities?: boolean;
      }
    ) => {
      const qs = new URLSearchParams();
      if (opts?.slide) qs.set('slide', String(opts.slide));
      if (typeof opts?.start === 'number') qs.set('t', String(Math.floor(opts.start)));
      if (opts?.autoPlay) qs.set('autoplay', '1');
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      if (opts?.fromImportant) {
        setReturnToImportant({ active: true, course: opts.fromCourse ?? null });
        setReturnToPriorities({ active: false, course: null });
      } else if (opts?.fromPriorities) {
        setReturnToPriorities({ active: true, course: opts.fromCourse ?? null });
        setReturnToImportant({ active: false, course: null });
      } else {
        setReturnToImportant({ active: false, course: null });
        setReturnToPriorities({ active: false, course: null });
      }
      if (opts && 'fromCourse' in opts) {
        setLastCourse(opts.fromCourse ?? null);
      } else {
        setLastCourse(route.courseName);
      }
      window.history.pushState({}, '', `/lecture/${id}${suffix}`);
      setRoute(
        emptyRoute({
          lectureId: id,
          initialSlide: opts?.slide ?? null,
          initialTime: typeof opts?.start === 'number' ? opts.start : null,
          initialAutoPlay: Boolean(opts?.autoPlay),
        })
      );
      if (!opts?.slide) {
        window.scrollTo({ top: 0 });
      }
    },
    [route.courseName]
  );

  const openPointFromImportant = useCallback(
    (
      lectureId: string,
      opts: { slide: number; start: number; autoPlay: boolean; fromCourse?: string | null }
    ) => {
      openLecture(lectureId, { ...opts, fromImportant: true });
    },
    [openLecture]
  );

  const openLectureFromPriorities = useCallback(
    (lectureId: string, opts?: { fromCourse?: string | null }) => {
      openLecture(lectureId, { fromCourse: opts?.fromCourse ?? null, fromPriorities: true });
    },
    [openLecture]
  );

  const goHome = useCallback(() => {
    window.history.pushState({}, '', '/');
    setLastCourse(null);
    setReturnToImportant({ active: false, course: null });
    setReturnToPriorities({ active: false, course: null });
    setRoute(emptyRoute());
    document.title = 'ملخص المحاضرات';
    window.scrollTo({ top: 0 });
  }, []);

  const backFromImportant = useCallback(() => {
    if (route.importantCourse) {
      openCourse(route.importantCourse);
    } else {
      goHome();
    }
  }, [route.importantCourse, openCourse, goHome]);

  const backFromPriorities = useCallback(() => {
    if (route.prioritiesCourse) {
      openCourse(route.prioritiesCourse);
    } else {
      goHome();
    }
  }, [route.prioritiesCourse, openCourse, goHome]);

  const backFromLecture = useCallback(() => {
    if (returnToImportant.active) {
      openImportant(returnToImportant.course);
    } else if (returnToPriorities.active) {
      openPriorities(returnToPriorities.course);
    } else if (lastCourse) {
      openCourse(lastCourse);
    } else {
      goHome();
    }
  }, [returnToImportant, openImportant, returnToPriorities, openPriorities, lastCourse, openCourse, goHome]);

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
        ) : route.importantView ? (
          <ImportantPointsView
            user={user}
            initialCourse={route.importantCourse}
            theme={theme}
            onToggleTheme={handleToggleTheme}
            onBack={backFromImportant}
            onCourseChange={updateImportantCourseUrl}
            onOpenPoint={openPointFromImportant}
          />
        ) : route.prioritiesView ? (
          <PriorityBoardView
            user={user}
            initialCourse={route.prioritiesCourse}
            theme={theme}
            onToggleTheme={handleToggleTheme}
            onBack={backFromPriorities}
            onCourseChange={updatePrioritiesCourseUrl}
            onOpenLecture={openLectureFromPriorities}
          />
        ) : route.lectureId ? (
          <LectureViewer
            lectureId={route.lectureId}
            user={user}
            initialSlide={route.initialSlide}
            initialTime={route.initialTime}
            initialAutoPlay={route.initialAutoPlay}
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
            onOpenImportant={openImportant}
            onOpenPriorities={openPriorities}
            onBackToHome={goHome}
            onCourseRenamed={replaceCourseUrl}
          />
        )}
      </main>
    </AppErrorBoundary>
  );
}
