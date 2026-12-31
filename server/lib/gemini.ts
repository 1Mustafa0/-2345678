import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { sliceSubChunks, type AudioChunk } from './audio.ts';
import type { VideoSlideFrame } from './videoSlides.ts';
import type {
  AnalyzedSegment,
  ChunkTiming,
  Flashcard,
  LectureLanguage,
  McqQuestion,
  PptSlideAsset,
  SectionMode,
  SegmentKind,
  SlideSummary,
  StudyKit,
  TranscriptSegment,
} from '../../src/types/lecture.ts';

const RAW_MODEL = (process.env.GEMINI_MODEL || '').trim();
export const GEMINI_MODEL = /^gemini-[a-z0-9.\-]{2,60}$/i.test(RAW_MODEL)
  ? RAW_MODEL
  : 'gemini-3.5-flash-lite';

const RAW_TRANSCRIBE_MODEL = (process.env.TRANSCRIBE_MODEL || '').trim();
export const TRANSCRIBE_MODEL = /^gemini-[a-z0-9.\-]{2,60}$/i.test(RAW_TRANSCRIBE_MODEL)
  ? RAW_TRANSCRIBE_MODEL
  : GEMINI_MODEL;

const MODEL_POOL = Array.from(new Set([GEMINI_MODEL, 'gemini-3.5-flash-lite', 'gemini-helium']));
const QA_MODEL_POOL = Array.from(
  new Set(['gemini-3.5-flash-lite', 'gemini-helium', GEMINI_MODEL])
);
const TRANSCRIBE_MODEL_POOL = Array.from(
  new Set([TRANSCRIBE_MODEL, GEMINI_MODEL, 'gemini-3.5-flash-lite', 'gemini-helium'])
);
const ATTEMPT_TIMEOUT_MS = 45000;
const ANALYSIS_TIMEOUT_MS = 70000;
const TRANSCRIBE_TIMEOUT_MS = 50000;

function computeTranscribeTimeoutMs(chunkDurationSec: number): number {
  if (!Number.isFinite(chunkDurationSec) || chunkDurationSec <= 0) return TRANSCRIBE_TIMEOUT_MS;
  if (chunkDurationSec <= 60) return 28000;
  if (chunkDurationSec <= 180) return 38000;
  if (chunkDurationSec <= 300) return 52000;
  return 65000;
}

const TRANSCRIBE_CONCURRENCY = 3;
const ANALYSIS_BATCH_SIZE = 85;
const ANALYSIS_CONTEXT_SIZE = 18;
const AUDIO_TOPIC_BATCH_SIZE = 140;
const SUMMARY_BATCH_SIZE = 10;
const SUMMARY_BATCH_CHAR_BUDGET = 26000;
const SUMMARY_CONCURRENCY = 2;

let rateLimitUntilMs = 0;
let globalRateLimitBackoffUntilMs = 0;
const recent429Timestamps: number[] = [];
const RATE_LIMIT_WINDOW_MS = 5 * 60_000;
const modelCooldownUntilMs = new Map<string, number>();

function recordRateLimitHit(): number {
  const now = Date.now();
  recent429Timestamps.push(now);
  while (recent429Timestamps.length > 0 && now - recent429Timestamps[0] > RATE_LIMIT_WINDOW_MS) {
    recent429Timestamps.shift();
  }
  return recent429Timestamps.length;
}

function getRecent429Count(): number {
  const now = Date.now();
  while (recent429Timestamps.length > 0 && now - recent429Timestamps[0] > RATE_LIMIT_WINDOW_MS) {
    recent429Timestamps.shift();
  }
  return recent429Timestamps.length;
}

/**
 * Gemini free-tier daily quotas reset at midnight Pacific time (~08:00 UTC in winter / 07:00 UTC in DST).
 * Compute the next upcoming 08:00 UTC boundary for a realistic user-facing return time.
 */
export function nextQuotaResetMs(): number {
  const now = new Date();
  const next = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 8, 0, 0, 0)
  );
  if (next.getTime() <= now.getTime() + 60_000) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return next.getTime();
}

function markModelCooldown(model: string, durationMs: number): void {
  const until = Date.now() + Math.max(2000, durationMs);
  const prev = modelCooldownUntilMs.get(model) || 0;
  if (until > prev) modelCooldownUntilMs.set(model, until);
}

function pickHealthyModel(
  pool: string[],
  startIdx: number,
  excludeModels?: ReadonlySet<string>
): { model: string; idx: number } {
  const now = Date.now();
  // First pass: prefer a healthy model that has NOT been excluded/timed out in this call.
  for (let offset = 0; offset < pool.length; offset++) {
    const idx = (startIdx + offset) % pool.length;
    const candidate = pool[idx];
    if (excludeModels?.has(candidate)) continue;
    if ((modelCooldownUntilMs.get(candidate) || 0) <= now) {
      return { model: candidate, idx };
    }
  }
  // Second pass: prefer ANY model not yet excluded/timed out in this call (even if briefly cooling).
  if (excludeModels && excludeModels.size > 0) {
    let bestNonExcludedIdx = -1;
    let bestNonExcludedUntil = Infinity;
    for (let offset = 0; offset < pool.length; offset++) {
      const idx = (startIdx + offset) % pool.length;
      const candidate = pool[idx];
      if (excludeModels.has(candidate)) continue;
      const until = modelCooldownUntilMs.get(candidate) || 0;
      if (until < bestNonExcludedUntil) {
        bestNonExcludedUntil = until;
        bestNonExcludedIdx = idx;
      }
    }
    if (bestNonExcludedIdx >= 0) {
      return { model: pool[bestNonExcludedIdx], idx: bestNonExcludedIdx };
    }
  }
  // Third pass: any healthy model in the pool.
  for (let offset = 0; offset < pool.length; offset++) {
    const idx = (startIdx + offset) % pool.length;
    const candidate = pool[idx];
    if ((modelCooldownUntilMs.get(candidate) || 0) <= now) {
      return { model: candidate, idx };
    }
  }
  // All models cooling down: pick the one whose cooldown expires earliest.
  let bestIdx = startIdx % pool.length;
  let bestUntil = modelCooldownUntilMs.get(pool[bestIdx]) || 0;
  for (let i = 0; i < pool.length; i++) {
    const until = modelCooldownUntilMs.get(pool[i]) || 0;
    if (until < bestUntil) {
      bestUntil = until;
      bestIdx = i;
    }
  }
  return { model: pool[bestIdx], idx: bestIdx };
}
let transcribeDisabledUntilMs = 0;

export interface CallMetricsCollector {
  retries: number;
  rateLimits429: number;
  timeouts: number;
  models: Record<string, number>;
  lastModel: string;
}

const metricsStorage = new AsyncLocalStorage<CallMetricsCollector>();

export function createCallMetrics(): CallMetricsCollector {
  return { retries: 0, rateLimits429: 0, timeouts: 0, models: {}, lastModel: '' };
}

export function mergeCallMetrics(target: CallMetricsCollector, source: CallMetricsCollector): void {
  target.retries += source.retries;
  target.rateLimits429 += source.rateLimits429;
  target.timeouts += source.timeouts;
  for (const [m, count] of Object.entries(source.models)) {
    target.models[m] = (target.models[m] || 0) + count;
  }
  if (source.lastModel) target.lastModel = source.lastModel;
}

export function runWithMetrics<T>(
  collector: CallMetricsCollector,
  fn: () => Promise<T>
): Promise<T> {
  return metricsStorage.run(collector, fn);
}

export function isGlobalRateLimited(): boolean {
  return Date.now() < globalRateLimitBackoffUntilMs;
}

export function triggerRateLimitBackoff(durationMs = 90_000): void {
  const target = Date.now() + Math.max(1000, durationMs);
  if (target > globalRateLimitBackoffUntilMs) {
    globalRateLimitBackoffUntilMs = target;
  }
}

export function resetRateLimitBackoffForTest(): void {
  rateLimitUntilMs = 0;
  globalRateLimitBackoffUntilMs = 0;
  recent429Timestamps.length = 0;
}

function fastThinkingLevel(model = GEMINI_MODEL): 'minimal' | 'low' {
  // gemini-helium and flash-lite support "minimal" for lowest latency; gemini-4-* require >= "low".
  return /helium|flash-lite/i.test(model) ? 'minimal' : 'low';
}

function isRateLimitError(err: unknown): boolean {
  const e = err as { message?: string; status?: number };
  const msg = String(e?.message || err);
  return /429|RESOURCE_EXHAUSTED|quota/i.test(msg) || e?.status === 429;
}

function isOverloadedError(err: unknown): boolean {
  const e = err as { message?: string; status?: number };
  const msg = String(e?.message || err);
  return /503|UNAVAILABLE|high demand|overloaded|REQUEST_TIMEOUT/i.test(msg) || e?.status === 503;
}

function withAttemptTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`REQUEST_TIMEOUT after ${Math.round(ms / 1000)}s`)),
      ms
    );
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function parseRetryDelayMs(err: unknown): number | null {
  const msg = String((err as { message?: string })?.message || err);
  const m = msg.match(/retry\s*(?:in|after|delay)?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*s/i);
  if (m) {
    const sec = parseFloat(m[1]);
    if (Number.isFinite(sec) && sec > 0 && sec <= 120) {
      return Math.round(sec * 1000) + 500;
    }
  }
  return null;
}

function createAbortError(): Error {
  const err = new Error('__JOB_ABORTED__');
  err.name = 'AbortError';
  return err;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitForRateLimitGate(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw createAbortError();
  const waitMs = rateLimitUntilMs - Date.now();
  if (waitMs > 0) {
    await sleepAbortable(waitMs, signal);
  }
}

function pushRateLimitCooldown(ms: number): void {
  const target = Date.now() + Math.min(Math.max(ms, 1500), 45000);
  if (target > rateLimitUntilMs) {
    rateLimitUntilMs = target;
  }
  // Drop concurrency to 1 briefly (30s instead of 90s) so long lectures recover quickly.
  triggerRateLimitBackoff(30_000);
}

let cachedClient: GoogleGenAI | null = null;
let cachedAudioClient: GoogleGenAI | null = null;
let cachedKey: string | undefined;

function getClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'مفتاح Gemini مش متظبّط. ضيف GEMINI_API_KEY من قائمة Settings > Secrets.'
    );
  }
  if (!cachedClient || cachedKey !== apiKey) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedAudioClient = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedKey = apiKey;
  }
  return cachedClient;
}

function getAudioClient(): GoogleGenAI {
  getClient();
  return cachedAudioClient!;
}

export function explainGeminiError(err: unknown): string {
  const e = err as { message?: string; status?: number };
  const m = String(e?.message || err);
  if (
    /API key|API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED/i.test(m) ||
    e?.status === 401 ||
    e?.status === 403
  ) {
    return 'مفتاح Gemini مش صالح أو مالوش صلاحية. راجعه في قائمة Settings > Secrets.';
  }
  if (/429|RESOURCE_EXHAUSTED|quota/i.test(m) || e?.status === 429) {
    if (/per day|daily/i.test(m)) {
      return 'خلص الحد اليومي المجاني للموديل عند Gemini النهاردة (25 طلب/يوم). كل الأجزاء اللي خلصت محفوظة بأمان — تقدر تكمل لما يتجدد الحد أو تستخدم مفتاح مدفوع من Settings > Secrets.';
    }
    return 'خلص حد الاستخدام المجاني عند Gemini مؤقتاً (quota). الأجزاء اللي خلصت محفوظة — استنى دقيقة واضغط إعادة المحاولة، أو استخدم مفتاح مدفوع من Settings > Secrets.';
  }
  if (/503|UNAVAILABLE|high demand|overloaded|REQUEST_TIMEOUT/i.test(m) || e?.status === 503) {
    return 'سيرفرات Gemini بطيئة أو عليها ضغط عالي مؤقتاً. الأجزاء اللي خلصت محفوظة — اضغط إعادة المحاولة بعد ثواني وهتكمل من مكان ما وقفت.';
  }
  if (/fetch failed|ENOTFOUND|ECONN|ETIMEDOUT/i.test(m)) {
    return 'مقدرتش أوصل لسيرفر Gemini (مشكلة اتصال بالإنترنت).';
  }
  return m;
}

export interface RateLimitWaitInfo {
  waitSec: number;
  untilMs: number;
  model: string;
}

async function withRetry<T>(
  fn: (model: string) => Promise<T>,
  tries = 5,
  timeoutMs = ATTEMPT_TIMEOUT_MS,
  pool: string[] = MODEL_POOL,
  signal?: AbortSignal,
  onRateLimitWait?: (info: RateLimitWaitInfo) => Promise<void> | void
): Promise<T> {
  const activePool = pool.length ? pool : MODEL_POOL;
  const collector = metricsStorage.getStore();
  let last: unknown;
  let modelIdx = 0;
  const timedOutModels = new Set<string>();

  const getEarliestCooldownUntil = () => {
    let earliest = Infinity;
    for (const m of activePool) {
      const until = modelCooldownUntilMs.get(m) || 0;
      if (until < earliest) earliest = until;
    }
    return Number.isFinite(earliest) ? earliest : 0;
  };

  for (let i = 0; i < tries; i++) {
    if (signal?.aborted) throw createAbortError();
    const now = Date.now();
    const allModelsCooling = activePool.every((m) => (modelCooldownUntilMs.get(m) || 0) > now);
    const hasUntriedModel = activePool.some((m) => !timedOutModels.has(m));
    if (allModelsCooling && !hasUntriedModel) {
      const earliestUntil = getEarliestCooldownUntil();
      const waitMs = Math.max(0, Math.min(earliestUntil - now, 60_000));
      if (waitMs >= 1500) {
        const waitSec = Math.ceil(waitMs / 1000);
        const targetUntil = now + waitMs;
        await Promise.resolve(
          onRateLimitWait?.({ waitSec, untilMs: targetUntil, model: activePool[0] || '' })
        ).catch(() => {});
        await sleepAbortable(waitMs, signal);
        await Promise.resolve(
          onRateLimitWait?.({ waitSec: 0, untilMs: 0, model: activePool[0] || '' })
        ).catch(() => {});
      }
    }
    const picked = pickHealthyModel(activePool, modelIdx, timedOutModels);
    const activeModel = picked.model;
    modelIdx = picked.idx;
    try {
      const value = await withAttemptTimeout(fn(activeModel), timeoutMs);
      if (signal?.aborted) throw createAbortError();
      modelCooldownUntilMs.delete(activeModel);
      if (collector) {
        collector.models[activeModel] = (collector.models[activeModel] || 0) + 1;
        collector.lastModel = activeModel;
      }
      return value;
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.message === '__JOB_ABORTED__')) {
        throw createAbortError();
      }
      last = err;
      const e = err as { message?: string; status?: number };
      const msg = String(e?.message || err);
      const isTimeout = /REQUEST_TIMEOUT/i.test(msg);
      const isRateLimit = isRateLimitError(err);
      const isDailyQuotaExhausted =
        isRateLimit && /per day|daily|quota exceeded.*day|limit:\s*0\b/i.test(msg);
      if (collector) {
        if (isTimeout) collector.timeouts += 1;
        if (isRateLimit) collector.rateLimits429 += 1;
      }
      if (isDailyQuotaExhausted) {
        recordRateLimitHit();
        // Put the exhausted model on a long cooldown so subsequent chunks skip it immediately.
        markModelCooldown(activeModel, 30 * 60_000);
        const hasFallbackHealthy = activePool.some(
          (m) => m !== activeModel && (modelCooldownUntilMs.get(m) || 0) <= Date.now()
        );
        if (hasFallbackHealthy && i < tries - 1) {
          if (collector) collector.retries += 1;
          triggerRateLimitBackoff(60_000);
          modelIdx = (modelIdx + 1) % activePool.length;
          console.warn(
            `[retry] daily quota exhausted on ${activeModel}; switching immediately to fallback model`
          );
          continue;
        }
        // All models exhausted daily quota: report exact upcoming daily reset timestamp.
        const resetAt = nextQuotaResetMs();
        const resetWaitSec = Math.max(60, Math.ceil((resetAt - Date.now()) / 1000));
        await Promise.resolve(
          onRateLimitWait?.({ waitSec: resetWaitSec, untilMs: resetAt, model: activeModel })
        ).catch(() => {});
        break;
      }
      const isNonRetryable =
        /API key|API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED|INVALID_ARGUMENT/i.test(msg) ||
        e?.status === 400 ||
        e?.status === 401 ||
        e?.status === 403 ||
        e?.status === 404;
      if (isNonRetryable || i === tries - 1) {
        break;
      }
      if (collector) collector.retries += 1;
      if (isTimeout) {
        // Record this model as timed out for THIS call and switch IMMEDIATELY (zero sleep)
        // to an untried fallback model — never double-bumping modelIdx back onto the same model.
        timedOutModels.add(activeModel);
        markModelCooldown(activeModel, 45_000);
        const fallbackCandidate = activePool.find((m) => !timedOutModels.has(m));
        if (fallbackCandidate) {
          modelIdx = activePool.indexOf(fallbackCandidate);
          console.warn(
            `[retry] timeout after ${Math.round(timeoutMs / 1000)}s on ${activeModel}; switching immediately to fallback ${fallbackCandidate}`
          );
          continue;
        }
        // All distinct models in the pool have already timed out once; reset exclusion for one last attempt with a short jittered pause.
        timedOutModels.clear();
        modelIdx = (modelIdx + 1) % activePool.length;
        const delayMs = 700 + Math.floor(Math.random() * 350);
        console.warn(
          `[retry] all models timed out for this call (last=${activeModel}); retrying ${activePool[modelIdx]} after ${delayMs}ms`
        );
        await sleepAbortable(delayMs, signal);
        continue;
      }
      const isOverloaded = isOverloadedError(err);
      if (isRateLimit || isOverloaded) {
        modelIdx = (modelIdx + 1) % activePool.length;
        const suggested = isRateLimit ? parseRetryDelayMs(err) : null;
        const fallbackWait = isOverloaded
          ? Math.min(5000, Math.round(700 * Math.pow(1.5, i)))
          : Math.min(20000, Math.round(2500 * Math.pow(1.5, i)));
        const delayMs = (suggested ?? fallbackWait) + Math.floor(Math.random() * 350);
        if (isRateLimit) {
          const hits = recordRateLimitHit();
          // Escalate global backoff when 429s repeat so concurrency steps down cleanly.
          const backoffMs = Math.min(180_000, 30_000 * Math.pow(2, Math.max(0, Math.min(hits - 1, 3))));
          triggerRateLimitBackoff(backoffMs);
          // Keep the rate-limited model cooled down long enough that the next chunk stays on the fallback.
          markModelCooldown(activeModel, Math.max(delayMs, 30_000));
          const nextHealthy = activePool.some(
            (m) => m !== activeModel && (modelCooldownUntilMs.get(m) || 0) <= Date.now()
          );
          if (nextHealthy) {
            // Switch immediately to the healthy fallback model with zero sleep.
            console.warn(
              `[retry] 429 (#${hits} in 5m) on ${activeModel}; switching immediately to fallback model (backoff ${Math.round(backoffMs / 1000)}s)`
            );
            continue;
          }
          // Every model in the pool is cooling down: wait until the earliest one recovers (cap 90s per step).
          pushRateLimitCooldown(delayMs);
          const earliestUntil = getEarliestCooldownUntil();
          const waitMs = Math.max(1500, Math.min(earliestUntil - Date.now(), 90_000));
          const waitSec = Math.ceil(waitMs / 1000);
          await Promise.resolve(
            onRateLimitWait?.({ waitSec, untilMs: Date.now() + waitMs, model: activeModel })
          ).catch(() => {});
          await sleepAbortable(waitMs, signal);
          await Promise.resolve(
            onRateLimitWait?.({ waitSec: 0, untilMs: 0, model: activeModel })
          ).catch(() => {});
        } else {
          if (isOverloaded) markModelCooldown(activeModel, 20_000);
          await sleepAbortable(delayMs, signal);
        }
      } else {
        const delayMs = Math.round(900 * Math.pow(1.4, i)) + Math.floor(Math.random() * 300);
        await sleepAbortable(delayMs, signal);
      }
    }
  }
  throw new Error(explainGeminiError(last));
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal
): Promise<R[]> {
  if (!items.length) return [];
  if (signal?.aborted) throw createAbortError();
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let activeCount = 0;
  let settledCount = 0;
  let firstError: unknown = null;
  let hasError = false;

  const getEffectiveLimit = () => {
    const base = Math.max(1, limit);
    const hits = getRecent429Count();
    if (isGlobalRateLimited() || hits >= 2) return 1;
    if (hits === 1) return Math.min(base, 2);
    return base;
  };

  return new Promise<R[]>((resolve, reject) => {
    const onAbort = () => {
      if (!hasError) {
        hasError = true;
        firstError = createAbortError();
      }
      if (activeCount === 0) reject(firstError);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const launchNext = () => {
      if (hasError || signal?.aborted) {
        if (!hasError && signal?.aborted) {
          hasError = true;
          firstError = createAbortError();
        }
        if (activeCount === 0) {
          signal?.removeEventListener('abort', onAbort);
          reject(firstError);
        }
        return;
      }
      if (settledCount === items.length) {
        signal?.removeEventListener('abort', onAbort);
        resolve(results);
        return;
      }
      // Dynamically drop concurrency to 1 immediately when a 429 occurs; never raise during backoff.
      while (activeCount < getEffectiveLimit() && nextIndex < items.length) {
        const current = nextIndex++;
        activeCount += 1;
        Promise.resolve()
          .then(() => worker(items[current], current))
          .then(
            (val) => {
              results[current] = val;
              activeCount -= 1;
              settledCount += 1;
              launchNext();
            },
            (err) => {
              activeCount -= 1;
              if (!hasError) {
                hasError = true;
                firstError = err;
              }
              if (activeCount === 0) reject(firstError);
            }
          );
      }
    };
    launchNext();
  });
}

function parseJsonResponse<T>(text: string | undefined): T {
  const raw = String(text || '{}').trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  try {
    return JSON.parse(candidate) as T;
  } catch {
    const objMatch = candidate.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
    if (objMatch) {
      return JSON.parse(objMatch[1]) as T;
    }
    throw new Error('استجابة النموذج مش بصيغة JSON صالحة');
  }
}

function parseTime(v: string | number): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const cleaned = String(v || '').trim();
  if (!cleaned) return null;
  const parts = cleaned.split(':').map(Number);
  if (!parts.length || parts.length > 3 || parts.some((x) => !Number.isFinite(x) || x < 0)) {
    return null;
  }
  return parts.reduce((acc, x) => acc * 60 + x, 0);
}

const NOISE_ONLY_RE =
  /^[\s[\]()*._\-–—]*(?:music|silence|applause|laughter|cough|noise|inaudible|background noise|موسيقى|صمت|تصفيق|ضحك|ضوضاء|غير واضح|كحة)[\s[\]()*._\-–—]*$/i;

function normalizeForDup(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function cleanTranscriptText(raw: string): string {
  return String(raw || '')
    .replace(/\[(?:music|silence|applause|noise|laughter|cough|موسيقى|صمت|تصفيق|ضوضاء)\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

interface RawSegmentItem {
  start: string;
  text: string;
  unclear?: boolean;
}

function shapeSegments(items: RawSegmentItem[] | undefined, length: number): TranscriptSegment[] {
  const rows: { start: number; text: string; low: boolean }[] = [];
  let lastStart = 0;
  for (const it of items || []) {
    const text = cleanTranscriptText(it.text);
    const parsedStart = parseTime(it.start);
    if (!text || NOISE_ONLY_RE.test(text) || parsedStart === null) continue;
    const start = Math.min(Math.max(parsedStart, lastStart), Math.max(0, length - 0.5));
    lastStart = start;
    rows.push({ start, text, low: Boolean(it.unclear) });
  }
  const out: TranscriptSegment[] = [];
  let repeats = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const prev = out[out.length - 1];
    const sameNorm =
      prev && normalizeForDup(prev.text) !== '' && normalizeForDup(prev.text) === normalizeForDup(r.text);
    repeats = sameNorm ? repeats + 1 : 0;
    if (repeats >= 1) continue;
    const next = rows[i + 1] ? rows[i + 1].start : length;
    out.push({
      start: r.start,
      end: next > r.start ? next : r.start + 2,
      text: r.text,
      ...(r.low ? { low: true } : {}),
    });
  }
  return out;
}

const TRANSCRIBE_SCHEMA = {
  type: 'object',
  properties: {
    segments: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          start: {
            type: 'string',
            description: 'Exact start timestamp in MM:SS counted from 00:00 of this audio clip.',
          },
          text: {
            type: 'string',
            description: 'Verbatim transcribed phrase or sentence.',
          },
          unclear: {
            type: 'boolean',
            description: 'True only when genuinely unsure due to echo, noise, or distant mic.',
          },
        },
        required: ['start', 'text'],
      },
    },
  },
  required: ['segments'],
};

export function countGlossaryTerms(terms: string): number {
  const cleaned = String(terms || '').trim();
  if (!cleaned) return 0;
  return cleaned
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean).length;
}

export function buildPlainTranscriptionPrompt(
  language: LectureLanguage,
  terms: string,
  contextHint?: string,
  strictRetry = false
): string {
  const who =
    language === 'en'
      ? 'The professor speaks mostly English, with occasional Egyptian Arabic.'
      : language === 'ar'
      ? 'The professor speaks mostly Egyptian Arabic, with English technical terms.'
      : 'The professor speaks Egyptian Arabic mixed with English technical terms, often inside the same sentence.';
  return (
    `Transcribe this university lecture audio clip verbatim as plain text from the very FIRST spoken word to the very LAST spoken word. ` +
    `${who} ` +
    (contextHint ? `Lecture context: ${contextHint}. ` : '') +
    `CRITICAL RULES: ` +
    `(1) Transcribe EVERY spoken sentence completely in chronological order — NEVER summarize, skip middle sections, or stop early. ` +
    `(2) Keep ALL Arabic words in Arabic script (Egyptian dialect). ` +
    `(3) STRICTLY NO ARABIC TRANSLITERATION OF ENGLISH WORDS: write EVERY English word, technical/medical/scientific/anatomical/CS/engineering term, drug or disease name, acronym, software/library name, symbol, unit, and English phrase in EXACT English Latin letters — NEVER spell English words in Arabic letters! ` +
    `Examples: write "pregnancy" NOT "البريجنانسي" or "بريجنانسي", "lactation" NOT "اللاكتيشن", "patient" NOT "البيشنت", "teratogenicity" NOT "التيراتوجينيسيتي", "hepatic" NOT "هيباتيك", "renal" NOT "رينال", "fetus" NOT "فيتوس", "placenta" NOT "بلاسنتا", "trimester" NOT "ترايمستر", "antiepileptic" NOT "أنتي إبيليبتيك", "phenytoin" NOT "فينايتوين", "carbamazepine" NOT "كربامازيبين", "valproate" NOT "فالبروات", "gabapentin" NOT "جابابنتين", "GABA" NOT "جابا", "seizure" NOT "سيجر", "epilepsy" NOT "إبيليبسي", "sodium channel" NOT "صوديوم تشانل", "receptor" NOT "ريسبتور", "syndrome" NOT "سيندروم", "inflammation" NOT "إنفلاميشن", "pharmacokinetics" NOT "فارماكوكينتيكس", "mechanism of action" NOT "ميكانيزم أوف أكشن", "side effects" NOT "سايد إفكتس", "dose" NOT "دوز", "protein" NOT "بروتين", "database" NOT "داتابيز", "normalization" NOT "نورماليزيشن", "algorithm" NOT "ألجوريزم", "function" NOT "فانكشن", "API" NOT "إيه بي آي", "CPU" NOT "سي بي يو", "SQL" NOT "إس كيو إل", "error" NOT "إيرور". ` +
    `When the professor attaches an Arabic prefix like "الـ" or "و" or "في" or "بـ" before ANY English word, keep the English word in Latin letters (e.g., "الـ pregnancy", "الـ lactation", "الـ database", "في الـ normalization", "الـ receptor بتاع", "الـ sodium channel"). Also keep everyday spoken English ordinals, quantifiers, and modifiers in Latin letters — especially right next to another English word (e.g., "الـ first trimester", "الـ second trimester", "و second و third", "more complaints", "higher risk", "mild أو severe symptoms", "early و late stage", "low dose", "high dose"). Keep genuine Arabic equivalents (أول، تاني، أكتر، أقل، لو بمعنى if) in Arabic script. NEVER omit, translate, or blank out English words! ` +
    `(4) Add natural sentence punctuation (. ? ! ؟) between ideas so segments align cleanly. ` +
    `(5) Skip silence, pauses, coughs, static, and room noise completely. Do NOT invent or repeat phrases during silence.` +
    (strictRetry
      ? ` IMPORTANT: A previous pass missed large portions of this clip. Listen carefully all the way to the end and capture every single spoken sentence verbatim.`
      : '') +
    (terms ? ` Expected vocabulary (use exact English spelling when spoken): ${terms}` : '')
  );
}

/**
 * Concise alternative prompt used for side-by-side benchmarking against
 * buildPlainTranscriptionPrompt without changing production defaults.
 */
