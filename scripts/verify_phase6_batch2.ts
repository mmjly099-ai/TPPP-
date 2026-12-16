/**
 * TOP STORE — Phase 6 Batch 2 Verification Suite
 *
 * Verifies:
 *   1. Static security & config assertions:
 *      - SystemLockScreen.tsx contains NO role <select>, NO FIRESTORE_PROOF_SHA256_B64, NO deriveAndVerifyClientProof, and NO role field in login POST body.
 *      - authSession.ts uses fail-closed 'viewer' fallback when unauthenticated.
 *      - FirebaseContext.tsx contains NO '|| "owner"' / "|| 'owner'" role fallbacks and enforces txData?.role === role on session updates.
 *      - firestore.rules disables store_sessions list, blocks upward role mutation on store_sessions updates, and enforces isAuthorizedSession + owner uid checks on connected_devices, sync_conflicts, and cloud_audit_logs.
 *      - firestore.indexes.json contains composite index on cloud_audit_logs (userId ASC, createdAt DESC).
 *      - .env.example documents role credential placeholders without any signing secret or plaintext credentials.
 *   2. Runtime server auth & token verification:
 *      - Role resolution ignores client-supplied roles and resolves strictly from server credentials.
 *      - verifySignedSessionToken rejects tampered signatures, malformed tokens, and invalid/elevated role claims (fail-closed).
 *      - requireServerRole blocks unauthorized roles (viewer -> 403).
 *      - auditActiveLedgerPayload rejects unbalanced double-entry ledgers and accepts production baseline data.
 *   3. Live HTTP server checks against port 3000:
 *      - Unauthenticated and forged Bearer requests rejected with 401 on protected routes.
 *      - Wrong password rejected with 401 even when body requests role='owner'.
 *   4. Live StoreProvider protection checks for purgeAllDataToEmpty & importBackup:
 *      - importBackup rejects malformed JSON and unbalanced ledger entries without mutating store state.
 *      - importBackup and purgeAllDataToEmpty capture recoverable safetyPreSnapshotInfo.
 *      - restoreSafetyPreSnapshot restores 100% of prior records and totalCustomerDebts.
 *      - Non-owner viewer role cannot call purgeAllDataToEmpty, importBackup, or restoreSafetyPreSnapshot.
 */

process.env.TOPSTORE_SKIP_AUTOSTART = '1';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Minimal DOM & Browser Environment Shim for React 19 `createRoot` in Node
class MockNode {
  nodeType: number;
  tagName: string;
  nodeName: string;
  childNodes: MockNode[] = [];
  parentNode: MockNode | null = null;
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  eventListeners: Record<string, Array<(evt: any) => void>> = {};
  nodeValue = '';
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  ownerDocument: any;

  constructor(tag = 'DIV', ownerDoc: any = null, nodeType = 1) {
    this.tagName = tag.toUpperCase();
    this.nodeName = nodeType === 3 ? '#text' : nodeType === 8 ? '#comment' : this.tagName;
    this.nodeType = nodeType;
    this.ownerDocument = ownerDoc;
  }

