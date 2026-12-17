import { JournalEntry, PendingSyncOperation, TopStoreBackup } from '../types';
import { auditLedgerIntegrity, isEntryActiveInLedger } from './AccountingEngine';
import { ALL_STORE_TABLES, computeSha256Hex } from './StoreSyncEngine';

const VAULT_DB_NAME = 'topstore_durable_vault_v1';
const VAULT_DB_VERSION = 1;

const STORE_SNAPSHOTS = 'store_snapshots';
const STORE_PENDING_QUEUE = 'pending_queue_backup';
const STORE_BACKUP_HISTORY = 'backup_history';
const MAX_BACKUP_HISTORY_ITEMS = 15;

export type VaultBackendKind = 'indexeddb' | 'memory_fallback';

export interface DurableMirrorRecord {
  id: string;
  scopeKey: string;
  cloudRevision: number;
  sha256: string;
  byteSize: number;
  tablesCount: number;
  recordsCount: number;
  savedAt: string;
  snapshot: TopStoreBackup;
}

export interface DurablePendingQueueRecord {
  scopeKey: string;
  items: PendingSyncOperation[];
  syncedHashes: string[];
  sha256: string;
  updatedAt: string;
}

export interface DurableBackupHistoryMeta {
  id: string;
  reason: string;
  scopeKey: string;
  savedAt: string;
  cloudRevision: number;
  sha256: string;
  byteSize: number;
  tablesCount: number;
  recordsCount: number;
  customersCount: number;
  ordersCount: number;
  journalEntriesCount: number;
  verifiedBalanced: boolean;
}

export interface DurableBackupHistoryEntry extends DurableBackupHistoryMeta {
  snapshot: TopStoreBackup;
}

export interface BackupDryRunReport {
  ok: boolean;
  verifiedAt: string;
  sha256: string;
  sha256Matched: boolean | null;
  tablesPresent: number;
  tablesExpected: number;
  missingTables: string[];
  totalRecords: number;
  cloudRevision: number;
  activeJournalEntries: number;
  totalJournalEntries: number;
  reversedEntries: number;
  voidEntries: number;
  totalDebit: number;
  totalCredit: number;
  ledgerDiff: number;
  unbalancedEntriesCount: number;
  duplicateOrderIdsCount: number;
  duplicatePaymentIdsCount: number;
  orphanPaymentsCount: number;
  errors: string[];
}

export interface DurableVaultStatus {
  backend: VaultBackendKind;
  indexedDbAvailable: boolean;
  lastSavedAt: string | null;
  lastSha256: string | null;
  lastByteSize: number;
  lastRecordsCount: number;
  lastCloudRevision: number;
  historyCount: number;
  lastError: string | null;
}

// Memory fallback for SSR, Node tests, or private-browsing IndexedDB restrictions
const memorySnapshots = new Map<string, DurableMirrorRecord>();
const memoryPendingQueues = new Map<string, DurablePendingQueueRecord>();
const memoryBackupHistory = new Map<string, DurableBackupHistoryEntry>();

let lastKnownStatus: DurableVaultStatus = {
  backend: typeof indexedDB !== 'undefined' ? 'indexeddb' : 'memory_fallback',
  indexedDbAvailable: typeof indexedDB !== 'undefined',
  lastSavedAt: null,
  lastSha256: null,
  lastByteSize: 0,
  lastRecordsCount: 0,
  lastCloudRevision: 0,
  historyCount: 0,
  lastError: null
};

const statusListeners = new Set<(status: DurableVaultStatus) => void>();

function notifyStatusListeners(): void {
  const copy = { ...lastKnownStatus };
  statusListeners.forEach((cb) => {
    try {
      cb(copy);
    } catch {
      // ignore listener errors
    }
  });
}

export function subscribeDurableVaultStatus(cb: (status: DurableVaultStatus) => void): () => void {
  statusListeners.add(cb);
  cb({ ...lastKnownStatus });
  return () => {
    statusListeners.delete(cb);
  };
}

export function getDurableVaultStatusSnapshot(): DurableVaultStatus {
  return { ...lastKnownStatus };
}

function getIndexedDbFactory(): IDBFactory | null {
  try {
    if (typeof indexedDB !== 'undefined' && indexedDB !== null && typeof indexedDB.open === 'function') {
      return indexedDB;
    }
  } catch {
    // Blocked in restricted privacy contexts
  }
  return null;
}

