import React, { useState, useEffect } from 'react';
import { FirebaseProvider, useFirebase } from './firebase/FirebaseContext';
import { StoreProvider, useStore } from './context/StoreContext';
import { Header } from './components/Header';
import { Navigation, NavTab } from './components/Navigation';
import { Dashboard } from './components/Dashboard';
import { AnalyticsCenterView } from './components/AnalyticsCenterView';
import { OrdersView } from './components/OrdersView';
import { CustomersView } from './components/CustomersView';
import { AccountsView } from './components/AccountsView';
import { ExpensesView } from './components/ExpensesView';
import { ShipmentsView } from './components/ShipmentsView';
import { JournalView } from './components/JournalView';
import { ReceivablesEquityView } from './components/ReceivablesEquityView';
import { AssistantView } from './components/AssistantView';
import { SettingsView } from './components/SettingsView';
import { MarketingView } from './components/MarketingView';
import { PurchaseBatchesView } from './components/PurchaseBatchesView';
import { InstallmentsView } from './components/InstallmentsView';
import { CouriersView } from './components/CouriersView';
import { DataImportView } from './components/import/DataImportView';
import { InvoicesView } from './components/InvoicesView';
import { WorkersView } from './components/WorkersView';
import { FirebaseMonitorView } from './components/FirebaseMonitorView';
import { AuditLogView } from './components/AuditLogView';
import { CustomerStatementView } from './components/CustomerStatementView';
import { ReturnsView } from './components/ReturnsView';
import { SystemLockScreen } from './components/auth/SystemLockScreen';
import { OfflineIndicator } from './components/common/OfflineIndicator';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { FIRESTORE_QUOTA_UPGRADE_URL } from './firebase/errors';
import { getActiveActorInfo, getAuthHeaders, getAuthSession, isValidAdminSession, setAuthSession } from './utils/authSession';
import { setActiveTelemetryScreen } from './utils/firestoreMetrics';

// Modals
import { NewOrderModal } from './components/modals/NewOrderModal';
import { PaymentModal } from './components/modals/PaymentModal';
import { TransferModal } from './components/modals/TransferModal';
import { NewCustomerModal } from './components/modals/NewCustomerModal';
import { NewExpenseModal } from './components/modals/NewExpenseModal';
import { CustomerStatementModal } from './components/modals/CustomerStatementModal';
import { InvoiceModal } from './components/modals/InvoiceModal';
import { ReceiptModal } from './components/modals/ReceiptModal';
import { AddAccountModal } from './components/modals/AddAccountModal';
import { NewShipmentModal } from './components/modals/NewShipmentModal';
import { NewReceivableModal } from './components/modals/NewReceivableModal';
import { ExportBackupModal } from './components/modals/ExportBackupModal';
import { RecordAccountTransactionModal } from './components/modals/RecordAccountTransactionModal';
import { SystemManualModal } from './components/modals/SystemManualModal';

// Mobile Components
import { MobileBottomNav } from './components/mobile/MobileBottomNav';
import { MobileQuickActionsSheet } from './components/mobile/MobileQuickActionsSheet';
import { MobileAllSectionsSheet } from './components/mobile/MobileAllSectionsSheet';

import { Customer, Order, Payment } from './types';

const TAB_SECTION_TITLES: Record<NavTab, string> = {
  dashboard: 'لوحة التحكم الرئيسية',
  analytics: 'مركز التحليلات المتقدم',
  orders: 'إدارة الطلبات',
  returns: 'الاسترجاع والاستبدال',
  couriers: 'المناديب والتوصيل',
  installments: 'الدفعات وسندات القبض',
  invoices: 'الفواتير والمستندات',
  'purchase-batches': 'دفعات الشراء والموردين',
  marketing: 'التسويق والعروض',
  customers: 'سجل العملاء',
  'customer-statement': 'كشف حساب العميل',
  accounts: 'الحسابات والمحافظ المالية',
  expenses: 'المصاريف والتشغيل',
  workers: 'الموظفون والعمال',
  shipments: 'الشحنات والطرود',
  journal: 'القيود والمحاسبة',
  receivables: 'الذمم المدينة الأخرى',
  assistant: 'المساعد المحاسبي',
  'data-import': 'استيراد البيانات',
  'audit-log': 'سجل الرقابة والتدقيق',
  'firebase-monitor': 'مراقبة المزامنة السحابية',
  settings: 'إعدادات النظام'
};

