import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import multer from 'multer';
import { fileURLToPath } from 'node:url';

import {
  chooseTargetChunkSeconds,
  duration,
  splitChunks,
  toCleanMp3,
  toSpeechMp3,
  type AudioChunk,
} from './server/lib/audio.ts';
import {
  createMediaToken,
  isFirebaseAuthConfigured,
  verifyBearerUser,
  verifyMediaToken,
  type VerifiedUser,
} from './server/lib/auth.ts';
import {
  alignSegmentsByVideoTimestamps,
  analyzeAudioOnly,
  analyzeSegments,
  annotateVideoSegments,
  answerCourseQuestion,
  answerLectureQuestion,
  createCallMetrics,
  extractTextsFromVideoSlides,
  generateLectureOverview,
  generateSlideSummaries,
  generateStudyKit,
  isFilenameOrPlaceholderTitle,
  mergeCallMetrics,
  normalizeEnglishTermsInSegments,
  runWithMetrics,
  extractFirstSlideTitle,
  suggestLectureTitle,
  transcribeChunks,
  type CallMetricsCollector,
  type CourseQaLectureInput,
} from './server/lib/gemini.ts';
import {
  extractVideoSlideFrames,
  hasVideoStream,
  type VideoSlideFrame,
} from './server/lib/videoSlides.ts';
import { extractTerms } from './server/lib/glossary.ts';
import { computeExtractionQuality } from './server/lib/quality.ts';
import {
  mockAnalyze,
  mockAnalyzeAudioOnly,
  mockOverview,
  mockSegments,
  mockSlideSummaries,
  mockStudyKit,
} from './server/lib/mock.ts';
import {
  detectPresentationMagic,
  extractAudioTrackFromFile,
  extractPresentationFile,
  isMediaFilenameSafe,
  isPresentationFilename,
  isPresentationMime,
  LEGACY_PPT_EXTS,
  mediaExists,
  OPENXML_PPT_EXTS,
} from './server/lib/pptx.ts';
import {
  ChunkUploadManager,
  MAX_MEDIA_UPLOAD_BYTES,
  MAX_SLIDES_UPLOAD_BYTES,
} from './server/lib/uploads.ts';
import type {
  AnalyzedSegment,
  ChunkTiming,
  CourseFolder,
  LectureDetail,
  LectureLanguage,
  LectureMeta,
  LectureResult,
  PipelineTimingMetrics,
  PptSlideAsset,
  SearchHit,
  SectionMode,
  SharedLecturePayload,
  SlidesSourceType,
  SlideSummary,
  StageTiming,
  StudyKit,
  TranscriptSegment,
} from './src/types/lecture.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const MOCK = process.env.MOCK_AI === '1';
const CLOUD_AUTH_ENABLED = isFirebaseAuthConfigured();
const SUSPICIOUS_DATA_DIR_RE = /^(?:AQ\.|AIza|sk-|ghp_|gho_|ya29\.)/i;
function resolveSafeDataDir(defaultDir: string): string {
  const raw = (process.env.DATA_DIR || '').trim();
  if (!raw) return defaultDir;
  const base = path.basename(raw);
  if (SUSPICIOUS_DATA_DIR_RE.test(raw) || SUSPICIOUS_DATA_DIR_RE.test(base)) {
    console.warn('[config] Ignoring DATA_DIR because it looks like a secret/token rather than a folder path; using default ./data.');
    return defaultDir;
  }
  return path.resolve(raw);
}
const DATA_DIR = resolveSafeDataDir(path.join(__dirname, 'data'));
const LECTURES_DIR = path.join(DATA_DIR, 'lectures');
const SHARES_DIR = path.join(DATA_DIR, 'shares');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const COURSES_FILE = path.join(DATA_DIR, 'courses.json');
const COURSE_FOLDERS_FILE = path.join(DATA_DIR, 'courseFolders.json');
const COURSE_FOLDER_MAP_FILE = path.join(DATA_DIR, 'courseFolderMap.json');
const DEFAULT_COURSE = 'عام';

fs.mkdirSync(LECTURES_DIR, { recursive: true });
fs.mkdirSync(SHARES_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });

const uploadManager = new ChunkUploadManager(path.join(TMP_DIR, 'uploads'));
uploadManager.cleanupStale().catch(() => {});
setInterval(() => {
  uploadManager.cleanupStale().catch(() => {});
}, 15 * 60 * 1000).unref();

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '12mb' }));
app.use(
  (
    err: { type?: string; status?: number; message?: string } | null,
    req: Request,
    res: Response,
    next: (e?: unknown) => void
  ) => {
    if (!err) return next();
    if (err.type === 'entity.too.large' || err.status === 413) {
      console.error(`[body-parser] 413 PayloadTooLarge path=${req.path}`);
      res.status(413).json({
        error: 'حجم بيانات المحاضرة أكبر من المسموح به للطلب (413).',
        step: 'قراءة الطلب',
      });
      return;
    }
    if (err.type === 'entity.parse.failed') {
      console.error(`[body-parser] 400 InvalidJSON path=${req.path}`);
      res.status(400).json({
        error: 'الطلب وصل بصيغة JSON غير صالحة.',
        step: 'قراءة الطلب',
      });
      return;
    }
    next(err);
  }
);

const ALLOWED_MEDIA_EXTS = new Set([
  '.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.flac', '.webm', '.mp4', '.m4v', '.mov', '.mkv', '.avi', '.wma', '.wmv', '.flv', '.ts', '.mpg', '.mpeg', '.ogv', '.3gp',
]);

const VIDEO_MEDIA_EXTS = new Set([
  '.mp4', '.m4v', '.mov', '.mkv', '.avi', '.webm', '.wmv', '.flv', '.ts', '.mpg', '.mpeg', '.ogv', '.3gp',
]);

function resolveMediaExtension(originalName?: string, mime?: string): string {
  const rawExt = path.extname(String(originalName || '').trim()).toLowerCase();
  if (ALLOWED_MEDIA_EXTS.has(rawExt)) return rawExt;
  const cleanMime = String(mime || '').trim().toLowerCase();
  if (cleanMime.includes('mp4')) return '.mp4';
  if (cleanMime.includes('quicktime')) return '.mov';
  if (cleanMime.includes('matroska')) return '.mkv';
  if (cleanMime.includes('webm')) return '.webm';
  if (cleanMime.includes('x-msvideo') || cleanMime.includes('avi')) return '.avi';
  if (cleanMime.includes('mpeg') || cleanMime.includes('mp3')) return '.mp3';
  if (cleanMime.includes('m4a') || cleanMime.includes('aac')) return '.m4a';
  if (cleanMime.includes('wav')) return '.wav';
  if (cleanMime.includes('ogg') || cleanMime.includes('opus')) return '.ogg';
  if (cleanMime.includes('flac')) return '.flac';
  if (cleanMime.startsWith('video/')) return '.mp4';
  return '.bin';
}

function isLikelyVideoMedia(originalName?: string, mime?: string): boolean {
  const cleanMime = String(mime || '').trim().toLowerCase();
  if (cleanMime.startsWith('audio/')) return false;
  if (cleanMime.startsWith('video/')) return true;
  const rawExt = path.extname(String(originalName || '').trim()).toLowerCase();
  return VIDEO_MEDIA_EXTS.has(rawExt);
}

const ALLOWED_SLIDES_EXTS = new Set([
  '.pdf',
  ...OPENXML_PPT_EXTS,
  ...LEGACY_PPT_EXTS,
]);

const upload = multer({
  dest: TMP_DIR,
  limits: { fileSize: 1500 * 1024 * 1024, fieldSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.fieldname === 'slides') {
      const ext = path.extname(String(file.originalname || '').trim()).toLowerCase();
      if (
        file.mimetype === 'application/pdf' ||
        isPresentationMime(file.mimetype) ||
        ALLOWED_SLIDES_EXTS.has(ext)
      ) {
        cb(null, true);
      } else {
        cb(
          new Error(
            'ملف الشرح لازم يكون PDF أو PowerPoint (PPTX, PPSX, POTX, PPTM, PPSM, POTM, PPT, PPS, POT)'
          )
        );
      }
      return;
    }
    if (file.fieldname === 'media') {
      const ext = path.extname(file.originalname || '').toLowerCase();
      if (
        file.mimetype.startsWith('audio/') ||
        file.mimetype.startsWith('video/') ||
        ALLOWED_MEDIA_EXTS.has(ext)
      ) {
        cb(null, true);
      } else {
        cb(new Error('صيغة ملف التسجيل غير مدعومة (ارفع صوت أو فيديو)'));
      }
      return;
    }
    cb(new Error('حقل ملف غير متوقع'));
  },
}).fields([
  { name: 'media', maxCount: 1 },
  { name: 'slides', maxCount: 1 },
]);

const validId = (id: string): boolean => /^[a-f0-9]{12}$/.test(id);

function normalizeCourse(raw: unknown): string {
  const s = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 80);
  return s || DEFAULT_COURSE;
}

function safeLectureDir(id: string): string | null {
  if (!validId(id)) return null;
  const resolved = path.resolve(LECTURES_DIR, id);
  if (!resolved.startsWith(LECTURES_DIR + path.sep)) return null;
  return resolved;
}

function statusPath(id: string): string {
  return path.join(LECTURES_DIR, id, 'status.json');
}

async function readJson<T>(p: string): Promise<T> {
  return JSON.parse(await fsp.readFile(p, 'utf8')) as T;
}

