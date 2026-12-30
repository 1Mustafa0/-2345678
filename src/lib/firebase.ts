import { initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);

// CRITICAL: Always pass firestoreDatabaseId explicitly (Enterprise Edition database).
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

export const GOOGLE_DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive.file'] as const;

const googleProvider = new GoogleAuthProvider();
for (const scope of GOOGLE_DRIVE_SCOPES) {
  googleProvider.addScope(scope);
}
googleProvider.setCustomParameters({ prompt: 'select_account' });

// Strictly in-memory OAuth access token cache (never persisted to localStorage/sessionStorage).
let cachedDriveToken: string | null = null;
let cachedDriveTokenExp = 0;
let cachedDriveUid: string | null = null;
const driveTokenListeners = new Set<(connected: boolean) => void>();

function notifyDriveTokenListeners() {
  const connected = Boolean(getDriveAccessToken());
  for (const listener of driveTokenListeners) {
    try {
      listener(connected);
    } catch {
      // Ignore listener errors
    }
  }
}

export function setDriveAccessToken(token: string | null, uid: string | null, expiresInSec = 3500) {
  if (!token || !uid) {
    cachedDriveToken = null;
    cachedDriveTokenExp = 0;
    cachedDriveUid = null;
  } else {
    cachedDriveToken = token;
    cachedDriveUid = uid;
    // Subtract 60s safety margin before actual expiry.
    cachedDriveTokenExp = Date.now() + Math.max(60, expiresInSec - 60) * 1000;
  }
  notifyDriveTokenListeners();
}

export function clearDriveAccessToken() {
  setDriveAccessToken(null, null);
}

export function getDriveAccessToken(expectedUid?: string | null): string | null {
  if (!cachedDriveToken || Date.now() >= cachedDriveTokenExp) {
    if (cachedDriveToken) {
      cachedDriveToken = null;
      cachedDriveTokenExp = 0;
      cachedDriveUid = null;
    }
    return null;
  }
  const activeUid = expectedUid ?? auth.currentUser?.uid ?? null;
  if (activeUid && cachedDriveUid && cachedDriveUid !== activeUid) {
    return null;
  }
  return cachedDriveToken;
}

export function hasDriveAccessToken(expectedUid?: string | null): boolean {
  return Boolean(getDriveAccessToken(expectedUid));
}

export function subscribeDriveTokenChange(listener: (connected: boolean) => void): () => void {
  driveTokenListeners.add(listener);
  return () => {
    driveTokenListeners.delete(listener);
  };
}

export async function signInWithGoogle(): Promise<User> {
  const result = await signInWithPopup(auth, googleProvider);
  const credential = GoogleAuthProvider.credentialFromResult(result);
  if (credential?.accessToken) {
    setDriveAccessToken(credential.accessToken, result.user.uid);
  }
  return result.user;
}

export function formatDriveAuthError(err: unknown): string {
  const code = (err as { code?: string })?.code || '';
  if (code === 'auth/popup-blocked') {
    return 'المتصفح منع نافذة ربط Google Drive — اسمح بالنوافذ المنبثقة (Pop-ups) للموقع ده وجرب تاني.';
  }
  if (code === 'auth/popup-closed-by-user') {
    return 'نافذة ربط Google Drive اتقفلت قبل ما تكمل الموافقة — اضغط «ربط Drive والرفع» تاني وكمّل الخطوة من غير ما تقفل النافذة، ولو اتقفلت لوحدها فعّل Pop-ups في المتصفح.';
  }
  if (code === 'auth/cancelled-popup-request') {
    return 'في نافذة ربط تانية اتفتحت بالفعل — استنى لحظة وجرب تاني.';
  }
  if (code === 'auth/unauthorized-domain') {
    return 'رابط الموقع الحالي مش مضاف في قائمة Authorized domains في Firebase Authentication.';
  }
  if (code === 'auth/network-request-failed') {
    return 'تعذّر الاتصال بخدمات Google — راجع الإنترنت وجرب تاني.';
  }
  if (code === 'auth/user-mismatch') {
    return 'اختر نفس حساب Google اللي مسجّل بيه دخول في التطبيق.';
  }
  if (err instanceof Error && err.message && !/^Firebase:\s*Error\s*\(auth\//i.test(err.message)) {
    return err.message;
  }
  return 'تعذّر ربط Google Drive حالياً — جرّب تاني.';
}

let activeDrivePopupPromise: Promise<string> | null = null;

/**
 * Request/refresh the current user's Google Drive access token via popup
 * so audio is always saved strictly to that user's own Google Drive.
 */
export async function connectGoogleDrive(emailHint?: string | null): Promise<string> {
  if (activeDrivePopupPromise) {
    return activeDrivePopupPromise;
  }
  const driveProvider = new GoogleAuthProvider();
  for (const scope of GOOGLE_DRIVE_SCOPES) {
    driveProvider.addScope(scope);
  }
  const candidateHint = String(emailHint || auth.currentUser?.email || '').trim();
  const params: Record<string, string> = { prompt: 'consent' };
  if (candidateHint && candidateHint.includes('@')) {
    params.login_hint = candidateHint;
  }
  driveProvider.setCustomParameters(params);

  const run = (async () => {
    try {
      const result = await signInWithPopup(auth, driveProvider);
      const credential = GoogleAuthProvider.credentialFromResult(result);
      if (!credential?.accessToken) {
        throw new Error('لم نحصل على صلاحية الوصول إلى Google Drive.');
      }
      setDriveAccessToken(credential.accessToken, result.user.uid);
      return credential.accessToken;
    } catch (err) {
      const code = (err as { code?: string })?.code;
      const friendly = new Error(formatDriveAuthError(err)) as Error & { code?: string };
      if (code) friendly.code = code;
      throw friendly;
    } finally {
      activeDrivePopupPromise = null;
    }
  })();

  activeDrivePopupPromise = run;
  return run;
}

export async function signOutAccount(): Promise<void> {
  clearDriveAccessToken();
  await signOut(auth);
}

export async function getIdTokenHeader(forceRefresh = false): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) return {};
  try {
    const token = await user.getIdToken(forceRefresh);
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
