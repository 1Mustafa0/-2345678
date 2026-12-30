import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getFfmpegPath, getFfprobePath } from './mediaBin.ts';

export interface TimeSpan {
  start: number;
  end: number;
}

export type ChunkCutType = 'pause' | 'breath' | 'hard' | 'end';

export interface AudioChunk {
  file: string;
  offset: number;
  length: number;
  coreStart?: number;
  coreEnd?: number;
  overlapStart?: number;
  overlapEnd?: number;
  cutType?: ChunkCutType;
  speechIntervals?: TimeSpan[];
  silences?: TimeSpan[];
}

export function chooseTargetChunkSeconds(totalSeconds: number): number {
  if (totalSeconds > 4500) return 360; // > 75 min: 6 min chunks (~1.4 MB @ 32kbps) cut API calls & quota burn in half
  if (totalSeconds > 2400) return 300; // 40–75 min: 5 min chunks
  return 240; // <= 40 min: 4 min chunks for fast parallel transcription
}

function resolveBin(cmd: string): string {
  if (cmd === 'ffmpeg') return getFfmpegPath();
  if (cmd === 'ffprobe') return getFfprobePath();
  return cmd;
}

function run(cmd: string, args: string[], wantErr = false, timeoutMs = 240_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const resolved = resolveBin(cmd);
    const proc = spawn(resolved, args, { shell: false });
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore kill error
      }
      reject(new Error(`${cmd} انتهت مهلة التنفيذ (${Math.round(timeoutMs / 1000)} ثانية)`));
    }, timeoutMs);
    proc.stdout.on('data', (d: Buffer) => {
      if (out.length < 2_000_000) out += d.toString();
    });
    proc.stderr.on('data', (d: Buffer) => {
      if (err.length < 2_000_000) err += d.toString();
    });
    proc.on('error', (e: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new Error(
          e.code === 'ENOENT' ? `${cmd} مش متسطّب على السيرفر` : e.message
        )
      );
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve(wantErr ? err : out);
      } else {
        reject(new Error(`${cmd} فشل: ${err.slice(-400)}`));
      }
    });
  });
}

// Playback copy: compact mono mp3, original sound preserved.
export async function toSpeechMp3(input: string, output: string): Promise<void> {
  await run(
    'ffmpeg',
    [
      '-nostdin',
      '-loglevel',
      'error',
      '-y',
      '-threads',
      '0',
      '-i',
      input,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '22050',
      '-b:a',
      '48k',
      output,
    ],
    false,
    360_000
  );
}

// Transcription copy: 16kHz mono 32k CBR mp3 (33% smaller payload with clear speech consonants & English acronyms).
// Preserves sibilants critical for English technical terms while taming room rumble/hiss.
export async function toCleanMp3(input: string, output: string): Promise<void> {
  await run(
    'ffmpeg',
    [
      '-nostdin',
      '-loglevel',
      'error',
      '-y',
      '-threads',
      '0',
      '-i',
      input,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-af',
      'highpass=f=75,lowpass=f=7600,dynaudnorm=f=200:g=11:m=6',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '32k',
      '-compression_level',
      '5',
      output,
    ],
    false,
    360_000
  );
}

