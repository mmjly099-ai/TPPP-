import { PendingOperationStatus, PendingSyncOperation, StoreDeltaOp } from '../types';
import { loadPendingQueueFromVault, savePendingQueueToVault } from './DurableVault';

const QUEUE_KEY_PREFIX = 'topstore_pending_ops_queue_v2_';
const SYNCED_HASHES_KEY_PREFIX = 'topstore_synced_op_hashes_v2_';
const MAX_SYNCED_HISTORY = 80;
const MAX_SYNCED_HASHES = 500;

export interface PendingQueueSummary {
  savedLocallyCount: number;
  pendingSyncCount: number;
  syncedCount: number;
  failedCount: number;
  activePendingCount: number;
}

function sanitizeScope(scopeKey: string): string {
  return String(scopeKey || 'default').replace(/[^a-zA-Z0-9_\-:]/g, '_').slice(0, 128) || 'default';
}

function generateUniqueOpId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `op_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  return `op_${Date.now()}_${rand}`;
}

export function deterministicStringHash(input: string): string {
  let h1 = 0xdeadbeef ^ input.length;
  let h2 = 0x41c6ce57 ^ input.length;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

const memoryQueues = new Map<string, PendingSyncOperation[]>();
const memorySyncedHashes = new Map<string, string[]>();
const queueListeners = new Set<(scopeKey: string, items: PendingSyncOperation[]) => void>();

export function loadPendingOperations(scopeKey: string): PendingSyncOperation[] {
  const safeScope = sanitizeScope(scopeKey);
  if (memoryQueues.has(safeScope)) {
    return memoryQueues.get(safeScope)!;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(`${QUEUE_KEY_PREFIX}${safeScope}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          memoryQueues.set(safeScope, parsed);
          return parsed;
        }
      }
    }
  } catch {
    // ignore storage read error
  }
  memoryQueues.set(safeScope, []);
  return [];
}

function persistPendingOperations(scopeKey: string, items: PendingSyncOperation[]): void {
  const safeScope = sanitizeScope(scopeKey);
  // Keep all unsynced/failed items, cap only completed synced history
  const unsynced = items.filter((op) => op.status !== 'synced');
  const synced = items
    .filter((op) => op.status === 'synced')
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
    .slice(0, MAX_SYNCED_HISTORY);
  const next = [...unsynced, ...synced];
  memoryQueues.set(safeScope, next);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`${QUEUE_KEY_PREFIX}${safeScope}`, JSON.stringify(next));
    }
  } catch {
    // ignore storage write errors (IndexedDB DurableVault below continues persisting)
  }
  const currentHashes = loadSyncedHashes(safeScope);
  void savePendingQueueToVault(safeScope, next, currentHashes);
  queueListeners.forEach((cb) => {
    try {
      cb(safeScope, next);
    } catch {
      // ignore listener errors
    }
  });
}

