import {
  TopStoreBackup,
  SyncTombstone,
  SyncConflictRecord,
  StoreDeltaOp
} from '../types';

export type StoreTableKey = keyof TopStoreBackup['tables'];

export interface TableDescriptor {
  key: StoreTableKey;
  label: string;
  idField: string;
  appendOnly?: boolean;
  keyByField?: string;
}

export const ALL_STORE_TABLES: TableDescriptor[] = [
  { key: 'appSettings', label: 'إعدادات النظام', idField: 'id', keyByField: 'settingKey' },
  { key: 'customers', label: 'العملاء', idField: 'id' },
  { key: 'orders', label: 'الطلبات', idField: 'id' },
  { key: 'accounts', label: 'الصناديق والمحافظ', idField: 'id' },
  { key: 'paymentMethods', label: 'طرق الدفع', idField: 'id' },
  { key: 'payments', label: 'الدفعات والسندات', idField: 'id' },
  { key: 'purchaseBatches', label: 'دفعات الشراء', idField: 'id' },
  { key: 'purchaseBatchOrders', label: 'طلبات دفعات الشراء', idField: 'id' },
  { key: 'shipments', label: 'الشحنات', idField: 'id' },
  { key: 'shipmentItems', label: 'تفاصيل الشحنات', idField: 'id' },
  { key: 'financialTransactions', label: 'الحركات المالية', idField: 'id' },
  { key: 'journalEntries', label: 'قيود اليومية', idField: 'id' },
  { key: 'journalLines', label: 'بنود قيود اليومية', idField: 'id' },
  { key: 'expenses', label: 'المصاريف', idField: 'id' },
  { key: 'marketingCampaigns', label: 'الحملات التسويقية', idField: 'id' },
  { key: 'marketingChannels', label: 'القنوات التسويقية', idField: 'id' },
  { key: 'discountCodes', label: 'أكواد الخصم', idField: 'id' },
  { key: 'marketingBudgets', label: 'ميزانيات التسويق', idField: 'id' },
  { key: 'referrals', label: 'الإحالات', idField: 'id' },
  { key: 'returns', label: 'المرتجعات', idField: 'id' },
  { key: 'auditLogs', label: 'سجل التدقيق', idField: 'id', appendOnly: true },
  { key: 'assistantLogs', label: 'سجل المساعد الذكي', idField: 'id', appendOnly: true },
  { key: 'owners', label: 'الشركاء ورأس المال', idField: 'id' },
  { key: 'equityTransactions', label: 'حركات حقوق الملكية', idField: 'id' },
  { key: 'liabilities', label: 'الالتزامات', idField: 'id' },
  { key: 'otherReceivables', label: 'الذمم والسلف الأخرى', idField: 'id' },
  { key: 'installmentPlans', label: 'خطط الأقساط', idField: 'id' },
  { key: 'couriers', label: 'الموصلين', idField: 'id' },
  { key: 'deliveryTrips', label: 'رحلات التوصيل', idField: 'id' },
  { key: 'deliveryOrders', label: 'طلبات التوصيل', idField: 'id' },
  { key: 'courierSettlements', label: 'تسويات الموصلين', idField: 'id' },
  { key: 'deliveryCashCollections', label: 'تحصيلات الموصلين النقدية', idField: 'id' },
  { key: 'workers', label: 'العمال', idField: 'id' },
  { key: 'chartAccounts', label: 'شجرة الحسابات', idField: 'id' },
  { key: 'fiscalPeriods', label: 'الفترات المحاسبية', idField: 'id' },
  { key: 'fiscalYears', label: 'السنوات المالية', idField: 'id' },
  { key: 'idempotencyRecords', label: 'سجل منع التكرار', idField: 'key', appendOnly: true }
];

const SYNC_META_KEYS = new Set(['_syncRev', '_updatedAt', '_deviceId']);

export async function computeSha256Hex(input: string): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    try {
      const encoded = new TextEncoder().encode(input);
      const buf = await crypto.subtle.digest('SHA-256', encoded);
      return Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    } catch {
      // fallback below
    }
  }
  // Deterministic FNV-1a 64-bit style fallback for restricted environments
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

function stableNormalize(val: any): any {
  if (val === null || val === undefined) return val;
  if (Array.isArray(val)) return val.map(stableNormalize);
  if (typeof val === 'object') {
    const out: Record<string, any> = {};
    const keys = Object.keys(val)
      .filter((k) => !SYNC_META_KEYS.has(k) && val[k] !== undefined)
      .sort();
    for (const k of keys) {
      out[k] = stableNormalize(val[k]);
    }
    return out;
  }
  return val;
}

export function recordsEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(stableNormalize(a)) === JSON.stringify(stableNormalize(b));
}

