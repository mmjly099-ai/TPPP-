import { AdminAccountKey, SyncAuthRole } from '../types';
import { getOrCreateCurrentDevice } from './deviceTracker';

export const APPROVED_OWNER_EMAIL = 'mmjly099@gmail.com';
export const APPROVED_OWNER_EMAILS = new Set([APPROVED_OWNER_EMAIL, 'm1193883q@gmail.com']);

const LOCAL_CACHE_OWNER_KEY = 'topstore_local_cache_owner_v1';
const LAST_ACTIVE_SCOPE_KEY = 'topstore_last_active_scope_v1';

export function isApprovedOwnerEmail(email?: string | null): boolean {
  if (!email || typeof email !== 'string') return false;
  return APPROVED_OWNER_EMAILS.has(email.trim().toLowerCase());
}

export interface InMemoryAuthSession {
  token: string;
  role: SyncAuthRole;
  firebaseProof: string;
  firebaseIdToken?: string;
  expiresAtMs: number;
  issuedAtMs: number;
  accountKey?: AdminAccountKey;
  accountName?: string;
  identifier?: string;
}

// Strict in-memory auth session (never persisted to localStorage or sessionStorage)
let activeAuthSession: InMemoryAuthSession | null = null;
const listeners = new Set<(session: InMemoryAuthSession | null) => void>();

export function getAdminAccountFallbackLabel(accountKey?: AdminAccountKey | string | null): string {
  switch (accountKey) {
    case 'admin_1':
      return `مالك المتجر (${APPROVED_OWNER_EMAIL})`;
    case 'admin_2':
      return 'حساب المالك الاحتياطي';
    default:
      return 'مستخدم النظام';
  }
}

export function isValidAdminSession(session: InMemoryAuthSession | null | undefined): boolean {
  if (!session) return false;
  if (!session.token || !session.firebaseProof) return false;
  if (typeof session.expiresAtMs !== 'number' || session.expiresAtMs <= Date.now()) return false;
  if (session.role !== 'owner') return false;
  if (session.identifier && !isApprovedOwnerEmail(session.identifier)) return false;
  return true;
}

export function buildUserScopeKey(uid?: string | null, role?: string | null): string {
  const safeUid = (uid || 'unauthenticated').trim() || 'unauthenticated';
  const safeRole = (role || 'viewer').trim() || 'viewer';
  return `${safeUid}:${safeRole}`;
}

export function getLocalCacheOwner(): string | null {
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(LOCAL_CACHE_OWNER_KEY);
    }
  } catch {
    // ignore storage access errors
  }
  return null;
}

export function setLocalCacheOwner(scopeKey: string): void {
  try {
    if (typeof localStorage !== 'undefined' && scopeKey) {
      localStorage.setItem(LOCAL_CACHE_OWNER_KEY, scopeKey);
    }
  } catch {
    // ignore storage access errors
  }
}

export function setLastActiveUserScope(scopeKey: string): void {
  try {
    if (typeof localStorage !== 'undefined' && scopeKey) {
      localStorage.setItem(LAST_ACTIVE_SCOPE_KEY, scopeKey);
    }
  } catch {
    // ignore storage access errors
  }
}

export function getRoleArabicLabel(role?: SyncAuthRole | string | null): string {
  switch (role) {
    case 'owner':
      return 'المالك / المدير العام';
    case 'accountant':
      return 'محاسب';
    case 'manager':
      return 'مدير تشغيل';
    case 'cashier':
      return 'أمين صندوق';
    case 'viewer':
      return 'مشاهد فقط';
    default:
      return 'مستخدم النظام';
  }
}

export interface ActiveActorInfo {
  actorId: string;
  actorAccountKey?: AdminAccountKey | string;
  actorIdentifier?: string;
  actorName: string;
  actorRole: SyncAuthRole | string;
  actorRoleLabel: string;
  deviceId: string;
  deviceName: string;
  deviceType: 'desktop' | 'mobile' | 'tablet';
  performedBy: string;
}

export function getActiveActorInfo(): ActiveActorInfo {
  const session = getAuthSession();
  const role: SyncAuthRole | string = session?.role || 'owner';
  const roleLabel = getRoleArabicLabel(role);
  const accountKey: AdminAccountKey | undefined =
    session?.accountKey || (role === 'owner' ? 'admin_1' : undefined);
  const identifier = session?.identifier || APPROVED_OWNER_EMAIL;
  const actorName = session?.accountName || (accountKey ? getAdminAccountFallbackLabel(accountKey) : roleLabel);
  const device = getOrCreateCurrentDevice();

  return {
    actorId: accountKey || String(role),
    actorAccountKey: accountKey,
    actorIdentifier: identifier,
    actorName,
    actorRole: role,
    actorRoleLabel: roleLabel,
    deviceId: device.deviceId,
    deviceName: device.deviceName,
    deviceType: device.deviceType,
    performedBy: actorName || roleLabel
  };
}

export function setAuthSession(session: InMemoryAuthSession | null): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem('topstore_operator_name_v1');
    }
  } catch {
    // ignore storage access errors
  }
  activeAuthSession = session;
  listeners.forEach((cb) => {
    try {
      cb(activeAuthSession);
    } catch {
      // ignore listener error
    }
  });
}

export function updateFirebaseIdToken(firebaseIdToken?: string): void {
  if (!activeAuthSession) return;
  activeAuthSession = {
    ...activeAuthSession,
    firebaseIdToken
  };
}

export function getAuthSession(): InMemoryAuthSession | null {
  if (activeAuthSession && activeAuthSession.expiresAtMs <= Date.now()) {
    activeAuthSession = null;
  }
  return activeAuthSession;
}

export function clearAuthSession(): void {
  setAuthSession(null);
}

export function getAuthHeaders(): Record<string, string> {
  const s = getAuthSession();
  if (!s) return {};
  const headers: Record<string, string> = {};
  if (s.token) {
    headers.Authorization = `Bearer ${s.token}`;
  } else if (s.firebaseIdToken) {
    headers.Authorization = `Bearer ${s.firebaseIdToken}`;
  }
  if (s.firebaseIdToken) {
    headers['X-Firebase-Id-Token'] = s.firebaseIdToken;
  }
  if (s.role) {
    headers['X-Store-Role'] = s.role;
  }
  return headers;
}

export function subscribeAuthSession(cb: (session: InMemoryAuthSession | null) => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
