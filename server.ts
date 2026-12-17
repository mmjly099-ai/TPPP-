import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';

const SERVER_FILENAME = (() => {
  try {
    if (typeof __filename === 'string' && __filename) return __filename;
  } catch {}
  try {
    if (typeof import.meta !== 'undefined' && typeof import.meta.url === 'string' && import.meta.url) {
      return fileURLToPath(import.meta.url);
    }
  } catch {}
  return path.resolve(process.cwd(), 'server.ts');
})();

const SERVER_DIRNAME = (() => {
  try {
    if (typeof __dirname === 'string' && __dirname) return __dirname;
  } catch {}
  return path.dirname(SERVER_FILENAME);
})();

function resolveProjectFile(relPath: string): string {
  const candidates = [
    path.resolve(SERVER_DIRNAME, relPath),
    path.resolve(process.cwd(), relPath),
    path.resolve(SERVER_DIRNAME, '..', relPath)
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

// Strictly Two Equal Full-Admin Accounts Policy
export type AdminAccountKey = 'admin_1' | 'admin_2';
export type ServerAuthRole = 'owner';

const VALID_ADMIN_ACCOUNT_KEYS = new Set<AdminAccountKey>(['admin_1', 'admin_2']);
const VALID_ROLES = new Set<ServerAuthRole>(['owner']);

// Ephemeral HMAC signing key if SESSION_SECRET env var is not configured
const SIGNING_SECRET =
  (process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim()) ||
  crypto.randomBytes(32).toString('hex');

const revokedTokens = new Set<string>();
const loginRateLimiter = new Map<string, { count: number; resetAt: number }>();

export type BreakerState = 'closed' | 'open' | 'half_open';

export class ServerCircuitBreaker {
  public readonly name: string;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private failures = 0;
  private state: BreakerState = 'closed';
  private openedUntil = 0;
  private lastError: string | null = null;
  private lastFailureAt: string | null = null;

  constructor(name: string, failureThreshold = 3, cooldownMs = 30_000) {
    this.name = name;
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
  }

  canExecute(): boolean {
    if (this.state === 'open') {
      if (Date.now() >= this.openedUntil) {
        this.state = 'half_open';
        return true;
      }
      return false;
    }
    return true;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.state = 'closed';
    this.openedUntil = 0;
    this.lastError = null;
  }

  recordFailure(errMsg: string): void {
    this.failures += 1;
    this.lastError = String(errMsg || 'Unknown error').slice(0, 200);
    this.lastFailureAt = new Date().toISOString();
    if (this.failures >= this.failureThreshold || this.state === 'half_open') {
      this.state = 'open';
      this.openedUntil = Date.now() + this.cooldownMs;
    }
  }

  getStatus() {
    this.canExecute(); // transitions open -> half_open cleanly on read if cooldown elapsed
    return {
      name: this.name,
      state: this.state,
      failures: this.failures,
      cooldownRemainingMs: this.state === 'open' ? Math.max(0, this.openedUntil - Date.now()) : 0,
      lastError: this.lastError,
      lastFailureAt: this.lastFailureAt
    };
  }
}

export interface DurableMirrorConfig {
  mode: 'external_kv' | 'external_http';
  url: string;
  token: string;
  keyName: string;
  allowInsecureLocalForTests?: boolean;
}

function isPrivateOrMetadataHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    h === 'localhost' ||
    h === '127.0.0.1' ||
    h === '::1' ||
    h === '0.0.0.0' ||
    h === '169.254.169.254' ||
    h.endsWith('.internal') ||
    h.endsWith('.local')
  ) {
    return true;
  }
  const ipv4Parts = h.split('.').map((p) => Number(p));
  if (ipv4Parts.length === 4 && ipv4Parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    const [a, b] = ipv4Parts;
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  return false;
}

function validateExternalMirrorUrl(rawUrl: string, allowLocalhostForTests = false): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:') {
      if (!allowLocalhostForTests && isPrivateOrMetadataHost(parsed.hostname)) {
        return null;
      }
      return parsed;
    }
    if (allowLocalhostForTests && parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function computeMirrorPayloadSha256(storeObj: any): string {
  const canonical = JSON.stringify({
    format: storeObj?.format || 'top-store-backup',
    version: storeObj?.version || 4,
    cloudRevision: Number(storeObj?.cloudRevision || 0),
    tables: storeObj?.tables || {}
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export interface ConfiguredAdminSlot {
  accountKey: AdminAccountKey;
  identifier: string;
  normalizedIdentifier: string;
  email?: string;
  normalizedEmail?: string;
  displayName: string;
  plainPassword?: string;
  passwordHash?: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function stripBidiAndTrim(raw: unknown): string {
  return String(raw || '')
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trim();
}

export function normalizeAccountIdentifier(raw: unknown): string {
  return stripBidiAndTrim(raw).toLowerCase();
}

function constantTimeStringMatch(input: string, expected: string): boolean {
  if (!input || !expected) return false;
  const a = crypto.createHash('sha256').update(input, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function verifyPasswordAgainstConfiguredSlot(rawPassword: string, slot: ConfiguredAdminSlot): boolean {
  const cleanPassword = stripBidiAndTrim(rawPassword);
  if (!cleanPassword || cleanPassword.length > 128) return false;

  if (slot.passwordHash) {
    const hashSpec = slot.passwordHash.trim();
    if (hashSpec.startsWith('scrypt:')) {
      const parts = hashSpec.split(':');
      if (parts.length === 3 && parts[1] && /^[0-9a-fA-F]+$/.test(parts[2])) {
        const expectedBuf = Buffer.from(parts[2], 'hex');
        const derived = crypto.scryptSync(cleanPassword, parts[1], expectedBuf.length);
        if (derived.length === expectedBuf.length && crypto.timingSafeEqual(derived, expectedBuf)) {
          return true;
        }
      }
    } else if (hashSpec.startsWith('sha256:')) {
      const hex = hashSpec.slice(7).trim().toLowerCase();
      if (/^[0-9a-f]{64}$/.test(hex)) {
        const actual = crypto.createHash('sha256').update(cleanPassword, 'utf8').digest();
        const expected = Buffer.from(hex, 'hex');
        if (actual.length === expected.length && crypto.timingSafeEqual(actual, expected)) {
          return true;
        }
      }
    }
  }

  if (slot.plainPassword) {
    return constantTimeStringMatch(cleanPassword, stripBidiAndTrim(slot.plainPassword));
  }

  return false;
}

export function resolveConfiguredAdminAccounts(): {
  slots: ConfiguredAdminSlot[];
  duplicateIdentifier: boolean;
  missingSlots: AdminAccountKey[];
} {
  const defs: Array<{
    key: AdminAccountKey;
    idEnv: string;
    emailEnv: string;
    nameEnv: string;
    pwEnv: string;
    hashEnv: string;
    fallbackLabel: string;
  }> = [
    {
      key: 'admin_1',
      idEnv: 'TOPSTORE_ADMIN1_IDENTIFIER',
      emailEnv: 'TOPSTORE_ADMIN1_EMAIL',
      nameEnv: 'TOPSTORE_ADMIN1_NAME',
      pwEnv: 'TOPSTORE_ADMIN1_PASSWORD',
      hashEnv: 'TOPSTORE_ADMIN1_PASSWORD_HASH',
      fallbackLabel: 'الحساب الإداري الأول'
    },
    {
      key: 'admin_2',
      idEnv: 'TOPSTORE_ADMIN2_IDENTIFIER',
      emailEnv: 'TOPSTORE_ADMIN2_EMAIL',
      nameEnv: 'TOPSTORE_ADMIN2_NAME',
      pwEnv: 'TOPSTORE_ADMIN2_PASSWORD',
      hashEnv: 'TOPSTORE_ADMIN2_PASSWORD_HASH',
      fallbackLabel: 'الحساب الإداري الثاني'
    }
  ];

  const slots: ConfiguredAdminSlot[] = [];
  const missingSlots: AdminAccountKey[] = [];

  for (const def of defs) {
    const rawId = stripBidiAndTrim(process.env[def.idEnv]);
    const normalizedId = normalizeAccountIdentifier(rawId);
    const explicitEmail = stripBidiAndTrim(process.env[def.emailEnv]);
    const fallbackEmail = EMAIL_PATTERN.test(normalizedId) ? rawId : '';
    const resolvedEmail = explicitEmail || fallbackEmail;
    const normalizedEmail = EMAIL_PATTERN.test(normalizeAccountIdentifier(resolvedEmail))
      ? normalizeAccountIdentifier(resolvedEmail)
      : undefined;
    const plainPassword = stripBidiAndTrim(process.env[def.pwEnv]);
    const passwordHash = stripBidiAndTrim(process.env[def.hashEnv]);
    const hasCredential = Boolean(plainPassword || passwordHash);

    if (!normalizedId || !hasCredential) {
      missingSlots.push(def.key);
      continue;
    }

    const customName = stripBidiAndTrim(process.env[def.nameEnv]);
    slots.push({
      accountKey: def.key,
      identifier: rawId,
      normalizedIdentifier: normalizedId,
      ...(normalizedEmail ? { email: resolvedEmail, normalizedEmail } : {}),
      displayName: customName || `${def.fallbackLabel} (${rawId})`,
      ...(plainPassword ? { plainPassword } : {}),
      ...(passwordHash ? { passwordHash } : {})
    });
  }

  const duplicateId =
    slots.length === 2 && slots[0].normalizedIdentifier === slots[1].normalizedIdentifier;
  const duplicateEmail =
    slots.length === 2 &&
    Boolean(slots[0].normalizedEmail && slots[1].normalizedEmail) &&
    slots[0].normalizedEmail === slots[1].normalizedEmail;
  const crossMatch =
    slots.length === 2 &&
    ((Boolean(slots[0].normalizedEmail) && slots[0].normalizedEmail === slots[1].normalizedIdentifier) ||
      (Boolean(slots[1].normalizedEmail) && slots[1].normalizedEmail === slots[0].normalizedIdentifier));

  return { slots, duplicateIdentifier: duplicateId || duplicateEmail || crossMatch, missingSlots };
}

export interface ApprovedDirectAdminSlot {
  accountKey: AdminAccountKey;
  emails: string[];
  displayName: string;
}

let cachedFirestoreRulesEmails: { admin1: string[]; admin2: string[] } | null = null;

function readFirestoreRulesAdminEmails(): { admin1: string[]; admin2: string[] } {
  if (cachedFirestoreRulesEmails) return cachedFirestoreRulesEmails;
  const result: { admin1: string[]; admin2: string[] } = { admin1: [], admin2: [] };
  try {
    const rulesPath = resolveProjectFile('firestore.rules');
    if (fs.existsSync(rulesPath)) {
      const rawRules = fs.readFileSync(rulesPath, 'utf8');
      const stripComments = (src: string) =>
        src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      const extractFnEmails = (fnName: string): string[] => {
        const fnRegex = new RegExp(`function\\s+${fnName}\\s*\\([^)]*\\)\\s*\\{([\\s\\S]*?)\\}`, 'm');
        const match = fnRegex.exec(rawRules);
        if (!match?.[1]) return [];
        const cleanBody = stripComments(match[1]);
        const emails: string[] = [];
        const eqRegex = /request\.auth\.token\.email\s*==\s*["']([^"']+)["']/g;
        let m: RegExpExecArray | null;
        while ((m = eqRegex.exec(cleanBody)) !== null) {
          const norm = normalizeAccountIdentifier(m[1]);
          if (EMAIL_PATTERN.test(norm) && !emails.includes(norm)) {
            emails.push(norm);
          }
        }
        return emails;
      };
      result.admin1 = extractFnEmails('isAdmin1Email');
      result.admin2 = extractFnEmails('isAdmin2Email');
    }
  } catch {
    // ignore rules read errors
  }
  cachedFirestoreRulesEmails = result;
  return result;
}

export function resolveApprovedDirectAdminEmails(): {
  slots: ApprovedDirectAdminSlot[];
  duplicateEmail: boolean;
} {
  const rulesEmails = readFirestoreRulesAdminEmails();
  const defs: Array<{
    key: AdminAccountKey;
    idEnv: string;
    emailEnv: string;
    nameEnv: string;
    fallbackLabel: string;
    rulesFallbackEmails: string[];
  }> = [
    {
      key: 'admin_1',
      idEnv: 'TOPSTORE_ADMIN1_IDENTIFIER',
      emailEnv: 'TOPSTORE_ADMIN1_EMAIL',
      nameEnv: 'TOPSTORE_ADMIN1_NAME',
      fallbackLabel: 'المسؤول الأول (Admin 1)',
      rulesFallbackEmails: rulesEmails.admin1
    },
    {
      key: 'admin_2',
      idEnv: 'TOPSTORE_ADMIN2_IDENTIFIER',
      emailEnv: 'TOPSTORE_ADMIN2_EMAIL',
      nameEnv: 'TOPSTORE_ADMIN2_NAME',
      fallbackLabel: 'المسؤول الثاني (Admin 2)',
      rulesFallbackEmails: rulesEmails.admin2
    }
  ];

  const slots: ApprovedDirectAdminSlot[] = [];
  for (const def of defs) {
    const rawId = stripBidiAndTrim(process.env[def.idEnv]);
    const normalizedId = normalizeAccountIdentifier(rawId);
    const explicitEmail = normalizeAccountIdentifier(process.env[def.emailEnv]);
    const hasEnvSlotOverride = Boolean(normalizedId || explicitEmail);

    let emails: string[] = [];
    if (EMAIL_PATTERN.test(explicitEmail)) {
      emails = [explicitEmail];
    } else if (EMAIL_PATTERN.test(normalizedId)) {
      emails = [normalizedId];
    } else if (!hasEnvSlotOverride) {
      emails = [...def.rulesFallbackEmails];
    }

    if (emails.length > 0) {
      const customName = stripBidiAndTrim(process.env[def.nameEnv]);
      slots.push({
        accountKey: def.key,
        emails,
        displayName: customName || def.fallbackLabel
      });
    }
  }

  let duplicateEmail = false;
  if (slots.length === 2) {
    const s1 = new Set(slots[0].emails);
    duplicateEmail = slots[1].emails.some((e) => s1.has(e));
  }

  return { slots, duplicateEmail };
}

export function matchApprovedDirectAdminEmail(
  verifiedEmail: string
): { ok: boolean; reason?: 'DUPLICATE_CONFIG' | 'UNCONFIGURED' | 'EMAIL_NOT_AUTHORIZED'; accountKey?: AdminAccountKey; displayName?: string } {
  const { slots, duplicateEmail } = resolveApprovedDirectAdminEmails();
  if (duplicateEmail) {
    return { ok: false, reason: 'DUPLICATE_CONFIG' };
  }
  if (slots.length === 0) {
    return { ok: false, reason: 'UNCONFIGURED' };
  }
  const norm = normalizeAccountIdentifier(verifiedEmail);
  for (const slot of slots) {
    if (slot.emails.some((allowed) => constantTimeStringMatch(norm, allowed))) {
      return { ok: true, accountKey: slot.accountKey, displayName: slot.displayName };
    }
  }
  return { ok: false, reason: 'EMAIL_NOT_AUTHORIZED' };
}

export type CloudAuthMode = 'firebase_client_auth' | 'custom_token';

export function verifyAdminAccountCredentials(
  rawIdentifier: string,
  rawPassword: string
): {
  ok: boolean;
  reason?: 'UNCONFIGURED' | 'DUPLICATE_CONFIG' | 'INVALID_CREDENTIALS';
  accountKey?: AdminAccountKey;
  identifier?: string;
  email?: string;
  displayName?: string;
  role?: ServerAuthRole;
} {
  const { slots, duplicateIdentifier } = resolveConfiguredAdminAccounts();
  if (slots.length === 0) {
    return { ok: false, reason: 'UNCONFIGURED' };
  }
  if (duplicateIdentifier) {
    return { ok: false, reason: 'DUPLICATE_CONFIG' };
  }

  const normalizedInputId = normalizeAccountIdentifier(rawIdentifier);
  if (!normalizedInputId || normalizedInputId.length > 128) {
    return { ok: false, reason: 'INVALID_CREDENTIALS' };
  }

  for (const slot of slots) {
    const idMatches =
      constantTimeStringMatch(normalizedInputId, slot.normalizedIdentifier) ||
      Boolean(slot.normalizedEmail && constantTimeStringMatch(normalizedInputId, slot.normalizedEmail));
    if (idMatches && verifyPasswordAgainstConfiguredSlot(rawPassword, slot)) {
      return {
        ok: true,
        accountKey: slot.accountKey,
        identifier: slot.identifier,
        ...(slot.normalizedEmail ? { email: slot.normalizedEmail } : {}),
        displayName: slot.displayName,
        role: 'owner'
      };
    }
  }

  return { ok: false, reason: 'INVALID_CREDENTIALS' };
}

interface ParsedServiceAccount {
  client_email: string;
  private_key: string;
  project_id?: string;
}

export type ServiceAccountDiagnosticReason =
  | 'configured'
  | 'not_configured'
  | 'forced_client_auth'
  | 'ignored_ambient_adc'
  | 'project_id_mismatch'
  | 'invalid_json_or_key';

function parseValidatedServiceAccountJson(
  rawJson: unknown,
  expectedProjectId: string
): { account: ParsedServiceAccount | null; reason: ServiceAccountDiagnosticReason } {
  try {
    if (!rawJson || typeof rawJson !== 'object') {
      return { account: null, reason: 'invalid_json_or_key' };
    }
    const parsed = rawJson as Record<string, unknown>;
    const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : '';
    const rawKey = typeof parsed.private_key === 'string' ? parsed.private_key.trim() : '';
    const projectId = stripBidiAndTrim(parsed.project_id);

    if (!clientEmail || !clientEmail.includes('@') || !rawKey || !rawKey.includes('BEGIN')) {
      return { account: null, reason: 'invalid_json_or_key' };
    }

    const normalizedKey = rawKey.includes('\\n') ? rawKey.replace(/\\n/g, '\n') : rawKey;
    // Cryptographically validate the PEM private key before trusting Custom Token mode
    crypto.createPrivateKey(normalizedKey);

    if (expectedProjectId && (!projectId || projectId !== expectedProjectId)) {
      return { account: null, reason: 'project_id_mismatch' };
    }

    return {
      account: {
        client_email: clientEmail,
        private_key: normalizedKey,
        ...(projectId ? { project_id: projectId } : {})
      },
      reason: 'configured'
    };
  } catch {
    return { account: null, reason: 'invalid_json_or_key' };
  }
}

export function inspectFirebaseServiceAccountStatus(): {
  account: ParsedServiceAccount | null;
  reason: ServiceAccountDiagnosticReason;
} {
  const forceFlag = String(process.env.FIREBASE_FORCE_CLIENT_AUTH || '').trim().toLowerCase();
  if (forceFlag === '1' || forceFlag === 'true') {
    return { account: null, reason: 'forced_client_auth' };
  }

  const configuredProjectId = getFirebaseProjectId();
  const inlineRaw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (inlineRaw) {
    try {
      const jsonStr = inlineRaw.startsWith('{')
        ? inlineRaw
        : Buffer.from(inlineRaw, 'base64').toString('utf8');
      const parsed = JSON.parse(jsonStr);
      const checked = parseValidatedServiceAccountJson(parsed, configuredProjectId);
      if (!checked.account) {
        console.warn(`Ignoring FIREBASE_SERVICE_ACCOUNT_JSON (${checked.reason}) — using firebase_client_auth.`);
      }
      return checked;
    } catch {
      console.warn('Invalid FIREBASE_SERVICE_ACCOUNT_JSON payload — using firebase_client_auth.');
      return { account: null, reason: 'invalid_json_or_key' };
    }
  }

  // Never trust ambient Cloud Run / GCE GOOGLE_APPLICATION_CREDENTIALS unless explicitly opted in
  // AND its project_id matches this applet's Firebase project.
  const credsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (credsPath) {
    const allowAdc = String(process.env.TOPSTORE_USE_ADC_FOR_CUSTOM_TOKEN || '').trim() === '1';
    if (!allowAdc) {
      return { account: null, reason: 'ignored_ambient_adc' };
    }
    try {
      if (fs.existsSync(credsPath)) {
        const parsed = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
        return parseValidatedServiceAccountJson(parsed, configuredProjectId);
      }
    } catch {
      return { account: null, reason: 'invalid_json_or_key' };
    }
  }

  return { account: null, reason: 'not_configured' };
}

export function loadFirebaseServiceAccount(): ParsedServiceAccount | null {
  return inspectFirebaseServiceAccountStatus().account;
}

export function mintFirebaseCustomToken(
  accountKey: AdminAccountKey,
  accountName: string,
  explicitUid?: string
): { customToken: string; uid: string } | null {
  const sa = loadFirebaseServiceAccount();
  if (!sa || !VALID_ADMIN_ACCOUNT_KEYS.has(accountKey)) return null;

  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const uidPrefix = `ts_${accountKey}_`;
    const safeUid =
      explicitUid && /^[a-zA-Z0-9_\-]{6,128}$/.test(explicitUid) && explicitUid.startsWith(uidPrefix)
        ? explicitUid
        : `${uidPrefix}${crypto.randomBytes(8).toString('hex')}`;

    const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' }), 'utf8').toString('base64url');
    const payloadB64 = Buffer.from(
      JSON.stringify({
        iss: sa.client_email,
        sub: sa.client_email,
        aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
        iat: nowSec,
        exp: nowSec + 3600,
        uid: safeUid,
        claims: {
          topstoreRole: 'owner',
          topstoreAccountKey: accountKey,
          topstoreAccountName: stripBidiAndTrim(accountName).slice(0, 128)
        }
      }),
      'utf8'
    ).toString('base64url');

    const unsigned = `${headerB64}.${payloadB64}`;
    const signatureB64 = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url');
    return { customToken: `${unsigned}.${signatureB64}`, uid: safeUid };
  } catch (err) {
    console.warn('Failed to sign Firebase Custom Token:', (err as Error)?.message);
    return null;
  }
}

const FIREBASE_SECURE_TOKEN_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

let cachedSecureTokenCerts: { certs: Record<string, string>; expiresAtMs: number } | null = null;

export function getFirebaseProjectId(): string {
  const fromEnv = stripBidiAndTrim(process.env.FIREBASE_PROJECT_ID);
  if (fromEnv) return fromEnv;
  try {
    const cfgPath = resolveProjectFile('firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (typeof parsed?.projectId === 'string' && parsed.projectId.trim()) {
        return parsed.projectId.trim();
      }
    }
  } catch {
    // ignore config read failure
  }
  return '';
}

async function fetchGoogleSecureTokenCerts(forceRefresh = false): Promise<Record<string, string>> {
  const now = Date.now();
  if (!forceRefresh && cachedSecureTokenCerts && cachedSecureTokenCerts.expiresAtMs > now) {
    return cachedSecureTokenCerts.certs;
  }
  const resp = await fetch(FIREBASE_SECURE_TOKEN_CERTS_URL);
  if (!resp.ok) {
    throw new Error(`FIREBASE_CERTS_FETCH_FAILED_${resp.status}`);
  }
  const certs = (await resp.json()) as Record<string, string>;
  const cacheControl = resp.headers.get('cache-control') || '';
  const maxAgeMatch = /max-age=(\d+)/i.exec(cacheControl);
  const maxAgeSec = maxAgeMatch ? Math.max(60, Number(maxAgeMatch[1])) : 300;
  cachedSecureTokenCerts = {
    certs,
    expiresAtMs: now + maxAgeSec * 1000
  };
  return certs;
}

export interface VerifiedFirebaseIdTokenPayload {
  uid: string;
  email: string;
  emailVerified: boolean;
  signInProvider?: string;
}

export async function verifyFirebaseIdToken(
  idToken: string,
  options?: { projectId?: string; certsOverride?: Record<string, string> }
): Promise<VerifiedFirebaseIdTokenPayload> {
  if (!idToken || typeof idToken !== 'string' || idToken.length > 16384) {
    throw new Error('INVALID_ID_TOKEN');
  }
  const segments = idToken.split('.');
  if (segments.length !== 3) {
    throw new Error('MALFORMED_ID_TOKEN');
  }
  const [headerB64, payloadB64, signatureB64] = segments;
  if (!headerB64 || !payloadB64 || !signatureB64) {
    throw new Error('MALFORMED_ID_TOKEN');
  }

  let header: any;
  let payload: any;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    throw new Error('INVALID_TOKEN_ENCODING');
  }

  if (header?.alg !== 'RS256' || typeof header?.kid !== 'string' || !header.kid.trim()) {
    throw new Error('UNSUPPORTED_TOKEN_HEADER');
  }

  let certPem: string | undefined;
  if (options?.certsOverride) {
    certPem = options.certsOverride[header.kid];
  } else {
    let certs = await fetchGoogleSecureTokenCerts(false);
    certPem = certs[header.kid];
    if (!certPem) {
      certs = await fetchGoogleSecureTokenCerts(true);
      certPem = certs[header.kid];
    }
  }

  if (!certPem) {
    throw new Error('UNKNOWN_TOKEN_KEY_ID');
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  const signatureBuf = Buffer.from(signatureB64, 'base64url');
  const sigValid = crypto.createVerify('RSA-SHA256').update(signingInput).verify(certPem, signatureBuf);
  if (!sigValid) {
    throw new Error('INVALID_TOKEN_SIGNATURE');
  }

  const projectId = options?.projectId || getFirebaseProjectId();
  if (!projectId) {
    throw new Error('MISSING_FIREBASE_PROJECT_ID');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (payload?.aud !== projectId) {
    throw new Error('INVALID_TOKEN_AUDIENCE');
  }
  if (payload?.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('INVALID_TOKEN_ISSUER');
  }
  if (typeof payload?.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 128) {
    throw new Error('INVALID_TOKEN_SUBJECT');
  }
  if (payload?.user_id && payload.user_id !== payload.sub) {
    throw new Error('INVALID_TOKEN_USER_ID');
  }
  if (typeof payload?.exp !== 'number' || payload.exp <= nowSec) {
    throw new Error('EXPIRED_ID_TOKEN');
  }
  if (typeof payload?.iat !== 'number' || payload.iat > nowSec + 300) {
    throw new Error('INVALID_TOKEN_IAT');
  }
  if (typeof payload?.auth_time !== 'number' || payload.auth_time > nowSec + 300) {
    throw new Error('INVALID_TOKEN_AUTH_TIME');
  }
  const signInProvider =
    typeof payload?.firebase?.sign_in_provider === 'string' ? payload.firebase.sign_in_provider : undefined;
  if (signInProvider === 'anonymous') {
    throw new Error('ANONYMOUS_PROVIDER_NOT_ALLOWED');
  }
  if (payload?.email_verified !== true) {
    throw new Error('EMAIL_NOT_VERIFIED');
  }
  const email = normalizeAccountIdentifier(payload?.email);
  if (!email || !EMAIL_PATTERN.test(email)) {
    throw new Error('MISSING_TOKEN_EMAIL');
  }

  return {
    uid: payload.sub.trim(),
    email,
    emailVerified: true,
    signInProvider
  };
}

export function resolveCloudAuthForAdmin(
  accountKey: AdminAccountKey,
  accountName: string,
  expectedEmail?: string
): {
  cloudAuthMode: CloudAuthMode;
  firebaseProof: string;
  firebaseCustomToken: string;
  firebaseUid?: string;
  expectedEmail?: string;
} {
  // Optional Custom Auth Token mode if explicit Service Account JSON is provisioned
  const minted = mintFirebaseCustomToken(accountKey, accountName);
  if (minted) {
    return {
      cloudAuthMode: 'custom_token',
      firebaseCustomToken: minted.customToken,
      firebaseUid: minted.uid,
      firebaseProof: crypto.randomBytes(32).toString('hex'),
      ...(expectedEmail ? { expectedEmail } : {})
    };
  }

  // Standard Starter-Tier Cloud Mode: Firebase Client Auth (Google / Email+Password) + Server Dual-Verification
  return {
    cloudAuthMode: 'firebase_client_auth',
    firebaseCustomToken: '',
    firebaseProof: crypto.randomBytes(32).toString('hex'),
    ...(expectedEmail ? { expectedEmail } : {})
  };
}

export interface SignedSessionParams {
  accountKey: AdminAccountKey;
  accountId: string;
  accountName: string;
  scopeUid?: string;
  firebaseEmail?: string;
  cloudDualVerified?: boolean;
}

export interface VerifiedSessionInfo {
  valid: boolean;
  role?: ServerAuthRole;
  accountKey?: AdminAccountKey;
  accountId?: string;
  accountName?: string;
  scopeUid?: string;
  firebaseEmail?: string;
  cloudDualVerified?: boolean;
  exp?: number;
}

export function issueSignedSessionToken(
  params: SignedSessionParams
): { token: string; scopeUid: string; issuedAtMs: number; expiresAtMs: number } {
  if (!VALID_ADMIN_ACCOUNT_KEYS.has(params.accountKey)) {
    throw new Error('INVALID_ADMIN_ACCOUNT_KEY');
  }
  const issuedAtMs = Date.now();
  const expiresAtMs = issuedAtMs + 24 * 60 * 60 * 1000;
  const nonce = crypto.randomBytes(12).toString('hex');
  const scopeUid =
    params.scopeUid && /^[a-zA-Z0-9_:\-]{4,128}$/.test(params.scopeUid)
      ? params.scopeUid
      : `srv_${params.accountKey}_${nonce}`;
  const cleanEmail = params.firebaseEmail ? normalizeAccountIdentifier(params.firebaseEmail) : undefined;
  const payloadObj = {
    role: 'owner' as ServerAuthRole,
    accountKey: params.accountKey,
    accountId: stripBidiAndTrim(params.accountId).slice(0, 128),
    accountName: stripBidiAndTrim(params.accountName).slice(0, 128),
    scopeUid,
    ...(cleanEmail ? { firebaseEmail: cleanEmail } : {}),
    ...(params.cloudDualVerified ? { cloudDualVerified: true } : {}),
    iat: issuedAtMs,
    exp: expiresAtMs,
    nonce
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SIGNING_SECRET).update(payloadB64).digest('base64url');
  return {
    token: `${payloadB64}.${sig}`,
    scopeUid,
    issuedAtMs,
    expiresAtMs
  };
}

export function verifySignedSessionToken(token: string | undefined): VerifiedSessionInfo {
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
    if (
      !decoded ||
      typeof decoded.exp !== 'number' ||
      decoded.exp <= Date.now() ||
      decoded.role !== 'owner' ||
      !VALID_ROLES.has(decoded.role) ||
      !VALID_ADMIN_ACCOUNT_KEYS.has(decoded.accountKey) ||
      typeof decoded.accountId !== 'string' ||
      !decoded.accountId.trim() ||
      typeof decoded.accountName !== 'string' ||
      !decoded.accountName.trim()
    ) {
      return { valid: false };
    }
    const scopeUid =
      typeof decoded.scopeUid === 'string' && /^[a-zA-Z0-9_:\-]{4,128}$/.test(decoded.scopeUid)
        ? decoded.scopeUid
        : `srv_${decoded.accountKey}`;
    return {
      valid: true,
      role: 'owner',
      accountKey: decoded.accountKey as AdminAccountKey,
      accountId: decoded.accountId,
      accountName: decoded.accountName,
      scopeUid,
      ...(typeof decoded.firebaseEmail === 'string' ? { firebaseEmail: decoded.firebaseEmail } : {}),
      ...(decoded.cloudDualVerified === true ? { cloudDualVerified: true } : {}),
      exp: decoded.exp
    };
  } catch {
    return { valid: false };
  }
}

const consumedActionGrants = new Map<string, number>();

export function issueSensitiveActionGrant(
  action: string,
  role: ServerAuthRole,
  accountKey: AdminAccountKey,
  scopeUid?: string
): { grantToken: string; expiresAtMs: number; jti: string } {
  const issuedAtMs = Date.now();
  const expiresAtMs = issuedAtMs + 120_000;
  const jti = crypto.randomBytes(12).toString('hex');
  const resolvedScope =
    scopeUid && /^[a-zA-Z0-9_:\-]{4,128}$/.test(scopeUid) ? scopeUid : `srv_${accountKey}`;
  const payloadObj = {
    typ: 'sensitive_grant',
    action,
    role,
    accountKey,
    scopeUid: resolvedScope,
    jti,
    iat: issuedAtMs,
    exp: expiresAtMs
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SIGNING_SECRET).update(payloadB64).digest('base64url');
  return {
    grantToken: `${payloadB64}.${sig}`,
    expiresAtMs,
    jti
  };
}

export function verifySensitiveActionGrant(
  grantToken: string | undefined,
  allowedActions: readonly string[],
  authSession: { role?: ServerAuthRole; accountKey?: AdminAccountKey; scopeUid?: string },
  consumeScope?: 'snapshot' | 'push'
): { valid: boolean; action?: string; reason?: string } {
  if (!grantToken || typeof grantToken !== 'string' || !grantToken.includes('.')) {
    return { valid: false, reason: 'MISSING_GRANT' };
  }
  const parts = grantToken.split('.');
  if (parts.length !== 2) {
    return { valid: false, reason: 'MALFORMED_GRANT' };
  }
  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig) {
    return { valid: false, reason: 'MALFORMED_GRANT' };
  }
  const expectedSig = crypto.createHmac('sha256', SIGNING_SECRET).update(payloadB64).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, reason: 'INVALID_GRANT_SIGNATURE' };
  }
  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (
      !decoded ||
      decoded.typ !== 'sensitive_grant' ||
      typeof decoded.exp !== 'number' ||
      decoded.exp <= Date.now() ||
      typeof decoded.action !== 'string' ||
      typeof decoded.jti !== 'string' ||
      !allowedActions.includes(decoded.action)
    ) {
      return { valid: false, reason: 'EXPIRED_OR_INVALID_ACTION' };
    }
    if (
      authSession.role !== 'owner' ||
      decoded.role !== 'owner' ||
      !VALID_ADMIN_ACCOUNT_KEYS.has(decoded.accountKey) ||
      decoded.accountKey !== authSession.accountKey
    ) {
      return { valid: false, reason: 'ACCOUNT_OR_ROLE_MISMATCH' };
    }
    const allowedRoles = SENSITIVE_ACTION_ROLES[decoded.action];
    if (!allowedRoles || !allowedRoles.includes(decoded.role as ServerAuthRole)) {
      return { valid: false, reason: 'FORBIDDEN_GRANT_ROLE' };
    }
    if (authSession.scopeUid && decoded.scopeUid !== authSession.scopeUid) {
      return { valid: false, reason: 'SCOPE_MISMATCH' };
    }
    if (consumeScope) {
      const now = Date.now();
      if (consumedActionGrants.size > 5000) {
        for (const [k, expMs] of consumedActionGrants.entries()) {
          if (expMs <= now) consumedActionGrants.delete(k);
        }
        if (consumedActionGrants.size > 5000) consumedActionGrants.clear();
      }
      const consumeKey = `${consumeScope}:${decoded.jti}`;
      if (consumedActionGrants.has(consumeKey)) {
        return { valid: false, reason: 'GRANT_ALREADY_CONSUMED' };
      }
      consumedActionGrants.set(consumeKey, decoded.exp);
    }
    return { valid: true, action: decoded.action };
  } catch {
    return { valid: false, reason: 'GRANT_PARSE_ERROR' };
  }
}

function extractBearerToken(req: express.Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return undefined;
}

export function requireServerAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const token = extractBearerToken(req);
  const check = verifySignedSessionToken(token);
  if (
    !check.valid ||
    check.role !== 'owner' ||
    !check.accountKey ||
    !VALID_ADMIN_ACCOUNT_KEYS.has(check.accountKey)
  ) {
    return res.status(401).json({
      success: false,
      errorCode: 'UNAUTHORIZED',
      message: 'انتهت الجلسة أو بيانات المصادقة غير صالحة. يرجى تسجيل الدخول بأحد الحسابين الإداريين المعتمدين.'
    });
  }
  (req as any).authSession = check;
  next();
}

