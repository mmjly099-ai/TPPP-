import { auth } from './config';

export const FIRESTORE_QUOTA_UPGRADE_URL =
  'https://console.firebase.google.com/project/ai-studio-applet-webapp-ff5f6/firestore/databases/ai-studio-tppp-7a133518-d2a6-43aa-b005-0c8b7eb15cfe/data?openUpgradeDialog=true';

export const FIRESTORE_QUOTA_ERROR_MESSAGE_AR =
  'تم بلوغ الحد اليومي المجاني لوحدات الكتابة في Cloud Firestore (يتم تصفير الحصة تلقائياً منتصف الليل بتوقيت المحيط الهادئ). تم حفظ بياناتك محلياً بأمان وإيقاف إعادة المحاولة التلقائية مؤقتاً.';

export const FIRESTORE_READ_QUOTA_ERROR_MESSAGE_AR =
  'تم بلوغ الحد اليومي المجاني لوحدات القراءة في Cloud Firestore (يتم تصفير الحصة منتصف الليل بتوقيت المحيط الهادئ). تم فتح النظام بالوضع المحلي المؤقت حتى تعود الحصة.';

export function classifyQuotaKind(error: unknown): 'read' | 'write' | 'realtime' | 'unknown' {
  const msg = String((error as any)?.message || error || '').toLowerCase();
  if (
    msg.includes('real-time') ||
    msg.includes('realtime') ||
    msg.includes('snapshot') ||
    msg.includes('listener')
  ) {
    return 'realtime';
  }
  if (
    msg.includes('read unit') ||
    msg.includes('free daily read') ||
    msg.includes('read quota') ||
    msg.includes('read operation') ||
    msg.includes('document read') ||
    msg.includes('reads per day') ||
    msg.includes('for reads')
  ) {
    return 'read';
  }
  if (
    msg.includes('write unit') ||
    msg.includes('free daily write') ||
    msg.includes('write quota') ||
    msg.includes('write operation') ||
    msg.includes('document write') ||
    msg.includes('writes per day') ||
    msg.includes('for writes')
  ) {
    return 'write';
  }
  return 'unknown';
}

export function getQuotaErrorMessageAr(kind: 'read' | 'write' | 'realtime' | 'unknown'): string {
  return kind === 'read' ? FIRESTORE_READ_QUOTA_ERROR_MESSAGE_AR : FIRESTORE_QUOTA_ERROR_MESSAGE_AR;
}

export function isQuotaExceededError(error: unknown): boolean {
  const code = String((error as any)?.code || '').toLowerCase();
  const msg = String((error as any)?.message || error || '').toLowerCase();
  return (
    code === 'resource-exhausted' ||
    code.includes('resource-exhausted') ||
    code === 'quota_blocked' ||
    msg.includes('resource-exhausted') ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota_blocked') ||
    msg.includes('quota limit exceeded') ||
    msg.includes('quota exceeded') ||
    msg.includes('free daily write units') ||
    msg.includes('free daily read units') ||
    msg.includes('free daily')
  );
}

export function isDailyQuotaExhaustionError(error: unknown): boolean {
  const msg = String((error as any)?.message || error || '').toLowerCase();
  return (
    msg.includes('free daily') ||
    msg.includes('per day') ||
    msg.includes('daily') ||
    msg.includes('quota metric') ||
    msg.includes('free tier database')
  );
}

export function isFirestoreOfflineOrUnreachableError(error: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return true;
  }
  const code = String((error as any)?.code || '').toLowerCase();
  const msg = String((error as any)?.message || error || '').toLowerCase();
  return (
    code === 'unavailable' ||
    code.includes('unavailable') ||
    code === 'deadline-exceeded' ||
    code.includes('deadline-exceeded') ||
    code.includes('network-request-failed') ||
    msg.includes('offline') ||
    msg.includes("didn't respond") ||
    msg.includes('could not reach') ||
    msg.includes('failed to get document') ||
    msg.includes('failed to fetch') ||
    msg.includes('fetch failed') ||
    msg.includes('networkerror') ||
    msg.includes('network') ||
    msg.includes('unavailable') ||
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('econnrefused') ||
    msg.includes('etimedout')
  );
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map(provider => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}
