/**
 * TOP STORE — Strict Two-Admin Authentication, Client Firebase Dual-Verification & Rules Verification Suite
 *
 * Tests against an isolated ephemeral Express server (temp dataDir, random free port)
 * AND the local Firebase Firestore Emulator (when running via `firebase emulators:exec`).
 * Never uses production credentials and never writes to live production Firestore or data/.
 */

process.env.TOPSTORE_SKIP_AUTOSTART = '1';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AddressInfo } from 'node:net';

// Minimal Web Storage polyfills for Node verification
const lsMap = new Map<string, string>();
const ssMap = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => (lsMap.has(k) ? lsMap.get(k)! : null),
  setItem: (k: string, v: string) => {
    lsMap.set(k, String(v));
  },
  removeItem: (k: string) => {
    lsMap.delete(k);
  },
  clear: () => {
    lsMap.clear();
  }
};
(globalThis as any).sessionStorage = {
  getItem: (k: string) => (ssMap.has(k) ? ssMap.get(k)! : null),
  setItem: (k: string, v: string) => {
    ssMap.set(k, String(v));
  },
  removeItem: (k: string) => {
    ssMap.delete(k);
  },
  clear: () => {
    ssMap.clear();
  }
};

import {
  setAuthSession,
  getAuthSession,
  clearAuthSession,
  getActiveActorInfo,
  isValidAdminSession
} from '../src/utils/authSession';
import {
  ALL_ADMIN_PERMISSIONS,
  ROLE_PERMISSIONS,
  hasPermission
} from '../src/services/SecurityAndIntegrityTests';
import { AppRole } from '../src/types';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds
} from '@firebase/rules-unit-testing';
import {
  deleteDoc,
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc
} from 'firebase/firestore';

const ENV_BACKUP: Record<string, string | undefined> = {};
const MANAGED_ENV_KEYS = [
  'SESSION_SECRET',
  'TOPSTORE_ADMIN1_IDENTIFIER',
  'TOPSTORE_ADMIN1_EMAIL',
  'TOPSTORE_ADMIN1_NAME',
  'TOPSTORE_ADMIN1_PASSWORD',
  'TOPSTORE_ADMIN1_PASSWORD_HASH',
  'TOPSTORE_ADMIN2_IDENTIFIER',
  'TOPSTORE_ADMIN2_EMAIL',
  'TOPSTORE_ADMIN2_NAME',
  'TOPSTORE_ADMIN2_PASSWORD',
  'TOPSTORE_ADMIN2_PASSWORD_HASH',
  'FIREBASE_SERVICE_ACCOUNT_JSON',
  'FIREBASE_PROJECT_ID'
];

function backupEnv() {
  for (const k of MANAGED_ENV_KEYS) {
    ENV_BACKUP[k] = process.env[k];
  }
}

function restoreEnv() {
  for (const k of MANAGED_ENV_KEYS) {
    if (ENV_BACKUP[k] === undefined) delete process.env[k];
    else process.env[k] = ENV_BACKUP[k];
  }
}

function makeEphemeralRsaServiceAccountJson(projectId = 'ai-studio-applet-webapp-ff5f6'): string {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return JSON.stringify({
    project_id: projectId,
    client_email: `test-signer@${projectId}.iam.gserviceaccount.com`,
    private_key: pem
  });
}

function makeEphemeralX509SigningPair(): { privateKeyPem: string; certPem: string; kid: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'topstore-cert-'));
  const keyPath = path.join(tmpDir, 'key.pem');
  const certPath = path.join(tmpDir, 'cert.pem');
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-nodes',
        '-subj',
        '/CN=securetoken-test'
      ],
      { stdio: 'ignore' }
    );
    return {
      privateKeyPem: fs.readFileSync(keyPath, 'utf8'),
      certPem: fs.readFileSync(certPath, 'utf8'),
      kid: 'ephemeral-test-kid-1'
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function signFirebaseIdToken(
  privateKeyPem: string,
  kid: string,
  projectId: string,
  overrides: {
    sub?: string;
    email?: string;
    email_verified?: boolean;
    exp?: number;
    aud?: string;
    iss?: string;
    sign_in_provider?: string;
  }
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const sub = overrides.sub ?? 'fb_uid_default';
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }), 'utf8').toString('base64url');
  const payloadB64 = Buffer.from(
    JSON.stringify({
      iss: overrides.iss ?? `https://securetoken.google.com/${projectId}`,
      aud: overrides.aud ?? projectId,
      auth_time: nowSec - 10,
      user_id: sub,
      sub,
      iat: nowSec - 10,
      exp: overrides.exp ?? nowSec + 3600,
      email: overrides.email,
      email_verified: overrides.email_verified,
      firebase: {
        sign_in_provider: overrides.sign_in_provider ?? 'google.com'
      }
    }),
    'utf8'
  ).toString('base64url');

  const unsigned = `${headerB64}.${payloadB64}`;
  const sigB64 = crypto.createSign('RSA-SHA256').update(unsigned).sign(privateKeyPem, 'base64url');
  return `${unsigned}.${sigB64}`;
}