export function buildShortTranscriptionPrompt(
  language: LectureLanguage,
  terms: string,
  contextHint?: string
): string {
  const langLine =
    language === 'en'
      ? 'Mostly English with occasional Egyptian Arabic.'
      : language === 'ar'
      ? 'Mostly Egyptian Arabic with English terms.'
      : 'Egyptian Arabic mixed with English terms.';
  return (
    `Verbatim lecture transcription (${langLine})` +
    (contextHint ? ` Topic: ${contextHint}.` : '') +
    ` Write Arabic words in Arabic script and EVERY English word/term/acronym strictly in English Latin letters (no Arabic transliteration, e.g. "الـ pregnancy" not "البريجنانسي").` +
    ` Punctuate sentences; skip silence.` +
    (terms ? ` Slide terms: ${terms}` : '')
  );
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function activeSpeechSeconds(chunk: AudioChunk): number {
  if (chunk.speechIntervals && chunk.speechIntervals.length > 0) {
    const sum = chunk.speechIntervals.reduce(
      (acc, iv) => acc + Math.max(0, iv.end - iv.start),
      0
    );
    if (sum > 0) return sum;
  }
  return Math.max(0, chunk.length);
}

function hasSevereRepetition(text: string): boolean {
  const words = text.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (words.length < 60) return false;
  const uniqueRatio = new Set(words).size / words.length;
  if (uniqueRatio < 0.2) return true;
  const grams = new Map<string, number>();
  for (let i = 0; i <= words.length - 4; i++) {
    const g = `${words[i]} ${words[i + 1]} ${words[i + 2]} ${words[i + 3]}`;
    const c = (grams.get(g) || 0) + 1;
    if (c >= 6) return true;
    grams.set(g, c);
  }
  return false;
}

function sampleEvenly<T>(items: T[], maxCount: number): T[] {
  if (items.length <= maxCount) return items;
  if (maxCount <= 1) return items.slice(0, maxCount);
  const out: T[] = [];
  const step = (items.length - 1) / (maxCount - 1);
  let lastIdx = -1;
  for (let i = 0; i < maxCount; i++) {
    const idx = Math.round(i * step);
    if (idx !== lastIdx && idx < items.length) {
      out.push(items[idx]);
      lastIdx = idx;
    }
  }
  return out;
}

function condenseTranscriptForSummary(transcript: string, maxChars = 12000): string {
  if (transcript.length <= maxChars) return transcript;
  // Preserve opening, all exam-emphasized [IMPORTANT] excerpts, and closing so long slides never lose their second half.
  const sentences = transcript
    .split(/(?<=[.?!؟!])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (sentences.length <= 4) {
    const head = transcript.slice(0, Math.floor(maxChars * 0.5));
    const tail = transcript.slice(-Math.floor(maxChars * 0.45));
    return `${head} [...] ${tail}`;
  }

  const headTarget = Math.floor(maxChars * 0.34);
  const tailTarget = Math.floor(maxChars * 0.34);
  const headParts: string[] = [];
  let headLen = 0;
  let headEndIdx = 0;
  for (let i = 0; i < sentences.length; i++) {
    const s = sentences[i];
    if (headLen + s.length > headTarget && headParts.length > 0) break;
    headParts.push(s);
    headLen += s.length + 1;
    headEndIdx = i + 1;
  }

  const tailParts: string[] = [];
  let tailLen = 0;
  let tailStartIdx = sentences.length;
  for (let i = sentences.length - 1; i >= headEndIdx; i--) {
    const s = sentences[i];
    if (tailLen + s.length > tailTarget && tailParts.length > 0) break;
    tailParts.unshift(s);
    tailLen += s.length + 1;
    tailStartIdx = i;
  }

  const midBudget = Math.max(0, maxChars - headLen - tailLen - 32);
  const middle = sentences.slice(headEndIdx, tailStartIdx);
  const midImportant = middle.filter((s) => s.includes('[IMPORTANT:'));
  const midPicked: string[] = [];
  let midLen = 0;
  for (const s of midImportant) {
    if (midLen + s.length > midBudget) break;
    midPicked.push(s);
    midLen += s.length + 1;
  }
  if (!midPicked.length && middle.length && midBudget > 200) {
    for (const s of sampleEvenly(middle, 6)) {
      if (midLen + s.length > midBudget) break;
      midPicked.push(s);
      midLen += s.length + 1;
    }
  }

  return [headParts.join(' '), midPicked.length ? `[...] ${midPicked.join(' ')} [...]` : '[...]', tailParts.join(' ')]
    .filter(Boolean)
    .join(' ');
}

// Map a fractional position inside total active speech onto real wall-clock time, skipping dead silences.
function mapSpeechTime(
  speechPos: number,
  intervals: { start: number; end: number }[]
): number {
  let rem = Math.max(0, speechPos);
  for (const iv of intervals) {
    const dur = Math.max(0, iv.end - iv.start);
    if (rem <= dur) return iv.start + rem;
    rem -= dur;
  }
  const last = intervals[intervals.length - 1];
  return last ? last.end : speechPos;
}

function splitPlainTextIntoSegments(
  rawText: string,
  offset: number,
  length: number,
  speechIntervals?: { start: number; end: number }[]
): TranscriptSegment[] {
  const cleaned = cleanTranscriptText(rawText);
  if (!cleaned || NOISE_ONLY_RE.test(cleaned)) return [];

  const rawSentences = cleaned
    .split(/(?<=[.?!؟!،])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const pieces: string[] = [];
  for (const sent of rawSentences) {
    const words = sent.split(/\s+/).filter(Boolean);
    if (words.length <= 20) {
      if (pieces.length > 0 && pieces[pieces.length - 1].split(/\s+/).length + words.length <= 16) {
        pieces[pieces.length - 1] = `${pieces[pieces.length - 1]} ${sent}`;
      } else {
        pieces.push(sent);
      }
    } else {
      for (let i = 0; i < words.length; i += 16) {
        pieces.push(words.slice(i, i + 16).join(' '));
      }
    }
  }

  const finalPieces = pieces.filter((p) => p && !NOISE_ONLY_RE.test(p));
  if (!finalPieces.length) return [];

  const safeLen = Math.max(1, length);
  const activeIntervals =
    speechIntervals && speechIntervals.length > 0
      ? speechIntervals.filter((iv) => iv.end > iv.start)
      : [{ start: 0, end: safeLen }];

  const totalActiveSec = activeIntervals.reduce((sum, iv) => sum + (iv.end - iv.start), 0) || safeLen;
  const weights = finalPieces.map((p) => Math.max(4, p.length));
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  let speechCursor = 0;
  let prevEndRel = 0;
  return finalPieces.map((text, idx) => {
    const shareSec = (weights[idx] / totalWeight) * totalActiveSec;
    const relStart = mapSpeechTime(speechCursor, activeIntervals);
    speechCursor += shareSec;
    const relEnd = mapSpeechTime(Math.min(totalActiveSec, speechCursor), activeIntervals);

    const start = Number((offset + relStart).toFixed(2));
    const end = Number(
      (offset + (relEnd > relStart ? relEnd : Math.min(safeLen, relStart + 1))).toFixed(2)
    );
    const gap = idx > 0 ? relStart - prevEndRel : relStart;
    prevEndRel = Math.max(relEnd, relStart + 0.5);

    const pauseBefore = gap >= 2.5 ? Number(gap.toFixed(1)) : undefined;
    return {
      start,
      end: end > start ? end : Number((start + 1).toFixed(2)),
      text,
      ...(pauseBefore ? { pauseBefore } : {}),
    };
  });
}

async function transcribeChunkFast(
  audioAi: GoogleGenAI,
  base64Audio: string,
  language: LectureLanguage,
  terms = '',
  chunkDurationSec = 0
): Promise<string> {
  if (Date.now() < transcribeDisabledUntilMs) {
    return '';
  }
  const vocabHint = terms ? ` Exact English vocabulary from the slides (keep spelling): ${terms.slice(0, 1200)}.` : '';
  const hint =
    language === 'en'
      ? `Transcribe this university lecture audio clip accurately in English Latin letters (keep any Arabic words in Arabic script; never transliterate English words into Arabic letters).${vocabHint}`
      : `Transcribe this Egyptian Arabic and English university lecture audio clip accurately. Keep Arabic words in Arabic script, and write ALL English words, technical/medical/scientific terms, and acronyms strictly in English Latin letters (NEVER transliterate English words into Arabic letters).${vocabHint}`;

  const collector = metricsStorage.getStore();
  try {
    const interaction = await withAttemptTimeout(
      audioAi.interactions.create({
        model: 'gemini-3.5-transcribe',
        input: [
          { type: 'audio', mime_type: 'audio/mp3', data: base64Audio },
          { type: 'text', text: hint },
        ],
        store: false,
      } as Parameters<typeof audioAi.interactions.create>[0]),
      computeTranscribeTimeoutMs(chunkDurationSec)
    );
    if (collector) {
      collector.models['gemini-3.5-transcribe'] =
        (collector.models['gemini-3.5-transcribe'] || 0) + 1;
      collector.lastModel = 'gemini-3.5-transcribe';
    }
    return String((interaction as { output_text?: string }).output_text || '').trim();
  } catch (err) {
    const msg = String((err as { message?: string })?.message || err);
    if (collector) {
      if (/REQUEST_TIMEOUT/i.test(msg)) collector.timeouts += 1;
      if (isRateLimitError(err)) collector.rateLimits429 += 1;
    }
    if (isRateLimitError(err)) {
      // Trip circuit breaker AND drop concurrency to 1 so remaining chunks don't amplify 429s
      const isDaily = /per day|daily/i.test(msg);
      transcribeDisabledUntilMs = Date.now() + (isDaily ? 60 * 60 * 1000 : 5 * 60 * 1000);
      triggerRateLimitBackoff(90_000);
    }
    throw err;
  }
}

function tokenizeOverlap(text: string): string[] {
  return normalizeForDup(text).split(/\s+/).filter(Boolean);
}

function tokenOverlapRatio(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let shared = 0;
  for (const t of setA) {
    if (setB.has(t)) shared++;
  }
  return shared / Math.min(setA.size, setB.size);
}

function findSuffixPrefixMatchLen(prevWords: string[], nextWords: string[], minWords = 4): number {
  const maxK = Math.min(prevWords.length, nextWords.length, 14);
  for (let k = maxK; k >= minWords; k--) {
    let ok = true;
    for (let j = 0; j < k; j++) {
      if (prevWords[prevWords.length - k + j] !== nextWords[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return k;
  }
  return 0;
}

/**
 * Stitches two chronologically adjacent chunk segment lists across an overlap boundary
 * without duplicating repeated phrases OR silently dropping newly spoken words.
 */
export function dedupeChunkBoundary(
  merged: TranscriptSegment[],
  incoming: TranscriptSegment[],
  overlapWindowSec = 14
): void {
  if (!incoming.length) return;
  const boundaryTime = merged.length > 0 ? merged[merged.length - 1].end : incoming[0].start;
  const tailWindowStart = boundaryTime - Math.max(8, overlapWindowSec);
  const headWindowEnd = incoming[0].start + Math.max(8, overlapWindowSec);

  for (const rawSeg of incoming) {
    const seg: TranscriptSegment = { ...rawSeg };
    const inOverlapZone = merged.length > 0 && seg.start <= headWindowEnd;

    if (inOverlapZone) {
      const segNorm = normalizeForDup(seg.text);
      const segTokens = tokenizeOverlap(seg.text);
      let skipSeg = false;

      // Compare against up to the last 6 segments inside the previous chunk's tail overlap window.
      const startLook = Math.max(0, merged.length - 6);
      for (let i = merged.length - 1; i >= startLook; i--) {
        const prev = merged[i];
        if (prev.end < tailWindowStart) break;
        const prevNorm = normalizeForDup(prev.text);
        if (!prevNorm || !segNorm) continue;

        if (prevNorm === segNorm) {
          skipSeg = true;
          break;
        }
        const prevTokens = tokenizeOverlap(prev.text);
        if (
          Math.min(prevTokens.length, segTokens.length) >= 3 &&
          tokenOverlapRatio(prevTokens, segTokens) >= 0.78
        ) {
          // If incoming segment is strictly longer (continuation), keep only the new suffix if possible; else drop duplicate.
          if (segTokens.length <= prevTokens.length + 1) {
            skipSeg = true;
            break;
          }
        }
      }

      if (skipSeg) continue;

      // Partial suffix-prefix phrase overlap (e.g. chunk A ends "في الحوض من قدام", chunk B starts "في الحوض من قدام بيظهر..."):
      // trim only the repeated leading words from chunk B's first segment.
      const last = merged[merged.length - 1];
      if (last && segTokens.length >= 4) {
        const lastTokens = tokenizeOverlap(last.text);
        const matchLen = findSuffixPrefixMatchLen(lastTokens, segTokens, 4);
        if (matchLen > 0) {
          const rawWords = seg.text.trim().split(/\s+/);
          if (rawWords.length > matchLen + 1) {
            seg.text = rawWords.slice(matchLen).join(' ');
          } else {
            continue;
          }
        }
      }
    }

    const prev = merged[merged.length - 1];
    if (prev && seg.start < prev.start) {
      seg.start = prev.start;
      if (seg.end <= seg.start) seg.end = Number((seg.start + 1).toFixed(2));
    }
    merged.push(seg);
  }
}

export async function transcribeChunks(
  chunks: AudioChunk[],
  options: {
    language: LectureLanguage;
    terms: string;
    contextHint?: string;
    signal?: AbortSignal;
    cachedByIndex?: Record<number, TranscriptSegment[]>;
    onChunkComplete?: (index: number, segments: TranscriptSegment[]) => Promise<void> | void;
    onChunkMetrics?: (metrics: ChunkTiming) => void;
    onProgress?: (completed: number, total: number) => Promise<void> | void;
    onRateLimitWait?: (info: RateLimitWaitInfo) => Promise<void> | void;
    onQualityEvent?: (evt: { retried?: boolean; healed?: boolean }) => void;
  }
): Promise<TranscriptSegment[]> {
  const ai = getClient();
  const audioAi = getAudioClient();
  const parentMetrics = metricsStorage.getStore();
  let completed = 0;
  let recoveryPass2Used = 0;
  let recoveryPass3Used = 0;
  const maxPass2Recoveries = chunks.length >= 16 ? 3 : chunks.length;
  const maxPass3Recoveries = chunks.length >= 16 ? 2 : chunks.length;

  // Keep burst concurrency capped at TRANSCRIBE_CONCURRENCY (3) to avoid initial 429/timeout spikes on wave 1.
  const initialConcurrency = isGlobalRateLimited() ? 1 : TRANSCRIBE_CONCURRENCY;
  const perChunkSegments = await mapWithConcurrency(
    chunks,
    initialConcurrency,
    async (chunk, index) => {
      const startSec = Number((chunk.offset || 0).toFixed(1));
      const endSec = Number(((chunk.offset || 0) + (chunk.length || 0)).toFixed(1));
      const cached = options.cachedByIndex?.[index];
      if (cached && cached.length > 0) {
        options.onChunkMetrics?.({
          index: index + 1,
          startSec,
          endSec,
          durationMs: 0,
          model: 'cached',
          mode: 'cached',
          retries: 0,
          rateLimits429: 0,
          timeouts: 0,
          words: cached.reduce((sum, s) => sum + countWords(s.text), 0),
        });
        completed += 1;
        if (options.signal?.aborted) throw createAbortError();
        if (options.onProgress) {
          await options.onProgress(completed, chunks.length);
        }
        return cached;
      }

      const activeSec = activeSpeechSeconds(chunk);
      // Skip chunks that are virtually pure silence (e.g. a 4-minute intermission/break).
      const silenceDur = (chunk.silences || []).reduce((sum, s) => sum + Math.max(0, s.end - s.start), 0);
      if (chunk.length >= 20 && silenceDur >= chunk.length * 0.96 && activeSec < 3) {
        options.onChunkMetrics?.({
          index: index + 1,
          startSec,
          endSec,
          durationMs: 0,
          model: 'silence-skip',
          mode: 'silence',
          retries: 0,
          rateLimits429: 0,
          timeouts: 0,
          words: 0,
        });
        if (options.onChunkComplete) {
          await options.onChunkComplete(index, []);
        }
        completed += 1;
        if (options.signal?.aborted) throw createAbortError();
        if (options.onProgress) {
          await options.onProgress(completed, chunks.length);
        }
        return [];
      }

      const chunkCollector = createCallMetrics();
      return runWithMetrics(chunkCollector, async () => {
      const data = (await fsp.readFile(chunk.file)).toString('base64');
      const termsCount = countGlossaryTerms(options.terms);
      const chunkStartMs = Date.now();
      let chunkModelUsed = '';
      let chunkMode: 'fast' | 'plain' | 'fast+fallback' = 'plain';
      let chunkRetried = false;
      let shaped: TranscriptSegment[] = [];

      // For English lectures, try gemini-3.5-transcribe first; otherwise use TRANSCRIBE_MODEL_POOL.
      const useFastTranscribe = options.language === 'en';
      if (useFastTranscribe) {
        try {
          const plain = await transcribeChunkFast(
            audioAi,
            data,
            options.language,
            options.terms,
            chunk.length
          );
          if (plain) {
            chunkModelUsed = 'gemini-3.5-transcribe';
            chunkMode = 'fast';
            shaped = splitPlainTextIntoSegments(
              plain,
              chunk.offset,
              chunk.length,
              chunk.speechIntervals
            );
          } else {
            chunkMode = 'fast+fallback';
          }
        } catch (fastErr) {
          if (options.signal?.aborted) throw createAbortError();
          chunkMode = 'fast+fallback';
          console.warn(
            `[transcribe] chunk ${index + 1}/${chunks.length} fast model=gemini-3.5-transcribe failed, falling back:`,
            fastErr instanceof Error ? fastErr.message : fastErr
          );
          shaped = [];
        }
      }

      // Pause-aware verbatim transcription preserving both Egyptian Arabic and English technical terms.
      const runPlainTranscribe = async (
        strictRetry: boolean,
        audioBase64 = data,
        tries = 3
      ): Promise<{ text: string; model: string }> => {
        const plainPrompt = buildPlainTranscriptionPrompt(
          options.language,
          options.terms,
          options.contextHint,
          strictRetry
        );
        return withRetry(
          async (model) => {
            const interaction = await ai.interactions.create({
              model,
              input: [
                { type: 'text', text: plainPrompt },
                { type: 'audio', mime_type: 'audio/mp3', data: audioBase64 },
              ],
              generation_config: { thinking_level: fastThinkingLevel(model) },
              store: false,
            });
            return { text: String(interaction.output_text || '').trim(), model };
          },
          tries,
          computeTranscribeTimeoutMs(chunk.length),
          TRANSCRIBE_MODEL_POOL,
          options.signal,
          options.onRateLimitWait
        );
      };

      const countSegmentWords = (segs: TranscriptSegment[]) =>
        segs.reduce((sum, s) => sum + countWords(s.text), 0);

      if (!shaped.length) {
        const res = await runPlainTranscribe(false, data, 3);
        chunkModelUsed = res.model;
        shaped = splitPlainTextIntoSegments(
          res.text,
          chunk.offset,
          chunk.length,
          chunk.speechIntervals
        );
      }

      // Completeness guard (Pass 2): skip during rate-limits or after cap on very long lectures to prevent quota storms.
      if (
        activeSec >= 45 &&
        !options.signal?.aborted &&
        !isGlobalRateLimited() &&
        recoveryPass2Used < maxPass2Recoveries
      ) {
        const curWords = countSegmentWords(shaped);
        const wpm = (curWords / activeSec) * 60;
        const curText = shaped.map((s) => s.text).join(' ');
        const tooSparseLongChunk = activeSec >= 120 && wpm < 65 && shaped.length < 10;
        if (wpm < 52 || tooSparseLongChunk || hasSevereRepetition(curText)) {
          recoveryPass2Used += 1;
          chunkRetried = true;
          options.onQualityEvent?.({ retried: true });
          try {
            const retryRes = await runPlainTranscribe(true, data, 1);
            const retryText = retryRes.text;
            const retrySegs = splitPlainTextIntoSegments(
              retryText,
              chunk.offset,
              chunk.length,
              chunk.speechIntervals
            );
            const retryWords = countSegmentWords(retrySegs);
            const retryBad = hasSevereRepetition(retryText);
            const curBad = hasSevereRepetition(curText);
            if (
              retrySegs.length > 0 &&
              !retryBad &&
              (curBad || retryWords > curWords * 1.12)
            ) {
              shaped = retrySegs;
              chunkModelUsed = retryRes.model;
              options.onQualityEvent?.({ healed: true });
            }
          } catch (retryErr) {
            if (options.signal?.aborted) throw createAbortError();
            console.warn(
              `[transcribe] chunk ${index + 1}/${chunks.length} pass2 retry failed:`,
              retryErr instanceof Error ? retryErr.message : retryErr
            );
          }
        }
      }

      // Auto-subdivide recovery (Pass 3): capped on very long lectures & skipped during rate-limits.
      if (
        activeSec >= 120 &&
        chunk.length >= 160 &&
        !options.signal?.aborted &&
        !isGlobalRateLimited() &&
        recoveryPass3Used < maxPass3Recoveries
      ) {
        const afterWords = countSegmentWords(shaped);
        const afterWpm = (afterWords / activeSec) * 60;
        const afterText = shaped.map((s) => s.text).join(' ');
        const afterBad = hasSevereRepetition(afterText);
        if (afterWpm < 48 || (afterWords < 120 && activeSec >= 150) || afterBad) {
          recoveryPass3Used += 1;
          chunkRetried = true;
          const subDir = path.join(path.dirname(chunk.file), `sub_${index}`);
          try {
            options.onQualityEvent?.({ retried: true });
            const [subA, subB] = await sliceSubChunks(chunk, subDir);
            const [bufA, bufB] = await Promise.all([
              fsp.readFile(subA.file),
              fsp.readFile(subB.file),
            ]);
            const [resA, resB] = isGlobalRateLimited()
              ? [
                  await runPlainTranscribe(true, bufA.toString('base64'), 2),
                  await runPlainTranscribe(true, bufB.toString('base64'), 2),
                ]
              : await Promise.all([
                  runPlainTranscribe(true, bufA.toString('base64'), 2),
                  runPlainTranscribe(true, bufB.toString('base64'), 2),
                ]);
            const segsA = splitPlainTextIntoSegments(
              resA.text,
              subA.offset,
              subA.length,
              subA.speechIntervals
            );
            const segsB = splitPlainTextIntoSegments(
              resB.text,
              subB.offset,
              subB.length,
              subB.speechIntervals
            );
            const stitched: TranscriptSegment[] = [];
            dedupeChunkBoundary(stitched, segsA, 10);
            dedupeChunkBoundary(stitched, segsB, Math.max(8, (subB.overlapStart || 2.5) * 2 + 4));
            const stitchedWords = countSegmentWords(stitched);
            const stitchedText = stitched.map((s) => s.text).join(' ');
            const stitchedBad = hasSevereRepetition(stitchedText);
            if (
              stitched.length > 0 &&
              !stitchedBad &&
              (afterBad || stitchedWords > afterWords * 1.12)
            ) {
              shaped = stitched;
              chunkModelUsed = `${resA.model}+${resB.model}`;
              options.onQualityEvent?.({ healed: true });
            }
          } catch (subErr) {
            if (options.signal?.aborted) throw createAbortError();
            console.warn(
              `[transcribe] chunk ${index + 1}/${chunks.length} pass3 subdivide failed:`,
              subErr instanceof Error ? subErr.message : subErr
            );
          } finally {
            await fsp.rm(subDir, { recursive: true, force: true }).catch(() => {});
          }
        }
      }

      const chunkDurationMs = Date.now() - chunkStartMs;
      const chunkWords = countSegmentWords(shaped);
      if (parentMetrics) mergeCallMetrics(parentMetrics, chunkCollector);
      options.onChunkMetrics?.({
        index: index + 1,
        startSec,
        endSec,
        durationMs: chunkDurationMs,
        model: chunkModelUsed || chunkCollector.lastModel || 'none',
        mode: chunkMode,
        retries: chunkCollector.retries,
        rateLimits429: chunkCollector.rateLimits429,
        timeouts: chunkCollector.timeouts,
        words: chunkWords,
        ...(chunkRetried ? { qualityRetried: true } : {}),
      });

      console.log(
        `[transcribe] chunk=${index + 1}/${chunks.length} model=${chunkModelUsed || 'none'} mode=${chunkMode} lang=${options.language} terms=${termsCount} termsChars=${options.terms.length} words=${chunkWords} retried=${chunkRetried} retries=${chunkCollector.retries} r429=${chunkCollector.rateLimits429} timeouts=${chunkCollector.timeouts} ms=${chunkDurationMs}`
      );

      if (options.onChunkComplete) {
        await options.onChunkComplete(index, shaped);
      }

      completed += 1;
      if (options.signal?.aborted) throw createAbortError();
      if (options.onProgress) {
        await options.onProgress(completed, chunks.length);
      }

      return shaped;
      });
    },
    options.signal
  );

  // Merge strictly in chunk order using overlap-aware boundary deduplication.
  const merged: TranscriptSegment[] = [];
  for (let i = 0; i < perChunkSegments.length; i++) {
    const chunk = chunks[i];
    const overlapSec = Math.max(10, ((chunk?.overlapStart || 0) * 2) + 6);
    dedupeChunkBoundary(merged, perChunkSegments[i], overlapSec);
  }
  return merged;
}

const IMPORTANCE_RUBRIC = `STRICT PROFESSOR-ONLY IMPORTANCE DETECTION (ZERO TEXTBOOK INFERENCE):
Mark a segment as important ONLY in these two cases:
(1) The professor EXPLICITLY says/signals it is important, comes frequently, must be known/memorized, warns of a mistake/exception, or repeats/emphasizes it.
(2) The professor mentions the EXAM or any QUESTION or ANY INFORMATION ABOUT THE EXAM — including exam dates/times, format (MCQ/essay/true-false/oral/practical), number of questions, grades/marks/bonus, what IS included, AND what is cancelled/excluded from the exam!

NEVER infer or guess importance on your own from general medical, scientific, or academic content! Even if a fact, number, formula, definition, comparison, "first-line", or "gold standard" seems objectively important in a textbook, DO NOT mark it unless the professor explicitly signals it OR mentions the exam/a question.

Allowed categories:
- "exam": ANY mention of the exam, midterm, final, quiz, test, grades/marks, exam schedule/format, question types, expected questions, OR what is inside/outside the exam (e.g., "الجزء ده مهم للامتحان", "بيجي كتير", "موضع سؤال", "السؤال ده مهم", "هييجي في الامتحان", "الامتحان يوم...", "توزيع الدرجات", "مقالي / MCQ / صح وغلط", "الجزء ده مش داخل في الامتحان", "ملغي", "high yield", "exam question", "midterm", "final", "quiz", "on the exam").
- "explicit": the professor explicitly tells students a point is important or they must know/remember/memorize/focus on it (e.g., "الجزء ده مهم", "الحتة دي مهمة", "المعلومة دي مهمة", "مهم جداً", "لازم تكون عارف", "لازم تبقى عارف", "لازم تعرف", "لازم تحفظ", "ضروري تعرف", "ركزوا هنا", "خدوا بالكم من دي", "خلي بالك", "احفظوها", "انتبهوا", "متنسوش", "must know", "you need to know", "remember this", "memorize this", "very important", "pay attention", "don't forget").
- "trap": the professor explicitly warns of a common mistake, confusion, trick, or exception (e.g., "الناس دايماً بتغلط فيها", "متتلخبطش بين", "متتلخبطوش", "فخ", "تريك", "خد بالك من الاستثناء", "common mistake", "don't confuse", "trap", "trick question", "exception").
- "repeat": the professor explicitly states they are repeating or emphasizing the point (e.g., "هعيدها تاني", "بعيد تاني عشان مهمة", "بأكد تاني", "أكرر", "أهم حاجة", "let me repeat", "I'm emphasizing").

CRITICAL RULES:
1) VERBATIM "cue" REQUIRED: For EVERY entry, include "cue" copied verbatim (2–12 words) from the exact phrase the professor spoke (e.g., "الجزء ده بيجي كتير في الامتحان", "الامتحان هيكون يوم الخميس", "لازم تكون عارف الفرق ده", "السؤال ده مهم أوي"). If you cannot quote an actual cue from the professor's speech, DO NOT include the entry!
2) MARK THE FACT, NOT THE EMPTY CUE: If the professor states a fact in seg i and says an empty phrase like "الجزء ده مهم" or "ركزوا هنا" in seg i+1 (or says the cue in i-1 before stating the fact in i), set "seg" to the FACTUAL content segment i — while keeping "cue" quoted verbatim from the professor's emphasis phrase. (If the segment itself IS info about the exam like "الامتحان هيبقى 20 سؤال MCQ", mark that segment directly.)
3) STRICT EXCLUSION: NEVER mark:
   - Pure negated importance without any exam mention ("مش مهم" alone, "not important" alone).
   - Non-exam classroom chatter: attendance ("غياب/حضور"), hall/room numbers, breaks, mic/screen checks ("سامعيني؟", "الشير واضح؟"), greetings, jokes, or casual Q&A checks ("حد عنده سؤال؟", "في أي أسئلة؟", "فهمتوا؟").
   - Normal academic explanation with NO explicit importance/must-know/warning cue and NO exam/question mention.
4) "why": short Arabic reason citing what the professor said (max 10 words, e.g., "معلومة عن الامتحان: الموعد أو النظام", "الدكتور قالت: بيجي كتير في الامتحان", "الدكتور نبهت: لازم تكون عارف الفرق ده", "تحذير الدكتور: خطأ شائع"). Keep ALL English technical terms in Latin letters.
5) "category": one of "exam", "explicit", "trap", "repeat".
6) "confidence": "high" (clear exam/question info or explicit professor cue), "medium" (explicit emphasis phrase), or "low" (uncertain — omit!).
7) ZERO QUOTA: If the professor gave NO explicit cue and NO exam/question mention in this batch, return "important": []. Never invent highlights to fill a quota!`;

const IMPORTANT_ENTRY_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      seg: { type: 'integer' },
      cue: { type: 'string' },
      why: { type: 'string' },
      category: {
        type: 'string',
        enum: ['exam', 'explicit', 'trap', 'repeat'],
      },
      confidence: {
        type: 'string',
        enum: ['high', 'medium', 'low'],
      },
    },
    required: ['seg', 'cue', 'why'],
  },
};

type ImportanceCategory = 'exam' | 'explicit' | 'trap' | 'repeat';

type ImportanceConfidence = 'high' | 'medium' | 'low';

interface RawImportantEntry {
  seg: number;
  cue?: string;
  why?: string;
  category?: ImportanceCategory;
  confidence?: ImportanceConfidence;
}

const IMPORTANCE_CATEGORY_DEFAULT_WHY: Record<ImportanceCategory, string> = {
  exam: 'الدكتور نبهت إنها موضع سؤال امتحان',
  explicit: 'الدكتور أكدت إن النقطة دي مهمة ولازم تعرفها',
  trap: 'الدكتور حذرت من خطأ أو استثناء هنا',
  repeat: 'الدكتور أكدت وكررت النقطة دي',
};

function normalizeImportanceText(input: string): string {
  return String(input || '')
    .replace(/[\u0640\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// Only non-exam classroom chatter is filtered here; any exam schedule/format/grade/scope info is KEPT!
const ADMIN_LOGISTICS_RE =
  /(?:تسجيل|ناخد|هناخد)\s+(?:الغياب|الحضور)|(?:الغياب|الحضور)\s+(?:والانصراف|مهم|درجات)|(?:القاعه|المدرج)\s+(?:رقم|الفلانيه|بتاعت)|(?:المايك|الميكروفون|الصوت\s+واضح|سامعيني|شايفين\s+الشير|الشاشه\s+واضحه|هناخد\s+بريك|استراحه|بريك\s+عشر|تتاخروش)/i;

const EXAM_INFO_RE =
  /(?:(?:ال)?امتحان(?:ات)?|(?:ال)?ميدتيرم|(?:ال)?ميد\s*تيرم|(?:ال)?فاين(?:ا)?ل|(?:ال)?كويز|(?:ال)?اختبار|(?:ال)?شفوي|توزيع\s+الدرجات|اعمال\s+السنه|درجه\s+بونص|\b(?:exam|exams|midterm|final\s+exam|quiz|quizzes|mcq|essay\s+question|true\s+(?:or|\/)\s+false|oral\s+exam)\b)/i;

const EXAM_LOGISTICS_DETAIL_RE =
  /(?:ميعاد|معاد|موعد|تاريخ|يوم|الساعه|بكره|الاسبوع|الشهر|الجاي|القادم|درجه|درجات|بونص|اعمال\s+السنه|توزيع|نظام|شكل|مقالي|صح\s+وغلط|mcq|اختياري|توصيل|اكمل|كام\s+سوال|عدد\s+الاسيله|وقت|مدته|دقيقه|ساعه)/i;

const ACADEMIC_EXAM_CUE_RE =
  /(?:(?:ال)?امتحان(?:ات)?|(?:ال)?ميدتيرم|(?:ال)?ميد\s*تيرم|(?:ال)?فاين(?:ا)?ل|(?:ال)?كويز|(?:ال)?اختبار|(?:ال)?شفوي|موضع\s+(?:سوال|اسيله)|سوال\s+(?:امتحان|مهم|ميدتيرم|فاينال|فاينل|كويز)|السوال\s+ده|توزيع\s+الدرجات|اعمال\s+السنه|درجه\s+بونص|(?:هييجي|هيجي|هتيجي|بييجي|بتيجي|بيجي|جاي|جايه|تجي)\s+(?:كتير|دايما|في|ف)\s*(?:الامتحان|الميدتيرم|الفاينال|الفاينل|الكويز|الاختبار|كتير)?|(?:دايما|كتير)\s+(?:بسال|بسالك|بتتسال|تتسال|بيتسال|بييجي|بتيجي|بيجي)|(?:تيجي|يجي)\s+mcq|صح\s+وغلط|مقالي|ممكن\s+اسالك|ملغي|ملغيه|خارج\s+الامتحان|بره\s+الامتحان|high[- ]?yield|exam\s+question|frequently\s+tested|guaranteed\s+question|\b(?:exam|exams|midterm|final\s+exam|quiz|mcq|oral\s+exam)\b)/i;

const NON_EXAM_QUESTION_CHECK_RE =
  /^(?:حد|في\s+حد|هل\s+حد|لو\s+حد|اي\s+حد)?\s*(?:عنده|عندكم|في)\s*(?:اي\s+)?(?:سوال|اسيله|استفسار)|^(?:في\s+)?(?:اي\s+)?(?:اسيله|استفسارات)\s*[؟?.,!]*$|^(?:any\s+questions|does\s+anyone\s+have\s+(?:a\s+)?questions?|questions\s*\?)\s*[؟?.,!]*$/i;

const NEGATED_IMPORTANCE_RE =
  /(?:مش\s+(?:مهم|مهمه|علينا|مطلوب|مطلوبه|داخله|داخل|موضع\s+سوال|هتيجي|هييجي|هيجي|بتيجي|بييجي|لازم\s+تحفظ|مضطر\s+تحفظ)|ملغي|ملغيه|للقراءه\s+فقط|للاطلاع\s+فقط|مش\s+في\s+الامتحان|بره\s+الامتحان|خارج\s+الامتحان|not\s+(?:important|on\s+the\s+exam|tested|required)|won'?t\s+be\s+(?:on\s+the\s+exam|tested)|skip\s+this)/i;

const CONTRAST_OVERRIDE_RE = /(?:لكن|بس|اما|انما|مع\s+ذلك|however|but\s+)/i;

const CASUAL_FILLER_RE =
  /^(?:السلام\s+عليكم|اهلا|صباح\s+الخير|مساء\s+الخير|الو|تمام|ماشي|فهمتوا|واضح|واضحه|حد\s+عنده\s+سوال|في\s+اسيله|شكرا|يعطيكم\s+العافيه|طيب\s+تمام|اوكي|ok|okay|yes|no|any\s+questions|clear|got\s+it)[\s؟?!.,،]*$/i;

const GENERIC_WHY_RE =
  /^(?:مهم|مهمه|مهم\s+(?:اوي|جدا|للغايه|خالص|للامتحان)|نقطه\s+مهمه|حته\s+مهمه|معلومه\s+مهمه|ركزوا|خدوا\s+بالكم|احفظوا|important|very\s+important|key\s+point|focus|note)[\s.!:؟]*$/i;

const EMPTY_CUE_RE =
  /(?:^(?:دي|ده|دا|الحته\s+دي|النقطه\s+دي|الكلام\s+ده|الجزئيه\s+دي|الحاجه\s+دي|المعلومه\s+دي|السطر\s+ده|الرقم\s+ده|الفرق\s+ده|اللي\s+فات|اللي\s+قلته|اللي\s+جاي|اللي\s+جايه|خلي\s+بالك|خدوا\s+بالكم|ركزوا|احفظوا|انتبهوا|مهم|مهمه|لازم\s+تحفظ|موضع\s+سوال|سوال\s+امتحان|important|key\s+point|focus|remember|pay\s+attention|very\s+important|highlight))/i;

const FORWARD_CUE_RE =
  /(?:اللي\s+جاي|اللي\s+جايه|الجاي|الجايه|التالي|الخطوه\s+الجايه|النقطه\s+الجايه|الحاجه\s+الجايه|اسمعوا\s+دي|اسمعوا\s+الكلام|ركزوا\s+في\s+اللي|خدوا\s+بالكم\s+من\s+اللي|هقولكم|خلوا\s+بالكم\s+من\s+دي|the\s+next|following|coming\s+up|listen\s+carefully|watch\s+out\s+for\s+this)/i;

const NON_TECHNICAL_EN_WORDS = new Set([
  'exam', 'exams', 'midterm', 'final', 'quiz', 'mcq', 'true', 'false', 'note', 'notes',
  'important', 'very', 'key', 'point', 'points', 'focus', 'slide', 'slides', 'next',
  'here', 'this', 'that', 'these', 'those', 'guys', 'please', 'listen', 'careful',
  'remember', 'pay', 'attention', 'mistake', 'mistakes', 'common', 'trap', 'trick',
  'wrong', 'right', 'good', 'great', 'okay', 'ok', 'yes', 'no', 'question', 'questions',
  'test', 'tested', 'study', 'know', 'must', 'always', 'never', 'really', 'super',
]);

const EXPLICIT_DOCTOR_CUE_RE =
  /(?:(?:^|[\s،,.!؟()\-:;])(?:ال)?مهم(?:ه|ين)?(?=$|[\s،,.!؟()\-:;])|اهم\s+(?:حاجه|نقطه|جزء|حته|سوال|معلومه|فرق)|(?:ال)?امتحان(?:ات)?|(?:ال)?ميدتيرم|(?:ال)?ميد\s*تيرم|(?:ال)?فاين(?:ا)?ل|(?:ال)?كويز|(?:ال)?اختبار|(?:ال)?شفوي|توزيع\s+الدرجات|اعمال\s+السنه|درجه\s+بونص|ملغي|ملغيه|موضع\s+(?:سوال|اسيله)|السوال\s+ده|سوال\s+(?:مهم|امتحان|ميدتيرم|فاينال|فاينل|كويز)|(?:هسالك|اسالك|هيجيلك|هتيجيلك|تيجي|يجي)\s+سوال|(?:بيجي|بتيجي|بييجي|بتييجي|يجي|تجي|هييجي|هيجي|هتيجي|جاي|جايه)\s+(?:كتير|دايما|في|ف|علي|على)?|(?:دايما|كتير)\s+(?:بسال|بسالك|بتتسال|تتسال|بيتسال|تتجاب|بيجي|بتيجي|بييجي)|(?:mcq|صح\s+وغلط|مقالي)|لازم\s+(?:تكون|تبقي|يكون|يبقي)?\s*(?:عارف|عارفين|عارفه|تعرف|تعرفوا|نعرف|تحفظ|تحفظوا|نحفظ|تفتكر|تفتكروا|تاخد\s+بالك|تاخدوا\s+بالكم|تنتبه|تنتبهوا|تركز|تركزوا)|ضروري\s+(?:تكون|تبقي)?\s*(?:عارف|عارفين|تعرف|تعرفوا|تحفظ|تحفظوا|تركز|تركزوا|تاخد\s+بالك)|(?:مطلوب|مطلوبه)\s+منك(?:م)?|(?:حفظ|احفظ|احفظوا|احفظوها|يتحفظ|بيتحفظ|تتحفظ)|(?:ركز|ركزوا|ركزي)\s*(?:معايا|هنا|كويس|اوي|جدا|في\s+دي|علي\s+دي|على\s+دي|في\s+الجزء|في\s+الحته|في\s+النقطه|في\s+السوال)?|(?:خد|خدوا|خلي|خلوا)\s+(?:بالك|بالكم)|انتبه(?:وا)?|افتكر(?:وا)?|متنساش|متنسوش|لا\s+تنسي|(?:الناس|طلبه|كلكم|كتير)\s+(?:دايما\s+)?(?:بتغلط|بيغلطوا)|(?:متتلخبطش|متتلخبطوش|متلخبطش|اوعي\s+تتلخبط|بتلخبط)|(?:فخ|تريك|تريكه|خدعه)\s*(?:امتحان|في|ف)?|استثناء\s*(?:مهم|وحيد|الوحيد)?|(?:بعيد|هعيد|هاعيد|اعيد)(?:ها)?\s+تاني|(?:باكد|هاكد|ناكد|باكدلك|بكرر|اكرر)\s*(?:تاني|علي|على)?|\b(?:important|high[- ]?yield|exam|exams|exam\s+question|on\s+the\s+exam|in\s+the\s+exam|frequently\s+(?:tested|asked)|often\s+(?:tested|asked)|always\s+asked|guaranteed\s+question|midterm|final\s+exam|quiz|oral\s+exam|mcq|must[- ]?know|need\s+to\s+know|have\s+to\s+know|should\s+know|remember\s+this|memorize\s+this|don'?t\s+forget|pay\s+attention|watch\s+out|focus\s+on\s+this|common\s+mistake|classic\s+trap|exam\s+trap|trick\s+question|don'?t\s+confuse|frequently\s+confused|let\s+me\s+repeat|i\s+repeat|emphasize)\b)/i;

const HIGH_YIELD_RECALL_PATTERNS: Array<{
  re: RegExp;
  category: ImportanceCategory;
  why: string;
}> = [
  { re: /(?:موضع\s+(?:سوال|اسيله)|سوال\s+(?:مهم|امتحان|ميدتيرم|فاينال|فاينل|كويز)|(?:هييجي|هيجي|هتيجي|بييجي|بتيجي|بيجي)\s+(?:كتير|(?:في|ف)\s*(?:الامتحان|الميدتيرم|الفاينال|الفاينل|الكويز))|دايما\s+(?:بسال|بتتسال|بيجي|بتيجي)|guaranteed\s+question|exam\s+question|frequently\s+(?:tested|asked)|high[- ]?yield)/i, category: 'exam', why: 'الدكتور قالت إنها موضع سؤال أو بتيجي كتير في الامتحان' },
  { re: /(?:(?:الجزء|الحته|النقطه|المعلومه|السوال)\s+(?:ده|دي)\s+(?:مهم|مهمه)|مهم(?:ه)?\s+(?:جدا|اوي|للغايه|خالص|للامتحان)|لازم\s+(?:تكون|تبقي)?\s*(?:عارف|عارفين|تعرف|تعرفوا|تحفظ|تحفظوا)|ضروري\s+(?:تكون|تبقي)?\s*(?:عارف|تعرف|تحفظ)|must[- ]?know|you\s+need\s+to\s+know|very\s+important|memorize\s+this|remember\s+this)/i, category: 'explicit', why: 'الدكتور أكدت إنها مهمة ولازم تكون عارفها' },
  { re: /(?:الناس\s+(?:دايما\s+)?بتغلط|كتير\s+بيغلطوا|متتلخبطوش|متتلخبطش|متلخبطش\s+بين|اوعي\s+تتلخبط|common\s+mistake|classic\s+trap|exam\s+trap|trick\s+question|don'?t\s+confuse|frequently\s+confused)/i, category: 'trap', why: 'تحذير الدكتور من خطأ أو لخبطة شائعة' },
  { re: EXAM_INFO_RE, category: 'exam', why: 'الدكتور ذكرت معلومة عن الامتحان' },
];

function classifyExamMentionWhy(normText: string): string {
  if (NEGATED_IMPORTANCE_RE.test(normText)) {
    return 'معلومة عن الامتحان (مش داخل في الامتحان أو ملغي)';
  }
  if (EXAM_LOGISTICS_DETAIL_RE.test(normText)) {
    return 'معلومة عن الامتحان أو نظامه ودرجاته';
  }
  return 'الدكتور ذكرت الامتحان أو سؤال هنا';
}

function isPureEmptyCue(rawText: string, normText: string): boolean {
  const words = normText.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 9) return false;
  if (!EMPTY_CUE_RE.test(normText)) return false;
  // Numbers/cutoffs/percentages or explicit exam info make a short segment substantive, not an empty cue.
  if (/\d/.test(rawText) || EXAM_INFO_RE.test(normText)) return false;
  // Specific technical English terms (outside generic cue vocabulary) make it substantive.
  const enWords = rawText.toLowerCase().match(/[a-z]{3,}/g) || [];
  if (enWords.some((w) => !NON_TECHNICAL_EN_WORDS.has(w))) return false;
  return true;
}

function isSubstantiveTarget(seg: { text: string; kind?: SegmentKind }): boolean {
  if (seg.kind === 'side') return false;
  const norm = normalizeImportanceText(seg.text);
  const words = norm.split(/\s+/).filter(Boolean);
  if (words.length < 4) return false;
  if (CASUAL_FILLER_RE.test(norm) || NON_EXAM_QUESTION_CHECK_RE.test(norm)) return false;
  if (ADMIN_LOGISTICS_RE.test(norm) && !ACADEMIC_EXAM_CUE_RE.test(norm)) return false;
  if (isPureEmptyCue(seg.text, norm)) return false;
  return true;
}

function isNegatedOnly(normText: string): boolean {
  if (!NEGATED_IMPORTANCE_RE.test(normText)) return false;
  // Any explicit exam mention (e.g., "الجزء ده مش داخل في الامتحان" / "ملغي من الامتحان") IS valuable exam info — KEEP it!
  if (EXAM_INFO_RE.test(normText) || /(?:ملغي|ملغيه|خارج\s+الامتحان|بره\s+الامتحان)/.test(normText)) {
    return false;
  }
  // Allow statements like "مش مهم أوي ده لكن اللي جاي مهم" or "مش علينا كذا بس المهم كذا".
  if (CONTRAST_OVERRIDE_RE.test(normText)) return false;
  return true;
}

function formatImportantWhy(
  rawWhy: string | undefined,
  category: ImportanceCategory | undefined,
  normText: string
): string {
  const cleaned = String(rawWhy || '')
    .replace(/\s+/g, ' ')
    .replace(/^[-•*:،.\s]+|[-•*:،.\s]+$/g, '')
    .trim();
  if (cleaned && !GENERIC_WHY_RE.test(normalizeImportanceText(cleaned))) {
    return cleaned.slice(0, 90);
  }
  if (category && IMPORTANCE_CATEGORY_DEFAULT_WHY[category]) {
    return IMPORTANCE_CATEGORY_DEFAULT_WHY[category];
  }
  for (const p of HIGH_YIELD_RECALL_PATTERNS) {
    if (p.re.test(normText)) return p.why;
  }
  return 'نقطة أكد الدكتور على أهميتها';
}

function refineImportantSegments<
  T extends { text: string; kind?: SegmentKind; important: boolean; why?: string },
>(
  batch: T[],
  rawEntries: RawImportantEntry[] | undefined,
  getSegId: (item: T, localIdx: number) => number
): void {
  if (!batch.length) return;
  const idToLocal = new Map<number, number>();
  const norms = batch.map((s, localIdx) => {
    idToLocal.set(getSegId(s, localIdx), localIdx);
    return normalizeImportanceText(s.text);
  });

  const pickNeighbor = (localIdx: number, preferForward: boolean): number | null => {
    const order = preferForward ? [1, -1, 2, -2] : [-1, 1, -2, 2];
    for (const delta of order) {
      const ni = localIdx + delta;
      if (ni >= 0 && ni < batch.length && isSubstantiveTarget(batch[ni])) {
        return ni;
      }
    }
    return null;
  };

  type ChosenMeta = { why: string; score: number; auto?: boolean };
  const chosen = new Map<number, ChosenMeta>();

  const setIfBetter = (localIdx: number, meta: ChosenMeta) => {
    const prev = chosen.get(localIdx);
    if (!prev || meta.score > prev.score || (meta.score === prev.score && meta.why.length > prev.why.length)) {
      chosen.set(localIdx, meta);
    }
  };

  const hasVerifiedDoctorCue = (localIdx: number, rawCue?: string): boolean => {
    const windowIndices = [localIdx, localIdx - 1, localIdx + 1, localIdx - 2, localIdx + 2].filter(
      (idx) => idx >= 0 && idx < batch.length
    );
    const hasWindowExplicitCue = windowIndices.some((idx) => {
      const n = norms[idx];
      if (!n || isNegatedOnly(n)) return false;
      if (ADMIN_LOGISTICS_RE.test(n) && !ACADEMIC_EXAM_CUE_RE.test(n)) return false;
      return EXPLICIT_DOCTOR_CUE_RE.test(n);
    });
    if (!hasWindowExplicitCue) return false;

    const normCue = normalizeImportanceText(rawCue || '');
    if (!normCue) return true;
    if (isNegatedOnly(normCue)) return false;
    if (!EXPLICIT_DOCTOR_CUE_RE.test(normCue)) return false;

    // Verify quoted cue actually comes from the segment or its immediate neighborhood (prevents hallucinated cues).
    const windowJoined = windowIndices.map((idx) => norms[idx]).join(' ');
    if (windowJoined.includes(normCue)) return true;
    const cueWords = normCue.split(/\s+/).filter((w) => w.length >= 2);
    if (!cueWords.length) return false;
    const matchedWords = cueWords.filter((w) => windowJoined.includes(w)).length;
    return matchedWords / cueWords.length >= 0.6;
  };

  // Pass 1: Accept ONLY model picks backed by a verified explicit professor cue or exam/question mention.
  for (const entry of rawEntries || []) {
    if (!Number.isInteger(entry?.seg)) continue;
    const localIdx = idToLocal.get(entry.seg);
    if (localIdx === undefined) continue;
    if (entry.confidence === 'low') continue;

    const seg = batch[localIdx];
    const norm = norms[localIdx];
    if (!norm || CASUAL_FILLER_RE.test(norm) || NON_EXAM_QUESTION_CHECK_RE.test(norm)) continue;

    const hasExplicitExamCue = ACADEMIC_EXAM_CUE_RE.test(norm);
    if (isNegatedOnly(norm)) continue;
    if (ADMIN_LOGISTICS_RE.test(norm) && !hasExplicitExamCue) continue;
    if (seg.kind === 'side' && !hasExplicitExamCue) continue;

    // Reject inferred/guessed highlights where the professor did NOT explicitly flag importance or mention the exam.
    if (!hasVerifiedDoctorCue(localIdx, entry.cue)) continue;

    const score = entry.confidence === 'high' ? 3 : 2;
    const why = formatImportantWhy(entry.why, entry.category, norm);

    if (isPureEmptyCue(seg.text, norm)) {
      const target = pickNeighbor(localIdx, FORWARD_CUE_RE.test(norm));
      if (target !== null) {
        setIfBetter(target, { why, score });
        continue;
      }
    }
    setIfBetter(localIdx, { why, score });
  }

  // Pass 2: Deterministic recall net for unambiguous explicit professor cues AND any mention of the exam/exam info.
  for (let localIdx = 0; localIdx < batch.length; localIdx++) {
    if (chosen.has(localIdx)) continue;
    const seg = batch[localIdx];
    const norm = norms[localIdx];
    if (!norm || norm.split(/\s+/).length < 2) continue;
    if (CASUAL_FILLER_RE.test(norm) || NON_EXAM_QUESTION_CHECK_RE.test(norm)) continue;
    if (isNegatedOnly(norm)) continue;

    const isExamMention = EXAM_INFO_RE.test(norm);
    if (seg.kind === 'side' && !isExamMention) continue;
    if (ADMIN_LOGISTICS_RE.test(norm) && !isExamMention) continue;

    const matched = HIGH_YIELD_RECALL_PATTERNS.find((p) => p.re.test(norm));
    if (!matched) continue;

    const why = isExamMention && matched.re === EXAM_INFO_RE ? classifyExamMentionWhy(norm) : matched.why;
    let targetIdx = localIdx;
    if (!isExamMention && isPureEmptyCue(seg.text, norm)) {
      const neighbor = pickNeighbor(localIdx, FORWARD_CUE_RE.test(norm));
      if (neighbor !== null) targetIdx = neighbor;
    }
    if (!chosen.has(targetIdx)) {
      chosen.set(targetIdx, { why, score: isExamMention ? 2 : 1, auto: true });
    }
  }

  // Write results cleanly back to the batch.
  for (let localIdx = 0; localIdx < batch.length; localIdx++) {
    const meta = chosen.get(localIdx);
    if (meta) {
      batch[localIdx].important = true;
      batch[localIdx].why = meta.why;
    } else {
      batch[localIdx].important = false;
      delete batch[localIdx].why;
    }
  }
}

const ANALYSIS_SYSTEM = `You are an expert university lecture editor aligning a professor's spoken transcript with slides 1..N logically and chronologically, including VERY LONG lectures (1–3 hours, 60–300+ slides).
You receive:
(1) SLIDES INDEX (1..N) — compact overview of every slide in the deck so you keep global awareness.
(2) ACTIVE & UPCOMING SLIDES (DETAIL) — fuller text/notes for slides around the current position, plus any distant rare-term anchor candidates.
(3) CANDIDATE ANCHORS — deterministic rare technical-term matches between segments and slides. Treat them as HIGH-SIGNAL evidence, NOT blind overrides (the professor may paraphrase an English slide in Arabic with zero shared English words, or mention a later term briefly in passing).
(4) RECENT TRANSITIONS — log of the last slide changes and why they happened, for seamless continuity across batches.
(5) LECTURE PROGRESS — elapsed time vs total recording length (soft pacing sanity check ONLY; never force blind linear timing!).
(6) CONTEXT — the immediately preceding labeled segments and their slide numbers.
(7) TO LABEL — numbered transcript segments in chronological order (Egyptian Arabic mixed with English technical/medical terms). Real silences are tagged "[PAUSE Xs]".

Label ONLY segments under "TO LABEL".

A) slide_changes — assign EVERY segment to the slide the professor is LOGICALLY explaining right then.
 - Output an entry ONLY when the slide number changes (and on the first TO LABEL segment if it differs from STARTING SLIDE).
 - Provide:
   * "reason" (max 10 words): concise semantic match or transition cue.
   * "matched_cue" (max 8 words): exact spoken phrase or technical term justifying the switch.
   * "confidence": "high" (unambiguous term/title/explicit cue), "medium" (solid semantic match), or "low" (uncertain/transitional guess).
 - DO NOT jump >= 6 slides forward or backward with "low" confidence — stay anchored instead until the new topic is clearly confirmed.
 - STAY ANCHORED & THINK CHRONOLOGICALLY (1 -> 2 -> 3 ...):
   * Always check ACTIVE & UPCOMING SLIDES first before considering any distant slide!
   * Cross-check CANDIDATE ANCHORS: if a cluster of consecutive segments matches a slide's rare terms AND the spoken meaning fits, transition cleanly to that slide right where the concept begins. If only one passing sentence mentions a distant term, ignore it.
   * When the professor explains an Arabic translation or paraphrase of an English slide concept (e.g. "الحوض" = Pelvis, "العصعوصة" = Coccyx, "الجمجمة" = Fetal skull, "المخرج" = Pelvic outlet, "الأنواع" = Types), match by MEANING and phonetic root — even if ASR slightly misspelled or transliterated an English term.
   * REPEATED/GENERIC TITLES ("Example", "Summary", "Case", "Diagnosis", "Treatment", "Complications", "Overview", "Questions", "Thank you"): pick the occurrence closest to the current chronological position, NEVER jump back to an earlier or far-future slide with a similar title!
   * Use "[PAUSE Xs]" intelligently: a 2.5–6s pause is only a mild cue; a pause >= 8s followed by a transition phrase ("بعد كده", "ندخل على", "تاني حاجة", "ننقل", "النوع التاني", "نيجي لـ", "السلايد اللي بعده", "next slide", "moving on") is a strong slide-transition signal. Never switch slides on silence alone if the topic continues.
   * Pacing varies naturally: a professor may stay 5–12 minutes on one dense diagram/example slide (DO NOT artificially advance just because many segments passed!), OR cover 2–3 quick slides in under a minute (DO advance cleanly when topics shift!).
   * NEVER bounce randomly backward (e.g. slide 18 -> slide 6 -> slide 20) because of a brief recap or passing mention. Only move backward when the professor EXPLICITLY announces revisiting an earlier slide ("نرجع للسلايد اللي فات", "لو رجعنا للأول", "let's go back to...") and spends multiple sentences explaining it.
   * NEVER skip straight to the final slides halfway through the recording unless the professor explicitly closes the lecture.
   * If a slide is image-only or has minimal text, place speech logically between its neighboring slides.
   * Greetings, attendance, jokes, mic checks, breaks, and admin talk stay on the current slide (and mark kind: "side").

B) important — ${IMPORTANCE_RUBRIC}

C) corrections — fix clear speech-recognition errors, dropped technical words, AND ANY English word that ASR transliterated into Arabic letters.
 - MANDATORY: Convert ALL Arabic-transliterated English words/terms/acronyms back to exact English Latin letters (matching the slide spelling when present, or standard English spelling otherwise — e.g., "داتابيز" -> "database", "نورماليزيشن" -> "normalization", "فانكشن" -> "function", "ألجوريزم" -> "algorithm", "سي بي يو" -> "CPU", "إيه بي آي" -> "API", "ريسبتور" -> "receptor", "سيرفر" -> "server", "كويري" -> "query"). Keep Arabic prefixes cleanly spaced (e.g. "الـ database").
 - Keep genuine Arabic words in Arabic script and preserve the professor's Egyptian dialect. Never translate Arabic to English, fabricate facts, or summarize.
 - Only return segments that truly need correction.

D) kinds — label segments that are not simply reading/paraphrasing the slide:
 - "extra": added explanation, worked example, analogy, intuition, comparison, or nuance.
 - "side": non-content talk (attendance, jokes, mic checks, breaks, admin talk, pause filler).

Use only seg numbers from TO LABEL and slide numbers in 1..N. Respond strictly with one JSON object matching the schema.`;

const ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    slide_changes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seg: { type: 'integer' },
          slide: { type: 'integer' },
          reason: { type: 'string' },
          matched_cue: { type: 'string' },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
        },
        required: ['seg', 'slide', 'reason'],
      },
    },
    corrections: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seg: { type: 'integer' },
          text: { type: 'string' },
        },
        required: ['seg', 'text'],
      },
    },
    kinds: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seg: { type: 'integer' },
          kind: { type: 'string', enum: ['extra', 'side'] },
        },
        required: ['seg', 'kind'],
      },
    },
    important: IMPORTANT_ENTRY_SCHEMA,
  },
  required: ['slide_changes', 'important'],
};