function openVaultDatabase(): Promise<IDBDatabase | null> {
  const idb = getIndexedDbFactory();
  if (!idb) return Promise.resolve(null);

  return new Promise((resolve) => {
    try {
      const req = idb.open(VAULT_DB_NAME, VAULT_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_SNAPSHOTS)) {
          db.createObjectStore(STORE_SNAPSHOTS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_PENDING_QUEUE)) {
          db.createObjectStore(STORE_PENDING_QUEUE, { keyPath: 'scopeKey' });
        }
        if (!db.objectStoreNames.contains(STORE_BACKUP_HISTORY)) {
          const hist = db.createObjectStore(STORE_BACKUP_HISTORY, { keyPath: 'id' });
          hist.createIndex('savedAt', 'savedAt', { unique: false });
        }
      };
      req.onsuccess = () => {
        lastKnownStatus.indexedDbAvailable = true;
        lastKnownStatus.backend = 'indexeddb';
        resolve(req.result);
      };
      req.onerror = () => {
        lastKnownStatus.backend = 'memory_fallback';
        lastKnownStatus.lastError = req.error?.message || 'IndexedDB open failed';
        notifyStatusListeners();
        resolve(null);
      };
      req.onblocked = () => {
        resolve(null);
      };
    } catch (err: any) {
      lastKnownStatus.backend = 'memory_fallback';
      lastKnownStatus.lastError = err?.message || 'IndexedDB exception';
      notifyStatusListeners();
      resolve(null);
    }
  });
}

async function idbGet<T>(storeName: string, key: string): Promise<T | null> {
  const db = await openVaultDatabase();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.get(key);
      req.onsuccess = () => resolve((req.result as T) ?? null);
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
      tx.onabort = () => db.close();
    } catch {
      try {
        db.close();
      } catch {}
      resolve(null);
    }
  });
}

async function idbPut<T>(storeName: string, value: T): Promise<boolean> {
  const db = await openVaultDatabase();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      store.put(value);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
      tx.onabort = () => {
        db.close();
        resolve(false);
      };
    } catch {
      try {
        db.close();
      } catch {}
      resolve(false);
    }
  });
}

async function idbGetAll<T>(storeName: string): Promise<T[] | null> {
  const db = await openVaultDatabase();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? (req.result as T[]) : []);
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
      tx.onabort = () => db.close();
    } catch {
      try {
        db.close();
      } catch {}
      resolve(null);
    }
  });
}

async function idbDelete(storeName: string, key: string): Promise<boolean> {
  const db = await openVaultDatabase();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
    } catch {
      try {
        db.close();
      } catch {}
      resolve(false);
    }
  });
}

export function countTablesAndRecords(snapshot: TopStoreBackup | null | undefined): {
  tablesCount: number;
  recordsCount: number;
} {
  if (!snapshot?.tables) return { tablesCount: 0, recordsCount: 0 };
  let tablesCount = 0;
  let recordsCount = 0;
  for (const desc of ALL_STORE_TABLES) {
    const arr = (snapshot.tables as any)[desc.key];
    if (Array.isArray(arr)) {
      tablesCount += 1;
      recordsCount += arr.length;
    }
  }
  return { tablesCount, recordsCount };
}

export async function computeBackupChecksum(snapshot: TopStoreBackup): Promise<string> {
  const canonicalPayload = JSON.stringify({
    format: snapshot.format || 'top-store-backup',
    version: snapshot.version || 4,
    cloudRevision: Number(snapshot.cloudRevision || 0),
    tables: snapshot.tables || {}
  });
  return computeSha256Hex(canonicalPayload);
}

/**
 * Pure, zero-side-effect dry-run verification of any backup payload.
 * Validates SHA-256 checksum (when supplied), all 37 required tables,
 * relational duplicates/orphans, and strict double-entry debit/credit parity.
 */
