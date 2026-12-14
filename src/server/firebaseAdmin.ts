import { initializeApp, getApps, cert, App, ServiceAccount } from 'firebase-admin/app';
import { getAuth, Auth, DecodedIdToken } from 'firebase-admin/auth';
import { getFirestore, Firestore } from 'firebase-admin/firestore';

let cachedApp: App | null = null;
let cachedDb: Firestore | null = null;
let cachedAuth: Auth | null = null;

/**
 * Safely parses FIREBASE_SERVICE_ACCOUNT_JSON from environment variables.
 * Supports:
 * - Standard JSON string with escaped `\n` in `private_key`
 * - JSON string wrapped in extra quotes
 * - Raw JSON containing literal unescaped newlines inside string values (common when pasted in Vercel UI)
 * - Base64-encoded JSON
 */
export function parseServiceAccountJson(raw: string): (ServiceAccount & { project_id?: string; private_key?: string; client_email?: string }) | null {
  if (!raw || typeof raw !== 'string') return null;

  let text = raw.trim();
  if (!text) return null;

  // Strip surrounding single or double quotes if present
  if (
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('"') && text.endsWith('"'))
  ) {
    try {
      const unquoted = JSON.parse(text);
      if (typeof unquoted === 'string') {
        text = unquoted.trim();
      }
    } catch {
      text = text.slice(1, -1).trim();
    }
  }

  // Decode Base64 if it doesn't look like JSON object
  if (!text.startsWith('{')) {
    try {
      const decoded = Buffer.from(text, 'base64').toString('utf8').trim();
      if (decoded.startsWith('{')) {
        text = decoded;
      }
    } catch {
      // continue to JSON parse attempt
    }
  }

  const normalizeKey = (obj: any) => {
    if (obj && typeof obj.private_key === 'string') {
      obj.private_key = obj.private_key.replace(/\\n/g, '\n');
    }
    return obj;
  };

  try {
    return normalizeKey(JSON.parse(text));
  } catch {
    // Handle literal newlines inside JSON string literals (e.g. private_key pasted raw)
    try {
      let inString = false;
      let escaped = false;
      let sanitized = '';

      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (escaped) {
          sanitized += ch;
          escaped = false;
          continue;
        }
        if (ch === '\\') {
          sanitized += ch;
          escaped = true;
          continue;
        }
        if (ch === '"') {
          inString = !inString;
          sanitized += ch;
          continue;
        }
        if (inString && (ch === '\n' || ch === '\r')) {
          if (ch === '\r' && text[i + 1] === '\n') i++;
          sanitized += '\\n';
          continue;
        }
        sanitized += ch;
      }

      return normalizeKey(JSON.parse(sanitized));
    } catch (err) {
      console.error('Error parsing FIREBASE_SERVICE_ACCOUNT_JSON:', err);
      return null;
    }
  }
}

export function isAdminSdkConfigured(): boolean {
  return Boolean(
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON ||
      process.env.GOOGLE_APPLICATION_CREDENTIALS ||
      (process.env.FIREBASE_PROJECT_ID &&
        process.env.FIREBASE_CLIENT_EMAIL &&
        process.env.FIREBASE_PRIVATE_KEY)
  );
}

export function getAdminApp(): App | null {
  if (cachedApp) return cachedApp;

  const existing = getApps();
  if (existing.length > 0) {
    cachedApp = existing[0];
    return cachedApp;
  }

  try {
    const serviceAccountRaw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (serviceAccountRaw) {
      const serviceAccount = parseServiceAccountJson(serviceAccountRaw);
      if (!serviceAccount || !serviceAccount.client_email || !serviceAccount.private_key) {
        console.error('FIREBASE_SERVICE_ACCOUNT_JSON parsed but is missing client_email or private_key.');
        return null;
      }
      cachedApp = initializeApp({
        credential: cert(serviceAccount),
        projectId: serviceAccount.project_id || process.env.FIREBASE_PROJECT_ID || 'cuaderno-bodega-prod',
      });
      return cachedApp;
    }

    if (
      process.env.FIREBASE_PROJECT_ID &&
      process.env.FIREBASE_CLIENT_EMAIL &&
      process.env.FIREBASE_PRIVATE_KEY
    ) {
      cachedApp = initializeApp({
        credential: cert({
          projectId: process.env.FIREBASE_PROJECT_ID,
          clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
          privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
        }),
        projectId: process.env.FIREBASE_PROJECT_ID,
      });
      return cachedApp;
    }

    if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      cachedApp = initializeApp({
        projectId: process.env.FIREBASE_PROJECT_ID || 'cuaderno-bodega-prod',
      });
      return cachedApp;
    }
  } catch (err) {
    console.error('Error initializing Firebase Admin SDK:', err);
  }

  return null;
}

export function getAdminAuth(): Auth | null {
  if (cachedAuth) return cachedAuth;
  const app = getAdminApp();
  if (!app) return null;
  cachedAuth = getAuth(app);
  return cachedAuth;
}

export function getAdminDb(): Firestore | null {
  if (cachedDb) return cachedDb;
  const app = getAdminApp();
  if (!app) return null;
  cachedDb = getFirestore(app);
  return cachedDb;
}

export async function verifyBearerToken(authHeader?: string | null): Promise<DecodedIdToken | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const adminAuth = getAdminAuth();
  if (!adminAuth) return null;

  const token = authHeader.slice(7).trim();
  if (!token) return null;

  try {
    return await adminAuth.verifyIdToken(token);
  } catch {
    return null;
  }
}
