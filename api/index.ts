import type { IncomingMessage, ServerResponse } from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

// Server-side salted scrypt verifier (zero plaintext password stored in source code)
const PASSWORD_SALT = 'topstore_v2_salt_2026';
const DEFAULT_PASSWORD_SCRYPT_HEX =
  '1bb5911356d24e5e57b8cfac651bd828f0e163a16936b80d49a89aee832300d73ec4d7286b939c089a4c22a78917cdfb7ad41d84b00e6b6216ff92abc94c6803';
const FIRESTORE_PROOF_CONTEXT = 'TOP_STORE_FIRESTORE_SESSION_GATE_V1';
const PRIMARY_OWNER_EMAIL = 'mmjly099@gmail.com';
const APPROVED_OWNER_EMAILS = new Set([PRIMARY_OWNER_EMAIL, 'm1193883q@gmail.com']);
const FIREBASE_PROJECT_ID = 'ai-studio-applet-webapp-ff5f6';
const VALID_ROLES = new Set(['owner', 'manager', 'accountant', 'cashier', 'viewer']);

const SESSION_COOKIE_NAME = 'topstore_session';
const SESSION_MAX_AGE_SEC = 365 * 24 * 60 * 60;

// Deterministic fallback derived only from server-side verifier so tokens stay valid across Vercel serverless cold starts
// when SESSION_SECRET env var is not configured
const SIGNING_SECRET =
  (process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim()) ||
  crypto.createHmac('sha256', DEFAULT_PASSWORD_SCRYPT_HEX).update('TOP_STORE_SESSION_KEY_V1').digest('hex');

const revokedTokens = new Set<string>();
const loginRateLimiter = new Map<string, { count: number; resetAt: number }>();

let cachedGoogleCerts: Record<string, string> | null = null;
let cachedGoogleCertsExpiresAt = 0;

interface ApiRequest extends IncomingMessage {
  body?: any;
  query?: Record<string, string | string[] | undefined>;
}

function sendJson(res: ServerResponse, status: number, payload: Record<string, any>): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function getClientIp(req: ApiRequest): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return String(req.socket?.remoteAddress || 'unknown');
}

function normalizePathname(req: ApiRequest): { pathname: string; searchParams: URLSearchParams } {
  const parsed = new URL(req.url || '/', 'http://localhost');
  const queryParam =
    parsed.searchParams.get('__ts_path') ??
    (typeof req.query?.__ts_path === 'string'
      ? req.query.__ts_path
      : Array.isArray(req.query?.__ts_path)
      ? req.query.__ts_path[0]
      : null);

  if (queryParam !== null && queryParam !== undefined) {
    parsed.searchParams.delete('__ts_path');
    const cleanSub = String(queryParam).replace(/^\/+/, '');
    return {
      pathname: `/api/${cleanSub}`.replace(/\/+$/, '') || '/api',
      searchParams: parsed.searchParams
    };
  }

  let pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  if (!pathname.startsWith('/api')) {
    pathname = `/api${pathname.startsWith('/') ? '' : '/'}${pathname}`;
  }
  return { pathname, searchParams: parsed.searchParams };
}

async function readJsonBody(req: ApiRequest): Promise<any> {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object') return req.body;
    if (typeof req.body === 'string') {
      try {
        return JSON.parse(req.body);
      } catch {
        return {};
      }
    }
  }

  return await new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const MAX_BYTES = 25 * 1024 * 1024;
    let settled = false;

    const finish = (val: any) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    req.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.length;
      if (total > MAX_BYTES) {
        finish({});
        req.destroy();
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (chunks.length === 0) return finish({});
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        finish(text ? JSON.parse(text) : {});
      } catch {
        finish({});
      }
    });

    req.on('error', () => finish({}));
  });
}