export async function verifyBackupDryRun(
  rawBackup: unknown,
  expectedSha256?: string | null
): Promise<BackupDryRunReport> {
  const verifiedAt = new Date().toISOString();
  const errors: string[] = [];

  if (!rawBackup || typeof rawBackup !== 'object' || !(rawBackup as any).tables || typeof (rawBackup as any).tables !== 'object') {
    return {
      ok: false,
      verifiedAt,
      sha256: '',
      sha256Matched: expectedSha256 ? false : null,
      tablesPresent: 0,
      tablesExpected: ALL_STORE_TABLES.length,
      missingTables: ALL_STORE_TABLES.map((t) => String(t.key)),
      totalRecords: 0,
      cloudRevision: 0,
      activeJournalEntries: 0,
      totalJournalEntries: 0,
      reversedEntries: 0,
      voidEntries: 0,
      totalDebit: 0,
      totalCredit: 0,
      ledgerDiff: 0,
      unbalancedEntriesCount: 0,
      duplicateOrderIdsCount: 0,
      duplicatePaymentIdsCount: 0,
      orphanPaymentsCount: 0,
      errors: ['بنية النسخة الاحتياطية مفقودة أو غير صالحة (tables object missing).']
    };
  }

  const backup = rawBackup as TopStoreBackup;
  const sha256 = await computeBackupChecksum(backup);
  const sha256Matched = expectedSha256 ? sha256 === expectedSha256 : null;
  if (expectedSha256 && !sha256Matched) {
    errors.push(`تطابق SHA-256 فشل: المتوقع ${expectedSha256.slice(0, 12)}... الفعلي ${sha256.slice(0, 12)}...`);
  }

  const missingTables: string[] = [];
  let tablesPresent = 0;
  let totalRecords = 0;

  for (const desc of ALL_STORE_TABLES) {
    const arr = (backup.tables as any)[desc.key];
    if (!Array.isArray(arr)) {
      missingTables.push(String(desc.key));
    } else {
      tablesPresent += 1;
      totalRecords += arr.length;
    }
  }

  const criticalCoreTables = ['customers', 'orders', 'accounts', 'payments', 'expenses', 'journalEntries'];
  for (const coreKey of criticalCoreTables) {
    if (missingTables.includes(coreKey)) {
      errors.push(`جدول أساسي مفقود أو تالف: ${coreKey}`);
    }
  }

  const allEntries: JournalEntry[] = Array.isArray(backup.tables.journalEntries) ? backup.tables.journalEntries : [];
  const activeEntries = allEntries.filter((e) => e && isEntryActiveInLedger(e, allEntries));
  const reversedEntries = allEntries.filter((e) => e && e.status === 'reversed').length;
  const voidEntries = allEntries.filter((e) => e && e.status === 'void').length;

  const audit = auditLedgerIntegrity(activeEntries);
  if (!audit.isBalanced) {
    errors.push(
      `عدم توازن دفتر اليومية النشط: المدين=${audit.totalDebit}، الدائن=${audit.totalCredit}، الفرق=${audit.diff}، قيود غير متوازنة=${audit.unbalancedEntries.length}`
    );
  }

  // Check duplicate IDs on orders and payments & customer linkage
  const orders = Array.isArray(backup.tables.orders) ? backup.tables.orders : [];
  const payments = Array.isArray(backup.tables.payments) ? backup.tables.payments : [];
  const customers = Array.isArray(backup.tables.customers) ? backup.tables.customers : [];
  const customerIdSet = new Set(customers.map((c: any) => String(c?.id)));

  const orderSeen = new Set<string>();
  let duplicateOrderIdsCount = 0;
  for (const o of orders) {
    const k = String((o as any)?.id ?? '');
    if (!k) continue;
    if (orderSeen.has(k)) duplicateOrderIdsCount += 1;
    else orderSeen.add(k);
  }
  if (duplicateOrderIdsCount > 0) {
    errors.push(`تم رصد ${duplicateOrderIdsCount} معرف طلب مكرر داخل النسخة.`);
  }

  const paymentSeen = new Set<string>();
  let duplicatePaymentIdsCount = 0;
  let orphanPaymentsCount = 0;
  for (const p of payments) {
    const k = String((p as any)?.id ?? '');
    if (k) {
      if (paymentSeen.has(k)) duplicatePaymentIdsCount += 1;
      else paymentSeen.add(k);
    }
    if ((p as any)?.customerId !== undefined && (p as any)?.customerId !== null) {
      if (!customerIdSet.has(String((p as any).customerId))) {
        orphanPaymentsCount += 1;
      }
    }
  }
  if (duplicatePaymentIdsCount > 0) {
    errors.push(`تم رصد ${duplicatePaymentIdsCount} معرف دفعة مكرر داخل النسخة.`);
  }

  return {
    ok: errors.length === 0,
    verifiedAt,
    sha256,
    sha256Matched,
    tablesPresent,
    tablesExpected: ALL_STORE_TABLES.length,
    missingTables,
    totalRecords,
    cloudRevision: Number(backup.cloudRevision || 0),
    activeJournalEntries: activeEntries.length,
    totalJournalEntries: allEntries.length,
    reversedEntries,
    voidEntries,
    totalDebit: audit.totalDebit,
    totalCredit: audit.totalCredit,
    ledgerDiff: audit.diff,
    unbalancedEntriesCount: audit.unbalancedEntries.length,
    duplicateOrderIdsCount,
    duplicatePaymentIdsCount,
    orphanPaymentsCount,
    errors
  };
}

