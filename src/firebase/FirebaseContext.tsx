import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  User,
  GoogleAuthProvider,
  onAuthStateChanged,
  onIdTokenChanged,
  signInWithCustomToken,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut
} from 'firebase/auth';
import {
  Timestamp,
  Transaction,
  collection,
  doc,
  getDocFromServer,
  getDocs,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  where,
  orderBy,
  limit,
  startAfter
} from 'firebase/firestore';
import { executeTransientReadWithBackoff, BoundedQueryCache } from '../utils/firestoreResilience';
import { auth, db, testFirestoreConnection, FirestoreConnectionCheckResult } from './config';
import {
  handleFirestoreError,
  OperationType,
  isQuotaExceededError,
  isDailyQuotaExhaustionError,
  classifyQuotaKind,
  getQuotaErrorMessageAr,
  isFirestoreOfflineOrUnreachableError,
  FIRESTORE_QUOTA_ERROR_MESSAGE_AR
} from './errors';
import { getOrCreateCurrentDevice, DeviceSyncRecord } from '../utils/deviceTracker';
import {
  getAuthSession,
  clearAuthSession,
  setAuthSession,
  isValidAdminAccountKey,
  recordVerifiedFirebaseGrant,
  hasValidVerifiedFirebaseGrant
} from '../utils/authSession';
import { computeSha256Hex } from '../services/StoreSyncEngine';
import { AdminAccountKey, CloudDbStatus, StoreDeltaOp, SyncAuthRole } from '../types';
import {
  getPacificDateKey,
  isAbnormalBurstDetected,
  recordConnectionFailure,
  recordDeltaSavings,
  recordFailedFirestoreRead,
  recordFailedFirestoreWrite,
  recordFirebaseAuthCall,
  recordFirestoreDelete,
  recordRealtimeSnapshotEvent,
  recordRetryAttempt,
  recordSuccessfulFirestoreRead,
  recordSuccessfulFirestoreWrite
} from '../utils/firestoreMetrics';

const UTF8_CHUNK_CHAR_SIZE = 250_000; // Safe for 2-byte UTF-8 Arabic chars under 650k bytes rule
const ASCII_CHUNK_CHAR_SIZE = 480_000; // Pure ASCII base64 (1 byte/char) safely under 650k bytes rule
const GZIP_PAYLOAD_PREFIX = 'GZ1:';
const QUOTA_COOLDOWN_STORAGE_KEY = 'topstore_firestore_quota_cooldown_until_v1';
const QUOTA_LOCK_STORAGE_KEY = 'topstore_firestore_quota_lock_v2';
const QUOTA_COOLDOWN_MS = 15 * 60 * 1000; // Cooldown for transient non-daily burst limits
const MAX_DELTAS_PER_CHECKPOINT = 30;
const MAX_DELTA_PAYLOAD_CHARS = 100_000;
const DEVICE_TELEMETRY_THROTTLE_MS = 30 * 60 * 1000;
const EST_FULL_SNAPSHOT_BASELINE_UNITS = 2140;

/**
 * Executes a Firestore write via unary Commit RPC (`runTransaction(..., { maxAttempts: 1 })`)
 * instead of `setDoc`/`updateDoc`/`deleteDoc`/`writeBatch` (WriteStream).
 * This guarantees Firestore SDK `13.0.0` rejects immediately on `resource-exhausted`
 * instead of entering an infinite WriteStream "Using maximum backoff delay" loop.
 */
async function runNoBackoffTransaction<T>(
  updateFn: (tx: Transaction) => Promise<T>,
  retryOnContention: boolean = true
): Promise<T> {
  try {
    return await runTransaction(db, updateFn, { maxAttempts: 1 });
  } catch (err: any) {
    const code = String(err?.code || '').toLowerCase();
    if (
      retryOnContention &&
      !isQuotaExceededError(err) &&
      (code === 'aborted' || code === 'failed-precondition')
    ) {
      return await runTransaction(db, updateFn, { maxAttempts: 1 });
    }
    throw err;
  }
}

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = '';
  const sliceSize = 0x8000;
  for (let i = 0; i < bytes.length; i += sliceSize) {
    const sub = bytes.subarray(i, i + sliceSize);
    bin += String.fromCharCode.apply(null, Array.from(sub));
  }
  return btoa(bin);
}

function base64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

async function compressCloudPayload(rawJson: string): Promise<string> {
  if (typeof CompressionStream === 'undefined' || rawJson.length < 4096) {
    return rawJson;
  }
  try {
    const encoded = new TextEncoder().encode(rawJson);
    const stream = new Blob([encoded]).stream().pipeThrough(new CompressionStream('gzip'));
    const compressedBuf = await new Response(stream).arrayBuffer();
    const b64 = uint8ToBase64(new Uint8Array(compressedBuf));
    const candidate = `${GZIP_PAYLOAD_PREFIX}${b64}`;
    return candidate.length < rawJson.length ? candidate : rawJson;
  } catch {
    return rawJson;
  }
}

async function decompressCloudPayload(rawPayload: string): Promise<string> {
  if (!rawPayload.startsWith(GZIP_PAYLOAD_PREFIX)) {
    return rawPayload;
  }
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('المتصفح لا يدعم فك ضغط البيانات السحابية (DecompressionStream). يرجى تحديث المتصفح.');
  }
  const b64 = rawPayload.slice(GZIP_PAYLOAD_PREFIX.length);
  const bytes = base64ToUint8(b64);
  const copyBuf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copyBuf).set(bytes);
  const stream = new Blob([copyBuf]).stream().pipeThrough(new DecompressionStream('gzip'));
  const decompressedBuf = await new Response(stream).arrayBuffer();
  return new TextDecoder().decode(decompressedBuf);
}

export interface CloudChunkInfo {
  storageMode: 'chunked_v2' | 'inline_v1';
  chunkCount: number;
  totalChars: number;
  revision: number;
  baseCheckpointRev?: number;
  deltaSeq?: number;
  activeVersionId?: string;
  checksum?: string;
  originDeviceId?: string;
  updatedAtIso?: string;
}

export interface CloudStoreLoadResult {
  dataJson: string;
  parsedData?: any;
  notModified?: boolean;
  incrementalDeltaOps?: StoreDeltaOp[];
  revision: number;
  baseCheckpointRev?: number;
  deltaSeq?: number;
  activeVersionId?: string;
  checksum?: string;
  originDeviceId?: string;
  updatedAtIso?: string;
  chunkCount: number;
}

export interface CloudSaveResult {
  ok: boolean;
  status: 'synced' | 'conflict' | 'offline' | 'quota_exceeded' | 'error';
  revision?: number;
  baseCheckpointRev?: number;
  deltaSeq?: number;
  activeVersionId?: string;
  checksum?: string;
  chunkCount?: number;
  remoteRevision?: number;
  errorMessage?: string;
}

export interface CloudDeltaSaveResult {
  ok: boolean;
  status: 'synced' | 'conflict' | 'offline' | 'quota_exceeded' | 'needs_checkpoint' | 'error';
  revision?: number;
  baseCheckpointRev?: number;
  deltaSeq?: number;
  remoteRevision?: number;
  errorMessage?: string;
}

export interface CloudAuditEntry {
  id: string;
  userId: string;
  action: string;
  entityType?: string;
  details: string;
  createdAtIso: string;
}

export interface CloudSaveCounts {
  customersCount?: number;
  ordersCount?: number;
  expensesCount?: number;
  journalEntriesCount?: number;
}

export interface CloudSaveOptions {
  expectedBaseRevision?: number;
  tombstonesCount?: number;
  pendingConflictsCount?: number;
  ignoreQuotaCooldown?: boolean;
}

export interface CloudManifestEvent {
  revision: number;
  baseCheckpointRev?: number;
  deltaSeq?: number;
  activeVersionId?: string;
  checksum?: string;
  originDeviceId?: string;
  updatedAtIso?: string;
  chunkCount?: number;
}

export type CloudAuthIssue =
  | 'none'
  | 'provider_disabled'
  | 'popup_blocked'
  | 'unauthorized_domain'
  | 'email_unverified'
  | 'email_mismatch'
  | 'email_missing_on_server'
  | 'custom_token_failed'
  | 'firestore_permission_denied';

const firestoreQueryCache = new BoundedQueryCache<any>(40);

export interface CloudAuditQueryOptions {
  pageLimit?: number;
  startAfterCreatedAtIso?: string;
  forceRefresh?: boolean;
}

interface FirebaseContextType {
  currentUser: User | null;
  firebaseAuthenticated: boolean;
  sessionAuthorized: boolean;
  cloudSessionWritable: boolean;
  sessionRole: SyncAuthRole | null;
  sessionAccountKey: AdminAccountKey | null;
  sessionAccountName: string | null;
  loading: boolean;
  isSyncing: boolean;
  lastCloudSyncAt: string | null;
  cloudRevision: number | null;
  chunkInfo: CloudChunkInfo | null;
  firebaseRealtimeStatus: 'connected' | 'disconnected' | 'idle';
  cloudDbStatus: CloudDbStatus;
  authError: string | null;
  cloudError: string | null;
  quotaExceeded: boolean;
  quotaKind: 'read' | 'write' | 'realtime' | 'unknown' | null;
  resetQuotaCooldown: (forceClearDaily?: boolean) => void;
  cloudAuthIssue: CloudAuthIssue;
  needsInteractiveCloudSignIn: boolean;
  connectCloudWithPasswordSession: (
    firebaseProof?: string,
    role?: SyncAuthRole,
    firebaseCustomToken?: string,
    accountKey?: AdminAccountKey,
    accountName?: string,
    emailPasswordFallback?: { email?: string; password?: string; silentAttempt?: boolean }
  ) => Promise<boolean>;
  signInDirectWithGoogle: () => Promise<boolean>;
  signInDirectWithEmailPassword: (email: string, password: string) => Promise<boolean>;
  continueWithCurrentFirebaseUser: () => Promise<boolean>;
  signInCloudWithGoogle: () => Promise<boolean>;
  signInCloudWithEmailPassword: (email: string, password: string) => Promise<boolean>;
  logout: (options?: { revokeCloudSession?: boolean }) => Promise<void>;
  testConnectionNow: () => Promise<FirestoreConnectionCheckResult>;
  saveStoreToCloud: (
    stateJson: string,
    summary?: string,
    counts?: CloudSaveCounts,
    originDeviceId?: string,
    options?: CloudSaveOptions
  ) => Promise<CloudSaveResult>;
  saveStoreDeltaToCloud: (
    deltaOpsJson: string,
    opsCount: number,
    summary?: string,
    originDeviceId?: string,
    options?: { expectedBaseRevision?: number; baseCheckpointRev?: number; ignoreQuotaCooldown?: boolean }
  ) => Promise<CloudDeltaSaveResult>;
  loadStoreFromCloud: (knownCache?: {
    revision?: number;
    checksum?: string;
    baseCheckpointRev?: number;
    deltaSeq?: number;
  }) => Promise<CloudStoreLoadResult | null>;
  subscribeToCloudStore: (onRemoteManifest: (manifest: CloudManifestEvent) => void) => () => void;
  getConnectedCloudDevices: (options?: { forceRefresh?: boolean; pageLimit?: number }) => Promise<DeviceSyncRecord[]>;
  getRecentCloudAuditLogs: (options?: CloudAuditQueryOptions) => Promise<CloudAuditEntry[]>;
  recordSyncConflictInCloud: (conflict: {
    id: string;
    table: string;
    recordId: string | number;
    recordLabel: string;
    conflictType: 'concurrent_edit' | 'edit_vs_delete';
    localDeviceId: string;
    remoteDeviceId: string;
    status: 'pending' | 'resolved';
    resolution?: 'local' | 'remote' | 'merged';
  }) => Promise<void>;
}

const FirebaseContext = createContext<FirebaseContextType>({
  currentUser: null,
  firebaseAuthenticated: false,
  sessionAuthorized: false,
  cloudSessionWritable: false,
  sessionRole: null,
  sessionAccountKey: null,
  sessionAccountName: null,
  loading: true,
  isSyncing: false,
  lastCloudSyncAt: null,
  cloudRevision: null,
  chunkInfo: null,
  firebaseRealtimeStatus: 'idle',
  cloudDbStatus: 'available',
  authError: null,
  cloudError: null,
  quotaExceeded: false,
  quotaKind: null,
  resetQuotaCooldown: () => {},
  cloudAuthIssue: 'none',
  needsInteractiveCloudSignIn: false,
  connectCloudWithPasswordSession: async () => false,
  signInDirectWithGoogle: async () => false,
  signInDirectWithEmailPassword: async () => false,
  continueWithCurrentFirebaseUser: async () => false,
  signInCloudWithGoogle: async () => false,
  signInCloudWithEmailPassword: async () => false,
  logout: async () => {},
  testConnectionNow: async () => ({ ok: false, online: false, latencyMs: 0, message: '' }),
  saveStoreToCloud: async () => ({ ok: false, status: 'error' }),
  saveStoreDeltaToCloud: async () => ({ ok: false, status: 'error' }),
  loadStoreFromCloud: async () => null,
  subscribeToCloudStore: () => () => {},
  getConnectedCloudDevices: async () => [],
  getRecentCloudAuditLogs: async () => [],
  recordSyncConflictInCloud: async () => {}
});

export const useFirebase = () => useContext(FirebaseContext);

function toIsoDate(val: any): string {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (typeof val?.toDate === 'function') {
    try {
      return val.toDate().toISOString();
    } catch {
      return '';
    }
  }
  return '';
}

function sanitizeDocId(raw: string): string {
  return String(raw || 'device').replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 128) || 'device';
}

export function buildUserScopedDocId(rawId: string, uid: string): string {
  const safeBase = sanitizeDocId(rawId).slice(0, 72);
  const safeUid = sanitizeDocId(uid).slice(0, 48);
  return `${safeBase}__${safeUid}`.slice(0, 128);
}

function isPermissionDeniedError(err: unknown): boolean {
  const code = String((err as any)?.code || '').toLowerCase();
  const msg = String((err as any)?.message || err || '').toLowerCase();
  return (
    code.includes('permission-denied') ||
    msg.includes('missing or insufficient permissions') ||
    msg.includes('permission_denied') ||
    msg.includes('permission-denied')
  );
}

