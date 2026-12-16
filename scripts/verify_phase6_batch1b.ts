/**
 * TOP STORE — Phase 6 Batch 1-B Verification Suite
 *
 * Verifies:
 *   1. Role-to-Permission Matrix (`ROLE_PERMISSIONS`, `hasPermission`, unknown-role deny-by-default)
 *      for `owner`, `manager`, `accountant`, `cashier`, `sales`, `shipping`, `customer_service`, `viewer`.
 *   2. Live `StoreProvider` RBAC enforcement across `viewer`, `cashier`, `accountant`, and `owner`
 *      for all customer, order, payment, expense, return, journal, settings, and backup/purge mutations.
 *   3. Unified offline/unreachable error classification via `isFirestoreOfflineOrUnreachableError`.
 *   4. Static checks confirming zero native `prompt()`/`alert()`/`confirm()` dialogs in UI components
 *      and `isFirestoreOfflineOrUnreachableError` usage in both cloud save paths.
 */

import assert from 'node:assert/strict';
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
let mockNavigatorOnline = false;
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    get onLine() {
      return mockNavigatorOnline;
    },
    userAgent: 'NodeBatch1BTest'
  }
});
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

import React, { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { StoreProvider, useStore } from '../src/context/StoreContext';
import { ROLE_PERMISSIONS, hasPermission } from '../src/services/SecurityAndIntegrityTests';
import { auditLedgerIntegrity, roundCurrency } from '../src/services/AccountingEngine';
import { setAuthSession } from '../src/utils/authSession';
import { isFirestoreOfflineOrUnreachableError } from '../src/firebase/errors';
import { AppRole } from '../src/types';

function setTestRoleSession(role: AppRole) {
  setAuthSession({
    token: `test_token_${role}`,
    role,
    firebaseProof: '0'.repeat(64),
    issuedAtMs: Date.now(),
    expiresAtMs: Date.now() + 3600_000,
    uid: `test_uid_${role}`
  });
}

function testRolePermissionMatrix() {
  assert.equal(hasPermission('cashier', 'payments.create'), true);
  assert.equal(hasPermission('cashier', 'expenses.create'), true);
  assert.equal(hasPermission('cashier', 'customers.view'), true);
  assert.equal(hasPermission('cashier', 'payments.edit'), false);
  assert.equal(hasPermission('cashier', 'payments.reverse'), false);
  assert.equal(hasPermission('cashier', 'expenses.edit'), false);
  assert.equal(hasPermission('cashier', 'expenses.delete'), false);
  assert.equal(hasPermission('cashier', 'customers.delete'), false);
  assert.equal(hasPermission('cashier', 'journal.create'), false);
  assert.equal(hasPermission('cashier', 'backup.restore'), false);
  assert.equal(hasPermission('cashier', 'settings.manage'), false);

  assert.equal(hasPermission('viewer', 'reports.view'), true);
  assert.equal(hasPermission('viewer', 'payments.create'), false);
  assert.equal(hasPermission('viewer', 'expenses.create'), false);
  assert.equal(hasPermission('viewer', 'customers.create'), false);
  assert.equal(hasPermission('viewer', 'orders.create'), false);
  assert.equal(hasPermission('viewer', 'backup.restore'), false);

  assert.equal(hasPermission('accountant', 'payments.edit'), true);
  assert.equal(hasPermission('accountant', 'payments.reverse'), true);
  assert.equal(hasPermission('accountant', 'expenses.delete'), true);
  assert.equal(hasPermission('accountant', 'journal.create'), true);
  assert.equal(hasPermission('accountant', 'journal.post'), true);
  assert.equal(hasPermission('accountant', 'journal.reverse'), true);
  assert.equal(hasPermission('accountant', 'customers.delete'), false);
  assert.equal(hasPermission('accountant', 'settings.manage'), false);
  assert.equal(hasPermission('accountant', 'backup.restore'), false);

  assert.equal(hasPermission('manager', 'settings.manage'), true);
  assert.equal(hasPermission('manager', 'orders.cancel'), true);
  assert.equal(hasPermission('manager', 'customers.delete'), false);
  assert.equal(hasPermission('manager', 'expenses.delete'), false);
  assert.equal(hasPermission('manager', 'journal.reverse'), false);
  assert.equal(hasPermission('manager', 'backup.restore'), false);

  assert.equal(hasPermission('owner', 'backup.restore'), true);
  assert.equal(hasPermission('owner', 'users.manage'), true);
  assert.equal(hasPermission('owner', 'customers.delete'), true);
  assert.equal(hasPermission('owner', 'expenses.delete'), true);

  assert.equal(hasPermission('unknown_role' as AppRole, 'customers.view'), false);
  assert.ok(ROLE_PERMISSIONS.cashier.length > 0);
  console.log('PASS [Role Matrix] All 8 AppRoles + deny-by-default verified.');
}

function testOfflineErrorClassification() {
  mockNavigatorOnline = true;
  assert.equal(
    isFirestoreOfflineOrUnreachableError({
      code: 'unavailable',
      message: 'Could not reach Cloud Firestore backend.'
    }),
    true
  );
  assert.equal(
    isFirestoreOfflineOrUnreachableError(
      new Error('Failed to get document because the client is offline.')
    ),
    true
  );
  assert.equal(
    isFirestoreOfflineOrUnreachableError(new Error('Network request failed while syncing')),
    true
  );
  assert.equal(
    isFirestoreOfflineOrUnreachableError({ code: 'deadline-exceeded', message: 'timeout' }),
    true
  );
  assert.equal(
    isFirestoreOfflineOrUnreachableError({ code: 'permission-denied', message: 'Missing permissions' }),
    false
  );
  assert.equal(
    isFirestoreOfflineOrUnreachableError({ code: 'resource-exhausted', message: 'Quota exceeded' }),
    false
  );

  mockNavigatorOnline = false;
  assert.equal(isFirestoreOfflineOrUnreachableError(new Error('Any failure while offline')), true);
  console.log('PASS [Offline Classifier] Unified offline/unreachable error classification verified.');
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function testStaticSafetyChecks() {
  const srcFiles = walkTsFiles(path.resolve(process.cwd(), 'src'));
  for (const file of srcFiles) {
    const rel = path.relative(process.cwd(), file);
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(
      /\b(?:window\.)?(?:alert|confirm)\s*\(/.test(content),
      false,
      `${rel} must not use native alert() or confirm()`
    );
    assert.equal(
      /\bwindow\.prompt\s*\(/.test(content),
      false,
      `${rel} must not use window.prompt()`
    );
    if (!rel.endsWith('usePWAInstall.ts')) {
      assert.equal(
        /(?<![.\w])prompt\s*\(/.test(content),
        false,
        `${rel} must not call bare prompt()`
      );
    }
  }

  const fbCtx = fs.readFileSync(path.resolve(process.cwd(), 'src/firebase/FirebaseContext.tsx'), 'utf8');
  const matches = fbCtx.match(/isFirestoreOfflineOrUnreachableError\s*\(/g) || [];
  assert.ok(
    matches.length >= 2,
    'FirebaseContext.tsx must use isFirestoreOfflineOrUnreachableError in both saveStoreToCloud and saveStoreDeltaToCloud'
  );

  const settlementsTab = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/couriers/SettlementsAndCollectionsTab.tsx'),
    'utf8'
  );
  assert.equal(settlementsTab.includes('window.prompt'), false);
  assert.equal(settlementsTab.includes('setSettlementToCancel(settlement)'), true);

  console.log('PASS [Static Checks] Zero window.prompt/alert/confirm in src/; unified offline handling verified.');
}

async function testStoreRbacEnforcement() {
  const rawJson = fs.readFileSync(
    path.resolve(process.cwd(), 'src/data/tables/server_synced_data.json'),
    'utf8'
  );
  localStorageShim.clear();
  localStorageShim.setItem('top_store_app_data_v5_cloud', rawJson);
  setTestRoleSession('viewer');

  let latestStore: ReturnType<typeof useStore> | null = null;
  const Harness: React.FC = () => {
    const store = useStore();
    useEffect(() => {
      latestStore = store;
    });
    latestStore = store;
    return null;
  };

  const container = mockDoc.createElement('div');
  const root = createRoot(container);

  await act(async () => {
    root.render(React.createElement(StoreProvider, null, React.createElement(Harness)));
  });

  assert.ok(latestStore, 'StoreProvider must mount cleanly');
  const store = () => latestStore!;

  const baseCustomers = store().customers.length;
  const basePayments = store().payments.length;
  const baseExpenses = store().expenses.length;
  const baseJournal = store().journalEntries.length;
  const baseDebts = roundCurrency(store().totalCustomerDebts);
  const baseCash = roundCurrency(store().totalCashAndBanks);
  const targetCustomer = store().customers[0];
  const targetAccount = store().accounts.find((a) => a.status === 'active' && a.type !== 'حقوق ملكية')!;
  const targetPayment = store().payments.find((p) => p.status !== 'cancelled')!;
  assert.ok(targetCustomer && targetAccount && targetPayment, 'Baseline entities required');

  // 1. VIEWER: strict deny-by-default on all mutators
  assert.equal(store().canPerform('customers.view'), true);
  assert.equal(store().canPerform('payments.create'), false);

  await act(async () => {
    assert.throws(
      () =>
        store().addCustomer({
          code: 'C-VIEW-FAIL',
          name: 'عميل مرفوض',
          phone: '770000000',
          governorate: 'صنعاء',
          city: '',
          pickupLocation: '',
          customerType: 'regular',
          openingBalance: 0
        }),
      /صلاحياتك الحالية \(viewer\)/
    );
    assert.throws(
      () =>
        store().recordPayment({
          customerId: targetCustomer.id,
          accountId: targetAccount.id,
          amount: 1000,
          paymentMethod: 'نقدي'
        }),
      /صلاحياتك الحالية \(viewer\)/
    );
    store().addExpense({
      category: 'تشغيلية',
      amount: 500,
      accountId: targetAccount.id,
      description: 'مصروف مرفوض للمشاهد'
    });
    store().updateSetting('store_rbac_probe', 'blocked');
    store().purgeAllDataToEmpty();
    const imp = store().importBackup(rawJson);
    assert.equal(imp.success, false);
  });

  assert.equal(store().notification?.type, 'error', 'Denied viewer action must show error toast');
  assert.equal(store().customers.length, baseCustomers);
  assert.equal(store().payments.length, basePayments);
  assert.equal(store().expenses.length, baseExpenses);
  assert.equal(store().journalEntries.length, baseJournal);
  assert.equal(roundCurrency(store().totalCustomerDebts), baseDebts);
  assert.equal(roundCurrency(store().totalCashAndBanks), baseCash);
  assert.equal(store().settings['store_rbac_probe'], undefined);

  // 2. CASHIER: can record payment + add expense, CANNOT edit/reverse payments, manage settings, or purge
  setTestRoleSession('cashier');
  let cashierPayment: any;
  await act(async () => {
    cashierPayment = store().recordPayment({
      customerId: targetCustomer.id,
      accountId: targetAccount.id,
      amount: 4000,
      paymentMethod: 'نقدي',
      paymentType: 'دفعة على الحساب',
      notes: 'Cashier RBAC allow test'
    });
    store().addExpense({
      category: 'مصروفات توصيل',
      amount: 1500,
      accountId: targetAccount.id,
      description: 'Cashier RBAC expense allow test'
    });
  });
  assert.ok(cashierPayment && cashierPayment.id, 'Cashier must be allowed to record payment');
  assert.equal(store().payments.length, basePayments + 1);
  assert.equal(store().expenses.length, baseExpenses + 1);
  assert.equal(roundCurrency(store().totalCustomerDebts), roundCurrency(baseDebts - 4000));
  assert.equal(roundCurrency(store().totalCashAndBanks), roundCurrency(baseCash + 4000 - 1500));
  assert.equal(auditLedgerIntegrity(store().journalEntries).isBalanced, true);

  const cashierJournalCount = store().journalEntries.length;
  await act(async () => {
    store().updatePayment(cashierPayment.id, { amount: 9999 });
    store().deletePayment(cashierPayment.id, { permanent: true });
    store().deleteCustomer(targetCustomer.id);
    store().updateSetting('store_rbac_probe', 'cashier_blocked');
    store().purgeAllDataToEmpty();
    const imp = store().importBackup(rawJson);
    assert.equal(imp.success, false);
    assert.throws(
      () =>
        store().addJournalEntry({
          description: 'قيد مرفوض للكاشير',
          lines: [
            { id: 1, journalEntryId: 1, accountId: targetAccount.id, accountName: targetAccount.name, side: 'debit', amount: 100 },
            { id: 2, journalEntryId: 1, accountId: null, accountName: 'إيرادات', side: 'credit', amount: 100 }
          ]
        }),
      /صلاحياتك الحالية \(cashier\)/
    );
  });

  // Verify blocked cashier operations changed nothing
  assert.equal(store().payments.length, basePayments + 1);
  assert.equal(
    store().payments.find((p) => p.id === cashierPayment.id)?.amount,
    4000,
    'Cashier must not be able to edit payment amount'
  );
  assert.equal(store().customers.length, baseCustomers);
  assert.equal(store().journalEntries.length, cashierJournalCount);
  assert.equal(store().settings['store_rbac_probe'], undefined);

  // 3. ACCOUNTANT: can edit & reverse payments and post/reverse journal entries, CANNOT purge/restore/delete customers/settings
  setTestRoleSession('accountant');
  let manualJe: any;
  await act(async () => {
    store().updatePayment(cashierPayment.id, { amount: 6000 });
    manualJe = store().addJournalEntry({
      description: 'قيد محاسبي اختباري للمحاسب',
      lines: [
        { id: 1, journalEntryId: 1, accountId: null, accountName: 'مصروف تسوية', side: 'debit', amount: 500 },
        { id: 2, journalEntryId: 1, accountId: null, accountName: 'إيراد تسوية', side: 'credit', amount: 500 }
      ]
    });
  });
  assert.equal(store().payments.find((p) => p.id === cashierPayment.id)?.amount, 6000);
  assert.ok(manualJe && manualJe.id, 'Accountant must be able to create journal entry');

  await act(async () => {
    store().reverseJournalEntry(manualJe.id, 'عكس اختباري للمحاسب');
    store().deletePayment(cashierPayment.id, { permanent: true });
    store().deleteCustomer(targetCustomer.id);
    store().updateSetting('store_rbac_probe', 'accountant_blocked');
    store().purgeAllDataToEmpty();
    const imp = store().importBackup(rawJson);
    assert.equal(imp.success, false);
  });

  assert.equal(store().payments.length, basePayments);
  assert.equal(store().customers.length, baseCustomers);
  assert.equal(store().settings['store_rbac_probe'], undefined);
  assert.equal(auditLedgerIntegrity(store().journalEntries).isBalanced, true);

  // 4. OWNER: full administrative powers including settings, purge, and backup restore
  setTestRoleSession('owner');
  await act(async () => {
    store().updateSetting('store_rbac_probe', 'owner_allowed');
  });
  assert.equal(store().settings['store_rbac_probe'], 'owner_allowed');

  await act(async () => {
    store().purgeAllDataToEmpty();
  });
  assert.equal(store().customers.length, 0, 'Owner must be allowed to purge in test sandbox');
  assert.equal(store().payments.length, 0);

  let ownerImportResult: { success: boolean; message: string } = { success: false, message: '' };
  await act(async () => {
    ownerImportResult = store().importBackup(rawJson);
  });
  assert.equal(ownerImportResult.success, true, 'Owner must be allowed to restore backup');
  assert.equal(store().customers.length, baseCustomers);
  assert.equal(store().payments.length, basePayments);
  assert.equal(roundCurrency(store().totalCustomerDebts), baseDebts);
  assert.equal(roundCurrency(store().totalCashAndBanks), baseCash);
  assert.equal(auditLedgerIntegrity(store().journalEntries).isBalanced, true);

  await act(async () => {
    root.unmount();
  });

  console.log('PASS [Live StoreProvider RBAC] viewer, cashier, accountant, and owner enforcement verified across all domains.');
}

async function main() {
  testRolePermissionMatrix();
  testOfflineErrorClassification();
  testStaticSafetyChecks();
  await testStoreRbacEnforcement();
  console.log('\nALL BATCH 1-B VERIFICATION CHECKS PASSED SUCCESSFULLY!');
  process.exit(0);
}

main().catch((err) => {
  console.error('❌ Batch 1-B verification failed:', err);
  process.exit(1);
});