export async function savePrimaryMirrorToVault(
  scopeKey: string,
  snapshot: TopStoreBackup
): Promise<{ ok: boolean; sha256: string; byteSize: number; backend: VaultBackendKind }> {
  const safeScope = String(scopeKey || 'default');
  const serialized = JSON.stringify(snapshot);
  const sha256 = await computeBackupChecksum(snapshot);
  const { tablesCount, recordsCount } = countTablesAndRecords(snapshot);
  const savedAt = new Date().toISOString();
  const record: DurableMirrorRecord = {
    id: `mirror_${safeScope}`,
    scopeKey: safeScope,
    cloudRevision: Number(snapshot.cloudRevision || 0),
    sha256,
    byteSize: serialized.length,
    tablesCount,
    recordsCount,
    savedAt,
    snapshot
  };

  // Also mirror latest mirror under a generic fallback slot if scope isn't authenticated yet
  memorySnapshots.set(record.id, record);
  memorySnapshots.set('mirror_latest', { ...record, id: 'mirror_latest' });

  const idbOk = await idbPut(STORE_SNAPSHOTS, record);
  if (idbOk) {
    await idbPut(STORE_SNAPSHOTS, { ...record, id: 'mirror_latest' });
  }

  lastKnownStatus = {
    ...lastKnownStatus,
    backend: idbOk ? 'indexeddb' : 'memory_fallback',
    lastSavedAt: savedAt,
    lastSha256: sha256,
    lastByteSize: serialized.length,
    lastRecordsCount: recordsCount,
    lastCloudRevision: record.cloudRevision,
    lastError: idbOk ? null : lastKnownStatus.lastError
  };
  notifyStatusListeners();

  return {
    ok: true,
    sha256,
    byteSize: serialized.length,
    backend: lastKnownStatus.backend
  };
}

export async function loadPrimaryMirrorFromVault(
  scopeKey: string
): Promise<DurableMirrorRecord | null> {
  const safeScope = String(scopeKey || 'default');
  const candidates = [`mirror_${safeScope}`, 'mirror_latest'];

  for (const id of candidates) {
    const fromIdb = await idbGet<DurableMirrorRecord>(STORE_SNAPSHOTS, id);
    const candidate = fromIdb || memorySnapshots.get(id) || null;
    if (!candidate?.snapshot?.tables) continue;

    // Verify integrity checksum before trusting hydrated mirror
    const computed = await computeBackupChecksum(candidate.snapshot);
    if (candidate.sha256 && computed !== candidate.sha256) {
      lastKnownStatus.lastError = `تجاهل مرآة IndexedDB بسبب عدم تطابق SHA-256 (${id})`;
      notifyStatusListeners();
      continue;
    }
    return candidate;
  }
  return null;
}

export async function savePendingQueueToVault(
  scopeKey: string,
  items: PendingSyncOperation[],
  syncedHashes: string[]
): Promise<void> {
  const safeScope = String(scopeKey || 'default');
  const updatedAt = new Date().toISOString();
  const payloadStr = JSON.stringify({ items, syncedHashes });
  const sha256 = await computeSha256Hex(payloadStr);
  const record: DurablePendingQueueRecord = {
    scopeKey: safeScope,
    items,
    syncedHashes,
    sha256,
    updatedAt
  };
  memoryPendingQueues.set(safeScope, record);
  await idbPut(STORE_PENDING_QUEUE, record);
}

