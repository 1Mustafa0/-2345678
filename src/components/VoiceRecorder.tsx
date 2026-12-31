import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Loader2,
  Mic,
  Pause,
  Play,
  RotateCcw,
  Square,
  Trash2,
} from 'lucide-react';
import { formatTime } from '../lib/pdf';
import {
  clearVoiceDraft,
  loadVoiceDraft,
  saveVoiceDraft,
  type VoiceDraftRecord,
} from '../lib/voiceDraft';

interface VoiceRecorderProps {
  onRecorded: (file: File) => void;
  disabled?: boolean;
}

type RecordState = 'idle' | 'recording' | 'paused' | 'stopped';
type MicPermissionState = 'unknown' | 'prompt' | 'granted' | 'denied';

const METER_BARS = 14;

function pickAudioMime(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported?.(mime)) return mime;
  }
  return '';
}

function getMicErrorMessage(err: unknown): {
  message: string;
  denied: boolean;
} {
  const name = (err as { name?: string })?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return {
      message:
        'تم رفض صلاحية المايكروفون أو حظرها. افتح أيقونة القفل/الإعدادات بجانب رابط الموقع، اختر السماح للمايكروفون، وبعدها دوس «جرّب تاني».',
      denied: true,
    };
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return {
      message:
        'مفيش مايكروفون متصل بالجهاز أو المتصفح مش شايفه. وصّل مايك أو سماعة وجرّب تاني.',
      denied: false,
    };
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return {
      message:
        'المايكروفون مستخدم حالياً في برنامج تاني. اقفل البرنامج التاني وجرّب تاني.',
      denied: false,
    };
  }
  if (name === 'SecurityError') {
    return {
      message:
        'المتصفح أو الإطار الحالي مانع الوصول للمايكروفون. حدّث الصفحة أو افتح الموقع في تبويب مستقل وجرّب تاني.',
      denied: true,
    };
  }
  return {
    message: 'ما قدرتش أوصل للمايكروفون. اتأكد إنه شغال وموصل وبعدها جرّب تاني.',
    denied: false,
  };
}

function buildRecordedFile(chunks: Blob[], mimeType: string, dateHint?: number): File {
  const type = mimeType || 'audio/webm';
  const blob = new Blob(chunks, { type });
  const ext = type.includes('mp4')
    ? 'm4a'
    : type.includes('ogg')
    ? 'ogg'
    : 'webm';
  const stamp = new Date(dateHint || Date.now())
    .toISOString()
    .slice(0, 16)
    .replace('T', '-')
    .replace(':', '-');
  return new File([blob], `recording-${stamp}.${ext}`, { type });
}

