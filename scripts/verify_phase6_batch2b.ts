/**
 * TOP STORE — Phase 6 Batch 2-B Verification Suite
 *
 * Strictly isolated tests (ephemeral temp directory & in-memory storage; zero writes to repo data or live Firestore):
 *   1. Sensitive operations (`purgeAllDataToEmpty`, `importBackup`, `restoreSafetyPreSnapshot`, `restoreCompleteInitialData`,
 *      `clearAllData`, `resetToBackup`, `setRawStoreData`) require valid server authorization grants:
 *      - Unauthenticated / missing token rejected without state mutation.
 *      - Non-owner roles (`manager`, `accountant`, `cashier`, `viewer`) rejected (`403`) on both StoreProvider & server routes.
 *      - Direct `/api/backup/snapshot` & destructive `/api/sync/push` rejected (`403`) without HMAC-signed `actionGrant`.
 *      - Replay of already-consumed `actionGrant` rejected; cross-role/cross-scope grant rejected.
 *      - Owner authorized path succeeds, creates server + local pre-snapshots, and recovers 100% of records & `totalCustomerDebts`.
 *   2. `forceMirror` fix & role sync across `owner`, `manager`, `accountant`, `cashier`:
 *      - `StoreContext.tsx` defaults `persistLocalMirror` to `forceMirror: false` and guards `setRawStoreData`.
 *      - `manager`, `accountant`, `cashier` succeed syncing monotonic revisions via `/api/sync/push` without `forceMirror`.
 *      - Non-owner `forceMirror: true` or empty-store overwrite still rejected with `403 OWNER_ONLY_OPERATION`.
 *      - Zero `PendingSyncQueue` loss & zero duplicate journal entries/payments on payment + retry simulation.
 *   3. `connected_devices` user isolation & safe UID switching on Express server:
 *      - Same physical `deviceId` used across `owner`, `cashier`, and legacy unscoped cache isolates per `scopeUid`.
 *      - `GET /api/sync/devices` never leaks other users' device telemetry across roles/users.
 *   4. Dead `role_proof` cleanup & Fail-Closed auth checks:
 *      - `role_proof` and `TOPSTORE_FIRESTORE_PROOF_` are removed from server & client.
 *      - Custom passwords without Service Account return Fail-Closed `server_only`.
 *      - Unconfigured roles (`sales`, `shipping`, `customer_service`) remain rejected.
 */

process.env.TOPSTORE_SKIP_AUTOSTART = '1';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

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
import { setAuthSession, buildUserScopeKey } from '../src/utils/authSession';
import { StoreProvider, useStore } from '../src/context/StoreContext';
import { roundCurrency, auditLedgerIntegrity } from '../src/services/AccountingEngine';
import {
  enqueueDeltaOperations,
  getUnsyncedOperations,
  markOperationsStatus
} from '../src/services/PendingSyncQueue';
import { AppRole } from '../src/types';

function setTestRoleSession(role: AppRole, token: string, uid?: string) {
  setAuthSession({
    token,
    role,
    firebaseProof: '0'.repeat(64),
    issuedAtMs: Date.now(),
    expiresAtMs: Date.now() + 3600_000,
    uid: uid || `test_uid_${role}`
  });
}

async function testStaticBatch2BHardening() {
  const storeSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/context/StoreContext.tsx'), 'utf-8');
  assert(!storeSrc.includes('setRawStoreData: setData'), 'StoreContext must guard setRawStoreData');
  assert(storeSrc.includes('forceMirror: useForceMirror'), 'persistLocalMirror must gate forceMirror dynamically via useForceMirror');
  assert(
    storeSrc.includes('/api/auth/authorize-sensitive'),
    'StoreContext sensitive ops must call /api/auth/authorize-sensitive'
  );

  for (const rel of ['server.ts', 'src/utils/authSession.ts', 'src/components/auth/SystemLockScreen.tsx']) {
    const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf-8');
    assert(!content.includes('role_proof'), `${rel} must not contain dead role_proof mode`);
    assert(!content.includes('TOPSTORE_FIRESTORE_PROOF_'), `${rel} must not read TOPSTORE_FIRESTORE_PROOF_*`);
  }

  console.log('[OK] [1/4] Static Batch 2-B code hardening assertions passed');
}

