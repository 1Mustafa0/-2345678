import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getFfmpegPath, getFfprobePath } from './mediaBin.ts';

export interface VideoSlideFrame {
  slide: number;
  filename: string;
  startSec: number;
  endSec: number;
  captureSec: number;
}

const THUMB_W = 64;
const THUMB_H = 36;
const FRAME_BYTES = THUMB_W * THUMB_H;
const MAX_VIDEO_SLIDES = 120;

function resolveBin(cmd: string): string {
  if (cmd === 'ffmpeg') return getFfmpegPath();
  if (cmd === 'ffprobe') return getFfprobePath();
  return cmd;
}

function runCapture(cmd: string, args: string[], timeoutMs = 45_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(resolveBin(cmd), args, { shell: false });
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    proc.stdout.on('data', (d: Buffer) => {
      if (out.length < 1_000_000) out += d.toString();
    });
    proc.stderr.on('data', (d: Buffer) => {
      if (err.length < 500_000) err += d.toString();
    });
    proc.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} failed (${code}): ${err.slice(-300)}`));
    });
  });
}

function runOk(cmd: string, args: string[], timeoutMs = 35_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(resolveBin(cmd), args, { shell: false });
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    proc.stderr.on('data', (d: Buffer) => {
      if (err.length < 300_000) err += d.toString();
    });
    proc.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${cmd} failed (${code}): ${err.slice(-300)}`));
    });
  });
}

const LIKELY_VIDEO_CODECS = new Set([
  'h264',
  'hevc',
  'h265',
  'vp8',
  'vp9',
  'av1',
  'mpeg4',
  'mpeg2video',
  'wmv1',
  'wmv2',
  'wmv3',
  'flv1',
  'theora',
  'prores',
  'msmpeg4v3',
]);

/**
 * Checks whether the uploaded media file has a real video track (ignoring MP3 album art).
 */
export async function hasVideoStream(filePath: string): Promise<boolean> {
  const checkStreams = (rawJson: string): boolean => {
    const parsed = JSON.parse(rawJson) as {
      streams?: {
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
        disposition?: { attached_pic?: number };
      }[];
    };
    return Boolean(
      parsed.streams?.some((s) => {
        if (s.codec_type !== 'video') return false;
        if (s.disposition?.attached_pic === 1) return false;
        const w = Number(s.width || 0);
        const h = Number(s.height || 0);
        if (w >= 160 && h >= 120) return true;
        const codec = String(s.codec_name || '').toLowerCase();
        return (w === 0 || h === 0) && LIKELY_VIDEO_CODECS.has(codec);
      })
    );
  };

  try {
    const out = await runCapture('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v',
      '-show_entries',
      'stream=codec_type,codec_name,width,height:stream_disposition=attached_pic',
      '-of',
      'json',
      filePath,
    ]);
    return checkStreams(out);
  } catch {
    try {
      const out = await runCapture('ffprobe', [
        '-v',
        'error',
        '-select_streams',
        'v',
        '-show_entries',
        'stream=codec_type,codec_name,width,height',
        '-of',
        'json',
        filePath,
      ]);
      return checkStreams(out);
    } catch {
      const stderr = await new Promise<string>((resolve) => {
        const proc = spawn(resolveBin('ffmpeg'), ['-hide_banner', '-i', filePath], {
          shell: false,
        });
        let err = '';
        proc.stderr.on('data', (d: Buffer) => {
          err += d.toString();
        });
        proc.on('error', () => resolve(''));
        proc.on('close', () => resolve(err));
      });
      const lines = stderr.split(/\r?\n/);
      return lines.some((line) => {
        if (!/Stream\s+#\d+:\d+.*:\s*Video:/i.test(line)) return false;
        if (/attached\s*pic/i.test(line)) return false;
        const dim = /\b(\d{2,5})x(\d{2,5})\b/.exec(line);
        if (dim) {
          return Number(dim[1]) >= 160 && Number(dim[2]) >= 120;
        }
        const codecMatch = /Video:\s*([a-z0-9_]+)/i.exec(line);
        return Boolean(codecMatch && LIKELY_VIDEO_CODECS.has(codecMatch[1].toLowerCase()));
      });
    }
  }
}