export function VoiceRecorder({ onRecorded, disabled }: VoiceRecorderProps) {
  const [state, setState] = useState<RecordState>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [permState, setPermState] = useState<MicPermissionState>('unknown');
  const [levels, setLevels] = useState<number[]>(() => new Array(METER_BARS).fill(0.08));
  const [silentWarning, setSilentWarning] = useState(false);
  const [draftSavedAt, setDraftSavedAt] = useState<number | null>(null);
  const [recoverableDraft, setRecoverableDraft] = useState<VoiceDraftRecord | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const elapsedRef = useRef(0);
  const activeMimeRef = useRef('audio/webm');
  const previewUrlRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastSoundAtRef = useRef<number>(Date.now());
  const lastLevelTickRef = useRef<number>(0);

  const stopTimer = () => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  };

  const stopMeter = () => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    analyserRef.current = null;
    setLevels(new Array(METER_BARS).fill(0.08));
    setSilentWarning(false);
  };

  const startMeter = (stream: MediaStream) => {
    stopMeter();
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    try {
      const ctx = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.72;
      source.connect(analyser);

      audioCtxRef.current = ctx;
      analyserRef.current = analyser;
      lastSoundAtRef.current = Date.now();
      const data = new Uint8Array(analyser.frequencyBinCount);

      const tick = (now: number) => {
        if (!mountedRef.current || !analyserRef.current) return;
        rafRef.current = window.requestAnimationFrame(tick);
        if (now - lastLevelTickRef.current < 55) return;
        lastLevelTickRef.current = now;

        analyserRef.current.getByteFrequencyData(data);
        let peak = 0;
        const bars: number[] = [];
        const bucket = Math.max(1, Math.floor((data.length * 0.75) / METER_BARS));
        for (let i = 0; i < METER_BARS; i++) {
          let sum = 0;
          const start = i * bucket;
          for (let j = 0; j < bucket; j++) {
            sum += data[start + j] || 0;
          }
          const avg = sum / bucket / 255;
          if (avg > peak) peak = avg;
          bars.push(Math.max(0.08, Math.min(1, avg * 1.55)));
        }
        setLevels(bars);

        if (peak >= 0.06) {
          lastSoundAtRef.current = Date.now();
          setSilentWarning(false);
        } else if (Date.now() - lastSoundAtRef.current >= 4500) {
          setSilentWarning(true);
        }
      };

      rafRef.current = window.requestAnimationFrame(tick);
    } catch {
      // Ignore Web Audio errors on restricted devices; recording still works normally.
    }
  };

  const stopTracks = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  };

  const clearPreview = () => {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPreviewUrl(null);
  };

  useEffect(() => {
    mountedRef.current = true;
    loadVoiceDraft()
      .then((draft) => {
        if (mountedRef.current && draft) {
          setRecoverableDraft(draft);
        }
      })
      .catch(() => {});

    return () => {
      mountedRef.current = false;
      stopTimer();
      stopMeter();
      stopTracks();
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        try {
          recorderRef.current.stop();
        } catch {
          // ignore cleanup stop errors
        }
      }
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
      }
    };
  }, []);

  // Warn before accidental tab close/refresh during active recording.
  useEffect(() => {
    if (state !== 'recording' && state !== 'paused') return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [state]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.permissions?.query) {
      return;
    }
    let active = true;
    let statusObj: PermissionStatus | null = null;
    const handleChange = () => {
      if (!active || !statusObj) return;
      const next = statusObj.state;
      setPermState(
        next === 'granted' || next === 'denied' || next === 'prompt'
          ? next
          : 'unknown'
      );
      if (next === 'granted') {
        setError('');
      }
    };

    navigator.permissions
      .query({ name: 'microphone' as PermissionName })
      .then((res) => {
        if (!active) return;
        statusObj = res;
        handleChange();
        res.addEventListener?.('change', handleChange);
      })
      .catch(() => {
        // Some browsers (e.g., Safari) or embedded frames do not support querying microphone permission.
      });

    return () => {
      active = false;
      if (statusObj) {
        statusObj.removeEventListener?.('change', handleChange);
      }
    };
  }, []);

  async function startRecording() {
    if (requesting) return;
    setError('');
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      setError('متصفحك مش بيدعم التسجيل المباشر. ارفع ملف صوت أو فيديو من جهازك.');
      return;
    }

    setRequesting(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      setPermState('granted');
      setRecoverableDraft(null);
      setDraftSavedAt(null);
      clearVoiceDraft().catch(() => {});
      streamRef.current = stream;
      chunksRef.current = [];
      clearPreview();

      const mimeType = pickAudioMime();
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      activeMimeRef.current = recorder.mimeType || mimeType || 'audio/webm';
      recorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunksRef.current.push(ev.data);
          // Persist incremental draft in IndexedDB so accidental refresh/close doesn't lose audio.
          saveVoiceDraft({
            chunks: [...chunksRef.current],
            mimeType: activeMimeRef.current,
            elapsedSec: elapsedRef.current,
          })
            .then(() => {
              if (mountedRef.current) setDraftSavedAt(Date.now());
            })
            .catch(() => {});
        }
      };

      recorder.onstop = () => {
        stopTimer();
        stopMeter();
        stopTracks();
        const type = recorder.mimeType || activeMimeRef.current || 'audio/webm';
        const file = buildRecordedFile(chunksRef.current, type);
        if (file.size < 1024) {
          clearVoiceDraft().catch(() => {});
          setState('idle');
          setElapsed(0);
          elapsedRef.current = 0;
          setDraftSavedAt(null);
          setError('التسجيل قصير جداً، جرّب تسجل ثانية أو أكتر.');
          return;
        }
        saveVoiceDraft({
          chunks: [...chunksRef.current],
          mimeType: type,
          elapsedSec: elapsedRef.current,
        }).catch(() => {});
        const url = URL.createObjectURL(file);
        previewUrlRef.current = url;
        setPreviewUrl(url);
        setState('stopped');
        onRecorded(file);
      };

      recorder.start(1500);
      setElapsed(0);
      elapsedRef.current = 0;
      setState('recording');
      startMeter(stream);
      timerRef.current = window.setInterval(() => {
        elapsedRef.current += 1;
        setElapsed(elapsedRef.current);
      }, 1000);
    } catch (err) {
      stopTracks();
      stopMeter();
      if (!mountedRef.current) return;
      const { message, denied } = getMicErrorMessage(err);
      if (denied) {
        setPermState('denied');
      }
      setError(message);
    } finally {
      if (mountedRef.current) {
        setRequesting(false);
      }
    }
  }

  function togglePause() {
    const rec = recorderRef.current;
    if (!rec) return;
    if (rec.state === 'recording') {
      rec.pause();
      stopTimer();
      stopMeter();
      setState('paused');
    } else if (rec.state === 'paused') {
      rec.resume();
      setState('recording');
      if (streamRef.current) startMeter(streamRef.current);
      timerRef.current = window.setInterval(() => {
        elapsedRef.current += 1;
        setElapsed(elapsedRef.current);
      }, 1000);
    }
  }

  function stopRecording() {
    const rec = recorderRef.current;
    if (!rec || rec.state === 'inactive') return;
    rec.stop();
  }

  function resetRecording() {
    stopTimer();
    stopMeter();
    stopTracks();
    clearPreview();
    clearVoiceDraft().catch(() => {});
    chunksRef.current = [];
    elapsedRef.current = 0;
    setElapsed(0);
    setDraftSavedAt(null);
    setRecoverableDraft(null);
    setState('idle');
    setError('');
  }

  function restoreDraft() {
    if (!recoverableDraft) return;
    const file = buildRecordedFile(
      recoverableDraft.chunks,
      recoverableDraft.mimeType,
      recoverableDraft.updatedAt
    );
    clearPreview();
    const url = URL.createObjectURL(file);
    previewUrlRef.current = url;
    chunksRef.current = [...recoverableDraft.chunks];
    elapsedRef.current = Math.max(0, recoverableDraft.elapsedSec || 0);
    setElapsed(elapsedRef.current);
    setPreviewUrl(url);
    setRecoverableDraft(null);
    setState('stopped');
    setError('');
    onRecorded(file);
  }

  function discardDraft() {
    clearVoiceDraft().catch(() => {});
    setRecoverableDraft(null);
    setDraftSavedAt(null);
  }

  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-700/80 dark:bg-slate-800/40">
      <div className="flex flex-col items-center gap-3 text-center sm:flex-row sm:justify-between sm:text-right">
        <div className="flex items-center gap-3">
          <div
            className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl transition ${
              state === 'recording'
                ? 'bg-rose-600 text-white'
                : requesting
                ? 'bg-amber-500 text-slate-950'
                : 'bg-indigo-600 text-white'
            }`}
          >
            {requesting ? (
              <Loader2 className="h-5 w-5 animate-spin" />
            ) : (
              <Mic className="h-5 w-5" />
            )}
          </div>
          <div aria-live="polite">
            <p className="text-sm font-bold text-slate-900 dark:text-slate-100">
              {requesting && 'جاري طلب صلاحية المايكروفون…'}
              {!requesting && state === 'idle' && 'تسجيل صوتي مباشر'}
              {!requesting && state === 'recording' && 'جاري التسجيل الآن'}
              {!requesting && state === 'paused' && 'التسجيل متوقف مؤقتاً'}
              {!requesting && state === 'stopped' && 'التسجيل جاهز للاستخراج'}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {requesting ? (
                'دوس «السماح / Allow» في نافذة المتصفح لتشغيل المايك'
              ) : state === 'idle' ? (
                permState === 'granted'
                  ? 'المايكروفون مسموح به وجاهز — بيتحفظ تلقائياً لو الصفحة اتقفلت'
                  : 'أول ما تدوس «ابدأ التسجيل» المتصفح هيطلب صلاحية المايكروفون'
              ) : (
                <span className="inline-flex items-center gap-2">
                  <span className="font-num font-semibold text-slate-700 dark:text-slate-200">
                    {formatTime(elapsed)}
                  </span>
                  {draftSavedAt && (
                    <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                      · المسودة محفوظة تلقائياً
                    </span>
                  )}
                </span>
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-2">
          {state === 'idle' && (
            <button
              type="button"
              disabled={disabled || requesting}
              onClick={startRecording}
              className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2 text-sm font-bold text-white transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {requesting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  جاري طلب الصلاحية…
                </>
              ) : (
                <>
                  <Mic className="h-4 w-4" />
                  ابدأ التسجيل
                </>
              )}
            </button>
          )}

          {(state === 'recording' || state === 'paused') && (
            <>
              <button
                type="button"
                onClick={togglePause}
                className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-bold text-slate-800 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
              >
                {state === 'recording' ? (
                  <>
                    <Pause className="h-4 w-4" />
                    إيقاف مؤقت
                  </>
                ) : (
                  <>
                    <Play className="h-4 w-4" />
                    استكمال
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={stopRecording}
                className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2 text-sm font-bold text-white transition hover:bg-rose-700"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                إنهاء وحفظ
              </button>
            </>
          )}

          {state === 'stopped' && (
            <button
              type="button"
              onClick={resetRecording}
              className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-bold text-slate-700 transition hover:border-rose-300 hover:text-rose-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:border-rose-700 dark:hover:text-rose-400"
            >
              <Trash2 className="h-4 w-4" />
              إعادة التسجيل
            </button>
          )}
        </div>
      </div>

      {/* Live audio level meter while recording */}
      {state === 'recording' && (
        <div className="mt-3 rounded-lg border border-rose-200/70 bg-white/80 px-3 py-2.5 dark:border-rose-900/50 dark:bg-slate-900/60">
          <div className="flex items-center justify-between gap-3">
            <span className="shrink-0 text-[11px] font-bold text-slate-600 dark:text-slate-300">
              مستوى الصوت
            </span>
            <div
              dir="ltr"
              aria-hidden="true"
              className="flex h-7 flex-1 items-center justify-center gap-1"
            >
              {levels.map((lv, idx) => (
                <span
                  key={idx}
                  className={`w-1.5 rounded-full transition-all duration-75 ${
                    lv > 0.72
                      ? 'bg-rose-500'
                      : lv > 0.35
                      ? 'bg-emerald-500'
                      : 'bg-indigo-400/70 dark:bg-indigo-400/60'
                  }`}
                  style={{ height: `${Math.round(lv * 100)}%` }}
                />
              ))}
            </div>
          </div>
          {silentWarning && (
            <p className="mt-1.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
              الصوت ضعيف جداً — اتأكد إن المايك مش مكتوم وقريب منك.
            </p>
          )}
        </div>
      )}

      {/* Auto-saved draft recovery prompt */}
      {state === 'idle' && recoverableDraft && !requesting && (
        <div className="mt-3 flex flex-col gap-2 rounded-lg border border-indigo-200 bg-indigo-50/80 px-3 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between dark:border-indigo-800/70 dark:bg-indigo-950/40">
          <div className="text-indigo-900 dark:text-indigo-200">
            <p className="font-bold">
              لقينا مسودة تسجيل غير محفوظة ({formatTime(recoverableDraft.elapsedSec || 0)})
            </p>
            <p className="mt-0.5 opacity-80">
              تقدر تسترجعها وتكمّل رفعها من غير ما تعيد التسجيل.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={restoreDraft}
              className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 font-bold text-white transition hover:bg-indigo-700"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              استرجاع التسجيل
            </button>
            <button
              type="button"
              onClick={discardDraft}
              className="inline-flex min-h-[36px] cursor-pointer items-center rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-bold text-slate-600 transition hover:text-rose-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
            >
              حذف
            </button>
          </div>
        </div>
      )}

      {previewUrl && state === 'stopped' && (
        <audio
          controls
          src={previewUrl}
          className="mt-3 h-10 w-full"
        />
      )}

      {state === 'idle' && !error && !requesting && permState === 'denied' && (
        <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-200">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <p>
            صلاحية المايكروفون محظورة حالياً من المتصفح. افتح أيقونة القفل/الإعدادات بجانب رابط الموقع، فعّل المايكروفون، وبعدها دوس «ابدأ التسجيل».
          </p>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="mt-3 flex flex-col gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs font-semibold text-rose-700 sm:flex-row sm:items-center sm:justify-between dark:border-rose-800/70 dark:bg-rose-950/40 dark:text-rose-300"
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <p>{error}</p>
          </div>
          {state === 'idle' && (
            <button
              type="button"
              disabled={disabled || requesting}
              onClick={startRecording}
              className="inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-bold text-white transition hover:bg-rose-700 disabled:opacity-60"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              جرّب تاني
            </button>
          )}
        </div>
      )}
    </div>
  );
}
