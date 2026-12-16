import {
  FirestoreConnectionErrorEntry,
  FirestoreLoopWarningEntry,
  FirestoreUsageMetrics
} from '../types';

const METRICS_STORAGE_KEY = 'topstore_firestore_usage_metrics_v2';
const LEGACY_METRICS_STORAGE_KEY = 'topstore_firestore_usage_metrics_v1';

// Firestore Enterprise Free Tier daily limits
export const ESTIMATED_DAILY_FREE_WRITE_LIMIT = 40_000; // 1 KiB / write unit
export const ESTIMATED_DAILY_FREE_READ_LIMIT = 50_000; // 4 KiB / read unit
export const ESTIMATED_DAILY_FREE_REALTIME_LIMIT = 50_000; // 4 KiB / realtime update unit
export const QUOTA_WARNING_THRESHOLD_RATIO = 0.75;
export const QUOTA_CRITICAL_THRESHOLD_RATIO = 0.9;

const LOOP_WINDOW_MS = 5_000;
const LOOP_BURST_THRESHOLD = 8;

let currentTelemetryScreen = 'app_shell';

export function setActiveTelemetryScreen(screen: string): void {
  const clean = String(screen || '').trim().slice(0, 64);
  if (clean) {
    currentTelemetryScreen = clean;
  }
}

export function getActiveTelemetryScreen(): string {
  return currentTelemetryScreen;
}

export function getPacificDateKey(date: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function createEmptyMetrics(dateKey: string): FirestoreUsageMetrics {
  return {
    dateKey,
    successfulWrites: 0,
    estimatedWriteUnits: 0,
    savedWriteUnitsByDelta: 0,
    failedWrites: 0,
    successfulReads: 0,
    estimatedReadUnits: 0,
    failedReads: 0,
    realtimeEvents: 0,
    estimatedRealtimeUnits: 0,
    deletesCount: 0,
    authCallsCount: 0,
    retryCount: 0,
    lastSuccessfulSyncAt: null,
    lastError: null,
    byScreen: {},
    byFunction: {},
    connectionErrors: [],
    loopWarnings: []
  };
}

let cachedMetrics: FirestoreUsageMetrics | null = null;
const metricListeners = new Set<(m: FirestoreUsageMetrics) => void>();
const burstWindowMap = new Map<string, number[]>();

function loadMetrics(): FirestoreUsageMetrics {
  const today = getPacificDateKey();
  if (cachedMetrics && cachedMetrics.dateKey === today) {
    return cachedMetrics;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(METRICS_STORAGE_KEY) || localStorage.getItem(LEGACY_METRICS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.dateKey === today) {
          cachedMetrics = {
            ...createEmptyMetrics(today),
            ...parsed,
            byScreen: parsed.byScreen && typeof parsed.byScreen === 'object' ? parsed.byScreen : {},
            byFunction: parsed.byFunction && typeof parsed.byFunction === 'object' ? parsed.byFunction : {},
            connectionErrors: Array.isArray(parsed.connectionErrors) ? parsed.connectionErrors : [],
            loopWarnings: Array.isArray(parsed.loopWarnings) ? parsed.loopWarnings : []
          };
          return cachedMetrics!;
        }
      }
    }
  } catch {
    // ignore corrupted storage
  }
  cachedMetrics = createEmptyMetrics(today);
  return cachedMetrics;
}

function saveMetrics(next: FirestoreUsageMetrics): void {
  cachedMetrics = next;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(METRICS_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore storage limits
  }
  metricListeners.forEach((cb) => {
    try {
      cb(next);
    } catch {
      // ignore listener errors
    }
  });
}