async function writeJsonAtomic(p: string, data: unknown): Promise<void> {
  const tmp = `${p}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data), 'utf8');
  await fsp.rename(tmp, p);
}

const statusWriteLocks = new Map<string, Promise<void>>();

const SHARE_ID_RE = /^[a-zA-Z0-9_\-]{20,64}$/;

function safeSharePath(shareId: string): string | null {
  if (!SHARE_ID_RE.test(shareId)) return null;
  const resolved = path.resolve(SHARES_DIR, `${shareId}.json`);
  if (!resolved.startsWith(SHARES_DIR + path.sep)) return null;
  return resolved;
}

function formatEtaLabel(etaSec: number | null | undefined, progress?: number): string {
  if (typeof progress === 'number' && progress >= 95) return 'لحظات وتخلص…';
  if (etaSec === null || etaSec === undefined || !Number.isFinite(etaSec)) {
    return 'بحسب الوقت الفعلي…';
  }
  const s = Math.max(5, Math.round(etaSec));
  if (s < 45) return 'أقل من دقيقة';
  if (s < 90) return 'حوالي دقيقة';
  const loMin = Math.max(1, Math.floor((s * 0.85) / 60));
  const hiMin = Math.max(loMin, Math.ceil((s * 1.25) / 60));
  if (loMin === hiMin) return `حوالي ${loMin} د`;
  return `تقريباً ${loMin}–${hiMin} د`;
}

function deriveFallbackTitle(fileName?: string): string {
  const base = String(fileName || '')
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[_\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
  if (!base || isFilenameOrPlaceholderTitle(fileName) || isFilenameOrPlaceholderTitle(base)) {
    return 'محاضرة قيد التسمية…';
  }
  return base;
}

interface StoredShareSnapshot extends SharedLecturePayload {
  serverLectureId: string;
  includeNotes?: boolean;
}

function buildSanitizedShareSnapshot(
  shareId: string,
  meta: LectureMeta,
  result: LectureResult,
  opts?: { includeNotes?: boolean }
): StoredShareSnapshot {
  const includeNotes = Boolean(opts?.includeNotes);
  const rawNotes = includeNotes && result.slideNotes && typeof result.slideNotes === 'object'
    ? result.slideNotes
    : undefined;
  const cleanNotes: Record<string, string> = {};
  if (rawNotes) {
    for (const [k, v] of Object.entries(rawNotes).slice(0, 250)) {
      if (/^\d+$/.test(k) && typeof v === 'string' && v.trim()) {
        cleanNotes[k] = v.slice(0, 4000);
      }
    }
  }
  return {
    shareId,
    serverLectureId: meta.id,
    includeNotes,
    title: String(meta.title || 'محاضرة').slice(0, 120),
    course: String(meta.course || DEFAULT_COURSE).slice(0, 80),
    sectionMode: result.sectionMode || meta.sectionMode || 'slides',
    ...(result.slidesSourceType || meta.slidesSourceType
      ? { slidesSourceType: result.slidesSourceType || meta.slidesSourceType }
      : {}),
    slideCount: Math.max(0, Number(result.slideCount ?? meta.slideCount ?? 0)),
    duration: Math.max(0, Number(result.duration ?? 0)),
    hasAudio: Boolean(result.hasAudio ?? meta.hasAudio ?? false),
    hasSlides: Boolean(result.hasSlides ?? meta.hasSlides ?? false),
    ...(result.embeddedVideoCount !== undefined
      ? { embeddedVideoCount: Number(result.embeddedVideoCount || 0) }
      : {}),
    ...(result.embeddedAudioCount !== undefined
      ? { embeddedAudioCount: Number(result.embeddedAudioCount || 0) }
      : {}),
    importantCount: (result.segments || []).filter((s) => s.important).length,
    ...(result.overview ? { overview: String(result.overview).slice(0, 2000) } : {}),
    slideSummaries: Array.isArray(result.slideSummaries) ? result.slideSummaries : [],
    segments: Array.isArray(result.segments)
      ? result.segments.map((s) => ({
          start: Number(s.start || 0),
          end: Number(s.end || 0),
          text: String(s.text || ''),
          slide: Number(s.slide || 1),
          important: Boolean(s.important),
          ...(s.kind ? { kind: s.kind } : {}),
          ...(s.why ? { why: s.why } : {}),
          ...(s.pauseBefore ? { pauseBefore: Number(s.pauseBefore) } : {}),
        }))
      : [],
    ...(Array.isArray(result.slideAssets) && result.slideAssets.length > 0
      ? { slideAssets: result.slideAssets }
      : {}),
    ...(includeNotes && Object.keys(cleanNotes).length > 0 ? { slideNotes: cleanNotes } : {}),
    ...(result.studyKit ? { studyKit: result.studyKit } : {}),
    ...(result.quality ? { quality: result.quality } : {}),
    createdAt: meta.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

const SAFE_SHARE_MEDIA_RE = /^[a-zA-Z0-9._\-]{1,128}$/;

async function resolveSharedLectureDir(shareId: string): Promise<{
  snapshot: StoredShareSnapshot;
  dir: string;
} | null> {
  const shareFile = safeSharePath(shareId);
  if (!shareFile || !fs.existsSync(shareFile)) return null;
  try {
    const snapshot = await readJson<StoredShareSnapshot>(shareFile);
    if (!snapshot?.serverLectureId) return null;
    const dir = safeLectureDir(snapshot.serverLectureId);
    if (!dir || !fs.existsSync(dir)) return null;
    return { snapshot, dir };
  } catch {
    return null;
  }
}

async function setStatus(id: string, patch: Partial<LectureMeta>): Promise<void> {
  const prev = statusWriteLocks.get(id) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const p = statusPath(id);
      let cur: Partial<LectureMeta> = {};
      try {
        cur = await readJson<LectureMeta>(p);
      } catch {
        // file does not exist yet
      }
      const merged: Partial<LectureMeta> = { ...cur, ...patch };
      if (merged.status === 'processing' || (merged.status === 'done' && merged.summariesStatus === 'generating')) {
        const startedAtMs = merged.startedAt ? Date.parse(merged.startedAt) : Date.now();
        if (!merged.startedAt || !Number.isFinite(startedAtMs)) {
          merged.startedAt = new Date().toISOString();
        }
        const elapsedSec = Math.max(
          0,
          Math.round((Date.now() - (Number.isFinite(startedAtMs) ? startedAtMs : Date.now())) / 1000)
        );
        merged.elapsedSec = elapsedSec;
        const pct = Math.max(0, Math.min(99, Number(merged.progress ?? 0)));
        if (patch.etaSec === undefined) {
          if (pct >= 12 && elapsedSec >= 8) {
            const rawRemaining = (elapsedSec * (100 - pct)) / pct;
            // Smooth against previous estimate so ETA doesn't jump wildly
            const prevEta = typeof cur.etaSec === 'number' && Number.isFinite(cur.etaSec) ? cur.etaSec : rawRemaining;
            const smoothed = Math.round(prevEta * 0.45 + rawRemaining * 0.55);
            merged.etaSec = Math.max(5, Math.min(7200, smoothed));
          } else {
            merged.etaSec = null;
          }
        }
        merged.etaLabel = patch.etaLabel ?? formatEtaLabel(merged.etaSec, pct);
      } else if (merged.status === 'done') {
        merged.etaSec = 0;
        merged.etaLabel = undefined;
      }
      await writeJsonAtomic(p, merged);
    });
  statusWriteLocks.set(id, next);
  try {
    await next;
  } finally {
    if (statusWriteLocks.get(id) === next) {
      statusWriteLocks.delete(id);
    }
  }
}

async function requireAuth(req: Request, res: Response): Promise<VerifiedUser | null> {
  if (!CLOUD_AUTH_ENABLED) {
    return { uid: 'local', email: '', emailVerified: true };
  }
  const user = await verifyBearerUser(req);
  if (!user || !user.emailVerified) {
    res.status(401).json({
      error: 'سجّل الدخول بحساب Google الأول عشان نحفظ محاضراتك بأمان في السحاب.',
    });
    return null;
  }
  return user;
}

function canAccessLecture(meta: LectureMeta, user: VerifiedUser): boolean {
  if (!CLOUD_AUTH_ENABLED) return true;
  return Boolean(meta.ownerUid && meta.ownerUid === user.uid);
}

async function readStoredCoursesMap(): Promise<Record<string, string[]>> {
  try {
    const raw = await readJson<unknown>(COURSES_FILE);
    if (Array.isArray(raw)) {
      return { local: [...new Set(raw.map((x) => normalizeCourse(x)).filter(Boolean))] };
    }
    if (raw && typeof raw === 'object') {
      return raw as Record<string, string[]>;
    }
    return {};
  } catch {
    return {};
  }
}

async function readUserCourses(uid: string): Promise<string[]> {
  const map = await readStoredCoursesMap();
  const list = Array.isArray(map[uid]) ? map[uid] : [];
  return [...new Set(list.map((x) => normalizeCourse(x)).filter(Boolean))];
}

async function addUserCourse(uid: string, name: string): Promise<string[]> {
  const clean = normalizeCourse(name);
  const map = await readStoredCoursesMap();
  const current = Array.isArray(map[uid]) ? [...new Set(map[uid].map(normalizeCourse))] : [];
  if (!current.includes(clean)) {
    current.push(clean);
    map[uid] = current;
    await writeJsonAtomic(COURSES_FILE, map);
  }
  return current;
}

async function deleteUserCourse(uid: string, name: string): Promise<void> {
  const clean = normalizeCourse(name);
  const map = await readStoredCoursesMap();
  if (Array.isArray(map[uid])) {
    map[uid] = map[uid].filter((c) => c !== clean);
    await writeJsonAtomic(COURSES_FILE, map);
  }
  await setUserCourseFolder(uid, clean, '');
}

async function renameUserCourse(
  uid: string,
  oldName: string,
  newName: string
): Promise<{ courses: string[]; folderMap: Record<string, string> }> {
  const cleanOld = normalizeCourse(oldName);
  const cleanNew = normalizeCourse(newName);
  const map = await readStoredCoursesMap();
  const current = Array.isArray(map[uid]) ? [...new Set(map[uid].map(normalizeCourse))] : [];
  const nextList: string[] = [];
  let replaced = false;
  for (const c of current) {
    if (c === cleanOld) {
      if (!nextList.includes(cleanNew)) nextList.push(cleanNew);
      replaced = true;
    } else if (!nextList.includes(c)) {
      nextList.push(c);
    }
  }
  if (!replaced && !nextList.includes(cleanNew)) {
    nextList.push(cleanNew);
  }
  map[uid] = nextList;
  await writeJsonAtomic(COURSES_FILE, map);

  const linkMap = await readStoredCourseFolderLinks();
  const userLinks = linkMap[uid] && typeof linkMap[uid] === 'object' ? { ...linkMap[uid] } : {};
  const existingFolderId = userLinks[cleanOld];
  if (existingFolderId) {
    delete userLinks[cleanOld];
    if (!userLinks[cleanNew]) {
      userLinks[cleanNew] = existingFolderId;
    }
    linkMap[uid] = userLinks;
    await writeJsonAtomic(COURSE_FOLDER_MAP_FILE, linkMap);
  }

  return {
    courses: [DEFAULT_COURSE, ...nextList.filter((c) => c !== DEFAULT_COURSE)],
    folderMap: userLinks,
  };
}

const isValidFolderId = (id: string): boolean => /^[a-zA-Z0-9_-]{1,128}$/.test(id);

function normalizeFolderName(raw: unknown): string {
  return String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 80);
}

async function readStoredCourseFoldersMap(): Promise<Record<string, CourseFolder[]>> {
  try {
    const raw = await readJson<unknown>(COURSE_FOLDERS_FILE);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as Record<string, CourseFolder[]>;
    }
    return {};
  } catch {
    return {};
  }
}

async function readUserCourseFolders(uid: string): Promise<CourseFolder[]> {
  const map = await readStoredCourseFoldersMap();
  const list = Array.isArray(map[uid]) ? map[uid] : [];
  return list
    .filter((f) => f && typeof f.id === 'string' && isValidFolderId(f.id) && typeof f.name === 'string')
    .map((f) => ({ id: f.id, name: normalizeFolderName(f.name), createdAt: f.createdAt }));
}

async function saveUserCourseFolder(
  uid: string,
  name: string,
  explicitId?: string
): Promise<{ folder: CourseFolder; folders: CourseFolder[] }> {
  const cleanName = normalizeFolderName(name);
  const map = await readStoredCourseFoldersMap();
  const current = Array.isArray(map[uid]) ? [...map[uid]] : [];
  const existing = current.find(
    (f) => normalizeFolderName(f.name).toLowerCase() === cleanName.toLowerCase()
  );
  if (existing) {
    return { folder: existing, folders: current };
  }
  const id =
    explicitId && isValidFolderId(explicitId)
      ? explicitId
      : `fld_${crypto.randomBytes(6).toString('hex')}`;
  const folder: CourseFolder = { id, name: cleanName, createdAt: new Date().toISOString() };
  current.push(folder);
  map[uid] = current;
  await writeJsonAtomic(COURSE_FOLDERS_FILE, map);
  return { folder, folders: current };
}

async function renameUserCourseFolder(
  uid: string,
  folderId: string,
  nextName: string
): Promise<CourseFolder[] | null> {
  const cleanName = normalizeFolderName(nextName);
  const map = await readStoredCourseFoldersMap();
  const current = Array.isArray(map[uid]) ? [...map[uid]] : [];
  const idx = current.findIndex((f) => f.id === folderId);
  if (idx === -1) return null;
  current[idx] = { ...current[idx], name: cleanName };
  map[uid] = current;
  await writeJsonAtomic(COURSE_FOLDERS_FILE, map);
  return current;
}

async function deleteUserCourseFolder(uid: string, folderId: string): Promise<void> {
  const map = await readStoredCourseFoldersMap();
  if (Array.isArray(map[uid])) {
    map[uid] = map[uid].filter((f) => f.id !== folderId);
    await writeJsonAtomic(COURSE_FOLDERS_FILE, map);
  }
  const linkMap = await readStoredCourseFolderLinks();
  if (linkMap[uid]) {
    let changed = false;
    for (const [courseName, fid] of Object.entries(linkMap[uid])) {
      if (fid === folderId) {
        delete linkMap[uid][courseName];
        changed = true;
      }
    }
    if (changed) {
      await writeJsonAtomic(COURSE_FOLDER_MAP_FILE, linkMap);
    }
  }
}

async function readStoredCourseFolderLinks(): Promise<Record<string, Record<string, string>>> {
  try {
    const raw = await readJson<unknown>(COURSE_FOLDER_MAP_FILE);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as Record<string, Record<string, string>>;
    }
    return {};
  } catch {
    return {};
  }
}

async function readUserCourseFolderMap(uid: string): Promise<Record<string, string>> {
  const all = await readStoredCourseFolderLinks();
  const raw = all[uid];
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [courseName, fid] of Object.entries(raw)) {
    if (typeof fid === 'string' && isValidFolderId(fid)) {
      out[normalizeCourse(courseName)] = fid;
    }
  }
  return out;
}

async function setUserCourseFolder(
  uid: string,
  courseName: string,
  folderId: string
): Promise<Record<string, string>> {
  const cleanCourse = normalizeCourse(courseName);
  const all = await readStoredCourseFolderLinks();
  const current = all[uid] && typeof all[uid] === 'object' ? { ...all[uid] } : {};
  if (folderId && isValidFolderId(folderId)) {
    current[cleanCourse] = folderId;
  } else {
    delete current[cleanCourse];
  }
  all[uid] = current;
  await writeJsonAtomic(COURSE_FOLDER_MAP_FILE, all);
  return current;
}

async function listLecturesForUser(uid: string): Promise<LectureMeta[]> {
  const out: LectureMeta[] = [];
  const entries = await fsp.readdir(LECTURES_DIR);
  for (const id of entries) {
    if (!validId(id)) continue;
    try {
      const meta = await readJson<LectureMeta>(statusPath(id));
      if (CLOUD_AUTH_ENABLED && meta.ownerUid !== uid) continue;
      out.push({ ...meta, course: normalizeCourse(meta.course) });
    } catch {
      // skip incomplete directory
    }
  }
  out.sort((a, b) => {
    const aHas = typeof a.sortOrder === 'number' && Number.isFinite(a.sortOrder);
    const bHas = typeof b.sortOrder === 'number' && Number.isFinite(b.sortOrder);
    if (aHas && bHas && a.sortOrder !== b.sortOrder) {
      return (a.sortOrder as number) - (b.sortOrder as number);
    }
    if (aHas !== bHas) {
      // Newly added lectures without a manual sortOrder appear at the top.
      return aHas ? 1 : -1;
    }
    return String(b.createdAt).localeCompare(String(a.createdAt));
  });
  return out;
}

// Recover cleanly after server restart: mark interrupted jobs as failed.
for (const entry of fs.readdirSync(LECTURES_DIR)) {
  if (!validId(entry)) continue;
  try {
    const p = statusPath(entry);
    const st = JSON.parse(fs.readFileSync(p, 'utf8')) as LectureMeta;
    if (st.status === 'processing') {
      st.status = 'failed';
      st.error =
        'السيرفر اتعمله إعادة تشغيل أثناء المعالجة — ملفاتك والأجزاء اللي خلصت محفوظة، اضغط «إعادة المحاولة بدون رفع تاني» وهتكمل.';
      fs.writeFileSync(p, JSON.stringify(st), 'utf8');
    } else if (st.status === 'done' && st.summariesStatus === 'generating') {
      st.summariesStatus = 'failed';
      st.stage = 'التفريغ جاهز (توقفت الملخصات بسبب إعادة تشغيل السيرفر)';
      fs.writeFileSync(p, JSON.stringify(st), 'utf8');
    }
  } catch {
    // ignore corrupt folder
  }
}

const MAX_CONCURRENT_JOBS = 2;
const JOB_WATCHDOG_MS = 30 * 60 * 1000;
const pendingJobs: Array<{ id: string; task: (signal: AbortSignal) => Promise<void> }> = [];
const runningJobIds = new Set<string>();
let activeJobCount = 0;

function runNextJobs(): void {
  while (activeJobCount < MAX_CONCURRENT_JOBS && pendingJobs.length > 0) {
    const idx = pendingJobs.findIndex((j) => !runningJobIds.has(j.id));
    if (idx === -1) break;
    const job = pendingJobs.splice(idx, 1)[0];
    activeJobCount++;
    runningJobIds.add(job.id);

    const controller = new AbortController();
    let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
    const watchdogPromise = new Promise<void>((_, reject) => {
      watchdogTimer = setTimeout(() => {
        controller.abort();
        reject(new Error('__WATCHDOG_TIMEOUT__'));
      }, JOB_WATCHDOG_MS);
    });

    Promise.race([
      Promise.resolve().then(() => job.task(controller.signal)),
      watchdogPromise,
    ])
      .catch(async (err) => {
        if (err instanceof Error && err.message === '__WATCHDOG_TIMEOUT__') {
          console.error(`[queue:${job.id}] watchdog timeout after ${JOB_WATCHDOG_MS / 60000} min`);
          try {
            const cur = await readJson<LectureMeta>(statusPath(job.id));
            if (cur?.status === 'processing') {
              await setStatus(job.id, {
                status: 'failed',
                error:
                  'المعالجة طوّلت أكتر من 30 دقيقة واتوقفت تلقائياً لمنع التعليق — الأجزاء اللي خلصت محفوظة، اضغط «إعادة المحاولة بدون رفع تاني» أو استكمل من Drive.',
              });
            }
          } catch (statusErr) {
            console.error(`[queue:${job.id}] watchdog status update failed`, statusErr);
          }
        } else {
          console.error(`[queue:${job.id}]`, err);
        }
      })
      .finally(() => {
        if (watchdogTimer) clearTimeout(watchdogTimer);
        controller.abort();
        runningJobIds.delete(job.id);
        activeJobCount--;
        runNextJobs();
      });
  }
}

function enqueueLecture(id: string, task: (signal: AbortSignal) => Promise<void>): void {
  pendingJobs.push({ id, task });
  runNextJobs();
}

async function transcribeEmbeddedMedia(
  dir: string,
  slideAssets: PptSlideAsset[],
  language: LectureLanguage,
  terms: string,
  lectureTitle: string,
  onStatus: (stage: string, progress: number) => Promise<void>
): Promise<{
  embeddedSegments: AnalyzedSegment[];
  notesBySlide: Map<number, string>;
}> {
  const mediaDir = path.join(dir, 'media');
  const tmpDir = path.join(dir, 'emb_tmp');
  await fsp.mkdir(tmpDir, { recursive: true });

  const mediaItems: { slide: number; file: string; label: string }[] = [];
  for (const asset of slideAssets) {
    for (const m of asset.media) {
      if (m.kind === 'video' || m.kind === 'audio') {
        const full = path.resolve(mediaDir, m.filename);
        if (full.startsWith(path.resolve(mediaDir) + path.sep) && fs.existsSync(full)) {
          mediaItems.push({
            slide: asset.slide,
            file: full,
            label: m.originalName || (m.kind === 'video' ? 'فيديو مدمج' : 'صوت مدمج'),
          });
        }
      }
    }
  }

  const embeddedSegments: AnalyzedSegment[] = [];
  const notesBySlide = new Map<number, string>();
  let runningTime = 0;

  try {
    for (let i = 0; i < mediaItems.length; i++) {
      const item = mediaItems[i];
      await onStatus(
        `بفرّغ صوت ${item.label} داخل سلايد ${item.slide} (${i + 1}/${mediaItems.length})`,
        22 + Math.round((i / Math.max(1, mediaItems.length)) * 28)
      );
      const mp3Path = path.join(tmpDir, `emb_${i}.mp3`);
      const ok = await extractAudioTrackFromFile(item.file, mp3Path);
      if (!ok) continue;

      const dur = await duration(mp3Path);
      if (dur < 0.8) continue;

      const chunkDir = path.join(tmpDir, `chunks_${i}`);
      await fsp.mkdir(chunkDir, { recursive: true });
      const chunks = await splitChunks(mp3Path, chunkDir, dur, 240);

      let segs: TranscriptSegment[] = [];
      if (MOCK) {
        segs = mockSegments(dur).slice(0, 6);
      } else {
        segs = await transcribeChunks(chunks, {
          language,
          terms,
          contextHint: `${lectureTitle} — Slide ${item.slide} embedded media (${item.label})`,
        });
      }

      if (segs.length) {
        const joinedText = segs.map((s) => s.text).join(' ').trim();
        const prev = notesBySlide.get(item.slide) || '';
        notesBySlide.set(item.slide, `${prev}${prev ? '\n' : ''}${joinedText}`);
        for (const s of segs) {
          embeddedSegments.push({
            start: Number((runningTime + s.start).toFixed(2)),
            end: Number((runningTime + s.end).toFixed(2)),
            text: s.text,
            slide: item.slide,
            important: false,
            kind: 'extra',
            ...(s.low ? { low: true } : {}),
          });
        }
        runningTime += dur;
      }

      await fsp.rm(chunkDir, { recursive: true, force: true }).catch(() => {});
      await fsp.rm(mp3Path, { force: true }).catch(() => {});
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  return { embeddedSegments, notesBySlide };
}

async function processLecture(
  id: string,
  params: {
    title: string;
    mediaPath?: string;
    mediaOriginalName?: string;
    mediaMime?: string;
    slidesFilePath?: string;
    slidesOriginalName?: string;
    slidesSourceType?: SlidesSourceType;
    language: LectureLanguage;
    slideTexts: string[];
    hasAudio: boolean;
    hasSlides: boolean;
    reuseAudio?: boolean;
    extractVideoSlides?: boolean;
    autoTitlePending?: boolean;
    driveUploadMs?: number;
    signal?: AbortSignal;
  }
): Promise<void> {
  const dir = path.join(LECTURES_DIR, id);
  const audio = path.join(dir, 'audio.mp3');
  const clean = path.join(dir, 'clean.mp3');
  const videoTimingsFile = path.join(dir, 'videoSlideTimings.json');
  let hasSlides = params.hasSlides;
  let sectionMode: SectionMode = hasSlides ? 'slides' : 'topics';
  let finalTitle = params.title;

  const pipelineStartMs = Date.now();
  const stageTimings: StageTiming[] = [];
  const chunkTimings: ChunkTiming[] = [];
  const allModels = new Set<string>();
  let terminologyPass1Ms: number | undefined;
  let terminologyPass2Ms: number | undefined;
  let terminologyPass2Lines: number | undefined;
  let terminologyTotalLines: number | undefined;
  let transcriptReadyMs: number | undefined;
  let totalRetries = 0;
  let total429 = 0;
  let totalTimeouts = 0;
  let transcriptExposed = false;

  const registerMetrics = (m?: CallMetricsCollector) => {
    if (!m) return;
    totalRetries += m.retries;
    total429 += m.rateLimits429;
    totalTimeouts += m.timeouts;
    for (const modelName of Object.keys(m.models)) {
      if (modelName) allModels.add(modelName);
    }
  };

  const recordStage = (entry: StageTiming) => {
    stageTimings.push(entry);
    if (entry.model) allModels.add(entry.model);
    if (entry.models) {
      for (const m of entry.models) {
        if (m) allModels.add(m);
      }
    }
  };

  const runMeasuredStage = async <T>(
    key: string,
    label: string,
    fn: () => Promise<T>,
    opts?: { trackGemini?: boolean; note?: (res: T) => string | undefined }
  ): Promise<T> => {
    const t0 = Date.now();
    const collector = opts?.trackGemini ? createCallMetrics() : undefined;
    try {
      const res = collector ? await runWithMetrics(collector, fn) : await fn();
      const durationMs = Date.now() - t0;
      const models = collector ? Object.keys(collector.models).filter(Boolean) : [];
      if (collector) registerMetrics(collector);
      recordStage({
        key,
        label,
        durationMs,
        ...(collector?.lastModel ? { model: collector.lastModel } : {}),
        ...(models.length ? { models } : {}),
        ...(collector ? { retries: collector.retries, rateLimits429: collector.rateLimits429, timeouts: collector.timeouts } : {}),
        ...(opts?.note ? { note: opts.note(res) } : {}),
      });
      return res;
    } catch (err) {
      const durationMs = Date.now() - t0;
      const models = collector ? Object.keys(collector.models).filter(Boolean) : [];
      if (collector) registerMetrics(collector);
      recordStage({
        key,
        label,
        durationMs,
        ...(collector?.lastModel ? { model: collector.lastModel } : {}),
        ...(models.length ? { models } : {}),
        ...(collector ? { retries: collector.retries, rateLimits429: collector.rateLimits429, timeouts: collector.timeouts } : {}),
        note: 'فشلت المرحلة',
      });
      throw err;
    }
  };

  const buildTimingSnapshot = (): PipelineTimingMetrics => ({
    ...(typeof params.driveUploadMs === 'number' && params.driveUploadMs >= 0
      ? { driveUploadMs: Math.round(params.driveUploadMs) }
      : {}),
    totalMs: Math.max(0, Date.now() - pipelineStartMs),
    ...(typeof transcriptReadyMs === 'number' ? { transcriptReadyMs } : {}),
    stages: [...stageTimings],
    chunks: [...chunkTimings].sort((a, b) => a.index - b.index),
    ...(typeof terminologyPass2Lines === 'number' ? { terminologyPass2Lines } : {}),
    ...(typeof terminologyTotalLines === 'number' ? { terminologyTotalLines } : {}),
    ...(typeof terminologyPass1Ms === 'number' ? { terminologyPass1Ms } : {}),
    ...(typeof terminologyPass2Ms === 'number' ? { terminologyPass2Ms } : {}),
    totalRetries,
    total429,
    totalTimeouts,
    modelsUsed: [...allModels],
    recordedAt: new Date().toISOString(),
  });

  if (typeof params.driveUploadMs === 'number' && params.driveUploadMs >= 0) {
    recordStage({
      key: 'drive_upload',
      label: 'رفع الملفات إلى Google Drive',
      durationMs: Math.round(params.driveUploadMs),
    });
  }

  try {
    let total = 0;
    let analyzed: AnalyzedSegment[] = [];
    let workingTexts: string[] = params.slideTexts;
    let slideAssets: PptSlideAsset[] | undefined;
    let videoFrames: VideoSlideFrame[] | undefined;
    let slidesSourceType: SlidesSourceType | undefined = params.slidesSourceType;
    let embeddedVideoCount = 0;
    let embeddedAudioCount = 0;
    const warnings: string[] = [];

    // ---- Step 1: Parse PowerPoint presentations (PPTX / PPSX / POTX / PPTM / PPT / PPS / POT) ----
    // OR hydrate previously extracted video slide frames on retry.
    if (hasSlides && slidesSourceType === 'video') {
      const assetsFile = path.join(dir, 'slideAssets.json');
      const textsFile = path.join(dir, 'slideTexts.json');
      if (fs.existsSync(assetsFile)) slideAssets = await readJson<PptSlideAsset[]>(assetsFile);
      if (fs.existsSync(textsFile)) workingTexts = await readJson<string[]>(textsFile);
      if (fs.existsSync(videoTimingsFile)) {
        videoFrames = await readJson<VideoSlideFrame[]>(videoTimingsFile);
      }
    } else if (hasSlides && slidesSourceType && slidesSourceType !== 'pdf') {
      const assetsFile = path.join(dir, 'slideAssets.json');
      const textsFile = path.join(dir, 'slideTexts.json');
      if (params.reuseAudio && fs.existsSync(assetsFile) && fs.existsSync(textsFile)) {
        slideAssets = await readJson<PptSlideAsset[]>(assetsFile);
        workingTexts = await readJson<string[]>(textsFile);
        embeddedVideoCount = slideAssets.reduce(
          (sum, s) => sum + s.media.filter((m) => m.kind === 'video').length,
          0
        );
        embeddedAudioCount = slideAssets.reduce(
          (sum, s) => sum + s.media.filter((m) => m.kind === 'audio').length,
          0
        );
      } else if (params.slidesFilePath && fs.existsSync(params.slidesFilePath)) {
        await setStatus(id, {
          status: 'processing',
          stage: 'بستخرج السلايدات والملاحظات والفيديوهات من ملف PowerPoint',
          progress: 6,
          error: undefined,
        });
        const ppt = await runMeasuredStage(
          'pptx_parse',
          'قراءة ملف PowerPoint',
          () =>
            extractPresentationFile(
              params.slidesFilePath!,
              params.slidesOriginalName || 'slides.pptx',
              path.join(dir, 'media')
            ),
          { note: (r) => `${r.slideTexts.length} سلايد` }
        );
        slidesSourceType = ppt.sourceType;
        workingTexts = ppt.slideTexts;
        slideAssets = ppt.slideAssets;
        embeddedVideoCount = ppt.embeddedVideoCount;
        embeddedAudioCount = ppt.embeddedAudioCount;
        warnings.push(...ppt.warnings);
        await writeJsonAtomic(textsFile, workingTexts);
        await writeJsonAtomic(assetsFile, slideAssets);
        // Remove the raw presentation file now that text, assets, and media are extracted.
        await fsp.rm(params.slidesFilePath, { force: true }).catch(() => {});
      }
    }

    // ---- Step 2: Handle uploaded recording OR embedded PowerPoint video/audio ----
    if (params.hasAudio) {
      const chunkDir = path.join(dir, 'chunks');
      const cacheFile = path.join(dir, 'chunksCache.json');
      const chunksMetaFile = path.join(dir, 'chunksMeta.json');
      const transcriptFile = path.join(dir, 'transcript.json');
      const analyzedFile = path.join(dir, 'analyzed.json');

      total = fs.existsSync(audio) ? await duration(audio).catch(() => 0) : 0;

      // Resume directly from completed alignment if available (jumps straight to 84%!)
      let savedAnalyzed: AnalyzedSegment[] | null = null;
      if (params.reuseAudio && fs.existsSync(analyzedFile)) {
        try {
          const parsed = await readJson<AnalyzedSegment[]>(analyzedFile);
          if (Array.isArray(parsed) && parsed.length > 0) {
            savedAnalyzed = parsed;
          }
        } catch {
          savedAnalyzed = null;
        }
      }

      if (savedAnalyzed) {
        analyzed = savedAnalyzed;
        await setStatus(id, {
          status: 'processing',
          stage: 'بكمل من تجهيز الملخصات مباشرة',
          progress: 84,
          error: undefined,
        });
      } else {
        let segments: TranscriptSegment[] | null = null;
        if (params.reuseAudio && fs.existsSync(transcriptFile)) {
          try {
            const parsed = await readJson<TranscriptSegment[]>(transcriptFile);
            if (Array.isArray(parsed) && parsed.length > 0) {
              segments = parsed;
            }
          } catch {
            segments = null;
          }
        }

        if (segments) {
          await setStatus(id, {
            status: 'processing',
            stage: 'التفريغ جاهز — بكمل ربط الكلام بالسلايدات',
            progress: 62,
            error: undefined,
          });
        } else {
          let reusableChunks: AudioChunk[] | null = null;
          if (params.reuseAudio && fs.existsSync(chunksMetaFile) && fs.existsSync(audio)) {
            try {
              const saved = await readJson<AudioChunk[]>(chunksMetaFile);
              if (
                Array.isArray(saved) &&
                saved.length > 0 &&
                saved.every((c) => typeof c.file === 'string' && fs.existsSync(c.file))
              ) {
                reusableChunks = saved;
              }
            } catch {
              reusableChunks = null;
            }
          }

          const canReuse = Boolean(params.reuseAudio && fs.existsSync(audio));
          if (reusableChunks) {
            await setStatus(id, {
              status: 'processing',
              stage: 'بكمل من الأجزاء الجاهزة فوراً',
              progress: 16,
              error: undefined,
            });
          } else if (canReuse) {
            await setStatus(id, {
              status: 'processing',
              stage: MOCK ? 'إعادة المحاولة (تجريبي)' : 'بجهّز الصوت لإعادة المحاولة بسرعة',
              progress: 10,
              error: undefined,
            });
            if (!MOCK) {
              await toCleanMp3(audio, clean);
            }
          } else {
            if (!params.mediaPath) {
              throw new Error('ملف التسجيل الأصلي مش موجود، ارفع المحاضرة تاني.');
            }
            const shouldTryVideoSlides =
              !hasSlides && params.extractVideoSlides !== false && fs.existsSync(params.mediaPath);
            const isVideoUpload = shouldTryVideoSlides
              ? await hasVideoStream(params.mediaPath)
              : false;

            await setStatus(id, {
              status: 'processing',
              stage: isVideoUpload
                ? 'بفصل الصوت وبجهّز الفيديو لاستخراج السلايدات'
                : MOCK
                ? 'بحوّل الصوت'
                : 'بحوّل الصوت وبجهّزه بالتوازي',
              progress: 10,
              error: undefined,
            });
            await runMeasuredStage('audio_convert', 'تحويل وتجهيز الصوت', async () => {
              if (MOCK) {
                await toSpeechMp3(params.mediaPath!, audio);
              } else {
                await Promise.all([
                  toSpeechMp3(params.mediaPath!, audio),
                  toCleanMp3(params.mediaPath!, clean),
                ]);
              }
            });
            total = await duration(audio);

            // Auto-extract unique on-screen slide frames BEFORE deleting the uploaded media file.
            if (isVideoUpload && total >= 2) {
              const mediaDir = path.join(dir, 'media');
              let rawFrames: VideoSlideFrame[] = [];
              try {
                rawFrames = await runMeasuredStage(
                  'video_extract',
                  'استخراج صور السلايدات من الفيديو',
                  () =>
                    extractVideoSlideFrames(params.mediaPath!, mediaDir, total, {
                      onProgress: async (pct, stage) => {
                        await setStatus(id, { progress: pct, stage });
                      },
                    }),
                  { note: (frames) => `${frames.length} سلايد` }
                );
              } catch (vidErr) {
                console.warn(`[video-slides:${id}]`, vidErr instanceof Error ? vidErr.message : vidErr);
                rawFrames = [];
                warnings.push('ما قدرتش أستخرج صور السلايدات من الفيديو، فكمّلت بالتفريغ وتقسيم المحاور.');
              }

              if (rawFrames.length >= 2) {
                const buildFallbackVideoAssets = (frames: VideoSlideFrame[]) => ({
                  frames,
                  slideTexts: frames.map((f) => `سلايد ${f.slide}`),
                  slideAssets: frames.map((f) => ({
                    slide: f.slide,
                    title: `سلايد ${f.slide}`,
                    text: '',
                    renderedImage: f.filename,
                    media: [],
                    externalLinks: [],
                  })),
                });

                if (MOCK) {
                  videoFrames = rawFrames;
                  workingTexts = rawFrames.map((f) => `سلايد ${f.slide} من الفيديو`);
                  slideAssets = rawFrames.map((f) => ({
                    slide: f.slide,
                    title: `سلايد ${f.slide}`,
                    text: `محتوى تجريبي للسلايد ${f.slide}`,
                    renderedImage: f.filename,
                    media: [],
                    externalLinks: [],
                  }));
                } else {
                  await setStatus(id, {
                    stage: `بقرأ نصوص السلايدات من الفيديو (${rawFrames.length} سلايد)`,
                    progress: 12,
                  });
                  try {
                    const ocr = await runMeasuredStage(
                      'video_ocr',
                      'قراءة نصوص السلايدات من الفيديو (OCR)',
                      () =>
                        extractTextsFromVideoSlides(mediaDir, rawFrames, {
                          onProgress: async (done, count) => {
                            await setStatus(id, {
                              stage: `بقرأ نصوص السلايدات من الفيديو (${done}/${count})`,
                              progress: 12 + Math.round((done / Math.max(1, count)) * 4),
                            });
                          },
                        }),
                      { trackGemini: true, note: (res) => `${res.frames.length} سلايد` }
                    );
                    videoFrames = ocr.frames;
                    workingTexts = ocr.slideTexts;
                    slideAssets = ocr.slideAssets;
                  } catch (ocrErr) {
                    console.warn(
                      `[video-slides-ocr:${id}]`,
                      ocrErr instanceof Error ? ocrErr.message : ocrErr
                    );
                    // Preserve extracted slide frames even if OCR hits a transient error.
                    const fb = buildFallbackVideoAssets(rawFrames);
                    videoFrames = fb.frames;
                    workingTexts = fb.slideTexts;
                    slideAssets = fb.slideAssets;
                    warnings.push(
                      'تم استخراج صور السلايدات بنجاح، لكن حصل خطأ مؤقت أثناء قراءة النص من الصور.'
                    );
                  }
                }
                hasSlides = true;
                sectionMode = 'slides';
                slidesSourceType = 'video';
                await Promise.all([
                  writeJsonAtomic(videoTimingsFile, videoFrames),
                  writeJsonAtomic(path.join(dir, 'slideAssets.json'), slideAssets),
                  writeJsonAtomic(path.join(dir, 'slideTexts.json'), workingTexts),
                ]);
                await setStatus(id, {
                  hasSlides: true,
                  sectionMode: 'slides',
                  slidesSourceType: 'video',
                  slideCount: workingTexts.length,
                });
              } else {
                await fsp.rm(mediaDir, { recursive: true, force: true }).catch(() => {});
                if (slidesSourceType === 'video') {
                  slidesSourceType = undefined;
                }
                sectionMode = 'topics';
                await setStatus(id, {
                  hasSlides: false,
                  sectionMode: 'topics',
                  slidesSourceType: undefined,
                });
                if (!warnings.length) {
                  warnings.push(
                    'الفيديو ده مفيهوش تغيّر واضح للسلايدات، فنظّمت المحاضرة تلقائياً لمحاور بالصوت.'
                  );
                }
              }
            }

            await fsp.rm(params.mediaPath, { force: true }).catch(() => {});
          }
          total = total || (await duration(audio));

          if (MOCK) {
            segments = mockSegments(total);
            await setStatus(id, { stage: 'بفرّغ الكلام (تجريبي)', progress: 55 });
          } else {
            let chunks = reusableChunks;
            if (!chunks) {
              await fsp.mkdir(chunkDir, { recursive: true });
              // Adaptive smart slicing (4–5 min chunks with overlap) protects 1–2+ hour lectures from drift & truncation.
              const chunkTarget = chooseTargetChunkSeconds(total);
              chunks = await runMeasuredStage(
                'chunk_split',
                'تقطيع الصوت إلى أجزاء',
                () => splitChunks(clean, chunkDir, total, chunkTarget),
                { note: (arr) => `${arr.length} أجزاء` }
              );
              await fsp.rm(clean, { force: true });
              await writeJsonAtomic(chunksMetaFile, chunks);
            }

            let cachedByIndex: Record<number, TranscriptSegment[]> = {};
            if (fs.existsSync(cacheFile)) {
              try {
                const rawCache = await readJson<{
                  chunkCount?: number;
                  segmentsByIndex?: Record<string, TranscriptSegment[]>;
                }>(cacheFile);
                const countMatches =
                  !rawCache.chunkCount || rawCache.chunkCount === chunks.length;
                if (countMatches && rawCache.segmentsByIndex) {
                  for (const [k, v] of Object.entries(rawCache.segmentsByIndex)) {
                    const idx = Number(k);
                    if (
                      Number.isInteger(idx) &&
                      idx >= 0 &&
                      idx < chunks.length &&
                      Array.isArray(v)
                    ) {
                      cachedByIndex[idx] = v;
                    }
                  }
                }
              } catch {
                cachedByIndex = {};
              }
            }

            const alreadyDone = Object.keys(cachedByIndex).length;
            let firstMissingIdx = 0;
            while (firstMissingIdx < chunks.length && cachedByIndex[firstMissingIdx]) {
              firstMissingIdx += 1;
            }
            let lastChunksDone = alreadyDone;
            await setStatus(id, {
              stage:
                alreadyDone > 0 && firstMissingIdx < chunks.length
                  ? `بكمل التفريغ (${alreadyDone}/${chunks.length} — بدء من مقطع ${firstMissingIdx + 1})`
                  : alreadyDone >= chunks.length
                  ? `بكمّل تجهيز التفريغ (${alreadyDone}/${chunks.length})`
                  : `بفرّغ الكلام (${chunks.length} أجزاء)`,
              progress: 16 + Math.round((alreadyDone / Math.max(1, chunks.length)) * 44),
              chunksDone: alreadyDone,
              chunksTotal: chunks.length,
              rateLimitWaitUntil: null,
              rateLimitModel: undefined,
            });

            let retriedChunks = 0;
            let cacheWriteChain: Promise<void> = Promise.resolve();
            segments = await runMeasuredStage(
              'transcribe',
              'تفريغ الصوت (إجمالي المقاطع)',
              () =>
                transcribeChunks(chunks!, {
                  language: params.language,
                  terms: hasSlides ? extractTerms(workingTexts) : '',
                  contextHint: params.title,
                  cachedByIndex,
                  signal: params.signal,
                  onQualityEvent: (evt) => {
                    if (evt.retried) retriedChunks += 1;
                  },
                  onChunkMetrics: (metric) => {
                    chunkTimings.push(metric);
                    if (metric.model && metric.model !== 'cached' && metric.model !== 'silence-skip' && metric.model !== 'none') {
                      allModels.add(metric.model);
                    }
                  },
                  onChunkComplete: async (idx, chunkSegs) => {
                    cachedByIndex[idx] = chunkSegs;
                    const snapshot = {
                      chunkCount: chunks!.length,
                      segmentsByIndex: { ...cachedByIndex },
                    };
                    cacheWriteChain = cacheWriteChain
                      .then(() => writeJsonAtomic(cacheFile, snapshot))
                      .catch(() => {});
                    await cacheWriteChain;
                  },
                  onRateLimitWait: async (info) => {
                    if (params.signal?.aborted) return;
                    if (info.waitSec > 0) {
                      await setStatus(id, {
                        stage: `مستني حد الاستخدام (متبقي ~${info.waitSec} ث)`,
                        rateLimitWaitUntil: info.untilMs,
                        rateLimitModel: info.model || undefined,
                        chunksDone: lastChunksDone,
                        chunksTotal: chunks!.length,
                      });
                    } else {
                      await setStatus(id, {
                        stage: `بفرّغ الكلام (${lastChunksDone}/${chunks!.length})`,
                        rateLimitWaitUntil: null,
                        rateLimitModel: undefined,
                      });
                    }
                  },
                  onProgress: (done, count) => {
                    lastChunksDone = done;
                    if (params.signal?.aborted) return;
                    return setStatus(id, {
                      stage: `بفرّغ الكلام (${done}/${count})`,
                      progress: 16 + Math.round((done / count) * 44),
                      chunksDone: done,
                      chunksTotal: count,
                      rateLimitWaitUntil: null,
                      rateLimitModel: undefined,
                    });
                  },
                }),
              {
                trackGemini: true,
                note: (segs) => `${chunks!.length} أجزاء · ${segs.length} سطر`,
              }
            );
            await writeJsonAtomic(path.join(dir, 'retriedChunks.json'), { retriedChunks }).catch(() => {});

            if (segments.length) {
              // Persist full transcript BEFORE removing chunk caches so retries resume at 62%
              await writeJsonAtomic(transcriptFile, segments);
            }
            await fsp.rm(chunkDir, { recursive: true, force: true });
            await fsp.rm(cacheFile, { force: true }).catch(() => {});
            await fsp.rm(chunksMetaFile, { force: true }).catch(() => {});
          }
        }

        if (!segments || !segments.length) {
          throw new Error('ما لقيتش كلام واضح في التسجيل.');
        }

        // If PowerPoint also has embedded videos/audio, transcribe them into matching slide notes for richer summaries.
        if (slideAssets && (embeddedVideoCount > 0 || embeddedAudioCount > 0)) {
        const emb = await runMeasuredStage(
          'embedded_media',
          'تفريغ الفيديوهات/الصوت المدمج في السلايدات',
          () =>
            transcribeEmbeddedMedia(
              dir,
              slideAssets!,
              params.language,
              extractTerms(workingTexts),
              params.title,
              async (stage, progress) => setStatus(id, { stage, progress: Math.min(61, progress) })
            ),
          { trackGemini: true }
        );
        for (const [slideNum, text] of emb.notesBySlide.entries()) {
          const idx = slideNum - 1;
          if (workingTexts[idx] !== undefined) {
            workingTexts[idx] = `${workingTexts[idx]}\n[محتوى فيديو/صوت مدمج في السلايد]: ${text}`;
          }
        }
      }

      if (hasSlides && slidesSourceType === 'video' && videoFrames && videoFrames.length > 0) {
        await setStatus(id, {
          stage: 'بزامن الكلام مع توقيت السلايدات في الفيديو وبعلّم النقط المهمة',
          progress: 64,
        });
        const synced = alignSegmentsByVideoTimestamps(segments, videoFrames);
        analyzed = MOCK
          ? synced
          : await runMeasuredStage(
              'alignment',
              'ربط الكلام بتوقيت سلايدات الفيديو',
              () =>
                annotateVideoSegments(synced, workingTexts, {
                  onProgress: (done, count) =>
                    setStatus(id, {
                      progress: 66 + Math.round((done / Math.max(1, count)) * 16),
                    }),
                }),
              { trackGemini: true, note: (res) => `${res.length} سطر` }
            );
      } else if (hasSlides) {
        await setStatus(id, {
          stage: 'بربط الكلام بالسلايدات وبصحّح المصطلحات',
          progress: 62,
        });
        analyzed = MOCK
          ? mockAnalyze(segments, workingTexts)
          : await runMeasuredStage(
              'alignment',
              'ربط الكلام بالسلايدات',
              () =>
                analyzeSegments(segments!, workingTexts, {
                  onProgress: (done, count) =>
                    setStatus(id, {
                      progress: 62 + Math.round((done / count) * 20),
                    }),
                }),
              { trackGemini: true, note: (res) => `${res.length} سطر` }
            );
      } else {
        await setStatus(id, {
          stage: 'بقسّم المحاضرة لمحاور واضحة وبصحّح المصطلحات',
          progress: 62,
        });
        const grouped = MOCK
          ? mockAnalyzeAudioOnly(segments)
          : await runMeasuredStage(
              'alignment',
              'تقسيم المحاضرة إلى محاور',
              () =>
                analyzeAudioOnly(segments!, {
                  onProgress: (done, count) =>
                    setStatus(id, {
                      progress: 62 + Math.round((done / count) * 20),
                    }),
                }),
              { trackGemini: true, note: (res) => `${res.topicTitles.length} محور` }
            );
          analyzed = grouped.segments;
          workingTexts = grouped.topicTitles;
          await writeJsonAtomic(path.join(dir, 'slideTexts.json'), workingTexts);
        }
        await writeJsonAtomic(analyzedFile, analyzed);
      }
    } else if (slideAssets && (embeddedVideoCount > 0 || embeddedAudioCount > 0)) {
      // Slides-only PowerPoint WITH embedded videos/audio: transcribe embedded clips directly!
      const emb = await runMeasuredStage(
        'embedded_media',
        'تفريغ الفيديوهات/الصوت المدمج في السلايدات',
        () =>
          transcribeEmbeddedMedia(
            dir,
            slideAssets!,
            params.language,
            extractTerms(workingTexts),
            params.title,
            async (stage, progress) => setStatus(id, { stage, progress })
          ),
        { trackGemini: true }
      );
      analyzed = emb.embeddedSegments;
      for (const [slideNum, text] of emb.notesBySlide.entries()) {
        const idx = slideNum - 1;
        if (workingTexts[idx] !== undefined) {
          workingTexts[idx] = `${workingTexts[idx]}\n[تفريغ فيديو/صوت مدمج في السلايد]: ${text}`;
        }
      }
    } else {
      await setStatus(id, {
        status: 'processing',
        stage: 'بقرأ السلايدات وبنظّم الملخص',
        progress: 25,
        error: undefined,
      });
    }

    if (!MOCK && analyzed.length > 0) {
      await setStatus(id, {
        stage: 'بظبّط كتابة المصطلحات الإنجليزية',
        progress: params.hasAudio ? 82 : 50,
      });
      const norm = await runMeasuredStage(
        'terminology',
        'تصحيح المصطلحات الإنجليزية',
        () =>
          normalizeEnglishTermsInSegments(analyzed, workingTexts, {
            terms: hasSlides ? extractTerms(workingTexts, 3200) : '',
            maxPasses: 2,
          }),
        {
          trackGemini: true,
          note: (r) => {
            const p2 =
              typeof r.pass2Lines === 'number' && typeof r.totalLines === 'number'
                ? `ج2: ${r.pass2Lines}/${r.totalLines} سطر`
                : undefined;
            const fixed = `${r.fixedCount} سطر معدّل`;
            return p2 ? `${fixed} · ${p2}` : fixed;
          },
        }
      );
      terminologyPass1Ms = norm.pass1Ms;
      terminologyPass2Ms = norm.pass2Ms;
      terminologyPass2Lines = norm.pass2Lines;
      terminologyTotalLines = norm.totalLines;
      if (norm.fixedCount > 0) {
        analyzed = norm.segments;
        if (params.hasAudio) {
          await writeJsonAtomic(path.join(dir, 'analyzed.json'), analyzed);
        }
      }
    }

    const finalCount = Math.max(1, workingTexts.length);
    let savedRetriedChunks = 0;
    try {
      const rInfo = await readJson<{ retriedChunks?: number }>(path.join(dir, 'retriedChunks.json'));
      savedRetriedChunks = Number(rInfo.retriedChunks || 0);
    } catch {
      savedRetriedChunks = 0;
    }

    // Stream transcript IMMEDIATELY to the student as soon as audio transcription + alignment + terminology finish!
    if (params.hasAudio && analyzed.length > 0) {
      transcriptReadyMs = Date.now() - pipelineStartMs;
      const preliminaryQuality = computeExtractionQuality({
        hasAudio: params.hasAudio,
        hasSlides,
        duration: total,
        slideTexts: workingTexts,
        segments: analyzed,
        summaries: [],
        retriedChunks: savedRetriedChunks,
      });
      const preliminaryResult: LectureResult = {
        duration: total,
        slideCount: finalCount,
        sectionMode,
        ...(slidesSourceType ? { slidesSourceType } : {}),
        ...(embeddedVideoCount > 0 ? { embeddedVideoCount } : {}),
        ...(embeddedAudioCount > 0 ? { embeddedAudioCount } : {}),
        hasAudio: params.hasAudio,
        hasSlides,
        ...(warnings.length ? { warnings } : {}),
        ...(slideAssets ? { slideAssets } : {}),
        segments: analyzed,
        slideSummaries: [],
        quality: preliminaryQuality,
        summariesStatus: 'generating',
        timing: buildTimingSnapshot(),
      };
      await writeJsonAtomic(path.join(dir, 'result.json'), preliminaryResult);
      transcriptExposed = true;
      await setStatus(id, {
        status: 'done',
        summariesStatus: 'generating',
        summariesStartedAt: new Date().toISOString(),
        stage: hasSlides
          ? 'التفريغ جاهز — جاري تجهيز ملخصات السلايدات في الخلفية'
          : 'التفريغ جاهز — جاري تجهيز ملخصات المحاور في الخلفية',
        progress: 84,
        slideCount: finalCount,
        sectionMode,
        ...(slidesSourceType ? { slidesSourceType } : {}),
        ...(embeddedVideoCount > 0 ? { embeddedVideoCount } : {}),
        ...(embeddedAudioCount > 0 ? { embeddedAudioCount } : {}),
        hasAudio: params.hasAudio,
        hasSlides,
        hasTranscript: true,
        importantCount: analyzed.filter((s) => s.important).length,
        hasSummaries: false,
        timing: buildTimingSnapshot(),
      });
    } else {
      await setStatus(id, {
        stage: hasSlides
          ? 'بعمل ملخص منظم وواضح لكل سلايد'
          : 'بعمل ملخص منظم وواضح لكل محور',
        progress: params.hasAudio ? 84 : 52,
      });
    }

    const summaryBase = params.hasAudio ? 84 : 52;
    const summarySpan = params.hasAudio ? 13 : 44;
    let slideSummaries: SlideSummary[] = [];
    let overview = '';
    let summariesFailed = false;

    const generateSummariesAndOverview = async () => {
      const sumTask = MOCK
        ? Promise.resolve(
            mockSlideSummaries(
              analyzed,
              workingTexts.length,
              sectionMode,
              hasSlides ? undefined : workingTexts
            )
          )
        : runMeasuredStage(
            'summaries',
            'توليد ملخصات السلايدات/المحاور',
            () =>
              generateSlideSummaries(analyzed, workingTexts, {
                sectionMode,
                onProgress: (done, count) =>
                  setStatus(id, {
                    progress: summaryBase + Math.round((done / Math.max(1, count)) * summarySpan),
                  }),
              }),
            { trackGemini: true, note: (res) => `${res.length} ملخص` }
          );
      const ovTask = MOCK
        ? Promise.resolve(mockOverview(params.title, sectionMode))
        : runMeasuredStage(
            'overview',
            'توليد النظرة العامة للمحاضرة',
            () => generateLectureOverview(params.title, [], analyzed, sectionMode, workingTexts),
            { trackGemini: true }
          );
      return Promise.all([sumTask, ovTask]);
    };

    try {
      [slideSummaries, overview] = await generateSummariesAndOverview();
    } catch (sumErr) {
      if (!transcriptExposed) {
        // Retry once transparently before failing the whole job
        await new Promise((r) => setTimeout(r, 2500));
        [slideSummaries, overview] = await generateSummariesAndOverview();
      } else {
        try {
          console.warn(
            `[summaries-bg:${id}] retrying once after transient error:`,
            sumErr instanceof Error ? sumErr.message : sumErr
          );
          await setStatus(id, {
            stage: 'بإعادة محاولة تجهيز الملخصات تلقائياً…',
          });
          await new Promise((r) => setTimeout(r, 2500));
          [slideSummaries, overview] = await generateSummariesAndOverview();
        } catch (retryErr) {
          summariesFailed = true;
          const sumMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
          console.warn(`[summaries-bg:${id}]`, sumMsg);
          warnings.push('التفريغ جاهز ومحفوظ، لكن تعذّر استكمال الملخصات تلقائياً بسبب ضغط مؤقت.');
        }
      }
    }

    if (
      params.autoTitlePending &&
      (overview || workingTexts.some((t) => String(t || '').trim()) || analyzed.length > 0)
    ) {
      try {
        if (MOCK) {
          finalTitle =
            (overview || '')
              .split(/[.!،\n]/)[0]
              .trim()
              .slice(0, 72) || params.title;
        } else {
          finalTitle = await runMeasuredStage(
            'auto_title',
            'اقتراح عنوان المحاضرة',
            () =>
              suggestLectureTitle({
                overview,
                slideTexts: workingTexts,
                segments: analyzed,
                fallbackName: '',
                language: params.language,
              }),
            { trackGemini: true }
          );
        }
      } catch (titleErr) {
        console.warn(`[auto-title:${id}]`, titleErr instanceof Error ? titleErr.message : titleErr);
        const slideFallback = extractFirstSlideTitle(workingTexts, overview, params.language);
        if (slideFallback) {
          finalTitle = slideFallback;
          console.log(`[auto-title:${id}] used slide 1 fallback: "${slideFallback}"`);
        }
      }
    }

    const quality = computeExtractionQuality({
      hasAudio: params.hasAudio,
      hasSlides,
      duration: total,
      slideTexts: workingTexts,
      segments: analyzed,
      summaries: slideSummaries,
      retriedChunks: savedRetriedChunks,
    });
    const finalTiming = buildTimingSnapshot();

    // Preserve any user notes/edits/studyKit created while summaries ran in the background.
    let existingResult: Partial<LectureResult> = {};
    if (transcriptExposed && fs.existsSync(path.join(dir, 'result.json'))) {
      try {
        existingResult = await readJson<LectureResult>(path.join(dir, 'result.json'));
      } catch {
        existingResult = {};
      }
    }

    const result: LectureResult = {
      ...existingResult,
      duration: total,
      slideCount: finalCount,
      sectionMode,
      ...(slidesSourceType ? { slidesSourceType } : {}),
      ...(embeddedVideoCount > 0 ? { embeddedVideoCount } : {}),
      ...(embeddedAudioCount > 0 ? { embeddedAudioCount } : {}),
      hasAudio: params.hasAudio,
      hasSlides,
      ...(overview ? { overview } : existingResult.overview ? { overview: existingResult.overview } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(slideAssets ? { slideAssets } : existingResult.slideAssets ? { slideAssets: existingResult.slideAssets } : {}),
      segments: Array.isArray(existingResult.segments) && existingResult.segments.length > 0 ? existingResult.segments : analyzed,
      slideSummaries,
      quality,
      summariesStatus: summariesFailed ? 'failed' : 'done',
      timing: finalTiming,
    };
    await writeJsonAtomic(path.join(dir, 'result.json'), result);
    await Promise.all([
      fsp.rm(path.join(dir, 'transcript.json'), { force: true }).catch(() => {}),
      fsp.rm(path.join(dir, 'analyzed.json'), { force: true }).catch(() => {}),
      fsp.rm(path.join(dir, 'retriedChunks.json'), { force: true }).catch(() => {}),
    ]);

    console.log(
      `[timing:${id}] totalMs=${finalTiming.totalMs} transcriptReadyMs=${finalTiming.transcriptReadyMs ?? 'na'} driveUploadMs=${finalTiming.driveUploadMs ?? 'na'} chunks=${finalTiming.chunks.length} retries=${finalTiming.totalRetries} r429=${finalTiming.total429} timeouts=${finalTiming.totalTimeouts} models=${finalTiming.modelsUsed.join(',') || 'none'} p2=${finalTiming.terminologyPass2Lines ?? 'na'}/${finalTiming.terminologyTotalLines ?? 'na'}`
    );

    await setStatus(id, {
      status: 'done',
      summariesStatus: summariesFailed ? 'failed' : 'done',
      title: finalTitle,
      autoTitlePending: false,
      stage: summariesFailed ? 'التفريغ جاهز (تعذّرت الملخصات مؤقتاً)' : 'جاهزة',
      progress: 100,
      slideCount: finalCount,
      sectionMode,
      ...(slidesSourceType ? { slidesSourceType } : {}),
      ...(embeddedVideoCount > 0 ? { embeddedVideoCount } : {}),
      ...(embeddedAudioCount > 0 ? { embeddedAudioCount } : {}),
      hasAudio: params.hasAudio,
      hasSlides,
      hasTranscript: result.segments.length > 0,
      importantCount: result.segments.filter((s) => s.important).length,
      hasSummaries: slideSummaries.length > 0,
      timing: finalTiming,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (params.signal?.aborted || message === '__JOB_ABORTED__') {
      console.warn(`[lecture:${id}] aborted by watchdog`);
      return;
    }
    console.error(`[lecture:${id}]`, message);
    if (transcriptExposed) {
      await setStatus(id, {
        status: 'done',
        summariesStatus: 'failed',
        stage: 'التفريغ جاهز (تعذّرت الملخصات مؤقتاً)',
        timing: buildTimingSnapshot(),
      });
    } else {
      const isQuotaErr = /429|حد الاستخدام|الحد الأقصى|quota/i.test(message);
      await setStatus(id, {
        status: 'failed',
        error: message,
        ...(!isQuotaErr ? { rateLimitWaitUntil: null, rateLimitModel: undefined } : {}),
        timing: buildTimingSnapshot(),
      });
    }
  } finally {
    await Promise.all([
      params.mediaPath ? fsp.rm(params.mediaPath, { force: true }).catch(() => {}) : Promise.resolve(),
      fsp.rm(clean, { force: true }).catch(() => {}),
    ]);
  }
}

// ---- API Routes ------------------------------------------------------------------
app.get('/api/config', (_req, res) => {
  res.json({
    requiresCode: false,
    mock: MOCK,
    cloudAuth: CLOUD_AUTH_ENABLED,
  });
});

app.get('/api/courses', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const [stored, lectures] = await Promise.all([
    readUserCourses(user.uid),
    listLecturesForUser(user.uid),
  ]);
  const set = new Set<string>([DEFAULT_COURSE, ...stored]);
  for (const l of lectures) {
    if (l.course) set.add(l.course);
  }
  res.json([...set]);
});

app.post('/api/courses', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const rawName = String(req.body?.name || '').trim();
  if (!rawName) {
    res.status(400).json({ error: 'اكتب اسم المادة' });
    return;
  }
  const name = normalizeCourse(rawName);
  const folderId = String(req.body?.folderId || '').trim();
  const courses = await addUserCourse(user.uid, name);
  let folderMap: Record<string, string> | undefined;
  if (folderId && name !== DEFAULT_COURSE) {
    if (!isValidFolderId(folderId)) {
      res.status(400).json({ error: 'معرّف المجلد غير صالح' });
      return;
    }
    const existingFolders = await readUserCourseFolders(user.uid);
    if (existingFolders.some((f) => f.id === folderId)) {
      folderMap = await setUserCourseFolder(user.uid, name, folderId);
    }
  }
  res.json({
    name,
    courses: [DEFAULT_COURSE, ...courses.filter((c) => c !== DEFAULT_COURSE)],
    ...(folderMap ? { folderMap } : {}),
  });
});

app.patch('/api/courses', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const oldName = normalizeCourse(req.body?.oldName);
  const rawNewName = String(req.body?.newName || '').trim();
  if (!oldName || oldName === DEFAULT_COURSE) {
    res.status(400).json({ error: 'مينفعش تعدّل اسم تصنيف عام' });
    return;
  }
  if (!rawNewName) {
    res.status(400).json({ error: 'اكتب اسم المادة الجديد' });
    return;
  }
  const newName = normalizeCourse(rawNewName);
  if (newName === DEFAULT_COURSE) {
    res.status(400).json({ error: 'اختار اسم مختلف عن «عام»' });
    return;
  }
  if (oldName === newName) {
    const [courses, folderMap] = await Promise.all([
      readUserCourses(user.uid),
      readUserCourseFolderMap(user.uid),
    ]);
    res.json({
      ok: true,
      oldName,
      newName,
      courses: [DEFAULT_COURSE, ...courses.filter((c) => c !== DEFAULT_COURSE)],
      folderMap,
    });
    return;
  }

  const [storedCourses, lectures] = await Promise.all([
    readUserCourses(user.uid),
    listLecturesForUser(user.uid),
  ]);
  const existingSet = new Set([
    ...storedCourses,
    ...lectures.map((l) => normalizeCourse(l.course)),
  ]);
  const conflict = [...existingSet].find(
    (c) => c !== oldName && c.toLowerCase() === newName.toLowerCase()
  );
  if (conflict) {
    res.status(409).json({ error: 'في مادة تانية بنفس الاسم ده.' });
    return;
  }

  const { courses, folderMap } = await renameUserCourse(user.uid, oldName, newName);
  for (const l of lectures) {
    if (normalizeCourse(l.course) === oldName) {
      await setStatus(l.id, { course: newName });
    }
  }
  res.json({ ok: true, oldName, newName, courses, folderMap });
});

app.patch('/api/courses/folder', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const name = normalizeCourse(req.body?.name);
  if (!name || name === DEFAULT_COURSE) {
    res.status(400).json({ error: 'اختار مادة صالحة لنقلها للمجلد' });
    return;
  }
  const folderId = String(req.body?.folderId || '').trim();
  if (folderId) {
    if (!isValidFolderId(folderId)) {
      res.status(400).json({ error: 'معرّف المجلد غير صالح' });
      return;
    }
    const folders = await readUserCourseFolders(user.uid);
    if (!folders.some((f) => f.id === folderId)) {
      res.status(404).json({ error: 'المجلد ده مش موجود' });
      return;
    }
  }
  await addUserCourse(user.uid, name);
  const folderMap = await setUserCourseFolder(user.uid, name, folderId);
  res.json({ ok: true, name, folderId, folderMap });
});

app.delete('/api/courses', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const name = normalizeCourse(req.query.name);
  if (name === DEFAULT_COURSE) {
    res.status(400).json({ error: 'مينفعش تمسح تصنيف عام' });
    return;
  }
  await deleteUserCourse(user.uid, name);
  const lectures = await listLecturesForUser(user.uid);
  for (const l of lectures) {
    if (l.course === name) {
      await setStatus(l.id, { course: DEFAULT_COURSE });
    }
  }
  res.json({ ok: true });
});

app.get('/api/course-folders', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const [folders, folderMap] = await Promise.all([
    readUserCourseFolders(user.uid),
    readUserCourseFolderMap(user.uid),
  ]);
  res.json({ folders, folderMap });
});

app.post('/api/course-folders', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const name = normalizeFolderName(req.body?.name);
  if (!name) {
    res.status(400).json({ error: 'اكتب اسم المجلد الأول' });
    return;
  }
  const explicitId = String(req.body?.id || '').trim();
  const { folder, folders } = await saveUserCourseFolder(user.uid, name, explicitId || undefined);
  res.json({ folder, folders });
});

app.patch('/api/course-folders/:folderId', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const folderId = String(req.params.folderId || '').trim();
  if (!isValidFolderId(folderId)) {
    res.status(400).json({ error: 'معرّف المجلد غير صالح' });
    return;
  }
  const name = normalizeFolderName(req.body?.name);
  if (!name) {
    res.status(400).json({ error: 'اكتب اسم المجلد الجديد' });
    return;
  }
  let folders = await renameUserCourseFolder(user.uid, folderId, name);
  if (!folders) {
    // Self-heal server JSON cache if the folder still exists in Firestore after a container restart.
    const saved = await saveUserCourseFolder(user.uid, name, folderId);
    folders = saved.folders;
  }
  res.json({ ok: true, folders });
});

app.delete('/api/course-folders/:folderId', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const folderId = String(req.params.folderId || '').trim();
  if (!isValidFolderId(folderId)) {
    res.status(400).json({ error: 'معرّف المجلد غير صالح' });
    return;
  }
  await deleteUserCourseFolder(user.uid, folderId);
  // Clear direct folderId on lectures referencing the deleted folder without deleting them.
  const userLectures = await listLecturesForUser(user.uid);
  for (const lec of userLectures) {
    if (lec.folderId === folderId) {
      await setStatus(lec.id, { folderId: '' });
    }
  }
  const [folders, folderMap] = await Promise.all([
    readUserCourseFolders(user.uid),
    readUserCourseFolderMap(user.uid),
  ]);
  res.json({ ok: true, folders, folderMap });
});

app.get('/api/search', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;

  const q = String(req.query.q || '').trim().toLowerCase();
  const courseFilter = String(req.query.course || '').trim();
  if (q.length < 2) {
    res.json([]);
    return;
  }

  const lectures = await listLecturesForUser(user.uid);
  const hits: SearchHit[] = [];
  const MAX_HITS = 60;

  for (const lec of lectures) {
    if (courseFilter && courseFilter !== '__all__' && lec.course !== courseFilter) continue;
    const course = lec.course || DEFAULT_COURSE;

    if (lec.title.toLowerCase().includes(q) || course.toLowerCase().includes(q)) {
      hits.push({
        lectureId: lec.id,
        lectureTitle: lec.title,
        course,
        source: 'title',
        text: lec.title,
      });
      if (hits.length >= MAX_HITS) break;
    }

    if (lec.status !== 'done') continue;
    let result: LectureResult | null = null;
    try {
      result = await readJson<LectureResult>(path.join(LECTURES_DIR, lec.id, 'result.json'));
    } catch {
      continue;
    }

    let perLectureCount = 0;
    const MAX_PER_LECTURE = 6;

    for (const sum of result.slideSummaries || []) {
      if (perLectureCount >= MAX_PER_LECTURE || hits.length >= MAX_HITS) break;
      const matchedBullet =
        sum.bullets.find((b) => b.toLowerCase().includes(q)) ||
        (sum.title && sum.title.toLowerCase().includes(q) ? sum.title : null);
      if (matchedBullet) {
        const firstSeg = result.segments.find((s) => s.slide === sum.slide);
        hits.push({
          lectureId: lec.id,
          lectureTitle: lec.title,
          course,
          source: 'summary',
          slide: sum.slide,
          sectionMode: result.sectionMode,
          start: firstSeg?.start,
          text: matchedBullet,
        });
        perLectureCount++;
      }
    }

    for (const seg of result.segments || []) {
      if (perLectureCount >= MAX_PER_LECTURE || hits.length >= MAX_HITS) break;
      if (seg.text.toLowerCase().includes(q)) {
        hits.push({
          lectureId: lec.id,
          lectureTitle: lec.title,
          course,
          source: 'transcript',
          slide: seg.slide,
          sectionMode: result.sectionMode,
          start: seg.start,
          text: seg.text,
          important: seg.important,
        });
        perLectureCount++;
      }
    }
    if (hits.length >= MAX_HITS) break;
  }

  res.json(hits);
});

interface IncomingCheckpointChunks {
  chunkCount?: number;
  segmentsByIndex: Record<string, TranscriptSegment[]>;
}

function sanitizeCheckpointChunksInput(raw: unknown): IncomingCheckpointChunks | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { chunkCount?: unknown; segmentsByIndex?: unknown };
  if (!obj.segmentsByIndex || typeof obj.segmentsByIndex !== 'object') return null;
  const clean: Record<string, TranscriptSegment[]> = {};
  let accepted = 0;
  for (const [k, v] of Object.entries(obj.segmentsByIndex as Record<string, unknown>)) {
    if (!/^\d{1,3}$/.test(k)) continue;
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx < 0 || idx > 199 || !Array.isArray(v)) continue;
    const segs: TranscriptSegment[] = [];
    for (const rawSeg of v.slice(0, 150)) {
      if (!rawSeg || typeof rawSeg !== 'object') continue;
      const rs = rawSeg as { start?: unknown; end?: unknown; text?: unknown; low?: unknown };
      const text = String(rs.text || '').trim().slice(0, 1200);
      if (!text) continue;
      const start = Number.isFinite(Number(rs.start)) ? Math.max(0, Number(rs.start)) : 0;
      const end = Number.isFinite(Number(rs.end)) ? Math.max(start, Number(rs.end)) : start;
      segs.push({ start, end, text, ...(rs.low ? { low: true } : {}) });
    }
    if (segs.length > 0 || v.length === 0) {
      clean[String(idx)] = segs;
      accepted += 1;
    }
  }
  if (accepted === 0) return null;
  const rawCount = Number(obj.chunkCount);
  const chunkCount =
    Number.isInteger(rawCount) && rawCount > 0 && rawCount <= 200 ? rawCount : undefined;
  return { ...(chunkCount ? { chunkCount } : {}), segmentsByIndex: clean };
}

async function mergeChunksCacheAtomic(
  dir: string,
  incoming: IncomingCheckpointChunks
): Promise<{ chunkCount: number; doneCount: number; firstMissingIndex: number }> {
  const cacheFile = path.join(dir, 'chunksCache.json');
  let existingCount = 0;
  const merged: Record<string, TranscriptSegment[]> = {};
  if (fs.existsSync(cacheFile)) {
    try {
      const cur = await readJson<{
        chunkCount?: number;
        segmentsByIndex?: Record<string, TranscriptSegment[]>;
      }>(cacheFile);
      if (typeof cur.chunkCount === 'number' && cur.chunkCount > 0) {
        existingCount = cur.chunkCount;
      }
      if (cur.segmentsByIndex && typeof cur.segmentsByIndex === 'object') {
        for (const [k, v] of Object.entries(cur.segmentsByIndex)) {
          if (/^\d{1,3}$/.test(k) && Array.isArray(v)) merged[k] = v;
        }
      }
    } catch {
      // ignore corrupted partial cache
    }
  }
  for (const [k, v] of Object.entries(incoming.segmentsByIndex)) {
    // Preserve any existing chunk already on disk; only fill missing indices.
    if (!merged[k]) merged[k] = v;
  }
  const chunkCount = incoming.chunkCount || existingCount || 0;
  await writeJsonAtomic(cacheFile, {
    ...(chunkCount > 0 ? { chunkCount } : {}),
    segmentsByIndex: merged,
  });
  const doneIndices = Object.keys(merged)
    .map((k) => Number(k))
    .filter((n) => Number.isInteger(n) && n >= 0)
    .sort((a, b) => a - b);
  let firstMissingIndex = 0;
  const doneSet = new Set(doneIndices);
  while (doneSet.has(firstMissingIndex)) firstMissingIndex += 1;
  return { chunkCount, doneCount: doneIndices.length, firstMissingIndex };
}

async function finalizeAndQueueLecture(params: {
  ownerUid: string;
  rawTitle: unknown;
  rawCourse: unknown;
  rawLanguage: unknown;
  mediaSourcePath?: string;
  mediaOriginalName?: string;
  mediaMime?: string;
  slidesSourcePath?: string;
  slidesOriginalName?: string;
  slidesMime?: string;
  slideTextsInput: unknown;
  extractVideoSlides?: boolean;
  requestedLectureId?: string;
  driveUploadMs?: number;
  checkpointChunks?: IncomingCheckpointChunks | null;
}): Promise<string> {
  if (!MOCK && !process.env.GEMINI_API_KEY) {
    throw Object.assign(
      new Error('مفتاح Gemini مش متظبّط. ضيف GEMINI_API_KEY من قائمة Settings > Secrets.'),
      { status: 500 }
    );
  }
  const hasAudio = Boolean(params.mediaSourcePath);
  const hasSlides = Boolean(params.slidesSourcePath);
  if (!hasAudio && !hasSlides) {
    throw Object.assign(
      new Error('ارفع ملف تسجيل (صوت أو فيديو) أو ملف PDF / PowerPoint على الأقل'),
      { status: 400 }
    );
  }
  const rawTitleClean = String(params.rawTitle || '').trim().slice(0, 120);
  const autoTitlePending = isFilenameOrPlaceholderTitle(rawTitleClean, [
    params.slidesOriginalName,
    params.mediaOriginalName,
  ]);
  const requiredTitle = autoTitlePending
    ? deriveFallbackTitle(params.slidesOriginalName || params.mediaOriginalName)
    : rawTitleClean;

  let normalizedSlides: string[] = [];
  let slidesSourceType: SlidesSourceType | undefined;
  let slidesFilePath: string | undefined;
  let slidesOriginalName: string | undefined;

  let id: string;
  if (params.requestedLectureId !== undefined) {
    const candidate = String(params.requestedLectureId).trim().toLowerCase();
    if (!/^[a-f0-9]{12}$/.test(candidate)) {
      throw Object.assign(new Error('معرّف المحاضرة غير صالح.'), { status: 400 });
    }
    if (fs.existsSync(statusPath(candidate))) {
      throw Object.assign(new Error('معرّف المحاضرة مستخدم بالفعل.'), { status: 409 });
    }
    id = candidate;
  } else {
    id = crypto.randomBytes(6).toString('hex');
  }
  const dir = path.join(LECTURES_DIR, id);
  await fsp.mkdir(dir, { recursive: true });

  try {
    if (hasSlides && params.slidesSourcePath) {
      slidesOriginalName = String(params.slidesOriginalName || 'slides').trim();
      const ext = path.extname(slidesOriginalName).toLowerCase();
      const isPptByNameOrMime =
        isPresentationFilename(slidesOriginalName) || isPresentationMime(params.slidesMime);
      const magicPpt = !isPptByNameOrMime
        ? await detectPresentationMagic(params.slidesSourcePath)
        : null;
      if (isPptByNameOrMime || magicPpt) {
        slidesSourceType =
          OPENXML_PPT_EXTS.has(ext) ||
          (magicPpt === 'pptx' && !LEGACY_PPT_EXTS.has(ext)) ||
          String(params.slidesMime || '').toLowerCase().includes('openxmlformats')
            ? 'pptx'
            : 'ppt';
        const safeExt =
          OPENXML_PPT_EXTS.has(ext) || LEGACY_PPT_EXTS.has(ext)
            ? ext
            : slidesSourceType === 'pptx'
            ? '.pptx'
            : '.ppt';
        slidesFilePath = path.join(dir, `slides${safeExt}`);
        await fsp.rename(params.slidesSourcePath, slidesFilePath);
      } else {
        slidesSourceType = 'pdf';
        const slideTexts = params.slideTextsInput;
        if (!Array.isArray(slideTexts) || !slideTexts.length || slideTexts.length > 600) {
          throw Object.assign(
            new Error('ما قدرتش أقرا السلايدات، اتأكد إنه ملف PDF سليم'),
            { status: 400 }
          );
        }
        normalizedSlides = slideTexts.map((t) => String(t || ''));
        await fsp.rename(params.slidesSourcePath, path.join(dir, 'slides.pdf'));
        await writeJsonAtomic(path.join(dir, 'slideTexts.json'), normalizedSlides);
      }
    }

    let mediaPath: string | undefined;
    if (hasAudio && params.mediaSourcePath) {
      // Preserve real file extension on first upload so ffprobe/ffmpeg demuxers & slide extraction match reprocess-video.
      const mediaExt = resolveMediaExtension(params.mediaOriginalName, params.mediaMime);
      mediaPath = path.join(dir, `upload${mediaExt}`);
      try {
        await fsp.rename(params.mediaSourcePath, mediaPath);
      } catch {
        await fsp.copyFile(params.mediaSourcePath, mediaPath);
        await fsp.rm(params.mediaSourcePath, { force: true }).catch(() => {});
      }
    }

    const title = requiredTitle;
    const course = normalizeCourse(params.rawCourse);
    if (course !== DEFAULT_COURSE) {
      await addUserCourse(params.ownerUid, course);
    }
    const rawLang = String(params.rawLanguage || 'auto');
    const language: LectureLanguage = rawLang === 'ar' || rawLang === 'en' ? rawLang : 'auto';
    const isInitialVideoExtract =
      !hasSlides &&
      hasAudio &&
      params.extractVideoSlides !== false &&
      isLikelyVideoMedia(params.mediaOriginalName, params.mediaMime);
    const sectionMode: SectionMode = hasSlides || isInitialVideoExtract ? 'slides' : 'topics';
    const initialSlidesSourceType: SlidesSourceType | undefined =
      slidesSourceType || (isInitialVideoExtract ? 'video' : undefined);

    const meta: LectureMeta = {
      id,
      title,
      course,
      ownerUid: params.ownerUid,
      status: 'processing',
      stage: isInitialVideoExtract ? 'بجهّز الفيديو لاستخراج السلايدات والتفريغ' : 'في الانتظار',
      progress: 2,
      startedAt: new Date().toISOString(),
      elapsedSec: 0,
      etaSec: null,
      etaLabel: 'بحسب الوقت الفعلي…',
      ...(autoTitlePending ? { autoTitlePending: true } : {}),
      createdAt: new Date().toISOString(),
      slideCount: hasSlides ? normalizedSlides.length : 0,
      sectionMode,
      ...(initialSlidesSourceType ? { slidesSourceType: initialSlidesSourceType } : {}),
      hasAudio,
      hasSlides,
      language,
      ...(typeof params.driveUploadMs === 'number' && params.driveUploadMs >= 0
        ? { driveUploadMs: Math.round(params.driveUploadMs) }
        : {}),
      ...(MOCK ? { demo: true } : {}),
    };
    if (params.checkpointChunks) {
      const seeded = await mergeChunksCacheAtomic(dir, params.checkpointChunks).catch(() => null);
      if (seeded && seeded.doneCount > 0) {
        meta.chunksDone = seeded.doneCount;
        if (seeded.chunkCount > 0) meta.chunksTotal = seeded.chunkCount;
        meta.stage = `بكمل التفريغ (${seeded.doneCount} جزء محفوظ من السحابة)`;
      }
    }
    await setStatus(id, meta);

    enqueueLecture(id, (signal) =>
      processLecture(id, {
        title,
        mediaPath,
        mediaOriginalName: params.mediaOriginalName,
        mediaMime: params.mediaMime,
        slidesFilePath,
        slidesOriginalName,
        slidesSourceType,
        language,
        slideTexts: normalizedSlides,
        hasAudio,
        hasSlides,
        extractVideoSlides: params.extractVideoSlides !== false,
        autoTitlePending,
        driveUploadMs: params.driveUploadMs,
        signal,
      })
    );
    return id;
  } catch (e) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

function isAllowedSlidesSpec(name: string, mimetype: string): boolean {
  const ext = path.extname(String(name || '').trim()).toLowerCase();
  return (
    mimetype === 'application/pdf' ||
    isPresentationMime(mimetype) ||
    ALLOWED_SLIDES_EXTS.has(ext)
  );
}

function isAllowedMediaSpec(name: string, mimetype: string): boolean {
  const ext = path.extname(String(name || '').trim()).toLowerCase();
  return (
    mimetype.startsWith('audio/') ||
    mimetype.startsWith('video/') ||
    ALLOWED_MEDIA_EXTS.has(ext)
  );
}

app.post('/api/uploads/init', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  try {
    const rawTitle = String(req.body?.title || '').trim().slice(0, 120);

    const rawMedia = req.body?.media as { name?: unknown; size?: unknown; type?: unknown } | undefined;
    const rawSlides = req.body?.slides as { name?: unknown; size?: unknown; type?: unknown } | undefined;

    if (!rawMedia && !rawSlides) {
      res.status(400).json({ error: 'ارفع ملف تسجيل (صوت أو فيديو) أو ملف PDF / PowerPoint على الأقل' });
      return;
    }

    let mediaSpec: { name: string; size: number; type: string } | undefined;
    if (rawMedia) {
      const name = String(rawMedia.name || 'recording').trim().slice(0, 240);
      const size = Number(rawMedia.size);
      const type = String(rawMedia.type || '').trim().toLowerCase().slice(0, 120);
      if (!Number.isFinite(size) || size <= 0 || size > MAX_MEDIA_UPLOAD_BYTES) {
        res.status(400).json({ error: 'حجم ملف التسجيل غير صالح أو أكبر من 1.5 GB.' });
        return;
      }
      if (!isAllowedMediaSpec(name, type)) {
        res.status(400).json({ error: 'صيغة ملف التسجيل غير مدعومة (ارفع صوت أو فيديو).' });
        return;
      }
      mediaSpec = { name, size: Math.floor(size), type };
    }

    let slidesSpec: { name: string; size: number; type: string } | undefined;
    if (rawSlides) {
      const name = String(rawSlides.name || 'slides').trim().slice(0, 240);
      const size = Number(rawSlides.size);
      const type = String(rawSlides.type || '').trim().toLowerCase().slice(0, 180);
      if (!Number.isFinite(size) || size <= 0 || size > MAX_SLIDES_UPLOAD_BYTES) {
        res.status(400).json({ error: 'حجم ملف الشرح غير صالح أو أكبر من 1 GB.' });
        return;
      }
      if (!isAllowedSlidesSpec(name, type)) {
        res.status(400).json({
          error: 'ملف الشرح لازم يكون PDF أو PowerPoint (PPTX, PPSX, POTX, PPTM, PPSM, POTM, PPT, PPS, POT).',
        });
        return;
      }
      slidesSpec = { name, size: Math.floor(size), type };
    }

    let slideTexts: string[] = [];
    if (Array.isArray(req.body?.slideTexts)) {
      if (req.body.slideTexts.length > 600) {
        res.status(400).json({ error: 'عدد السلايدات أكبر من الحد المسموح (600 سلايد).' });
        return;
      }
      slideTexts = req.body.slideTexts.map((t: unknown) => String(t || ''));
    }

    let requestedLectureId: string | undefined;
    if (req.body?.lectureId !== undefined && req.body?.lectureId !== null && String(req.body.lectureId).trim() !== '') {
      const candidate = String(req.body.lectureId).trim().toLowerCase();
      if (!/^[a-f0-9]{12}$/.test(candidate)) {
        res.status(400).json({ error: 'معرّف المحاضرة غير صالح.' });
        return;
      }
      if (fs.existsSync(statusPath(candidate))) {
        res.status(409).json({ error: 'معرّف المحاضرة مستخدم بالفعل.' });
        return;
      }
      requestedLectureId = candidate;
    }

    const rawDriveUploadMs = req.body?.driveUploadMs;
    const driveUploadMs =
      typeof rawDriveUploadMs === 'number' &&
      Number.isFinite(rawDriveUploadMs) &&
      rawDriveUploadMs >= 0 &&
      rawDriveUploadMs <= 3600000
        ? Math.round(rawDriveUploadMs)
        : undefined;

    const rawLang = String(req.body?.language || 'auto');
    const language: LectureLanguage = rawLang === 'ar' || rawLang === 'en' ? rawLang : 'auto';
    const session = await uploadManager.createSession({
      ownerUid: user.uid,
      title: String(req.body?.title || '').trim().slice(0, 120),
      course: normalizeCourse(req.body?.course),
      language,
      slideTexts,
      extractVideoSlides: req.body?.extractVideoSlides !== false,
      lectureId: requestedLectureId,
      driveUploadMs,
      media: mediaSpec,
      slides: slidesSpec,
    });
    res.json({ uploadId: session.id, chunkSize: session.chunkSize });
  } catch (e) {
    const errObj = e as { status?: number; message?: string };
    res.status(errObj.status || 500).json({ error: errObj.message || 'تعذر بدء رفع الملفات.' });
  }
});

app.put(
  '/api/uploads/:uploadId/chunk',
  express.raw({ type: 'application/octet-stream', limit: '12mb' }),
  async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    const session = uploadManager.getOwnedSession(req.params.uploadId, user.uid);
    if (!session) {
      res.status(404).json({ error: 'جلسة الرفع غير موجودة أو انتهت صلاحيتها.' });
      return;
    }
    const kind = String(req.query.kind || '');
    if (kind !== 'media' && kind !== 'slides') {
      res.status(400).json({ error: 'نوع الجزء غير صالح.' });
      return;
    }
    const index = Number(req.query.index);
    if (!Buffer.isBuffer(req.body)) {
      res.status(400).json({ error: 'بيانات الجزء غير صالحة.' });
      return;
    }
    try {
      const progress = await uploadManager.writeChunk(session, kind, index, req.body);
      res.json({ ok: true, ...progress });
    } catch (e) {
      const errObj = e as { status?: number; message?: string };
      res.status(errObj.status || 500).json({ error: errObj.message || 'فشل حفظ جزء الملف.' });
    }
  }
);

app.post('/api/uploads/:uploadId/complete', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const session = uploadManager.getOwnedSession(req.params.uploadId, user.uid);
  if (!session) {
    res.status(404).json({ error: 'جلسة الرفع غير موجودة أو انتهت صلاحيتها.' });
    return;
  }
  if (session.completing) {
    res.status(409).json({ error: 'جاري تأكيد الرفع بالفعل.' });
    return;
  }
  session.completing = true;
  try {
    await uploadManager.validateComplete(session);
    const id = await finalizeAndQueueLecture({
      ownerUid: user.uid,
      rawTitle: session.title,
      rawCourse: session.course,
      rawLanguage: session.language,
      mediaSourcePath: session.media?.filePath,
      mediaOriginalName: session.media?.name,
      mediaMime: session.media?.type,
      slidesSourcePath: session.slides?.filePath,
      slidesOriginalName: session.slides?.name,
      slidesMime: session.slides?.type,
      slideTextsInput: session.slideTexts,
      extractVideoSlides: session.extractVideoSlides !== false,
      requestedLectureId: session.lectureId,
      driveUploadMs: session.driveUploadMs,
      checkpointChunks: sanitizeCheckpointChunksInput(req.body?.checkpointChunks),
    });
    await uploadManager.removeSession(session.id);
    res.json({ id });
  } catch (e) {
    session.completing = false;
    const errObj = e as { status?: number; message?: string };
    res.status(errObj.status || 500).json({ error: errObj.message || 'فشل إتمام رفع الملفات.' });
  }
});

app.post('/api/uploads/:uploadId/attach-audio/:id', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const dir = safeLectureDir(req.params.id);
  if (!dir || !fs.existsSync(statusPath(req.params.id))) {
    res.status(404).json({ error: 'المحاضرة مش موجودة.' });
    return;
  }
  const meta = await readJson<LectureMeta>(statusPath(req.params.id));
  if (!canAccessLecture(meta, user)) {
    res.status(404).json({ error: 'المحاضرة مش موجودة.' });
    return;
  }
  const session = uploadManager.getOwnedSession(req.params.uploadId, user.uid);
  if (!session || !session.media) {
    res.status(404).json({ error: 'جلسة رفع الصوت غير موجودة أو انتهت صلاحيتها.' });
    return;
  }
  if (session.completing) {
    res.status(409).json({ error: 'جاري إرفاق الملف بالفعل.' });
    return;
  }
  session.completing = true;
  try {
    await uploadManager.validateComplete(session);
    const outAudio = path.join(dir, 'audio.mp3');
    const tmpAudio = path.join(dir, `audio.${crypto.randomBytes(3).toString('hex')}.tmp.mp3`);
    try {
      await toSpeechMp3(session.media.filePath, tmpAudio);
      await fsp.rename(tmpAudio, outAudio);
    } catch (convErr) {
      await fsp.rm(tmpAudio, { force: true }).catch(() => {});
      throw convErr;
    }
    const dur = await duration(outAudio).catch(() => 0);

    const resultPath = path.join(dir, 'result.json');
    if (fs.existsSync(resultPath)) {
      const result = await readJson<LectureResult>(resultPath);
      result.hasAudio = true;
      if (dur > 0) result.duration = dur;
      await writeJsonAtomic(resultPath, result);
    }
    await setStatus(req.params.id, { hasAudio: true });
    await uploadManager.removeSession(session.id);
    res.json({ ok: true, duration: dur });
  } catch (e) {
    session.completing = false;
    const errObj = e as { status?: number; message?: string };
    res.status(errObj.status || 500).json({ error: errObj.message || 'فشل إرفاق ملف الصوت.' });
  }
});

app.post('/api/uploads/:uploadId/reprocess-video/:id', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const id = String(req.params.id || '').trim();
  const dir = safeLectureDir(id);
  if (!dir) {
    res.status(400).json({ error: 'رقم المحاضرة غير صالح.' });
    return;
  }
  const session = uploadManager.getOwnedSession(req.params.uploadId, user.uid);
  if (!session || !session.media) {
    res.status(404).json({ error: 'جلسة رفع الفيديو غير موجودة أو انتهت صلاحيتها.' });
    return;
  }
  if (session.completing) {
    res.status(409).json({ error: 'جاري معالجة الملف بالفعل.' });
    return;
  }
  session.completing = true;
  try {
    let existingMeta: LectureMeta | null = null;
    if (fs.existsSync(statusPath(id))) {
      existingMeta = await readJson<LectureMeta>(statusPath(id));
      if (!canAccessLecture(existingMeta, user)) {
        session.completing = false;
        res.status(404).json({ error: 'المحاضرة مش موجودة.' });
        return;
      }
      if (existingMeta.status === 'processing') {
        session.completing = false;
        res.status(409).json({ error: 'المحاضرة قيد المعالجة بالفعل.' });
        return;
      }
    }

    await uploadManager.validateComplete(session);
    await fsp.mkdir(dir, { recursive: true });

    const title = String(req.body?.title || existingMeta?.title || 'محاضرة').trim().slice(0, 120);
    const course = normalizeCourse(req.body?.course || existingMeta?.course);
    const rawLang = String(req.body?.language || existingMeta?.language || 'auto');
    const language: LectureLanguage = rawLang === 'ar' || rawLang === 'en' ? rawLang : 'auto';

    // Remove old derived artifacts while preserving meta.json fields (folderId, sortOrder, createdAt) and notes.json.
    await Promise.all([
      fsp.rm(path.join(dir, 'media'), { recursive: true, force: true }).catch(() => {}),
      fsp.rm(path.join(dir, 'chunks'), { recursive: true, force: true }).catch(() => {}),
      fsp.rm(path.join(dir, 'audio.mp3'), { force: true }).catch(() => {}),
      fsp.rm(path.join(dir, 'clean.mp3'), { force: true }).catch(() => {}),
      fsp.rm(path.join(dir, 'chunks.json'), { force: true }).catch(() => {}),
      fsp.rm(path.join(dir, 'transcript.json'), { force: true }).catch(() => {}),
      fsp.rm(path.join(dir, 'analyzed.json'), { force: true }).catch(() => {}),
      fsp.rm(path.join(dir, 'result.json'), { force: true }).catch(() => {}),
      fsp.rm(path.join(dir, 'slideAssets.json'), { force: true }).catch(() => {}),
      fsp.rm(path.join(dir, 'slideTexts.json'), { force: true }).catch(() => {}),
      fsp.rm(path.join(dir, 'videoFrames.json'), { force: true }).catch(() => {}),
      fsp.rm(path.join(dir, 'retriedChunks.json'), { force: true }).catch(() => {}),
      fsp.rm(path.join(dir, 'slides.pdf'), { force: true }).catch(() => {}),
      fsp.rm(path.join(dir, 'slides.pptx'), { force: true }).catch(() => {}),
      fsp.rm(path.join(dir, 'slides.ppt'), { force: true }).catch(() => {}),
    ]);

    const ext = resolveMediaExtension(session.media.name, session.media.type);
    const mediaPath = path.join(dir, `upload${ext === '.bin' ? '.mp4' : ext}`);
    await fsp.rm(mediaPath, { force: true }).catch(() => {});
    try {
      await fsp.rename(session.media.filePath, mediaPath);
    } catch {
      await fsp.copyFile(session.media.filePath, mediaPath);
      await fsp.rm(session.media.filePath, { force: true }).catch(() => {});
    }

    const updatedMeta: LectureMeta = {
      ...(existingMeta || {
        id,
        ownerUid: user.uid,
        createdAt: new Date().toISOString(),
      }),
      id,
      title,
      course,
      ownerUid: existingMeta?.ownerUid || user.uid,
      status: 'processing',
      stage: 'بجهّز الفيديو لاستخراج السلايدات من جديد',
      progress: 4,
      error: undefined,
      slideCount: 0,
      sectionMode: 'slides',
      slidesSourceType: 'video',
      hasAudio: true,
      hasSlides: false,
      language,
      ...(MOCK ? { demo: true } : {}),
    };
    await setStatus(id, updatedMeta);
    await uploadManager.removeSession(session.id);

    enqueueLecture(id, (signal) =>
      processLecture(id, {
        title,
        mediaPath,
        mediaOriginalName: session.media?.name,
        mediaMime: session.media?.type,
        language,
        slideTexts: [],
        hasAudio: true,
        hasSlides: false,
        extractVideoSlides: true,
        signal,
      })
    );
    res.json({ ok: true, id });
  } catch (e) {
    session.completing = false;
    const errObj = e as { status?: number; message?: string };
    res.status(errObj.status || 500).json({ error: errObj.message || 'فشل إعادة معالجة الفيديو.' });
  }
});

app.delete('/api/uploads/:uploadId', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const session = uploadManager.getOwnedSession(req.params.uploadId, user.uid);
  if (session) {
    await uploadManager.removeSession(session.id);
  }
  res.json({ ok: true });
});

app.post('/api/lectures', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;

  upload(req, res, async (err) => {
    const files = req.files as Record<string, Express.Multer.File[]> | undefined;
    const media = files?.media?.[0];
    const slides = files?.slides?.[0];
    const cleanup = () => {
      [media, slides].forEach((f) => {
        if (f?.path) {
          fsp.rm(f.path, { force: true }).catch(() => {});
        }
      });
    };

    try {
      if (err) {
        throw Object.assign(new Error('الرفع فشل: ' + err.message), { status: 400 });
      }
      let slideTexts: unknown = [];
      if (slides) {
        try {
          slideTexts = JSON.parse(req.body?.slideTexts || '[]');
        } catch {
          slideTexts = [];
        }
      }
      const id = await finalizeAndQueueLecture({
        ownerUid: user.uid,
        rawTitle: req.body?.title,
        rawCourse: req.body?.course,
        rawLanguage: req.body?.language,
        mediaSourcePath: media?.path,
        mediaOriginalName: media?.originalname,
        mediaMime: media?.mimetype,
        slidesSourcePath: slides?.path,
        slidesOriginalName: slides?.originalname,
        slidesMime: slides?.mimetype,
        slideTextsInput: slideTexts,
      });
      res.json({ id });
    } catch (e) {
      cleanup();
      const errObj = e as { status?: number; message?: string };
      res.status(errObj.status || 500).json({ error: errObj.message || 'حصل خطأ غير متوقع' });
    }
  });
});

app.get('/api/lectures', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  res.json(await listLecturesForUser(user.uid));
});

app.get('/api/lectures/:id', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;

  const dir = safeLectureDir(req.params.id);
  if (!dir) {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
    return;
  }
  try {
    const meta = await readJson<LectureDetail>(statusPath(req.params.id));
    if (!canAccessLecture(meta, user)) {
      res.status(404).json({ error: 'المحاضرة مش موجودة' });
      return;
    }
    meta.course = normalizeCourse(meta.course);
    if (meta.ownerUid) {
      const signed = createMediaToken(meta.id, meta.ownerUid);
      meta.mediaToken = signed.token;
      meta.mediaTokenExp = signed.exp;
    }
    meta.hasAudioFile = meta.hasAudio !== false && fs.existsSync(path.join(dir, 'audio.mp3'));
    if (meta.status === 'done') {
      const result = await readJson<LectureResult>(path.join(dir, 'result.json'));
      if (result.slideAssets && result.slideAssets.length > 0) {
        const mediaDir = path.join(dir, 'media');
        result.slideAssets = result.slideAssets.map((asset) => ({
          ...asset,
          ...(asset.renderedImage && mediaExists(mediaDir, asset.renderedImage)
            ? { renderedImage: asset.renderedImage }
            : { renderedImage: undefined }),
          media: (asset.media || []).filter((m) => mediaExists(mediaDir, m.filename)),
        }));
      }
      if (!result.quality) {
        let slideTextsForAudit: string[] = [];
        try {
          slideTextsForAudit = await readJson<string[]>(path.join(dir, 'slideTexts.json'));
        } catch {
          slideTextsForAudit = (result.slideAssets || []).map((a) =>
            [a.title || '', a.text || ''].filter(Boolean).join(' ')
          );
        }
        result.quality = computeExtractionQuality({
          hasAudio: result.hasAudio !== false && meta.hasAudio !== false,
          hasSlides: result.hasSlides !== false && meta.hasSlides !== false,
          duration: result.duration || 0,
          slideTexts: slideTextsForAudit,
          segments: result.segments || [],
          summaries: result.slideSummaries || [],
        });
      }
      meta.result = result;
      meta.canRetry = false;
    } else if (meta.status === 'failed') {
      const hasAudio = meta.hasAudio !== false;
      const hasSlides = meta.hasSlides !== false;
      const hasSavedDeck =
        fs.existsSync(path.join(dir, 'slideTexts.json')) ||
        [...OPENXML_PPT_EXTS, ...LEGACY_PPT_EXTS].some((ext) =>
          fs.existsSync(path.join(dir, `slides${ext}`))
        );
      meta.canRetry = hasAudio
        ? fs.existsSync(path.join(dir, 'audio.mp3')) && (!hasSlides || hasSavedDeck)
        : hasSavedDeck;
    }

    if (meta.status === 'processing' || meta.status === 'failed') {
      const cacheFile = path.join(dir, 'chunksCache.json');
      if (fs.existsSync(cacheFile)) {
        try {
          const cache = await readJson<{
            chunkCount?: number;
            segmentsByIndex?: Record<string, TranscriptSegment[]>;
          }>(cacheFile);
          let metaRanges: Array<{ offset?: number; length?: number }> = [];
          const chunksMetaFile = path.join(dir, 'chunksMeta.json');
          if (fs.existsSync(chunksMetaFile)) {
            const parsedMeta = await readJson<unknown>(chunksMetaFile).catch(() => null);
            if (Array.isArray(parsedMeta)) metaRanges = parsedMeta;
          }
          const byIdx = cache?.segmentsByIndex || {};
          const partialChunks = Object.keys(byIdx)
            .map((k) => Number(k))
            .filter((n) => Number.isInteger(n) && n >= 0)
            .sort((a, b) => a - b)
            .map((idx) => {
              const segs = Array.isArray(byIdx[String(idx)]) ? byIdx[String(idx)] : [];
              const text = segs.map((s) => String(s?.text || '').trim()).filter(Boolean).join(' ');
              const wordCount = text ? text.split(/\s+/).filter(Boolean).length : 0;
              const range = metaRanges[idx];
              const startSec =
                typeof range?.offset === 'number'
                  ? range.offset
                  : segs.length
                  ? segs[0].start || 0
                  : 0;
              const endSec =
                typeof range?.offset === 'number' && typeof range?.length === 'number'
                  ? range.offset + range.length
                  : segs.length
                  ? segs[segs.length - 1].end || startSec
                  : startSec;
              return {
                index: idx + 1,
                startSec: Number(startSec.toFixed(1)),
                endSec: Number(endSec.toFixed(1)),
                text,
                segmentCount: segs.length,
                wordCount,
              };
            })
            .filter((c) => c.wordCount > 0 || c.segmentCount > 0);
          if (partialChunks.length > 0) {
            meta.partialChunks = partialChunks;
            meta.chunksDone = Object.keys(byIdx).length;
            if (typeof cache?.chunkCount === 'number' && cache.chunkCount > 0) {
              meta.chunksTotal = cache.chunkCount;
            }
          }
        } catch {
          // ignore partial cache read error
        }
      }
    }
    res.json(meta);
  } catch {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
  }
});

app.get('/api/lectures/:id/chunks-cache', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const dir = safeLectureDir(req.params.id);
  if (!dir || !fs.existsSync(statusPath(req.params.id))) {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
    return;
  }
  try {
    const meta = await readJson<LectureMeta>(statusPath(req.params.id));
    if (!canAccessLecture(meta, user)) {
      res.status(404).json({ error: 'المحاضرة مش موجودة' });
      return;
    }
    const cacheFile = path.join(dir, 'chunksCache.json');
    if (!fs.existsSync(cacheFile)) {
      res.json({
        chunkCount: meta.chunksTotal || 0,
        segmentsByIndex: {},
        completedIndices: [],
        firstMissingIndex: 0,
      });
      return;
    }
    const rawCache = await readJson<{
      chunkCount?: number;
      segmentsByIndex?: Record<string, TranscriptSegment[]>;
    }>(cacheFile);
    const byIdx = rawCache?.segmentsByIndex || {};
    const completedIndices = Object.keys(byIdx)
      .map((k) => Number(k))
      .filter((n) => Number.isInteger(n) && n >= 0 && Array.isArray(byIdx[String(n)]))
      .sort((a, b) => a - b);
    const doneSet = new Set(completedIndices);
    let firstMissingIndex = 0;
    while (doneSet.has(firstMissingIndex)) firstMissingIndex += 1;
    res.json({
      chunkCount:
        typeof rawCache?.chunkCount === 'number' && rawCache.chunkCount > 0
          ? rawCache.chunkCount
          : meta.chunksTotal || 0,
      segmentsByIndex: byIdx,
      completedIndices,
      firstMissingIndex,
    });
  } catch {
    res.status(500).json({ error: 'تعذّر قراءة المقاطع المحفوظة.' });
  }
});

app.post('/api/lectures/:id/restore-chunks', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const dir = safeLectureDir(req.params.id);
  if (!dir || !fs.existsSync(statusPath(req.params.id))) {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
    return;
  }
  try {
    const meta = await readJson<LectureMeta>(statusPath(req.params.id));
    if (!canAccessLecture(meta, user)) {
      res.status(404).json({ error: 'المحاضرة مش موجودة' });
      return;
    }
    const incoming = sanitizeCheckpointChunksInput(req.body?.checkpointChunks ?? req.body);
    if (!incoming) {
      res.status(400).json({ error: 'لا توجد مقاطع صالحة للاسترجاع.' });
      return;
    }
    const merged = await mergeChunksCacheAtomic(dir, incoming);
    await setStatus(req.params.id, {
      chunksDone: merged.doneCount,
      ...(merged.chunkCount > 0 ? { chunksTotal: merged.chunkCount } : {}),
    });
    res.json({ ok: true, ...merged });
  } catch {
    res.status(500).json({ error: 'تعذّر استرجاع المقاطع المحفوظة.' });
  }
});

app.post('/api/lectures/:id/retry', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  if (!MOCK && !process.env.GEMINI_API_KEY) {
    res.status(500).json({
      error: 'مفتاح Gemini مش متظبّط. ضيف GEMINI_API_KEY من قائمة Settings > Secrets.',
    });
    return;
  }
  const dir = safeLectureDir(req.params.id);
  if (!dir || !fs.existsSync(statusPath(req.params.id))) {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
    return;
  }
  try {
    const meta = await readJson<LectureMeta>(statusPath(req.params.id));
    if (!canAccessLecture(meta, user)) {
      res.status(404).json({ error: 'المحاضرة مش موجودة' });
      return;
    }
    const hasAudio = meta.hasAudio !== false;
    const hasSlides = meta.hasSlides !== false;
    const audioFile = path.join(dir, 'audio.mp3');
    const textsFile = path.join(dir, 'slideTexts.json');

    const savedPpt = [...OPENXML_PPT_EXTS, ...LEGACY_PPT_EXTS]
      .map((ext) => path.join(dir, `slides${ext}`))
      .find((p) => fs.existsSync(p));

    if (hasAudio && !fs.existsSync(audioFile)) {
      res.status(400).json({
        error: 'ملف الصوت المحوّل مش متاح لإعادة المحاولة، لازم ترفع المحاضرة تاني.',
      });
      return;
    }
    if (hasSlides && !fs.existsSync(textsFile) && !savedPpt) {
      res.status(400).json({
        error: 'بيانات السلايدات مش متاحة لإعادة المحاولة، لازم ترفع المحاضرة تاني.',
      });
      return;
    }

    const incomingCkpt = sanitizeCheckpointChunksInput(req.body?.checkpointChunks);
    let restoredInfo: { chunkCount: number; doneCount: number; firstMissingIndex: number } | null = null;
    if (incomingCkpt) {
      restoredInfo = await mergeChunksCacheAtomic(dir, incomingCkpt).catch(() => null);
    }

    const slideTexts = hasSlides && fs.existsSync(textsFile) ? await readJson<string[]>(textsFile) : [];
    const language: LectureLanguage =
      meta.language === 'ar' || meta.language === 'en' ? meta.language : 'auto';
    await setStatus(req.params.id, {
      status: 'processing',
      stage:
        restoredInfo && restoredInfo.doneCount > 0
          ? `في انتظار استكمال التفريغ (${restoredInfo.doneCount} جزء محفوظ)`
          : 'في انتظار إعادة المحاولة',
      progress: 3,
      ...(restoredInfo && restoredInfo.doneCount > 0 ? { chunksDone: restoredInfo.doneCount } : {}),
      error: undefined,
    });
    enqueueLecture(req.params.id, (signal) =>
      processLecture(req.params.id, {
        title: meta.title,
        slidesFilePath: savedPpt,
        slidesOriginalName: savedPpt ? path.basename(savedPpt) : undefined,
        slidesSourceType: meta.slidesSourceType,
        language,
        slideTexts,
        hasAudio,
        hasSlides,
        reuseAudio: true,
        signal,
      })
    );
    res.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'فشل إعادة المحاولة';
    res.status(500).json({ error: message });
  }
});

app.patch('/api/lectures/reorder', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const rawOrder = req.body?.order;
  if (!Array.isArray(rawOrder) || rawOrder.length > 500) {
    res.status(400).json({ error: 'بيانات الترتيب غير صالحة' });
    return;
  }
  const updated: Array<{ id: string; sortOrder: number }> = [];
  for (const item of rawOrder) {
    const id = String((item as { id?: unknown })?.id || '').trim();
    const rawSort = Number((item as { sortOrder?: unknown })?.sortOrder);
    if (!validId(id) || !Number.isFinite(rawSort)) continue;
    const sp = statusPath(id);
    if (!fs.existsSync(sp)) continue;
    const existing = await readJson<LectureMeta>(sp);
    if (!canAccessLecture(existing, user)) continue;
    const sortOrder = Math.max(0, Math.min(1000000, Math.round(rawSort)));
    await setStatus(id, { sortOrder });
    updated.push({ id, sortOrder });
  }
  res.json({ ok: true, updated });
});

app.patch('/api/lectures/:id', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const dir = safeLectureDir(req.params.id);
  if (!dir || !fs.existsSync(statusPath(req.params.id))) {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
    return;
  }
  const existing = await readJson<LectureMeta>(statusPath(req.params.id));
  if (!canAccessLecture(existing, user)) {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
    return;
  }
  const patch: Partial<LectureMeta> = {};
  if (typeof req.body?.title === 'string' && req.body.title.trim()) {
    patch.title = req.body.title.trim().slice(0, 120);
  }
  if (typeof req.body?.course === 'string') {
    const course = normalizeCourse(req.body.course);
    patch.course = course;
    if (course !== DEFAULT_COURSE) await addUserCourse(user.uid, course);
  }
  if (typeof req.body?.folderId === 'string') {
    const nextFolderId = req.body.folderId.trim();
    if (!nextFolderId || nextFolderId === 'unfiled') {
      patch.folderId = nextFolderId;
    } else if (isValidFolderId(nextFolderId)) {
      const folders = await readUserCourseFolders(user.uid);
      if (!folders.some((f) => f.id === nextFolderId)) {
        res.status(404).json({ error: 'المجلد ده مش موجود' });
        return;
      }
      patch.folderId = nextFolderId;
    } else {
      res.status(400).json({ error: 'معرّف المجلد غير صالح' });
      return;
    }
  }
  if (typeof req.body?.sortOrder === 'number' && Number.isFinite(req.body.sortOrder)) {
    patch.sortOrder = Math.max(0, Math.min(1000000, Math.round(req.body.sortOrder)));
  }
  await setStatus(req.params.id, patch);
  const updated = await readJson<LectureMeta>(statusPath(req.params.id));
  res.json({ ...updated, course: normalizeCourse(updated.course) });
});

app.patch('/api/lectures/:id/notes', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const dir = safeLectureDir(req.params.id);
  if (!dir || !fs.existsSync(statusPath(req.params.id))) {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
    return;
  }
  const meta = await readJson<LectureMeta>(statusPath(req.params.id));
  if (!canAccessLecture(meta, user)) {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
    return;
  }
  const slide = Math.round(Number(req.body?.slide));
  if (!Number.isFinite(slide) || slide < 1 || slide > 600) {
    res.status(400).json({ error: 'رقم السلايد غير صالح.' });
    return;
  }
  const text = String(req.body?.text ?? '').slice(0, 4000);
  const resultPath = path.join(dir, 'result.json');
  if (!fs.existsSync(resultPath)) {
    res.status(400).json({ error: 'المحاضرة لسه مش جاهزة لحفظ الملاحظات.' });
    return;
  }
  const result = await readJson<LectureResult>(resultPath);
  const maxSlide = Math.max(1, result.slideCount || 600);
  if (slide > maxSlide) {
    res.status(400).json({ error: 'رقم السلايد خارج نطاق المحاضرة.' });
    return;
  }
  const notes = { ...(result.slideNotes || {}) };
  if (text.trim()) {
    notes[String(slide)] = text;
  } else {
    delete notes[String(slide)];
  }
  result.slideNotes = notes;
  await writeJsonAtomic(resultPath, result);
  res.json({ ok: true, slide, text });
});

app.patch('/api/lectures/:id/segments', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const dir = safeLectureDir(req.params.id);
  if (!dir || !fs.existsSync(statusPath(req.params.id))) {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
    return;
  }
  const meta = await readJson<LectureMeta>(statusPath(req.params.id));
  if (!canAccessLecture(meta, user)) {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
    return;
  }
  const rawUpdates = req.body?.updates;
  if (!Array.isArray(rawUpdates) || rawUpdates.length === 0 || rawUpdates.length > 500) {
    res.status(400).json({ error: 'بيانات تعديل الربط غير صالحة.' });
    return;
  }
  const resultPath = path.join(dir, 'result.json');
  if (!fs.existsSync(resultPath)) {
    res.status(400).json({ error: 'المحاضرة لسه مش جاهزة للتعديل.' });
    return;
  }
  const result = await readJson<LectureResult>(resultPath);
  const maxSlide = Math.max(1, result.slideCount || 1);
  let changed = 0;
  let importantChanged = false;
  for (const item of rawUpdates) {
    const idx = Math.round(Number(item?.index));
    if (!Number.isInteger(idx) || idx < 0 || idx >= result.segments.length) {
      continue;
    }
    const seg = result.segments[idx];
    if (item?.slide !== undefined) {
      const slide = Math.round(Number(item.slide));
      if (Number.isInteger(slide) && slide >= 1 && slide <= maxSlide && seg.slide !== slide) {
        seg.slide = slide;
        changed++;
      }
    }
    if (typeof item?.important === 'boolean') {
      const nextImp = item.important;
      if (seg.important !== nextImp) {
        seg.important = nextImp;
        if (nextImp) {
          seg.userPinned = true;
          seg.why =
            typeof item?.why === 'string' && item.why.trim()
              ? item.why.trim().slice(0, 80)
              : 'حدّدتها بنفسك';
        } else {
          delete seg.userPinned;
          delete seg.why;
        }
        importantChanged = true;
        changed++;
      }
    }
  }
  if (changed > 0) {
    await writeJsonAtomic(resultPath, result);
    if (importantChanged) {
      const importantCount = result.segments.filter((s) => s.important).length;
      await setStatus(req.params.id, { importantCount });
    }
  }
  res.json({
    ok: true,
    changed,
    importantCount: result.segments.filter((s) => s.important).length,
  });
});

app.post('/api/lectures/:id/summarize', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const dir = safeLectureDir(req.params.id);
  if (!dir) {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
    return;
  }
  try {
    const meta = await readJson<LectureMeta>(statusPath(req.params.id));
    if (!canAccessLecture(meta, user)) {
      res.status(404).json({ error: 'المحاضرة مش موجودة' });
      return;
    }
    const resultPath = path.join(dir, 'result.json');
    const result = await readJson<LectureResult>(resultPath);
    const sectionMode: SectionMode = result.sectionMode || meta.sectionMode || 'slides';
    let slideTexts: string[];
    try {
      slideTexts = await readJson<string[]>(path.join(dir, 'slideTexts.json'));
    } catch {
      slideTexts = Array.from({ length: Math.max(1, result.slideCount) }, () => '');
    }

    const [slideSummaries, overview] = await Promise.all([
      MOCK
        ? Promise.resolve(mockSlideSummaries(result.segments, slideTexts.length, sectionMode))
        : generateSlideSummaries(result.segments, slideTexts, { sectionMode }),
      result.overview
        ? Promise.resolve(result.overview)
        : MOCK
        ? Promise.resolve(mockOverview(meta.title, sectionMode))
        : generateLectureOverview(meta.title, [], result.segments, sectionMode, slideTexts),
    ]);

    result.slideSummaries = slideSummaries;
    if (overview) result.overview = overview;
    result.quality = computeExtractionQuality({
      hasAudio: result.hasAudio !== false && meta.hasAudio !== false,
      hasSlides: result.hasSlides !== false && meta.hasSlides !== false,
      duration: result.duration || 0,
      slideTexts,
      segments: result.segments || [],
      summaries: slideSummaries,
      retriedChunks: result.quality?.retriedChunks || 0,
    });
    result.summariesStatus = slideSummaries.length > 0 ? 'done' : 'failed';
    await writeJsonAtomic(resultPath, result);
    await setStatus(req.params.id, {
      hasSummaries: slideSummaries.length > 0,
      summariesStatus: slideSummaries.length > 0 ? 'done' : 'failed',
      stage: slideSummaries.length > 0 ? 'اكتملت المعالجة' : 'التفريغ جاهز (تعذّر توليد الملخصات)',
      progress: 100,
    });
    res.json({ slideSummaries, overview, quality: result.quality });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'فشل توليد الملخص';
    res.status(500).json({ error: message });
  }
});

interface CachedLectureQaDiskEntry {
  statusMtimeMs: number;
  resultMtimeMs: number;
  slideTextsMtimeMs: number;
  revision: string;
  meta: LectureMeta;
  title: string;
  courseNorm: string;
  sectionMode: SectionMode;
  slideCount: number;
  hasAudio: boolean;
  overview?: string;
  segments: AnalyzedSegment[];
  slideSummaries: SlideSummary[];
  slideTexts: string[];
}

const lectureQaDiskCache = new Map<string, CachedLectureQaDiskEntry>();
const qaResponseCache = new Map<string, { expiresAt: number; payload: unknown }>();
const QA_CACHE_TTL_MS = 10 * 60_000;
const QA_CACHE_MAX_ENTRIES = 200;

function normalizeQaCacheQuestion(q: string): string {
  return q
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function getQaCache<T>(key: string): T | null {
  const hit = qaResponseCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    qaResponseCache.delete(key);
    return null;
  }
  // Refresh insertion order for LRU eviction.
  qaResponseCache.delete(key);
  qaResponseCache.set(key, hit);
  return hit.payload as T;
}

function setQaCache(key: string, payload: unknown): void {
  if (qaResponseCache.size >= QA_CACHE_MAX_ENTRIES) {
    const oldestKey = qaResponseCache.keys().next().value;
    if (oldestKey) qaResponseCache.delete(oldestKey);
  }
  qaResponseCache.set(key, { expiresAt: Date.now() + QA_CACHE_TTL_MS, payload });
}

async function statMtimeOrZero(filePath: string): Promise<number> {
  try {
    const st = await fsp.stat(filePath);
    return st.mtimeMs;
  } catch {
    return 0;
  }
}

async function loadLectureQaFromDisk(id: string): Promise<CachedLectureQaDiskEntry | null> {
  const dir = safeLectureDir(id);
  if (!dir) return null;
  const sPath = statusPath(id);
  const rPath = path.join(dir, 'result.json');
  const tPath = path.join(dir, 'slideTexts.json');
  const [statusMtimeMs, resultMtimeMs, slideTextsMtimeMs] = await Promise.all([
    statMtimeOrZero(sPath),
    statMtimeOrZero(rPath),
    statMtimeOrZero(tPath),
  ]);
  if (!statusMtimeMs) return null;

  const cached = lectureQaDiskCache.get(id);
  if (
    cached &&
    cached.statusMtimeMs === statusMtimeMs &&
    cached.resultMtimeMs === resultMtimeMs &&
    cached.slideTextsMtimeMs === slideTextsMtimeMs
  ) {
    return cached;
  }

  try {
    const meta = await readJson<LectureMeta>(sPath);
    if (!resultMtimeMs) {
      lectureQaDiskCache.delete(id);
      return null;
    }
    const [result, rawSlideTexts] = await Promise.all([
      readJson<LectureResult>(rPath),
      slideTextsMtimeMs ? readJson<string[]>(tPath).catch(() => null) : Promise.resolve(null),
    ]);
    const slideCount = Math.max(1, result.slideCount || meta.slideCount || 1);
    const slideTexts = Array.isArray(rawSlideTexts)
      ? rawSlideTexts
      : Array.from({ length: slideCount }, () => '');
    const entry: CachedLectureQaDiskEntry = {
      statusMtimeMs,
      resultMtimeMs,
      slideTextsMtimeMs,
      revision: `${Math.round(statusMtimeMs)}:${Math.round(resultMtimeMs)}:${Math.round(slideTextsMtimeMs)}`,
      meta,
      title: meta.title || 'محاضرة',
      courseNorm: normalizeCourse(meta.course),
      sectionMode: result.sectionMode || meta.sectionMode || 'slides',
      slideCount,
      hasAudio: Boolean(result.hasAudio ?? meta.hasAudio),
      overview: typeof result.overview === 'string' ? result.overview.slice(0, 600) : undefined,
      segments: Array.isArray(result.segments) ? result.segments : [],
      slideSummaries: Array.isArray(result.slideSummaries) ? result.slideSummaries : [],
      slideTexts,
    };
    lectureQaDiskCache.set(id, entry);
    return entry;
  } catch {
    return null;
  }
}

app.post('/api/lectures/:id/ask', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const question = String(req.body?.question || '').trim();
  if (question.length < 2 || question.length > 600) {
    res.status(400).json({ error: 'اكتب سؤال واضح بين حرفين و600 حرف.' });
    return;
  }
  const rawHistory = Array.isArray(req.body?.history) ? req.body.history : [];
  const history = rawHistory
    .slice(-6)
    .filter(
      (h: unknown): h is { role: 'user' | 'assistant'; text: string } =>
        Boolean(h) &&
        typeof h === 'object' &&
        ((h as { role?: unknown }).role === 'user' || (h as { role?: unknown }).role === 'assistant') &&
        typeof (h as { text?: unknown }).text === 'string'
    )
    .map((h: { role: 'user' | 'assistant'; text: string }) => ({
      role: h.role,
      text: h.text.trim().slice(0, 400),
    }))
    .filter((h: { text: string }) => h.text.length > 0);

  let lectureTitle = 'المحاضرة';
  let sectionMode: SectionMode = 'slides';
  let slideCount = 1;
  let segments: AnalyzedSegment[] = [];
  let slideSummaries: SlideSummary[] = [];
  let slideTexts: string[] = [];
  let revisionKey = 'cloud';

  try {
    let loadedFromDisk = false;
    const diskEntry = await loadLectureQaFromDisk(req.params.id);
    if (diskEntry) {
      if (!canAccessLecture(diskEntry.meta, user)) {
        res.status(404).json({ error: 'المحاضرة مش موجودة' });
        return;
      }
      lectureTitle = diskEntry.title;
      sectionMode = diskEntry.sectionMode;
      slideCount = diskEntry.slideCount;
      segments = diskEntry.segments;
      slideSummaries = diskEntry.slideSummaries;
      slideTexts = diskEntry.slideTexts;
      revisionKey = diskEntry.revision;
      loadedFromDisk = true;
    } else if (safeLectureDir(req.params.id) && fs.existsSync(statusPath(req.params.id))) {
      const meta = await readJson<LectureMeta>(statusPath(req.params.id));
      if (!canAccessLecture(meta, user)) {
        res.status(404).json({ error: 'المحاضرة مش موجودة' });
        return;
      }
    }

    if (!loadedFromDisk) {
      // Allow cloud-synced lectures viewed after server restart to pass bounded context.
      const ctx = req.body?.context;
      if (!ctx || typeof ctx !== 'object') {
        res.status(404).json({ error: 'محتوى المحاضرة مش متاح حالياً على السيرفر.' });
        return;
      }
      lectureTitle = String(ctx.title || lectureTitle).slice(0, 140);
      sectionMode = ctx.sectionMode === 'topics' ? 'topics' : 'slides';
      slideCount = Math.max(1, Math.min(400, Number(ctx.slideCount || 1)));
      segments = Array.isArray(ctx.segments) ? ctx.segments.slice(0, 500) : [];
      slideSummaries = Array.isArray(ctx.slideSummaries) ? ctx.slideSummaries.slice(0, 200) : [];
      slideTexts = Array.isArray(ctx.slideTexts)
        ? ctx.slideTexts.slice(0, 200).map((t: unknown) => String(t || '').slice(0, 800))
        : [];
      revisionKey = `cloud:${segments.length}:${slideSummaries.length}`;
    }

    if (!segments.length && !slideSummaries.length && !slideTexts.some((t) => t.trim())) {
      res.status(400).json({ error: 'مفيش تفريغ أو ملخصات كافية للإجابة عن السؤال.' });
      return;
    }

    if (MOCK) {
      const firstSeg = segments[0];
      res.json({
        answer: `بحسب محتوى المحاضرة (${lectureTitle}): دي إجابة تجريبية لسؤالك «${question}» مربوطة ببداية الشرح.`,
        foundInLecture: true,
        citations: [
          {
            slide: firstSeg?.slide || 1,
            startSec: Math.round(firstSeg?.start || 0),
            label: firstSeg ? 'بداية النقطة في الشرح' : 'محتوى السلايد',
          },
        ],
      });
      return;
    }

    const histKey = history.length
      ? history
          .map((h: { role: 'user' | 'assistant'; text: string }) => `${h.role[0]}:${normalizeQaCacheQuestion(h.text).slice(0, 60)}`)
          .join('|')
      : '';
    const cacheKey = `lec:${user.uid}:${req.params.id}:${revisionKey}:${normalizeQaCacheQuestion(question)}:${histKey}`;
    const cachedQa = getQaCache<{
      answer: string;
      citations: { slide: number; startSec: number; label: string }[];
      foundInLecture: boolean;
    }>(cacheKey);
    if (cachedQa) {
      res.json(cachedQa);
      return;
    }

    const qa = await answerLectureQuestion({
      question,
      lectureTitle,
      sectionMode,
      slideCount,
      segments,
      slideSummaries,
      slideTexts,
      history,
    });
    setQaCache(cacheKey, qa);
    res.json(qa);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'تعذّر الإجابة عن السؤال حالياً.';
    res.status(500).json({ error: message });
  }
});

app.post('/api/courses/ask', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const courseName = normalizeCourse(req.body?.course);
  const question = String(req.body?.question || '').trim();
  if (!courseName) {
    res.status(400).json({ error: 'اسم المادة مطلوب.' });
    return;
  }
  if (question.length < 2 || question.length > 600) {
    res.status(400).json({ error: 'اكتب سؤال واضح بين حرفين و600 حرف.' });
    return;
  }

  const rawHistory = Array.isArray(req.body?.history) ? req.body.history : [];
  const history = rawHistory
    .slice(-6)
    .filter(
      (h: unknown): h is { role: 'user' | 'assistant'; text: string } =>
        Boolean(h) &&
        typeof h === 'object' &&
        ((h as { role?: unknown }).role === 'user' || (h as { role?: unknown }).role === 'assistant') &&
        typeof (h as { text?: unknown }).text === 'string'
    )
    .map((h: { role: 'user' | 'assistant'; text: string }) => ({
      role: h.role,
      text: h.text.trim().slice(0, 400),
    }))
    .filter((h: { text: string }) => h.text.length > 0);

  try {
    const lectures: CourseQaLectureInput[] = [];
    const seenIds = new Set<string>();
    const revParts: string[] = [];

    // 1. Load accessible ready lectures for this course in parallel via mtime-validated cache.
    const entries = await fsp.readdir(LECTURES_DIR).catch(() => [] as string[]);
    const validEntries = entries.filter((e) => validId(e));
    const diskResults = await Promise.all(validEntries.map((id) => loadLectureQaFromDisk(id)));
    for (let i = 0; i < validEntries.length; i++) {
      if (lectures.length >= 40) break;
      const entry = validEntries[i];
      const d = diskResults[i];
      if (!d) continue;
      if (!canAccessLecture(d.meta, user)) continue;
      if (d.meta.status !== 'done') continue;
      if (d.courseNorm !== courseName) continue;
      if (!d.segments.length && !d.slideSummaries.length && !d.slideTexts.some((t) => String(t || '').trim())) {
        continue;
      }
      seenIds.add(entry);
      revParts.push(`${entry}@${d.revision}`);
      lectures.push({
        id: entry,
        title: d.title,
        sectionMode: d.sectionMode,
        slideCount: d.slideCount,
        hasAudio: d.hasAudio,
        overview: d.overview,
        segments: d.segments,
        slideSummaries: d.slideSummaries,
        slideTexts: d.slideTexts,
      });
    }

    // 2. Include bounded cloud-synced lectures sent by the authenticated client (e.g. after server restart).
    const rawCloudLectures = Array.isArray(req.body?.cloudLectures) ? req.body.cloudLectures : [];
    for (const raw of rawCloudLectures) {
      if (lectures.length >= 40) break;
      if (!raw || typeof raw !== 'object') continue;
      const obj = raw as Record<string, unknown>;
      const id = String(obj.id || '').trim();
      if (!id || !/^[a-zA-Z0-9_\-]{6,64}$/.test(id) || seenIds.has(id)) continue;
      const title = String(obj.title || 'محاضرة').trim().slice(0, 140);
      const sectionMode: SectionMode = obj.sectionMode === 'topics' ? 'topics' : 'slides';
      const slideCount = Math.max(1, Math.min(400, Number(obj.slideCount || 1)));
      const hasAudio = Boolean(obj.hasAudio);
      const overview = typeof obj.overview === 'string' ? obj.overview.slice(0, 600) : undefined;
      const segments: AnalyzedSegment[] = Array.isArray(obj.segments)
        ? obj.segments
            .slice(0, 260)
            .filter((s: unknown): s is Record<string, unknown> => Boolean(s) && typeof s === 'object')
            .map((s) => ({
              slide: Math.max(1, Math.min(slideCount, Number(s.slide || 1))),
              start: Math.max(0, Number(s.start || 0)),
              end: Math.max(0, Number(s.end || s.start || 0)),
              text: String(s.text || '').slice(0, 320),
              important: Boolean(s.important),
            }))
            .filter((s) => s.text.trim().length > 0)
        : [];
      const slideSummaries: SlideSummary[] = Array.isArray(obj.slideSummaries)
        ? obj.slideSummaries
            .slice(0, 150)
            .filter((s: unknown): s is Record<string, unknown> => Boolean(s) && typeof s === 'object')
            .map((s) => ({
              slide: Math.max(1, Math.min(slideCount, Number(s.slide || 1))),
              ...(s.title ? { title: String(s.title).slice(0, 140) } : {}),
              ...(s.takeaway ? { takeaway: String(s.takeaway).slice(0, 320) } : {}),
              bullets: Array.isArray(s.bullets)
                ? s.bullets.slice(0, 5).map((b: unknown) => String(b || '').slice(0, 240))
                : [],
              ...(s.examTip ? { examTip: String(s.examTip).slice(0, 240) } : {}),
            }))
        : [];
      const slideTexts: string[] = Array.isArray(obj.slideTexts)
        ? obj.slideTexts.slice(0, 150).map((t: unknown) => String(t || '').slice(0, 400))
        : [];
      if (!segments.length && !slideSummaries.length && !slideTexts.some((t) => t.trim())) {
        continue;
      }
      seenIds.add(id);
      revParts.push(`${id}@c:${segments.length}:${slideSummaries.length}`);
      lectures.push({
        id,
        title,
        sectionMode,
        slideCount,
        hasAudio,
        overview,
        segments,
        slideSummaries,
        slideTexts,
      });
    }

    if (!lectures.length) {
      res.status(400).json({ error: 'لسه مفيش محاضرات جاهزة بتفريغ أو ملخصات في المادة دي.' });
      return;
    }

    if (MOCK) {
      const first = lectures[0];
      const firstSeg = first.segments[0];
      res.json({
        answer: `بحسب محاضرات مادة «${courseName}» (${lectures.length} محاضرة): دي إجابة تجريبية لسؤالك «${question}».`,
        foundInCourse: true,
        searchedLectures: lectures.length,
        citations: [
          {
            lectureId: first.id,
            lectureTitle: first.title,
            slide: firstSeg?.slide || 1,
            startSec: Math.round(firstSeg?.start || 0),
            label: firstSeg ? 'بداية النقطة في الشرح' : 'محتوى السلايد',
            sectionMode: first.sectionMode,
            hasAudio: first.hasAudio,
          },
        ],
      });
      return;
    }

    revParts.sort();
    const histKey = history.length
      ? history
          .map((h: { role: 'user' | 'assistant'; text: string }) => `${h.role[0]}:${normalizeQaCacheQuestion(h.text).slice(0, 60)}`)
          .join('|')
      : '';
    const cacheKey = `course:${user.uid}:${courseName}:${revParts.join(',')}:${normalizeQaCacheQuestion(question)}:${histKey}`;
    const cachedQa = getQaCache(cacheKey);
    if (cachedQa) {
      res.json(cachedQa);
      return;
    }

    const qa = await answerCourseQuestion({
      courseName,
      question,
      lectures,
      history,
    });
    setQaCache(cacheKey, qa);
    res.json(qa);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'تعذّر الإجابة عن السؤال حالياً.';
    res.status(500).json({ error: message });
  }
});

app.post('/api/lectures/:id/realign', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const dir = safeLectureDir(req.params.id);
  if (!dir) {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
    return;
  }
  try {
    const meta = await readJson<LectureMeta>(statusPath(req.params.id));
    if (!canAccessLecture(meta, user)) {
      res.status(404).json({ error: 'المحاضرة مش موجودة' });
      return;
    }
    const resultPath = path.join(dir, 'result.json');
    const result = await readJson<LectureResult>(resultPath);
    if (!result.segments || !result.segments.length) {
      res.status(400).json({ error: 'مفيش تفريغ صوتي لإعادة ربطه بالسلايدات.' });
      return;
    }

    let slideTexts: string[] = [];
    const textsFile = path.join(dir, 'slideTexts.json');
    if (fs.existsSync(textsFile)) {
      slideTexts = await readJson<string[]>(textsFile);
    } else if (result.slideAssets && result.slideAssets.length > 0) {
      slideTexts = result.slideAssets.map((a) =>
        [a.title || '', a.text || '', a.notes ? `[ملاحظات المحاضر]: ${a.notes}` : '']
          .filter(Boolean)
          .join('\n')
          .trim()
      );
    }
    if (!slideTexts.length) {
      res.status(400).json({ error: 'بيانات السلايدات مش متاحة لإعادة الربط.' });
      return;
    }

    const baseTranscript: TranscriptSegment[] = result.segments.map((s) => ({
      start: s.start,
      end: s.end,
      text: s.text,
      ...(s.low ? { low: true } : {}),
      ...(s.pauseBefore ? { pauseBefore: s.pauseBefore } : {}),
    }));

    const sectionMode: SectionMode = result.sectionMode || meta.sectionMode || 'slides';
    const analyzed = MOCK
      ? mockAnalyze(baseTranscript, slideTexts)
      : await analyzeSegments(baseTranscript, slideTexts);

    const slideSummaries = MOCK
      ? mockSlideSummaries(analyzed, slideTexts.length, sectionMode)
      : await generateSlideSummaries(analyzed, slideTexts, { sectionMode });

    result.segments = analyzed;
    result.slideSummaries = slideSummaries;
    result.quality = computeExtractionQuality({
      hasAudio: result.hasAudio !== false && meta.hasAudio !== false,
      hasSlides: result.hasSlides !== false && meta.hasSlides !== false,
      duration: result.duration || 0,
      slideTexts,
      segments: analyzed,
      summaries: slideSummaries,
      retriedChunks: result.quality?.retriedChunks || 0,
    });
    await writeJsonAtomic(resultPath, result);
    await setStatus(req.params.id, {
      importantCount: analyzed.filter((s) => s.important).length,
      hasSummaries: slideSummaries.length > 0,
    });

    res.json({ segments: analyzed, slideSummaries, quality: result.quality });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'فشلت إعادة ربط السلايدات';
    res.status(500).json({ error: message });
  }
});

app.post('/api/lectures/:id/fix-terms', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const dir = safeLectureDir(req.params.id);
  const hasLocalLecture = Boolean(dir && fs.existsSync(statusPath(req.params.id)));

  // Normalize transcript segments + summaries + overview + studyKit in ONE unified multi-pass sweep.
  async function runUnifiedNormalization(
    base: {
      segments?: AnalyzedSegment[];
      slideSummaries?: SlideSummary[];
      overview?: string;
      studyKit?: StudyKit;
    },
    slideTexts: string[],
    terms: string
  ) {
    type Slot =
      | { kind: 'seg'; i: number }
      | { kind: 'sumTitle'; i: number }
      | { kind: 'sumTakeaway'; i: number }
      | { kind: 'sumBullet'; i: number; j: number }
      | { kind: 'sumExamTip'; i: number }
      | { kind: 'overview' }
      | { kind: 'fcFront'; i: number }
      | { kind: 'fcBack'; i: number }
      | { kind: 'qText'; i: number }
      | { kind: 'qOpt'; i: number; j: number }
      | { kind: 'qExp'; i: number };

    const items: Array<{ text: string }> = [];
    const slots: Slot[] = [];
    const push = (text: string | undefined, slot: Slot) => {
      if (typeof text === 'string' && text.trim()) {
        items.push({ text });
        slots.push(slot);
      }
    };

    const nextSegs = (base.segments || []).map((s) => ({ ...s }));
    const nextSums = (base.slideSummaries || []).map((s) => ({
      ...s,
      bullets: Array.isArray(s.bullets) ? [...s.bullets] : [],
    }));
    let nextOverview = base.overview;
    const nextKit: StudyKit | undefined = base.studyKit
      ? {
          ...base.studyKit,
          flashcards: (base.studyKit.flashcards || []).map((f) => ({ ...f })),
          quiz: (base.studyKit.quiz || []).map((q) => ({
            ...q,
            options: Array.isArray(q.options) ? [...q.options] : [],
          })),
        }
      : undefined;

    nextSegs.forEach((s, i) => push(s.text, { kind: 'seg', i }));
    nextSums.forEach((s, i) => {
      push(s.title, { kind: 'sumTitle', i });
      push(s.takeaway, { kind: 'sumTakeaway', i });
      s.bullets.forEach((b, j) => push(b, { kind: 'sumBullet', i, j }));
      push(s.examTip, { kind: 'sumExamTip', i });
    });
    if (nextOverview) push(nextOverview, { kind: 'overview' });
    if (nextKit) {
      nextKit.flashcards.forEach((f, i) => {
        push(f.front, { kind: 'fcFront', i });
        push(f.back, { kind: 'fcBack', i });
      });
      nextKit.quiz.forEach((q, i) => {
        push(q.question, { kind: 'qText', i });
        q.options.forEach((opt, j) => push(opt, { kind: 'qOpt', i, j }));
        push(q.explanation, { kind: 'qExp', i });
      });
    }

    const maxPasses = items.length > 200 ? 2 : 3;
    const norm = await normalizeEnglishTermsInSegments(items, slideTexts, {
      terms,
      maxPasses,
      timeBudgetMs: 48000,
    });

    if (norm.fixedCount > 0) {
      norm.segments.forEach((item, idx) => {
        const slot = slots[idx];
        const t = item.text;
        switch (slot.kind) {
          case 'seg':
            nextSegs[slot.i].text = t;
            break;
          case 'sumTitle':
            nextSums[slot.i].title = t;
            break;
          case 'sumTakeaway':
            nextSums[slot.i].takeaway = t;
            break;
          case 'sumBullet':
            nextSums[slot.i].bullets[slot.j] = t;
            break;
          case 'sumExamTip':
            nextSums[slot.i].examTip = t;
            break;
          case 'overview':
            nextOverview = t;
            break;
          case 'fcFront':
            if (nextKit) nextKit.flashcards[slot.i].front = t;
            break;
          case 'fcBack':
            if (nextKit) nextKit.flashcards[slot.i].back = t;
            break;
          case 'qText':
            if (nextKit) nextKit.quiz[slot.i].question = t;
            break;
          case 'qOpt':
            if (nextKit) nextKit.quiz[slot.i].options[slot.j] = t;
            break;
          case 'qExp':
            if (nextKit) nextKit.quiz[slot.i].explanation = t;
            break;
        }
      });
    }

    return {
      segments: nextSegs,
      slideSummaries: nextSums,
      overview: nextOverview,
      studyKit: nextKit,
      fixedCount: norm.fixedCount,
      passesRun: norm.passesRun,
      failedBatches: norm.failedBatches,
      appliedPairs: norm.appliedPairs,
      rejectedPairs: norm.rejectedPairs,
      skippedNoop: norm.skippedNoop,
      timedOutEarly: Boolean(norm.timedOutEarly),
      itemsCount: items.length,
    };
  }

  const startedAt = Date.now();
  let step = 'قراءة المحاضرة';
  const lectureId = req.params.id;
  try {
    if (hasLocalLecture && dir) {
      const meta = await readJson<LectureMeta>(statusPath(lectureId));
      if (!canAccessLecture(meta, user)) {
        res.status(404).json({ error: 'المحاضرة مش موجودة', step });
        return;
      }
      const resultPath = path.join(dir, 'result.json');
      const result = await readJson<LectureResult>(resultPath);
      const hasAnyContent =
        Boolean(result.segments?.length) ||
        Boolean(result.slideSummaries?.length) ||
        Boolean(result.overview);
      if (!hasAnyContent) {
        res.status(400).json({ error: 'مفيش نص لتصحيح المصطلحات فيه.', step });
        return;
      }

      let slideTexts: string[] = [];
      const textsFile = path.join(dir, 'slideTexts.json');
      if (fs.existsSync(textsFile)) {
        slideTexts = await readJson<string[]>(textsFile).catch(() => []);
      } else if (result.slideAssets && result.slideAssets.length > 0) {
        slideTexts = result.slideAssets
          .map((a) =>
            [a.title || '', a.text || '', a.notes ? `[ملاحظات المحاضر]: ${a.notes}` : '']
              .filter(Boolean)
              .join('\n')
              .trim()
          )
          .filter(Boolean);
      }
      const summaryTermsSources = (result.slideSummaries || [])
        .map((s) =>
          [s.sourceText || '', s.title || '', s.takeaway || '', ...(s.bullets || [])]
            .filter(Boolean)
            .join(' ')
            .trim()
        )
        .filter(Boolean);
      const glossarySources = [...slideTexts, ...summaryTermsSources];

      if (MOCK) {
        res.json({ result, fixedCount: 0, passesRun: 0, failedBatches: 0 });
        return;
      }

      step = 'استخراج القاموس';
      const terms = glossarySources.length ? extractTerms(glossarySources, 3200) : '';
      console.log(
        `[fix-terms] start id=${lectureId} mode=local segs=${result.segments?.length || 0} sums=${result.slideSummaries?.length || 0} slideTexts=${slideTexts.length} termsChars=${terms.length}`
      );

      step = 'استدعاء الموديل وقراءة الرد';
      const norm = await runUnifiedNormalization(result, slideTexts, terms);
      if (norm.fixedCount > 0) {
        result.segments = norm.segments;
        if (result.slideSummaries?.length) result.slideSummaries = norm.slideSummaries;
        if (norm.overview !== undefined) result.overview = norm.overview;
        if (norm.studyKit) result.studyKit = norm.studyKit;
        step = 'حساب الجودة';
        result.quality = computeExtractionQuality({
          hasAudio: result.hasAudio !== false && meta.hasAudio !== false,
          hasSlides: result.hasSlides !== false && meta.hasSlides !== false,
          duration: result.duration || 0,
          slideTexts,
          segments: result.segments,
          summaries: result.slideSummaries || [],
          retriedChunks: result.quality?.retriedChunks || 0,
        });
        step = 'حفظ المحاضرة';
        await writeJsonAtomic(resultPath, result);
      }

      console.log(
        `[fix-terms] done id=${lectureId} mode=local items=${norm.itemsCount} passes=${norm.passesRun} fixedCount=${norm.fixedCount} appliedPairs=${norm.appliedPairs} rejectedPairs=${norm.rejectedPairs} skippedNoop=${norm.skippedNoop} failedBatches=${norm.failedBatches} timedOutEarly=${norm.timedOutEarly} ms=${Date.now() - startedAt}`
      );

      res.json({
        result,
        fixedCount: norm.fixedCount,
        passesRun: norm.passesRun,
        failedBatches: norm.failedBatches,
        timedOutEarly: norm.timedOutEarly,
      });
      return;
    }

    // Cloud-only fallback: normalize segments + summaries + overview + studyKit directly.
    const bodySegments = Array.isArray(req.body?.segments)
      ? (req.body.segments as AnalyzedSegment[])
      : [];
    const bodySummaries = Array.isArray(req.body?.slideSummaries)
      ? (req.body.slideSummaries as SlideSummary[])
      : [];
    const bodyOverview = typeof req.body?.overview === 'string' ? req.body.overview : undefined;
    const bodyStudyKit =
      req.body?.studyKit && typeof req.body.studyKit === 'object'
        ? (req.body.studyKit as StudyKit)
        : undefined;
    if (!bodySegments.length && !bodySummaries.length && !bodyOverview) {
      res.status(404).json({ error: 'المحاضرة مش موجودة محلياً على السيرفر', step });
      return;
    }
    const bodySlideTexts = Array.isArray(req.body?.slideTexts)
      ? req.body.slideTexts.map((t: unknown) => String(t || '').trim()).filter(Boolean)
      : [];
    if (MOCK) {
      res.json({
        segments: bodySegments,
        slideSummaries: bodySummaries,
        overview: bodyOverview,
        studyKit: bodyStudyKit,
        fixedCount: 0,
        passesRun: 0,
        failedBatches: 0,
      });
      return;
    }
    step = 'استخراج القاموس';
    const terms = bodySlideTexts.length ? extractTerms(bodySlideTexts, 3200) : '';
    console.log(
      `[fix-terms] start id=${lectureId} mode=cloud segs=${bodySegments.length} sums=${bodySummaries.length} slideTexts=${bodySlideTexts.length} termsChars=${terms.length}`
    );

    step = 'استدعاء الموديل وقراءة الرد';
    const norm = await runUnifiedNormalization(
      {
        segments: bodySegments,
        slideSummaries: bodySummaries,
        overview: bodyOverview,
        studyKit: bodyStudyKit,
      },
      bodySlideTexts,
      terms
    );
    console.log(
      `[fix-terms] done id=${lectureId} mode=cloud items=${norm.itemsCount} passes=${norm.passesRun} fixedCount=${norm.fixedCount} appliedPairs=${norm.appliedPairs} rejectedPairs=${norm.rejectedPairs} skippedNoop=${norm.skippedNoop} failedBatches=${norm.failedBatches} timedOutEarly=${norm.timedOutEarly} ms=${Date.now() - startedAt}`
    );
    res.json({
      segments: norm.segments,
      slideSummaries: norm.slideSummaries,
      overview: norm.overview,
      studyKit: norm.studyKit,
      fixedCount: norm.fixedCount,
      passesRun: norm.passesRun,
      failedBatches: norm.failedBatches,
      timedOutEarly: norm.timedOutEarly,
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err || 'خطأ غير معروف');
    const safeMsg = rawMsg.replace(/AIza[0-9A-Za-z_\-]{20,}/g, '[REDACTED]');
    console.error(
      `[fix-terms] error id=${lectureId} step="${step}" ms=${Date.now() - startedAt} message=${safeMsg}`
    );
    if (err instanceof Error && err.stack) {
      console.error(err.stack.replace(/AIza[0-9A-Za-z_\-]{20,}/g, '[REDACTED]'));
    }
    res.status(500).json({
      error: `فشل تصحيح المصطلحات في خطوة (${step}): ${safeMsg}`,
      step,
      detail: safeMsg,
    });
  }
});

app.post('/api/lectures/:id/study-kit', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const dir = safeLectureDir(req.params.id);
  if (!dir) {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
    return;
  }
  try {
    const meta = await readJson<LectureMeta>(statusPath(req.params.id));
    if (!canAccessLecture(meta, user)) {
      res.status(404).json({ error: 'المحاضرة مش موجودة' });
      return;
    }
    const resultPath = path.join(dir, 'result.json');
    const result = await readJson<LectureResult>(resultPath);
    const forceRegenerate = Boolean(req.body?.regenerate);

    if (result.studyKit && !forceRegenerate) {
      res.json({ studyKit: result.studyKit });
      return;
    }

    const studyKit = MOCK
      ? mockStudyKit(result.slideCount)
      : await generateStudyKit(
          result.segments || [],
          result.slideSummaries || [],
          result.slideCount,
          result.sectionMode || 'slides'
        );

    result.studyKit = studyKit;
    await writeJsonAtomic(resultPath, result);
    await setStatus(req.params.id, {
      hasStudyKit: studyKit.quiz.length > 0 || studyKit.flashcards.length > 0,
    });
    res.json({ studyKit });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'فشل تجهيز أسئلة المراجعة';
    res.status(500).json({ error: message });
  }
});

app.post('/api/lectures/:id/suggest-title', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const dir = safeLectureDir(req.params.id);
  try {
    let overview = String(req.body?.overview || '').trim();
    let slideTexts: string[] = Array.isArray(req.body?.slideTexts)
      ? req.body.slideTexts.map((t: unknown) => String(t || ''))
      : [];
    let segments: Array<{ text: string }> = [];
    let language: LectureLanguage = 'auto';
    let fallbackName = String(req.body?.currentTitle || '').trim();
    let hasLocalLecture = false;

    if (dir && fs.existsSync(statusPath(req.params.id))) {
      const meta = await readJson<LectureMeta>(statusPath(req.params.id));
      if (!canAccessLecture(meta, user)) {
        res.status(404).json({ error: 'المحاضرة مش موجودة' });
        return;
      }
      hasLocalLecture = true;
      language =
        req.body?.language === 'en' || req.body?.language === 'ar'
          ? req.body.language
          : meta.language || 'auto';
      fallbackName = fallbackName || meta.title || '';
      const resultPath = path.join(dir, 'result.json');
      if (fs.existsSync(resultPath)) {
        const result = await readJson<LectureResult>(resultPath);
        overview = overview || result.overview || '';
        const textsPath = path.join(dir, 'slideTexts.json');
        if (fs.existsSync(textsPath)) {
          const rawSlideTexts = await readJson<string[]>(textsPath).catch(() => []);
          if (rawSlideTexts.length) slideTexts = rawSlideTexts;
        } else if (
          Array.isArray(result.slideAssets) &&
          result.slideAssets.some((a) => a.title || a.text)
        ) {
          slideTexts = result.slideAssets
            .map((a) => [a.title || '', a.text || ''].filter(Boolean).join('\n').trim())
            .filter(Boolean);
        } else if (!slideTexts.length && Array.isArray(result.slideSummaries)) {
          slideTexts = result.slideSummaries.map((s) =>
            [s.sourceText || '', s.title, s.takeaway, ...(s.bullets || []).slice(0, 2)]
              .filter(Boolean)
              .join(' ')
          );
        }
        segments = result.segments || [];
      }
    } else if (req.body?.language === 'en' || req.body?.language === 'ar') {
      language = req.body.language;
    }

    const title = MOCK
      ? (overview.split(/[.!،\n]/)[0].trim().slice(0, 72) ||
          (slideTexts[0] || '').trim().slice(0, 72) ||
          'عنوان مقترح للمحاضرة')
      : await suggestLectureTitle({
          overview,
          slideTexts,
          segments,
          fallbackName,
          language,
        });

    if (hasLocalLecture) {
      await setStatus(req.params.id, { title, autoTitlePending: false });
    }
    res.json({ title });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'فشل اقتراح عنوان للمحاضرة';
    res.status(500).json({ error: message });
  }
});

app.post('/api/lectures/:id/share', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const dir = safeLectureDir(req.params.id);
  if (!dir || !fs.existsSync(statusPath(req.params.id))) {
    res.status(404).json({ error: 'المحاضرة مش موجودة محلياً على السيرفر' });
    return;
  }
  try {
    const meta = await readJson<LectureMeta>(statusPath(req.params.id));
    if (!canAccessLecture(meta, user)) {
      res.status(404).json({ error: 'المحاضرة مش موجودة' });
      return;
    }
    const resultPath = path.join(dir, 'result.json');
    if (!fs.existsSync(resultPath)) {
      res.status(400).json({ error: 'المحاضرة لسه ما خلصتش معالجة.' });
      return;
    }
    const result = await readJson<LectureResult>(resultPath);
    const shareId =
      typeof meta.shareId === 'string' && SHARE_ID_RE.test(meta.shareId)
        ? meta.shareId
        : crypto.randomBytes(18).toString('base64url');
    const shareFile = safeSharePath(shareId);
    if (!shareFile) {
      res.status(500).json({ error: 'فشل إنشاء رابط المشاركة' });
      return;
    }
    const includeNotes = Boolean(req.body?.includeNotes);
    const snapshot = buildSanitizedShareSnapshot(shareId, meta, result, { includeNotes });
    await writeJsonAtomic(shareFile, snapshot);
    await setStatus(req.params.id, { shareId });
    const hasAudioFile = fs.existsSync(path.join(dir, 'audio.mp3'));
    const hasSlidesFile = fs.existsSync(path.join(dir, 'slides.pdf'));
    res.json({ shareId, url: `/share/${shareId}`, hasAudioFile, hasSlidesFile });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'فشل إنشاء رابط المشاركة';
    res.status(500).json({ error: message });
  }
});

app.delete('/api/lectures/:id/share', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const dir = safeLectureDir(req.params.id);
  if (!dir || !fs.existsSync(statusPath(req.params.id))) {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
    return;
  }
  try {
    const meta = await readJson<LectureMeta>(statusPath(req.params.id));
    if (!canAccessLecture(meta, user)) {
      res.status(404).json({ error: 'المحاضرة مش موجودة' });
      return;
    }
    if (meta.shareId) {
      const shareFile = safeSharePath(meta.shareId);
      if (shareFile) {
        await fsp.rm(shareFile, { force: true }).catch(() => {});
      }
    }
    await setStatus(req.params.id, { shareId: '' });
    res.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'فشل إلغاء رابط المشاركة';
    res.status(500).json({ error: message });
  }
});

// Public read-only share endpoints — intentionally NO auth required for classmates opening a valid high-entropy share link.
// Revoking the share link deletes the snapshot file and immediately cuts off JSON + audio + slides + media access.
app.get('/api/shares/:shareId', async (req, res) => {
  const shareFile = safeSharePath(req.params.shareId);
  if (!shareFile || !fs.existsSync(shareFile)) {
    res.status(404).json({ error: 'رابط المشاركة غير موجود أو تم إلغاؤه' });
    return;
  }
  try {
    const raw = await readJson<StoredShareSnapshot>(shareFile);
    const { serverLectureId, includeNotes: _includeNotes, ...publicPayload } = raw;
    void _includeNotes;
    const lecDir = serverLectureId ? safeLectureDir(serverLectureId) : null;
    const hasAudioFile = Boolean(lecDir && fs.existsSync(path.join(lecDir, 'audio.mp3')));
    const hasSlidesFile = Boolean(lecDir && fs.existsSync(path.join(lecDir, 'slides.pdf')));
    const safeSid = encodeURIComponent(req.params.shareId);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ...publicPayload,
      hasAudioFile,
      hasSlidesFile,
      ...(hasAudioFile ? { audioUrl: `/api/shares/${safeSid}/audio` } : {}),
      ...(hasSlidesFile ? { slidesUrl: `/api/shares/${safeSid}/slides` } : {}),
    });
  } catch {
    res.status(404).json({ error: 'رابط المشاركة غير متاح حالياً' });
  }
});

app.get('/api/shares/:shareId/audio', async (req, res) => {
  const resolved = await resolveSharedLectureDir(req.params.shareId);
  if (!resolved) {
    res.status(404).json({ error: 'رابط المشاركة غير متاح' });
    return;
  }
  const filePath = path.join(resolved.dir, 'audio.mp3');
  if (!fs.existsSync(filePath)) {
    res.status(404).json({ error: 'ملف الصوت مش متاح على السيرفر حالياً' });
    return;
  }
  if (req.query.download === '1') {
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="lecture-${encodeURIComponent(req.params.shareId.slice(0, 10))}.mp3"`
    );
  }
  sendMediaFile(req, res, filePath);
});

