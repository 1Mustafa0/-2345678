import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { LectureLanguage } from '../../src/types/lecture.ts';

export const DEFAULT_UPLOAD_CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB (safe under 32 MB proxy/Cloud Run limit)
export const MAX_MEDIA_UPLOAD_BYTES = 1500 * 1024 * 1024; // 1.5 GB
export const MAX_SLIDES_UPLOAD_BYTES = 1000 * 1024 * 1024; // 1 GB
export const MAX_SESSION_AGE_MS = 30 * 60 * 1000; // 30 minutes
export const MAX_SESSIONS_PER_USER = 5;

const UPLOAD_ID_RE = /^[a-f0-9]{16}$/;
const LECTURE_ID_RE = /^[a-f0-9]{12}$/;

export function isValidLectureId(id: string): boolean {
  return LECTURE_ID_RE.test(id);
}

export interface UploadFileSpec {
  name: string;
  size: number;
  type: string;
  expectedChunks: number;
  receivedChunks: Set<number>;
  filePath: string;
}

export interface UploadSession {
  id: string;
  ownerUid: string;
  dir: string;
  chunkSize: number;
  title: string;
  course: string;
  language: LectureLanguage;
  slideTexts: string[];
  extractVideoSlides?: boolean;
  lectureId?: string;
  driveUploadMs?: number;
  media?: UploadFileSpec;
  slides?: UploadFileSpec;
  createdAt: number;
  updatedAt: number;
  completing: boolean;
}

interface PersistedFileSpec {
  name: string;
  size: number;
  type: string;
  expectedChunks: number;
  receivedChunks: number[];
  fileName: string;
}

interface PersistedSession {
  id: string;
  ownerUid: string;
  chunkSize: number;
  title: string;
  course: string;
  language: LectureLanguage;
  slideTexts: string[];
  extractVideoSlides?: boolean;
  lectureId?: string;
  driveUploadMs?: number;
  media?: PersistedFileSpec;
  slides?: PersistedFileSpec;
  createdAt: number;
  updatedAt: number;
}

export function isValidUploadId(id: string): boolean {
  return UPLOAD_ID_RE.test(id);
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data), 'utf8');
  await fsp.rename(tmp, filePath);
}

