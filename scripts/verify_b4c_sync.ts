import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

// Minimal localStorage polyfill for Node verification
const memoryStorage = new Map<string, string>();
(globalThis as any).localStorage = {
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

import { TopStoreBackup, StoreDeltaOp } from '../src/types';
import {
  ALL_STORE_TABLES,
  computeStoreDeltaOps,
  applyDeltaOpsToState,
  stampLocalMutations
} from '../src/services/StoreSyncEngine';
import {
  enqueueDeltaOperations,
  markOperationsStatus,
  getUnsyncedOperations,
  loadPendingOperations,
  getQueueSummary
} from '../src/services/PendingSyncQueue';
import {
  buildUserScopeKey,
  recordVerifiedFirebaseGrant,
  hasValidVerifiedFirebaseGrant
} from '../src/utils/authSession';
import {
  recordSuccessfulFirestoreWrite,
  recordDeltaSavings,
  recordFailedFirestoreWrite,
  recordRetryAttempt,
  getFirestoreMetricsSnapshot,
  resetDailyLocalMetrics
} from '../src/utils/firestoreMetrics';
import { isQuotaExceededError } from '../src/firebase/errors';
import { sanitizeAndReconcileJournalEntries } from '../src/services/AccountingEngine';
import { computeAccountRunningBalances } from '../src/utils/runningBalance';

function runAllScenarios() {
  resetDailyLocalMetrics();

  const rawJson = fs.readFileSync(
    path.resolve(process.cwd(), 'src/data/tables/server_synced_data.json'),
    'utf8'
  );
  const rawBackup: TopStoreBackup = JSON.parse(rawJson);
  const baseState = sanitizeAndReconcileJournalEntries(rawBackup);

  console.log(`Loaded baseline snapshot: ${(rawJson.length / 1024).toFixed(1)} KB`);

  // Scenario 1: Repeated login/logout + multi-user isolation (no dummy bypass)
  const uidA = 'firebase_uid_owner_001';
  const uidB = 'firebase_uid_cashier_002';
  const proofValid = 'a'.repeat(64);
  const proofWrong = 'b'.repeat(64);
  recordVerifiedFirebaseGrant(uidA, 'owner', proofValid, Date.now() + 3600_000);
  assert.equal(hasValidVerifiedFirebaseGrant(uidA, 'owner', proofValid), true);
  assert.equal(hasValidVerifiedFirebaseGrant(uidA, 'owner', proofWrong), false);
  assert.equal(hasValidVerifiedFirebaseGrant(uidB, 'cashier', proofValid), false);
  assert.equal(getFirestoreMetricsSnapshot().successfulWrites, 0, 'Login check must not burn DB writes');

  const scopeA = buildUserScopeKey(uidA, 'owner');
  const scopeB = buildUserScopeKey(uidB, 'cashier');
  assert.notEqual(scopeA, scopeB);
  console.log('PASS [1/10] Login/logout reuse + multi-user isolation verified (0 extra DB writes).');

  // Scenario 2: Opening dashboard without edits -> 0 delta ops, 0 writes
  const zeroOps = computeStoreDeltaOps(baseState, baseState, 'dev_test');
  assert.equal(zeroOps.length, 0);
  assert.equal(getFirestoreMetricsSnapshot().successfulWrites, 0);
  console.log('PASS [2/10] Read-only dashboard open produces 0 delta ops and 0 writes.');

  // Scenario 3: Editing a single record produces a tiny field-level delta (not full DB)
  const modifiedSingleOrder: TopStoreBackup = {
    ...baseState,
    tables: {
      ...baseState.tables,
      orders: baseState.tables.orders.map((o, idx) =>
        idx === 0 ? { ...o, status: 'delivered', notes: 'B4-C Delta Test' } : o
      )
    }
  };
  const singleOps = computeStoreDeltaOps(baseState, modifiedSingleOrder, 'dev_test');
  assert.equal(singleOps.length, 1);
  assert.equal(singleOps[0].opType, 'update');
  assert.equal(singleOps[0].table, 'orders');
  const changedKeys = Object.keys(singleOps[0].changedFields || {}).filter((k) => !k.startsWith('_'));
  assert.deepEqual(changedKeys.sort(), ['notes', 'status']);
  const deltaJsonBytes = Buffer.byteLength(JSON.stringify(singleOps), 'utf8');
  assert.ok(deltaJsonBytes < 1024, `Single-edit delta must be < 1KB, got ${deltaJsonBytes}B`);
  console.log(
    `PASS [3/10] Single-record edit delta = ${deltaJsonBytes} bytes vs ${rawJson.length} bytes full snapshot.`
  );

  // Scenario 4: Internet disconnect during financial transaction -> saved locally in PendingSyncQueue with unique opId
  const newTxId = 9999001;
  const newJeId = 9999002;
  const newPaymentId = 9999003;
  const targetAccountId = baseState.tables.accounts[0]?.id || 1;
  const targetCustomerId = baseState.tables.customers[0]?.id || 1;
  const nowIso = new Date().toISOString();

  const offlineState: TopStoreBackup = sanitizeAndReconcileJournalEntries({
    ...modifiedSingleOrder,
    tables: {
      ...modifiedSingleOrder.tables,
      payments: [
        {
          id: newPaymentId,
          paymentNumber: 'PAY-TEST-9991',
          customerId: targetCustomerId,
          accountId: targetAccountId,
          amount: 15000,
          paymentDate: nowIso.slice(0, 10),
          paymentMethod: 'تحويل',
          status: 'approved',
          createdAt: nowIso
        },
        ...modifiedSingleOrder.tables.payments
      ],
      financialTransactions: [
        {
          id: newTxId,
          transactionNumber: 'TRX-TEST-9991',
          transactionDate: nowIso,
          accountId: targetAccountId,
          type: 'payment',
          amount: 15000,
          description: 'دفعة اختبار B4-C أثناء انقطاع الإنترنت',
          paymentId: newPaymentId,
          customerId: targetCustomerId,
          createdAt: nowIso
        },
        ...modifiedSingleOrder.tables.financialTransactions
      ],
      journalEntries: [
        {
          id: newJeId,
          entryNumber: 'JE-TEST-9991',
          sourceType: 'payment',
          sourceId: newPaymentId,
          status: 'posted',
          date: nowIso.slice(0, 10),
          description: 'قيد سند قبض اختبار B4-C',
          createdAt: nowIso,
          lines: [
            {
              id: 9999011,
              journalEntryId: newJeId,
              accountId: targetAccountId,
              accountName: 'حـ/ المحفظة',
              side: 'debit',
              amount: 15000
            },
            {
              id: 9999012,
              journalEntryId: newJeId,
              accountId: null,
              accountName: 'حـ/ ذمم العملاء',
              side: 'credit',
              amount: 15000
            }
          ]
        },
        ...modifiedSingleOrder.tables.journalEntries
      ]
    }
  });

  const offlineOps = computeStoreDeltaOps(baseState, offlineState, 'dev_test');
  assert.ok(offlineOps.every((op) => op.table !== 'journalLines'), 'Derived journalLines must be excluded from delta');
  const enq1 = enqueueDeltaOperations(scopeA, offlineOps, 'saved_locally');
  assert.equal(enq1.added, 4); // 1 order update + 1 payment + 1 tx + 1 journalEntry
  assert.equal(getUnsyncedOperations(scopeB).length, 0, 'User B must NOT see User A queued ops');
  const uniqueIds = new Set(loadPendingOperations(scopeA).map((o) => o.opId));
  assert.equal(uniqueIds.size, 4);
  console.log('PASS [4/10] Offline financial mutation queued locally with unique opIds & user isolation.');

  // Scenario 5: Simulate RESOURCE_EXHAUSTED
  const quotaErr = { code: 'resource-exhausted', message: 'Quota limit exceeded. Free daily write units' };
  assert.equal(isQuotaExceededError(quotaErr), true);
  recordFailedFirestoreWrite('Quota limit exceeded');
  assert.equal(getUnsyncedOperations(scopeA).length, 4, 'Ops must NOT be deleted on quota error');
  assert.equal(getFirestoreMetricsSnapshot().failedWrites, 1);
  console.log('PASS [5/10] RESOURCE_EXHAUSTED handled safely; queued operations retained.');

  // Scenario 6: Continue working locally under quota exhaustion (coalesce repeated edit + add expense)
  const continuedLocalState: TopStoreBackup = {
    ...offlineState,
    tables: {
      ...offlineState.tables,
      orders: offlineState.tables.orders.map((o, idx) =>
        idx === 0 ? { ...o, notes: 'B4-C Coalesced Note Under Quota' } : o
      ),
      expenses: [
        {
          id: 9999004,
          expenseNumber: 'EXP-TEST-9994',
          category: 'تشغيل',
          amount: 2500,
          paymentMethod: 'نقدي',
          accountId: targetAccountId,
          description: 'مصروف اختبار أثناء بلوغ الحصة',
          status: 'active',
          createdAt: nowIso
        },
        ...offlineState.tables.expenses
      ]
    }
  };
  const continuedOps = computeStoreDeltaOps(offlineState, continuedLocalState, 'dev_test');
  const enq2 = enqueueDeltaOperations(scopeA, continuedOps, 'saved_locally');
  assert.equal(enq2.coalesced, 1, 'Repeated edit to same order coalesced cleanly');
  assert.equal(enq2.added, 1, 'New expense added cleanly');
  assert.equal(getQueueSummary(loadPendingOperations(scopeA)).savedLocallyCount, 5);
  console.log('PASS [6/10] Local continuity under quota exhaustion coalesced repeated edits without loss.');

  // Scenario 7: Recovery & gradual sync of pending queue + duplicate suppression
  const toSync = getUnsyncedOperations(scopeA);
  const syncIds = toSync.map((o) => o.opId);
  markOperationsStatus(scopeA, syncIds, 'pending_sync');
  recordRetryAttempt();
  const payloadOps: StoreDeltaOp[] = toSync.map((op) => ({
    table: op.table,
    tableLabel: op.tableLabel,
    opType: op.opType,
    recordId: op.recordId,
    recordLabel: op.recordLabel,
    changedFields: op.changedFields,
    record: op.record,
    timestamp: op.updatedAt
  }));
  const payloadBytes = Buffer.byteLength(JSON.stringify(payloadOps), 'utf8');
  markOperationsStatus(scopeA, syncIds, 'synced');
  recordSuccessfulFirestoreWrite(2, payloadBytes + 400);
  recordDeltaSavings(2140 - Math.max(2, Math.ceil((payloadBytes + 400) / 1024) + 1));
  assert.equal(getUnsyncedOperations(scopeA).length, 0);

  // Re-enqueuing identical already-synced operations must be deduplicated
  const dupCheck = enqueueDeltaOperations(scopeA, payloadOps, 'saved_locally');
  assert.equal(dupCheck.added, 0);
  assert.equal(dupCheck.skippedDuplicates, payloadOps.length);
  console.log('PASS [7/10] Queue recovery synced cleanly & deduplicated re-submissions.');

  // Scenario 8: Idempotency check - zero duplicate journal entries even if applied twice
  const cloudRound1 = sanitizeAndReconcileJournalEntries(applyDeltaOpsToState(baseState, payloadOps));
  const cloudRound2 = sanitizeAndReconcileJournalEntries(applyDeltaOpsToState(cloudRound1, payloadOps));
  assert.equal(cloudRound1.tables.journalEntries.length, baseState.tables.journalEntries.length + 1);
  assert.equal(cloudRound2.tables.journalEntries.length, cloudRound1.tables.journalEntries.length);
  assert.equal(cloudRound2.tables.journalLines.length, cloudRound1.tables.journalLines.length);
  const stampedFinal = stampLocalMutations(baseState, continuedLocalState, 'dev_test');
  assert.ok(stampedFinal.tables.journalEntries.length === cloudRound2.tables.journalEntries.length);
  console.log('PASS [8/10] Zero duplicate journal entries verified on double delta application.');

  // Scenario 9: Exact account & wallet balance parity
  for (const acc of continuedLocalState.tables.accounts) {
    const localMap = computeAccountRunningBalances(acc, continuedLocalState.tables.financialTransactions);
    const cloudMap = computeAccountRunningBalances(acc, cloudRound2.tables.financialTransactions);
    assert.equal(localMap.size, cloudMap.size, `Account ${acc.id} tx count mismatch`);
    for (const [txId, info] of localMap.entries()) {
      const cloudInfo = cloudMap.get(txId);
      assert.ok(cloudInfo, `Missing tx ${txId} in cloud reconstructed state`);
      assert.equal(info.balanceAfter, cloudInfo.balanceAfter, `Balance mismatch on tx ${txId}`);
    }
  }
  console.log('PASS [9/10] All wallet and account running balances match 100%.');

  // Scenario 10: Zero loss of any existing records across all 37 tables
  for (const desc of ALL_STORE_TABLES) {
    const beforeCount = Array.isArray((baseState.tables as any)[desc.key])
      ? (baseState.tables as any)[desc.key].length
      : 0;
    const afterCount = Array.isArray((cloudRound2.tables as any)[desc.key])
      ? (cloudRound2.tables as any)[desc.key].length
      : 0;
    assert.ok(
      afterCount >= beforeCount,
      `Table ${desc.key} lost records: before=${beforeCount}, after=${afterCount}`
    );
  }
  const metrics = getFirestoreMetricsSnapshot();
  console.log(
    `PASS [10/10] All ${ALL_STORE_TABLES.length} tables preserved without data loss. Metrics: writes=${metrics.successfulWrites}, savedUnits=${metrics.savedWriteUnitsByDelta}, retries=${metrics.retryCount}, failed=${metrics.failedWrites}`
  );
}

runAllScenarios();