interface PersistedQuotaLock {
  dateKey: string;
  isDailyLimit: boolean;
  untilMs: number;
  quotaKind?: 'read' | 'write' | 'realtime' | 'unknown';
  hitsCount?: number;
}

function isQuotaLockStillValid(lock: PersistedQuotaLock | null): boolean {
  if (!lock) return false;
  if (lock.isDailyLimit) {
    return lock.dateKey === getPacificDateKey();
  }
  return Number.isFinite(lock.untilMs) && lock.untilMs > Date.now();
}

function readPersistedQuotaLock(): PersistedQuotaLock | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const rawLock = localStorage.getItem(QUOTA_LOCK_STORAGE_KEY);
    if (rawLock) {
      const parsed = JSON.parse(rawLock) as PersistedQuotaLock;
      if (parsed && isQuotaLockStillValid(parsed)) {
        return parsed;
      }
      localStorage.removeItem(QUOTA_LOCK_STORAGE_KEY);
    }
    const legacyUntil = Number(localStorage.getItem(QUOTA_COOLDOWN_STORAGE_KEY) || 0);
    if (Number.isFinite(legacyUntil) && legacyUntil > Date.now()) {
      return {
        dateKey: getPacificDateKey(),
        isDailyLimit: false,
        untilMs: legacyUntil,
        quotaKind: 'unknown',
        hitsCount: 1
      };
    }
    localStorage.removeItem(QUOTA_COOLDOWN_STORAGE_KEY);
    return null;
  } catch {
    return null;
  }
}