type SlideChangeConfidence = 'high' | 'medium' | 'low';

interface SlideChangeEntry {
  seg: number;
  slide: number;
  reason?: string;
  matched_cue?: string;
  confidence?: SlideChangeConfidence;
}

interface AnalysisAnswer {
  slide_changes?: SlideChangeEntry[];
  corrections?: { seg: number; text: string }[];
  kinds?: { seg: number; kind: SegmentKind }[];
  important?: RawImportantEntry[];
}

interface IndexedSegment extends AnalyzedSegment {
  i: number;
}

function mmss(s: number): string {
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

function smoothSlideJumps(segments: IndexedSegment[]): void {
  // Pass 1: Smooth isolated 1-segment false glitch jumps (e.g. 5 -> 12 -> 5 lasting < 30s).
  for (let i = 1; i < segments.length - 1; i++) {
    const prev = segments[i - 1];
    const cur = segments[i];
    const next = segments[i + 1];
    if (prev.slide === next.slide && cur.slide !== prev.slide) {
      const dur = cur.end - cur.start;
      if (dur < 30 && !cur.important) {
        cur.slide = prev.slide;
      }
    }
  }

  // Pass 2: Smooth brief 1-segment backward bounce (e.g. S18 -> S6 -> S20 lasting < 28s)
  // caused by mentioning an earlier concept in passing.
  for (let i = 1; i < segments.length - 1; i++) {
    const prev = segments[i - 1];
    const cur = segments[i];
    const next = segments[i + 1];
    if (
      cur.slide < prev.slide - 1 &&
      next.slide >= prev.slide &&
      cur.end - cur.start < 28 &&
      !cur.important
    ) {
      cur.slide = prev.slide;
    }
  }

  // Pass 3: Smooth brief 2-segment island spikes sandwiched between the same slide.
  for (let i = 1; i < segments.length - 2; i++) {
    const prev = segments[i - 1];
    const a = segments[i];
    const b = segments[i + 1];
    const next = segments[i + 2];
    if (
      prev.slide === next.slide &&
      a.slide === b.slide &&
      a.slide !== prev.slide &&
      b.end - a.start < 35 &&
      !a.important &&
      !b.important
    ) {
      a.slide = prev.slide;
      b.slide = prev.slide;
    }
  }

  // Pass 4: Smooth brief unconfirmed forward jump spikes (e.g. S14 -> S45 -> S15 lasting < 35s).
  for (let i = 1; i < segments.length - 1; i++) {
    const prev = segments[i - 1];
    const cur = segments[i];
    const next = segments[i + 1];
    if (
      cur.slide >= prev.slide + 5 &&
      next.slide <= prev.slide + 2 &&
      cur.end - cur.start < 35 &&
      !cur.important
    ) {
      cur.slide = prev.slide;
    }
  }

  // Pass 5: Prevent side-chatter/admin remarks from causing lone single-segment slide flips.
  for (let i = 1; i < segments.length - 1; i++) {
    const prev = segments[i - 1];
    const cur = segments[i];
    const next = segments[i + 1];
    if (cur.kind === 'side' && cur.slide !== prev.slide && cur.slide !== next.slide && !cur.important) {
      cur.slide = prev.slide;
    }
  }
}

const ALIGNMENT_STOPWORDS = new Set([
  // English generic/structural words
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'these', 'those', 'are', 'was', 'were',
  'have', 'has', 'had', 'can', 'may', 'will', 'would', 'should', 'could', 'into', 'onto',
  'over', 'under', 'between', 'about', 'other', 'more', 'less', 'most', 'very', 'also', 'then',
  'than', 'when', 'where', 'what', 'which', 'who', 'how', 'why', 'not', 'but', 'all', 'any',
  'some', 'each', 'such', 'only', 'same', 'first', 'second', 'third', 'fourth', 'fifth',
  'slide', 'slides', 'page', 'figure', 'fig', 'table', 'chart', 'diagram', 'example', 'examples',
  'summary', 'overview', 'introduction', 'intro', 'objective', 'objectives', 'outline', 'agenda',
  'conclusion', 'conclusions', 'thank', 'thanks', 'question', 'questions', 'lecture', 'chapter',
  'part', 'section', 'point', 'points', 'note', 'notes', 'case', 'cases', 'definition', 'clinical',
  'general', 'type', 'types', 'cause', 'causes', 'sign', 'signs', 'symptom', 'symptoms', 'treatment',
  'management', 'diagnosis', 'complication', 'complications', 'feature', 'features', 'normal',
  'abnormal', 'common', 'rare', 'high', 'low', 'increase', 'increased', 'decrease', 'decreased',
  'use', 'used', 'using', 'make', 'made', 'form', 'based', 'include', 'includes', 'including',
  'show', 'shows', 'shown', 'see', 'look', 'next', 'back', 'here', 'there', 'well', 'one', 'two',
  'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'after', 'before', 'during',
  'both', 'many', 'much', 'like', 'know', 'just', 'still', 'even', 'main', 'major', 'minor',
  // Arabic generic/dialect words
  'في', 'من', 'علي', 'الي', 'عن', 'مع', 'هذا', 'هذه', 'ذلك', 'تلك', 'هو', 'هي', 'هم', 'هنا',
  'هناك', 'اللي', 'التي', 'الذي', 'الذين', 'كان', 'كانت', 'يكون', 'تكون', 'انه', 'انها', 'لان',
  'لكن', 'ثم', 'لقد', 'كل', 'بعض', 'غير', 'مثل', 'يعني', 'كمان', 'برضو', 'جدا', 'اوي', 'خالص',
  'ممكن', 'لازم', 'كده', 'كدة', 'عشان', 'علشان', 'بتاع', 'بتاعت', 'بتاعة', 'احنا', 'انت', 'انتم',
  'انا', 'نحن', 'فيهم', 'فيها', 'فيه', 'منه', 'منها', 'عليه', 'عليها', 'ليها', 'ليه', 'دول', 'بعد',
  'قبل', 'تحت', 'فوق', 'بين', 'عند', 'حول', 'نحو', 'خلال', 'اول', 'تاني', 'ثالث', 'رابع', 'خامس',
  'حاجه', 'حاجة', 'نقطة', 'نقطه', 'جزء', 'قسم', 'مثال', 'ملخص', 'مقدمة', 'مقدمه', 'سؤال', 'اسئلة',
  'شكرا', 'سلايد', 'صفحه', 'صفحة', 'محاضرة', 'محاضره', 'نوع', 'انواع', 'سبب', 'اسباب', 'علاج',
  'تشخيص', 'اعراض', 'مضاعفات', 'مهم', 'مهمة', 'مهمه', 'ركز', 'ركزوا', 'خدوا', 'بالكم', 'نيجي',
  'ندخل', 'اللي', 'دي', 'ده', 'بس', 'او', 'ام', 'هل', 'ما', 'لا', 'لم', 'لن', 'قد',
]);

function normalizeAlignmentToken(raw: string): string {
  let t = raw
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/^[^a-z0-9\u0621-\u064A]+|[^a-z0-9\u0621-\u064A]+$/g, '');

  if (!t) return '';
  if (/^[\u0621-\u064A]+$/.test(t)) {
    if (t.length >= 6 && /^(وال|بال|كال|فال)/.test(t)) t = t.slice(3);
    else if (t.length >= 5 && t.startsWith('ال')) t = t.slice(2);
    else if (t.length >= 5 && t.startsWith('لل')) t = t.slice(2);
  } else if (/^[a-z]+$/.test(t) && t.length >= 6) {
    if (t.endsWith('ies')) t = `${t.slice(0, -3)}y`;
    else if (/(ches|shes|sses|xes|zes)$/.test(t)) t = t.slice(0, -2);
    else if (t.endsWith('s') && !/(ss|us|is)$/.test(t)) t = t.slice(0, -1);
  }
  return t;
}

