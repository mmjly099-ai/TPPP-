import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  GoogleAuthProvider,
  User,
  onAuthStateChanged,
  sendEmailVerification,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut
} from 'firebase/auth';
import {
  Timestamp,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch
} from 'firebase/firestore';
import { auth, db, testFirestoreConnection, FirestoreConnectionCheckResult } from './config';
import {
  classifyQuotaKind,
  FIRESTORE_QUOTA_ERROR_MESSAGE_AR,
  getQuotaErrorMessageAr,
  handleFirestoreError,
  isFirestoreOfflineOrUnreachableError,
  isQuotaExceededError,
  OperationType
} from './errors';
import { getOrCreateCurrentDevice, DeviceSyncRecord } from '../utils/deviceTracker';
import {
  APPROVED_OWNER_EMAIL,
  clearAuthSession,
  getAdminAccountFallbackLabel,
  getAuthSession,
  isApprovedOwnerEmail,
  updateFirebaseIdToken
} from '../utils/authSession';
import { computeSha256Hex } from '../services/StoreSyncEngine';
import {
  recordConnectionFailure,
  recordDeltaSavings,
  recordFailedFirestoreRead,
  recordFailedFirestoreWrite,
  recordFirebaseAuthCall,
  recordFirestoreDelete,
  recordRealtimeSnapshotEvent,
  recordSuccessfulFirestoreRead,
  recordSuccessfulFirestoreWrite
} from '../utils/firestoreMetrics';
import { executeTransientReadWithBackoff } from '../utils/firestoreResilience';
import { AdminAccountKey, CloudDbStatus, StoreDeltaOp, SyncAuthRole } from '../types';

const CHUNK_CHAR_SIZE = 250_000; // ~250k chars safely below 650k rule & 1 MiB doc limit
const QUOTA_COOLDOWN_MS = 15 * 60 * 1000;

export interface CloudChunkInfo {
  storageMode: 'chunked_v2' | 'inline_v1';
  chunkCount: number;
  totalChars: number;
  revision: number;
  activeVersionId?: string;
  checksum?: string;
  originDeviceId?: string;
  updatedAtIso?: string;
}

export interface CloudStoreLoadResult {
  dataJson: string;
  parsedData?: any;
  notModified?: boolean;
  revision: number;
  baseCheckpointRev?: number;
  deltaSeq?: number;
  incrementalDeltaOps?: StoreDeltaOp[];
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
  activeVersionId?: string;
  checksum?: string;
  chunkCount?: number;
  remoteRevision?: number;
  errorMessage?: string;
}

export interface CloudDeltaSaveResult {
  ok: boolean;
  status: 'synced' | 'needs_checkpoint' | 'conflict' | 'quota_exceeded' | 'offline' | 'error';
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

export interface CloudDeltaSaveOptions {
  expectedBaseRevision?: number;
  baseCheckpointRev?: number;
  ignoreQuotaCooldown?: boolean;
}

export interface CloudKnownCache {
  revision?: number;
  checksum?: string;
  baseCheckpointRev?: number;
  deltaSeq?: number;
}

export interface CloudManifestEvent {
  revision: number;
  activeVersionId?: string;
  checksum?: string;
  originDeviceId?: string;
  updatedAtIso?: string;
  chunkCount?: number;
}

interface FirebaseContextType {
  currentUser: User | null;
  firebaseAuthenticated: boolean;
  sessionAuthorized: boolean;
  sessionRole: SyncAuthRole | null;
  sessionAccountKey: AdminAccountKey | null;
  sessionAccountName: string | null;
  loading: boolean;
  isSyncing: boolean;
  lastCloudSyncAt: string | null;
  cloudRevision: number | null;
  chunkInfo: CloudChunkInfo | null;
  firebaseRealtimeStatus: 'connected' | 'disconnected' | 'idle';
  authError: string | null;
  cloudError: string | null;
  quotaExceeded: boolean;
  cloudDbStatus: CloudDbStatus;
  anonymousProviderDisabled: boolean;
  resetQuotaCooldown: (force?: boolean) => void;
  connectCloudWithPasswordSession: (
    firebaseProof?: string,
    role?: SyncAuthRole,
    passwordForEmailAuth?: string
  ) => Promise<boolean>;
  signInWithGoogleOwner: () => Promise<{ ok: boolean; errorMessage?: string }>;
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
    opsJson: string,
    opsCount: number,
    summary?: string,
    originDeviceId?: string,
    options?: CloudDeltaSaveOptions
  ) => Promise<CloudDeltaSaveResult>;
  loadStoreFromCloud: (knownCache?: CloudKnownCache) => Promise<CloudStoreLoadResult | null>;
  subscribeToCloudStore: (onRemoteManifest: (manifest: CloudManifestEvent) => void) => () => void;
  getConnectedCloudDevices: () => Promise<DeviceSyncRecord[]>;
  getRecentCloudAuditLogs: () => Promise<CloudAuditEntry[]>;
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
  sessionRole: null,
  sessionAccountKey: null,
  sessionAccountName: null,
  loading: true,
  isSyncing: false,
  lastCloudSyncAt: null,
  cloudRevision: null,
  chunkInfo: null,
  firebaseRealtimeStatus: 'idle',
  authError: null,
  cloudError: null,
  quotaExceeded: false,
  cloudDbStatus: 'available',
  anonymousProviderDisabled: false,
  resetQuotaCooldown: () => {},
  connectCloudWithPasswordSession: async () => false,
  signInWithGoogleOwner: async () => ({ ok: false }),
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

export const FirebaseProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [sessionAuthorized, setSessionAuthorized] = useState(false);
  const [sessionRole, setSessionRole] = useState<SyncAuthRole | null>(null);
  const [loading, setLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastCloudSyncAt, setLastCloudSyncAt] = useState<string | null>(null);
  const [cloudRevision, setCloudRevision] = useState<number | null>(null);
  const [chunkInfo, setChunkInfo] = useState<CloudChunkInfo | null>(null);
  const [firebaseRealtimeStatus, setFirebaseRealtimeStatus] = useState<'connected' | 'disconnected' | 'idle'>('idle');
  const [authError, setAuthError] = useState<string | null>(null);
  const [cloudError, setCloudError] = useState<string | null>(null);
  const [quotaExceeded, setQuotaExceeded] = useState(false);
  const [cloudDbStatus, setCloudDbStatus] = useState<CloudDbStatus>('available');
  const [anonymousProviderDisabled, setAnonymousProviderDisabled] = useState(false);
  const activeOpRef = useRef(0);
  const isLoggingOutRef = useRef(false);
  const logoutPromiseRef = useRef<Promise<void> | null>(null);
  const activeUnsubsRef = useRef<Set<() => void>>(new Set());
  const recoveryPromiseRef = useRef<Promise<boolean> | null>(null);
  const lastRecoveryAttemptRef = useRef(0);
  const lastSessionKeepaliveRef = useRef(0);
  const quotaCooldownUntilRef = useRef(0);