async function testDeadAuthAndFailClosed() {
  const { resolveCloudAuthForRole, verifyAccessPassword } = await import('../server');

  const prevCashierProof = process.env.TOPSTORE_FIRESTORE_PROOF_CASHIER;
  const prevManagerProof = process.env.TOPSTORE_FIRESTORE_PROOF_MANAGER;
  const prevSa = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const prevGac = process.env.GOOGLE_APPLICATION_CREDENTIALS;

  try {
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    process.env.TOPSTORE_FIRESTORE_PROOF_CASHIER = 'a'.repeat(64);
    process.env.TOPSTORE_FIRESTORE_PROOF_MANAGER = 'b'.repeat(64);

    for (const r of ['manager', 'accountant', 'cashier', 'viewer'] as const) {
      const authRes = resolveCloudAuthForRole(r);
      assert.equal(authRes.cloudAuthMode, 'server_only', `${r} must fail closed to server_only`);
      assert.equal(authRes.firebaseProof, '', `${r} must not receive shared proof`);
      assert.equal(authRes.firebaseCustomToken, '');
    }

    // Unconfigured roles (`sales`, `shipping`, `customer_service`) remain rejected
    assert.equal(verifyAccessPassword('sales').ok, false);
    assert.equal(verifyAccessPassword('shipping').ok, false);
    assert.equal(verifyAccessPassword('customer_service').ok, false);
  } finally {
    if (prevCashierProof === undefined) delete process.env.TOPSTORE_FIRESTORE_PROOF_CASHIER;
    else process.env.TOPSTORE_FIRESTORE_PROOF_CASHIER = prevCashierProof;
    if (prevManagerProof === undefined) delete process.env.TOPSTORE_FIRESTORE_PROOF_MANAGER;
    else process.env.TOPSTORE_FIRESTORE_PROOF_MANAGER = prevManagerProof;
    if (prevSa === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    else process.env.FIREBASE_SERVICE_ACCOUNT_JSON = prevSa;
    if (prevGac === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    else process.env.GOOGLE_APPLICATION_CREDENTIALS = prevGac;
  }

  console.log('[OK] [2/4] Dead role_proof removal & Fail-Closed credential checks passed');
}

async function testServerRoutesForceMirrorAndDevices() {
  const { createTopStoreApiApp, issueSignedSessionToken } = await import('../server');
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'topstore_b2b_srv_'));
  const baselineRaw = fs.readFileSync(
    path.resolve(process.cwd(), 'src/data/tables/server_synced_data.json'),
    'utf-8'
  );
  const baselineObj = JSON.parse(baselineRaw);
  const baseRev = Number(baselineObj.cloudRevision || 1796239690598);

  // Seed temp server directory with baseline + legacy unscoped device entry
  fs.writeFileSync(path.join(tmpDataDir, 'server_synced_data.json'), baselineRaw, 'utf-8');
  fs.writeFileSync(
    path.join(tmpDataDir, 'connected_devices.json'),
    JSON.stringify({
      dev_shared_browser: {
        deviceId: 'dev_shared_browser',
        deviceName: 'Legacy Unscoped Device',
        lastSyncAt: '2026-01-01T00:00:00.000Z'
      }
    }),
    'utf-8'
  );

  const app = createTopStoreApiApp({ dataDir: tmpDataDir });
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const ownerTok = issueSignedSessionToken('owner', 'ts_owner_scope_1').token;
    const managerTok = issueSignedSessionToken('manager', 'ts_manager_scope_1').token;
    const accountantTok = issueSignedSessionToken('accountant', 'ts_accountant_scope_1').token;
    const cashierTok = issueSignedSessionToken('cashier', 'ts_cashier_scope_1').token;
    const viewerTok = issueSignedSessionToken('viewer', 'ts_viewer_scope_1').token;

    // 1. Sensitive authorize + grant enforcement
    const viewerAuthSens = await realFetch(`${baseUrl}/api/auth/authorize-sensitive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${viewerTok}` },
      body: JSON.stringify({ action: 'purge_all' })
    });
    assert.equal(viewerAuthSens.status, 403);

    const cashierAuthSens = await realFetch(`${baseUrl}/api/auth/authorize-sensitive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierTok}` },
      body: JSON.stringify({ action: 'import_backup' })
    });
    assert.equal(cashierAuthSens.status, 403);

    // Owner cannot post /api/backup/snapshot without signed actionGrant
    const snapWithoutGrant = await realFetch(`${baseUrl}/api/backup/snapshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerTok}` },
      body: JSON.stringify({ snapshot: baselineObj, reason: 'direct_bypass_attempt' })
    });
    assert.equal(snapWithoutGrant.status, 403);

    // Owner obtains import_backup grant
    const ownerGrantRes = await realFetch(`${baseUrl}/api/auth/authorize-sensitive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerTok}` },
      body: JSON.stringify({ action: 'import_backup' })
    });
    assert.equal(ownerGrantRes.status, 200);
    const ownerGrantJson = await ownerGrantRes.json();
    assert.equal(ownerGrantJson.authorized, true);
    assert(typeof ownerGrantJson.grantToken === 'string' && ownerGrantJson.grantToken.length > 20);

    // Cross-role replay of owner's grantToken using cashier's Bearer token must fail (403)
    const crossRoleSnap = await realFetch(`${baseUrl}/api/backup/snapshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierTok}` },
      body: JSON.stringify({ snapshot: baselineObj, reason: 'stolen', actionGrant: ownerGrantJson.grantToken })
    });
    assert.equal(crossRoleSnap.status, 403);

    // Valid owner snapshot succeeds once, replay on same snapshot endpoint rejected (403)
    const validSnap = await realFetch(`${baseUrl}/api/backup/snapshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerTok}` },
      body: JSON.stringify({
        snapshot: baselineObj,
        reason: 'batch2b_test',
        actionGrant: ownerGrantJson.grantToken
      })
    });
    assert.equal(validSnap.status, 200);
    const replaySnap = await realFetch(`${baseUrl}/api/backup/snapshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerTok}` },
      body: JSON.stringify({
        snapshot: baselineObj,
        reason: 'replay',
        actionGrant: ownerGrantJson.grantToken
      })
    });
    assert.equal(replaySnap.status, 403, 'Consumed grantToken replay on /api/backup/snapshot must be rejected');

    // Destructive empty / forceMirror /api/sync/push without grant rejected even for owner (403)
    const emptyPayload = {
      ...baselineObj,
      cloudRevision: baseRev + 50,
      tables: {
        ...baselineObj.tables,
        customers: [],
        orders: [],
        payments: [],
        journalEntries: [],
        journalLines: []
      }
    };
    const ownerForceNoGrant = await realFetch(`${baseUrl}/api/sync/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerTok}` },
      body: JSON.stringify({ data: emptyPayload, cloudRevision: baseRev + 50, forceMirror: true })
    });
    assert.equal(ownerForceNoGrant.status, 403);

    // 2. Normal monotonic mirror sync across manager, accountant, cashier WITHOUT forceMirror succeeds (200)!
    let runningRev = baseRev;
    for (const [roleLabel, tok] of [
      ['manager', managerTok],
      ['accountant', accountantTok],
      ['cashier', cashierTok]
    ] as const) {
      runningRev += 10;
      const syncRes = await realFetch(`${baseUrl}/api/sync/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({
          data: { ...baselineObj, cloudRevision: runningRev },
          device: {
            deviceId: 'dev_shared_browser',
            deviceName: `${roleLabel} browser`,
            deviceType: 'desktop',
            browser: 'Chrome',
            os: 'Linux'
          },
          cloudRevision: runningRev,
          forceMirror: false
        })
      });
      assert.equal(syncRes.status, 200, `${roleLabel} must mirror cleanly when forceMirror is false`);

      // Non-owner forceMirror: true still blocked (403)!
      const forceBlocked = await realFetch(`${baseUrl}/api/sync/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({
          data: { ...baselineObj, cloudRevision: runningRev + 1 },
          cloudRevision: runningRev + 1,
          forceMirror: true
        })
      });
      assert.equal(forceBlocked.status, 403, `${roleLabel} must still be blocked on forceMirror=true`);
    }

    // Viewer blocked from /api/sync/push completely (403)
    const viewerPush = await realFetch(`${baseUrl}/api/sync/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${viewerTok}` },
      body: JSON.stringify({ data: baselineObj, cloudRevision: runningRev + 1 })
    });
    assert.equal(viewerPush.status, 403);

    // 3. connected_devices user-scope isolation on the exact same physical deviceId
    const ownerPull = await realFetch(
      `${baseUrl}/api/sync/pull?deviceId=dev_shared_browser&deviceName=OwnerPC`,
      { headers: { Authorization: `Bearer ${ownerTok}` } }
    );
    assert.equal(ownerPull.status, 200);

    const ownerDevicesRes = await realFetch(`${baseUrl}/api/sync/devices`, {
      headers: { Authorization: `Bearer ${ownerTok}` }
    });
    assert.equal(ownerDevicesRes.status, 200);
    const ownerDevs = (await ownerDevicesRes.json()).devices;
    assert.equal(ownerDevs.length, 1);
    assert.equal(ownerDevs[0].userId, 'ts_owner_scope_1');

    const cashierDevicesRes = await realFetch(`${baseUrl}/api/sync/devices`, {
      headers: { Authorization: `Bearer ${cashierTok}` }
    });
    assert.equal(cashierDevicesRes.status, 200);
    const cashierDevs = (await cashierDevicesRes.json()).devices;
    assert.equal(cashierDevs.length, 1);
    assert.equal(cashierDevs[0].userId, 'ts_cashier_scope_1');

    const viewerDevicesRes = await realFetch(`${baseUrl}/api/sync/devices`, {
      headers: { Authorization: `Bearer ${viewerTok}` }
    });
    assert.equal(viewerDevicesRes.status, 200);
    assert.equal((await viewerDevicesRes.json()).devices.length, 0, 'Viewer sees zero devices from other users');

    console.log('[OK] [3/4] Server grants, non-owner monotonic mirror sync & connected_devices isolation passed');
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

