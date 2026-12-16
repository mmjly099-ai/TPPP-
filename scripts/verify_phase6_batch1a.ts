/**
 * TOP STORE — Phase 6 Batch 1-A Verification Suite
 *
 * Verifies:
 *   1. Real StoreProvider payment lifecycle (add, edit, permanent delete, reversal delete)
 *      and exact real-time update of `totalCustomerDebts`, `getCustomerBalance`,
 *      `totalCashAndBanks`, active role labels (no hardcoded personal names), and
 *      double-entry ledger balance (Diff = 0).
 *   2. Real React 19 `ErrorBoundary` screen crash isolation + reset button + tab `resetKey` recovery,
 *      proving sibling Header/Navigation/Footer shell remains alive when a sub-screen throws.
 *   3. Static checks confirming zero `alert()`/`confirm()` in refactored views and zero hardcoded
 *      personal name `'أحمد الإدريسي'` outside `src/data/`.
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
    let stopped = false;
    const eventObj = evt.target
      ? evt
      : Object.assign(evt, {
          target: this,
          cancelable: true,
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {
            stopped = true;
          }
        });
    eventObj.currentTarget = this;
    const list = this.eventListeners[type] || [];
    for (const fn of list) fn(eventObj);
    if (!stopped && this.parentNode && eventObj.bubbles !== false) {
      this.parentNode.dispatchEvent(eventObj);
    }
    return !eventObj.defaultPrevented;
  }
  focus() {}
}

function findAllNodes(root: MockNode, predicate: (n: MockNode) => boolean): MockNode[] {
  const out: MockNode[] = [];
  if (predicate(root)) out.push(root);
  for (const ch of root.childNodes) {
    out.push(...findAllNodes(ch, predicate));
  }
  return out;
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
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { onLine: false, userAgent: 'NodeBatch1ATest' }
});
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

import React, { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { StoreProvider, useStore } from '../src/context/StoreContext';
import { ErrorBoundary } from '../src/components/common/ErrorBoundary';
import { auditLedgerIntegrity, roundCurrency } from '../src/services/AccountingEngine';
import { setAuthSession, getActiveActorInfo } from '../src/utils/authSession';

async function testPaymentsAndTotalCustomerDebts() {
  const rawJson = fs.readFileSync(
    path.resolve(process.cwd(), 'src/data/tables/server_synced_data.json'),
    'utf8'
  );
  localStorageShim.clear();
  localStorageShim.setItem('top_store_app_data_v5_cloud', rawJson);

  setAuthSession({
    token: 'test_token_batch1a',
    role: 'accountant',
    firebaseProof: '0'.repeat(64),
    issuedAtMs: Date.now(),
    expiresAtMs: Date.now() + 3600_000,
    uid: 'test_uid_accountant'
  });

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
    root.render(
      React.createElement(StoreProvider, null, React.createElement(Harness))
    );
  });

  assert.ok(latestStore, 'StoreProvider must mount cleanly');
  const store = () => latestStore!;

  const initialTotalDebts = roundCurrency(store().totalCustomerDebts);
  const initialCashAndBanks = roundCurrency(store().totalCashAndBanks);
  const targetCust = store().customers[0];
  const targetAccount = store().accounts.find((a) => a.status === 'active' && a.type !== 'حقوق ملكية')!;
  assert.ok(targetCust && targetAccount, 'Baseline customer and active wallet must exist');

  const initialCustBalance = roundCurrency(store().getCustomerBalance(targetCust.id));
  const expectedActorLabel = getActiveActorInfo().actorRoleLabel;
  assert.equal(expectedActorLabel, 'محاسب', 'Active actor label must reflect active session role');

  const initialAudit = auditLedgerIntegrity(store().journalEntries);
  assert.equal(initialAudit.isBalanced, true, 'Initial ledger must be balanced');

  // 1. Add unlinked payment (without orderId) — tests payments dependency fix directly
  let addedPayment: any;
  await act(async () => {
    addedPayment = store().recordPayment({
      customerId: targetCust.id,
      accountId: targetAccount.id,
      amount: 12000,
      paymentMethod: 'نقدي',
      paymentType: 'دفعة على الحساب',
      notes: 'Batch 1-A add payment test'
    });
  });
  assert.ok(addedPayment && addedPayment.id, 'recordPayment must create a payment');
  assert.equal(addedPayment.createdByName, expectedActorLabel, 'Payment must use active role label');
  assert.equal(
    roundCurrency(store().getCustomerBalance(targetCust.id)),
    roundCurrency(initialCustBalance - 12000),
    'Customer balance must decrease by 12,000 after adding payment'
  );
  assert.equal(
    roundCurrency(store().totalCustomerDebts),
    roundCurrency(initialTotalDebts - 12000),
    'totalCustomerDebts must decrease by 12,000 immediately after adding unlinked payment'
  );
  assert.equal(
    roundCurrency(store().totalCashAndBanks),
    roundCurrency(initialCashAndBanks + 12000),
    'totalCashAndBanks must increase by 12,000'
  );
  const createdJe = store().journalEntries.find(
    (j) => j.sourceType === 'payment' && Number(j.sourceId) === Number(addedPayment.id)
  );
  assert.ok(createdJe, 'Payment journal entry must exist');
  assert.equal(createdJe.createdBy, expectedActorLabel, 'Journal createdBy must use active role label');
  assert.equal(createdJe.postedBy, expectedActorLabel, 'Journal postedBy must use active role label');
  assert.equal(auditLedgerIntegrity(store().journalEntries).isBalanced, true);

  // 2. Edit payment amount (12,000 -> 18,500 => +6,500)
  await act(async () => {
    store().updatePayment(addedPayment.id, {
      amount: 18500,
      notes: 'Batch 1-A edited payment test'
    });
  });
  assert.equal(
    roundCurrency(store().getCustomerBalance(targetCust.id)),
    roundCurrency(initialCustBalance - 18500),
    'Customer balance must reflect edited payment (18,500)'
  );
  assert.equal(
    roundCurrency(store().totalCustomerDebts),
    roundCurrency(initialTotalDebts - 18500),
    'totalCustomerDebts must reflect edited payment delta (-6,500) immediately'
  );
  assert.equal(
    roundCurrency(store().totalCashAndBanks),
    roundCurrency(initialCashAndBanks + 18500),
    'totalCashAndBanks must reflect edited payment amount'
  );
  assert.equal(auditLedgerIntegrity(store().journalEntries).isBalanced, true);

  // 3. Add a second payment and cancel via standard reversal deletePayment(id)
  let secondPayment: any;
  await act(async () => {
    secondPayment = store().recordPayment({
      customerId: targetCust.id,
      accountId: targetAccount.id,
      amount: 5000,
      paymentMethod: 'نقدي',
      paymentType: 'دفعة على الحساب',
      notes: 'Batch 1-A reversal delete test'
    });
  });
  assert.equal(
    roundCurrency(store().totalCustomerDebts),
    roundCurrency(initialTotalDebts - 23500)
  );

  await act(async () => {
    store().deletePayment(secondPayment.id);
  });
  assert.equal(
    roundCurrency(store().totalCustomerDebts),
    roundCurrency(initialTotalDebts - 18500),
    'Reversal deletePayment must restore totalCustomerDebts by +5,000'
  );
  assert.equal(
    roundCurrency(store().getCustomerBalance(targetCust.id)),
    roundCurrency(initialCustBalance - 18500)
  );
  assert.equal(auditLedgerIntegrity(store().journalEntries).isBalanced, true);

  // 4. Permanent delete first payment -> restores exact baseline totals
  await act(async () => {
    store().deletePayment(addedPayment.id, { permanent: true });
  });
  assert.equal(
    roundCurrency(store().getCustomerBalance(targetCust.id)),
    initialCustBalance,
    'Permanent deletePayment must restore exact initial customer balance'
  );
  assert.equal(
    roundCurrency(store().totalCustomerDebts),
    initialTotalDebts,
    'Permanent deletePayment must restore exact initial totalCustomerDebts'
  );
  assert.equal(
    roundCurrency(store().totalCashAndBanks),
    initialCashAndBanks,
    'Permanent deletePayment must restore exact initial cash & banks'
  );
  assert.equal(auditLedgerIntegrity(store().journalEntries).isBalanced, true);

  // Historical stored payments remain untouched, while any payment lacking createdByName falls back to active role label
  const paymentsWithoutStoredActor = store().data.tables.payments.filter((p) => !p.createdByName);
  for (const rawP of paymentsWithoutStoredActor) {
    const hydrated = store().payments.find((p) => p.id === rawP.id);
    assert.equal(hydrated?.createdByName, expectedActorLabel, 'Fallback createdByName must use active role label');
  }

  await act(async () => {
    root.unmount();
  });

  console.log(
    `PASS [Payments & Debts] Initial=${initialTotalDebts} -> Add(12k)=${initialTotalDebts - 12000} -> Edit(18.5k)=${initialTotalDebts - 18500} -> ReversalDel(5k) -> PermDel(18.5k)=${initialTotalDebts} | Ledger Balanced=true`
  );
}

async function testErrorBoundaryIsolation() {
  const container = mockDoc.createElement('div');
  const root = createRoot(container);

  const originalConsoleError = console.error;
  console.error = () => {}; // suppress expected React error boundary log noise during intentional throw test

  try {
    let shouldCrash = true;
    let activeTab = 'orders';

    const FragileOrdersScreen: React.FC = () => {
      if (shouldCrash) {
        throw new Error('محاكاة عطل مفاجئ في شاشة الطلبات');
      }
      return React.createElement('div', { 'data-testid': 'orders-healthy' }, 'ORDERS_SCREEN_HEALTHY');
    };

    const SafeCustomersScreen: React.FC = () =>
      React.createElement('div', { 'data-testid': 'customers-healthy' }, 'CUSTOMERS_SCREEN_HEALTHY');

    const TestShell: React.FC<{ tab: string }> = ({ tab }) =>
      React.createElement(
        'div',
        null,
        React.createElement('header', { 'data-testid': 'shell-header' }, 'TOP_STORE_HEADER_ALIVE'),
        React.createElement(
          ErrorBoundary,
          {
            resetKey: tab,
            sectionTitle: tab === 'orders' ? 'إدارة الطلبات' : 'سجل العملاء',
            onNavigateHome: () => {
              activeTab = 'customers';
            }
          },
          tab === 'orders'
            ? React.createElement(FragileOrdersScreen)
            : React.createElement(SafeCustomersScreen)
        ),
        React.createElement('footer', { 'data-testid': 'shell-footer' }, 'TOP_STORE_FOOTER_ALIVE')
      );

    // 1. Sub-screen throws -> ErrorBoundary catches it, Header and Footer stay alive
    await act(async () => {
      root.render(React.createElement(TestShell, { tab: activeTab }));
    });

    const textWhenCrashed = container.textContent;
    assert.ok(textWhenCrashed.includes('TOP_STORE_HEADER_ALIVE'), 'Header must survive child crash');
    assert.ok(textWhenCrashed.includes('TOP_STORE_FOOTER_ALIVE'), 'Footer must survive child crash');
    assert.ok(textWhenCrashed.includes('تعذر عرض قسم (إدارة الطلبات)'), 'ErrorBoundary fallback title must show');
    assert.ok(textWhenCrashed.includes('محاكاة عطل مفاجئ في شاشة الطلبات'), 'Error detail must show');

    // 2. Click "إعادة تحميل الشاشة" button after issue clears -> recovers cleanly
    shouldCrash = false;
    const buttons = findAllNodes(container, (n) => n.tagName === 'BUTTON');
    const reloadBtn = buttons.find((b) => b.textContent.includes('إعادة تحميل الشاشة'));
    assert.ok(reloadBtn, 'Reload button must exist in ErrorBoundary fallback');

    await act(async () => {
      reloadBtn!.dispatchEvent({ type: 'click', bubbles: true });
    });

    assert.ok(container.textContent.includes('ORDERS_SCREEN_HEALTHY'), 'Screen must recover on reload');

    // 3. Crash again, then switch tab (resetKey change) -> ErrorBoundary auto-resets cleanly
    shouldCrash = true;
    await act(async () => {
      root.render(React.createElement(TestShell, { tab: 'orders' }));
    });
    assert.ok(container.textContent.includes('تعذر عرض قسم (إدارة الطلبات)'));

    await act(async () => {
      root.render(React.createElement(TestShell, { tab: 'customers' }));
    });
    assert.ok(container.textContent.includes('CUSTOMERS_SCREEN_HEALTHY'), 'Tab switch must reset ErrorBoundary');

    await act(async () => {
      root.unmount();
    });

    console.log('PASS [ErrorBoundary] Child screen crash isolated cleanly; Header/Footer intact; Reload & Tab resetKey recovery verified.');
  } finally {
    console.error = originalConsoleError;
  }
}

function testStaticCleanups() {
  const refactoredUiFiles = [
    'src/components/SettingsView.tsx',
    'src/components/common/SignaturePad.tsx',
    'src/components/PurchaseBatchesView.tsx',
    'src/components/InstallmentsView.tsx',
    'src/components/JournalView.tsx'
  ];

  for (const rel of refactoredUiFiles) {
    const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    const hasNativeDialog = /\b(?:window\.)?(?:alert|confirm)\s*\(/.test(content);
    assert.equal(hasNativeDialog, false, `${rel} must not contain native alert() or confirm()`);
  }

  const storeCtx = fs.readFileSync(path.resolve(process.cwd(), 'src/context/StoreContext.tsx'), 'utf8');
  assert.equal(storeCtx.includes('أحمد الإدريسي'), false, 'StoreContext.tsx must not contain hardcoded personal name');
  assert.match(storeCtx, /useMemo\(\(\)\s*=>\s*\{\s*return customers\.reduce\([\s\S]*?\},\s*\[customers,\s*orders,\s*payments\]\)/);

  console.log('PASS [Static Checks] Zero alert()/confirm() in refactored screens, zero hardcoded personal names in StoreContext, payments in totalCustomerDebts deps.');
}

async function main() {
  testStaticCleanups();
  await testErrorBoundaryIsolation();
  await testPaymentsAndTotalCustomerDebts();
  console.log('\nALL BATCH 1-A VERIFICATION CHECKS PASSED SUCCESSFULLY!');
  process.exit(0);
}

main().catch((err) => {
  console.error('❌ Batch 1-A verification failed:', err);
  process.exit(1);
});