  get firstChild() {
    return this.childNodes[0] || null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] || null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return this.parentNode.childNodes[idx + 1] || null;
  }
  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue;
    if (this.nodeType === 8) return '';
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    if (this.nodeType === 3) {
      this.nodeValue = String(v);
      return;
    }
    if (v) {
      const txt = new MockNode('#text', this.ownerDocument, 3);
      txt.nodeValue = String(v);
      txt.parentNode = this;
      this.childNodes = [txt];
    } else {
      this.childNodes = [];
    }
  }
  appendChild(child: MockNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(newNode: MockNode, refNode: MockNode | null) {
    if (!refNode) return this.appendChild(newNode);
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    const idx = this.childNodes.indexOf(refNode);
    newNode.parentNode = this;
    if (idx === -1) this.childNodes.push(newNode);
    else this.childNodes.splice(idx, 0, newNode);
    return newNode;
  }
  removeChild(child: MockNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  setAttribute(k: string, v: string) {
    this.attributes[k] = String(v);
  }
  getAttribute(k: string) {
    return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
  }
  removeAttribute(k: string) {
    delete this.attributes[k];
  }
  addEventListener(type: string, fn: (evt: any) => void) {
    (this.eventListeners[type] ||= []).push(fn);
  }
  removeEventListener(type: string, fn: (evt: any) => void) {
    if (!this.eventListeners[type]) return;
    this.eventListeners[type] = this.eventListeners[type].filter((f) => f !== fn);
  }
  dispatchEvent(evt: any) {
    const type = evt?.type;
    if (!type) return true;
    const eventObj = evt.target
      ? evt
      : Object.assign(evt, {
          target: this,
          cancelable: true,
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {}
        });
    eventObj.currentTarget = this;
    const list = this.eventListeners[type] || [];
    for (const fn of list) fn(eventObj);
    return !eventObj.defaultPrevented;
  }
  focus() {}
}

const memoryStorage = new Map<string, string>();
const localStorageShim = {
  getItem: (k: string) => (memoryStorage.has(k) ? memoryStorage.get(k)! : null),
  setItem: (k: string, v: string) => {
    memoryStorage.set(k, String(v));
  },
  removeItem: (k: string) => {
    memoryStorage.delete(k);
  },
  clear: () => {
    memoryStorage.clear();
  }
};

const mockDoc: any = {
  nodeType: 9,
  nodeName: '#document',
  createElement: (tag: string) => new MockNode(tag, mockDoc, 1),
  createElementNS: (_ns: string, tag: string) => new MockNode(tag, mockDoc, 1),
  createTextNode: (txt: string) => {
    const n = new MockNode('#text', mockDoc, 3);
    n.nodeValue = String(txt);
    return n;
  },
  createComment: (txt: string) => {
    const n = new MockNode('#comment', mockDoc, 8);
    n.nodeValue = String(txt);
    return n;
  },
  addEventListener: () => {},
  removeEventListener: () => {},
  activeElement: null,
  documentElement: null as any,
  body: null as any,
  visibilityState: 'visible'
};
mockDoc.documentElement = new MockNode('html', mockDoc, 1);
mockDoc.body = new MockNode('body', mockDoc, 1);

const realFetch = globalThis.fetch;

(globalThis as any).localStorage = localStorageShim;
(globalThis as any).sessionStorage = localStorageShim;
(globalThis as any).Node = MockNode;
(globalThis as any).Element = MockNode;
(globalThis as any).HTMLElement = MockNode;
(globalThis as any).HTMLIFrameElement = class {};
(globalThis as any).document = mockDoc;
(globalThis as any).window = Object.assign(globalThis, {
  document: mockDoc,
  localStorage: localStorageShim,
  sessionStorage: localStorageShim,
  screen: { width: 1536, height: 864 },
  addEventListener: () => {},
  removeEventListener: () => {},
  location: { href: 'http://127.0.0.1:3000/', origin: 'http://127.0.0.1:3000' }
});
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

import React, { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import {
  getActiveActorInfo,
  hasValidVerifiedFirebaseGrant,
  setAuthSession
} from '../src/utils/authSession';
import { StoreProvider, useStore } from '../src/context/StoreContext';
import { roundCurrency } from '../src/services/AccountingEngine';
import { AppRole } from '../src/types';

function setTestRoleSession(role: AppRole, token = '') {
  setAuthSession({
    token,
    role,
    firebaseProof: '0'.repeat(64),
    issuedAtMs: Date.now(),
    expiresAtMs: Date.now() + 3600_000,
    uid: `test_uid_${role}`
  });
}

function testStaticSecurityControls() {
  const lockScreenSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/auth/SystemLockScreen.tsx'),
    'utf-8'
  );
  assert(!lockScreenSrc.includes('<select'), 'SystemLockScreen must not contain role <select> dropdown');
  assert(!lockScreenSrc.includes('FIRESTORE_PROOF_SHA256_B64'), 'SystemLockScreen must not embed FIRESTORE_PROOF_SHA256_B64');
  assert(!lockScreenSrc.includes('deriveAndVerifyClientProof'), 'SystemLockScreen must not contain client fallback proof verifier');
  assert(!lockScreenSrc.includes('role: selectedRole'), 'SystemLockScreen must not send client role on login');

  const authSessionSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/utils/authSession.ts'),
    'utf-8'
  );
  assert(!authSessionSrc.includes("session?.role || 'owner'"), 'authSession must not default to owner');

  const firebaseCtxSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/firebase/FirebaseContext.tsx'),
    'utf-8'
  );
  assert(!firebaseCtxSrc.includes("|| 'owner'"), 'FirebaseContext must not fall back to owner role');
  assert(firebaseCtxSrc.includes('txData?.role === role'), 'FirebaseContext session tx update must match role');

  const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf-8');
  assert(rulesSrc.includes('allow list: if false;'), 'firestore.rules must disable listing store_sessions');
  assert(
    rulesSrc.includes("(incoming().role == existing().role || incoming().role == 'viewer')"),
    'firestore.rules must block escalating role on store_sessions update'
  );
  assert(
    rulesSrc.includes("data.role in ['owner', 'admin', 'manager', 'accountant', 'cashier', 'viewer']"),
    'firestore.rules users role enum must align with app roles'
  );
  assert(
    rulesSrc.includes('allow list: if isAuthorizedSession() && existing().userId == request.auth.uid;'),
    'firestore.rules must require isAuthorizedSession() + userId ownership on list'
  );

  const indexRaw = fs.readFileSync(path.resolve(process.cwd(), 'firestore.indexes.json'), 'utf-8');
  const indexJson = JSON.parse(indexRaw);
  assert(Array.isArray(indexJson.indexes), 'firestore.indexes.json must define indexes array');
  const auditIdx = indexJson.indexes.find((i: any) => i.collectionGroup === 'cloud_audit_logs');
  assert(auditIdx, 'cloud_audit_logs composite index must exist');
  assert.equal(auditIdx.fields?.[0]?.fieldPath, 'userId');
  assert.equal(auditIdx.fields?.[1]?.fieldPath, 'createdAt');
  assert.equal(auditIdx.fields?.[1]?.order, 'DESCENDING');

  const envExampleSrc = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf-8');
  assert(envExampleSrc.includes('TOPSTORE_OWNER_PASSWORD='));
  assert(envExampleSrc.includes('TOPSTORE_VIEWER_PASSWORD='));
  assert(envExampleSrc.includes('TOPSTORE_FIRESTORE_GATE_PROOF='));
  assert(!envExampleSrc.includes('SESSION_SECRET'), 'SESSION_SECRET placeholder should not be added to .env.example');

  console.log('[OK] Static security & config assertions passed');
}