function getRecordIdentity(rec: any, desc: TableDescriptor): string | null {
  if (!rec || typeof rec !== 'object') return null;
  if (desc.keyByField && rec[desc.keyByField] !== undefined && rec[desc.keyByField] !== null) {
    return `${desc.keyByField}:${String(rec[desc.keyByField])}`;
  }
  const raw = rec[desc.idField];
  if (raw === undefined || raw === null) return null;
  return String(raw);
}

function describeRecord(table: StoreTableKey, rec: any): string {
  if (!rec) return String(table);
  return String(
    rec.name ||
      rec.orderNumber ||
      rec.paymentNumber ||
      rec.receiptNumber ||
      rec.expenseNumber ||
      rec.entryNumber ||
      rec.shipmentNumber ||
      rec.batchNumber ||
      rec.settingKey ||
      rec.description ||
      rec.title ||
      rec.id ||
      table
  ).slice(0, 80);
}

export function stampLocalMutations(
  prevState: TopStoreBackup | null,
  nextState: TopStoreBackup,
  deviceId: string
): TopStoreBackup {
  const nowIso = new Date().toISOString();
  const nextTables: any = { ...nextState.tables };
  const prevTables: any = prevState?.tables || {};
  const addedTombstones: SyncTombstone[] = [];

  for (const desc of ALL_STORE_TABLES) {
    const prevRows = Array.isArray(prevTables[desc.key]) ? prevTables[desc.key] : [];
    const nextRows = Array.isArray(nextTables[desc.key]) ? nextTables[desc.key] : [];

    const prevMap = new Map<string, any>();
    for (const row of prevRows) {
      const k = getRecordIdentity(row, desc);
      if (k !== null) prevMap.set(k, row);
    }

    const nextIds = new Set<string>();
    const stampedRows = nextRows.map((row: any) => {
      const k = getRecordIdentity(row, desc);
      if (k === null) return row;
      nextIds.add(k);
      const prevRow = prevMap.get(k);
      if (!prevRow || !recordsEqual(prevRow, row)) {
        return {
          ...row,
          _syncRev: Number(prevRow?._syncRev || row?._syncRev || 0) + 1,
          _updatedAt: nowIso,
          _deviceId: deviceId
        };
      }
      return row;
    });

    // Track explicit deletions as tombstones for 3-way merge across devices
    if (!desc.appendOnly && prevRows.length > 0) {
      for (const prevRow of prevRows) {
        const k = getRecordIdentity(prevRow, desc);
        if (k !== null && !nextIds.has(k)) {
          const rawId = prevRow[desc.idField];
          if (rawId !== undefined && rawId !== null) {
            addedTombstones.push({
              table: desc.key,
              recordId: rawId,
              deletedAt: nowIso,
              deletedByDeviceId: deviceId
            });
          }
        }
      }
    }

    nextTables[desc.key] = stampedRows;
  }

  // Merge tombstones and prune entries older than 90 days
  const cutoffMs = Date.now() - 90 * 24 * 60 * 60 * 1000;
  const tombstoneMap = new Map<string, SyncTombstone>();
  const existingTombstones = Array.isArray(nextState.syncTombstones)
    ? nextState.syncTombstones
    : Array.isArray(prevState?.syncTombstones)
    ? prevState!.syncTombstones!
    : [];

  for (const t of [...existingTombstones, ...addedTombstones]) {
    if (!t || !t.table || t.recordId === undefined) continue;
    if (t.deletedAt && new Date(t.deletedAt).getTime() < cutoffMs) continue;
    const key = `${t.table}::${String(t.recordId)}`;
    const prevT = tombstoneMap.get(key);
    if (!prevT || t.deletedAt >= prevT.deletedAt) {
      tombstoneMap.set(key, t);
    }
  }

  // Remove tombstone if a record with that key exists in nextTables
  for (const desc of ALL_STORE_TABLES) {
    const rows = Array.isArray(nextTables[desc.key]) ? nextTables[desc.key] : [];
    for (const r of rows) {
      const rawId = r?.[desc.idField];
      if (rawId !== undefined && rawId !== null) {
        const tk = `${desc.key}::${String(rawId)}`;
        const existingT = tombstoneMap.get(tk);
        if (existingT && (!r._updatedAt || r._updatedAt > existingT.deletedAt)) {
          tombstoneMap.delete(tk);
        }
      }
    }
  }

  return {
    ...nextState,
    lastModifiedByDeviceId: deviceId,
    syncTombstones: Array.from(tombstoneMap.values()),
    tables: nextTables
  };
}