function verifyAccessPassword(rawPassword: string): boolean {
  const normalized = String(rawPassword || '')
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trim()
    .toLowerCase();
  if (!normalized || normalized.length > 128) return false;

  const envPassword = process.env.TOPSTORE_ACCESS_PASSWORD;
  if (envPassword && envPassword.trim().length > 0) {
    const cleanedEnv = envPassword
      .trim()
      .replace(/^["'](.*)["']$/, '$1')
      .trim()
      .toLowerCase();
    if (cleanedEnv.length > 0) {
      const a = crypto.createHash('sha256').update(normalized, 'utf8').digest();
      const b = crypto.createHash('sha256').update(cleanedEnv, 'utf8').digest();
      return crypto.timingSafeEqual(a, b);
    }
  }

  const derived = crypto.scryptSync(normalized, PASSWORD_SALT, 64);
  const expected = Buffer.from(DEFAULT_PASSWORD_SCRYPT_HEX, 'hex');
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

function deriveFirestoreProof(): string {
  return crypto
    .createHmac('sha256', DEFAULT_PASSWORD_SCRYPT_HEX)
    .update(FIRESTORE_PROOF_CONTEXT)
    .digest('hex');
}

function issueSignedSessionToken(role: string): { token: string; issuedAtMs: number; expiresAtMs: number } {
  const issuedAtMs = Date.now();
  const expiresAtMs = issuedAtMs + SESSION_MAX_AGE_SEC * 1000;
  const nonce = crypto.randomBytes(12).toString('hex');
  const payloadB64 = Buffer.from(JSON.stringify({ role, iat: issuedAtMs, exp: expiresAtMs, nonce }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SIGNING_SECRET).update(payloadB64).digest('base64url');
  return { token: `${payloadB64}.${sig}`, issuedAtMs, expiresAtMs };
}

function verifySignedSessionToken(token: string | undefined): { valid: boolean; role?: string; exp?: number } {
  if (!token || typeof token !== 'string' || !token.includes('.') || revokedTokens.has(token)) {
    return { valid: false };
  }
  const parts = token.split('.');
  if (parts.length !== 2) return { valid: false };
  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig) return { valid: false };

  const expectedSig = crypto.createHmac('sha256', SIGNING_SECRET).update(payloadB64).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false };
  }
  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!decoded || typeof decoded.exp !== 'number' || decoded.exp <= Date.now()) {
      return { valid: false };
    }
    return {
      valid: true,
      role: VALID_ROLES.has(decoded.role) ? decoded.role : 'owner',
      exp: decoded.exp
    };
  } catch {
    return { valid: false };
  }
}

async function getGooglePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (cachedGoogleCerts && now < cachedGoogleCertsExpiresAt) return cachedGoogleCerts;
  const resp = await fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com');
  if (!resp.ok) throw new Error('Cert fetch failed');
  const certs = (await resp.json()) as Record<string, string>;
  const cc = resp.headers.get('cache-control') || '';
  const match = cc.match(/max-age=(\d+)/i);
  const maxAgeSec = match ? Math.max(60, Math.min(86400, Number(match[1]))) : 3600;
  cachedGoogleCerts = certs;
  cachedGoogleCertsExpiresAt = now + maxAgeSec * 1000;
  return certs;
}

async function verifyFirebaseOwnerIdToken(
  idToken: string | undefined
): Promise<{ valid: boolean; email?: string }> {
  if (!idToken || typeof idToken !== 'string') return { valid: false };
  const parts = idToken.split('.');
  if (parts.length !== 3) return { valid: false };
  try {
    const [headerB64, payloadB64, sigB64] = parts;
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string') return { valid: false };

    const nowSec = Math.floor(Date.now() / 1000);
    if (
      !payload ||
      payload.aud !== FIREBASE_PROJECT_ID ||
      payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}` ||
      typeof payload.sub !== 'string' ||
      typeof payload.exp !== 'number' ||
      payload.exp <= nowSec ||
      typeof payload.iat !== 'number' ||
      payload.iat > nowSec + 300 ||
      payload.email_verified !== true ||
      typeof payload.email !== 'string' ||
      !APPROVED_OWNER_EMAILS.has(payload.email.toLowerCase())
    ) {
      return { valid: false };
    }

    const certs = await getGooglePublicCerts();
    const pem = certs[header.kid];
    if (!pem) return { valid: false };

    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    if (!verifier.verify(pem, Buffer.from(sigB64, 'base64url'))) return { valid: false };
    return { valid: true, email: payload.email.toLowerCase() };
  } catch {
    return { valid: false };
  }
}

function extractBearerToken(req: ApiRequest): string | undefined {
  const raw = req.headers.authorization;
  if (typeof raw === 'string' && raw.startsWith('Bearer ')) return raw.slice(7).trim();
  return undefined;
}

function extractCookieToken(req: ApiRequest): string | undefined {
  const raw = req.headers.cookie;
  if (!raw || typeof raw !== 'string') return undefined;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === SESSION_COOKIE_NAME) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return undefined;
}

function buildSessionCookieHeader(req: ApiRequest, value: string, maxAgeSec: number): string {
  const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const isHttps = xfProto === 'https' || Boolean(process.env.VERCEL);
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${maxAgeSec}`
  ];
  if (isHttps) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  return attrs.join('; ');
}