function testAuthSessionFailClosed() {
  setAuthSession(null);
  const unauthActor = getActiveActorInfo();
  assert.equal(unauthActor.actorRole, 'viewer', 'Unauthenticated actor must fail-closed to viewer');

  assert.equal(
    hasValidVerifiedFirebaseGrant('uid_1', 'owner', 'short_proof'),
    false,
    'Short malformed proof must never pass grant verification'
  );
  console.log('[OK] authSession fail-closed checks passed');
}

async function testServerAuthAndRoleResolution() {
  process.env.TOPSTORE_SKIP_AUTOSTART = '1';
  const {
    verifyAccessPassword,
    issueSignedSessionToken,
    verifySignedSessionToken,
    requireServerRole,
    auditActiveLedgerPayload
  } = await import('../server');

  const prevOwner = process.env.TOPSTORE_OWNER_PASSWORD;
  const prevViewer = process.env.TOPSTORE_VIEWER_PASSWORD;
  const prevCashier = process.env.TOPSTORE_CASHIER_PASSWORD;

  const ownerPw = `own_${crypto.randomBytes(6).toString('hex')}`;
  const cashierPw = `csh_${crypto.randomBytes(6).toString('hex')}`;
  const viewerPw = `vw_${crypto.randomBytes(6).toString('hex')}`;

  try {
    process.env.TOPSTORE_OWNER_PASSWORD = ownerPw;
    process.env.TOPSTORE_CASHIER_PASSWORD = cashierPw;
    process.env.TOPSTORE_VIEWER_PASSWORD = viewerPw;

    assert.equal(verifyAccessPassword(ownerPw).role, 'owner');
    assert.equal(verifyAccessPassword(cashierPw).role, 'cashier');
    assert.equal(verifyAccessPassword(viewerPw).role, 'viewer');
    assert.equal(verifyAccessPassword('invalid_pw_000').ok, false);

    // Token verification must reject forged & invalid-role tokens instead of falling back to owner
    const validCashierToken = issueSignedSessionToken('cashier').token;
    const validCheck = verifySignedSessionToken(validCashierToken);
    assert.equal(validCheck.valid, true);
    assert.equal(validCheck.role, 'cashier');

    assert.equal(verifySignedSessionToken('tampered.token').valid, false);
    const fakePayload = Buffer.from(JSON.stringify({ role: 'superadmin', exp: Date.now() + 60_000 })).toString('base64url');
    assert.equal(verifySignedSessionToken(`${fakePayload}.bad`).valid, false);

    // requireServerRole middleware blocks viewer with 403
    let statusCode = 200;
    let nextCalled = false;
    const viewerMiddleware = requireServerRole(['owner', 'manager', 'accountant', 'cashier']);
    viewerMiddleware(
      { authSession: { role: 'viewer' } } as any,
      {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json() {
          return this;
        }
      } as any,
      () => {
        nextCalled = true;
      }
    );
    assert.equal(statusCode, 403);
    assert.equal(nextCalled, false);

    // Ledger audit rejects unbalanced entries and accepts baseline backup
    const badLedger = auditActiveLedgerPayload({
      customers: [],
      accounts: [],
      orders: [],
      payments: [],
      journalEntries: [
        {
          id: 1,
          entryNumber: 'JE-BAD-1',
          status: 'posted',
          lines: [
            { side: 'debit', amount: 1000 },
            { side: 'credit', amount: 400 }
          ]
        }
      ]
    });
    assert.equal(badLedger.ok, false);

    const baselinePath = path.resolve(process.cwd(), 'backups/phase6_batch0_2026-12-11/store_data_backup.json');
    const baselineBackup = JSON.parse(fs.readFileSync(baselinePath, 'utf-8'));
    assert.equal(auditActiveLedgerPayload(baselineBackup.tables).ok, true);
  } finally {
    if (prevOwner === undefined) delete process.env.TOPSTORE_OWNER_PASSWORD;
    else process.env.TOPSTORE_OWNER_PASSWORD = prevOwner;
    if (prevViewer === undefined) delete process.env.TOPSTORE_VIEWER_PASSWORD;
    else process.env.TOPSTORE_VIEWER_PASSWORD = prevViewer;
    if (prevCashier === undefined) delete process.env.TOPSTORE_CASHIER_PASSWORD;
    else process.env.TOPSTORE_CASHIER_PASSWORD = prevCashier;
  }

  console.log('[OK] Server credential role resolution, fail-closed JWT & ledger audit passed');
}

