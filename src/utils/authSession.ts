import { SyncAuthRole } from '../types';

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

export function setAuthSession(session: InMemoryAuthSession | null): void {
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