function isCookieCsrfSafe(req: ApiRequest): boolean {
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  if (req.headers['x-requested-with']) return true;
  const origin = String(req.headers.origin || '').trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

async function resolveAuth(req: ApiRequest): Promise<{ valid: boolean; role?: string; exp?: number; token?: string }> {
  const bearer = extractBearerToken(req);
  const hmac = verifySignedSessionToken(bearer);
  if (hmac.valid) return { ...hmac, token: bearer };

  const cookieToken = extractCookieToken(req);
  if (cookieToken) {
    const cookieCheck = verifySignedSessionToken(cookieToken);
    if (cookieCheck.valid && isCookieCsrfSafe(req)) {
      return { ...cookieCheck, token: cookieToken };
    }
  }

  const fbHeader = typeof req.headers['x-firebase-id-token'] === 'string' ? req.headers['x-firebase-id-token'].trim() : undefined;
  const jwt = fbHeader || (bearer && bearer.split('.').length === 3 ? bearer : undefined);
  if (jwt) {
    const fb = await verifyFirebaseOwnerIdToken(jwt);
    if (fb.valid) {
      const roleHeader = typeof req.headers['x-store-role'] === 'string' ? req.headers['x-store-role'] : 'owner';
      return { valid: true, role: VALID_ROLES.has(roleHeader) ? roleHeader : 'owner' };
    }
  }
  return { valid: false };
}

function resolveProjectDir(): string {
  for (const dir of [process.cwd(), '/var/task', '/app/applet']) {
    try {
      if (dir && fs.existsSync(path.join(dir, 'src/data'))) return dir;
    } catch {
      // ignore
    }
  }
  return process.cwd() || '.';
}

const TMP_DIR = '/tmp/topstore_data';
const TMP_SYNC_FILE = path.join(TMP_DIR, 'server_synced_data.json');
const TMP_DEVICES_FILE = path.join(TMP_DIR, 'connected_devices.json');

function loadStoreSnapshot(): any | null {
  const projectDir = resolveProjectDir();
  const candidates = [
    TMP_SYNC_FILE,
    path.join(projectDir, 'src/data/tables/server_synced_data.json'),
    path.join(projectDir, 'src/data/user_backup.json')
  ];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && parsed.tables) return parsed;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function saveStoreSnapshot(snapshot: any): void {
  try {
    if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });
    fs.writeFileSync(TMP_SYNC_FILE, JSON.stringify(snapshot), 'utf8');
  } catch {
    // ignore
  }
}

function loadDevices(): Record<string, any> {
  const projectDir = resolveProjectDir();
  for (const file of [TMP_DEVICES_FILE, path.join(projectDir, 'src/data/tables/connected_devices.json')]) {
    try {
      if (fs.existsSync(file)) {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      }
    } catch {
      // ignore
    }
  }
  return {};
}

function saveDevices(records: Record<string, any>): void {
  try {
    if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });
    fs.writeFileSync(TMP_DEVICES_FILE, JSON.stringify(records, null, 2), 'utf8');
  } catch {
    // ignore
  }
}

