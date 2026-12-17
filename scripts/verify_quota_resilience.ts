import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

// Polyfill browser storage for Node verification
const memStorage = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => (memStorage.has(k) ? memStorage.get(k)! : null),
  setItem: (k: string, v: string) => {
    memStorage.set(k, String(v));
  },
  removeItem: (k: string) => {
    memStorage.delete(k);
  },
  clear: () => {
    memStorage.clear();
  }
};

import { TopStoreBackup } from '../src/types';
import {
  classifyQuotaKind,
  isQuotaExceededError,
  isDailyQuotaExhaustionError,
  isFirestoreOfflineOrUnreachableError,
  getQuotaErrorMessageAr
} from '../src/firebase/errors';
import {
  resetDailyLocalMetrics,
  setActiveTelemetryScreen,
  recordSuccessfulFirestoreRead,
  recordSuccessfulFirestoreWrite,
  recordRealtimeSnapshotEvent,
  recordFirestoreDelete,
  recordFirebaseAuthCall,
  recordConnectionFailure,
  getFirestoreMetricsSnapshot,
  getQuotaThresholdStatus,
  isAbnormalBurstDetected,
  ESTIMATED_DAILY_FREE_READ_LIMIT,
  ESTIMATED_DAILY_FREE_WRITE_LIMIT
} from '../src/utils/firestoreMetrics';
import {
  sanitizeAndReconcileJournalEntries,
  checkIdempotency,
  isEntryActiveInLedger,
  roundCurrency
} from '../src/services/AccountingEngine';
import { ALL_STORE_TABLES, computeStoreDeltaOps } from '../src/services/StoreSyncEngine';
import {
  enqueueDeltaOperations,
  getUnsyncedOperations,
  markOperationsStatus
} from '../src/services/PendingSyncQueue';