export async function duration(file: string): Promise<number> {
  try {
    const out = await run('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'csv=p=0',
      file,
    ]);
    const parsed = parseFloat(out.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  } catch {
    // Fall back to ffmpeg stderr parsing when system ffprobe is absent.
  }
  const stderr = await new Promise<string>((resolve) => {
    const proc = spawn(resolveBin('ffmpeg'), ['-hide_banner', '-i', file], {
      shell: false,
    });
    let err = '';
    proc.stderr.on('data', (d: Buffer) => {
      err += d.toString();
    });
    proc.on('error', () => resolve(''));
    proc.on('close', () => resolve(err));
  });
  const m = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(stderr);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

export async function detectSilences(
  file: string,
  noiseDb = '-32dB',
  minDur = 0.5,
  total?: number
): Promise<TimeSpan[]> {
  const log = await run(
    'ffmpeg',
    ['-nostdin', '-i', file, '-af', `silencedetect=noise=${noiseDb}:d=${minDur}`, '-f', 'null', '-'],
    true,
    180_000
  );
  const silences: TimeSpan[] = [];
  let start: number | null = null;
  for (const m of log.matchAll(/silence_(start|end): ([\d.]+)/g)) {
    const val = parseFloat(m[2]);
    if (!Number.isFinite(val)) continue;
    if (m[1] === 'start') {
      start = val;
    } else if (start !== null) {
      if (val > start) {
        silences.push({ start, end: val });
      }
      start = null;
    }
  }
  // Close trailing silence at EOF so breaks at the end of a lecture aren't dropped.
  if (start !== null && total && total > start + 0.1) {
    silences.push({ start, end: total });
  }
  return silences;
}

export function computeSpeechIntervals(total: number, silences: TimeSpan[]): TimeSpan[] {
  const safeTotal = Math.max(0.1, total);
  if (!silences.length) return [{ start: 0, end: safeTotal }];
  const sorted = [...silences]
    .filter((s) => s.end > s.start && s.start < safeTotal)
    .sort((a, b) => a.start - b.start);

  const speech: TimeSpan[] = [];
  let cursor = 0;
  for (const s of sorted) {
    const sStart = Math.max(0, Math.min(s.start, safeTotal));
    const sEnd = Math.max(sStart, Math.min(s.end, safeTotal));
    if (sStart - cursor >= 0.2) {
      speech.push({
        start: Number(cursor.toFixed(2)),
        end: Number(sStart.toFixed(2)),
      });
    }
    cursor = Math.max(cursor, sEnd);
  }
  if (safeTotal - cursor >= 0.2) {
    speech.push({
      start: Number(cursor.toFixed(2)),
      end: Number(safeTotal.toFixed(2)),
    });
  }
  return speech.length ? speech : [{ start: 0, end: safeTotal }];
}

function sliceSpansForChunk(spans: TimeSpan[], offset: number, length: number): TimeSpan[] {
  const chunkEnd = offset + length;
  const out: TimeSpan[] = [];
  for (const s of spans) {
    if (s.end <= offset || s.start >= chunkEnd) continue;
    const relStart = Math.max(0, s.start - offset);
    const relEnd = Math.min(length, s.end - offset);
    if (relEnd - relStart >= 0.2) {
      out.push({
        start: Number(relStart.toFixed(2)),
        end: Number(relEnd.toFixed(2)),
      });
    }
  }
  return out;
}

// Backward-compatible midpoint cut planner.
export function planCuts(total: number, mids: number[], target = 300): number[] {
  const cuts = [0];
  let pos = 0;
  while (total - pos > target * 1.15) {
    const near = mids
      .filter((m) => m >= pos + target * 0.72 && m <= pos + target * 1.22)
      .sort((a, b) => Math.abs(a - pos - target) - Math.abs(b - pos - target))[0];
    pos = near !== undefined ? near : pos + target;
    cuts.push(pos);
  }
  cuts.push(total);
  return cuts;
}

export interface PlannedChunk {
  offset: number;
  length: number;
  coreStart: number;
  coreEnd: number;
  overlapStart: number;
  overlapEnd: number;
  cutType: ChunkCutType;
}

/**
 * Pause-scored smart chunk planner:
 * - Prefers genuine pauses (>= 1.2s) over short breath gaps even when slightly further from target.
 * - Tiles coreStart..coreEnd continuously across [0..total] with zero gaps.
 * - Adds smart audio overlap padding at every boundary (0.6s on long pauses, 2.0s on breaths, 4.0s on hard cuts)
 *   so words spoken near a cut are never lost or mangled.
 */
export function planSmartCuts(
  total: number,
  silences: TimeSpan[],
  target = 270
): PlannedChunk[] {
  const safeTotal = Math.max(0.1, total);
  if (safeTotal <= target * 1.15) {
    return [
      {
        offset: 0,
        length: safeTotal,
        coreStart: 0,
        coreEnd: safeTotal,
        overlapStart: 0,
        overlapEnd: 0,
        cutType: 'end',
      },
    ];
  }

  interface Boundary {
    pos: number;
    cutType: ChunkCutType;
    pad: number;
  }

  const validSilences = [...silences]
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start + 0.35)
    .sort((a, b) => a.start - b.start);

  const boundaries: Boundary[] = [{ pos: 0, cutType: 'pause', pad: 0 }];
  let pos = 0;

  while (safeTotal - pos > target * 1.15) {
    const winStart = pos + target * 0.7;
    const winEnd = Math.min(safeTotal - 8, pos + target * 1.25);

    let best: { mid: number; dur: number; score: number } | null = null;
    for (const s of validSilences) {
      const mid = (s.start + s.end) / 2;
      if (mid < winStart || mid > winEnd) continue;
      const dur = s.end - s.start;
      const distRatio = Math.abs(mid - (pos + target)) / target;
      // Strongly prefer genuine pauses (>= 1.2s) over short breath gaps while staying near target size.
      const score = Math.min(3.5, dur) * 1.8 - distRatio * 2.4;
      if (!best || score > best.score) {
        best = { mid, dur, score };
      }
    }

    if (best) {
      const isPause = best.dur >= 1.2;
      pos = Number(best.mid.toFixed(2));
      boundaries.push({
        pos,
        cutType: isPause ? 'pause' : 'breath',
        pad: isPause ? 0.6 : 2.0,
      });
    } else {
      // Continuous speech with no silence near target — use a hard cut with generous 4s overlap.
      pos = Number(Math.min(safeTotal - 8, pos + target).toFixed(2));
      boundaries.push({
        pos,
        cutType: 'hard',
        pad: 4.0,
      });
    }
  }

  boundaries.push({ pos: safeTotal, cutType: 'end', pad: 0 });

  const planned: PlannedChunk[] = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const startB = boundaries[i];
    const endB = boundaries[i + 1];
    const coreStart = startB.pos;
    const coreEnd = endB.pos;
    const offset = Number(Math.max(0, coreStart - startB.pad).toFixed(2));
    const sliceEnd = Number(Math.min(safeTotal, coreEnd + endB.pad).toFixed(2));
    const length = Number(Math.max(0.1, sliceEnd - offset).toFixed(2));
    planned.push({
      offset,
      length,
      coreStart: Number(coreStart.toFixed(2)),
      coreEnd: Number(coreEnd.toFixed(2)),
      overlapStart: Number((coreStart - offset).toFixed(2)),
      overlapEnd: Number((sliceEnd - coreEnd).toFixed(2)),
      cutType: endB.cutType,
    });
  }
  return planned;
}