function makeScryptHash(password: string): string {
  const salt = crypto.randomBytes(12).toString('hex');
  const hex = crypto.scryptSync(password, salt, 32).toString('hex');
  return `scrypt:${salt}:${hex}`;
}

async function runHttpTests() {
  process.env.TOPSTORE_SKIP_AUTOSTART = '1';
  const {
    createTopStoreApiApp,
    verifyFirebaseIdToken,
    verifySignedSessionToken,
    verifySensitiveActionGrant
  } = await import('../server');
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'topstore-2admin-test-'));
  const sampleBackup = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'src/data/tables/server_synced_data.json'), 'utf8')
  );
  fs.writeFileSync(path.join(tmpDataDir, 'server_synced_data.json'), JSON.stringify(sampleBackup), 'utf8');

  const ADMIN1_ID = 'admin_one_local';
  const ADMIN1_EMAIL = 'ephemeral_admin_one@example.test';
  const ADMIN1_NAME = 'المسؤول الاختباري الأول';
  const ADMIN1_PASS = 'Adm1#StrongPass!2026';

  const ADMIN2_ID = 'ephemeral_admin_two@example.test';
  const ADMIN2_EMAIL = 'ephemeral_admin_two@example.test';
  const ADMIN2_NAME = 'المسؤول الاختباري الثاني';
  const ADMIN2_PASS = 'Adm2#StrongPass!2026';

  const TEST_PROJECT_ID = 'ai-studio-applet-webapp-ff5f6';
  const x509Pair = makeEphemeralX509SigningPair();

  process.env.SESSION_SECRET = crypto.randomBytes(32).toString('hex');
  // Starter Tier production mode: NO FIREBASE_SERVICE_ACCOUNT_JSON!
  delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  process.env.FIREBASE_PROJECT_ID = TEST_PROJECT_ID;

  process.env.TOPSTORE_ADMIN1_IDENTIFIER = ADMIN1_ID;
  process.env.TOPSTORE_ADMIN1_EMAIL = ADMIN1_EMAIL;
  process.env.TOPSTORE_ADMIN1_NAME = ADMIN1_NAME;
  process.env.TOPSTORE_ADMIN1_PASSWORD = ADMIN1_PASS;
  delete process.env.TOPSTORE_ADMIN1_PASSWORD_HASH;

  // Test scrypt hash + automatic email fallback when identifier is an email on Admin 2
  process.env.TOPSTORE_ADMIN2_IDENTIFIER = ADMIN2_ID;
  delete process.env.TOPSTORE_ADMIN2_EMAIL;
  process.env.TOPSTORE_ADMIN2_NAME = ADMIN2_NAME;
  delete process.env.TOPSTORE_ADMIN2_PASSWORD;
  process.env.TOPSTORE_ADMIN2_PASSWORD_HASH = makeScryptHash(ADMIN2_PASS);

  const app = createTopStoreApiApp({
    dataDir: tmpDataDir,
    firebaseIdTokenVerifier: (idToken: string) =>
      verifyFirebaseIdToken(idToken, {
        projectId: TEST_PROJECT_ID,
        certsOverride: { [x509Pair.kid]: x509Pair.certPem }
      })
  });
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Policy endpoint never exposes credentials/emails & reports firebase_client_auth mode
    const policyRes = await fetch(`${baseUrl}/api/auth/policy`);
    assert.equal(policyRes.status, 200);
    const policy = await policyRes.json();
    assert.equal(policy.maxAccounts, 2);
    assert.equal(policy.selfRegistrationEnabled, false);
    assert.equal(policy.cloudAuthMethod, 'firebase_client_auth');
    assert.equal(policy.configuredCount, 2);
    assert.equal(policy.ready, true);
    const policyStr = JSON.stringify(policy);
    assert.ok(!policyStr.includes(ADMIN1_ID) && !policyStr.includes(ADMIN1_EMAIL) && !policyStr.includes(ADMIN2_ID));
    assert.ok(!policyStr.includes(ADMIN1_NAME) && !policyStr.includes(ADMIN2_NAME));
    assert.ok(!policyStr.includes(ADMIN1_PASS) && !policyStr.includes(ADMIN2_PASS));
    console.log('[OK] [1/9] /api/auth/policy enforces maxAccounts=2, firebase_client_auth, zero secrets/emails leaked');

    // 2. Self-registration and 3rd-user endpoints explicitly blocked (403)
    for (const [method, url] of [
      ['POST', '/api/auth/register'],
      ['POST', '/api/auth/signup'],
      ['GET', '/api/users'],
      ['POST', '/api/users'],
      ['PUT', '/api/users/3']
    ]) {
      const r = await fetch(`${baseUrl}${url}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: method === 'GET' ? undefined : JSON.stringify({ identifier: 'third@test', password: 'x' })
      });
      assert.equal(r.status, 403, `${method} ${url} must return 403`);
      const body = await r.json();
      assert.equal(body.errorCode, 'TWO_ADMIN_LIMIT_ENFORCED');
    }
    console.log('[OK] [2/9] Registration/signup/users endpoints blocked (403 TWO_ADMIN_LIMIT_ENFORCED)');

    // 3. Step-1 Login succeeds without FIREBASE_SERVICE_ACCOUNT_JSON -> firebase_client_auth
    const login1Res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: ADMIN1_ID.toUpperCase(), password: ADMIN1_PASS })
    });
    assert.equal(login1Res.status, 200);
    const login1 = await login1Res.json();
    assert.equal(login1.success, true);
    assert.equal(login1.role, 'owner');
    assert.equal(login1.accountKey, 'admin_1');
    assert.equal(login1.accountName, ADMIN1_NAME);
    assert.equal(login1.cloudAuthMode, 'firebase_client_auth');
    assert.equal(login1.expectedEmail, ADMIN1_EMAIL);
    assert.equal(login1.firebaseProof.length, 64);

    const login2Res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: ADMIN2_ID, password: ADMIN2_PASS })
    });
    assert.equal(login2Res.status, 200);
    const login2 = await login2Res.json();
    assert.equal(login2.success, true);
    assert.equal(login2.role, 'owner');
    assert.equal(login2.accountKey, 'admin_2');
    assert.equal(login2.accountName, ADMIN2_NAME);
    assert.equal(login2.cloudAuthMode, 'firebase_client_auth');
    assert.equal(login2.expectedEmail, ADMIN2_EMAIL);
    assert.notEqual(login1.token, login2.token);
    console.log('[OK] [3/9] Both Admin 1 & Admin 2 authenticate in Starter-Tier firebase_client_auth mode without Service Account JSON');

    // 4. Dual-Verification (/api/auth/firebase-verify): cryptographic RS256 checks + email-to-slot binding
    const validIdTok1 = signFirebaseIdToken(x509Pair.privateKeyPem, x509Pair.kid, TEST_PROJECT_ID, {
      sub: 'google_uid_admin_1',
      email: ADMIN1_EMAIL,
      email_verified: true,
      sign_in_provider: 'google.com'
    });
    const validIdTok2 = signFirebaseIdToken(x509Pair.privateKeyPem, x509Pair.kid, TEST_PROJECT_ID, {
      sub: 'email_uid_admin_2',
      email: ADMIN2_EMAIL,
      email_verified: true,
      sign_in_provider: 'password'
    });

    const dual1Res = await fetch(`${baseUrl}/api/auth/firebase-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login1.token}` },
      body: JSON.stringify({ idToken: validIdTok1 })
    });
    assert.equal(dual1Res.status, 200);
    const dual1 = await dual1Res.json();
    assert.equal(dual1.success, true);
    assert.equal(dual1.uid, 'google_uid_admin_1');
    assert.equal(dual1.email, ADMIN1_EMAIL);
    assert.equal(dual1.cloudDualVerified, true);
    const decodedDual1 = verifySignedSessionToken(dual1.token);
    assert.equal(decodedDual1.valid, true);
    assert.equal(decodedDual1.scopeUid, 'google_uid_admin_1');
    assert.equal(decodedDual1.cloudDualVerified, true);

    const dual2Res = await fetch(`${baseUrl}/api/auth/firebase-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login2.token}` },
      body: JSON.stringify({ idToken: validIdTok2 })
    });
    assert.equal(dual2Res.status, 200);
    const dual2 = await dual2Res.json();
    assert.equal(dual2.uid, 'email_uid_admin_2');
    assert.equal(dual2.email, ADMIN2_EMAIL);

    // Cross-admin mismatch MUST fail (Admin 1 cannot submit Admin 2's Firebase token!)
    const crossEmailRes = await fetch(`${baseUrl}/api/auth/firebase-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login1.token}` },
      body: JSON.stringify({ idToken: validIdTok2 })
    });
    assert.equal(crossEmailRes.status, 403);
    assert.equal((await crossEmailRes.json()).errorCode, 'FIREBASE_EMAIL_MISMATCH');

    // 3rd unauthorized email MUST fail
    const thirdEmailTok = signFirebaseIdToken(x509Pair.privateKeyPem, x509Pair.kid, TEST_PROJECT_ID, {
      sub: 'third_uid',
      email: 'attacker@gmail.com',
      email_verified: true
    });
    const thirdEmailRes = await fetch(`${baseUrl}/api/auth/firebase-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login1.token}` },
      body: JSON.stringify({ idToken: thirdEmailTok })
    });
    assert.equal(thirdEmailRes.status, 403);
    assert.equal((await thirdEmailRes.json()).errorCode, 'FIREBASE_EMAIL_MISMATCH');

    // Unverified email MUST fail
    const unverifiedEmailTok = signFirebaseIdToken(x509Pair.privateKeyPem, x509Pair.kid, TEST_PROJECT_ID, {
      sub: 'google_uid_admin_1',
      email: ADMIN1_EMAIL,
      email_verified: false
    });
    const unverifiedRes = await fetch(`${baseUrl}/api/auth/firebase-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login1.token}` },
      body: JSON.stringify({ idToken: unverifiedEmailTok })
    });
    assert.equal(unverifiedRes.status, 403);
    assert.equal((await unverifiedRes.json()).errorCode, 'EMAIL_NOT_VERIFIED');

    // Anonymous provider MUST fail
    const anonTok = signFirebaseIdToken(x509Pair.privateKeyPem, x509Pair.kid, TEST_PROJECT_ID, {
      sub: 'anon_uid',
      email: ADMIN1_EMAIL,
      email_verified: true,
      sign_in_provider: 'anonymous'
    });
    const anonRes = await fetch(`${baseUrl}/api/auth/firebase-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login1.token}` },
      body: JSON.stringify({ idToken: anonTok })
    });
    assert.equal(anonRes.status, 401);

    // Wrong signature / tampered JWT MUST fail
    const [h, p] = validIdTok1.split('.');
    const badSigRes = await fetch(`${baseUrl}/api/auth/firebase-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login1.token}` },
      body: JSON.stringify({ idToken: `${h}.${p}.tampered_sig` })
    });
    assert.equal(badSigRes.status, 401);

    console.log('[OK] [4/9] /api/auth/firebase-verify enforces RS256 signature, verified email, & strict admin slot binding');

    // 5. Reject invalid Step-1 logins: 3rd account, wrong password, password without identifier
    const thirdRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'third_person@example.test', password: ADMIN1_PASS })
    });
    assert.equal(thirdRes.status, 401);

    const wrongPassRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: ADMIN1_ID, password: ADMIN2_PASS })
    });
    assert.equal(wrongPassRes.status, 401);

    const noIdRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: ADMIN1_PASS })
    });
    assert.ok(noIdRes.status === 400 || noIdRes.status === 401);
    console.log('[OK] [5/9] 3rd account, cross-password, and identifier-less logins rejected');

    // 6. Equal privileges parity across BOTH dual-verified admins on all protected APIs & sensitive grants
    for (const login of [dual1, dual2]) {
      const headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${login.token}`
      };
      const pullR = await fetch(`${baseUrl}/api/sync/pull`, { headers });
      assert.equal(pullR.status, 200);
      const devR = await fetch(`${baseUrl}/api/sync/devices`, { headers });
      assert.equal(devR.status, 200);

      for (const action of ['purge_all', 'import_backup', 'restore_backup', 'manual_snapshot', 'close_fiscal_year']) {
        const authR = await fetch(`${baseUrl}/api/auth/authorize-sensitive`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ action })
        });
        assert.equal(authR.status, 200);
        const authJson = await authR.json();
        assert.equal(authJson.authorized, true);
        assert.equal(authJson.accountKey, login.accountKey);
        assert.ok(authJson.grantToken);
      }

      const grantAuth = await fetch(`${baseUrl}/api/auth/authorize-sensitive`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'import_backup' })
      }).then((r) => r.json());

      const snapR = await fetch(`${baseUrl}/api/backup/snapshot`, {
        method: 'POST',
        headers: { ...headers, 'x-sensitive-grant': grantAuth.grantToken },
        body: JSON.stringify({
          snapshot: sampleBackup,
          reason: `verify_${login.accountKey}`
        })
      });
      assert.equal(snapR.status, 200);

      const listSnapR = await fetch(`${baseUrl}/api/backup/snapshots`, { headers });
      assert.equal(listSnapR.status, 200);
    }

    // Cross-account grant replay must FAIL (Admin 1's grant cannot be used by Admin 2)
    const admin1Grant = await fetch(`${baseUrl}/api/auth/authorize-sensitive`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${dual1.token}`
      },
      body: JSON.stringify({ action: 'purge_all' })
    }).then((r) => r.json());

    const replayRes = await fetch(`${baseUrl}/api/backup/snapshot`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${dual2.token}`,
        'x-sensitive-grant': admin1Grant.grantToken
      },
      body: JSON.stringify({ snapshot: sampleBackup, reason: 'cross_account_replay' })
    });
    assert.equal(replayRes.status, 403);
    assert.equal(
      verifySensitiveActionGrant(admin1Grant.grantToken, ['purge_all'], { role: 'owner', accountKey: 'admin_2' }).valid,
      false
    );
    console.log('[OK] [6/9] Both dual-verified admins hold identical API & sensitive-action access; cross-account replay blocked');

    // 7. Token forgery & RBAC fail-closed verification
    const unauthPull = await fetch(`${baseUrl}/api/sync/pull`);
    assert.equal(unauthPull.status, 401);

    const [tBody, tSig] = String(dual1.token).split('.');
    const parsedT = JSON.parse(Buffer.from(tBody, 'base64url').toString('utf8'));
    parsedT.role = 'owner';
    parsedT.accountKey = 'admin_3';
    const forgedTok = `${Buffer.from(JSON.stringify(parsedT)).toString('base64url')}.${tSig}`;
    assert.equal(verifySignedSessionToken(forgedTok).valid, false);

    const forgedRes = await fetch(`${baseUrl}/api/sync/pull`, {
      headers: { Authorization: `Bearer ${forgedTok}` }
    });
    assert.equal(forgedRes.status, 401);

    for (const perm of ALL_ADMIN_PERMISSIONS) {
      assert.equal(hasPermission('owner', perm), true);
    }
    const deniedRoles: AppRole[] = ['manager', 'accountant', 'cashier', 'sales', 'shipping', 'customer_service', 'viewer'];
    for (const r of deniedRoles) {
      assert.equal(ROLE_PERMISSIONS[r].length, 0);
      for (const perm of ALL_ADMIN_PERMISSIONS) {
        assert.equal(hasPermission(r, perm), false);
      }
    }
    console.log('[OK] [7/9] Tampered tokens rejected; RBAC grants 25/25 to owner and 0/25 to legacy sub-roles');

    // 8. Client-side anti-tampering & audit attribution checks + optional custom_token fallback compatibility
    clearAuthSession();
    localStorage.setItem(
      'topstore_auth_session',
      JSON.stringify({ token: 'fake', role: 'owner', accountKey: 'admin_1', accountName: 'Spoofed' })
    );
    assert.equal(getAuthSession(), null);
    assert.equal(isValidAdminSession(getAuthSession()), false);
    const unauthActor = getActiveActorInfo();
    assert.equal(unauthActor.actorRole, 'viewer');
    assert.equal(unauthActor.performedBy, 'غير مصرح');

    setAuthSession({
      token: dual1.token,
      role: 'owner',
      accountKey: 'admin_1',
      accountId: dual1.accountId,
      accountName: dual1.accountName,
      identifier: ADMIN1_ID,
      firebaseEmail: dual1.email,
      cloudDualVerified: true,
      firebaseProof: dual1.firebaseProof,
      issuedAtMs: dual1.issuedAtMs,
      expiresAtMs: dual1.expiresAtMs
    });
    const actor1 = getActiveActorInfo();
    assert.equal(actor1.actorAccountKey, 'admin_1');
    assert.equal(actor1.actorName, ADMIN1_NAME);
    assert.equal(actor1.performedBy, ADMIN1_NAME);

    setAuthSession({
      token: dual2.token,
      role: 'owner',
      accountKey: 'admin_2',
      accountId: dual2.accountId,
      accountName: dual2.accountName,
      identifier: ADMIN2_ID,
      firebaseEmail: dual2.email,
      cloudDualVerified: true,
      firebaseProof: dual2.firebaseProof,
      issuedAtMs: dual2.issuedAtMs,
      expiresAtMs: dual2.expiresAtMs
    });
    const actor2 = getActiveActorInfo();
    assert.equal(actor2.actorAccountKey, 'admin_2');
    assert.equal(actor2.actorName, ADMIN2_NAME);
    assert.notEqual(actor1.performedBy, actor2.performedBy);
    clearAuthSession();

    // Mismatched-project Service Account JSON MUST be ignored cleanly (no broken custom_token mode!)
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = makeEphemeralRsaServiceAccountJson('wrong-unrelated-project');
    const mismatchedSaPolicy = await (await fetch(`${baseUrl}/api/auth/policy`)).json();
    assert.equal(mismatchedSaPolicy.cloudAuthMethod, 'firebase_client_auth');
    assert.equal(mismatchedSaPolicy.customTokenDiagnostics, 'project_id_mismatch');

    // Optional custom_token backward compatibility check when FIREBASE_SERVICE_ACCOUNT_JSON matches project_id
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = makeEphemeralRsaServiceAccountJson(TEST_PROJECT_ID);
    const customTokLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: ADMIN1_ID, password: ADMIN1_PASS })
    });
    const customTokLogin = await customTokLoginRes.json();
    assert.equal(customTokLogin.cloudAuthMode, 'custom_token');
    assert.ok(customTokLogin.firebaseCustomToken);
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

    // Duplicate email/identifier fails closed (503)
    process.env.TOPSTORE_ADMIN2_EMAIL = ADMIN1_EMAIL;
    const dupRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: ADMIN1_ID, password: ADMIN1_PASS })
    });
    assert.equal(dupRes.status, 503);

    // 8b. Direct 1-Step Firebase Auth (/api/auth/firebase-direct) + Stateless Cross-Container Fallback
    // First test env-configured emails
    delete process.env.TOPSTORE_ADMIN2_EMAIL;
    const directEnvRes = await fetch(`${baseUrl}/api/auth/firebase-direct`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: validIdTok1 })
    });
    assert.equal(directEnvRes.status, 200);
    const directEnv = await directEnvRes.json();
    assert.equal(directEnv.success, true);
    assert.equal(directEnv.accountKey, 'admin_1');
    assert.equal(directEnv.email, ADMIN1_EMAIL);
    assert.equal(directEnv.cloudDualVerified, true);

    // Reject unknown 3rd email & unverified email in /api/auth/firebase-direct
    const thirdEmailDirectTok = signFirebaseIdToken(x509Pair.privateKeyPem, x509Pair.kid, TEST_PROJECT_ID, {
      sub: 'uid_third_person',
      email: 'random_third_user@gmail.com',
      email_verified: true
    });
    const thirdDirectRes = await fetch(`${baseUrl}/api/auth/firebase-direct`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: thirdEmailDirectTok })
    });
    assert.equal(thirdDirectRes.status, 403);
    assert.equal((await thirdDirectRes.json()).errorCode, 'FIREBASE_EMAIL_NOT_AUTHORIZED');

    const unverifiedDirectTok = signFirebaseIdToken(x509Pair.privateKeyPem, x509Pair.kid, TEST_PROJECT_ID, {
      sub: 'uid_unverified',
      email: ADMIN1_EMAIL,
      email_verified: false
    });
    const unverifiedDirectRes = await fetch(`${baseUrl}/api/auth/firebase-direct`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: unverifiedDirectTok })
    });
    assert.equal(unverifiedDirectRes.status, 403);
    assert.equal((await unverifiedDirectRes.json()).errorCode, 'EMAIL_NOT_VERIFIED');

    // Cross-container stateless fallback: forged/different-container Bearer HMAC fails alone (401),
    // succeeds when accompanied by cryptographically verified RS256 X-Firebase-Id-Token,
    // and ALWAYS fails (401) once explicitly revoked via /api/auth/logout!
    const otherContainerBearer = 'cross_container_payload.different_ephemeral_sig';
    const failWithoutHeader = await fetch(`${baseUrl}/api/system/health`, {
      headers: { Authorization: `Bearer ${otherContainerBearer}` }
    });
    assert.equal(failWithoutHeader.status, 401);

    const passWithValidFirebaseId = await fetch(`${baseUrl}/api/system/health`, {
      headers: {
        Authorization: `Bearer ${otherContainerBearer}`,
        'X-Firebase-Id-Token': validIdTok1
      }
    });
    assert.equal(passWithValidFirebaseId.status, 200);

    await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${otherContainerBearer}` }
    });
    const failAfterLogout = await fetch(`${baseUrl}/api/system/health`, {
      headers: {
        Authorization: `Bearer ${otherContainerBearer}`,
        'X-Firebase-Id-Token': validIdTok1
      }
    });
    assert.equal(failAfterLogout.status, 401);

    // Zero env vars fallback: resolves firestore.rules isAdmin1Email() -> m1193883q@gmail.com & isAdmin2Email() -> mmjly099@gmail.com
    delete process.env.TOPSTORE_ADMIN1_IDENTIFIER;
    delete process.env.TOPSTORE_ADMIN1_EMAIL;
    delete process.env.TOPSTORE_ADMIN1_PASSWORD;
    delete process.env.TOPSTORE_ADMIN2_IDENTIFIER;
    delete process.env.TOPSTORE_ADMIN2_EMAIL;
    delete process.env.TOPSTORE_ADMIN2_PASSWORD_HASH;

    const zeroEnvPolicy = await (await fetch(`${baseUrl}/api/auth/policy`)).json();
    assert.equal(zeroEnvPolicy.ready, false);
    assert.equal(zeroEnvPolicy.directFirebaseAuthSupported, true);
    assert.equal(zeroEnvPolicy.directAdminSlotsCount, 2);

    const rulesAdmin1Tok = signFirebaseIdToken(x509Pair.privateKeyPem, x509Pair.kid, TEST_PROJECT_ID, {
      sub: 'uid_rules_admin_1',
      email: 'm1193883q@gmail.com',
      email_verified: true
    });
    const zeroEnvLoginRes = await fetch(`${baseUrl}/api/auth/firebase-direct`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: rulesAdmin1Tok })
    });
    assert.equal(zeroEnvLoginRes.status, 200);
    assert.equal((await zeroEnvLoginRes.json()).accountKey, 'admin_1');

    const rulesAdmin2Tok = signFirebaseIdToken(x509Pair.privateKeyPem, x509Pair.kid, TEST_PROJECT_ID, {
      sub: 'uid_rules_admin_2',
      email: 'mmjly099@gmail.com',
      email_verified: true
    });
    const zeroEnvLogin2Res = await fetch(`${baseUrl}/api/auth/firebase-direct`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: rulesAdmin2Tok })
    });
    assert.equal(zeroEnvLogin2Res.status, 200);
    assert.equal((await zeroEnvLogin2Res.json()).accountKey, 'admin_2');

    // Ensure unknown or example emails are NEVER accepted
    const commentTrapTok = signFirebaseIdToken(x509Pair.privateKeyPem, x509Pair.kid, TEST_PROJECT_ID, {
      sub: 'uid_comment_trap',
      email: 'admin2@example.com',
      email_verified: true
    });
    const commentTrapRes = await fetch(`${baseUrl}/api/auth/firebase-direct`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: commentTrapTok })
    });
    assert.equal(commentTrapRes.status, 403);

    console.log('[OK] [8/9] localStorage bypass blocked, direct 1-step Firebase Auth + stateless fallback + zero-env firestore.rules allowlist verified');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

async function runEmulatorRulesTests() {
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
  const [host, portStr] = emulatorHost.split(':');
  const port = Number(portStr || 8080);

  let reachable = false;
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 1000);
    const probe = await fetch(`http://${host}:${port}/`, { signal: controller.signal }).finally(() => clearTimeout(t));
    // Firestore Emulator root responds with 200 "Ok" or emulator headers
    const text = await probe.text().catch(() => '');
    reachable = probe.ok && (text.trim() === 'Ok' || Boolean(probe.headers.get('content-type')?.includes('json')));
  } catch {
    reachable = false;
  }

  if (!reachable) {
    if (process.env.TOPSTORE_REQUIRE_EMULATOR === '1') {
      throw new Error(`Firestore Emulator is required at ${emulatorHost} but is not running.`);
    }
    console.log('[SKIP] [9/9] Firestore Emulator not running on 127.0.0.1:8080 (run via firebase emulators:exec)');
    return;
  }

  const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const testEnv = await initializeTestEnvironment({
    projectId: 'topstore-2admin-rules-test',
    firestore: { rules, host, port }
  });

  try {
    await testEnv.clearFirestore();

    // Standard Firebase Auth user for Admin 1 (m1193883q@gmail.com, verified, NO custom claims!)
    const ctxAdmin1Client = testEnv.authenticatedContext('fb_google_admin1', {
      email: 'm1193883q@gmail.com',
      email_verified: true
    });
    // Admin 1 with unverified email MUST be rejected (spoof guard)
    const ctxAdmin1Unverified = testEnv.authenticatedContext('fb_unverified_admin1', {
      email: 'm1193883q@gmail.com',
      email_verified: false
    });
    // Random 3rd verified user MUST be rejected everywhere
    const ctxThirdVerified = testEnv.authenticatedContext('fb_third_user', {
      email: 'third_person@gmail.com',
      email_verified: true
    });
    // Anonymous auth MUST be rejected everywhere (legacy shared owner proof removed!)
    const ctxAnon = testEnv.authenticatedContext('fb_anon_user', {
      firebase: { sign_in_provider: 'anonymous' }
    });
    // Optional Admin 2 custom-token context (since isAdmin2Email() stays fail-closed false until Admin 2 email is provided)
    const ctxAdmin2Custom = testEnv.authenticatedContext('ts_admin_2_u2', {
      topstoreRole: 'owner',
      topstoreAccountKey: 'admin_2'
    });
    // Legacy sub-roles & rogue admin_3 MUST be rejected everywhere
    const ctxViewer = testEnv.authenticatedContext('ts_viewer_legacy', { topstoreRole: 'viewer' });
    const ctxThirdAdmin = testEnv.authenticatedContext('ts_admin_3_rogue', {
      topstoreRole: 'owner',
      topstoreAccountKey: 'admin_3'
    });

    const dbA1 = ctxAdmin1Client.firestore();
    const dbA1Unverified = ctxAdmin1Unverified.firestore();
    const dbThirdEmail = ctxThirdVerified.firestore();
    const dbAnon = ctxAnon.firestore();
    const dbA2 = ctxAdmin2Custom.firestore();
    const dbViewer = ctxViewer.firestore();
    const dbThirdClaim = ctxThirdAdmin.firestore();

    const makeEmailSess = (uid: string, accountKey: string, email: string, role = 'owner') => ({
      uid,
      role,
      accountKey,
      accountName: 'Admin User',
      accountEmail: email,
      deviceId: `dev_${accountKey}`,
      sessionProof: 'a'.repeat(64),
      revoked: false,
      issuedAt: serverTimestamp(),
      expiresAt: Timestamp.fromMillis(Date.now() + 24 * 60 * 60 * 1000),
      updatedAt: serverTimestamp()
    });

    // 9a. Unverified email, 3rd email, Anonymous (even with legacy proof hash), viewer & admin_3 DENIED creating store_sessions
    await assertFails(
      setDoc(doc(dbA1Unverified, 'store_sessions', 'fb_unverified_admin1'), makeEmailSess('fb_unverified_admin1', 'admin_1', 'm1193883q@gmail.com'))
    );
    await assertFails(
      setDoc(doc(dbThirdEmail, 'store_sessions', 'fb_third_user'), makeEmailSess('fb_third_user', 'admin_1', 'third_person@gmail.com'))
    );
    await assertFails(
      setDoc(doc(dbAnon, 'store_sessions', 'fb_anon_user'), {
        uid: 'fb_anon_user',
        role: 'owner',
        accountKey: 'admin_1',
        deviceId: 'dev_anon',
        sessionProof: 'a'.repeat(64),
        revoked: false,
        issuedAt: serverTimestamp(),
        expiresAt: Timestamp.fromMillis(Date.now() + 86_400_000),
        updatedAt: serverTimestamp()
      })
    );
    await assertFails(
      setDoc(doc(dbViewer, 'store_sessions', 'ts_viewer_legacy'), makeEmailSess('ts_viewer_legacy', 'admin_1', 'm1193883q@gmail.com', 'viewer'))
    );
    await assertFails(
      setDoc(doc(dbThirdClaim, 'store_sessions', 'ts_admin_3_rogue'), makeEmailSess('ts_admin_3_rogue', 'admin_3', 'third_person@gmail.com'))
    );

    // 9b. Admin 1 standard Google/Email auth CANNOT impersonate admin_2 or omit/spoof accountEmail
    await assertFails(
      setDoc(doc(dbA1, 'store_sessions', 'fb_google_admin1'), makeEmailSess('fb_google_admin1', 'admin_2', 'm1193883q@gmail.com'))
    );
    await assertFails(
      setDoc(doc(dbA1, 'store_sessions', 'fb_google_admin1'), makeEmailSess('fb_google_admin1', 'admin_1', 'spoof@gmail.com'))
    );

    // 9c. Approved Admin 1 standard verified email SUCCEEDS creating session & writing store_state + audit log (NO custom claims!)
    await assertSucceeds(
      setDoc(doc(dbA1, 'store_sessions', 'fb_google_admin1'), makeEmailSess('fb_google_admin1', 'admin_1', 'm1193883q@gmail.com'))
    );
    await assertSucceeds(
      setDoc(doc(dbA2, 'store_sessions', 'ts_admin_2_u2'), {
        uid: 'ts_admin_2_u2',
        role: 'owner',
        accountKey: 'admin_2',
        accountName: 'Admin Two',
        deviceId: 'dev_admin_2',
        sessionProof: 'b'.repeat(64),
        revoked: false,
        issuedAt: serverTimestamp(),
        expiresAt: Timestamp.fromMillis(Date.now() + 86_400_000),
        updatedAt: serverTimestamp()
      })
    );

    // Cannot tamper accountKey/accountEmail or delete store_sessions
    await assertFails(
      updateDoc(doc(dbA1, 'store_sessions', 'fb_google_admin1'), {
        accountKey: 'admin_2',
        updatedAt: serverTimestamp()
      })
    );
    await assertFails(deleteDoc(doc(dbA1, 'store_sessions', 'fb_google_admin1')));

    // Admin 1 creates store_state/main_backup, Admin 2 reads & updates equally
    await assertSucceeds(
      setDoc(doc(dbA1, 'store_state', 'main_backup'), {
        id: 'main_backup',
        userId: 'fb_google_admin1',
        storageMode: 'chunked_v2',
        chunkCount: 1,
        totalChars: 100,
        revision: 1,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      })
    );
    const snapByA2 = await assertSucceeds(getDoc(doc(dbA2, 'store_state', 'main_backup')));
    assert.equal(snapByA2.exists(), true);
    await assertSucceeds(
      updateDoc(doc(dbA2, 'store_state', 'main_backup'), {
        userId: 'ts_admin_2_u2',
        revision: 2,
        updatedAt: serverTimestamp()
      })
    );

    // 3rd user & unverified email & viewer CANNOT read store_state
    await assertFails(getDoc(doc(dbThirdEmail, 'store_state', 'main_backup')));
    await assertFails(getDoc(doc(dbA1Unverified, 'store_state', 'main_backup')));
    await assertFails(getDoc(doc(dbAnon, 'store_state', 'main_backup')));
    await assertFails(getDoc(doc(dbViewer, 'store_state', 'main_backup')));

    // 9d. Immutable cloud_audit_logs attributed strictly to caller's accountKey
    await assertSucceeds(
      setDoc(doc(dbA1, 'cloud_audit_logs', 'log_a1_1'), {
        id: 'log_a1_1',
        userId: 'fb_google_admin1',
        accountKey: 'admin_1',
        actorName: 'Admin One',
        action: 'SYNC_PUSH',
        details: 'Admin 1 standard client auth sync test',
        createdAt: serverTimestamp()
      })
    );
    await assertFails(
      setDoc(doc(dbA1, 'cloud_audit_logs', 'log_a1_spoof'), {
        id: 'log_a1_spoof',
        userId: 'fb_google_admin1',
        accountKey: 'admin_2',
        actorName: 'Admin Two',
        action: 'SYNC_PUSH',
        details: 'Spoofed accountKey test',
        createdAt: serverTimestamp()
      })
    );
    await assertFails(updateDoc(doc(dbA1, 'cloud_audit_logs', 'log_a1_1'), { details: 'tampered' }));
    await assertFails(deleteDoc(doc(dbA1, 'cloud_audit_logs', 'log_a1_1')));

    console.log('[OK] [9/9] Firestore Emulator rules verified: Standard verified email auth works, 3rd/unverified/anon denied');
  } finally {
    await testEnv.cleanup();
  }
}

async function main() {
  backupEnv();
  try {
    await runHttpTests();
    await runEmulatorRulesTests();
    console.log('\nALL TWO-ADMIN DUAL-VERIFICATION CHECKS PASSED!');
  } finally {
    restoreEnv();
  }
}

main().catch((err) => {
  console.error('Two-admin verification failed:', err);
  process.exit(1);
});
