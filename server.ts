import express from 'express';
import { createServer as createViteServer } from 'vite';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Server-side salted scrypt verifier (zero plaintext password stored in source code)
const PASSWORD_SALT = 'topstore_v2_salt_2026';
const DEFAULT_PASSWORD_SCRYPT_HEX =
  '1bb5911356d24e5e57b8cfac651bd828f0e163a16936b80d49a89aee832300d73ec4d7286b939c089a4c22a78917cdfb7ad41d84b00e6b6216ff92abc94c6803';
const FIRESTORE_PROOF_CONTEXT = 'TOP_STORE_FIRESTORE_SESSION_GATE_V1';
const VALID_ROLES = new Set(['owner', 'manager', 'accountant', 'cashier', 'viewer']);

// Ephemeral HMAC signing key if SESSION_SECRET env var is not configured
const SIGNING_SECRET =
  (process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim()) ||
  crypto.randomBytes(32).toString('hex');

const revokedTokens = new Set<string>();
const loginRateLimiter = new Map<string, { count: number; resetAt: number }>();

function verifyAccessPassword(rawPassword: string): { ok: boolean; normalized: string } {
  const normalized = String(rawPassword || '')
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trim()
    .toLowerCase();
  if (!normalized || normalized.length > 128) {
    return { ok: false, normalized: '' };
  }

  const envPassword = process.env.TOPSTORE_ACCESS_PASSWORD;
  if (envPassword && envPassword.trim().length > 0) {
    const expectedNorm = envPassword.trim().toLowerCase();
    const a = crypto.createHash('sha256').update(normalized, 'utf8').digest();
    const b = crypto.createHash('sha256').update(expectedNorm, 'utf8').digest();
    return { ok: crypto.timingSafeEqual(a, b), normalized };
  }

  const derived = crypto.scryptSync(normalized, PASSWORD_SALT, 64);
  const expected = Buffer.from(DEFAULT_PASSWORD_SCRYPT_HEX, 'hex');
  if (derived.length !== expected.length) {
    return { ok: false, normalized: '' };
  }
  return { ok: crypto.timingSafeEqual(derived, expected), normalized };
}

function issueSignedSessionToken(role: string): { token: string; issuedAtMs: number; expiresAtMs: number } {
  const issuedAtMs = Date.now();
  const expiresAtMs = issuedAtMs + 24 * 60 * 60 * 1000;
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
  const [payloadB64, sig] = token.split('.');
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

function extractBearerToken(req: express.Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return undefined;
}

function requireServerAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const token = extractBearerToken(req);
  const check = verifySignedSessionToken(token);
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

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  const PORT = 3000;
  const HOST = '0.0.0.0';

  app.use(express.json({ limit: '50mb' }));

  const DATA_DIR = path.resolve(__dirname, 'src/data/tables');
  const SYNC_FILE = path.resolve(DATA_DIR, 'server_synced_data.json');
  const BACKUP_FILE = path.resolve(__dirname, 'src/data/user_backup.json');
  const DEVICES_FILE = path.resolve(DATA_DIR, 'connected_devices.json');

  if (!fs.existsSync(DATA_DIR)) {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    } catch (e) {
      console.warn('Could not create DATA_DIR', e);
    }
  }

  // Helper to load current local mirror store (used only as offline mirror fallback, never overrides Firestore)
  let serverStore: any = null;
  try {
    if (fs.existsSync(SYNC_FILE)) {
      serverStore = JSON.parse(fs.readFileSync(SYNC_FILE, 'utf-8'));
    } else if (fs.existsSync(BACKUP_FILE)) {
      serverStore = JSON.parse(fs.readFileSync(BACKUP_FILE, 'utf-8'));
      fs.writeFileSync(SYNC_FILE, JSON.stringify(serverStore, null, 2), 'utf-8');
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

  // Rate-limited Server Authentication Endpoint
  app.post('/api/auth/login', (req, res) => {
    const clientIp = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const now = Date.now();
    const limitState = loginRateLimiter.get(clientIp);
    if (limitState && limitState.resetAt > now && limitState.count >= 15) {
      return res.status(429).json({
        success: false,
        message: 'تم تجاوز الحد الأقصى لمحاولات الدخول. يرجى المحاولة بعد دقائق.'
      });
    }

    const { password, role } = req.body || {};
    const verification = verifyAccessPassword(String(password || ''));
    if (!verification.ok) {
      const nextCount = limitState && limitState.resetAt > now ? limitState.count + 1 : 1;
      loginRateLimiter.set(clientIp, { count: nextCount, resetAt: now + 10 * 60 * 1000 });
      return res.status(401).json({ success: false, message: 'كلمة المرور غير صحيحة' });
    }

    loginRateLimiter.delete(clientIp);
    const assignedRole = typeof role === 'string' && VALID_ROLES.has(role) ? role : 'owner';
    const session = issueSignedSessionToken(assignedRole);
    const firebaseProof = crypto
      .createHmac('sha256', verification.normalized)
      .update(FIRESTORE_PROOF_CONTEXT)
      .digest('hex');

    return res.json({
      success: true,
      token: session.token,
      role: assignedRole,
      firebaseProof,
      issuedAtMs: session.issuedAtMs,
      expiresAtMs: session.expiresAtMs,
      timestamp: now
    });
  });

  app.post('/api/auth/verify', (req, res) => {
    const token = extractBearerToken(req);
    const check = verifySignedSessionToken(token);
    if (!check.valid) {
      return res.status(401).json({ success: false });
    }
    return res.json({ success: true, role: check.role, expiresAtMs: check.exp });
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = extractBearerToken(req);
    if (token) {
      revokedTokens.add(token);
      if (revokedTokens.size > 5000) {
        revokedTokens.clear();
      }
    }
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

  setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(`: heartbeat ${Date.now()}\n\n`);
      } catch {
        sseClients.delete(client);
      }
    }
  }, 15000);

  // Authenticated SSE Stream endpoint (accepts Bearer or short-lived query token from EventSource)
  app.get('/api/sync/stream', (req, res) => {
    const token = extractBearerToken(req) || (typeof req.query.token === 'string' ? req.query.token : undefined);
    const check = verifySignedSessionToken(token);
    if (!check.valid) {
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
          fs.writeFileSync(SYNC_FILE, JSON.stringify(serverStore, null, 2), 'utf-8');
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
  app.get('/api/sync/devices', requireServerAuth, (req, res) => {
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

  // Vite middleware in dev or static files in production
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        host: HOST,
        port: PORT,
        hmr: false,
        watch: null
      },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist/index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`Top Store server running on http://${HOST}:${PORT}`);
  });
}

startServer();