function computeFrameMetrics(frame: Buffer): { stdDev: number } {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i];
  const mean = sum / frame.length;
  let variance = 0;
  for (let i = 0; i < frame.length; i++) {
    const d = frame[i] - mean;
    variance += d * d;
  }
  return { stdDev: Math.sqrt(variance / frame.length) };
}

function compareFrames(a: Buffer, b: Buffer): {
  mad: number;
  changedRatio: number;
  innerMad: number;
  innerChangedRatio: number;
} {
  let absSum = 0;
  let changed = 0;
  let innerAbsSum = 0;
  let innerChanged = 0;
  let innerCount = 0;

  // Inner content box ignores outer borders/corner webcams/floating toolbars when judging slide stability.
  const minX = Math.floor(THUMB_W * 0.1);
  const maxX = Math.ceil(THUMB_W * 0.9);
  const minY = Math.floor(THUMB_H * 0.1);
  const maxY = Math.ceil(THUMB_H * 0.9);

  for (let y = 0; y < THUMB_H; y++) {
    const rowOff = y * THUMB_W;
    const inY = y >= minY && y < maxY;
    for (let x = 0; x < THUMB_W; x++) {
      const idx = rowOff + x;
      const diff = Math.abs(a[idx] - b[idx]);
      absSum += diff;
      if (diff >= 14) changed++;
      if (inY && x >= minX && x < maxX) {
        innerAbsSum += diff;
        if (diff >= 14) innerChanged++;
        innerCount++;
      }
    }
  }
  const safeInner = Math.max(1, innerCount);
  return {
    mad: absSum / FRAME_BYTES,
    changedRatio: changed / FRAME_BYTES,
    innerMad: innerAbsSum / safeInner,
    innerChangedRatio: innerChanged / safeInner,
  };
}

function sampleRawThumbnails(
  videoPath: string,
  sampleIntervalSec: number
): Promise<Buffer[]> {
  return new Promise((resolve, reject) => {
    const fpsFilter = `fps=1/${sampleIntervalSec},scale=${THUMB_W}:${THUMB_H},format=gray`;
    const proc = spawn(
      getFfmpegPath(),
      [
        '-nostdin',
        '-v',
        'error',
        '-threads',
        '0',
        '-i',
        videoPath,
        '-vf',
        fpsFilter,
        '-f',
        'rawvideo',
        '-pix_fmt',
        'gray',
        'pipe:1',
      ],
      { shell: false }
    );

    const frames: Buffer[] = [];
    let pending: Buffer = Buffer.alloc(0);
    let errText = '';
    let settled = false;
    const SCAN_TIMEOUT_MS = 240_000;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      if (frames.length > 0) {
        resolve(frames);
      } else {
        reject(new Error(`ffmpeg thumbnail scan timed out after ${Math.round(SCAN_TIMEOUT_MS / 1000)}s`));
      }
    }, SCAN_TIMEOUT_MS);

    proc.stdout.on('data', (chunk: Buffer) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= FRAME_BYTES) {
        frames.push(Buffer.from(pending.subarray(0, FRAME_BYTES)));
        pending = pending.subarray(FRAME_BYTES);
      }
    });
    proc.stderr.on('data', (d: Buffer) => {
      if (errText.length < 300_000) errText += d.toString();
    });
    proc.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0 || frames.length > 0) {
        resolve(frames);
      } else if (/does not contain any stream|matches no streams/i.test(errText)) {
        resolve([]);
      } else {
        reject(new Error(`ffmpeg thumbnail scan failed (${code}): ${errText.slice(-300)}`));
      }
    });
  });
}

export interface DetectedPlateau {
  startSec: number;
  endSec: number;
  captureSec: number;
  frame: Buffer;
}

/**
 * Pure frame-diff plateau detector:
 * - Waits for slides to settle (skips mid-fade/scroll transition frames).
 * - Filters blank/black screens and minor cursor/webcam jitter.
 * - Merges rapid flicker back onto the same slide and returns crisp start/end timestamps.
 */
