import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { GoogleGenAI, Type } from '@google/genai';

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

// Deterministic fallback derived from server-side verifier when SESSION_SECRET env var is unset
// so persistent sessions survive server restarts cleanly
const SIGNING_SECRET =
  (process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim()) ||
  crypto.createHmac('sha256', DEFAULT_PASSWORD_SCRYPT_HEX).update('TOP_STORE_SESSION_KEY_V1').digest('hex');

const revokedTokens = new Set<string>();
const loginRateLimiter = new Map<string, { count: number; resetAt: number }>();

let cachedGoogleCerts: Record<string, string> | null = null;
let cachedGoogleCertsExpiresAt = 0;

function resolveProjectDir(): string {
  const candidates = [process.cwd(), '/app/applet', '/var/task'];
  for (const dir of candidates) {
    try {
      if (dir && fs.existsSync(path.join(dir, 'package.json'))) {
        return dir;
      }
    } catch {
      // ignore
    }
  }
  return process.cwd() || '.';
}

function resolveWritableDataDir(projectDir: string): string {
  const primaryDir = path.resolve(projectDir, 'src/data/tables');
  try {
    if (!fs.existsSync(primaryDir)) {
      fs.mkdirSync(primaryDir, { recursive: true });
    }
    const probe = path.join(primaryDir, '.write_probe');
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
    return primaryDir;
  } catch {
    const tmpDir = '/tmp/topstore_data';
    try {
      if (!fs.existsSync(tmpDir)) {
        fs.mkdirSync(tmpDir, { recursive: true });
      }
    } catch {
      // ignore
    }
    return tmpDir;
  }
}

export function verifyAccessPassword(rawPassword: string): { ok: boolean; normalized: string } {
  const normalized = String(rawPassword || '')
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trim()
    .toLowerCase();
  if (!normalized || normalized.length > 128) {
    return { ok: false, normalized: '' };
  }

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
      return { ok: crypto.timingSafeEqual(a, b), normalized };
    }
  }

  const derived = crypto.scryptSync(normalized, PASSWORD_SALT, 64);
  const expected = Buffer.from(DEFAULT_PASSWORD_SCRYPT_HEX, 'hex');
  if (derived.length !== expected.length) {
    return { ok: false, normalized: '' };
  }
  return { ok: crypto.timingSafeEqual(derived, expected), normalized };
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
  const payloadObj = { role, iat: issuedAtMs, exp: expiresAtMs, nonce };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SIGNING_SECRET).update(payloadB64).digest('base64url');
  return {
    token: `${payloadB64}.${sig}`,
    issuedAtMs,
    expiresAtMs
  };
}

function verifySignedSessionToken(token: string | undefined): { valid: boolean; role?: string; exp?: number } {
  if (!token || typeof token !== 'string' || !token.includes('.')) {
    return { valid: false };
  }
  if (revokedTokens.has(token)) {
    return { valid: false };
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return { valid: false };
  }
  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig) {
    return { valid: false };
  }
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
    const role = VALID_ROLES.has(decoded.role) ? decoded.role : 'owner';
    return { valid: true, role, exp: decoded.exp };
  } catch {
    return { valid: false };
  }
}