async function sliceStreamCopy(
  input: string,
  output: string,
  offset: number,
  length: number
): Promise<void> {
  // Fast lossless stream-copy slice (no double MP3 re-encoding).
  await run('ffmpeg', [
    '-y',
    '-ss',
    String(offset),
    '-t',
    String(length),
    '-i',
    input,
    '-c:a',
    'copy',
    '-avoid_negative_ts',
    'make_zero',
    output,
  ]);
}

async function sliceReencode(
  input: string,
  output: string,
  offset: number,
  length: number
): Promise<void> {
  await run('ffmpeg', [
    '-y',
    '-ss',
    String(offset),
    '-t',
    String(length),
    '-i',
    input,
    '-vn',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-c:a',
    'libmp3lame',
    '-b:a',
    '48k',
    output,
  ]);
}

async function verifyChunkFile(file: string, expectedLength: number): Promise<boolean> {
  try {
    const stat = await fsp.stat(file);
    if (stat.size < 1024) return false;
    const actualDur = await duration(file);
    if (expectedLength >= 1.5) {
      return actualDur >= expectedLength * 0.5 && actualDur <= expectedLength * 1.35 + 2;
    }
    return actualDur > 0.1;
  } catch {
    return false;
  }
}

async function sliceVerifiedChunk(
  input: string,
  output: string,
  offset: number,
  length: number
): Promise<void> {
  let ok = false;
  try {
    await sliceStreamCopy(input, output, offset, length);
    ok = await verifyChunkFile(output, length);
  } catch {
    ok = false;
  }
  if (!ok) {
    await sliceReencode(input, output, offset, length);
  }
}