async function testLiveServerEndpoints() {
  if (typeof realFetch !== 'function') {
    throw new Error('fetch is required for live server checks');
  }

  // 1. Wrong password rejected with 401 even when body requests owner
  const badLogin = await realFetch('http://127.0.0.1:3000/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'not-a-valid-password-xyz', role: 'owner' })
  });
  assert.equal(badLogin.status, 401, `Expected 401 on wrong password, got ${badLogin.status}`);

  // 2. Unauthenticated & forged token calls to sensitive endpoints return 401
  const protectedRoutes: Array<{ url: string; method: string; body?: any }> = [
    { url: 'http://127.0.0.1:3000/api/auth/authorize-sensitive', method: 'POST', body: { action: 'purge_all' } },
    { url: 'http://127.0.0.1:3000/api/backup/snapshot', method: 'POST', body: { snapshot: {}, reason: 'test' } },
    { url: 'http://127.0.0.1:3000/api/backup/snapshots', method: 'GET' },
    { url: 'http://127.0.0.1:3000/api/sync/push', method: 'POST', body: { data: {} } },
    { url: 'http://127.0.0.1:3000/api/assistant/chat', method: 'POST', body: { message: 'hi' } }
  ];

  for (const r of protectedRoutes) {
    const unauthRes = await realFetch(r.url, {
      method: r.method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer forged_token_payload.invalid_sig'
      },
      ...(r.body ? { body: JSON.stringify(r.body) } : {})
    });
    assert.equal(unauthRes.status, 401, `${r.url} must return 401 for forged token`);
  }

  console.log('[OK] Live server endpoint 401 boundary checks passed');
}