async function getGooglePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (cachedGoogleCerts && now < cachedGoogleCertsExpiresAt) {
    return cachedGoogleCerts;
  }
  const resp = await fetch(
    'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'
  );
  if (!resp.ok) {
    throw new Error(`Failed to fetch Google certificates (${resp.status})`);
  }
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
): Promise<{ valid: boolean; email?: string; uid?: string }> {
  if (!idToken || typeof idToken !== 'string') {
    return { valid: false };
  }
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    return { valid: false };
  }
  try {
    const [headerB64, payloadB64, sigB64] = parts;
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));

    if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string') {
      return { valid: false };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (
      !payload ||
      payload.aud !== FIREBASE_PROJECT_ID ||
      payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}` ||
      typeof payload.sub !== 'string' ||
      payload.sub.length === 0 ||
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
    if (!pem) {
      return { valid: false };
    }

    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    const sigBuf = Buffer.from(sigB64, 'base64url');
    const verified = verifier.verify(pem, sigBuf);
    if (!verified) {
      return { valid: false };
    }

    return { valid: true, email: payload.email.toLowerCase(), uid: payload.sub };
  } catch {
    return { valid: false };
  }
}

function extractBearerToken(req: express.Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return undefined;
}

function extractCookieToken(req: express.Request): string | undefined {
  const raw = req.headers.cookie;
  if (!raw || typeof raw !== 'string') return undefined;
  const parts = raw.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === SESSION_COOKIE_NAME) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return undefined;
}

function isRequestHttps(req: express.Request): boolean {
  const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return xfProto === 'https' || req.secure || Boolean(process.env.VERCEL);
}

function buildSessionCookieHeader(req: express.Request, value: string, maxAgeSec: number): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${maxAgeSec}`
  ];
  if (isRequestHttps(req)) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  return attrs.join('; ');
}