function totalDurationOf(spans: TimeSpan[]): number {
  return spans.reduce((sum, s) => sum + Math.max(0, s.end - s.start), 0);
}

async function detectAdaptiveSilences(input: string, total: number): Promise<TimeSpan[]> {
  const safeTotal = Math.max(1, total);
  let silences = await detectSilences(input, '-32dB', 0.45, safeTotal).catch(() => [] as TimeSpan[]);
  let ratio = totalDurationOf(silences) / safeTotal;

  // Quiet or distant lecture-hall recordings can be falsely flagged as silence at -32dB.
  if (ratio > 0.45) {
    const gentler = await detectSilences(input, '-38dB', 0.5, safeTotal).catch(() => [] as TimeSpan[]);
    const gentlerRatio = totalDurationOf(gentler) / safeTotal;
    if (gentler.length > 0 || gentlerRatio < ratio) {
      silences = gentler;
      ratio = gentlerRatio;
    }
  }
  // On very long files (> 45 min), cap at 2 full-file silence passes to avoid slow triple scans.
  if (ratio > 0.55 && safeTotal <= 2700) {
    silences = await detectSilences(input, '-42dB', 0.55, safeTotal).catch(() => [] as TimeSpan[]);
    ratio = totalDurationOf(silences) / safeTotal;
  }

  // Noisy lecture halls with constant AC hum may yield almost zero silences at -32dB.
  // Gently relax to -26dB only when safe so smart cuts still land between phrases.
  if (ratio < 0.03 && safeTotal >= 120 && safeTotal <= 2700) {
    const noisier = await detectSilences(input, '-26dB', 0.55, safeTotal).catch(() => [] as TimeSpan[]);
    const noisierRatio = totalDurationOf(noisier) / safeTotal;
    if (noisier.length > silences.length && noisierRatio <= 0.42) {
      silences = noisier;
    }
  }
  return silences;
}

export async function splitChunks(
  input: string,
  dir: string,
  total: number,
  target?: number
): Promise<AudioChunk[]> {
  const effectiveTarget = target ?? chooseTargetChunkSeconds(total);
  // Always detect silences adaptively: used for smart pause-scored cuts, overlap, and pause-aware timestamps.
  const allSilences = await detectAdaptiveSilences(input, total);
  const significantSilences = allSilences.filter((s) => s.end - s.start >= 0.9);
  const allSpeech = computeSpeechIntervals(total, significantSilences);

  // Fast path: short recordings skip slicing completely while preserving pause metadata.
  if (total <= effectiveTarget * 1.15) {
    const singleFile = path.join(dir, 'chunk_000.mp3');
    await fsp.copyFile(input, singleFile);
    const len = Math.max(0.1, total);
    return [
      {
        file: singleFile,
        offset: 0,
        length: len,
        coreStart: 0,
        coreEnd: len,
        overlapStart: 0,
        overlapEnd: 0,
        cutType: 'end',
        speechIntervals: sliceSpansForChunk(allSpeech, 0, len),
        silences: sliceSpansForChunk(
          significantSilences.filter((s) => s.end - s.start >= 2.0),
          0,
          len
        ),
      },
    ];
  }

  const planned = planSmartCuts(total, allSilences, effectiveTarget);
  const count = planned.length;
  const pieces = new Array<AudioChunk>(count);
  const longSilences = significantSilences.filter((s) => s.end - s.start >= 2.0);

  const SPLIT_CONCURRENCY = 4;
  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < count) {
      const i = nextIdx++;
      const plan = planned[i];
      const file = path.join(dir, `chunk_${String(i).padStart(3, '0')}.mp3`);
      await sliceVerifiedChunk(input, file, plan.offset, plan.length);
      pieces[i] = {
        file,
        offset: plan.offset,
        length: plan.length,
        coreStart: plan.coreStart,
        coreEnd: plan.coreEnd,
        overlapStart: plan.overlapStart,
        overlapEnd: plan.overlapEnd,
        cutType: plan.cutType,
        speechIntervals: sliceSpansForChunk(allSpeech, plan.offset, plan.length),
        silences: sliceSpansForChunk(longSilences, plan.offset, plan.length),
      };
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(SPLIT_CONCURRENCY, count) }, () => worker())
  );
  return pieces;
}

