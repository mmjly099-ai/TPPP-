import { AdminAccountKey, SyncAuthRole } from '../types';
import { getOrCreateCurrentDevice } from './deviceTracker';
import { deterministicStringHash } from '../services/PendingSyncQueue';

export type CloudAuthMode = 'firebase_client_auth' | 'custom_token';

export interface InMemoryAuthSession {
  token: string;
  role: SyncAuthRole;
  accountKey: AdminAccountKey;
  accountId: string;
  accountName: string;
  identifier?: string;
  expectedEmail?: string;
  firebaseEmail?: string;
  firebaseIdToken?: string;
  cloudDualVerified?: boolean;
  firebaseProof: string;
  firebaseCustomToken?: string;
  cloudAuthMode?: CloudAuthMode;
  uid?: string;
  expiresAtMs: number;
  issuedAtMs: number;
}

export interface VerifiedAuthGrant {
  uid: string;
  role: SyncAuthRole;
  proofDigest: string;
  verifiedAtMs: number;
  expiresAtMs: number;
}

const VERIFIED_GRANTS_STORAGE_KEY = 'topstore_verified_auth_grants_v1';
const LAST_ACTIVE_SCOPE_STORAGE_KEY = 'topstore_active_user_scope_v1';
const LOCAL_CACHE_OWNER_KEY = 'topstore_local_cache_owner_v1';

// Strict in-memory auth session (never persisted with raw secrets to localStorage or sessionStorage)
let activeAuthSession: InMemoryAuthSession | null = null;
const listeners = new Set<(session: InMemoryAuthSession | null) => void>();

const VALID_SYNC_ROLES = new Set<SyncAuthRole>(['owner', 'manager', 'accountant', 'cashier', 'viewer']);
const VALID_ADMIN_ACCOUNT_KEYS = new Set<AdminAccountKey>(['admin_1', 'admin_2']);

export function isValidAdminAccountKey(key: unknown): key is AdminAccountKey {
  return typeof key === 'string' && VALID_ADMIN_ACCOUNT_KEYS.has(key as AdminAccountKey);
}

export function isValidSyncRole(role: unknown): role is SyncAuthRole {
  return typeof role === 'string' && VALID_SYNC_ROLES.has(role as SyncAuthRole);
}

export function isValidAdminSession(session: InMemoryAuthSession | null | undefined): session is InMemoryAuthSession {
  if (!session) return false;
  if (session.role !== 'owner') return false;
  if (!isValidAdminAccountKey(session.accountKey)) return false;
  if (!session.token || typeof session.token !== 'string') return false;
  if (!session.accountName || typeof session.accountName !== 'string') return false;
  if (typeof session.expiresAtMs !== 'number' || session.expiresAtMs <= Date.now()) return false;
  return true;
}

export function buildUserScopeKey(uid?: string | null, role?: SyncAuthRole | string | null): string {
  const safeUid = String(uid || 'unauthenticated').replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 64);
  const safeRole = isValidSyncRole(role) ? role : 'viewer';
  return `${safeUid}:${safeRole}`;
}

function buildGrantDigest(uid: string, role: SyncAuthRole, firebaseProof: string): string {
  return deterministicStringHash(`topstore_grant_v1::${uid}::${role}::${firebaseProof}`);
}

export function recordVerifiedFirebaseGrant(
  uid: string,
  role: SyncAuthRole,
  firebaseProof: string,
  expiresAtMs?: number
): void {
  if (!uid || !firebaseProof || !isValidSyncRole(role) || firebaseProof.length !== 64) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const raw = localStorage.getItem(VERIFIED_GRANTS_STORAGE_KEY);
    const grants: Record<string, VerifiedAuthGrant> = raw ? JSON.parse(raw) : {};
    const key = buildUserScopeKey(uid, role);
    const now = Date.now();
    grants[key] = {
      uid,
      role,
      proofDigest: buildGrantDigest(uid, role, firebaseProof),
      verifiedAtMs: now,
      expiresAtMs: expiresAtMs && expiresAtMs > now ? expiresAtMs : now + 7 * 24 * 60 * 60 * 1000
    };
    localStorage.setItem(VERIFIED_GRANTS_STORAGE_KEY, JSON.stringify(grants));
  } catch {
    // ignore storage errors
  }
}