function isCookieCsrfSafe(req: express.Request): boolean {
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

function extractFirebaseTokenHeader(req: express.Request): string | undefined {
  const raw = req.headers['x-firebase-id-token'];
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  return undefined;
}

async function resolveRequestAuth(
  req: express.Request
): Promise<{ valid: boolean; role?: string; exp?: number; email?: string; token?: string; viaCookie?: boolean }> {
  const bearer = extractBearerToken(req);
  const hmacCheck = verifySignedSessionToken(bearer);
  if (hmacCheck.valid) {
    return { ...hmacCheck, token: bearer, viaCookie: false };
  }

  const cookieToken = extractCookieToken(req);
  if (cookieToken) {
    const cookieCheck = verifySignedSessionToken(cookieToken);
    if (cookieCheck.valid && isCookieCsrfSafe(req)) {
      return { ...cookieCheck, token: cookieToken, viaCookie: true };
    }
  }

  const fbHeader = extractFirebaseTokenHeader(req);
  const candidateJwt = fbHeader || (bearer && bearer.split('.').length === 3 ? bearer : undefined);
  if (candidateJwt) {
    const fbCheck = await verifyFirebaseOwnerIdToken(candidateJwt);
    if (fbCheck.valid) {
      const requestedRole =
        typeof req.headers['x-store-role'] === 'string' && VALID_ROLES.has(req.headers['x-store-role'])
          ? req.headers['x-store-role']
          : 'owner';
      return {
        valid: true,
        role: requestedRole,
        email: fbCheck.email
      };
    }
  }

  return { valid: false };
}

async function requireServerAuth(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  const check = await resolveRequestAuth(req);
  if (!check.valid) {
    return res.status(401).json({
      success: false,
      errorCode: 'UNAUTHORIZED',
      message: 'انتهت الجلسة أو بيانات المصادقة غير صالحة. يرجى تسجيل الدخول.'
    });
  }
  (req as any).authSession = check;
  next();
}

export async function createTopStoreApiApp(options?: { skipFrontend?: boolean }): Promise<express.Express> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '50mb' }));

  const projectDir = resolveProjectDir();
  const READONLY_TABLES_DIR = path.resolve(projectDir, 'src/data/tables');
  const WRITABLE_DATA_DIR = resolveWritableDataDir(projectDir);
  const SYNC_FILE = path.resolve(WRITABLE_DATA_DIR, 'server_synced_data.json');
  const SEED_SYNC_FILE = path.resolve(READONLY_TABLES_DIR, 'server_synced_data.json');
  const BACKUP_FILE = path.resolve(projectDir, 'src/data/user_backup.json');
  const DEVICES_FILE = path.resolve(WRITABLE_DATA_DIR, 'connected_devices.json');

  // Helper to load current local mirror store (used only as offline mirror fallback, never overrides Firestore)
  let serverStore: any = null;
  try {
    if (fs.existsSync(SYNC_FILE)) {
      serverStore = JSON.parse(fs.readFileSync(SYNC_FILE, 'utf-8'));
    } else if (fs.existsSync(SEED_SYNC_FILE)) {
      serverStore = JSON.parse(fs.readFileSync(SEED_SYNC_FILE, 'utf-8'));
    } else if (fs.existsSync(BACKUP_FILE)) {
      serverStore = JSON.parse(fs.readFileSync(BACKUP_FILE, 'utf-8'));
      try {
        fs.writeFileSync(SYNC_FILE, JSON.stringify(serverStore, null, 2), 'utf-8');
      } catch {
        // ignore read-only deploy filesystem
      }
    }
  } catch (err) {
    console.warn('Could not read existing sync file', err);
  }

  // Ensure sw.js and manifest.json are never served stale from browser HTTP cache
  app.use((req, res, next) => {
    if (req.path === '/sw.js' || req.path === '/manifest.json' || req.path === '/manifest.webmanifest') {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      success: true,
      service: 'top-store-api',
      approvedEmail: PRIMARY_OWNER_EMAIL,
      timestamp: Date.now()
    });
  });

  // Rate-limited Server Authentication Endpoint
  app.post('/api/auth/login', async (req, res) => {
    const clientIp = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const now = Date.now();
    const limitState = loginRateLimiter.get(clientIp);
    if (limitState && limitState.resetAt > now && limitState.count >= 15) {
      return res.status(429).json({
        success: false,
        message: 'تم تجاوز الحد الأقصى لمحاولات الدخول. يرجى المحاولة بعد دقائق.'
      });
    }

    const { password, role, email } = req.body || {};
    if (typeof email === 'string' && email.trim().length > 0) {
      if (!APPROVED_OWNER_EMAILS.has(email.trim().toLowerCase())) {
        return res.status(403).json({
          success: false,
          message: `الدخول مقتصر حصراً على البريد المعتمد (${PRIMARY_OWNER_EMAIL})`
        });
      }
    }

    const verification = verifyAccessPassword(String(password || ''));
    if (!verification.ok) {
      const nextCount = limitState && limitState.resetAt > now ? limitState.count + 1 : 1;
      loginRateLimiter.set(clientIp, { count: nextCount, resetAt: now + 10 * 60 * 1000 });
      return res.status(401).json({ success: false, message: 'كلمة المرور غير صحيحة' });
    }

    loginRateLimiter.delete(clientIp);
    const assignedRole = typeof role === 'string' && VALID_ROLES.has(role) ? role : 'owner';
    const session = issueSignedSessionToken(assignedRole);
    const firebaseProof = deriveFirestoreProof();

    res.setHeader('Set-Cookie', buildSessionCookieHeader(req, session.token, SESSION_MAX_AGE_SEC));

    return res.json({
      success: true,
      token: session.token,
      role: assignedRole,
      approvedEmail: PRIMARY_OWNER_EMAIL,
      firebaseProof,
      issuedAtMs: session.issuedAtMs,
      expiresAtMs: session.expiresAtMs,
      timestamp: now
    });
  });

  app.post('/api/auth/verify', async (req, res) => {
    const check = await resolveRequestAuth(req);
    if (!check.valid) {
      return res.status(401).json({ success: false });
    }
    const token = check.token || extractBearerToken(req) || extractCookieToken(req);
    const firebaseProof = deriveFirestoreProof();
    return res.json({
      success: true,
      token,
      role: check.role || 'owner',
      approvedEmail: PRIMARY_OWNER_EMAIL,
      firebaseProof,
      issuedAtMs: Date.now(),
      expiresAtMs: check.exp || Date.now() + SESSION_MAX_AGE_SEC * 1000
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = extractBearerToken(req) || extractCookieToken(req);
    if (token) {
      revokedTokens.add(token);
      if (revokedTokens.size > 5000) {
        revokedTokens.clear();
      }
    }
    res.setHeader('Set-Cookie', buildSessionCookieHeader(req, '', 0));
    return res.json({ success: true });
  });

  let deviceRecords: Record<string, any> = {};
  try {
    if (fs.existsSync(DEVICES_FILE)) {
      deviceRecords = JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf-8'));
    }
  } catch (e) {
    console.warn('Could not read connected_devices.json', e);
  }

  let serverRevision = Number(serverStore?.cloudRevision || Date.now());
  const sseClients = new Set<express.Response>();

  const broadcastSyncUpdate = (originDeviceId?: string) => {
    const payload = JSON.stringify({
      type: 'sync_update',
      revision: serverRevision,
      originDeviceId,
      timestamp: Date.now()
    });
    for (const client of sseClients) {
      try {
        client.write(`data: ${payload}\n\n`);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  if (!options?.skipFrontend) {
    const heartbeatTimer = setInterval(() => {
      for (const client of sseClients) {
        try {
          client.write(`: heartbeat ${Date.now()}\n\n`);
        } catch {
          sseClients.delete(client);
        }
      }
    }, 15000);
    heartbeatTimer.unref?.();
  }

  // Authenticated SSE Stream endpoint (accepts Bearer or short-lived query token from EventSource)
  app.get('/api/sync/stream', async (req, res) => {
    const token = extractBearerToken(req) || (typeof req.query.token === 'string' ? req.query.token : undefined);
    const hmacCheck = verifySignedSessionToken(token);
    const fbCheck = !hmacCheck.valid ? await verifyFirebaseOwnerIdToken(token) : { valid: false };
    if (!hmacCheck.valid && !fbCheck.valid) {
      return res.status(401).json({ success: false, errorCode: 'UNAUTHORIZED' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    res.write(`data: ${JSON.stringify({ type: 'connected', revision: serverRevision, timestamp: Date.now() })}\n\n`);
    sseClients.add(res);

    req.on('close', () => {
      sseClients.delete(res);
    });
  });

  // Pull local mirror data (authenticated, strictly secondary offline mirror to Cloud Firestore)
  app.get('/api/sync/pull', requireServerAuth, (req, res) => {
    try {
      if (fs.existsSync(SYNC_FILE)) {
        serverStore = JSON.parse(fs.readFileSync(SYNC_FILE, 'utf-8'));
      }

      const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId.slice(0, 128) : '';
      const deviceName = typeof req.query.deviceName === 'string' ? req.query.deviceName.slice(0, 128) : '';
      const deviceType = typeof req.query.deviceType === 'string' ? req.query.deviceType.slice(0, 32) : '';
      const browser = typeof req.query.browser === 'string' ? req.query.browser.slice(0, 128) : '';
      const os = typeof req.query.os === 'string' ? req.query.os.slice(0, 128) : '';

      if (deviceId) {
        deviceRecords[deviceId] = {
          deviceId,
          deviceName: deviceName || deviceRecords[deviceId]?.deviceName || 'جهاز متصل',
          deviceType: deviceType || deviceRecords[deviceId]?.deviceType || 'desktop',
          browser: browser || deviceRecords[deviceId]?.browser || 'متصفح',
          os: os || deviceRecords[deviceId]?.os || 'غير محدد',
          lastSyncAt: new Date().toISOString(),
          lastAction: 'pull',
          recordsCount: serverStore?.tables
            ? {
                customers: serverStore.tables.customers?.length || 0,
                orders: serverStore.tables.orders?.length || 0,
                expenses: serverStore.tables.expenses?.length || 0,
                journalEntries: serverStore.tables.journalEntries?.length || 0
              }
            : undefined
        };
        try {
          fs.writeFileSync(DEVICES_FILE, JSON.stringify(deviceRecords, null, 2), 'utf-8');
        } catch {
          // ignore
        }
      }

      res.json({
        success: true,
        data: serverStore,
        revision: Number(serverStore?.cloudRevision || serverRevision),
        timestamp: Date.now()
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Mirror confirmed Cloud Firestore state downward to local server store (authenticated)
  app.post('/api/sync/push', requireServerAuth, (req, res) => {
    try {
      const authSession = (req as any).authSession;
      if (authSession?.role === 'viewer') {
        return res.status(403).json({ success: false, message: 'صلاحية العرض فقط لا تسمح بالتعديل' });
      }

      const { data, device, cloudRevision } = req.body || {};
      if (data && data.tables) {
        const incomingRev = Number(cloudRevision || data.cloudRevision || Date.now());
        const existingRev = Number(serverStore?.cloudRevision || 0);
        // Never allow an older mirror to overwrite a newer confirmed cloudRevision
        if (!existingRev || incomingRev >= existingRev || req.body?.forceMirror) {
          serverStore = { ...data, cloudRevision: incomingRev };
          serverRevision = incomingRev;
          try {
            fs.writeFileSync(SYNC_FILE, JSON.stringify(serverStore, null, 2), 'utf-8');
          } catch {
            // ignore on read-only FS
          }
        }
      }

      if (device && device.deviceId) {
        deviceRecords[device.deviceId] = {
          ...device,
          lastSyncAt: new Date().toISOString(),
          lastAction: 'push',
          recordsCount: data?.tables
            ? {
                customers: data.tables.customers?.length || 0,
                orders: data.tables.orders?.length || 0,
                expenses: data.tables.expenses?.length || 0,
                journalEntries: data.tables.journalEntries?.length || 0
              }
            : undefined
        };
        try {
          fs.writeFileSync(DEVICES_FILE, JSON.stringify(deviceRecords, null, 2), 'utf-8');
        } catch {
          // ignore
        }
      }

      broadcastSyncUpdate(device?.deviceId);

      res.json({
        success: true,
        revision: serverRevision,
        timestamp: Date.now()
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Telemetry endpoint: list connected syncing devices (authenticated)
  app.get('/api/sync/devices', requireServerAuth, (_req, res) => {
    try {
      if (fs.existsSync(DEVICES_FILE)) {
        deviceRecords = JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf-8'));
      }
      const list = Object.values(deviceRecords).sort((a: any, b: any) => {
        return new Date(b.lastSyncAt).getTime() - new Date(a.lastSyncAt).getTime();
      });
      res.json({
        success: true,
        devices: list,
        serverTime: new Date().toISOString()
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Server-Side Smart Assistant Endpoint (authenticated)
  app.post('/api/assistant/chat', requireServerAuth, async (req, res) => {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey.trim() === '') {
      return res.status(503).json({
        success: false,
        errorCode: 'MISSING_API_KEY',
        message: 'مفتاح Gemini API غير مضبوط في إعدادات الخادم (Settings > Secrets).'
      });
    }

    try {
      const { message, history, snapshot, queryDetails } = req.body || {};
      if (!message || typeof message !== 'string') {
        return res.status(400).json({ success: false, message: 'يرجى إدخال نص السؤال.' });
      }

      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
      });

      const systemInstruction = `أنت المحلل المالي والتشغيلي والرقابي الذكي المعتمد لنظام TOP STORE (متجر لوساطة الشراء والتسوق الإلكتروني والشحن من شي إن وعلي إكسبرس في اليمن، العملة الرئيسية: الريال اليمني ر.ي).

قواعد الدقة المطلقة (إلزامي 100%):
1. اعتمد حصرياً على البيانات الحقيقية المحسوبة مسبقاً في (LIVE_STORE_SNAPSHOT) و(QUERY_MATCHED_DETAILS) المرفقة في هذا الطلب.
2. يُمنع منعاً باتاً تخمين أو اختلاق أو تعديل أي رقم أو اسم عميل أو رقم طلب أو حساب. إذا لم تجد معلومة في البيانات المرفقة فاذكر بوضوح أنها غير موجودة في السجلات الحالية.
3. التزم حرفياً بالفروق المحاسبية التالية عند الإجابة:
   - "إجمالي المبيعات": قيمة الطلبات النشطة (غير الملغاة) = salesAndProfit.allTime.totalSales.
   - "مجمل الربح": المبيعات مطروحاً منها تكلفة شراء البضاعة = salesAndProfit.allTime.grossProfit.
   - "صافي الربح المحاسبي": مجمل الربح مطروحاً منه إجمالي المصروفات المعتمدة (التشغيلية + الشحن اللوجستي) = salesAndProfit.allTime.netProfit.
   - "السيولة النقدية الفعلية المتاحة": مجموع أرصدة الحسابات والمحافظ النشطة باستثناء حسابات حقوق الملكية = liquidity.totalCashAndBanks (وهي تختلف عن صافي الربح وتختلف عن ديون العملاء).
   - "ديون العملاء المستحقة لنا (الموجبة)": مجموع الأرصدة الموجبة على العملاء المدينين فقط = customersLedger.totalPositiveCustomerDebts.
   - "الأرصدة الدائنة للعملاء (لهم عندنا)": المبالغ المسددة مقدماً من العملاء = customersLedger.totalNegativeCustomerCredits.
   - "صافي أرصدة العملاء": الموجب ناقص السالب = customersLedger.netCustomerBalances.
   - "إجمالي المصروفات": يشمل المصروفات التشغيلية + مصروفات الشحن اللوجستي المرتبطة بالشحنات = expensesSummary.totalExpensesAllActive.
4. يمكنك تحليل أي قطاع في النظام بشكل شامل: المبيعات والأرباح، السيولة والمحافظ وبطاقات الفيزا، العملاء والذمم، المصروفات وتصنيفاتها وشهورها، الشحنات، دفعات الشراء، الموصلين والعهد والمستحقات، العمال ومصروفاتهم، الذمم الأخرى والسلف، الشركاء ورأس المال، الأقساط، التسويق والحملات، دفتر اليومية والمطابقة المحاسبية، وفحص سلامة النظام.
5. نسق الإجابة باللغة العربية الواضحة والمنظمة بنقاط واضحة، بدون حشو، مع إظهار المعادلات أو التفصيل عند السؤال عن سبب رقم أو كيفية حسابه.
6. في حقل suggestedActions، اختر فقط من معرفات التبويبات الصحيحة:
   dashboard, analytics, orders, installments, couriers, invoices, purchase-batches, marketing, customers, workers, accounts, expenses, shipments, journal, receivables.`;

      const recentHistory = Array.isArray(history)
        ? history
            .slice(-6)
            .filter((h: any) => h && typeof h.text === 'string' && h.text.trim())
            .map((h: any) => ({
              role: h.sender === 'user' ? 'user' : 'model',
              parts: [{ text: h.text }]
            }))
        : [];

      const groundedTurnPrompt = `سؤال المستخدم: ${message}

=== LIVE_STORE_SNAPSHOT (البيانات الحقيقية المتزامنة لحظياً 100%) ===
${JSON.stringify(snapshot || {})}

=== QUERY_MATCHED_DETAILS (تفاصيل السجلات المطابقة لسؤال المستخدم) ===
${JSON.stringify(queryDetails || {})}`;

      const contents = [
        ...recentHistory,
        {
          role: 'user',
          parts: [{ text: groundedTurnPrompt }]
        }
      ];

      const validTabs = [
        'dashboard',
        'analytics',
        'orders',
        'installments',
        'couriers',
        'invoices',
        'purchase-batches',
        'marketing',
        'customers',
        'workers',
        'accounts',
        'expenses',
        'shipments',
        'journal',
        'receivables'
      ];

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents,
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              reply: {
                type: Type.STRING,
                description: 'الإجابة العربية الشاملة والدقيقة 100% المبنية حصراً على بيانات النظام المرفقة'
              },
              intent: {
                type: Type.STRING,
                description: 'تصنيف نية السؤال مثل profit_analysis أو customers_ledger أو full_audit'
              },
              summaryMetrics: {
                type: Type.ARRAY,
                description: 'من 0 إلى 4 مؤشرات رقمية مختصرة دقيقة مرتبطة بالسؤال',
                items: {
                  type: Type.OBJECT,
                  properties: {
                    label: { type: Type.STRING },
                    value: { type: Type.STRING },
                    tone: { type: Type.STRING, enum: ['positive', 'warning', 'danger', 'neutral'] }
                  },
                  required: ['label', 'value']
                }
              },
              suggestedActions: {
                type: Type.ARRAY,
                description: 'من 0 إلى 3 أزرار انتقال سريعة لأقسام النظام ذات الصلة',
                items: {
                  type: Type.OBJECT,
                  properties: {
                    label: { type: Type.STRING },
                    targetTab: { type: Type.STRING, enum: validTabs }
                  },
                  required: ['label', 'targetTab']
                }
              }
            },
            required: ['reply', 'intent']
          }
        }
      });

      const rawText = response.text || '';
      let parsed: any = null;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = {
          reply: rawText || 'تم تحليل البيانات بنجاح.',
          intent: 'ai_analysis',
          summaryMetrics: [],
          suggestedActions: []
        };
      }

      const toneColorMap: Record<string, string> = {
        positive: 'text-emerald-700',
        warning: 'text-amber-700',
        danger: 'text-rose-700',
        neutral: 'text-slate-800'
      };

      return res.json({
        success: true,
        data: {
          reply: String(parsed.reply || ''),
          intent: String(parsed.intent || 'ai_analysis'),
          summaryMetrics: Array.isArray(parsed.summaryMetrics)
            ? parsed.summaryMetrics.slice(0, 4).map((m: any) => ({
                label: String(m.label || ''),
                value: String(m.value || ''),
                color: toneColorMap[String(m.tone || 'neutral')] || 'text-slate-800'
              }))
            : [],
          suggestedActions: Array.isArray(parsed.suggestedActions)
            ? parsed.suggestedActions
                .filter((a: any) => a && validTabs.includes(a.targetTab))
                .slice(0, 3)
                .map((a: any) => ({ label: String(a.label || 'عرض القسم'), targetTab: String(a.targetTab) }))
            : []
        }
      });
    } catch (err: any) {
      const msg = String(err?.message || err || 'Unknown error');
      const isAuthErr =
        msg.includes('PERMISSION_DENIED') ||
        msg.includes('API_KEY_INVALID') ||
        msg.includes('API key') ||
        err?.status === 403 ||
        err?.status === 401;

      console.error('[Assistant API Error]', msg);
      return res.status(isAuthErr ? 403 : 500).json({
        success: false,
        errorCode: isAuthErr ? 'API_KEY_INVALID' : 'AI_EXECUTION_ERROR',
        message: isAuthErr
          ? 'تعذر التحقق من مفتاح Gemini API. يرجى التأكد من المفتاح في Settings > Secrets.'
          : msg
      });
    }
  });

  if (!options?.skipFrontend) {
    const isProd = process.env.NODE_ENV === 'production';
    if (!isProd) {
      const vitePkg = 'vite';
      const { createServer: createViteServer } = await import(/* @vite-ignore */ vitePkg);
      const vite = await createViteServer({
        server: {
          middlewareMode: true,
          host: '0.0.0.0',
          port: 3000,
          hmr: false,
          watch: null
        },
        appType: 'spa'
      });
      app.use(vite.middlewares);
    } else {
      app.use(express.static(path.resolve(projectDir, 'dist')));
      app.get('*', (_req, res) => {
        res.sendFile(path.resolve(projectDir, 'dist/index.html'));
      });
    }
  }

  return app;
}

export async function startServer() {
  const PORT = Number(process.env.PORT || 3000);
  const HOST = '0.0.0.0';
  const app = await createTopStoreApiApp({ skipFrontend: false });
  return app.listen(PORT, HOST, () => {
    console.log(`Top Store server running on http://${HOST}:${PORT}`);
  });
}

if (!process.env.VERCEL && process.env.TOPSTORE_SKIP_AUTOSTART !== '1') {
  void startServer();
}
