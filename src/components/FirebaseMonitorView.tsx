import React, { useState, useEffect, useCallback } from 'react';
import {
  RefreshCw,
  Database,
  Laptop,
  Smartphone,
  Tablet,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Clock,
  Activity,
  Layers,
  ShieldCheck,
  Zap,
  CloudUpload,
  CloudDownload,
  Copy,
  Check,
  ExternalLink,
  History,
  HardDrive,
  Lock,
  WifiOff,
  GitCompare
} from 'lucide-react';
import { useStore } from '../context/StoreContext';
import { useFirebase, CloudAuditEntry } from '../firebase/FirebaseContext';
import { firebaseProjectMeta, FirestoreConnectionCheckResult } from '../firebase/config';
import { getOrCreateCurrentDevice, DeviceInfo, DeviceSyncRecord } from '../utils/deviceTracker';
import { getAuthHeaders } from '../utils/authSession';

export const FirebaseMonitorView: React.FC = () => {
  const {
    data: storeData,
    customers,
    orders,
    expenses,
    journalEntries,
    lastSyncTime,
    syncWithServer,
    forceSyncNow,
    isSyncing: isLocalSyncing,
    realtimeStatus: localRealtimeStatus,
    lastRealtimeEvent,
    syncStatus,
    syncError,
    pendingSyncCount,
    syncConflicts,
    resolveSyncConflict,
    importBackup,
    showNotification
  } = useStore();

  const {
    currentUser,
    sessionAuthorized,
    sessionRole,
    isSyncing: isCloudSyncing,
    lastCloudSyncAt,
    cloudRevision,
    chunkInfo,
    firebaseRealtimeStatus,
    authError,
    cloudError,
    anonymousProviderDisabled,
    connectCloudWithPasswordSession,
    testConnectionNow,
    loadStoreFromCloud,
    getConnectedCloudDevices,
    getRecentCloudAuditLogs
  } = useFirebase();

  const [currentDevice] = useState<DeviceInfo>(() => getOrCreateCurrentDevice());
  const [serverDevices, setServerDevices] = useState<DeviceSyncRecord[]>([]);
  const [cloudDevices, setCloudDevices] = useState<DeviceSyncRecord[]>([]);
  const [auditLogs, setAuditLogs] = useState<CloudAuditEntry[]>([]);
  const [isLoadingDevices, setIsLoadingDevices] = useState(false);

  const [health, setHealth] = useState<{
    tested: boolean;
    checking: boolean;
    result: FirestoreConnectionCheckResult | null;
  }>({
    tested: false,
    checking: false,
    result: null
  });

  const [uiNotice, setUiNotice] = useState<{ type: 'error' | 'success' | 'info'; text: string } | null>(null);
  const [confirmAction, setConfirmAction] = useState<'push' | 'pull' | null>(null);
  const [isRunningCloudOp, setIsRunningCloudOp] = useState(false);
  const [copiedProjectId, setCopiedProjectId] = useState(false);

  const checkHealth = useCallback(async () => {
    setHealth((prev) => ({ ...prev, checking: true }));
    const res = await testConnectionNow();
    setHealth({ tested: true, checking: false, result: res });
  }, [testConnectionNow]);

  const fetchAllTelemetry = useCallback(async () => {
    setIsLoadingDevices(true);
    try {
      const headers = getAuthHeaders();
      const serverPromise = headers.Authorization
        ? fetch('/api/sync/devices', { headers })
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null)
        : Promise.resolve(null);

      const cloudDevicesPromise =
        currentUser && sessionAuthorized
          ? getConnectedCloudDevices().catch(() => [])
          : Promise.resolve([]);

      const logsPromise =
        currentUser && sessionAuthorized
          ? getRecentCloudAuditLogs().catch(() => [])
          : Promise.resolve([]);

      const [srvJson, fbDevs, fbLogs] = await Promise.all([
        serverPromise,
        cloudDevicesPromise,
        logsPromise
      ]);

      if (srvJson?.success && Array.isArray(srvJson.devices)) {
        setServerDevices(srvJson.devices);
      }
      setCloudDevices(fbDevs);
      setAuditLogs(fbLogs);
    } finally {
      setIsLoadingDevices(false);
    }
  }, [currentUser, sessionAuthorized, getConnectedCloudDevices, getRecentCloudAuditLogs]);

  useEffect(() => {
    void checkHealth();
    void fetchAllTelemetry();
    const timer = setInterval(() => {
      void fetchAllTelemetry();
    }, 15000);
    return () => clearInterval(timer);
  }, [checkHealth, fetchAllTelemetry]);

  const mergedDevices = React.useMemo(() => {
    const map = new Map<string, DeviceSyncRecord>();
    const normalizeDevice = (raw: Partial<DeviceSyncRecord> | null | undefined, idx: number): DeviceSyncRecord | null => {
      if (!raw || typeof raw !== 'object') return null;
      const deviceId = String(raw.deviceId || `unknown_${idx}`);
      return {
        deviceId,
        deviceName: String(raw.deviceName || 'جهاز متزامن'),
        deviceType: raw.deviceType === 'mobile' || raw.deviceType === 'tablet' ? raw.deviceType : 'desktop',
        browser: String(raw.browser || ''),
        os: String(raw.os || 'غير محدد'),
        ip: raw.ip,
        lastSyncAt: String(raw.lastSyncAt || ''),
        syncType: raw.syncType || 'pull',
        syncStatus: raw.syncStatus || 'success',
        recordsCount: raw.recordsCount,
        latencyMs: raw.latencyMs
      };
    };

    serverDevices.forEach((raw, idx) => {
      const d = normalizeDevice(raw, idx);
      if (d) map.set(d.deviceId, d);
    });
    cloudDevices.forEach((raw, idx) => {
      const d = normalizeDevice(raw, idx);
      if (!d) return;
      const existing = map.get(d.deviceId);
      if (
        !existing ||
        new Date(d.lastSyncAt || 0).getTime() >= new Date(existing.lastSyncAt || 0).getTime()
      ) {
        map.set(d.deviceId, d);
      }
    });
    return Array.from(map.values()).sort(
      (a, b) => new Date(b.lastSyncAt || 0).getTime() - new Date(a.lastSyncAt || 0).getTime()
    );
  }, [serverDevices, cloudDevices]);

  const handleReconnectSession = async () => {
    setUiNotice(null);
    const ok = await connectCloudWithPasswordSession();
    if (ok) {
      setUiNotice({
        type: 'success',
        text: 'تم تفعيل التفويض السحابي للجلسة والاتصال بـ Cloud Firestore بنجاح.'
      });
      void fetchAllTelemetry();
    }
  };

  const executePushToFirestore = async () => {
    setConfirmAction(null);
    let active = !!(currentUser && sessionAuthorized);
    if (!active) {
      active = await connectCloudWithPasswordSession();
    }
    if (!active) {
      setUiNotice({
        type: 'error',
        text: 'الجلسة غير مفوضة. يرجى إعادة التحقق من كلمة المرور.'
      });
      return;
    }

    setIsRunningCloudOp(true);
    try {
      await forceSyncNow();
      setUiNotice({
        type: 'success',
        text: `تمت المزامنة الذرية الآمنة إلى Cloud Firestore (${customers.length} عميل، ${orders.length} طلبية، ${journalEntries.length} قيد يومية).`
      });
      showNotification('تمت المزامنة الذرية إلى Cloud Firestore بنجاح', 'success');
      void fetchAllTelemetry();
    } catch (err: any) {
      setUiNotice({
        type: 'error',
        text: `تعذر الرفع إلى Firestore: ${err?.message || 'خطأ غير متوقع'}`
      });
    } finally {
      setIsRunningCloudOp(false);
    }
  };

  const executePullFromFirestore = async () => {
    setConfirmAction(null);
    let active = !!(currentUser && sessionAuthorized);
    if (!active) {
      active = await connectCloudWithPasswordSession();
    }
    if (!active) {
      setUiNotice({
        type: 'error',
        text: 'الجلسة غير مفوضة. يرجى إعادة التحقق من كلمة المرور.'
      });
      return;
    }

    setIsRunningCloudOp(true);
    try {
      const cloudRes = await loadStoreFromCloud();
      if (!cloudRes || !cloudRes.dataJson) {
        setUiNotice({
          type: 'info',
          text: 'لا توجد نسخة محفوظة بعد في Cloud Firestore.'
        });
        return;
      }

      const restoreResult = importBackup(cloudRes.dataJson);
      if (restoreResult.success) {
        setUiNotice({
          type: 'success',
          text: `تم التحقق من Checksum وسحب أحدث نسخة مكتملة (${cloudRes.chunkCount} أجزاء) من Cloud Firestore.`
        });
        showNotification('تم سحب أحدث نسخة موثقة من Cloud Firestore بنجاح', 'success');
        void fetchAllTelemetry();
      } else {
        setUiNotice({ type: 'error', text: restoreResult.message });
      }
    } catch (err: any) {
      setUiNotice({
        type: 'error',
        text: `تعذر السحب من Firestore: ${err?.message || 'خطأ غير متوقع'}`
      });
    } finally {
      setIsRunningCloudOp(false);
    }
  };

  const formatTimeDifference = (isoString?: string) => {
    if (!isoString) return 'لم تتم المزامنة بعد';
    try {
      const diffMs = Date.now() - new Date(isoString).getTime();
      const diffSec = Math.floor(diffMs / 1000);
      if (diffSec < 15) return 'الآن (مباشر)';
      if (diffSec < 60) return `منذ ${diffSec} ثانية`;
      const diffMin = Math.floor(diffSec / 60);
      if (diffMin < 60) return `منذ ${diffMin} دقيقة`;
      const diffHours = Math.floor(diffMin / 60);
      if (diffHours < 24) return `منذ ${diffHours} ساعة`;
      return new Date(isoString).toLocaleDateString('ar-YE', { hour: '2-digit', minute: '2-digit' });
    } catch {
      return isoString;
    }
  };

  const estimatedBytes = React.useMemo(() => {
    try {
      return new Blob([JSON.stringify(storeData)]).size;
    } catch {
      return JSON.stringify(storeData).length;
    }
  }, [storeData]);

  const syncStatusBanner = React.useMemo(() => {
    if (syncConflicts.length > 0 || syncStatus === 'conflict') {
      return {
        label: `يوجد تعارض يحتاج إلى معالجة (${syncConflicts.length})`,
        style: 'bg-rose-50 border-rose-300 text-rose-900',
        icon: GitCompare
      };
    }
    switch (syncStatus) {
      case 'offline':
        return {
          label: 'لا يوجد اتصال بالإنترنت — التعديلات محفوظة محلياً وسيتم رفعها تلقائياً عند العودة',
          style: 'bg-slate-900 border-slate-700 text-amber-300',
          icon: WifiOff
        };
      case 'loading':
        return {
          label: 'جارٍ تحميل البيانات والتحقق من سلامة الأجزاء...',
          style: 'bg-blue-50 border-blue-200 text-blue-900',
          icon: RefreshCw
        };
      case 'syncing':
        return {
          label: 'جارٍ مزامنة التغييرات ذرياً مع Cloud Firestore...',
          style: 'bg-amber-50 border-amber-200 text-amber-900',
          icon: RefreshCw
        };
      case 'error':
        return {
          label: `فشل الحفظ السحابي: ${syncError || cloudError || 'تحقق من الصلاحيات أو الشبكة'}`,
          style: 'bg-rose-50 border-rose-300 text-rose-900',
          icon: XCircle
        };
      case 'synced':
        return {
          label: 'تمت المزامنة بنجاح — Cloud Firestore متطابق ومؤكد',
          style: 'bg-emerald-50 border-emerald-200 text-emerald-900',
          icon: CheckCircle2
        };
      default:
        return {
          label: 'متصل بالسحابة — جاهز للمزامنة الفورية',
          style: 'bg-emerald-50 border-emerald-200 text-emerald-900',
          icon: CheckCircle2
        };
    }
  }, [syncStatus, syncConflicts.length, syncError, cloudError]);

  const BannerIcon = syncStatusBanner.icon;

  return (
    <div className="space-y-6" dir="rtl">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-white p-5 rounded-2xl border border-slate-200 shadow-xs">
        <div className="flex items-center gap-3">
          <div className="w-12 h-12 rounded-2xl bg-orange-50 text-orange-600 border border-orange-200 flex items-center justify-center shrink-0">
            <Database className="w-6 h-6" />
          </div>
          <div>
            <h2 className="text-lg font-black text-slate-900">
              مراقبة ومزامنة Cloud Firestore الموحدة
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Cloud Firestore هو المصدر الرئيسي للحقيقة (Single Source of Truth) مع دمج ثلاثي الأطراف ومنع فقدان البيانات
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => {
              void checkHealth();
              void syncWithServer();
              void fetchAllTelemetry();
            }}
            disabled={isLocalSyncing || isCloudSyncing || health.checking}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-all cursor-pointer disabled:opacity-60"
          >
            <RefreshCw
              className={`w-4 h-4 ${
                isLocalSyncing || isCloudSyncing || health.checking ? 'animate-spin' : ''
              }`}
            />
            <span>فحص الاتصال وتحديث الحالة</span>
          </button>
        </div>
      </div>

      {/* Explicit 7-State Sync Status Banner */}
      <div className={`p-4 rounded-2xl border flex items-center justify-between gap-3 text-xs font-bold ${syncStatusBanner.style}`}>
        <div className="flex items-center gap-2.5">
          <BannerIcon
            className={`w-5 h-5 shrink-0 ${
              syncStatus === 'loading' || syncStatus === 'syncing' ? 'animate-spin' : ''
            }`}
          />
          <div>
            <span>{syncStatusBanner.label}</span>
            {pendingSyncCount > 0 && (
              <span className="block text-[11px] opacity-80 mt-0.5">
                عدد العمليات المحلية المعلقة للمزامنة: {pendingSyncCount}
              </span>
            )}
          </div>
        </div>
        <div className="text-[11px] font-mono shrink-0">
          {lastCloudSyncAt ? `آخر تأكيد سحابي: ${lastCloudSyncAt}` : ''}
        </div>
      </div>

      {/* Interactive Conflict Resolution Panel (when concurrent conflicting edits exist) */}
      {syncConflicts.length > 0 && (
        <div className="bg-white rounded-2xl border-2 border-rose-300 shadow-sm overflow-hidden">
          <div className="p-4 bg-rose-50 border-b border-rose-200 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <GitCompare className="w-5 h-5 text-rose-600" />
              <div>
                <h3 className="text-sm font-black text-rose-900">
                  تعارضات متزامنة تحتاج إلى مراجعة ({syncConflicts.length})
                </h3>
                <p className="text-xs text-rose-700">
                  تم الاحتفاظ بالنسختين دون حذف أي تعديل. اختر النسخة المعتمدة لكل سجل:
                </p>
              </div>
            </div>
          </div>

          <div className="divide-y divide-slate-100">
            {syncConflicts.map((conflict) => (
              <div key={conflict.id} className="p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="text-xs font-black text-slate-900">
                      {conflict.tableLabel} — {conflict.recordLabel} (#{String(conflict.recordId)})
                    </span>
                    <span className="block text-[11px] text-slate-500">
                      نوع التعارض:{' '}
                      {conflict.conflictType === 'edit_vs_delete'
                        ? 'تعديل مقابل حذف في جهاز آخر'
                        : 'تعديل متزامن لنفس الحقول'}{' '}
                      • {formatTimeDifference(conflict.detectedAt)}
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                  <div className="p-3 rounded-xl bg-amber-50/60 border border-amber-200 space-y-1.5">
                    <div className="font-bold text-amber-900">
                      نسخة هذا الجهاز ({conflict.localDeviceId})
                    </div>
                    <pre className="text-[11px] font-mono bg-white p-2 rounded-lg border border-amber-100 overflow-x-auto max-h-40 text-slate-700">
                      {conflict.localRecord
                        ? JSON.stringify(conflict.localRecord, null, 2)
                        : 'تم حذف السجل على هذا الجهاز'}
                    </pre>
                    <button
                      onClick={() => resolveSyncConflict(conflict.id, 'local')}
                      className="w-full py-2 px-3 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-bold cursor-pointer"
                    >
                      اعتماد نسخة هذا الجهاز
                    </button>
                  </div>

                  <div className="p-3 rounded-xl bg-blue-50/60 border border-blue-200 space-y-1.5">
                    <div className="font-bold text-blue-900">
                      النسخة السحابية ({conflict.remoteDeviceId})
                    </div>
                    <pre className="text-[11px] font-mono bg-white p-2 rounded-lg border border-blue-100 overflow-x-auto max-h-40 text-slate-700">
                      {conflict.remoteRecord
                        ? JSON.stringify(conflict.remoteRecord, null, 2)
                        : 'تم حذف السجل في السحابة'}
                    </pre>
                    <button
                      onClick={() => resolveSyncConflict(conflict.id, 'remote')}
                      className="w-full py-2 px-3 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-bold cursor-pointer"
                    >
                      اعتماد النسخة السحابية
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* One-time Anonymous Auth enablement guide if disabled in Firebase Console */}
      {anonymousProviderDisabled && (
        <div className="p-5 rounded-2xl border-2 border-amber-300 bg-amber-50 space-y-3">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
            <div className="space-y-1.5 text-xs text-amber-950">
              <h3 className="text-sm font-black text-amber-900">
                خطوة واحدة في Firebase لتشغيل المصادقة السحابية
              </h3>
              <p className="leading-relaxed">
                يجب تفعيل خيار <strong>Anonymous</strong> في Firebase Authentication Providers حتى يتصل أي جهاز بعد اجتياز التحقق من كلمة المرور على الخادم.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <a
              href={`https://console.firebase.google.com/project/${firebaseProjectMeta.projectId}/authentication/providers`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-orange-600 hover:bg-orange-700 text-white text-xs font-bold shadow-xs"
            >
              <span>فتح Firebase Authentication Providers</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
            <button
              onClick={() => void handleReconnectSession()}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-white hover:bg-amber-100 text-amber-900 border border-amber-300 text-xs font-bold cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>إعادة الاتصال السحابي الآن</span>
            </button>
          </div>
        </div>
      )}

      {/* Inline Notice Banner */}
      {uiNotice && (
        <div
          className={`p-4 rounded-2xl border flex items-start gap-3 text-xs font-bold ${
            uiNotice.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : uiNotice.type === 'info'
              ? 'bg-blue-50 border-blue-200 text-blue-900'
              : 'bg-rose-50 border-rose-200 text-rose-900'
          }`}
        >
          {uiNotice.type === 'success' ? (
            <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
          ) : (
            <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0" />
          )}
          <div className="flex-1 leading-relaxed">{uiNotice.text}</div>
          <button
            onClick={() => setUiNotice(null)}
            className="text-slate-400 hover:text-slate-700 cursor-pointer"
          >
            <XCircle className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Session & Project Card */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 bg-white p-5 rounded-2xl border border-slate-200 shadow-xs flex flex-col justify-between gap-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div
                className={`w-12 h-12 rounded-2xl flex items-center justify-center shrink-0 ${
                  currentUser && sessionAuthorized
                    ? 'bg-emerald-100 text-emerald-700'
                    : 'bg-amber-100 text-amber-700'
                }`}
              >
                <Lock className="w-6 h-6" />
              </div>

              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-sm font-black text-slate-900">
                    جلسة المزامنة المفوضة عبر الخادم
                  </h3>
                  {currentUser && sessionAuthorized ? (
                    <span className="text-[11px] font-bold px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200">
                      مفوض ({sessionRole || 'owner'}) ✓
                    </span>
                  ) : (
                    <span className="text-[11px] font-bold px-2 py-0.5 rounded-md bg-amber-50 text-amber-800 border border-amber-200">
                      بانتظار تفويض الجلسة
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-500 mt-1">
                  {currentUser && sessionAuthorized
                    ? `الجلسة موثقة ومربوطة بـ Firestore store_sessions (${currentUser.uid.slice(0, 10)}...) للجهاز ${currentDevice.deviceName}.`
                    : authError || 'انقر على "تفعيل الاتصال السحابي" لتوثيق الجلسة.'}
                </p>
              </div>
            </div>

            {(!currentUser || !sessionAuthorized) && (
              <button
                onClick={() => void handleReconnectSession()}
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-orange-600 hover:bg-orange-700 text-white text-xs font-bold shadow-xs cursor-pointer shrink-0"
              >
                <ShieldCheck className="w-4 h-4" />
                <span>تفعيل الاتصال السحابي</span>
              </button>
            )}
          </div>

          <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center gap-3">
            <button
              onClick={() => setConfirmAction('push')}
              disabled={isRunningCloudOp || isCloudSyncing || sessionRole === 'viewer'}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition-all cursor-pointer disabled:opacity-50"
            >
              <CloudUpload className="w-4 h-4" />
              <span>مزامنة ودمج التغييرات إلى Firestore الآن</span>
            </button>

            <button
              onClick={() => setConfirmAction('pull')}
              disabled={isRunningCloudOp || isCloudSyncing}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-xs transition-all cursor-pointer disabled:opacity-50"
            >
              <CloudDownload className="w-4 h-4" />
              <span>التحقق وسحب أحدث نسخة من Firestore</span>
            </button>
          </div>
        </div>

        {/* Project Identifiers Card */}
        <div className="bg-slate-900 text-white p-5 rounded-2xl border border-slate-800 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-orange-300">معرفات مشروع Firebase المرتبط</span>
            <span className="text-[11px] font-mono bg-emerald-500/20 text-emerald-300 px-2 py-0.5 rounded">
              Atomic chunked_v2
            </span>
          </div>

          <div className="space-y-2 text-xs">
            <div className="bg-slate-800/80 p-2.5 rounded-xl flex items-center justify-between gap-2">
              <div className="min-w-0">
                <span className="text-[10px] text-slate-400 block">Project ID</span>
                <span className="font-mono text-slate-100 truncate block">{firebaseProjectMeta.projectId}</span>
              </div>
              <button
                onClick={() => {
                  navigator.clipboard?.writeText(firebaseProjectMeta.projectId);
                  setCopiedProjectId(true);
                  setTimeout(() => setCopiedProjectId(false), 2000);
                }}
                className="p-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-200 cursor-pointer shrink-0"
                title="نسخ Project ID"
              >
                {copiedProjectId ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              </button>
            </div>

            <div className="bg-slate-800/80 p-2.5 rounded-xl">
              <span className="text-[10px] text-slate-400 block">Firestore Database ID</span>
              <span className="font-mono text-[11px] text-amber-300 break-all block mt-0.5">
                {firebaseProjectMeta.firestoreDatabaseId}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* 4 Telemetry Metrics Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-slate-500">حالة اتصال Firestore</span>
            <Zap className={`w-4 h-4 ${health.result?.ok ? 'text-emerald-600' : 'text-amber-500'}`} />
          </div>
          <div className="text-sm font-black text-slate-900">
            {health.checking
              ? 'جارٍ الفحص...'
              : health.result?.ok
              ? 'متصل ونشط'
              : 'تحقق من الشبكة'}
          </div>
          <div className="text-[11px] text-slate-500 flex items-center justify-between">
            <span className="truncate">{health.result?.message || 'Cloud Firestore'}</span>
            {health.result?.latencyMs !== undefined && (
              <span className="font-mono font-bold text-emerald-700 shrink-0">{health.result.latencyMs}ms</span>
            )}
          </div>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-slate-500">المزامنة الفورية (onSnapshot)</span>
            <Activity
              className={`w-4 h-4 ${
                firebaseRealtimeStatus === 'connected' || localRealtimeStatus === 'connected'
                  ? 'text-emerald-600'
                  : 'text-slate-400'
              }`}
            />
          </div>
          <div className="text-sm font-black text-slate-900">
            {firebaseRealtimeStatus === 'connected'
              ? 'onSnapshot نشط'
              : firebaseRealtimeStatus === 'disconnected'
              ? 'غير متصل'
              : 'بانتظار التفعيل'}
          </div>
          <div className="text-[11px] text-slate-500 flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            <span>آخر مزامنة: {lastCloudSyncAt || lastSyncTime || 'لم تتم بعد'}</span>
          </div>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-slate-500">نظام التقسيم الذري (chunked_v2)</span>
            <HardDrive className="w-4 h-4 text-blue-600" />
          </div>
          <div className="text-sm font-black text-slate-900 font-mono">
            {(estimatedBytes / (1024 * 1024)).toFixed(2)} MB
            <span className="text-xs font-sans font-bold text-slate-500 mr-1.5">
              ({chunkInfo ? `${chunkInfo.chunkCount} أجزاء موثقة` : 'تقسيم آمن'})
            </span>
          </div>
          <div className="text-[11px] text-slate-500 truncate font-mono">
            {cloudRevision
              ? `Rev #${String(cloudRevision).slice(-8)}${chunkInfo?.checksum ? ` • SHA:${chunkInfo.checksum.slice(0, 8)}` : ''}`
              : 'يدعم التحقق عبر Checksum'}
          </div>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-slate-500">السجلات المتزامنة</span>
            <Layers className="w-4 h-4 text-amber-600" />
          </div>
          <div className="text-sm font-black text-slate-900 font-mono">
            {orders.length} طلب • {customers.length} عميل
          </div>
          <div className="text-[11px] text-slate-500">
            {journalEntries.length} قيد يومية • {expenses.length} مصروف
            {lastRealtimeEvent ? ` • ${lastRealtimeEvent.time}` : ''}
          </div>
        </div>
      </div>

      {/* Connected Devices Table */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
        <div className="p-4 border-b border-slate-100 flex items-center justify-between">
          <div>
            <h3 className="text-sm font-black text-slate-900">
              الأجهزة المتصلة والمتزامنة ({mergedDevices.length})
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              يعرض هذا الجهاز وكافة أجهزة اللابتوب والهواتف المتزامنة مع Cloud Firestore
            </p>
          </div>
          <button
            onClick={() => void fetchAllTelemetry()}
            disabled={isLoadingDevices}
            className="text-xs font-bold text-slate-600 hover:text-slate-900 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 cursor-pointer"
          >
            {isLoadingDevices ? 'جارٍ التحديث...' : 'تحديث القائمة'}
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-right text-xs">
            <thead className="bg-slate-50 text-slate-600 font-bold border-b border-slate-100">
              <tr>
                <th className="py-3 px-4">الجهاز</th>
                <th className="py-3 px-4">النظام والمتصفح</th>
                <th className="py-3 px-4">نوع المزامنة</th>
                <th className="py-3 px-4">السجلات</th>
                <th className="py-3 px-4">آخر مزامنة</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {mergedDevices.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-slate-400">
                    لا توجد أجهزة مسجلة حتى الآن.
                  </td>
                </tr>
              ) : (
                mergedDevices.map((dev, index) => {
                  const isCurrent = dev.deviceId === currentDevice.deviceId;
                  const syncType = String(dev.syncType || 'pull');
                  const DevIcon =
                    dev.deviceType === 'mobile'
                      ? Smartphone
                      : dev.deviceType === 'tablet'
                      ? Tablet
                      : Laptop;

                  return (
                    <tr key={dev.deviceId || `dev_${index}`} className={isCurrent ? 'bg-amber-50/40' : 'hover:bg-slate-50'}>
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-2.5">
                          <div className="w-8 h-8 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
                            <DevIcon className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="font-bold text-slate-900 flex items-center gap-1.5">
                              <span>{dev.deviceName || 'جهاز متزامن'}</span>
                              {isCurrent && (
                                <span className="text-[10px] bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded font-bold">
                                  هذا الجهاز
                                </span>
                              )}
                            </div>
                            <span className="text-[10px] font-mono text-slate-400">{dev.deviceId}</span>
                          </div>
                        </div>
                      </td>
                      <td className="py-3 px-4 text-slate-600">
                        <div>{dev.os || 'غير محدد'}</div>
                        <div className="text-[11px] text-slate-400">{dev.browser || '—'}</div>
                      </td>
                      <td className="py-3 px-4">
                        <span
                          className={`inline-block px-2 py-0.5 rounded text-[11px] font-bold ${
                            syncType.startsWith('firebase')
                              ? 'bg-orange-50 text-orange-700 border border-orange-200'
                              : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                          }`}
                        >
                          {syncType === 'firebase_push'
                            ? 'مزامنة Firestore ذرية'
                            : syncType === 'firebase_pull'
                            ? 'سحب Firestore'
                            : syncType === 'push'
                            ? 'رفع للسيرفر'
                            : 'سحب من السيرفر'}
                        </span>
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-700">
                        {dev.recordsCount
                          ? `${dev.recordsCount.orders ?? 0} طلب / ${dev.recordsCount.customers ?? 0} عميل`
                          : '—'}
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-bold text-slate-800">{formatTimeDifference(dev.lastSyncAt)}</div>
                        {dev.latencyMs !== undefined && (
                          <div className="text-[10px] font-mono text-slate-400">{dev.latencyMs}ms</div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Recent Cloud Audit Logs */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
        <div className="p-4 border-b border-slate-100 flex items-center gap-2">
          <History className="w-4 h-4 text-slate-600" />
          <h3 className="text-sm font-black text-slate-900">سجل عمليات المزامنة السحابية الموثقة</h3>
        </div>
        <div className="divide-y divide-slate-100">
          {auditLogs.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-400">
              لا توجد سجلات مزامنة سحابية مسجلة في هذه الجلسة بعد.
            </div>
          ) : (
            auditLogs.map((log) => (
              <div key={log.id} className="p-3.5 px-4 flex items-center justify-between gap-4 text-xs">
                <div>
                  <span className="font-bold text-slate-900 block">{log.details}</span>
                  <span className="text-[10px] font-mono text-slate-400">{log.id}</span>
                </div>
                <span className="text-[11px] text-slate-500 font-mono shrink-0">
                  {formatTimeDifference(log.createdAtIso)}
                </span>
              </div>
            ))
          )}
        </div>
      </div>

      {/* Confirmation Modal */}
      {confirmAction && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" dir="rtl">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4 border border-slate-200">
            <h4 className="text-base font-black text-slate-900">
              {confirmAction === 'push'
                ? 'تأكيد المزامنة الذرية الآمنة إلى Cloud Firestore'
                : 'تأكيد التحقق وسحب أحدث نسخة من Cloud Firestore'}
            </h4>
            <p className="text-xs text-slate-600 leading-relaxed">
              {confirmAction === 'push'
                ? 'سيتم فحص الإصدار السحابي أولاً، ودمج أي تعديلات من الأجهزة الأخرى عبر 3-Way Merge دون فقدان أي بيانات، ثم حفظ نسخة ذرية موثقة بـ Checksum.'
                : 'سيتم التحقق من اكتمال الأجزاء وتطابق Checksum في Cloud Firestore ثم اعتمادها كمصدر رئيسي للحقيقة.'}
            </p>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                onClick={() => setConfirmAction(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
              >
                إلغاء
              </button>
              <button
                onClick={() =>
                  confirmAction === 'push'
                    ? void executePushToFirestore()
                    : void executePullFromFirestore()
                }
                className={`px-4 py-2 rounded-xl text-white text-xs font-bold cursor-pointer ${
                  confirmAction === 'push' ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-blue-600 hover:bg-blue-700'
                }`}
              >
                {confirmAction === 'push' ? 'نعم، تنفيذ المزامنة الآمنة' : 'نعم، التحقق والسحب الآن'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