export function hasValidVerifiedFirebaseGrant(
  uid: string,
  role: SyncAuthRole,
  firebaseProof: string
): boolean {
  if (!uid || !firebaseProof || !isValidSyncRole(role) || firebaseProof.length !== 64) return false;
  try {
    if (typeof localStorage === 'undefined') return false;
    const raw = localStorage.getItem(VERIFIED_GRANTS_STORAGE_KEY);
    if (!raw) return false;
    const grants: Record<string, VerifiedAuthGrant> = JSON.parse(raw);
    const key = buildUserScopeKey(uid, role);
    const g = grants[key];
    if (!g || g.uid !== uid || g.role !== role || typeof g.verifiedAtMs !== 'number') return false;
    if (typeof g.expiresAtMs !== 'number' || g.expiresAtMs <= Date.now()) return false;
    return g.proofDigest === buildGrantDigest(uid, role, firebaseProof);
  } catch {
    return false;
  }
}

export function getLastActiveUserScope(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(LAST_ACTIVE_SCOPE_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setLastActiveUserScope(scopeKey: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(LAST_ACTIVE_SCOPE_STORAGE_KEY, scopeKey);
  } catch {
    // ignore
  }
}

export function getLocalCacheOwner(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(LOCAL_CACHE_OWNER_KEY);
  } catch {
    return null;
  }
}

export function setLocalCacheOwner(scopeKey: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(LOCAL_CACHE_OWNER_KEY, scopeKey);
  } catch {
    // ignore
  }
}

export function getAdminAccountFallbackLabel(accountKey?: AdminAccountKey | string | null): string {
  if (accountKey === 'admin_1') return 'المسؤول الأول (Admin 1)';
  if (accountKey === 'admin_2') return 'المسؤول الثاني (Admin 2)';
  return 'مدير النظام';
}

export function getRoleArabicLabel(role?: SyncAuthRole | string | null): string {
  switch (role) {
    case 'owner':
      return 'مدير النظام';
    case 'viewer':
      return 'غير مصرح';
    default:
      return 'سجل تاريخي';
  }
}

export interface ActiveActorInfo {
  actorId: string | null;
  actorAccountKey: AdminAccountKey | null;
  actorIdentifier: string | null;
  actorName: string;
  actorRole: 'owner' | 'viewer';
  actorRoleLabel: string;
  deviceId: string;
  deviceName: string;
  deviceType: 'desktop' | 'mobile' | 'tablet';
  performedBy: string;
}

export function getActiveActorInfo(): ActiveActorInfo {
  const session = getAuthSession();
  const device = getOrCreateCurrentDevice();

  if (isValidAdminSession(session)) {
    const cleanName = session.accountName.trim() || getAdminAccountFallbackLabel(session.accountKey);
    return {
      actorId: session.accountId || session.accountKey,
      actorAccountKey: session.accountKey,
      actorIdentifier: session.identifier || null,
      actorName: cleanName,
      actorRole: 'owner',
      actorRoleLabel: `${cleanName} (مدير النظام)`,
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      deviceType: device.deviceType,
      performedBy: cleanName
    };
  }

  return {
    actorId: null,
    actorAccountKey: null,
    actorIdentifier: null,
    actorName: 'غير مصرح',
    actorRole: 'viewer',
    actorRoleLabel: 'غير مصرح',
    deviceId: device.deviceId,
    deviceName: device.deviceName,
    deviceType: device.deviceType,
    performedBy: 'غير مصرح'
  };
}

export function setAuthSession(session: InMemoryAuthSession | null): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem('topstore_operator_name_v1');
      localStorage.removeItem('topstore_auth_session');
    }
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem('topstore_session_auth');
    }
  } catch {
    // ignore storage access errors
  }

  if (session !== null && !isValidAdminSession(session)) {
    activeAuthSession = null;
  } else {
    activeAuthSession = session;
  }

  listeners.forEach((cb) => {
    try {
      cb(activeAuthSession);
    } catch {
      // ignore listener error
    }
  });
}

export function getAuthSession(): InMemoryAuthSession | null {
  if (activeAuthSession && !isValidAdminSession(activeAuthSession)) {
    activeAuthSession = null;
  }
  return activeAuthSession;
}

export function clearAuthSession(): void {
  setAuthSession(null);
}

export function getAuthHeaders(): Record<string, string> {
  const s = getAuthSession();
  if (!s?.token) return {};
  return {
    Authorization: `Bearer ${s.token}`,
    ...(s.firebaseIdToken ? { 'X-Firebase-Id-Token': s.firebaseIdToken } : {})
  };
}

export function subscribeAuthSession(cb: (session: InMemoryAuthSession | null) => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