function generateFreshNumericId(usedIds: Set<number>): number {
  let candidate = Date.now() * 100 + Math.floor(Math.random() * 100);
  while (usedIds.has(candidate)) {
    candidate += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

function remapForeignKeysInTables(
  tables: any,
  remapped: {
    customers: Map<number, number>;
    orders: Map<number, number>;
    payments: Map<number, number>;
    expenses: Map<number, number>;
    journalEntries: Map<number, number>;
    shipments: Map<number, number>;
    purchaseBatches: Map<number, number>;
  }
) {
  const hasAny =
    remapped.customers.size > 0 ||
    remapped.orders.size > 0 ||
    remapped.payments.size > 0 ||
    remapped.expenses.size > 0 ||
    remapped.journalEntries.size > 0 ||
    remapped.shipments.size > 0 ||
    remapped.purchaseBatches.size > 0;
  if (!hasAny) return tables;

  const out = { ...tables };
  if (Array.isArray(out.orders)) {
    out.orders = out.orders.map((o: any) => ({
      ...o,
      customerId: remapped.customers.get(Number(o.customerId)) ?? o.customerId,
      shipmentId: o.shipmentId ? remapped.shipments.get(Number(o.shipmentId)) ?? o.shipmentId : o.shipmentId,
      purchaseBatchId: o.purchaseBatchId
        ? remapped.purchaseBatches.get(Number(o.purchaseBatchId)) ?? o.purchaseBatchId
        : o.purchaseBatchId
    }));
  }
  if (Array.isArray(out.payments)) {
    out.payments = out.payments.map((p: any) => ({
      ...p,
      customerId: remapped.customers.get(Number(p.customerId)) ?? p.customerId,
      orderId: p.orderId ? remapped.orders.get(Number(p.orderId)) ?? p.orderId : p.orderId
    }));
  }
  if (Array.isArray(out.financialTransactions)) {
    out.financialTransactions = out.financialTransactions.map((t: any) => ({
      ...t,
      customerId: t.customerId ? remapped.customers.get(Number(t.customerId)) ?? t.customerId : t.customerId,
      orderId: t.orderId ? remapped.orders.get(Number(t.orderId)) ?? t.orderId : t.orderId,
      paymentId: t.paymentId ? remapped.payments.get(Number(t.paymentId)) ?? t.paymentId : t.paymentId,
      expenseId: t.expenseId ? remapped.expenses.get(Number(t.expenseId)) ?? t.expenseId : t.expenseId,
      purchaseBatchId: t.purchaseBatchId
        ? remapped.purchaseBatches.get(Number(t.purchaseBatchId)) ?? t.purchaseBatchId
        : t.purchaseBatchId
    }));
  }
  if (Array.isArray(out.journalEntries)) {
    out.journalEntries = out.journalEntries.map((je: any) => {
      let nextSourceId = je.sourceId;
      if (je.sourceType === 'order' && je.sourceId != null) {
        nextSourceId = remapped.orders.get(Number(je.sourceId)) ?? je.sourceId;
      } else if (je.sourceType === 'payment' && je.sourceId != null) {
        nextSourceId = remapped.payments.get(Number(je.sourceId)) ?? je.sourceId;
      } else if (je.sourceType === 'expense' && je.sourceId != null) {
        nextSourceId = remapped.expenses.get(Number(je.sourceId)) ?? je.sourceId;
      } else if (je.sourceType === 'purchase_batch' && je.sourceId != null) {
        nextSourceId = remapped.purchaseBatches.get(Number(je.sourceId)) ?? je.sourceId;
      }
      return {
        ...je,
        sourceId: nextSourceId
      };
    });
  }
  if (Array.isArray(out.journalLines)) {
    out.journalLines = out.journalLines.map((jl: any) => ({
      ...jl,
      journalEntryId: remapped.journalEntries.get(Number(jl.journalEntryId)) ?? jl.journalEntryId
    }));
  }
  return out;
}

function tryThreeWayFieldMerge(
  baseRec: any,
  localRec: any,
  remoteRec: any
): { ok: boolean; merged: any; conflictingFields: string[] } {
  const keys = new Set([
    ...Object.keys(baseRec || {}),
    ...Object.keys(localRec || {}),
    ...Object.keys(remoteRec || {})
  ]);
  const merged: Record<string, any> = { ...remoteRec };
  const conflictingFields: string[] = [];

  for (const key of keys) {
    if (SYNC_META_KEYS.has(key)) continue;
    const bVal = baseRec?.[key];
    const lVal = localRec?.[key];
    const rVal = remoteRec?.[key];

    const lChanged = JSON.stringify(stableNormalize(lVal)) !== JSON.stringify(stableNormalize(bVal));
    const rChanged = JSON.stringify(stableNormalize(rVal)) !== JSON.stringify(stableNormalize(bVal));

    if (lChanged && !rChanged) {
      merged[key] = lVal;
    } else if (!lChanged && rChanged) {
      merged[key] = rVal;
    } else if (lChanged && rChanged) {
      if (JSON.stringify(stableNormalize(lVal)) === JSON.stringify(stableNormalize(rVal))) {
        merged[key] = rVal;
      } else {
        conflictingFields.push(key);
      }
    }
  }

  return {
    ok: conflictingFields.length === 0,
    merged,
    conflictingFields
  };
}

export interface ThreeWayMergeResult {
  mergedState: TopStoreBackup;
  newConflicts: SyncConflictRecord[];
  localChangesKept: number;
  remoteChangesKept: number;
  hadLocalAdditionsOrEdits: boolean;
}

/**
 * Deterministic 3-Way Merge Engine across ALL 37 Top Store tables.
 * Preserves non-conflicting concurrent edits from multiple devices,
 * resolves numeric ID collisions cleanly, honors tombstones, and
 * records true concurrent conflicts without silent data loss.
 */
export function mergeStoreStatesThreeWay(
  base: TopStoreBackup | null,
  local: TopStoreBackup,
  remote: TopStoreBackup,
  localDeviceId: string
): ThreeWayMergeResult {
  const effectiveBaseTables: any = base?.tables || {};
  const localTables: any = local?.tables || {};
  const remoteTables: any = remote?.tables || {};
  const mergedTables: any = {};

  // Build tombstone lookups
  const localTombstones = new Map<string, SyncTombstone>();
  const remoteTombstones = new Map<string, SyncTombstone>();
  (local.syncTombstones || []).forEach((t) => localTombstones.set(`${t.table}::${String(t.recordId)}`, t));
  (remote.syncTombstones || []).forEach((t) => remoteTombstones.set(`${t.table}::${String(t.recordId)}`, t));

  const newConflicts: SyncConflictRecord[] = [];
  let localChangesKept = 0;
  let remoteChangesKept = 0;

  // Prepare local-only ID collision remapping across relational tables
  const remappedIds = {
    customers: new Map<number, number>(),
    orders: new Map<number, number>(),
    payments: new Map<number, number>(),
    expenses: new Map<number, number>(),
    journalEntries: new Map<number, number>(),
    shipments: new Map<number, number>(),
    purchaseBatches: new Map<number, number>()
  };
  const localAdditionAdjustedTables: Record<string, any[]> = {};

  // Pre-pass for ID collisions on newly added records when base exists or differs
  for (const desc of ALL_STORE_TABLES) {
    if (desc.appendOnly || desc.keyByField) continue;
    const bArr = Array.isArray(effectiveBaseTables[desc.key]) ? effectiveBaseTables[desc.key] : [];
    const lArr = Array.isArray(localTables[desc.key]) ? localTables[desc.key] : [];
    const rArr = Array.isArray(remoteTables[desc.key]) ? remoteTables[desc.key] : [];

    const bIds = new Set(bArr.map((x: any) => String(x?.[desc.idField])));
    const rMap = new Map<string, any>();
    const usedNumIds = new Set<number>();
    rArr.forEach((x: any) => {
      const k = String(x?.[desc.idField]);
      rMap.set(k, x);
      const n = Number(x?.[desc.idField]);
      if (Number.isFinite(n)) usedNumIds.add(n);
    });
    lArr.forEach((x: any) => {
      const n = Number(x?.[desc.idField]);
      if (Number.isFinite(n)) usedNumIds.add(n);
    });

    localAdditionAdjustedTables[desc.key] = lArr.map((lRec: any) => {
      const idStr = String(lRec?.[desc.idField]);
      const rRec = rMap.get(idStr);
      // True distinct new addition created on two devices with colliding Date.now() ID
      if (rRec && !bIds.has(idStr) && !recordsEqual(lRec, rRec) && typeof lRec[desc.idField] === 'number') {
        const oldNum = Number(lRec[desc.idField]);
        // Only treat as collision if semantic natural keys differ (e.g., different orderNumber / paymentNumber / name)
        const sameNaturalKey =
          (lRec.orderNumber && rRec.orderNumber && String(lRec.orderNumber) === String(rRec.orderNumber)) ||
          (lRec.paymentNumber && rRec.paymentNumber && String(lRec.paymentNumber) === String(rRec.paymentNumber)) ||
          (lRec.entryNumber && rRec.entryNumber && String(lRec.entryNumber) === String(rRec.entryNumber)) ||
          (lRec.code && rRec.code && String(lRec.code) === String(rRec.code));
        if (!sameNaturalKey) {
          const newId = generateFreshNumericId(usedNumIds);
          if (desc.key in remappedIds) {
            (remappedIds as any)[desc.key].set(oldNum, newId);
          }
          return { ...lRec, [desc.idField]: newId };
        }
      }
      return lRec;
    });
  }

  const adjustedLocalTables = remapForeignKeysInTables(
    { ...localTables, ...localAdditionAdjustedTables },
    remappedIds
  );

  for (const desc of ALL_STORE_TABLES) {
    const bArr = Array.isArray(effectiveBaseTables[desc.key]) ? effectiveBaseTables[desc.key] : [];
    const lArr = Array.isArray(adjustedLocalTables[desc.key]) ? adjustedLocalTables[desc.key] : [];
    const rArr = Array.isArray(remoteTables[desc.key]) ? remoteTables[desc.key] : [];

    // Append-only tables (auditLogs, assistantLogs, idempotencyRecords): union + dedupe
    if (desc.appendOnly) {
      const unionMap = new Map<string, any>();
      for (const rec of rArr) {
        const k = getRecordIdentity(rec, desc);
        if (k) unionMap.set(k, rec);
      }
      for (const rec of lArr) {
        const k = getRecordIdentity(rec, desc);
        if (k && !unionMap.has(k)) {
          unionMap.set(k, rec);
          localChangesKept += 1;
        }
      }
      mergedTables[desc.key] = Array.from(unionMap.values());
      continue;
    }

    const bMap = new Map<string, any>();
    const lMap = new Map<string, any>();
    const rMap = new Map<string, any>();

    bArr.forEach((x: any) => {
      const k = getRecordIdentity(x, desc);
      if (k !== null) bMap.set(k, x);
    });
    lArr.forEach((x: any) => {
      const k = getRecordIdentity(x, desc);
      if (k !== null) lMap.set(k, x);
    });
    rArr.forEach((x: any) => {
      const k = getRecordIdentity(x, desc);
      if (k !== null) rMap.set(k, x);
    });

    const allKeys = new Set<string>([...rMap.keys(), ...lMap.keys()]);
    const outList: any[] = [];

    for (const k of allKeys) {
      const bRec = bMap.get(k);
      const lRec = lMap.get(k);
      const rRec = rMap.get(k);

      const rawId = (rRec || lRec || bRec)?.[desc.idField];
      const tombKey = `${desc.key}::${String(rawId)}`;
      const lTomb = localTombstones.get(tombKey);
      const rTomb = remoteTombstones.get(tombKey);

      if (lRec && rRec) {
        if (recordsEqual(lRec, rRec)) {
          // Equal semantic content — keep remote with newer sync metadata
          outList.push(rRec);
          continue;
        }

        if (bRec) {
          const lChanged = !recordsEqual(lRec, bRec);
          const rChanged = !recordsEqual(rRec, bRec);

          if (lChanged && !rChanged) {
            outList.push(lRec);
            localChangesKept += 1;
          } else if (!lChanged && rChanged) {
            outList.push(rRec);
            remoteChangesKept += 1;
          } else if (lChanged && rChanged) {
            // Try non-overlapping field-level 3-way merge first
            const fieldMerge = tryThreeWayFieldMerge(bRec, lRec, rRec);
            if (fieldMerge.ok) {
              outList.push({
                ...fieldMerge.merged,
                _syncRev: Math.max(Number(lRec._syncRev || 0), Number(rRec._syncRev || 0)) + 1,
                _updatedAt: new Date().toISOString(),
                _deviceId: localDeviceId
              });
              localChangesKept += 1;
              remoteChangesKept += 1;
            } else {
              // True conflict on same fields! Keep remote active and record conflict with both versions
              outList.push(rRec);
              newConflicts.push({
                id: `conflict_${desc.key}_${String(rawId)}_${Date.now()}`,
                table: desc.key,
                tableLabel: desc.label,
                recordId: rawId ?? k,
                recordLabel: describeRecord(desc.key, lRec),
                conflictType: 'concurrent_edit',
                baseRecord: bRec,
                localRecord: lRec,
                remoteRecord: rRec,
                localDeviceId,
                remoteDeviceId: String(rRec._deviceId || remote.lastModifiedByDeviceId || 'cloud'),
                detectedAt: new Date().toISOString(),
                status: 'pending'
              });
            }
          } else {
            outList.push(rRec);
          }
        } else {
          // No base record, both local & remote differ
          if (desc.key === 'appSettings' || desc.key === 'chartAccounts' || desc.key === 'fiscalPeriods' || desc.key === 'fiscalYears') {
            // System configuration tables: remote cloud wins on initial bootstrap without conflict noise
            outList.push(rRec);
          } else {
            // Check timestamp if available
            const lTime = lRec._updatedAt ? new Date(lRec._updatedAt).getTime() : 0;
            const rTime = rRec._updatedAt ? new Date(rRec._updatedAt).getTime() : 0;
            if (lTime > 0 && rTime === 0) {
              outList.push(lRec);
              localChangesKept += 1;
            } else {
              outList.push(rRec);
              if (lTime > 0 && rTime > 0 && lRec._deviceId && rRec._deviceId && lRec._deviceId !== rRec._deviceId) {
                newConflicts.push({
                  id: `conflict_${desc.key}_${String(rawId)}_${Date.now()}`,
                  table: desc.key,
                  tableLabel: desc.label,
                  recordId: rawId ?? k,
                  recordLabel: describeRecord(desc.key, lRec),
                  conflictType: 'concurrent_edit',
                  baseRecord: null,
                  localRecord: lRec,
                  remoteRecord: rRec,
                  localDeviceId,
                  remoteDeviceId: String(rRec._deviceId || 'cloud'),
                  detectedAt: new Date().toISOString(),
                  status: 'pending'
                });
              }
            }
          }
        }
      } else if (lRec && !rRec) {
        // Exists locally only
        if (rTomb) {
          // Remote deleted it; did local modify it after base?
          if (bRec && !recordsEqual(lRec, bRec)) {
            // Edit vs Delete conflict -> keep local record safely & log conflict
            outList.push(lRec);
            newConflicts.push({
              id: `conflict_del_${desc.key}_${String(rawId)}_${Date.now()}`,
              table: desc.key,
              tableLabel: desc.label,
              recordId: rawId ?? k,
              recordLabel: describeRecord(desc.key, lRec),
              conflictType: 'edit_vs_delete',
              baseRecord: bRec,
              localRecord: lRec,
              remoteRecord: null,
              localDeviceId,
              remoteDeviceId: rTomb.deletedByDeviceId || 'cloud',
              detectedAt: new Date().toISOString(),
              status: 'pending'
            });
          } else {
            // Remote deleted cleanly and local didn't edit -> honor remote delete
            remoteChangesKept += 1;
          }
        } else if (bRec) {
          // Was in base, not in remote (deleted remotely without tombstone) -> honor remote delete unless locally modified
          if (!recordsEqual(lRec, bRec)) {
            outList.push(lRec);
            localChangesKept += 1;
          }
        } else {
          // Brand new local addition! Always preserve!
          outList.push(lRec);
          localChangesKept += 1;
        }
      } else if (!lRec && rRec) {
        // Exists remotely only
        if (lTomb) {
          // Local explicitly deleted it! Did remote edit it since base?
          if (bRec && !recordsEqual(rRec, bRec)) {
            // Remote edited while local deleted -> keep remote safely & log edit_vs_delete conflict
            outList.push(rRec);
            newConflicts.push({
              id: `conflict_ldel_${desc.key}_${String(rawId)}_${Date.now()}`,
              table: desc.key,
              tableLabel: desc.label,
              recordId: rawId ?? k,
              recordLabel: describeRecord(desc.key, rRec),
              conflictType: 'edit_vs_delete',
              baseRecord: bRec,
              localRecord: null,
              remoteRecord: rRec,
              localDeviceId,
              remoteDeviceId: String(rRec._deviceId || 'cloud'),
              detectedAt: new Date().toISOString(),
              status: 'pending'
            });
          } else {
            // Local deleted cleanly and remote didn't touch -> honor local delete
            localChangesKept += 1;
          }
        } else {
          // New remote addition -> keep!
          outList.push(rRec);
          remoteChangesKept += 1;
        }
      }
    }

    mergedTables[desc.key] = outList;
  }

  // Merge tombstones and existing unresolved conflicts
  const mergedTombstoneMap = new Map<string, SyncTombstone>();
  for (const t of [...(remote.syncTombstones || []), ...(local.syncTombstones || [])]) {
    if (!t) continue;
    const tk = `${t.table}::${String(t.recordId)}`;
    const prevT = mergedTombstoneMap.get(tk);
    if (!prevT || t.deletedAt >= prevT.deletedAt) {
      mergedTombstoneMap.set(tk, t);
    }
  }

  const conflictMap = new Map<string, SyncConflictRecord>();
  for (const c of [...(remote.syncConflicts || []), ...(local.syncConflicts || []), ...newConflicts]) {
    if (!c) continue;
    conflictMap.set(`${c.table}::${String(c.recordId)}`, c);
  }

  const mergedState: TopStoreBackup = {
    ...remote,
    format: remote.format || local.format || 'top-store-backup',
    version: Math.max(Number(remote.version || 4), Number(local.version || 4)),
    datasetId: remote.datasetId || local.datasetId || 'top-store-audited-clean-2026-10-25',
    createdAt: remote.createdAt || local.createdAt || new Date().toISOString(),
    syncTombstones: Array.from(mergedTombstoneMap.values()),
    syncConflicts: Array.from(conflictMap.values()),
    tables: mergedTables
  };

  return {
    mergedState,
    newConflicts,
    localChangesKept,
    remoteChangesKept,
    hadLocalAdditionsOrEdits: localChangesKept > 0 || newConflicts.length > 0
  };
}

export function resolveConflictInState(
  state: TopStoreBackup,
  conflictId: string,
  choice: 'local' | 'remote' | 'merged',
  customMergedRecord?: any
): TopStoreBackup {
  const conflicts = Array.isArray(state.syncConflicts) ? state.syncConflicts : [];
  const target = conflicts.find((c) => c.id === conflictId);
  if (!target) return state;

  const desc = ALL_STORE_TABLES.find((t) => t.key === target.table);
  const idField = desc?.idField || 'id';
  const currentRows: any[] = Array.isArray((state.tables as any)[target.table])
    ? [...(state.tables as any)[target.table]]
    : [];

  const chosen =
    choice === 'merged' && customMergedRecord
      ? customMergedRecord
      : choice === 'local'
      ? target.localRecord
      : target.remoteRecord;

  const matchIdx = currentRows.findIndex((r) => String(r?.[idField]) === String(target.recordId));
  let updatedRows = currentRows;
  if (chosen === null || chosen === undefined) {
    // Delete was chosen
    updatedRows = currentRows.filter((r) => String(r?.[idField]) !== String(target.recordId));
  } else if (matchIdx >= 0) {
    updatedRows[matchIdx] = {
      ...chosen,
      _syncRev: Number(chosen._syncRev || 0) + 1,
      _updatedAt: new Date().toISOString()
    };
  } else {
    updatedRows.unshift({
      ...chosen,
      _syncRev: Number(chosen._syncRev || 0) + 1,
      _updatedAt: new Date().toISOString()
    });
  }

  const updatedConflicts: SyncConflictRecord[] = conflicts.map((c) =>
    c.id === conflictId
      ? {
          ...c,
          status: 'resolved',
          resolution: choice,
          resolvedAt: new Date().toISOString()
        }
      : c
  );

  return {
    ...state,
    syncConflicts: updatedConflicts,
    tables: {
      ...state.tables,
      [target.table]: updatedRows
    }
  };
}

function recordMatchesDeltaId(rec: any, desc: TableDescriptor, recordId: string | number): boolean {
  if (!rec || typeof rec !== 'object') return false;
  const target = String(recordId);
  const identity = getRecordIdentity(rec, desc);
  if (identity !== null && identity === target) return true;
  const raw = rec[desc.idField];
  return raw !== undefined && raw !== null && String(raw) === target;
}

/**
 * Computes field-level incremental delta operations between prevState and nextState.
 * Skips derived `journalLines` because `journalEntries[].lines` is authoritative and
 * `journalLines` is deterministically rebuilt during reconciliation.
 */
export function computeStoreDeltaOps(
  prevState: TopStoreBackup | null,
  nextState: TopStoreBackup,
  deviceId: string
): StoreDeltaOp[] {
  if (!prevState?.tables || !nextState?.tables) {
    return [];
  }

  const nowIso = new Date().toISOString();
  const prevTables: any = prevState.tables;
  const nextTables: any = nextState.tables;
  const ops: StoreDeltaOp[] = [];

  for (const desc of ALL_STORE_TABLES) {
    if (desc.key === 'journalLines') {
      continue;
    }

    const prevRows = Array.isArray(prevTables[desc.key]) ? prevTables[desc.key] : [];
    const nextRows = Array.isArray(nextTables[desc.key]) ? nextTables[desc.key] : [];

    const prevMap = new Map<string, any>();
    for (const row of prevRows) {
      const k = getRecordIdentity(row, desc);
      if (k !== null) prevMap.set(k, row);
    }

    const nextIds = new Set<string>();
    for (const row of nextRows) {
      const k = getRecordIdentity(row, desc);
      if (k === null) continue;
      nextIds.add(k);

      const stableId: string | number = desc.keyByField
        ? k
        : row[desc.idField] !== undefined && row[desc.idField] !== null
        ? row[desc.idField]
        : k;

      const prevRow = prevMap.get(k);
      if (!prevRow) {
        ops.push({
          table: desc.key,
          tableLabel: desc.label,
          opType: 'create',
          recordId: stableId,
          recordLabel: describeRecord(desc.key, row),
          record: {
            ...row,
            _syncRev: Number(row?._syncRev || 0) + 1,
            _updatedAt: nowIso,
            _deviceId: deviceId
          },
          timestamp: nowIso
        });
        continue;
      }

      if (!recordsEqual(prevRow, row)) {
        const allFieldKeys = new Set([...Object.keys(prevRow || {}), ...Object.keys(row || {})]);
        const changedFields: Record<string, any> = {};
        let hasBusinessChange = false;

        for (const fieldKey of allFieldKeys) {
          if (SYNC_META_KEYS.has(fieldKey)) continue;
          const prevVal = prevRow?.[fieldKey];
          const nextVal = row?.[fieldKey];
          if (
            JSON.stringify(stableNormalize(prevVal)) !==
            JSON.stringify(stableNormalize(nextVal))
          ) {
            changedFields[fieldKey] = nextVal === undefined ? null : nextVal;
            hasBusinessChange = true;
          }
        }

        if (hasBusinessChange) {
          changedFields._syncRev = Number(prevRow?._syncRev || row?._syncRev || 0) + 1;
          changedFields._updatedAt = nowIso;
          changedFields._deviceId = deviceId;

          ops.push({
            table: desc.key,
            tableLabel: desc.label,
            opType: 'update',
            recordId: stableId,
            recordLabel: describeRecord(desc.key, row),
            changedFields,
            timestamp: nowIso
          });
        }
      }
    }

    if (!desc.appendOnly && prevRows.length > 0) {
      for (const prevRow of prevRows) {
        const k = getRecordIdentity(prevRow, desc);
        if (k !== null && !nextIds.has(k)) {
          const stableId: string | number = desc.keyByField
            ? k
            : prevRow[desc.idField] !== undefined && prevRow[desc.idField] !== null
            ? prevRow[desc.idField]
            : k;

          ops.push({
            table: desc.key,
            tableLabel: desc.label,
            opType: 'delete',
            recordId: stableId,
            recordLabel: describeRecord(desc.key, prevRow),
            changedFields: { _deviceId: deviceId },
            timestamp: nowIso
          });
        }
      }
    }
  }

  return ops;
}

/**
 * Idempotently applies incremental delta operations onto a base checkpoint state.
 * Guarantees duplicate creates/updates never duplicate records or journal entries.
 */
export function applyDeltaOpsToState(
  baseState: TopStoreBackup,
  ops: StoreDeltaOp[]
): TopStoreBackup {
  if (!ops || ops.length === 0) return baseState;

  const nextTables: any = { ...baseState.tables };
  const touchedTables = new Set<string>();
  const tombstoneMap = new Map<string, SyncTombstone>();
  for (const t of baseState.syncTombstones || []) {
    if (t?.table && t?.recordId !== undefined) {
      tombstoneMap.set(`${t.table}::${String(t.recordId)}`, t);
    }
  }

  for (const op of ops) {
    if (!op || !op.table) continue;
    if (op.table === 'journalLines') continue;

    const desc = ALL_STORE_TABLES.find((t) => t.key === op.table);
    if (!desc) continue;

    if (!touchedTables.has(desc.key)) {
      nextTables[desc.key] = Array.isArray(nextTables[desc.key]) ? [...nextTables[desc.key]] : [];
      touchedTables.add(desc.key);
    }

    const rows: any[] = nextTables[desc.key];
    const matchIdx = rows.findIndex((r) => recordMatchesDeltaId(r, desc, op.recordId));
    const tombKey = `${desc.key}::${String(op.recordId)}`;

    if (op.opType === 'create' && op.record) {
      if (matchIdx >= 0) {
        rows[matchIdx] = { ...rows[matchIdx], ...op.record };
      } else {
        rows.unshift(op.record);
      }
      tombstoneMap.delete(tombKey);
    } else if (op.opType === 'update' && op.changedFields) {
      if (matchIdx >= 0) {
        rows[matchIdx] = { ...rows[matchIdx], ...op.changedFields };
      } else if (op.record) {
        rows.unshift({ ...op.record, ...op.changedFields });
      }
      tombstoneMap.delete(tombKey);
    } else if (op.opType === 'delete') {
      if (matchIdx >= 0) {
        nextTables[desc.key] = rows.filter((r) => !recordMatchesDeltaId(r, desc, op.recordId));
      }
      tombstoneMap.set(tombKey, {
        table: desc.key,
        recordId: op.recordId,
        deletedAt: op.timestamp || new Date().toISOString(),
        deletedByDeviceId: String(op.changedFields?._deviceId || 'delta_sync')
      });
    }
  }

  // Rebuild derived journalLines deterministically if journalEntries was modified
  if (touchedTables.has('journalEntries') && Array.isArray(nextTables.journalEntries)) {
    nextTables.journalLines = nextTables.journalEntries.flatMap((e: any) =>
      Array.isArray(e?.lines) ? e.lines : []
    );
  }

  return {
    ...baseState,
    syncTombstones: Array.from(tombstoneMap.values()),
    tables: nextTables
  };
}