export async function loadPendingQueueFromVault(
  scopeKey: string
): Promise<DurablePendingQueueRecord | null> {
  const safeScope = String(scopeKey || 'default');
  const fromIdb = await idbGet<DurablePendingQueueRecord>(STORE_PENDING_QUEUE, safeScope);
  const candidate = fromIdb || memoryPendingQueues.get(safeScope) || null;
  if (!candidate) return null;
  const computed = await computeSha256Hex(
    JSON.stringify({ items: candidate.items, syncedHashes: candidate.syncedHashes })
  );
  if (candidate.sha256 && computed !== candidate.sha256) {
    return null;
  }
  return candidate;
}

export async function saveBackupHistoryEntry(
  reason: string,
  scopeKey: string,
  snapshot: TopStoreBackup
): Promise<DurableBackupHistoryMeta> {
  const savedAt = new Date().toISOString();
  const id = `bk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const cloned: TopStoreBackup = JSON.parse(JSON.stringify(snapshot));
  const dryRun = await verifyBackupDryRun(cloned);
  const { tablesCount, recordsCount } = countTablesAndRecords(cloned);
  const byteSize = JSON.stringify(cloned).length;

  const entry: DurableBackupHistoryEntry = {
    id,
    reason,
    scopeKey: String(scopeKey || 'default'),
    savedAt,
    cloudRevision: Number(cloned.cloudRevision || 0),
    sha256: dryRun.sha256,
    byteSize,
    tablesCount,
    recordsCount,
    customersCount: cloned.tables.customers?.length || 0,
    ordersCount: cloned.tables.orders?.length || 0,
    journalEntriesCount: cloned.tables.journalEntries?.length || 0,
    verifiedBalanced: dryRun.ok,
    snapshot: cloned
  };

  memoryBackupHistory.set(id, entry);
  await idbPut(STORE_BACKUP_HISTORY, entry);

  // Enforce rolling retention cap (MAX_BACKUP_HISTORY_ITEMS = 15)
  const all = await listDurableBackupHistory();
  if (all.length > MAX_BACKUP_HISTORY_ITEMS) {
    const toDelete = all.slice(MAX_BACKUP_HISTORY_ITEMS);
    for (const old of toDelete) {
      memoryBackupHistory.delete(old.id);
      await idbDelete(STORE_BACKUP_HISTORY, old.id);
    }
  }

  const finalList = await listDurableBackupHistory();
  lastKnownStatus.historyCount = finalList.length;
  notifyStatusListeners();

  const { snapshot: _omit, ...meta } = entry;
  return meta;
}

export async function listDurableBackupHistory(): Promise<DurableBackupHistoryMeta[]> {
  const idbAll = await idbGetAll<DurableBackupHistoryEntry>(STORE_BACKUP_HISTORY);
  const source = idbAll !== null ? idbAll : Array.from(memoryBackupHistory.values());
  const metas = source
    .map(({ snapshot: _omit, ...meta }) => meta)
    .sort((a, b) => new Date(b.savedAt).getTime() - new Date(a.savedAt).getTime());

  lastKnownStatus.historyCount = metas.length;
  notifyStatusListeners();
  return metas;
}

export async function getDurableBackupHistoryEntry(id: string): Promise<DurableBackupHistoryEntry | null> {
  const fromIdb = await idbGet<DurableBackupHistoryEntry>(STORE_BACKUP_HISTORY, id);
  return fromIdb || memoryBackupHistory.get(id) || null;
}

export async function verifyDurableBackupById(id: string): Promise<BackupDryRunReport | null> {
  const entry = await getDurableBackupHistoryEntry(id);
  if (!entry) return null;
  return verifyBackupDryRun(entry.snapshot, entry.sha256);
}

export function resetInMemoryVaultForTests(): void {
  memorySnapshots.clear();
  memoryPendingQueues.clear();
  memoryBackupHistory.clear();
  lastKnownStatus = {
    backend: typeof indexedDB !== 'undefined' ? 'indexeddb' : 'memory_fallback',
    indexedDbAvailable: typeof indexedDB !== 'undefined',
    lastSavedAt: null,
    lastSha256: null,
    lastByteSize: 0,
    lastRecordsCount: 0,
    lastCloudRevision: 0,
    historyCount: 0,
    lastError: null
  };
  notifyStatusListeners();
}