const MainApp: React.FC = () => {
  const {
    data,
    notification,
    lastSyncTime,
    hasInitializedFromCloud,
    syncStatus,
    syncError,
    pendingSyncCount,
    dataFreshnessState,
    lastConfirmedCloudSyncIso,
    enterVerifiedDegradedMode,
    syncWithServer,
    forceSyncNow,
    addAuditLog
  } = useStore();
  const {
    logout: logoutFirebase,
    firebaseAuthenticated,
    sessionAuthorized,
    quotaExceeded,
    cloudDbStatus,
    authError,
    cloudError
  } = useFirebase();
  const [activeTab, setActiveTab] = useState<NavTab>('dashboard');
  const [allowVerifiedOfflineView, setAllowVerifiedOfflineView] = useState(false);

  useEffect(() => {
    setActiveTelemetryScreen(activeTab);
  }, [activeTab]);

  // System password lock state - Restored silently from persistent HttpOnly session cookie on app load
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [isCheckingSession, setIsCheckingSession] = useState<boolean>(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/auth/verify', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'TopStore',
            ...getAuthHeaders()
          }
        });
        if (!cancelled && res.ok) {
          const json = await res.json().catch(() => null);
          if (json?.success && json?.token && json?.firebaseProof) {
            setAuthSession({
              token: String(json.token),
              role: 'owner',
              firebaseProof: String(json.firebaseProof),
              issuedAtMs: Number(json.issuedAtMs || Date.now()),
              expiresAtMs: Number(json.expiresAtMs || Date.now() + 365 * 24 * 60 * 60 * 1000),
              accountKey: 'admin_1',
              accountName: 'مالك المتجر'
            });
            setIsAuthenticated(true);
            void syncWithServer();
          }
        }
      } catch {
        // Offline or unreachable verification server -> fall back to lock screen
      } finally {
        if (!cancelled) {
          setIsCheckingSession(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleLogout = (revokeCloudSession: boolean = false) => {
    if (isAuthenticated) {
      const actor = getActiveActorInfo();
      addAuditLog(
        'LOGOUT',
        'session',
        `تسجيل خروج / قفل النظام للحساب (${actor.performedBy}${actor.actorAccountKey ? ` - ${actor.actorAccountKey}` : ''}) من جهاز ${actor.deviceName}`,
        null,
        undefined,
        { skipCloudSync: true }
      );
    }
    try {
      sessionStorage.removeItem('topstore_session_auth');
      localStorage.removeItem('topstore_auth_session');
    } catch (e) {
      console.warn('Error clearing auth session', e);
    }
    void fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'X-Requested-With': 'TopStore',
        ...getAuthHeaders()
      }
    }).catch(() => {});
    void logoutFirebase({ revokeCloudSession });
    setAllowVerifiedOfflineView(false);
    setIsAuthenticated(false);
  };

  // Mobile Bottom Sheets
  const [isMobileQuickActionsOpen, setIsMobileQuickActionsOpen] = useState(false);
  const [isMobileAllSectionsOpen, setIsMobileAllSectionsOpen] = useState(false);

  // Inflow / Outflow Record Modal state
  const [recordModalConfig, setRecordModalConfig] = useState<{
    isOpen: boolean;
    type: 'deposit' | 'withdrawal';
    accountId?: number;
  }>({
    isOpen: false,
    type: 'deposit'
  });

  // Modal states
  const [isNewOrderOpen, setIsNewOrderOpen] = useState(false);
  const [isPaymentOpen, setIsPaymentOpen] = useState(false);
  const [isTransferOpen, setIsTransferOpen] = useState(false);
  const [isNewCustomerOpen, setIsNewCustomerOpen] = useState(false);
  const [isNewExpenseOpen, setIsNewExpenseOpen] = useState(false);
  const [isAddAccountOpen, setIsAddAccountOpen] = useState(false);
  const [isNewShipmentOpen, setIsNewShipmentOpen] = useState(false);
  const [isNewReceivableOpen, setIsNewReceivableOpen] = useState(false);
  const [isExportBackupOpen, setIsExportBackupOpen] = useState(false);
  const [isSystemManualOpen, setIsSystemManualOpen] = useState(false);

  // Contextual modal selections
  const [statementCustomer, setStatementCustomer] = useState<Customer | null>(null);
  const [statementSectionCustomerId, setStatementSectionCustomerId] = useState<number | null>(null);
  const [invoiceOrder, setInvoiceOrder] = useState<Order | null>(null);
  const [isInvoiceGeneratorOpen, setIsInvoiceGeneratorOpen] = useState(false);
  const [receiptPayment, setReceiptPayment] = useState<Payment | null>(null);
  const [paymentCustomer, setPaymentCustomer] = useState<Customer | null>(null);
  const [paymentOrder, setPaymentOrder] = useState<Order | null>(null);
  const [editingPayment, setEditingPayment] = useState<Payment | null>(null);
  const [transferFromAccountId, setTransferFromAccountId] = useState<number | undefined>(undefined);

  // Handlers
  const handleOpenPaymentForCustomer = (customer: Customer, order?: Order) => {
    setEditingPayment(null);
    setPaymentCustomer(customer);
    setPaymentOrder(order || null);
    setIsPaymentOpen(true);
  };

  const handleOpenPaymentForOrder = (order: Order) => {
    setEditingPayment(null);
    setPaymentOrder(order);
    setPaymentCustomer(null);
    setIsPaymentOpen(true);
  };

  const handleEditPayment = (payment: Payment) => {
    setEditingPayment(payment);
    setIsPaymentOpen(true);
  };

  const handleOpenReceipt = (payment: Payment) => {
    setReceiptPayment(payment);
  };

  const handleOpenOrderInvoice = (order: Order) => {
    setInvoiceOrder(order);
    setIsInvoiceGeneratorOpen(true);
  };

  const handleOpenInvoiceGenerator = (order?: Order) => {
    setInvoiceOrder(order || null);
    setIsInvoiceGeneratorOpen(true);
  };

  const handleOpenTransferForAccount = (accountId: number) => {
    setTransferFromAccountId(accountId);
    setIsTransferOpen(true);
  };

  if (isCheckingSession) {
    return (
      <div
        className="fixed inset-0 z-50 bg-gradient-to-br from-slate-900 via-slate-800 to-amber-950 flex items-center justify-center p-4"
        dir="rtl"
      >
        <div className="w-full max-w-xs bg-white rounded-3xl shadow-2xl p-6 text-center space-y-3 border border-amber-500/20">
          <div className="w-10 h-10 mx-auto rounded-full border-3 border-amber-500 border-t-transparent animate-spin" />
          <p className="text-xs font-bold text-slate-700">جارٍ استعادة الجلسة...</p>
        </div>
      </div>
    );
  }

  // Lock Screen Check — strictly requires valid server-issued in-memory session (restored automatically from HttpOnly cookie)
  if (!isAuthenticated || !isValidAdminSession(getAuthSession())) {
    return (
      <SystemLockScreen
        onUnlock={() => {
          const actor = getActiveActorInfo();
          setIsAuthenticated(true);
          void syncWithServer();
          addAuditLog(
            'LOGIN',
            'session',
            `تسجيل دخول إلى النظام للحساب (${actor.performedBy}${actor.actorAccountKey ? ` - ${actor.actorAccountKey}` : ''}) من جهاز ${actor.deviceName}`,
            null,
            undefined,
            { skipCloudSync: true }
          );
        }}
        syncTime={lastSyncTime}
      />
    );
  }

  // Cloud Hydration & Verified Continuity Gate:
  // Authentication is completely decoupled from database quota/network health:
  // Once Firebase Auth succeeds, admins can ALWAYS access the dashboard even on a cold browser or quota outage,
  // while stale/local/mirror data is explicitly flagged as non-live.
  const hasVerifiedCloudCache = Number(data?.cloudRevision || 0) > 0;
  const hasServerPasswordSession = isValidAdminSession(getAuthSession());
  const isOfflineNow = typeof navigator !== 'undefined' && navigator.onLine === false;
  const isQuotaBlocked = syncStatus === 'quota_exceeded' || quotaExceeded;
  const isDbDegraded =
    isOfflineNow ||
    isQuotaBlocked ||
    syncStatus === 'offline' ||
    syncStatus === 'error' ||
    cloudDbStatus !== 'available';
  const canContinueLocally =
    hasServerPasswordSession || (firebaseAuthenticated && (hasVerifiedCloudCache || isDbDegraded));

  if (!hasInitializedFromCloud && !allowVerifiedOfflineView && !canContinueLocally) {
    const failedLoad =
      syncStatus === 'error' ||
      syncStatus === 'offline' ||
      isQuotaBlocked ||
      !sessionAuthorized;
    return (
      <div
        className="fixed inset-0 z-50 bg-gradient-to-br from-slate-900 via-slate-800 to-amber-950 flex items-center justify-center p-4"
        dir="rtl"
      >
        <div className="w-full max-w-md bg-white rounded-3xl shadow-2xl p-7 text-center space-y-4 border border-amber-500/20">
          <div className="w-14 h-14 mx-auto rounded-2xl bg-amber-50 border border-amber-200 flex items-center justify-center">
            <div
              className={`w-7 h-7 rounded-full border-3 border-amber-500 border-t-transparent ${
                failedLoad ? '' : 'animate-spin'
              }`}
            />
          </div>
          <h2 className="text-lg font-black text-slate-900">
            {isQuotaBlocked
              ? 'تم بلوغ الحصة اليومية المجانية لـ Firestore'
              : !sessionAuthorized && authError
              ? 'تعذر التحقق من جلسة السحابة — العمل المحلي متاح'
              : failedLoad
              ? 'تعذر الاتصال المباشر بـ Cloud Firestore حالياً'
              : 'جارٍ التحقق وجلب أحدث البيانات من Cloud Firestore...'}
          </h2>
          <p className="text-xs text-slate-600 leading-relaxed">
            {failedLoad
              ? syncError || cloudError || authError || 'يمكنك الدخول بوضع الاستمرارية الآمن (نسخة محلية/احتياطية) حتى عودة الاتصال السحابي.'
              : 'يتم الآن جلب ومطابقة كافة الأجزاء السحابية المحدثة والتحقق من Checksum قبل فتح لوحة التحكم.'}
          </p>
          {isQuotaBlocked && (
            <a
              href={FIRESTORE_QUOTA_UPGRADE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-block text-xs font-bold text-amber-700 hover:text-amber-900 underline"
            >
              فحص الحصة اليومية أو الترقية في Firebase Console
            </a>
          )}
          <div className="flex flex-col gap-2 pt-2">
            {failedLoad && firebaseAuthenticated && (
              <button
                type="button"
                onClick={() => {
                  setAllowVerifiedOfflineView(true);
                  void enterVerifiedDegradedMode();
                }}
                className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer"
              >
                {hasVerifiedCloudCache
                  ? `الدخول بالنسخة السحابية المحفوظة محلياً (إصدار ${data.cloudRevision})`
                  : 'الدخول الآمن بوضع الاستمرارية (بدون حجب النظام)'}
              </button>
            )}
            {failedLoad && (
              <button
                type="button"
                onClick={() => void forceSyncNow()}
                className="w-full py-2.5 px-4 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-xs font-bold cursor-pointer"
              >
                إعادة محاولة المزامنة الآن
              </button>
            )}
            <button
              type="button"
              onClick={() => handleLogout(false)}
              className="w-full py-2 px-4 rounded-xl text-slate-500 hover:text-slate-700 text-xs font-bold cursor-pointer"
            >
              تسجيل الخروج
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-100 flex flex-col font-sans text-slate-800" dir="rtl">
      
      {/* Floating Notification Toast */}
      {notification && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 max-w-md w-full px-4 pointer-events-none">
          <div
            className={`pointer-events-auto p-3.5 rounded-xl shadow-xl border flex items-center gap-2.5 backdrop-blur-md transition-all ${
              notification.type === 'error'
                ? 'bg-rose-950/90 text-white border-rose-700 shadow-rose-900/20'
                : notification.type === 'warning'
                ? 'bg-amber-950/90 text-amber-200 border-amber-700 shadow-amber-900/20'
                : 'bg-slate-900/90 text-emerald-300 border-emerald-500/30 shadow-black/20'
            }`}
          >
            <div className={`w-2 h-2 rounded-full ${
              notification.type === 'error' ? 'bg-rose-400' : notification.type === 'warning' ? 'bg-amber-400' : 'bg-emerald-400'
            }`} />
            <span className="text-xs font-bold flex-1">{notification.message}</span>
          </div>
        </div>
      )}

      {/* Offline Status Toast */}
      <OfflineIndicator />

      {/* Sticky Header */}
      <Header
        onOpenNewOrder={() => setIsNewOrderOpen(true)}
        onOpenPayment={() => {
          setPaymentCustomer(null);
          setPaymentOrder(null);
          setIsPaymentOpen(true);
        }}
        onOpenTransfer={() => {
          setTransferFromAccountId(undefined);
          setIsTransferOpen(true);
        }}
        onOpenNewCustomer={() => setIsNewCustomerOpen(true)}
        onOpenNewExpense={() => setIsNewExpenseOpen(true)}
        onOpenBackup={() => setIsExportBackupOpen(true)}
        onOpenAssistant={() => setActiveTab('assistant')}
        onOpenSystemManual={() => setIsSystemManualOpen(true)}
        onNavigate={setActiveTab}
        onLock={() => handleLogout(false)}
      />

      {/* Main Container with Mobile Bottom Nav Padding */}
      <main className="max-w-7xl w-full mx-auto px-3 sm:px-6 pt-3 pb-24 md:py-5 md:pb-8 space-y-4 md:space-y-5 flex-1">

        {/* Explicit Data Freshness Banner (subtle for password-only server sync mode) */}
        {dataFreshnessState !== 'live_cloud' && !(hasServerPasswordSession && !firebaseAuthenticated && dataFreshnessState === 'server_mirror_fallback') && (
          <div
            className={`rounded-2xl border px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs ${
              dataFreshnessState === 'empty_offline'
                ? 'bg-rose-50 border-rose-300 text-rose-950'
                : dataFreshnessState === 'server_mirror_fallback'
                ? 'bg-sky-50 border-sky-300 text-sky-950'
                : 'bg-amber-50 border-amber-300 text-amber-950'
            }`}
          >
            <div className="space-y-0.5">
              <div className="font-black">
                {dataFreshnessState === 'server_mirror_fallback'
                  ? 'متزامن مع الخادم (وضع الدخول بكلمة المرور)'
                  : dataFreshnessState === 'empty_offline'
                  ? 'وضع مؤقت دون بيانات سحابية — اضغط تحديث لمحاولة الجلب من الخادم'
                  : 'وضع الاستمرارية المحلي (بيانات محلية محفوظة على الجهاز)'}
              </div>
              <div className="text-[11px] opacity-90">
                {isQuotaBlocked
                  ? 'سبب التوقف السحابي: بلوغ الحصة اليومية المجانية لـ Firestore. العمليات الجديدة تُحفظ محلياً وفي الخادم بأمان.'
                  : syncError || cloudError || 'بياناتك محفوظة محلياً ومتزامنة مع الخادم تلقائياً.'}
                {data.cloudRevision ? ` • آخر إصدار محفوظ: #${String(data.cloudRevision).slice(-8)}` : ''}
                {lastConfirmedCloudSyncIso
                  ? ` • آخر تأكيد سحابي: ${new Date(lastConfirmedCloudSyncIso).toLocaleString('ar-YE')}`
                  : ''}
                {pendingSyncCount > 0 ? ` • عمليات بانتظار الرفع: ${pendingSyncCount}` : ''}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void syncWithServer()}
                className="px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-bold cursor-pointer"
              >
                تحديث البيانات
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('firebase-monitor')}
                className="px-3 py-1.5 rounded-xl bg-white/80 hover:bg-white border border-current/25 text-[11px] font-bold cursor-pointer"
              >
                المزامنة السحابية
              </button>
            </div>
          </div>
        )}

        {/* Navigation Tabs */}
        <Navigation
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          currentTab={activeTab}
          onSelectTab={setActiveTab}
        />

        {/* Dynamic View Rendering */}
        <div className="transition-all duration-200">
          <ErrorBoundary
            resetKey={activeTab}
            sectionTitle={TAB_SECTION_TITLES[activeTab] || 'القسم الحالي'}
            onNavigateHome={() => setActiveTab('dashboard')}
          >
          {activeTab === 'dashboard' && (
            <Dashboard
              onNavigate={setActiveTab}
              onOpenNewOrder={() => setIsNewOrderOpen(true)}
              onOpenPayment={() => {
                setPaymentCustomer(null);
                setPaymentOrder(null);
                setIsPaymentOpen(true);
              }}
              onOpenTransfer={() => {
                setTransferFromAccountId(undefined);
                setIsTransferOpen(true);
              }}
              onOpenBackup={() => setIsExportBackupOpen(true)}
            />
          )}

          {activeTab === 'analytics' && (
            <AnalyticsCenterView onNavigate={setActiveTab} />
          )}

          {activeTab === 'orders' && (
            <OrdersView
              onOpenNewOrder={() => setIsNewOrderOpen(true)}
              onOpenPaymentForOrder={handleOpenPaymentForOrder}
              onViewInvoice={order => setInvoiceOrder(order)}
              onNavigate={setActiveTab}
            />
          )}

          {activeTab === 'returns' && (
            <ReturnsView onOpenOrderInvoice={handleOpenOrderInvoice} />
          )}

          {activeTab === 'couriers' && <CouriersView />}

          {activeTab === 'installments' && (
            <InstallmentsView
              onEditPayment={handleEditPayment}
              onOpenReceipt={handleOpenReceipt}
            />
          )}

          {activeTab === 'invoices' && <InvoicesView />}

          {activeTab === 'purchase-batches' && <PurchaseBatchesView />}

          {activeTab === 'marketing' && <MarketingView />}

          {activeTab === 'customers' && (
            <CustomersView
              onOpenNewCustomer={() => setIsNewCustomerOpen(true)}
              onOpenPaymentForCustomer={handleOpenPaymentForCustomer}
              onViewStatement={customer => setStatementCustomer(customer)}
              onOpenStatementSection={customer => {
                setStatementSectionCustomerId(customer.id);
                setActiveTab('customer-statement');
              }}
              onOpenOrderInvoice={handleOpenOrderInvoice}
              onOpenReceipt={handleOpenReceipt}
            />
          )}

          {activeTab === 'customer-statement' && (
            <CustomerStatementView
              initialCustomerId={statementSectionCustomerId}
              onOpenPaymentForCustomer={handleOpenPaymentForCustomer}
              onOpenOrderInvoice={handleOpenOrderInvoice}
              onOpenReceipt={handleOpenReceipt}
              onEditPayment={handleEditPayment}
            />
          )}

          {activeTab === 'accounts' && (
            <AccountsView
              onOpenAddAccount={() => setIsAddAccountOpen(true)}
              onOpenTransfer={handleOpenTransferForAccount}
            />
          )}

          {activeTab === 'expenses' && (
            <ExpensesView onOpenNewExpense={() => setIsNewExpenseOpen(true)} onNavigate={setActiveTab} />
          )}

          {activeTab === 'workers' && <WorkersView />}

          {activeTab === 'shipments' && (
            <ShipmentsView
              onOpenNewShipment={() => setIsNewShipmentOpen(true)}
              onNavigate={setActiveTab}
            />
          )}

          {activeTab === 'journal' && <JournalView />}

          {activeTab === 'receivables' && (
            <ReceivablesEquityView
              onOpenAddReceivable={() => setIsNewReceivableOpen(true)}
            />
          )}

          {activeTab === 'assistant' && (
            <AssistantView onNavigate={setActiveTab} />
          )}

          {activeTab === 'data-import' && <DataImportView />}

          {activeTab === 'audit-log' && <AuditLogView />}

          {activeTab === 'firebase-monitor' && <FirebaseMonitorView />}

          {activeTab === 'settings' && <SettingsView />}
          </ErrorBoundary>
        </div>
      </main>

      {/* Footer */}
      <footer className="border-t border-slate-200 bg-white py-4 mt-8 print:hidden">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-500">
          <div>
            نظام توب ستور المحاسبي المتكامل © {new Date().getFullYear()} — صنعاء، الجمهورية اليمنية
          </div>
          <div className="flex items-center gap-4 text-slate-400">
            <span>الريال اليمني (YER)</span>
            <span>•</span>
            <span>قيود اليومية المزدوجة الآلية</span>
            <span>•</span>
            <span>تحديث فوري للأرصدة</span>
          </div>
        </div>
      </footer>

      {/* Modals */}
      <NewOrderModal
        isOpen={isNewOrderOpen}
        onClose={() => setIsNewOrderOpen(false)}
      />

      <PaymentModal
        isOpen={isPaymentOpen}
        onClose={() => {
          setIsPaymentOpen(false);
          setPaymentCustomer(null);
          setPaymentOrder(null);
          setEditingPayment(null);
        }}
        preSelectedCustomer={paymentCustomer}
        preSelectedOrder={paymentOrder}
        paymentToEdit={editingPayment}
        onPaymentSuccess={handleOpenReceipt}
      />

      <TransferModal
        isOpen={isTransferOpen}
        onClose={() => {
          setIsTransferOpen(false);
          setTransferFromAccountId(undefined);
        }}
        preSelectedFromAccountId={transferFromAccountId}
      />

      <NewCustomerModal
        isOpen={isNewCustomerOpen}
        onClose={() => setIsNewCustomerOpen(false)}
      />

      <NewExpenseModal
        isOpen={isNewExpenseOpen}
        onClose={() => setIsNewExpenseOpen(false)}
      />

      <AddAccountModal
        isOpen={isAddAccountOpen}
        onClose={() => setIsAddAccountOpen(false)}
      />

      <NewShipmentModal
        isOpen={isNewShipmentOpen}
        onClose={() => setIsNewShipmentOpen(false)}
      />

      <NewReceivableModal
        isOpen={isNewReceivableOpen}
        onClose={() => setIsNewReceivableOpen(false)}
      />

      <CustomerStatementModal
        isOpen={!!statementCustomer}
        customer={statementCustomer}
        onClose={() => setStatementCustomer(null)}
        onOpenPaymentForCustomer={handleOpenPaymentForCustomer}
        onOpenOrderInvoice={handleOpenOrderInvoice}
        onOpenReceipt={handleOpenReceipt}
        onEditPayment={handleEditPayment}
      />

      <InvoiceModal
        isOpen={isInvoiceGeneratorOpen || !!invoiceOrder}
        order={invoiceOrder}
        onClose={() => {
          setIsInvoiceGeneratorOpen(false);
          setInvoiceOrder(null);
        }}
        onOpenReceipt={handleOpenReceipt}
        onOpenNewOrder={() => setIsNewOrderOpen(true)}
        onEditPayment={handleEditPayment}
      />

      <ReceiptModal
        isOpen={!!receiptPayment}
        payment={receiptPayment}
        onClose={() => setReceiptPayment(null)}
        onEditPayment={handleEditPayment}
      />

      <ExportBackupModal
        isOpen={isExportBackupOpen}
        onClose={() => setIsExportBackupOpen(false)}
      />

      {/* Record Account Inflow/Outflow Modal */}
      <RecordAccountTransactionModal
        isOpen={recordModalConfig.isOpen}
        onClose={() => setRecordModalConfig(prev => ({ ...prev, isOpen: false }))}
        initialType={recordModalConfig.type}
        initialAccountId={recordModalConfig.accountId}
      />

      {/* Comprehensive System Manual & PDF Modal */}
      <SystemManualModal
        isOpen={isSystemManualOpen}
        onClose={() => setIsSystemManualOpen(false)}
        onNavigateToTab={setActiveTab}
      />

      {/* Mobile Sticky Bottom Navigation Bar */}
      <MobileBottomNav
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        onOpenQuickActions={() => setIsMobileQuickActionsOpen(true)}
        onOpenAllSections={() => setIsMobileAllSectionsOpen(true)}
      />

      {/* Mobile Quick Action Bottom Sheet (+) */}
      <MobileQuickActionsSheet
        isOpen={isMobileQuickActionsOpen}
        onClose={() => setIsMobileQuickActionsOpen(false)}
        onOpenNewOrder={() => setIsNewOrderOpen(true)}
        onOpenInvoice={() => handleOpenInvoiceGenerator()}
        onOpenPayment={() => {
          setPaymentCustomer(null);
          setPaymentOrder(null);
          setIsPaymentOpen(true);
        }}
        onOpenRecordInflow={() => setRecordModalConfig({ isOpen: true, type: 'deposit' })}
        onOpenRecordOutflow={() => setRecordModalConfig({ isOpen: true, type: 'withdrawal' })}
        onOpenNewExpense={() => setIsNewExpenseOpen(true)}
        onOpenTransfer={() => {
          setTransferFromAccountId(undefined);
          setIsTransferOpen(true);
        }}
        onOpenNewCustomer={() => setIsNewCustomerOpen(true)}
        onOpenAssistant={() => setActiveTab('assistant')}
        onOpenBackup={() => setIsExportBackupOpen(true)}
      />

      {/* Mobile Full All-Sections Drawer Sheet */}
      <MobileAllSectionsSheet
        isOpen={isMobileAllSectionsOpen}
        onClose={() => setIsMobileAllSectionsOpen(false)}
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        onOpenBackup={() => setIsExportBackupOpen(true)}
      />

    </div>
  );
};

export default function App() {
  return (
    <ErrorBoundary sectionTitle="نواة النظام">
      <FirebaseProvider>
        <StoreProvider>
          <ErrorBoundary sectionTitle="واجهة النظام الرئيسية">
            <MainApp />
          </ErrorBoundary>
        </StoreProvider>
      </FirebaseProvider>
    </ErrorBoundary>
  );
}