export function detectSlidePlateaus(
  frames: Buffer[],
  sampleIntervalSec: number,
  totalDuration: number,
  options: {
    changedThreshold?: number;
    madThreshold?: number;
    minDwellSec?: number;
    stableChangedThreshold?: number;
    stableMadThreshold?: number;
  } = {}
): DetectedPlateau[] {
  if (!frames.length) return [];
  const safeTotal = Math.max(sampleIntervalSec, totalDuration);
  const changedThreshold = options.changedThreshold ?? 0.036;
  const madThreshold = options.madThreshold ?? 2.6;
  const minDwellSec = options.minDwellSec ?? 3.0;
  const stableChangedThreshold = options.stableChangedThreshold ?? 0.065;
  const stableMadThreshold = options.stableMadThreshold ?? 4.5;

  const isBlank = (f: Buffer) => computeFrameMetrics(f).stdDev < 5.0;
  const isSameSlide = (a: Buffer, b: Buffer) => {
    const m = compareFrames(a, b);
    return (
      (m.innerChangedRatio < changedThreshold && m.innerMad < madThreshold) ||
      (m.changedRatio < changedThreshold * 0.85 && m.mad < madThreshold * 0.85)
    );
  };
  const isStableTransition = (i: number) => {
    if (i + 1 >= frames.length) return true;
    const m = compareFrames(frames[i], frames[i + 1]);
    return m.innerChangedRatio < stableChangedThreshold && m.innerMad < stableMadThreshold;
  };

  const raw: DetectedPlateau[] = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (isBlank(f)) continue;
    const t = Math.min(safeTotal, i * sampleIntervalSec);

    if (!raw.length) {
      if (isStableTransition(i) || i === 0) {
        raw.push({ startSec: 0, endSec: t + sampleIntervalSec, captureSec: t, frame: f });
      }
      continue;
    }

    const cur = raw[raw.length - 1];
    if (isSameSlide(cur.frame, f)) {
      cur.endSec = Math.min(safeTotal, t + sampleIntervalSec);
      continue;
    }

    // Ignore fleeting mid-transition/fade frames; wait for the new slide to settle.
    if (!isStableTransition(i)) continue;

    // Close previous plateau and open a new one.
    cur.endSec = t;
    raw.push({
      startSec: t,
      endSec: Math.min(safeTotal, t + sampleIntervalSec),
      captureSec: t,
      frame: f,
    });
  }

  if (!raw.length) return [];
  raw[raw.length - 1].endSec = safeTotal;

  // Filter out ultra-short transient flashes (< minDwellSec) and extend neighbor ranges seamlessly.
  const kept: DetectedPlateau[] = [];
  for (const p of raw) {
    const dur = p.endSec - p.startSec;
    if (dur < minDwellSec && kept.length > 0) {
      kept[kept.length - 1].endSec = p.endSec;
      continue;
    }
    const prev = kept[kept.length - 1];
    if (prev && isSameSlide(prev.frame, p.frame)) {
      prev.endSec = p.endSec;
      continue;
    }
    kept.push(p);
  }

  if (!kept.length) return [];
  kept[0].startSec = 0;
  kept[kept.length - 1].endSec = safeTotal;

  // Pick a settled capture timestamp a few seconds into the plateau so animations finish drawing.
  for (const p of kept) {
    const dur = Math.max(0, p.endSec - p.startSec);
    p.captureSec = Number(
      Math.min(Math.max(0, safeTotal - 0.5), p.startSec + Math.min(4, dur * 0.45)).toFixed(2)
    );
    p.startSec = Number(p.startSec.toFixed(2));
    p.endSec = Number(p.endSec.toFixed(2));
  }

  return kept;
}

async function extractJpegFrame(
  videoPath: string,
  captureSec: number,
  outFile: string
): Promise<boolean> {
  const tryArgs = async (args: string[]): Promise<boolean> => {
    try {
      await runOk('ffmpeg', args);
      const st = await fsp.stat(outFile);
      return st.size >= 1536;
    } catch {
      return false;
    }
  };
  const fastOk = await tryArgs([
    '-nostdin',
    '-y',
    '-ss',
    String(captureSec),
    '-i',
    videoPath,
    '-frames:v',
    '1',
    '-vf',
    "scale='min(1280,iw)':-2",
    '-q:v',
    '4',
    outFile,
  ]);
  if (fastOk) return true;
  // Fallback: accurate output seek handles keyframe-sparse, VFR, or unusual containers cleanly.
  return tryArgs([
    '-nostdin',
    '-y',
    '-i',
    videoPath,
    '-ss',
    String(captureSec),
    '-frames:v',
    '1',
    '-vf',
    "scale='min(1280,iw)':-2",
    '-q:v',
    '4',
    outFile,
  ]);
}