function tokenizeForAlignment(text: string): { norm: string; display: string }[] {
  const parts = String(text || '').match(/[A-Za-z0-9\u0621-\u064A\u064B-\u065F\u0670\u0640_-]{3,}/g) || [];
  const out: { norm: string; display: string }[] = [];
  for (const part of parts) {
    const subParts = part.split(/[-_]+/);
    for (const sp of subParts) {
      if (sp.length < 3) continue;
      if (/^\d+$/.test(sp)) continue;
      const norm = normalizeAlignmentToken(sp);
      if (norm.length < 3) continue;
      if (ALIGNMENT_STOPWORDS.has(norm) || ALIGNMENT_STOPWORDS.has(sp.toLowerCase())) continue;
      out.push({ norm, display: sp.toLowerCase() });
    }
  }
  return out;
}

export interface SlideTermAnchorIndex {
  slideCount: number;
  maxDf: number;
  termWeight: Map<string, number>;
  termDf: Map<string, number>;
  termDisplay: Map<string, string>;
  termToSlides: Map<string, number[]>;
  slideTerms: Map<string, number>[];
}

export function buildSlideTermAnchors(slideTexts: string[]): SlideTermAnchorIndex {
  const slideCount = slideTexts.length;
  const maxDf = slideCount <= 12 ? 2 : slideCount <= 35 ? 3 : 5;
  const docSlides = new Map<string, Set<number>>();
  const termDisplay = new Map<string, string>();

  for (let idx = 0; idx < slideCount; idx++) {
    const slideNum = idx + 1;
    const seen = new Set<string>();
    for (const { norm, display } of tokenizeForAlignment(slideTexts[idx])) {
      if (!termDisplay.has(norm)) termDisplay.set(norm, display);
      if (seen.has(norm)) continue;
      seen.add(norm);
      let set = docSlides.get(norm);
      if (!set) {
        set = new Set<number>();
        docSlides.set(norm, set);
      }
      set.add(slideNum);
    }
  }

  const termWeight = new Map<string, number>();
  const termDf = new Map<string, number>();
  const termToSlides = new Map<string, number[]>();
  const slideTerms: Map<string, number>[] = Array.from({ length: slideCount }, () => new Map());

  for (const [term, slides] of docSlides) {
    const df = slides.size;
    if (df < 1 || df > maxDf) continue;
    const weight = Math.log((slideCount + 1) / (df + 0.5));
    if (weight <= 0.6) continue;
    termWeight.set(term, weight);
    termDf.set(term, df);
    const list = [...slides].sort((a, b) => a - b);
    termToSlides.set(term, list);
    for (const sNum of list) {
      slideTerms[sNum - 1].set(term, weight);
    }
  }

  return { slideCount, maxDf, termWeight, termDf, termDisplay, termToSlides, slideTerms };
}

export interface BatchAnchorHints {
  hintBlock: string;
  extraCandidateSlides: number[];
  stallCandidate: { slide: number; distinctSegs: number; terms: string[] } | null;
}

export function findBatchAnchorHints(
  batch: { i: number; start: number; text: string }[],
  anchorIndex: SlideTermAnchorIndex,
  cur: number
): BatchAnchorHints {
  const n = anchorIndex.slideCount;
  if (n < 6 || anchorIndex.termToSlides.size === 0) {
    return { hintBlock: '', extraCandidateSlides: [], stallCandidate: null };
  }

  interface SegHit {
    slide: number;
    score: number;
    terms: string[];
    hasRareUnique: boolean;
  }

  const lineCandidates: { segIdx: number; time: number; hits: SegHit[]; strength: number }[] = [];
  const distantSlideStats = new Map<number, { count: number; score: number }>();
  const forwardSlideStats = new Map<number, { segs: Set<number>; terms: Map<string, number> }>();
  let curSlideSegHits = 0;

  for (const seg of batch) {
    const seenTerms = new Set<string>();
    const perSlide = new Map<number, { score: number; terms: string[]; hasRareUnique: boolean }>();

    for (const { norm, display } of tokenizeForAlignment(seg.text)) {
      if (seenTerms.has(norm)) continue;
      seenTerms.add(norm);
      const slides = anchorIndex.termToSlides.get(norm);
      if (!slides) continue;
      const w = anchorIndex.termWeight.get(norm) || 0;
      const df = anchorIndex.termDf.get(norm) || 99;
      const isRareUnique = df === 1 && norm.length >= 5;
      const label = anchorIndex.termDisplay.get(norm) || display;

      for (const sNum of slides) {
        let entry = perSlide.get(sNum);
        if (!entry) {
          entry = { score: 0, terms: [], hasRareUnique: false };
          perSlide.set(sNum, entry);
        }
        entry.score += w;
        if (entry.terms.length < 4) entry.terms.push(label);
        if (isRareUnique) entry.hasRareUnique = true;
      }
    }

    if (perSlide.has(cur)) {
      const ch = perSlide.get(cur)!;
      if (ch.terms.length >= 2 || ch.hasRareUnique) curSlideSegHits++;
    }

    const strongHits: SegHit[] = [];
    for (const [sNum, info] of perSlide) {
      const inLocal = sNum >= cur - 4 && sNum <= cur + 20;
      const passesLocal = info.terms.length >= 2 || (info.hasRareUnique && info.score >= 1.8);
      const passesDistant = info.terms.length >= 2 || (info.hasRareUnique && info.score >= 2.6);
      if ((inLocal && passesLocal) || (!inLocal && passesDistant)) {
        strongHits.push({ slide: sNum, ...info });
        if (sNum < cur - 3 || sNum > cur + 16) {
          const prev = distantSlideStats.get(sNum) || { count: 0, score: 0 };
          distantSlideStats.set(sNum, { count: prev.count + 1, score: prev.score + info.score });
        }
        if (sNum >= cur + 2 && sNum <= Math.min(n, cur + 22)) {
          let fw = forwardSlideStats.get(sNum);
          if (!fw) {
            fw = { segs: new Set<number>(), terms: new Map<string, number>() };
            forwardSlideStats.set(sNum, fw);
          }
          fw.segs.add(seg.i);
          for (const tm of info.terms) {
            fw.terms.set(tm, (fw.terms.get(tm) || 0) + 1);
          }
        }
      }
    }

    if (strongHits.length > 0) {
      strongHits.sort((a, b) => {
        if (Math.abs(b.score - a.score) > 0.6) return b.score - a.score;
        return Math.abs(a.slide - cur) - Math.abs(b.slide - cur);
      });
      const top = strongHits.slice(0, 2);
      lineCandidates.push({
        segIdx: seg.i,
        time: seg.start,
        hits: top,
        strength: top[0].score,
      });
    }
  }

  // Pick up to 22 strongest chronological hints to keep the prompt crisp and high-signal.
  const selected = [...lineCandidates]
    .sort((a, b) => b.strength - a.strength)
    .slice(0, 22)
    .sort((a, b) => a.segIdx - b.segIdx);

  const hintBlock = selected
    .map((item) => {
      const choices = item.hits
        .map((h) => `slide ${h.slide} [terms: ${h.terms.join(', ')}]`)
        .join(' | ');
      return `- seg ${item.segIdx} (${mmss(item.time)}) -> ${choices}`;
    })
    .join('\n');

  // Include up to 6 distant anchor slides inside the detail window.
  const extraCandidateSlides = [...distantSlideStats.entries()]
    .filter(([, st]) => st.count >= 2 || st.score >= 3.2)
    .sort((a, b) => {
      if (b[1].count !== a[1].count) return b[1].count - a[1].count;
      if (Math.abs(b[1].score - a[1].score) > 0.5) return b[1].score - a[1].score;
      return Math.abs(a[0] - cur) - Math.abs(b[0] - cur);
    })
    .slice(0, 6)
    .map(([slideNum]) => slideNum)
    .sort((a, b) => a - b);

  // Detect a frozen-slide stall candidate for retry checking.
  let stallCandidate: { slide: number; distinctSegs: number; terms: string[] } | null = null;
  const bestForward = [...forwardSlideStats.entries()].sort((a, b) => b[1].segs.size - a[1].segs.size)[0];
  if (bestForward) {
    const [sNum, fw] = bestForward;
    if (fw.segs.size >= 4 && fw.segs.size > curSlideSegHits) {
      const topTerms = [...fw.terms.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([tm]) => tm);
      stallCandidate = { slide: sNum, distinctSegs: fw.segs.size, terms: topTerms };
    }
  }

  return { hintBlock, extraCandidateSlides, stallCandidate };
}

function scoreExclusiveTermsForSlide(
  text: string,
  slideNum: number,
  anchorIndex: SlideTermAnchorIndex
): number {
  const slideMap = anchorIndex.slideTerms[slideNum - 1];
  if (!slideMap || slideMap.size === 0) return 0;
  let score = 0;
  const seen = new Set<string>();
  for (const { norm } of tokenizeForAlignment(text)) {
    if (seen.has(norm)) continue;
    seen.add(norm);
    const df = anchorIndex.termDf.get(norm) || 99;
    if (df > 2) continue;
    const w = slideMap.get(norm);
    if (w) score += w;
  }
  return score;
}

export function refineSlideBoundaries(
  segments: { slide: number; text: string; important?: boolean }[],
  anchorIndex: SlideTermAnchorIndex
): number {
  if (segments.length < 3 || anchorIndex.slideCount < 4) return 0;
  const minExclusive = Math.max(1.6, Math.min(2.5, Math.log((anchorIndex.slideCount + 1) / 2.2)));
  let nudged = 0;

  // Record original transition positions so each boundary nudges at most ±1 segment.
  const transitions: number[] = [];
  for (let k = 1; k < segments.length; k++) {
    if (segments[k].slide !== segments[k - 1].slide) {
      transitions.push(k);
    }
  }

  for (const k of transitions) {
    const prevSlide = segments[k - 1].slide;
    const nextSlide = segments[k].slide;
    if (prevSlide === nextSlide) continue;

    const canNudgeLeft =
      k - 2 >= 0 && segments[k - 2].slide === prevSlide && !segments[k - 1].important;
    if (canNudgeLeft) {
      const nextScore = scoreExclusiveTermsForSlide(segments[k - 1].text, nextSlide, anchorIndex);
      const prevScore = scoreExclusiveTermsForSlide(segments[k - 1].text, prevSlide, anchorIndex);
      if (nextScore >= minExclusive && prevScore === 0) {
        segments[k - 1].slide = nextSlide;
        nudged++;
        continue;
      }
    }

    const canNudgeRight =
      k + 1 < segments.length && segments[k + 1].slide === nextSlide && !segments[k].important;
    if (canNudgeRight) {
      const prevScore = scoreExclusiveTermsForSlide(segments[k].text, prevSlide, anchorIndex);
      const nextScore = scoreExclusiveTermsForSlide(segments[k].text, nextSlide, anchorIndex);
      if (prevScore >= minExclusive && nextScore === 0) {
        segments[k].slide = prevSlide;
        nudged++;
      }
    }
  }
  return nudged;
}

function applyBatch(
  batch: IndexedSegment[],
  startSlide: number,
  answer: AnalysisAnswer,
  slideCount: number
): { endSlide: number; changes: SlideChangeEntry[] } {
  const first = batch[0].i;
  const last = batch[batch.length - 1].i;
  const rawChanges = (answer.slide_changes || [])
    .filter(
      (c) =>
        Number.isInteger(c.seg) &&
        c.seg >= first &&
        c.seg <= last &&
        Number.isInteger(c.slide) &&
        c.slide >= 1 &&
        c.slide <= slideCount
    )
    .sort((a, b) => a.seg - b.seg);

  // Deduplicate contradictory entries on the same segment, keeping the last valid assignment.
  const changeBySeg = new Map<number, SlideChangeEntry>();
  for (const c of rawChanges) {
    changeBySeg.set(c.seg, c);
  }
  const sortedChanges = [...changeBySeg.values()].sort((a, b) => a.seg - b.seg);

  const byIndex = new Map<number, IndexedSegment>(batch.map((s) => [s.i, s]));
  for (const k of answer.kinds || []) {
    const s = byIndex.get(k.seg);
    if (s && (k.kind === 'extra' || k.kind === 'side')) {
      s.kind = k.kind;
    }
  }
  for (const c of answer.corrections || []) {
    const s = byIndex.get(c.seg);
    const t = String(c.text || '').trim();
    if (s && t && t.length >= s.text.length * 0.5 && t.length <= s.text.length * 2.2) {
      s.text = t;
    }
  }

  // Confidence-gate wild jumps (>= 6 slides) when the model flags low confidence.
  const acceptedChanges: SlideChangeEntry[] = [];
  let cur = startSlide;
  let ci = 0;
  for (const s of batch) {
    while (ci < sortedChanges.length && sortedChanges[ci].seg <= s.i) {
      const ch = sortedChanges[ci++];
      const jumpDist = Math.abs(ch.slide - cur);
      if (jumpDist >= 6 && ch.confidence === 'low') {
        continue;
      }
      if (ch.slide !== cur) {
        cur = ch.slide;
        acceptedChanges.push(ch);
      }
    }
    s.slide = cur;
  }
  refineImportantSegments(batch, answer.important, (s) => s.i);
  return { endSlide: cur, changes: acceptedChanges };
}

function buildCompactSlideIndex(slideTexts: string[]): string {
  const n = slideTexts.length;
  const maxPerSlide = n > 140 ? 150 : n > 80 ? 220 : n > 40 ? 400 : 1100;
  return slideTexts
    .map((t, k) => {
      const compact = String(t || '').replace(/\s+/g, ' ').trim();
      return `[${k + 1}] ${compact ? compact.slice(0, maxPerSlide) : '(no text / image slide)'}`;
    })
    .join('\n');
}

function buildLocalSlideWindow(
  slideTexts: string[],
  cur: number,
  extraCandidateSlides: number[] = []
): string {
  const n = slideTexts.length;
  if (n <= 24) return '';
  const from = Math.max(1, cur - 3);
  const to = Math.min(n, cur + 16);
  const lines: string[] = [];
  for (let s = from; s <= to; s++) {
    const raw = String(slideTexts[s - 1] || '').replace(/\s+/g, ' ').trim();
    const marker = s === cur ? ' <-- CURRENT' : '';
    lines.push(`[${s}${marker}] ${raw ? raw.slice(0, 1600) : '(no text / image slide)'}`);
  }
  const distant = extraCandidateSlides.filter((s) => s >= 1 && s <= n && (s < from || s > to));
  if (distant.length > 0) {
    lines.push('--- Distant rare-term anchor candidates ---');
    for (const s of distant) {
      const raw = String(slideTexts[s - 1] || '').replace(/\s+/g, ' ').trim();
      lines.push(`[${s} <-- ANCHOR MATCH] ${raw ? raw.slice(0, 1400) : '(no text / image slide)'}`);
    }
  }
  return lines.join('\n');
}

export async function analyzeSegments(
  segments: TranscriptSegment[],
  slideTexts: string[],
  options: {
    onProgress?: (done: number, total: number) => Promise<void> | void;
  } = {}
): Promise<AnalyzedSegment[]> {
  const ai = getClient();
  const n = slideTexts.length;
  const slidesIndex = buildCompactSlideIndex(slideTexts);
  const anchorIndex = buildSlideTermAnchors(slideTexts);

  const all: IndexedSegment[] = segments.map((s, i) => ({
    ...s,
    i,
    slide: 1,
    important: false,
  }));
  const totalDurSec = Math.max(1, all.length ? all[all.length - 1].end : 1);
  let cur = 1;
  const transitionHistory: string[] = [];
  const segByIdx = new Map<number, IndexedSegment>(all.map((s) => [s.i, s]));

  for (let b = 0; b < all.length; b += ANALYSIS_BATCH_SIZE) {
    const batch = all.slice(b, b + ANALYSIS_BATCH_SIZE);
    const ctx = all.slice(Math.max(0, b - ANALYSIS_CONTEXT_SIZE), b);
    const formatCtx = (s: IndexedSegment) =>
      `[${s.i}] (slide ${s.slide}, ${mmss(s.start)}) ${s.text}`;
    const formatLine = (s: IndexedSegment, localIdx: number) => {
      const prev = localIdx > 0 ? batch[localIdx - 1] : ctx[ctx.length - 1];
      const gap = s.pauseBefore ?? (prev ? s.start - prev.end : 0);
      const pauseTag = gap >= 2.5 ? `[PAUSE ${Math.round(gap)}s] ` : '';
      return `[${s.i}] (${mmss(s.start)}) ${pauseTag}${s.text}`;
    };

    const curSlideSnippet = String(slideTexts[cur - 1] || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
    const { hintBlock, extraCandidateSlides, stallCandidate } = findBatchAnchorHints(
      batch,
      anchorIndex,
      cur
    );
    const localWindow = buildLocalSlideWindow(slideTexts, cur, extraCandidateSlides);
    const batchStartSec = batch[0].start;
    const batchEndSec = batch[batch.length - 1].end;
    const startPct = Math.round((batchStartSec / totalDurSec) * 100);
    const endPct = Math.round((batchEndSec / totalDurSec) * 100);
    const historyBlock = transitionHistory.slice(-10).join('\n');

    const buildPrompt = (driftWarning = '') =>
      `SLIDES INDEX (N=${n}):\n${slidesIndex}\n\n` +
      (localWindow ? `ACTIVE & UPCOMING SLIDES (DETAIL):\n${localWindow}\n\n` : '') +
      (hintBlock
        ? `CANDIDATE ANCHORS (rare technical-term matches — high-signal hints, NOT blind overrides):\n${hintBlock}\n\n`
        : '') +
      `LECTURE PROGRESS: ${mmss(batchStartSec)}–${mmss(batchEndSec)} of ${mmss(totalDurSec)} (~${startPct}%–${endPct}% of recording; soft pacing reference only).\n` +
      `STARTING SLIDE: ${cur}${curSlideSnippet ? ` ("${curSlideSnippet}")` : ''}\n` +
      (historyBlock ? `RECENT TRANSITIONS:\n${historyBlock}\n\n` : '\n') +
      (driftWarning ? `CORRECTION NOTE: ${driftWarning}\n\n` : '') +
      `CONTEXT (already labeled):\n${ctx.map(formatCtx).join('\n') || '(none)'}\n\n` +
      `TO LABEL (${batch[0].i}..${batch[batch.length - 1].i}):\n${batch.map((s, idx) => formatLine(s, idx)).join('\n')}`;

    const runAnalysisCall = async (driftWarning = '') =>
      withRetry(
        async (model) => {
          const interaction = await ai.interactions.create({
            model,
            system_instruction: ANALYSIS_SYSTEM,
            input: buildPrompt(driftWarning),
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: ANALYSIS_SCHEMA,
            },
            generation_config: { thinking_level: 'medium' },
            store: false,
          });
          return parseJsonResponse<AnalysisAnswer>(interaction.output_text);
        },
        4,
        ANALYSIS_TIMEOUT_MS
      );

    // Snapshot original text/kind in case a catastrophic drift or stall triggers one corrective retry.
    const backup = batch.map((s) => ({ text: s.text, kind: s.kind }));
    let answer = (await runAnalysisCall()) || {};
    let result = applyBatch(batch, cur, answer, n);

    const isBigBackwardReset = n >= 12 && result.endSlide <= cur - 10;
    const isPrematureEndJump =
      n >= 12 && endPct < 45 && result.endSlide >= Math.max(10, Math.floor(n * 0.92));
    const isStalledSlide =
      n >= 25 && batch.length >= 40 && result.endSlide === cur && stallCandidate !== null;

    if (isBigBackwardReset || isPrematureEndJump || isStalledSlide) {
      const warning = isPrematureEndJump
        ? `Previous pass jumped near the very end (slide ${result.endSlide}/${n}) while only at ${endPct}% of the recording. Stay strictly anchored to slide ${cur} and upcoming slides unless the professor explicitly concludes the lecture.`
        : isBigBackwardReset
          ? `Previous pass reset sharply backward from slide ${cur} to ${result.endSlide}. Lectures flow forward sequentially unless the professor explicitly announces going back to an earlier slide.`
          : `Previous pass stayed frozen on slide ${cur} across the whole batch, even though ${stallCandidate!.distinctSegs} segments match rare technical terms from forward slide ${stallCandidate!.slide} (terms: ${stallCandidate!.terms.join(', ')}). Check carefully whether the professor actually moved forward to slide ${stallCandidate!.slide} or nearby slides.`;
      try {
        const retryAnswer = (await runAnalysisCall(warning)) || {};
        // Restore pre-pass segment text/kind before applying retry cleanly.
        batch.forEach((s, idx) => {
          s.text = backup[idx].text;
          s.kind = backup[idx].kind;
          delete s.why;
        });
        const retryResult = applyBatch(batch, cur, retryAnswer, n);
        const retryStillPremature =
          n >= 12 && endPct < 45 && retryResult.endSlide >= Math.max(10, Math.floor(n * 0.92));
        const retryStillBigBack = n >= 12 && retryResult.endSlide <= cur - 10;

        if (isStalledSlide && !isBigBackwardReset && !isPrematureEndJump) {
          const validForwardAdvance =
            !retryStillPremature &&
            !retryStillBigBack &&
            retryResult.endSlide > cur &&
            retryResult.endSlide <= Math.min(n, stallCandidate!.slide + 10);
          if (validForwardAdvance) {
            answer = retryAnswer;
            result = retryResult;
          } else {
            batch.forEach((s, idx) => {
              s.text = backup[idx].text;
              s.kind = backup[idx].kind;
              delete s.why;
            });
            result = applyBatch(batch, cur, answer, n);
          }
        } else if (!retryStillPremature && !retryStillBigBack) {
          answer = retryAnswer;
          result = retryResult;
        } else {
          // Keep the closer/more monotonic slide progression.
          const origDist = Math.abs(result.endSlide - cur);
          const retryDist = Math.abs(retryResult.endSlide - cur);
          if (retryDist < origDist) {
            result = retryResult;
          } else {
            batch.forEach((s, idx) => {
              s.text = backup[idx].text;
              s.kind = backup[idx].kind;
              delete s.why;
            });
            result = applyBatch(batch, cur, answer, n);
          }
        }
      } catch {
        // Keep original pass if retry fails transiently.
      }
    }

    let prevS = cur;
    for (const ch of result.changes) {
      if (ch.slide !== prevS) {
        const segObj = segByIdx.get(ch.seg);
        const t = segObj ? mmss(segObj.start) : '';
        const why = String(ch.matched_cue || ch.reason || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 60);
        const confTag = ch.confidence ? ` [${ch.confidence}]` : '';
        transitionHistory.push(`- ${prevS} -> ${ch.slide} (${t})${confTag}${why ? `: ${why}` : ''}`);
        prevS = ch.slide;
      }
    }

    cur = result.endSlide;
    if (options.onProgress) {
      await options.onProgress(Math.min(b + ANALYSIS_BATCH_SIZE, all.length), all.length);
    }
  }

  smoothSlideJumps(all);
  refineSlideBoundaries(all, anchorIndex);

  return all.map(({ start, end, text, slide, important, why, low, kind, pauseBefore }) => ({
    start,
    end,
    text,
    slide,
    important,
    ...(kind ? { kind } : {}),
    ...(important && why ? { why } : {}),
    ...(low ? { low: true } : {}),
    ...(pauseBefore && pauseBefore >= 2.5 ? { pauseBefore } : {}),
  }));
}

const AUDIO_TOPIC_SYSTEM = `You help university students turn a raw lecture recording (WITHOUT PDF slides) into a beautifully structured, easy-to-study outline.
You receive numbered transcript segments in chronological order (Egyptian Arabic and/or English technical terms).

Label ONLY segments under "TO LABEL". If "CONTEXT" is given, use it so you continue seamlessly without repeating the previous topic heading.

Do four things cleanly:
A) sections — divide the lecture into logical, coherent topic chapters/sections (NOT tiny 10-second bits, and NOT one giant block).
 - Aim for natural chapters of roughly 2 to 6 minutes each, shifting whenever the professor introduces a new concept, definition, rule, comparison, or worked example.
 - On the first batch (when starting at seg 0), always include a section starting at seg 0.
 - On later batches, only start a new section if the topic genuinely shifts; otherwise the first segments continue the previous topic.
 - "title": crisp, informative Arabic heading (3–9 words) keeping English technical terms in Latin script (e.g., "مقدمة في Database Normalization").
B) important — ${IMPORTANCE_RUBRIC}
C) corrections — fix clear speech-recognition errors AND ANY English word transliterated into Arabic letters.
 - MANDATORY: Convert ALL Arabic-transliterated English terms, acronyms, names, and phrases to exact English Latin spelling (e.g., "نورمالايزيشن" -> "normalization", "كويري" -> "query", "داتابيز" -> "database", "فانكشن" -> "function", "سي بي يو" -> "CPU", "إيه بي آي" -> "API", "ريسبتور" -> "receptor"). Keep Arabic prefixes cleanly spaced (e.g., "الـ query").
 - Keep genuine Arabic words in Arabic script and the professor's Egyptian dialect. Never translate or summarize.
D) kinds — label segments:
 - "extra": vivid example, analogy, intuition, comparison, or warning.
 - "side": non-content talk (attendance, jokes, mic checks, breaks, exam logistics).

Respond strictly with one JSON object matching the schema.`;