  const firebaseAuthenticated = Boolean(
    currentUser &&
      !currentUser.isAnonymous &&
      isApprovedOwnerEmail(currentUser.email) &&
      currentUser.emailVerified
  );

  const sessionAccountKey: AdminAccountKey | null = useMemo(() => {
    const mem = getAuthSession();
    if (mem?.accountKey) return mem.accountKey;
    if (currentUser?.email) {
      const lower = currentUser.email.trim().toLowerCase();
      if (lower === APPROVED_OWNER_EMAIL) return 'admin_1';
      if (isApprovedOwnerEmail(lower)) return 'admin_2';
    }
    return sessionAuthorized ? 'admin_1' : null;
  }, [currentUser?.email, sessionAuthorized]);

  const sessionAccountName: string | null = useMemo(() => {
    const mem = getAuthSession();
    if (mem?.accountName) return mem.accountName;
    if (currentUser?.email && isApprovedOwnerEmail(currentUser.email)) {
      return `مالك المتجر (${currentUser.email.trim().toLowerCase()})`;
    }
    return sessionAccountKey ? getAdminAccountFallbackLabel(sessionAccountKey) : null;
  }, [currentUser?.email, sessionAccountKey]);

  const resetQuotaCooldown = useCallback((force?: boolean) => {
    if (force || Date.now() >= quotaCooldownUntilRef.current) {
      quotaCooldownUntilRef.current = 0;
      setQuotaExceeded(false);
      setCloudDbStatus((prev) =>
        prev === 'read_quota_exceeded' || prev === 'write_quota_exceeded' ? 'available' : prev
      );
      setCloudError(null);
    }
  }, []);

  const markQuotaBlocked = useCallback((err: unknown, fnName: string) => {
    const kind = classifyQuotaKind(err);
    const msg = getQuotaErrorMessageAr(kind);
    quotaCooldownUntilRef.current = Date.now() + QUOTA_COOLDOWN_MS;
    setQuotaExceeded(true);
    setCloudDbStatus(kind === 'read' ? 'read_quota_exceeded' : 'write_quota_exceeded');
    setCloudError(msg);
    recordConnectionFailure(fnName, 'resource-exhausted', msg, {
      isQuota: true,
      quotaKind: kind,
      fnName
    });
    return msg;
  }, []);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (user) {
        if (user.isAnonymous || !isApprovedOwnerEmail(user.email)) {
          await signOut(auth).catch(() => {});
          setCurrentUser(null);
          setSessionAuthorized(false);
          setSessionRole(null);
          setLoading(false);
          if (!user.isAnonymous && user.email && !isApprovedOwnerEmail(user.email)) {
            setAuthError(`الدخول مقتصر حصراً على البريد المعتمد (${APPROVED_OWNER_EMAIL}).`);
          }
          return;
        }
        try {
          const idToken = await user.getIdToken();
          updateFirebaseIdToken(idToken);
        } catch {
          // ignore
        }
      }