function trackScreenAndFunction(
  base: FirestoreUsageMetrics,
  kind: 'reads' | 'writes' | 'realtime' | 'deletes' | 'errors',
  delta: number,
  fnName?: string,
  screenName?: string
): {
  byScreen: FirestoreUsageMetrics['byScreen'];
  byFunction: FirestoreUsageMetrics['byFunction'];
  loopWarnings: FirestoreLoopWarningEntry[];
} {
  const screenKey = (screenName || currentTelemetryScreen || 'unknown').slice(0, 64);
  const fnKey = (fnName || 'general').slice(0, 80);

  const byScreen = { ...base.byScreen };
  if (kind !== 'errors') {
    const prevScreen = byScreen[screenKey] || { reads: 0, writes: 0, realtime: 0, deletes: 0 };
    byScreen[screenKey] = {
      ...prevScreen,
      [kind]: (prevScreen[kind] || 0) + delta
    };
  }

  const byFunction = { ...base.byFunction };
  const prevFn = byFunction[fnKey] || { reads: 0, writes: 0, realtime: 0, deletes: 0, errors: 0 };
  byFunction[fnKey] = {
    ...prevFn,
    [kind]: (prevFn[kind] || 0) + delta
  };

  let loopWarnings = base.loopWarnings;
  if (kind !== 'errors') {
    const now = Date.now();
    const bucketKey = `${fnKey}:${kind}`;
    const stamps = (burstWindowMap.get(bucketKey) || []).filter((ts) => now - ts <= LOOP_WINDOW_MS);
    stamps.push(now);
    burstWindowMap.set(bucketKey, stamps);
    if (stamps.length >= LOOP_BURST_THRESHOLD) {
      const lastWarn = loopWarnings[0];
      const recentlyWarned =
        lastWarn &&
        lastWarn.source === bucketKey &&
        now - new Date(lastWarn.time).getTime() < LOOP_WINDOW_MS * 3;
      if (!recentlyWarned) {
        const entry: FirestoreLoopWarningEntry = {
          time: new Date(now).toISOString(),
          source: bucketKey,
          countInWindow: stamps.length,
          message: `رُصد نشاط متكرر (${stamps.length} عمليات خلال 5 ثوانٍ) في ${fnKey}`
        };
        loopWarnings = [entry, ...loopWarnings].slice(0, 10);
      }
    }
  }

  return { byScreen, byFunction, loopWarnings };
}

export function isAbnormalBurstDetected(fnName: string, kind: 'reads' | 'writes' | 'realtime' = 'reads'): boolean {
  const now = Date.now();
  const bucketKey = `${fnName.slice(0, 80)}:${kind}`;
  const stamps = (burstWindowMap.get(bucketKey) || []).filter((ts) => now - ts <= LOOP_WINDOW_MS);
  return stamps.length >= LOOP_BURST_THRESHOLD + 2;
}

export function getFirestoreMetricsSnapshot(): FirestoreUsageMetrics {
  return loadMetrics();
}

export function subscribeFirestoreMetrics(cb: (m: FirestoreUsageMetrics) => void): () => void {
  metricListeners.add(cb);
  cb(loadMetrics());
  return () => {
    metricListeners.delete(cb);
  };
}

export function recordSuccessfulFirestoreWrite(
  docWriteCount: number,
  approxBytes: number,
  fnName?: string,
  screenName?: string
): void {
  const current = loadMetrics();
  const units = Math.max(docWriteCount, Math.ceil(Math.max(1024, approxBytes) / 1024));
  const tracked = trackScreenAndFunction(current, 'writes', Math.max(1, docWriteCount), fnName, screenName);
  saveMetrics({
    ...current,
    ...tracked,
    successfulWrites: current.successfulWrites + Math.max(1, docWriteCount),
    estimatedWriteUnits: current.estimatedWriteUnits + units,
    lastSuccessfulSyncAt: new Date().toISOString(),
    lastError: null
  });
}

export function recordSuccessfulFirestoreRead(
  docReadCount: number,
  approxBytes: number = 1024,
  fnName?: string,
  screenName?: string
): void {
  const current = loadMetrics();
  const count = Math.max(1, docReadCount);
  const units = Math.max(count, Math.ceil(Math.max(1024, approxBytes) / 4096));
  const tracked = trackScreenAndFunction(current, 'reads', count, fnName, screenName);
  saveMetrics({
    ...current,
    ...tracked,
    successfulReads: current.successfulReads + count,
    estimatedReadUnits: current.estimatedReadUnits + units
  });
}

export function recordRealtimeSnapshotEvent(
  approxBytes: number = 1024,
  fnName: string = 'subscribeToCloudStore',
  screenName?: string
): void {
  const current = loadMetrics();
  const units = Math.max(1, Math.ceil(Math.max(1024, approxBytes) / 4096));
  const tracked = trackScreenAndFunction(current, 'realtime', 1, fnName, screenName);
  saveMetrics({
    ...current,
    ...tracked,
    realtimeEvents: current.realtimeEvents + 1,
    estimatedRealtimeUnits: current.estimatedRealtimeUnits + units
  });
}

