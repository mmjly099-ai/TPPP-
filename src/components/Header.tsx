import React from 'react';
import {
  PlusCircle,
  ArrowLeftRight,
  Receipt,
  FileDown,
  FileUp,
  Sparkles,
  Phone,
  MapPin,
  RefreshCw,
  Lock,
  Activity,
  Cloud,
  BookOpen,
  History
} from 'lucide-react';
import { useStore } from '../context/StoreContext';
import { useFirebase } from '../firebase/FirebaseContext';

import { NavTab } from './Navigation';
import { PWAInstallButton } from './common/PWAInstallButton';
import topStoreLogo from '../assets/logo';
import {
  getFirestoreMetricsSnapshot,
  getQuotaThresholdStatus,
  subscribeFirestoreMetrics
} from '../utils/firestoreMetrics';

interface HeaderProps {
  onOpenNewOrder: () => void;
  onOpenNewExpense: () => void;
  onOpenTransfer: () => void;
  onOpenPayment: () => void;
  onOpenNewCustomer?: () => void;
  onOpenBackup: () => void;
  onOpenAssistant: () => void;
  onOpenSystemManual?: () => void;
  onNavigate?: (tab: NavTab) => void;
  onLock?: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  onOpenNewOrder,
  onOpenNewExpense,
  onOpenTransfer,
  onOpenPayment,
  onOpenBackup,
  onOpenAssistant,
  onOpenSystemManual,
  onNavigate,
  onLock
}) => {
  const {
    settings,
    totalCashAndBanks,
    totalCustomerDebts,
    isSyncing,
    lastSyncTime,
    forceSyncNow,
    syncStatus,
    syncConflicts,
    pendingSyncCount,
    dataFreshnessState,
    showNotification,
    activeAccountName,
    activeAccountKey
  } = useStore();
  const {
    currentUser,
    sessionAuthorized,
    cloudDbStatus,
    isSyncing: isFirebaseSyncing,
    lastCloudSyncAt,
    connectCloudWithPasswordSession
  } = useFirebase();

  const [quotaLevel, setQuotaLevel] = React.useState<'normal' | 'warning' | 'critical'>(() =>
    getQuotaThresholdStatus(getFirestoreMetricsSnapshot()).level
  );

  React.useEffect(() => {
    return subscribeFirestoreMetrics((m) => {
      setQuotaLevel(getQuotaThresholdStatus(m).level);
    });
  }, []);

  const storeName = settings.storeName || 'TOP STORE – توب ستور';
  const businessName = settings.businessName || 'وسيط شراء وتسوق إلكتروني';
  const phone = settings.phone || '772791991';
  const address = settings.address || 'صنعاء ـ عصر ـ جوار جامعة سبأ';

  const getSyncStatusMeta = () => {
    if (syncConflicts.length > 0 || syncStatus === 'conflict') {
      return {
        label: `تعارض (${syncConflicts.length})`,
        shortLabel: 'تعارض',
        bg: 'bg-rose-50 text-rose-700 border-rose-300',
        dot: 'bg-rose-500'
      };
    }
    switch (syncStatus) {
      case 'offline':
        return {
          label: 'لا يوجد اتصال بالإنترنت',
          shortLabel: 'دون اتصال',
          bg: 'bg-slate-100 text-slate-700 border-slate-300',
          dot: 'bg-slate-500'
        };
      case 'loading':
        return {
          label: 'جارٍ تحميل البيانات...',
          shortLabel: 'تحميل...',
          bg: 'bg-blue-50 text-blue-700 border-blue-200',
          dot: 'bg-blue-500'
        };
      case 'syncing':
        return {
          label: 'جارٍ مزامنة التغييرات...',
          shortLabel: 'مزامنة...',
          bg: 'bg-amber-50 text-amber-800 border-amber-300',
          dot: 'bg-amber-500'
        };
      case 'quota_exceeded':
        return {
          label: 'حصة السحابة اليومية ممتلئة (محفوظ محلياً)',
          shortLabel: 'حصة ممتلئة',
          bg: 'bg-amber-50 text-amber-800 border-amber-300',
          dot: 'bg-amber-500'
        };
      case 'error':
        return {
          label: 'فشل الحفظ السحابي',
          shortLabel: 'خطأ حفظ',
          bg: 'bg-rose-50 text-rose-700 border-rose-300',
          dot: 'bg-rose-600'
        };
      case 'synced':
        if (dataFreshnessState === 'local_cached_unconfirmed' || cloudDbStatus !== 'available') {
          return {
            label: 'نسخة محلية غير مؤكدة (السحابة متوقفة مؤقتاً)',
            shortLabel: 'محلي غير مؤكد',
            bg: 'bg-amber-50 text-amber-800 border-amber-300',
            dot: 'bg-amber-500'
          };
        }
        if (dataFreshnessState === 'server_mirror_fallback') {
          return {
            label: 'نسخة خادم احتياطية (غير مؤكدة من Firestore)',
            shortLabel: 'مرآة الخادم',
            bg: 'bg-sky-50 text-sky-800 border-sky-300',
            dot: 'bg-sky-500'
          };
        }
        if (dataFreshnessState === 'empty_offline') {
          return {
            label: 'وضع مؤقت دون سحابة',
            shortLabel: 'دون سحابة',
            bg: 'bg-rose-50 text-rose-800 border-rose-300',
            dot: 'bg-rose-500'
          };
        }
        return {
          label: 'متزامن حي (السحابة)',
          shortLabel: 'متزامن حي',
          bg: 'bg-emerald-50 text-emerald-800 border-emerald-200',
          dot: 'bg-emerald-500'
        };
      default:
        if (dataFreshnessState !== 'live_cloud' || cloudDbStatus !== 'available') {
          return {
            label:
              dataFreshnessState === 'server_mirror_fallback'
                ? 'نسخة خادم احتياطية (غير مؤكدة)'
                : 'نسخة محلية غير مؤكدة سحابياً',
            shortLabel: dataFreshnessState === 'server_mirror_fallback' ? 'مرآة الخادم' : 'محلي غير مؤكد',
            bg: 'bg-amber-50 text-amber-800 border-amber-300',
            dot: 'bg-amber-500'
          };
        }
        return {
          label: 'متصل بالسحابة (حي)',
          shortLabel: 'متصل حي',
          bg: 'bg-emerald-50 text-emerald-700 border-emerald-200',
          dot: 'bg-emerald-500'
        };
    }
  };

  const syncMeta = getSyncStatusMeta();

  const handleInstantCloudPush = async () => {
    try {
      let ok = !!(currentUser && sessionAuthorized);
      if (!ok) {
        ok = await connectCloudWithPasswordSession();
      }
      if (!ok) {
        if (onNavigate) onNavigate('firebase-monitor');
        showNotification('يرجى مراجعة إعدادات المزامنة السحابية في شاشة مراقبة Firebase', 'warning');
        return;
      }
      await forceSyncNow();
    } catch (e: any) {
      showNotification('فشلت المزامنة السحابية: ' + (e?.message || ''), 'error');
    }
  };

  return (
    <header className="bg-white border-b border-slate-200 sticky top-0 z-30 shadow-xs print:hidden">
      <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8">

        {/* Mobile Compact Header */}
        <div className="flex md:hidden items-center justify-between py-2.5">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-white border border-amber-400 p-0.5 shadow-xs shrink-0 overflow-hidden flex items-center justify-center">
              <img src={topStoreLogo} alt="TOP STORE" className="w-full h-full object-contain" />
            </div>
            <div className="min-w-0">
              <h1 className="text-sm font-bold text-slate-900 leading-none truncate">
                {storeName}
              </h1>
              <div className="flex items-center gap-1.5 mt-0.5">
                <span className="text-[10px] text-emerald-700 font-bold bg-emerald-50 border border-emerald-200/70 px-1.5 py-0.2 rounded font-mono">
                  سيولة: {(totalCashAndBanks / 1000).toFixed(0)}k ر.ي
                </span>
                <span className={`text-[10px] font-bold px-1.5 py-0.2 rounded border ${syncMeta.bg}`}>
                  {syncMeta.shortLabel}
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <PWAInstallButton className="text-[11px] px-2 py-1" />
            <button
              onClick={onOpenNewOrder}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs active:scale-95 transition-all cursor-pointer"
              title="طلب جديد"
            >
              <PlusCircle className="w-3.5 h-3.5" />
              <span>طلب</span>
            </button>

            <button
              onClick={onOpenAssistant}
              className="w-8 h-8 rounded-lg bg-purple-50 text-purple-700 border border-purple-200 flex items-center justify-center hover:bg-purple-100 transition-colors cursor-pointer"
              title="المساعد الذكي"
            >
              <Sparkles className="w-4 h-4 text-purple-600" />
            </button>

            {onOpenSystemManual && (
              <button
                onClick={onOpenSystemManual}
                className="w-8 h-8 rounded-lg bg-amber-500 text-white flex items-center justify-center hover:bg-amber-600 transition-colors cursor-pointer shadow-xs"
                title="دليل النظام الشامل (PDF)"
              >
                <BookOpen className="w-4 h-4" />
              </button>
            )}

            <button
              onClick={onOpenBackup}
              className="w-8 h-8 rounded-lg bg-amber-50 text-amber-800 border border-amber-200 flex items-center justify-center hover:bg-amber-100 transition-colors cursor-pointer"
              title="تصدير نسخة احتياطية"
            >
              <FileDown className="w-4 h-4 text-amber-700" />
            </button>

            <button
              onClick={() => {
                void handleInstantCloudPush();
              }}
              className={`w-8 h-8 rounded-lg flex items-center justify-center border transition-colors cursor-pointer ${syncMeta.bg}`}
              title={`${syncMeta.label}${lastCloudSyncAt || lastSyncTime ? ` (${lastCloudSyncAt || lastSyncTime})` : ''}${pendingSyncCount > 0 ? ` • معلق: ${pendingSyncCount}` : ''}`}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isSyncing || isFirebaseSyncing ? 'animate-spin' : ''}`} />
            </button>

            {onNavigate && (
              <button
                onClick={() => onNavigate('audit-log')}
                className="w-8 h-8 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200 flex items-center justify-center transition-colors cursor-pointer"
                title="سجل النشاط والتدقيق"
              >
                <History className="w-3.5 h-3.5" />
              </button>
            )}

            {onNavigate && (
              <button
                onClick={() => onNavigate('firebase-monitor')}
                className={`w-8 h-8 rounded-lg border flex items-center justify-center transition-colors cursor-pointer ${
                  syncConflicts.length > 0
                    ? 'bg-rose-50 text-rose-700 border-rose-300 animate-pulse'
                    : 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                }`}
                title="مراقبة ومزامنة Firebase Firestore"
              >
                <Activity className="w-3.5 h-3.5" />
              </button>
            )}

            {onLock && (
              <button
                onClick={onLock}
                className="w-8 h-8 rounded-lg bg-slate-100 hover:bg-rose-50 text-slate-600 hover:text-rose-600 border border-slate-200 flex items-center justify-center transition-colors cursor-pointer"
                title="قفل النظام"
              >
                <Lock className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Desktop / Tablet Full Header */}
        <div className="hidden md:flex flex-row items-center justify-between py-3 gap-3">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-white border-2 border-[#C5A059] p-0.5 shadow-xs shrink-0 overflow-hidden flex items-center justify-center">
              <img src={topStoreLogo} alt="TOP STORE" className="w-full h-full object-contain" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-lg font-bold text-slate-900 leading-tight">
                  {storeName}
                </h1>
                <span className="text-xs bg-amber-100 text-amber-800 font-medium px-2 py-0.5 rounded-md">
                  {businessName}
                </span>
                {activeAccountName && (
                  <span
                    className="text-xs bg-emerald-50 text-emerald-800 border border-emerald-200 font-bold px-2 py-0.5 rounded-md"
                    title={`الحساب الإداري النشط: ${activeAccountName}${activeAccountKey ? ` (${activeAccountKey})` : ''}`}
                  >
                    المسؤول: {activeAccountName}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-3 text-xs text-slate-500 mt-0.5">
                <span className="flex items-center gap-1">
                  <MapPin className="w-3 h-3 text-slate-400" />
                  {address}
                </span>
                <span className="flex items-center gap-1 font-mono" dir="ltr">
                  <Phone className="w-3 h-3 text-slate-400" />
                  {phone}
                </span>
              </div>
            </div>
          </div>

          <div className="hidden xl:flex items-center gap-4 bg-slate-50 px-3 py-1.5 rounded-lg border border-slate-200 text-xs">
            <div>
              <span className="text-slate-500 block">إجمالي المحافظ والبنوك</span>
              <span className="font-bold text-emerald-700 text-sm font-mono">
                {totalCashAndBanks.toLocaleString()} ريال
              </span>
            </div>
            <div className="h-6 w-px bg-slate-200"></div>
            <div>
              <span className="text-slate-500 block">ديون العملاء</span>
              <span className="font-bold text-amber-700 text-sm font-mono">
                {totalCustomerDebts.toLocaleString()} ريال
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              id="btn-quick-new-order"
              onClick={onOpenNewOrder}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-xs transition-colors cursor-pointer"
            >
              <PlusCircle className="w-4 h-4" />
              <span>طلب جديد</span>
            </button>

            <button
              id="btn-quick-new-payment"
              onClick={onOpenPayment}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-xs transition-colors cursor-pointer"
            >
              <Receipt className="w-4 h-4" />
              <span>سند قبض</span>
            </button>

            <button
              id="btn-quick-transfer"
              onClick={onOpenTransfer}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-semibold shadow-xs transition-colors cursor-pointer"
            >
              <ArrowLeftRight className="w-4 h-4" />
              <span>تحويل بين المحافظ</span>
            </button>

            <button
              id="btn-quick-expense"
              onClick={onOpenNewExpense}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold shadow-xs transition-colors cursor-pointer"
            >
              <PlusCircle className="w-4 h-4" />
              <span>مصروف</span>
            </button>

            <button
              id="btn-quick-assistant"
              onClick={onOpenAssistant}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 text-xs font-semibold transition-colors cursor-pointer"
              title="المساعد الذكي وفحص النظام"
            >
              <Sparkles className="w-3.5 h-3.5 text-purple-600" />
              <span className="hidden sm:inline">المساعد الذكي</span>
            </button>

            {onOpenSystemManual && (
              <button
                id="btn-system-manual"
                onClick={onOpenSystemManual}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold transition-all cursor-pointer shadow-xs"
                title="شرح كافة أقسام النظام بالتفصيل مع إمكانية الطباعة والحفظ كـ PDF"
              >
                <BookOpen className="w-4 h-4" />
                <span>دليل النظام (PDF)</span>
              </button>
            )}

            <button
              id="btn-quick-backup"
              onClick={onOpenBackup}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-200 text-xs font-bold transition-colors cursor-pointer shadow-2xs"
              title="تصدير نسخة احتياطية من البيانات (JSON)"
            >
              <FileDown className="w-4 h-4 text-amber-700" />
              <span>تصدير نسخة (JSON)</span>
            </button>

            {onNavigate && (
              <button
                id="btn-quick-import"
                onClick={() => onNavigate('data-import')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-white text-xs font-bold transition-colors cursor-pointer shadow-xs"
                title="استيراد ونقل ملفات Excel و CSV و JSON"
              >
                <FileUp className="w-4 h-4" />
                <span>استيراد بيانات</span>
              </button>
            )}

            {/* Cloud Sync & Firebase Monitor Status Button */}
            <div className={`inline-flex items-center rounded-lg border p-0.5 shadow-2xs ${syncMeta.bg}`}>
              <button
                onClick={() => void handleInstantCloudPush()}
                disabled={isSyncing || isFirebaseSyncing}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-bold hover:opacity-90 rounded-md transition-colors cursor-pointer"
                title={`${syncMeta.label}${lastCloudSyncAt || lastSyncTime ? ` • آخر مزامنة: ${lastCloudSyncAt || lastSyncTime}` : ''}`}
              >
                <span className={`w-2 h-2 rounded-full ${syncMeta.dot}`} />
                <RefreshCw className={`w-3.5 h-3.5 ${isSyncing || isFirebaseSyncing ? 'animate-spin' : ''}`} />
                <span className="hidden lg:inline">{syncMeta.label}</span>
                {(lastCloudSyncAt || lastSyncTime) && !isSyncing && !isFirebaseSyncing && (
                  <span className="font-mono text-[10px] opacity-80 hidden xl:inline">
                    ({lastCloudSyncAt || lastSyncTime})
                  </span>
                )}
              </button>

              {onNavigate && (
                <button
                  onClick={() => onNavigate('firebase-monitor')}
                  className={`inline-flex items-center gap-1 px-2 py-1 text-xs font-bold hover:bg-black/5 rounded-md transition-colors cursor-pointer border-r border-current/20 ${
                    quotaLevel === 'critical'
                      ? 'text-rose-700'
                      : quotaLevel === 'warning'
                      ? 'text-amber-800'
                      : ''
                  }`}
                  title="فتح شاشة مراقبة المزامنة و Cloud Firestore ومعالجة التعارضات"
                >
                  <Cloud className="w-3.5 h-3.5" />
                  <span className="hidden 2xl:inline">
                    {syncConflicts.length > 0
                      ? `تعارضات (${syncConflicts.length})`
                      : quotaLevel === 'critical'
                      ? 'حصة حرجة (90%+)'
                      : quotaLevel === 'warning'
                      ? 'تنبيه حصة (75%+)'
                      : 'مراقبة Firebase'}
                  </span>
                </button>
              )}
            </div>

            {onNavigate && (
              <button
                id="btn-quick-audit-log"
                onClick={() => onNavigate('audit-log')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-200 text-xs font-bold transition-colors cursor-pointer"
                title="عرض سجل النشاط والتدقيق ومعرفة من سجل كل عملية"
              >
                <History className="w-3.5 h-3.5 text-slate-700" />
                <span>سجل النشاط</span>
              </button>
            )}

            {onLock && (
              <button
                onClick={onLock}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-rose-50 text-slate-700 hover:text-rose-700 border border-slate-200 text-xs font-bold transition-colors cursor-pointer"
                title="قفل النظام"
              >
                <Lock className="w-3.5 h-3.5" />
                <span>قفل</span>
              </button>
            )}

            <PWAInstallButton />
          </div>
        </div>
      </div>
    </header>
  );
};