function loadSyncedHashes(scopeKey: string): string[] {
  const safeScope = sanitizeScope(scopeKey);
  if (memorySyncedHashes.has(safeScope)) {
    return memorySyncedHashes.get(safeScope)!;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(`${SYNCED_HASHES_KEY_PREFIX}${safeScope}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          memorySyncedHashes.set(safeScope, parsed);
          return parsed;
        }
      }
    }
  } catch {}
  memorySyncedHashes.set(safeScope, []);
  return [];
}

function recordSyncedHashes(scopeKey: string, hashes: string[]): void {
  if (hashes.length === 0) return;
  const safeScope = sanitizeScope(scopeKey);
  const existing = loadSyncedHashes(safeScope);
  const merged = Array.from(new Set([...existing, ...hashes])).slice(-MAX_SYNCED_HASHES);
  memorySyncedHashes.set(safeScope, merged);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`${SYNCED_HASHES_KEY_PREFIX}${safeScope}`, JSON.stringify(merged));
    }
  } catch {}
  void savePendingQueueToVault(safeScope, loadPendingOperations(safeScope), merged);
}

/**
 * Hydrates pending queue & synced-hashes from IndexedDB DurableVault when localStorage is empty/evicted.
 */
export async function hydratePendingQueueFromVault(scopeKey: string): Promise<PendingSyncOperation[]> {
  const safeScope = sanitizeScope(scopeKey);
  const localCurrent = loadPendingOperations(safeScope);
  const vaultRecord = await loadPendingQueueFromVault(safeScope);
  if (!vaultRecord) return localCurrent;

  const existingIds = new Set(localCurrent.map((op) => op.opId));
  const mergedOps = [...localCurrent];
  let changed = false;

  for (const op of vaultRecord.items || []) {
    if (!op?.opId || existingIds.has(op.opId)) continue;
    mergedOps.push(op);
    existingIds.add(op.opId);
    changed = true;
  }

  const localHashes = loadSyncedHashes(safeScope);
  const mergedHashes = Array.from(new Set([...localHashes, ...(vaultRecord.syncedHashes || [])])).slice(-MAX_SYNCED_HASHES);
  if (mergedHashes.length !== localHashes.length) {
    memorySyncedHashes.set(safeScope, mergedHashes);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(`${SYNCED_HASHES_KEY_PREFIX}${safeScope}`, JSON.stringify(mergedHashes));
      }
    } catch {}
  }

  if (changed) {
    memoryQueues.set(safeScope, mergedOps);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(`${QUEUE_KEY_PREFIX}${safeScope}`, JSON.stringify(mergedOps));
      }
    } catch {}
    queueListeners.forEach((cb) => {
      try {
        cb(safeScope, mergedOps);
      } catch {}
    });
  }
  return mergedOps;
}

export function subscribePendingQueue(
  scopeKey: string,
  cb: (items: PendingSyncOperation[]) => void
): () => void {
  const safeScope = sanitizeScope(scopeKey);
  const handler = (changedScope: string, items: PendingSyncOperation[]) => {
    if (changedScope === safeScope) {
      cb(items);
    }
  };
  queueListeners.add(handler);
  cb(loadPendingOperations(safeScope));
  return () => {
    queueListeners.delete(handler);
  };
}

export function getQueueSummary(items: PendingSyncOperation[]): PendingQueueSummary {
  let savedLocallyCount = 0;
  let pendingSyncCount = 0;
  let syncedCount = 0;
  let failedCount = 0;
  for (const op of items) {
    if (op.status === 'saved_locally') savedLocallyCount += 1;
    else if (op.status === 'pending_sync') pendingSyncCount += 1;
    else if (op.status === 'synced') syncedCount += 1;
    else if (op.status === 'failed') failedCount += 1;
  }
  return {
    savedLocallyCount,
    pendingSyncCount,
    syncedCount,
    failedCount,
    activePendingCount: savedLocallyCount + pendingSyncCount + failedCount
  };
}

/**
 * Enqueues incremental delta operations into the Pending Operations Queue:
 * - Skips duplicates matching already-confirmed synced hashes
 * - Coalesces repeated mutations to the same (table, recordId) before transmission
 */
export function enqueueDeltaOperations(
  scopeKey: string,
  ops: StoreDeltaOp[],
  initialStatus: PendingOperationStatus = 'saved_locally'
): { added: number; coalesced: number; skippedDuplicates: number; queue: PendingSyncOperation[] } {
  const safeScope = sanitizeScope(scopeKey);
  const current = [...loadPendingOperations(safeScope)];
  const syncedHashes = new Set(loadSyncedHashes(safeScope));

  let added = 0;
  let coalesced = 0;
  let skippedDuplicates = 0;
  const nowIso = new Date().toISOString();

  for (const op of ops) {
    const payloadStr = JSON.stringify({
      table: op.table,
      opType: op.opType,
      recordId: String(op.recordId),
      changedFields: op.changedFields || null,
      record: op.record || null
    });
    const payloadHash = deterministicStringHash(payloadStr);

    if (syncedHashes.has(payloadHash)) {
      skippedDuplicates += 1;
      continue;
    }

    // Coalesce with any non-synced operation targeting the exact same (table, recordId)
    const existingIdx = current.findIndex(
      (item) =>
        item.status !== 'synced' &&
        item.table === op.table &&
        String(item.recordId) === String(op.recordId)
    );

    if (existingIdx >= 0) {
      const existing = current[existingIdx];
      if (existing.payloadHash === payloadHash) {
        skippedDuplicates += 1;
        continue;
      }

      if (existing.opType === 'create' && op.opType === 'delete') {
        // Local create followed by local delete before ever syncing -> cancel cleanly
        current.splice(existingIdx, 1);
        coalesced += 1;
        continue;
      }

      if (existing.opType === 'create' && op.opType === 'update') {
        const mergedRecord = { ...(existing.record || {}), ...(op.changedFields || {}) };
        const mergedHash = deterministicStringHash(
          JSON.stringify({ table: op.table, opType: 'create', recordId: String(op.recordId), changedFields: null, record: mergedRecord })
        );
        current[existingIdx] = {
          ...existing,
          record: mergedRecord,
          recordLabel: op.recordLabel || existing.recordLabel,
          payloadHash: mergedHash,
          status: initialStatus,
          updatedAt: nowIso,
          lastError: null
        };
        coalesced += 1;
        continue;
      }

      if (existing.opType === 'update' && op.opType === 'update') {
        const mergedFields = { ...(existing.changedFields || {}), ...(op.changedFields || {}) };
        const mergedHash = deterministicStringHash(
          JSON.stringify({ table: op.table, opType: 'update', recordId: String(op.recordId), changedFields: mergedFields, record: null })
        );
        current[existingIdx] = {
          ...existing,
          changedFields: mergedFields,
          recordLabel: op.recordLabel || existing.recordLabel,
          payloadHash: mergedHash,
          status: initialStatus,
          updatedAt: nowIso,
          lastError: null
        };
        coalesced += 1;
        continue;
      }

      // Otherwise replace existing unsynced op (e.g. update followed by delete)
      current[existingIdx] = {
        ...existing,
        opType: op.opType,
        changedFields: op.changedFields,
        record: op.record,
        recordLabel: op.recordLabel || existing.recordLabel,
        payloadHash,
        status: initialStatus,
        updatedAt: nowIso,
        lastError: null
      };
      coalesced += 1;
      continue;
    }

    current.push({
      opId: generateUniqueOpId(),
      scopeKey: safeScope,
      table: op.table,
      tableLabel: op.tableLabel || op.table,
      opType: op.opType,
      recordId: op.recordId,
      recordLabel: op.recordLabel || String(op.recordId),
      changedFields: op.changedFields,
      record: op.record,
      payloadHash,
      status: initialStatus,
      retryCount: 0,
      lastError: null,
      createdAt: op.timestamp || nowIso,
      updatedAt: nowIso,
      syncedAt: null
    });
    added += 1;
  }

  persistPendingOperations(safeScope, current);
  return { added, coalesced, skippedDuplicates, queue: loadPendingOperations(safeScope) };
}

export function markOperationsStatus(
  scopeKey: string,
  opIds: string[],
  status: PendingOperationStatus,
  options?: { lastError?: string | null; incrementRetry?: boolean }
): PendingSyncOperation[] {
  if (opIds.length === 0) return loadPendingOperations(scopeKey);
  const safeScope = sanitizeScope(scopeKey);
  const idSet = new Set(opIds);
  const nowIso = new Date().toISOString();
  const confirmedHashes: string[] = [];

  const updated = loadPendingOperations(safeScope).map((op) => {
    if (!idSet.has(op.opId)) return op;
    if (status === 'synced') {
      confirmedHashes.push(op.payloadHash);
    }
    return {
      ...op,
      status,
      retryCount: options?.incrementRetry ? op.retryCount + 1 : op.retryCount,
      lastError: options?.lastError !== undefined ? options.lastError : status === 'synced' ? null : op.lastError,
      updatedAt: nowIso,
      syncedAt: status === 'synced' ? nowIso : op.syncedAt
    };
  });

  if (confirmedHashes.length > 0) {
    recordSyncedHashes(safeScope, confirmedHashes);
  }
  persistPendingOperations(safeScope, updated);
  return loadPendingOperations(safeScope);
}

export function getUnsyncedOperations(scopeKey: string): PendingSyncOperation[] {
  return loadPendingOperations(scopeKey).filter((op) => op.status !== 'synced');
}

export function retryFailedOperations(scopeKey: string): PendingSyncOperation[] {
  const safeScope = sanitizeScope(scopeKey);
  const failedIds = loadPendingOperations(safeScope)
    .filter((op) => op.status === 'failed')
    .map((op) => op.opId);
  return markOperationsStatus(safeScope, failedIds, 'pending_sync', { lastError: null });
}

export function clearPendingScopeQueue(scopeKey: string): void {
  const safeScope = sanitizeScope(scopeKey);
  memoryQueues.set(safeScope, []);
  memorySyncedHashes.set(safeScope, []);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(`${QUEUE_KEY_PREFIX}${safeScope}`);
      localStorage.removeItem(`${SYNCED_HASHES_KEY_PREFIX}${safeScope}`);
    }
  } catch {}
  void savePendingQueueToVault(safeScope, [], []);
  queueListeners.forEach((cb) => {
    try {
      cb(safeScope, []);
    } catch {}
  });
}