export const FirebaseProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const initialQuotaLock = readPersistedQuotaLock();
  const initialQuotaActive = isQuotaLockStillValid(initialQuotaLock);
  const initialQuotaKind = initialQuotaActive ? initialQuotaLock?.quotaKind || 'unknown' : null;
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [firebaseAuthenticated, setFirebaseAuthenticated] = useState(false);
  const [sessionAuthorized, setSessionAuthorized] = useState(false);
  const [cloudSessionWritable, setCloudSessionWritable] = useState(false);
  const [sessionRole, setSessionRole] = useState<SyncAuthRole | null>(null);
  const [sessionAccountKey, setSessionAccountKey] = useState<AdminAccountKey | null>(null);
  const [sessionAccountName, setSessionAccountName] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastCloudSyncAt, setLastCloudSyncAt] = useState<string | null>(null);
  const [cloudRevision, setCloudRevision] = useState<number | null>(null);
  const [chunkInfo, setChunkInfo] = useState<CloudChunkInfo | null>(null);
  const [firebaseRealtimeStatus, setFirebaseRealtimeStatus] = useState<'connected' | 'disconnected' | 'idle'>('idle');
  const [cloudDbStatus, setCloudDbStatus] = useState<CloudDbStatus>(() => {
    if (initialQuotaActive) {
      return initialQuotaKind === 'read' ? 'read_quota_exceeded' : 'write_quota_exceeded';
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return 'offline';
    }
    return 'available';
  });
  const [authError, setAuthError] = useState<string | null>(null);
  const [cloudError, setCloudError] = useState<string | null>(
    initialQuotaActive ? getQuotaErrorMessageAr(initialQuotaKind || 'unknown') : null
  );
  const [quotaExceeded, setQuotaExceeded] = useState<boolean>(initialQuotaActive);
  const [quotaKind, setQuotaKind] = useState<'read' | 'write' | 'realtime' | 'unknown' | null>(initialQuotaKind);
  const [cloudAuthIssue, setCloudAuthIssue] = useState<CloudAuthIssue>('none');
  const [needsInteractiveCloudSignIn, setNeedsInteractiveCloudSignIn] = useState(false);
  const activeOpRef = useRef(0);
  const isLoggingOutRef = useRef(false);
  const logoutPromiseRef = useRef<Promise<void> | null>(null);
  const activeUnsubsRef = useRef<Set<() => void>>(new Set());
  const recoveryPromiseRef = useRef<Promise<boolean> | null>(null);
  const lastRecoveryAttemptRef = useRef(0);
  const lastSessionKeepaliveRef = useRef(0);
  const lastDeviceTelemetryWriteRef = useRef(0);
  const lastManualQuotaProbeRef = useRef(0);
  const quotaLockRef = useRef<PersistedQuotaLock | null>(initialQuotaLock);
  const tryRecoverRef = useRef<() => Promise<boolean>>(async () => false);
  const currentUserRef = useRef<User | null>(null);
  currentUserRef.current = currentUser;

  const isQuotaCooldownActive = useCallback((kind?: 'read' | 'write' | 'realtime'): boolean => {
    const lock = quotaLockRef.current;
    if (isQuotaLockStillValid(lock)) {
      if (!kind) return true;
      const lockedKind = lock?.quotaKind || 'unknown';
      if (lockedKind === 'unknown' || lockedKind === kind) {
        return true;
      }
      // Write-only quota limits must NOT block read-only login hydration or manifest checks
      if (lockedKind === 'write' && kind === 'read') {
        return false;
      }
      return true;
    }
    if (lock !== null) {
      quotaLockRef.current = null;
      setQuotaExceeded(false);
      setQuotaKind(null);
      setCloudDbStatus(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'available');
      try {
        localStorage.removeItem(QUOTA_LOCK_STORAGE_KEY);
        localStorage.removeItem(QUOTA_COOLDOWN_STORAGE_KEY);
      } catch {}
    }
    return false;
  }, []);

  const activateQuotaCircuitBreaker = useCallback(
    (err?: unknown, explicitKind?: 'read' | 'write' | 'realtime') => {
      const detectedKind = explicitKind || (err ? classifyQuotaKind(err) : 'unknown');
      const prevHits =
        quotaLockRef.current && quotaLockRef.current.dateKey === getPacificDateKey()
          ? Number(quotaLockRef.current.hitsCount || 1)
          : 0;
      const hitsCount = prevHits + 1;
      // Escalate repeat quota errors in the same Pacific day to full daily lock so retries never loop
      const isDaily = (err ? isDailyQuotaExhaustionError(err) : true) || hitsCount >= 2;
      const lock: PersistedQuotaLock = {
        dateKey: getPacificDateKey(),
        isDailyLimit: isDaily,
        untilMs: isDaily ? Date.now() + 24 * 60 * 60 * 1000 : Date.now() + QUOTA_COOLDOWN_MS,
        quotaKind: detectedKind,
        hitsCount
      };
      const localizedMsg = getQuotaErrorMessageAr(detectedKind);
      quotaLockRef.current = lock;
      setQuotaExceeded(true);
      setQuotaKind(detectedKind);
      setCloudDbStatus(detectedKind === 'read' ? 'read_quota_exceeded' : 'write_quota_exceeded');
      setCloudError(localizedMsg);
      recordConnectionFailure(
        `quota:${detectedKind}`,
        String((err as any)?.code || 'resource-exhausted'),
        localizedMsg,
        { isQuota: true, quotaKind: detectedKind, fnName: 'quotaCircuitBreaker' }
      );
      try {
        localStorage.setItem(QUOTA_LOCK_STORAGE_KEY, JSON.stringify(lock));
      } catch {}
    },
    []
  );

  const resetQuotaCooldown = useCallback((forceClearDaily: boolean = false) => {
    const lock = quotaLockRef.current;
    if (lock?.isDailyLimit && lock.dateKey === getPacificDateKey()) {
      const now = Date.now();
      // Rate-limit manual daily quota probes to at most once every 45s to prevent retry loops
      if (!forceClearDaily || now - lastManualQuotaProbeRef.current < 45_000) {
        return;
      }
      lastManualQuotaProbeRef.current = now;
    }
    quotaLockRef.current = null;
    setQuotaExceeded(false);
    setQuotaKind(null);
    setCloudDbStatus(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'available');
    setCloudError((prev) =>
      prev && (prev === FIRESTORE_QUOTA_ERROR_MESSAGE_AR || prev.includes('الحد اليومي المجاني')) ? null : prev
    );
    try {
      localStorage.removeItem(QUOTA_LOCK_STORAGE_KEY);
      localStorage.removeItem(QUOTA_COOLDOWN_STORAGE_KEY);
    } catch {}
  }, []);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setCurrentUser(user);
      setLoading(false);
      if (!user) {
        setFirebaseAuthenticated(false);
        setSessionAuthorized(false);
        setCloudSessionWritable(false);
        setSessionRole(null);
        setSessionAccountKey(null);
        setSessionAccountName(null);
      }
      // NOTE: Do NOT wipe authError / cloudAuthIssue when `user` becomes non-null;
      // server dual-verification (/api/auth/firebase-verify) and Firestore session checks
      // set specific errors synchronously/asynchronously around onAuthStateChanged.
    });

    const unsubToken = onIdTokenChanged(auth, (user) => {
      const mem = getAuthSession();
      if (!mem?.token || !user) return;
      void user
        .getIdToken(false)
        .then((idToken) => {
          const latestMem = getAuthSession();
          if (latestMem?.token === mem.token && idToken && latestMem.firebaseIdToken !== idToken) {
            setAuthSession({
              ...latestMem,
              firebaseIdToken: idToken
            });
          }
        })
        .catch(() => {});
    });

    return () => {
      unsubscribe();
      unsubToken();
    };
  }, []);

  const registerVerifiedCloudSession = useCallback(
    async (
      user: User,
      firebaseProof: string,
      role: SyncAuthRole,
      options?: { isNewUser?: boolean; accountKey?: AdminAccountKey; accountName?: string; accountEmail?: string }
    ): Promise<boolean> => {
      if (isLoggingOutRef.current) return false;
      const memSession = getAuthSession();
      const resolvedAccountKey =
        options?.accountKey || (memSession && isValidAdminAccountKey(memSession.accountKey) ? memSession.accountKey : null);
      const resolvedAccountName =
        (options?.accountName || memSession?.accountName || '').trim().slice(0, 128);
      const resolvedAccountEmail = (
        options?.accountEmail ||
        user.email ||
        memSession?.firebaseEmail ||
        memSession?.expectedEmail ||
        ''
      )
        .trim()
        .toLowerCase()
        .slice(0, 256);

      if (role !== 'owner' || !resolvedAccountKey) {
        setAuthError('الوصول السحابي مقصور على الحسابين الإداريين المعتمدين فقط.');
        setFirebaseAuthenticated(false);
        setSessionAuthorized(false);
        setCloudSessionWritable(false);
        return false;
      }

      const dev = getOrCreateCurrentDevice();
      const safeDevId = sanitizeDocId(dev.deviceId);
      const sessionRef = doc(db, 'store_sessions', user.uid);
      const baseNowMs = Math.max(Date.now(), memSession?.issuedAtMs || 0);
      const expiresAtMs = baseNowMs + 24 * 60 * 60 * 1000;
      const expiresAt = Timestamp.fromMillis(expiresAtMs);

      if (memSession) {
        setAuthSession({
          ...memSession,
          uid: user.uid,
          role: 'owner',
          accountKey: resolvedAccountKey,
          ...(resolvedAccountEmail ? { firebaseEmail: resolvedAccountEmail } : {}),
          ...(resolvedAccountName ? { accountName: resolvedAccountName } : {})
        });
      }

      const buildFullSessionDoc = () => ({
        uid: user.uid,
        role: 'owner' as SyncAuthRole,
        accountKey: resolvedAccountKey,
        ...(resolvedAccountName ? { accountName: resolvedAccountName } : {}),
        ...(resolvedAccountEmail ? { accountEmail: resolvedAccountEmail } : {}),
        deviceId: safeDevId,
        sessionProof: firebaseProof,
        revoked: false,
        issuedAt: serverTimestamp(),
        expiresAt,
        updatedAt: serverTimestamp()
      });

      const isOfflineNow = typeof navigator !== 'undefined' && navigator.onLine === false;

      // Offline Continuity: Firebase Auth is verified; do NOT fail login when network is offline
      if (isOfflineNow) {
        recordVerifiedFirebaseGrant(user.uid, role, firebaseProof, expiresAtMs);
        setCurrentUser(user);
        setFirebaseAuthenticated(true);
        setSessionAuthorized(false);
        setCloudSessionWritable(false);
        setCloudDbStatus('offline');
        setCloudError('المتصفح غير متصل بالإنترنت — تم التحقق من الهوية والعمل بالوضع المحلي المؤقت.');
        setSessionRole('owner');
        setSessionAccountKey(resolvedAccountKey);
        setSessionAccountName(resolvedAccountName || null);
        setAuthError(null);
        return true;
      }

      // If daily quota cooldown is active on load, DO NOT make wasted read/write RPCs during login;
      // identity auth has already succeeded!
      if (isQuotaCooldownActive('read')) {
        recordVerifiedFirebaseGrant(user.uid, role, firebaseProof, expiresAtMs);
        setCurrentUser(user);
        setFirebaseAuthenticated(true);
        setSessionAuthorized(false);
        setCloudSessionWritable(false);
        setCloudDbStatus(quotaLockRef.current?.quotaKind === 'read' ? 'read_quota_exceeded' : 'write_quota_exceeded');
        setSessionRole('owner');
        setSessionAccountKey(resolvedAccountKey);
        setSessionAccountName(resolvedAccountName || null);
        setAuthError(null);
        return true;
      }

      // Read-before-write check: reuse existing active store_sessions/{uid} with 0 Firestore write units!
      // Note: firestore.rules validates uid, revoked=false, role, accountKey, accountEmail, expiresAt > request.time;
      // reusing an unexpired sessionProof eliminates unnecessary Firestore write transactions on every login.
      let existingValidForReads = false;
      if (!options?.isNewUser) {
        try {
          const existingSnap = await getDocFromServer(sessionRef);
          recordSuccessfulFirestoreRead(1, 512, 'registerVerifiedCloudSession');
          if (existingSnap.exists()) {
            const d = existingSnap.data();
            const expMs =
              typeof d?.expiresAt?.toMillis === 'function' ? d.expiresAt.toMillis() : 0;
            const notRevoked = d?.uid === user.uid && d?.revoked === false;
            const emailMatchesExisting =
              !d?.accountEmail || !resolvedAccountEmail || d.accountEmail === resolvedAccountEmail;
            existingValidForReads =
              notRevoked &&
              d?.role === 'owner' &&
              (!d?.accountKey || d?.accountKey === resolvedAccountKey) &&
              emailMatchesExisting &&
              expMs > Date.now() + 5 * 60 * 1000;
            if (
              existingValidForReads &&
              d?.accountKey === resolvedAccountKey &&
              emailMatchesExisting &&
              (!resolvedAccountEmail || Boolean(d?.accountEmail)) &&
              typeof d?.sessionProof === 'string' &&
              d.sessionProof.length === 64 &&
              expMs > Date.now() + 4 * 60 * 60 * 1000
            ) {
              if (isLoggingOutRef.current) return false;
              recordVerifiedFirebaseGrant(user.uid, role, firebaseProof, expMs);
              lastSessionKeepaliveRef.current = Date.now();
              setCurrentUser(user);
              setFirebaseAuthenticated(true);
              setSessionAuthorized(true);
              setCloudSessionWritable(true);
              setCloudDbStatus('available');
              setCloudError(null);
              setSessionRole('owner');
              setSessionAccountKey(resolvedAccountKey);
              setSessionAccountName(resolvedAccountName || null);
              setNeedsInteractiveCloudSignIn(false);
              setCloudAuthIssue('none');
              setAuthError(null);
              return true;
            }
          }
        } catch (sessionReadErr: any) {
          if (isQuotaExceededError(sessionReadErr)) {
            activateQuotaCircuitBreaker(sessionReadErr, 'read');
            recordFailedFirestoreRead(sessionReadErr?.message, 'registerVerifiedCloudSession');
            recordVerifiedFirebaseGrant(user.uid, role, firebaseProof, expiresAtMs);
            setCurrentUser(user);
            setFirebaseAuthenticated(true);
            setSessionAuthorized(false);
            setCloudSessionWritable(false);
            setSessionRole('owner');
            setSessionAccountKey(resolvedAccountKey);
            setSessionAccountName(resolvedAccountName || null);
            setAuthError(null);
            return true;
          }
          if (isFirestoreOfflineOrUnreachableError(sessionReadErr)) {
            recordConnectionFailure('session_read', String(sessionReadErr?.code || 'unavailable'), sessionReadErr?.message || 'Firestore unavailable', {
              fnName: 'registerVerifiedCloudSession'
            });
            recordVerifiedFirebaseGrant(user.uid, role, firebaseProof, expiresAtMs);
            setCurrentUser(user);
            setFirebaseAuthenticated(true);
            setSessionAuthorized(false);
            setCloudSessionWritable(false);
            setCloudDbStatus('offline');
            setCloudError('تعذر الوصول إلى خادم Cloud Firestore حالياً — تم إتمام المصادقة والعمل بالوضع المحلي المؤقت.');
            setSessionRole('owner');
            setSessionAccountKey(resolvedAccountKey);
            setSessionAccountName(resolvedAccountName || null);
            setAuthError(null);
            return true;
          }
          if (isPermissionDeniedError(sessionReadErr)) {
            const pMsg = sessionReadErr?.message || 'Missing or insufficient permissions';
            recordConnectionFailure('session_read', String(sessionReadErr?.code || 'permission-denied'), pMsg, {
              fnName: 'registerVerifiedCloudSession'
            });
            recordVerifiedFirebaseGrant(user.uid, role, firebaseProof, expiresAtMs);
            setCurrentUser(user);
            setFirebaseAuthenticated(true);
            setSessionAuthorized(false);
            setCloudSessionWritable(false);
            setCloudDbStatus('error');
            setCloudAuthIssue('firestore_permission_denied');
            setCloudError('تم توثيق هويتك بنجاح، لكن قواعد Cloud Firestore رفضت القراءة (permission-denied). تم فتح الوضع المحلي الآمن دون تكرار.');
            setSessionRole('owner');
            setSessionAccountKey(resolvedAccountKey);
            setSessionAccountName(resolvedAccountName || null);
            setAuthError(null);
            return true;
          }
          // Non-quota, non-offline, non-permission error proceeds below
        }
      }

      if (isQuotaCooldownActive('write')) {
        // Quota cooldown: Firebase Auth is ALREADY verified; do NOT treat Firestore write quota as Auth failure!
        recordVerifiedFirebaseGrant(user.uid, role, firebaseProof, expiresAtMs);
        setCurrentUser(user);
        setFirebaseAuthenticated(true);
        setSessionRole('owner');
        setSessionAccountKey(resolvedAccountKey);
        setSessionAccountName(resolvedAccountName || null);
        setAuthError(null);
        if (existingValidForReads) {
          lastSessionKeepaliveRef.current = Date.now();
          setSessionAuthorized(true);
          setCloudSessionWritable(false);
        } else {
          setSessionAuthorized(false);
          setCloudSessionWritable(false);
        }
        return true;
      }

      try {
        let wroteDocs = 0;

        await runNoBackoffTransaction(async (tx) => {
          const txSnap = await tx.get(sessionRef);
          const txData = txSnap.exists() ? txSnap.data() : null;
          if (!txSnap.exists()) {
            tx.set(sessionRef, buildFullSessionDoc());
            wroteDocs = 1;
          } else if (
            txData?.uid === user.uid &&
            txData?.role === 'owner' &&
            txData?.accountKey === resolvedAccountKey &&
            (!txData?.accountEmail || !resolvedAccountEmail || txData.accountEmail === resolvedAccountEmail) &&
            txData?.issuedAt
          ) {
            if (!txData?.accountEmail && resolvedAccountEmail) {
              throw new Error('SESSION_UPGRADE_REQUIRES_ADMIN_CLEANUP');
            }
            tx.update(sessionRef, {
              ...(resolvedAccountName ? { accountName: resolvedAccountName } : {}),
              deviceId: safeDevId,
              sessionProof: firebaseProof,
              revoked: false,
              expiresAt,
              updatedAt: serverTimestamp()
            });
            wroteDocs = 1;
          } else {
            throw new Error('SESSION_ROLE_MISMATCH_REAUTH_REQUIRED');
          }
        });

        recordSuccessfulFirestoreWrite(Math.max(1, wroteDocs), 300, 'registerVerifiedCloudSession');

        if (isLoggingOutRef.current) return false;
        recordVerifiedFirebaseGrant(user.uid, role, firebaseProof, expiresAtMs);
        lastSessionKeepaliveRef.current = Date.now();
        setCurrentUser(user);
        setFirebaseAuthenticated(true);
        setSessionAuthorized(true);
        setCloudSessionWritable(true);
        setCloudDbStatus('available');
        setCloudError(null);
        setSessionRole('owner');
        setSessionAccountKey(resolvedAccountKey);
        setSessionAccountName(resolvedAccountName || null);
        setNeedsInteractiveCloudSignIn(false);
        setCloudAuthIssue('none');
        setAuthError(null);
        return true;
      } catch (err: any) {
        if (isQuotaExceededError(err)) {
          const qKind = classifyQuotaKind(err);
          activateQuotaCircuitBreaker(err, qKind === 'unknown' ? 'write' : qKind);
          recordFailedFirestoreWrite(getQuotaErrorMessageAr(qKind), 'registerVerifiedCloudSession');
          recordVerifiedFirebaseGrant(user.uid, role, firebaseProof, expiresAtMs);
          setCurrentUser(user);
          setFirebaseAuthenticated(true);
          setSessionRole('owner');
          setSessionAccountKey(resolvedAccountKey);
          setSessionAccountName(resolvedAccountName || null);
          setSessionAuthorized(existingValidForReads);
          setCloudSessionWritable(false);
          setAuthError(null);
          return true;
        }
        const msg = err?.message || 'فشل تسجيل تفويض الجلسة في Cloud Firestore';
        const isNetworkErr = isFirestoreOfflineOrUnreachableError(err);
        if (isNetworkErr) {
          // Decouple Firebase Auth from Firestore transport outage even on first sign-in on this device
          recordConnectionFailure('session_write', String(err?.code || 'unavailable'), msg, {
            fnName: 'registerVerifiedCloudSession'
          });
          recordVerifiedFirebaseGrant(user.uid, role, firebaseProof, expiresAtMs);
          setCurrentUser(user);
          setFirebaseAuthenticated(true);
          setSessionRole('owner');
          setSessionAccountKey(resolvedAccountKey);
          setSessionAccountName(resolvedAccountName || null);
          setSessionAuthorized(existingValidForReads);
          setCloudSessionWritable(false);
          setCloudDbStatus('offline');
          setCloudError('تعذر الاتصال بخادم Cloud Firestore حالياً — تم التحقق من هويتك والدخول بالوضع المحلي.');
          setAuthError(null);
          return true;
        }
        if (!isLoggingOutRef.current) {
          const permDenied = isPermissionDeniedError(err);
          recordConnectionFailure('session_write', String(err?.code || 'error'), msg, {
            fnName: 'registerVerifiedCloudSession'
          });
          if (permDenied) {
            setCloudAuthIssue('firestore_permission_denied');
            recordVerifiedFirebaseGrant(user.uid, role, firebaseProof, expiresAtMs);
            setCurrentUser(user);
            setFirebaseAuthenticated(true);
            setSessionAuthorized(existingValidForReads);
            setCloudSessionWritable(false);
            setCloudDbStatus('error');
            setSessionRole('owner');
            setSessionAccountKey(resolvedAccountKey);
            setSessionAccountName(resolvedAccountName || null);
            setCloudError(
              'تم رفض الكتابة من قواعد Firestore (permission-denied). تم توثيق دخولك وتفعيل الوضع المحلي الآمن لمنع توقف النظام أو تكرار المحاولات.'
            );
            setAuthError(null);
            return true;
          }
          setFirebaseAuthenticated(false);
          setSessionAuthorized(false);
          setCloudSessionWritable(false);
          setCloudDbStatus('error');
          const translatedError =
            msg === 'SESSION_UPGRADE_REQUIRES_ADMIN_CLEANUP'
              ? 'وثيقة الجلسة السابقة في store_sessions لا تحتوي على البريد المعتمد وتحتاج تنظيفاً إدارياً قبل المتابعة.'
              : msg === 'SESSION_ROLE_MISMATCH_REAUTH_REQUIRED'
              ? 'تعارضت بيانات الجلسة السحابية السابقة في store_sessions مع الحساب الحالي. يرجى الخروج وإعادة التحقق.'
              : msg;
          setAuthError(translatedError);
        }
        return false;
      }
    },
    [activateQuotaCircuitBreaker, isQuotaCooldownActive]
  );

  // Dual-Verification: Verify Firebase Client ID token on TOP STORE server & bind UID to approved admin slot
  const verifyFirebaseUserWithServer = useCallback(
    async (
      user: User,
      resolvedAccountKey: AdminAccountKey,
      resolvedAccountName: string,
      isNewUser = false
    ): Promise<boolean> => {
      if (isLoggingOutRef.current) return false;
      const memSession = getAuthSession();
      if (!memSession?.token || memSession.role !== 'owner') {
        setAuthError('انتهت جلسة التحقق الأولى. يرجى إدخال معرّف الحساب وكلمة المرور مجدداً.');
        return false;
      }

      if (user.isAnonymous) {
        await signOut(auth).catch(() => {});
        setCloudAuthIssue('email_unverified');
        setAuthError('الدخول المجهول معطل. يلزم توثيق الحساب عبر Google أو البريد الإلكتروني.');
        setNeedsInteractiveCloudSignIn(true);
        return false;
      }

      const userEmail = (user.email || '').trim().toLowerCase();
      if (!user.emailVerified || !userEmail) {
        setCloudAuthIssue('email_unverified');
        setAuthError('يجب أن يكون البريد الإلكتروني لحساب Firebase موثقاً (يمكنك الدخول عبر Google مباشرة).');
        setNeedsInteractiveCloudSignIn(true);
        return false;
      }

      if (memSession.expectedEmail && userEmail !== memSession.expectedEmail.trim().toLowerCase()) {
        await signOut(auth).catch(() => {});
        setCloudAuthIssue('email_mismatch');
        setAuthError('البريد الإلكتروني لحساب Firebase لا يطابق البريد المعتمد لهذا الحساب الإداري.');
        setNeedsInteractiveCloudSignIn(true);
        return false;
      }

      // Offline continuity if user was already verified previously on this device
      if (
        typeof navigator !== 'undefined' &&
        navigator.onLine === false &&
        memSession.firebaseProof &&
        hasValidVerifiedFirebaseGrant(user.uid, 'owner', memSession.firebaseProof)
      ) {
        return await registerVerifiedCloudSession(user, memSession.firebaseProof, 'owner', {
          isNewUser,
          accountKey: resolvedAccountKey,
          accountName: resolvedAccountName,
          accountEmail: userEmail
        });
      }

      let idToken = '';
      try {
        idToken = await user.getIdToken(true);
      } catch (tokErr: any) {
        setAuthError(tokErr?.message || 'تعذر الحصول على رمز التحقق من Firebase Auth.');
        return false;
      }

      let res: Response;
      try {
        res = await fetch('/api/auth/firebase-verify', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${memSession.token}`
          },
          body: JSON.stringify({ idToken })
        });
      } catch {
        if (memSession.firebaseProof && hasValidVerifiedFirebaseGrant(user.uid, 'owner', memSession.firebaseProof)) {
          return await registerVerifiedCloudSession(user, memSession.firebaseProof, 'owner', {
            isNewUser,
            accountKey: resolvedAccountKey,
            accountName: resolvedAccountName,
            accountEmail: userEmail
          });
        }
        setAuthError('تعذر الوصول إلى خادم التحقق المزدوج. تحقق من الاتصال ثم أعد المحاولة.');
        return false;
      }

      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success || !json?.firebaseProof || !json?.token) {
        const code = String(json?.errorCode || '');
        if (code === 'ADMIN_EMAIL_NOT_CONFIGURED') {
          setCloudAuthIssue('email_missing_on_server');
        } else if (code === 'FIREBASE_EMAIL_MISMATCH') {
          setCloudAuthIssue('email_mismatch');
          await signOut(auth).catch(() => {});
          setNeedsInteractiveCloudSignIn(true);
        } else if (code === 'EMAIL_NOT_VERIFIED') {
          setCloudAuthIssue('email_unverified');
          setNeedsInteractiveCloudSignIn(true);
        }
        setAuthError(
          json?.message
            ? String(json.message)
            : 'فشل التحقق المزدوج لحساب Firebase عبر الخادم.'
        );
        return false;
      }

      setAuthSession({
        ...memSession,
        token: String(json.token),
        uid: String(json.uid || user.uid),
        firebaseEmail: String(json.email || userEmail),
        firebaseIdToken: idToken,
        firebaseProof: String(json.firebaseProof),
        cloudDualVerified: true,
        issuedAtMs: Number(json.issuedAtMs || memSession.issuedAtMs),
        expiresAtMs: Number(json.expiresAtMs || memSession.expiresAtMs)
      });

      return await registerVerifiedCloudSession(user, String(json.firebaseProof), 'owner', {
        isNewUser,
        accountKey: resolvedAccountKey,
        accountName: resolvedAccountName,
        accountEmail: String(json.email || userEmail)
      });
    },
    [registerVerifiedCloudSession]
  );

  // Direct 1-Step Firebase Verification ("مثل أول"): verifies Google / Firebase ID Token directly against approved admin list
  const verifyDirectFirebaseUserWithServer = useCallback(
    async (user: User, isNewUser = false): Promise<boolean> => {
      if (isLoggingOutRef.current) return false;

      if (user.isAnonymous) {
        await signOut(auth).catch(() => {});
        setCloudAuthIssue('email_unverified');
        setAuthError('الدخول المجهول معطل. يلزم تسجيل الدخول عبر Google أو البريد الإلكتروني المعتمد.');
        return false;
      }

      const userEmail = (user.email || '').trim().toLowerCase();
      if (!user.emailVerified || !userEmail) {
        await signOut(auth).catch(() => {});
        setCloudAuthIssue('email_unverified');
        setAuthError('يجب أن يكون البريد الإلكتروني لحساب Firebase موثقاً (يمكنك الدخول عبر Google مباشرة).');
        return false;
      }

      let idToken = '';
      try {
        idToken = await user.getIdToken(true);
      } catch (tokErr: any) {
        setAuthError(tokErr?.message || 'تعذر الحصول على رمز التحقق من Firebase Auth.');
        return false;
      }

      let res: Response;
      try {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timeoutId = controller ? setTimeout(() => controller.abort(), 15_000) : null;
        try {
          res = await fetch('/api/auth/firebase-direct', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ idToken }),
            ...(controller ? { signal: controller.signal } : {})
          });
        } finally {
          if (timeoutId) clearTimeout(timeoutId);
        }
      } catch {
        setAuthError('تعذر الاتصال بخادم التحقق الخلفي. يرجى التحقق من اتصال الإنترنت ثم إعادة المحاولة.');
        return false;
      }

      const json = await res.json().catch(() => null);
      if (
        !res.ok ||
        !json?.success ||
        !json?.token ||
        !json?.firebaseProof ||
        !isValidAdminAccountKey(json?.accountKey)
      ) {
        const code = String(json?.errorCode || '');
        if (code === 'FIREBASE_EMAIL_NOT_AUTHORIZED') {
          setCloudAuthIssue('email_mismatch');
          await signOut(auth).catch(() => {});
        } else if (code === 'EMAIL_NOT_VERIFIED') {
          setCloudAuthIssue('email_unverified');
          await signOut(auth).catch(() => {});
        }
        setAuthError(
          json?.message
            ? String(json.message)
            : `تعذر التحقق من الصلاحية عبر الخادم (HTTP ${res.status}).`
        );
        return false;
      }

      const accountKey = json.accountKey as AdminAccountKey;
      const accountName = String(json.accountName || 'مدير النظام').trim();
      const verifiedEmail = String(json.email || userEmail).trim().toLowerCase();
      const issuedAtMs = Number(json.issuedAtMs || Date.now());
      const expiresAtMs = Number(json.expiresAtMs || issuedAtMs + 24 * 60 * 60 * 1000);

      setAuthSession({
        token: String(json.token),
        role: 'owner',
        accountKey,
        accountId: String(json.accountId || accountKey),
        accountName,
        identifier: verifiedEmail,
        expectedEmail: verifiedEmail,
        firebaseEmail: verifiedEmail,
        firebaseIdToken: idToken,
        firebaseProof: String(json.firebaseProof),
        cloudDualVerified: true,
        cloudAuthMode: 'firebase_client_auth',
        uid: String(json.uid || user.uid),
        issuedAtMs,
        expiresAtMs
      });

      return await registerVerifiedCloudSession(user, String(json.firebaseProof), 'owner', {
        isNewUser,
        accountKey,
        accountName,
        accountEmail: verifiedEmail
      });
    },
    [registerVerifiedCloudSession]
  );

  const tryRecoverCloudSession = useCallback(async (): Promise<boolean> => {
    if (isLoggingOutRef.current) return false;
    if (recoveryPromiseRef.current) {
      return await recoveryPromiseRef.current;
    }

    const now = Date.now();
    if (now - lastRecoveryAttemptRef.current < 15_000) {
      return false;
    }
    lastRecoveryAttemptRef.current = now;

    const run = (async () => {
      try {
        if (isLoggingOutRef.current) return false;
        const mem = getAuthSession();
        if (!mem?.token || mem.role !== 'owner' || !isValidAdminAccountKey(mem.accountKey)) return false;

        let user = auth.currentUser;
        if (!user && mem.cloudAuthMode === 'custom_token') {
          const tokRes = await fetch('/api/auth/firebase-token', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${mem.token}`
            },
            body: JSON.stringify({ uid: mem.uid })
          });
          if (tokRes.ok) {
            const tokJson = await tokRes.json().catch(() => null);
            if (tokJson?.firebaseCustomToken) {
              const cred = await signInWithCustomToken(auth, tokJson.firebaseCustomToken);
              user = cred.user;
            }
          }
          if (!user || isLoggingOutRef.current) return false;
          return await registerVerifiedCloudSession(user, mem.firebaseProof, 'owner', {
            accountKey: mem.accountKey,
            accountName: mem.accountName
          });
        }

        if (!user || user.isAnonymous || isLoggingOutRef.current) return false;
        return await verifyFirebaseUserWithServer(user, mem.accountKey, mem.accountName, false);
      } catch {
        return false;
      } finally {
        recoveryPromiseRef.current = null;
      }
    })();

    recoveryPromiseRef.current = run;
    return await run;
  }, [registerVerifiedCloudSession, verifyFirebaseUserWithServer]);

  tryRecoverRef.current = tryRecoverCloudSession;

  // Periodic keepalive renewal while session is active so >24h open tabs stay authorized without excess writes
  useEffect(() => {
    if (!sessionAuthorized || !currentUser) return;

    const renewIfNeeded = () => {
      if (isLoggingOutRef.current || isQuotaCooldownActive()) return;
      const mem = getAuthSession();
      const user = auth.currentUser;
      if (!mem?.firebaseProof || !user || mem.role !== 'owner' || !isValidAdminAccountKey(mem.accountKey)) return;
      if (Date.now() - lastSessionKeepaliveRef.current < 12 * 60 * 60 * 1000) return;
      void registerVerifiedCloudSession(user, mem.firebaseProof, 'owner', {
        accountKey: mem.accountKey,
        accountName: mem.accountName,
        accountEmail: mem.firebaseEmail || user.email || undefined
      });
    };

    const intervalId = setInterval(renewIfNeeded, 2 * 60 * 60 * 1000);
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        renewIfNeeded();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      clearInterval(intervalId);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [sessionAuthorized, currentUser, registerVerifiedCloudSession, isQuotaCooldownActive]);

  const mapFirebaseSignInError = useCallback((error: any): string => {
    const code = String(error?.code || '');
    if (code === 'auth/invalid-custom-token' || code === 'auth/custom-token-mismatch') {
      setCloudAuthIssue('custom_token_failed');
      return 'رمز المصادقة المخصص (Custom Token) غير صالح أو لا يطابق مشروع Firebase الحالي. يرجى المتابعة عبر Google أو البريد الإلكتروني.';
    }
    if (code === 'auth/operation-not-allowed' || code === 'auth/admin-restricted-operation') {
      setCloudAuthIssue('provider_disabled');
      return 'طريقة الدخول هذه غير مفعلة بعد في إعدادات Firebase Authentication.';
    }
    if (code === 'auth/popup-blocked') {
      setCloudAuthIssue('popup_blocked');
      return 'تم حظر نافذة تسجيل الدخول المنبثقة. يرجى السماح بالنوافذ المنبثقة أو الدخول بالبريد الإلكتروني وكلمة المرور.';
    }
    if (code === 'auth/unauthorized-domain') {
      setCloudAuthIssue('unauthorized_domain');
      return 'نطاق الموقع الحالي غير مضاف في Authorized Domains ضمن إعدادات Firebase Authentication.';
    }
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      return 'تم إغلاق نافذة تسجيل الدخول قبل إتمام التحقق. يرجى المحاولة مرة أخرى.';
    }
    if (code === 'auth/account-exists-with-different-credential') {
      setCloudAuthIssue('provider_disabled');
      return 'هذا البريد مسجل بطريقة دخول مختلفة في Firebase Authentication. جرّب الدخول عبر Google أو البريد الإلكتروني وكلمة المرور.';
    }
    if (code === 'auth/network-request-failed') {
      return 'تعذر الاتصال بخوادم Firebase Authentication. تحقق من اتصال الإنترنت ثم أعد المحاولة.';
    }
    if (
      code === 'auth/invalid-credential' ||
      code === 'auth/wrong-password' ||
      code === 'auth/user-not-found' ||
      code === 'auth/invalid-email'
    ) {
      return 'بيانات البريد الإلكتروني أو كلمة المرور غير مطابقة لحساب Firebase Auth.';
    }
    if (code === 'auth/too-many-requests') {
      return 'تم تجاوز عدد محاولات التحقق المسموحة مؤقتاً. يرجى الانتظار دقائق ثم المحاولة.';
    }
    return error?.message || 'تعذر بدء جلسة المصادقة السحابية عبر Firebase Auth.';
  }, []);

  const signInDirectWithGoogle = useCallback(async (): Promise<boolean> => {
    if (logoutPromiseRef.current) {
      await logoutPromiseRef.current.catch(() => {});
    }
    isLoggingOutRef.current = false;
    setAuthError(null);
    setCloudAuthIssue('none');

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setAuthError('يلزم الاتصال بالإنترنت لإتمام تسجيل الدخول عبر Google.');
      return false;
    }

    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      recordFirebaseAuthCall();
      const cred = await signInWithPopup(auth, provider);
      return await verifyDirectFirebaseUserWithServer(cred.user, false);
    } catch (error: any) {
      setAuthError(mapFirebaseSignInError(error));
      return false;
    }
  }, [mapFirebaseSignInError, verifyDirectFirebaseUserWithServer]);

  const signInDirectWithEmailPassword = useCallback(
    async (email: string, password: string): Promise<boolean> => {
      if (logoutPromiseRef.current) {
        await logoutPromiseRef.current.catch(() => {});
      }
      isLoggingOutRef.current = false;
      setAuthError(null);
      setCloudAuthIssue('none');

      const cleanEmail = email
        .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
        .trim()
        .toLowerCase();
      const cleanPass = password
        .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
        .trim();

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || !cleanPass) {
        setAuthError('يرجى إدخال بريد إلكتروني صحيح وكلمة المرور.');
        return false;
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setAuthError('يلزم الاتصال بالإنترنت لإتمام المصادقة عبر Firebase Auth.');
        return false;
      }

      try {
        if (auth.currentUser && (auth.currentUser.email || '').trim().toLowerCase() !== cleanEmail) {
          await signOut(auth).catch(() => {});
        }
        recordFirebaseAuthCall();
        const cred = await signInWithEmailAndPassword(auth, cleanEmail, cleanPass);
        return await verifyDirectFirebaseUserWithServer(cred.user, false);
      } catch (error: any) {
        setAuthError(mapFirebaseSignInError(error));
        return false;
      }
    },
    [mapFirebaseSignInError, verifyDirectFirebaseUserWithServer]
  );

  const continueWithCurrentFirebaseUser = useCallback(async (): Promise<boolean> => {
    if (logoutPromiseRef.current) {
      await logoutPromiseRef.current.catch(() => {});
    }
    isLoggingOutRef.current = false;
    setAuthError(null);
    setCloudAuthIssue('none');

    const user = auth.currentUser;
    if (!user || user.isAnonymous || !user.emailVerified || !user.email) {
      setAuthError('لا توجد جلسة Firebase نشطة. يرجى تسجيل الدخول عبر Google أو البريد الإلكتروني.');
      return false;
    }

    return await verifyDirectFirebaseUserWithServer(user, false);
  }, [verifyDirectFirebaseUserWithServer]);

  const signInCloudWithGoogle = useCallback(async (): Promise<boolean> => {
    if (logoutPromiseRef.current) {
      await logoutPromiseRef.current.catch(() => {});
    }
    isLoggingOutRef.current = false;
    setAuthError(null);
    setCloudAuthIssue('none');

    const memSession = getAuthSession();
    if (!memSession || memSession.role !== 'owner' || !isValidAdminAccountKey(memSession.accountKey)) {
      setAuthError('يرجى إتمام الخطوة الأولى (المعرّف وكلمة المرور) أولاً.');
      return false;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setAuthError('يلزم الاتصال بالإنترنت لإتمام التحقق السحابي عبر Google.');
      return false;
    }

    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({
        ...(memSession.expectedEmail ? { login_hint: memSession.expectedEmail } : {}),
        prompt: 'select_account'
      });
      recordFirebaseAuthCall();
      const cred = await signInWithPopup(auth, provider);
      return await verifyFirebaseUserWithServer(
        cred.user,
        memSession.accountKey,
        memSession.accountName,
        false
      );
    } catch (error: any) {
      setAuthError(mapFirebaseSignInError(error));
      return false;
    }
  }, [mapFirebaseSignInError, verifyFirebaseUserWithServer]);

  const signInCloudWithEmailPassword = useCallback(
    async (email: string, password: string): Promise<boolean> => {
      if (logoutPromiseRef.current) {
        await logoutPromiseRef.current.catch(() => {});
      }
      isLoggingOutRef.current = false;
      setAuthError(null);
      setCloudAuthIssue('none');

      const memSession = getAuthSession();
      if (!memSession || memSession.role !== 'owner' || !isValidAdminAccountKey(memSession.accountKey)) {
        setAuthError('يرجى إتمام الخطوة الأولى (المعرّف وكلمة المرور) أولاً.');
        return false;
      }

      const cleanEmail = email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || !password.trim()) {
        setAuthError('يرجى إدخال بريد إلكتروني صحيح وكلمة مرور Firebase.');
        return false;
      }

      if (memSession.expectedEmail && cleanEmail !== memSession.expectedEmail.trim().toLowerCase()) {
        setCloudAuthIssue('email_mismatch');
        setAuthError('البريد الإلكتروني المدخل لا يطابق البريد المعتمد لهذا الحساب الإداري.');
        return false;
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setAuthError('يلزم الاتصال بالإنترنت لإتمام المصادقة عبر Firebase Auth.');
        return false;
      }

      try {
        if (auth.currentUser && (auth.currentUser.email || '').trim().toLowerCase() !== cleanEmail) {
          await signOut(auth).catch(() => {});
        }
        recordFirebaseAuthCall();
        const cred = await signInWithEmailAndPassword(auth, cleanEmail, password.trim());
        return await verifyFirebaseUserWithServer(
          cred.user,
          memSession.accountKey,
          memSession.accountName,
          false
        );
      } catch (error: any) {
        setAuthError(mapFirebaseSignInError(error));
        return false;
      }
    },
    [mapFirebaseSignInError, verifyFirebaseUserWithServer]
  );

  const connectCloudWithPasswordSession = useCallback(
    async (
      explicitProof?: string,
      explicitRole?: SyncAuthRole,
      explicitCustomToken?: string,
      explicitAccountKey?: AdminAccountKey,
      explicitAccountName?: string,
      emailPasswordFallback?: { email?: string; password?: string; silentAttempt?: boolean }
    ): Promise<boolean> => {
      if (logoutPromiseRef.current) {
        await logoutPromiseRef.current.catch(() => {});
      }
      isLoggingOutRef.current = false;
      setAuthError(null);

      const memSession = getAuthSession();
      const proof = explicitProof || memSession?.firebaseProof;
      const customToken = explicitCustomToken || memSession?.firebaseCustomToken;
      const role = explicitRole || memSession?.role;
      const resolvedAccountKey =
        explicitAccountKey || (memSession && isValidAdminAccountKey(memSession.accountKey) ? memSession.accountKey : null);
      const resolvedAccountName = explicitAccountName || memSession?.accountName || '';

      if (!proof || role !== 'owner' || !resolvedAccountKey) {
        setAuthError('يرجى تسجيل الدخول بأحد الحسابين الإداريين المعتمدين لتفعيل التفويض السحابي.');
        setFirebaseAuthenticated(false);
        setSessionAuthorized(false);
        return false;
      }

      let user = auth.currentUser;

      if (customToken) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false && !user) {
          setAuthError('يتطلب أول دخول مصادقة Firebase Auth عبر الإنترنت.');
          setFirebaseAuthenticated(false);
          setSessionAuthorized(false);
          return false;
        }
        try {
          if (user) {
            await signOut(auth).catch(() => {});
          }
          recordFirebaseAuthCall();
          const cred = await signInWithCustomToken(auth, customToken);
          setCloudAuthIssue('none');
          setNeedsInteractiveCloudSignIn(false);
          return await registerVerifiedCloudSession(cred.user, proof, 'owner', {
            isNewUser: false,
            accountKey: resolvedAccountKey,
            accountName: resolvedAccountName
          });
        } catch (error: any) {
          setAuthError(mapFirebaseSignInError(error));
          return false;
        }
      }

      // Standard Firebase Client Auth Mode (Google / Email+Password) + Server Dual-Verification
      const expectedEmail = (memSession?.expectedEmail || emailPasswordFallback?.email || '').trim().toLowerCase();
      if (user) {
        const currentEmail = (user.email || '').trim().toLowerCase();
        const matchesExpected = !expectedEmail || (Boolean(currentEmail) && currentEmail === expectedEmail);
        if (!user.isAnonymous && user.emailVerified && matchesExpected) {
          const verifiedOk = await verifyFirebaseUserWithServer(
            user,
            resolvedAccountKey,
            resolvedAccountName,
            false
          );
          if (verifiedOk) return true;
        } else {
          await signOut(auth).catch(() => {});
          user = null;
        }
      }

      // Optional seamless Firebase Email/Password sign-in attempt when identifier itself is an email
      const candidateEmail = (emailPasswordFallback?.email || expectedEmail || '').trim().toLowerCase();
      if (
        !user &&
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidateEmail) &&
        emailPasswordFallback?.password &&
        (typeof navigator === 'undefined' || navigator.onLine !== false)
      ) {
        try {
          const cred = await signInWithEmailAndPassword(auth, candidateEmail, emailPasswordFallback.password);
          return await verifyFirebaseUserWithServer(
            cred.user,
            resolvedAccountKey,
            resolvedAccountName,
            false
          );
        } catch (err: any) {
          if (!emailPasswordFallback.silentAttempt) {
            setAuthError(mapFirebaseSignInError(err));
            return false;
          }
          // When silent attempt fails (e.g., account uses Google Sign-In instead of Email/Password),
          // prompt user smoothly to Step 2 inside LockScreen without scaring them with an error.
        }
      }

      setNeedsInteractiveCloudSignIn(true);
      return false;
    },
    [mapFirebaseSignInError, registerVerifiedCloudSession, verifyFirebaseUserWithServer]
  );

  const logout = useCallback(async (options?: { revokeCloudSession?: boolean }) => {
    if (logoutPromiseRef.current) {
      return await logoutPromiseRef.current;
    }

    const op = (async () => {
      isLoggingOutRef.current = true;

      // 1. Tear down all active Firestore onSnapshot listeners cleanly
      const unsubs: Array<() => void> = Array.from(activeUnsubsRef.current.values());
      activeUnsubsRef.current.clear();
      for (const unsub of unsubs) {
        try {
          unsub();
        } catch {
          // ignore cleanup error
        }
      }

      // 2. Clear client in-memory authorization immediately (0 Firestore writes on normal lock/logout!)
      clearAuthSession();
      setFirebaseAuthenticated(false);
      setSessionAuthorized(false);
      setCloudSessionWritable(false);
      setSessionRole(null);
      setSessionAccountKey(null);
      setSessionAccountName(null);
      setNeedsInteractiveCloudSignIn(false);
      setCloudAuthIssue('none');
      setFirebaseRealtimeStatus('idle');

      await new Promise((resolve) => setTimeout(resolve, 60));

      try {
        if (options?.revokeCloudSession) {
          const user = auth.currentUser;
          if (user && !isQuotaCooldownActive()) {
            try {
              const sRef = doc(db, 'store_sessions', user.uid);
              await runNoBackoffTransaction(async (tx) => {
                const snap = await tx.get(sRef);
                if (snap.exists() && snap.data()?.uid === user.uid) {
                  tx.update(sRef, {
                    revoked: true,
                    updatedAt: serverTimestamp()
                  });
                }
              }, false);
            } catch (revErr) {
              if (isQuotaExceededError(revErr)) {
                activateQuotaCircuitBreaker(revErr);
              }
            }
          }
          await signOut(auth);
        }
      } catch (error) {
        console.error('Sign-Out failed:', error);
      } finally {
        isLoggingOutRef.current = false;
        logoutPromiseRef.current = null;
      }
    })();

    logoutPromiseRef.current = op;
    return await op;
  }, [activateQuotaCircuitBreaker, isQuotaCooldownActive]);

  const testConnectionNow = useCallback(async () => {
    const res = await testFirestoreConnection();
    recordSuccessfulFirestoreRead(1, 512, 'testConnectionNow');
    if (res.online) {
      setCloudDbStatus('available');
    } else if (res.message.includes('الحصة') || res.message.toLowerCase().includes('quota')) {
      setCloudDbStatus('read_quota_exceeded');
    }
    return res;
  }, []);

  const cleanupOldVersionedShards = useCallback(
    async (versionId: string, chunkCount: number) => {
      if (!/^v_[0-9]+$/.test(versionId) || chunkCount <= 0) return;
      if (isQuotaCooldownActive('write')) return;
      try {
        let deleted = 0;
        for (let start = 0; start < chunkCount; start += 10) {
          if (isQuotaCooldownActive('write')) return;
          const end = Math.min(start + 10, chunkCount);
          await runNoBackoffTransaction(async (tx) => {
            for (let i = start; i < end; i++) {
              tx.delete(doc(db, 'store_shards', `main_backup_${versionId}_c_${i}`));
            }
          }, false);
          deleted += end - start;
        }
        if (deleted > 0) {
          recordFirestoreDelete(deleted, 'cleanupOldVersionedShards');
        }
      } catch (err) {
        if (isQuotaExceededError(err)) {
          activateQuotaCircuitBreaker(err, 'write');
        }
        // Best-effort cleanup only
      }
    },
    [activateQuotaCircuitBreaker, isQuotaCooldownActive]
  );

  const saveStoreToCloud = useCallback(
    async (
      stateJson: string,
      summary: string = 'تحديث المزامنة السحابية',
      counts?: CloudSaveCounts,
      originDeviceId?: string,
      options?: CloudSaveOptions
    ): Promise<CloudSaveResult> => {
      const activeUser = auth.currentUser || currentUser;
      if (!activeUser || !sessionAuthorized) {
        return {
          ok: false,
          status: 'error',
          errorMessage: 'الجلسة السحابية غير مفوضة. يرجى تسجيل الدخول.'
        };
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return {
          ok: false,
          status: 'offline',
          errorMessage: 'لا يوجد اتصال بالإنترنت — تم حفظ التغييرات محلياً بانتظار المزامنة.'
        };
      }

      if (!options?.ignoreQuotaCooldown && isQuotaCooldownActive()) {
        return {
          ok: false,
          status: 'quota_exceeded',
          errorMessage: FIRESTORE_QUOTA_ERROR_MESSAGE_AR
        };
      }

      const opId = ++activeOpRef.current;
      setIsSyncing(true);
      setCloudError(null);
      const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const statePath = 'store_state/main_backup';

      try {
        const currentDev = getOrCreateCurrentDevice();
        const deviceId = sanitizeDocId(originDeviceId || currentDev.deviceId);

        // Compress payload using native gzip when beneficial (~90% write-unit savings)
        const payloadToStore = await compressCloudPayload(stateJson);
        const totalChars = payloadToStore.length;
        const checksum = await computeSha256Hex(payloadToStore);
        const chunkLimit = payloadToStore.startsWith(GZIP_PAYLOAD_PREFIX)
          ? ASCII_CHUNK_CHAR_SIZE
          : UTF8_CHUNK_CHAR_SIZE;

        const chunks: string[] = [];
        for (let i = 0; i < totalChars; i += chunkLimit) {
          chunks.push(payloadToStore.slice(i, i + chunkLimit));
        }
        if (chunks.length === 0) {
          chunks.push('{}');
        }

        const shardChecksums = await Promise.all(chunks.map((c) => computeSha256Hex(c)));

        const stateRef = doc(db, 'store_state', 'main_backup');
        let currentManifestSnap;
        try {
          currentManifestSnap = await getDocFromServer(stateRef);
        } catch (readErr: any) {
          if (isLoggingOutRef.current) {
            return { ok: false, status: 'error', errorMessage: 'تم تسجيل الخروج.' };
          }
          if (isQuotaExceededError(readErr)) {
            activateQuotaCircuitBreaker(readErr);
            return { ok: false, status: 'quota_exceeded', errorMessage: FIRESTORE_QUOTA_ERROR_MESSAGE_AR };
          }
          if (isPermissionDeniedError(readErr) && (await tryRecoverCloudSession())) {
            try {
              currentManifestSnap = await getDocFromServer(stateRef);
            } catch (retryErr: any) {
              if (isQuotaExceededError(retryErr)) {
                activateQuotaCircuitBreaker(retryErr);
                return { ok: false, status: 'quota_exceeded', errorMessage: FIRESTORE_QUOTA_ERROR_MESSAGE_AR };
              }
              const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
              handleFirestoreError(retryErr, OperationType.GET, statePath);
              return { ok: false, status: 'error', errorMessage: retryMsg };
            }
          } else {
            const msg = readErr instanceof Error ? readErr.message : String(readErr);
            if (msg.includes('offline') || msg.includes('Failed to get document')) {
              return { ok: false, status: 'offline', errorMessage: 'تعذر الوصول إلى خادم Cloud Firestore.' };
            }
            handleFirestoreError(readErr, OperationType.GET, statePath);
            return { ok: false, status: 'error', errorMessage: msg };
          }
        }

        const stateExists = currentManifestSnap.exists();
        const remoteData = stateExists ? currentManifestSnap.data() : null;
        const currentRemoteRev = remoteData ? Number(remoteData.revision || 0) : 0;
        const previousActiveVersionId = remoteData?.activeVersionId as string | undefined;
        const previousChunkCount = Number(remoteData?.chunkCount || 0);

        // Zero-write short-circuit: identical payload already stored remotely (do NOT clear active write-quota lock)
        if (stateExists && remoteData?.checksum && remoteData.checksum === checksum) {
          setCloudRevision(currentRemoteRev);
          setLastCloudSyncAt(new Date().toLocaleTimeString('ar-YE'));
          return {
            ok: true,
            status: 'synced',
            revision: currentRemoteRev,
            activeVersionId: previousActiveVersionId,
            checksum,
            chunkCount: previousChunkCount
          };
        }

        if (
          stateExists &&
          options?.expectedBaseRevision !== undefined &&
          currentRemoteRev !== options.expectedBaseRevision
        ) {
          return {
            ok: false,
            status: 'conflict',
            remoteRevision: currentRemoteRev
          };
        }

        const newRevision = Math.max(Date.now(), currentRemoteRev + 1);
        const newVersionId = `v_${newRevision}`;

        // Bootstrap state manifest first ONLY if brand-new empty DB (so shard exists() rule passes)
        if (!stateExists) {
          await runNoBackoffTransaction(async (tx) => {
            const checkSnap = await tx.get(stateRef);
            if (!checkSnap.exists()) {
              tx.set(stateRef, {
                id: 'main_backup',
                userId: activeUser.uid,
                version: '2.1.0',
                storageMode: 'chunked_v2',
                chunkCount: 0,
                totalChars: 0,
                revision: 0,
                originDeviceId: deviceId,
                deviceId,
                dataJson: '',
                summary: 'تهيئة سجل المتجر',
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp()
              });
            }
          });
        }

        // Stage ALL immutable versioned shards BEFORE updating manifest (zero WriteStream backoff)
        const SHARD_BATCH_SIZE = 6;
        for (let start = 0; start < chunks.length; start += SHARD_BATCH_SIZE) {
          const end = Math.min(start + SHARD_BATCH_SIZE, chunks.length);
          await runNoBackoffTransaction(async (tx) => {
            for (let i = start; i < end; i++) {
              const shardId = `main_backup_${newVersionId}_c_${i}`;
              tx.set(doc(db, 'store_shards', shardId), {
                id: shardId,
                stateId: 'main_backup',
                userId: activeUser.uid,
                versionId: newVersionId,
                shardIndex: i,
                chunkCount: chunks.length,
                revision: newRevision,
                checksum: shardChecksums[i],
                payload: chunks[i],
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp()
              });
            }
          });
        }

        const deviceDocId = buildUserScopedDocId(deviceId, activeUser.uid);
        const deviceRef = doc(db, 'connected_devices', deviceDocId);

        const latencyMs = Math.max(
          1,
          Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0)
        );
        const nowIso = new Date().toISOString();
        const shouldUpdateDeviceTelemetry =
          Date.now() - lastDeviceTelemetryWriteRef.current > DEVICE_TELEMETRY_THROTTLE_MS;

        // Atomic Manifest Switch via Single-Attempt Firestore Transaction
        // (Decoupled from device telemetry so re-auth / UID changes on connected_devices never abort store saves)
        try {
          await runNoBackoffTransaction(async (tx) => {
            const txStateSnap = await tx.get(stateRef);
            const txRemoteRev = txStateSnap.exists() ? Number(txStateSnap.data()?.revision || 0) : 0;
            if (
              txStateSnap.exists() &&
              options?.expectedBaseRevision !== undefined &&
              txRemoteRev !== options.expectedBaseRevision &&
              txRemoteRev !== 0
            ) {
              throw new Error(`VERSION_CONFLICT:${txRemoteRev}`);
            }

            const manifestMutable: Record<string, any> = {
              userId: activeUser.uid,
              version: '2.1.0',
              activeVersionId: newVersionId,
              storageMode: 'chunked_v2',
              chunkCount: chunks.length,
              totalChars,
              revision: newRevision,
              baseRevision: txRemoteRev,
              baseCheckpointRev: newRevision,
              deltaSeq: 0,
              checksum,
              originDeviceId: deviceId,
              deviceId,
              schemaVersion: 2,
              tombstonesCount: Number(options?.tombstonesCount || 0),
              pendingConflictsCount: Number(options?.pendingConflictsCount || 0),
              dataJson: '',
              summary: summary.slice(0, 500),
              updatedAt: serverTimestamp()
            };

            if (txStateSnap.exists()) {
              tx.update(stateRef, manifestMutable);
            } else {
              tx.set(stateRef, {
                id: 'main_backup',
                ...manifestMutable,
                createdAt: serverTimestamp()
              });
            }
          });
        } catch (txErr: any) {
          if (isQuotaExceededError(txErr)) {
            activateQuotaCircuitBreaker(txErr);
            recordFailedFirestoreWrite(FIRESTORE_QUOTA_ERROR_MESSAGE_AR);
            return {
              ok: false,
              status: 'quota_exceeded',
              errorMessage: FIRESTORE_QUOTA_ERROR_MESSAGE_AR
            };
          }
          const msg = txErr instanceof Error ? txErr.message : String(txErr);
          if (msg.startsWith('VERSION_CONFLICT:')) {
            const conflictRev = Number(msg.split(':')[1] || 0);
            void cleanupOldVersionedShards(newVersionId, chunks.length);
            return {
              ok: false,
              status: 'conflict',
              remoteRevision: conflictRev
            };
          }
          void cleanupOldVersionedShards(newVersionId, chunks.length);
          throw txErr;
        }

        // Best-effort user-scoped device telemetry upsert AFTER store_state commits
        let deviceWriteCount = 0;
        if (shouldUpdateDeviceTelemetry && !isQuotaCooldownActive()) {
          try {
            await runNoBackoffTransaction(async (tx) => {
              const txDeviceSnap = await tx.get(deviceRef);
              const deviceMutable = {
                deviceName: currentDev.deviceName.slice(0, 128),
                deviceType: currentDev.deviceType,
                browser: currentDev.browser.slice(0, 128),
                os: currentDev.os.slice(0, 128),
                syncType: 'firebase_push' as const,
                syncStatus:
                  Number(options?.pendingConflictsCount || 0) > 0
                    ? ('conflict' as const)
                    : ('success' as const),
                customersCount: counts?.customersCount ?? 0,
                ordersCount: counts?.ordersCount ?? 0,
                expensesCount: counts?.expensesCount ?? 0,
                journalEntriesCount: counts?.journalEntriesCount ?? 0,
                latencyMs,
                lastSyncIso: nowIso,
                updatedAt: serverTimestamp()
              };

              if (txDeviceSnap.exists()) {
                tx.update(deviceRef, {
                  userId: activeUser.uid,
                  ...deviceMutable
                });
              } else {
                tx.set(deviceRef, {
                  deviceId,
                  userId: activeUser.uid,
                  ...deviceMutable,
                  createdAt: serverTimestamp()
                });
              }
            }, false);
            lastDeviceTelemetryWriteRef.current = Date.now();
            deviceWriteCount = 1;
          } catch (devErr) {
            if (isQuotaExceededError(devErr)) {
              activateQuotaCircuitBreaker(devErr);
            }
            console.warn('Non-fatal device telemetry upsert notice:', devErr);
          }
        }
        recordSuccessfulFirestoreWrite(chunks.length + 1 + deviceWriteCount, payloadToStore.length + 1024, 'saveStoreToCloud');

        // Safely clean up prior temporary versioned shards only for authenticated admin sessions
        const activeRoleForCleanup = sessionRole || getAuthSession()?.role;
        const canDeleteShards = activeRoleForCleanup === 'owner';
        if (
          canDeleteShards &&
          previousActiveVersionId &&
          previousActiveVersionId !== newVersionId &&
          /^v_[0-9]+$/.test(previousActiveVersionId) &&
          previousChunkCount > 0
        ) {
          setTimeout(() => {
            void cleanupOldVersionedShards(previousActiveVersionId, previousChunkCount);
          }, 8000);
        }

        if (!quotaLockRef.current?.isDailyLimit) {
          resetQuotaCooldown();
        }
        setCloudDbStatus('available');
        setCloudRevision(newRevision);
        setLastCloudSyncAt(new Date().toLocaleTimeString('ar-YE'));
        setChunkInfo({
          storageMode: 'chunked_v2',
          chunkCount: chunks.length,
          totalChars,
          revision: newRevision,
          baseCheckpointRev: newRevision,
          deltaSeq: 0,
          activeVersionId: newVersionId,
          checksum,
          originDeviceId: deviceId,
          updatedAtIso: nowIso
        });

        return {
          ok: true,
          status: 'synced',
          revision: newRevision,
          baseCheckpointRev: newRevision,
          deltaSeq: 0,
          activeVersionId: newVersionId,
          checksum,
          chunkCount: chunks.length
        };
      } catch (err: any) {
        if (isQuotaExceededError(err)) {
          activateQuotaCircuitBreaker(err);
          recordFailedFirestoreWrite(FIRESTORE_QUOTA_ERROR_MESSAGE_AR);
          return {
            ok: false,
            status: 'quota_exceeded',
            errorMessage: FIRESTORE_QUOTA_ERROR_MESSAGE_AR
          };
        }
        const msg = err instanceof Error ? err.message : String(err);
        recordFailedFirestoreWrite(msg);
        const isOffline = isFirestoreOfflineOrUnreachableError(err);
        setCloudError(msg);
        if (isOffline) {
          return { ok: false, status: 'offline', errorMessage: 'انقطع الاتصال بالإنترنت أثناء الحفظ السحابي.' };
        }
        try {
          handleFirestoreError(err, OperationType.WRITE, statePath);
        } catch (handled: any) {
          return { ok: false, status: 'error', errorMessage: handled?.message || msg };
        }
        return { ok: false, status: 'error', errorMessage: msg };
      } finally {
        if (opId === activeOpRef.current) {
          setIsSyncing(false);
        }
      }
    },
    [
      currentUser,
      sessionAuthorized,
      sessionRole,
      cleanupOldVersionedShards,
      isQuotaCooldownActive,
      activateQuotaCircuitBreaker,
      resetQuotaCooldown,
      tryRecoverCloudSession
    ]
  );

  const saveStoreDeltaToCloud = useCallback(
    async (
      deltaOpsJson: string,
      opsCount: number,
      summary: string = 'مزامنة تفاضلية للحقول المعدلة فقط',
      originDeviceId?: string,
      options?: { expectedBaseRevision?: number; baseCheckpointRev?: number; ignoreQuotaCooldown?: boolean }
    ): Promise<CloudDeltaSaveResult> => {
      const activeUser = auth.currentUser || currentUser;
      if (!activeUser || !sessionAuthorized) {
        return {
          ok: false,
          status: 'error',
          errorMessage: 'الجلسة السحابية غير مفوضة أو لم تُكتب في السحابة بعد.'
        };
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return {
          ok: false,
          status: 'offline',
          errorMessage: 'لا يوجد اتصال بالإنترنت — تم حفظ العمليات محلياً.'
        };
      }

      if (!options?.ignoreQuotaCooldown && isQuotaCooldownActive()) {
        return {
          ok: false,
          status: 'quota_exceeded',
          errorMessage: FIRESTORE_QUOTA_ERROR_MESSAGE_AR
        };
      }

      if (deltaOpsJson.length > MAX_DELTA_PAYLOAD_CHARS) {
        return { ok: false, status: 'needs_checkpoint' };
      }

      const opId = ++activeOpRef.current;
      setIsSyncing(true);
      setCloudError(null);
      const stateRef = doc(db, 'store_state', 'main_backup');

      try {
        const currentDev = getOrCreateCurrentDevice();
        const deviceId = sanitizeDocId(originDeviceId || currentDev.deviceId);
        const deltaChecksum = await computeSha256Hex(deltaOpsJson);

        let committedRev = 0;
        let committedBaseCp = 0;
        let committedSeq = 0;

        const execDeltaTx = async () => {
          await runNoBackoffTransaction(async (tx) => {
            const txStateSnap = await tx.get(stateRef);
            if (!txStateSnap.exists()) {
              throw new Error('NEEDS_CHECKPOINT');
            }
            const txData = txStateSnap.data();
            const txRemoteRev = Number(txData?.revision || 0);
            const txBaseCheckpointRev = Number(txData?.baseCheckpointRev || 0);
            const txDeltaSeq = Number(txData?.deltaSeq || 0);

            if (
              options?.expectedBaseRevision !== undefined &&
              txRemoteRev !== options.expectedBaseRevision &&
              txRemoteRev !== 0
            ) {
              throw new Error(`VERSION_CONFLICT:${txRemoteRev}`);
            }

            if (txBaseCheckpointRev <= 0 || txDeltaSeq >= MAX_DELTAS_PER_CHECKPOINT) {
              throw new Error('NEEDS_CHECKPOINT');
            }

            const nextDeltaSeq = txDeltaSeq + 1;
            const newRevision = Math.max(Date.now(), txRemoteRev + 1);
            const deltaId = `d_${txBaseCheckpointRev}_${nextDeltaSeq}`;

            tx.set(doc(db, 'store_deltas', deltaId), {
              id: deltaId,
              userId: activeUser.uid,
              deviceId,
              baseCheckpointRev: txBaseCheckpointRev,
              deltaSeq: nextDeltaSeq,
              revision: newRevision,
              payloadJson: deltaOpsJson,
              checksum: deltaChecksum,
              opsCount: Math.max(1, opsCount),
              summary: summary.slice(0, 500),
              createdAt: serverTimestamp()
            });

            tx.update(stateRef, {
              userId: activeUser.uid,
              revision: newRevision,
              baseRevision: txRemoteRev,
              baseCheckpointRev: txBaseCheckpointRev,
              deltaSeq: nextDeltaSeq,
              originDeviceId: deviceId,
              deviceId,
              summary: summary.slice(0, 500),
              updatedAt: serverTimestamp()
            });

            committedRev = newRevision;
            committedBaseCp = txBaseCheckpointRev;
            committedSeq = nextDeltaSeq;
          });
        };

        try {
          await execDeltaTx();
        } catch (firstErr: any) {
          if (isPermissionDeniedError(firstErr) && (await tryRecoverCloudSession())) {
            recordRetryAttempt();
            await execDeltaTx();
          } else {
            throw firstErr;
          }
        }

        const actualUnits = Math.max(2, Math.ceil((deltaOpsJson.length + 450) / 1024) + 1);
        recordSuccessfulFirestoreWrite(2, deltaOpsJson.length + 450, 'saveStoreDeltaToCloud');
        recordDeltaSavings(Math.max(0, EST_FULL_SNAPSHOT_BASELINE_UNITS - actualUnits));

        if (!quotaLockRef.current?.isDailyLimit) {
          resetQuotaCooldown();
        }
        setCloudDbStatus('available');
        setCloudRevision(committedRev);
        setLastCloudSyncAt(new Date().toLocaleTimeString('ar-YE'));
        setChunkInfo((prev) =>
          prev
            ? {
                ...prev,
                revision: committedRev,
                baseCheckpointRev: committedBaseCp,
                deltaSeq: committedSeq,
                originDeviceId: deviceId,
                updatedAtIso: new Date().toISOString()
              }
            : prev
        );

        return {
          ok: true,
          status: 'synced',
          revision: committedRev,
          baseCheckpointRev: committedBaseCp,
          deltaSeq: committedSeq
        };
      } catch (err: any) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === 'NEEDS_CHECKPOINT') {
          return { ok: false, status: 'needs_checkpoint' };
        }
        if (msg.startsWith('VERSION_CONFLICT:')) {
          const remoteRev = Number(msg.split(':')[1] || 0);
          return { ok: false, status: 'conflict', remoteRevision: remoteRev };
        }
        if (isQuotaExceededError(err)) {
          activateQuotaCircuitBreaker(err);
          recordFailedFirestoreWrite(FIRESTORE_QUOTA_ERROR_MESSAGE_AR);
          return {
            ok: false,
            status: 'quota_exceeded',
            errorMessage: FIRESTORE_QUOTA_ERROR_MESSAGE_AR
          };
        }
        recordFailedFirestoreWrite(msg);
        const isOffline = isFirestoreOfflineOrUnreachableError(err);
        setCloudError(msg);
        return {
          ok: false,
          status: isOffline ? 'offline' : 'error',
          errorMessage: msg
        };
      } finally {
        if (opId === activeOpRef.current) {
          setIsSyncing(false);
        }
      }
    },
    [
      currentUser,
      sessionAuthorized,
      isQuotaCooldownActive,
      activateQuotaCircuitBreaker,
      resetQuotaCooldown,
      tryRecoverCloudSession
    ]
  );

  const loadStoreDeltasSince = useCallback(
    async (baseCheckpointRev: number, fromDeltaSeq: number, toDeltaSeq: number): Promise<StoreDeltaOp[]> => {
      if (baseCheckpointRev <= 0 || toDeltaSeq <= fromDeltaSeq) return [];
      const seqs: number[] = [];
      for (let s = fromDeltaSeq + 1; s <= toDeltaSeq; s++) {
        seqs.push(s);
      }

      const deltaBatches = await Promise.all(
        seqs.map(async (seq) => {
          const deltaId = `d_${baseCheckpointRev}_${seq}`;
          let snap;
          try {
            snap = await executeTransientReadWithBackoff(
              () => getDocFromServer(doc(db, 'store_deltas', deltaId)),
              {
                maxRetries: 2,
                baseDelayMs: 250,
                shouldAbort: () => isLoggingOutRef.current || isQuotaCooldownActive('read')
              }
            );
          } catch (firstErr: any) {
            if (isPermissionDeniedError(firstErr) && (await tryRecoverCloudSession())) {
              snap = await getDocFromServer(doc(db, 'store_deltas', deltaId));
            } else {
              throw firstErr;
            }
          }
          if (!snap.exists()) {
            throw new Error(`وثيقة التحديث التفاضلي مفقودة: ${deltaId}`);
          }
          const dData = snap.data();
          const payloadJson = String(dData.payloadJson || '');
          recordSuccessfulFirestoreRead(1, payloadJson.length + 256, 'loadStoreDeltasSince');
          if (dData.checksum) {
            const actual = await computeSha256Hex(payloadJson);
            if (actual !== dData.checksum) {
              throw new Error(`فشل Checksum لوثيقة التحديث التفاضلي ${deltaId}`);
            }
          }
          const parsedOps = JSON.parse(payloadJson);
          if (!Array.isArray(parsedOps)) {
            throw new Error(`بنية التحديث التفاضلي ${deltaId} غير صالحة`);
          }
          return parsedOps as StoreDeltaOp[];
        })
      );

      return deltaBatches.flat();
    },
    [tryRecoverCloudSession]
  );

  const loadStoreFromCloud = useCallback(
    async (knownCache?: {
      revision?: number;
      checksum?: string;
      baseCheckpointRev?: number;
      deltaSeq?: number;
    }): Promise<CloudStoreLoadResult | null> => {
      const activeUser = auth.currentUser || currentUserRef.current;
      if (!activeUser || !sessionAuthorized || isLoggingOutRef.current) return null;
      if (isQuotaCooldownActive('read') || isAbnormalBurstDetected('loadStoreFromCloud:manifest', 'reads')) {
        const quotaErr = new Error(FIRESTORE_QUOTA_ERROR_MESSAGE_AR);
        (quotaErr as any).code = 'resource-exhausted';
        throw quotaErr;
      }
      setIsSyncing(true);
      setCloudError(null);
      const statePath = 'store_state/main_backup';
      try {
        const stateRef = doc(db, 'store_state', 'main_backup');
        let snap;
        try {
          snap = await executeTransientReadWithBackoff(
            () => getDocFromServer(stateRef),
            {
              maxRetries: 2,
              baseDelayMs: 250,
              shouldAbort: () => isLoggingOutRef.current || isQuotaCooldownActive('read')
            }
          );
        } catch (readErr: any) {
          if (isLoggingOutRef.current) return null;
          if (isQuotaExceededError(readErr)) {
            activateQuotaCircuitBreaker(readErr, 'read');
            recordFailedFirestoreRead(readErr?.message, 'loadStoreFromCloud:manifest');
            throw readErr;
          }
          if (isPermissionDeniedError(readErr) && (await tryRecoverCloudSession())) {
            snap = await getDocFromServer(stateRef);
          } else {
            recordFailedFirestoreRead(readErr?.message, 'loadStoreFromCloud:manifest');
            if (isPermissionDeniedError(readErr)) {
              handleFirestoreError(readErr, OperationType.GET, statePath);
            }
            throw readErr;
          }
        }
        recordSuccessfulFirestoreRead(1, 2048, 'loadStoreFromCloud:manifest');
        if (!snap.exists()) {
          return null;
        }

        const data = snap.data();
        const updatedAtIso = toIsoDate(data.updatedAt);
        const revision = Number(data.revision || 0);
        const baseCheckpointRev = Number(data.baseCheckpointRev || 0);
        const deltaSeq = Number(data.deltaSeq || 0);
        const activeVersionId = data.activeVersionId as string | undefined;
        const expectedChecksum = data.checksum as string | undefined;
        const expectedTotalChars = Number(data.totalChars || 0);
        const originDeviceId = (data.originDeviceId || data.deviceId) as string | undefined;

        // Fast manifest-only verification: zero shard reads when cache matches checkpoint + deltaSeq
        if (
          knownCache?.revision &&
          knownCache.revision > 0 &&
          revision === knownCache.revision &&
          knownCache?.checksum &&
          expectedChecksum &&
          expectedChecksum === knownCache.checksum &&
          Number(knownCache?.deltaSeq || 0) === deltaSeq
        ) {
          setCloudRevision(revision);
          setLastCloudSyncAt(new Date().toLocaleTimeString('ar-YE'));
          setChunkInfo({
            storageMode: data.storageMode === 'chunked_v2' ? 'chunked_v2' : 'inline_v1',
            chunkCount: Number(data.chunkCount || 0),
            totalChars: expectedTotalChars,
            revision,
            baseCheckpointRev,
            deltaSeq,
            activeVersionId,
            checksum: expectedChecksum,
            originDeviceId,
            updatedAtIso
          });
          return {
            dataJson: '',
            notModified: true,
            revision,
            baseCheckpointRev,
            deltaSeq,
            activeVersionId,
            checksum: expectedChecksum,
            originDeviceId,
            updatedAtIso,
            chunkCount: Number(data.chunkCount || 0)
          };
        }

        // Incremental Delta Pull: same base checkpoint & checksum, only fetch new store_deltas (0 shard downloads!)
        if (
          knownCache?.baseCheckpointRev &&
          baseCheckpointRev > 0 &&
          knownCache.baseCheckpointRev === baseCheckpointRev &&
          knownCache?.checksum &&
          expectedChecksum &&
          knownCache.checksum === expectedChecksum &&
          deltaSeq > Number(knownCache?.deltaSeq || 0)
        ) {
          try {
            const incrementalOps = await loadStoreDeltasSince(
              baseCheckpointRev,
              Number(knownCache?.deltaSeq || 0),
              deltaSeq
            );
            setCloudRevision(revision);
            setLastCloudSyncAt(new Date().toLocaleTimeString('ar-YE'));
            setChunkInfo({
              storageMode: data.storageMode === 'chunked_v2' ? 'chunked_v2' : 'inline_v1',
              chunkCount: Number(data.chunkCount || 0),
              totalChars: expectedTotalChars,
              revision,
              baseCheckpointRev,
              deltaSeq,
              activeVersionId,
              checksum: expectedChecksum,
              originDeviceId,
              updatedAtIso
            });
            return {
              dataJson: '',
              incrementalDeltaOps: incrementalOps,
              revision,
              baseCheckpointRev,
              deltaSeq,
              activeVersionId,
              checksum: expectedChecksum,
              originDeviceId,
              updatedAtIso,
              chunkCount: Number(data.chunkCount || 0)
            };
          } catch (deltaPullErr) {
            console.warn('Incremental delta pull fell back to full checkpoint read:', deltaPullErr);
          }
        }

        if (data.storageMode === 'chunked_v2' && Number(data.chunkCount || 0) > 0) {
          const count = Number(data.chunkCount);
          const shardPrefix =
            activeVersionId && /^v_[0-9]+$/.test(activeVersionId)
              ? `main_backup_${activeVersionId}_c_`
              : 'main_backup_c_';

          const shardPayloads = await Promise.all(
            Array.from({ length: count }, async (_, idx) => {
              const shardId = `${shardPrefix}${idx}`;
              const shardPath = `store_shards/${shardId}`;
              try {
                let shardSnap;
                try {
                  shardSnap = await executeTransientReadWithBackoff(
                    () => getDocFromServer(doc(db, 'store_shards', shardId)),
                    {
                      maxRetries: 2,
                      baseDelayMs: 250,
                      shouldAbort: () => isLoggingOutRef.current || isQuotaCooldownActive('read')
                    }
                  );
                } catch (firstErr: any) {
                  if (isLoggingOutRef.current) throw firstErr;
                  if (isPermissionDeniedError(firstErr) && (await tryRecoverCloudSession())) {
                    shardSnap = await getDocFromServer(doc(db, 'store_shards', shardId));
                  } else {
                    throw firstErr;
                  }
                }
                if (!shardSnap.exists()) {
                  throw new Error(`الجزء السحابي مفقود: ${shardId}`);
                }
                const sData = shardSnap.data();
                if (Number(sData.shardIndex) !== idx) {
                  throw new Error(`تلف في ترتيب الجزء السحابي ${shardId}`);
                }
                if (Number(sData.chunkCount) !== count) {
                  throw new Error(`تضارب عدد الأجزاء في ${shardId}`);
                }
                if (baseCheckpointRev > 0) {
                  if (Number(sData.revision) !== baseCheckpointRev && Number(sData.revision) !== revision) {
                    throw new Error(`الجزء ${shardId} ينتمي لإصدار مختلف (${sData.revision} != ${baseCheckpointRev})`);
                  }
                } else if (revision > 0 && Number(sData.revision) !== revision) {
                  throw new Error(`الجزء ${shardId} ينتمي لإصدار مختلف (${sData.revision} != ${revision})`);
                }
                return String(sData.payload || '');
              } catch (shardErr) {
                if (!isLoggingOutRef.current && isPermissionDeniedError(shardErr)) {
                  handleFirestoreError(shardErr, OperationType.GET, shardPath);
                }
                throw shardErr;
              }
            })
          );

          const joined = shardPayloads.join('');
          recordSuccessfulFirestoreRead(count, joined.length + 512, 'loadStoreFromCloud:shards');
          if (expectedTotalChars > 0 && joined.length !== expectedTotalChars) {
            throw new Error(
              `عدم تطابق حجم البيانات السحابية (${joined.length} != ${expectedTotalChars}). تم رفض النسخة الجزئية لحماية البيانات.`
            );
          }

          if (expectedChecksum) {
            const actualChecksum = await computeSha256Hex(joined);
            if (actualChecksum !== expectedChecksum) {
              throw new Error(
                'فشل التحقق من Checksum للنسخة السحابية. تم رفض القراءة التالفة لحماية النظام.'
              );
            }
          }

          const decompressedJson = await decompressCloudPayload(joined);
          const parsedCheck = JSON.parse(decompressedJson);
          if (!parsedCheck || !parsedCheck.tables) {
            throw new Error('بنية بيانات Cloud Firestore غير مكتملة');
          }

          let trailingDeltas: StoreDeltaOp[] | undefined;
          if (baseCheckpointRev > 0 && deltaSeq > 0) {
            trailingDeltas = await loadStoreDeltasSince(baseCheckpointRev, 0, deltaSeq);
          }

          setCloudRevision(revision);
          setLastCloudSyncAt(new Date().toLocaleTimeString('ar-YE'));
          setChunkInfo({
            storageMode: 'chunked_v2',
            chunkCount: count,
            totalChars: joined.length,
            revision,
            baseCheckpointRev,
            deltaSeq,
            activeVersionId,
            checksum: expectedChecksum,
            originDeviceId,
            updatedAtIso
          });

          return {
            dataJson: decompressedJson,
            parsedData: parsedCheck,
            incrementalDeltaOps: trailingDeltas,
            revision,
            baseCheckpointRev,
            deltaSeq,
            activeVersionId,
            checksum: expectedChecksum,
            originDeviceId,
            updatedAtIso,
            chunkCount: count
          };
        }

      if (typeof data.dataJson === 'string' && data.dataJson.length > 0) {
        if (expectedChecksum) {
          const actualChecksum = await computeSha256Hex(data.dataJson);
          if (actualChecksum !== expectedChecksum) {
            throw new Error('فشل التحقق من Checksum للبيانات المضمنة.');
          }
        }
        const decompressedInline = await decompressCloudPayload(data.dataJson);
        setCloudRevision(revision);
        setLastCloudSyncAt(new Date().toLocaleTimeString('ar-YE'));
        setChunkInfo({
          storageMode: 'inline_v1',
          chunkCount: 1,
          totalChars: data.dataJson.length,
          revision,
          baseCheckpointRev,
          deltaSeq,
          activeVersionId,
          checksum: expectedChecksum,
          originDeviceId,
          updatedAtIso
        });
        return {
          dataJson: decompressedInline,
          revision,
          baseCheckpointRev,
          deltaSeq,
          activeVersionId,
          checksum: expectedChecksum,
          originDeviceId,
          updatedAtIso,
          chunkCount: 1
        };
      }

      return null;
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : String(err);
      setCloudError(msg);
      throw err;
    } finally {
      setIsSyncing(false);
    }
  }, [loadStoreDeltasSince, tryRecoverCloudSession, sessionAuthorized, isQuotaCooldownActive, activateQuotaCircuitBreaker]);

  const subscribeToCloudStore = useCallback(
    (onRemoteManifest: (manifest: CloudManifestEvent) => void): (() => void) => {
      const activeUser = auth.currentUser || currentUserRef.current;
      if (!activeUser || !sessionAuthorized || isLoggingOutRef.current || isQuotaCooldownActive('read')) {
        setFirebaseRealtimeStatus(isQuotaCooldownActive('read') ? 'disconnected' : 'idle');
        return () => {};
      }

      const statePath = 'store_state/main_backup';
      const stateRef = doc(db, 'store_state', 'main_backup');
      let disposed = false;
      let recoveryAttempted = false;
      let innerUnsub: (() => void) | null = null;

      const cleanup = () => {
        if (disposed) return;
        disposed = true;
        activeUnsubsRef.current.delete(cleanup);
        if (innerUnsub) {
          try {
            innerUnsub();
          } catch {
            // ignore
          }
          innerUnsub = null;
        }
        setFirebaseRealtimeStatus('idle');
      };

      activeUnsubsRef.current.add(cleanup);

      const attachListener = () => {
        if (disposed || isLoggingOutRef.current || isQuotaCooldownActive('read')) return;
        if (innerUnsub) {
          try {
            innerUnsub();
          } catch {
            // ignore
          }
          innerUnsub = null;
        }

        innerUnsub = onSnapshot(
          stateRef,
          { includeMetadataChanges: false },
          (snap) => {
            if (disposed || isLoggingOutRef.current) return;
            if (snap.metadata.fromCache) {
              if (typeof navigator !== 'undefined' && navigator.onLine === false) {
                setFirebaseRealtimeStatus('disconnected');
              }
              return;
            }
            recoveryAttempted = false;
            setFirebaseRealtimeStatus('connected');
            setCloudDbStatus('available');
            setCloudError((prev) => (isQuotaCooldownActive() ? prev : null));
            if (!snap.exists()) return;

            const data = snap.data();
            recordRealtimeSnapshotEvent(1024, 'subscribeToCloudStore');
            const revision = Number(data.revision || 0);
            const baseCheckpointRev = Number(data.baseCheckpointRev || 0);
            const deltaSeq = Number(data.deltaSeq || 0);
            const activeVersionId = data.activeVersionId as string | undefined;
            const checksum = data.checksum as string | undefined;
            const originDeviceId = (data.originDeviceId || data.deviceId) as string | undefined;
            const updatedAtIso = toIsoDate(data.updatedAt);
            const chunkCount = Number(data.chunkCount || 0);

            setCloudRevision(revision);
            setChunkInfo({
              storageMode: data.storageMode === 'chunked_v2' ? 'chunked_v2' : 'inline_v1',
              chunkCount,
              totalChars: Number(data.totalChars || 0),
              revision,
              baseCheckpointRev,
              deltaSeq,
              activeVersionId,
              checksum,
              originDeviceId,
              updatedAtIso
            });

            onRemoteManifest({
              revision,
              baseCheckpointRev,
              deltaSeq,
              activeVersionId,
              checksum,
              originDeviceId,
              updatedAtIso,
              chunkCount
            });
          },
          (error) => {
            // Silently ignore errors triggered by intentional logout / component teardown
            if (disposed || isLoggingOutRef.current) return;

            if (isQuotaExceededError(error)) {
              activateQuotaCircuitBreaker(error, 'realtime');
              setFirebaseRealtimeStatus('disconnected');
              if (innerUnsub) {
                try {
                  innerUnsub();
                } catch {}
                innerUnsub = null;
              }
              return;
            }

            if (isPermissionDeniedError(error) && !recoveryAttempted) {
              recoveryAttempted = true;
              void tryRecoverRef.current().then((recovered) => {
                if (disposed || isLoggingOutRef.current) return;
                if (recovered) {
                  attachListener();
                  return;
                }
                setFirebaseRealtimeStatus('disconnected');
                setCloudDbStatus('error');
                setCloudError(error?.message || 'انقطع البث الفوري مع Cloud Firestore');
                recordConnectionFailure('onSnapshot', String(error?.code || 'permission-denied'), error?.message || 'realtime error', {
                  fnName: 'subscribeToCloudStore'
                });
              });
              return;
            }

            if (isFirestoreOfflineOrUnreachableError(error)) {
              setFirebaseRealtimeStatus('disconnected');
              setCloudDbStatus('offline');
              setCloudError((prev) =>
                isQuotaCooldownActive() ? prev : 'تعذر الوصول إلى خادم Cloud Firestore — العمل مستمر محلياً'
              );
              return;
            }

            setFirebaseRealtimeStatus('disconnected');
            setCloudDbStatus('error');
            setCloudError(error?.message || 'انقطع البث الفوري مع Cloud Firestore');
            recordConnectionFailure('onSnapshot', String(error?.code || 'error'), error?.message || 'realtime error', {
              fnName: 'subscribeToCloudStore'
            });
          }
        );
      };

      attachListener();

      return cleanup;
    },
    [sessionAuthorized, isQuotaCooldownActive, activateQuotaCircuitBreaker]
  );

  const getConnectedCloudDevices = useCallback(
    async (options?: { forceRefresh?: boolean; pageLimit?: number }): Promise<DeviceSyncRecord[]> => {
      const activeUser = auth.currentUser || currentUserRef.current;
      if (!activeUser || !sessionAuthorized || isQuotaCooldownActive('read')) return [];
      const boundedLimit = Math.min(50, Math.max(1, Number(options?.pageLimit || 20)));
      const cacheKey = `devices:${activeUser.uid}:${boundedLimit}`;
      const colPath = 'connected_devices';
      try {
        return await firestoreQueryCache.getOrFetch(
          cacheKey,
          async () => {
            const colRef = collection(db, colPath);
            const q = query(colRef, where('userId', '==', activeUser.uid), limit(boundedLimit));
            const snap = await executeTransientReadWithBackoff(() => getDocs(q), {
              maxRetries: 2,
              baseDelayMs: 250,
              shouldAbort: () => isLoggingOutRef.current || isQuotaCooldownActive('read')
            });
            recordSuccessfulFirestoreRead(
              Math.max(1, snap.size),
              Math.max(1, snap.size) * 512,
              'getConnectedCloudDevices'
            );
            const list: DeviceSyncRecord[] = [];
            snap.forEach((d) => {
              const v = d.data();
              list.push({
                deviceId: v.deviceId,
                deviceName: v.deviceName,
                deviceType: v.deviceType || 'desktop',
                browser: v.browser || '',
                os: v.os || '',
                lastSyncAt: v.lastSyncIso || toIsoDate(v.updatedAt),
                syncType: v.syncType || 'firebase_push',
                syncStatus: v.syncStatus || 'success',
                recordsCount: {
                  customers: Number(v.customersCount || 0),
                  orders: Number(v.ordersCount || 0),
                  expenses: Number(v.expensesCount || 0),
                  journalEntries: Number(v.journalEntriesCount || 0)
                },
                latencyMs: typeof v.latencyMs === 'number' ? v.latencyMs : undefined
              });
            });
            return list.sort(
              (a, b) => new Date(b.lastSyncAt || 0).getTime() - new Date(a.lastSyncAt || 0).getTime()
            );
          },
          { ttlMs: 45_000, forceRefresh: Boolean(options?.forceRefresh) }
        );
      } catch (err) {
        if (isQuotaExceededError(err)) {
          activateQuotaCircuitBreaker(err, 'read');
          recordFailedFirestoreRead((err as any)?.message, 'getConnectedCloudDevices');
          return [];
        }
        recordFailedFirestoreRead((err as any)?.message, 'getConnectedCloudDevices');
        return [];
      }
    },
    [sessionAuthorized, isQuotaCooldownActive, activateQuotaCircuitBreaker]
  );

  const getRecentCloudAuditLogs = useCallback(
    async (options?: CloudAuditQueryOptions): Promise<CloudAuditEntry[]> => {
      const activeUser = auth.currentUser || currentUserRef.current;
      if (!activeUser || !sessionAuthorized || isQuotaCooldownActive('read')) return [];
      const boundedLimit = Math.min(50, Math.max(1, Number(options?.pageLimit || 20)));
      const cursorIso = options?.startAfterCreatedAtIso || '';
      const cacheKey = `audit_logs:${activeUser.uid}:${boundedLimit}:${cursorIso}`;
      const colPath = 'cloud_audit_logs';
      try {
        return await firestoreQueryCache.getOrFetch(
          cacheKey,
          async () => {
            const colRef = collection(db, colPath);
            const constraints: any[] = [
              where('userId', '==', activeUser.uid),
              orderBy('createdAt', 'desc')
            ];
            if (cursorIso) {
              const parsedCursor = new Date(cursorIso);
              if (!isNaN(parsedCursor.getTime())) {
                constraints.push(startAfter(Timestamp.fromDate(parsedCursor)));
              }
            }
            constraints.push(limit(boundedLimit));
            const q = query(colRef, ...constraints);
            const snap = await executeTransientReadWithBackoff(() => getDocs(q), {
              maxRetries: 2,
              baseDelayMs: 250,
              shouldAbort: () => isLoggingOutRef.current || isQuotaCooldownActive('read')
            });
            recordSuccessfulFirestoreRead(
              Math.max(1, snap.size),
              Math.max(1, snap.size) * 512,
              'getRecentCloudAuditLogs'
            );
            const logs: CloudAuditEntry[] = [];
            snap.forEach((d) => {
              const v = d.data();
              logs.push({
                id: v.id,
                userId: v.userId,
                action: v.action,
                entityType: v.entityType,
                details: v.details,
                createdAtIso: toIsoDate(v.createdAt)
              });
            });
            return logs;
          },
          { ttlMs: 45_000, forceRefresh: Boolean(options?.forceRefresh) }
        );
      } catch (err) {
        if (isQuotaExceededError(err)) {
          activateQuotaCircuitBreaker(err, 'read');
          recordFailedFirestoreRead((err as any)?.message, 'getRecentCloudAuditLogs');
          return [];
        }
        recordFailedFirestoreRead((err as any)?.message, 'getRecentCloudAuditLogs');
        return [];
      }
    },
    [sessionAuthorized, isQuotaCooldownActive, activateQuotaCircuitBreaker]
  );

  const recordSyncConflictInCloud = useCallback(
    async (conflict: {
      id: string;
      table: string;
      recordId: string | number;
      recordLabel: string;
      conflictType: 'concurrent_edit' | 'edit_vs_delete';
      localDeviceId: string;
      remoteDeviceId: string;
      status: 'pending' | 'resolved';
      resolution?: 'local' | 'remote' | 'merged';
    }) => {
      const activeUser = auth.currentUser || currentUser;
      if (!activeUser || !sessionAuthorized || isQuotaCooldownActive()) return;
      const cid = sanitizeDocId(conflict.id);
      const userScopedCid = buildUserScopedDocId(cid, activeUser.uid);
      const ref = doc(db, 'sync_conflicts', userScopedCid);
      try {
        const mutablePayload = {
          table: conflict.table.slice(0, 64),
          recordId: String(conflict.recordId).slice(0, 128),
          recordLabel: conflict.recordLabel.slice(0, 256),
          conflictType: conflict.conflictType,
          localDeviceId: sanitizeDocId(conflict.localDeviceId),
          remoteDeviceId: sanitizeDocId(conflict.remoteDeviceId),
          status: conflict.status,
          ...(conflict.resolution ? { resolution: conflict.resolution } : {}),
          updatedAt: serverTimestamp()
        };
        await runNoBackoffTransaction(async (tx) => {
          const snap = await tx.get(ref);
          if (snap.exists()) {
            tx.update(ref, {
              id: cid,
              userId: activeUser.uid,
              ...mutablePayload
            });
          } else {
            tx.set(ref, {
              id: cid,
              userId: activeUser.uid,
              ...mutablePayload,
              createdAt: serverTimestamp()
            });
          }
        }, false);
      } catch (err) {
        if (isQuotaExceededError(err)) {
          activateQuotaCircuitBreaker(err);
          return;
        }
        console.warn('Could not log conflict document:', err);
      }
    },
    [currentUser, sessionAuthorized, isQuotaCooldownActive, activateQuotaCircuitBreaker]
  );

  return (
    <FirebaseContext.Provider
      value={{
        currentUser,
        firebaseAuthenticated,
        sessionAuthorized,
        cloudSessionWritable,
        sessionRole,
        sessionAccountKey,
        sessionAccountName,
        loading,
        isSyncing,
        lastCloudSyncAt,
        cloudRevision,
        chunkInfo,
        firebaseRealtimeStatus,
        cloudDbStatus,
        authError,
        cloudError,
        quotaExceeded,
        quotaKind,
        resetQuotaCooldown,
        cloudAuthIssue,
        needsInteractiveCloudSignIn,
        connectCloudWithPasswordSession,
        signInDirectWithGoogle,
        signInDirectWithEmailPassword,
        continueWithCurrentFirebaseUser,
        signInCloudWithGoogle,
        signInCloudWithEmailPassword,
        logout,
        testConnectionNow,
        saveStoreToCloud,
        saveStoreDeltaToCloud,
        loadStoreFromCloud,
        subscribeToCloudStore,
        getConnectedCloudDevices,
        getRecentCloudAuditLogs,
        recordSyncConflictInCloud
      }}
    >
      {children}
    </FirebaseContext.Provider>
  );
};