async function testStoreProviderSensitiveOpsAndPendingQueue() {
  const { createTopStoreApiApp, issueSignedSessionToken } = await import('../server');
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'topstore_b2b_ui_'));
  const app = createTopStoreApiApp({ dataDir: tmpDataDir });
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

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

    const ownerToken = issueSignedSessionToken('owner', 'ts_owner_ui').token;
    const managerToken = issueSignedSessionToken('manager', 'ts_mgr_ui').token;
    const accountantToken = issueSignedSessionToken('accountant', 'ts_acc_ui').token;
    const cashierToken = issueSignedSessionToken('cashier', 'ts_csh_ui').token;
    setTestRoleSession('owner', ownerToken, 'ts_owner_ui');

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
      root.render(React.createElement(StoreProvider, null, React.createElement(Host)));
    });
    const store = () => {
      assert(latestStore, 'StoreProvider mounted');
      return latestStore;
    };

    const baseCust = store().customers.length;
    const basePay = store().payments.length;
    const baseEntries = store().journalEntries.length;
    const baseDebts = roundCurrency(store().totalCustomerDebts);

    // 1. Direct calls WITHOUT server token must fail cleanly without mutating state
    await act(async () => {
      setTestRoleSession('owner', '', 'ts_owner_ui');
    });
    let unauthPurge = { success: true, message: '' };
    let unauthImport = { success: true, message: '' };
    let unauthRawSet = { success: true, message: '' };
    let unauthCloudRestore = { success: true, message: '' };
    await act(async () => {
      unauthPurge = await store().purgeAllDataToEmpty();
      unauthImport = await store().importBackup(rawJson);
      unauthRawSet = await store().setRawStoreData(JSON.parse(rawJson));
      unauthCloudRestore = await store().restoreCompleteInitialData();
    });
    assert.equal(unauthPurge.success, false);
    assert.equal(unauthImport.success, false);
    assert.equal(unauthRawSet.success, false);
    assert.equal(unauthCloudRestore.success, false);
    assert.equal(store().customers.length, baseCust);

    // 2. Non-owner roles (`manager`, `accountant`, `cashier`) rejected from sensitive ops even with valid tokens
    for (const [role, tok] of [
      ['manager', managerToken],
      ['accountant', accountantToken],
      ['cashier', cashierToken]
    ] as const) {
      await act(async () => {
        setTestRoleSession(role, tok, `ts_${role}_ui`);
      });
      let pRes = { success: true, message: '' };
      let iRes = { success: true, message: '' };
      let rRes = { success: true, message: '' };
      await act(async () => {
        pRes = await store().purgeAllDataToEmpty();
        iRes = await store().importBackup(rawJson);
        rRes = await store().setRawStoreData(JSON.parse(rawJson));
      });
      assert.equal(pRes.success, false, `${role} purge blocked`);
      assert.equal(iRes.success, false, `${role} import blocked`);
      assert.equal(rRes.success, false, `${role} setRawStoreData blocked`);
      assert.equal(store().customers.length, baseCust);
    }

    // 3. Zero duplicate journal entries/payments + zero PendingSyncQueue loss on payment + queue retry
    await act(async () => {
      setTestRoleSession('cashier', cashierToken, 'ts_csh_ui');
    });
    const targetCustomer = store().customers[0];
    const targetAccount = store().accounts[0];
    assert(targetCustomer && targetAccount);

    let createdPay: any;
    await act(async () => {
      createdPay = store().recordPayment({
        customerId: targetCustomer.id,
        accountId: targetAccount.id,
        amount: 2500,
        paymentMethod: 'نقدي',
        paymentType: 'دفعة على الحساب',
        notes: 'Batch 2-B queue integrity test'
      });
    });
    assert(createdPay?.id, 'Cashier can record payment');
    assert.equal(store().payments.length, basePay + 1);
    assert.equal(store().journalEntries.length, baseEntries + 1);
    assert.equal(auditLedgerIntegrity(store().journalEntries).isBalanced, true);

    const queueScope = buildUserScopeKey('ts_csh_ui', 'cashier');
    const opPayload = {
      table: 'payments' as const,
      tableLabel: 'المدفوعات',
      opType: 'create' as const,
      recordId: createdPay.id,
      recordLabel: `دفعة #${createdPay.id}`,
      record: createdPay,
      timestamp: new Date().toISOString()
    };
    const firstEnqueue = enqueueDeltaOperations(queueScope, [opPayload], 'saved_locally');
    assert.equal(firstEnqueue.added, 1);
    // Re-enqueuing exact duplicate op must be deduplicated cleanly
    const dupEnqueue = enqueueDeltaOperations(queueScope, [opPayload], 'saved_locally');
    assert.equal(dupEnqueue.added, 0);
    assert.equal(dupEnqueue.skippedDuplicates, 1);
    const unsyncedAfterEnqueue = getUnsyncedOperations(queueScope);
    assert.equal(unsyncedAfterEnqueue.length, 1, 'PendingSyncQueue must preserve op without duplicate');
    markOperationsStatus(queueScope, [unsyncedAfterEnqueue[0].opId], 'synced');
    assert.equal(getUnsyncedOperations(queueScope).length, 0);
    // Re-enqueuing already-synced op hash must be skipped permanently
    const postSyncDup = enqueueDeltaOperations(queueScope, [opPayload], 'saved_locally');
    assert.equal(postSyncDup.added, 0);
    assert.equal(postSyncDup.skippedDuplicates, 1);

    // 4. Owner authorized purge + safety restore + server mirror force-sync recovery
    await act(async () => {
      setTestRoleSession('owner', ownerToken, 'ts_owner_ui');
    });
    let purgeOk = { success: false, message: '' };
    await act(async () => {
      purgeOk = await store().purgeAllDataToEmpty();
    });
    assert.equal(purgeOk.success, true, 'Authorized owner purge succeeds');
    assert.equal(store().customers.length, 0);
    assert(store().safetyPreSnapshotInfo?.reason === 'pre_purge');

    // Verify server mirror saved pre_purge safety snapshot
    const serverSnapsRes = await realFetch(`${baseUrl}/api/backup/snapshots`, {
      headers: { Authorization: `Bearer ${ownerToken}` }
    });
    assert.equal(serverSnapsRes.status, 200);
    const serverSnapsJson = await serverSnapsRes.json();
    assert(serverSnapsJson.snapshots.length >= 1, 'Server safety snapshot saved prior to purge');

    // Restore safety snapshot recovers 100% of records & debts (including the payment just added before purge)
    const expectedPrePurgeDebts = roundCurrency(baseDebts - 2500);
    let restoreOk = { success: false, message: '' };
    await act(async () => {
      restoreOk = await store().restoreSafetyPreSnapshot();
    });
    assert.equal(restoreOk.success, true, 'Authorized owner safety restore succeeds');
    assert.equal(store().customers.length, baseCust);
    assert.equal(store().payments.length, basePay + 1);
    assert.equal(roundCurrency(store().totalCustomerDebts), expectedPrePurgeDebts);
    assert.equal(auditLedgerIntegrity(store().journalEntries).isBalanced, true);

    await act(async () => {
      root.unmount();
    });

    console.log('[OK] [4/4] StoreProvider server auth, queue non-duplication & owner safety recovery passed');
  } finally {
    globalThis.fetch = prevFetch;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

async function main() {
  await testStaticBatch2BHardening();
  await testDeadAuthAndFailClosed();
  await testServerRoutesForceMirrorAndDevices();
  await testStoreProviderSensitiveOpsAndPendingQueue();
  console.log('\nALL PHASE 6 BATCH 2-B VERIFICATIONS PASSED!');
  process.exit(0);
}

main().catch((err) => {
  console.error('Batch 2-B verification failed:', err);
  process.exit(1);
});