const AUDIO_TOPIC_SCHEMA = {
  type: 'object',
  properties: {
    sections: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          startSeg: { type: 'integer' },
          title: { type: 'string' },
        },
        required: ['startSeg', 'title'],
      },
    },
    corrections: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seg: { type: 'integer' },
          text: { type: 'string' },
        },
        required: ['seg', 'text'],
      },
    },
    kinds: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seg: { type: 'integer' },
          kind: { type: 'string', enum: ['extra', 'side'] },
        },
        required: ['seg', 'kind'],
      },
    },
    important: IMPORTANT_ENTRY_SCHEMA,
  },
  required: ['sections', 'important'],
};

interface AudioTopicAnswer {
  sections?: { startSeg: number; title: string }[];
  corrections?: { seg: number; text: string }[];
  kinds?: { seg: number; kind: SegmentKind }[];
  important?: RawImportantEntry[];
}

export async function analyzeAudioOnly(
  segments: TranscriptSegment[],
  options: {
    onProgress?: (done: number, total: number) => Promise<void> | void;
  } = {}
): Promise<{ segments: AnalyzedSegment[]; topicTitles: string[] }> {
  const ai = getClient();
  const all: IndexedSegment[] = segments.map((s, i) => ({
    ...s,
    i,
    slide: 1,
    important: false,
  }));

  const topicTitles: string[] = [];

  for (let b = 0; b < all.length; b += AUDIO_TOPIC_BATCH_SIZE) {
    const batch = all.slice(b, b + AUDIO_TOPIC_BATCH_SIZE);
    const ctx = all.slice(Math.max(0, b - ANALYSIS_CONTEXT_SIZE), b);
    const first = batch[0].i;
    const last = batch[batch.length - 1].i;
    const prevTopic = topicTitles.length ? topicTitles[topicTitles.length - 1] : '';
    const recentTopics = topicTitles.slice(-4).map((t, idx) => `${topicTitles.length - Math.min(4, topicTitles.length) + idx + 1}. ${t}`).join('\n');
    const ctxBlock = ctx.length
      ? `CURRENT TOPIC: ${prevTopic}\n` +
        (recentTopics ? `RECENT TOPICS:\n${recentTopics}\n` : '') +
        `CONTEXT (already labeled):\n${ctx.map((s) => `[${s.i}] (${mmss(s.start)}) ${s.text}`).join('\n')}\n\n`
      : '';
    const lines = batch
      .map((s, localIdx) => {
        const prev = localIdx > 0 ? batch[localIdx - 1] : ctx[ctx.length - 1];
        const gap = s.pauseBefore ?? (prev ? s.start - prev.end : 0);
        const pauseTag = gap >= 2.5 ? `[PAUSE ${Math.round(gap)}s] ` : '';
        return `[${s.i}] (${mmss(s.start)}) ${pauseTag}${s.text}`;
      })
      .join('\n');
    const content = `${ctxBlock}TO LABEL (${first}..${last}):\n${lines}`;

    const answer = await withRetry(
      async (model) => {
        const interaction = await ai.interactions.create({
          model,
          system_instruction: AUDIO_TOPIC_SYSTEM,
          input: content,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: AUDIO_TOPIC_SCHEMA,
          },
          generation_config: { thinking_level: 'low' },
          store: false,
        });
        return parseJsonResponse<AudioTopicAnswer>(interaction.output_text);
      },
      4,
      ANALYSIS_TIMEOUT_MS
    );

    const byIndex = new Map<number, IndexedSegment>(batch.map((s) => [s.i, s]));
    for (const k of answer.kinds || []) {
      const s = byIndex.get(k.seg);
      if (s && (k.kind === 'extra' || k.kind === 'side')) {
        s.kind = k.kind;
      }
    }
    for (const c of answer.corrections || []) {
      const s = byIndex.get(c.seg);
      const t = String(c.text || '').trim();
      if (s && t && t.length >= s.text.length * 0.5 && t.length <= s.text.length * 2.2) {
        s.text = t;
      }
    }

    const validSecs = (answer.sections || [])
      .filter(
        (sec) =>
          Number.isInteger(sec.startSeg) &&
          sec.startSeg >= first &&
          sec.startSeg <= last &&
          String(sec.title || '').trim()
      )
      .sort((a, b2) => a.startSeg - b2.startSeg);

    const dedupedSecs: { startSeg: number; title: string }[] = [];
    for (const sec of validSecs) {
      const cleanTitle = String(sec.title).trim().slice(0, 120);
      if (dedupedSecs.length && dedupedSecs[dedupedSecs.length - 1].startSeg === sec.startSeg) {
        continue;
      }
      // Avoid duplicating the previous batch's topic heading at batch boundary.
      if (!dedupedSecs.length && prevTopic && normalizeForDup(cleanTitle) === normalizeForDup(prevTopic)) {
        continue;
      }
      dedupedSecs.push({ startSeg: sec.startSeg, title: cleanTitle });
    }

    let currentTopicNum = topicTitles.length;
    let secIdx = 0;

    // On first batch, ensure seg 0 has a topic.
    if (topicTitles.length === 0) {
      if (!dedupedSecs.length || dedupedSecs[0].startSeg > first) {
        dedupedSecs.unshift({ startSeg: first, title: 'مقدمة المحاضرة' });
      }
      currentTopicNum = 1;
    }

    const newTopicStartNums: { startSeg: number; topicNum: number }[] = [];
    for (const sec of dedupedSecs) {
      topicTitles.push(sec.title);
      newTopicStartNums.push({ startSeg: sec.startSeg, topicNum: topicTitles.length });
    }

    for (const s of batch) {
      while (secIdx < newTopicStartNums.length && newTopicStartNums[secIdx].startSeg <= s.i) {
        currentTopicNum = newTopicStartNums[secIdx].topicNum;
        secIdx++;
      }
      s.slide = Math.max(1, currentTopicNum);
    }
    refineImportantSegments(batch, answer.important, (s) => s.i);

    if (options.onProgress) {
      await options.onProgress(Math.min(b + AUDIO_TOPIC_BATCH_SIZE, all.length), all.length);
    }
  }

  if (!topicTitles.length) {
    topicTitles.push('محتوى المحاضرة');
  }

  return {
    topicTitles,
    segments: all.map(({ start, end, text, slide, important, why, low, kind, pauseBefore }) => ({
      start,
      end,
      text,
      slide,
      important,
      ...(kind ? { kind } : {}),
      ...(important && why ? { why } : {}),
      ...(low ? { low: true } : {}),
      ...(pauseBefore && pauseBefore >= 2.5 ? { pauseBefore } : {}),
    })),
  };
}

const SUMMARY_SYSTEM = `You turn university lecture content into a crystal-clear, accurate, exam-ready Arabic study guide.
For EVERY slide or topic section provided, produce a polished structured summary keeping ALL English words, everyday spoken medical/academic English words, technical/scientific terms, formulas, acronyms, and numbers strictly in English Latin script — NEVER transliterate ANY English word into Arabic letters (e.g., write "pregnancy" not "البريجنانسي", "lactation" not "اللاكتيشن", "teratogenicity" not "التيراتوجينيسيتي", "dose" not "الدوز", "database" not "داتابيز", "CPU" not "سي بي يو").
Quality Rules:
- NEVER write vague filler like "يتحدث الدكتور عن..." or "يشرح السلايد مفهوم...". State the actual fact, definition, rule, formula, or distinction directly!
- "title": crisp, informative Arabic heading (3–9 words max).
- "takeaway": ONE sharp, complete sentence capturing the single most important idea or rule.
- "bullets": 2 to 6 dense, scannable study bullets:
  * Preserve exact definitions, formulas, steps, conditions, numbers, and comparisons ("الفرق بين X و Y").
  * Include valuable examples, analogies, or intuition the professor added beyond the slide text.
  * If a long transcript contains "[...]" markers, synthesize key points from BOTH before and after the marker — never summarize only the opening.
  * Prefix a point with "مهم للامتحان: " ONLY if that specific point is tagged [IMPORTANT] (explicitly stressed by the professor in the transcript) — NEVER guess or infer exam importance yourself.
- "keyTerms": 0 to 5 essential technical terms, formulas, or acronyms introduced here.
- "examTip": optional short warning/note ONLY if there is an [IMPORTANT] segment explicitly flagged by the professor as an exam alert, must-know, trap, or common mistake; omit otherwise (do NOT invent exam tips).
- Ignore attendance, jokes, mic checks, and filler chatter.
- Do not fabricate facts outside the provided text and transcript.
- Return an entry for EVERY section that has meaningful content (do not skip sections!).
Return valid JSON matching the schema.`;

const SUMMARY_SCHEMA = {
  type: 'object',
  properties: {
    summaries: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          slide: { type: 'integer' },
          title: { type: 'string' },
          takeaway: { type: 'string' },
          bullets: {
            type: 'array',
            items: { type: 'string' },
          },
          keyTerms: {
            type: 'array',
            items: { type: 'string' },
          },
          examTip: { type: 'string' },
        },
        required: ['slide', 'bullets'],
      },
    },
  },
  required: ['summaries'],
};

interface SlideInput {
  slide: number;
  slideText: string;
  transcript: string;
}

async function runSummaryBatch(
  ai: GoogleGenAI,
  batch: SlideInput[],
  unitLabel: string,
  isTopicMode: boolean,
  maxSlide: number
): Promise<SlideSummary[]> {
  const prompt = batch
    .map(
      (item) =>
        `=== ${unitLabel} ${item.slide} ===\n${isTopicMode ? 'SUGGESTED HEADING' : 'SLIDE TEXT'}: ${item.slideText || '(none)'}\n${isTopicMode ? 'TRANSCRIPT' : 'PROFESSOR SAID'}: ${item.transcript || '(no speech on this slide)'}`
    )
    .join('\n\n');

  const res = await withRetry(async (model) => {
    const interaction = await ai.interactions.create({
      model,
      system_instruction: SUMMARY_SYSTEM,
      input: prompt,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: SUMMARY_SCHEMA,
      },
      generation_config: { thinking_level: 'low' },
      store: false,
    });
    return parseJsonResponse<{ summaries?: SlideSummary[] }>(interaction.output_text);
  });

  return (res.summaries || []).filter(
    (s) =>
      Number.isInteger(s.slide) &&
      s.slide >= 1 &&
      s.slide <= maxSlide &&
      Array.isArray(s.bullets) &&
      s.bullets.length > 0
  );
}

export async function generateSlideSummaries(
  segments: AnalyzedSegment[],
  slideTexts: string[],
  options: {
    sectionMode?: SectionMode;
    onProgress?: (done: number, total: number) => Promise<void> | void;
  } = {}
): Promise<SlideSummary[]> {
  const ai = getClient();
  const isTopicMode = options.sectionMode === 'topics';
  const unitLabel = isTopicMode ? 'TOPIC SECTION' : 'SLIDE';

  const bySlide = new Map<number, string[]>();
  for (const s of segments) {
    if (s.kind === 'side' && !s.important) continue;
    const list = bySlide.get(s.slide) || [];
    list.push(s.important ? `[IMPORTANT: ${s.why || 'مهم'}] ${s.text}` : s.text);
    bySlide.set(s.slide, list);
  }

  const inputs: SlideInput[] = [];
  for (let i = 0; i < slideTexts.length; i++) {
    const slide = i + 1;
    const transcript = (bySlide.get(slide) || []).join(' ').trim();
    const slideText = String(slideTexts[i] || '').trim();
    if (!transcript && slideText.length < 15) continue;
    inputs.push({
      slide,
      slideText: slideText.slice(0, 2400),
      transcript: condenseTranscriptForSummary(transcript, 12000),
    });
  }

  if (!inputs.length) return [];

  // Dynamic batching by both slide count and char weight so dense 1-2h lecture slides never crowd one call.
  const batches: SlideInput[][] = [];
  let currentBatch: SlideInput[] = [];
  let currentChars = 0;
  for (const inp of inputs) {
    const weight = inp.slideText.length + inp.transcript.length + 120;
    if (
      currentBatch.length > 0 &&
      (currentBatch.length >= SUMMARY_BATCH_SIZE ||
        currentChars + weight > SUMMARY_BATCH_CHAR_BUDGET)
    ) {
      batches.push(currentBatch);
      currentBatch = [];
      currentChars = 0;
    }
    currentBatch.push(inp);
    currentChars += weight;
  }
  if (currentBatch.length > 0) batches.push(currentBatch);

  let done = 0;
  const batchResults = await mapWithConcurrency(batches, SUMMARY_CONCURRENCY, async (batch) => {
    const got = await runSummaryBatch(ai, batch, unitLabel, isTopicMode, slideTexts.length);
    done += batch.length;
    if (options.onProgress) {
      await options.onProgress(Math.min(done, inputs.length), inputs.length);
    }
    return got;
  });

  const deduped = new Map<number, SlideSummary>();
  const absorb = (items: SlideSummary[]) => {
    for (const s of items) {
      const cleanTerms = Array.isArray(s.keyTerms)
        ? [...new Set(s.keyTerms.map((t) => String(t || '').trim()).filter(Boolean))].slice(0, 5)
        : [];
      const takeaway = typeof s.takeaway === 'string' ? s.takeaway.trim().slice(0, 280) : '';
      const examTip = typeof s.examTip === 'string' ? s.examTip.trim().slice(0, 260) : '';
      deduped.set(s.slide, {
        slide: s.slide,
        ...(s.title ? { title: String(s.title).trim().slice(0, 120) } : {}),
        ...(takeaway ? { takeaway } : {}),
        bullets: s.bullets
          .map((b) => String(b || '').trim())
          .filter(Boolean)
          .slice(0, 6),
        ...(cleanTerms.length ? { keyTerms: cleanTerms } : {}),
        ...(examTip ? { examTip } : {}),
      });
    }
  };
  absorb(batchResults.flat());

  // Completeness pass: recover ALL substantial slides/topics that any batch skipped, in small reliable chunks.
  const missed = inputs.filter(
    (inp) => !deduped.has(inp.slide) && (inp.transcript.length >= 120 || inp.slideText.length >= 120)
  );
  if (missed.length > 0) {
    const RECOVERY_BATCH_SIZE = 8;
    for (let i = 0; i < missed.length; i += RECOVERY_BATCH_SIZE) {
      try {
        const chunk = missed.slice(i, i + RECOVERY_BATCH_SIZE);
        const recovered = await runSummaryBatch(ai, chunk, unitLabel, isTopicMode, slideTexts.length);
        absorb(recovered);
      } catch {
        // Non-fatal: keep all summaries already generated.
      }
    }
  }

  return [...deduped.values()].sort((a, b) => a.slide - b.slide);
}

export async function generateLectureOverview(
  title: string,
  summaries: SlideSummary[],
  segments: AnalyzedSegment[],
  sectionMode: SectionMode = 'slides',
  slideTexts: string[] = []
): Promise<string> {
  const ai = getClient();
  const unitLabel = sectionMode === 'topics' ? 'محور' : 'سلايد';
  let outlineLines = '';

  if (summaries.length) {
    outlineLines = sampleEvenly(summaries, 60)
      .map((s) => `- ${s.title || `${unitLabel} ${s.slide}`}: ${s.takeaway || s.bullets[0] || ''}`)
      .join('\n')
      .slice(0, 8000);
  } else if (segments.length) {
    const important = sampleEvenly(
      segments.filter((s) => s.important),
      20
    ).map((s) => `[مهم] ${s.text}`);
    const body = sampleEvenly(
      segments.filter((s) => s.kind !== 'side'),
      90
    )
      .map((s) => s.text)
      .join(' ')
      .slice(0, 5000);
    outlineLines = [important.join('\n'), body].filter(Boolean).join('\n\n');
  } else if (slideTexts.length) {
    outlineLines = sampleEvenly(
      slideTexts.map((t, i) => `[${unitLabel} ${i + 1}] ${String(t || '').trim().slice(0, 140)}`).filter((line) => line.length > 10),
      55
    )
      .join('\n')
      .slice(0, 6000);
  }

  if (!outlineLines.trim()) return '';

  const prompt = `Lecture title: ${title}\n\nContent outline:\n${outlineLines}\n\nWrite a crisp, polished Arabic executive overview (2 to 3 clear sentences max) telling a student directly what this lecture covers and what to focus on most. Keep English technical terms in Latin script. No markdown, no headings, no bullet points.`;

  try {
    const res = await withRetry(async (model) => {
      const interaction = await ai.interactions.create({
        model,
        input: prompt,
        generation_config: { thinking_level: fastThinkingLevel(model) },
        store: false,
      });
      return String(interaction.output_text || '').trim();
    }, 3);
    return res.replace(/^["«]|["»]$/g, '').slice(0, 550);
  } catch {
    return '';
  }
}

const STUDY_KIT_SYSTEM = `You are a university exam prep tutor helping Egyptian students revise from their lecture slides and professor's recording.
Generate BOTH:
1. "quiz": 8 high-quality multiple-choice questions (MCQ) testing true understanding and details emphasized by the professor (prioritize segments marked [IMPORTANT]).
   - Each question has exactly 4 plausible, distinct options (no obvious joke distractors).
   - "correctIndex": integer 0..3 pointing to the single correct option.
   - "explanation": concise 1-2 sentence Arabic explanation keeping English technical terms in Latin letters.
   - "slide": integer slide number (1..N) where the concept was taught.
2. "flashcards": 10 crisp active-recall flashcards.
   - "front": short question, concept, or term to recall.
   - "back": clear, direct exam-ready answer.
   - "slide": integer slide number (1..N).
Rules:
- Write explanations and prompts in clear Arabic while preserving English technical terms, formulas, and acronyms in Latin script.
- Ground every question and flashcard strictly in the provided lecture content. Never invent outside facts.
- Avoid trivial questions about attendance, jokes, or course logistics.
Return valid JSON matching the schema.`;

const STUDY_KIT_SCHEMA = {
  type: 'object',
  properties: {
    quiz: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          options: { type: 'array', items: { type: 'string' } },
          correctIndex: { type: 'integer' },
          explanation: { type: 'string' },
          slide: { type: 'integer' },
        },
        required: ['question', 'options', 'correctIndex', 'explanation', 'slide'],
      },
    },
    flashcards: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          front: { type: 'string' },
          back: { type: 'string' },
          slide: { type: 'integer' },
        },
        required: ['front', 'back', 'slide'],
      },
    },
  },
  required: ['quiz', 'flashcards'],
};

export async function generateStudyKit(
  segments: AnalyzedSegment[],
  slideSummaries: SlideSummary[],
  slideCount: number,
  sectionMode: SectionMode = 'slides'
): Promise<StudyKit> {
  const ai = getClient();
  const unit = sectionMode === 'topics' ? 'topic' : 'slide';

  const importantLines = sampleEvenly(
    segments.filter((s) => s.important),
    48
  ).map((s) => `[${unit} ${s.slide}] [IMPORTANT: ${s.why || 'مهم'}] ${s.text}`);

  const allSummaryLines = (slideSummaries || []).map(
    (sum) =>
      `[${unit} ${sum.slide}] ${sum.title || ''}: ${sum.takeaway ? `${sum.takeaway} — ` : ''}${sum.bullets.join(' | ')}`
  );
  const SUMMARY_KIT_BUDGET = 18000;
  let summaryBlock = allSummaryLines.join('\n');
  if (summaryBlock.length > SUMMARY_KIT_BUDGET && allSummaryLines.length > 0) {
    const perLineBudget = Math.max(180, Math.floor(SUMMARY_KIT_BUDGET / allSummaryLines.length));
    summaryBlock = allSummaryLines
      .map((line) => (line.length > perLineBudget ? `${line.slice(0, perLineBudget - 1)}…` : line))
      .join('\n')
      .slice(0, SUMMARY_KIT_BUDGET);
  }

  const fallbackTranscript = allSummaryLines.length
    ? ''
    : sampleEvenly(
        segments.filter((s) => s.kind !== 'side'),
        220
      )
        .map((s) => `[${unit} ${s.slide}] ${s.text}`)
        .join('\n')
        .slice(0, SUMMARY_KIT_BUDGET);

  const input =
    `TOTAL ${sectionMode === 'topics' ? 'TOPICS' : 'SLIDES'}: ${Math.max(1, slideCount)}\n\n` +
    (importantLines.length
      ? `PROFESSOR EXAM EMPHASIS:\n${importantLines.join('\n')}\n\n`
      : '') +
    (allSummaryLines.length
      ? `SECTION SUMMARIES:\n${summaryBlock}`
      : `TRANSCRIPT EXCERPTS:\n${fallbackTranscript}`);

  const raw = await withRetry(async (model) => {
    const interaction = await ai.interactions.create({
      model,
      system_instruction: STUDY_KIT_SYSTEM,
      input,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: STUDY_KIT_SCHEMA,
      },
      generation_config: { thinking_level: 'low' },
      store: false,
    });
    return parseJsonResponse<{
      quiz?: Partial<McqQuestion>[];
      flashcards?: Partial<Flashcard>[];
    }>(interaction.output_text);
  });

  const clampSlide = (n: unknown) => {
    const v = Number(n);
    if (!Number.isFinite(v)) return 1;
    return Math.min(Math.max(1, Math.round(v)), Math.max(1, slideCount));
  };

  const quiz: McqQuestion[] = (raw.quiz || [])
    .filter(
      (q) =>
        typeof q.question === 'string' &&
        q.question.trim().length > 4 &&
        Array.isArray(q.options) &&
        q.options.length >= 2
    )
    .map((q) => {
      const options = (q.options || [])
        .map((o) => String(o || '').trim())
        .filter(Boolean)
        .slice(0, 4);
      const ci = Number(q.correctIndex);
      const correctIndex =
        Number.isInteger(ci) && ci >= 0 && ci < options.length ? ci : 0;
      return {
        question: String(q.question).trim(),
        options,
        correctIndex,
        explanation: String(q.explanation || '').trim(),
        slide: clampSlide(q.slide),
      };
    })
    .filter((q) => q.options.length === 4)
    .slice(0, 12);

  const flashcards: Flashcard[] = (raw.flashcards || [])
    .filter(
      (f) =>
        typeof f.front === 'string' &&
        f.front.trim().length > 1 &&
        typeof f.back === 'string' &&
        f.back.trim().length > 1
    )
    .map((f) => ({
      front: String(f.front).trim(),
      back: String(f.back).trim(),
      slide: clampSlide(f.slide),
    }))
    .slice(0, 16);

  return {
    quiz,
    flashcards,
    generatedAt: new Date().toISOString(),
  };
}

const VIDEO_OCR_SYSTEM = `You read university lecture presentation slide screenshots captured from a recorded video.
For each numbered image attached in order, return one object matching the schema:
- index: the 1-based slide index stated right before that image.
- is_slide: true if the image shows a presentation slide, whiteboard, diagram, code, formula, or lecture title; false ONLY if it is a blank/black/loading screen, transition blur, or pure talking-head webcam frame with no educational content.
- title: concise title visible on the slide (verbatim, empty string if none).
- text: all clear visible text, bullet points, formulas, and English/Arabic technical terms (verbatim; ALWAYS keep English words and acronyms in English Latin letters, never transliterate them into Arabic letters; never invent facts).

Respond strictly with one JSON object matching the schema.`;

const VIDEO_OCR_SCHEMA = {
  type: 'object',
  properties: {
    slides: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer' },
          is_slide: { type: 'boolean' },
          title: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['index', 'is_slide', 'text'],
      },
    },
  },
  required: ['slides'],
};

interface VideoOcrItem {
  index: number;
  is_slide?: boolean;
  title?: string;
  text?: string;
}

export async function extractTextsFromVideoSlides(
  mediaDir: string,
  frames: VideoSlideFrame[],
  options: {
    onProgress?: (done: number, total: number) => Promise<void> | void;
  } = {}
): Promise<{
  frames: VideoSlideFrame[];
  slideTexts: string[];
  slideAssets: PptSlideAsset[];
}> {
  if (!frames.length) {
    return { frames: [], slideTexts: [], slideAssets: [] };
  }
  const ai = getClient();
  const BATCH_SIZE = 10;
  const OCR_CONCURRENCY = 3;
  const OCR_DEADLINE_MS = Date.now() + 240_000;
  const ocrByOrigIndex = new Map<number, VideoOcrItem>();
  let done = 0;

  const batches: { startIdx: number; items: VideoSlideFrame[] }[] = [];
  for (let b = 0; b < frames.length; b += BATCH_SIZE) {
    batches.push({ startIdx: b, items: frames.slice(b, b + BATCH_SIZE) });
  }

  await mapWithConcurrency(batches, OCR_CONCURRENCY, async ({ startIdx: b, items: batch }) => {
    if (Date.now() > OCR_DEADLINE_MS) {
      done = Math.min(done + batch.length, frames.length);
      if (options.onProgress) {
        await options.onProgress(done, frames.length);
      }
      return;
    }

    const inputParts: ({ type: 'text'; text: string } | { type: 'image'; mime_type: string; data: string })[] = [
      {
        type: 'text',
        text: `Read the following ${batch.length} lecture video frames in order and extract their visible slide title and text verbatim.`,
      },
    ];

    for (let j = 0; j < batch.length; j++) {
      const f = batch[j];
      const fullPath = path.join(mediaDir, f.filename);
      let b64 = '';
      try {
        b64 = (await fsp.readFile(fullPath)).toString('base64');
      } catch {
        continue;
      }
      inputParts.push({
        type: 'text',
        text: `Frame index ${b + j + 1} (timestamp ${mmss(f.startSec)}–${mmss(f.endSec)}):`,
      });
      inputParts.push({
        type: 'image',
        mime_type: 'image/jpeg',
        data: b64,
      });
    }

    try {
      const answer = await withRetry(
        async (model) => {
          const interaction = await ai.interactions.create({
            model,
            system_instruction: VIDEO_OCR_SYSTEM,
            input: inputParts as Parameters<typeof ai.interactions.create>[0]['input'],
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: VIDEO_OCR_SCHEMA,
            },
            generation_config: { thinking_level: fastThinkingLevel(model) },
            store: false,
          });
          return parseJsonResponse<{ slides?: VideoOcrItem[] }>(interaction.output_text);
        },
        2,
        35_000
      );

      for (const item of answer.slides || []) {
        const idx = Number(item.index);
        if (Number.isInteger(idx) && idx >= b + 1 && idx <= b + batch.length) {
          ocrByOrigIndex.set(idx, item);
        }
      }
    } catch {
      // Keep frames with empty OCR text if a batch fails transiently so slide images are never lost.
    }

    done = Math.min(done + batch.length, frames.length);
    if (options.onProgress) {
      await options.onProgress(done, frames.length);
    }
  });

  // Filter out non-slide frames ONLY if enough real slides remain.
  const candidateKept: { frame: VideoSlideFrame; title: string; text: string }[] = [];
  const droppedFiles: string[] = [];

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const ocr = ocrByOrigIndex.get(i + 1);
    const isSlide = ocr ? ocr.is_slide !== false : true;
    if (!isSlide) {
      droppedFiles.push(f.filename);
      continue;
    }
    candidateKept.push({
      frame: f,
      title: String(ocr?.title || '').replace(/\s+/g, ' ').trim().slice(0, 140),
      text: String(ocr?.text || '').trim(),
    });
  }

  const finalEntries =
    candidateKept.length >= 2
      ? candidateKept
      : frames.map((f, i) => {
          const ocr = ocrByOrigIndex.get(i + 1);
          return {
            frame: f,
            title: String(ocr?.title || '').replace(/\s+/g, ' ').trim().slice(0, 140),
            text: String(ocr?.text || '').trim(),
          };
        });

  if (candidateKept.length >= 2) {
    for (const filename of droppedFiles) {
      await fsp.rm(path.join(mediaDir, filename), { force: true }).catch(() => {});
    }
  }

  const totalEnd = frames[frames.length - 1].endSec;
  const renumberedFrames: VideoSlideFrame[] = [];
  const slideTexts: string[] = [];
  const slideAssets: PptSlideAsset[] = [];

  for (let idx = 0; idx < finalEntries.length; idx++) {
    const entry = finalEntries[idx];
    const slideNum = idx + 1;
    const startSec = idx === 0 ? 0 : entry.frame.startSec;
    const endSec =
      idx === finalEntries.length - 1 ? totalEnd : finalEntries[idx + 1].frame.startSec;

    renumberedFrames.push({
      ...entry.frame,
      slide: slideNum,
      startSec: Number(startSec.toFixed(2)),
      endSec: Number(Math.max(startSec, endSec).toFixed(2)),
    });
    const combined = [entry.title, entry.text].filter(Boolean).join('\n').trim();
    slideTexts.push(combined || `Slide ${slideNum}`);
    slideAssets.push({
      slide: slideNum,
      ...(entry.title ? { title: entry.title } : {}),
      text: entry.text,
      renderedImage: entry.frame.filename,
      media: [],
      externalLinks: [],
    });
  }

  return { frames: renumberedFrames, slideTexts, slideAssets };
}

/**
 * Ground-truth alignment for video lectures: maps each transcript segment directly
 * to whichever slide was actually shown on screen at that segment's midpoint timestamp.
 */
export function alignSegmentsByVideoTimestamps(
  segments: TranscriptSegment[],
  frames: VideoSlideFrame[]
): AnalyzedSegment[] {
  if (!frames.length) {
    return segments.map((s) => ({ ...s, slide: 1, important: false }));
  }
  const sorted = [...frames].sort((a, b) => a.startSec - b.startSec);
  return segments.map((s) => {
    const mid = (s.start + s.end) / 2;
    let chosen = sorted[0].slide;
    for (const f of sorted) {
      if (mid >= f.startSec) {
        chosen = f.slide;
      } else {
        break;
      }
    }
    return {
      ...s,
      slide: chosen,
      important: false,
    };
  });
}