/**
 * Splits a single problematic chunk into two overlapping smaller halves (~2 min each)
 * so truncated or stuck transcription chunks can be automatically recovered.
 */
export async function sliceSubChunks(
  chunk: AudioChunk,
  subDir: string
): Promise<[AudioChunk, AudioChunk]> {
  await fsp.mkdir(subDir, { recursive: true });
  const len = Math.max(1, chunk.length);
  const winStart = len * 0.35;
  const winEnd = len * 0.65;

  let splitLocal = len / 2;
  let bestScore = -Infinity;
  for (const s of chunk.silences || []) {
    const mid = (s.start + s.end) / 2;
    if (mid < winStart || mid > winEnd) continue;
    const dur = s.end - s.start;
    const score = dur - Math.abs(mid - len / 2) / len;
    if (score > bestScore) {
      bestScore = score;
      splitLocal = mid;
    }
  }

  const overlap = bestScore > -Infinity ? 1.5 : 2.5;
  const aEnd = Number(Math.min(len, splitLocal + overlap).toFixed(2));
  const bStart = Number(Math.max(0, splitLocal - overlap).toFixed(2));
  const bLen = Number(Math.max(0.5, len - bStart).toFixed(2));

  const fileA = path.join(subDir, 'sub_a.mp3');
  const fileB = path.join(subDir, 'sub_b.mp3');
  await Promise.all([
    sliceVerifiedChunk(chunk.file, fileA, 0, aEnd),
    sliceVerifiedChunk(chunk.file, fileB, bStart, bLen),
  ]);

  const absSpeech = (chunk.speechIntervals || []).map((s) => ({
    start: chunk.offset + s.start,
    end: chunk.offset + s.end,
  }));
  const absSilences = (chunk.silences || []).map((s) => ({
    start: chunk.offset + s.start,
    end: chunk.offset + s.end,
  }));

  const offA = chunk.offset;
  const offB = Number((chunk.offset + bStart).toFixed(2));
  return [
    {
      file: fileA,
      offset: offA,
      length: aEnd,
      coreStart: offA,
      coreEnd: Number((chunk.offset + splitLocal).toFixed(2)),
      overlapStart: chunk.overlapStart ?? 0,
      overlapEnd: Number((aEnd - splitLocal).toFixed(2)),
      cutType: bestScore > -Infinity ? 'pause' : 'hard',
      speechIntervals: sliceSpansForChunk(absSpeech, offA, aEnd),
      silences: sliceSpansForChunk(absSilences, offA, aEnd),
    },
    {
      file: fileB,
      offset: offB,
      length: bLen,
      coreStart: Number((chunk.offset + splitLocal).toFixed(2)),
      coreEnd: Number((chunk.offset + len).toFixed(2)),
      overlapStart: Number((splitLocal - bStart).toFixed(2)),
      overlapEnd: chunk.overlapEnd ?? 0,
      cutType: chunk.cutType,
      speechIntervals: sliceSpansForChunk(absSpeech, offB, bLen),
      silences: sliceSpansForChunk(absSilences, offB, bLen),
    },
  ];
}

