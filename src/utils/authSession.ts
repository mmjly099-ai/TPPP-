import { SyncAuthRole } from '../types';
import { getOrCreateCurrentDevice } from './deviceTracker';

export interface InMemoryAuthSession {
  token: string;
  role: SyncAuthRole;
  firebaseProof: string;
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
  if (!s?.token) return {};
  return { Authorization: `Bearer ${s.token}` };
}

export function subscribeAuthSession(cb: (session: InMemoryAuthSession | null) => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
