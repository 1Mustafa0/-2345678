import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONFIG_PATH = path.resolve(__dirname, '..', '..', 'firebase-applet-config.json');

interface FirebaseClientConfig {
  projectId?: string;
}

function loadProjectId(): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as FirebaseClientConfig;
    const pid = String(raw.projectId || '').trim();
    if (!pid || pid === 'remixed-project-id') return null;
    return pid;
  } catch {
    return null;
  }
}

const FIREBASE_PROJECT_ID = loadProjectId();

// Verifying ID tokens with verifyIdToken() requires no IAM role and works on Starter Tier.
function getAdminAuth() {
  if (!FIREBASE_PROJECT_ID) return null;
  const app = getApps().length ? getApp() : initializeApp({ projectId: FIREBASE_PROJECT_ID });
  return getAuth(app);
}

export interface VerifiedUser {
  uid: string;
  email: string;
  emailVerified: boolean;
}

export async function verifyBearerUser(req: Request): Promise<VerifiedUser | null> {
  const header = String(req.headers.authorization || '');
  if (!header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  if (!token) return null;
  const adminAuth = getAdminAuth();
  if (!adminAuth) return null;
  try {
    const decoded = await adminAuth.verifyIdToken(token);
    if (!decoded.uid) return null;
    return {
      uid: decoded.uid,
      email: String(decoded.email || ''),
      emailVerified: Boolean(decoded.email_verified),
    };
  } catch {
    return null;
  }
}

// Short-lived HMAC token for native <audio>, <video>, <img>, and PDF.js media requests.
// Persist the generated secret in DATA_DIR so active players survive server restarts.
function loadOrCreateMediaSecret(): string {
  const envSecret = process.env.MEDIA_TOKEN_SECRET;
  if (envSecret && envSecret.length >= 16) {
    return envSecret;
  }
  const rawDataDir = (process.env.DATA_DIR || '').trim();
  const baseDataDir = rawDataDir ? path.basename(rawDataDir) : '';
  const suspicious = /^(?:AQ\.|AIza|sk-|ghp_|gho_|ya29\.)/i;
  const safeRawDir =
    rawDataDir && !suspicious.test(rawDataDir) && !suspicious.test(baseDataDir)
      ? rawDataDir
      : '';
  const dataDir = path.resolve(safeRawDir || path.resolve(__dirname, '..', '..', 'data'));
  const secretFile = path.join(dataDir, '.media_secret');
  try {
    const existing = fs.readFileSync(secretFile, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch {
    // create below
  }
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(secretFile, generated, { mode: 0o600 });
  } catch {
    // fall back to in-memory secret if filesystem is read-only
  }
  return generated;
}

const MEDIA_SECRET = loadOrCreateMediaSecret();

const MEDIA_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

function signMediaPayload(lectureId: string, uid: string, exp: number): string {
  return crypto
    .createHmac('sha256', MEDIA_SECRET)
    .update(`${lectureId}:${uid}:${exp}`)
    .digest('base64url');
}

export function createMediaToken(
  lectureId: string,
  uid: string
): { token: string; exp: number } {
  const exp = Date.now() + MEDIA_TTL_MS;
  return {
    token: signMediaPayload(lectureId, uid, exp),
    exp,
  };
}

export function verifyMediaToken(
  lectureId: string,
  ownerUid: string,
  token: string,
  expRaw: string
): boolean {
  const exp = Number(expRaw);
  if (!token || !Number.isFinite(exp) || Date.now() > exp) return false;
  const expected = signMediaPayload(lectureId, ownerUid, exp);
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function isFirebaseAuthConfigured(): boolean {
  return Boolean(FIREBASE_PROJECT_ID);
}