export default async function handler(req: ApiRequest, res: ServerResponse) {
  try {
    const method = (req.method || 'GET').toUpperCase();
    const { pathname, searchParams } = normalizePathname(req);

    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (pathname === '/api/health' && method === 'GET') {
      return sendJson(res, 200, {
        success: true,
        service: 'top-store-api',
        runtime: 'vercel-serverless',
        timestamp: Date.now()
      });
    }

    if (pathname === '/api/auth/login' && method === 'POST') {
      const clientIp = getClientIp(req);
      const now = Date.now();
      const limitState = loginRateLimiter.get(clientIp);
      if (limitState && limitState.resetAt > now && limitState.count >= 15) {
        return sendJson(res, 429, {
          success: false,
          message: 'تم تجاوز الحد الأقصى لمحاولات الدخول. يرجى المحاولة بعد دقائق.'
        });
      }

      const body = await readJsonBody(req);
      const password = String(body?.password || '');
      const role = typeof body?.role === 'string' && VALID_ROLES.has(body.role) ? body.role : 'owner';

      if (!verifyAccessPassword(password)) {
        const nextCount = limitState && limitState.resetAt > now ? limitState.count + 1 : 1;
        loginRateLimiter.set(clientIp, { count: nextCount, resetAt: now + 10 * 60 * 1000 });
        return sendJson(res, 401, {
          success: false,
          message: 'كلمة المرور غير صحيحة'
        });
      }

      loginRateLimiter.delete(clientIp);
      const session = issueSignedSessionToken(role);
      const firebaseProof = deriveFirestoreProof();

      res.setHeader('Set-Cookie', buildSessionCookieHeader(req, session.token, SESSION_MAX_AGE_SEC));

      return sendJson(res, 200, {
        success: true,
        token: session.token,
        role,
        firebaseProof,
        issuedAtMs: session.issuedAtMs,
        expiresAtMs: session.expiresAtMs,
        timestamp: now
      });
    }

    if (pathname === '/api/auth/verify' && method === 'POST') {
      const authCheck = await resolveAuth(req);
      if (!authCheck.valid) return sendJson(res, 401, { success: false });
      const token = authCheck.token || extractBearerToken(req) || extractCookieToken(req);
      return sendJson(res, 200, {
        success: true,
        token,
        role: authCheck.role || 'owner',
        firebaseProof: deriveFirestoreProof(),
        issuedAtMs: Date.now(),
        expiresAtMs: authCheck.exp || Date.now() + SESSION_MAX_AGE_SEC * 1000
      });
    }

    if (pathname === '/api/auth/logout' && method === 'POST') {
      const token = extractBearerToken(req) || extractCookieToken(req);
      if (token) {
        revokedTokens.add(token);
        if (revokedTokens.size > 5000) revokedTokens.clear();
      }
      res.setHeader('Set-Cookie', buildSessionCookieHeader(req, '', 0));
      return sendJson(res, 200, { success: true });
    }

    if (pathname === '/api/sync/pull' && method === 'GET') {
      const authCheck = await resolveAuth(req);
      if (!authCheck.valid) {
        return sendJson(res, 401, {
          success: false,
          errorCode: 'UNAUTHORIZED',
          message: 'انتهت الجلسة أو بيانات المصادقة غير صالحة. يرجى تسجيل الدخول.'
        });
      }

      const store = loadStoreSnapshot();
      const deviceId = (searchParams.get('deviceId') || '').slice(0, 128);
      if (deviceId) {
        const devices = loadDevices();
        devices[deviceId] = {
          deviceId,
          deviceName: (searchParams.get('deviceName') || devices[deviceId]?.deviceName || 'جهاز متصل').slice(0, 128),
          deviceType: (searchParams.get('deviceType') || devices[deviceId]?.deviceType || 'desktop').slice(0, 32),
          browser: (searchParams.get('browser') || devices[deviceId]?.browser || 'متصفح').slice(0, 128),
          os: (searchParams.get('os') || devices[deviceId]?.os || 'غير محدد').slice(0, 128),
          lastSyncAt: new Date().toISOString(),
          lastAction: 'pull',
          recordsCount: store?.tables
            ? {
                customers: store.tables.customers?.length || 0,
                orders: store.tables.orders?.length || 0,
                expenses: store.tables.expenses?.length || 0,
                journalEntries: store.tables.journalEntries?.length || 0
              }
            : undefined
        };
        saveDevices(devices);
      }

      return sendJson(res, 200, {
        success: true,
        data: store,
        revision: Number(store?.cloudRevision || Date.now()),
        timestamp: Date.now()
      });
    }

    if (pathname === '/api/sync/push' && method === 'POST') {
      const authCheck = await resolveAuth(req);
      if (!authCheck.valid) {
        return sendJson(res, 401, {
          success: false,
          errorCode: 'UNAUTHORIZED',
          message: 'انتهت الجلسة أو بيانات المصادقة غير صالحة. يرجى تسجيل الدخول.'
        });
      }
      if (authCheck.role === 'viewer') {
        return sendJson(res, 403, { success: false, message: 'صلاحية العرض فقط لا تسمح بالتعديل' });
      }

      const body = await readJsonBody(req);
      const { data, device, cloudRevision, forceMirror } = body || {};
      let revision = Number(cloudRevision || data?.cloudRevision || Date.now());
      if (data && data.tables) {
        const current = loadStoreSnapshot();
        const existingRev = Number(current?.cloudRevision || 0);
        if (!existingRev || revision >= existingRev || forceMirror) {
          saveStoreSnapshot({ ...data, cloudRevision: revision });
        } else {
          revision = existingRev;
        }
      }

      if (device && device.deviceId) {
        const devices = loadDevices();
        devices[String(device.deviceId).slice(0, 128)] = {
          ...device,
          lastSyncAt: new Date().toISOString(),
          lastAction: 'push'
        };
        saveDevices(devices);
      }

      return sendJson(res, 200, { success: true, revision, timestamp: Date.now() });
    }

    if (pathname === '/api/sync/devices' && method === 'GET') {
      const authCheck = await resolveAuth(req);
      if (!authCheck.valid) {
        return sendJson(res, 401, { success: false, errorCode: 'UNAUTHORIZED' });
      }
      const list = Object.values(loadDevices()).sort((a: any, b: any) => {
        return new Date(b.lastSyncAt || 0).getTime() - new Date(a.lastSyncAt || 0).getTime();
      });
      return sendJson(res, 200, {
        success: true,
        devices: list,
        serverTime: new Date().toISOString()
      });
    }

    if (pathname === '/api/assistant/chat' && method === 'POST') {
      const authCheck = await resolveAuth(req);
      if (!authCheck.valid) {
        return sendJson(res, 401, { success: false, errorCode: 'UNAUTHORIZED' });
      }
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey || !apiKey.trim()) {
        return sendJson(res, 503, {
          success: false,
          errorCode: 'MISSING_API_KEY',
          message: 'مفتاح Gemini API غير مضبوط في إعدادات الخادم (Environment Variables).'
        });
      }

      const body = await readJsonBody(req);
      const { message, history, snapshot, queryDetails } = body || {};
      if (!message || typeof message !== 'string') {
        return sendJson(res, 400, { success: false, message: 'يرجى إدخال نص السؤال.' });
      }

      const { GoogleGenAI } = await import('@google/genai');
      const ai = new GoogleGenAI({ apiKey });
      const recentHistory = Array.isArray(history)
        ? history
            .slice(-6)
            .filter((h: any) => h && typeof h.text === 'string' && h.text.trim())
            .map((h: any) => ({ role: h.sender === 'user' ? 'user' : 'model', parts: [{ text: h.text }] }))
        : [];
      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [
          ...recentHistory,
          {
            role: 'user',
            parts: [
              {
                text: `أنت المساعد المالي لنظام TOP STORE. اعتمد حصراً على البيانات المرفقة:\nسؤال: ${message}\nSNAPSHOT: ${JSON.stringify(snapshot || {})}\nDETAILS: ${JSON.stringify(queryDetails || {})}`
              }
            ]
          }
        ]
      });

      return sendJson(res, 200, {
        success: true,
        data: {
          reply: String(response.text || 'تم تحليل البيانات بنجاح.'),
          intent: 'ai_analysis',
          summaryMetrics: [],
          suggestedActions: []
        }
      });
    }

    return sendJson(res, 404, { success: false, errorCode: 'NOT_FOUND', path: pathname });
  } catch (err: any) {
    console.error('[Vercel API Error]', err?.message || err);
    return sendJson(res, 500, {
      success: false,
      errorCode: 'INTERNAL_ERROR',
      message: 'حدث خطأ غير متوقع في خادم التحقق.'
    });
  }
}