      setCurrentUser(user);
      setLoading(false);
      if (!user) {
        setSessionAuthorized(false);
        setSessionRole(null);
      } else {
        setAuthError(null);
        setAnonymousProviderDisabled(false);
      }
    });

    return () => unsubscribe();
  }, []);

  const registerVerifiedCloudSession = useCallback(
    async (
      user: User,
      firebaseProof: string,
      role: SyncAuthRole,
      options?: { isNewUser?: boolean }
    ): Promise<boolean> => {
      if (isLoggingOutRef.current) return false;
      const dev = getOrCreateCurrentDevice();
      const safeDevId = sanitizeDocId(dev.deviceId);
      const sessionRef = doc(db, 'store_sessions', user.uid);
      const memSession = getAuthSession();
      const baseNowMs = Math.max(Date.now(), memSession?.issuedAtMs || 0);
      const expiresAt = Timestamp.fromMillis(baseNowMs + 24 * 60 * 60 * 1000);

      const buildFullSessionDoc = () => ({
        uid: user.uid,
        role,
        deviceId: safeDevId,
        sessionProof: firebaseProof,
        revoked: false,
        issuedAt: serverTimestamp(),
        expiresAt,
        updatedAt: serverTimestamp()
      });

      try {
        if (options?.isNewUser) {
          try {
            await setDoc(sessionRef, buildFullSessionDoc());
          } catch {
            await deleteDoc(sessionRef).catch(() => {});
            await setDoc(sessionRef, buildFullSessionDoc());
          }
        } else {
          try {
            await updateDoc(sessionRef, {
              role,
              deviceId: safeDevId,
              sessionProof: firebaseProof,
              revoked: false,
              expiresAt,
              updatedAt: serverTimestamp()
            });
          } catch {
            try {
              await setDoc(sessionRef, buildFullSessionDoc());
            } catch {
              await deleteDoc(sessionRef).catch(() => {});
              await setDoc(sessionRef, buildFullSessionDoc());
            }
          }
        }

        if (isLoggingOutRef.current) return false;
        recordSuccessfulFirestoreWrite(1, 512, 'registerVerifiedCloudSession');
        lastSessionKeepaliveRef.current = Date.now();
        setCurrentUser(user);
        setSessionAuthorized(true);
        setSessionRole(role);
        setAuthError(null);
        setCloudDbStatus('available');
        return true;
      } catch (err: any) {
        if (!isLoggingOutRef.current) {
          setSessionAuthorized(false);
          if (isQuotaExceededError(err)) {
            const qMsg = markQuotaBlocked(err, 'registerVerifiedCloudSession');
            setAuthError(qMsg);
          } else {
            const msg = err?.message || 'فشل تسجيل تفويض الجلسة في Cloud Firestore';
            setAuthError(msg);
          }
        }
        return false;
      }
    },
    [markQuotaBlocked]
  );

  const signInWithGoogleOwner = useCallback(async (): Promise<{ ok: boolean; errorMessage?: string }> => {
    setAuthError(null);
    recordFirebaseAuthCall();
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({
      login_hint: APPROVED_OWNER_EMAIL,
      prompt: 'select_account'
    });

    try {
      const cred = await signInWithPopup(auth, provider);
      if (!isApprovedOwnerEmail(cred.user?.email) || !cred.user.emailVerified) {
        await signOut(auth).catch(() => {});
        const denyMsg = `تم رفض الحساب (${cred.user?.email || 'غير معروف'}). الدخول مقتصر حصراً على البريد المعتمد (${APPROVED_OWNER_EMAIL}).`;
        setAuthError(denyMsg);
        return { ok: false, errorMessage: denyMsg };
      }

      try {
        const idToken = await cred.user.getIdToken();
        updateFirebaseIdToken(idToken);
      } catch {
        // ignore
      }

      setCurrentUser(cred.user);
      setAnonymousProviderDisabled(false);
      return { ok: true };
    } catch (error: any) {
      const code = String(error?.code || '');
      let msg = 'تعذر إتمام تسجيل الدخول بحساب Google.';
      if (code === 'auth/popup-closed-by-user') {
        msg = 'تم إغلاق نافذة تسجيل الدخول بحساب Google قبل إكمال التحقق.';
      } else if (code === 'auth/popup-blocked') {
        msg = 'حظر المتصفح النافذة المنبثقة. اضغط على زر "ربط Google" أعلاه للمحاولة مباشرة.';
      } else if (code === 'auth/unauthorized-domain') {
        msg = 'نطاق الموقع الحالي غير مضاف في Authorized Domains بإعدادات Firebase Authentication.';
      } else if (error?.message) {
        msg = error.message;
      }
      setAuthError(msg);
      return { ok: false, errorMessage: msg };
    }
  }, []);

  const tryRecoverCloudSession = useCallback(async (): Promise<boolean> => {
    if (isLoggingOutRef.current) return false;
    if (recoveryPromiseRef.current) {
      return await recoveryPromiseRef.current;
    }

    const now = Date.now();
    if (now - lastRecoveryAttemptRef.current < 10_000) {
      return false;
    }
    lastRecoveryAttemptRef.current = now;

    const run = (async () => {
      try {
        if (isLoggingOutRef.current) return false;
        const mem = getAuthSession();
        if (!mem?.firebaseProof) return false;

        const user = auth.currentUser;
        if (!user || user.isAnonymous || !isApprovedOwnerEmail(user.email) || !user.emailVerified) {
          return false;
        }
        try {
          const idToken = await user.getIdToken();
          updateFirebaseIdToken(idToken);
        } catch {
          // ignore
        }
        return await registerVerifiedCloudSession(user, mem.firebaseProof, mem.role || 'owner');
      } catch {
        return false;
      } finally {
        recoveryPromiseRef.current = null;
      }
    })();

    recoveryPromiseRef.current = run;
    return await run;
  }, [registerVerifiedCloudSession]);

  // Periodic keepalive renewal while session is active so >24h open tabs stay authorized without permission drops
  useEffect(() => {
    if (!sessionAuthorized || !currentUser) return;

    const renewIfNeeded = () => {
      if (isLoggingOutRef.current) return;
      const mem = getAuthSession();
      const user = auth.currentUser;
      if (!mem?.firebaseProof || !user) return;
      if (Date.now() - lastSessionKeepaliveRef.current < 4 * 60 * 60 * 1000) return;
      void registerVerifiedCloudSession(user, mem.firebaseProof, mem.role || 'owner');
    };

    const intervalId = setInterval(renewIfNeeded, 60 * 60 * 1000);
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
  }, [sessionAuthorized, currentUser, registerVerifiedCloudSession]);

  const connectCloudWithPasswordSession = useCallback(
    async (
      explicitProof?: string,
      explicitRole?: SyncAuthRole,
      passwordForEmailAuth?: string
    ): Promise<boolean> => {
      if (logoutPromiseRef.current) {
        await logoutPromiseRef.current.catch(() => {});
      }
      isLoggingOutRef.current = false;
      setAuthError(null);

      const memSession = getAuthSession();
      const proof = explicitProof || memSession?.firebaseProof;
      const role: SyncAuthRole = explicitRole || memSession?.role || 'owner';

      if (!proof) {
        setAuthError('يرجى تسجيل الدخول بكلمة مرور النظام لتفعيل التفويض السحابي.');
        setSessionAuthorized(false);
        return false;
      }

      let user = auth.currentUser;
      let isNewUser = false;

      if (user) {
        if (user.isAnonymous || !isApprovedOwnerEmail(user.email)) {
          await signOut(auth).catch(() => {});
          user = null;
        } else if (!user.emailVerified) {
          await user.reload().catch(() => {});
          if (!user.emailVerified) {
            await sendEmailVerification(user).catch(() => {});
            setAuthError(
              `تم إرسال رابط تأكيد البريد إلى (${user.email}). يرجى تأكيد البريد أو استخدام زر ربط Google مباشرة.`
            );
            return false;
          }
        }
      }

      if (!user && passwordForEmailAuth) {
        try {
          recordFirebaseAuthCall();
          const emailCred = await signInWithEmailAndPassword(auth, APPROVED_OWNER_EMAIL, passwordForEmailAuth);
          user = emailCred.user;
          isNewUser =
            Boolean(emailCred.user?.metadata?.creationTime) &&
            emailCred.user.metadata.creationTime === emailCred.user.metadata.lastSignInTime;
          if (!user.emailVerified) {
            await sendEmailVerification(user).catch(() => {});
            setAuthError(
              `البريد (${APPROVED_OWNER_EMAIL}) غير مفعّل بعد. تم إرسال رابط التفعيل، أو اضغط على زر ربط Google للدخول فوراً.`
            );
            return false;
          }
        } catch {
          // Email/Password provider not configured -> fall through to Google Owner Sign-In
          user = null;
        }
      }

      if (!user) {
        const googleRes = await signInWithGoogleOwner();
        if (!googleRes.ok) {
          return false;
        }
        user = auth.currentUser;
      }

      if (!user || !isApprovedOwnerEmail(user.email) || !user.emailVerified) {
        return false;
      }

      try {
        const idToken = await user.getIdToken();
        updateFirebaseIdToken(idToken);
      } catch {
        // ignore
      }

      return await registerVerifiedCloudSession(user, proof, role, { isNewUser });
    },
    [registerVerifiedCloudSession, signInWithGoogleOwner]
  );

  const logout = useCallback(async (options?: { revokeCloudSession?: boolean }) => {
    if (logoutPromiseRef.current) {
      return await logoutPromiseRef.current;
    }

    const revokeCloud = options?.revokeCloudSession === true;

    const op = (async () => {
      isLoggingOutRef.current = true;

      // 1. Tear down all active Firestore onSnapshot listeners BEFORE revoking store_sessions/{uid}
      //    so Firestore never fires PERMISSION_DENIED onto a live listener during sign-out/lock.
      const unsubs: Array<() => void> = Array.from(activeUnsubsRef.current.values());
      activeUnsubsRef.current.clear();
      for (const unsub of unsubs) {
        try {
          unsub();
        } catch {
          // ignore cleanup error
        }
      }

      // 2. Clear client authorization state immediately
      clearAuthSession();
      setSessionAuthorized(false);
      setSessionRole(null);
      setFirebaseRealtimeStatus('idle');

      // 3. Allow Firestore SDK a brief tick to close active watch streams cleanly
      await new Promise((resolve) => setTimeout(resolve, 80));

      try {
        if (revokeCloud) {
          const user = auth.currentUser;
          if (user) {
            try {
              await updateDoc(doc(db, 'store_sessions', user.uid), {
                revoked: true,
                updatedAt: serverTimestamp()
              });
            } catch {
              // ignore if offline or already removed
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
  }, []);

  const testConnectionNow = useCallback(async () => {
    const res = await testFirestoreConnection();
    if (res.ok) {
      setCloudDbStatus('available');
      setQuotaExceeded(false);
    } else if (!res.online) {
      setCloudDbStatus('offline');
    } else if (res.message.includes('الحصة') || res.message.toLowerCase().includes('quota')) {
      setCloudDbStatus('write_quota_exceeded');
      setQuotaExceeded(true);
    }
    return res;
  }, []);

  const cleanupOldVersionedShards = useCallback(async (versionId: string, chunkCount: number) => {
    if (!/^v_[0-9]+$/.test(versionId) || chunkCount <= 0) return;
    try {
      let deleted = 0;
      for (let start = 0; start < chunkCount; start += 10) {
        const batch = writeBatch(db);
        const end = Math.min(start + 10, chunkCount);
        for (let i = start; i < end; i++) {
          batch.delete(doc(db, 'store_shards', `main_backup_${versionId}_c_${i}`));
          deleted++;
        }
        await batch.commit();
      }
      if (deleted > 0) {
        recordFirestoreDelete(deleted, 'cleanupOldVersionedShards');
      }
    } catch {
      // Best-effort cleanup only
    }
  }, []);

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
        setCloudDbStatus('offline');
        return {
          ok: false,
          status: 'offline',
          errorMessage: 'لا يوجد اتصال بالإنترنت — تم حفظ التغييرات محلياً بانتظار المزامنة.'
        };
      }

      if (!options?.ignoreQuotaCooldown && Date.now() < quotaCooldownUntilRef.current) {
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
        const totalChars = stateJson.length;
        const checksum = await computeSha256Hex(stateJson);

        const chunks: string[] = [];
        for (let i = 0; i < totalChars; i += CHUNK_CHAR_SIZE) {
          chunks.push(stateJson.slice(i, i + CHUNK_CHAR_SIZE));
        }
        if (chunks.length === 0) {
          chunks.push('{}');
        }

        const shardChecksums = await Promise.all(chunks.map((c) => computeSha256Hex(c)));

        const stateRef = doc(db, 'store_state', 'main_backup');
        let currentManifestSnap;
        try {
          currentManifestSnap = await getDocFromServer(stateRef);
          recordSuccessfulFirestoreRead(1, 2048, 'saveStoreToCloud');
        } catch (readErr: any) {
          if (isLoggingOutRef.current) {
            return { ok: false, status: 'error', errorMessage: 'تم تسجيل الخروج.' };
          }
          if (isQuotaExceededError(readErr)) {
            return { ok: false, status: 'quota_exceeded', errorMessage: markQuotaBlocked(readErr, 'saveStoreToCloud') };
          }
          if (isPermissionDeniedError(readErr) && (await tryRecoverCloudSession())) {
            try {
              currentManifestSnap = await getDocFromServer(stateRef);
              recordSuccessfulFirestoreRead(1, 2048, 'saveStoreToCloud');
            } catch (retryErr: any) {
              const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
              recordFailedFirestoreRead(retryMsg, 'saveStoreToCloud');
              handleFirestoreError(retryErr, OperationType.GET, statePath);
              return { ok: false, status: 'error', errorMessage: retryMsg };
            }
          } else {
            const msg = readErr instanceof Error ? readErr.message : String(readErr);
            if (isFirestoreOfflineOrUnreachableError(readErr)) {
              setCloudDbStatus('offline');
              return { ok: false, status: 'offline', errorMessage: 'تعذر الوصول إلى خادم Cloud Firestore.' };
            }
            recordFailedFirestoreRead(msg, 'saveStoreToCloud');
            handleFirestoreError(readErr, OperationType.GET, statePath);
            return { ok: false, status: 'error', errorMessage: msg };
          }
        }

        const stateExists = currentManifestSnap.exists();
        const remoteData = stateExists ? currentManifestSnap.data() : null;
        const currentRemoteRev = remoteData ? Number(remoteData.revision || 0) : 0;
        const previousActiveVersionId = remoteData?.activeVersionId as string | undefined;
        const previousChunkCount = Number(remoteData?.chunkCount || 0);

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
          await setDoc(stateRef, {
            id: 'main_backup',
            userId: activeUser.uid,
            version: '2.1.0',
            storageMode: 'chunked_v2',
            chunkCount: 0,
            totalChars: 0,
            revision: 0,
            baseCheckpointRev: 0,
            deltaSeq: 0,
            originDeviceId: deviceId,
            deviceId,
            dataJson: '',
            summary: 'تهيئة سجل المتجر',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp()
          });
          recordSuccessfulFirestoreWrite(1, 512, 'saveStoreToCloud_bootstrap');
        }

        // Stage ALL immutable versioned shards BEFORE updating manifest (zero partial reads!)
        const SHARD_BATCH_SIZE = 6;
        for (let start = 0; start < chunks.length; start += SHARD_BATCH_SIZE) {
          const batch = writeBatch(db);
          const end = Math.min(start + SHARD_BATCH_SIZE, chunks.length);
          let batchBytes = 0;
          for (let i = start; i < end; i++) {
            const shardId = `main_backup_${newVersionId}_c_${i}`;
            batchBytes += chunks[i].length;
            batch.set(doc(db, 'store_shards', shardId), {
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
          await batch.commit();
          recordSuccessfulFirestoreWrite(end - start, batchBytes, 'saveStoreToCloud_shards');
        }

        const deviceRef = doc(db, 'connected_devices', deviceId);
        let deviceExists = false;
        try {
          const devSnap = await getDoc(deviceRef);
          deviceExists = devSnap.exists();
        } catch {
          deviceExists = false;
        }

        const latencyMs = Math.max(
          1,
          Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0)
        );
        const nowIso = new Date().toISOString();

        // Atomic Manifest Switch via Firestore Transaction with Optimistic Concurrency Check
        try {
          await runTransaction(db, async (tx) => {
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

            const deviceMutable = {
              userId: activeUser.uid,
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

            if (deviceExists) {
              tx.update(deviceRef, deviceMutable);
            } else {
              tx.set(deviceRef, {
                deviceId,
                ...deviceMutable,
                createdAt: serverTimestamp()
              });
            }

            const logId = sanitizeDocId(`log_${newRevision}_${deviceId.slice(0, 12)}`);
            tx.set(doc(db, 'cloud_audit_logs', logId), {
              id: logId,
              userId: activeUser.uid,
              action: 'cloud_backup',
              entityType: 'store_state',
              details: `${summary.slice(0, 200)} [${newVersionId}] (${chunks.length} أجزاء / ${(totalChars / 1024).toFixed(0)} KB)`.slice(
                0,
                1000
              ),
              createdAt: serverTimestamp()
            });
          });
          recordSuccessfulFirestoreWrite(3, 2048, 'saveStoreToCloud_tx');
        } catch (txErr: any) {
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

        // Safely clean up prior temporary versioned shards after a grace period so concurrent readers finish
        if (
          previousActiveVersionId &&
          previousActiveVersionId !== newVersionId &&
          /^v_[0-9]+$/.test(previousActiveVersionId) &&
          previousChunkCount > 0
        ) {
          setTimeout(() => {
            void cleanupOldVersionedShards(previousActiveVersionId, previousChunkCount);
          }, 8000);
        }

        setQuotaExceeded(false);
        quotaCooldownUntilRef.current = 0;
        setCloudDbStatus('available');
        setCloudRevision(newRevision);
        setLastCloudSyncAt(new Date().toLocaleTimeString('ar-YE'));
        setChunkInfo({
          storageMode: 'chunked_v2',
          chunkCount: chunks.length,
          totalChars,
          revision: newRevision,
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
          activeVersionId: newVersionId,
          checksum,
          chunkCount: chunks.length
        };
      } catch (err: any) {
        if (isQuotaExceededError(err)) {
          return {
            ok: false,
            status: 'quota_exceeded',
            errorMessage: markQuotaBlocked(err, 'saveStoreToCloud')
          };
        }
        const msg = err instanceof Error ? err.message : String(err);
        const isOffline =
          isFirestoreOfflineOrUnreachableError(err) ||
          (typeof navigator !== 'undefined' && navigator.onLine === false);
        setCloudError(msg);
        recordFailedFirestoreWrite(msg, 'saveStoreToCloud');
        if (isOffline) {
          setCloudDbStatus('offline');
          return { ok: false, status: 'offline', errorMessage: 'انقطع الاتصال بالإنترنت أثناء الحفظ السحابي.' };
        }
        setCloudDbStatus('error');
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
    [currentUser, sessionAuthorized, cleanupOldVersionedShards, markQuotaBlocked, tryRecoverCloudSession]
  );

  const saveStoreDeltaToCloud = useCallback(
    async (
      opsJson: string,
      opsCount: number,
      summary: string = 'مزامنة تفاضلية',
      originDeviceId?: string,
      options?: CloudDeltaSaveOptions
    ): Promise<CloudDeltaSaveResult> => {
      const activeUser = auth.currentUser || currentUser;
      if (!activeUser || !sessionAuthorized) {
        return {
          ok: false,
          status: 'error',
          errorMessage: 'الجلسة السحابية غير مفوضة. يرجى تسجيل الدخول.'
        };
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setCloudDbStatus('offline');
        return {
          ok: false,
          status: 'offline',
          errorMessage: 'لا يوجد اتصال بالإنترنت — العمليات محفوظة محلياً.'
        };
      }

      if (!options?.ignoreQuotaCooldown && Date.now() < quotaCooldownUntilRef.current) {
        return {
          ok: false,
          status: 'quota_exceeded',
          errorMessage: FIRESTORE_QUOTA_ERROR_MESSAGE_AR
        };
      }

      if (!opsJson || opsJson.length > 600_000 || opsCount <= 0 || opsCount > 100) {
        return { ok: false, status: 'needs_checkpoint' };
      }

      setIsSyncing(true);
      setCloudError(null);
      const currentDev = getOrCreateCurrentDevice();
      const deviceId = sanitizeDocId(originDeviceId || currentDev.deviceId);
      const stateRef = doc(db, 'store_state', 'main_backup');

      try {
        const checksum = await computeSha256Hex(opsJson);
        let stateSnap;
        try {
          stateSnap = await getDocFromServer(stateRef);
          recordSuccessfulFirestoreRead(1, 2048, 'saveStoreDeltaToCloud');
        } catch (readErr: any) {
          if (isQuotaExceededError(readErr)) {
            return {
              ok: false,
              status: 'quota_exceeded',
              errorMessage: markQuotaBlocked(readErr, 'saveStoreDeltaToCloud')
            };
          }
          if (isPermissionDeniedError(readErr) && (await tryRecoverCloudSession())) {
            stateSnap = await getDocFromServer(stateRef);
            recordSuccessfulFirestoreRead(1, 2048, 'saveStoreDeltaToCloud');
          } else {
            throw readErr;
          }
        }

        if (!stateSnap.exists()) {
          return { ok: false, status: 'needs_checkpoint' };
        }

        const remoteData = stateSnap.data();
        const currentRemoteRev = Number(remoteData.revision || 0);
        const remoteCheckpointRev = Number(remoteData.baseCheckpointRev || 0);
        const currentDeltaSeq = Number(remoteData.deltaSeq || 0);

        if (remoteCheckpointRev <= 0 || currentDeltaSeq >= 20) {
          return { ok: false, status: 'needs_checkpoint' };
        }

        if (options?.baseCheckpointRev && remoteCheckpointRev !== options.baseCheckpointRev) {
          return { ok: false, status: 'conflict', remoteRevision: currentRemoteRev };
        }

        if (options?.expectedBaseRevision !== undefined && currentRemoteRev !== options.expectedBaseRevision) {
          return { ok: false, status: 'conflict', remoteRevision: currentRemoteRev };
        }

        let committedRevision = 0;
        let committedCheckpointRev = remoteCheckpointRev;
        let committedDeltaSeq = 0;

        await runTransaction(db, async (tx) => {
          const txSnap = await tx.get(stateRef);
          if (!txSnap.exists()) {
            throw new Error('NEEDS_CHECKPOINT');
          }
          const txData = txSnap.data();
          const txRev = Number(txData.revision || 0);
          const txCheckpointRev = Number(txData.baseCheckpointRev || 0);
          const txDeltaSeq = Number(txData.deltaSeq || 0);

          if (txCheckpointRev <= 0 || txDeltaSeq >= 20) {
            throw new Error('NEEDS_CHECKPOINT');
          }
          if (options?.expectedBaseRevision !== undefined && txRev !== options.expectedBaseRevision) {
            throw new Error(`VERSION_CONFLICT:${txRev}`);
          }

          const nextDeltaSeq = txDeltaSeq + 1;
          const nextRev = Math.max(Date.now(), txRev + 1);
          const deltaId = sanitizeDocId(`main_backup_cp_${txCheckpointRev}_d_${nextDeltaSeq}`);
          const deltaRef = doc(db, 'store_deltas', deltaId);

          tx.set(deltaRef, {
            id: deltaId,
            userId: activeUser.uid,
            deviceId,
            baseCheckpointRev: txCheckpointRev,
            deltaSeq: nextDeltaSeq,
            revision: nextRev,
            payloadJson: opsJson,
            checksum,
            opsCount,
            summary: summary.slice(0, 500),
            createdAt: serverTimestamp()
          });

          tx.update(stateRef, {
            revision: nextRev,
            baseRevision: txRev,
            baseCheckpointRev: txCheckpointRev,
            deltaSeq: nextDeltaSeq,
            originDeviceId: deviceId,
            deviceId,
            summary: summary.slice(0, 500),
            updatedAt: serverTimestamp()
          });

          committedRevision = nextRev;
          committedCheckpointRev = txCheckpointRev;
          committedDeltaSeq = nextDeltaSeq;
        });

        const approxBytes = Math.max(1024, opsJson.length + 512);
        recordSuccessfulFirestoreWrite(2, approxBytes, 'saveStoreDeltaToCloud');
        const fullUnitsSaved = Math.max(0, Math.round((1_900_000 - approxBytes) / 1024));
        if (fullUnitsSaved > 0) {
          recordDeltaSavings(fullUnitsSaved);
        }

        setQuotaExceeded(false);
        quotaCooldownUntilRef.current = 0;
        setCloudDbStatus('available');
        setCloudRevision(committedRevision);
        setLastCloudSyncAt(new Date().toLocaleTimeString('ar-YE'));

        return {
          ok: true,
          status: 'synced',
          revision: committedRevision,
          baseCheckpointRev: committedCheckpointRev,
          deltaSeq: committedDeltaSeq
        };
      } catch (err: any) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === 'NEEDS_CHECKPOINT') {
          return { ok: false, status: 'needs_checkpoint' };
        }
        if (msg.startsWith('VERSION_CONFLICT:')) {
          return {
            ok: false,
            status: 'conflict',
            remoteRevision: Number(msg.split(':')[1] || 0)
          };
        }
        if (isQuotaExceededError(err)) {
          return {
            ok: false,
            status: 'quota_exceeded',
            errorMessage: markQuotaBlocked(err, 'saveStoreDeltaToCloud')
          };
        }
        const isOffline =
          isFirestoreOfflineOrUnreachableError(err) ||
          (typeof navigator !== 'undefined' && navigator.onLine === false);
        setCloudError(msg);
        recordFailedFirestoreWrite(msg, 'saveStoreDeltaToCloud');
        if (isOffline) {
          setCloudDbStatus('offline');
          return { ok: false, status: 'offline', errorMessage: 'انقطع الاتصال بالإنترنت.' };
        }
        // If store_deltas rule rejects or transaction fails non-fatally, allow fallback checkpoint or error
        if (isPermissionDeniedError(err)) {
          return { ok: false, status: 'needs_checkpoint' };
        }
        setCloudDbStatus('error');
        return { ok: false, status: 'error', errorMessage: msg };
      } finally {
        setIsSyncing(false);
      }
    },
    [currentUser, sessionAuthorized, markQuotaBlocked, tryRecoverCloudSession]
  );

  const loadDeltaOpsRange = useCallback(
    async (baseCheckpointRev: number, fromSeq: number, toSeq: number): Promise<StoreDeltaOp[] | null> => {
      if (baseCheckpointRev <= 0 || toSeq < fromSeq || toSeq - fromSeq + 1 > 25) {
        return null;
      }
      try {
        const deltaSnaps = await Promise.all(
          Array.from({ length: toSeq - fromSeq + 1 }, async (_, idx) => {
            const seq = fromSeq + idx;
            const deltaId = sanitizeDocId(`main_backup_cp_${baseCheckpointRev}_d_${seq}`);
            const snap = await getDocFromServer(doc(db, 'store_deltas', deltaId));
            recordSuccessfulFirestoreRead(1, Math.max(1024, JSON.stringify(snap.data() || {}).length), 'loadDeltaOpsRange');
            if (!snap.exists()) {
              throw new Error(`MISSING_DELTA:${deltaId}`);
            }
            const dData = snap.data();
            const payloadJson = String(dData.payloadJson || '[]');
            if (dData.checksum) {
              const actual = await computeSha256Hex(payloadJson);
              if (actual !== dData.checksum) {
                throw new Error(`DELTA_CHECKSUM_MISMATCH:${deltaId}`);
              }
            }
            const ops = JSON.parse(payloadJson);
            if (!Array.isArray(ops)) {
              throw new Error(`INVALID_DELTA_ARRAY:${deltaId}`);
            }
            return ops as StoreDeltaOp[];
          })
        );
        return deltaSnaps.flat();
      } catch {
        return null;
      }
    },
    []
  );

  const loadStoreFromCloud = useCallback(
    async (knownCache?: CloudKnownCache): Promise<CloudStoreLoadResult | null> => {
      const activeUser = auth.currentUser || currentUser;
      if (!activeUser || !sessionAuthorized || isLoggingOutRef.current) return null;
      if (Date.now() < quotaCooldownUntilRef.current) {
        return null;
      }

      setIsSyncing(true);
      setCloudError(null);
      const statePath = 'store_state/main_backup';
      try {
        const stateRef = doc(db, 'store_state', 'main_backup');
        let snap;
        try {
          snap = await executeTransientReadWithBackoff(() => getDocFromServer(stateRef), {
            shouldAbort: () => isLoggingOutRef.current
          });
          recordSuccessfulFirestoreRead(1, 2048, 'loadStoreFromCloud');
        } catch (readErr: any) {
          if (isLoggingOutRef.current) return null;
          if (isQuotaExceededError(readErr)) {
            markQuotaBlocked(readErr, 'loadStoreFromCloud');
            throw readErr;
          }
          if (isPermissionDeniedError(readErr) && (await tryRecoverCloudSession())) {
            snap = await getDocFromServer(stateRef);
            recordSuccessfulFirestoreRead(1, 2048, 'loadStoreFromCloud');
          } else {
            recordFailedFirestoreRead(readErr?.message, 'loadStoreFromCloud');
            if (isPermissionDeniedError(readErr)) {
              handleFirestoreError(readErr, OperationType.GET, statePath);
            }
            throw readErr;
          }
        }
        if (!snap.exists()) {
          return null;
        }

        const data = snap.data();
        const updatedAtIso = toIsoDate(data.updatedAt);
        const revision = Number(data.revision || 0);
        const baseCheckpointRev = Number(data.baseCheckpointRev || revision || 0);
        const deltaSeq = Number(data.deltaSeq || 0);
        const activeVersionId = data.activeVersionId as string | undefined;
        const expectedChecksum = data.checksum as string | undefined;
        const expectedTotalChars = Number(data.totalChars || 0);
        const originDeviceId = (data.originDeviceId || data.deviceId) as string | undefined;

        setCloudDbStatus('available');
        setQuotaExceeded(false);

        // Fast manifest-only verification: if local verified cloud cache matches revision + checksum, skip downloading shards
        if (
          knownCache?.revision &&
          knownCache.revision > 0 &&
          revision === knownCache.revision &&
          knownCache?.checksum &&
          expectedChecksum &&
          expectedChecksum === knownCache.checksum &&
          (knownCache.deltaSeq === undefined || knownCache.deltaSeq === deltaSeq)
        ) {
          setCloudRevision(revision);
          setLastCloudSyncAt(new Date().toLocaleTimeString('ar-YE'));
          setChunkInfo({
            storageMode: data.storageMode === 'chunked_v2' ? 'chunked_v2' : 'inline_v1',
            chunkCount: Number(data.chunkCount || 0),
            totalChars: expectedTotalChars,
            revision,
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

        // Incremental Delta Pull Path: local browser already has the exact base checkpoint, fetch only new deltas
        if (
          knownCache?.baseCheckpointRev &&
          knownCache.baseCheckpointRev > 0 &&
          baseCheckpointRev === knownCache.baseCheckpointRev &&
          deltaSeq > (knownCache.deltaSeq ?? 0) &&
          deltaSeq <= 20
        ) {
          const deltaOps = await loadDeltaOpsRange(
            baseCheckpointRev,
            (knownCache.deltaSeq ?? 0) + 1,
            deltaSeq
          );
          if (deltaOps) {
            setCloudRevision(revision);
            setLastCloudSyncAt(new Date().toLocaleTimeString('ar-YE'));
            setChunkInfo({
              storageMode: data.storageMode === 'chunked_v2' ? 'chunked_v2' : 'inline_v1',
              chunkCount: Number(data.chunkCount || 0),
              totalChars: expectedTotalChars,
              revision,
              activeVersionId,
              checksum: expectedChecksum,
              originDeviceId,
              updatedAtIso
            });
            return {
              dataJson: '',
              incrementalDeltaOps: deltaOps,
              revision,
              baseCheckpointRev,
              deltaSeq,
              activeVersionId,
              checksum: expectedChecksum,
              originDeviceId,
              updatedAtIso,
              chunkCount: 0
            };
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
                  shardSnap = await getDocFromServer(doc(db, 'store_shards', shardId));
                  recordSuccessfulFirestoreRead(1, CHUNK_CHAR_SIZE, 'loadStoreFromCloud_shard');
                } catch (firstErr: any) {
                  if (isLoggingOutRef.current) throw firstErr;
                  if (isPermissionDeniedError(firstErr) && (await tryRecoverCloudSession())) {
                    shardSnap = await getDocFromServer(doc(db, 'store_shards', shardId));
                    recordSuccessfulFirestoreRead(1, CHUNK_CHAR_SIZE, 'loadStoreFromCloud_shard');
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
                if (baseCheckpointRev > 0 && Number(sData.revision) !== baseCheckpointRev && Number(sData.revision) !== revision) {
                  throw new Error(`الجزء ${shardId} ينتمي لإصدار مختلف (${sData.revision} != ${baseCheckpointRev})`);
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

          const parsedCheck = JSON.parse(joined);
          if (!parsedCheck || !parsedCheck.tables) {
            throw new Error('بنية بيانات Cloud Firestore غير مكتملة');
          }

          let trailingDeltas: StoreDeltaOp[] | undefined;
          if (baseCheckpointRev > 0 && deltaSeq > 0) {
            trailingDeltas = (await loadDeltaOpsRange(baseCheckpointRev, 1, deltaSeq)) || undefined;
          }

          setCloudRevision(revision);
          setLastCloudSyncAt(new Date().toLocaleTimeString('ar-YE'));
          setChunkInfo({
            storageMode: 'chunked_v2',
            chunkCount: count,
            totalChars: joined.length,
            revision,
            activeVersionId,
            checksum: expectedChecksum,
            originDeviceId,
            updatedAtIso
          });

          return {
            dataJson: joined,
            parsedData: parsedCheck,
            revision,
            baseCheckpointRev,
            deltaSeq,
            incrementalDeltaOps: trailingDeltas,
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
          setCloudRevision(revision);
          setLastCloudSyncAt(new Date().toLocaleTimeString('ar-YE'));
          setChunkInfo({
            storageMode: 'inline_v1',
            chunkCount: 1,
            totalChars: data.dataJson.length,
            revision,
            activeVersionId,
            checksum: expectedChecksum,
            originDeviceId,
            updatedAtIso
          });
          return {
            dataJson: data.dataJson,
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
        if (isQuotaExceededError(err)) {
          markQuotaBlocked(err, 'loadStoreFromCloud');
        } else if (isFirestoreOfflineOrUnreachableError(err)) {
          setCloudDbStatus('offline');
        } else {
          setCloudDbStatus('error');
        }
        const msg = err instanceof Error ? err.message : String(err);
        setCloudError(msg);
        throw err;
      } finally {
        setIsSyncing(false);
      }
    },
    [currentUser, sessionAuthorized, loadDeltaOpsRange, markQuotaBlocked, tryRecoverCloudSession]
  );

  const subscribeToCloudStore = useCallback(
    (onRemoteManifest: (manifest: CloudManifestEvent) => void): (() => void) => {
      const activeUser = auth.currentUser || currentUser;
      if (!activeUser || !sessionAuthorized || isLoggingOutRef.current) {
        setFirebaseRealtimeStatus('idle');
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
        if (disposed || isLoggingOutRef.current) return;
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
          { includeMetadataChanges: true },
          (snap) => {
            if (disposed || isLoggingOutRef.current) return;
            if (snap.metadata.fromCache && typeof navigator !== 'undefined' && navigator.onLine === false) {
              setFirebaseRealtimeStatus('disconnected');
              return;
            }
            recoveryAttempted = false;
            setFirebaseRealtimeStatus('connected');
            setCloudDbStatus('available');
            setCloudError(null);
            if (!snap.exists() || snap.metadata.fromCache) return;

            const data = snap.data();
            recordRealtimeSnapshotEvent(2048, 'subscribeToCloudStore');
            const revision = Number(data.revision || 0);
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
              activeVersionId,
              checksum,
              originDeviceId,
              updatedAtIso
            });

            onRemoteManifest({
              revision,
              activeVersionId,
              checksum,
              originDeviceId,
              updatedAtIso,
              chunkCount
            });
          },
          (error) => {
            if (disposed || isLoggingOutRef.current) return;

            if (isQuotaExceededError(error)) {
              markQuotaBlocked(error, 'subscribeToCloudStore');
              setFirebaseRealtimeStatus('disconnected');
              return;
            }

            if (isPermissionDeniedError(error) && !recoveryAttempted) {
              recoveryAttempted = true;
              void tryRecoverCloudSession().then((recovered) => {
                if (disposed || isLoggingOutRef.current) return;
                if (recovered) {
                  attachListener();
                  return;
                }
                setFirebaseRealtimeStatus('disconnected');
                setCloudError(error?.message || 'انقطع البث الفوري مع Cloud Firestore');
                try {
                  handleFirestoreError(error, OperationType.GET, statePath);
                } catch (formatted) {
                  console.warn('Firestore realtime subscription notice:', formatted);
                }
              });
              return;
            }

            setFirebaseRealtimeStatus('disconnected');
            setCloudError(error?.message || 'انقطع البث الفوري مع Cloud Firestore');
            try {
              handleFirestoreError(error, OperationType.GET, statePath);
            } catch (formatted) {
              console.warn('Firestore realtime subscription notice:', formatted);
            }
          }
        );
      };

      attachListener();

      return cleanup;
    },
    [currentUser, sessionAuthorized, markQuotaBlocked, tryRecoverCloudSession]
  );

  const getConnectedCloudDevices = useCallback(async (): Promise<DeviceSyncRecord[]> => {
    const activeUser = auth.currentUser || currentUser;
    if (!activeUser || !sessionAuthorized) return [];
    const colPath = 'connected_devices';
    try {
      const colRef = collection(db, colPath);
      const q = query(colRef, where('userId', '==', activeUser.uid));
      const snap = await getDocs(q);
      recordSuccessfulFirestoreRead(Math.max(1, snap.size), Math.max(1024, snap.size * 512), 'getConnectedCloudDevices');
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
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, colPath);
      return [];
    }
  }, [currentUser, sessionAuthorized]);

  const getRecentCloudAuditLogs = useCallback(async (): Promise<CloudAuditEntry[]> => {
    const activeUser = auth.currentUser || currentUser;
    if (!activeUser || !sessionAuthorized) return [];
    const colPath = 'cloud_audit_logs';
    try {
      const colRef = collection(db, colPath);
      const q = query(colRef, where('userId', '==', activeUser.uid), orderBy('createdAt', 'desc'), limit(20));
      const snap = await getDocs(q);
      recordSuccessfulFirestoreRead(Math.max(1, snap.size), Math.max(1024, snap.size * 512), 'getRecentCloudAuditLogs');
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
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, colPath);
      return [];
    }
  }, [currentUser, sessionAuthorized]);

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
      if (!activeUser || !sessionAuthorized) return;
      const cid = sanitizeDocId(conflict.id);
      const ref = doc(db, 'sync_conflicts', cid);
      try {
        const snap = await getDoc(ref);
        const payload = {
          id: cid,
          userId: activeUser.uid,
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
        if (snap.exists()) {
          await updateDoc(ref, payload);
        } else {
          await setDoc(ref, { ...payload, createdAt: serverTimestamp() });
        }
        recordSuccessfulFirestoreWrite(1, 512, 'recordSyncConflictInCloud');
      } catch (err) {
        console.warn('Could not log conflict document:', err);
      }
    },
    [currentUser, sessionAuthorized]
  );

  return (
    <FirebaseContext.Provider
      value={{
        currentUser,
        firebaseAuthenticated,
        sessionAuthorized,
        sessionRole,
        sessionAccountKey,
        sessionAccountName,
        loading,
        isSyncing,
        lastCloudSyncAt,
        cloudRevision,
        chunkInfo,
        firebaseRealtimeStatus,
        authError,
        cloudError,
        quotaExceeded,
        cloudDbStatus,
        anonymousProviderDisabled,
        resetQuotaCooldown,
        connectCloudWithPasswordSession,
        signInWithGoogleOwner,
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
