import { SyncAuthRole } from '../types';
import { getOrCreateCurrentDevice } from './deviceTracker';

export const APPROVED_OWNER_EMAIL = 'mmjly099@gmail.com';
export const APPROVED_OWNER_EMAILS = new Set([APPROVED_OWNER_EMAIL, 'm1193883q@gmail.com']);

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
}

// Strict in-memory auth session (never persisted to localStorage or sessionStorage)
let activeAuthSession: InMemoryAuthSession | null = null;
const listeners = new Set<(session: InMemoryAuthSession | null) => void>();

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
  const device = getOrCreateCurrentDevice();

  return {
    actorRole: role,
    actorRoleLabel: roleLabel,
    deviceId: device.deviceId,
    deviceName: device.deviceName,
    deviceType: device.deviceType,
    performedBy: roleLabel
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