export function recordFirestoreDelete(
  docCount: number,
  fnName: string = 'cleanupOldVersionedShards',
  screenName?: string
): void {
  const count = Math.max(1, docCount);
  const current = loadMetrics();
  const tracked = trackScreenAndFunction(current, 'deletes', count, fnName, screenName);
  saveMetrics({
    ...current,
    ...tracked,
    deletesCount: current.deletesCount + count,
    estimatedWriteUnits: current.estimatedWriteUnits + count
  });
}

export function recordFirebaseAuthCall(): void {
  const current = loadMetrics();
  saveMetrics({
    ...current,
    authCallsCount: current.authCallsCount + 1
  });
}

export function recordDeltaSavings(savedUnits: number): void {
  if (savedUnits <= 0) return;
  const current = loadMetrics();
  saveMetrics({
    ...current,
    savedWriteUnitsByDelta: current.savedWriteUnitsByDelta + Math.round(savedUnits)
  });
}

export function recordConnectionFailure(
  operation: string,
  code: string,
  message: string,
  options?: { isQuota?: boolean; quotaKind?: 'read' | 'write' | 'realtime' | 'unknown'; fnName?: string }
): void {
  const current = loadMetrics();
  const entry: FirestoreConnectionErrorEntry = {
    time: new Date().toISOString(),
    operation: String(operation || 'firestore').slice(0, 64),
    code: String(code || 'unknown').slice(0, 64),
    message: String(message || 'خطأ غير محدد').slice(0, 240),
    ...(options?.isQuota ? { isQuota: true } : {}),
    ...(options?.quotaKind ? { quotaKind: options.quotaKind } : {})
  };
  const tracked = trackScreenAndFunction(current, 'errors', 1, options?.fnName || operation);
  saveMetrics({
    ...current,
    ...tracked,
    lastError: entry.message,
    connectionErrors: [entry, ...current.connectionErrors].slice(0, 25)
  });
}

export function recordFailedFirestoreWrite(errorMessage?: string, fnName?: string): void {
  const current = loadMetrics();
  const tracked = trackScreenAndFunction(current, 'errors', 1, fnName || 'write');
  saveMetrics({
    ...current,
    ...tracked,
    failedWrites: current.failedWrites + 1,
    lastError: errorMessage ? String(errorMessage).slice(0, 300) : current.lastError
  });
}

export function recordFailedFirestoreRead(errorMessage?: string, fnName?: string): void {
  const current = loadMetrics();
  const tracked = trackScreenAndFunction(current, 'errors', 1, fnName || 'read');
  saveMetrics({
    ...current,
    ...tracked,
    failedReads: current.failedReads + 1,
    lastError: errorMessage ? String(errorMessage).slice(0, 300) : current.lastError
  });
}

export function recordRetryAttempt(): void {
  const current = loadMetrics();
  saveMetrics({
    ...current,
    retryCount: current.retryCount + 1
  });
}

export function getQuotaThresholdStatus(metrics: FirestoreUsageMetrics = loadMetrics()) {
  const readRatio = Math.min(1, metrics.estimatedReadUnits / ESTIMATED_DAILY_FREE_READ_LIMIT);
  const writeRatio = Math.min(1, metrics.estimatedWriteUnits / ESTIMATED_DAILY_FREE_WRITE_LIMIT);
  const realtimeRatio = Math.min(1, metrics.estimatedRealtimeUnits / ESTIMATED_DAILY_FREE_REALTIME_LIMIT);
  const maxRatio = Math.max(readRatio, writeRatio, realtimeRatio);
  const level: 'normal' | 'warning' | 'critical' =
    maxRatio >= QUOTA_CRITICAL_THRESHOLD_RATIO
      ? 'critical'
      : maxRatio >= QUOTA_WARNING_THRESHOLD_RATIO
      ? 'warning'
      : 'normal';

  return {
    readRatio,
    writeRatio,
    realtimeRatio,
    maxRatio,
    level,
    topScreens: Object.entries(metrics.byScreen || {})
      .map(([screen, stats]) => ({
        screen,
        ...stats,
        total: stats.reads + stats.writes + stats.realtime + stats.deletes
      }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 5),
    topFunctions: Object.entries(metrics.byFunction || {})
      .map(([fn, stats]) => ({
        fn,
        ...stats,
        total: stats.reads + stats.writes + stats.realtime + stats.deletes
      }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 6)
  };
}

export function resetDailyLocalMetrics(): void {
  burstWindowMap.clear();
  saveMetrics(createEmptyMetrics(getPacificDateKey()));
}