export async function extractVideoSlideFrames(
  videoPath: string,
  mediaDir: string,
  totalDuration: number,
  options: {
    onProgress?: (pct: number, stage: string) => Promise<void> | void;
  } = {}
): Promise<VideoSlideFrame[]> {
  await fsp.mkdir(mediaDir, { recursive: true });
  const safeTotal = Math.max(1, totalDuration);

  // Adaptive sampling rate keeps scan memory under ~1.5 MB even on 2-hour 1080p videos.
  const sampleIntervalSec = safeTotal > 5400 ? 4 : safeTotal > 1800 ? 3 : 2;
  if (options.onProgress) {
    await options.onProgress(6, 'بفحص الفيديو عشان أكتشف تغيّر السلايدات');
  }

  const frames = await sampleRawThumbnails(videoPath, sampleIntervalSec);
  if (!frames.length) return [];

  // Progressively tune thresholds: retry looser for subtle template/webcam videos, tighten for noisy/animated ones.
  let plateaus = detectSlidePlateaus(frames, sampleIntervalSec, safeTotal);
  if (plateaus.length < 2) {
    plateaus = detectSlidePlateaus(frames, sampleIntervalSec, safeTotal, {
      changedThreshold: 0.022,
      madThreshold: 1.8,
      minDwellSec: 2.5,
      stableChangedThreshold: 0.14,
      stableMadThreshold: 9.0,
    });
  }
  if (plateaus.length < 2) {
    plateaus = detectSlidePlateaus(frames, sampleIntervalSec, safeTotal, {
      changedThreshold: 0.014,
      madThreshold: 1.1,
      minDwellSec: 1.5,
      stableChangedThreshold: 0.22,
      stableMadThreshold: 14.0,
    });
  }
  if (plateaus.length > MAX_VIDEO_SLIDES) {
    plateaus = detectSlidePlateaus(frames, sampleIntervalSec, safeTotal, {
      changedThreshold: 0.08,
      madThreshold: 5.5,
      minDwellSec: 6,
    });
  }
  if (plateaus.length > MAX_VIDEO_SLIDES) {
    plateaus = detectSlidePlateaus(frames, sampleIntervalSec, safeTotal, {
      changedThreshold: 0.13,
      madThreshold: 8.5,
      minDwellSec: 10,
    });
  }
  if (plateaus.length > MAX_VIDEO_SLIDES) {
    plateaus = detectSlidePlateaus(frames, sampleIntervalSec, safeTotal, {
      changedThreshold: 0.2,
      madThreshold: 14,
      minDwellSec: 12,
    });
  }
  if (plateaus.length > MAX_VIDEO_SLIDES) {
    plateaus = plateaus.slice(0, MAX_VIDEO_SLIDES);
    plateaus[plateaus.length - 1].endSec = safeTotal;
  }

  if (plateaus.length < 2) {
    return [];
  }

  if (options.onProgress) {
    await options.onProgress(8, `بستخرج صور السلايدات من الفيديو (${plateaus.length} سلايد)`);
  }

  const extracted: (VideoSlideFrame | null)[] = new Array(plateaus.length).fill(null);
  const CONCURRENCY = 4;
  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < plateaus.length) {
      const i = nextIdx++;
      const p = plateaus[i];
      const slideNum = i + 1;
      const filename = `video_slide_${String(slideNum).padStart(3, '0')}.jpg`;
      const outPath = path.join(mediaDir, filename);
      const ok = await extractJpegFrame(videoPath, p.captureSec, outPath);
      if (ok) {
        extracted[i] = {
          slide: slideNum,
          filename,
          startSec: p.startSec,
          endSec: p.endSec,
          captureSec: p.captureSec,
        };
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, plateaus.length) }, () => worker())
  );

  const valid = extracted.filter((x): x is VideoSlideFrame => x !== null);
  // Re-number sequentially and ensure contiguous timestamp coverage.
  return valid.map((item, idx) => ({
    ...item,
    slide: idx + 1,
    startSec: idx === 0 ? 0 : item.startSec,
    endSec: idx === valid.length - 1 ? Number(safeTotal.toFixed(2)) : valid[idx + 1].startSec,
  }));
}