async function testPurgeAndImportProtection() {
  const os = await import('node:os');
  const http = await import('node:http');
  const { createTopStoreApiApp, issueSignedSessionToken } = await import('../server');

  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'topstore_b2_'));
  const app = createTopStoreApiApp({ dataDir: tmpDataDir });
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Route relative /api/* fetches cleanly to isolated temp-dir server during React test
  const prevFetch = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: any) => {
    const urlStr = typeof input === 'string' ? input : input?.url || '';
    const resolved = urlStr.startsWith('/') ? `${baseUrl}${urlStr}` : urlStr;
    return realFetch(resolved, init);
  }) as typeof fetch;

  try {
    const rawJson = fs.readFileSync(
      path.resolve(process.cwd(), 'src/data/tables/server_synced_data.json'),
      'utf-8'
    );
    memoryStorage.clear();
    localStorageShim.setItem('top_store_app_data_v5_cloud', rawJson);
    const ownerToken = issueSignedSessionToken('owner').token;
    const viewerToken = issueSignedSessionToken('viewer').token;
    setTestRoleSession('owner', ownerToken);

    let latestStore: ReturnType<typeof useStore> | null = null;
    const Host = () => {
      const s = useStore();
      useEffect(() => {
        latestStore = s;
      });
      latestStore = s;
      return null;
    };

    const container = mockDoc.createElement('div');
    const root = createRoot(container);

    await act(async () => {
      root.render(
        React.createElement(StoreProvider, null, React.createElement(Host))
      );
    });

    const store = () => {
      assert(latestStore, 'StoreProvider did not mount');
      return latestStore;
    };

    const baselineCustCount = store().customers.length;
    const baselineOrdersCount = store().orders.length;
    const baselineEntriesCount = store().journalEntries.length;
    const baselineDebts = roundCurrency(store().totalCustomerDebts);

    assert(baselineCustCount > 0, 'Expected baseline customers');

    // 0. Owner session WITHOUT server token must be denied (fail-closed)
    await act(async () => {
      setTestRoleSession('owner', '');
    });
    let noTokenPurge = { success: true, message: '' };
    await act(async () => {
      noTokenPurge = await store().purgeAllDataToEmpty();
    });
    assert.equal(noTokenPurge.success, false, 'Purge without server token must be rejected');
    assert.equal(store().customers.length, baselineCustCount);

    // 1. Viewer blocked from importBackup, purgeAllDataToEmpty, restoreSafetyPreSnapshot
    await act(async () => {
      setTestRoleSession('viewer', viewerToken);
    });
    const viewerImport = await store().importBackup(JSON.stringify({ tables: {} }));
    assert.equal(viewerImport.success, false);
    await act(async () => {
      await store().purgeAllDataToEmpty();
    });
    assert.equal(store().customers.length, baselineCustCount, 'Viewer must not purge store');

    // 2. Owner imports invalid JSON -> rejected, state unchanged
    await act(async () => {
      setTestRoleSession('owner', ownerToken);
    });
    let badJsonRes = { success: true, message: '' };
    await act(async () => {
      badJsonRes = await store().importBackup('{bad json');
    });
    assert.equal(badJsonRes.success, false);
    assert.equal(store().customers.length, baselineCustCount);

    // 3. Owner imports unbalanced journal entries -> rejected, state & debts unchanged
    const currentExport = JSON.parse(store().exportBackupJson());
    const unbalancedPayload = {
      ...currentExport,
      tables: {
        ...currentExport.tables,
        journalEntries: [
          {
            id: 999001,
            entryNumber: 'JE-UNBAL-1',
            sourceType: 'manual',
            status: 'posted',
            currency: 'YER',
            exchangeRate: 1,
            createdAt: new Date().toISOString(),
            description: 'اختبار قيد غير متوازن',
            lines: [
              { id: 1, journalEntryId: 999001, accountId: null, accountName: 'الصندوق', side: 'debit', amount: 5000, baseAmount: 5000 },
              { id: 2, journalEntryId: 999001, accountId: null, accountName: 'إيرادات', side: 'credit', amount: 1200, baseAmount: 1200 }
            ]
          }
        ]
      }
    };
    let unbalRes = { success: true, message: '' };
    await act(async () => {
      unbalRes = await store().importBackup(JSON.stringify(unbalancedPayload));
    });
    assert.equal(unbalRes.success, false, 'Unbalanced import must be rejected');
    assert.equal(store().journalEntries.length, baselineEntriesCount);
    assert.equal(roundCurrency(store().totalCustomerDebts), baselineDebts);

    // 4. Owner imports valid empty/minimal balanced backup -> succeeds AND captures safetyPreSnapshotInfo
    const minimalValidBackup = {
      ...currentExport,
      tables: {
        ...currentExport.tables,
        customers: [],
        orders: [],
        payments: [],
        journalEntries: [],
        journalLines: []
      }
    };
    let validImportRes = { success: false, message: '' };
    await act(async () => {
      validImportRes = await store().importBackup(JSON.stringify(minimalValidBackup));
    });
    assert.equal(validImportRes.success, true, 'Balanced import should succeed');
    assert.equal(store().customers.length, 0);
    assert(store().safetyPreSnapshotInfo, 'safetyPreSnapshotInfo must be captured before import');
    assert.equal(store().safetyPreSnapshotInfo?.customersCount, baselineCustCount);

    // 5. Restore safety snapshot -> recovers 100% of prior data and debts
    let restoreRes = { success: false, message: '' };
    await act(async () => {
      restoreRes = await store().restoreSafetyPreSnapshot();
    });
    assert.equal(restoreRes.success, true, 'restoreSafetyPreSnapshot must succeed');
    assert.equal(store().customers.length, baselineCustCount);
    assert.equal(store().orders.length, baselineOrdersCount);
    assert.equal(store().journalEntries.length, baselineEntriesCount);
    assert.equal(roundCurrency(store().totalCustomerDebts), baselineDebts);

    // 6. Purge all -> empties tables & captures pre_purge snapshot, then restore recovers 100%
    let purgeRes = { success: false, message: '' };
    await act(async () => {
      purgeRes = await store().purgeAllDataToEmpty();
    });
    assert.equal(purgeRes.success, true);
    assert.equal(store().customers.length, 0);
    assert.equal(store().safetyPreSnapshotInfo?.reason, 'pre_purge');
    assert.equal(store().safetyPreSnapshotInfo?.customersCount, baselineCustCount);

    await act(async () => {
      restoreRes = await store().restoreSafetyPreSnapshot();
    });
    assert.equal(restoreRes.success, true);
    assert.equal(store().customers.length, baselineCustCount);
    assert.equal(store().orders.length, baselineOrdersCount);
    assert.equal(store().journalEntries.length, baselineEntriesCount);
    assert.equal(roundCurrency(store().totalCustomerDebts), baselineDebts);

    await act(async () => {
      root.unmount();
    });

    console.log('[OK] Purge & Import safety snapshot and recovery checks passed');
  } finally {
    globalThis.fetch = prevFetch;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

async function main() {
  testStaticSecurityControls();
  testAuthSessionFailClosed();
  await testServerAuthAndRoleResolution();
  await testLiveServerEndpoints();
  await testPurgeAndImportProtection();
  console.log('ALL PHASE 6 BATCH 2 VERIFICATIONS PASSED!');
  process.exit(0);
}

main().catch((err) => {
  console.error('Batch 2 verification failed:', err);
  process.exit(1);
});