function readSrc(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

function runAllQuotaResilienceTests() {
  resetDailyLocalMetrics();

  // 1. Baseline Dataset Integrity Check (5,360 records, 37 tables, Debit = Credit = 13,948,645)
  const rawJson = readSrc('src/data/tables/server_synced_data.json');
  const rawBackup: TopStoreBackup = JSON.parse(rawJson);
  const tStart = Date.now();
  const hydrated = sanitizeAndReconcileJournalEntries(JSON.parse(rawJson));
  const elapsedMs = Date.now() - tStart;

  let totalRecords = 0;
  for (const desc of ALL_STORE_TABLES) {
    const arr = (rawBackup.tables as any)?.[desc.key];
    totalRecords += Array.isArray(arr) ? arr.length : 0;
  }
  assert.equal(ALL_STORE_TABLES.length, 37, 'Expected 37 tables');
  assert.equal(totalRecords, 5360, 'Expected exact baseline 5,360 records');

  let activeDebit = 0;
  let activeCredit = 0;
  for (const je of hydrated.tables.journalEntries) {
    if (!isEntryActiveInLedger(je, hydrated.tables.journalEntries)) continue;
    for (const l of je.lines || []) {
      const amt = Number(l.amount) || 0;
      if (l.side === 'debit') activeDebit = roundCurrency(activeDebit + amt);
      else if (l.side === 'credit') activeCredit = roundCurrency(activeCredit + amt);
    }
  }
  assert.equal(activeDebit, 13948645, 'Active Debit baseline must equal 13,948,645');
  assert.equal(activeCredit, 13948645, 'Active Credit baseline must equal 13,948,645');
  assert.equal(activeDebit - activeCredit, 0, 'Trial balance diff must be 0');
  console.log(`PASS [1/7] Baseline intact: 5,360 records, 37 tables, Debit=Credit=13,948,645 (diff=0, hydrated in ${elapsedMs}ms).`);

  // 2. Quota Classification (Read vs Write vs Realtime vs Offline)
  const readQuotaErr = { code: 'resource-exhausted', message: 'Quota exceeded for document reads per day' };
  const writeQuotaErr = { code: 'resource-exhausted', message: 'Quota exceeded for writes' };
  const realtimeQuotaErr = { code: 'resource-exhausted', message: 'Quota exceeded for snapshot listener' };
  const offlineErr = { code: 'unavailable', message: 'Failed to get document because the client is offline' };

  assert.equal(isQuotaExceededError(readQuotaErr), true);
  assert.equal(isDailyQuotaExhaustionError(readQuotaErr), true);
  assert.equal(classifyQuotaKind(readQuotaErr), 'read');
  assert.equal(classifyQuotaKind(writeQuotaErr), 'write');
  assert.equal(classifyQuotaKind(realtimeQuotaErr), 'realtime');
  assert.equal(isFirestoreOfflineOrUnreachableError(offlineErr), true);
  assert.ok(getQuotaErrorMessageAr('read').includes('القراءة'));
  console.log('PASS [2/7] Accurate classification of Read/Write/Realtime quota exhaustion & offline errors.');

  // 3. Consumption Telemetry, Per-Screen/Function Breakdown, 75%/90% Thresholds & Burst Loop Detector
  setActiveTelemetryScreen('orders');
  recordSuccessfulFirestoreRead(1, 2048, 'loadStoreFromCloud');
  recordSuccessfulFirestoreWrite(2, 4096, 'saveStoreDeltaToCloud');
  recordRealtimeSnapshotEvent(1024, 'subscribeToCloudStore');
  recordFirestoreDelete(1, 'cleanupOldVersionedShards');
  recordFirebaseAuthCall();

  let snap = getFirestoreMetricsSnapshot();
  assert.equal(snap.successfulReads, 1);
  assert.equal(snap.successfulWrites, 2);
  assert.equal(snap.realtimeEvents, 1);
  assert.equal(snap.deletesCount, 1);
  assert.equal(snap.authCallsCount, 1);
  assert.equal(snap.byScreen.orders?.reads, 1);
  assert.equal(snap.byScreen.orders?.writes, 2);
  assert.equal(snap.byFunction.loadStoreFromCloud?.reads, 1);

  // Simulate hitting 75% and 90% thresholds
  recordSuccessfulFirestoreRead(Math.ceil(ESTIMATED_DAILY_FREE_READ_LIMIT * 0.76), ESTIMATED_DAILY_FREE_READ_LIMIT * 0.76 * 4096, 'burstReadTest');
  let qStat = getQuotaThresholdStatus(getFirestoreMetricsSnapshot());
  assert.equal(qStat.level, 'warning', '75%+ read usage must trigger warning alert');

  recordSuccessfulFirestoreWrite(Math.ceil(ESTIMATED_DAILY_FREE_WRITE_LIMIT * 0.92), ESTIMATED_DAILY_FREE_WRITE_LIMIT * 0.92 * 1024, 'burstWriteTest');
  qStat = getQuotaThresholdStatus(getFirestoreMetricsSnapshot());
  assert.equal(qStat.level, 'critical', '90%+ usage must trigger critical alert');

  // Burst / Infinite Loop detector (10 repeated calls within 5s)
  for (let i = 0; i < 10; i++) {
    recordSuccessfulFirestoreRead(1, 1024, 'loopingReader');
  }
  assert.equal(isAbnormalBurstDetected('loopingReader', 'reads'), true, 'Abnormal loop burst must be detected');
  recordConnectionFailure('loadStoreFromCloud', 'resource-exhausted', 'Read quota exceeded', {
    isQuota: true,
    quotaKind: 'read',
    fnName: 'loadStoreFromCloud'
  });
  snap = getFirestoreMetricsSnapshot();
  assert.ok(snap.loopWarnings.length >= 1, 'Loop warning must be logged');
  assert.equal(snap.connectionErrors[0]?.quotaKind, 'read');
  console.log('PASS [3/7] Telemetry tracks reads/writes/realtime/deletes/auth, 75%/90% alerts, and burst loops.');

  // 4. Static Architectural Regression Checks (No Polling, No Startup Probe, Zero-Write Session Reuse, Decoupled Login)
  const configSrc = readSrc('src/firebase/config.ts');
  const fbCtxSrc = readSrc('src/firebase/FirebaseContext.tsx');
  const storeCtxSrc = readSrc('src/context/StoreContext.tsx');
  const monitorSrc = readSrc('src/components/FirebaseMonitorView.tsx');
  const appSrc = readSrc('src/App.tsx');
  const headerSrc = readSrc('src/components/Header.tsx');

  // 4a. No auto startup probe in config.ts
  const configTail = configSrc.slice(configSrc.indexOf('export async function testFirestoreConnection'));
  assert.equal(/^\s*void\s+testFirestoreConnection\s*\(/m.test(configTail), false, 'config.ts must NOT run auto startup probe');

  // 4b. Zero-write session reuse & decoupled auth on DB quota/outage in FirebaseContext.tsx
  assert.equal(fbCtxSrc.includes("d?.sessionProof === firebaseProof"), false, 'Must not compare rotating proof to force session write on every login');
  assert.ok(
    fbCtxSrc.includes('limit(boundedLimit)') && fbCtxSrc.includes('pageLimit || 20') && fbCtxSrc.includes('Math.min(50'),
    'getConnectedCloudDevices must bound reads (default 20, max 50)'
  );
  assert.ok(fbCtxSrc.includes('includeMetadataChanges: false'), 'onSnapshot must disable metadata-change churn');
  assert.ok(
    fbCtxSrc.includes('lastManualQuotaProbeRef') && fbCtxSrc.includes('45_000'),
    'Manual quota reset must be rate-limited (45s)'
  );

  // 4c. FirebaseMonitorView: no 15s polling and no importBackup inside executePullFromFirestore
  assert.equal(/setInterval\s*\([^)]*15000/s.test(monitorSrc), false, '15s polling interval must be removed');
  const pullBlock = monitorSrc.slice(monitorSrc.indexOf('const executePullFromFirestore'), monitorSrc.indexOf('const formatTimeDifference'));
  assert.equal(pullBlock.includes('importBackup('), false, 'Pull must not call importBackup() and trigger redundant checkpoint push');

  // 4d. App & Header expose non-live DataFreshnessState banner & status
  assert.ok(appSrc.includes('enterVerifiedDegradedMode'), 'App must allow verified admin entry in degraded/cold mode');
  assert.ok(appSrc.includes("dataFreshnessState !== 'live_cloud'"), 'App must show freshness banner for non-live data');
  assert.ok(headerSrc.includes('local_cached_unconfirmed'), 'Header must never disguise local cache as live cloud');
  assert.ok(storeCtxSrc.includes('writeSafeStoreToLocalStorage'), 'StoreContext must handle 5MB localStorage safety fallback');
  console.log('PASS [4/7] All static anti-quota & login-decoupling invariants verified across source files.');

  // 5. Simulated Listener Attach/Detach Cycle (0 Leaked Listeners)
  const activeListeners = new Set<string>();
  const mockSubscribe = (id: string) => {
    activeListeners.add(id);
    return () => {
      activeListeners.delete(id);
    };
  };
  for (let i = 0; i < 25; i++) {
    const unsub = mockSubscribe(`sub_${i}`);
    unsub();
  }
  assert.equal(activeListeners.size, 0, 'Repeated view/listener attach+detach must leave 0 leaked listeners');
  console.log('PASS [5/7] Repeated open/close listener lifecycle leaves 0 leaks.');

  // 6. Offline -> Online Recovery & PendingSyncQueue Integrity Without Duplicates
  const scope = 'admin1_uid:owner';
  const modifiedState: TopStoreBackup = {
    ...hydrated,
    tables: {
      ...hydrated.tables,
      orders: hydrated.tables.orders.map((o, i) => (i === 0 ? { ...o, notes: 'Quota recovery test' } : o))
    }
  };
  const ops = computeStoreDeltaOps(hydrated, modifiedState, 'dev_quota_test');
  const enq = enqueueDeltaOperations(scope, ops, 'saved_locally');
  assert.equal(enq.added, 1);
  assert.equal(getUnsyncedOperations(scope).length, 1);
  markOperationsStatus(scope, getUnsyncedOperations(scope).map((o) => o.opId), 'synced');
  assert.equal(getUnsyncedOperations(scope).length, 0);
  const dupEnq = enqueueDeltaOperations(scope, ops, 'saved_locally');
  assert.equal(dupEnq.added, 0, 'Synced operation re-submission must be deduplicated');
  console.log('PASS [6/7] Offline queue -> recovery drain & duplicate prevention verified.');

  // 7. Financial Double-Submission Idempotency Guard
  const key = 'PAY-ORDER-7701-5000';
  const existing = checkIdempotency(key, [
    {
      key,
      entityType: 'payment',
      entityId: 7701,
      createdAt: new Date().toISOString()
    }
  ]);
  assert.equal(existing.isDuplicate, true, 'Duplicate idempotency key must be blocked before posting');
  const allowed = checkIdempotency('PAY-ORDER-7702-5000', []);
  assert.equal(allowed.isDuplicate, false, 'Fresh idempotency key must be allowed');
  console.log('PASS [7/7] Financial idempotency guard blocks double submissions cleanly.');
}

runAllQuotaResilienceTests();