export function requireServerRole(allowedRoles: readonly ServerAuthRole[]) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const sess = (req as any).authSession as VerifiedSessionInfo | undefined;
    if (
      !sess?.role ||
      sess.role !== 'owner' ||
      !sess.accountKey ||
      !VALID_ADMIN_ACCOUNT_KEYS.has(sess.accountKey) ||
      !allowedRoles.includes(sess.role)
    ) {
      return res.status(403).json({
        success: false,
        errorCode: 'FORBIDDEN_ROLE',
        message: 'ليس لديك الصلاحية الكافية لتنفيذ هذه العملية على الخادم.'
      });
    }
    next();
  };
}

export function auditActiveLedgerPayload(tables: any): {
  ok: boolean;
  error?: string;
  totalDebit?: number;
  totalCredit?: number;
  activeEntriesCount?: number;
  totalEntriesCount?: number;
} {
  if (!tables || typeof tables !== 'object' || Array.isArray(tables)) {
    return { ok: false, error: 'بنية الجداول غير صالحة.' };
  }
  const requiredArrays = ['customers', 'accounts', 'orders', 'payments', 'journalEntries'];
  for (const key of requiredArrays) {
    if (key in tables && !Array.isArray(tables[key])) {
      return { ok: false, error: `الجدول ${key} يجب أن يكون مصفوفة صالحة.` };
    }
  }

  const allEntries: any[] = Array.isArray(tables.journalEntries) ? tables.journalEntries : [];
  const entriesById = new Map<number, any>();
  for (const je of allEntries) {
    if (je && je.id != null) {
      entriesById.set(Number(je.id), je);
    }
  }

  let totalDebit = 0;
  let totalCredit = 0;
  let activeEntriesCount = 0;

  for (const je of allEntries) {
    if (!je || typeof je !== 'object') {
      return { ok: false, error: 'يوجد قيد يومية تالف غير صالح.' };
    }
    if (je.status === 'void' || je.status === 'reversed' || je.isReversed) continue;
    if (je.sourceType === 'reversal' || je.reversesEntryId) {
      const targetId = je.reversesEntryId ?? Number(je.sourceId);
      const target = targetId ? entriesById.get(Number(targetId)) : undefined;
      if (!target || target.status === 'void' || target.status === 'reversed' || target.isReversed) {
        continue;
      }
    }

    const lines = Array.isArray(je.lines) ? je.lines : [];
    let d = 0;
    let c = 0;
    for (const line of lines) {
      const amt = Number(line?.amount);
      if (!Number.isFinite(amt) || amt < 0) {
        return { ok: false, error: `مبلغ غير صالح في القيد #${je.entryNumber || je.id}` };
      }
      if (line?.side === 'debit') d += amt;
      else if (line?.side === 'credit') c += amt;
    }
    if (Math.abs(d - c) > 0.01) {
      return { ok: false, error: `قيد غير متوازن #${je.entryNumber || je.id} (مدين=${d} دائن=${c})` };
    }
    activeEntriesCount += 1;
    totalDebit += d;
    totalCredit += c;
  }

  if (Math.abs(totalDebit - totalCredit) > 0.01) {
    return {
      ok: false,
      error: `عدم توازن دفتر الأستاذ العام (المدين=${totalDebit} والدائن=${totalCredit}).`,
      totalDebit,
      totalCredit,
      activeEntriesCount,
      totalEntriesCount: allEntries.length
    };
  }

  return {
    ok: true,
    totalDebit: Math.round(totalDebit * 100) / 100,
    totalCredit: Math.round(totalCredit * 100) / 100,
    activeEntriesCount,
    totalEntriesCount: allEntries.length
  };
}