const VIDEO_ANNOTATE_SYSTEM = `You annotate a university lecture transcript whose slide numbers are ALREADY accurately synced from the recorded video frames.
Do NOT change slide numbers.
Return strictly one JSON object with:
- important: ${IMPORTANCE_RUBRIC}
- corrections: fix clear ASR spelling errors, dropped English technical terms, AND MANDATORY conversion of ALL English words/terms/acronyms written in Arabic letters (transliteration) back to exact English Latin spelling (matching the slide text when visible, or standard English spelling otherwise — e.g., "داتابيز" -> "database", "نورماليزيشن" -> "normalization", "فانكشن" -> "function", "كلاس" -> "class", "ألجوريزم" -> "algorithm", "سي بي يو" -> "CPU", "إيه بي آي" -> "API", "ريسبتور" -> "receptor", "كويري" -> "query", with prefixes spaced like "الـ database"). Keep genuine Egyptian Arabic words in Arabic script; never translate or summarize.
- kinds: "extra" (added example/analogy/nuance) or "side" (greetings, admin, jokes, mic checks).`;

const VIDEO_ANNOTATE_SCHEMA = {
  type: 'object',
  properties: {
    important: IMPORTANT_ENTRY_SCHEMA,
    corrections: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seg: { type: 'integer' },
          text: { type: 'string' },
        },
        required: ['seg', 'text'],
      },
    },
    kinds: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seg: { type: 'integer' },
          kind: { type: 'string', enum: ['extra', 'side'] },
        },
        required: ['seg', 'kind'],
      },
    },
  },
  required: ['important'],
};

export async function annotateVideoSegments(
  segments: AnalyzedSegment[],
  slideTexts: string[],
  options: {
    onProgress?: (done: number, total: number) => Promise<void> | void;
  } = {}
): Promise<AnalyzedSegment[]> {
  if (!segments.length) return [];
  const ai = getClient();
  const BATCH_SIZE = 100;
  const out = segments.map((s) => ({ ...s }));

  for (let b = 0; b < out.length; b += BATCH_SIZE) {
    const batch = out.slice(b, b + BATCH_SIZE);
    const usedSlides = Array.from(new Set(batch.map((s) => s.slide))).sort((a, b) => a - b);
    const slideBlock = usedSlides
      .map((sNum) => {
        const txt = String(slideTexts[sNum - 1] || '').replace(/\s+/g, ' ').trim().slice(0, 500);
        return `[Slide ${sNum}] ${txt || '(image slide)'}`;
      })
      .join('\n');
    const segBlock = batch
      .map((s, idx) => `[${b + idx}] (slide ${s.slide}, ${mmss(s.start)}) ${s.text}`)
      .join('\n');

    try {
      const answer = await withRetry(
        async (model) => {
          const interaction = await ai.interactions.create({
            model,
            system_instruction: VIDEO_ANNOTATE_SYSTEM,
            input: `SLIDE TEXTS:\n${slideBlock}\n\nSEGMENTS:\n${segBlock}`,
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: VIDEO_ANNOTATE_SCHEMA,
            },
            generation_config: { thinking_level: 'low' },
            store: false,
          });
          return parseJsonResponse<{
            important?: RawImportantEntry[];
            corrections?: { seg: number; text: string }[];
            kinds?: { seg: number; kind: SegmentKind }[];
          }>(interaction.output_text);
        },
        3,
        ANALYSIS_TIMEOUT_MS
      );

      for (const k of answer.kinds || []) {
        if (k.seg >= b && k.seg < b + batch.length && (k.kind === 'extra' || k.kind === 'side')) {
          out[k.seg].kind = k.kind;
        }
      }
      for (const c of answer.corrections || []) {
        if (c.seg >= b && c.seg < b + batch.length) {
          const t = String(c.text || '').trim();
          const cur = out[c.seg].text;
          if (t && t.length >= cur.length * 0.5 && t.length <= cur.length * 2.2) {
            out[c.seg].text = t;
          }
        }
      }
      refineImportantSegments(batch, answer.important, (_s, localIdx) => b + localIdx);
    } catch {
      // Keep exact timestamp-synced segments intact, and still apply the deterministic recall net.
      refineImportantSegments(batch, [], (_s, localIdx) => b + localIdx);
    }

    if (options.onProgress) {
      await options.onProgress(Math.min(b + BATCH_SIZE, out.length), out.length);
    }
  }
  return out;
}

const GENERIC_PLACEHOLDER_TITLES = new Set([
  'محاضرة',
  'محاضره',
  'محاضرة جديدة',
  'محاضره جديده',
  'محاضرة بدون عنوان',
  'محاضره بدون عنوان',
  'محاضرة مسجلة',
  'محاضره مسجله',
  'محاضرة مستعادة',
  'محاضره مستعاده',
  'محاضرة قيد التسمية',
  'محاضرة قيد التسمية…',
  'محاضرة قيد التحليل',
  'محاضرة قيد التحليل…',
  'تسجيل صوتي',
  'تسجيل مباشر',
  'untitled',
  'new lecture',
  'lecture',
  'lecture recording',
  'voice recording',
  'audio recording',
  'recording',
  'video',
  'audio',
  'slides',
  'document',
  'file',
]);

const UNINFORMATIVE_FILENAME_PATTERNS: RegExp[] = [
  /\.(mp4|mov|mkv|avi|webm|mp3|m4a|wav|ogg|aac|flac|pdf|pptx?|key|odp)$/i,
  /^(?:document|doc|video|vid|audio|aud|voice|rec|recording|file|img|dsc|pxl|screen(?:[\s_\-]*record(?:ing)?)?|clip|whatsapp[\s_\-]*(?:audio|video|ptt|image)?|telegram[\s_\-]*(?:audio|video|file)?|lecture|lec|chapter|ch|part|pt|slide|slides|presentation|export|download|output|temp|tmp)[\s_\-]*\d[\d\s_\-.:()]*$/i,
  /^(?:document|doc|video|vid|audio|aud|voice|rec|recording|file|img|dsc|pxl|clip)[\s_\-]*$/i,
  /^\d[\d\s_\-.:()]*$/,
  /^[a-f0-9]{10,}$/i,
  /^(?:copy\s+of\s+)?(?:unnamed|untitled|new[\s_\-]+(?:doc|file|video|audio|recording|lecture))/i,
];

