import { useEffect, useRef, useState } from 'react';
import { Mic, Pause, Play, Square, Trash2 } from 'lucide-react';
import { formatTime } from '../lib/pdf';

interface VoiceRecorderProps {
  onRecorded: (file: File) => void;
  disabled?: boolean;
}

type RecordState = 'idle' | 'recording' | 'paused' | 'stopped';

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

export function VoiceRecorder({ onRecorded, disabled }: VoiceRecorderProps) {
  const [state, setState] = useState<RecordState>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const previewUrlRef = useRef<string | null>(null);

  const stopTimer = () => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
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
    return () => {
      stopTimer();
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

  async function startRecording() {
    setError('');
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      setError('متصفحك مش بيدعم التسجيل المباشر. ارفع ملف صوت أو فيديو من جهازك.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];
      clearPreview();

      const mimeType = pickAudioMime();
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      recorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = () => {
        stopTimer();
        stopTracks();
        const type = recorder.mimeType || mimeType || 'audio/webm';
        const blob = new Blob(chunksRef.current, { type });
        if (blob.size < 1024) {
          setState('idle');
          setElapsed(0);
          setError('التسجيل قصير جداً، جرّب تسجل ثانية أو أكتر.');
          return;
        }
        const ext = type.includes('mp4')
          ? 'm4a'
          : type.includes('ogg')
          ? 'ogg'
          : 'webm';
        const stamp = new Date()
          .toISOString()
          .slice(0, 16)
          .replace('T', '-')
          .replace(':', '-');
        const file = new File([blob], `recording-${stamp}.${ext}`, { type });
        const url = URL.createObjectURL(blob);
        previewUrlRef.current = url;
        setPreviewUrl(url);
        setState('stopped');
        onRecorded(file);
      };

      recorder.start(1000);
      setElapsed(0);
      setState('recording');
      timerRef.current = window.setInterval(() => {
        setElapsed((s) => s + 1);
      }, 1000);
    } catch (err) {
      stopTracks();
      const name = (err as { name?: string })?.name || '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setError('لازم تسمح للموقع باستخدام المايكروفون من إعدادات المتصفح.');
      } else {
        setError('ما قدرتش أوصل للمايكروفون. اتأكد إنه شغال وموصل.');
      }
    }
  }

  function togglePause() {
    const rec = recorderRef.current;
    if (!rec) return;
    if (rec.state === 'recording') {
      rec.pause();
      stopTimer();
      setState('paused');
    } else if (rec.state === 'paused') {
      rec.resume();
      setState('recording');
      timerRef.current = window.setInterval(() => {
        setElapsed((s) => s + 1);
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
    stopTracks();
    clearPreview();
    chunksRef.current = [];
    setElapsed(0);
    setState('idle');
    setError('');
  }

  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-700/80 dark:bg-slate-800/40">
      <div className="flex flex-col items-center gap-3 text-center sm:flex-row sm:justify-between sm:text-right">
        <div className="flex items-center gap-3">
          <div
            className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl transition ${
              state === 'recording'
                ? 'bg-rose-600 text-white'
                : 'bg-indigo-600 text-white'
            }`}
          >
            <Mic className="h-5 w-5" />
          </div>
          <div>
            <p className="text-sm font-bold text-slate-900 dark:text-slate-100">
              {state === 'idle' && 'تسجيل صوتي مباشر'}
              {state === 'recording' && 'جاري التسجيل الآن'}
              {state === 'paused' && 'التسجيل متوقف مؤقتاً'}
              {state === 'stopped' && 'التسجيل جاهز للاستخراج'}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {state === 'idle' ? (
                'سجّل المحاضرة أو ملاحظتك مباشرة من المايك'
              ) : (
                <span className="font-num font-medium text-slate-700 dark:text-slate-200">
                  {formatTime(elapsed)}
                </span>
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-2">
          {state === 'idle' && (
            <button
              type="button"
              disabled={disabled}
              onClick={startRecording}
              className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2 text-sm font-bold text-white transition hover:bg-indigo-700 disabled:opacity-50"
            >
              <Mic className="h-4 w-4" />
              ابدأ التسجيل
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

      {previewUrl && state === 'stopped' && (
        <audio
          controls
          src={previewUrl}
          className="mt-3 h-10 w-full"
        />
      )}

      {error && (
        <p className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700 dark:bg-rose-950/40 dark:text-rose-300">
          {error}
        </p>
      )}
    </div>
  );
}