const SENSITIVE_ACTION_ROLES: Record<string, readonly ServerAuthRole[]> = {
  purge_all: ['owner'],
  import_backup: ['owner'],
  restore_backup: ['owner'],
  manual_snapshot: ['owner'],
  close_fiscal_year: ['owner'],
  lock_fiscal_period: ['owner'],
  reopen_fiscal_period: ['owner'],
  delete_customer: ['owner'],
  manage_settings: ['owner']
};

export function createTopStoreApiApp(options?: {
  dataDir?: string;
  rateLimitMaxPerMinute?: number;
  requestTimeoutMs?: number;
  durableMirrorOverride?: DurableMirrorConfig | null;
  firebaseIdTokenVerifier?: (idToken: string) => Promise<VerifiedFirebaseIdTokenPayload>;
}) {
  const app = express();
  app.set('trust proxy', 1);

  const resolveFirebaseIdToken = (idToken: string) =>
    options?.firebaseIdTokenVerifier
      ? options.firebaseIdTokenVerifier(idToken)
      : verifyFirebaseIdToken(idToken);

  // Per-app server auth middleware supporting both signed HMAC session tokens AND stateless Vercel RS256 Firebase ID Token fallback
  const requireAppServerAuth = async (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    const token = extractBearerToken(req);
    if (!token || revokedTokens.has(token)) {
      return res.status(401).json({
        success: false,
        errorCode: 'UNAUTHORIZED',
        message: 'انتهت الجلسة أو بيانات المصادقة غير صالحة. يرجى تسجيل الدخول بأحد الحسابين الإداريين المعتمدين.'
      });
    }

    const check = verifySignedSessionToken(token);
    if (
      check.valid &&
      check.role === 'owner' &&
      check.accountKey &&
      VALID_ADMIN_ACCOUNT_KEYS.has(check.accountKey)
    ) {
      (req as any).authSession = check;
      return next();
    }

    const rawFbIdToken =
      typeof req.headers['x-firebase-id-token'] === 'string'
        ? req.headers['x-firebase-id-token'].trim()
        : '';
    if (rawFbIdToken) {
      try {
        const verifiedToken = await resolveFirebaseIdToken(rawFbIdToken);
        if (verifiedToken.emailVerified && verifiedToken.signInProvider !== 'anonymous') {
          const matched = matchApprovedDirectAdminEmail(verifiedToken.email);
          if (matched.ok && matched.accountKey && matched.displayName) {
            (req as any).authSession = {
              valid: true,
              role: 'owner',
              accountKey: matched.accountKey,
              accountId: matched.accountKey,
              accountName: matched.displayName,
              scopeUid: verifiedToken.uid,
              firebaseEmail: verifiedToken.email,
              cloudDualVerified: true
            } satisfies VerifiedSessionInfo;
            return next();
          }
        }
      } catch {
        // Fall through to unified 401
      }
    }

    return res.status(401).json({
      success: false,
      errorCode: 'UNAUTHORIZED',
      message: 'انتهت الجلسة أو بيانات المصادقة غير صالحة. يرجى تسجيل الدخول بأحد الحسابين الإداريين المعتمدين.'
    });
  };

  const serverBootTimeMs = Date.now();
  const apiRateLimiter = new Map<string, { count: number; resetAt: number }>();
  const RATE_LIMIT_MAX = Math.max(5, options?.rateLimitMaxPerMinute ?? 120);
  const REQUEST_TIMEOUT_MS = Math.max(200, options?.requestTimeoutMs ?? 25_000);

  const breakers = {
    externalMirror: new ServerCircuitBreaker('external_mirror', 3, 30_000),
    geminiAssistant: new ServerCircuitBreaker('gemini_assistant', 3, 30_000),
    firebaseIdentity: new ServerCircuitBreaker('firebase_identity', 3, 30_000)
  };

  // Unified API rate limiting & request timeout guard (skips SSE long-lived /api/sync/stream)
  app.use('/api', (req, res, next) => {
    if (req.path === '/sync/stream') {
      return next();
    }

    const clientIp = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const now = Date.now();
    if (apiRateLimiter.size > 5000) {
      for (const [k, v] of apiRateLimiter.entries()) {
        if (v.resetAt <= now) apiRateLimiter.delete(k);
      }
    }
    const bucket = apiRateLimiter.get(clientIp);
    if (bucket && bucket.resetAt > now) {
      if (bucket.count >= RATE_LIMIT_MAX) {
        return res.status(429).json({
          success: false,
          errorCode: 'API_RATE_LIMIT_EXCEEDED',
          message: 'تم تجاوز الحد المسموح للطلبات المتكررة. يرجى الانتظار دقيقة واحدة.'
        });
      }
      bucket.count += 1;
    } else {
      apiRateLimiter.set(clientIp, { count: 1, resetAt: now + 60_000 });
    }

    let timedOut = false;
    const timer = setTimeout(() => {
      if (!res.headersSent) {
        timedOut = true;
        res.status(504).json({
          success: false,
          errorCode: 'REQUEST_TIMEOUT',
          message: 'انتهت مهلة معالجة الطلب على الخادم. يرجى المحاولة مرة أخرى.'
        });
      }
    }, REQUEST_TIMEOUT_MS);
    timer.unref?.();

    res.on('finish', () => clearTimeout(timer));
    res.on('close', () => clearTimeout(timer));
    (req as any).isTimedOut = () => timedOut;
    next();
  });

  app.use(express.json({ limit: '50mb' }));

  const DATA_DIR = options?.dataDir
    ? path.resolve(options.dataDir)
    : process.env.TOPSTORE_DATA_DIR
    ? path.resolve(process.env.TOPSTORE_DATA_DIR)
    : process.env.VERCEL
    ? path.resolve('/tmp', 'topstore-data')
    : resolveProjectFile('src/data/tables');
  const SYNC_FILE = path.resolve(DATA_DIR, 'server_synced_data.json');
  const BACKUP_FILE = resolveProjectFile('src/data/user_backup.json');
  const DEVICES_FILE = path.resolve(DATA_DIR, 'connected_devices.json');
  const SAFETY_SNAPSHOTS_DIR = path.resolve(DATA_DIR, 'safety_snapshots');

  for (const dirPath of [DATA_DIR, SAFETY_SNAPSHOTS_DIR]) {
    if (!fs.existsSync(dirPath)) {
      try {
        fs.mkdirSync(dirPath, { recursive: true });
      } catch (e) {
        console.warn('Could not create directory', dirPath, e);
      }
    }
  }

  const resolveExternalMirrorConfig = (): DurableMirrorConfig | null => {
    if (options?.durableMirrorOverride !== undefined) {
      return options.durableMirrorOverride;
    }
    const kvUrl = stripBidiAndTrim(process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL);
    const kvToken = stripBidiAndTrim(process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN);
    if (kvUrl && kvToken && validateExternalMirrorUrl(kvUrl)) {
      return {
        mode: 'external_kv',
        url: kvUrl.replace(/\/+$/, ''),
        token: kvToken,
        keyName: 'topstore:mirror:main_v1'
      };
    }
    const httpUrl = stripBidiAndTrim(process.env.TOPSTORE_DURABLE_MIRROR_URL);
    const httpToken = stripBidiAndTrim(process.env.TOPSTORE_DURABLE_MIRROR_TOKEN);
    if (httpUrl && httpToken && validateExternalMirrorUrl(httpUrl)) {
      return {
        mode: 'external_http',
        url: httpUrl.replace(/\/+$/, ''),
        token: httpToken,
        keyName: 'topstore_mirror_main_v1'
      };
    }
    return null;
  };

  let lastExternalSyncOk: boolean | null = null;
  let lastExternalSyncAtIso: string | null = null;
  let lastAutoDiskSnapshotAtMs = 0;

  const saveMirrorExternally = async (storeObj: any): Promise<boolean> => {
    const cfg = resolveExternalMirrorConfig();
    if (!cfg) return false;
    const validUrl = validateExternalMirrorUrl(cfg.url, cfg.allowInsecureLocalForTests);
    if (!validUrl || !breakers.externalMirror.canExecute()) {
      return false;
    }

    const envelope = {
      sha256: computeMirrorPayloadSha256(storeObj),
      savedAtIso: new Date().toISOString(),
      cloudRevision: Number(storeObj?.cloudRevision || 0),
      data: storeObj
    };
    const serializedEnvelope = JSON.stringify(envelope);

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        try {
          const endpoint =
            cfg.mode === 'external_kv'
              ? `${validUrl.toString().replace(/\/+$/, '')}/set/${encodeURIComponent(cfg.keyName)}`
              : validUrl.toString();
          const resp = await fetch(endpoint, {
            method: cfg.mode === 'external_kv' ? 'POST' : 'PUT',
            headers: {
              Authorization: `Bearer ${cfg.token}`,
              'Content-Type': 'application/json'
            },
            body: cfg.mode === 'external_kv' ? JSON.stringify({ value: serializedEnvelope }) : serializedEnvelope,
            signal: controller.signal
          });
          if (!resp.ok) {
            throw new Error(`HTTP ${resp.status}`);
          }
          breakers.externalMirror.recordSuccess();
          lastExternalSyncOk = true;
          lastExternalSyncAtIso = envelope.savedAtIso;
          return true;
        } finally {
          clearTimeout(timeout);
        }
      } catch (err: any) {
        if (attempt === 1) {
          breakers.externalMirror.recordFailure(err?.message || 'External mirror write failed');
          lastExternalSyncOk = false;
          return false;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    return false;
  };

  const loadMirrorExternally = async (): Promise<{
    data: any;
    sha256: string;
    savedAtIso: string;
  } | null> => {
    const cfg = resolveExternalMirrorConfig();
    if (!cfg) return null;
    const validUrl = validateExternalMirrorUrl(cfg.url, cfg.allowInsecureLocalForTests);
    if (!validUrl || !breakers.externalMirror.canExecute()) {
      return null;
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        const endpoint =
          cfg.mode === 'external_kv'
            ? `${validUrl.toString().replace(/\/+$/, '')}/get/${encodeURIComponent(cfg.keyName)}`
            : validUrl.toString();
        const resp = await fetch(endpoint, {
          method: 'GET',
          headers: { Authorization: `Bearer ${cfg.token}` },
          signal: controller.signal
        });
        if (!resp.ok) {
          if (resp.status === 404) {
            breakers.externalMirror.recordSuccess();
            return null;
          }
          throw new Error(`HTTP ${resp.status}`);
        }
        const rawJson: any = await resp.json();
        const envelopeStr = cfg.mode === 'external_kv' ? rawJson?.result : null;
        const envelope =
          typeof envelopeStr === 'string'
            ? JSON.parse(envelopeStr)
            : rawJson?.data
            ? rawJson
            : null;
        if (!envelope?.data?.tables) {
          return null;
        }
        const expectedHash = computeMirrorPayloadSha256(envelope.data);
        if (envelope.sha256 && envelope.sha256 !== expectedHash) {
          throw new Error('External mirror SHA-256 mismatch');
        }
        breakers.externalMirror.recordSuccess();
        lastExternalSyncOk = true;
        lastExternalSyncAtIso = envelope.savedAtIso || new Date().toISOString();
        return {
          data: envelope.data,
          sha256: expectedHash,
          savedAtIso: lastExternalSyncAtIso
        };
      } finally {
        clearTimeout(timeout);
      }
    } catch (err: any) {
      breakers.externalMirror.recordFailure(err?.message || 'External mirror read failed');
      lastExternalSyncOk = false;
      return null;
    }
  };

  const saveSafetySnapshotToDisk = (snapshotObj: any, reason: string) => {
    const safeReason =
      String(reason || 'manual')
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 32) || 'manual';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `safe_${stamp}_${safeReason}.json`;
    const resolvedPath = path.resolve(SAFETY_SNAPSHOTS_DIR, filename);
    if (!resolvedPath.startsWith(SAFETY_SNAPSHOTS_DIR + path.sep)) {
      throw new Error('مسار غير صالح لحفظ النسخة الاحتياطية');
    }
    const sha256 = computeMirrorPayloadSha256(snapshotObj);
    const payload = JSON.stringify(
      {
        savedAt: new Date().toISOString(),
        reason: safeReason,
        sha256,
        cloudRevision: Number(snapshotObj?.cloudRevision || 0),
        snapshot: snapshotObj
      },
      null,
      2
    );
    fs.writeFileSync(resolvedPath, payload, 'utf-8');

    // Keep last 20 snapshots cleanly
    try {
      const files = fs
        .readdirSync(SAFETY_SNAPSHOTS_DIR)
        .filter((f) => /^safe_[a-zA-Z0-9_.-]+\.json$/.test(f))
        .sort()
        .reverse();
      for (const oldFile of files.slice(20)) {
        const oldPath = path.resolve(SAFETY_SNAPSHOTS_DIR, oldFile);
        if (oldPath.startsWith(SAFETY_SNAPSHOTS_DIR + path.sep)) {
          fs.unlinkSync(oldPath);
        }
      }
    } catch {
      // ignore pruning error
    }
    return filename;
  };

  const BUNDLED_SYNC_FILE = resolveProjectFile('src/data/tables/server_synced_data.json');
  // Helper to load current local mirror store (used only as offline mirror fallback, never overrides Firestore)
  let serverStore: any = null;
  try {
    if (fs.existsSync(SYNC_FILE)) {
      serverStore = JSON.parse(fs.readFileSync(SYNC_FILE, 'utf-8'));
    } else if (fs.existsSync(BUNDLED_SYNC_FILE)) {
      serverStore = JSON.parse(fs.readFileSync(BUNDLED_SYNC_FILE, 'utf-8'));
      fs.writeFileSync(SYNC_FILE, JSON.stringify(serverStore, null, 2), 'utf-8');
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

  // Safe public policy descriptor (exposes zero secrets/identifiers/emails/names)
  app.get('/api/auth/policy', (_req, res) => {
    const { slots, duplicateIdentifier, missingSlots } = resolveConfiguredAdminAccounts();
    const directPolicy = resolveApprovedDirectAdminEmails();
    const saStatus = inspectFirebaseServiceAccountStatus();
    const emailConfiguredCount = slots.filter((s) => Boolean(s.normalizedEmail)).length;
    return res.json({
      success: true,
      accountMode: 'strict_two_admins',
      cloudAuthMethod: saStatus.account ? 'custom_token' : 'firebase_client_auth',
      customTokenDiagnostics: saStatus.reason,
      firebaseProjectConfigured: Boolean(getFirebaseProjectId()),
      sessionSecretConfigured: Boolean(process.env.SESSION_SECRET?.trim()),
      directFirebaseAuthSupported: directPolicy.slots.length > 0 && !directPolicy.duplicateEmail,
      directAdminSlotsCount: directPolicy.slots.length,
      maxAccounts: 2,
      selfRegistrationEnabled: false,
      configuredCount: slots.length,
      emailConfiguredCount,
      ready: slots.length === 2 && !duplicateIdentifier,
      duplicateIdentifier,
      missingSlots
    });
  });

  // Explicitly block any self-registration or 3rd-account creation endpoint
  app.all(['/api/auth/register', '/api/auth/signup', '/api/users', '/api/users/*'], (_req, res) => {
    return res.status(403).json({
      success: false,
      errorCode: 'TWO_ADMIN_LIMIT_ENFORCED',
      message:
        'التسجيل الذاتي وإنشاء حساب ثالث معطل نهائياً. النظام مخصص للحسابين الإداريين المعتمدين فقط.'
    });
  });

  // Rate-limited Server Authentication Endpoint (strictly 2 equal full-admin accounts)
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

    const body = req.body || {};
    const rawIdentifier = String(body.identifier ?? body.username ?? body.email ?? '');
    const rawPassword = String(body.password ?? '');

    const verification = verifyAdminAccountCredentials(rawIdentifier, rawPassword);
    if (!verification.ok || !verification.accountKey || !verification.identifier || !verification.displayName) {
      if (verification.reason === 'UNCONFIGURED' || verification.reason === 'DUPLICATE_CONFIG') {
        return res.status(503).json({
          success: false,
          errorCode:
            verification.reason === 'DUPLICATE_CONFIG'
              ? 'DUPLICATE_ADMIN_IDENTIFIERS'
              : 'ADMIN_ACCOUNTS_NOT_CONFIGURED',
          message:
            verification.reason === 'DUPLICATE_CONFIG'
              ? 'إعدادات الحسابين الإداريين غير صالحة (معرف مكرر). يرجى تزويد كل حساب بمعرف مستقل على الخادم.'
              : 'لم يتم ضبط بيانات الحسابين الإداريين على الخادم بعد (TOPSTORE_ADMIN1_* و TOPSTORE_ADMIN2_*).'
        });
      }

      const nextCount = limitState && limitState.resetAt > now ? limitState.count + 1 : 1;
      loginRateLimiter.set(clientIp, { count: nextCount, resetAt: now + 10 * 60 * 1000 });
      return res.status(401).json({
        success: false,
        errorCode: 'INVALID_CREDENTIALS',
        message: 'معرّف الحساب أو كلمة المرور غير صحيحة.'
      });
    }

    loginRateLimiter.delete(clientIp);
    const assignedRole: ServerAuthRole = 'owner';
    const accountKey: AdminAccountKey = verification.accountKey;
    const accountId = verification.identifier;
    const accountName = verification.displayName;

    const cloudAuth = resolveCloudAuthForAdmin(accountKey, accountName, verification.email);
    const stableScopeDigest = crypto
      .createHash('sha256')
      .update(`${accountKey}::${normalizeAccountIdentifier(accountId)}`)
      .digest('hex')
      .slice(0, 12);
    const sessionScopeUid = cloudAuth.firebaseUid || `srv_${accountKey}_${stableScopeDigest}`;
    const session = issueSignedSessionToken({
      accountKey,
      accountId,
      accountName,
      scopeUid: sessionScopeUid
    });

    return res.json({
      success: true,
      token: session.token,
      role: assignedRole,
      accountKey,
      accountId,
      accountName,
      cloudAuthMode: cloudAuth.cloudAuthMode,
      ...(cloudAuth.expectedEmail ? { expectedEmail: cloudAuth.expectedEmail } : {}),
      firebaseProof: cloudAuth.firebaseProof,
      firebaseCustomToken: cloudAuth.firebaseCustomToken,
      firebaseUid: cloudAuth.firebaseUid,
      issuedAtMs: session.issuedAtMs,
      expiresAtMs: session.expiresAtMs,
      timestamp: now
    });
  });

  // Direct 1-Step Firebase Login ("مثل أول": Google Sign-In or Firebase Email/Password verified cryptographically against approved admin emails)
  app.post('/api/auth/firebase-direct', async (req, res) => {
    const clientIp = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const now = Date.now();
    const limitState = loginRateLimiter.get(clientIp);
    if (limitState && limitState.resetAt > now && limitState.count >= 25) {
      return res.status(429).json({
        success: false,
        message: 'تم تجاوز الحد الأقصى لمحاولات الدخول. يرجى المحاولة بعد دقائق.'
      });
    }

    const idToken = typeof req.body?.idToken === 'string' ? req.body.idToken.trim() : '';
    if (!idToken) {
      return res.status(400).json({
        success: false,
        errorCode: 'MISSING_ID_TOKEN',
        message: 'رمز التحقق من Firebase Auth (idToken) مطلوب.'
      });
    }

    let verifiedToken: VerifiedFirebaseIdTokenPayload;
    try {
      verifiedToken = await resolveFirebaseIdToken(idToken);
    } catch (err: any) {
      const reason = String(err?.message || 'INVALID_ID_TOKEN');
      const isUnverified = reason === 'EMAIL_NOT_VERIFIED';
      return res.status(isUnverified ? 403 : 401).json({
        success: false,
        errorCode: isUnverified ? 'EMAIL_NOT_VERIFIED' : 'INVALID_FIREBASE_ID_TOKEN',
        message: isUnverified
          ? 'يجب تأكيد البريد الإلكتروني لحساب Firebase قبل المتابعة.'
          : 'فشل التحقق التشفيري من جلسة Firebase Auth.'
      });
    }

    if (!verifiedToken.emailVerified || verifiedToken.signInProvider === 'anonymous') {
      return res.status(403).json({
        success: false,
        errorCode: 'EMAIL_NOT_VERIFIED',
        message: 'يلزم حساب Firebase موثق بالبريد الإلكتروني أو Google (الدخول المجهول مرفوض).'
      });
    }

    const match = matchApprovedDirectAdminEmail(verifiedToken.email);
    if (!match.ok || !match.accountKey || !match.displayName) {
      if (match.reason === 'DUPLICATE_CONFIG') {
        return res.status(503).json({
          success: false,
          errorCode: 'DUPLICATE_ADMIN_IDENTIFIERS',
          message: 'تعارض في إعدادات البريد الإلكتروني للحسابين الإداريين.'
        });
      }
      if (match.reason === 'UNCONFIGURED') {
        return res.status(503).json({
          success: false,
          errorCode: 'ADMIN_ACCOUNTS_NOT_CONFIGURED',
          message: 'لم يتم العثور على بريد إداري معتمد في قواعد النظام أو متغيرات البيئة.'
        });
      }

      const nextCount = limitState && limitState.resetAt > now ? limitState.count + 1 : 1;
      loginRateLimiter.set(clientIp, { count: nextCount, resetAt: now + 10 * 60 * 1000 });
      return res.status(403).json({
        success: false,
        errorCode: 'FIREBASE_EMAIL_NOT_AUTHORIZED',
        message: `البريد الإلكتروني (${verifiedToken.email}) غير مصرح له بالدخول. الدخول محصور بالحسابات الإدارية المعتمدة في النظام.`
      });
    }

    loginRateLimiter.delete(clientIp);
    const session = issueSignedSessionToken({
      accountKey: match.accountKey,
      accountId: match.accountKey,
      accountName: match.displayName,
      scopeUid: verifiedToken.uid,
      firebaseEmail: verifiedToken.email,
      cloudDualVerified: true
    });

    return res.json({
      success: true,
      role: 'owner' as ServerAuthRole,
      accountKey: match.accountKey,
      accountId: match.accountKey,
      accountName: match.displayName,
      uid: verifiedToken.uid,
      email: verifiedToken.email,
      cloudDualVerified: true,
      firebaseProof: crypto.randomBytes(32).toString('hex'),
      token: session.token,
      issuedAtMs: session.issuedAtMs,
      expiresAtMs: session.expiresAtMs
    });
  });

  // Dual Verification Step 2: Verify Firebase Client ID Token cryptographically & bind strictly to authenticated admin slot
  app.post('/api/auth/firebase-verify', requireAppServerAuth, requireServerRole(['owner']), async (req, res) => {
    const authSession = (req as any).authSession as VerifiedSessionInfo;
    if (!authSession.accountKey || !authSession.accountId || !authSession.accountName) {
      return res.status(401).json({ success: false, errorCode: 'UNAUTHORIZED' });
    }

    const idToken = typeof req.body?.idToken === 'string' ? req.body.idToken.trim() : '';
    if (!idToken) {
      return res.status(400).json({
        success: false,
        errorCode: 'MISSING_ID_TOKEN',
        message: 'رمز التحقق من Firebase Auth (idToken) مطلوب.'
      });
    }

    const { slots, duplicateIdentifier } = resolveConfiguredAdminAccounts();
    if (duplicateIdentifier) {
      return res.status(503).json({
        success: false,
        errorCode: 'DUPLICATE_ADMIN_IDENTIFIERS',
        message: 'تعارض في إعدادات الحسابين الإداريين على الخادم.'
      });
    }

    const slot = slots.find((s) => s.accountKey === authSession.accountKey);
    if (!slot) {
      return res.status(403).json({
        success: false,
        errorCode: 'ADMIN_SLOT_NOT_FOUND',
        message: 'الحساب الإداري غير مهيأ على الخادم.'
      });
    }

    if (!slot.normalizedEmail) {
      return res.status(403).json({
        success: false,
        errorCode: 'ADMIN_EMAIL_NOT_CONFIGURED',
        message:
          'لم يتم ربط البريد الإلكتروني السحابي لهذا الحساب الإداري على الخادم. يرجى ضبط TOPSTORE_ADMIN1_EMAIL أو TOPSTORE_ADMIN2_EMAIL.'
      });
    }

    let verifiedToken: VerifiedFirebaseIdTokenPayload;
    try {
      verifiedToken = options?.firebaseIdTokenVerifier
        ? await options.firebaseIdTokenVerifier(idToken)
        : await verifyFirebaseIdToken(idToken);
    } catch (err: any) {
      const reason = String(err?.message || 'INVALID_ID_TOKEN');
      const isUnverified = reason === 'EMAIL_NOT_VERIFIED';
      return res.status(isUnverified ? 403 : 401).json({
        success: false,
        errorCode: isUnverified ? 'EMAIL_NOT_VERIFIED' : 'INVALID_FIREBASE_ID_TOKEN',
        message: isUnverified
          ? 'يجب تأكيد البريد الإلكتروني لحساب Firebase قبل المتابعة.'
          : 'فشل التحقق التشفيري من جلسة Firebase Auth.'
      });
    }

    if (!verifiedToken.emailVerified || verifiedToken.signInProvider === 'anonymous') {
      return res.status(403).json({
        success: false,
        errorCode: 'EMAIL_NOT_VERIFIED',
        message: 'يلزم حساب Firebase موثق بالبريد الإلكتروني أو Google (الدخول المجهول مرفوض).'
      });
    }

    // Strict slot-to-email binding: admin_1 can ONLY verify as Admin 1's email, admin_2 ONLY as Admin 2's email; any 3rd email is rejected.
    if (!constantTimeStringMatch(verifiedToken.email, slot.normalizedEmail)) {
      return res.status(403).json({
        success: false,
        errorCode: 'FIREBASE_EMAIL_MISMATCH',
        message: 'البريد الإلكتروني لحساب Firebase لا يطابق البريد المعتمد لهذا الحساب الإداري.'
      });
    }

    const upgraded = issueSignedSessionToken({
      accountKey: authSession.accountKey,
      accountId: authSession.accountId,
      accountName: authSession.accountName,
      scopeUid: verifiedToken.uid,
      firebaseEmail: verifiedToken.email,
      cloudDualVerified: true
    });

    return res.json({
      success: true,
      role: 'owner',
      accountKey: authSession.accountKey,
      accountId: authSession.accountId,
      accountName: authSession.accountName,
      uid: verifiedToken.uid,
      email: verifiedToken.email,
      cloudDualVerified: true,
      firebaseProof: crypto.randomBytes(32).toString('hex'),
      token: upgraded.token,
      issuedAtMs: upgraded.issuedAtMs,
      expiresAtMs: upgraded.expiresAtMs
    });
  });

  app.post('/api/auth/firebase-token', requireAppServerAuth, (req, res) => {
    const authSession = (req as any).authSession as VerifiedSessionInfo;
    if (!authSession.accountKey || !authSession.accountName) {
      return res.status(401).json({ success: false, errorCode: 'UNAUTHORIZED' });
    }
    const preferredUid = typeof req.body?.uid === 'string' ? req.body.uid.trim() : undefined;
    const minted = mintFirebaseCustomToken(authSession.accountKey, authSession.accountName, preferredUid);
    if (!minted) {
      return res.status(404).json({
        success: false,
        errorCode: 'CUSTOM_TOKEN_UNCONFIGURED',
        message: 'خدمة Firebase Custom Token غير مفعلة على الخادم.'
      });
    }
    return res.json({
      success: true,
      role: 'owner',
      accountKey: authSession.accountKey,
      accountId: authSession.accountId,
      accountName: authSession.accountName,
      firebaseCustomToken: minted.customToken,
      firebaseUid: minted.uid
    });
  });

  app.post('/api/auth/verify', (req, res) => {
    const token = extractBearerToken(req);
    const check = verifySignedSessionToken(token);
    if (!check.valid || check.role !== 'owner' || !check.accountKey) {
      return res.status(401).json({ success: false });
    }
    return res.json({
      success: true,
      role: check.role,
      accountKey: check.accountKey,
      accountId: check.accountId,
      accountName: check.accountName,
      ...(check.firebaseEmail ? { email: check.firebaseEmail } : {}),
      cloudDualVerified: Boolean(check.cloudDualVerified),
      expiresAtMs: check.exp
    });
  });

  app.post('/api/auth/authorize-sensitive', requireAppServerAuth, (req, res) => {
    const authSession = (req as any).authSession as VerifiedSessionInfo;
    const action = typeof req.body?.action === 'string' ? req.body.action.trim() : '';
    const allowedRoles = SENSITIVE_ACTION_ROLES[action];
    if (!allowedRoles) {
      return res.status(400).json({
        success: false,
        authorized: false,
        errorCode: 'INVALID_ACTION',
        message: 'نوع العملية الحساسة غير معرف.'
      });
    }
    const authorized = authSession.role === 'owner' && Boolean(authSession.accountKey);
    if (!authorized || !authSession.accountKey) {
      return res.status(403).json({
        success: false,
        authorized: false,
        errorCode: 'FORBIDDEN_ROLE',
        message: 'ليس لديك الصلاحية الكافية لتنفيذ هذه العملية الحساسة.'
      });
    }
    const grant = issueSensitiveActionGrant(
      action,
      'owner',
      authSession.accountKey,
      authSession.scopeUid
    );
    return res.json({
      success: true,
      authorized: true,
      role: 'owner',
      accountKey: authSession.accountKey,
      accountId: authSession.accountId,
      accountName: authSession.accountName,
      scopeUid: authSession.scopeUid,
      action,
      grantToken: grant.grantToken,
      expiresAtMs: grant.expiresAtMs
    });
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

  const resolveScopedDeviceRecordKey = (
    authSession: { role?: ServerAuthRole; accountKey?: AdminAccountKey; scopeUid?: string },
    rawDeviceId: string
  ) => {
    const safeScope = String(authSession.scopeUid || `srv_${authSession.accountKey || 'owner'}`)
      .replace(/[^a-zA-Z0-9_:\-]/g, '_')
      .slice(0, 128);
    const safeDeviceId = String(rawDeviceId || '')
      .replace(/[^a-zA-Z0-9_\-]/g, '_')
      .slice(0, 128);
    return {
      safeScope,
      safeDeviceId,
      scopedKey: `${safeScope}__${safeDeviceId}`
    };
  };

  const recordScopedDeviceTelemetry = (
    authSession: {
      role?: ServerAuthRole;
      accountKey?: AdminAccountKey;
      accountName?: string;
      scopeUid?: string;
    },
    deviceMeta: {
      deviceId?: string;
      deviceName?: string;
      deviceType?: string;
      browser?: string;
      os?: string;
    },
    lastAction: 'pull' | 'push',
    tables?: any
  ) => {
    try {
      const rawDevId = typeof deviceMeta.deviceId === 'string' ? deviceMeta.deviceId.trim() : '';
      if (!rawDevId) return;
      const { safeScope, safeDeviceId, scopedKey } = resolveScopedDeviceRecordKey(authSession, rawDevId);
      if (!safeDeviceId) return;

      // Clean up legacy unscoped entry matching same deviceId only if it had no userId owner
      if (deviceRecords[safeDeviceId] && !deviceRecords[safeDeviceId]?.userId) {
        delete deviceRecords[safeDeviceId];
      }

      const prev = deviceRecords[scopedKey];
      deviceRecords[scopedKey] = {
        deviceId: safeDeviceId,
        userId: safeScope,
        ownerRole: 'owner',
        ownerAccountKey: authSession.accountKey,
        ownerAccountName: authSession.accountName,
        deviceName: (deviceMeta.deviceName || prev?.deviceName || 'جهاز متصل').slice(0, 128),
        deviceType: (deviceMeta.deviceType || prev?.deviceType || 'desktop').slice(0, 32),
        browser: (deviceMeta.browser || prev?.browser || 'متصفح').slice(0, 128),
        os: (deviceMeta.os || prev?.os || 'غير محدد').slice(0, 128),
        lastSyncAt: new Date().toISOString(),
        lastAction,
        recordsCount: tables
          ? {
              customers: tables.customers?.length || 0,
              orders: tables.orders?.length || 0,
              expenses: tables.expenses?.length || 0,
              journalEntries: tables.journalEntries?.length || 0
            }
          : undefined
      };
      fs.writeFileSync(DEVICES_FILE, JSON.stringify(deviceRecords, null, 2), 'utf-8');
    } catch {
      // Non-fatal telemetry: never abort pull or push on device telemetry write errors
    }
  };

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
  app.get('/api/sync/pull', requireAppServerAuth, requireServerRole(['owner']), async (req, res) => {
    try {
      const authSession = (req as any).authSession as VerifiedSessionInfo;
      let syncFileStat: fs.Stats | null = null;
      let localCandidate: any = serverStore;
      if (fs.existsSync(SYNC_FILE)) {
        localCandidate = JSON.parse(fs.readFileSync(SYNC_FILE, 'utf-8'));
        syncFileStat = fs.statSync(SYNC_FILE);
      } else if (fs.existsSync(BUNDLED_SYNC_FILE)) {
        localCandidate = JSON.parse(fs.readFileSync(BUNDLED_SYNC_FILE, 'utf-8'));
        syncFileStat = fs.statSync(BUNDLED_SYNC_FILE);
      }

      const externalCfg = resolveExternalMirrorConfig();
      const externalMirror = externalCfg ? await loadMirrorExternally() : null;
      const localRev = Number(localCandidate?.cloudRevision || 0);
      const extRev = Number(externalMirror?.data?.cloudRevision || 0);

      let chosenUpdatedIso = syncFileStat ? syncFileStat.mtime.toISOString() : null;
      let chosenAgeHours: number | null = syncFileStat
        ? Number(((Date.now() - syncFileStat.mtimeMs) / (1000 * 60 * 60)).toFixed(2))
        : null;

      if (externalMirror?.data && extRev >= localRev && extRev > 0) {
        serverStore = externalMirror.data;
        serverRevision = Math.max(serverRevision, extRev);
        chosenUpdatedIso = externalMirror.savedAtIso || chosenUpdatedIso;
        const extMs = chosenUpdatedIso ? new Date(chosenUpdatedIso).getTime() : NaN;
        if (!isNaN(extMs)) {
          chosenAgeHours = Number(((Date.now() - extMs) / (1000 * 60 * 60)).toFixed(2));
        }
        try {
          fs.writeFileSync(SYNC_FILE, JSON.stringify(serverStore, null, 2), 'utf-8');
        } catch {}
      } else if (localCandidate) {
        serverStore = localCandidate;
      }

      const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId.slice(0, 128) : '';
      const deviceName = typeof req.query.deviceName === 'string' ? req.query.deviceName.slice(0, 128) : '';
      const deviceType = typeof req.query.deviceType === 'string' ? req.query.deviceType.slice(0, 32) : '';
      const browser = typeof req.query.browser === 'string' ? req.query.browser.slice(0, 128) : '';
      const os = typeof req.query.os === 'string' ? req.query.os.slice(0, 128) : '';

      if (deviceId) {
        recordScopedDeviceTelemetry(
          authSession,
          { deviceId, deviceName, deviceType, browser, os },
          'pull',
          serverStore?.tables
        );
      }

      const tableEntries = serverStore?.tables && typeof serverStore.tables === 'object'
        ? Object.entries(serverStore.tables)
        : [];
      const tableCount = tableEntries.length;
      const recordsCount = tableEntries.reduce(
        (sum, [, arr]) => sum + (Array.isArray(arr) ? arr.length : 0),
        0
      );
      const isVercelWithoutExternal = Boolean(process.env.VERCEL && !externalCfg);
      const durabilityMode = externalCfg
        ? externalCfg.mode
        : process.env.VERCEL
        ? 'ephemeral_tmp'
        : 'persistent_disk';
      const isPotentiallyStale = isVercelWithoutExternal || chosenAgeHours === null || chosenAgeHours > 6;
      const staleWarningAr = isVercelWithoutExternal
        ? 'تنبيه مهم: الخادم يعمل في بيئة سحابية مؤقتة (Vercel) دون ربط مخزن مرآة خارجي — قد تفقد التعديلات المحلية بعد إعادة تشغيل الخادم.'
        : chosenAgeHours !== null && chosenAgeHours > 6
        ? `تنبيه مرآة الخادم: آخر تحديث لمرآة الخادم كان منذ ${chosenAgeHours} ساعة وقد تكون أقدم من Cloud Firestore.`
        : null;

      res.json({
        success: true,
        data: serverStore,
        revision: Number(serverStore?.cloudRevision || serverRevision),
        timestamp: Date.now(),
        mirrorMeta: {
          isComplete: tableCount >= 37,
          tableCount,
          recordsCount,
          sha256: serverStore ? computeMirrorPayloadSha256(serverStore) : null,
          updatedAtIso: chosenUpdatedIso,
          ageHours: chosenAgeHours,
          isEphemeralHost: isVercelWithoutExternal,
          durabilityMode,
          externalConfigured: Boolean(externalCfg),
          externalSyncOk: lastExternalSyncOk,
          isPotentiallyStale,
          staleWarningAr
        }
      });
    } catch {
      res.status(500).json({
        success: false,
        errorCode: 'SYNC_PULL_FAILED',
        message: 'تعذر قراءة بيانات مرآة الخادم بأمان.'
      });
    }
  });

  // Mirror confirmed Cloud Firestore state downward to local server store (equal full access for both admins)
  app.post(
    '/api/sync/push',
    requireAppServerAuth,
    requireServerRole(['owner']),
    async (req, res) => {
      try {
        const authSession = (req as any).authSession as VerifiedSessionInfo;
        const { data, device, cloudRevision, forceMirror, actionGrant } = req.body || {};

        let externalSynced = false;
        if (data && data.tables) {
          const auditResult = auditActiveLedgerPayload(data.tables);
          if (!auditResult.ok) {
            return res.status(400).json({
              success: false,
              errorCode: 'INVALID_LEDGER_PAYLOAD',
              message: auditResult.error || 'فشل التحقق المحاسبي لبيانات المزامنة.'
            });
          }

          const existingHasRecords =
            (serverStore?.tables?.customers?.length || 0) > 0 ||
            (serverStore?.tables?.orders?.length || 0) > 0 ||
            (serverStore?.tables?.journalEntries?.length || 0) > 0;
          const incomingIsEmpty =
            (data.tables.customers?.length || 0) === 0 &&
            (data.tables.orders?.length || 0) === 0 &&
            (data.tables.journalEntries?.length || 0) === 0;

          const isDestructiveMirrorOp = Boolean(forceMirror) || (existingHasRecords && incomingIsEmpty);
          if (isDestructiveMirrorOp && authSession.role !== 'owner') {
            return res.status(403).json({
              success: false,
              errorCode: 'OWNER_ONLY_OPERATION',
              message: 'عملية الاستبدال الكامل أو التصفير محصورة بصلاحية المالك فقط.'
            });
          }

          if (isDestructiveMirrorOp) {
            const headerGrant =
              typeof req.headers['x-sensitive-grant'] === 'string'
                ? req.headers['x-sensitive-grant']
                : undefined;
            const grantToken = typeof actionGrant === 'string' ? actionGrant : headerGrant;
            const allowedGrantActions =
              existingHasRecords && incomingIsEmpty
                ? (['purge_all'] as const)
                : (['import_backup', 'restore_backup', 'purge_all'] as const);
            const grantCheck = verifySensitiveActionGrant(grantToken, allowedGrantActions, authSession, 'push');
            if (!grantCheck.valid) {
              return res.status(403).json({
                success: false,
                errorCode: 'SENSITIVE_GRANT_REQUIRED',
                message: 'يتطلب الاستبدال الكامل أو التصفير تفويضاً خادمياً صالحاً من الخادم.'
              });
            }
          }

          const incomingRev = Number(cloudRevision || data.cloudRevision || Date.now());
          const existingRev = Number(serverStore?.cloudRevision || 0);
          // Never allow an older mirror to overwrite a newer confirmed cloudRevision unless authorized owner forceMirror
          if (!existingRev || incomingRev >= existingRev || (Boolean(forceMirror) && authSession.role === 'owner')) {
            const nowMs = Date.now();
            if (existingHasRecords && (incomingIsEmpty || Boolean(forceMirror)) && serverStore) {
              saveSafetySnapshotToDisk(serverStore, incomingIsEmpty ? 'pre_purge' : 'pre_force_mirror');
              lastAutoDiskSnapshotAtMs = nowMs;
            } else if (
              existingHasRecords &&
              serverStore &&
              incomingRev > existingRev &&
              nowMs - lastAutoDiskSnapshotAtMs >= 5 * 60 * 1000
            ) {
              saveSafetySnapshotToDisk(serverStore, 'auto_pre_advance');
              lastAutoDiskSnapshotAtMs = nowMs;
            }
            serverStore = { ...data, cloudRevision: incomingRev };
            serverRevision = incomingRev;
            fs.writeFileSync(SYNC_FILE, JSON.stringify(serverStore, null, 2), 'utf-8');
            externalSynced = await saveMirrorExternally(serverStore);
          }
        }

        if (device && device.deviceId) {
          recordScopedDeviceTelemetry(authSession, device, 'push', data?.tables);
        }

        broadcastSyncUpdate(device?.deviceId);

        res.json({
          success: true,
          revision: serverRevision,
          externalSynced,
          sha256: serverStore ? computeMirrorPayloadSha256(serverStore) : null,
          timestamp: Date.now()
        });
      } catch {
        res.status(500).json({
          success: false,
          errorCode: 'SYNC_PUSH_FAILED',
          message: 'تعذر حفظ بيانات المزامنة على الخادم.'
        });
      }
    }
  );

  // Isolated Dry-Run Backup Integrity Verification (zero mutation to active serverStore)
  app.post('/api/backup/verify', requireAppServerAuth, requireServerRole(['owner']), (req, res) => {
    try {
      const { snapshot, expectedSha256 } = req.body || {};
      if (!snapshot || !snapshot.tables || typeof snapshot.tables !== 'object') {
        return res.status(400).json({
          success: false,
          ok: false,
          message: 'بنية النسخة الاحتياطية غير صالحة للفحص.'
        });
      }
      const actualSha256 = computeMirrorPayloadSha256(snapshot);
      const sha256Matched =
        typeof expectedSha256 === 'string' && expectedSha256.trim()
          ? actualSha256 === expectedSha256.trim()
          : null;
      const auditResult = auditActiveLedgerPayload(snapshot.tables);
      const tableCount = Object.keys(snapshot.tables).length;
      const recordsCount = Object.values(snapshot.tables).reduce<number>(
        (sum, v) => sum + (Array.isArray(v) ? v.length : 0),
        0
      );
      const ok = Boolean(auditResult.ok) && (sha256Matched === null || sha256Matched) && tableCount >= 37;
      return res.json({
        success: true,
        ok,
        sha256: actualSha256,
        sha256Matched,
        tableCount,
        recordsCount,
        totalDebit: auditResult.totalDebit ?? 0,
        totalCredit: auditResult.totalCredit ?? 0,
        activeEntriesCount: auditResult.activeEntriesCount ?? 0,
        totalEntriesCount: auditResult.totalEntriesCount ?? 0,
        ...(auditResult.error ? { message: auditResult.error } : {})
      });
    } catch {
      return res.status(500).json({
        success: false,
        ok: false,
        message: 'تعذر إتمام فحص النسخة الاحتياطية المعزول.'
      });
    }
  });

  // Live Server Health & Hardening Diagnostics Endpoint
  app.get('/api/system/health', requireAppServerAuth, requireServerRole(['owner']), (_req, res) => {
    try {
      const externalCfg = resolveExternalMirrorConfig();
      const snapshotsCount = fs
        .readdirSync(SAFETY_SNAPSHOTS_DIR)
        .filter((f) => /^safe_[a-zA-Z0-9_.-]+\.json$/.test(f)).length;
      const isEphemeralHost = Boolean(process.env.VERCEL && !externalCfg);
      const durabilityMode = externalCfg
        ? externalCfg.mode
        : process.env.VERCEL
        ? 'ephemeral_tmp'
        : 'persistent_disk';
      return res.json({
        success: true,
        status: 'healthy',
        uptimeSec: Math.round((Date.now() - serverBootTimeMs) / 1000),
        serverRevision,
        durabilityMode,
        externalMirrorConfigured: Boolean(externalCfg),
        externalSyncOk: lastExternalSyncOk,
        lastExternalSyncAtIso,
        isEphemeralHost,
        snapshotsCount,
        rateLimitWindowMax: RATE_LIMIT_MAX,
        activeRateBuckets: apiRateLimiter.size,
        breakers: {
          externalMirror: breakers.externalMirror.getStatus(),
          geminiAssistant: breakers.geminiAssistant.getStatus(),
          firebaseIdentity: breakers.firebaseIdentity.getStatus()
        },
        serverTimeIso: new Date().toISOString()
      });
    } catch {
      return res.status(500).json({
        success: false,
        errorCode: 'HEALTH_CHECK_FAILED',
        message: 'تعذر قراءة حالة الخادم.'
      });
    }
  });

  // Server-side recoverable safety snapshots (owner-only + server sensitive-action grant + strictly path-confined)
  app.post('/api/backup/snapshot', requireAppServerAuth, requireServerRole(['owner']), (req, res) => {
    try {
      const authSession = (req as any).authSession as VerifiedSessionInfo;
      const { snapshot, reason, actionGrant } = req.body || {};
      const headerGrant =
        typeof req.headers['x-sensitive-grant'] === 'string' ? req.headers['x-sensitive-grant'] : undefined;
      const grantToken = typeof actionGrant === 'string' ? actionGrant : headerGrant;
      const grantCheck = verifySensitiveActionGrant(
        grantToken,
        ['purge_all', 'import_backup', 'restore_backup', 'manual_snapshot'],
        authSession,
        'snapshot'
      );
      if (!grantCheck.valid) {
        return res.status(403).json({
          success: false,
          errorCode: 'SENSITIVE_GRANT_REQUIRED',
          message: 'حفظ نقطة الأمان الخادمية يتطلب تفويضاً موقعاً من الخادم.'
        });
      }
      if (!snapshot || !snapshot.tables) {
        return res.status(400).json({ success: false, message: 'بيانات النسخة الاحتياطية غير مكتملة.' });
      }
      const auditResult = auditActiveLedgerPayload(snapshot.tables);
      if (!auditResult.ok) {
        return res.status(400).json({
          success: false,
          message: auditResult.error || 'بيانات النسخة غير متوازنة محاسبياً.'
        });
      }
      const filename = saveSafetySnapshotToDisk(snapshot, String(reason || 'manual'));
      return res.json({ success: true, filename, savedAt: new Date().toISOString() });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'فشل حفظ نقطة الأمان' });
    }
  });

  app.get('/api/backup/snapshots', requireAppServerAuth, requireServerRole(['owner']), (_req, res) => {
    try {
      const files = fs
        .readdirSync(SAFETY_SNAPSHOTS_DIR)
        .filter((f) => /^safe_[a-zA-Z0-9_.-]+\.json$/.test(f))
        .sort()
        .reverse()
        .slice(0, 20);
      const snapshots = files.map((filename) => {
        const fullPath = path.resolve(SAFETY_SNAPSHOTS_DIR, filename);
        const stat = fs.statSync(fullPath);
        return {
          filename,
          sizeBytes: stat.size,
          modifiedAt: stat.mtime.toISOString()
        };
      });
      return res.json({ success: true, snapshots });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'تعذر قراءة نقاط الأمان' });
    }
  });

  app.get('/api/backup/snapshots/:filename', requireAppServerAuth, requireServerRole(['owner']), (req, res) => {
    try {
      const filename = String(req.params.filename || '');
      if (!/^safe_[a-zA-Z0-9_.-]+\.json$/.test(filename)) {
        return res.status(400).json({ success: false, message: 'اسم ملف غير صالح.' });
      }
      const resolvedPath = path.resolve(SAFETY_SNAPSHOTS_DIR, filename);
      if (!resolvedPath.startsWith(SAFETY_SNAPSHOTS_DIR + path.sep)) {
        return res.status(400).json({ success: false, message: 'مسار ملف غير مسموح.' });
      }
      if (!fs.existsSync(resolvedPath)) {
        return res.status(404).json({ success: false, message: 'نقطة الأمان غير موجودة.' });
      }
      const raw = JSON.parse(fs.readFileSync(resolvedPath, 'utf-8'));
      return res.json({ success: true, data: raw });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'تعذر قراءة نقطة الأمان' });
    }
  });

  // Telemetry endpoint: list connected syncing devices strictly scoped to authenticated user's own session scope
  app.get('/api/sync/devices', requireAppServerAuth, requireServerRole(['owner']), (req, res) => {
    try {
      const authSession = (req as any).authSession as VerifiedSessionInfo;
      const callerScope = String(authSession.scopeUid || `srv_${authSession.accountKey || 'owner'}`)
        .replace(/[^a-zA-Z0-9_:\-]/g, '_')
        .slice(0, 128);
      if (fs.existsSync(DEVICES_FILE)) {
        try {
          deviceRecords = JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf-8'));
        } catch {
          // keep in-memory records on read error
        }
      }
      const list = Object.values(deviceRecords)
        .filter((rec: any) => rec && typeof rec === 'object' && rec.userId === callerScope)
        .sort((a: any, b: any) => {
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

  // Server-Side Smart Assistant Endpoint (equal full access for both admin accounts)
  app.post(
    '/api/assistant/chat',
    requireAppServerAuth,
    requireServerRole(['owner']),
    async (req, res) => {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey.trim() === '') {
      return res.status(503).json({
        success: false,
        errorCode: 'MISSING_API_KEY',
        message: 'مفتاح Gemini API غير مضبوط في إعدادات الخادم (Settings > Secrets).'
      });
    }

    if (!breakers.geminiAssistant.canExecute()) {
      return res.status(503).json({
        success: false,
        errorCode: 'ASSISTANT_CIRCUIT_OPEN',
        message: 'خدمة المساعد الذكي في حالة تهدئة مؤقتة بسبب تعذر الاتصال المتكرر. حاول بعد 30 ثانية.'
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

      breakers.geminiAssistant.recordSuccess();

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

      if (!isAuthErr) {
        breakers.geminiAssistant.recordFailure(msg);
      }
      console.error('[Assistant API Error]', msg);
      return res.status(isAuthErr ? 403 : 500).json({
        success: false,
        errorCode: isAuthErr ? 'API_KEY_INVALID' : 'AI_EXECUTION_ERROR',
        message: isAuthErr
          ? 'تعذر التحقق من مفتاح Gemini API. يرجى التأكد من المفتاح في Settings > Secrets.'
          : 'تعذر إتمام طلب التحليل الذكي حالياً، يرجى المحاولة لاحقاً.'
      });
    }
  });

  // Centralized safe error handler (prevents leaking stack traces or internal file paths)
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (res.headersSent) return;
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({
        success: false,
        errorCode: 'INVALID_JSON_BODY',
        message: 'تنسيق بيانات الطلب غير صالح.'
      });
    }
    return res.status(500).json({
      success: false,
      errorCode: 'INTERNAL_SERVER_ERROR',
      message: 'حدث خطأ غير متوقع في الخادم وتم التعامل معه بأمان.'
    });
  });

  return app;
}

async function startServer() {
  const PORT = 3000;
  const HOST = '0.0.0.0';
  const app = createTopStoreApiApp();

  // Vite middleware in dev or static files in production
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd && !process.env.VERCEL) {
    const vitePkgName = 'vite';
    const { createServer: createViteServer } = await import(/* @vite-ignore */ vitePkgName);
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
    const distDir = resolveProjectFile('dist');
    app.use(express.static(distDir));
    app.get('*', (req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`Top Store server running on http://${HOST}:${PORT}`);
  });
}

const isMainModule = (() => {
  try {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(SERVER_FILENAME);
  } catch {
    return false;
  }
})();

if (isMainModule && process.env.TOPSTORE_SKIP_AUTOSTART !== '1' && !process.env.VERCEL) {
  startServer();
}