function normalizeTitleCompare(s: string): string {
  return String(s || '')
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[_\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isFilenameOrPlaceholderTitle(
  rawTitle?: string | null,
  fileNames: Array<string | undefined | null> = []
): boolean {
  const clean = String(rawTitle || '').trim();
  if (clean.length < 3) return true;

  // Contains a raw media/document extension directly.
  if (/\.(mp4|mov|mkv|avi|webm|mp3|m4a|wav|ogg|aac|flac|pdf|pptx?|key|odp)$/i.test(clean)) {
    return true;
  }

  const normalized = normalizeTitleCompare(clean);
  if (normalized.length < 3) return true;
  if (GENERIC_PLACEHOLDER_TITLES.has(clean.toLowerCase()) || GENERIC_PLACEHOLDER_TITLES.has(normalized)) {
    return true;
  }
  if (UNINFORMATIVE_FILENAME_PATTERNS.some((re) => re.test(clean) || re.test(normalized))) {
    return true;
  }

  for (const fn of fileNames) {
    if (!fn) continue;
    const rawFn = String(fn).trim().toLowerCase();
    if (clean.toLowerCase() === rawFn) return true;
    const normFn = normalizeTitleCompare(fn);
    if (normFn && normFn.length >= 3 && normalized === normFn) return true;
  }

  return false;
}

/**
 * Generates a concise, accurate lecture title (3-8 words) strictly from lecture content
 * using gemini-helium via the Interactions API (store: false).
 */
function detectSourceLanguage(input: {
  language?: LectureLanguage;
  slideTexts?: string[];
  fallbackName?: string;
  segments?: Array<{ text: string }>;
}): 'en' | 'ar' {
  if (input.language === 'en') return 'en';
  if (input.language === 'ar') return 'ar';

  const countScripts = (txt: string) => {
    const latin = (txt.match(/[A-Za-z]/g) || []).length;
    const arabic = (txt.match(/[\u0600-\u06FF]/g) || []).length;
    return { latin, arabic };
  };

  // Prefer actual lecture slides over any filename or generated overview.
  const slidesCombined = (input.slideTexts || []).slice(0, 12).join(' ').slice(0, 3500);
  const nameHint =
    input.fallbackName && !isFilenameOrPlaceholderTitle(input.fallbackName)
      ? String(input.fallbackName).trim()
      : '';
  const primary = countScripts(`${slidesCombined} ${nameHint}`);
  if (primary.latin + primary.arabic >= 12) {
    return primary.latin >= primary.arabic ? 'en' : 'ar';
  }

  // Fallback to transcript sample when there are no slide texts.
  const segCombined = (input.segments || [])
    .slice(0, 25)
    .map((s) => String(s.text || ''))
    .join(' ')
    .slice(0, 2000);
  const fallback = countScripts(segCombined);
  if (fallback.latin > fallback.arabic * 1.15) return 'en';
  return 'ar';
}

const TITLE_SUGGEST_DEADLINE_MS = 15_000;

function sanitizeLectureTitleText(text: string): string {
  return String(text || '')
    .replace(/^["'«»`*#\-–—:\s]+/, '')
    .replace(/["'«»`*.\s]+$/, '')
    .replace(/^(title|عنوان|العنوان)\s*[:：\-]\s*/i, '')
    .replace(/\.(mp4|mov|mkv|avi|webm|mp3|m4a|wav|ogg|pdf|pptx?)$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

/**
 * Extracts a clean fallback lecture title directly from the first slide's heading
 * (falling back to the first phrase of the overview only if no slide heading exists).
 */
export function extractFirstSlideTitle(
  slideTexts?: string[],
  overview?: string,
  language?: LectureLanguage
): string {
  const cleanLines = (slideTexts || [])
    .flatMap((t) => String(t || '').split(/\r?\n/))
    .map((ln) => sanitizeLectureTitleText(ln))
    .filter((ln) => ln.length >= 3 && !isFilenameOrPlaceholderTitle(ln));
  const pickedSlide =
    language === 'en'
      ? cleanLines.find((ln) => !/[\u0600-\u06FF]/.test(ln)) || cleanLines[0]
      : cleanLines[0];
  if (pickedSlide) {
    return pickedSlide.slice(0, 80).trim();
  }
  const overviewClean = String(overview || '').replace(/\s+/g, ' ').trim();
  const firstOverviewPhrase = sanitizeLectureTitleText(overviewClean.split(/[.!،\n]/)[0] || '');
  if (firstOverviewPhrase.length >= 3 && !isFilenameOrPlaceholderTitle(firstOverviewPhrase)) {
    return firstOverviewPhrase.slice(0, 80).trim();
  }
  return '';
}

export async function suggestLectureTitle(input: {
  overview?: string;
  slideTexts?: string[];
  segments?: Array<{ text: string }>;
  fallbackName?: string;
  language?: LectureLanguage;
}): Promise<string> {
  const ai = getClient();
  const detectedLang = detectSourceLanguage(input);
  const overview = String(input.overview || '').replace(/\s+/g, ' ').trim().slice(0, 700);
  const firstSlideFallback = extractFirstSlideTitle(input.slideTexts, overview, detectedLang);
  const slidesSample = (input.slideTexts || [])
    .slice(0, 10)
    .map((t, i) => `[${i + 1}] ${String(t || '').replace(/\s+/g, ' ').trim().slice(0, 240)}`)
    .filter((s) => s.length > 4)
    .join('\n');
  const segSample = (input.segments || [])
    .slice(0, 18)
    .map((s) => String(s.text || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, 1200);

  // Never pass raw filenames or numeric recording IDs to the model — derive strictly from content.
  const safeHint =
    input.fallbackName && !isFilenameOrPlaceholderTitle(input.fallbackName)
      ? String(input.fallbackName).replace(/\s+/g, ' ').trim().slice(0, 120)
      : '';

  const contextParts = [
    slidesSample ? `SLIDES SAMPLE:\n${slidesSample}` : '',
    segSample ? `TRANSCRIPT SAMPLE:\n${segSample}` : '',
    detectedLang === 'ar' && overview ? `OVERVIEW:\n${overview}` : '',
    !slidesSample && !segSample && safeHint ? `CONTENT HINT:\n${safeHint}` : '',
  ].filter(Boolean);

  if (!contextParts.length) {
    if (firstSlideFallback) return firstSlideFallback;
    throw new Error('مفيش محتوى كافي لاقتراح عنوان للمحاضرة.');
  }

  const langHint =
    detectedLang === 'en'
      ? 'LANGUAGE RULE (STRICT): This lecture is in ENGLISH. Write the title STRICTLY in ENGLISH Latin letters ONLY. Do NOT write, translate, or include ANY Arabic characters in the title!'
      : 'LANGUAGE RULE: This lecture is primarily in Arabic. Write the title in clear Arabic, keeping English technical terms, drug names, and acronyms in English Latin letters when natural.';

  const systemPrompt = `You generate ONE concise, accurate academic lecture title (3 to 8 words max) strictly from the lecture's OWN content (slide 1 heading, slides sample, and spoken transcript).
${langHint}
Rules:
- Return ONLY the plain title text — no quotes, no prefixes like "Title:" or "عنوان:", no trailing period, no markdown.
- Capture the core topic actually taught in the lecture (prefer the real heading from the opening slides/explanation).
- NEVER return a filename, file extension (.mp4, .pdf, .mp3, .webm), recording ID, or random numbers (like "document_5830234992684310736").
- Avoid generic words like "Lecture Recording", "Untitled", or "محاضرة مسجلة".
- Max 80 characters.`;

  const deadlineAt = Date.now() + TITLE_SUGGEST_DEADLINE_MS;
  const runOnce = async (extraReminder = '') => {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs < 1500) {
      throw new Error(`REQUEST_TIMEOUT after ${Math.round(TITLE_SUGGEST_DEADLINE_MS / 1000)}s`);
    }
    const perAttemptMs = Math.max(1500, Math.min(remainingMs, 10_000));
    const interaction = await withRetry(
      async (model) =>
        ai.interactions.create({
          model,
          system_instruction: systemPrompt + extraReminder,
          input: contextParts.join('\n\n'),
          generation_config: { thinking_level: fastThinkingLevel(model) },
          store: false,
        }),
      MODEL_POOL.length,
      perAttemptMs,
      MODEL_POOL
    );
    const raw =
      String(interaction.output_text || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean) || '';
    return sanitizeLectureTitleText(raw);
  };

  let cleaned = '';
  try {
    cleaned = await withAttemptTimeout(
      (async () => {
        let candidate = await runOnce();
        if (detectedLang === 'en' && /[\u0600-\u06FF]/.test(candidate) && deadlineAt - Date.now() > 3500) {
          candidate = await runOnce(
            '\nCRITICAL RETRY: Your previous answer contained Arabic letters. Respond ONLY with English Latin letters (A-Z, numbers, spaces)!'
          );
        }
        return candidate;
      })(),
      Math.max(1000, deadlineAt - Date.now())
    );
  } catch (err) {
    console.warn(
      `[suggest-title] falling back to slide 1 heading (err=${err instanceof Error ? err.message : err}) -> "${firstSlideFallback}"`
    );
    if (firstSlideFallback) return firstSlideFallback;
    throw err;
  }

  if (!cleaned || isFilenameOrPlaceholderTitle(cleaned)) {
    if (firstSlideFallback) return firstSlideFallback;
  }

  if (!cleaned) {
    throw new Error('الذكاء الاصطناعي ما رجّعش عنوان صالح، جرّب تاني.');
  }
  return cleaned;
}

const TERM_FIX_SCHEMA = {
  type: 'object',
  properties: {
    corrections: {
      type: 'array',
      description:
        'ONLY lines that actually contain at least one Arabic-transliterated English word needing replacement. Return [] if no line needs changes.',
      items: {
        type: 'object',
        properties: {
          i: { type: 'integer', description: 'Zero-based line index from INPUT LINES.' },
          replacements: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                from: {
                  type: 'string',
                  description:
                    'Exact Arabic-script transliterated substring copied verbatim from the input line (e.g. "البريجنانسي" or "فينايتوين"). NEVER copy an already-English word or a genuine Arabic word.',
                },
                to: {
                  type: 'string',
                  description:
                    'Different English Latin replacement for ONLY that substring (e.g. "الـ pregnancy" or "phenytoin"). MUST differ from "from" and contain English Latin letters.',
                },
              },
              required: ['from', 'to'],
            },
          },
        },
        required: ['i', 'replacements'],
      },
    },
  },
  required: ['corrections'],
};

export interface ReplacementPair {
  from: string;
  to: string;
}

export interface AppliedReplacementPair extends ReplacementPair {
  i: number;
}

export interface NormalizeTermsResult<T extends { text: string }> {
  segments: T[];
  fixedCount: number;
  passesRun: number;
  failedBatches: number;
  appliedPairs: number;
  rejectedPairs: number;
  skippedNoop: number;
  timedOutEarly?: boolean;
  pairs: AppliedReplacementPair[];
  totalLines?: number;
  pass2Lines?: number;
  pass1Ms?: number;
  pass2Ms?: number;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildArabicFlexPattern(from: string): string {
  const diacritics = '[\\u064B-\\u065F\\u0670\\u0640]*';
  let out = '';
  for (const ch of from) {
    if (ch === 'ا' || ch === 'أ' || ch === 'إ' || ch === 'آ') {
      out += `[اأإآ]${diacritics}`;
    } else if (ch === 'ي' || ch === 'ى') {
      out += `[يى]${diacritics}`;
    } else if (ch === 'ة' || ch === 'ه') {
      out += `[ةه]${diacritics}`;
    } else if (ch === 'ئ' || ch === 'ؤ' || ch === 'ء') {
      out += `[ئؤء]${diacritics}`;
    } else if (ch === 'ـ') {
      out += 'ـ*';
    } else if (/\s/.test(ch)) {
      out += '\\s+';
    } else {
      out += `${escapeRegExp(ch)}${diacritics}`;
    }
  }
  return out;
}

/**
 * Pure deterministic code applier for term replacement pairs.
 * Guarantees ONLY matched `from` substrings are replaced; every other
 * character in the line remains byte-for-byte untouched.
 */
export function applyReplacementPairs(
  orig: string,
  replacements: ReplacementPair[],
  lineIndex?: number
): {
  text: string;
  applied: ReplacementPair[];
  rejected: Array<{ pair: ReplacementPair; reason: string }>;
  skippedNoop: number;
} {
  let text = orig;
  const applied: ReplacementPair[] = [];
  const rejected: Array<{ pair: ReplacementPair; reason: string }> = [];
  let skippedNoop = 0;
  const seenKeys = new Set<string>();
  const appliedFroms: string[] = [];

  const sorted = [...(replacements || [])].sort(
    (a, b) => String(b?.from || '').length - String(a?.from || '').length
  );

  for (const raw of sorted) {
    const from = String(raw?.from || '').trim();
    const to = String(raw?.to || '').replace(/\s+/g, ' ').trim();
    const pair = { from, to };

    if (!from || !to) {
      rejected.push({ pair, reason: 'empty' });
      continue;
    }
    const dedupeKey = `${from}\u0000${to}`;
    if (seenKeys.has(dedupeKey)) {
      continue;
    }
    seenKeys.add(dedupeKey);

    if (from.replace(/\s+/g, ' ').toLowerCase() === to.toLowerCase()) {
      skippedNoop += 1;
      continue;
    }
    if (from.length > 80 || to.length > 120) {
      rejected.push({ pair, reason: 'too-long' });
      continue;
    }
    if (!/[\u0600-\u06FF]/.test(from)) {
      rejected.push({ pair, reason: 'from-not-arabic' });
      continue;
    }
    if (!/[A-Za-z]/.test(to)) {
      rejected.push({ pair, reason: 'to-not-latin' });
      continue;
    }

    const toStartsWithArabicPrefix = /^(?:[وفبلك]?ال|[وف]?لل|[وفبلك]ـ|[وفبلك]\s)/.test(to);
    const fromPrefixMatch = from.match(/^([وفبلك]?الـ?|[وف]?للـ?|[وفبلك]ـ?)/);
    const rawFromPrefix = fromPrefixMatch ? fromPrefixMatch[1] : '';
    const isLikelyLoanwordRoot = (pfx: string, eng: string): boolean => {
      if (!pfx || pfx.endsWith('ـ')) return false;
      if (pfx === 'ال') return /^(?:al|el|il|ol|ul|all|alp|alb|ald)/i.test(eng);
      if (pfx === 'فال') return /^[fv]/i.test(eng);
      if (pfx === 'كال') return /^[ckq]/i.test(eng);
      if (pfx === 'بال') return /^[bp]/i.test(eng);
      if (pfx === 'وال') return /^w/i.test(eng);
      if (pfx === 'لل') return /^l/i.test(eng);
      if (pfx === 'ولل') return /^[wv]/i.test(eng);
      if (pfx === 'فلل') return /^[fv]/i.test(eng);
      // Single proclitics — avoid stripping genuine starting consonants (e.g. فينايتوين=phenytoin, سكند=second, مور=more).
      if (pfx === 'و') return /^[wo]/i.test(eng);
      if (pfx === 'ف') return /^(?:f|v|ph)/i.test(eng);
      if (pfx === 'ب') return /^[bp]/i.test(eng);
      if (pfx === 'ك') return /^[ckq]/i.test(eng);
      if (pfx === 'ل') return /^l/i.test(eng);
      return false;
    };
    const isSingleProclitic = (pfx: string): boolean => /^[وفبلك]ـ?$/.test(pfx);
    const formatSingleProclitic = (pfx: string, eng: string): string => {
      const ch = pfx[0];
      if (ch === 'و' && !pfx.endsWith('ـ')) return `و ${eng}`;
      return `${ch}ـ ${eng}`;
    };
    // Guard single-letter `fromAttachedPrefix` so short transliterated words never lose their first letter.
    const fromAttachedPrefix =
      rawFromPrefix &&
      (rawFromPrefix.length >= 2 || rawFromPrefix.endsWith('ـ') || from.length >= 4) &&
      !isLikelyLoanwordRoot(rawFromPrefix, to)
        ? rawFromPrefix
        : '';
    const fromStartsWithAl = /^الـ?/.test(from) && !isLikelyLoanwordRoot('ال', to);
    const fromStartsWithProcliticLl = /^([وف])للـ?/.test(from);
    const fromStartsWithBareLl = /^للـ?/.test(from);
    const wordBefore = '(^|[\\s.,;:!?؟،()\\[\\]"\'«»\\-–—/])';
    const wordAfter = '(?=$|[\\s.,;:!?؟،()\\[\\]"\'«»\\-–—/]|[^\\u0621-\\u064A\\u064B-\\u065F])';

    // Preserve Arabic definite article / compound prefix / single proclitic when `from` included it
    // (e.g. "واللاكتيشن" -> "والـ lactation", "وسكند" -> "و second", "وثرد" -> "و third")
    // and the model emitted only the bare English word.
    const effectiveTo =
      fromAttachedPrefix && !toStartsWithArabicPrefix
        ? isSingleProclitic(fromAttachedPrefix)
          ? formatSingleProclitic(fromAttachedPrefix, to)
          : `${fromAttachedPrefix.endsWith('ـ') ? fromAttachedPrefix : `${fromAttachedPrefix}ـ`} ${to}`
        : to;
    const effectiveToHasPrefix = /^(?:[وفبلك]?ال|[وف]?لل|[وفبلك]ـ|[وفبلك]\s)/.test(effectiveTo);

    const formatWithPrefix = (boundary: string, p: string): string => {
      if (!p) return `${boundary}${effectiveTo}`;
      // Contracted `لل` / `ولل` / `فلل` replacing `ل + ال` (e.g. "للكالسيوم" with to="الـ calcium").
      if (/^[وف]?للـ?$/.test(p)) {
        const cleanPrefix = p.endsWith('ـ') ? p : `${p}ـ`;
        if (effectiveToHasPrefix) {
          const strippedTo = effectiveTo.replace(/^(?:الـ\s*|الـ|ال\s+|للـ\s*|للـ|لل\s+|[وف]للـ\s*|[وف]الـ\s*)/, '');
          return `${boundary}${cleanPrefix} ${strippedTo}`;
        }
        return `${boundary}${cleanPrefix} ${effectiveTo}`;
      }
      // If `effectiveTo` already carries its own Arabic article (e.g. "الـ pregnancy"), keep only proclitic (و/ف/ب/ل/ك).
      if (effectiveToHasPrefix) {
        if (/^[وفبلك]الـ?$/.test(p)) {
          if (/^ال/.test(effectiveTo)) return `${boundary}${p[0]}${effectiveTo}`;
          return `${boundary}${p.endsWith('ـ') ? p : `${p}ـ`} ${effectiveTo.replace(/^(?:[وفبلك]?الـ?\s*|[وف]?للـ?\s*|[وف]\s+)/, '')}`;
        }
        if (p === 'ال' || p === 'الـ') {
          if (/^ال/.test(effectiveTo)) return `${boundary}${effectiveTo}`;
          return `${boundary}الـ ${effectiveTo.replace(/^(?:[وفبلك]\s+|[وفبلك]ـ\s*)/, '')}`;
        }
        if (/^[وفبلك]ـ?$/.test(p) && /^ال/.test(effectiveTo)) {
          return `${boundary}${p[0]}${effectiveTo}`;
        }
        return `${boundary}${p[0]} ${effectiveTo.replace(/^(?:[وفبلك]\s+|[وفبلك]ـ\s*)/, '')}`;
      }
      // Attach tatweel + space after definite article / proclitic so Arabic reads naturally.
      if (p.endsWith('ـ')) return `${boundary}${p} ${effectiveTo}`;
      if (p === 'ال' || /^[وفبلك]ال$/.test(p)) {
        return `${boundary}${p}ـ ${effectiveTo}`;
      }
      if (isSingleProclitic(p)) {
        return `${boundary}${formatSingleProclitic(p, effectiveTo)}`;
      }
      return `${boundary}${p}${effectiveTo}`;
    };

    const runReplace = (pattern: string, restPattern?: string): number => {
      let hits = 0;
      if (fromStartsWithAl && restPattern) {
        // Handle contracted `لل`/`ولل`/`فلل` when `from` starts with `ال` (e.g. "للكالسيوم" with from="الكالسيوم").
        const llRe = new RegExp(`${wordBefore}([وف]?للـ?\\s*)(${restPattern})${wordAfter}`, 'g');
        text = text.replace(llRe, (_match, boundary: string, arPrefix: string) => {
          hits += 1;
          return formatWithPrefix(boundary, arPrefix.trim());
        });
        // Handle proclitic before `ال...` (e.g. "والبريجنانسي" with from="البريجنانسي").
        const alRe = new RegExp(`${wordBefore}([وفبلك])?(${pattern})${wordAfter}`, 'g');
        text = text.replace(alRe, (_match, boundary: string, arPrefix: string | undefined) => {
          hits += 1;
          return formatWithPrefix(boundary, arPrefix || '');
        });
        return hits;
      }
      // Handle dropped-alif spelling slip when model emits `ولليت`/`فلليت` for `والليت`/`فالليت`
      // or `لليفل` for `للـ ليفل`.
      if ((fromStartsWithProcliticLl || fromStartsWithBareLl) && restPattern) {
        const directRe = new RegExp(`${wordBefore}(${pattern})${wordAfter}`, 'g');
        text = text.replace(directRe, (_match, boundary: string) => {
          hits += 1;
          return formatWithPrefix(boundary, '');
        });
        if (hits === 0 && fromStartsWithProcliticLl) {
          const lead = from[0];
          const walRe = new RegExp(`${wordBefore}(${lead}ال)(ل${restPattern})${wordAfter}`, 'g');
          text = text.replace(walRe, (_match, boundary: string, arPrefix: string) => {
            hits += 1;
            const bareTo = to.replace(/^(?:[وف]?للـ?\s*|[وفبلك]?الـ?\s*)/, '');
            return `${boundary}${arPrefix}ـ ${bareTo}`;
          });
        }
        if (hits === 0 && fromStartsWithBareLl) {
          const spacedLlRe = new RegExp(`${wordBefore}(للـ\\s+)(ل?${restPattern})${wordAfter}`, 'g');
          text = text.replace(spacedLlRe, (_match, boundary: string) => {
            hits += 1;
            const bareTo = to.replace(/^(?:[وف]?للـ?\s*|[وفبلك]?الـ?\s*)/, '');
            return `${boundary}للـ ${bareTo}`;
          });
        }
        return hits;
      }
      // Match cleanly at word boundaries while preserving Arabic proclitics (و/ف/ب/ل/ك)
      // and definite articles (ال/وال/بال/فال/كال/لل/ولل/فلل/الـ) attached to the English term.
      const singleProclitic = isLikelyLoanwordRoot('ال', to) ? '[وفبلك]ـ?' : '[وفبلك]ـ?(?!ال)';
      const re = new RegExp(
        `${wordBefore}([وفبلك]?الـ|[وفبلك]?ال|[وف]?للـ?|${singleProclitic})?(${pattern})${wordAfter}`,
        'g'
      );
      text = text.replace(re, (_match, boundary: string, arPrefix: string | undefined) => {
        hits += 1;
        return formatWithPrefix(boundary, arPrefix || '');
      });
      return hits;
    };

    const fromRest = fromStartsWithAl
      ? from.replace(/^الـ?/, '')
      : fromStartsWithProcliticLl
        ? from.replace(/^[وف]للـ?/, '')
        : fromStartsWithBareLl
          ? from.replace(/^للـ?/, '')
          : '';
    let hits = runReplace(
      escapeRegExp(from),
      fromRest ? escapeRegExp(fromRest) : undefined
    );
    if (hits === 0) {
      hits = runReplace(
        buildArabicFlexPattern(from),
        fromRest ? buildArabicFlexPattern(fromRest) : undefined
      );
    }

    if (hits > 0) {
      applied.push(pair);
      appliedFroms.push(from);
    } else {
      // Skip silently when a longer replacement already covered this substring (e.g. الفينايتوين covered فينايتوين).
      if (appliedFroms.some((longer) => longer.includes(from))) {
        continue;
      }
      rejected.push({ pair, reason: 'not-found' });
      if (lineIndex !== undefined && rejected.length <= 3) {
        console.warn(
          `[normalize-terms] rejected line=${lineIndex} from="${from}" to="${to}" reason=not-found`
        );
      }
    }
  }

  return { text, applied, rejected, skippedNoop };
}

const CORE_SAFE_AR_WORDS = new Set([
  'ال', 'وال', 'لل', 'بال', 'فال', 'كال', 'ولل', 'فلل',
  'بتاعت', 'بتاعتها', 'بتاعها', 'بتاعته', 'بتوعها', 'بتوعهم',
  'في', 'من', 'على', 'إلى', 'الى', 'عن', 'مع', 'ده', 'دي', 'ديت', 'دوت', 'دول', 'اللي', 'الي',
  'يعني', 'عشان', 'علشان', 'أو', 'او', 'بس', 'مش', 'كان', 'كانت', 'يكون', 'تكون', 'بيكون', 'بتكون', 'وبكون',
  'هو', 'هي', 'هم', 'إحنا', 'احنا', 'أنا', 'انا', 'إنت', 'انت', 'بتاع', 'بتاعة', 'بتوع',
  'كل', 'بعض', 'عند', 'عندنا', 'عنده', 'عندها', 'فيه', 'فيها', 'بعد', 'قبل',
  'بين', 'تحت', 'فوق', 'هنا', 'هناك', 'كده', 'كدا', 'دلوقتي', 'بقى', 'يبقى', 'بيبقى', 'وبيبقى', 'وبتبقى', 'بتبقى', 'تبقى',
  'لو', 'إن', 'ان', 'أن', 'لأن', 'لان', 'لكن', 'حتى', 'لازم', 'ممكن', 'جدا',
  'جداً', 'قوي', 'أوي', 'اوي', 'أول', 'اول', 'تاني', 'تالت', 'ثاني', 'ثالث', 'زي',
  'إزاي', 'ازاي', 'ليه', 'إيه', 'ايه', 'إه', 'اه', 'يا', 'فين', 'امتى', 'إمتى', 'ولا', 'لا', 'ما',
  'لم', 'لن', 'قد', 'هل', 'هذا', 'هذه', 'ذلك', 'تلك', 'التي', 'الذي', 'الذين',
  'كما', 'أيضا', 'أيضاً', 'ايضا', 'وهو', 'وهي', 'وده', 'ودي', 'ومع', 'وفي', 'ومن',
  'وعلى', 'ولما', 'لما', 'لحد', 'غير', 'دون', 'بدون', 'ضد', 'خلال', 'حول',
  'بنقول', 'بتقول', 'نقول', 'نشوف', 'هنشوف', 'بيجي', 'بتيجي', 'بيعمل', 'بتعمل', 'تعمل', 'يعمل',
  'بيحصل', 'بتحصل', 'يحصل', 'تحصل', 'يحصلها', 'تحصلها', 'بيشتغل', 'بتشتغل', 'بنستخدم', 'نستخدم', 'تستخدم',
  'مهم', 'مهمة', 'مثال', 'مثلا', 'مثلاً', 'كمان', 'طبعا', 'طبعاً', 'أكتر', 'اكتر', 'أكثر', 'أقل', 'اقل',
  'حاجة', 'حاجات', 'طريقة', 'شكل', 'نوع', 'جزء', 'فرق', 'نقطة', 'حالة', 'وقت', 'يوم',
  'لها', 'له', 'لهم', 'لنا', 'ليها', 'معاها', 'معاه', 'منها', 'منه', 'فترة', 'شهور', 'أيام', 'ساعات',
  'الدواء', 'العلاج', 'المريض', 'الجرعة', 'الحمل', 'المرض', 'الدم', 'الجسم', 'القلب',
  'المخ', 'الكبد', 'الكلى', 'الرئة', 'العين', 'العضلات', 'العظام', 'الجلد', 'الالتهاب',
  'التهاب', 'ألم', 'وجع', 'سبب', 'نتيجة', 'تأثير', 'أعراض', 'مضاعفات', 'فائدة',
  'السؤال', 'الامتحان', 'الإجابة', 'الدرس', 'المحاضرة', 'الفصل', 'الشرح', 'الفكرة',
  'نفس', 'تانية', 'آخر', 'أخرى', 'اخرى', 'كبير', 'صغير', 'عالي', 'واطي',
  'واحد', 'اتنين', 'اثنين', 'تلاتة', 'ثلاثة', 'أربعة', 'اربعة', 'خمسة', 'ستة',
  'سبعة', 'تمانية', 'تسعة', 'عشرة', 'تمام', 'طيب', 'خلاص', 'يلا', 'بص', 'بصوا',
  'شوف', 'شوفوا', 'فاهم', 'فاهمين', 'واضح', 'صح', 'غلط', 'أيوة', 'ايوه', 'نعم',
  'أي', 'اي', 'كلمة', 'كلمه', 'الكلمة', 'جوه', 'برة', 'برضه', 'برضو', 'لسه', 'عادي',
  'كويس', 'كويسة', 'الكويس', 'خالص', 'أصلا', 'اصلا', 'وكده', 'كده', 'حصل', 'حصلها',
  'بيحصلها', 'يحصلها', 'يحصلهم', 'يحصله', 'نعمل', 'عملت', 'عملش', 'عملناش', 'بنعمل',
  'ونعمل', 'أثناء', 'اثناء', 'ترجع', 'يرجع', 'ويرجع', 'وترجع', 'تشرب', 'الست', 'للست',
  'مشاكل', 'المشاكل', 'ضغط', 'الضغط', 'المقصود', 'لكل', 'فيش', 'مفيش', 'مافيش',
  'بتاعه', 'بتاعنا', 'بتاعكم', 'بتاعتو', 'بنلاقيه', 'نلاقيه', 'نلاقي', 'بيدينا',
  'بتدينا', 'ظاهره', 'ظاهرة', 'دكتور', 'دكتورة', 'الدكتور', 'الدكتورة', 'شباب',
  'مرحلة', 'مدة', 'لون', 'لونها', 'اللون', 'وزن', 'الوزن', 'حامل', 'الولادة', 'والدة',
  'الحاجات', 'البسيطة', 'المشهورة', 'المفروض', 'الدرجة', 'نفسها', 'طول', 'طوله',
  'بدأت', 'تبدأ', 'يبدا', 'بيبدأ', 'يتفرز', 'عضلات', 'موجودة', 'بتنزل', 'بيحسن',
  'بتحسن', 'عارف', 'عارفين', 'دوما', 'عموما', 'معانا', 'جامد', 'جامدة', 'تقوم',
  'عليها', 'يشيل', 'سائل', 'بنعرف', 'بنعرفها', 'بنقولها', 'بنعلمها', 'بتاخد',
  'كله', 'كلها', 'نص', 'خوف', 'تاني', 'التاني', 'الثانية', 'مسئول', 'مسؤول',
  'اسمها', 'اسمه', 'عشان', 'حالتها', 'للحالة', 'فده', 'فهي', 'فهو', 'موجود',
  'تبقاش', 'بتبقاش', 'بترضعش', 'بيحول', 'تطرقش', 'تعبانة', 'وتعبانة', 'القوي',
  'تعرضت', 'واتلغت', 'ببقى', 'بتقولها', 'بيقولها', 'أخذناها', 'يعتبر', 'يعتبروا',
  'يتكلم', 'موضوع', 'المعدل', 'العلاقة', 'القيمة', 'الجدول', 'الصورة', 'الشكل',
  'تؤثر', 'تزيد', 'تقل', 'عكسية', 'طردية',
]);

const KNOWN_SAFE_AR_TRANSLIT_FALSE_POSITIVES = /^(?:[وفبلك]?ال)?دكتور[ةات]?$/;

const SUSPICIOUS_TRANSLIT_RE =
  /(?:يشن|يزم|يتي|ينس|تور|بتور|سيشن|فانكشن|كويري|ألجوريزم|داتابيز|نورمال|أبنورمال|فيرست|سكند|ثرد|فورث|مايلد|مودريت|سيفر|ميجر|ماينر|كومون|هاير|توتال|بارشال|دايركت|إندايركت|بوزيتيف|نيجاتيف|برايمري|تيرشري|سنجل|دابل|تربل|سمول|لارج|شورت|لونج|بيج|بريج|بريجن|لاكتيش|تيرات|فيتوس|بلاسنت|أبسورب|ديستريب|إكسكري|ريسبت|هيبات|رينال|أكيوت|كرونيك|ستاتوس|سيديش|أتاكس|توكسيس|كونترإند|بايوفيل|إبيليب|سيجر|ترايمست|كومبلين|سيمبتوم|سلايد|تيبل|سيستم|بروسيس|ستيب|ستيدج|سكور|رينج|أوبشن|بوينت|تشانل|هايبوت|هايبرت|برونكو|فالبرو|لاموتر|ليفيتير|جابابنت|كرباماز|فينايت|تشين|كالسي|صودي|بوتاسي|أسيد|بروم|[پچگڤژ])/;

const ACRONYM_SPELLOUT_RE =
  /(?:إيه\s+بي|بي\s+آي|سي\s+بي|إس\s+كيو|جي\s+إيه|سي\s+إن|إي\s+إي|إم\s+آر|إل\s+دي|إتش\s+دي|تي\s+بي|آي\s+في|دي\s+إن|آر\s+إن|سي\s+إس)/;

const ARABIC_COMMON_ADJ_PAIR_RE =
  /(?:^|\s)(?:مور|ليس|ليست|هاي|لور|لو\s+(?:دوز|ريسك|ليفل|ريت|بوينت)|إيرلي|والليت|ليت|سيم|أذر|نكست|لاست|مين|ريت|تايب|فيز|تست|فورم|دوز|ليفل|جروب|كلاس|كيس|سايد|هاف|لايف|أنتي|بيشنت)(?:\s|$)/;

function isSafeArabicCoreWord(rawWord: string): boolean {
  // Explicitly exclude tatweel (\u0640) because it falls inside \u0621-\u064A!
  const w = rawWord.replace(/[^\u0621-\u064A]|\u0640/g, '');
  if (w.length < 2) return true;
  if (CORE_SAFE_AR_WORDS.has(w)) return true;
  const noProclitic = w.replace(/^[وفبلك]/, '');
  if (noProclitic.length >= 2 && CORE_SAFE_AR_WORDS.has(noProclitic)) return true;
  const noArticle = w.replace(/^[وفبلك]?ال/, '');
  if (noArticle.length >= 2 && CORE_SAFE_AR_WORDS.has(noArticle)) return true;
  return false;
}

/**
 * Determines whether a transcript line warrants a targeted Pass 2 terminology audit.
 * Filters out clean Arabic lines (including Arabic + already-English terms framed by
 * articles/proclitics like "الـ Postpartum" or everyday words like "الدكتور"),
 * while keeping high recall for genuine transliterations, mixed scripts, long loanwords,
 * and learned Pass-1 stems.
 */
export function isLineSuspiciousForTermAudit(
  text: string,
  learnedFromStems: ReadonlySet<string> = new Set()
): boolean {
  const clean = String(text || '').trim();
  if (!clean || !/[\u0600-\u06FF]{2,}/.test(clean)) return false;

  // 1. Learned transliterated stems applied elsewhere in Pass 1 (highest recall).
  if (learnedFromStems.size > 0) {
    for (const stem of learnedFromStems) {
      if (stem.length >= 3 && clean.includes(stem)) return true;
    }
  }

  // 2. Phonetic transliteration patterns (ignoring pure Arabic false positives like دكتور/دكتورة).
  const rawTokens = clean.split(/\s+/).filter(Boolean);
  for (const tok of rawTokens) {
    const arOnly = tok.replace(/[^\u0621-\u064A]|\u0640/g, '');
    if (arOnly && KNOWN_SAFE_AR_TRANSLIT_FALSE_POSITIVES.test(arOnly)) continue;
    if (SUSPICIOUS_TRANSLIT_RE.test(tok)) return true;
  }
  if (ACRONYM_SPELLOUT_RE.test(clean)) return true;
  if (ARABIC_COMMON_ADJ_PAIR_RE.test(clean)) return true;

  // 2b. Glued mixed-script tokens like "أنxiety" or "ديimmediately" (excluding standard Arabic prefixes و/ب/ل/ف/ك/الـ).
  for (const tok of rawTokens) {
    const stripped = tok.replace(/^[وفبلك]?الـ?/, '').replace(/^[وفبلك]/, '');
    if (/[\u0621-\u064A][A-Za-z]|[A-Za-z][\u0621-\u064A]/.test(stripped)) {
      return true;
    }
  }

  // 3. Very long Arabic token (>= 10 Arabic letters without spaces) — often a medical/CS transliteration.
  const arTokens = clean.match(/[\u0621-\u064A\u0640]{2,}/g) || [];
  if (arTokens.some((tok) => tok.replace(/\u0640/g, '').length >= 10)) return true;

  // 4. Adjacent-to-English rule: any non-core Arabic word immediately before or after a Latin word.
  for (let i = 0; i < rawTokens.length; i++) {
    const isLatin = /[A-Za-z]{2,}/.test(rawTokens[i]);
    if (!isLatin) continue;
    for (const neighbor of [rawTokens[i - 1], rawTokens[i + 1]]) {
      if (!neighbor) continue;
      if (!isSafeArabicCoreWord(neighbor)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Dedicated multi-pass post-transcription editor that returns ONLY `{ from, to }`
 * replacement pairs and applies them deterministically in code — guaranteeing
 * the rest of each line (genuine Arabic words, punctuation, order) cannot change.
 */
export async function normalizeEnglishTermsInSegments<T extends { text: string }>(
  segments: T[],
  _slideTexts: string[],
  opts: {
    terms?: string;
    maxPasses?: number;
    timeBudgetMs?: number;
    onProgress?: (done: number, total: number) => void;
  } = {}
): Promise<NormalizeTermsResult<T>> {
  if (!segments.length) {
    return {
      segments,
      fixedCount: 0,
      passesRun: 0,
      failedBatches: 0,
      appliedPairs: 0,
      rejectedPairs: 0,
      skippedNoop: 0,
      pairs: [],
      totalLines: 0,
      pass2Lines: 0,
      pass1Ms: 0,
      pass2Ms: 0,
    };
  }
  const ai = getClient();
  const terms = String(opts.terms || '').trim().slice(0, 3200);
  const termsCount = countGlossaryTerms(terms);
  const maxPasses = Math.min(3, Math.max(1, opts.maxPasses ?? 3));
  const timeBudgetMs = opts.timeBudgetMs && opts.timeBudgetMs > 0 ? opts.timeBudgetMs : 0;
  const startedAt = Date.now();
  const slideVocabNote = terms
    ? `SLIDE VOCABULARY (use this exact English spelling whenever a word sounds like any term below):\n${terms}\n\n`
    : '';

  const BATCH_SIZE = 36;
  const allArabicLines: Array<{ idx: number; text: string }> = [];
  for (let j = 0; j < segments.length; j++) {
    const txt = String(segments[j].text || '').trim();
    if (txt && /[\u0600-\u06FF]{2,}/.test(txt)) {
      allArabicLines.push({ idx: j, text: txt });
    }
  }

  if (!allArabicLines.length) {
    return {
      segments,
      fixedCount: 0,
      passesRun: 0,
      failedBatches: 0,
      appliedPairs: 0,
      rejectedPairs: 0,
      skippedNoop: 0,
      pairs: [],
      totalLines: 0,
      pass2Lines: 0,
      pass1Ms: 0,
      pass2Ms: 0,
    };
  }

  const chunkLines = (lines: Array<{ idx: number; text: string }>) => {
    const outBatches: Array<Array<{ idx: number; text: string }>> = [];
    for (let start = 0; start < lines.length; start += BATCH_SIZE) {
      outBatches.push(lines.slice(start, start + BATCH_SIZE));
    }
    return outBatches;
  };

  const out = segments.map((s) => ({ ...s }));
  const modifiedIndices = new Set<number>();
  const learnedFromStems = new Set<string>();
  const allAppliedPairs: AppliedReplacementPair[] = [];
  let totalRejectedPairs = 0;
  let totalSkippedNoop = 0;
  let passesRun = 0;
  let timedOutEarly = false;
  let pass1Ms = 0;
  let pass2Ms = 0;
  let pass2LinesCount = 0;

  const baseSystemPrompt = `You are a meticulous bilingual medical/scientific/CS transcript editor for Egyptian university lectures.
Your ONLY task: read EVERY SINGLE ARABIC WORD out loud phonetically. If it sounds like ANY English word — EVEN everyday spoken English words used in class, NOT just rare drug names! — and it was spelled phonetically in Arabic letters (transliteration), emit a REPLACEMENT PAIR { "from": "<exact Arabic substring from the line>", "to": "<exact English Latin replacement>" }.

Do NOT rewrite full sentences! Return ONLY exact { from, to } pairs; our code will substitute them in place without altering the rest of the line.

THE "SAY IT OUT LOUD" TEST (apply to EVERY word in EVERY line!):
- { "from": "البريجنانسي", "to": "الـ pregnancy" }
- { "from": "بريجنانسي", "to": "pregnancy" }, { "from": "بريجننت", "to": "pregnant" }, { "from": "اللاكتيشن", "to": "الـ lactation" }, { "from": "ترايمستر", "to": "trimester" }
- { "from": "التيراتوجينيسيتي", "to": "الـ teratogenicity" }, { "from": "تيراتوجينيك", "to": "teratogenic" }, { "from": "الفيتوس", "to": "الـ fetus" }, { "from": "البلاسنتا", "to": "الـ placenta" }
- { "from": "البيشنت", "to": "الـ patient" }, { "from": "الليفل", "to": "الـ level" }, { "from": "الجروب", "to": "الـ group" }, { "from": "الكلاس", "to": "الـ class" }, { "from": "الكيس", "to": "الـ case" }
- { "from": "الأبسوربشن", "to": "الـ absorption" }, { "from": "الديستريبيوشن", "to": "الـ distribution" }, { "from": "الميتابوليزم", "to": "الـ metabolism" }, { "from": "الإكسكريشن", "to": "الـ excretion" }
- { "from": "الهيباتيك", "to": "الـ hepatic" }, { "from": "الرينال", "to": "الـ renal" }, { "from": "الأكيوت", "to": "الـ acute" }, { "from": "الكرونيك", "to": "الـ chronic" }, { "from": "الستاتوس", "to": "الـ status" }
- { "from": "الريسبتور", "to": "الـ receptor" }, { "from": "والدوز", "to": "والـ dose" }, { "from": "بالميكانيزم", "to": "بالـ mechanism" }, { "from": "للكالسيوم", "to": "للـ calcium" }
- { "from": "الفينايتوين", "to": "الـ phenytoin" }, { "from": "والجابا", "to": "والـ GABA" }, { "from": "كربامازيبين", "to": "carbamazepine" }, { "from": "فالبروات", "to": "valproate" }
- { "from": "لاموتريجين", "to": "lamotrigine" }, { "from": "ليفيتيراسيتام", "to": "levetiracetam" }, { "from": "جابابنتين", "to": "gabapentin" }, { "from": "صوديوم تشانل", "to": "sodium channel" }
- { "from": "سيجر", "to": "seizure" }, { "from": "إبيليبسي", "to": "epilepsy" }, { "from": "أنتي إبيليبتيك", "to": "antiepileptic" }, { "from": "سايد إفكت", "to": "side effect" }
- { "from": "البايوفيلابيليتي", "to": "الـ bioavailability" }, { "from": "الكونترإنديكيشن", "to": "الـ contraindication" }, { "from": "التوكسيسيتي", "to": "الـ toxicity" }
- { "from": "فوليك أسيد", "to": "folic acid" }, { "from": "هاف لايف", "to": "half-life" }, { "from": "لودينج دوز", "to": "loading dose" }, { "from": "منتيننس", "to": "maintenance" }
- { "from": "سيديشن", "to": "sedation" }, { "from": "أتاكسيا", "to": "ataxia" }, { "from": "هايبوتنشن", "to": "hypotension" }, { "from": "هايبرتنشن", "to": "hypertension" }, { "from": "برونكوديلاتور", "to": "bronchodilator" }
- { "from": "الداتابيز", "to": "الـ database" }, { "from": "نورماليزيشن", "to": "normalization" }, { "from": "ألجوريزم", "to": "algorithm" }, { "from": "فانكشن", "to": "function" }, { "from": "كويري", "to": "query" }
- Acronyms: { "from": "إيه بي آي", "to": "API" }, { "from": "سي بي يو", "to": "CPU" }, { "from": "إس كيو إل", "to": "SQL" }, { "from": "جي إيه بي إيه", "to": "GABA" }, { "from": "سي إن إس", "to": "CNS" }, { "from": "إي إي جي", "to": "EEG" }, { "from": "إم آر آي", "to": "MRI" }.
- Common class words: { "from": "السلايد", "to": "الـ slide" }, { "from": "التيبل", "to": "الـ table" }, { "from": "السيستم", "to": "الـ system" }, { "from": "البروسيس", "to": "الـ process" }, { "from": "التايب", "to": "الـ type" }, { "from": "الستيب", "to": "الـ step" }, { "from": "الستيدج", "to": "الـ stage" }, { "from": "الفيز", "to": "الـ phase" }, { "from": "السكور", "to": "الـ score" }, { "from": "الرينج", "to": "الـ range" }, { "from": "التست", "to": "الـ test" }, { "from": "الأوبشن", "to": "الـ option" }, { "from": "الريت", "to": "الـ rate" }, { "from": "الفورم", "to": "الـ form" }, { "from": "البوينت", "to": "الـ point" }.
- EVERYDAY ENGLISH ORDINALS, QUANTIFIERS, COMPARATIVES & MODIFIERS (DO NOT SKIP these common words just because they are NOT medical jargon!):
  { "from": "الفيرست", "to": "الـ first" }, { "from": "فيرست", "to": "first" }, { "from": "السكند", "to": "الـ second" }, { "from": "وسكند", "to": "و second" }, { "from": "سكند", "to": "second" }, { "from": "الثرد", "to": "الـ third" }, { "from": "وثرد", "to": "و third" }, { "from": "ثرد", "to": "third" }, { "from": "فورث", "to": "fourth" },
  { "from": "مور", "to": "more" }, { "from": "ليس", "to": "less" }, { "from": "موست", "to": "most" }, { "from": "ليست", "to": "least" }, { "from": "هاي", "to": "high" }, { "from": "هاير", "to": "higher" }, { "from": "لور", "to": "lower" }, { "from": "لو دوز", "to": "low dose" },
  { "from": "مايلد", "to": "mild" }, { "from": "مودريت", "to": "moderate" }, { "from": "سيفر", "to": "severe" }, { "from": "ميجر", "to": "major" }, { "from": "ماينر", "to": "minor" }, { "from": "كومون", "to": "common" }, { "from": "رير", "to": "rare" },
  { "from": "نورمال", "to": "normal" }, { "from": "أبنورمال", "to": "abnormal" }, { "from": "الإيرلي", "to": "الـ early" }, { "from": "والليت", "to": "والـ late" }, { "from": "ليت", "to": "late" }, { "from": "سنجل", "to": "single" }, { "from": "دابل", "to": "double" }, { "from": "تربل", "to": "triple" },
  { "from": "بيج", "to": "big" }, { "from": "سمول", "to": "small" }, { "from": "لارج", "to": "large" }, { "from": "شورت", "to": "short" }, { "from": "لونج", "to": "long" }, { "from": "سيم", "to": "same" }, { "from": "أذر", "to": "other" }, { "from": "نكست", "to": "next" }, { "from": "لاست", "to": "last" }, { "from": "مين", "to": "main" },
  { "from": "توتال", "to": "total" }, { "from": "بارشال", "to": "partial" }, { "from": "دايركت", "to": "direct" }, { "from": "إندايركت", "to": "indirect" }, { "from": "بوزيتيف", "to": "positive" }, { "from": "نيجاتيف", "to": "negative" },
  { "from": "برايمري", "to": "primary" }, { "from": "سكندري", "to": "secondary" }, { "from": "تيرشري", "to": "tertiary" }, { "from": "كومبلينتس", "to": "complaints" }, { "from": "سيمبتومز", "to": "symptoms" }, { "from": "ساينز", "to": "signs" }.

ADJACENT-TO-ENGLISH RULE (HIGHEST PRIORITY):
- Look IMMEDIATELY BEFORE and IMMEDIATELY AFTER EVERY already-Latin English word in the line!
- Any Arabic-script word sitting right next to an English word that sounds like an English modifier, ordinal, quantifier, comparator, or noun (e.g. "الفيرست trimester", "السكند trimester", "مور complaints", "هاير risk", "مايلد pain", "إيرلي stage", "ليت complication", "كومون cause", "نورمال range") is almost certainly English written in Arabic letters — ALWAYS emit a replacement pair for it!

CRITICAL RULES:
- "from" MUST be copied verbatim from the input line (exact characters, including attached الـ / والـ / بالـ / للـ / و when present) AND MUST contain Arabic letters. Prefer emitting the bare stem (e.g. "سكند" -> "second") when it covers repeated forms, OR include the exact attached Arabic prefix in BOTH "from" and "to" (e.g. "وسكند" -> "و second", "والليت" -> "والـ late", "الفيرست" -> "الـ first").
- "to" MUST contain English Latin letters AND MUST differ from "from" — already-English Latin words in the input line are already done! NEVER echo them in replacements, NEVER emit no-op pairs (where from === to), and NEVER emit Arabic-to-Arabic spelling changes.
- Keep genuine Arabic words (الحمل، الدواء، المريض، الجرعة، التهاب، مخ، قلب، كبد، كلى، يعني، علشان، عشان، بتاع، ده، دي، اللي، في، من، على، بيشتغل، مهم، بيجي، بنقول، عندنا، ممكن، لازم، كده، دلوقتي، أول، تاني، تالت، أكتر، أقل، كمان، لو بمعنى if، أو، بس، مش، كان، بيبقى) untouched — NEVER emit a pair for them!
- Watch short ambiguous Arabic words: convert "لو" -> "low" ONLY inside an English modifier phrase like "لو دوز" / "لو ريسك" / "لو ليفل" (NEVER when "لو" means "if", as in "لو البيشنت"). Same for "ليس" ("less" vs Arabic negation).
- Return ONLY lines that have at least one actual Arabic→English replacement pair. If no word in the batch needs changing, return { "corrections": [] }. Respond strictly as JSON matching the schema.`;

  let activeLines = allArabicLines;
  let lastFailedBatchCount = 0;

  for (let pass = 1; pass <= maxPasses; pass++) {
    if (!activeLines.length) break;
    if (pass > 1 && timeBudgetMs > 0 && Date.now() - startedAt >= timeBudgetMs) {
      timedOutEarly = true;
      console.log(
        `[normalize-terms] stopping before pass=${pass} due to timeBudgetMs=${timeBudgetMs} elapsedMs=${Date.now() - startedAt}`
      );
      break;
    }

    const passStartMs = Date.now();
    passesRun = pass;
    const isAuditPass = pass > 1;
    if (pass === 2) pass2LinesCount = activeLines.length;

    const batches = chunkLines(activeLines);
    const systemPrompt = isAuditPass
      ? `${baseSystemPrompt}\n\nPASS ${pass} FINAL PHONETIC AUDIT: Read EVERY single remaining Arabic word out loud — especially EVERY word immediately before or after an English Latin word! Catch ANY leftover ordinal/quantifier/comparator/adjective or everyday English word still in Arabic letters (like مور -> more, سكند -> second, وسكند -> و second, ثرد -> third, وثرد -> و third, الفيرست -> الـ first, السكند -> الـ second, والليت -> والـ late, هاير -> higher, مايلد -> mild, سيفر -> severe, البريجنانسي -> الـ pregnancy, اللاكتيشن -> الـ lactation).`
      : baseSystemPrompt;

    const passTouchedLineIds = new Set<number>();
    const passFailedLineIds = new Set<number>();
    let passFailedBatchCount = 0;
    const passRejectedReasons: Record<string, number> = {};
    let passAppliedCount = 0;
    let passRejectedCount = 0;
    let passSkippedNoop = 0;
    let completedInPass = 0;

    // Concurrency 3 when healthy (halves latency across batches); drops straight to 1 on ANY 429.
    await mapWithConcurrency(batches, 3, async (batch, batchIdx) => {
      const linesText = batch
        .filter((b) => /[\u0600-\u06FF]{2,}/.test(String(out[b.idx].text || '')))
        .map((b) => `[${b.idx}] ${String(out[b.idx].text || '').trim()}`)
        .join('\n');

      if (!linesText) {
        completedInPass += 1;
        return;
      }

      try {
        const interaction = await withRetry(
          async (model) =>
            ai.interactions.create({
              model,
              system_instruction: systemPrompt,
              input: `${slideVocabNote}INPUT LINES:\n${linesText}`,
              response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: TERM_FIX_SCHEMA,
              },
              generation_config: { thinking_level: 'low' },
              store: false,
            }),
          3,
          35000
        );
        const parsed = parseJsonResponse<{
          corrections?: Array<{ i: number; replacements?: ReplacementPair[] }>;
        }>(interaction.output_text);
        const validIds = new Set(batch.map((b) => b.idx));
        for (const c of parsed.corrections || []) {
          if (!Number.isInteger(c?.i) || !validIds.has(c.i)) continue;
          const orig = String(out[c.i].text || '').trim();
          const res = applyReplacementPairs(orig, c.replacements || [], c.i);
          passRejectedCount += res.rejected.length;
          passSkippedNoop += res.skippedNoop;
          totalRejectedPairs += res.rejected.length;
          totalSkippedNoop += res.skippedNoop;
          for (const rej of res.rejected) {
            passRejectedReasons[rej.reason] = (passRejectedReasons[rej.reason] || 0) + 1;
          }
          if (res.applied.length > 0 && res.text !== orig) {
            out[c.i] = { ...out[c.i], text: res.text };
            modifiedIndices.add(c.i);
            passTouchedLineIds.add(c.i);
            passAppliedCount += res.applied.length;
            for (const p of res.applied) {
              allAppliedPairs.push({ i: c.i, from: p.from, to: p.to });
              // Learn bare stem so any other line still containing this transliterated term is audited in Pass 2.
              const bareFrom = String(p.from || '').trim().replace(/^[وفبلك]?الـ?/, '').trim();
              if (bareFrom.length >= 3 && /[\u0621-\u064A]{3,}/.test(bareFrom)) {
                learnedFromStems.add(bareFrom);
              }
            }
          }
        }
      } catch (err) {
        passFailedBatchCount += 1;
        for (const b of batch) passFailedLineIds.add(b.idx);
        console.warn(
          `[normalize-terms] pass=${pass} batch=${batchIdx + 1}/${batches.length} terms=${termsCount} failed:`,
          err instanceof Error ? err.message : err
        );
      }
      completedInPass += 1;
      if (pass === 1) {
        opts.onProgress?.(completedInPass, batches.length);
      }
    });

    const passElapsedMs = Date.now() - passStartMs;
    if (pass === 1) pass1Ms = passElapsedMs;
    else pass2Ms += passElapsedMs;

    if (passFailedBatchCount > 0) {
      const reasonSummary = Object.entries(passRejectedReasons)
        .map(([k, v]) => `${k}:${v}`)
        .join(',');
      console.warn(
        `[normalize-terms] pass=${pass} lines=${activeLines.length}/${allArabicLines.length} batches=${batches.length} failedBatches=${passFailedBatchCount} terms=${termsCount} applied=${passAppliedCount} skipped=${passRejectedCount + passSkippedNoop}${reasonSummary ? ` reasons=${reasonSummary}` : ''} linesChanged=${modifiedIndices.size} ms=${passElapsedMs}`
      );
    } else {
      const ignoredTotal = passRejectedCount + passSkippedNoop;
      console.log(
        `[normalize-terms] pass=${pass} lines=${activeLines.length}/${allArabicLines.length} batches=${batches.length} terms=${termsCount} applied=${passAppliedCount}${ignoredTotal ? ` ignored=${ignoredTotal}` : ''} linesChanged=${modifiedIndices.size} ms=${passElapsedMs}`
      );
    }

    lastFailedBatchCount = passFailedBatchCount;

    if (pass >= maxPasses) break;
    if (pass > 1 && passAppliedCount === 0 && passFailedBatchCount === 0) break;
    if (pass > 1 && passAppliedCount === 0 && passFailedBatchCount === batches.length) break;

    // Pass 2+: audit ONLY lines that actually failed Pass 1 or STILL contain suspicious words/stems —
    // do NOT blindly re-send lines that Pass 1 already cleaned completely.
    const nextLines: Array<{ idx: number; text: string }> = [];
    for (const entry of allArabicLines) {
      const currentText = String(out[entry.idx].text || '').trim();
      if (!currentText || !/[\u0600-\u06FF]{2,}/.test(currentText)) continue;
      if (pass === 1) {
        const isSuspicious =
          passFailedLineIds.has(entry.idx) ||
          isLineSuspiciousForTermAudit(currentText, learnedFromStems);
        if (isSuspicious) {
          nextLines.push({ idx: entry.idx, text: currentText });
        }
      } else {
        // For optional Pass 3, only re-audit lines failed in Pass 2 or still suspicious after Pass 2.
        if (
          passFailedLineIds.has(entry.idx) ||
          (passTouchedLineIds.has(entry.idx) &&
            isLineSuspiciousForTermAudit(currentText, learnedFromStems))
        ) {
          nextLines.push({ idx: entry.idx, text: currentText });
        }
      }
    }
    activeLines = nextLines;
  }

  return {
    segments: out,
    fixedCount: modifiedIndices.size,
    passesRun,
    failedBatches: lastFailedBatchCount,
    appliedPairs: allAppliedPairs.length,
    rejectedPairs: totalRejectedPairs,
    skippedNoop: totalSkippedNoop,
    timedOutEarly,
    pairs: allAppliedPairs,
    totalLines: allArabicLines.length,
    pass2Lines: pass2LinesCount,
    pass1Ms,
    pass2Ms,
  };
}

/**
 * Convenience wrapper to normalize an arbitrary list of Arabic strings (used for
 * slide summaries, lecture overview, flashcards, and quiz questions).
 */
export async function normalizeEnglishTermsInTexts(
  texts: string[],
  slideTexts: string[],
  opts: { terms?: string; maxPasses?: number } = {}
): Promise<{
  texts: string[];
  fixedCount: number;
  failedBatches: number;
  appliedPairs: number;
  rejectedPairs: number;
}> {
  const res = await normalizeEnglishTermsInSegments(
    texts.map((text) => ({ text })),
    slideTexts,
    { terms: opts.terms, maxPasses: opts.maxPasses ?? 2 }
  );
  return {
    texts: res.segments.map((s) => s.text),
    fixedCount: res.fixedCount,
    failedBatches: res.failedBatches,
    appliedPairs: res.appliedPairs,
    rejectedPairs: res.rejectedPairs,
  };
}

const LECTURE_QA_SCHEMA = {
  type: 'object',
  properties: {
    answer: {
      type: 'string',
      description:
        'Clear, concise Arabic answer grounded strictly in the lecture content, preserving English technical terms in Latin script.',
    },
    foundInLecture: {
      type: 'boolean',
      description:
        'True only if the provided lecture transcript or slides directly address the question.',
    },
    citations: {
      type: 'array',
      description: 'Up to 4 exact lecture references supporting the answer.',
      items: {
        type: 'object',
        properties: {
          slide: { type: 'integer' },
          startSec: { type: 'number' },
          label: { type: 'string' },
        },
        required: ['slide', 'startSec', 'label'],
      },
    },
  },
  required: ['answer', 'foundInLecture', 'citations'],
};

function formatTimestampForPrompt(sec: number): string {
  const safe = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function isBroadQaQuestion(question: string): boolean {
  const norm = normalizeSearchText(question);
  return /(ملخص|لخص|موجز|الامتحان|امتحان|مراجعه|كل المحاضرات|الماده كلها|مواضيع|محاور|ترتيب|متكرر|تعريفات|مصطلحات|اهم|overview|summary|summarize|exam|topics|definitions|recurring|all lectures)/i.test(
    norm
  );
}

function buildSlideSummaryMap(slideSummaries: SlideSummary[]): Map<number, SlideSummary> {
  const map = new Map<number, SlideSummary>();
  for (const s of slideSummaries) {
    if (!s) continue;
    const num = Number(s.slide);
    if (Number.isFinite(num) && num >= 1 && !map.has(num)) {
      map.set(num, s);
    }
  }
  return map;
}

function scoreQueryMatch(
  normalizedHay: string,
  tokens: string[],
  normalizedPhrase: string
): number {
  if (!normalizedHay) return 0;
  let score = 0;
  if (normalizedPhrase.length >= 5 && normalizedHay.includes(normalizedPhrase)) {
    score += 6;
  }
  for (const t of tokens) {
    if (normalizedHay.includes(t)) {
      score += t.length >= 4 ? 2.5 : 1.2;
    }
  }
  return score;
}

export async function answerLectureQuestion(params: {
  question: string;
  lectureTitle: string;
  sectionMode: SectionMode;
  slideCount: number;
  segments: AnalyzedSegment[];
  slideSummaries: SlideSummary[];
  slideTexts: string[];
  history?: { role: 'user' | 'assistant'; text: string }[];
}): Promise<{
  answer: string;
  citations: { slide: number; startSec: number; label: string }[];
  foundInLecture: boolean;
}> {
  const ai = getClient();
  const unitLabel = params.sectionMode === 'topics' ? 'المحور' : 'السلايد';
  const maxSlide = Math.max(1, params.slideCount || params.slideTexts.length || 1);

  const broad = isBroadQaQuestion(params.question);
  const qTokens = extractQueryTokens(params.question);
  const normPhrase = normalizeSearchText(params.question)
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const shortPhrase = normPhrase.length <= 40 ? normPhrase : '';
  const summaryMap = buildSlideSummaryMap(params.slideSummaries);

  const slideEntries: { slide: number; score: number; block: string }[] = [];
  const totalSlides = Math.max(
    params.slideSummaries.length,
    params.slideTexts.length,
    params.slideCount || 0
  );
  for (let s = 1; s <= totalSlides; s++) {
    const sum = summaryMap.get(s);
    const rawTxt = String(params.slideTexts[s - 1] || '').replace(/\s+/g, ' ').trim();
    const parts: string[] = [];
    if (sum?.title) parts.push(`Title: ${sum.title}`);
    if (sum?.takeaway) parts.push(`Summary: ${sum.takeaway}`);
    if (sum?.bullets?.length) parts.push(`Points: ${sum.bullets.slice(0, 3).join(' | ')}`);
    if (sum?.examTip) parts.push(`ExamTip: ${sum.examTip}`);
    if (rawTxt && !sum?.bullets?.length) parts.push(`Text: ${rawTxt.slice(0, 220)}`);
    else if (rawTxt) parts.push(`Text: ${rawTxt.slice(0, 120)}`);
    if (!parts.length) continue;
    const block = `[${unitLabel} ${s}] ${parts.join(' — ').slice(0, 420)}`;
    const normBlock = normalizeSearchText(block);
    const score =
      scoreQueryMatch(normBlock, qTokens, shortPhrase) +
      (broad && sum?.examTip ? 1.5 : sum?.examTip ? 0.4 : 0);
    slideEntries.push({ slide: s, score, block });
  }

  const hasStrongSlideHits = slideEntries.some((e) => e.score >= 2.5);
  let slideBudget = !broad && hasStrongSlideHits ? 4800 : 6800;
  const selectedSlides = new Set<number>();
  const sortedSlides = [...slideEntries].sort((a, b) => b.score - a.score || a.slide - b.slide);
  for (const e of sortedSlides) {
    if (e.score <= 0) break;
    if (slideBudget - e.block.length < 0 && selectedSlides.size > 0) break;
    selectedSlides.add(e.slide);
    slideBudget -= e.block.length;
  }
  if (broad || !hasStrongSlideHits || selectedSlides.size < 4) {
    for (const e of slideEntries) {
      if (selectedSlides.has(e.slide)) continue;
      if (slideBudget - e.block.length < 0) break;
      selectedSlides.add(e.slide);
      slideBudget -= e.block.length;
    }
  }
  const slidesBlock = slideEntries
    .filter((e) => selectedSlides.has(e.slide))
    .map((e) => e.block)
    .join('\n');

  const segEntries = params.segments
    .filter((seg) => seg && seg.text && seg.text.trim().length > 0)
    .map((seg, idx) => {
      const s = Math.min(maxSlide, Math.max(1, Number(seg.slide || 1)));
      const t = Math.max(0, Number(seg.start || 0));
      const trimmed = seg.text.trim().slice(0, 240);
      const line = `[${unitLabel} ${s} @ ${formatTimestampForPrompt(t)} | ${Math.round(t)}s${seg.important ? ' | IMPORTANT' : ''}] ${trimmed}`;
      const normSeg = normalizeSearchText(trimmed);
      const score =
        scoreQueryMatch(normSeg, qTokens, shortPhrase) +
        (selectedSlides.has(s) && !broad && hasStrongSlideHits ? 0.8 : 0) +
        (seg.important ? 0.5 : 0);
      return { idx, slide: s, startSec: t, score, line };
    });

  const hasStrongSegHits = segEntries.some((e) => e.score >= 2.5);
  let segBudget = !broad && hasStrongSegHits ? 7800 : 8200;
  const pickedSegIdxs = new Set<number>();
  const topSegs = [...segEntries].sort((a, b) => b.score - a.score || a.idx - b.idx);
  for (const e of topSegs) {
    if (e.score <= 0.5 && pickedSegIdxs.size >= 16) break;
    if (segBudget - e.line.length < 0 && pickedSegIdxs.size > 0) break;
    pickedSegIdxs.add(e.idx);
    segBudget -= e.line.length;
  }
  if (broad || !hasStrongSegHits) {
    for (const e of segEntries) {
      if (pickedSegIdxs.has(e.idx)) continue;
      if (segBudget - e.line.length < 0) break;
      pickedSegIdxs.add(e.idx);
      segBudget -= e.line.length;
    }
  }
  const transcriptBlock = segEntries
    .filter((e) => pickedSegIdxs.has(e.idx))
    .map((e) => e.line)
    .join('\n');

  const historyBlock = (params.history || [])
    .slice(-4)
    .map((h) => `${h.role === 'user' ? 'Student' : 'Tutor'}: ${String(h.text || '').slice(0, 260)}`)
    .join('\n');

  const systemInstruction = `You are a helpful Egyptian Arabic university tutor answering a student's question STRICTLY from the provided lecture slides and transcript.
Rules:
1. Answer clearly and concisely (typically 2-6 sentences or short bullet points unless asked for more) in Egyptian/simple Arabic while keeping English technical terms, acronyms, and formulas in Latin letters.
2. NEVER invent information that is not in the lecture. If the lecture does not cover the question, set "foundInLecture": false, explain politely in Arabic that this point was not covered in the lecture, and return an empty "citations" array.
3. Return up to 4 exact "citations" pointing to the supporting ${unitLabel} number (1..${maxSlide}) and startSec (integer seconds from "@ mm:ss | Xs", or 0 if only in slide text).
4. Keep each citation "label" very short in Arabic (3 to 7 words).
5. Return valid JSON matching the schema.`;

  const prompt = [
    `Lecture Title: ${params.lectureTitle}`,
    slidesBlock ? `\n--- SLIDES / SUMMARIES ---\n${slidesBlock}` : '',
    transcriptBlock ? `\n--- TRANSCRIPT ---\n${transcriptBlock}` : '',
    historyBlock ? `\n--- RECENT CONVERSATION ---\n${historyBlock}` : '',
    `\nStudent Question: ${params.question.trim()}`,
  ]
    .filter(Boolean)
    .join('\n');

  const raw = await withRetry(
    async (model) => {
      const interaction = await ai.interactions.create({
        model,
        system_instruction: systemInstruction,
        input: prompt,
        generation_config: { thinking_level: fastThinkingLevel(model) },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: LECTURE_QA_SCHEMA,
        },
        store: false,
      });
      return String(interaction.output_text || '').trim();
    },
    2,
    18000,
    QA_MODEL_POOL
  );

  let parsed: {
    answer?: string;
    foundInLecture?: boolean;
    citations?: { slide?: number; startSec?: number; label?: string }[];
  };
  try {
    parsed = JSON.parse(raw);
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      parsed = JSON.parse(raw.slice(start, end + 1));
    } else {
      throw new Error('تعذّر قراءة رد الذكاء الاصطناعي، جرّب تسأل تاني.');
    }
  }

  const cleanCitations = Array.isArray(parsed.citations)
    ? parsed.citations
        .map((c) => {
          const slide = Math.min(maxSlide, Math.max(1, Math.round(Number(c?.slide || 1))));
          const rawSec = Number(c?.startSec || 0);
          const startSec = Number.isFinite(rawSec) && rawSec >= 0 ? Math.round(rawSec) : 0;
          const label = String(c?.label || `${unitLabel} ${slide}`).trim().slice(0, 90);
          return { slide, startSec, label };
        })
        .slice(0, 4)
    : [];

  return {
    answer:
      String(parsed.answer || '').trim() ||
      'ما لقيتش إجابة واضحة للسؤال ده داخل المحاضرة.',
    citations: cleanCitations,
    foundInLecture: parsed.foundInLecture !== false,
  };
}

const COURSE_QA_SCHEMA = {
  type: 'object',
  properties: {
    answer: {
      type: 'string',
      description:
        'Clear, well-structured Arabic answer synthesized strictly from the provided course lectures, naming which lecture(s) support each point when helpful, preserving English technical terms in Latin script.',
    },
    foundInCourse: {
      type: 'boolean',
      description:
        'True only if the provided course lectures directly address the question.',
    },
    citations: {
      type: 'array',
      description: 'Up to 6 exact references across the course lectures supporting the answer.',
      items: {
        type: 'object',
        properties: {
          lectureRef: {
            type: 'integer',
            description: 'The numeric lecture index from [L1], [L2], ... (1-based).',
          },
          slide: { type: 'integer' },
          startSec: { type: 'number' },
          label: { type: 'string' },
        },
        required: ['lectureRef', 'slide', 'startSec', 'label'],
      },
    },
  },
  required: ['answer', 'foundInCourse', 'citations'],
};

export interface CourseQaLectureInput {
  id: string;
  title: string;
  sectionMode: SectionMode;
  slideCount: number;
  hasAudio: boolean;
  overview?: string;
  segments: AnalyzedSegment[];
  slideSummaries: SlideSummary[];
  slideTexts: string[];
}

function normalizeSearchText(input: string): string {
  return String(input || '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي');
}

function extractQueryTokens(question: string): string[] {
  const stopWords = new Set([
    'في',
    'من',
    'على',
    'الي',
    'إلى',
    'عن',
    'هو',
    'هي',
    'هم',
    'دي',
    'ده',
    'ايه',
    'ما',
    'ماذا',
    'كيف',
    'ازاي',
    'ليه',
    'متي',
    'فين',
    'هل',
    'او',
    'و',
    'مع',
    'بين',
    'كل',
    'بكل',
    'الماده',
    'المحاضره',
    'المحاضرات',
    'الشرح',
    'الدكتور',
    'the',
    'and',
    'for',
    'with',
    'what',
    'how',
    'why',
    'are',
    'from',
  ]);
  const raw = normalizeSearchText(question)
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
  const tokens = new Set<string>();
  for (const w of raw) {
    if (stopWords.has(w)) continue;
    tokens.add(w);
    if (w.startsWith('ال') && w.length >= 5) {
      const stripped = w.slice(2);
      if (!stopWords.has(stripped)) tokens.add(stripped);
    } else if (/^[وفبكل]ال/.test(w) && w.length >= 6) {
      const stripped = w.slice(3);
      if (!stopWords.has(stripped)) tokens.add(stripped);
    } else if (/^[وفبل]/.test(w) && w.length >= 5 && /[\u0600-\u06FF]/.test(w)) {
      const stripped = w.slice(1);
      if (!stopWords.has(stripped)) tokens.add(stripped);
    }
    if (tokens.size >= 18) break;
  }
  return [...tokens];
}

function scoreNormalizedMatch(text: string, tokens: string[]): number {
  if (!tokens.length || !text) return 0;
  const hay = normalizeSearchText(text);
  let score = 0;
  for (const t of tokens) {
    if (hay.includes(t)) score += t.length >= 4 ? 2.5 : 1;
  }
  return score;
}

export async function answerCourseQuestion(params: {
  courseName: string;
  question: string;
  lectures: CourseQaLectureInput[];
  history?: { role: 'user' | 'assistant'; text: string }[];
}): Promise<{
  answer: string;
  citations: {
    lectureId: string;
    lectureTitle: string;
    slide: number;
    startSec: number;
    label: string;
    sectionMode: SectionMode;
    hasAudio: boolean;
  }[];
  foundInCourse: boolean;
  searchedLectures: number;
}> {
  const ai = getClient();
  const lectures = params.lectures.slice(0, 40);
  if (!lectures.length) {
    return {
      answer: 'لسه مفيش محاضرات جاهزة في المادة دي عشان أجاوب منها.',
      citations: [],
      foundInCourse: false,
      searchedLectures: 0,
    };
  }

  const broad = isBroadQaQuestion(params.question);
  const qTokens = extractQueryTokens(params.question);
  const normPhrase = normalizeSearchText(params.question)
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const shortPhrase = normPhrase.length <= 40 ? normPhrase : '';
  const courseMapLines: string[] = [];
  const slideEntries: {
    lecIdx: number;
    slide: number;
    score: number;
    block: string;
  }[] = [];
  const segEntries: {
    lecIdx: number;
    idx: number;
    slide: number;
    startSec: number;
    score: number;
    line: string;
  }[] = [];

  for (let i = 0; i < lectures.length; i++) {
    const lec = lectures[i];
    const ref = i + 1;
    const unitLabel = lec.sectionMode === 'topics' ? 'محور' : 'سلايد';
    const maxSlide = Math.max(1, lec.slideCount || lec.slideTexts.length || 1);
    const cleanOverview = String(lec.overview || '').replace(/\s+/g, ' ').trim();
    const titleScoreBoost = scoreNormalizedMatch(lec.title, qTokens) > 0 ? 1.5 : 0;
    const summaryMap = buildSlideSummaryMap(lec.slideSummaries);

    courseMapLines.push(
      `[L${ref}] ${lec.title} (${maxSlide} ${unitLabel})${
        cleanOverview ? ` — ${cleanOverview.slice(0, broad ? 110 : 75)}` : ''
      }`
    );

    const totalSlides = Math.min(
      200,
      Math.max(lec.slideSummaries.length, lec.slideTexts.length, maxSlide)
    );
    for (let s = 1; s <= totalSlides; s++) {
      const sum = summaryMap.get(s);
      const rawTxt = String(lec.slideTexts[s - 1] || '').replace(/\s+/g, ' ').trim();
      const parts: string[] = [];
      if (sum?.title) parts.push(`Title: ${sum.title}`);
      if (sum?.takeaway) parts.push(`Summary: ${sum.takeaway}`);
      if (sum?.bullets?.length) parts.push(`Points: ${sum.bullets.slice(0, 3).join(' | ')}`);
      if (sum?.examTip) parts.push(`ExamTip: ${sum.examTip}`);
      if (rawTxt && !sum?.bullets?.length) parts.push(`Text: ${rawTxt.slice(0, 200)}`);
      else if (rawTxt) parts.push(`Text: ${rawTxt.slice(0, 100)}`);
      if (!parts.length) continue;
      const block = `[L${ref} | ${unitLabel} ${s}] ${parts.join(' — ').slice(0, 360)}`;
      const normBlock = normalizeSearchText(block);
      const score =
        scoreQueryMatch(normBlock, qTokens, shortPhrase) +
        titleScoreBoost +
        (sum?.examTip ? (broad ? 1.2 : 0.5) : 0);
      slideEntries.push({ lecIdx: i, slide: s, score, block });
    }

    const validSegs = (lec.segments || []).filter(
      (seg) => seg && seg.text && seg.text.trim().length > 0
    );
    for (let j = 0; j < validSegs.length; j++) {
      const seg = validSegs[j];
      const s = Math.min(maxSlide, Math.max(1, Number(seg.slide || 1)));
      const t = Math.max(0, Number(seg.start || 0));
      const trimmed = seg.text.trim().slice(0, 200);
      const line = `[L${ref} | ${unitLabel} ${s} @ ${formatTimestampForPrompt(t)} | ${Math.round(t)}s${
        seg.important ? ' | IMPORTANT' : ''
      }] ${trimmed}`;
      const normSeg = normalizeSearchText(trimmed);
      const score =
        scoreQueryMatch(normSeg, qTokens, shortPhrase) +
        titleScoreBoost +
        (seg.important ? 0.8 : 0);
      segEntries.push({ lecIdx: i, idx: j, slide: s, startSec: t, score, line });
    }
  }

  const hasStrongHits =
    slideEntries.some((e) => e.score >= 2.5) || segEntries.some((e) => e.score >= 2.5);

  // Pick slides with both relevance and compact adaptive budget.
  let slideBudget = !broad && hasStrongHits ? 6000 : 8500;
  const pickedSlideKeys = new Set<string>();
  const pickedSlides: typeof slideEntries = [];
  const slideKey = (e: (typeof slideEntries)[number]) => `${e.lecIdx}:${e.slide}`;

  // Pass 1: top slide per lecture when broad or when there aren't strong specific hits.
  if (broad || !hasStrongHits) {
    for (let i = 0; i < lectures.length; i++) {
      const lecSlides = slideEntries
        .filter((e) => e.lecIdx === i)
        .sort((a, b) => b.score - a.score || a.slide - b.slide)
        .slice(0, lectures.length > 8 ? 1 : 2);
      for (const e of lecSlides) {
        if (slideBudget - e.block.length < 0 && pickedSlides.length > 0) continue;
        const k = slideKey(e);
        if (pickedSlideKeys.has(k)) continue;
        pickedSlideKeys.add(k);
        pickedSlides.push(e);
        slideBudget -= e.block.length;
      }
    }
  }

  // Pass 2: highest scoring slides across the entire course.
  const sortedSlides = [...slideEntries].sort(
    (a, b) => b.score - a.score || a.lecIdx - b.lecIdx || a.slide - b.slide
  );
  for (const e of sortedSlides) {
    if (e.score <= 0 && pickedSlides.length >= Math.min(12, slideEntries.length)) break;
    const k = slideKey(e);
    if (pickedSlideKeys.has(k)) continue;
    if (slideBudget - e.block.length < 0) break;
    pickedSlideKeys.add(k);
    pickedSlides.push(e);
    slideBudget -= e.block.length;
  }
  pickedSlides.sort((a, b) => a.lecIdx - b.lecIdx || a.slide - b.slide);
  const slidesBlock = pickedSlides.map((e) => e.block).join('\n');

  // Pick transcript segments with compact adaptive budget.
  let segBudget = !broad && hasStrongHits ? 8500 : 8000;
  const pickedSegKeys = new Set<string>();
  const pickedSegs: typeof segEntries = [];
  const segKey = (e: (typeof segEntries)[number]) => `${e.lecIdx}:${e.idx}`;

  if (broad || !hasStrongHits) {
    for (let i = 0; i < lectures.length; i++) {
      const lecSegs = segEntries
        .filter((e) => e.lecIdx === i)
        .sort((a, b) => b.score - a.score || a.idx - b.idx)
        .slice(0, lectures.length > 8 ? 1 : 2);
      for (const e of lecSegs) {
        if (segBudget - e.line.length < 0 && pickedSegs.length > 0) continue;
        const k = segKey(e);
        if (pickedSegKeys.has(k)) continue;
        pickedSegKeys.add(k);
        pickedSegs.push(e);
        segBudget -= e.line.length;
      }
    }
  }

  const sortedSegs = [...segEntries].sort(
    (a, b) => b.score - a.score || a.lecIdx - b.lecIdx || a.idx - b.idx
  );
  for (const e of sortedSegs) {
    if (e.score <= 0.8 && pickedSegs.length >= Math.min(20, segEntries.length)) break;
    const k = segKey(e);
    if (pickedSegKeys.has(k)) continue;
    if (segBudget - e.line.length < 0) break;
    pickedSegKeys.add(k);
    pickedSegs.push(e);
    segBudget -= e.line.length;
  }
  pickedSegs.sort((a, b) => a.lecIdx - b.lecIdx || a.idx - b.idx);
  const transcriptBlock = pickedSegs.map((e) => e.line).join('\n');

  const historyBlock = (params.history || [])
    .slice(-4)
    .map((h) => `${h.role === 'user' ? 'Student' : 'Tutor'}: ${String(h.text || '').slice(0, 260)}`)
    .join('\n');

  const systemInstruction = `You are a helpful Egyptian Arabic university tutor answering a student's question across an ENTIRE course using STRICTLY the provided lectures (overviews, slide summaries, slide text, and transcripts).
Rules:
1. Answer clearly and concisely (typically 3-6 sentences or short bullet points unless asked for more) in Egyptian/simple Arabic while keeping English technical terms, acronyms, and formulas in Latin letters.
2. Combine evidence from ALL relevant lectures when the question spans multiple lectures. Mention the lecture title or [L#] naturally when useful.
3. NEVER invent information that is not in the provided lectures. If none of the lectures cover the question, set "foundInCourse": false, explain politely in Arabic that this point was not covered in the course lectures, and return an empty "citations" array.
4. Return up to 6 exact "citations" with:
   - "lectureRef": integer lecture number from [L1]..[L${lectures.length}]
   - "slide": integer slide/topic number inside that lecture
   - "startSec": integer seconds from "@ mm:ss | Xs" (or 0 if only from slide text/summary)
   - "label": short Arabic label (3 to 7 words).
5. Return valid JSON matching the schema.`;

  const prompt = [
    `Course: ${params.courseName} (${lectures.length} lectures)`,
    `\n--- COURSE LECTURE MAP ---\n${courseMapLines.join('\n')}`,
    slidesBlock ? `\n--- SLIDES / SUMMARIES ---\n${slidesBlock}` : '',
    transcriptBlock ? `\n--- TRANSCRIPT EXCERPTS ---\n${transcriptBlock}` : '',
    historyBlock ? `\n--- RECENT CONVERSATION ---\n${historyBlock}` : '',
    `\nStudent Question: ${params.question.trim()}`,
  ]
    .filter(Boolean)
    .join('\n');

  const raw = await withRetry(
    async (model) => {
      const interaction = await ai.interactions.create({
        model,
        system_instruction: systemInstruction,
        input: prompt,
        generation_config: { thinking_level: fastThinkingLevel(model) },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: COURSE_QA_SCHEMA,
        },
        store: false,
      });
      return String(interaction.output_text || '').trim();
    },
    2,
    22000,
    QA_MODEL_POOL
  );

  let parsed: {
    answer?: string;
    foundInCourse?: boolean;
    citations?: { lectureRef?: number; slide?: number; startSec?: number; label?: string }[];
  };
  try {
    parsed = JSON.parse(raw);
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      parsed = JSON.parse(raw.slice(start, end + 1));
    } else {
      throw new Error('تعذّر قراءة رد الذكاء الاصطناعي، جرّب تسأل تاني.');
    }
  }

  const seenCitationKeys = new Set<string>();
  const cleanCitations = Array.isArray(parsed.citations)
    ? parsed.citations
        .map((c) => {
          const refNum = Math.round(Number(c?.lectureRef || 0));
          const lec = lectures[refNum - 1];
          if (!lec) return null;
          const maxSlide = Math.max(1, lec.slideCount || lec.slideTexts.length || 1);
          const slide = Math.min(maxSlide, Math.max(1, Math.round(Number(c?.slide || 1))));
          const rawSec = Number(c?.startSec || 0);
          const startSec = Number.isFinite(rawSec) && rawSec >= 0 ? Math.round(rawSec) : 0;
          const unitLabel = lec.sectionMode === 'topics' ? 'محور' : 'سلايد';
          const label = String(c?.label || `${unitLabel} ${slide}`).trim().slice(0, 90);
          const key = `${lec.id}:${slide}:${Math.floor(startSec / 15)}`;
          if (seenCitationKeys.has(key)) return null;
          seenCitationKeys.add(key);
          return {
            lectureId: lec.id,
            lectureTitle: lec.title,
            slide,
            startSec,
            label,
            sectionMode: lec.sectionMode,
            hasAudio: lec.hasAudio,
          };
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x))
        .slice(0, 6)
    : [];

  return {
    answer:
      String(parsed.answer || '').trim() ||
      'ما لقيتش إجابة واضحة للسؤال ده داخل محاضرات المادة.',
    citations: cleanCitations,
    foundInCourse: parsed.foundInCourse !== false,
    searchedLectures: lectures.length,
  };
}




