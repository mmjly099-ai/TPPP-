import { initializeApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import { initializeFirestore, doc, getDocFromServer } from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

export const app = initializeApp(firebaseConfig);

// Force HTTPS long-polling in browser environments so proxies/iframes never stall 10s on WebChannel
export const db = initializeFirestore(
  app,
  {
    ...(typeof window !== 'undefined' ? { experimentalForceLongPolling: true } : {}),
    ignoreUndefinedProperties: true,
  },
  firebaseConfig.firestoreDatabaseId
);

export const auth = getAuth(app);

export const firebaseProjectMeta = {
  projectId: firebaseConfig.projectId,
  authDomain: firebaseConfig.authDomain,
  firestoreDatabaseId: firebaseConfig.firestoreDatabaseId,
};

export interface FirestoreConnectionCheckResult {
  ok: boolean;
  online: boolean;
  latencyMs: number;
  message: string;
}

export async function testFirestoreConnection(): Promise<FirestoreConnectionCheckResult> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return {
      ok: false,
      online: false,
      latencyMs: 0,
      message: 'المتصفح في وضع عدم الاتصال بالإنترنت حالياً'
    };
  }

  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    const latencyMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
    return {
      ok: true,
      online: true,
      latencyMs,
      message: 'متصل بخادم Cloud Firestore بنجاح'
    };
  } catch (error: any) {
    const latencyMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
    const msg = error instanceof Error ? error.message : String(error);
    const lowerMsg = msg.toLowerCase();
    const code = error?.code ? String(error.code).toLowerCase() : '';

    // Server responded with permission-denied -> Firestore backend is online and reachable
    if (
      code === 'permission-denied' ||
      lowerMsg.includes('missing or insufficient permissions') ||
      lowerMsg.includes('permission-denied')
    ) {
      return {
        ok: true,
        online: true,
        latencyMs,
        message: 'خادم Cloud Firestore متاح ونشط (تم التحقق من الاتصال)'
      };
    }

    if (
      code === 'resource-exhausted' ||
      lowerMsg.includes('quota') ||
      lowerMsg.includes('resource_exhausted') ||
      lowerMsg.includes('resource-exhausted')
    ) {
      return {
        ok: false,
        online: true,
        latencyMs,
        message: 'خادم Cloud Firestore متاح لكن تم بلوغ الحصة اليومية المجانية مؤقتاً (Quota Exceeded)'
      };
    }

    if (
      code === 'unavailable' ||
      lowerMsg.includes('the client is offline') ||
      lowerMsg.includes("didn't respond") ||
      lowerMsg.includes('could not reach') ||
      lowerMsg.includes('offline')
    ) {
      return {
        ok: false,
        online: false,
        latencyMs,
        message: 'العميل غير متصل بالإنترنت أو تعذر الوصول إلى خادم Firebase Firestore حالياً'
      };
    }

    return {
      ok: false,
      online: false,
      latencyMs,
      message: msg || 'تعذر التحقق من اتصال Firestore'
    };
  }
}

// Note: Startup connection probe removed intentionally to prevent wasting Firestore read quota
// on every page load before authentication. Health checks run on-demand via testConnectionNow().