export class ChunkUploadManager {
  private readonly baseDir: string;
  private readonly sessions = new Map<string, UploadSession>();

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
    fs.mkdirSync(this.baseDir, { recursive: true });
  }

  private safeSessionDir(id: string): string | null {
    if (!isValidUploadId(id)) return null;
    const resolved = path.resolve(this.baseDir, id);
    if (!resolved.startsWith(this.baseDir + path.sep)) return null;
    return resolved;
  }

  private sessionMetaPath(dir: string): string {
    return path.join(dir, 'session.json');
  }

  private async persistSession(session: UploadSession): Promise<void> {
    const payload: PersistedSession = {
      id: session.id,
      ownerUid: session.ownerUid,
      chunkSize: session.chunkSize,
      title: session.title,
      course: session.course,
      language: session.language,
      slideTexts: session.slideTexts,
      ...(session.extractVideoSlides === false ? { extractVideoSlides: false } : {}),
      ...(session.lectureId ? { lectureId: session.lectureId } : {}),
      ...(typeof session.driveUploadMs === 'number' && Number.isFinite(session.driveUploadMs) && session.driveUploadMs >= 0
        ? { driveUploadMs: Math.round(session.driveUploadMs) }
        : {}),
      media: session.media
        ? {
            name: session.media.name,
            size: session.media.size,
            type: session.media.type,
            expectedChunks: session.media.expectedChunks,
            receivedChunks: [...session.media.receivedChunks].sort((a, b) => a - b),
            fileName: 'media.bin',
          }
        : undefined,
      slides: session.slides
        ? {
            name: session.slides.name,
            size: session.slides.size,
            type: session.slides.type,
            expectedChunks: session.slides.expectedChunks,
            receivedChunks: [...session.slides.receivedChunks].sort((a, b) => a - b),
            fileName: 'slides.bin',
          }
        : undefined,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
    await writeJsonAtomic(this.sessionMetaPath(session.dir), payload);
  }

  private hydrateFromDisk(id: string): UploadSession | null {
    const dir = this.safeSessionDir(id);
    if (!dir) return null;
    const metaPath = this.sessionMetaPath(dir);
    if (!fs.existsSync(metaPath)) return null;
    try {
      const raw = fs.readFileSync(metaPath, 'utf8');
      const data = JSON.parse(raw) as PersistedSession;
      if (!data || data.id !== id || typeof data.ownerUid !== 'string' || !data.ownerUid) {
        return null;
      }
      if (Date.now() - Number(data.updatedAt || 0) > MAX_SESSION_AGE_MS) {
        return null;
      }
      const chunkSize = Number(data.chunkSize) || DEFAULT_UPLOAD_CHUNK_SIZE;
      const toSpec = (p: PersistedFileSpec | undefined, safeName: 'media.bin' | 'slides.bin'): UploadFileSpec | undefined => {
        if (!p) return undefined;
        const size = Number(p.size);
        const expectedChunks = Number(p.expectedChunks);
        if (!Number.isFinite(size) || size <= 0 || !Number.isInteger(expectedChunks) || expectedChunks <= 0) {
          return undefined;
        }
        const filePath = path.join(dir, safeName);
        if (!fs.existsSync(filePath)) return undefined;
        const received = new Set<number>();
        if (Array.isArray(p.receivedChunks)) {
          for (const idx of p.receivedChunks) {
            if (Number.isInteger(idx) && idx >= 0 && idx < expectedChunks) {
              received.add(idx);
            }
          }
        }
        return {
          name: String(p.name || safeName).slice(0, 240),
          size,
          type: String(p.type || '').slice(0, 180),
          expectedChunks,
          receivedChunks: received,
          filePath,
        };
      };

      const media = toSpec(data.media, 'media.bin');
      const slides = toSpec(data.slides, 'slides.bin');
      if (!media && !slides) return null;

      const session: UploadSession = {
        id,
        ownerUid: data.ownerUid,
        dir,
        chunkSize,
        title: String(data.title || '').slice(0, 120),
        course: String(data.course || 'عام').slice(0, 80),
        language: data.language === 'ar' || data.language === 'en' ? data.language : 'auto',
        slideTexts: Array.isArray(data.slideTexts) ? data.slideTexts.map((t) => String(t || '')) : [],
        extractVideoSlides: data.extractVideoSlides !== false,
        lectureId:
          typeof data.lectureId === 'string' && isValidLectureId(data.lectureId)
            ? data.lectureId
            : undefined,
        driveUploadMs:
          typeof data.driveUploadMs === 'number' &&
          Number.isFinite(data.driveUploadMs) &&
          data.driveUploadMs >= 0 &&
          data.driveUploadMs <= 3600000
            ? Math.round(data.driveUploadMs)
            : undefined,
        media,
        slides,
        createdAt: Number(data.createdAt) || Date.now(),
        updatedAt: Number(data.updatedAt) || Date.now(),
        completing: false,
      };
      this.sessions.set(id, session);
      return session;
    } catch {
      return null;
    }
  }

  async cleanupStale(): Promise<void> {
    const now = Date.now();
    for (const [id, session] of this.sessions.entries()) {
      if (!session.completing && now - session.updatedAt > MAX_SESSION_AGE_MS) {
        this.sessions.delete(id);
        await fsp.rm(session.dir, { recursive: true, force: true }).catch(() => {});
      }
    }
    try {
      const entries = await fsp.readdir(this.baseDir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory() || !isValidUploadId(ent.name)) continue;
        if (this.sessions.has(ent.name)) continue;
        const dir = this.safeSessionDir(ent.name);
        if (!dir) continue;
        const st = await fsp.stat(dir).catch(() => null);
        if (st && now - st.mtimeMs > MAX_SESSION_AGE_MS) {
          await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
        }
      }
    } catch {
      // ignore cleanup read errors
    }
  }

  countUserSessions(ownerUid: string): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (s.ownerUid === ownerUid) count++;
    }
    return count;
  }

  async createSession(params: {
    ownerUid: string;
    title: string;
    course: string;
    language: LectureLanguage;
    slideTexts: string[];
    extractVideoSlides?: boolean;
    lectureId?: string;
    driveUploadMs?: number;
    media?: { name: string; size: number; type: string };
    slides?: { name: string; size: number; type: string };
  }): Promise<UploadSession> {
    await this.cleanupStale();
    if (this.countUserSessions(params.ownerUid) >= MAX_SESSIONS_PER_USER) {
      throw Object.assign(
        new Error('عندك كذا عملية رفع شغالة في نفس الوقت. استنى لما تخلص وجرب تاني.'),
        { status: 429 }
      );
    }

    const id = crypto.randomBytes(8).toString('hex');
    const dir = this.safeSessionDir(id);
    if (!dir) throw new Error('تعذر إنشاء مجلد الرفع.');
    await fsp.mkdir(dir, { recursive: true });

    const chunkSize = DEFAULT_UPLOAD_CHUNK_SIZE;
    let media: UploadFileSpec | undefined;
    let slides: UploadFileSpec | undefined;

    if (params.media) {
      const filePath = path.join(dir, 'media.bin');
      const fh = await fsp.open(filePath, 'w');
      await fh.close();
      media = {
        name: params.media.name,
        size: params.media.size,
        type: params.media.type,
        expectedChunks: Math.max(1, Math.ceil(params.media.size / chunkSize)),
        receivedChunks: new Set<number>(),
        filePath,
      };
    }

    if (params.slides) {
      const filePath = path.join(dir, 'slides.bin');
      const fh = await fsp.open(filePath, 'w');
      await fh.close();
      slides = {
        name: params.slides.name,
        size: params.slides.size,
        type: params.slides.type,
        expectedChunks: Math.max(1, Math.ceil(params.slides.size / chunkSize)),
        receivedChunks: new Set<number>(),
        filePath,
      };
    }

    const now = Date.now();
    const session: UploadSession = {
      id,
      ownerUid: params.ownerUid,
      dir,
      chunkSize,
      title: params.title,
      course: params.course,
      language: params.language,
      slideTexts: params.slideTexts,
      extractVideoSlides: params.extractVideoSlides !== false,
      lectureId:
        typeof params.lectureId === 'string' && isValidLectureId(params.lectureId)
          ? params.lectureId
          : undefined,
      driveUploadMs:
        typeof params.driveUploadMs === 'number' &&
        Number.isFinite(params.driveUploadMs) &&
        params.driveUploadMs >= 0 &&
        params.driveUploadMs <= 3600000
          ? Math.round(params.driveUploadMs)
          : undefined,
      media,
      slides,
      createdAt: now,
      updatedAt: now,
      completing: false,
    };
    this.sessions.set(id, session);
    await this.persistSession(session);
    return session;
  }

  getOwnedSession(id: string, ownerUid: string): UploadSession | null {
    if (!isValidUploadId(id)) return null;
    let session = this.sessions.get(id) || null;
    if (!session) {
      // Recover seamlessly from disk after a server restart
      session = this.hydrateFromDisk(id);
    }
    if (!session || session.ownerUid !== ownerUid) return null;
    return session;
  }

  async writeChunk(
    session: UploadSession,
    kind: 'media' | 'slides',
    index: number,
    buf: Buffer
  ): Promise<{ receivedCount: number; expectedChunks: number }> {
    if (session.completing) {
      throw Object.assign(new Error('عملية الرفع بتتقفل بالفعل.'), { status: 409 });
    }
    const spec = kind === 'media' ? session.media : session.slides;
    if (!spec) {
      throw Object.assign(new Error('نوع الملف غير مطابق لعملية الرفع.'), { status: 400 });
    }
    if (!Number.isInteger(index) || index < 0 || index >= spec.expectedChunks) {
      throw Object.assign(new Error('رقم الجزء غير صالح.'), { status: 400 });
    }
    const offset = index * session.chunkSize;
    const expectedLen = Math.min(session.chunkSize, spec.size - offset);
    if (!buf.length || buf.length !== expectedLen) {
      throw Object.assign(
        new Error('حجم جزء الملف غير مطابق — أعد المحاولة.'),
        { status: 400 }
      );
    }

    const fh = await fsp.open(spec.filePath, 'r+');
    try {
      let written = 0;
      while (written < buf.length) {
        const res = await fh.write(buf, written, buf.length - written, offset + written);
        if (res.bytesWritten <= 0) {
          throw new Error('تعذر كتابة جزء الملف على السيرفر.');
        }
        written += res.bytesWritten;
      }
    } finally {
      await fh.close();
    }

    spec.receivedChunks.add(index);
    session.updatedAt = Date.now();
    await this.persistSession(session);
    return {
      receivedCount: spec.receivedChunks.size,
      expectedChunks: spec.expectedChunks,
    };
  }

  async validateComplete(session: UploadSession): Promise<void> {
    for (const [label, spec] of [
      ['ملف التسجيل', session.media],
      ['ملف الشرح', session.slides],
    ] as const) {
      if (!spec) continue;
      if (spec.receivedChunks.size !== spec.expectedChunks) {
        throw Object.assign(
          new Error(`${label} لم يكتمل رفعه (${spec.receivedChunks.size}/${spec.expectedChunks}).`),
          { status: 400 }
        );
      }
      const st = await fsp.stat(spec.filePath).catch(() => null);
      if (!st || st.size !== spec.size) {
        throw Object.assign(
          new Error(`حجم ${label} المستلم غير مطابق للأصل، جرّب الرفع تاني.`),
          { status: 400 }
        );
      }
    }
  }

  async removeSession(id: string): Promise<void> {
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    const dir = session?.dir || this.safeSessionDir(id);
    if (dir) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
