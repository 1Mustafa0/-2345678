import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';

let cachedFfmpegPath: string | null = null;
let cachedFfprobePath: string | null = null;

function isRunnableCommand(cmd: string): boolean {
  try {
    const res = spawnSync(cmd, ['-version'], {
      stdio: 'ignore',
      timeout: 5000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

function ensureExecutable(filePath: string): string | null {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return filePath;
  } catch {
    try {
      fs.chmodSync(filePath, 0o755);
      fs.accessSync(filePath, fs.constants.X_OK);
      return filePath;
    } catch {
      return null;
    }
  }
}

export function getFfmpegPath(): string {
  if (cachedFfmpegPath) return cachedFfmpegPath;

  const envPath = process.env.FFMPEG_PATH?.trim();
  if (envPath) {
    const validEnv = ensureExecutable(envPath);
    if (validEnv) {
      cachedFfmpegPath = validEnv;
      return validEnv;
    }
  }

  if (isRunnableCommand('ffmpeg')) {
    cachedFfmpegPath = 'ffmpeg';
    return cachedFfmpegPath;
  }

  if (typeof ffmpegStatic === 'string') {
    const bundled = ensureExecutable(ffmpegStatic);
    if (bundled) {
      cachedFfmpegPath = bundled;
      return bundled;
    }
  }

  return 'ffmpeg';
}

export function getFfprobePath(): string {
  if (cachedFfprobePath) return cachedFfprobePath;

  const envPath = process.env.FFPROBE_PATH?.trim();
  if (envPath) {
    const validEnv = ensureExecutable(envPath);
    if (validEnv) {
      cachedFfprobePath = validEnv;
      return validEnv;
    }
  }

  if (isRunnableCommand('ffprobe')) {
    cachedFfprobePath = 'ffprobe';
    return cachedFfprobePath;
  }

  const staticPath =
    ffprobeStatic && typeof ffprobeStatic.path === 'string' ? ffprobeStatic.path : '';
  if (staticPath) {
    const bundled = ensureExecutable(staticPath);
    if (bundled) {
      cachedFfprobePath = bundled;
      return bundled;
    }
  }

  return 'ffprobe';
}