app.get('/api/shares/:shareId/slides', async (req, res) => {
  const resolved = await resolveSharedLectureDir(req.params.shareId);
  if (!resolved) {
    res.status(404).json({ error: 'رابط المشاركة غير متاح' });
    return;
  }
  const filePath = path.join(resolved.dir, 'slides.pdf');
  if (!fs.existsSync(filePath)) {
    res.status(404).json({ error: 'ملف السلايدات مش متاح على السيرفر حالياً' });
    return;
  }
  if (req.query.download === '1') {
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="slides-${encodeURIComponent(req.params.shareId.slice(0, 10))}.pdf"`
    );
  }
  sendMediaFile(req, res, filePath);
});

app.get('/api/shares/:shareId/media/:filename', async (req, res) => {
  const resolved = await resolveSharedLectureDir(req.params.shareId);
  if (!resolved) {
    res.status(404).json({ error: 'رابط المشاركة غير متاح' });
    return;
  }
  const rawName = String(req.params.filename || '');
  const base = path.basename(rawName);
  if (!base || base !== rawName || !SAFE_SHARE_MEDIA_RE.test(base)) {
    res.status(400).json({ error: 'اسم الملف غير صالح' });
    return;
  }
  const mediaDir = path.resolve(resolved.dir, 'media');
  const filePath = path.resolve(mediaDir, base);
  if (!filePath.startsWith(mediaDir + path.sep) || !fs.existsSync(filePath)) {
    res.status(404).json({ error: 'الملف غير موجود' });
    return;
  }
  sendMediaFile(req, res, filePath);
});

app.delete('/api/lectures/:id', async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const dir = safeLectureDir(req.params.id);
  if (!dir || !fs.existsSync(statusPath(req.params.id))) {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
    return;
  }
  const meta = await readJson<LectureMeta>(statusPath(req.params.id));
  if (!canAccessLecture(meta, user)) {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
    return;
  }
  if (meta.shareId) {
    const shareFile = safeSharePath(meta.shareId);
    if (shareFile) {
      await fsp.rm(shareFile, { force: true }).catch(() => {});
    }
  }
  await fsp.rm(dir, { recursive: true, force: true });
  res.json({ ok: true });
});

async function authorizeMediaRequest(req: Request, lectureId: string): Promise<boolean> {
  if (!CLOUD_AUTH_ENABLED) return true;
  if (!fs.existsSync(statusPath(lectureId))) return false;
  let meta: LectureMeta;
  try {
    meta = await readJson<LectureMeta>(statusPath(lectureId));
  } catch {
    return false;
  }
  if (!meta.ownerUid) return false;
  const qToken = String(req.query.t || '');
  const qExp = String(req.query.exp || '');
  if (qToken && qExp && verifyMediaToken(lectureId, meta.ownerUid, qToken, qExp)) {
    return true;
  }
  const user = await verifyBearerUser(req);
  return Boolean(user && user.emailVerified && user.uid === meta.ownerUid);
}

const MAX_MEDIA_RANGE_BYTES = 4 * 1024 * 1024; // 4 MiB per 206 chunk (stays safely under 32 MiB proxy caps)

const MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.wma': 'audio/x-ms-wma',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.3gp': 'video/3gpp',
  '.pdf': 'application/pdf',
};

function isStreamableMediaExt(ext: string): boolean {
  const mime = MIME_BY_EXT[ext] || '';
  return mime.startsWith('audio/') || mime.startsWith('video/');
}

function sendMediaFile(req: Request, res: Response, filePath: string): void {
  const ext = path.extname(filePath).toLowerCase();
  const stat = fs.statSync(filePath);
  const totalSize = stat.size;
  const contentType = MIME_BY_EXT[ext];

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Accept-Ranges', 'bytes');

  // For small non-streaming files (images, small PDFs), let Express sendFile handle everything normally.
  if (!isStreamableMediaExt(ext) && totalSize <= MAX_MEDIA_RANGE_BYTES) {
    res.sendFile(filePath);
    return;
  }

  if (contentType) {
    res.setHeader('Content-Type', contentType);
  }
  res.setHeader('Cache-Control', 'private, max-age=3600');

  if (req.method === 'HEAD') {
    res.setHeader('Content-Length', String(totalSize));
    res.status(200).end();
    return;
  }

  const rangeHeader = String(req.headers.range || '').trim();
  if (rangeHeader) {
    const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
    if (!match) {
      res.setHeader('Content-Range', `bytes */${totalSize}`);
      res.status(416).end();
      return;
    }
    const rawStart = match[1];
    const rawEnd = match[2];
    let start: number;
    let end: number;

    if (rawStart === '' && rawEnd !== '') {
      // Suffix range: bytes=-N
      const suffix = parseInt(rawEnd, 10);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        res.status(416).end();
        return;
      }
      start = Math.max(0, totalSize - Math.min(suffix, MAX_MEDIA_RANGE_BYTES));
      end = totalSize - 1;
    } else {
      start = rawStart ? parseInt(rawStart, 10) : 0;
      const requestedEnd = rawEnd ? parseInt(rawEnd, 10) : totalSize - 1;
      if (
        !Number.isFinite(start) ||
        !Number.isFinite(requestedEnd) ||
        start < 0 ||
        start >= totalSize ||
        requestedEnd < start
      ) {
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        res.status(416).end();
        return;
      }
      // Cap each 206 response at MAX_MEDIA_RANGE_BYTES so proxies never reject > 32 MiB responses.
      end = Math.min(requestedEnd, start + MAX_MEDIA_RANGE_BYTES - 1, totalSize - 1);
    }

    const chunkSize = end - start + 1;
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
    res.setHeader('Content-Length', String(chunkSize));

    const stream = fs.createReadStream(filePath, { start, end });
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.destroy();
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
    return;
  }

  // Non-range request for large files: stream without a giant Content-Length so proxies stay happy.
  if (totalSize > MAX_MEDIA_RANGE_BYTES) {
    res.status(200);
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.destroy();
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
    return;
  }

  res.setHeader('Content-Length', String(totalSize));
  res.status(200);
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) res.status(500).end();
    else res.destroy();
  });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

app.get('/files/:id/:filename', async (req, res) => {
  const { id, filename } = req.params;
  if (filename !== 'audio.mp3' && filename !== 'slides.pdf') {
    res.status(404).json({ error: 'الملف غير متاح' });
    return;
  }
  const dir = safeLectureDir(id);
  if (!dir || !(await authorizeMediaRequest(req, id))) {
    res.status(403).json({ error: 'غير مصرح بالوصول للملف' });
    return;
  }
  const filePath = path.resolve(dir, filename);
  if (!filePath.startsWith(dir + path.sep) || !fs.existsSync(filePath)) {
    res.status(404).json({ error: 'الملف مش موجود' });
    return;
  }
  sendMediaFile(req, res, filePath);
});

app.get('/files/:id/media/:filename', async (req, res) => {
  const { id, filename } = req.params;
  if (!isMediaFilenameSafe(filename)) {
    res.status(400).json({ error: 'اسم ملف غير صالح' });
    return;
  }
  const dir = safeLectureDir(id);
  if (!dir || !(await authorizeMediaRequest(req, id))) {
    res.status(403).json({ error: 'غير مصرح بالوصول للملف' });
    return;
  }
  const mediaDir = path.resolve(dir, 'media');
  const filePath = path.resolve(mediaDir, filename);
  if (!filePath.startsWith(mediaDir + path.sep) || !fs.existsSync(filePath)) {
    res.status(404).json({ error: 'الملف مش موجود' });
    return;
  }
  sendMediaFile(req, res, filePath);
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get(/^(?!\/api\/|\/files\/).*/, (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `Lecture Notes server listening on http://localhost:${PORT}${MOCK ? ' (demo)' : ''}${CLOUD_AUTH_ENABLED ? ' [cloud-auth]' : ''}`
    );
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
