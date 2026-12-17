import { isQuotaExceededError } from '../firebase/errors';

export interface TransientBackoffOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  shouldAbort?: () => boolean;
}

export function isTransientFirestoreReadError(err: unknown): boolean {
  if (!err || isQuotaExceededError(err)) {
    return false;
  }
  const code = String((err as any)?.code || '').toLowerCase();
  const msg = String((err as any)?.message || err || '').toLowerCase();
  if (
    code.includes('permission-denied') ||
    msg.includes('permission-denied') ||
    msg.includes('missing or insufficient permissions') ||
    code.includes('unauthenticated') ||
    code.includes('invalid-argument') ||
    code.includes('failed-precondition') ||
    code.includes('not-found')
  ) {
    return false;
  }
  return (
    code.includes('unavailable') ||
    code.includes('deadline-exceeded') ||
    code.includes('aborted') ||
    msg.includes('unavailable') ||
    msg.includes('deadline-exceeded') ||
    msg.includes('network') ||
    msg.includes('failed to fetch') ||
    msg.includes('timeout')
  );
}

/**
 * Bounded exponential backoff strictly for transient Firestore read errors.
 * Never retries quota exhaustion (`resource-exhausted`), permission errors, or abort conditions.
 */
export async function executeTransientReadWithBackoff<T>(
  fn: () => Promise<T>,
  options: TransientBackoffOptions = {}
): Promise<T> {
  const maxRetries = Math.max(0, Math.min(3, options.maxRetries ?? 2));
  const baseDelayMs = Math.max(25, options.baseDelayMs ?? 250);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 1200);

  let attempt = 0;
  while (true) {
    if (options.shouldAbort?.()) {
      const abortErr = new Error('تم إيقاف القراءة بسبب تفعيل قاطع الدائرة أو انتهاء الجلسة.');
      (abortErr as any).code = 'aborted';
      throw abortErr;
    }
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxRetries || !isTransientFirestoreReadError(err) || options.shouldAbort?.()) {
        throw err;
      }
      const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
      const jitter = Math.floor(Math.random() * 40);
      attempt += 1;
      await new Promise((r) => setTimeout(r, exp + jitter));
    }
  }
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

/**
 * Short-TTL bounded in-memory query cache with in-flight request deduplication
 * to eliminate duplicate Firestore collection reads on rapid panel switches/clicks.
 */
export class BoundedQueryCache<T = any> {
  private readonly cache = new Map<string, CacheEntry<T>>();
  private readonly inFlight = new Map<string, Promise<T>>();
  private readonly maxEntries: number;

  constructor(maxEntries = 40) {
    this.maxEntries = Math.max(5, maxEntries);
  }

  get(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return entry.value;
  }

  set(key: string, value: T, ttlMs = 45_000): void {
    if (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, {
      value,
      expiresAt: Date.now() + Math.max(1000, ttlMs)
    });
  }

  invalidate(prefix?: string): void {
    if (!prefix) {
      this.cache.clear();
      return;
    }
    for (const k of this.cache.keys()) {
      if (k.startsWith(prefix)) {
        this.cache.delete(k);
      }
    }
  }

  async getOrFetch(
    key: string,
    fetcher: () => Promise<T>,
    options: { ttlMs?: number; forceRefresh?: boolean } = {}
  ): Promise<T> {
    if (!options.forceRefresh) {
      const hit = this.get(key);
      if (hit !== null) return hit;
    }
    const existingFlight = this.inFlight.get(key);
    if (existingFlight) return existingFlight;

    const promise = (async () => {
      try {
        const result = await fetcher();
        this.set(key, result, options.ttlMs ?? 45_000);
        return result;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, promise);
    return promise;
  }
}
