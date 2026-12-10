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
import { SystemLockScreen } from './components/auth/SystemLockScreen';
import { OfflineIndicator } from './components/common/OfflineIndicator';
import { getActiveActorInfo, getAuthHeaders } from './utils/authSession';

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

const MainApp: React.FC = () => {
  const {
    data,
    notification,
    lastSyncTime,
    hasInitializedFromCloud,
    syncStatus,
    syncError,
    forceSyncNow,
    addAuditLog
  } = useStore();
  const { logout: logoutFirebase, sessionAuthorized } = useFirebase();
  const [activeTab, setActiveTab] = useState<NavTab>('dashboard');
  const [allowVerifiedOfflineView, setAllowVerifiedOfflineView] = useState(false);

  // System password lock state - Verified server-side on every login/visit
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);

  const handleLogout = () => {
    if (isAuthenticated) {
      const actor = getActiveActorInfo();
      addAuditLog(
        'LOGOUT',
        'session',
        `تسجيل خروج / قفل النظام بصلاحية (${actor.actorRoleLabel}) من جهاز ${actor.deviceName}`
      );
    }
    try {
      sessionStorage.removeItem('topstore_session_auth');
      localStorage.removeItem('topstore_auth_session');
    } catch (e) {
      console.warn('Error clearing auth session', e);
    }
    void fetch('/api/auth/logout', { method: 'POST', headers: getAuthHeaders() }).catch(() => {});
    void logoutFirebase();
    setAllowVerifiedOfflineView(false);
    setIsAuthenticated(false);
  };

  // Auto-lock after 15 minutes of inactivity for security across laptops and mobile phones
  useEffect(() => {
    if (!isAuthenticated) return;

    let timeoutId: any = null;
    const resetTimer = () => {
      if (timeoutId) clearTimeout(timeoutId);
      timeoutId = setTimeout(() => {
        handleLogout();
      }, 15 * 60 * 1000); // 15 minutes
    };

    const events = ['mousedown', 'mousemove', 'keypress', 'scroll', 'touchstart', 'click'];
    events.forEach(evt => window.addEventListener(evt, resetTimer, { passive: true }));
    resetTimer();

    return () => {
      if (timeoutId) clearTimeout(timeoutId);
      events.forEach(evt => window.removeEventListener(evt, resetTimer));
    };
  }, [isAuthenticated]);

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

  // Lock Screen Check
  if (!isAuthenticated) {
    return (
      <SystemLockScreen
        onUnlock={() => {
          const actor = getActiveActorInfo();
          setIsAuthenticated(true);
          addAuditLog(
            'LOGIN',
            'session',
            `تسجيل دخول إلى النظام بصلاحية (${actor.actorRoleLabel}) من جهاز ${actor.deviceName}`
          );
        }}
        syncTime={lastSyncTime}
      />
    );
  }

  // Mandatory Cloud Firestore Hydration Gate:
  // Never display stale/empty local data while Cloud Firestore latest revision is loading.
  const hasVerifiedCloudCache = Number(data?.cloudRevision || 0) > 0;
  if (!hasInitializedFromCloud && !allowVerifiedOfflineView) {
    const failedLoad = syncStatus === 'error' || syncStatus === 'offline' || !sessionAuthorized;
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
            {failedLoad
              ? 'تعذر جلب النسخة المحدثة من Cloud Firestore'
              : 'جارٍ تحميل أحدث البيانات من Cloud Firestore...'}
          </h2>
          <p className="text-xs text-slate-600 leading-relaxed">
            {failedLoad
              ? syncError || 'يرجى التحقق من اتصال الإنترنت ثم إعادة المحاولة لضمان العمل على أحدث نسخة.'
              : 'يتم الآن جلب ومطابقة كافة الأجزاء السحابية المحدثة والتحقق من Checksum قبل فتح لوحة التحكم.'}
          </p>
          <div className="flex flex-col gap-2 pt-2">
            {failedLoad && (
              <button
                type="button"
                onClick={() => void forceSyncNow()}
                className="w-full py-2.5 px-4 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-xs font-bold cursor-pointer"
              >
                إعادة محاولة المزامنة الآن
              </button>
            )}
            {failedLoad && hasVerifiedCloudCache && (
              <button
                type="button"
                onClick={() => setAllowVerifiedOfflineView(true)}
                className="w-full py-2.5 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
              >
                الدخول بالنسخة السحابية المحفوظة محلياً (إصدار {data.cloudRevision})
              </button>
            )}
            <button
              type="button"
              onClick={handleLogout}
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
        onLock={handleLogout}
      />

      {/* Main Container with Mobile Bottom Nav Padding */}
      <main className="max-w-7xl w-full mx-auto px-3 sm:px-6 pt-3 pb-24 md:py-5 md:pb-8 space-y-4 md:space-y-5 flex-1">
        
        {/* Navigation Tabs */}
        <Navigation
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          currentTab={activeTab}
          onSelectTab={setActiveTab}
        />

        {/* Dynamic View Rendering */}
        <div className="transition-all duration-200">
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
    <FirebaseProvider>
      <StoreProvider>
        <MainApp />
      </StoreProvider>
    </FirebaseProvider>
  );
}
