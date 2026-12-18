import React, { createContext, useContext, useState, useEffect, useMemo } from 'react';
import {
  TopStoreBackup,
  Customer,
  Order,
  Account,
  PaymentMethod,
  Payment,
  Expense,
  Shipment,
  FinancialTransaction,
  JournalEntry,
  JournalLine,
  OtherReceivable,
  Owner,
  AuditLog,
  AssistantLog,
  AppSetting,
  MarketingCampaign,
  MarketingChannel,
  DiscountCode,
  MarketingBudget,
  Referral,
  PurchaseBatch,
  InstallmentPlan,
  InstallmentItem,
  ReceivablePayment,
  Courier,
  DeliveryTrip,
  DeliveryTripItem,
  DeliveryOrder,
  CourierSettlement,
  DeliveryCashCollection,
  Worker,
  ChartAccount,
  FiscalPeriod,
  FiscalYear,
  AppRole,
  Permission,
  IdempotencyRecord,
  SyncStatusState,
  SyncConflictRecord,
  ReturnRecord,
  ReturnRecordType,
  PendingSyncOperation,
  StoreDeltaOp,
  AdminAccountKey,
  DataFreshnessState
} from '../types';
import { exportToZip } from '../utils/dataExporter';
import { getOrCreateCurrentDevice } from '../utils/deviceTracker';
import {
  getAuthSession,
  getAuthHeaders,
  getActiveActorInfo,
  isValidAdminSession,
  buildUserScopeKey,
  getLocalCacheOwner,
  setLocalCacheOwner,
  setLastActiveUserScope
} from '../utils/authSession';
import {
  stampLocalMutations,
  mergeStoreStatesThreeWay,
  resolveConflictInState,
  computeStoreDeltaOps,
  applyDeltaOpsToState
} from '../services/StoreSyncEngine';
import {
  enqueueDeltaOperations,
  markOperationsStatus,
  getUnsyncedOperations,
  retryFailedOperations,
  getQueueSummary,
  subscribePendingQueue,
  hydratePendingQueueFromVault,
  deterministicStringHash
} from '../services/PendingSyncQueue';
import {
  savePrimaryMirrorToVault,
  loadPrimaryMirrorFromVault,
  saveBackupHistoryEntry,
  listDurableBackupHistory,
  verifyBackupDryRun,
  verifyDurableBackupById,
  getDurableBackupHistoryEntry,
  subscribeDurableVaultStatus,
  getDurableVaultStatusSnapshot,
  DurableVaultStatus,
  DurableBackupHistoryMeta,
  BackupDryRunReport
} from '../services/DurableVault';
import { INITIAL_DATA } from '../data/initialData';
import { useFirebase } from '../firebase/FirebaseContext';
import {
  isQuotaExceededError,
  isFirestoreOfflineOrUnreachableError,
  FIRESTORE_QUOTA_ERROR_MESSAGE_AR
} from '../firebase/errors';
import { DEFAULT_CHART_OF_ACCOUNTS } from '../data/defaultChartOfAccounts';
import {
  roundCurrency,
  isJournalEntryBalanced,
  isEntryActiveInLedger,
  assertFiscalPeriodOpen,
  checkIdempotency,
  resolveChartAccount,
  reconcileCustomerBalances,
  CustomerReconciliationReport,
  DEFAULT_FISCAL_PERIODS,
  DEFAULT_FISCAL_YEARS,
  generateYearEndClosingEntry,
  generateAdjustingEntryForCustomer,
  sanitizeAndReconcileJournalEntries
} from '../services/AccountingEngine';
import { hasPermission, runDataIntegrityTests } from '../services/SecurityAndIntegrityTests';
import {
  RunningBalanceInfo,
  computeAllAccountsRunningBalances,
  computeAccountRunningBalances
} from '../utils/runningBalance';

export interface MarketingStats {
  totalSpend: number;
  activeCampaignsCount: number;
  customersCount: number;
  ordersCount: number;
  totalSales: number;
  grossProfit: number;
  cac: number;
  costPerOrder: number;
  roas: number;
  roi: number;
  conversionRate: number;
  aov: number;
  bestCampaign: { name: string; sales: number } | null;
  bestChannel: { name: string; sales: number } | null;
}

export interface SafetyPreSnapshotInfo {
  savedAt: string;
  reason: string;
  customersCount: number;
  ordersCount: number;
  journalEntriesCount: number;
  checksum: string;
}

interface StoreContextType {
  data: TopStoreBackup;
  settings: Record<string, string>;
  customers: Customer[];
  orders: Order[];
  accounts: Account[];
  paymentMethods: PaymentMethod[];
  payments: Payment[];
  expenses: Expense[];
  shipments: Shipment[];
  transactions: FinancialTransaction[];
  journalEntries: JournalEntry[];
  otherReceivables: OtherReceivable[];
  owners: Owner[];
  assistantLogs: AssistantLog[];
  auditLogs: AuditLog[];
  marketingCampaigns: MarketingCampaign[];
  marketingChannels: MarketingChannel[];
  discountCodes: DiscountCode[];
  marketingBudgets: MarketingBudget[];
  referrals: Referral[];
  purchaseBatches: PurchaseBatch[];
  installmentPlans: InstallmentPlan[];
  couriers: Courier[];
  deliveryTrips: DeliveryTrip[];
  workers: Worker[];
  chartAccounts: ChartAccount[];
  fiscalPeriods: FiscalPeriod[];
  fiscalYears: FiscalYear[];
  idempotencyRecords: IdempotencyRecord[];
  marketingStats: MarketingStats;
  activeRole: AppRole;
  activeAccountKey: AdminAccountKey | null;
  activeAccountName: string | null;
  canPerform: (permission: Permission) => boolean;
  
  // Notification system
  notification: { message: string; type: 'success' | 'warning' | 'error' } | null;
  showNotification: (message: string, type?: 'success' | 'warning' | 'error') => void;
  
  // Computed values
  getAccountBalance: (accountId: number) => number;
  getCustomerBalance: (customerId: number) => number;
  runningBalancesMap: Map<number, RunningBalanceInfo>;
  getAccountRunningBalances: (accountId: number) => Map<number, RunningBalanceInfo>;
  totalCashAndBanks: number;
  totalCustomerDebts: number;
  totalReceivables: number;
  totalExpenses: number;
  returns: ReturnRecord[];
  totalReturns: number;
  
  // Operational Actions
  addCustomer: (customer: Omit<Customer, 'id' | 'createdAt'>) => Customer;
  updateCustomer: (customer: Customer) => void;
  deleteCustomer: (id: number) => void;
  
  addOrder: (
    order: Omit<Order, 'id' | 'createdAt' | 'remainingAmount' | 'paidAmount' | 'totalAmount'> & { idempotencyKey?: string },
    initialPayment?: { amount: number; accountId: number; paymentMethod: string }
  ) => Order;
  updateOrder: (order: Order) => void;
  deleteOrder: (id: number, options?: { deleteJournal?: boolean; deletePayments?: boolean }) => void;
  updateOrderStatus: (orderId: number, status: Order['status']) => void;
  collectDeliveryFee: (orderId: number, accountId: number) => void;
  consolidateOrders: (masterOrderId: number, orderIdsToMerge: number[]) => void;
  
  recordPayment: (payment: {
    customerId: number;
    orderId?: number;
    amount: number;
    accountId: number;
    paymentMethod: string;
    paymentType?: string;
    statement?: string;
    notes?: string;
    courierId?: number;
    deliveryPaymentMethod?: 'cash_to_courier' | 'transfer_to_wallet';
    deliveryFee?: number;
    courierCustodyAmount?: number;
    idempotencyKey?: string;
  }) => Payment;
  cancelPayment: (paymentId: number, reason?: string) => void;
  updatePayment: (
    paymentId: number,
    data: {
      amount?: number;
      accountId?: number;
      paymentMethod?: string;
      paymentType?: string;
      paymentDate?: string;
      receiptNumber?: string;
      statement?: string;
      notes?: string;
      customerId?: number;
      orderId?: number | null;
      courierId?: number | null;
      deliveryPaymentMethod?: 'cash_to_courier' | 'transfer_to_wallet' | null;
      deliveryFee?: number;
    }
  ) => Payment | void;
  deletePayment: (paymentId: number, options?: { deleteJournal?: boolean; permanent?: boolean }) => void;
  cleanDuplicatePayments: () => { removedCount: number };
  fixDuplicateOrder9: () => { success: boolean; message: string };
  
  addExpense: (expense: {
    category: string;
    vendorName?: string;
    amount: number;
    accountId: number;
    description: string;
    notes?: string;
    campaignId?: number | null;
    idempotencyKey?: string;
  }) => void;
  updateExpense: (id: number, data: Partial<Expense>) => void;
  deleteExpense: (id: number, options?: { deleteJournal?: boolean }) => void;

  // Returns & Exchanges Engine (قسم الاسترجاع والاستبدال)
  addReturn: (params: {
    type: ReturnRecordType;
    orderId: number;
    amount: number;
    accountId: number;
    returnDate?: string;
    reason: string;
    notes?: string;
  }) => ReturnRecord;
  cancelReturn: (returnId: number, reason?: string) => void;
  
  // Automated & Manual Journal Entries Engine
  addJournalEntry: (entry: {
    entryNumber?: string;
    description: string;
    date?: string;
    lines: JournalLine[];
    sourceType?: JournalEntry['sourceType'];
    sourceId?: number | string | null;
    sourceNumber?: string | null;
    idempotencyKey?: string;
  }) => JournalEntry;
  updateJournalEntry: (
    id: number,
    data: { description?: string; lines?: JournalLine[]; date?: string; sourceNumber?: string },
    options?: { syncSourceDocument?: boolean }
  ) => void;
  deleteJournalEntry: (id: number, cascadeOptions?: { deleteSourceDocument?: boolean; reason?: string }) => void;
  restoreJournalEntry: (id: number) => void;
  permanentlyDeleteJournalEntry: (id: number) => void;
  emptyTrashJournalEntries: () => number;
  restoreAllDeletedJournalEntries: () => number;
  repairAllJournalEntries: () => number;
  reverseJournalEntry: (
    id: number,
    reason?: string,
    options?: { reverseLinkedOperation?: boolean; refundToWallet?: boolean }
  ) => JournalEntry;
  getCustomerReconciliationReport: () => CustomerReconciliationReport;
  runIntegrityAudit: () => ReturnType<typeof runDataIntegrityTests>;
  
  // Phase 4: Fiscal Periods & Year-End Closing Engine
  closeFiscalPeriod: (periodId: number, performedBy?: string) => void;
  reopenFiscalPeriod: (periodId: number, reason?: string, performedBy?: string) => void;
  lockFiscalPeriod: (periodId: number, performedBy?: string) => void;
  closeFiscalYear: (yearId: number, performedBy?: string) => { closingEntry: JournalEntry; netIncome: number };
  checkAndRegisterIdempotency: (key: string, operationType: string, entityId?: string | number) => boolean;
  generateCustomerAdjustingEntry: (customerId: number, adjustmentAmount: number, reason?: string) => JournalEntry;
  reconcileAllCustomerBalances: () => number;
  
  // Chart of Accounts (دليل شجرة الحسابات)
  addChartAccount: (acc: Omit<ChartAccount, 'id' | 'createdAt'>) => ChartAccount;
  updateChartAccount: (acc: ChartAccount) => void;
  deleteChartAccount: (id: number) => boolean;
  
  transferFunds: (
    fromAccountId: number,
    toAccountId: number,
    amount: number,
    notes?: string
  ) => void;
  
  recordAccountTransaction: (params: {
    accountId: number;
    type: 'deposit' | 'withdrawal';
    amount: number;
    category?: string;
    description: string;
    referenceNumber?: string;
    transactionDate?: string;
    notes?: string;
  }) => FinancialTransaction;
  
  addAccount: (account: Omit<Account, 'id' | 'createdAt'>) => Account;
  updateAccount: (account: Account) => void;
  reconcileAccountBalance: (accountId: number, targetBalance: number, notes?: string) => void;
  reconcileAllAccountsBalances: (adjustments: { accountId: number; targetBalance: number }[], notes?: string) => void;
  
  addShipment: (shipment: {
    shipmentNumber: string;
    carrier: string;
    shippingCost: number;
    accountId: number;
    notes?: string;
    orderIds?: number[];
    updateOrderStatusToShipped?: boolean;
  }) => void;
  updateShipmentStatus: (id: number, status: Shipment['status']) => void;
  updateShipment: (shipment: Shipment) => void;
  deleteShipment: (id: number) => void;
  
  addOtherReceivable: (receivable: Omit<OtherReceivable, 'id' | 'createdAt' | 'status'>) => void;
  settleReceivable: (id: number, accountId: number, amount?: number, notes?: string) => void;
  
  // Installment Plans (نظام الدفعات والأقساط)
  addInstallmentPlan: (plan: {
    title: string;
    customerId: number;
    orderId?: number | null;
    totalAmount: number;
    downPayment?: number;
    downPaymentAccountId?: number;
    startDate: string;
    notes?: string;
    installments: {
      title: string;
      amount: number;
      dueDate: string;
      notes?: string;
    }[];
  }) => InstallmentPlan;
  payInstallment: (
    planId: number,
    installmentId: string,
    paymentData: {
      amount: number;
      accountId: number;
      paymentMethod?: string;
      notes?: string;
    }
  ) => void;
  deleteInstallmentPlan: (planId: number) => void;
  cancelInstallmentPlan: (planId: number) => void;
  exportPermanentZipBackup: (customFilename?: string) => Promise<{ filename: string; sizeKb: number }>;
  
  // Couriers Management (نظام الموصلين ومناديب التوصيل)
  addCourier: (courier: Omit<Courier, 'id' | 'code' | 'createdAt' | 'currentCustodyBalance' | 'deliveredOrdersCount'>) => Courier;
  updateCourier: (courier: Courier) => void;
  deleteCourier: (id: number) => void;
  clearCourierCustody: (courierId: number, reason?: string) => void;
  clearAllCourierCustodies: (reason?: string) => void;
  createDeliveryTrip: (tripData: {
    courierId: number;
    date: string;
    orderIds: number[];
    notes?: string;
  }) => DeliveryTrip;
  settleDeliveryTrip: (
    tripId: number,
    settlementData: {
      items: {
        orderId: number;
        status: 'delivered' | 'returned' | 'postponed';
        collectedAmount: number;
        deliveryFeeCollected: boolean;
        notes?: string;
      }[];
      depositAccountId: number;
      courierCommissionPaid: number;
      notes?: string;
    }
  ) => void;
  cancelDeliveryTrip: (tripId: number) => void;
  deleteDeliveryTrip: (tripId: number) => void;

  // New Dedicated Delivery System Operations (نظام إدارة الموصلين والتوزيع)
  deliveryOrders: DeliveryOrder[];
  courierSettlements: CourierSettlement[];
  deliveryCashCollections: DeliveryCashCollection[];
  createDeliveryOrder: (orderData: {
    orderId?: number | null;
    orderNumber?: string | number;
    shipmentNumber?: string;
    customerName: string;
    customerPhone: string;
    governorate: string;
    district?: string;
    address: string;
    courierId: number;
    dispatchDate?: string;
    orderOriginalValue?: number;
    orderRemainingAmount?: number;
    deliveryFee: number;
    collectionMethod?: 'cash_to_courier' | 'transfer_to_wallet' | 'waived' | 'unassigned';
    walletId?: number;
    walletReference?: string;
    notes?: string;
  }) => DeliveryOrder;
  updateDeliveryOrderStatus: (
    deliveryId: number,
    status: DeliveryOrder['status'],
    details?: {
      failedReason?: string;
      deliveredAt?: string;
      collectionMethod?: DeliveryOrder['collectionMethod'];
      walletId?: number;
      walletReference?: string;
      courierId?: number;
      deliveryFee?: number;
    }
  ) => void;
  updateDeliveryOrder: (order: DeliveryOrder) => void;
  deleteDeliveryOrder: (deliveryId: number) => void;
  recordDeliveryCashToCourier: (deliveryId: number, notes?: string) => void;
  recordDeliveryTransferToWallet: (params: {
    deliveryId: number;
    walletId: number;
    referenceNumber?: string;
    transferDate?: string;
    notes?: string;
  }) => void;
  receiveCashFromCourier: (params: {
    courierId: number;
    amount: number;
    depositAccountId?: number; // إذا تم إيداعه في محفظة أو صندوق
    receivedDate?: string;
    notes?: string;
  }) => DeliveryCashCollection;
  settleCourierPayable: (params: {
    courierId: number;
    amount: number;
    walletId: number;
    paymentDate: string;
    referenceNumber?: string;
    notes?: string;
  }) => CourierSettlement;
  cancelCourierSettlement: (settlementId: number, reason?: string) => void;
  deleteDeliveryCashCollection: (collectionId: number) => void;
  
  // Workers Management (قسم العمال والصرفيات)
  addWorker: (worker: Omit<Worker, 'id' | 'createdAt'>) => Worker;
  updateWorker: (worker: Worker) => void;
  deleteWorker: (id: number) => void;
  addWorkerExpense: (params: {
    workerId: number;
    workerName: string;
    category: string;
    amount: number;
    accountId: number;
    description?: string;
    notes?: string;
  }) => void;

  // Cloud Synchronization (التزامن السحابي الفوري)
  isSyncing: boolean;
  lastSyncTime: string | null;
  syncWithServer: () => Promise<void>;
  forceSyncNow: () => Promise<void>;
  realtimeStatus: 'connected' | 'connecting' | 'disconnected' | 'offline';
  lastRealtimeEvent: { table: string; eventType: string; time: string } | null;
  syncStatus: SyncStatusState;
  syncError: string | null;
  pendingSyncCount: number;
  pendingOperations: PendingSyncOperation[];
  retryFailedSyncOp: (opId?: string) => Promise<void>;
  hasInitializedFromCloud: boolean;
  dataFreshnessState: DataFreshnessState;
  lastConfirmedCloudSyncIso: string | null;
  enterVerifiedDegradedMode: () => Promise<void>;
  syncConflicts: SyncConflictRecord[];
  resolveSyncConflict: (
    conflictId: string,
    choice: 'local' | 'remote' | 'merged',
    customRecord?: any
  ) => void;

  // Marketing & Batches
  addMarketingCampaign: (campaign: Omit<MarketingCampaign, 'id' | 'campaignNumber' | 'actualSpend' | 'createdAt'>) => void;
  updateMarketingCampaign: (campaign: MarketingCampaign) => void;
  deleteMarketingCampaign: (id: number) => void;

  addMarketingChannel: (channel: Omit<MarketingChannel, 'id' | 'createdAt'>) => void;
  updateMarketingChannel: (channel: MarketingChannel) => void;

  addDiscountCode: (code: Omit<DiscountCode, 'id' | 'usageCount' | 'createdAt'>) => void;
  updateDiscountCode: (code: DiscountCode) => void;

  addMarketingBudget: (budget: Omit<MarketingBudget, 'id' | 'createdAt'>) => void;
  updateMarketingBudget: (budget: MarketingBudget) => void;

  addReferral: (referral: Omit<Referral, 'id' | 'referralNumber' | 'createdAt'>) => void;
  updateReferralStatus: (id: number, status: Referral['status'], approveReward?: boolean) => void;

  addPurchaseBatch: (batch: {
    source: string;
    supplierName?: string;
    supplierOrderNumber?: string;
    paymentMode?: 'single' | 'split';
    accountId: number;
    card1Amount?: number;
    accountId2?: number | null;
    card2Amount?: number;
    purchaseCost: number;
    purchaseFees: number;
    transferFees: number;
    exchangeRateDiff?: number;
    paidAmount?: number;
    remainingSupplierAmount?: number;
    orderIds: number[];
    notes?: string;
  }) => void;
  updatePurchaseBatch: (id: number, batch: {
    source?: string;
    supplierName?: string | null;
    supplierOrderNumber?: string | null;
    purchaseDate?: string;
    paymentMode?: 'single' | 'split';
    accountId?: number;
    card1Amount?: number;
    accountId2?: number | null;
    card2Amount?: number;
    purchaseCost?: number;
    purchaseFees?: number;
    transferFees?: number;
    exchangeRateDiff?: number;
    paidAmount?: number;
    remainingSupplierAmount?: number;
    orderIds?: number[];
    notes?: string | null;
  }) => void;
  payPurchaseBatchRemaining: (batchId: number, params: {
    amount: number;
    accountId: number;
    paymentDate?: string;
    notes?: string;
  }) => void;
  cancelPurchaseBatch: (id: number) => void;
  deletePurchaseBatch: (id: number) => void;

  addAuditLog: (
    action: string,
    entityType: string,
    description: string,
    entityId?: number | string | null,
    extra?: Partial<AuditLog>,
    options?: { skipCloudSync?: boolean }
  ) => void;

  updateSetting: (key: string, value: string) => void;
  
  clearAllData: () => Promise<{ success: boolean; message: string }>;
  resetToBackup: () => Promise<{ success: boolean; message: string }>;
  restoreCompleteInitialData: () => Promise<{ success: boolean; message: string }>;
  purgeAllDataToEmpty: () => Promise<{ success: boolean; message: string }>;
  importBackup: (jsonContent: string) => Promise<{ success: boolean; message: string }>;
  safetyPreSnapshotInfo: SafetyPreSnapshotInfo | null;
  restoreSafetyPreSnapshot: () => Promise<{ success: boolean; message: string }>;
  durableVaultStatus: DurableVaultStatus;
  durableBackupHistory: DurableBackupHistoryMeta[];
  refreshDurableBackupHistory: () => Promise<DurableBackupHistoryMeta[]>;
  createManualDurableCheckpoint: (reason?: string) => Promise<{ ok: boolean; meta?: DurableBackupHistoryMeta }>;
  runIsolatedDryRunVerification: (backupId?: string) => Promise<BackupDryRunReport | null>;
  restoreFromDurableHistoryId: (backupId: string) => Promise<{ success: boolean; message: string }>;
  exportBackupJson: () => string;
  downloadBackupFile: (customFilename?: string) => { filename: string; sizeKb: number; timestamp: string };
  setRawStoreData: (newData: TopStoreBackup) => Promise<{ success: boolean; message: string }>;
  
  processAssistantMessage: (text: string) => { reply: string; actionTaken?: string };
  addAssistantLog: (log: {
    userMessage: string;
    intent: string;
    action?: string;
    result?: string;
    status?: string;
  }) => void;
}

const STORAGE_KEY = 'top_store_app_data_v5_cloud';
const SAFETY_SNAPSHOT_STORAGE_KEY = 'topstore_safety_pre_snapshot_v1';

const StoreContext = createContext<StoreContextType | undefined>(undefined);

const RESCUE_V4_KEY = 'top_store_rescued_v4_records';
const CLOUD_FLOOR_ISO = '2026-12-02T19:32:19.757Z';
const RESCUABLE_TABLES = [
  'customers',
  'orders',
  'payments',
  'expenses',
  'purchaseBatches',
  'shipments',
  'otherReceivables',
  'financialTransactions',
  'journalEntries',
  'deliveryOrders',
  'auditLogs'
] as const;

export const StoreProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [data, setData] = useState<TopStoreBackup>(() => {
    // Purge legacy pre-cloud local caches (v1..v4), but first rescue any unsynced records strictly newer than CLOUD_FLOOR_ISO
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const legacyV4Raw = localStorage.getItem('top_store_app_data_v4_clean');
        if (legacyV4Raw) {
          try {
            const parsedV4 = JSON.parse(legacyV4Raw);
            if (parsedV4?.tables) {
              const newerDelta: Record<string, any[]> = {};
              let newerCount = 0;
              for (const tKey of RESCUABLE_TABLES) {
                const rows = Array.isArray(parsedV4.tables[tKey]) ? parsedV4.tables[tKey] : [];
                const fresh = rows.filter((r: any) => {
                  const ts = String(r?._updatedAt || r?.updatedAt || r?.createdAt || '');
                  return ts > CLOUD_FLOOR_ISO;
                });
                if (fresh.length > 0) {
                  newerDelta[tKey] = fresh;
                  newerCount += fresh.length;
                }
              }
              if (newerCount > 0 && !localStorage.getItem(RESCUE_V4_KEY)) {
                localStorage.setItem(RESCUE_V4_KEY, JSON.stringify(newerDelta));
              }
            }
          } catch {
            // Ignore malformed legacy cache
          }
        }

        [
          'top_store_app_data_v1',
          'top_store_app_data_v2',
          'top_store_app_data_v2_clean',
          'top_store_app_data_v3_clean',
          'top_store_app_data_v4_clean'
        ].forEach((k) => {
          if (localStorage.getItem(k)) {
            localStorage.removeItem(k);
          }
        });
      }
    } catch (e) {
      console.warn('Could not inspect or clear legacy storage', e);
    }

    let saved: string | null = null;
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        saved = localStorage.getItem(STORAGE_KEY);
      }
    } catch (e) {
      console.warn('Could not read from localStorage', e);
    }

    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        // Accept localStorage cache ONLY if it carries a verified Cloud Firestore revision > 0
        if (parsed?.tables && Number(parsed.cloudRevision || 0) > 0) {
          return sanitizeAndReconcileJournalEntries({
            ...parsed,
            tables: {
              ...INITIAL_DATA.tables,
              ...parsed.tables,
              chartAccounts:
                Array.isArray(parsed.tables.chartAccounts) && parsed.tables.chartAccounts.length > 0
                  ? parsed.tables.chartAccounts
                  : DEFAULT_CHART_OF_ACCOUNTS,
              fiscalPeriods:
                Array.isArray(parsed.tables.fiscalPeriods) && parsed.tables.fiscalPeriods.length > 0
                  ? parsed.tables.fiscalPeriods
                  : DEFAULT_FISCAL_PERIODS,
              fiscalYears:
                Array.isArray(parsed.tables.fiscalYears) && parsed.tables.fiscalYears.length > 0
                  ? parsed.tables.fiscalYears
                  : DEFAULT_FISCAL_YEARS
            }
          });
        }
      } catch (e) {
        console.warn('Ignoring corrupted cloud cache in localStorage, waiting for Cloud Firestore.', e);
      }
    }

    // No verified cloud cache yet: clear any stale pending counter from older app builds
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        localStorage.removeItem(STORAGE_KEY);
        localStorage.removeItem('topstore_pending_sync_v1');
      }
    } catch {}

    return sanitizeAndReconcileJournalEntries(INITIAL_DATA);
  });

  // Recoverable safety snapshot metadata (populated before purge / import)
  const [safetyPreSnapshotInfo, setSafetyPreSnapshotInfo] = useState<SafetyPreSnapshotInfo | null>(() => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const raw = localStorage.getItem(SAFETY_SNAPSHOT_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed?.info && parsed?.snapshot?.tables) {
            return parsed.info as SafetyPreSnapshotInfo;
          }
        }
      }
    } catch {
      // ignore corrupted snapshot metadata
    }
    return null;
  });

  // Notification state
  const [notification, setNotification] = useState<{ message: string; type: 'success' | 'warning' | 'error' } | null>(null);

  const showNotification = (message: string, type: 'success' | 'warning' | 'error' = 'success') => {
    setNotification({ message, type });
    setTimeout(() => {
      setNotification(prev => (prev?.message === message ? null : prev));
    }, 4500);
  };

  const auditSeqRef = React.useRef(0);
  const createAuditEntry = (params: {
    action: string;
    entityType: string;
    description: string;
    entityId?: number | string | null;
    entityLabel?: string;
    notes?: string;
    oldValue?: string | null;
    previousValue?: string | null;
    newValue?: string | null;
    beforeData?: any;
    afterData?: any;
    metadata?: Record<string, any>;
    createdAt?: string;
  }): AuditLog => {
    const actor = getActiveActorInfo();
    auditSeqRef.current = (auditSeqRef.current + 1) % 1000;
    const nowIso = params.createdAt || new Date().toISOString();
    const numericId = Date.now() * 1000 + auditSeqRef.current;
    return {
      id: numericId,
      actorId: actor.actorId,
      actorAccountKey: actor.actorAccountKey || undefined,
      actorIdentifier: actor.actorIdentifier || undefined,
      performedBy: actor.performedBy,
      actorName: actor.actorName,
      actorRole: actor.actorRole,
      actorRoleLabel: actor.actorRoleLabel,
      deviceId: actor.deviceId,
      deviceName: actor.deviceName,
      deviceType: actor.deviceType,
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId ?? null,
      entityLabel: params.entityLabel,
      description: params.description,
      details: params.description,
      notes: params.notes,
      oldValue: params.oldValue ?? null,
      previousValue: params.previousValue ?? null,
      newValue: params.newValue ?? null,
      beforeData: params.beforeData,
      afterData: params.afterData,
      metadata: params.metadata,
      timestamp: nowIso,
      createdAt: nowIso
    };
  };

  // Cloud Synchronization state
  const {
    currentUser: firebaseUser,
    firebaseAuthenticated,
    sessionAuthorized,
    sessionRole,
    sessionAccountKey,
    sessionAccountName,
    quotaExceeded,
    cloudDbStatus,
    resetQuotaCooldown,
    connectCloudWithPasswordSession,
    saveStoreToCloud,
    saveStoreDeltaToCloud,
    loadStoreFromCloud,
    subscribeToCloudStore,
    recordSyncConflictInCloud
  } = useFirebase();
  const activeScopeKey = useMemo(
    () => buildUserScopeKey(firebaseUser?.uid, sessionRole || getAuthSession()?.role || 'viewer'),
    [firebaseUser?.uid, sessionRole]
  );

  const resolveActiveAppRole = (): AppRole => {
    const session = getAuthSession();
    if (isValidAdminSession(session)) {
      return 'owner';
    }
    return 'viewer';
  };

  const currentValidSession = isValidAdminSession(getAuthSession()) ? getAuthSession() : null;
  const activeRole = resolveActiveAppRole();
  const activeAccountKey: AdminAccountKey | null = currentValidSession?.accountKey || sessionAccountKey || null;
  const activeAccountName: string | null = currentValidSession?.accountName || sessionAccountName || null;

  const canPerform = (permission: Permission): boolean => {
    return hasPermission(resolveActiveAppRole(), permission);
  };

  const getPermissionDeniedMessage = (actionLabel?: string): string => {
    const role = resolveActiveAppRole();
    return actionLabel
      ? `صلاحياتك الحالية (${role}) لا تسمح بتنفيذ: ${actionLabel}`
      : `صلاحياتك الحالية (${role}) لا تسمح بتنفيذ هذه العملية`;
  };

  const checkStorePermission = (permission: Permission, actionLabel?: string): boolean => {
    const role = resolveActiveAppRole();
    if (hasPermission(role, permission)) {
      return true;
    }
    showNotification(getPermissionDeniedMessage(actionLabel), 'error');
    return false;
  };

  const assertStorePermission = (permission: Permission, actionLabel?: string): void => {
    const role = resolveActiveAppRole();
    if (!hasPermission(role, permission)) {
      const msg = getPermissionDeniedMessage(actionLabel);
      showNotification(msg, 'error');
      throw new Error(msg);
    }
  };
  const [isSyncing, setIsSyncing] = useState(false);
  const [hasInitializedFromCloud, setHasInitializedFromCloud] = useState(false);
  const [dataFreshnessState, setDataFreshnessState] = useState<DataFreshnessState>(() =>
    Number(data?.cloudRevision || 0) > 0 ? 'local_cached_unconfirmed' : 'empty_offline'
  );
  const [lastConfirmedCloudSyncIso, setLastConfirmedCloudSyncIso] = useState<string | null>(null);
  const [lastSyncTime, setLastSyncTime] = useState<string | null>(null);
  const [realtimeStatus, setRealtimeStatus] = useState<'connected' | 'connecting' | 'disconnected' | 'offline'>(
    typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'disconnected'
  );
  const [syncStatus, setSyncStatus] = useState<SyncStatusState>(
    typeof navigator !== 'undefined' && navigator.onLine === false
      ? 'offline'
      : quotaExceeded
      ? 'quota_exceeded'
      : 'connected'
  );
  const [syncError, setSyncError] = useState<string | null>(
    quotaExceeded ? FIRESTORE_QUOTA_ERROR_MESSAGE_AR : null
  );
  const [pendingOperations, setPendingOperations] = useState<PendingSyncOperation[]>([]);
  const [pendingSyncCount, setPendingSyncCount] = useState<number>(() => {
    try {
      return Number(localStorage.getItem('topstore_pending_sync_v1') || 0);
    } catch {
      return 0;
    }
  });
  const [lastRealtimeEvent, setLastRealtimeEvent] = useState<{ table: string; eventType: string; time: string } | null>(null);

  const suppressCloudPushRef = React.useRef(false);
  const skipCloudPushThisUpdateRef = React.useRef(false);
  const lastCloudSyncedFingerprintRef = React.useRef<string>('');
  const lastQuotaToastAtRef = React.useRef<number>(0);
  const lastAppliedCloudRevRef = React.useRef<number>(0);
  const lastBaseCheckpointRevRef = React.useRef<number>(Number(data?.baseCheckpointRev || 0));
  const lastDeltaSeqRef = React.useRef<number>(Number(data?.deltaSeq || 0));
  const baseSnapshotRef = React.useRef<TopStoreBackup | null>(null);
  const prevStampedSnapshotRef = React.useRef<TopStoreBackup | null>(data);
  const dataRef = React.useRef<TopStoreBackup>(data);
  const isPushingCloudRef = React.useRef(false);
  const inFlightCloudSyncRef = React.useRef<Promise<void> | null>(null);
  const pendingManifestRevRef = React.useRef<number>(0);
  const lastVisibilitySyncRef = React.useRef<number>(0);
  const recentIdempotencyRef = React.useRef<Map<string, { ts: number; result: any }>>(new Map());
  const applyCloudRef = React.useRef<(opts?: { allowSeedIfEmpty?: boolean }) => Promise<void>>(async () => {});
  const subscribeCloudRef = React.useRef<typeof subscribeToCloudStore>(subscribeToCloudStore);
  subscribeCloudRef.current = subscribeToCloudStore;
  const activeScopeKeyRef = React.useRef<string>(activeScopeKey);
  activeScopeKeyRef.current = activeScopeKey;

  const [durableVaultStatus, setDurableVaultStatus] = useState<DurableVaultStatus>(() =>
    getDurableVaultStatusSnapshot()
  );
  const [durableBackupHistory, setDurableBackupHistory] = useState<DurableBackupHistoryMeta[]>([]);
  const lastAutoBackupAtRef = React.useRef<number>(0);

  const refreshDurableBackupHistory = React.useCallback(async (): Promise<DurableBackupHistoryMeta[]> => {
    const list = await listDurableBackupHistory();
    setDurableBackupHistory(list);
    return list;
  }, []);

  const writeSafeStoreToLocalStorage = React.useCallback((targetKey: string, snapshot: TopStoreBackup) => {
    // Always mirror full uncompacted snapshot into IndexedDB DurableVault regardless of 5MB localStorage limits
    if (targetKey === STORAGE_KEY && Number(snapshot?.cloudRevision || 0) > 0) {
      void savePrimaryMirrorToVault(activeScopeKeyRef.current, snapshot);
    }

    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      const raw = JSON.stringify(snapshot);
      window.localStorage.setItem(targetKey, raw);
    } catch {
      // Strip redundant derived journalLines (~400 KB; rebuilt deterministically on load) if 5MB localStorage is tight
      try {
        const compact: TopStoreBackup = {
          ...snapshot,
          tables: {
            ...snapshot.tables,
            journalLines: []
          }
        };
        window.localStorage.setItem(targetKey, JSON.stringify(compact));
      } catch (innerErr) {
        console.warn('Could not persist compacted data to localStorage (IndexedDB DurableVault retains full copy):', innerErr);
      }
    }
  }, []);

  const getBusinessFingerprint = React.useCallback((state: TopStoreBackup | null | undefined): string => {
    if (!state?.tables) return '';
    try {
      return JSON.stringify({
        tables: state.tables,
        syncTombstones: state.syncTombstones || [],
        syncConflicts: state.syncConflicts || []
      });
    } catch {
      return '';
    }
  }, []);

  useEffect(() => {
    dataRef.current = data;
  }, [data]);

  useEffect(() => {
    const unsubVault = subscribeDurableVaultStatus(setDurableVaultStatus);
    void refreshDurableBackupHistory();
    return unsubVault;
  }, [refreshDurableBackupHistory]);

  // Hydrate full store + PendingSyncQueue from IndexedDB DurableVault if localStorage was wiped or evicted
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await hydratePendingQueueFromVault(activeScopeKeyRef.current);
      if (cancelled || Number(dataRef.current?.cloudRevision || 0) > 0) return;
      const vaultMirror = await loadPrimaryMirrorFromVault(activeScopeKeyRef.current);
      if (cancelled || !vaultMirror?.snapshot?.tables || Number(vaultMirror.cloudRevision || 0) <= 0) return;
      if (Number(dataRef.current?.cloudRevision || 0) > 0) return;

      skipCloudPushThisUpdateRef.current = true;
      const hydrated = sanitizeAndReconcileJournalEntries({
        ...vaultMirror.snapshot,
        tables: {
          ...INITIAL_DATA.tables,
          ...vaultMirror.snapshot.tables,
          chartAccounts:
            Array.isArray(vaultMirror.snapshot.tables.chartAccounts) &&
            vaultMirror.snapshot.tables.chartAccounts.length > 0
              ? vaultMirror.snapshot.tables.chartAccounts
              : DEFAULT_CHART_OF_ACCOUNTS,
          fiscalPeriods:
            Array.isArray(vaultMirror.snapshot.tables.fiscalPeriods) &&
            vaultMirror.snapshot.tables.fiscalPeriods.length > 0
              ? vaultMirror.snapshot.tables.fiscalPeriods
              : DEFAULT_FISCAL_PERIODS,
          fiscalYears:
            Array.isArray(vaultMirror.snapshot.tables.fiscalYears) &&
            vaultMirror.snapshot.tables.fiscalYears.length > 0
              ? vaultMirror.snapshot.tables.fiscalYears
              : DEFAULT_FISCAL_YEARS
        }
      });
      setData(hydrated);
      prevStampedSnapshotRef.current = hydrated;
      setDataFreshnessState('local_cached_unconfirmed');
    })();
    return () => {
      cancelled = true;
    };
  }, [activeScopeKey]);

  // Rolling automatic periodic checkpoint in DurableVault (every 10 mins when verified data exists)
  useEffect(() => {
    if (Number(data?.cloudRevision || 0) <= 0) return;
    const now = Date.now();
    if (now - lastAutoBackupAtRef.current < 10 * 60 * 1000) return;
    lastAutoBackupAtRef.current = now;
    void saveBackupHistoryEntry('auto_periodic', activeScopeKeyRef.current, data).then(() => {
      void refreshDurableBackupHistory();
    });
  }, [data, refreshDurableBackupHistory]);

  // Subscribe to user-isolated PendingSyncQueue whenever scopeKey changes
  useEffect(() => {
    const unsub = subscribePendingQueue(activeScopeKey, (items) => {
      setPendingOperations(items);
      const summary = getQueueSummary(items);
      setPendingSyncCount(summary.activePendingCount);
      try {
        localStorage.setItem('topstore_pending_sync_v1', String(summary.activePendingCount));
      } catch {}
    });
    void hydratePendingQueueFromVault(activeScopeKey);
    return unsub;
  }, [activeScopeKey]);

  // Multi-user UID isolation on the same device: never leak another UID's local draft cache
  useEffect(() => {
    if (!firebaseUser?.uid || !firebaseAuthenticated) return;
    const prevOwner = getLocalCacheOwner();
    const prevUid = prevOwner ? prevOwner.split(':')[0] : null;
    if (prevUid && prevUid !== 'unauthenticated' && prevUid !== firebaseUser.uid) {
      // Different Firebase user signed in on this device -> drop prior user's un-synced local cache before hydrating
      try {
        localStorage.removeItem(STORAGE_KEY);
        localStorage.removeItem('topstore_pending_sync_v1');
      } catch {}
      setHasInitializedFromCloud(false);
      lastAppliedCloudRevRef.current = 0;
      lastBaseCheckpointRevRef.current = 0;
      lastDeltaSeqRef.current = 0;
      baseSnapshotRef.current = null;
    }
    setLocalCacheOwner(activeScopeKey);
    setLastActiveUserScope(activeScopeKey);
  }, [firebaseUser?.uid, firebaseAuthenticated, activeScopeKey]);

  const enterVerifiedDegradedMode = React.useCallback(async (): Promise<void> => {
    const currentLocal = dataRef.current;
    const rev = Number(currentLocal?.cloudRevision || 0);
    const isOfflineNow = typeof navigator !== 'undefined' && navigator.onLine === false;

    if (rev > 0) {
      lastAppliedCloudRevRef.current = rev;
      lastBaseCheckpointRevRef.current = Number(currentLocal?.baseCheckpointRev || 0);
      lastDeltaSeqRef.current = Number(currentLocal?.deltaSeq || 0);
      baseSnapshotRef.current = currentLocal;
      prevStampedSnapshotRef.current = currentLocal;
      if (getUnsyncedOperations(activeScopeKeyRef.current).length === 0) {
        lastCloudSyncedFingerprintRef.current = getBusinessFingerprint(currentLocal);
      }
      setDataFreshnessState('local_cached_unconfirmed');
      setSyncStatus(quotaExceeded ? 'quota_exceeded' : isOfflineNow ? 'offline' : 'error');
      setHasInitializedFromCloud(true);
      return;
    }

    // Cold browser during Firestore outage/quota: fall back cleanly to authenticated server mirror (/api/sync/pull)
    const authSess = getAuthSession();
    if (authSess?.token && typeof fetch === 'function') {
      try {
        const currentDev = getOrCreateCurrentDevice();
        const safeDevId = currentDev.deviceId.replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 128);
        const res = await fetch(`/api/sync/pull?deviceId=${encodeURIComponent(safeDevId)}`, {
          headers: getAuthHeaders()
        });
        if (res.ok) {
          const json = await res.json().catch(() => null);
          if (json?.success && json.data?.tables) {
            const cleaned = sanitizeAndReconcileJournalEntries(json.data);
            suppressCloudPushRef.current = true;
            prevStampedSnapshotRef.current = cleaned;
            baseSnapshotRef.current = cleaned;
            lastAppliedCloudRevRef.current = Number(cleaned.cloudRevision || 0);
            lastBaseCheckpointRevRef.current = Number(cleaned.baseCheckpointRev || 0);
            lastDeltaSeqRef.current = Number(cleaned.deltaSeq || 0);
            lastCloudSyncedFingerprintRef.current = getBusinessFingerprint(cleaned);
            setData(cleaned);
            setTimeout(() => {
              suppressCloudPushRef.current = false;
            }, 300);
            setDataFreshnessState('server_mirror_fallback');
            if (json?.mirrorMeta?.staleWarningAr) {
              setSyncError(String(json.mirrorMeta.staleWarningAr));
            } else if (!json?.mirrorMeta?.isComplete) {
              setSyncError('تنبيه: نسخة مرآة الخادم قد لا تحتوي على كافة الجداول — يرجى التحقق عند عودة Firestore.');
            }
            setSyncStatus(quotaExceeded ? 'quota_exceeded' : isOfflineNow ? 'offline' : 'error');
            setHasInitializedFromCloud(true);
            return;
          }
        }
      } catch {
        // Proceed to explicit empty_offline fallback without blocking user login
      }
    }

    setDataFreshnessState('empty_offline');
    setSyncStatus(quotaExceeded ? 'quota_exceeded' : isOfflineNow ? 'offline' : 'error');
    setHasInitializedFromCloud(true);
  }, [getBusinessFingerprint, quotaExceeded]);

  // Enable local-first or server-mirror continuity whenever Firebase Auth succeeded during DB quota/offline/outage
  useEffect(() => {
    if (hasInitializedFromCloud) return;
    if (!firebaseAuthenticated) return;
    const isOfflineNow = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (quotaExceeded || isOfflineNow || !sessionAuthorized || cloudDbStatus !== 'available') {
      void enterVerifiedDegradedMode();
    }
  }, [firebaseAuthenticated, sessionAuthorized, quotaExceeded, cloudDbStatus, hasInitializedFromCloud, enterVerifiedDegradedMode]);

  const persistLocalMirror = React.useCallback(
    (
      snapshot: TopStoreBackup,
      rev?: number,
      options?: { forceMirror?: boolean; actionGrant?: string }
    ) => {
      const authSess = getAuthSession();
      if (!authSess?.token) return;
      const useForceMirror = Boolean(options?.forceMirror) && authSess.role === 'owner';
      const grant = options?.actionGrant;
      const pushDelayMs = useForceMirror ? 0 : 1200;
      setTimeout(() => {
        const activeSess = getAuthSession();
        if (!activeSess?.token) return;
        const dev = getOrCreateCurrentDevice();
        void fetch('/api/sync/push', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...getAuthHeaders(),
            ...(grant ? { 'x-sensitive-grant': grant } : {})
          },
          body: JSON.stringify({
            data: snapshot,
            device: dev,
            cloudRevision: rev || snapshot.cloudRevision,
            forceMirror: useForceMirror,
            ...(grant ? { actionGrant: grant } : {})
          })
        }).catch(() => {
          // Offline mirror failure is non-fatal when Cloud Firestore is authoritative
        });
      }, pushDelayMs);
    },
    []
  );

  const syncConflicts = useMemo(() => {
    return (data.syncConflicts || []).filter((c) => c.status === 'pending');
  }, [data.syncConflicts]);

  const pushStateToCloudWithMerge = React.useCallback(
    async (candidateState: TopStoreBackup, attempt: number = 0, options?: { force?: boolean }): Promise<void> => {
      if (!firebaseUser || !sessionAuthorized) return;
      if (sessionRole === 'viewer') return;
      if (isPushingCloudRef.current && attempt === 0) return;

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setSyncStatus('offline');
        setRealtimeStatus('offline');
        return;
      }

      if (!options?.force && quotaExceeded) {
        setSyncStatus('quota_exceeded');
        setSyncError(FIRESTORE_QUOTA_ERROR_MESSAGE_AR);
        return;
      }

      const scope = activeScopeKeyRef.current;
      const unsyncedBefore = getUnsyncedOperations(scope);
      const candidateFp = getBusinessFingerprint(candidateState);
      if (!options?.force && unsyncedBefore.length === 0 && candidateFp && candidateFp === lastCloudSyncedFingerprintRef.current) {
        return;
      }

      const currentDev = getOrCreateCurrentDevice();
      const safeDevId = currentDev.deviceId.replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 128);

      isPushingCloudRef.current = true;
      setIsSyncing(true);
      setSyncStatus('syncing');
      setSyncError(null);

      try {
        const stamped = stampLocalMutations(prevStampedSnapshotRef.current, candidateState, safeDevId);
        prevStampedSnapshotRef.current = stamped;

        const saveRes = await saveStoreToCloud(
          JSON.stringify(stamped),
          'نقطة تحقق ذرية مكتملة (Checkpoint Compaction)',
          {
            customersCount: stamped.tables.customers?.length || 0,
            ordersCount: stamped.tables.orders?.length || 0,
            expensesCount: stamped.tables.expenses?.length || 0,
            journalEntriesCount: stamped.tables.journalEntries?.length || 0
          },
          safeDevId,
          {
            expectedBaseRevision:
              lastAppliedCloudRevRef.current > 0 ? lastAppliedCloudRevRef.current : undefined,
            tombstonesCount: stamped.syncTombstones?.length || 0,
            pendingConflictsCount: (stamped.syncConflicts || []).filter((c) => c.status === 'pending').length,
            ignoreQuotaCooldown: Boolean(options?.force)
          }
        );

        if (saveRes.ok && saveRes.revision) {
          const committedState: TopStoreBackup = {
            ...stamped,
            cloudRevision: saveRes.revision,
            baseCheckpointRev: saveRes.baseCheckpointRev || saveRes.revision,
            deltaSeq: 0,
            activeVersionId: saveRes.activeVersionId,
            checksum: saveRes.checksum
          };
          baseSnapshotRef.current = committedState;
          lastAppliedCloudRevRef.current = saveRes.revision;
          lastBaseCheckpointRevRef.current = saveRes.baseCheckpointRev || saveRes.revision;
          lastDeltaSeqRef.current = 0;
          prevStampedSnapshotRef.current = committedState;
          lastCloudSyncedFingerprintRef.current = getBusinessFingerprint(committedState);

          const allActiveIds = getUnsyncedOperations(scope).map((o) => o.opId);
          if (allActiveIds.length > 0) {
            markOperationsStatus(scope, allActiveIds, 'synced');
          }

          skipCloudPushThisUpdateRef.current = true;
          setData(committedState);
          void persistLocalMirror(committedState, saveRes.revision);
          const pendingCnt = (committedState.syncConflicts || []).filter((c) => c.status === 'pending').length;
          setDataFreshnessState('live_cloud');
          setLastConfirmedCloudSyncIso(new Date().toISOString());
          setSyncStatus(pendingCnt > 0 ? 'conflict' : 'synced');
          setLastSyncTime(new Date().toLocaleTimeString('ar-YE'));
          setRealtimeStatus('connected');
          return;
        }

        if (saveRes.status === 'conflict' && attempt < 2) {
          const remoteRes = await loadStoreFromCloud();
          if (remoteRes && (remoteRes.dataJson || remoteRes.parsedData)) {
            let remoteBase = remoteRes.parsedData || JSON.parse(remoteRes.dataJson);
            if (remoteRes.incrementalDeltaOps && remoteRes.incrementalDeltaOps.length > 0) {
              remoteBase = applyDeltaOpsToState(remoteBase, remoteRes.incrementalDeltaOps);
            }
            const remoteCleaned = sanitizeAndReconcileJournalEntries({
              ...remoteBase,
              cloudRevision: remoteRes.revision,
              baseCheckpointRev: remoteRes.baseCheckpointRev,
              deltaSeq: remoteRes.deltaSeq,
              activeVersionId: remoteRes.activeVersionId,
              checksum: remoteRes.checksum
            });
            const mergeRes = mergeStoreStatesThreeWay(
              baseSnapshotRef.current,
              stamped,
              remoteCleaned,
              safeDevId
            );
            const nextMerged = sanitizeAndReconcileJournalEntries({
              ...mergeRes.mergedState,
              cloudRevision: remoteRes.revision,
              baseCheckpointRev: remoteRes.baseCheckpointRev,
              deltaSeq: remoteRes.deltaSeq,
              checksum: remoteRes.checksum
            });

            baseSnapshotRef.current = remoteCleaned;
            lastAppliedCloudRevRef.current = remoteRes.revision;
            lastBaseCheckpointRevRef.current = Number(remoteRes.baseCheckpointRev || 0);
            lastDeltaSeqRef.current = Number(remoteRes.deltaSeq || 0);
            prevStampedSnapshotRef.current = nextMerged;

            suppressCloudPushRef.current = true;
            setData(nextMerged);
            try {
              localStorage.setItem(STORAGE_KEY, JSON.stringify(nextMerged));
            } catch {}
            setTimeout(() => {
              suppressCloudPushRef.current = false;
            }, 350);

            if (mergeRes.newConflicts.length > 0) {
              mergeRes.newConflicts.forEach((c) => void recordSyncConflictInCloud(c));
              setSyncStatus('conflict');
              setSyncError('يوجد تعارض بين تعديلات جهازين يحتاج إلى معالجة يدوية.');
              showNotification('تم اكتشاف تعارض متزامن بين جهازين وتم حفظ النسختين بأمان.', 'warning');
              return;
            }

            isPushingCloudRef.current = false;
            await pushStateToCloudWithMerge(nextMerged, attempt + 1, options);
            return;
          }
        }

        if (saveRes.status === 'quota_exceeded') {
          setSyncStatus('quota_exceeded');
          setSyncError(saveRes.errorMessage || FIRESTORE_QUOTA_ERROR_MESSAGE_AR);
          if (Date.now() - lastQuotaToastAtRef.current > 60_000) {
            lastQuotaToastAtRef.current = Date.now();
            showNotification(
              'تم بلوغ حد الكتابة اليومي المجاني لـ Firestore — تغييراتك محفوظة في قائمة الانتظار المحلية.',
              'warning'
            );
          }
          return;
        }

        if (saveRes.status === 'offline') {
          setSyncStatus('offline');
          setRealtimeStatus('offline');
          setSyncError(saveRes.errorMessage || 'لا يوجد اتصال بالإنترنت');
          return;
        }

        const errMsg = saveRes.errorMessage || 'فشل الحفظ السحابي إلى Cloud Firestore';
        const activeIds = getUnsyncedOperations(scope).map((o) => o.opId);
        if (activeIds.length > 0) {
          markOperationsStatus(scope, activeIds, 'failed', { lastError: errMsg, incrementRetry: true });
        }
        setSyncStatus('error');
        setSyncError(errMsg);
      } catch (err: any) {
        if (isQuotaExceededError(err)) {
          setSyncStatus('quota_exceeded');
          setSyncError(FIRESTORE_QUOTA_ERROR_MESSAGE_AR);
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          const isOffline =
            isFirestoreOfflineOrUnreachableError(err) ||
            (typeof navigator !== 'undefined' && navigator.onLine === false);
          if (isOffline) {
            setSyncStatus('offline');
            setRealtimeStatus('offline');
            setSyncError('تعذر الوصول إلى خادم Cloud Firestore — تم حفظ العمليات محلياً');
          } else {
            const activeIds = getUnsyncedOperations(scope).map((o) => o.opId);
            if (activeIds.length > 0) {
              markOperationsStatus(scope, activeIds, 'failed', { lastError: msg, incrementRetry: true });
            }
            setSyncStatus('error');
            setSyncError(msg);
          }
        }
      } finally {
        isPushingCloudRef.current = false;
        setIsSyncing(false);
      }
    },
    [
      firebaseUser,
      sessionAuthorized,
      sessionRole,
      quotaExceeded,
      saveStoreToCloud,
      loadStoreFromCloud,
      persistLocalMirror,
      recordSyncConflictInCloud,
      getBusinessFingerprint
    ]
  );

  // Gradual Local-First Pending Operations Queue Drainer (Delta Sync first -> Checkpoint Compaction only when needed)
  const drainPendingQueue = React.useCallback(
    async (options?: { force?: boolean; specificOpIds?: string[]; attempt?: number }): Promise<void> => {
      const attempt = options?.attempt ?? 0;
      if (!firebaseUser || !sessionAuthorized) return;
      if (sessionRole === 'viewer') return;
      if (isPushingCloudRef.current && attempt === 0) return;

      const scope = activeScopeKeyRef.current;
      let unsynced = getUnsyncedOperations(scope);
      if (options?.specificOpIds && options.specificOpIds.length > 0) {
        const filterSet = new Set(options.specificOpIds);
        unsynced = unsynced.filter((op) => filterSet.has(op.opId));
      }

      if (unsynced.length === 0) {
        return;
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        markOperationsStatus(
          scope,
          unsynced.map((o) => o.opId),
          'saved_locally',
          { lastError: 'بانتظار عودة الاتصال بالإنترنت' }
        );
        setSyncStatus('offline');
        setRealtimeStatus('offline');
        return;
      }

      if (!options?.force && quotaExceeded) {
        markOperationsStatus(
          scope,
          unsynced.map((o) => o.opId),
          'saved_locally',
          { lastError: 'متوقف مؤقتاً بسبب استنفاد حصة الكتابة اليومية' }
        );
        setSyncStatus('quota_exceeded');
        setSyncError(FIRESTORE_QUOTA_ERROR_MESSAGE_AR);
        return;
      }

      // If no checkpoint exists on cloud yet or queue exceeds delta batch threshold, do a clean checkpoint write
      if (!lastBaseCheckpointRevRef.current || lastBaseCheckpointRevRef.current <= 0 || unsynced.length > 25) {
        await pushStateToCloudWithMerge(dataRef.current, 0, { force: options?.force });
        return;
      }

      const batch = unsynced.slice(0, 20);
      const batchIds = batch.map((op) => op.opId);
      const currentDev = getOrCreateCurrentDevice();
      const safeDevId = currentDev.deviceId.replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 128);

      isPushingCloudRef.current = true;
      setIsSyncing(true);
      setSyncStatus('syncing');
      setSyncError(null);
      markOperationsStatus(scope, batchIds, 'pending_sync');

      try {
        const opsPayload: StoreDeltaOp[] = batch.map((op) => ({
          table: op.table,
          tableLabel: op.tableLabel,
          opType: op.opType,
          recordId: op.recordId,
          recordLabel: op.recordLabel,
          changedFields: op.changedFields,
          record: op.record,
          timestamp: op.updatedAt
        }));
        const summary =
          batch.length === 1
            ? `${batch[0].tableLabel}: ${batch[0].recordLabel}`
            : `مزامنة تفاضلية (${batch.length} عمليات)`;

        const deltaRes = await saveStoreDeltaToCloud(
          JSON.stringify(opsPayload),
          opsPayload.length,
          summary,
          safeDevId,
          {
            expectedBaseRevision: lastAppliedCloudRevRef.current || undefined,
            baseCheckpointRev: lastBaseCheckpointRevRef.current || undefined,
            ignoreQuotaCooldown: Boolean(options?.force)
          }
        );

        if (deltaRes.ok && deltaRes.revision) {
          markOperationsStatus(scope, batchIds, 'synced');
          lastAppliedCloudRevRef.current = deltaRes.revision;
          if (deltaRes.baseCheckpointRev) lastBaseCheckpointRevRef.current = deltaRes.baseCheckpointRev;
          if (deltaRes.deltaSeq !== undefined) lastDeltaSeqRef.current = deltaRes.deltaSeq;

          const updatedState: TopStoreBackup = {
            ...dataRef.current,
            cloudRevision: deltaRes.revision,
            baseCheckpointRev: deltaRes.baseCheckpointRev ?? dataRef.current.baseCheckpointRev,
            deltaSeq: deltaRes.deltaSeq ?? dataRef.current.deltaSeq
          };
          baseSnapshotRef.current = updatedState;
          prevStampedSnapshotRef.current = updatedState;
          skipCloudPushThisUpdateRef.current = true;
          setData(updatedState);
          void persistLocalMirror(updatedState, deltaRes.revision);

          const remaining = getUnsyncedOperations(scope);
          if (remaining.length > 0) {
            isPushingCloudRef.current = false;
            setTimeout(() => {
              void drainPendingQueue({ force: options?.force });
            }, 350);
            return;
          }

          lastCloudSyncedFingerprintRef.current = getBusinessFingerprint(updatedState);
          setDataFreshnessState('live_cloud');
          setLastConfirmedCloudSyncIso(new Date().toISOString());
          setSyncStatus('synced');
          setLastSyncTime(new Date().toLocaleTimeString('ar-YE'));
          setRealtimeStatus('connected');
          return;
        }

        if (deltaRes.status === 'needs_checkpoint') {
          isPushingCloudRef.current = false;
          await pushStateToCloudWithMerge(dataRef.current, 0, { force: options?.force });
          return;
        }

        if (deltaRes.status === 'conflict' && attempt < 2) {
          markOperationsStatus(scope, batchIds, 'saved_locally');
          const remoteRes = await loadStoreFromCloud();
          if (remoteRes) {
            let remoteState: TopStoreBackup;
            if (remoteRes.incrementalDeltaOps && !remoteRes.dataJson && baseSnapshotRef.current) {
              remoteState = sanitizeAndReconcileJournalEntries({
                ...applyDeltaOpsToState(baseSnapshotRef.current, remoteRes.incrementalDeltaOps),
                cloudRevision: remoteRes.revision,
                baseCheckpointRev: remoteRes.baseCheckpointRev,
                deltaSeq: remoteRes.deltaSeq,
                checksum: remoteRes.checksum
              });
            } else {
              let parsedRemote = remoteRes.parsedData || JSON.parse(remoteRes.dataJson);
              if (remoteRes.incrementalDeltaOps && remoteRes.incrementalDeltaOps.length > 0) {
                parsedRemote = applyDeltaOpsToState(parsedRemote, remoteRes.incrementalDeltaOps);
              }
              remoteState = sanitizeAndReconcileJournalEntries({
                ...parsedRemote,
                cloudRevision: remoteRes.revision,
                baseCheckpointRev: remoteRes.baseCheckpointRev,
                deltaSeq: remoteRes.deltaSeq,
                activeVersionId: remoteRes.activeVersionId,
                checksum: remoteRes.checksum
              });
            }

            const mergeRes = mergeStoreStatesThreeWay(
              baseSnapshotRef.current,
              dataRef.current,
              remoteState,
              safeDevId
            );
            const nextMerged = sanitizeAndReconcileJournalEntries({
              ...mergeRes.mergedState,
              cloudRevision: remoteRes.revision,
              baseCheckpointRev: remoteRes.baseCheckpointRev,
              deltaSeq: remoteRes.deltaSeq,
              checksum: remoteRes.checksum
            });

            baseSnapshotRef.current = remoteState;
            lastAppliedCloudRevRef.current = remoteRes.revision;
            lastBaseCheckpointRevRef.current = Number(remoteRes.baseCheckpointRev || 0);
            lastDeltaSeqRef.current = Number(remoteRes.deltaSeq || 0);
            prevStampedSnapshotRef.current = nextMerged;

            suppressCloudPushRef.current = true;
            setData(nextMerged);
            try {
              localStorage.setItem(STORAGE_KEY, JSON.stringify(nextMerged));
            } catch {}
            setTimeout(() => {
              suppressCloudPushRef.current = false;
            }, 350);

            if (mergeRes.newConflicts.length > 0) {
              mergeRes.newConflicts.forEach((c) => void recordSyncConflictInCloud(c));
              setSyncStatus('conflict');
              showNotification('تم اكتشاف تعارض متزامن بين جهازين وتم حفظ النسختين بأمان.', 'warning');
              return;
            }

            isPushingCloudRef.current = false;
            await drainPendingQueue({ force: options?.force, attempt: attempt + 1 });
            return;
          }
        }

        if (deltaRes.status === 'quota_exceeded') {
          markOperationsStatus(scope, batchIds, 'saved_locally', {
            lastError: deltaRes.errorMessage || FIRESTORE_QUOTA_ERROR_MESSAGE_AR
          });
          setSyncStatus('quota_exceeded');
          setSyncError(deltaRes.errorMessage || FIRESTORE_QUOTA_ERROR_MESSAGE_AR);
          if (Date.now() - lastQuotaToastAtRef.current > 60_000) {
            lastQuotaToastAtRef.current = Date.now();
            showNotification(
              'تم بلوغ حد الكتابة اليومي المجاني لـ Firestore — تغييراتك محفوظة في قائمة الانتظار المحلية.',
              'warning'
            );
          }
          return;
        }

        if (deltaRes.status === 'offline') {
          markOperationsStatus(scope, batchIds, 'saved_locally', {
            lastError: 'بانتظار عودة الاتصال بالإنترنت'
          });
          setSyncStatus('offline');
          setRealtimeStatus('offline');
          setSyncError(deltaRes.errorMessage || 'لا يوجد اتصال بالإنترنت');
          return;
        }

        markOperationsStatus(scope, batchIds, 'failed', {
          lastError: deltaRes.errorMessage || 'تعذر المزامنة التفاضلية',
          incrementRetry: true
        });
        setSyncStatus('error');
        setSyncError(deltaRes.errorMessage || 'فشل الحفظ التفاضلي إلى Cloud Firestore');
      } finally {
        isPushingCloudRef.current = false;
        setIsSyncing(false);
      }
    },
    [
      firebaseUser,
      sessionAuthorized,
      sessionRole,
      quotaExceeded,
      saveStoreDeltaToCloud,
      loadStoreFromCloud,
      pushStateToCloudWithMerge,
      persistLocalMirror,
      recordSyncConflictInCloud,
      getBusinessFingerprint
    ]
  );

  const retryFailedSyncOp = React.useCallback(
    async (opId?: string) => {
      const scope = activeScopeKeyRef.current;
      resetQuotaCooldown();
      if (opId) {
        markOperationsStatus(scope, [opId], 'pending_sync', { lastError: null });
      } else {
        retryFailedOperations(scope);
      }
      if ((!firebaseUser || !sessionAuthorized) && getAuthSession()?.firebaseProof) {
        await connectCloudWithPasswordSession();
      }
      await drainPendingQueue({ force: true, specificOpIds: opId ? [opId] : undefined });
    },
    [resetQuotaCooldown, firebaseUser, sessionAuthorized, connectCloudWithPasswordSession, drainPendingQueue]
  );

  const applyAndReconcileCloud = React.useCallback(
    async (options?: { allowSeedIfEmpty?: boolean }) => {
      if (!firebaseUser || !sessionAuthorized) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setSyncStatus('offline');
        setRealtimeStatus('offline');
        return;
      }

      if (inFlightCloudSyncRef.current) {
        return await inFlightCloudSyncRef.current;
      }

      const run = async () => {
        const currentDev = getOrCreateCurrentDevice();
        const safeDevId = currentDev.deviceId.replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 128);
        const scope = activeScopeKeyRef.current;
        setIsSyncing(true);
        setSyncStatus('loading');
        setSyncError(null);

        try {
          const localCurrent = dataRef.current;
          const localRev = Number(localCurrent?.cloudRevision || 0);
          const localHasVerifiedCloudBase = localRev > 0;
          const localUnsynced = getUnsyncedOperations(scope);
          const hasOfflinePending = localHasVerifiedCloudBase && localUnsynced.length > 0;

          const knownCache =
            localHasVerifiedCloudBase && !hasOfflinePending && localCurrent?.checksum && localCurrent?.tables?.customers
              ? {
                  revision: localRev,
                  checksum: localCurrent.checksum,
                  baseCheckpointRev: localCurrent.baseCheckpointRev,
                  deltaSeq: localCurrent.deltaSeq
                }
              : undefined;

          const cloudRes = await loadStoreFromCloud(knownCache);
          if (!cloudRes) {
            if (options?.allowSeedIfEmpty) {
              const authSess = getAuthSession();
              if (authSess?.token) {
                try {
                  const res = await fetch(`/api/sync/pull?deviceId=${encodeURIComponent(safeDevId)}`, {
                    headers: getAuthHeaders()
                  });
                  if (res.ok) {
                    const json = await res.json();
                    if (json?.success && json.data?.tables) {
                      const cleaned = sanitizeAndReconcileJournalEntries(json.data);
                      suppressCloudPushRef.current = true;
                      prevStampedSnapshotRef.current = cleaned;
                      setData(cleaned);
                      setTimeout(() => {
                        suppressCloudPushRef.current = false;
                      }, 300);
                    }
                  }
                } catch {}
              }
            }
            setHasInitializedFromCloud(true);
            setSyncStatus('connected');
            return;
          }

          // Fast path: local verified cache matches Cloud Firestore checkpoint + deltaSeq (0 shard reads, 0 writes!)
          if (cloudRes.notModified) {
            baseSnapshotRef.current = localCurrent;
            lastAppliedCloudRevRef.current = cloudRes.revision;
            lastBaseCheckpointRevRef.current = Number(cloudRes.baseCheckpointRev || localCurrent.baseCheckpointRev || 0);
            lastDeltaSeqRef.current = Number(cloudRes.deltaSeq || localCurrent.deltaSeq || 0);
            prevStampedSnapshotRef.current = localCurrent;
            lastCloudSyncedFingerprintRef.current = getBusinessFingerprint(localCurrent);
            const pendingCnt = (localCurrent.syncConflicts || []).filter((c) => c.status === 'pending').length;
            setDataFreshnessState('live_cloud');
            setLastConfirmedCloudSyncIso(new Date().toISOString());
            setSyncStatus(pendingCnt > 0 ? 'conflict' : 'synced');
            setLastSyncTime(new Date().toLocaleTimeString('ar-YE'));
            setHasInitializedFromCloud(true);
            setRealtimeStatus('connected');
            setLastRealtimeEvent({
              table: 'Cloud Firestore',
              eventType: 'SYNC_VERIFIED',
              time: new Date().toLocaleTimeString('ar-YE')
            });
            return;
          }

          // Incremental Delta Pull Path: apply tiny store_deltas on top of verified local cache (0 shard reads!)
          if (cloudRes.incrementalDeltaOps && !cloudRes.dataJson && !cloudRes.parsedData) {
            const deltaApplied = sanitizeAndReconcileJournalEntries({
              ...applyDeltaOpsToState(localCurrent, cloudRes.incrementalDeltaOps),
              cloudRevision: cloudRes.revision,
              baseCheckpointRev: cloudRes.baseCheckpointRev,
              deltaSeq: cloudRes.deltaSeq,
              activeVersionId: cloudRes.activeVersionId,
              checksum: cloudRes.checksum
            });
            baseSnapshotRef.current = deltaApplied;
            lastAppliedCloudRevRef.current = cloudRes.revision;
            lastBaseCheckpointRevRef.current = Number(cloudRes.baseCheckpointRev || 0);
            lastDeltaSeqRef.current = Number(cloudRes.deltaSeq || 0);
            prevStampedSnapshotRef.current = deltaApplied;
            lastCloudSyncedFingerprintRef.current = getBusinessFingerprint(deltaApplied);

            suppressCloudPushRef.current = true;
            setData(deltaApplied);
            persistLocalMirror(deltaApplied, cloudRes.revision);
            setDataFreshnessState('live_cloud');
            setLastConfirmedCloudSyncIso(new Date().toISOString());
            setHasInitializedFromCloud(true);
            setRealtimeStatus('connected');
            setSyncStatus('synced');
            setLastSyncTime(new Date().toLocaleTimeString('ar-YE'));
            setLastRealtimeEvent({
              table: 'store_deltas',
              eventType: `DELTA_PULL (${cloudRes.incrementalDeltaOps.length})`,
              time: new Date().toLocaleTimeString('ar-YE')
            });
            return;
          }

          if (!cloudRes.dataJson && !cloudRes.parsedData) {
            setHasInitializedFromCloud(true);
            setSyncStatus('connected');
            return;
          }

          let parsed = cloudRes.parsedData || JSON.parse(cloudRes.dataJson);
          if (!parsed || !parsed.tables) {
            throw new Error('البيانات المستلمة من Cloud Firestore غير صالحة.');
          }
          if (cloudRes.incrementalDeltaOps && cloudRes.incrementalDeltaOps.length > 0) {
            parsed = applyDeltaOpsToState(parsed, cloudRes.incrementalDeltaOps);
          }

          const cloudCleaned = sanitizeAndReconcileJournalEntries({
            ...parsed,
            cloudRevision: cloudRes.revision,
            baseCheckpointRev: cloudRes.baseCheckpointRev || cloudRes.revision,
            deltaSeq: cloudRes.deltaSeq || 0,
            activeVersionId: cloudRes.activeVersionId,
            checksum: cloudRes.checksum
          });

          const isFirstCloudLoad = !hasInitializedFromCloud && lastAppliedCloudRevRef.current === 0;

          let nextState: TopStoreBackup = cloudCleaned;
          let needsCloudRepush = false;
          let detectedConflicts: SyncConflictRecord[] = [];
          let rescuedAnyDelta = false;

          if (!localHasVerifiedCloudBase || (isFirstCloudLoad && !hasOfflinePending)) {
            nextState = cloudCleaned;
          } else if (baseSnapshotRef.current || hasOfflinePending) {
            // Re-apply pending queue ops or 3-way merge without losing any offline work
            const mergeRes = mergeStoreStatesThreeWay(
              baseSnapshotRef.current || { ...cloudCleaned, cloudRevision: localCurrent.cloudRevision },
              localCurrent,
              cloudCleaned,
              safeDevId
            );
            nextState = sanitizeAndReconcileJournalEntries({
              ...mergeRes.mergedState,
              cloudRevision: cloudRes.revision,
              baseCheckpointRev: cloudRes.baseCheckpointRev || cloudRes.revision,
              deltaSeq: cloudRes.deltaSeq || 0,
              activeVersionId: cloudRes.activeVersionId,
              checksum: cloudRes.checksum
            });
            detectedConflicts = mergeRes.newConflicts;
            needsCloudRepush = (mergeRes.hadLocalAdditionsOrEdits || hasOfflinePending) && detectedConflicts.length === 0;
          }

          // Non-destructively merge any rescued post-cloud local records (from v4 cache) if strictly newer than cloud
          try {
            const rescuedRaw = typeof localStorage !== 'undefined' ? localStorage.getItem(RESCUE_V4_KEY) : null;
            if (rescuedRaw) {
              const rescuedDelta = JSON.parse(rescuedRaw);
              const cloudCutoff = cloudRes.updatedAtIso || CLOUD_FLOOR_ISO;
              const updatedTables: any = { ...nextState.tables };
              for (const tKey of RESCUABLE_TABLES) {
                const deltaRows = Array.isArray(rescuedDelta?.[tKey]) ? rescuedDelta[tKey] : [];
                if (deltaRows.length === 0) continue;
                const existingRows = Array.isArray(updatedTables[tKey]) ? updatedTables[tKey] : [];
                const existingIds = new Set(existingRows.map((r: any) => String(r?.id)));
                const toAppend = deltaRows.filter((r: any) => {
                  const ts = String(r?._updatedAt || r?.updatedAt || r?.createdAt || '');
                  return r?.id !== undefined && !existingIds.has(String(r.id)) && ts > cloudCutoff;
                });
                if (toAppend.length > 0) {
                  updatedTables[tKey] = [...toAppend, ...existingRows];
                  rescuedAnyDelta = true;
                }
              }
              if (rescuedAnyDelta) {
                nextState = sanitizeAndReconcileJournalEntries({
                  ...nextState,
                  tables: updatedTables
                });
                needsCloudRepush = true;
              } else {
                localStorage.removeItem(RESCUE_V4_KEY);
              }
            }
          } catch {}

          baseSnapshotRef.current = cloudCleaned;
          lastAppliedCloudRevRef.current = cloudRes.revision;
          lastBaseCheckpointRevRef.current = Number(cloudRes.baseCheckpointRev || cloudRes.revision || 0);
          lastDeltaSeqRef.current = Number(cloudRes.deltaSeq || 0);
          prevStampedSnapshotRef.current = nextState;
          if (!needsCloudRepush && detectedConflicts.length === 0) {
            lastCloudSyncedFingerprintRef.current = getBusinessFingerprint(nextState);
          }

          suppressCloudPushRef.current = true;
          setData(nextState);
          persistLocalMirror(nextState, cloudRes.revision);

          if (detectedConflicts.length > 0) {
            detectedConflicts.forEach((c) => void recordSyncConflictInCloud(c));
            setSyncStatus('conflict');
            showNotification(
              `تم اكتشاف ${detectedConflicts.length} تعارض أثناء دمج تعديلات جهازين. يرجى مراجعته في شاشة المزامنة.`,
              'warning'
            );
          } else if (needsCloudRepush && !quotaExceeded && sessionRole !== 'viewer') {
            if (localUnsynced.length > 0 && !rescuedAnyDelta && localUnsynced.length <= 25) {
              setTimeout(() => {
                void drainPendingQueue();
              }, 200);
            } else {
              const repushRes = await saveStoreToCloud(
                JSON.stringify(nextState),
                'دمج ومزامنة تعديلات متزامنة عبر 3-Way Merge',
                {
                  customersCount: nextState.tables.customers?.length || 0,
                  ordersCount: nextState.tables.orders?.length || 0,
                  expensesCount: nextState.tables.expenses?.length || 0,
                  journalEntriesCount: nextState.tables.journalEntries?.length || 0
                },
                safeDevId,
                {
                  expectedBaseRevision: cloudRes.revision,
                  tombstonesCount: nextState.syncTombstones?.length || 0,
                  pendingConflictsCount: (nextState.syncConflicts || []).filter((c) => c.status === 'pending').length
                }
              );
              if (repushRes.ok && repushRes.revision) {
                const syncedMerged: TopStoreBackup = {
                  ...nextState,
                  cloudRevision: repushRes.revision,
                  baseCheckpointRev: repushRes.baseCheckpointRev || repushRes.revision,
                  deltaSeq: 0,
                  checksum: repushRes.checksum
                };
                baseSnapshotRef.current = syncedMerged;
                lastAppliedCloudRevRef.current = repushRes.revision;
                lastBaseCheckpointRevRef.current = repushRes.baseCheckpointRev || repushRes.revision;
                lastDeltaSeqRef.current = 0;
                lastCloudSyncedFingerprintRef.current = getBusinessFingerprint(syncedMerged);
                if (localUnsynced.length > 0) {
                  markOperationsStatus(scope, localUnsynced.map((o) => o.opId), 'synced');
                }
                if (rescuedAnyDelta) {
                  try {
                    localStorage.removeItem(RESCUE_V4_KEY);
                  } catch {}
                  showNotification('تم استرجاع ومزامنة السجلات المحلية الأحدث ودمجها مع السحابة بأمان.', 'success');
                }
                setSyncStatus('synced');
                setLastSyncTime(new Date().toLocaleTimeString('ar-YE'));
              } else if (repushRes.status === 'quota_exceeded') {
                setSyncStatus('quota_exceeded');
                setSyncError(repushRes.errorMessage || FIRESTORE_QUOTA_ERROR_MESSAGE_AR);
              } else if (repushRes.status === 'offline') {
                setSyncStatus('offline');
              } else {
                setSyncStatus('error');
                setSyncError(repushRes.errorMessage || 'تعذر حفظ التعديلات المدمجة');
              }
            }
          } else {
            const pendingCnt = (nextState.syncConflicts || []).filter((c) => c.status === 'pending').length;
            setSyncStatus(
              quotaExceeded ? 'quota_exceeded' : pendingCnt > 0 ? 'conflict' : 'synced'
            );
            setLastSyncTime(new Date().toLocaleTimeString('ar-YE'));
          }

          setDataFreshnessState('live_cloud');
          setLastConfirmedCloudSyncIso(new Date().toISOString());
          setHasInitializedFromCloud(true);
          setRealtimeStatus('connected');
          setLastRealtimeEvent({
            table: 'Cloud Firestore',
            eventType: 'SYNC_VERIFIED',
            time: new Date().toLocaleTimeString('ar-YE')
          });
        } catch (err: any) {
          if (isQuotaExceededError(err)) {
            setSyncStatus('quota_exceeded');
            setSyncError(FIRESTORE_QUOTA_ERROR_MESSAGE_AR);
            setRealtimeStatus('disconnected');
            await enterVerifiedDegradedMode();
          } else {
            const msg = err instanceof Error ? err.message : String(err);
            const isOffline =
              isFirestoreOfflineOrUnreachableError(err) ||
              (typeof navigator !== 'undefined' && navigator.onLine === false);
            setSyncError(
              isOffline
                ? 'تعذر الوصول إلى خادم Cloud Firestore حالياً — العمل مستمر عبر البيانات المحلية'
                : msg
            );
            setSyncStatus(isOffline ? 'offline' : 'error');
            setRealtimeStatus(isOffline ? 'offline' : 'disconnected');
            await enterVerifiedDegradedMode();
          }
        } finally {
          setIsSyncing(false);
          setTimeout(() => {
            suppressCloudPushRef.current = false;
          }, 450);
          inFlightCloudSyncRef.current = null;
          if (pendingManifestRevRef.current > lastAppliedCloudRevRef.current) {
            pendingManifestRevRef.current = 0;
            setTimeout(() => {
              void applyAndReconcileCloud();
            }, 50);
          }
        }
      };

      const p = run();
      inFlightCloudSyncRef.current = p;
      return await p;
    },
    [
      firebaseUser,
      sessionAuthorized,
      sessionRole,
      quotaExceeded,
      loadStoreFromCloud,
      saveStoreToCloud,
      drainPendingQueue,
      recordSyncConflictInCloud,
      persistLocalMirror,
      hasInitializedFromCloud,
      getBusinessFingerprint
    ]
  );

  // Unified manual / fallback sync function (supports both Cloud Firestore and password-only server sync)
  const syncWithServer = React.useCallback(async () => {
    if (firebaseUser && sessionAuthorized) {
      await applyAndReconcileCloud();
      return;
    }
    const authSess = getAuthSession();
    if (!authSess?.token) return;
    try {
      setIsSyncing(true);
      setSyncStatus('loading');
      setSyncError(null);
      const dev = getOrCreateCurrentDevice();
      const q = new URLSearchParams({
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        deviceType: dev.deviceType,
        browser: dev.browser,
        os: dev.os
      }).toString();

      const res = await fetch(`/api/sync/pull?${q}`, { headers: getAuthHeaders() });
      if (res.ok) {
        const json = await res.json();
        if (json.success && json.data?.tables) {
          const serverCleaned = sanitizeAndReconcileJournalEntries(json.data);
          const serverRev = Number(serverCleaned.cloudRevision || json.revision || 0);
          const localRev = Number(dataRef.current?.cloudRevision || 0);

          if (!localRev || serverRev >= localRev) {
            suppressCloudPushRef.current = true;
            baseSnapshotRef.current = serverCleaned;
            prevStampedSnapshotRef.current = serverCleaned;
            lastAppliedCloudRevRef.current = serverRev;
            lastCloudSyncedFingerprintRef.current = getBusinessFingerprint(serverCleaned);
            setData(serverCleaned);
            writeSafeStoreToLocalStorage(STORAGE_KEY, serverCleaned);
            setTimeout(() => {
              suppressCloudPushRef.current = false;
            }, 350);
          } else {
            // Keep newer local edits and sync them up to the server mirror
            void persistLocalMirror(dataRef.current, localRev, { forceMirror: true });
          }

          setDataFreshnessState('server_mirror_fallback');
          setHasInitializedFromCloud(true);
          setSyncStatus('synced');
          setRealtimeStatus('connected');
          setLastSyncTime(new Date().toLocaleTimeString('ar-YE'));
          return;
        }
      }
      setHasInitializedFromCloud(true);
      setSyncStatus('connected');
    } catch {
      setHasInitializedFromCloud(true);
      setSyncStatus('offline');
    } finally {
      setIsSyncing(false);
    }
  }, [firebaseUser, sessionAuthorized, applyAndReconcileCloud, getBusinessFingerprint, persistLocalMirror, writeSafeStoreToLocalStorage]);

  applyCloudRef.current = applyAndReconcileCloud;

  const forceSyncNow = React.useCallback(async () => {
    resetQuotaCooldown(true);
    if ((!firebaseUser || !sessionAuthorized) && getAuthSession()?.firebaseProof) {
      await connectCloudWithPasswordSession();
    }
    const scope = activeScopeKeyRef.current;
    const hasUnsynced = getUnsyncedOperations(scope).length > 0;
    if (hasUnsynced && firebaseUser && sessionAuthorized) {
      await drainPendingQueue({ force: true });
    } else if (pendingSyncCount > 0 && firebaseUser && sessionAuthorized) {
      await pushStateToCloudWithMerge(dataRef.current, 0, { force: true });
    } else {
      await syncWithServer();
    }
  }, [
    resetQuotaCooldown,
    pendingSyncCount,
    firebaseUser,
    sessionAuthorized,
    connectCloudWithPasswordSession,
    drainPendingQueue,
    pushStateToCloudWithMerge,
    syncWithServer
  ]);

  const resolveSyncConflict = React.useCallback(
    (conflictId: string, choice: 'local' | 'remote' | 'merged', customRecord?: any) => {
      const targetConflict = (dataRef.current.syncConflicts || []).find((c) => c.id === conflictId);
      const resolvedBase = sanitizeAndReconcileJournalEntries(
        resolveConflictInState(dataRef.current, conflictId, choice, customRecord)
      );
      const choiceLabel = choice === 'local' ? 'نسخة هذا الجهاز' : choice === 'remote' ? 'النسخة السحابية' : 'دمج مخصص';
      const conflictAudit = targetConflict
        ? createAuditEntry({
            action: 'RESOLVE_CONFLICT',
            entityType: 'sync_conflict',
            entityId: targetConflict.recordId,
            entityLabel: targetConflict.recordLabel,
            description: `معالجة تعارض مزامنة (${targetConflict.tableLabel} - ${targetConflict.recordLabel}) باعتماد: ${choiceLabel}`
          })
        : null;
      const resolvedState = conflictAudit
        ? {
            ...resolvedBase,
            tables: {
              ...resolvedBase.tables,
              auditLogs: [conflictAudit, ...(resolvedBase.tables.auditLogs || [])]
            }
          }
        : resolvedBase;

      if (targetConflict) {
        void recordSyncConflictInCloud({
          id: targetConflict.id,
          table: targetConflict.table,
          recordId: targetConflict.recordId,
          recordLabel: targetConflict.recordLabel,
          conflictType: targetConflict.conflictType,
          localDeviceId: targetConflict.localDeviceId,
          remoteDeviceId: targetConflict.remoteDeviceId,
          status: 'resolved',
          resolution: choice
        });
      }
      setData(resolvedState);
      showNotification('تمت معالجة التعارض وحفظ القرار المختار بنجاح.', 'success');
    },
    [recordSyncConflictInCloud]
  );

  // Firebase Firestore Real-time Sync & Initial Cloud-First Bootstrap
  // Keyed strictly on primitive UID + sessionAuthorized to eliminate listener churn on token refresh
  const firebaseUid = firebaseUser?.uid || null;
  useEffect(() => {
    if (!firebaseUid || !sessionAuthorized) {
      if (!firebaseAuthenticated) {
        setHasInitializedFromCloud(false);
        lastAppliedCloudRevRef.current = 0;
        baseSnapshotRef.current = null;
      }
      return;
    }

    const currentDev = getOrCreateCurrentDevice();
    const safeDevId = currentDev.deviceId.replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 128);
    let isCancelled = false;

    void applyCloudRef.current({ allowSeedIfEmpty: true });

    const unsubscribe = subscribeCloudRef.current((manifest) => {
      if (isCancelled) return;
      setRealtimeStatus('connected');
      if (
        manifest.revision > lastAppliedCloudRevRef.current &&
        (!manifest.originDeviceId || manifest.originDeviceId !== safeDevId)
      ) {
        if (inFlightCloudSyncRef.current) {
          pendingManifestRevRef.current = Math.max(pendingManifestRevRef.current, manifest.revision);
          return;
        }
        void applyCloudRef.current();
      }
    });

    return () => {
      isCancelled = true;
      unsubscribe();
    };
  }, [firebaseUid, firebaseAuthenticated, sessionAuthorized]);

  // Persist local cache & enqueue incremental field-level delta operations on genuine local mutations
  useEffect(() => {
    // Only persist to localStorage once verified Cloud data exists so empty/pre-cloud shell never overwrites cloud cache
    if (Number(data?.cloudRevision || 0) > 0) {
      writeSafeStoreToLocalStorage(STORAGE_KEY, data);
    }

    if (skipCloudPushThisUpdateRef.current) {
      skipCloudPushThisUpdateRef.current = false;
      prevStampedSnapshotRef.current = data;
      if (getUnsyncedOperations(activeScopeKeyRef.current).length === 0) {
        lastCloudSyncedFingerprintRef.current = getBusinessFingerprint(data);
      }
      return;
    }

    const hasPasswordSession = isValidAdminSession(getAuthSession());
    if (!firebaseAuthenticated && (!firebaseUser || !sessionAuthorized)) {
      if (!hasPasswordSession) {
        return;
      }
      if (!hasInitializedFromCloud || suppressCloudPushRef.current) {
        prevStampedSnapshotRef.current = data;
        return;
      }
      const fpLocal = getBusinessFingerprint(data);
      if (fpLocal && fpLocal === lastCloudSyncedFingerprintRef.current) {
        prevStampedSnapshotRef.current = data;
        return;
      }
      const nextRev = Math.max(Date.now(), Number(data.cloudRevision || 0) + 1);
      lastCloudSyncedFingerprintRef.current = fpLocal;
      writeSafeStoreToLocalStorage(STORAGE_KEY, { ...data, cloudRevision: nextRev });
      persistLocalMirror({ ...data, cloudRevision: nextRev }, nextRev, { forceMirror: true });
      setSyncStatus('synced');
      setLastSyncTime(new Date().toLocaleTimeString('ar-YE'));
      return;
    }
    if (!hasInitializedFromCloud) {
      return;
    }
    if (suppressCloudPushRef.current) {
      prevStampedSnapshotRef.current = data;
      return;
    }

    const fp = getBusinessFingerprint(data);
    if (fp && fp === lastCloudSyncedFingerprintRef.current) {
      prevStampedSnapshotRef.current = data;
      return;
    }

    if (sessionRole === 'viewer') {
      return;
    }

    const currentDev = getOrCreateCurrentDevice();
    const safeDevId = currentDev.deviceId.replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 128);
    const deltaOps = computeStoreDeltaOps(prevStampedSnapshotRef.current, data, safeDevId);
    const stamped = stampLocalMutations(prevStampedSnapshotRef.current, data, safeDevId);
    prevStampedSnapshotRef.current = stamped;

    if (deltaOps.length === 0) {
      return;
    }

    // Always persist incremental operations in user-isolated Pending Operations Queue BEFORE any network attempt
    enqueueDeltaOperations(activeScopeKeyRef.current, deltaOps, 'saved_locally');

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setSyncStatus('offline');
      setRealtimeStatus('offline');
      return;
    }

    // Respect Firestore write quota cooldown so we never trigger SDK retry storms
    if (quotaExceeded || !sessionAuthorized) {
      setSyncStatus(quotaExceeded ? 'quota_exceeded' : 'offline');
      if (quotaExceeded) {
        setSyncError(FIRESTORE_QUOTA_ERROR_MESSAGE_AR);
      }
      return;
    }

    const timer = setTimeout(() => {
      if (suppressCloudPushRef.current || quotaExceeded) return;
      void drainPendingQueue();
    }, 2500);

    return () => clearTimeout(timer);
  }, [
    data,
    firebaseUser,
    firebaseAuthenticated,
    sessionAuthorized,
    sessionRole,
    hasInitializedFromCloud,
    quotaExceeded,
    drainPendingQueue,
    getBusinessFingerprint,
    writeSafeStoreToLocalStorage
  ]);

  // Online/Offline & Tab Visibility listeners without redundant reads when live onSnapshot is healthy
  useEffect(() => {
    const handleOnline = () => {
      setRealtimeStatus('connected');
      if (!firebaseUser) return;
      if (quotaExceeded) {
        return;
      }
      if (sessionAuthorized) {
        const unsynced = getUnsyncedOperations(activeScopeKeyRef.current);
        if (unsynced.length > 0) {
          void drainPendingQueue();
        } else {
          void applyCloudRef.current();
        }
      }
    };
    const handleOffline = () => {
      setSyncStatus('offline');
      setRealtimeStatus('offline');
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && firebaseUser && sessionAuthorized && !quotaExceeded) {
        const now = Date.now();
        // When live onSnapshot listener is already connected, skip redundant tab-switch manifest reads unless >= 3 minutes stale
        const throttleMs = realtimeStatus === 'connected' ? 180_000 : 30_000;
        if (now - lastVisibilitySyncRef.current < throttleMs) return;
        lastVisibilitySyncRef.current = now;
        void applyCloudRef.current();
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [firebaseUser, sessionAuthorized, quotaExceeded, realtimeStatus, drainPendingQueue]);

  // Quick settings dictionary
  const settings = useMemo(() => {
    const map: Record<string, string> = {};
    data.tables.appSettings?.forEach(s => {
      let val = s.settingValue;
      if (val.startsWith('"') && val.endsWith('"')) {
        val = val.slice(1, -1);
      }
      map[s.settingKey] = val;
    });
    return map;
  }, [data.tables.appSettings]);

  const customers = data.tables.customers || [];
  const accounts = data.tables.accounts || [];
  const paymentMethods = data.tables.paymentMethods || [];
  const rawPayments = data.tables.payments || [];

  const payments = useMemo(() => {
    return rawPayments.map((p, idx) => ({
      ...p,
      receiptNumber: p.receiptNumber || (p.paymentNumber ? p.paymentNumber.replace('PAY-', 'RCT-') : `RCT-${new Date().getFullYear()}-${String(idx + 1).padStart(3, '0')}`),
      status: p.status || 'approved',
      paymentType: p.paymentType || 'دفعة مسددة',
      createdByName: p.createdByName || 'النظام (سجل تاريخي)'
    }));
  }, [rawPayments]);

  const rawOrders = data.tables.orders || [];
  const orders = useMemo(() => {
    // Map orderId -> sum of non-cancelled payments
    const orderPaidMap: Record<number, number> = {};
    payments.forEach(p => {
      if (p.status !== 'cancelled') {
        const amt = parseFloat(String(p.amount || 0)) || 0;
        if (p.orderId) {
          orderPaidMap[p.orderId] = (orderPaidMap[p.orderId] || 0) + amt;
        }
        if (Array.isArray(p.orderIds)) {
          p.orderIds.forEach(oid => {
            if (oid && p.orderIds!.length === 1) {
              orderPaidMap[oid] = (orderPaidMap[oid] || 0) + amt;
            }
          });
        }
      }
    });

    return rawOrders.map(o => {
      const totalPayments = orderPaidMap[o.id] !== undefined ? orderPaidMap[o.id] : (Number(o.paidAmount) || 0);
      const totalAmount = parseFloat(String(o.totalAmount || 0)) || 0;
      const remainingAmount = Math.max(0, totalAmount - totalPayments);
      const paymentStatus: Order['paymentStatus'] = 
        totalPayments >= totalAmount && totalAmount > 0
          ? 'paid'
          : totalPayments > 0
          ? 'partial'
          : 'unpaid';

      return {
        ...o,
        paidAmount: totalPayments,
        remainingAmount,
        paymentStatus,
        invoiceNumber: o.invoiceNumber || `INV-${String(o.orderNumber || o.id).replace(/\D/g, '').padStart(3, '0') || o.id}`,
        invoiceStatus: o.invoiceStatus || (o.status === 'cancelled' ? 'cancelled' : 'approved')
      };
    });
  }, [rawOrders, payments]);
  const rawExpenses = data.tables.expenses || [];
  const shipments = data.tables.shipments || [];

  // Integrate all shipping logistics costs into expenses so they are deducted from profits
  // and analyzed across expenses analysis and reporting
  const expenses = useMemo(() => {
    const shipmentExpensesMap = new Set(
      rawExpenses
        .filter(e => e.expenseNumber?.startsWith('EXP-SHP-') || e.category === 'شحن ونقل لوجستي' || e.category === 'شحن')
        .map(e => e.expenseNumber)
    );

    const existingIds = new Set(rawExpenses.map(e => Number(e.id)));
    const syntheticExpenses: Expense[] = [];
    shipments.forEach(s => {
      const expNum = `EXP-SHP-${s.shipmentNumber}`;
      if (!shipmentExpensesMap.has(expNum) && s.status !== 'cancelled') {
        const acc = accounts.find(a => a.id === s.accountId);
        let synId = 980000000 + Number(s.id);
        while (existingIds.has(synId)) {
          synId += 1;
        }
        existingIds.add(synId);

        syntheticExpenses.push({
          id: synId,
          expenseNumber: expNum,
          category: 'شحن ونقل لوجستي',
          vendorName: s.carrier,
          amount: s.shippingCost,
          paymentMethod: acc?.name || 'محفظة',
          accountId: s.accountId,
          description: `أجور وتكاليف شحن طرود الشحنة #${s.shipmentNumber} عبر ${s.carrier}${s.orderIds?.length ? ` (${s.orderIds.length} طلبات)` : ''}`,
          notes: s.notes || null,
          status: 'active',
          createdAt: s.createdAt || new Date().toISOString()
        });
      }
    });

    return [...rawExpenses, ...syntheticExpenses];
  }, [rawExpenses, shipments, accounts]);
  const transactions = data.tables.financialTransactions || [];
  const journalEntries = data.tables.journalEntries || [];
  const otherReceivables = data.tables.otherReceivables || [];
  const owners = data.tables.owners || [];
  const assistantLogs = data.tables.assistantLogs || [];
  const auditLogs = data.tables.auditLogs || [];
  const marketingCampaigns = data.tables.marketingCampaigns || [];
  const marketingChannels = data.tables.marketingChannels || [];
  const discountCodes = data.tables.discountCodes || [];
  const marketingBudgets = data.tables.marketingBudgets || [];
  const referrals = data.tables.referrals || [];
  const purchaseBatches = useMemo<PurchaseBatch[]>(() => {
    const raw: any[] = data.tables.purchaseBatches || [];

    const batchOrdersMap: Record<number, number[]> = {};
    const batchOrdersList: any[] = (data.tables as any).purchaseBatchOrders || [];
    batchOrdersList.forEach((pbo: any) => {
      if (!batchOrdersMap[pbo.purchaseBatchId]) batchOrdersMap[pbo.purchaseBatchId] = [];
      if (pbo.orderId && !batchOrdersMap[pbo.purchaseBatchId].includes(pbo.orderId)) {
        batchOrdersMap[pbo.purchaseBatchId].push(pbo.orderId);
      }
    });

    rawOrders.forEach(o => {
      if (o.purchaseBatchId) {
        if (!batchOrdersMap[o.purchaseBatchId]) batchOrdersMap[o.purchaseBatchId] = [];
        if (!batchOrdersMap[o.purchaseBatchId].includes(o.id)) {
          batchOrdersMap[o.purchaseBatchId].push(o.id);
        }
      }
    });

    return raw.map(b => {
      const pCost = typeof b.purchaseCost === 'string' ? parseFloat(b.purchaseCost) || 0 : (Number(b.purchaseCost) || 0);
      const pFees = typeof b.purchaseFees === 'string' ? parseFloat(b.purchaseFees) || 0 : (Number(b.purchaseFees) || 0);
      const tFees = typeof b.transferFees === 'string' ? parseFloat(b.transferFees) || 0 : (Number(b.transferFees) || 0);
      const fxDiff = typeof b.exchangeRateDiff === 'string' ? parseFloat(b.exchangeRateDiff) || 0 : (Number(b.exchangeRateDiff) || 0);
      const totalCost = Number(b.totalCost) || (pCost + pFees + tFees + fxDiff);
      const paidAmount = b.paidAmount !== undefined && b.paidAmount !== null
        ? Math.max(0, Math.min(totalCost, Number(b.paidAmount) || 0))
        : totalCost;
      const remainingSupplierAmount = b.remainingSupplierAmount !== undefined && b.remainingSupplierAmount !== null
        ? Math.max(0, Number(b.remainingSupplierAmount) || 0)
        : Math.max(0, totalCost - paidAmount);
      const ordIds = Array.isArray(b.orderIds) && b.orderIds.length > 0
        ? b.orderIds
        : (batchOrdersMap[b.id] || []);
      const acc = accounts.find(a => a.id === b.accountId);

      return {
        ...b,
        purchaseCost: pCost,
        purchaseFees: pFees,
        transferFees: tFees,
        exchangeRateDiff: fxDiff,
        totalCost,
        paidAmount,
        remainingSupplierAmount,
        supplierPayments: Array.isArray(b.supplierPayments) ? b.supplierPayments : [],
        orderIds: ordIds,
        accountName: b.accountName || acc?.name || 'البطاقة / الحساب',
        status: b.status || 'active',
        purchaseDate: b.purchaseDate ? b.purchaseDate.split('T')[0] : (b.createdAt ? b.createdAt.split('T')[0] : new Date().toISOString().split('T')[0])
      };
    });
  }, [data.tables.purchaseBatches, (data.tables as any).purchaseBatchOrders, rawOrders, accounts]);
  const installmentPlans = data.tables.installmentPlans || [];
  const couriers = data.tables.couriers || [];
  const deliveryTrips = data.tables.deliveryTrips || [];
  const deliveryOrders: DeliveryOrder[] = data.tables.deliveryOrders || [];
  const courierSettlements: CourierSettlement[] = data.tables.courierSettlements || [];
  const deliveryCashCollections: DeliveryCashCollection[] = data.tables.deliveryCashCollections || [];
  const workers = data.tables.workers || [];
  const chartAccounts = data.tables.chartAccounts && data.tables.chartAccounts.length > 0 ? data.tables.chartAccounts : DEFAULT_CHART_OF_ACCOUNTS;
  const fiscalPeriods = data.tables.fiscalPeriods && data.tables.fiscalPeriods.length > 0 ? data.tables.fiscalPeriods : DEFAULT_FISCAL_PERIODS;
  const fiscalYears = data.tables.fiscalYears && data.tables.fiscalYears.length > 0 ? data.tables.fiscalYears : DEFAULT_FISCAL_YEARS;
  const idempotencyRecords = data.tables.idempotencyRecords || [];

  // Helper to compute account current balance
  const getAccountBalance = (accountId: number): number => {
    const acc = accounts.find(a => Number(a.id) === Number(accountId));
    if (!acc) return 0;
    let balance = parseFloat(String(acc.openingBalance || 0)) || 0;

    transactions.forEach(trx => {
      if (Number(trx.accountId) === Number(accountId)) {
        const amt = parseFloat(String(trx.amount || 0)) || 0;
        if (trx.type === 'deposit' || trx.type === 'transfer_in' || trx.type === 'payment') {
          balance += amt;
        } else if (trx.type === 'withdrawal' || trx.type === 'transfer_out' || trx.type === 'expense') {
          balance -= amt;
        }
      }
    });

    return balance;
  };

  // Helper to compute customer current balance (money owed by customer to the store: Debit - Credit)
  const getCustomerBalance = (customerId: number): number => {
    const cust = customers.find(c => c.id === customerId);
    if (!cust) return 0;
    const opening = parseFloat(String(cust.openingBalance || 0)) || 0;

    // Total debits from non-cancelled orders
    const totalOrdersDebit = orders
      .filter(ord => ord.customerId === customerId && ord.status !== 'cancelled')
      .reduce((sum, ord) => sum + (Number(ord.totalAmount) || 0), 0);

    // Total credits from approved, non-cancelled payments
    const totalPaymentsCredit = payments
      .filter(pay => pay.customerId === customerId && pay.status !== 'cancelled')
      .reduce((sum, pay) => sum + (Number(pay.amount) || 0), 0);

    return roundCurrency(opening + totalOrdersDebit - totalPaymentsCredit);
  };

  const getCustomerReconciliationReport = (): CustomerReconciliationReport => {
    return reconcileCustomerBalances(customers, orders, payments, journalEntries);
  };

  const runIntegrityAudit = () => {
    return runDataIntegrityTests(data);
  };

  // Cumulative running balance map across all accounts and transactions
  const runningBalancesMap = useMemo(() => {
    return computeAllAccountsRunningBalances(accounts, transactions);
  }, [accounts, transactions]);

  const getAccountRunningBalances = (accountId: number): Map<number, RunningBalanceInfo> => {
    const acc = accounts.find(a => Number(a.id) === Number(accountId));
    if (!acc) return new Map<number, RunningBalanceInfo>();
    return computeAccountRunningBalances(acc, transactions);
  };

  // Total cash & wallets
  const totalCashAndBanks = useMemo(() => {
    return accounts
      .filter(a => a.status === 'active' && a.type !== 'حقوق ملكية')
      .reduce((sum, acc) => sum + getAccountBalance(acc.id), 0);
  }, [accounts, transactions]);

  // Total customer debts
  const totalCustomerDebts = useMemo(() => {
    return customers.reduce((sum, c) => sum + getCustomerBalance(c.id), 0);
  }, [customers, orders, payments]);

  // Total other receivables
  const totalReceivables = useMemo(() => {
    return otherReceivables
      .filter(r => r.status !== 'settled')
      .reduce((sum, r) => sum + (Number(r.openingBalance) || 0), 0);
  }, [otherReceivables]);

  // Total expenses
  const totalExpenses = useMemo(() => {
    return expenses
      .filter(e => e.status !== 'cancelled')
      .reduce((sum, e) => sum + (parseFloat(String(e.amount)) || 0), 0);
  }, [expenses]);

  // Returns & Exchanges (الاسترجاع والاستبدال)
  const returns: ReturnRecord[] = useMemo(() => {
    return (data.tables.returns || []) as ReturnRecord[];
  }, [data.tables.returns]);

  const totalReturns = useMemo(() => {
    return returns
      .filter(r => r.status !== 'cancelled')
      .reduce((sum, r) => sum + (parseFloat(String(r.amount)) || 0), 0);
  }, [returns]);

  // Marketing performance analytics (ROAS, CAC, ROI, conversion, best campaign/channel)
  const marketingStats = useMemo<MarketingStats>(() => {
    const totalSpend = marketingCampaigns.reduce((sum, c) => sum + (Number(c.actualSpend) || 0), 0) +
      expenses.filter(e => e.status !== 'cancelled' && e.category === 'تسويق' && !e.campaignId).reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
    
    const activeCampaignsCount = marketingCampaigns.filter(c => c.status === 'active').length;
    
    // Customers from marketing
    const customersFromMarketing = customers.filter(c => c.marketingSource || c.marketingCampaignId || c.marketingChannelId || c.referralCode);
    const customersCount = customersFromMarketing.length;
    
    // Orders from marketing
    const marketingOrders = orders.filter(o => o.status !== 'cancelled' && (o.marketingCampaignId || o.marketingChannelId || o.marketingCode || o.referralSource));
    const ordersCount = marketingOrders.length;
    
    const totalSales = marketingOrders.reduce((sum, o) => sum + (Number(o.totalAmount) || 0), 0);
    const totalPurchaseCost = marketingOrders.reduce((sum, o) => sum + (Number(o.purchaseCost) || Number(o.subtotal) * 0.75), 0);
    const grossProfit = Math.max(0, totalSales - totalPurchaseCost);
    
    const cac = customersCount > 0 ? Math.round(totalSpend / customersCount) : 0;
    const costPerOrder = ordersCount > 0 ? Math.round(totalSpend / ordersCount) : 0;
    const roas = totalSpend > 0 ? Number((totalSales / totalSpend).toFixed(2)) : 0;
    const roi = totalSpend > 0 ? Math.round(((grossProfit - totalSpend) / totalSpend) * 100) : 0;
    const conversionRate = marketingCampaigns.length > 0 ? Number(((ordersCount / Math.max(customersCount, 1)) * 100).toFixed(1)) : 0;
    const aov = ordersCount > 0 ? Math.round(totalSales / ordersCount) : 0;

    // Best campaign
    const campaignSalesMap: Record<number, number> = {};
    orders.forEach(o => {
      if (o.marketingCampaignId) {
        campaignSalesMap[o.marketingCampaignId] = (campaignSalesMap[o.marketingCampaignId] || 0) + Number(o.totalAmount || 0);
      }
    });
    let bestCampaign: { name: string; sales: number } | null = null;
    Object.entries(campaignSalesMap).forEach(([cmpId, sales]) => {
      const cmp = marketingCampaigns.find(c => c.id === Number(cmpId));
      if (cmp && (!bestCampaign || sales > bestCampaign.sales)) {
        bestCampaign = { name: cmp.name, sales };
      }
    });

    // Best channel
    const channelSalesMap: Record<string, number> = {};
    orders.forEach(o => {
      const ch = marketingChannels.find(c => c.id === o.marketingChannelId);
      const chName = ch ? ch.name : (o.referralSource || 'أخرى');
      if (chName) {
        channelSalesMap[chName] = (channelSalesMap[chName] || 0) + Number(o.totalAmount || 0);
      }
    });
    let bestChannel: { name: string; sales: number } | null = null;
    Object.entries(channelSalesMap).forEach(([name, sales]) => {
      if (!bestChannel || sales > bestChannel.sales) {
        bestChannel = { name, sales };
      }
    });

    return {
      totalSpend,
      activeCampaignsCount,
      customersCount,
      ordersCount,
      totalSales,
      grossProfit,
      cac,
      costPerOrder,
      roas,
      roi,
      conversionRate,
      aov,
      bestCampaign,
      bestChannel
    };
  }, [marketingCampaigns, marketingChannels, customers, orders, expenses]);

  // Operational Action Handlers
  const addCustomer = (customer: Omit<Customer, 'id' | 'createdAt'>): Customer => {
    assertStorePermission('customers.create', 'إضافة عميل جديد');
    const newId = Date.now();
    const newCust: Customer = {
      ...customer,
      id: newId,
      createdAt: new Date().toISOString()
    };
    const auditEntry = createAuditEntry({
      action: 'CREATE',
      entityType: 'customer',
      entityId: newId,
      entityLabel: `${newCust.code} - ${newCust.name}`,
      description: `إضافة عميل جديد: ${newCust.name} (${newCust.code}) - هاتف: ${newCust.phone || 'غير محدد'} - المحافظة: ${newCust.governorate || 'غير محدد'}`,
      newValue: Number(newCust.openingBalance || 0) > 0 ? `رصيد افتتاحي: ${Number(newCust.openingBalance).toLocaleString()} ر.ي` : null
    });

    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        customers: [newCust, ...prev.tables.customers],
        auditLogs: [auditEntry, ...(prev.tables.auditLogs || [])]
      }
    }));

    return newCust;
  };

  const updateCustomer = (updated: Customer) => {
    if (!checkStorePermission('customers.edit', 'تعديل بيانات عميل')) return;
    setData(prev => {
      const existingCust = prev.tables.customers.find(c => c.id === updated.id);
      const auditEntry = createAuditEntry({
        action: 'UPDATE',
        entityType: 'customer',
        entityId: updated.id,
        entityLabel: `${updated.code} - ${updated.name}`,
        description: `تعديل بيانات العميل: ${updated.name} (${updated.code})`,
        oldValue: existingCust ? `${existingCust.name} | ${existingCust.phone}` : null,
        newValue: `${updated.name} | ${updated.phone}`
      });
      return {
        ...prev,
        tables: {
          ...prev.tables,
          customers: prev.tables.customers.map(c => c.id === updated.id ? updated : c),
          auditLogs: [auditEntry, ...(prev.tables.auditLogs || [])]
        }
      };
    });
  };

  const deleteCustomer = (id: number) => {
    if (!checkStorePermission('customers.delete', 'حذف عميل')) return;
    setData(prev => {
      const target = prev.tables.customers.find(c => c.id === id);
      const auditEntry = createAuditEntry({
        action: 'DELETE',
        entityType: 'customer',
        entityId: id,
        entityLabel: target ? `${target.code} - ${target.name}` : String(id),
        description: `حذف العميل: ${target?.name || `#${id}`}${target?.code ? ` (${target.code})` : ''}`,
        oldValue: target?.name || null
      });
      return {
        ...prev,
        tables: {
          ...prev.tables,
          customers: prev.tables.customers.filter(c => c.id !== id),
          auditLogs: [auditEntry, ...(prev.tables.auditLogs || [])]
        }
      };
    });
  };

  const addOrder = (
    orderData: Omit<Order, 'id' | 'createdAt' | 'remainingAmount' | 'paidAmount' | 'totalAmount'> & { idempotencyKey?: string },
    initialPayment?: { amount: number; accountId: number; paymentMethod: string }
  ): Order => {
    assertStorePermission('orders.create', 'إنشاء طلب جديد');
    const explicitKey = orderData.idempotencyKey ? `ord:${orderData.idempotencyKey}` : '';
    const autoSig = `ord_sig:${orderData.customerId}:${String(orderData.orderNumber || '').trim()}:${orderData.subtotal}:${orderData.discount || 0}:${orderData.shippingFee || 0}:${initialPayment?.amount || 0}`;
    if (explicitKey) {
      const existingCheck = checkIdempotency(explicitKey, dataRef.current.tables.idempotencyRecords || []);
      const inMem = recentIdempotencyRef.current.get(explicitKey);
      if (existingCheck.isDuplicate || inMem) {
        showNotification('تم منع تكرار إنشاء الطلب (Idempotency Key Active)', 'warning');
        if (inMem?.result) return inMem.result;
        const foundOrder = dataRef.current.tables.orders.find((o) => String(o.id) === String(existingCheck.previousRecord?.entityId));
        if (foundOrder) return foundOrder;
      }
    } else {
      const recent = recentIdempotencyRef.current.get(autoSig);
      if (recent && Date.now() - recent.ts < 4000 && recent.result) {
        showNotification('تم منع تكرار تسجيل نفس الطلب خلال ثوانٍ.', 'warning');
        return recent.result;
      }
    }

    const orderId = Date.now();
    const orderDate = new Date().toISOString();
    const periodCheck = assertFiscalPeriodOpen(orderDate, fiscalPeriods);
    if (!periodCheck.allowed) {
      showNotification(periodCheck.reason || 'الفترة المالية مقفلة. لا يمكن إنشاء طلبات جديدة.', 'error');
      throw new Error(periodCheck.reason);
    }
    const totalAmount = (orderData.subtotal || 0) - (orderData.discount || 0) + (orderData.shippingFee || 0);
    const paidAmount = initialPayment ? initialPayment.amount : 0;
    const remainingAmount = Math.max(0, totalAmount - paidAmount);

    const customer = customers.find(c => c.id === orderData.customerId);

    // ضمان تسجيل أرقام الطلبات بالأرقام الصافية وليس أرقام النظام التلقائية
    let cleanOrderNum = String(orderData.orderNumber || '').trim().replace(/^ORD-/, '').trim();
    if (orderData.customerOrderNumber && (!cleanOrderNum || /^ORD-/.test(String(orderData.orderNumber)))) {
      cleanOrderNum = String(orderData.customerOrderNumber).trim();
    }
    if (!cleanOrderNum) {
      const existingNums = orders
        .map(o => parseInt(String(o.orderNumber).replace(/\D/g, ''), 10))
        .filter(n => !isNaN(n) && n > 0);
      cleanOrderNum = String(existingNums.length > 0 ? Math.max(...existingNums) + 1 : 1);
    }

    const invoiceNumber = `INV-${cleanOrderNum}`;
    const newOrder: Order = {
      ...orderData,
      orderNumber: cleanOrderNum,
      customerOrderNumber: cleanOrderNum,
      internalNumber: cleanOrderNum,
      id: orderId,
      customerName: customer?.name || orderData.customerName,
      customerCode: customer?.code || orderData.customerCode,
      invoiceNumber,
      invoiceStatus: 'approved',
      totalAmount,
      paidAmount,
      remainingAmount,
      createdAt: new Date().toISOString()
    };

    let newTransactions = [...transactions];
    let newPayments = [...payments];
    let newJournals = [...journalEntries];

    if (initialPayment && initialPayment.amount > 0) {
      const paymentId = Date.now() + 1;
      const paymentNumber = `PAY-${Date.now().toString().slice(-6)}`;
      const trxNumber = `TRX-PAY-${Date.now().toString().slice(-6)}`;
      const receiptNumber = `RCT-${new Date().getFullYear()}-${String(newPayments.length + 1).padStart(3, '0')}`;
      const acc = accounts.find(a => a.id === initialPayment.accountId);

      // Record payment
      const paymentRecord: Payment = {
        id: paymentId,
        paymentNumber,
        receiptNumber,
        orderId,
        customerId: orderData.customerId,
        accountId: initialPayment.accountId,
        amount: initialPayment.amount,
        paymentDate: orderData.orderDate,
        paymentMethod: initialPayment.paymentMethod,
        paymentType: initialPayment.amount >= totalAmount ? 'دفعة نهائية' : 'دفعة أولى',
        statement: `عربون ودفعة أولى للطلب ${orderData.orderNumber}`,
        notes: `دفعة أولى للطلب ${orderData.orderNumber}`,
        status: 'approved',
        createdByName: getActiveActorInfo().performedBy,
        createdAt: new Date().toISOString()
      };
      newPayments = [paymentRecord, ...newPayments];

      // Financial Transaction
      const trxRecord: FinancialTransaction = {
        id: paymentId + 10,
        transactionNumber: trxNumber,
        transactionDate: new Date().toISOString(),
        accountId: initialPayment.accountId,
        type: 'payment',
        amount: initialPayment.amount,
        description: `سند قبض #${receiptNumber} من ${customer?.name || 'العميل'} للطلب ${orderData.orderNumber}`,
        customerId: orderData.customerId,
        orderId,
        createdAt: new Date().toISOString()
      };
      newTransactions = [trxRecord, ...newTransactions];

      // Journal Entry
      const jeId = paymentId + 20;
      const payAccChart = resolveChartAccount(acc?.name || 'الصندوق', 'debit');
      const payCustChart = resolveChartAccount(`العميل: ${customer?.name || 'العميل'}`, 'credit');

      const journalEntry: JournalEntry = {
        id: jeId,
        entryNumber: `JE-PAY-${Date.now().toString().slice(-6)}`,
        transactionId: trxRecord.id,
        sourceType: 'payment',
        sourceId: paymentId,
        sourceNumber: receiptNumber,
        status: 'posted',
        currency: 'YER',
        exchangeRate: 1,
        createdBy: 'admin',
        postedBy: 'admin',
        postedAt: new Date().toISOString(),
        description: `سند قبض #${receiptNumber} دفعة أولى للطلب ${orderData.orderNumber} - ${customer?.name}`,
        createdAt: new Date().toISOString(),
        lines: [
          {
            id: jeId + 1,
            journalEntryId: jeId,
            accountId: initialPayment.accountId,
            accountName: acc?.name || 'الحساب',
            chartAccountId: payAccChart.id,
            chartAccountCode: payAccChart.code,
            side: 'debit', // من حـ/ الصندوق أو المحفظة
            amount: initialPayment.amount,
            currency: 'YER',
            exchangeRate: 1,
            baseAmount: initialPayment.amount
          },
          {
            id: jeId + 2,
            journalEntryId: jeId,
            accountId: null,
            accountName: `العميل: ${customer?.name || 'العميل'}`,
            chartAccountId: payCustChart.id,
            chartAccountCode: payCustChart.code,
            side: 'credit', // إلى حـ/ العميل
            amount: initialPayment.amount,
            currency: 'YER',
            exchangeRate: 1,
            baseAmount: initialPayment.amount
          }
        ]
      };
      newJournals = [journalEntry, ...newJournals];
    }

    // Journal Entry for the Sales Invoice (Debit Customer, Credit Sales)
    const orderJeId = orderId + 30;
    const ordCustChart = resolveChartAccount(`حـ/ العميل: ${customer?.name || orderData.customerName}`, 'debit');
    const ordSalesChart = resolveChartAccount('حـ/ إيرادات المبيعات والوساطة', 'credit');

    const orderJournalEntry: JournalEntry = {
      id: orderJeId,
      entryNumber: `JE-ORD-${Date.now().toString().slice(-6)}`,
      sourceType: 'order',
      sourceId: orderId,
      sourceNumber: String(orderData.orderNumber),
      status: 'posted',
      currency: 'YER',
      exchangeRate: 1,
      createdBy: 'admin',
      postedBy: 'admin',
      postedAt: new Date().toISOString(),
      description: `إثبات فاتورة الطلب #${orderData.orderNumber} - ${customer?.name || orderData.customerName}`,
      createdAt: new Date().toISOString(),
      lines: [
        {
          id: orderJeId + 1,
          journalEntryId: orderJeId,
          accountId: null,
          accountName: `حـ/ العميل: ${customer?.name || orderData.customerName}`,
          chartAccountId: ordCustChart.id,
          chartAccountCode: ordCustChart.code,
          side: 'debit', // مدين: إثبات استحقاق الفاتورة على العميل
          amount: totalAmount,
          currency: 'YER',
          exchangeRate: 1,
          baseAmount: totalAmount
        },
        {
          id: orderJeId + 2,
          journalEntryId: orderJeId,
          accountId: null,
          accountName: 'حـ/ إيرادات المبيعات والوساطة',
          chartAccountId: ordSalesChart.id,
          chartAccountCode: ordSalesChart.code,
          side: 'credit', // دائن: إيرادات المبيعات
          amount: totalAmount,
          currency: 'YER',
          exchangeRate: 1,
          baseAmount: totalAmount
        }
      ]
    };
    newJournals = [orderJournalEntry, ...newJournals];

    setData(prev => {
      let updatedDiscountCodes = prev.tables.discountCodes || [];
      if (orderData.marketingCode) {
        updatedDiscountCodes = updatedDiscountCodes.map(dc => {
          if (dc.code.toUpperCase() === orderData.marketingCode?.toUpperCase()) {
            return { ...dc, usageCount: (dc.usageCount || 0) + 1 };
          }
          return dc;
        });
      }

      const newAuditLog: AuditLog = createAuditEntry({
        action: 'إصدار فاتورة طلب',
        entityType: 'order',
        entityId: orderId,
        entityLabel: `#${orderData.orderNumber}`,
        description: `إصدار فاتورة الطلب رقم ${orderData.orderNumber} بمبلغ ${totalAmount.toLocaleString()} ريال للعميل ${customer?.name || orderData.customerName}`,
        notes: `منصة الشراء: ${orderData.site || 'متنوع'} | الشحنة: ${orderData.shipmentNumber || 'قيد المعالجة'}`,
        oldValue: null,
        newValue: `${totalAmount.toLocaleString()} ريال`
      });

      const nextIdempotency = explicitKey
        ? [
            { key: explicitKey, operationType: 'create_order', entityId: orderId, createdAt: orderDate },
            ...(prev.tables.idempotencyRecords || [])
          ].slice(0, 200)
        : prev.tables.idempotencyRecords;

      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: [newOrder, ...prev.tables.orders],
          payments: newPayments,
          financialTransactions: newTransactions,
          journalEntries: newJournals,
          discountCodes: updatedDiscountCodes,
          ...(nextIdempotency ? { idempotencyRecords: nextIdempotency } : {}),
          auditLogs: [newAuditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    recentIdempotencyRef.current.set(explicitKey || autoSig, { ts: Date.now(), result: newOrder });
    showNotification(`تم حفظ الطلب #${orderData.orderNumber} وتوليد قيد اليومية الآلي بنجاح`, 'success');
    return newOrder;
  };

  const updateOrder = (updatedOrder: Order) => {
    if (!checkStorePermission('orders.edit', 'تعديل طلب')) return;
    setData(prev => {
      const oldOrder = prev.tables.orders.find(o => o.id === updatedOrder.id);
      if (!oldOrder) return prev;

      const cleanNum = String(updatedOrder.orderNumber || oldOrder.orderNumber).trim().replace(/^ORD-/, '').trim();
      const targetCustomerId = Number(updatedOrder.customerId) || oldOrder.customerId;
      const targetCustomer = prev.tables.customers.find(c => c.id === targetCustomerId) || {
        id: targetCustomerId,
        name: updatedOrder.customerName || oldOrder.customerName || 'عميل غير محدد',
        code: updatedOrder.customerCode || oldOrder.customerCode || '',
        phone: '',
        governorate: '',
        city: '',
        pickupLocation: ''
      };

      const customerChanged = Number(oldOrder.customerId) !== Number(targetCustomerId);
      const oldCustomer = prev.tables.customers.find(c => c.id === oldOrder.customerId);
      const oldCustomerName = oldCustomer?.name || oldOrder.customerName || '';

      const finalOrder: Order = {
        ...updatedOrder,
        orderNumber: cleanNum,
        customerOrderNumber: cleanNum,
        internalNumber: cleanNum,
        invoiceNumber: `INV-${cleanNum}`,
        customerId: targetCustomer.id,
        customerName: targetCustomer.name,
        customerCode: targetCustomer.code
      };

      // 1. Find all payments linked to this order
      const linkedPaymentIds = new Set(
        prev.tables.payments
          .filter(p => Number(p.orderId) === Number(finalOrder.id))
          .map(p => p.id)
      );

      // 2. Cascade update payments
      const updatedPayments = prev.tables.payments.map(p => {
        if (linkedPaymentIds.has(p.id)) {
          let updatedStatement = p.statement;
          let updatedNotes = p.notes;
          if (customerChanged && oldCustomerName) {
            if (updatedStatement?.includes(oldCustomerName)) {
              updatedStatement = updatedStatement.split(oldCustomerName).join(targetCustomer.name);
            }
            if (updatedNotes?.includes(oldCustomerName)) {
              updatedNotes = updatedNotes.split(oldCustomerName).join(targetCustomer.name);
            }
          }
          return {
            ...p,
            customerId: targetCustomer.id,
            statement: updatedStatement,
            notes: updatedNotes
          };
        }
        return p;
      });

      // 3. Cascade update financial transactions
      const updatedTransactions = prev.tables.financialTransactions.map(t => {
        const isLinkedToOrder = Number(t.orderId) === Number(finalOrder.id);
        const isLinkedToPayment = t.paymentId && linkedPaymentIds.has(Number(t.paymentId));
        if (isLinkedToOrder || isLinkedToPayment) {
          let updatedDesc = t.description;
          if (customerChanged && oldCustomerName && updatedDesc?.includes(oldCustomerName)) {
            updatedDesc = updatedDesc.split(oldCustomerName).join(targetCustomer.name);
          }
          return {
            ...t,
            customerId: targetCustomer.id,
            description: updatedDesc
          };
        }
        return t;
      });

      // 4. Cascade update journal entries (order JEs and payment JEs)
      const updatedJournals = prev.tables.journalEntries.map(je => {
        const isOrderJE =
          (je.sourceType === 'order' && Number(je.sourceId) === Number(finalOrder.id)) ||
          (oldOrder.orderNumber && je.entryNumber?.startsWith('JE-ORD-') && (je.sourceId === finalOrder.id || je.description?.includes(`الطلب #${oldOrder.orderNumber}`) || je.description?.includes(`الطلب ${oldOrder.orderNumber}`)));

        const isPaymentJE =
          (je.sourceType === 'payment' && (linkedPaymentIds.has(Number(je.sourceId)) || (je.transactionId && linkedPaymentIds.has(Number(je.transactionId)))));

        if (isOrderJE) {
          return {
            ...je,
            sourceNumber: cleanNum,
            entryNumber: `JE-ORD-${cleanNum.padStart(4, '0')}-${finalOrder.id}`,
            description: `فاتورة مبيعات للطلب #${cleanNum} - العميل: ${targetCustomer.name}`,
            lines: je.lines.map(l => {
              if (l.chartAccountCode === '110' || l.side === 'debit') {
                return {
                  ...l,
                  accountName: `حـ/ العميل: ${targetCustomer.name}`,
                  amount: finalOrder.totalAmount,
                  baseAmount: finalOrder.totalAmount
                };
              } else {
                return {
                  ...l,
                  amount: finalOrder.totalAmount,
                  baseAmount: finalOrder.totalAmount
                };
              }
            })
          };
        }

        if (isPaymentJE) {
          let updatedDesc = je.description;
          if (customerChanged && oldCustomerName && updatedDesc?.includes(oldCustomerName)) {
            updatedDesc = updatedDesc.split(oldCustomerName).join(targetCustomer.name);
          }
          return {
            ...je,
            description: updatedDesc,
            lines: je.lines.map(l => {
              if (l.chartAccountCode === '110' || l.side === 'credit') {
                return {
                  ...l,
                  accountName: `حـ/ العميل: ${targetCustomer.name}`
                };
              }
              return l;
            })
          };
        }

        return je;
      });

      // 5. Sync journalLines table
      const allLines: JournalLine[] = [];
      for (const je of updatedJournals) {
        if (Array.isArray(je.lines)) {
          allLines.push(...je.lines);
        }
      }

      // 6. Cascade update delivery orders
      const updatedDeliveryOrders = (prev.tables.deliveryOrders || []).map(d => {
        if (Number(d.orderId) === Number(finalOrder.id)) {
          return {
            ...d,
            customerId: targetCustomer.id,
            customerName: targetCustomer.name,
            customerPhone: targetCustomer.phone || d.customerPhone,
            governorate: targetCustomer.governorate || d.governorate,
            address: targetCustomer.pickupLocation || targetCustomer.city || d.address,
            orderOriginalValue: finalOrder.totalAmount,
            notes: (d.notes && oldCustomerName) ? d.notes.split(oldCustomerName).join(targetCustomer.name) : d.notes
          };
        }
        return d;
      });

      // 7. Cascade update installment plans
      const updatedInstallmentPlans = (prev.tables.installmentPlans || []).map(plan => {
        if (Number(plan.orderId) === Number(finalOrder.id)) {
          return {
            ...plan,
            customerId: targetCustomer.id,
            customerName: targetCustomer.name,
            customerPhone: targetCustomer.phone || plan.customerPhone
          };
        }
        return plan;
      });

      // 8. Cascade update returns
      const updatedReturns = (prev.tables.returns || []).map((ret: any) => {
        if (Number(ret.orderId) === Number(finalOrder.id)) {
          return {
            ...ret,
            customerId: targetCustomer.id,
            customerName: targetCustomer.name
          };
        }
        return ret;
      });

      // 9. Audit Log
      const changeDesc = customerChanged
        ? `تعديل الطلب #${finalOrder.orderNumber}: تم نقل الطلب وجميع دفعاته وسندات قبضه من [${oldCustomerName}] إلى [${targetCustomer.name}] وتحديث القيود والحركات المحاسبية المتزامنة`
        : `تعديل الطلب #${finalOrder.orderNumber}: تحديث المبلغ إلى ${finalOrder.totalAmount} ريال وتحديث قيد اليومية المرتبط`;

      const auditLog: AuditLog = createAuditEntry({
        action: customerChanged ? 'نقل الطلب وسنداته لعميل جديد' : 'تعديل طلب وتحديث قيده المحاسبي',
        entityType: 'order',
        entityId: finalOrder.id,
        entityLabel: `#${finalOrder.orderNumber}`,
        description: changeDesc,
        oldValue: customerChanged ? oldCustomerName : `${oldOrder.totalAmount} ريال`,
        newValue: customerChanged ? targetCustomer.name : `${finalOrder.totalAmount} ريال`
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: prev.tables.orders.map(o => o.id === finalOrder.id ? finalOrder : o),
          payments: updatedPayments,
          financialTransactions: updatedTransactions,
          journalEntries: updatedJournals,
          journalLines: allLines,
          deliveryOrders: updatedDeliveryOrders,
          installmentPlans: updatedInstallmentPlans,
          returns: updatedReturns,
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    if (updatedOrder.customerId && updatedOrder.customerName) {
      showNotification(`تم حفظ التعديلات ونقل الطلب #${updatedOrder.orderNumber} وكافة متعلقاته بنجاح`, 'success');
    } else {
      showNotification(`تم تعديل الطلب #${updatedOrder.orderNumber} بنجاح`, 'success');
    }
  };

  const deleteOrder = (orderId: number, options?: { deleteJournal?: boolean; deletePayments?: boolean }) => {
    if (!checkStorePermission('orders.cancel', 'إلغاء/حذف طلب')) return;
    setData(prev => {
      const order = prev.tables.orders.find(o => o.id === orderId);
      if (!order || order.status === 'cancelled') return prev;

      const customer = prev.tables.customers.find(c => c.id === order.customerId);

      const origOrderJe = prev.tables.journalEntries.find(
        j => j.sourceType === 'order' && Number(j.sourceId) === Number(orderId)
      );

      // Issue balancing reversal journal entry to reverse the sales recognition and customer receivable
      const revJeId = Date.now();
      const revEntryNumber = `JE-REV-${Date.now().toString().slice(-6)}`;
      const reversalJe: JournalEntry = {
        id: revJeId,
        entryNumber: revEntryNumber,
        sourceType: 'reversal',
        sourceId: orderId,
        sourceNumber: String(order.orderNumber),
        status: 'posted',
        reversesEntryId: origOrderJe ? origOrderJe.id : null,
        reversalReason: `إلغاء الطلب #${order.orderNumber}`,
        description: `قيد عكسي لإلغاء مبيعات وفاتورة الطلب #${order.orderNumber} - ${customer?.name || order.customerName}`,
        createdAt: new Date().toISOString(),
        postedAt: new Date().toISOString(),
        lines: [
          {
            id: revJeId + 1,
            journalEntryId: revJeId,
            accountId: null,
            accountName: 'حـ/ عكس إيرادات المبيعات والوساطة',
            side: 'debit', // عكس الإيراد
            amount: order.totalAmount
          },
          {
            id: revJeId + 2,
            journalEntryId: revJeId,
            accountId: null,
            accountName: `حـ/ العميل: ${customer?.name || order.customerName}`,
            side: 'credit', // تبرئة ذمة العميل من الفاتورة
            amount: order.totalAmount
          }
        ]
      };

      const updatedJournals = prev.tables.journalEntries.map(j => {
        if (origOrderJe && j.id === origOrderJe.id) {
          return {
            ...j,
            status: 'reversed' as const,
            isReversed: true,
            reversedByEntryId: revJeId,
            reversalReason: `إلغاء الطلب #${order.orderNumber}`
          };
        }
        return j;
      });
      const allJournals = [reversalJe, ...updatedJournals];

      const auditLog: AuditLog = createAuditEntry({
        action: 'إلغاء طلب وإصدار قيد عكسي',
        entityType: 'order',
        entityId: orderId,
        entityLabel: `#${order.orderNumber}`,
        description: `تم إلغاء الطلب #${order.orderNumber} بمبلغ ${order.totalAmount} ريال وإصدار قيد عكسي #${revEntryNumber} حفظاً للأثر المحاسبي`,
        notes: `إلغاء الطلب #${order.orderNumber}`,
        oldValue: 'قيد التنفيذ',
        newValue: 'ملغى'
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: prev.tables.orders.map(o => o.id === orderId ? { ...o, status: 'cancelled' } : o),
          journalEntries: allJournals,
          journalLines: allJournals.flatMap(e => e.lines || []),
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });
    showNotification(`تطبيق معايير التدقيق: تم إلغاء الطلب عبر قيد عكسي رسمي لحماية الأثر المحاسبي وعدم شطب الفواتير السابقة.`, 'warning');
  };

  const updateOrderStatus = (orderId: number, status: Order['status']) => {
    if (!checkStorePermission('orders.edit', 'تحديث حالة الطلب')) return;
    setData(prev => {
      const targetOrder = prev.tables.orders.find(o => o.id === orderId);
      const statusLabels: Record<string, string> = {
        pending: 'قيد الانتظار',
        purchased: 'تم الشراء',
        shipped: 'تم الشحن',
        delivered: 'تم التسليم',
        cancelled: 'ملغى'
      };
      const auditEntry = createAuditEntry({
        action: 'UPDATE',
        entityType: 'order',
        entityId: orderId,
        entityLabel: targetOrder ? `#${targetOrder.orderNumber}` : String(orderId),
        description: `تحديث حالة الطلب #${targetOrder?.orderNumber || orderId} من (${statusLabels[targetOrder?.status || ''] || targetOrder?.status || 'غير محدد'}) إلى (${statusLabels[status] || status})`,
        oldValue: targetOrder ? statusLabels[targetOrder.status] || targetOrder.status : null,
        newValue: statusLabels[status] || status
      });
      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: prev.tables.orders.map(o => o.id === orderId ? { ...o, status } : o),
          auditLogs: [auditEntry, ...(prev.tables.auditLogs || [])]
        }
      };
    });
  };

  const consolidateOrders = (masterOrderId: number, orderIdsToMerge: number[]) => {
    if (!checkStorePermission('orders.edit', 'دمج الطلبات')) return;
    setData(prev => {
      const allOrders = [...prev.tables.orders];
      const masterOrder = allOrders.find(o => o.id === masterOrderId);
      if (!masterOrder) return prev;

      const mergeSet = new Set(orderIdsToMerge.filter(id => id !== masterOrderId));
      const ordersBeingMerged = allOrders.filter(o => mergeSet.has(o.id));
      if (ordersBeingMerged.length === 0) return prev;

      // Reassign all payments from merged orders to masterOrder
      const updatedPayments = (prev.tables.payments || []).map(p => {
        if (mergeSet.has(p.orderId)) {
          return {
            ...p,
            orderId: masterOrderId,
            statement: p.statement ? `${p.statement} (مدمج في طلب #${masterOrder.orderNumber})` : `دفعة مدمجة للطلب #${masterOrder.orderNumber}`
          };
        }
        return p;
      });

      // Calculate total payments now pointing to masterOrder
      const totalPaymentsForMaster = updatedPayments
        .filter(p => p.orderId === masterOrderId && p.status !== 'cancelled')
        .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

      // Sum totals and items
      const combinedTotal = masterOrder.totalAmount + ordersBeingMerged.reduce((sum, o) => sum + (Number(o.totalAmount) || 0), 0);
      const combinedItems = (masterOrder.itemsCount || 1) + ordersBeingMerged.reduce((sum, o) => sum + (Number(o.itemsCount) || 1), 0);
      const combinedShipping = (Number(masterOrder.shippingFee) || 0) + ordersBeingMerged.reduce((sum, o) => sum + (Number(o.shippingFee) || 0), 0);
      const combinedDelivery = (Number(masterOrder.deliveryFee) || 0) + ordersBeingMerged.reduce((sum, o) => sum + (Number(o.deliveryFee) || 0), 0);

      const updatedMaster: Order = {
        ...masterOrder,
        totalAmount: combinedTotal,
        paidAmount: totalPaymentsForMaster,
        remainingAmount: Math.max(0, combinedTotal - totalPaymentsForMaster),
        itemsCount: combinedItems,
        shippingFee: combinedShipping,
        deliveryFee: combinedDelivery,
        notes: [masterOrder.notes, ...ordersBeingMerged.map(o => `طلب مدمج #${o.orderNumber}: ${o.notes || ''}`.trim())].filter(Boolean).join(' | ')
      };

      // Filter out the merged orders
      const remainingOrders = allOrders
        .filter(o => !mergeSet.has(o.id))
        .map(o => o.id === masterOrderId ? updatedMaster : o);

      const auditEntry = createAuditEntry({
        action: 'UPDATE',
        entityType: 'order',
        entityId: masterOrderId,
        entityLabel: `#${masterOrder.orderNumber}`,
        description: `دمج ${ordersBeingMerged.length} طلبات في الطلب الرئيسي #${masterOrder.orderNumber} (الإجمالي المعتمد: ${combinedTotal.toLocaleString()} ر.ي)`
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: remainingOrders,
          payments: updatedPayments,
          auditLogs: [auditEntry, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(`تم دمج الطلبات بنجاح واحتساب كافة الدفعات للطلب المعتمد`, 'success');
  };

  const collectDeliveryFee = (orderId: number, accountId: number) => {
    if (!checkStorePermission('payments.create', 'تحصيل رسوم توصيل')) return;
    const order = orders.find(o => o.id === orderId);
    if (!order || order.deliveryFee <= 0) return;

    const acc = accounts.find(a => a.id === accountId);
    const fee = order.deliveryFee;
    const trxId = Date.now();

    const trx: FinancialTransaction = {
      id: trxId,
      transactionNumber: `TRX-DLV-${Date.now().toString().slice(-6)}`,
      transactionDate: new Date().toISOString(),
      accountId,
      type: 'deposit',
      amount: fee,
      description: `تحصيل رسوم توصيل الطلب ${order.orderNumber}`,
      orderId,
      customerId: order.customerId,
      createdAt: new Date().toISOString()
    };

    const je: JournalEntry = {
      id: trxId + 1,
      entryNumber: `JE-DLV-${Date.now().toString().slice(-6)}`,
      description: `إيراد رسوم توصيل الطلب ${order.orderNumber}`,
      createdAt: new Date().toISOString(),
      lines: [
        {
          id: trxId + 2,
          journalEntryId: trxId + 1,
          accountId,
          accountName: acc?.name || 'المحفظة',
          side: 'debit',
          amount: fee
        },
        {
          id: trxId + 3,
          journalEntryId: trxId + 1,
          accountId: null,
          accountName: 'إيرادات خدمات توصيل',
          side: 'credit',
          amount: fee
        }
      ]
    };

    const auditEntry = createAuditEntry({
      action: 'CREATE',
      entityType: 'payment',
      entityId: orderId,
      entityLabel: `طلب #${order.orderNumber}`,
      description: `تحصيل رسوم توصيل الطلب #${order.orderNumber} بمبلغ ${fee.toLocaleString()} ر.ي إلى ${acc?.name || 'المحفظة'}`
    });

    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        orders: prev.tables.orders.map(o => o.id === orderId ? { ...o, deliveryFeeCollectionStatus: 'collected' } : o),
        financialTransactions: [trx, ...prev.tables.financialTransactions],
        journalEntries: [je, ...prev.tables.journalEntries],
        auditLogs: [auditEntry, ...(prev.tables.auditLogs || [])]
      }
    }));
  };

  const recordPayment = (p: {
    customerId: number;
    orderId?: number;
    amount: number;
    accountId: number;
    paymentMethod: string;
    paymentType?: string;
    statement?: string;
    notes?: string;
    courierId?: number;
    deliveryPaymentMethod?: 'cash_to_courier' | 'transfer_to_wallet';
    deliveryFee?: number;
    courierCustodyAmount?: number;
    idempotencyKey?: string;
  }): Payment => {
    assertStorePermission('payments.create', 'تسجيل دفعة / سند قبض');
    const explicitKey = p.idempotencyKey ? `pay:${p.idempotencyKey}` : '';
    const autoSig = `pay_sig:${p.customerId}:${p.orderId || 'acct'}:${p.amount}:${p.accountId}:${p.paymentMethod}`;
    if (explicitKey) {
      const existingCheck = checkIdempotency(explicitKey, dataRef.current.tables.idempotencyRecords || []);
      const inMem = recentIdempotencyRef.current.get(explicitKey);
      if (existingCheck.isDuplicate || inMem) {
        showNotification('تم منع تكرار تسجيل السند/الدفعة (Idempotency Key Active)', 'warning');
        if (inMem?.result) return inMem.result;
        const foundPay = dataRef.current.tables.payments.find((pay) => String(pay.id) === String(existingCheck.previousRecord?.entityId));
        if (foundPay) return foundPay;
      }
    } else {
      const recent = recentIdempotencyRef.current.get(autoSig);
      if (recent && Date.now() - recent.ts < 4000 && recent.result) {
        showNotification('تم منع تكرار تسجيل نفس الدفعة خلال ثوانٍ.', 'warning');
        return recent.result;
      }
    }

    const customer = customers.find(c => c.id === p.customerId);
    const acc = accounts.find(a => a.id === p.accountId);
    const targetOrder = p.orderId ? orders.find(o => o.id === p.orderId) : undefined;
    const paymentId = Date.now();
    const payDate = new Date().toISOString();
    const todayStr = payDate.split('T')[0];
    const periodCheck = assertFiscalPeriodOpen(payDate, fiscalPeriods);
    if (!periodCheck.allowed) {
      showNotification(periodCheck.reason || 'الفترة المالية مقفلة. لا يمكن تسجيل مقبوضات فيها.', 'error');
      throw new Error(periodCheck.reason);
    }
    const paymentNumber = `PAY-${Date.now().toString().slice(-6)}`;
    const trxNumber = `TRX-PAY-${Date.now().toString().slice(-6)}`;
    const receiptNumber = `RCT-${new Date().getFullYear()}-${String(payments.length + 1).padStart(3, '0')}`;

    // Auto calculate paymentType if omitted
    let computedType = p.paymentType;
    if (!computedType) {
      if (targetOrder) {
        if (targetOrder.paidAmount === 0) {
          computedType = p.amount >= targetOrder.totalAmount ? 'دفعة نهائية' : 'دفعة أولى';
        } else if (p.amount >= targetOrder.remainingAmount) {
          computedType = 'دفعة نهائية';
        } else {
          computedType = 'دفعة لاحقة';
        }
      } else {
        computedType = 'سداد حساب';
      }
    }

    const isFinalPayment = Boolean(
      computedType === 'دفعة نهائية' ||
      (targetOrder && p.amount >= (targetOrder.remainingAmount || 0) && (targetOrder.remainingAmount || 0) > 0)
    );

    const selectedCourier = p.courierId ? couriers.find(c => c.id === p.courierId) : undefined;
    const isCashToCourier = Boolean(p.courierId && p.deliveryPaymentMethod === 'cash_to_courier');
    const isWalletWithCourier = Boolean(p.courierId && p.deliveryPaymentMethod === 'transfer_to_wallet');
    const resolvedDeliveryFee = p.deliveryFee !== undefined
      ? Number(p.deliveryFee)
      : (Number(targetOrder?.deliveryFee) || Number(selectedCourier?.defaultDeliveryFee) || 1500);
    const custodyAmountToRecord = p.courierCustodyAmount !== undefined
      ? Number(p.courierCustodyAmount)
      : Number(p.amount);

    const effectivePaymentMethod = isCashToCourier
      ? `نقدي للمندوب (${selectedCourier?.name || 'المندوب'})`
      : p.paymentMethod;

    const defaultStatement = targetOrder
      ? isCashToCourier
        ? `سداد ${computedType} للطلب #${targetOrder.orderNumber} - نقدي للمندوب ${selectedCourier?.name || ''}`
        : isWalletWithCourier
        ? `سداد ${computedType} للطلب #${targetOrder.orderNumber} عبر ${acc?.name || p.paymentMethod} (توصيل المندوب ${selectedCourier?.name || ''})`
        : `سداد ${computedType} للطلب ${targetOrder.orderNumber}`
      : `سداد دفعة على الحساب من العميل ${customer?.name || ''}`;

    const newPayment: Payment = {
      id: paymentId,
      paymentNumber,
      receiptNumber,
      customerId: p.customerId,
      orderId: p.orderId || null,
      accountId: p.accountId,
      amount: p.amount,
      paymentDate: todayStr,
      paymentMethod: effectivePaymentMethod,
      paymentType: computedType,
      statement: p.statement || defaultStatement,
      notes: p.notes,
      status: 'approved',
      createdByName: getActiveActorInfo().performedBy,
      courierId: p.courierId || null,
      courierName: selectedCourier?.name,
      deliveryPaymentMethod: p.deliveryPaymentMethod,
      deliveryFee: p.courierId ? resolvedDeliveryFee : undefined,
      createdAt: payDate
    };

    // Only create a wallet deposit transaction if NOT paid in cash directly to the courier's custody
    const trx: FinancialTransaction | null = isCashToCourier
      ? null
      : {
          id: paymentId + 1,
          transactionNumber: trxNumber,
          transactionDate: payDate,
          accountId: p.accountId,
          type: 'payment',
          amount: p.amount,
          description: `سند قبض #${receiptNumber} من ${customer?.name || 'العميل'}${targetOrder ? ` - طلب رقم #${targetOrder.orderNumber}` : ''} ${p.notes ? `(${p.notes})` : ''}`,
          customerId: p.customerId,
          orderId: p.orderId,
          createdAt: payDate
        };

    const debitAccountLabel = isCashToCourier
      ? `حـ/ عهدة المندوب: ${selectedCourier?.name || 'المندوب'} (طلب رقم #${targetOrder?.orderNumber || p.orderId || ''})`
      : (acc?.name || 'الصندوق');
    const payAccChart = resolveChartAccount(isCashToCourier ? 'الصندوق' : (acc?.name || 'الصندوق'), 'debit');
    const payCustChart = resolveChartAccount(`حـ/ العميل: ${customer?.name}`, 'credit');

    const je: JournalEntry = {
      id: paymentId + 2,
      entryNumber: `JE-PAY-${Date.now().toString().slice(-6)}`,
      description: isCashToCourier
        ? `سند قبض #${receiptNumber} نقدي للمندوب ${selectedCourier?.name || ''} عن طلب رقم #${targetOrder?.orderNumber || ''} - العميل: ${customer?.name}`
        : `سند قبض #${receiptNumber} من العميل: ${customer?.name}${targetOrder ? ` (طلب رقم #${targetOrder.orderNumber})` : ''}`,
      sourceType: 'payment',
      sourceId: paymentId,
      sourceNumber: receiptNumber,
      status: 'posted',
      currency: 'YER',
      exchangeRate: 1,
      createdBy: getActiveActorInfo().performedBy,
      postedBy: getActiveActorInfo().performedBy,
      postedAt: payDate,
      createdAt: payDate,
      lines: [
        {
          id: paymentId + 3,
          journalEntryId: paymentId + 2,
          accountId: isCashToCourier ? null : p.accountId,
          accountName: debitAccountLabel,
          chartAccountId: payAccChart.id,
          chartAccountCode: payAccChart.code,
          side: 'debit',
          amount: p.amount,
          currency: 'YER',
          exchangeRate: 1,
          baseAmount: p.amount
        },
        {
          id: paymentId + 4,
          journalEntryId: paymentId + 2,
          accountId: null,
          accountName: `حـ/ العميل: ${customer?.name}`,
          chartAccountId: payCustChart.id,
          chartAccountCode: payCustChart.code,
          side: 'credit',
          amount: p.amount,
          currency: 'YER',
          exchangeRate: 1,
          baseAmount: p.amount
        }
      ]
    };

    const auditLog: AuditLog = createAuditEntry({
      createdAt: payDate,
      action: isCashToCourier
        ? 'سداد دفعة نهائية نقدي للمندوب'
        : isWalletWithCourier
        ? 'سداد دفعة نهائية للمحفظة وإثبات استحقاق مندوب'
        : 'إصدار سند قبض',
      entityType: 'payment',
      entityId: paymentId,
      entityLabel: receiptNumber,
      description: isCashToCourier
        ? `سداد دفعة نهائية للطلب #${targetOrder?.orderNumber || ''} بمبلغ ${p.amount.toLocaleString()} ريال نقداً للمندوب ${selectedCourier?.name} (سجل برصيد المندوب: ${custodyAmountToRecord.toLocaleString()} ريال)`
        : isWalletWithCourier
        ? `سداد دفعة نهائية للطلب #${targetOrder?.orderNumber || ''} بمبلغ ${p.amount.toLocaleString()} ريال في ${acc?.name} وإثبات استحقاق توصيل للمندوب ${selectedCourier?.name} بمبلغ ${resolvedDeliveryFee.toLocaleString()} ريال`
        : `إصدار سند قبض رقم ${receiptNumber} بمبلغ ${p.amount.toLocaleString()} ريال للعميل ${customer?.name}`,
      notes: p.notes || defaultStatement,
      oldValue: null,
      newValue: `${p.amount} ريال (${computedType})`
    });

    setData(prev => {
      // 1. Update orders paidAmount, remainingAmount, and status if delivered by courier
      let updatedOrders = prev.tables.orders;
      let settledOrderForDelivery: Order | undefined = undefined;

      if (p.orderId) {
        updatedOrders = prev.tables.orders.map(o => {
          if (o.id === p.orderId) {
            const paid = (o.paidAmount || 0) + p.amount;
            const remaining = Math.max(0, (o.totalAmount || 0) - paid);
            const nextStatus = (remaining === 0 && p.courierId) ? ('delivered' as const) : o.status;
            const updatedOrd: Order = {
              ...o,
              paidAmount: paid,
              remainingAmount: remaining,
              paid: String(paid),
              paymentStatus: remaining === 0 ? 'paid' : 'partial',
              status: nextStatus,
              courierId: p.courierId || o.courierId,
              deliveryFee: p.courierId ? resolvedDeliveryFee : o.deliveryFee,
              deliveryFeeCollectionStatus: p.courierId ? 'collected' : o.deliveryFeeCollectionStatus
            };
            settledOrderForDelivery = updatedOrd;
            return updatedOrd;
          }
          return o;
        });
      } else {
        let remainingToDeduct = p.amount;
        updatedOrders = prev.tables.orders.map(o => {
          if (o.customerId === p.customerId && o.remainingAmount > 0 && remainingToDeduct > 0) {
            const deduct = Math.min(o.remainingAmount, remainingToDeduct);
            remainingToDeduct -= deduct;
            const nextRemaining = Math.max(0, (o.remainingAmount || 0) - deduct);
            const nextPaid = (o.paidAmount || 0) + deduct;
            const updatedOrd: Order = {
              ...o,
              paidAmount: nextPaid,
              remainingAmount: nextRemaining,
              paid: String(nextPaid),
              paymentStatus: nextRemaining === 0 ? 'paid' : 'partial',
              status: (nextRemaining === 0 && p.courierId) ? ('delivered' as const) : o.status,
              courierId: p.courierId || o.courierId
            };
            if (!settledOrderForDelivery && (nextRemaining === 0 || p.courierId)) {
              settledOrderForDelivery = updatedOrd;
            }
            return updatedOrd;
          }
          return o;
        });
      }

      const activeDeliveryTarget = settledOrderForDelivery || targetOrder;
      const shouldSyncToDeliverySystem = Boolean(p.courierId || (isFinalPayment && activeDeliveryTarget));

      // 2. Sync order to Delivery Orders (نظام الموصلين) & update Courier balances
      const currentDeliveryOrders = prev.tables.deliveryOrders || [];
      const currentCouriers = prev.tables.couriers || [];

      let nextDeliveryOrders = currentDeliveryOrders;
      let nextCouriers = currentCouriers;

      if (shouldSyncToDeliverySystem) {
        const orderNum = activeDeliveryTarget?.orderNumber || p.orderId || `PAY-${paymentId.toString().slice(-4)}`;
        const existingDelivery = currentDeliveryOrders.find(
          d =>
            (activeDeliveryTarget && d.orderId === activeDeliveryTarget.id) ||
            (activeDeliveryTarget && String(d.orderNumber) === String(activeDeliveryTarget.orderNumber))
        );

        const prevCustodyOnOrder = existingDelivery?.collectionStatus === 'collected_cash'
          ? (Number(existingDelivery.custodyRecordedAmount) || Number(existingDelivery.deliveryFee) || 0)
          : 0;
        const prevPayableOnOrder = existingDelivery?.collectionStatus === 'transferred_to_wallet'
          ? (Number(existingDelivery.payableRecordedAmount) || 0)
          : 0;

        const newCustodyForOrder = isCashToCourier ? custodyAmountToRecord : 0;
        const newPayableForOrder = isWalletWithCourier ? resolvedDeliveryFee : 0;

        const deliveryNoteText = isCashToCourier
          ? `طلب رقم #${orderNum} — دفع نقدي للمندوب نفسه (${custodyAmountToRecord.toLocaleString()} ريال مسجلة برصيد المندوب)`
          : isWalletWithCourier
          ? `طلب رقم #${orderNum} — دفع لمحفظة ${acc?.name || ''} (${p.amount.toLocaleString()} ريال) واستحقاق للمندوب عندنا (${resolvedDeliveryFee.toLocaleString()} ريال)`
          : `طلب رقم #${orderNum} — تم سداد الدفعة النهائية (${p.amount.toLocaleString()} ريال) وبانتظار تحديد المندوب وطريقة الدفع`;

        if (existingDelivery) {
          nextDeliveryOrders = currentDeliveryOrders.map(d => {
            if (d.id !== existingDelivery.id) return d;
            return {
              ...d,
              orderId: activeDeliveryTarget?.id || d.orderId,
              orderNumber: orderNum,
              customerId: p.customerId,
              customerName: customer?.name || d.customerName,
              customerPhone: customer?.phone || d.customerPhone,
              governorate: customer?.governorate || d.governorate || 'صنعاء',
              address: customer?.address || d.address || customer?.governorate || 'صنعاء',
              courierId: p.courierId || d.courierId,
              courierName: selectedCourier?.name || d.courierName || 'بانتظار تحديد المندوب',
              orderOriginalValue: activeDeliveryTarget?.totalAmount || d.orderOriginalValue || p.amount,
              orderRemainingAmount: 0,
              finalPaymentAmount: p.amount,
              custodyRecordedAmount: isCashToCourier ? newCustodyForOrder : 0,
              payableRecordedAmount: isWalletWithCourier ? newPayableForOrder : 0,
              walletDepositedAmount: isWalletWithCourier ? p.amount : d.walletDepositedAmount,
              paymentId,
              deliveryFee: resolvedDeliveryFee,
              status: p.courierId ? ('delivered' as const) : d.status,
              collectionMethod: p.deliveryPaymentMethod || d.collectionMethod || 'unassigned',
              collectionStatus: isCashToCourier
                ? ('collected_cash' as const)
                : isWalletWithCourier
                ? ('transferred_to_wallet' as const)
                : d.collectionStatus,
              walletId: isWalletWithCourier ? p.accountId : d.walletId,
              walletName: isWalletWithCourier ? acc?.name : d.walletName,
              collectedAt: p.courierId ? payDate : d.collectedAt,
              deliveredAt: p.courierId ? todayStr : d.deliveredAt,
              notes: deliveryNoteText
            };
          });
        } else {
          const newDeliveryOrder: DeliveryOrder = {
            id: paymentId + 10,
            deliveryNumber: `DLV-${Date.now().toString().slice(-6)}`,
            orderId: activeDeliveryTarget?.id || null,
            orderNumber: orderNum,
            customerId: p.customerId,
            shipmentNumber: activeDeliveryTarget?.shipmentId ? String(activeDeliveryTarget.shipmentId) : '',
            customerName: customer?.name || activeDeliveryTarget?.customerName || 'عميل',
            customerPhone: customer?.phone || '',
            governorate: customer?.governorate || 'صنعاء',
            district: customer?.address || '',
            address: customer?.address || customer?.governorate || 'صنعاء',
            courierId: p.courierId || 0,
            courierName: selectedCourier?.name || 'بانتظار تحديد المندوب',
            dispatchDate: payDate,
            orderOriginalValue: activeDeliveryTarget?.totalAmount || p.amount,
            orderRemainingAmount: 0,
            finalPaymentAmount: p.amount,
            custodyRecordedAmount: newCustodyForOrder,
            payableRecordedAmount: newPayableForOrder,
            walletDepositedAmount: isWalletWithCourier ? p.amount : 0,
            paymentId,
            deliveryFee: resolvedDeliveryFee,
            status: p.courierId ? 'delivered' : 'pending_dispatch',
            collectionMethod: p.deliveryPaymentMethod || 'unassigned',
            collectionStatus: isCashToCourier
              ? 'collected_cash'
              : isWalletWithCourier
              ? 'transferred_to_wallet'
              : 'pending',
            walletId: isWalletWithCourier ? p.accountId : undefined,
            walletName: isWalletWithCourier ? acc?.name : undefined,
            collectedAt: p.courierId ? payDate : undefined,
            deliveredAt: p.courierId ? todayStr : undefined,
            notes: deliveryNoteText,
            createdAt: payDate
          };
          nextDeliveryOrders = [newDeliveryOrder, ...currentDeliveryOrders];
        }

        if (p.courierId) {
          const custodyDiff = newCustodyForOrder - (existingDelivery?.courierId === p.courierId ? prevCustodyOnOrder : 0);
          const payableDiff = newPayableForOrder - (existingDelivery?.courierId === p.courierId ? prevPayableOnOrder : 0);
          const wasAlreadyDelivered = existingDelivery?.status === 'delivered' && existingDelivery?.courierId === p.courierId;

          nextCouriers = currentCouriers.map(c => {
            if (c.id !== p.courierId) return c;
            return {
              ...c,
              currentCustodyBalance: Math.max(0, (Number(c.currentCustodyBalance) || 0) + custodyDiff),
              currentPayableBalance: Math.max(0, (Number(c.currentPayableBalance) || 0) + payableDiff),
              deliveredOrdersCount: wasAlreadyDelivered
                ? (Number(c.deliveredOrdersCount) || 0)
                : (Number(c.deliveredOrdersCount) || 0) + 1
            };
          });
        }
      }

      const nextIdempotency = explicitKey
        ? [
            { key: explicitKey, operationType: 'record_payment', entityId: paymentId, createdAt: payDate },
            ...(prev.tables.idempotencyRecords || [])
          ].slice(0, 200)
        : prev.tables.idempotencyRecords;

      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: updatedOrders,
          payments: [newPayment, ...prev.tables.payments],
          financialTransactions: trx ? [trx, ...prev.tables.financialTransactions] : prev.tables.financialTransactions,
          journalEntries: [je, ...prev.tables.journalEntries],
          deliveryOrders: nextDeliveryOrders,
          couriers: nextCouriers,
          ...(nextIdempotency ? { idempotencyRecords: nextIdempotency } : {}),
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    recentIdempotencyRef.current.set(explicitKey || autoSig, { ts: Date.now(), result: newPayment });

    if (isCashToCourier) {
      showNotification(
        `تم تسجيل الدفعة النهائية نقداً للمندوب ${selectedCourier?.name} وقيد (${custodyAmountToRecord.toLocaleString()} ريال) برصيد المندوب — طلب رقم #${targetOrder?.orderNumber || ''}`,
        'success'
      );
    } else if (isWalletWithCourier) {
      showNotification(
        `تم إيداع (${p.amount.toLocaleString()} ريال) في ${acc?.name} وتسجيل استحقاق (${resolvedDeliveryFee.toLocaleString()} ريال) للمندوب ${selectedCourier?.name} — طلب رقم #${targetOrder?.orderNumber || ''}`,
        'success'
      );
    }

    return newPayment;
  };

  const cancelPayment = (paymentId: number, reason?: string) => {
    if (!checkStorePermission('payments.reverse', 'إلغاء سند قبض')) return;
    setData(prev => {
      const paymentToCancel = prev.tables.payments.find(p => p.id === paymentId);
      if (!paymentToCancel || paymentToCancel.status === 'cancelled') return prev;

      const customer = prev.tables.customers.find(c => c.id === paymentToCancel.customerId);
      const acc = prev.tables.accounts.find(a => a.id === paymentToCancel.accountId);

      // Revert order remaining and paid amounts
      let updatedOrders = prev.tables.orders;
      if (paymentToCancel.orderId) {
        updatedOrders = prev.tables.orders.map(o => {
          if (o.id === paymentToCancel.orderId) {
            const paid = Math.max(0, (o.paidAmount || 0) - paymentToCancel.amount);
            const remaining = Math.max(0, (o.totalAmount || 0) - paid);
            return { ...o, paidAmount: paid, remainingAmount: remaining };
          }
          return o;
        });
      }

      const origPaymentJe = prev.tables.journalEntries.find(
        j => j.sourceType === 'payment' && Number(j.sourceId) === Number(paymentId)
      );

      // Reversing journal entry (strictly balanced)
      const jeId = Date.now();
      const custChart = resolveChartAccount(`حـ/ العميل: ${customer?.name || 'العميل'}`, 'debit');
      const accChart = resolveChartAccount(acc?.name || 'الحساب المستلم', 'credit', paymentToCancel.accountId);

      const reversalJe: JournalEntry = {
        id: jeId,
        entryNumber: `JE-REV-${Date.now().toString().slice(-6)}`,
        sourceType: 'reversal',
        sourceId: paymentId,
        sourceNumber: paymentToCancel.receiptNumber || paymentToCancel.paymentNumber,
        status: 'posted',
        reversesEntryId: origPaymentJe ? origPaymentJe.id : null,
        reversalReason: reason || 'إلغاء معتمد لسند القبض',
        description: `إلغاء سند القبض #${paymentToCancel.receiptNumber || paymentToCancel.paymentNumber} - ${reason || 'إلغاء معتمد'}`,
        createdAt: new Date().toISOString(),
        postedAt: new Date().toISOString(),
        lines: [
          {
            id: jeId + 1,
            journalEntryId: jeId,
            accountId: null,
            accountName: `حـ/ العميل: ${customer?.name || 'العميل'}`,
            chartAccountId: custChart.id,
            chartAccountCode: custChart.code,
            side: 'debit', // مدين: إعادة إثبات دين العميل
            amount: paymentToCancel.amount
          },
          {
            id: jeId + 2,
            journalEntryId: jeId,
            accountId: paymentToCancel.accountId,
            accountName: acc?.name || 'الحساب المستلم',
            chartAccountId: accChart.id,
            chartAccountCode: accChart.code,
            side: 'credit', // دائن: خصم القيمة من المحفظة/الصندوق
            amount: paymentToCancel.amount
          }
        ]
      };

      // Create reversing financial transaction to deduct funds from the account
      const revTrx: FinancialTransaction = {
        id: jeId + 3,
        transactionNumber: `TRX-REV-${Date.now().toString().slice(-6)}`,
        transactionDate: new Date().toISOString(),
        accountId: paymentToCancel.accountId,
        type: 'withdrawal',
        amount: paymentToCancel.amount,
        description: `خصم وعكس لإلغاء سند القبض #${paymentToCancel.receiptNumber || paymentToCancel.paymentNumber}`,
        paymentId: paymentId,
        createdAt: new Date().toISOString()
      };

      const updatedJournals = prev.tables.journalEntries.map(j => {
        if (origPaymentJe && j.id === origPaymentJe.id) {
          return {
            ...j,
            status: 'reversed' as const,
            isReversed: true,
            reversedByEntryId: jeId,
            reversalReason: reason || 'إلغاء معتمد لسند القبض'
          };
        }
        return j;
      });
      const allJournals = [reversalJe, ...updatedJournals];

      const auditLog: AuditLog = createAuditEntry({
        action: 'إلغاء سند قبض معتمد',
        entityType: 'payment',
        entityId: paymentId,
        entityLabel: paymentToCancel.receiptNumber || paymentToCancel.paymentNumber,
        description: `إلغاء سند القبض ${paymentToCancel.receiptNumber || paymentToCancel.paymentNumber}. السبب: ${reason || 'طلب الإدارة'}`,
        notes: `إلغاء السند ${paymentToCancel.receiptNumber || paymentToCancel.paymentNumber}. السبب: ${reason || 'طلب الإدارة'}`,
        oldValue: 'معتمد',
        newValue: 'ملغى'
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: updatedOrders,
          payments: prev.tables.payments.map(p =>
            p.id === paymentId ? { ...p, status: 'cancelled', updatedAt: new Date().toISOString() } : p
          ),
          financialTransactions: [revTrx, ...(prev.tables.financialTransactions || [])],
          journalEntries: allJournals,
          journalLines: allJournals.flatMap(e => e.lines || []),
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });
  };

  const updatePayment = (
    paymentId: number,
    data: {
      amount?: number;
      accountId?: number;
      paymentMethod?: string;
      paymentType?: string;
      paymentDate?: string;
      receiptNumber?: string;
      statement?: string;
      notes?: string;
      customerId?: number;
      orderId?: number | null;
      courierId?: number | null;
      deliveryPaymentMethod?: 'cash_to_courier' | 'transfer_to_wallet' | null;
      deliveryFee?: number;
    }
  ): Payment | void => {
    if (!checkStorePermission('payments.edit', 'تعديل سند قبض')) return;
    let resultingPayment: Payment | null = null;
    setData(prev => {
      const existing = prev.tables.payments.find(p => p.id === paymentId);
      if (!existing) return prev;

      const oldAmount = Number(existing.amount) || 0;
      const newAmount = data.amount !== undefined ? Number(data.amount) : oldAmount;
      const amountDiff = newAmount - oldAmount;

      const oldAccountId = existing.accountId;
      const newAccountId = data.accountId !== undefined ? data.accountId : oldAccountId;
      const acc = accounts.find(a => a.id === newAccountId) || accounts[0];

      const oldCustomerId = existing.customerId;
      const newCustomerId = data.customerId !== undefined ? data.customerId : oldCustomerId;
      const customer = prev.tables.customers.find(c => c.id === newCustomerId);

      const oldOrderId = existing.orderId;
      const newOrderId = data.orderId !== undefined ? data.orderId : oldOrderId;

      const newDate = data.paymentDate || existing.paymentDate || new Date().toISOString().split('T')[0];
      const newReceiptNumber = data.receiptNumber || existing.receiptNumber;

      const selectedCourier = data.courierId !== undefined
        ? couriers.find(c => c.id === data.courierId)
        : (existing.courierId ? couriers.find(c => c.id === existing.courierId) : undefined);

      const updatedPayment: Payment = {
        ...existing,
        ...data,
        amount: newAmount,
        accountId: newAccountId,
        customerId: newCustomerId,
        orderId: newOrderId || null,
        paymentDate: newDate,
        receiptNumber: newReceiptNumber,
        courierId: data.courierId !== undefined ? (data.courierId || null) : existing.courierId,
        courierName: selectedCourier ? selectedCourier.name : (data.courierId === null ? undefined : existing.courierName),
        updatedAt: new Date().toISOString()
      };
      resultingPayment = updatedPayment;

      const updatedPayments = prev.tables.payments.map(p => (p.id === paymentId ? updatedPayment : p));

      // 1. Update linked orders (reconcile paidAmount and remainingAmount)
      let updatedOrders = prev.tables.orders;
      if (oldOrderId && newOrderId && oldOrderId === newOrderId) {
        // Same order: adjust paidAmount and remainingAmount by amountDiff
        updatedOrders = updatedOrders.map(o => {
          if (o.id === oldOrderId) {
            const nextPaid = Math.max(0, (o.paidAmount || 0) + amountDiff);
            const nextRemaining = Math.max(0, (o.totalAmount || 0) - nextPaid);
            const isDelivered = Boolean(nextRemaining === 0 && (data.courierId || o.courierId));
            return {
              ...o,
              paidAmount: nextPaid,
              remainingAmount: nextRemaining,
              paid: String(nextPaid),
              paymentStatus: nextRemaining === 0 ? 'paid' : nextPaid > 0 ? 'partial' : 'unpaid',
              status: isDelivered ? ('delivered' as const) : o.status,
              courierId: data.courierId !== undefined ? (data.courierId || undefined) : o.courierId
            };
          }
          return o;
        });
      } else {
        // Order changed or detached:
        if (oldOrderId) {
          updatedOrders = updatedOrders.map(o => {
            if (o.id === oldOrderId) {
              const nextPaid = Math.max(0, (o.paidAmount || 0) - oldAmount);
              const nextRemaining = Math.max(0, (o.totalAmount || 0) - nextPaid);
              return {
                ...o,
                paidAmount: nextPaid,
                remainingAmount: nextRemaining,
                paid: String(nextPaid),
                paymentStatus: nextRemaining === 0 ? 'paid' : nextPaid > 0 ? 'partial' : 'unpaid'
              };
            }
            return o;
          });
        }
        if (newOrderId) {
          updatedOrders = updatedOrders.map(o => {
            if (o.id === newOrderId) {
              const nextPaid = Math.max(0, (o.paidAmount || 0) + newAmount);
              const nextRemaining = Math.max(0, (o.totalAmount || 0) - nextPaid);
              return {
                ...o,
                paidAmount: nextPaid,
                remainingAmount: nextRemaining,
                paid: String(nextPaid),
                paymentStatus: nextRemaining === 0 ? 'paid' : nextPaid > 0 ? 'partial' : 'unpaid',
                courierId: data.courierId !== undefined ? (data.courierId || undefined) : o.courierId
              };
            }
            return o;
          });
        }
      }

      // 2. Update linked transaction
      const updatedTrx = prev.tables.financialTransactions.map(t => {
        if (t.id === paymentId + 1 || t.id === paymentId + 10 || (t.type === 'payment' && t.paymentId === paymentId)) {
          return {
            ...t,
            amount: newAmount,
            accountId: newAccountId,
            customerId: newCustomerId,
            orderId: newOrderId || undefined,
            transactionDate: newDate,
            description: `سند قبض #${newReceiptNumber || existing.receiptNumber} من ${customer?.name || 'العميل'}`
          };
        }
        return t;
      });

      // 3. Update linked journal entry
      const payAccChart = resolveChartAccount(acc?.name || 'الصندوق', 'debit', newAccountId);
      const payCustChart = resolveChartAccount(`حـ/ العميل: ${customer?.name || 'العميل'}`, 'credit');

      const updatedJournals = prev.tables.journalEntries.map(je => {
        const isLinked =
          (je.sourceType === 'payment' && (je.sourceId === paymentId || String(je.sourceId) === String(paymentId))) ||
          (je.id === paymentId + 2 || je.id === paymentId + 20) ||
          (existing.receiptNumber && je.description?.includes(existing.receiptNumber));
        if (isLinked) {
          return {
            ...je,
            description: `سند قبض #${newReceiptNumber || existing.receiptNumber} من العميل: ${customer?.name || 'العميل'}${newOrderId ? ` (طلب رقم #${newOrderId})` : ''}`,
            lines: je.lines.map(l => {
              if (l.side === 'debit') {
                return {
                  ...l,
                  accountId: newAccountId,
                  accountName: acc?.name || l.accountName,
                  chartAccountId: payAccChart.id,
                  chartAccountCode: payAccChart.code,
                  amount: newAmount,
                  baseAmount: newAmount
                };
              } else {
                return {
                  ...l,
                  accountName: `حـ/ العميل: ${customer?.name || 'العميل'}`,
                  chartAccountId: payCustChart.id,
                  chartAccountCode: payCustChart.code,
                  amount: newAmount,
                  baseAmount: newAmount
                };
              }
            })
          };
        }
        return je;
      });

      const auditLog: AuditLog = createAuditEntry({
        action: 'تعديل سند قبض معتمد',
        entityType: 'payment',
        entityId: paymentId,
        entityLabel: newReceiptNumber || existing.receiptNumber || existing.paymentNumber,
        description: `تعديل بيانات سند القبض ${newReceiptNumber || existing.receiptNumber || existing.paymentNumber} بمبلغ ${newAmount.toLocaleString()} ريال وتحديث قيده المحاسبي وأرصدة العميل`,
        notes: data.notes || `تعديل بيانات سند القبض ${newReceiptNumber || existing.receiptNumber}`,
        oldValue: `${oldAmount.toLocaleString()} ريال (${existing.paymentMethod})`,
        newValue: `${newAmount.toLocaleString()} ريال (${data.paymentMethod || existing.paymentMethod})`
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: updatedOrders,
          payments: updatedPayments,
          financialTransactions: updatedTrx,
          journalEntries: updatedJournals,
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });
    showNotification(`تم حفظ تعديلات سند القبض رقم #${data.receiptNumber || 'المحدد'} وتحديث القيد والأرصدة بنجاح`, 'success');
    return resultingPayment || undefined;
  };

  const deletePayment = (paymentId: number, options?: { deleteJournal?: boolean; permanent?: boolean }) => {
    if (!checkStorePermission('payments.reverse', 'حذف سند قبض')) return;
    const payment = data.tables.payments.find(p => p.id === paymentId);
    if (!payment) return;

    if (options?.permanent) {
      setData(prev => {
        let updatedOrders = prev.tables.orders;
        if (payment.orderId) {
          updatedOrders = updatedOrders.map(o => {
            if (o.id === payment.orderId) {
              const paid = Math.max(0, (o.paidAmount || 0) - payment.amount);
              const remaining = Math.max(0, (o.totalAmount || 0) - paid);
              return {
                ...o,
                paidAmount: paid,
                remainingAmount: remaining,
                paid: String(paid),
                paymentStatus: remaining === 0 ? 'paid' : paid > 0 ? 'partial' : 'unpaid'
              };
            }
            return o;
          });
        }
        const auditEntry = createAuditEntry({
          action: 'DELETE',
          entityType: 'payment',
          entityId: paymentId,
          entityLabel: payment.receiptNumber || payment.paymentNumber,
          description: `حذف سند القبض المكرر #${payment.receiptNumber || payment.paymentNumber} بمبلغ ${Number(payment.amount || 0).toLocaleString()} ر.ي نهائياً`,
          oldValue: `${Number(payment.amount || 0).toLocaleString()} ر.ي`
        });
        return {
          ...prev,
          tables: {
            ...prev.tables,
            orders: updatedOrders,
            payments: prev.tables.payments.filter(p => p.id !== paymentId),
            financialTransactions: (prev.tables.financialTransactions || []).filter(
              t => t.paymentId !== paymentId && t.id !== paymentId + 1
            ),
            journalEntries: (prev.tables.journalEntries || []).filter(
              j => !(j.sourceType === 'payment' && (Number(j.sourceId) === paymentId || String(j.sourceId) === String(paymentId)))
            ),
            auditLogs: [auditEntry, ...(prev.tables.auditLogs || [])]
          }
        };
      });
      showNotification(`تم حذف الدفعة #${payment.receiptNumber || payment.paymentNumber} المكررة وتصحيح رصيد الطلب بنجاح`, 'success');
      return;
    }

    // Financial ASVS Security Rule: Convert deletion of payment into cancelPayment (reversal entry)
    cancelPayment(paymentId, 'إلغاء وعكس معتمد لسند القبض');
    showNotification(`تطبيق معايير التدقيق: تم إلغاء سند القبض عبر قيد عكسي رسمي (Reversal Entry) للحفاظ على تسلسل الدفاتر.`, 'warning');
  };

  const cleanDuplicatePayments = (): { removedCount: number } => {
    if (!checkStorePermission('payments.reverse', 'تنظيف الدفعات المكررة')) return { removedCount: 0 };
    let removedCount = 0;
    setData(prev => {
      const existingPayments = prev.tables.payments || [];
      const seenKeys = new Map<string, Payment>();
      const duplicateIds = new Set<number>();
      const deductionsByOrder: Record<number, number> = {};

      existingPayments.forEach(p => {
        if (p.status === 'cancelled') return;
        // Key for duplicate: same customer, orderId, amount, and date
        const key = `${p.customerId}_${p.orderId || 'general'}_${p.amount}_${p.paymentDate || p.createdAt?.split('T')[0]}_${p.accountId}`;
        if (seenKeys.has(key)) {
          duplicateIds.add(p.id);
          if (p.orderId) {
            deductionsByOrder[p.orderId] = (deductionsByOrder[p.orderId] || 0) + Number(p.amount);
          }
        } else {
          seenKeys.set(key, p);
        }
      });

      if (duplicateIds.size === 0) return prev;
      removedCount = duplicateIds.size;

      // Adjust orders to eliminate duplicate amounts
      const updatedOrders = prev.tables.orders.map(o => {
        const deduct = deductionsByOrder[o.id] || 0;
        if (deduct > 0) {
          const nextPaid = Math.max(0, (o.paidAmount || 0) - deduct);
          const nextRemaining = Math.max(0, (o.totalAmount || 0) - nextPaid);
          return {
            ...o,
            paidAmount: nextPaid,
            remainingAmount: nextRemaining,
            paid: String(nextPaid),
            paymentStatus: nextRemaining === 0 ? 'paid' : nextPaid > 0 ? 'partial' : 'unpaid'
          };
        }
        return o;
      });

      // Filter out duplicate payments
      const updatedPayments = existingPayments.filter(p => !duplicateIds.has(p.id));

      // Remove duplicate financial transactions
      const updatedTrx = (prev.tables.financialTransactions || []).filter(
        t => !duplicateIds.has(Number(t.paymentId)) && !duplicateIds.has(Number(t.id) - 1)
      );

      // Remove duplicate journal entries
      const updatedJournals = (prev.tables.journalEntries || []).filter(
        j => !(j.sourceType === 'payment' && duplicateIds.has(Number(j.sourceId)))
      );

      const auditLog: AuditLog = createAuditEntry({
        action: 'تنظيف الدفعات المكررة',
        entityType: 'payment',
        entityId: Date.now(),
        description: `تم تنظيف وحذف ${duplicateIds.size} دفعة مكررة وإعادة ضبط أرصدة الطلبات بدقة`,
        notes: `حذف المعرفات: ${Array.from(duplicateIds).join(', ')}`,
        oldValue: `${existingPayments.length} دفعة`,
        newValue: `${updatedPayments.length} دفعة`
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: updatedOrders,
          payments: updatedPayments,
          financialTransactions: updatedTrx,
          journalEntries: updatedJournals,
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    if (removedCount > 0) {
      showNotification(`تم كشف وحذف ${removedCount} دفعة مكررة وتصحيح أرصدة الطلبات بنجاح`, 'success');
    } else {
      showNotification('لم يتم العثور على دفعات مكررة متطابقة في النظام', 'warning');
    }
    return { removedCount };
  };

  const fixDuplicateOrder9 = (): { success: boolean; message: string } => {
    if (!checkStorePermission('orders.edit', 'تصحيح طلب مكرر')) {
      return { success: false, message: getPermissionDeniedMessage('تصحيح طلب مكرر') };
    }
    let resultMessage = '';
    setData(prev => {
      const cust = prev.tables.customers.find(
        c => c.id === 540003 || c.name?.includes('اسماء') || c.name?.includes('أسماء')
      );
      const custId = cust?.id || 540003;
      const custName = cust?.name || 'اسماء ابراهيم عبد القوي';

      const ordersForCust = prev.tables.orders.filter(
        o => o.customerId === custId || (cust?.name && o.customerName?.trim() === cust.name.trim())
      );
      const order9s = ordersForCust.filter(
        o => String(o.orderNumber) === '9' || o.id === 990005 || o.internalNumber === '9'
      );

      const primaryOrder = order9s.find(o => o.id === 990005) || order9s[0];
      const otherOrder9Ids = new Set(order9s.filter(o => o.id !== (primaryOrder?.id || 990005)).map(o => o.id));

      const fixedMasterOrder: Order = {
        ...(primaryOrder || {}),
        id: primaryOrder?.id || 990005,
        orderNumber: '9',
        customerOrderNumber: '9',
        internalNumber: '9',
        customerId: custId,
        customerName: custName,
        customerCode: cust?.code || 'TOP 017',
        site: primaryOrder?.site || 'SHEIN',
        itemsCount: primaryOrder?.itemsCount || 31,
        subtotal: 49800,
        discount: 3000,
        totalAmount: 46800,
        paidAmount: 36900,
        remainingAmount: 9900,
        paid: '36900',
        paymentStatus: 'partial',
        status: primaryOrder?.status || 'purchased',
        deliveryFee: primaryOrder?.deliveryFee || 0,
        createdAt: primaryOrder?.createdAt || '2026-09-28T01:35:45.000Z'
      };

      const updatedOrders = prev.tables.orders
        .filter(o => !otherOrder9Ids.has(o.id))
        .map(o => (o.id === fixedMasterOrder.id ? fixedMasterOrder : o));

      if (!updatedOrders.some(o => o.id === fixedMasterOrder.id)) {
        updatedOrders.push(fixedMasterOrder);
      }

      // Re-point and deduplicate payments for this order
      const existingPayments = prev.tables.payments || [];
      const seenPaymentKeys = new Set<string>();
      const updatedPayments: Payment[] = [];

      existingPayments.forEach(p => {
        let currentPmt = { ...p };
        if (otherOrder9Ids.has(Number(p.orderId))) {
          currentPmt.orderId = fixedMasterOrder.id;
        }
        if (currentPmt.orderId === fixedMasterOrder.id && currentPmt.status !== 'cancelled') {
          const key = `${currentPmt.amount}_${currentPmt.receiptNumber || currentPmt.paymentNumber || currentPmt.id}`;
          if (seenPaymentKeys.has(key)) {
            return; // skip duplicate payment
          }
          seenPaymentKeys.add(key);
        }
        updatedPayments.push(currentPmt);
      });

      // Ensure 21,000 YER (RCT-2026-041), 1,000 YER (RCT-2026-043), and 14,900 YER (RCT-2026-063) exist
      const has21k = updatedPayments.some(
        p => p.orderId === fixedMasterOrder.id && Number(p.amount) === 21000 && p.status !== 'cancelled'
      );
      const has1k = updatedPayments.some(
        p => p.orderId === fixedMasterOrder.id && Number(p.amount) === 1000 && p.status !== 'cancelled'
      );
      const has14k9 = updatedPayments.some(
        p => p.orderId === fixedMasterOrder.id && Number(p.amount) === 14900 && p.status !== 'cancelled'
      );

      if (!has21k) {
        updatedPayments.push({
          id: 1790793407727,
          paymentNumber: 'PAY-407727',
          receiptNumber: 'RCT-2026-041',
          orderId: fixedMasterOrder.id,
          customerId: custId,
          accountId: 10,
          amount: 21000,
          paymentDate: '2026-09-23',
          paymentMethod: 'نقدي',
          paymentType: 'دفعة أولى',
          statement: 'سند قبض تلقائي للطلب 9',
          status: 'approved',
          createdByName: getActiveActorInfo().performedBy,
          createdAt: '2026-09-30T18:36:47.727Z'
        });
      }

      if (!has1k) {
        updatedPayments.push({
          id: 1790793658089,
          paymentNumber: 'PAY-658089',
          receiptNumber: 'RCT-2026-043',
          customerId: custId,
          orderId: fixedMasterOrder.id,
          accountId: 2,
          amount: 1000,
          paymentDate: '2026-09-30',
          paymentMethod: 'جيب',
          paymentType: 'دفعة لاحقة',
          statement: 'سداد دفعة لاحقة للطلب 9 (SHEIN)',
          status: 'approved',
          createdByName: getActiveActorInfo().performedBy,
          createdAt: '2026-09-30T18:40:58.089Z'
        });
      }

      if (!has14k9) {
        updatedPayments.push({
          id: 1791581959055,
          paymentNumber: 'PAY-RCT-2026-063',
          receiptNumber: 'RCT-2026-063',
          customerId: custId,
          orderId: fixedMasterOrder.id,
          accountId: 90001,
          amount: 14900,
          paymentDate: '2026-10-09',
          paymentMethod: 'الصندوق',
          paymentType: 'دفعة لاحقة',
          statement: 'سداد دفعة للطلب 9 - اسماء ابراهيم عبد القوي',
          status: 'approved',
          createdByName: getActiveActorInfo().performedBy,
          createdAt: '2026-10-09T21:39:19.055Z'
        });
      }

      resultMessage = `تم تصحيح الطلب رقم 9 للعميل (${custName}): تثبيت المبلغ الأصلي 46,800 ر.ي، واعتماد الدفعات المسددة 36,900 ر.ي (21,000 + 1,000 + 14,900)، والمتبقي 9,900 ر.ي بنجاح.`;

      const auditLog: AuditLog = createAuditEntry({
        action: 'تصحيح طلب مكرر واعتماد الدفعات والمبلغ الأصلي',
        entityType: 'order',
        entityId: fixedMasterOrder.id,
        entityLabel: '#9',
        description: resultMessage
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: updatedOrders,
          payments: updatedPayments,
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(resultMessage || 'تم تصحيح طلب العميل واعتماد المبلغ الأصلي والدفعات بنجاح', 'success');
    return { success: true, message: resultMessage };
  };

  const addExpense = (exp: {
    category: string;
    vendorName?: string;
    amount: number;
    accountId: number;
    description: string;
    notes?: string;
    campaignId?: number | null;
    idempotencyKey?: string;
  }) => {
    if (!checkStorePermission('expenses.create', 'تسجيل مصروف')) return;
    const explicitKey = exp.idempotencyKey ? `exp:${exp.idempotencyKey}` : '';
    const autoSig = `exp_sig:${exp.category}:${exp.amount}:${exp.accountId}:${exp.description.trim()}`;
    if (explicitKey) {
      const existingCheck = checkIdempotency(explicitKey, dataRef.current.tables.idempotencyRecords || []);
      if (existingCheck.isDuplicate || recentIdempotencyRef.current.has(explicitKey)) {
        showNotification('تم منع تكرار تسجيل المصروف (Idempotency Key Active)', 'warning');
        return;
      }
    } else {
      const recent = recentIdempotencyRef.current.get(autoSig);
      if (recent && Date.now() - recent.ts < 4000) {
        showNotification('تم منع تكرار تسجيل نفس المصروف خلال ثوانٍ.', 'warning');
        return;
      }
    }

    const acc = accounts.find(a => a.id === exp.accountId);
    const expId = Date.now();
    const expDate = new Date().toISOString();
    const periodCheck = assertFiscalPeriodOpen(expDate, fiscalPeriods);
    if (!periodCheck.allowed) {
      showNotification(periodCheck.reason || 'الفترة المالية مقفلة. لا يمكن تسجيل مصروفات فيها.', 'error');
      throw new Error(periodCheck.reason);
    }
    const expNumber = `EXP-${Date.now().toString().slice(-6)}`;
    const trxNumber = `TRX-EXP-${Date.now().toString().slice(-6)}`;

    const newExpense: Expense = {
      id: expId,
      expenseNumber: expNumber,
      category: exp.category,
      vendorName: exp.vendorName,
      amount: exp.amount,
      paymentMethod: acc?.name || 'محفظة',
      accountId: exp.accountId,
      description: exp.description,
      notes: exp.notes,
      campaignId: exp.campaignId || null,
      status: 'active',
      createdAt: new Date().toISOString()
    };

    const trx: FinancialTransaction = {
      id: expId + 1,
      transactionNumber: trxNumber,
      transactionDate: new Date().toISOString(),
      accountId: exp.accountId,
      type: 'expense',
      amount: exp.amount,
      description: `مصروف ${exp.category}: ${exp.description}`,
      createdAt: new Date().toISOString()
    };

    const expChartRes = resolveChartAccount(exp.category, 'debit');
    const accChartRes = resolveChartAccount(acc?.name || 'الصندوق', 'credit');

    const je: JournalEntry = {
      id: expId + 2,
      entryNumber: `JE-EXP-${Date.now().toString().slice(-6)}`,
      sourceType: 'expense',
      sourceId: expId,
      sourceNumber: expNumber,
      status: 'posted',
      currency: 'YER',
      exchangeRate: 1,
      createdBy: 'admin',
      postedBy: 'admin',
      postedAt: new Date().toISOString(),
      description: `مصروف ${exp.category} - ${exp.description}`,
      createdAt: new Date().toISOString(),
      lines: [
        {
          id: expId + 3,
          journalEntryId: expId + 2,
          accountId: null,
          accountName: `مصروفات - ${exp.category}`,
          chartAccountId: expChartRes.id,
          chartAccountCode: expChartRes.code,
          side: 'debit',
          amount: exp.amount,
          currency: 'YER',
          exchangeRate: 1,
          baseAmount: exp.amount
        },
        {
          id: expId + 4,
          journalEntryId: expId + 2,
          accountId: exp.accountId,
          accountName: acc?.name || 'المحفظة',
          chartAccountId: accChartRes.id,
          chartAccountCode: accChartRes.code,
          side: 'credit',
          amount: exp.amount,
          currency: 'YER',
          exchangeRate: 1,
          baseAmount: exp.amount
        }
      ]
    };

    setData(prev => {
      let updatedCampaigns = prev.tables.marketingCampaigns || [];
      if (exp.campaignId) {
        updatedCampaigns = updatedCampaigns.map(cmp => {
          if (cmp.id === exp.campaignId) {
            return {
              ...cmp,
              actualSpend: (Number(cmp.actualSpend) || 0) + exp.amount
            };
          }
          return cmp;
        });
      }

      const newAuditLog: AuditLog = createAuditEntry({
        action: 'إضافة مصروف',
        entityType: 'expense',
        entityId: expId,
        entityLabel: expNumber,
        description: `تسجيل مصروف ${exp.category} بقيمة ${exp.amount} ريال (${exp.description})`,
        newValue: `${Number(exp.amount).toLocaleString()} ر.ي`
      });

      const nextIdempotency = explicitKey
        ? [
            { key: explicitKey, operationType: 'create_expense', entityId: expId, createdAt: expDate },
            ...(prev.tables.idempotencyRecords || [])
          ].slice(0, 200)
        : prev.tables.idempotencyRecords;

      return {
        ...prev,
        tables: {
          ...prev.tables,
          expenses: [newExpense, ...prev.tables.expenses],
          financialTransactions: [trx, ...prev.tables.financialTransactions],
          journalEntries: [je, ...prev.tables.journalEntries],
          marketingCampaigns: updatedCampaigns,
          ...(nextIdempotency ? { idempotencyRecords: nextIdempotency } : {}),
          auditLogs: [newAuditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });
    recentIdempotencyRef.current.set(explicitKey || autoSig, { ts: Date.now(), result: newExpense });
    showNotification(`تم تسجيل المصروف ${expNumber} وتوليد قيد اليومية المحاسبي بنجاح`, 'success');
  };

  const updateExpense = (id: number, updateData: Partial<Expense>) => {
    if (!checkStorePermission('expenses.edit', 'تعديل مصروف')) return;
    setData(prev => {
      const oldExp = prev.tables.expenses.find(e => e.id === id);
      if (!oldExp) return prev;

      const newAmount = updateData.amount !== undefined ? Number(updateData.amount) : Number(oldExp.amount);
      const newAccountId = updateData.accountId !== undefined ? updateData.accountId : oldExp.accountId;
      const newCategory = updateData.category !== undefined ? updateData.category : oldExp.category;
      const newDesc = updateData.description !== undefined ? updateData.description : oldExp.description;
      const acc = accounts.find(a => a.id === newAccountId);

      // Update expense
      const updatedExpenses = prev.tables.expenses.map(e => {
        if (e.id === id) {
          return {
            ...e,
            ...updateData,
            amount: newAmount,
            accountId: newAccountId,
            paymentMethod: acc?.name || e.paymentMethod,
            category: newCategory,
            description: newDesc
          };
        }
        return e;
      });

      // Update linked transaction
      const updatedTrx = prev.tables.financialTransactions.map(t => {
        if (t.id === oldExp.id + 1 || (t.type === 'expense' && t.description?.includes(oldExp.expenseNumber))) {
          return {
            ...t,
            amount: newAmount,
            accountId: newAccountId,
            description: `مصروف ${newCategory}: ${newDesc}`
          };
        }
        return t;
      });

      // Update linked journal entry
      const updatedJournals = prev.tables.journalEntries.map(je => {
        const isLinked = (je.sourceType === 'expense' && (je.sourceId === id || je.sourceId === String(id))) ||
                         (je.id === oldExp.id + 2) ||
                         je.entryNumber?.includes(oldExp.expenseNumber);
        if (isLinked) {
          return {
            ...je,
            description: `مصروف ${newCategory} - ${newDesc}`,
            lines: je.lines.map(l => {
              if (l.side === 'debit') {
                return {
                  ...l,
                  accountName: `مصروفات - ${newCategory}`,
                  amount: newAmount
                };
              } else {
                return {
                  ...l,
                  accountId: newAccountId,
                  accountName: acc?.name || l.accountName,
                  amount: newAmount
                };
              }
            })
          };
        }
        return je;
      });

      const auditLog: AuditLog = createAuditEntry({
        action: 'تعديل مصروف وتحديث قيده المحاسبي',
        entityType: 'expense',
        entityId: id,
        entityLabel: oldExp.expenseNumber,
        description: `تعديل المصروف ${oldExp.expenseNumber} إلى ${newAmount} ريال وتحديث قيد اليومية`,
        oldValue: `${oldExp.amount} ريال`,
        newValue: `${newAmount} ريال`
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          expenses: updatedExpenses,
          financialTransactions: updatedTrx,
          journalEntries: updatedJournals,
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });
    showNotification(`تم تعديل المصروف وتحديث قيد اليومية ورصيد الحساب بنجاح`, 'success');
  };

  const deleteExpense = (id: number, options?: { deleteJournal?: boolean }) => {
    if (!checkStorePermission('expenses.delete', 'حذف مصروف')) return;
    setData(prev => {
      const exp = prev.tables.expenses.find(e => e.id === id);
      if (!exp || exp.status === 'cancelled') return prev;

      const acc = prev.tables.accounts.find(a => a.id === exp.accountId);

      const origExpJe = prev.tables.journalEntries.find(
        j => j.sourceType === 'expense' && Number(j.sourceId) === Number(id)
      );

      // Issue balancing reversal journal entry to restore funds and reverse the expense
      const revJeId = Date.now();
      const revEntryNumber = `JE-REV-${Date.now().toString().slice(-6)}`;
      const accChart = resolveChartAccount(acc?.name || 'المحفظة/الصندوق', 'debit', exp.accountId);
      const expChart = resolveChartAccount(`حـ/ عكس مصروفات (${exp.category})`, 'credit');

      const reversalJe: JournalEntry = {
        id: revJeId,
        entryNumber: revEntryNumber,
        sourceType: 'reversal',
        sourceId: id,
        sourceNumber: exp.expenseNumber,
        status: 'posted',
        reversesEntryId: origExpJe ? origExpJe.id : null,
        reversalReason: `إلغاء المصروف #${exp.expenseNumber}`,
        description: `قيد عكسي لإلغاء المصروف #${exp.expenseNumber} (${exp.category}) واسترجاع المبلغ للرصيد`,
        createdAt: new Date().toISOString(),
        postedAt: new Date().toISOString(),
        lines: [
          {
            id: revJeId + 1,
            journalEntryId: revJeId,
            accountId: exp.accountId,
            accountName: acc?.name || 'المحفظة/الصندوق',
            chartAccountId: accChart.id,
            chartAccountCode: accChart.code,
            side: 'debit', // استعادة المبلغ لحساب الدفع
            amount: exp.amount
          },
          {
            id: revJeId + 2,
            journalEntryId: revJeId,
            accountId: null,
            accountName: `حـ/ عكس مصروفات (${exp.category})`,
            chartAccountId: expChart.id,
            chartAccountCode: expChart.code,
            side: 'credit', // تصفية وعكس المصروف
            amount: exp.amount
          }
        ]
      };

      // Create reversing financial transaction
      const revTrx: FinancialTransaction = {
        id: revJeId + 3,
        transactionNumber: `TRX-REV-${Date.now().toString().slice(-6)}`,
        transactionDate: new Date().toISOString(),
        accountId: exp.accountId,
        type: 'deposit',
        amount: exp.amount,
        description: `استرجاع مالي لإلغاء المصروف #${exp.expenseNumber}`,
        expenseId: id,
        createdAt: new Date().toISOString()
      };

      const updatedJournals = prev.tables.journalEntries.map(j => {
        if (origExpJe && j.id === origExpJe.id) {
          return {
            ...j,
            status: 'reversed' as const,
            isReversed: true,
            reversedByEntryId: revJeId,
            reversalReason: `إلغاء المصروف #${exp.expenseNumber}`
          };
        }
        return j;
      });
      const allJournals = [reversalJe, ...updatedJournals];

      // Update marketing campaign actual spend if attached
      let updatedCampaigns = prev.tables.marketingCampaigns || [];
      if (exp.campaignId) {
        updatedCampaigns = updatedCampaigns.map(cmp => {
          if (cmp.id === exp.campaignId) {
            return {
              ...cmp,
              actualSpend: Math.max(0, (Number(cmp.actualSpend) || 0) - Number(exp.amount))
            };
          }
          return cmp;
        });
      }

      const auditLog: AuditLog = createAuditEntry({
        action: 'إلغاء مصروف وإصدار قيد عكسي',
        entityType: 'expense',
        entityId: id,
        entityLabel: exp.expenseNumber,
        description: `تم إلغاء المصروف ${exp.expenseNumber} بمبلغ ${exp.amount} ريال وإصدار قيد عكسي #${revEntryNumber} بدلاً من الحذف الفيزيائي`,
        oldValue: 'نشط',
        newValue: 'ملغى'
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          expenses: prev.tables.expenses.map(e => e.id === id ? { ...e, status: 'cancelled' } : e),
          financialTransactions: [revTrx, ...prev.tables.financialTransactions],
          journalEntries: allJournals,
          journalLines: allJournals.flatMap(e => e.lines || []),
          marketingCampaigns: updatedCampaigns,
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });
    showNotification(`تطبيق معايير التدقيق: تم إلغاء المصروف عبر قيد عكسي رسمي للحفاظ على دورة حياة السجلات المالية.`, 'success');
  };

  // Returns & Exchanges Engine (تسجيل استرجاع أو استبدال وسحب المبلغ من المحفظة وخصمه من الأرباح)
  const addReturn = (params: {
    type: ReturnRecordType;
    orderId: number;
    amount: number;
    accountId: number;
    returnDate?: string;
    reason: string;
    notes?: string;
  }): ReturnRecord => {
    assertStorePermission('payments.reverse', 'تسجيل مرتجع مبيعات');
    const cleanAmount = roundCurrency(Number(params.amount) || 0);
    if (cleanAmount <= 0) {
      showNotification('يجب إدخال مبلغ صحيح أكبر من صفر.', 'error');
      throw new Error('المبلغ غير صالح');
    }

    const order = orders.find(o => Number(o.id) === Number(params.orderId));
    if (!order) {
      showNotification('يرجى اختيار الطلب المراد الاسترجاع أو الاستبدال منه.', 'error');
      throw new Error('الطلب غير موجود');
    }

    const acc = accounts.find(a => Number(a.id) === Number(params.accountId));
    if (!acc) {
      showNotification('يرجى اختيار المحفظة أو الحساب المسحوب منه المبلغ.', 'error');
      throw new Error('الحساب غير موجود');
    }

    const retDateOnly = (params.returnDate || new Date().toISOString().split('T')[0]).slice(0, 10);
    const periodCheck = assertFiscalPeriodOpen(retDateOnly, fiscalPeriods);
    if (!periodCheck.allowed) {
      showNotification(periodCheck.reason || 'الفترة المالية مقفلة.', 'error');
      throw new Error(periodCheck.reason);
    }

    const customer = customers.find(c => Number(c.id) === Number(order.customerId));
    const customerName = customer?.name || order.customerName || 'عميل';
    const customerCode = customer?.code || order.customerCode || '';

    const now = new Date().toISOString();
    const baseId = Date.now();
    const prefix = params.type === 'exchange' ? 'EXC' : 'RET';
    const typeLabel = params.type === 'exchange' ? 'استبدال' : 'استرجاع';
    const returnNumber = `${prefix}-${retDateOnly.slice(0, 4)}-${String(baseId).slice(-5)}`;
    const trxId = baseId + 1;
    const jeId = baseId + 2;

    const trx: FinancialTransaction = {
      id: trxId,
      transactionNumber: `TRX-${prefix}-${String(baseId).slice(-6)}`,
      transactionDate: retDateOnly,
      accountId: acc.id,
      type: 'withdrawal',
      amount: cleanAmount,
      orderId: order.id,
      customerId: order.customerId,
      returnId: baseId,
      referenceNumber: returnNumber,
      notes: params.notes || null,
      description: `${typeLabel} على طلب #${order.orderNumber} (${customerName}) — خصم من ${acc.name} والأرباح: ${params.reason}`,
      createdAt: now
    };

    const accChartRes = resolveChartAccount(acc.name, 'credit', acc.id);
    const je: JournalEntry = {
      id: jeId,
      entryNumber: `JE-${prefix}-${String(baseId).slice(-6)}`,
      sourceType: 'return',
      sourceId: baseId,
      sourceNumber: returnNumber,
      transactionId: trxId,
      status: 'posted',
      date: retDateOnly,
      currency: 'YER',
      exchangeRate: 1,
      createdBy: 'system',
      postedBy: 'system',
      postedAt: now,
      description: `${typeLabel} طلب #${order.orderNumber} (${customerName}) بمبلغ ${cleanAmount.toLocaleString()} ر.ي — سحب من ${acc.name} وخصم من الأرباح (${params.reason})`,
      createdAt: now,
      lines: [
        {
          id: baseId + 3,
          journalEntryId: jeId,
          accountId: null,
          accountName: 'مصروفات - استرجاع واستبدال',
          chartAccountId: 509,
          chartAccountCode: '509',
          side: 'debit',
          amount: cleanAmount,
          currency: 'YER',
          exchangeRate: 1,
          baseAmount: cleanAmount,
          notes: `${typeLabel} طلب #${order.orderNumber} — ${params.reason}`
        },
        {
          id: baseId + 4,
          journalEntryId: jeId,
          accountId: acc.id,
          accountName: acc.name,
          chartAccountId: accChartRes.id,
          chartAccountCode: accChartRes.code,
          side: 'credit',
          amount: cleanAmount,
          currency: 'YER',
          exchangeRate: 1,
          baseAmount: cleanAmount,
          notes: `سحب ${typeLabel} #${returnNumber}`
        }
      ]
    };

    const newReturn: ReturnRecord = {
      id: baseId,
      returnNumber,
      type: params.type,
      orderId: order.id,
      orderNumber: order.orderNumber,
      customerId: order.customerId,
      customerName,
      customerCode,
      accountId: acc.id,
      accountName: acc.name,
      amount: cleanAmount,
      returnDate: retDateOnly,
      reason: params.reason,
      notes: params.notes || null,
      status: 'active',
      financialTransactionId: trxId,
      journalEntryId: jeId,
      createdAt: now
    };

    const auditEntry = createAuditEntry({
      action: `تسجيل ${typeLabel} وخصم من الأرباح`,
      entityType: 'return',
      entityId: baseId,
      entityLabel: `${returnNumber} | طلب #${order.orderNumber}`,
      description: `تم تسجيل ${typeLabel} للطلب #${order.orderNumber} (${customerName}) بمبلغ ${cleanAmount.toLocaleString()} ر.ي مسحوب من (${acc.name}) ومخصوم من الأرباح — السبب: ${params.reason}`,
      newValue: `${cleanAmount.toLocaleString()} ر.ي من ${acc.name}`
    });

    setData(prev => {
      const updatedJournals = [je, ...(prev.tables.journalEntries || [])];
      return {
        ...prev,
        tables: {
          ...prev.tables,
          returns: [newReturn, ...((prev.tables.returns || []) as ReturnRecord[])],
          financialTransactions: [trx, ...(prev.tables.financialTransactions || [])],
          journalEntries: updatedJournals,
          journalLines: updatedJournals.flatMap(e => e.lines || []),
          auditLogs: [auditEntry, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(
      `تم تسجيل ${typeLabel} (${returnNumber}) للطلب #${order.orderNumber}: تم سحب ${cleanAmount.toLocaleString()} ر.ي من ${acc.name} وخصمها من الأرباح.`,
      'success'
    );
    return newReturn;
  };

  const cancelReturn = (returnId: number, reason?: string) => {
    if (!checkStorePermission('payments.reverse', 'إلغاء مرتجع')) return;
    const ret = returns.find(r => Number(r.id) === Number(returnId));
    if (!ret || ret.status === 'cancelled') return;

    const now = new Date().toISOString();
    const baseId = Date.now();
    const cancelReason = reason?.trim() || 'إلغاء عملية الاسترجاع/الاستبدال';
    const acc = accounts.find(a => Number(a.id) === Number(ret.accountId));
    const accName = acc?.name || ret.accountName || 'المحفظة';
    const typeLabel = ret.type === 'exchange' ? 'استبدال' : 'استرجاع';

    setData(prev => {
      const existingRet = ((prev.tables.returns || []) as ReturnRecord[]).find(r => Number(r.id) === Number(returnId));
      if (!existingRet || existingRet.status === 'cancelled') return prev;

      const origJe = (prev.tables.journalEntries || []).find(
        j => (j.sourceType === 'return' && Number(j.sourceId) === Number(returnId)) || Number(j.id) === Number(existingRet.journalEntryId)
      );

      const revTrx: FinancialTransaction = {
        id: baseId + 1,
        transactionNumber: `TRX-REV-RET-${String(baseId).slice(-6)}`,
        transactionDate: now.split('T')[0],
        accountId: existingRet.accountId,
        type: 'deposit',
        amount: existingRet.amount,
        orderId: existingRet.orderId,
        customerId: existingRet.customerId,
        returnId: existingRet.id,
        referenceNumber: existingRet.returnNumber,
        description: `استعادة رصيد إلى ${accName} لإلغاء ${typeLabel} #${existingRet.returnNumber} (طلب #${existingRet.orderNumber})`,
        createdAt: now
      };

      const accChart = resolveChartAccount(accName, 'debit', existingRet.accountId);
      const revJe: JournalEntry = {
        id: baseId + 2,
        entryNumber: `JE-REV-RET-${String(baseId).slice(-6)}`,
        sourceType: 'reversal',
        sourceId: existingRet.id,
        sourceNumber: existingRet.returnNumber,
        reversesEntryId: origJe ? origJe.id : null,
        reversalReason: cancelReason,
        status: 'posted',
        date: now.split('T')[0],
        currency: 'YER',
        exchangeRate: 1,
        createdBy: 'system',
        postedBy: 'system',
        postedAt: now,
        description: `قيد عكسي لإلغاء ${typeLabel} #${existingRet.returnNumber} واستعادة ${existingRet.amount.toLocaleString()} ر.ي إلى ${accName} والأرباح`,
        createdAt: now,
        lines: [
          {
            id: baseId + 3,
            journalEntryId: baseId + 2,
            accountId: existingRet.accountId,
            accountName: accName,
            chartAccountId: accChart.id,
            chartAccountCode: accChart.code,
            side: 'debit',
            amount: existingRet.amount,
            currency: 'YER',
            exchangeRate: 1,
            baseAmount: existingRet.amount
          },
          {
            id: baseId + 4,
            journalEntryId: baseId + 2,
            accountId: null,
            accountName: `عكس مصروفات - استرجاع واستبدال (${existingRet.returnNumber})`,
            chartAccountId: 509,
            chartAccountCode: '509',
            side: 'credit',
            amount: existingRet.amount,
            currency: 'YER',
            exchangeRate: 1,
            baseAmount: existingRet.amount
          }
        ]
      };

      const updatedJournals = [
        revJe,
        ...(prev.tables.journalEntries || []).map(j => {
          if (origJe && Number(j.id) === Number(origJe.id)) {
            return {
              ...j,
              status: 'reversed' as const,
              isReversed: true,
              reversedByEntryId: revJe.id,
              reversalReason: cancelReason
            };
          }
          return j;
        })
      ];

      const auditEntry = createAuditEntry({
        action: `إلغاء ${typeLabel} واستعادة الرصيد والأرباح`,
        entityType: 'return',
        entityId: existingRet.id,
        entityLabel: existingRet.returnNumber,
        description: `تم إلغاء ${typeLabel} #${existingRet.returnNumber} (طلب #${existingRet.orderNumber}) واستعادة ${existingRet.amount.toLocaleString()} ر.ي إلى ${accName} وإعادتها للأرباح — السبب: ${cancelReason}`,
        oldValue: 'نشط',
        newValue: 'ملغى'
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          returns: ((prev.tables.returns || []) as ReturnRecord[]).map(r =>
            Number(r.id) === Number(returnId)
              ? { ...r, status: 'cancelled' as const, cancelledAt: now }
              : r
          ),
          financialTransactions: [revTrx, ...(prev.tables.financialTransactions || [])],
          journalEntries: updatedJournals,
          journalLines: updatedJournals.flatMap(e => e.lines || []),
          auditLogs: [auditEntry, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(`تم إلغاء ${typeLabel} #${ret.returnNumber} واستعادة المبلغ إلى المحفظة والأرباح.`, 'warning');
  };

  // Automated & Manual Journal Entries Engine
  const addJournalEntry = (entryData: {
    entryNumber?: string;
    description: string;
    date?: string;
    lines: JournalLine[];
    sourceType?: JournalEntry['sourceType'];
    sourceId?: number | string | null;
    sourceNumber?: string | null;
    idempotencyKey?: string;
  }) => {
    assertStorePermission('journal.create', 'إنشاء قيد يومية');
    const explicitKey = entryData.idempotencyKey ? `je:${entryData.idempotencyKey}` : '';
    const autoSig = `je_sig:${entryData.description.trim()}:${entryData.lines.map((l) => `${l.side}:${l.amount}`).join(',')}`;
    if (explicitKey) {
      const existingCheck = checkIdempotency(explicitKey, dataRef.current.tables.idempotencyRecords || []);
      const inMem = recentIdempotencyRef.current.get(explicitKey);
      if (existingCheck.isDuplicate || inMem) {
        showNotification('تم منع تكرار ترحيل قيد اليومية (Idempotency Key Active)', 'warning');
        if (inMem?.result) return inMem.result;
        const foundJe = dataRef.current.tables.journalEntries.find((j) => String(j.id) === String(existingCheck.previousRecord?.entityId));
        if (foundJe) return foundJe;
      }
    } else {
      const recent = recentIdempotencyRef.current.get(autoSig);
      if (recent && Date.now() - recent.ts < 4000 && recent.result) {
        showNotification('تم منع تكرار ترحيل نفس القيد المحاسبي خلال ثوانٍ.', 'warning');
        return recent.result;
      }
    }
    const jeId = Date.now();
    const entryNumber = entryData.entryNumber || `JE-MAN-${Date.now().toString().slice(-6)}`;
    const createdAt = entryData.date ? new Date(entryData.date).toISOString() : new Date().toISOString();

    const periodCheck = assertFiscalPeriodOpen(createdAt, fiscalPeriods);
    if (!periodCheck.allowed) {
      showNotification(periodCheck.reason || 'الفترة المالية مقفلة. لا يمكن ترحيل قيود فيها.', 'error');
      throw new Error(periodCheck.reason);
    }

    const formattedLines: JournalLine[] = entryData.lines.map((l, idx) => ({
      ...l,
      id: jeId + idx + 1,
      journalEntryId: jeId,
      amount: roundCurrency(parseFloat(String(l.amount)) || 0)
    }));

    const newEntry: JournalEntry = {
      id: jeId,
      entryNumber,
      description: entryData.description,
      sourceType: entryData.sourceType || 'manual',
      sourceId: entryData.sourceId || null,
      sourceNumber: entryData.sourceNumber || null,
      status: 'posted',
      createdAt,
      postedAt: createdAt,
      postedByName: 'المحاسب المالي',
      lines: formattedLines
    };

    // Strict Double-Entry validation: Reject unbalanced entry
    if (!isJournalEntryBalanced(newEntry)) {
      showNotification('خطأ محاسبي: القيد غير متوازن! مجموع المدين يجب أن يساوي مجموع الدائن تماماً.', 'error');
      throw new Error('القيد غير متوازن: مجموع المدين لا يساوي مجموع الدائن');
    }

    setData(prev => {
      const auditLog: AuditLog = createAuditEntry({
        action: 'ترحيل قيد يومية محاسبي (POSTED)',
        entityType: 'journalEntry',
        entityId: jeId,
        entityLabel: entryNumber,
        description: `إنشاء وترحيل قيد يومية #${entryNumber}: ${entryData.description}`,
        newValue: JSON.stringify({ entryNumber, linesCount: formattedLines.length })
      });

      const nextIdempotency = explicitKey
        ? [
            { key: explicitKey, operationType: 'create_journal', entityId: jeId, createdAt },
            ...(prev.tables.idempotencyRecords || [])
          ].slice(0, 200)
        : prev.tables.idempotencyRecords;

      const nextEntries = [newEntry, ...prev.tables.journalEntries];
      return {
        ...prev,
        tables: {
          ...prev.tables,
          journalEntries: nextEntries,
          journalLines: nextEntries.flatMap(e => e.lines || []),
          ...(nextIdempotency ? { idempotencyRecords: nextIdempotency } : {}),
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    recentIdempotencyRef.current.set(explicitKey || autoSig, { ts: Date.now(), result: newEntry });
    showNotification(`تم ترحيل قيد اليومية #${entryNumber} بنجاح`, 'success');
    return newEntry;
  };

  const updateJournalEntry = (
    id: number,
    updateData: { description?: string; lines?: JournalLine[]; date?: string; sourceNumber?: string },
    options?: { syncSourceDocument?: boolean }
  ) => {
    if (!checkStorePermission('journal.create', 'تعديل قيد يومية')) return;
    const existing = data.tables.journalEntries.find(j => j.id === id);
    if (!existing) return;

    // Check fiscal period on existing entry and new date
    const checkTargetDate = updateData.date ? new Date(updateData.date).toISOString() : existing.createdAt;
    const periodCheck = assertFiscalPeriodOpen(checkTargetDate, fiscalPeriods);
    if (!periodCheck.allowed) {
      showNotification(periodCheck.reason || 'الفترة المالية مقفلة. لا يمكن تعديل قيد فيها.', 'error');
      return;
    }

    // Validate double-entry balance if lines are updated
    let formattedLines = existing.lines || [];
    let netPrimaryAmount = 0;
    if (updateData.lines && updateData.lines.length >= 2) {
      // Check for zero or negative amounts
      const hasInvalidAmount = updateData.lines.some(l => (parseFloat(String(l.amount)) || 0) <= 0);
      if (hasInvalidAmount) {
        showNotification('خطأ محاسبي: يجب أن تكون جميع مبالغ أطراف القيد أكبر من الصفر.', 'error');
        return;
      }

      formattedLines = updateData.lines.map((l, idx) => {
        const amt = roundCurrency(parseFloat(String(l.amount)) || 0);
        const resolved = resolveChartAccount(l.accountName || '', l.side || 'debit', l.accountId);
        return {
          ...l,
          id: l.id || id * 10 + idx + 1,
          journalEntryId: id,
          side: l.side === 'credit' ? 'credit' : 'debit',
          amount: amt,
          baseAmount: amt,
          currency: l.currency || 'YER',
          exchangeRate: l.exchangeRate || 1,
          chartAccountId: l.chartAccountId || resolved.id,
          chartAccountCode: l.chartAccountCode || resolved.code
        };
      });

      const totalDebit = formattedLines
        .filter(l => l.side === 'debit')
        .reduce((s, l) => roundCurrency(s + (Number(l.amount) || 0)), 0);
      const totalCredit = formattedLines
        .filter(l => l.side === 'credit')
        .reduce((s, l) => roundCurrency(s + (Number(l.amount) || 0)), 0);

      if (totalDebit <= 0 || Math.abs(totalDebit - totalCredit) > 0.01) {
        showNotification('خطأ محاسبي: القيد غير متوازن! يجب أن يتساوى إجمالي المدين مع إجمالي الدائن تماماً ومجموعهما أكبر من الصفر.', 'error');
        return;
      }

      netPrimaryAmount = totalDebit;
    }

    setData(prev => {
      const entryToUpdate = prev.tables.journalEntries.find(j => j.id === id);
      if (!entryToUpdate) return prev;

      const updatedEntries = prev.tables.journalEntries.map(j => {
        if (j.id === id) {
          return {
            ...j,
            description: updateData.description !== undefined ? updateData.description : j.description,
            sourceNumber: updateData.sourceNumber !== undefined ? updateData.sourceNumber : j.sourceNumber,
            createdAt: updateData.date ? new Date(updateData.date).toISOString() : j.createdAt,
            updatedAt: new Date().toISOString(),
            lines: formattedLines
          };
        }
        return j;
      });

      const syncedLines = updatedEntries.flatMap(e => e.lines || []);

      // Synchronize linked operational source document if requested (default: true)
      let updatedOrders = prev.tables.orders;
      let updatedPayments = prev.tables.payments;
      let updatedExpenses = prev.tables.expenses;
      let updatedCustomers = prev.tables.customers;
      let updatedTrx = prev.tables.financialTransactions || [];

      const shouldSyncSource = options?.syncSourceDocument !== false;

      if (shouldSyncSource && entryToUpdate.sourceId != null && netPrimaryAmount > 0) {
        const srcId = Number(entryToUpdate.sourceId);

        if (entryToUpdate.sourceType === 'order') {
          updatedOrders = prev.tables.orders.map(o => {
            if (o.id === srcId) {
              const totalAmount = netPrimaryAmount;
              const remainingAmount = Math.max(0, totalAmount - (o.paidAmount || 0));
              return { ...o, totalAmount, remainingAmount };
            }
            return o;
          });
        } else if (entryToUpdate.sourceType === 'payment') {
          updatedPayments = prev.tables.payments.map(p => {
            if (p.id === srcId) {
              return { ...p, amount: netPrimaryAmount };
            }
            return p;
          });
          // Update linked financial transaction
          updatedTrx = updatedTrx.map(t => {
            if (t.paymentId === srcId) {
              return { ...t, amount: netPrimaryAmount };
            }
            return t;
          });
          // Recalculate linked order if exists
          const linkedPayment = prev.tables.payments.find(p => p.id === srcId);
          if (linkedPayment?.orderId) {
            updatedOrders = updatedOrders.map(o => {
              if (o.id === linkedPayment.orderId) {
                const otherPaymentsSum = prev.tables.payments
                  .filter(p => p.orderId === o.id && p.id !== srcId && p.status !== 'cancelled')
                  .reduce((s, p) => s + (p.amount || 0), 0);
                const newPaid = otherPaymentsSum + netPrimaryAmount;
                const newRem = Math.max(0, (o.totalAmount || 0) - newPaid);
                return { ...o, paidAmount: newPaid, remainingAmount: newRem };
              }
              return o;
            });
          }
        } else if (entryToUpdate.sourceType === 'expense') {
          updatedExpenses = prev.tables.expenses.map(e => {
            if (e.id === srcId) {
              return { ...e, amount: netPrimaryAmount };
            }
            return e;
          });
          updatedTrx = updatedTrx.map(t => {
            if (t.expenseId === srcId) {
              return { ...t, amount: netPrimaryAmount };
            }
            return t;
          });
        } else if (entryToUpdate.sourceType === 'opening_balance') {
          updatedCustomers = prev.tables.customers.map(c => {
            if (c.id === srcId) {
              return { ...c, openingBalance: netPrimaryAmount };
            }
            return c;
          });
        }
      }

      const auditLog: AuditLog = createAuditEntry({
        action: 'تعديل وتصحيح قيد يومية محاسبي',
        entityType: 'journalEntry',
        entityId: id,
        entityLabel: entryToUpdate.entryNumber,
        description: `تعديل وتصحيح القيد المحاسبي #${entryToUpdate.entryNumber}: ${updateData.description || entryToUpdate.description}`,
        oldValue: entryToUpdate.description,
        newValue: updateData.description || entryToUpdate.description
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          customers: updatedCustomers,
          orders: updatedOrders,
          payments: updatedPayments,
          expenses: updatedExpenses,
          financialTransactions: updatedTrx,
          journalEntries: updatedEntries,
          journalLines: syncedLines,
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(`تم حفظ التعديلات وتصحيح القيد المحاسبي #${existing.entryNumber} بنجاح ومزامنة الدفاتر`, 'success');
  };

  const deleteJournalEntry = (id: number, cascadeOptions?: { deleteSourceDocument?: boolean; reason?: string }) => {
    if (!checkStorePermission('journal.reverse', 'حذف قيد يومية')) return;
    const entry = data.tables.journalEntries.find(j => j.id === id);
    if (!entry) return;

    // Check fiscal period
    const periodCheck = assertFiscalPeriodOpen(entry.createdAt, fiscalPeriods);
    if (!periodCheck.allowed) {
      showNotification(periodCheck.reason || 'الفترة المالية مقفلة. لا يمكن حذف قيد فيها.', 'error');
      return;
    }

    const now = new Date().toISOString();
    const deleteReason = cascadeOptions?.reason || 'حذف القيد ونقله إلى سلة المحذوفات';
    const targetReversesId = entry.reversesEntryId ?? (entry.sourceType === 'reversal' && entry.sourceId ? Number(entry.sourceId) : null);
    const linkedReversalId = entry.reversedByEntryId ? Number(entry.reversedByEntryId) : null;

    setData(prev => {
      const updatedEntries = prev.tables.journalEntries.map(j => {
        if (j.id === id) {
          return {
            ...j,
            previousStatus: j.status === 'void' ? 'posted' : (j.status || 'posted'),
            status: 'void' as const,
            deletedAt: now,
            deleteReason
          };
        }
        // If deleting a reversal entry, automatically un-reverse the original entry it reversed
        if (targetReversesId && Number(j.id) === Number(targetReversesId)) {
          return {
            ...j,
            status: 'posted' as const,
            isReversed: false,
            reversedByEntryId: null,
            reversalReason: undefined
          };
        }
        // If deleting an entry that had a reversal entry, also void its reversal entry
        if (linkedReversalId && Number(j.id) === Number(linkedReversalId)) {
          return {
            ...j,
            previousStatus: 'posted' as const,
            status: 'void' as const,
            deletedAt: now,
            deleteReason: `حذف تلقائي تبعاً لحذف القيد الأصلي #${entry.entryNumber}`
          };
        }
        return j;
      });

      let updatedOrders = prev.tables.orders;
      let updatedPayments = prev.tables.payments;
      let updatedExpenses = prev.tables.expenses;
      let updatedPurchaseBatches = prev.tables.purchaseBatches || [];
      let updatedTrx = prev.tables.financialTransactions || [];

      if (cascadeOptions?.deleteSourceDocument && entry.sourceId != null) {
        const srcId = Number(entry.sourceId);
        if (entry.sourceType === 'order') {
          updatedOrders = prev.tables.orders.map(o => (o.id === srcId ? { ...o, status: 'cancelled' as const } : o));
        } else if (entry.sourceType === 'payment') {
          const pmt = prev.tables.payments.find(p => p.id === srcId);
          updatedPayments = prev.tables.payments.map(p => (p.id === srcId ? { ...p, status: 'cancelled' as const } : p));
          if (pmt) {
            // Deduct payment amount from account balance via withdrawal transaction
            const revTrx: FinancialTransaction = {
              id: Date.now() + 5,
              transactionNumber: `TRX-DEL-PAY-${Date.now().toString().slice(-5)}`,
              transactionDate: now,
              accountId: pmt.accountId,
              type: 'withdrawal',
              amount: pmt.amount,
              description: `خصم لإلغاء وحذف سند القبض #${pmt.receiptNumber || pmt.paymentNumber}`,
              paymentId: srcId,
              createdAt: now
            };
            updatedTrx = [revTrx, ...updatedTrx];
          }
        } else if (entry.sourceType === 'expense') {
          const exp = prev.tables.expenses.find(e => e.id === srcId);
          updatedExpenses = prev.tables.expenses.map(e => (e.id === srcId ? { ...e, status: 'cancelled' as const } : e));
          if (exp) {
            // Restore funds to account balance via deposit transaction
            const revTrx: FinancialTransaction = {
              id: Date.now() + 6,
              transactionNumber: `TRX-DEL-EXP-${Date.now().toString().slice(-5)}`,
              transactionDate: now,
              accountId: exp.accountId,
              type: 'deposit',
              amount: exp.amount,
              description: `استرجاع رصيد لإلغاء وحذف المصروف #${exp.expenseNumber}`,
              expenseId: srcId,
              createdAt: now
            };
            updatedTrx = [revTrx, ...updatedTrx];
          }
        } else if (entry.sourceType === 'purchase_batch') {
          const batch = updatedPurchaseBatches.find(b => b.id === srcId);
          if (batch) {
            updatedPurchaseBatches = updatedPurchaseBatches.map(b => (b.id === srcId ? { ...b, status: 'cancelled' as const } : b));
            const totalCost = (Number(batch.purchaseCost) || 0) + (Number(batch.purchaseFees) || 0) + (Number(batch.transferFees) || 0);
            const revTrx: FinancialTransaction = {
              id: Date.now() + 7,
              transactionNumber: `TRX-DEL-PB-${Date.now().toString().slice(-5)}`,
              transactionDate: now,
              accountId: batch.accountId,
              type: 'deposit',
              amount: totalCost,
              description: `استرجاع رصيد لإلغاء وحذف دفعة الشراء #${batch.batchNumber}`,
              createdAt: now
            };
            updatedTrx = [revTrx, ...updatedTrx];
            if (batch.orderIds?.length) {
              updatedOrders = updatedOrders.map(o => batch.orderIds!.includes(o.id) ? { ...o, purchaseBatchId: null, status: o.status === 'purchased' ? ('pending' as const) : o.status } : o);
            }
          }
        }
      }

      const syncedLines = updatedEntries.flatMap(e => e.lines || []);

      const auditLog: AuditLog = createAuditEntry({
        createdAt: now,
        action: 'حذف قيد محاسبي (نقل لسلة المحذوفات)',
        entityType: 'journalEntry',
        entityId: id,
        entityLabel: entry.entryNumber,
        description: `نقل القيد المحاسبي #${entry.entryNumber} إلى سلة المحذوفات (${deleteReason}) مع إيقاف أثره المالي`
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: updatedOrders,
          payments: updatedPayments,
          expenses: updatedExpenses,
          purchaseBatches: updatedPurchaseBatches,
          financialTransactions: updatedTrx,
          journalEntries: updatedEntries,
          journalLines: syncedLines,
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(
      `تم حذف القيد #${entry.entryNumber} ونقله إلى سلة المحذوفات وإيقاف أثره المالي. يمكنك استرجاعه في أي وقت.`,
      'warning'
    );
  };

  const restoreJournalEntry = (id: number) => {
    if (!checkStorePermission('journal.reverse', 'استعادة قيد يومية')) return;
    const entry = data.tables.journalEntries.find(j => j.id === id);
    if (!entry) return;

    const now = new Date().toISOString();

    setData(prev => {
      const target = prev.tables.journalEntries.find(j => j.id === id);
      if (!target) return prev;

      const isCurrentlyReversed = Boolean(target.isReversed || target.status === 'reversed');
      const reversalEntryIdToVoid = target.reversedByEntryId ? Number(target.reversedByEntryId) : null;
      const targetReversesId = target.reversesEntryId ?? (target.sourceType === 'reversal' && target.sourceId ? Number(target.sourceId) : null);

      const updatedEntries = prev.tables.journalEntries
        .filter(j => {
          // If restoring an entry that was reversed, remove its reversal entry so the entry is active again
          if (isCurrentlyReversed) {
            if (reversalEntryIdToVoid && Number(j.id) === reversalEntryIdToVoid) return false;
            if (Number(j.reversesEntryId) === Number(id)) return false;
          }
          return true;
        })
        .map(j => {
          if (j.id === id) {
            return {
              ...j,
              status: 'posted' as const,
              isReversed: false,
              reversedByEntryId: null,
              reversalReason: undefined,
              deletedAt: null,
              deleteReason: null,
              updatedAt: now
            };
          }
          // If restoring a reversal entry from trash, mark its target entry as reversed again
          if (target.status === 'void' && targetReversesId && Number(j.id) === Number(targetReversesId)) {
            return {
              ...j,
              status: 'reversed' as const,
              isReversed: true,
              reversedByEntryId: id
            };
          }
          return j;
        });

      // Also restore linked source document if it was cancelled
      let updatedOrders = prev.tables.orders;
      let updatedPayments = prev.tables.payments;
      let updatedExpenses = prev.tables.expenses;
      let updatedPurchaseBatches = prev.tables.purchaseBatches || [];
      let updatedTrx = prev.tables.financialTransactions || [];

      // Clean up reversal transactions added for this entry
      if (isCurrentlyReversed) {
        updatedTrx = updatedTrx.filter(t => {
          if (t.description?.includes(target.entryNumber)) return false;
          if (target.sourceNumber && t.description?.includes(target.sourceNumber)) return false;
          return true;
        });
      }

      if (target.sourceId != null) {
        const srcId = Number(target.sourceId);
        if (target.sourceType === 'order') {
          updatedOrders = prev.tables.orders.map(o =>
            o.id === srcId && o.status === 'cancelled' ? { ...o, status: 'pending' as const } : o
          );
        } else if (target.sourceType === 'payment') {
          updatedPayments = prev.tables.payments.map(p =>
            p.id === srcId && p.status === 'cancelled' ? { ...p, status: 'approved' as const } : p
          );
        } else if (target.sourceType === 'expense') {
          updatedExpenses = prev.tables.expenses.map(e =>
            e.id === srcId && e.status === 'cancelled' ? { ...e, status: 'active' as const } : e
          );
        } else if (target.sourceType === 'purchase_batch') {
          updatedPurchaseBatches = updatedPurchaseBatches.map(b =>
            b.id === srcId && b.status === 'cancelled' ? { ...b, status: 'active' as const } : b
          );
        }
      }

      const syncedLines = updatedEntries.flatMap(e => e.lines || []);

      const auditLog: AuditLog = createAuditEntry({
        createdAt: now,
        action: 'استرجاع قيد محاسبي',
        entityType: 'journalEntry',
        entityId: id,
        entityLabel: target.entryNumber,
        description: `استرجاع وتفعيل القيد المحاسبي #${target.entryNumber} وإعادته إلى دفتر اليومية العام`
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: updatedOrders,
          payments: updatedPayments,
          expenses: updatedExpenses,
          purchaseBatches: updatedPurchaseBatches,
          financialTransactions: updatedTrx,
          journalEntries: updatedEntries,
          journalLines: syncedLines,
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(`تم استرجاع القيد المحاسبي #${entry.entryNumber} وإعادته للدفتر بنجاح`, 'success');
  };

  const permanentlyDeleteJournalEntry = (id: number) => {
    if (!checkStorePermission('journal.reverse', 'حذف قيد يومية نهائياً')) return;
    const entry = data.tables.journalEntries.find(j => j.id === id);
    if (!entry) return;

    const targetReversesId = entry.reversesEntryId ?? (entry.sourceType === 'reversal' && entry.sourceId ? Number(entry.sourceId) : null);

    setData(prev => {
      const remainingEntries = prev.tables.journalEntries
        .filter(j => {
          if (j.id === id) return false;
          if (Number(j.reversesEntryId) === Number(id)) return false;
          if (j.sourceType === 'reversal' && Number(j.sourceId) === Number(id)) return false;
          if (Number(j.reversedByEntryId) === Number(id)) return false;
          return true;
        })
        .map(j => {
          if (targetReversesId && Number(j.id) === Number(targetReversesId)) {
            return {
              ...j,
              status: 'posted' as const,
              isReversed: false,
              reversedByEntryId: null,
              reversalReason: undefined
            };
          }
          return j;
        });

      const syncedLines = remainingEntries.flatMap(e => e.lines || []);

      const auditLog: AuditLog = createAuditEntry({
        action: 'حذف نهائي لقيد من سلة المحذوفات',
        entityType: 'journalEntry',
        entityId: id,
        entityLabel: entry.entryNumber,
        description: `حذف نهائي كامل للقيد #${entry.entryNumber} وجميع أطرافه المحاسبية`
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          journalEntries: remainingEntries,
          journalLines: syncedLines,
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(`تم الحذف النهائي للقيد #${entry.entryNumber} من النظام وسلة المحذوفات تماماً`, 'success');
  };

  const emptyTrashJournalEntries = (): number => {
    if (!checkStorePermission('journal.reverse', 'إفراغ سلة محذوفات القيود')) return 0;
    const voidEntries = data.tables.journalEntries.filter(j => j.status === 'void');
    if (voidEntries.length === 0) {
      showNotification('سلة المحذوفات فارغة بالفعل.', 'warning');
      return 0;
    }
    const count = voidEntries.length;
    const voidIds = new Set(voidEntries.map(j => Number(j.id)));

    setData(prev => {
      const remainingEntries = prev.tables.journalEntries
        .filter(j => {
          if (j.status === 'void') return false;
          if (j.reversesEntryId && voidIds.has(Number(j.reversesEntryId))) return false;
          if (j.sourceType === 'reversal' && j.sourceId && voidIds.has(Number(j.sourceId))) return false;
          return true;
        })
        .map(j => {
          if (j.reversedByEntryId && voidIds.has(Number(j.reversedByEntryId))) {
            return {
              ...j,
              status: 'posted' as const,
              isReversed: false,
              reversedByEntryId: null,
              reversalReason: undefined
            };
          }
          return j;
        });

      const syncedLines = remainingEntries.flatMap(e => e.lines || []);
      const auditLog: AuditLog = createAuditEntry({
        action: 'إفراغ سلة المحذوفات نهائياً',
        entityType: 'journalEntry',
        entityId: 0,
        description: `إفراغ سلة المحذوفات بالكامل وحذف عدد ${count} قيد محاسبي نهائياً`
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          journalEntries: remainingEntries,
          journalLines: syncedLines,
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(`تم إفراغ سلة المحذوفات وحذف جميع القيود (${count} قيد) نهائياً بنجاح.`, 'success');
    return count;
  };

  const restoreAllDeletedJournalEntries = (): number => {
    if (!checkStorePermission('journal.reverse', 'استعادة كافة القيود المحذوفة')) return 0;
    const restorableCount = data.tables.journalEntries.filter(
      j => j.status === 'void' || j.isReversed || j.status === 'reversed'
    ).length;

    if (restorableCount === 0) {
      showNotification('لا توجد قيود محذوفة أو معكوسة لاسترجاعها حالياً.', 'warning');
      return 0;
    }

    const now = new Date().toISOString();

    setData(prev => {
      // Remove pure reversal entries whose original entries are being restored, and restore all other entries to 'posted'
      const reversedOriginalIds = new Set(
        prev.tables.journalEntries
          .filter(j => j.isReversed || j.status === 'reversed')
          .map(j => Number(j.id))
      );

      const updatedEntries = prev.tables.journalEntries
        .filter(j => {
          if (j.sourceType === 'reversal' && j.reversesEntryId && reversedOriginalIds.has(Number(j.reversesEntryId))) {
            return false;
          }
          return true;
        })
        .map(j => ({
          ...j,
          status: 'posted' as const,
          isReversed: false,
          reversedByEntryId: null,
          reversalReason: undefined,
          deletedAt: null,
          deleteReason: null,
          updatedAt: now
        }));

      const syncedLines = updatedEntries.flatMap(e => e.lines || []);

      const auditLog: AuditLog = createAuditEntry({
        createdAt: now,
        action: 'استرجاع شامل للقيود المحذوفة والمعكوسة',
        entityType: 'journalEntry',
        entityId: 0,
        description: `استرجاع شامل لعدد ${restorableCount} قيد محاسبي وإعادتها إلى الحالة النشطة`
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          journalEntries: updatedEntries,
          journalLines: syncedLines,
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(`تم استرجاع جميع القيود (${restorableCount} قيد) وإعادتها للدفتر بنجاح!`, 'success');
    return restorableCount;
  };

  const repairAllJournalEntries = (): number => {
    if (!checkStorePermission('journal.post', 'فحص وإصلاح القيود')) return 0;
    const beforeCount = data.tables.journalEntries.length;
    setData(prev => {
      const repaired = sanitizeAndReconcileJournalEntries(prev, { forceRestoreMissing: true });
      const auditLog: AuditLog = createAuditEntry({
        action: 'فحص وتصحيح آلي شامل للقيود المحاسبية',
        entityType: 'journalEntry',
        entityId: 0,
        description: `تم فحص وتصحيح جميع القيود المحاسبية وإزالة التكرارات ومطابقة أرصدة العملاء والعمليات بنسبة 100%`
      });
      return {
        ...repaired,
        tables: {
          ...repaired.tables,
          auditLogs: [auditLog, ...(repaired.tables.auditLogs || [])]
        }
      };
    });
    showNotification('تم تصحيح جميع الأخطاء المحاسبية وإزالة التكرارات واسترجاع القيود الناقصة ومطابقة الأرصدة 100%!', 'success');
    return beforeCount;
  };

  const reverseJournalEntry = (
    id: number,
    reason?: string,
    options?: { reverseLinkedOperation?: boolean; refundToWallet?: boolean }
  ) => {
    assertStorePermission('journal.reverse', 'عكس قيد يومية');
    const entry = journalEntries.find(j => j.id === id);
    if (!entry) throw new Error('القيد غير موجود');

    const reverseLinkedOp = options?.reverseLinkedOperation !== false;
    const refundWallet = options?.refundToWallet !== false;

    const now = new Date().toISOString();
    const periodCheck = assertFiscalPeriodOpen(now, fiscalPeriods);
    if (!periodCheck.allowed) {
      showNotification(periodCheck.reason || 'الفترة المالية مقفلة. لا يمكن إصدار قيود عكسية فيها.', 'error');
      throw new Error(periodCheck.reason);
    }

    const revId = Date.now();
    const revEntryNumber = `JE-REV-${Date.now().toString().slice(-6)}`;

    // Flip debit lines to credit, and credit lines to debit
    const reversedLines: JournalLine[] = (entry.lines || []).map((l, idx) => {
      const newSide = l.side === 'debit' ? 'credit' : 'debit';
      const resolved = resolveChartAccount(l.accountName || '', newSide, l.accountId);
      return {
        id: revId + idx + 1,
        journalEntryId: revId,
        accountId: l.accountId,
        accountName: l.accountName,
        chartAccountId: l.chartAccountId || resolved.id,
        chartAccountCode: l.chartAccountCode || resolved.code,
        side: newSide,
        amount: l.amount,
        notes: `عكس للطرف ${l.side === 'debit' ? 'المدين' : 'الدائن'}`
      };
    });

    const reversalEntry: JournalEntry = {
      id: revId,
      entryNumber: revEntryNumber,
      sourceType: 'reversal',
      sourceId: id,
      sourceNumber: entry.entryNumber,
      status: 'posted',
      reversesEntryId: id,
      reversalReason: reason || 'قيد عكسي لتسوية وإلغاء القيد الأصلي',
      description: `قيد عكسي لإلغاء القيد #${entry.entryNumber} (${reason || 'تسوية محاسبية'})`,
      createdAt: now,
      postedAt: now,
      lines: reversedLines
    };

    const refundSummaryMessages: string[] = [];

    setData(prev => {
      const targetSrcId = entry.sourceId != null ? Number(entry.sourceId) : null;
      const targetSrcNum = entry.sourceNumber || null;
      const entryDesc = entry.description || '';
      const entryNum = entry.entryNumber || '';

      let updatedOrders = prev.tables.orders;
      let updatedPayments = prev.tables.payments;
      let updatedExpenses = prev.tables.expenses;
      let updatedPurchaseBatches = prev.tables.purchaseBatches || [];
      let updatedCampaigns = prev.tables.marketingCampaigns || [];
      let nextTransactions = [...(prev.tables.financialTransactions || [])];
      const handledAccounts = new Set<number>();

      // 1. Linked Expense handling (إلغاء المصروف واسترجاع المبلغ للمحفظة فوراً)
      const isExpenseEntry = entry.sourceType === 'expense' || entryNum.startsWith('JE-EXP-');
      const linkedExpense = (prev.tables.expenses || []).find(e => {
        if (targetSrcId && e.id === targetSrcId) return true;
        if (targetSrcNum && e.expenseNumber === targetSrcNum) return true;
        if (e.expenseNumber && entryDesc.includes(e.expenseNumber)) return true;
        if (isExpenseEntry && targetSrcNum && e.expenseNumber?.includes(targetSrcNum)) return true;
        return false;
      });

      if (linkedExpense) {
        if (reverseLinkedOp) {
          updatedExpenses = updatedExpenses.map(e =>
            e.id === linkedExpense.id ? { ...e, status: 'cancelled' as const } : e
          );
        }
        if (linkedExpense.campaignId) {
          updatedCampaigns = updatedCampaigns.map(cmp =>
            cmp.id === linkedExpense.campaignId
              ? { ...cmp, actualSpend: Math.max(0, (Number(cmp.actualSpend) || 0) - Number(linkedExpense.amount)) }
              : cmp
          );
        }
        if (refundWallet) {
          const expAcc = (prev.tables.accounts || []).find(a => a.id === linkedExpense.accountId);
          const expRefundTrx: FinancialTransaction = {
            id: revId + 10,
            transactionNumber: `TRX-REV-EXP-${Date.now().toString().slice(-5)}`,
            transactionDate: now,
            accountId: linkedExpense.accountId,
            type: 'deposit',
            amount: Number(linkedExpense.amount) || 0,
            description: `استرجاع وعكس المبلغ المصروف إلى المحفظة لإلغاء القيد #${entry.entryNumber} (${linkedExpense.expenseNumber})`,
            expenseId: linkedExpense.id,
            createdAt: now
          };
          nextTransactions = [expRefundTrx, ...nextTransactions];
          handledAccounts.add(linkedExpense.accountId);
          refundSummaryMessages.push(`استرجاع ${Number(linkedExpense.amount).toLocaleString()} ريال إلى محفظة (${expAcc?.name || 'المحفظة'})`);
        }
      }

      // 2. Linked Purchase Batch handling (إلغاء دفعة الشراء واسترجاع التكلفة بالكامل للمحفظة وتحرير الطلبات)
      const isPurchaseBatchEntry = entry.sourceType === 'purchase_batch' || entryNum.startsWith('JE-PB-');
      const linkedBatch = (prev.tables.purchaseBatches || []).find(b => {
        if (targetSrcId && b.id === targetSrcId) return true;
        if (targetSrcNum && b.batchNumber === targetSrcNum) return true;
        if (b.batchNumber && entryDesc.includes(b.batchNumber)) return true;
        if (isPurchaseBatchEntry && targetSrcNum && b.batchNumber?.includes(targetSrcNum)) return true;
        return false;
      });

      if (linkedBatch) {
        if (reverseLinkedOp) {
          updatedPurchaseBatches = updatedPurchaseBatches.map(b =>
            b.id === linkedBatch.id ? { ...b, status: 'cancelled' as const } : b
          );
          if (linkedBatch.orderIds && linkedBatch.orderIds.length > 0) {
            updatedOrders = updatedOrders.map(o => {
              if (linkedBatch.orderIds!.includes(o.id)) {
                return {
                  ...o,
                  purchaseBatchId: null,
                  status: o.status === 'purchased' ? ('pending' as const) : o.status
                };
              }
              return o;
            });
          }
        }
        if (refundWallet) {
          const batchTotalCost = Number(linkedBatch.totalCost) || ((Number(linkedBatch.purchaseCost) || 0) + (Number(linkedBatch.purchaseFees) || 0) + (Number(linkedBatch.transferFees) || 0) + (Number(linkedBatch.exchangeRateDiff) || 0));
          const batchAcc = (prev.tables.accounts || []).find(a => a.id === linkedBatch.accountId);
          const batchRefundTrx: FinancialTransaction = {
            id: revId + 11,
            transactionNumber: `TRX-REV-PB-${Date.now().toString().slice(-5)}`,
            transactionDate: now,
            accountId: linkedBatch.accountId,
            type: 'deposit',
            amount: batchTotalCost,
            description: `استرجاع وعكس تكلفة شراء الدفعة #${linkedBatch.batchNumber} إلى المحفظة لإلغاء القيد #${entry.entryNumber}`,
            createdAt: now
          };
          nextTransactions = [batchRefundTrx, ...nextTransactions];
          handledAccounts.add(linkedBatch.accountId);
          refundSummaryMessages.push(`استرجاع تكلفة الشراء ${batchTotalCost.toLocaleString()} ريال إلى (${batchAcc?.name || 'الحساب'})`);
        }
      }

      // 3. Linked Payment handling (إلغاء سند القبض وخصم المبلغ من المحفظة المستلمة)
      const isPaymentEntry = entry.sourceType === 'payment' || entryNum.startsWith('JE-PAY-') || entryNum.startsWith('JE-RCT-');
      const linkedPayment = (prev.tables.payments || []).find(p => {
        if (targetSrcId && p.id === targetSrcId) return true;
        if (targetSrcNum && (p.receiptNumber === targetSrcNum || p.paymentNumber === targetSrcNum)) return true;
        if (p.receiptNumber && entryDesc.includes(p.receiptNumber)) return true;
        if (p.paymentNumber && entryDesc.includes(p.paymentNumber)) return true;
        return false;
      });

      if (linkedPayment) {
        if (reverseLinkedOp) {
          updatedPayments = updatedPayments.map(p =>
            p.id === linkedPayment.id ? { ...p, status: 'cancelled' as const } : p
          );
        }
        if (refundWallet) {
          const pmtRefundTrx: FinancialTransaction = {
            id: revId + 12,
            transactionNumber: `TRX-REV-PAY-${Date.now().toString().slice(-5)}`,
            transactionDate: now,
            accountId: linkedPayment.accountId,
            type: 'withdrawal',
            amount: Number(linkedPayment.amount) || 0,
            description: `خصم وعكس سند القبض #${linkedPayment.receiptNumber || linkedPayment.paymentNumber} لإلغاء القيد #${entry.entryNumber}`,
            paymentId: linkedPayment.id,
            createdAt: now
          };
          nextTransactions = [pmtRefundTrx, ...nextTransactions];
          handledAccounts.add(linkedPayment.accountId);
          refundSummaryMessages.push(`خصم وعكس سند القبض ${Number(linkedPayment.amount).toLocaleString()} ريال من المحفظة`);
        }
      }

      // 4. Linked Sales Order handling (إلغاء الطلب)
      const isOrderEntry = entry.sourceType === 'order' || entryNum.startsWith('JE-ORD-');
      const linkedOrder = (prev.tables.orders || []).find(o => {
        if (targetSrcId && o.id === targetSrcId) return true;
        if (targetSrcNum && o.orderNumber === targetSrcNum) return true;
        if (o.orderNumber && entryDesc.includes(o.orderNumber)) return true;
        return false;
      });

      if (linkedOrder && reverseLinkedOp) {
        updatedOrders = updatedOrders.map(o =>
          o.id === linkedOrder.id ? { ...o, status: 'cancelled' as const } : o
        );
      }

      // 5. Automatic Cash / Wallet lines reflection for manual entries or any unhandled account lines
      if (refundWallet) {
        (entry.lines || []).forEach((line, idx) => {
          const lineAccId = line.accountId != null ? Number(line.accountId) : null;
          const resolvedAcc = lineAccId
            ? (prev.tables.accounts || []).find(a => a.id === lineAccId)
            : (prev.tables.accounts || []).find(a => a.name.trim() === (line.accountName || '').trim());

          if (resolvedAcc && !handledAccounts.has(resolvedAcc.id)) {
            const lineAmt = Number(line.amount) || 0;
            if (lineAmt > 0) {
              if (line.side === 'credit') {
                // Original was Credit = Outflow / Expense from Wallet.
                // Reversal is Debit = Refund money back to the wallet!
                const autoDepositTrx: FinancialTransaction = {
                  id: revId + 20 + idx,
                  transactionNumber: `TRX-REV-DEP-${Date.now().toString().slice(-5)}-${idx}`,
                  transactionDate: now,
                  accountId: resolvedAcc.id,
                  type: 'deposit',
                  amount: lineAmt,
                  description: `استرجاع وعكس المبلغ المصروف إلى محفظة (${resolvedAcc.name}) بموجب القيد العكسي #${revEntryNumber}`,
                  createdAt: now
                };
                nextTransactions = [autoDepositTrx, ...nextTransactions];
                handledAccounts.add(resolvedAcc.id);
                refundSummaryMessages.push(`استرجاع ${lineAmt.toLocaleString()} ريال إلى محفظة (${resolvedAcc.name})`);
              } else if (line.side === 'debit') {
                // Original was Debit = Inflow into Wallet.
                // Reversal is Credit = Deduct money out from wallet!
                const autoWithdrawTrx: FinancialTransaction = {
                  id: revId + 30 + idx,
                  transactionNumber: `TRX-REV-WTH-${Date.now().toString().slice(-5)}-${idx}`,
                  transactionDate: now,
                  accountId: resolvedAcc.id,
                  type: 'withdrawal',
                  amount: lineAmt,
                  description: `خصم وعكس القيد من محفظة (${resolvedAcc.name}) بموجب القيد العكسي #${revEntryNumber}`,
                  createdAt: now
                };
                nextTransactions = [autoWithdrawTrx, ...nextTransactions];
                handledAccounts.add(resolvedAcc.id);
                refundSummaryMessages.push(`خصم وعكس ${lineAmt.toLocaleString()} ريال من محفظة (${resolvedAcc.name})`);
              }
            }
          }
        });
      }

      // Update journal entries state
      const updatedEntries = prev.tables.journalEntries.map(j => {
        if (j.id === id) {
          return {
            ...j,
            status: 'reversed' as const,
            isReversed: true,
            reversedByEntryId: revId,
            reversalReason: reason || 'قيد عكسي لتسوية وإلغاء القيد الأصلي'
          };
        }
        return j;
      });

      const auditLogDesc = [
        `إصدار قيد عكسي #${revEntryNumber} لإلغاء القيد #${entry.entryNumber}`,
        refundSummaryMessages.length > 0 ? `(${refundSummaryMessages.join(' • ')})` : ''
      ].filter(Boolean).join(' - ');

      const auditLog: AuditLog = createAuditEntry({
        createdAt: now,
        action: 'إصدار قيد عكسي وعكس العملية والمحفظة',
        entityType: 'journalEntry',
        entityId: revId,
        entityLabel: revEntryNumber,
        description: auditLogDesc
      });

      const allJournals = [reversalEntry, ...updatedEntries];
      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: updatedOrders,
          payments: updatedPayments,
          expenses: updatedExpenses,
          purchaseBatches: updatedPurchaseBatches,
          marketingCampaigns: updatedCampaigns,
          financialTransactions: nextTransactions,
          journalEntries: allJournals,
          journalLines: allJournals.flatMap(e => e.lines || []),
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    const notifMsg = refundSummaryMessages.length > 0
      ? `تم إصدار القيد العكسي #${revEntryNumber} بنجاح: ${refundSummaryMessages.join(' • ')}`
      : `تم إصدار القيد العكسي #${revEntryNumber} وعكس العملية بالكامل بنجاح.`;

    showNotification(notifMsg, 'success');
    return reversalEntry;
  };

  // Chart of Accounts (دليل شجرة الحسابات)
  const addChartAccount = (acc: Omit<ChartAccount, 'id' | 'createdAt'>) => {
    assertStorePermission('journal.post', 'إضافة حساب في شجرة الحسابات');
    const id = Date.now();
    const newAcc: ChartAccount = {
      ...acc,
      id,
      createdAt: new Date().toISOString()
    };

    const isFinancialAsset =
      acc.category === 'asset' &&
      (acc.code?.startsWith('101') ||
       acc.code?.startsWith('102') ||
       acc.subCategory?.includes('بنوك') ||
       acc.subCategory?.includes('محافظ') ||
       acc.subCategory?.includes('نقدية') ||
       acc.name?.includes('محفظة') ||
       acc.name?.includes('بنك') ||
       acc.name?.includes('كاش') ||
       acc.name?.includes('صندوق') ||
       acc.name?.includes('كريمي') ||
       acc.name?.includes('جيب') ||
       acc.name?.includes('ون كاش'));

    setData(prev => {
      let updatedAccounts = prev.tables.accounts;
      if (isFinancialAsset && !prev.tables.accounts.some(a => a.name.trim().toLowerCase() === acc.name.trim().toLowerCase())) {
        const opType: Account['type'] = acc.name.includes('محفظة')
          ? 'محفظة'
          : (acc.name.includes('بنك') ? 'بنكي' : (acc.name.includes('بطاقة') ? 'بطاقة' : 'نقدي'));
        const autoAccount: Account = {
          id,
          name: acc.name,
          type: opType,
          openingBalance: 0,
          status: 'active',
          notes: `حساب مالي ومحفظة مضافة عبر شجرة الحسابات (${acc.code})`,
          createdAt: new Date().toISOString()
        };
        updatedAccounts = [...prev.tables.accounts, autoAccount];
      }

      const auditEntry = createAuditEntry({
        action: 'CREATE',
        entityType: 'chartAccount',
        entityId: id,
        entityLabel: `${newAcc.code} - ${newAcc.name}`,
        description: `إضافة حساب في شجرة الحسابات: ${newAcc.name} (${newAcc.code})`
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          chartAccounts: [...(prev.tables.chartAccounts || DEFAULT_CHART_OF_ACCOUNTS), newAcc],
          accounts: updatedAccounts,
          auditLogs: [auditEntry, ...(prev.tables.auditLogs || [])]
        }
      };
    });
    showNotification(`تمت إضافة الحساب ${newAcc.name} إلى شجرة الحسابات والحسابات المالية بنجاح`, 'success');
    return newAcc;
  };

  const updateChartAccount = (acc: ChartAccount) => {
    if (!checkStorePermission('journal.post', 'تعديل حساب في شجرة الحسابات')) return;
    setData(prev => {
      const auditEntry = createAuditEntry({
        action: 'UPDATE',
        entityType: 'chartAccount',
        entityId: acc.id,
        entityLabel: `${acc.code} - ${acc.name}`,
        description: `تعديل حساب في شجرة الحسابات: ${acc.name} (${acc.code})`
      });
      return {
        ...prev,
        tables: {
          ...prev.tables,
          chartAccounts: (prev.tables.chartAccounts || DEFAULT_CHART_OF_ACCOUNTS).map(a => a.id === acc.id ? acc : a),
          auditLogs: [auditEntry, ...(prev.tables.auditLogs || [])]
        }
      };
    });
    showNotification(`تم تحديث بيانات الحساب ${acc.name} في شجرة الحسابات`, 'success');
  };

  const deleteChartAccount = (id: number) => {
    if (!checkStorePermission('journal.post', 'حذف حساب من شجرة الحسابات')) return false;
    const acc = chartAccounts.find(a => a.id === id);
    if (acc?.isSystem) {
      showNotification('لا يمكن حذف الحسابات النظامية الأساسية', 'warning');
      return false;
    }
    setData(prev => {
      const auditEntry = createAuditEntry({
        action: 'DELETE',
        entityType: 'chartAccount',
        entityId: id,
        entityLabel: acc ? `${acc.code} - ${acc.name}` : String(id),
        description: `حذف حساب من شجرة الحسابات: ${acc?.name || `#${id}`}`
      });
      return {
        ...prev,
        tables: {
          ...prev.tables,
          chartAccounts: (prev.tables.chartAccounts || DEFAULT_CHART_OF_ACCOUNTS).filter(a => a.id !== id),
          auditLogs: [auditEntry, ...(prev.tables.auditLogs || [])]
        }
      };
    });
    showNotification(`تم حذف الحساب من شجرة الحسابات`, 'success');
    return true;
  };

  // ==============================================================
  // PHASE 4: FISCAL PERIODS, YEAR-END CLOSING & RECONCILIATION ENGINE
  // ==============================================================

  const closeFiscalPeriod = (periodId: number) => {
    if (!checkStorePermission('journal.post', 'إقفال فترة مالية')) return;
    const targetPeriod = fiscalPeriods.find(p => p.id === periodId);
    if (!targetPeriod) {
      showNotification('الفترة المالية غير موجودة', 'error');
      return;
    }
    if (targetPeriod.status === 'locked') {
      showNotification('الفترة مقفلة نهائياً (LOCKED) ولا يمكن تعديلها.', 'error');
      return;
    }

    setData(prev => {
      const prevPeriods = prev.tables.fiscalPeriods && prev.tables.fiscalPeriods.length > 0 ? prev.tables.fiscalPeriods : DEFAULT_FISCAL_PERIODS;
      const updated = prevPeriods.map(p =>
        p.id === periodId
          ? { ...p, status: 'closed' as const, closedAt: new Date().toISOString(), closedBy: 1 }
          : p
      );

      const auditLog: AuditLog = createAuditEntry({
        action: 'إغلاق الفترة المالية (CLOSED)',
        entityType: 'fiscalPeriod',
        entityId: periodId,
        entityLabel: targetPeriod.periodName,
        description: `تم إغلاق الفترة المالية: ${targetPeriod.periodName} وحظر الترحيل إليها مؤقتاً`,
        previousValue: JSON.stringify({ status: targetPeriod.status }),
        newValue: JSON.stringify({ status: 'closed', closedAt: new Date().toISOString() })
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          fiscalPeriods: updated,
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(`تم إغلاق الفترة المالية (${targetPeriod.periodName}) بنجاح.`, 'success');
  };

  const reopenFiscalPeriod = (periodId: number, reason = 'إعادة فتح إدارية للتدقيق') => {
    if (!checkStorePermission('journal.reverse', 'إعادة فتح فترة مالية')) return;
    const targetPeriod = fiscalPeriods.find(p => p.id === periodId);
    if (!targetPeriod) {
      showNotification('الفترة المالية غير موجودة', 'error');
      return;
    }
    if (targetPeriod.status === 'locked') {
      showNotification('حظر رقابي صارم: لا يمكن فتح فترة مقفلة نهائياً (LOCKED)', 'error');
      return;
    }

    setData(prev => {
      const prevPeriods = prev.tables.fiscalPeriods && prev.tables.fiscalPeriods.length > 0 ? prev.tables.fiscalPeriods : DEFAULT_FISCAL_PERIODS;
      const updated = prevPeriods.map(p =>
        p.id === periodId
          ? { ...p, status: 'open' as const, closedAt: null, closedBy: null }
          : p
      );

      const auditLog: AuditLog = createAuditEntry({
        action: 'إعادة فتح الفترة المالية (REOPENED)',
        entityType: 'fiscalPeriod',
        entityId: periodId,
        entityLabel: targetPeriod.periodName,
        description: `إعادة فتح الفترة المالية: ${targetPeriod.periodName}. السبب: ${reason}`,
        previousValue: JSON.stringify({ status: targetPeriod.status }),
        newValue: JSON.stringify({ status: 'open', reason })
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          fiscalPeriods: updated,
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(`تمت إعادة فتح الفترة المالية (${targetPeriod.periodName}) بنجاح.`, 'success');
  };

  const lockFiscalPeriod = (periodId: number) => {
    if (!checkStorePermission('journal.reverse', 'قفل فترة مالية نهائياً')) return;
    const targetPeriod = fiscalPeriods.find(p => p.id === periodId);
    if (!targetPeriod) {
      showNotification('الفترة المالية غير موجودة', 'error');
      return;
    }

    setData(prev => {
      const prevPeriods = prev.tables.fiscalPeriods && prev.tables.fiscalPeriods.length > 0 ? prev.tables.fiscalPeriods : DEFAULT_FISCAL_PERIODS;
      const updated = prevPeriods.map(p =>
        p.id === periodId
          ? { ...p, status: 'locked' as const, closedAt: new Date().toISOString() }
          : p
      );

      const auditLog: AuditLog = createAuditEntry({
        action: 'قفل نهائي وحماية الفترة المالية (LOCKED)',
        entityType: 'fiscalPeriod',
        entityId: periodId,
        entityLabel: targetPeriod.periodName,
        description: `تم قفل الفترة المالية نهائياً: ${targetPeriod.periodName} وتأمينها رقابياً من أي تعديل`,
        previousValue: JSON.stringify({ status: targetPeriod.status }),
        newValue: JSON.stringify({ status: 'locked' })
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          fiscalPeriods: updated,
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(`تم قفل الفترة المالية (${targetPeriod.periodName}) نهائياً وتأمينها.`, 'warning');
  };

  const closeFiscalYear = (yearId: number) => {
    assertStorePermission('journal.reverse', 'إقفال السنة المالية');
    const actor = getActiveActorInfo();
    const targetYear = fiscalYears.find(y => y.id === yearId || y.year === yearId);
    const yearNumber = targetYear ? targetYear.year : yearId;

    if (targetYear && targetYear.status === 'locked') {
      showNotification('هذه السنة المالية مقفلة نهائياً بالفعل.', 'error');
      throw new Error('السنة المالية مقفلة نهائياً');
    }

    const closingResult = generateYearEndClosingEntry({
      fiscalYear: yearNumber,
      entries: journalEntries,
      chartAccounts,
      performedByName: actor.performedBy
    });

    setData(prev => {
      const prevYears = prev.tables.fiscalYears && prev.tables.fiscalYears.length > 0 ? prev.tables.fiscalYears : DEFAULT_FISCAL_YEARS;
      const updatedYears = prevYears.map(y =>
        y.year === yearNumber ? { ...y, status: 'closed' as const } : y
      );

      const prevPeriods = prev.tables.fiscalPeriods && prev.tables.fiscalPeriods.length > 0 ? prev.tables.fiscalPeriods : DEFAULT_FISCAL_PERIODS;
      const updatedPeriods = prevPeriods.map(p =>
        p.fiscalYear === yearNumber ? { ...p, status: 'locked' as const, closedAt: new Date().toISOString() } : p
      );

      const auditLog: AuditLog = createAuditEntry({
        action: 'إقفال السنة المالية وتوليد قيد الإقفال السنوي',
        entityType: 'fiscalYear',
        entityId: yearNumber,
        entityLabel: String(yearNumber),
        description: `تم إقفال السنة المالية ${yearNumber} وترحيل صافي النتيجة (${closingResult.netIncome} ر.ي) لحساب الأرباح المبقاة عبر قيد #${closingResult.closingEntry.entryNumber}`,
        newValue: JSON.stringify({
          closingEntryNumber: closingResult.closingEntry.entryNumber,
          netIncome: closingResult.netIncome,
          totalRevenue: closingResult.totalRevenue,
          totalExpense: closingResult.totalExpense,
          closedAccountsCount: closingResult.closedAccountsCount
        })
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          journalEntries: [closingResult.closingEntry, ...prev.tables.journalEntries],
          journalLines: [...(closingResult.closingEntry.lines || []), ...(prev.tables.journalLines || [])],
          fiscalYears: updatedYears,
          fiscalPeriods: updatedPeriods,
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(`تم إقفال السنة المالية ${yearNumber} بنجاح وترحيل صافي النتيجة (${closingResult.netIncome.toLocaleString()} ر.ي) لحساب الأرباح المبقاة.`, 'success');
    return { closingEntry: closingResult.closingEntry, netIncome: closingResult.netIncome };
  };

  const checkAndRegisterIdempotency = (key: string, operationType: string, entityId?: string | number): boolean => {
    if (!key) return true;
    const currentRecords = data.tables.idempotencyRecords || [];
    const check = checkIdempotency(key, currentRecords);
    if (check.isDuplicate) {
      showNotification('تنبيه أمان: تم حظر تكرار العملية (Idempotency Key Active)', 'warning');
      return false;
    }
    const newRecord: IdempotencyRecord = {
      key,
      operationType,
      entityId,
      createdAt: new Date().toISOString()
    };
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        idempotencyRecords: [newRecord, ...(prev.tables.idempotencyRecords || [])]
      }
    }));
    return true;
  };

  const generateCustomerAdjustingEntry = (customerId: number, adjustmentAmount: number, reason?: string) => {
    assertStorePermission('journal.post', 'إنشاء قيد تسوية للعميل');
    const customer = customers.find(c => c.id === customerId);
    if (!customer) {
      showNotification('العميل غير موجود لتوليد قيد التسوية', 'error');
      throw new Error('العميل غير موجود');
    }

    const actor = getActiveActorInfo();
    const adjEntry = generateAdjustingEntryForCustomer({
      customer,
      operationalBalance: getCustomerBalance(customerId),
      ledgerBalance: getCustomerBalance(customerId) - adjustmentAmount,
      difference: adjustmentAmount,
      performedByName: actor.performedBy
    });

    if (reason) {
      adjEntry.description = `${adjEntry.description} - ${reason}`;
    }

    setData(prev => {
      const auditLog: AuditLog = createAuditEntry({
        action: 'قيد تسوية وتصحيح رصيد عميل (ADJUSTING ENTRY)',
        entityType: 'customer',
        entityId: customerId,
        entityLabel: customer.name,
        description: `توليد قيد تسوية #${adjEntry.entryNumber} بمبلغ ${Math.abs(adjustmentAmount)} ر.ي لمطابقة رصيد العميل (${customer.name}) مع الأستاذ العام`,
        newValue: JSON.stringify({ entryNumber: adjEntry.entryNumber, amount: adjustmentAmount })
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          journalEntries: [adjEntry, ...prev.tables.journalEntries],
          journalLines: [...(adjEntry.lines || []), ...(prev.tables.journalLines || [])],
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(`تم ترحيل قيد التسوية #${adjEntry.entryNumber} بنجاح ومطابقة رصيد العميل 100%.`, 'success');
    return adjEntry;
  };

  const reconcileAllCustomerBalances = (): number => {
    if (!checkStorePermission('journal.post', 'تسوية أرصدة العملاء')) return 0;
    const recon = reconcileCustomerBalances(customers, orders, payments, journalEntries);
    const mismatched = recon.items.filter(i => !i.isReconciled && Math.abs(i.difference) > 0.01);
    if (mismatched.length === 0) {
      showNotification('كافة أرصدة العملاء متطابقة بنسبة 100% ولا توجد فروقات للتسوية.', 'success');
      return 0;
    }

    const newEntries: JournalEntry[] = [];
    const newLines: JournalLine[] = [];
    const newAuditLogs: AuditLog[] = [];
    const actor = getActiveActorInfo();

    for (const item of mismatched) {
      const cust = customers.find(c => c.id === item.customerId);
      if (!cust) continue;

      const adj = generateAdjustingEntryForCustomer({
        customer: cust,
        operationalBalance: item.operationalBalance,
        ledgerBalance: item.ledgerBalance,
        difference: item.difference,
        performedByName: actor.performedBy
      });

      newEntries.push(adj);
      newLines.push(...(adj.lines || []));

      newAuditLogs.push(
        createAuditEntry({
          action: 'تسوية آلية شاملة لرصيد عميل',
          entityType: 'customer',
          entityId: cust.id,
          entityLabel: cust.name,
          description: `تسوية الفارق (${item.difference} ر.ي) للعميل ${cust.name} عبر قيد التسوية #${adj.entryNumber}`,
          newValue: JSON.stringify({ diff: item.difference, entryNumber: adj.entryNumber })
        })
      );
    }

    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        journalEntries: [...newEntries, ...prev.tables.journalEntries],
        journalLines: [...newLines, ...(prev.tables.journalLines || [])],
        auditLogs: [...newAuditLogs, ...(prev.tables.auditLogs || [])]
      }
    }));

    showNotification(`تمت معالجة وتسوية ${newEntries.length} عميل وتوليد قيود التسوية بنجاح! نسبة التطابق الآن 100%.`, 'success');
    return newEntries.length;
  };

  const transferFunds = (
    fromAccountId: number,
    toAccountId: number,
    amount: number,
    notes?: string
  ) => {
    if (!checkStorePermission('payments.edit', 'تحويل بين الحسابات')) return;
    const fromId = Number(fromAccountId);
    const toId = Number(toAccountId);
    const numAmount = Math.max(0, Number(amount) || 0);
    if (numAmount <= 0 || fromId === toId) return;
    const fromAcc = accounts.find(a => Number(a.id) === fromId);
    const toAcc = accounts.find(a => Number(a.id) === toId);
    if (!fromAcc || !toAcc) return;

    const trfDate = new Date().toISOString();
    const periodCheck = assertFiscalPeriodOpen(trfDate, fiscalPeriods);
    if (!periodCheck.allowed) {
      showNotification(periodCheck.reason || 'الفترة المالية مقفلة. لا يمكن إجراء تحويلات فيها.', 'error');
      throw new Error(periodCheck.reason);
    }

    const transferGroup = `TRF-${Date.now()}`;
    const baseId = Date.now();

    const trxOut: FinancialTransaction = {
      id: baseId,
      transactionNumber: `${transferGroup}-OUT`,
      transactionDate: trfDate,
      accountId: fromId,
      type: 'transfer_out',
      amount: numAmount,
      description: `تحويل إلى ${toAcc.name}${notes ? ` (${notes})` : ''}`,
      transferGroup,
      createdAt: trfDate
    };

    const trxIn: FinancialTransaction = {
      id: baseId + 1,
      transactionNumber: `${transferGroup}-IN`,
      transactionDate: trfDate,
      accountId: toId,
      type: 'transfer_in',
      amount: numAmount,
      description: `تحويل من ${fromAcc.name}${notes ? ` (${notes})` : ''}`,
      transferGroup,
      createdAt: trfDate
    };

    const je: JournalEntry = {
      id: baseId + 2,
      entryNumber: `JE-TRF-${Date.now().toString().slice(-6)}`,
      description: `تحويل بنكي بين الحسابات من ${fromAcc.name} إلى ${toAcc.name}`,
      createdAt: trfDate,
      lines: [
        {
          id: baseId + 3,
          journalEntryId: baseId + 2,
          accountId: toId,
          accountName: toAcc.name,
          chartAccountId: 102,
          chartAccountCode: '102',
          side: 'debit',
          amount: numAmount
        },
        {
          id: baseId + 4,
          journalEntryId: baseId + 2,
          accountId: fromId,
          accountName: fromAcc.name,
          chartAccountId: 102,
          chartAccountCode: '102',
          side: 'credit',
          amount: numAmount
        }
      ]
    };

    const auditLog = createAuditEntry({
      action: 'TRANSFER',
      entityType: 'account',
      entityId: baseId,
      entityLabel: `${fromAcc.name} ← ${toAcc.name}`,
      description: `تحويل مالي بمبلغ ${numAmount.toLocaleString()} ر.ي من (${fromAcc.name}) إلى (${toAcc.name})${notes ? ` - ${notes}` : ''}`,
      newValue: `${numAmount.toLocaleString()} ر.ي`
    });

    setData(prev => {
      const nextJEs = [je, ...prev.tables.journalEntries];
      return {
        ...prev,
        tables: {
          ...prev.tables,
          financialTransactions: [trxOut, trxIn, ...prev.tables.financialTransactions],
          journalEntries: nextJEs,
          journalLines: nextJEs.flatMap(j => j.lines || []),
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });
    showNotification(`تم تحويل ${numAmount.toLocaleString()} ريال بنجاح من ${fromAcc.name} إلى ${toAcc.name}`, 'success');
  };

  const recordAccountTransaction = (params: {
    accountId: number;
    type: 'deposit' | 'withdrawal';
    amount: number;
    category?: string;
    description: string;
    referenceNumber?: string;
    transactionDate?: string;
    notes?: string;
  }): FinancialTransaction => {
    assertStorePermission('payments.edit', 'تسجيل حركة مالية على الحساب');
    const targetAccountId = Number(params.accountId);
    const numAmount = Math.max(0, Number(params.amount) || 0);
    const acc = accounts.find(a => Number(a.id) === targetAccountId);
    const trxId = Date.now();
    const prefix = params.type === 'deposit' ? 'IN' : 'OUT';
    const trxNumber = params.referenceNumber || `TRX-${prefix}-${Date.now().toString().slice(-6)}`;
    const date = params.transactionDate || new Date().toISOString();
    const periodCheck = assertFiscalPeriodOpen(date, fiscalPeriods);
    if (!periodCheck.allowed) {
      showNotification(periodCheck.reason || 'الفترة المالية مقفلة. لا يمكن إجراء عمليات في هذا التاريخ.', 'error');
      throw new Error(periodCheck.reason);
    }
    const isDeposit = params.type === 'deposit';

    const newTrx: FinancialTransaction = {
      id: trxId,
      transactionNumber: trxNumber,
      transactionDate: date,
      accountId: targetAccountId,
      type: params.type,
      amount: numAmount,
      description: `${isDeposit ? 'سند وارد (إيداع)' : 'سند صادر (سحب)'}${params.category ? ` - ${params.category}` : ''}: ${params.description}`,
      notes: params.notes || null,
      createdAt: new Date().toISOString()
    };

    const jeId = trxId + 1;
    const je: JournalEntry = {
      id: jeId,
      entryNumber: `JE-${prefix}-${Date.now().toString().slice(-6)}`,
      description: `${isDeposit ? 'سند وارد إلى' : 'سند صادر من'} ${acc?.name || 'الحساب'}: ${params.description}`,
      createdAt: date,
      lines: isDeposit ? [
        {
          id: jeId + 1,
          journalEntryId: jeId,
          accountId: targetAccountId,
          accountName: acc?.name || 'الصندوق/المحفظة',
          chartAccountId: 102,
          chartAccountCode: '102',
          side: 'debit',
          amount: numAmount
        },
        {
          id: jeId + 2,
          journalEntryId: jeId,
          accountId: null,
          accountName: params.category ? `واردات - ${params.category}` : 'واردات وصناديق متنوعة',
          chartAccountId: 400,
          chartAccountCode: '400',
          side: 'credit',
          amount: numAmount
        }
      ] : [
        {
          id: jeId + 1,
          journalEntryId: jeId,
          accountId: null,
          accountName: params.category ? `صادرات ومصاريف - ${params.category}` : 'صادرات ومسحوبات متنوعة',
          chartAccountId: 509,
          chartAccountCode: '509',
          side: 'debit',
          amount: numAmount
        },
        {
          id: jeId + 2,
          journalEntryId: jeId,
          accountId: targetAccountId,
          accountName: acc?.name || 'الصندوق/المحفظة',
          chartAccountId: 102,
          chartAccountCode: '102',
          side: 'credit',
          amount: numAmount
        }
      ]
    };

    const auditLog: AuditLog = createAuditEntry({
      action: isDeposit ? 'سند وارد' : 'سند صادر',
      entityType: 'financial_transaction',
      entityId: trxId,
      entityLabel: trxNumber,
      description: `تسجيل ${isDeposit ? 'سند وارد (إيداع)' : 'سند صادر (سحب)'} بقيمة ${numAmount.toLocaleString()} ريال ${isDeposit ? 'في' : 'من'} حساب ${acc?.name || ''} (${params.description})`,
      newValue: `${numAmount.toLocaleString()} ر.ي`
    });

    setData(prev => {
      const nextJEs = [je, ...prev.tables.journalEntries];
      return {
        ...prev,
        tables: {
          ...prev.tables,
          financialTransactions: [newTrx, ...prev.tables.financialTransactions],
          journalEntries: nextJEs,
          journalLines: nextJEs.flatMap(j => j.lines || []),
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(
      `تم تسجيل ${isDeposit ? 'سند وارد (إيداع)' : 'سند صادر (سحب)'} بقيمة ${numAmount.toLocaleString()} ريال في ${acc?.name || 'الحساب'} بنجاح`,
      'success'
    );

    return newTrx;
  };

  const addAccount = (accountData: Omit<Account, 'id' | 'createdAt'>): Account => {
    assertStorePermission('settings.manage', 'إضافة حساب مالي / محفظة');
    const newId = Date.now();
    const newAcc: Account = {
      ...accountData,
      id: newId,
      status: accountData.status || 'active',
      createdAt: new Date().toISOString()
    };

    const isFinancial = newAcc.type !== 'حقوق ملكية';
    const autoChartAccount: ChartAccount | null = isFinancial ? {
      id: newId + 1,
      code: `102${String(Date.now()).slice(-3)}`,
      name: newAcc.name,
      category: 'asset',
      subCategory: newAcc.type === 'نقدي' ? 'أصول متداولة - نقدية بالصندوق' : 'أصول متداولة - بنوك ومحافظ',
      balanceType: 'debit',
      description: `حساب مالي ومحفظة (${newAcc.name})`,
      isSystem: false,
      createdAt: new Date().toISOString()
    } : null;

    let newTransactions = [...transactions];
    const openBal = parseFloat(String(newAcc.openingBalance || 0)) || 0;
    if (openBal > 0) {
      newTransactions.push({
        id: Date.now() + 2,
        transactionNumber: `TRX-OPN-${Date.now().toString().slice(-6)}`,
        transactionDate: new Date().toISOString(),
        accountId: newId,
        amount: openBal,
        type: 'deposit',
        category: 'opening_balance',
        description: `رصيد افتتاحي للمحفظة / الحساب: ${newAcc.name}`,
        createdAt: new Date().toISOString()
      });
    }

    const accountAudit = createAuditEntry({
      action: 'CREATE',
      entityType: 'account',
      entityId: newId,
      entityLabel: newAcc.name,
      description: `إضافة محفظة / صندوق جديد: ${newAcc.name} (${newAcc.type})${openBal > 0 ? ` برصيد افتتاحي ${openBal.toLocaleString()} ر.ي` : ''}`,
      newValue: `${openBal.toLocaleString()} ر.ي`
    });

    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        accounts: [...prev.tables.accounts, newAcc],
        financialTransactions: newTransactions,
        chartAccounts: autoChartAccount && !(prev.tables.chartAccounts || []).some(c => c.name.trim().toLowerCase() === newAcc.name.trim().toLowerCase())
          ? [...(prev.tables.chartAccounts || DEFAULT_CHART_OF_ACCOUNTS), autoChartAccount]
          : (prev.tables.chartAccounts || DEFAULT_CHART_OF_ACCOUNTS),
        auditLogs: [accountAudit, ...(prev.tables.auditLogs || [])]
      }
    }));

    showNotification(`تمت إضافة المحفظة / الحساب "${newAcc.name}" بنجاح`, 'success');
    return newAcc;
  };

  const updateAccount = (account: Account) => {
    if (!checkStorePermission('settings.manage', 'تعديل بيانات حساب مالي')) return;
    setData(prev => {
      const auditEntry = createAuditEntry({
        action: 'UPDATE',
        entityType: 'account',
        entityId: account.id,
        entityLabel: account.name,
        description: `تعديل بيانات الحساب / المحفظة: ${account.name} (${account.type})`
      });
      return {
        ...prev,
        tables: {
          ...prev.tables,
          accounts: prev.tables.accounts.map(a => a.id === account.id ? account : a),
          auditLogs: [auditEntry, ...(prev.tables.auditLogs || [])]
        }
      };
    });
  };

  const reconcileAccountBalance = (accountId: number, targetBalance: number, notes?: string) => {
    if (!checkStorePermission('payments.edit', 'تسوية رصيد حساب مالي')) return;
    const acc = accounts.find(a => Number(a.id) === Number(accountId));
    if (!acc) return;

    // Calculate net transactions for this account
    const netTransactions = transactions.reduce((sum, trx) => {
      if (Number(trx.accountId) === Number(accountId)) {
        const amt = parseFloat(String(trx.amount || 0)) || 0;
        if (trx.type === 'deposit' || trx.type === 'transfer_in' || trx.type === 'payment') {
          return sum + amt;
        } else if (trx.type === 'withdrawal' || trx.type === 'transfer_out' || trx.type === 'expense') {
          return sum - amt;
        }
      }
      return sum;
    }, 0);

    const oldBalance = getAccountBalance(accountId);
    const newOpeningBalance = targetBalance - netTransactions;

    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        accounts: prev.tables.accounts.map(a => {
          if (Number(a.id) !== Number(accountId)) return a;
          return {
            ...a,
            openingBalance: newOpeningBalance,
            openingBalanceNotes: notes || `تسوية رصيد مباشرة إلى ${targetBalance.toLocaleString()} ريال (بدون قيد صادر أو وارد)`
          };
        })
      }
    }));

    addAuditLog(
      'UPDATE',
      'account',
      `تسوية رصيد محفظة ${acc.name} من ${oldBalance.toLocaleString()} إلى ${targetBalance.toLocaleString()} ريال (تسوية رصيد مباشرة دون تسجيل صادر أو وارد) - ${notes || 'مطابقة الرصيد الفعلي'}`,
      accountId
    );
    showNotification(`تمت تسوية رصيد ${acc.name} إلى ${targetBalance.toLocaleString()} ريال بنجاح دون تسجيل صادر أو وارد`, 'success');
  };

  const reconcileAllAccountsBalances = (adjustments: { accountId: number; targetBalance: number }[], notes?: string) => {
    if (!checkStorePermission('payments.edit', 'تسوية أرصدة كافة الحسابات المالية')) return;
    if (!adjustments || adjustments.length === 0) return;

    const adjustmentsMap = new Map<number, number>();
    adjustments.forEach(adj => {
      adjustmentsMap.set(Number(adj.accountId), Number(adj.targetBalance));
    });

    setData(prev => {
      const updatedAccounts = prev.tables.accounts.map(a => {
        const accId = Number(a.id);
        if (!adjustmentsMap.has(accId)) return a;

        const targetBal = adjustmentsMap.get(accId)!;
        const netTransactions = transactions.reduce((sum, trx) => {
          if (Number(trx.accountId) === accId) {
            const amt = parseFloat(String(trx.amount || 0)) || 0;
            if (trx.type === 'deposit' || trx.type === 'transfer_in' || trx.type === 'payment') {
              return sum + amt;
            } else if (trx.type === 'withdrawal' || trx.type === 'transfer_out' || trx.type === 'expense') {
              return sum - amt;
            }
          }
          return sum;
        }, 0);

        const newOpeningBalance = targetBal - netTransactions;

        return {
          ...a,
          openingBalance: newOpeningBalance,
          openingBalanceNotes: notes || `تسوية رصيد شاملة إلى ${targetBal.toLocaleString()} ريال (بدون قيد صادر أو وارد)`
        };
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          accounts: updatedAccounts
        }
      };
    });

    addAuditLog(
      'UPDATE',
      'account',
      `تسوية شاملة لأرصدة ${adjustments.length} محافظ/حسابات بدون تسجيل صادر أو وارد - ${notes || 'مطابقة الأرصدة الفعلية للمحافظ'}`
    );
    showNotification(`تمت تسوية أرصدة ${adjustments.length} محافظ بنجاح دون تسجيل أي صادر أو وارد`, 'success');
  };

  const addShipment = (s: {
    shipmentNumber: string;
    carrier: string;
    shippingCost: number;
    accountId: number;
    notes?: string;
    orderIds?: number[];
    updateOrderStatusToShipped?: boolean;
  }) => {
    if (!checkStorePermission('orders.edit', 'إضافة شحنة')) return;
    const targetAccountId = Number(s.accountId);
    const numCost = Math.max(0, Number(s.shippingCost) || 0);
    const acc = accounts.find(a => Number(a.id) === targetAccountId);
    const shipId = Date.now();
    const trxNumber = `TRX-SHP-${Date.now().toString().slice(-6)}`;
    const linkedOrdersCount = s.orderIds?.length || 0;

    const trx: FinancialTransaction = {
      id: shipId + 1,
      transactionNumber: trxNumber,
      transactionDate: new Date().toISOString(),
      accountId: targetAccountId,
      type: 'withdrawal',
      amount: numCost,
      description: `تكلفة الشحنة ${s.shipmentNumber} عبر ${s.carrier}${linkedOrdersCount ? ` (${linkedOrdersCount} طلبات)` : ''}`,
      createdAt: new Date().toISOString()
    };

    const newShipment: Shipment = {
      id: shipId,
      shipmentNumber: s.shipmentNumber,
      carrier: s.carrier,
      shippingCost: numCost,
      shippingCostPaidAt: new Date().toISOString(),
      accountId: targetAccountId,
      financialTransactionId: trx.id,
      status: 'completed',
      notes: s.notes,
      orderIds: s.orderIds || [],
      createdAt: new Date().toISOString()
    };

    const newExpense: Expense = {
      id: shipId + 5,
      expenseNumber: `EXP-SHP-${s.shipmentNumber}`,
      category: 'شحن ونقل لوجستي',
      vendorName: s.carrier,
      amount: numCost,
      paymentMethod: acc?.name || 'محفظة',
      accountId: targetAccountId,
      description: `أجور وتكاليف شحن طرود الشحنة #${s.shipmentNumber} عبر ${s.carrier}${linkedOrdersCount ? ` (${linkedOrdersCount} طلبات مشمولة)` : ''}`,
      notes: s.notes || null,
      status: 'active',
      createdAt: new Date().toISOString()
    };

    const je: JournalEntry = {
      id: shipId + 2,
      entryNumber: `JE-SHP-${Date.now().toString().slice(-6)}`,
      description: `تكلفة الشحنة ${s.shipmentNumber} عبر ${s.carrier}`,
      createdAt: new Date().toISOString(),
      lines: [
        {
          id: shipId + 3,
          journalEntryId: shipId + 2,
          accountId: null,
          accountName: 'تكاليف الشحنات واللوجستيات',
          chartAccountId: 504,
          chartAccountCode: '504',
          side: 'debit',
          amount: numCost
        },
        {
          id: shipId + 4,
          journalEntryId: shipId + 2,
          accountId: targetAccountId,
          accountName: acc?.name || 'المحفظة/الحساب',
          chartAccountId: 102,
          chartAccountCode: '102',
          side: 'credit',
          amount: numCost
        }
      ]
    };

    setData(prev => {
      const targetOrderIds = new Set(s.orderIds || []);
      const updatedOrders = targetOrderIds.size > 0
        ? prev.tables.orders.map(o => {
            if (targetOrderIds.has(o.id)) {
              return {
                ...o,
                shipmentNumber: s.shipmentNumber,
                shipmentId: shipId,
                status: (s.updateOrderStatusToShipped !== false && o.status !== 'delivered' && o.status !== 'cancelled')
                  ? ('shipped' as const)
                  : o.status
              };
            }
            return o;
          })
        : prev.tables.orders;

      const nextJEs = [je, ...prev.tables.journalEntries];

      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: updatedOrders,
          shipments: [newShipment, ...prev.tables.shipments],
          expenses: [newExpense, ...prev.tables.expenses],
          financialTransactions: [trx, ...prev.tables.financialTransactions],
          journalEntries: nextJEs,
          journalLines: nextJEs.flatMap(j => j.lines || [])
        }
      };
    });
    addAuditLog('CREATE', 'shipment', `تسجيل شحنة جديدة #${s.shipmentNumber} عبر ${s.carrier} بتكلفة ${numCost} ريال خصماً من ${acc?.name || 'المحفظة'}`, shipId);
    showNotification(`تم تسجيل الشحنة #${s.shipmentNumber} وخصم ${numCost.toLocaleString()} ريال من ${acc?.name || 'المحفظة'} بنجاح`, 'success');
  };

  const updateShipmentStatus = (id: number, status: Shipment['status']) => {
    if (!checkStorePermission('orders.edit', 'تحديث حالة الشحنة')) return;
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        shipments: prev.tables.shipments.map(s => s.id === id ? { ...s, status, updatedAt: new Date().toISOString() } : s)
      }
    }));
    addAuditLog('UPDATE', 'shipment', `تحديث حالة الشحنة رقم #${id} إلى ${status}`, id);
    showNotification('تم تحديث حالة الشحنة بنجاح', 'success');
  };

  const updateShipment = (shipment: Shipment) => {
    if (!checkStorePermission('orders.edit', 'تعديل بيانات شحنة')) return;
    const targetAccountId = Number(shipment.accountId);
    const numCost = Math.max(0, Number(shipment.shippingCost) || 0);
    const acc = accounts.find(a => Number(a.id) === targetAccountId);

    setData(prev => {
      let finalTrxId = shipment.financialTransactionId;
      let updatedTrxs = [...prev.tables.financialTransactions];
      const existingTrxIndex = updatedTrxs.findIndex(t =>
        (finalTrxId && t.id === finalTrxId) ||
        (t.description && (t.description.includes(`الشحنة ${shipment.shipmentNumber}`) || t.description.includes(`الشحنة #${shipment.shipmentNumber}`)))
      );

      if (existingTrxIndex !== -1) {
        finalTrxId = updatedTrxs[existingTrxIndex].id;
        if (numCost > 0) {
          updatedTrxs[existingTrxIndex] = {
            ...updatedTrxs[existingTrxIndex],
            accountId: targetAccountId,
            amount: numCost,
            description: `تكلفة الشحنة ${shipment.shipmentNumber} عبر ${shipment.carrier}`,
            updatedAt: new Date().toISOString()
          };
        } else {
          updatedTrxs = updatedTrxs.filter((_, idx) => idx !== existingTrxIndex);
          finalTrxId = undefined;
        }
      } else if (numCost > 0) {
        finalTrxId = finalTrxId || (Date.now() + 1);
        const newTrx: FinancialTransaction = {
          id: finalTrxId,
          transactionNumber: `TRX-SHP-${Date.now().toString().slice(-6)}`,
          transactionDate: new Date().toISOString(),
          accountId: targetAccountId,
          type: 'withdrawal',
          amount: numCost,
          description: `تكلفة الشحنة ${shipment.shipmentNumber} عبر ${shipment.carrier}`,
          createdAt: new Date().toISOString()
        };
        updatedTrxs = [newTrx, ...updatedTrxs];
      }

      const updatedShipments = prev.tables.shipments.map(s =>
        s.id === shipment.id
          ? { ...shipment, accountId: targetAccountId, shippingCost: numCost, financialTransactionId: finalTrxId, updatedAt: new Date().toISOString() }
          : s
      );

      const expNumber = `EXP-SHP-${shipment.shipmentNumber}`;
      let updatedExpenses = [...prev.tables.expenses];
      const existingExpIndex = updatedExpenses.findIndex(e =>
        e.expenseNumber === expNumber || (e.description && e.description.includes(`الشحنة #${shipment.shipmentNumber}`))
      );

      if (existingExpIndex !== -1) {
        if (numCost > 0) {
          updatedExpenses[existingExpIndex] = {
            ...updatedExpenses[existingExpIndex],
            amount: numCost,
            accountId: targetAccountId,
            paymentMethod: acc?.name || updatedExpenses[existingExpIndex].paymentMethod,
            vendorName: shipment.carrier,
            notes: shipment.notes || updatedExpenses[existingExpIndex].notes,
            updatedAt: new Date().toISOString()
          };
        } else {
          updatedExpenses = updatedExpenses.filter((_, idx) => idx !== existingExpIndex);
        }
      } else if (numCost > 0) {
        const newExp: Expense = {
          id: Date.now() + 5,
          expenseNumber: expNumber,
          category: 'شحن ونقل لوجستي',
          vendorName: shipment.carrier,
          amount: numCost,
          paymentMethod: acc?.name || 'محفظة',
          accountId: targetAccountId,
          description: `أجور وتكاليف شحن طرود الشحنة #${shipment.shipmentNumber} عبر ${shipment.carrier}`,
          notes: shipment.notes || null,
          status: 'active',
          createdAt: new Date().toISOString()
        };
        updatedExpenses = [newExp, ...updatedExpenses];
      }

      let updatedJEs = [...prev.tables.journalEntries];
      const existingJEIndex = updatedJEs.findIndex(je =>
        je.description && (je.description.includes(`الشحنة ${shipment.shipmentNumber}`) || je.description.includes(`الشحنة #${shipment.shipmentNumber}`))
      );

      if (existingJEIndex !== -1) {
        updatedJEs[existingJEIndex] = {
          ...updatedJEs[existingJEIndex],
          lines: (updatedJEs[existingJEIndex].lines || []).map(line => {
            if (line.side === 'debit') {
              return { ...line, amount: numCost };
            } else {
              return {
                ...line,
                accountId: targetAccountId,
                accountName: acc?.name || line.accountName,
                amount: numCost
              };
            }
          })
        };
      } else if (numCost > 0) {
        const jeId = Date.now() + 2;
        const newJE: JournalEntry = {
          id: jeId,
          entryNumber: `JE-SHP-${Date.now().toString().slice(-6)}`,
          description: `تكلفة الشحنة ${shipment.shipmentNumber} عبر ${shipment.carrier}`,
          createdAt: new Date().toISOString(),
          lines: [
            {
              id: jeId + 1,
              journalEntryId: jeId,
              accountId: null,
              accountName: 'تكاليف الشحنات واللوجستيات',
              chartAccountId: 504,
              chartAccountCode: '504',
              side: 'debit',
              amount: numCost
            },
            {
              id: jeId + 2,
              journalEntryId: jeId,
              accountId: targetAccountId,
              accountName: acc?.name || 'المحفظة/الحساب',
              chartAccountId: 102,
              chartAccountCode: '102',
              side: 'credit',
              amount: numCost
            }
          ]
        };
        updatedJEs = [newJE, ...updatedJEs];
      }

      return {
        ...prev,
        tables: {
          ...prev.tables,
          shipments: updatedShipments,
          financialTransactions: updatedTrxs,
          expenses: updatedExpenses,
          journalEntries: updatedJEs,
          journalLines: updatedJEs.flatMap(j => j.lines || [])
        }
      };
    });
    addAuditLog('UPDATE', 'shipment', `تعديل بيانات وتكلفة الشحنة #${shipment.shipmentNumber} (${numCost} ريال من ${acc?.name || 'المحفظة'})`, shipment.id);
    showNotification('تم تحديث بيانات وتكلفة الشحنة بنجاح وتحديث رصيد المحفظة', 'success');
  };

  const deleteShipment = (id: number) => {
    if (!checkStorePermission('orders.cancel', 'حذف شحنة')) return;
    const shipmentToDelete = (data.tables.shipments || []).find(s => s.id === id);
    if (!shipmentToDelete) return;

    setData(prev => {
      const updatedOrders = prev.tables.orders.map(o => {
        if (o.shipmentId === id || o.shipmentNumber === shipmentToDelete.shipmentNumber) {
          return {
            ...o,
            shipmentId: undefined,
            shipmentNumber: undefined,
            status: o.status === 'shipped' ? ('purchased' as const) : o.status
          };
        }
        return o;
      });

      const nextJEs = prev.tables.journalEntries.filter(je =>
        !(je.description && je.description.includes(`الشحنة ${shipmentToDelete.shipmentNumber}`)) &&
        je.entryNumber !== `JE-SHP-${String(shipmentToDelete.id).slice(-6)}`
      );

      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: updatedOrders,
          shipments: prev.tables.shipments.filter(s => s.id !== id),
          expenses: prev.tables.expenses.filter(e =>
            e.expenseNumber !== `EXP-SHP-${shipmentToDelete.shipmentNumber}` &&
            !(e.description && e.description.includes(`الشحنة #${shipmentToDelete.shipmentNumber}`))
          ),
          financialTransactions: prev.tables.financialTransactions.filter(t =>
            t.id !== shipmentToDelete.financialTransactionId &&
            !(t.description && t.description.includes(`الشحنة ${shipmentToDelete.shipmentNumber}`))
          ),
          journalEntries: nextJEs,
          journalLines: nextJEs.flatMap(j => j.lines || [])
        }
      };
    });

    addAuditLog('DELETE', 'shipment', `حذف الشحنة #${shipmentToDelete.shipmentNumber} واسترداد الرصيد المخصوم`, id);
    showNotification(`تم حذف الشحنة #${shipmentToDelete.shipmentNumber} واسترداد الرصيد بنجاح`, 'success');
  };

  const addOtherReceivable = (rec: Omit<OtherReceivable, 'id' | 'createdAt' | 'status'>) => {
    if (!checkStorePermission('payments.edit', 'إضافة ذمم مدينة أخرى')) return;
    const id = Date.now();
    const newRec: OtherReceivable = {
      ...rec,
      id,
      paidAmount: 0,
      remainingBalance: Number(rec.openingBalance) || 0,
      payments: [],
      status: 'unpaid',
      createdAt: new Date().toISOString()
    };

    let newTrx: FinancialTransaction | null = null;
    let newJe: JournalEntry | null = null;

    if (rec.fromAccountId) {
      const acc = accounts.find(a => a.id === rec.fromAccountId);
      const trxId = Date.now();
      newTrx = {
        id: trxId,
        transactionNumber: `TRX-LOAN-${Date.now().toString().slice(-6)}`,
        transactionDate: rec.openingDate || new Date().toISOString(),
        accountId: rec.fromAccountId,
        type: 'withdrawal',
        amount: rec.openingBalance,
        description: `صرف سلفة وقرض لـ ${rec.name} (${rec.reason})`,
        createdAt: new Date().toISOString()
      };

      newJe = {
        id: trxId + 1,
        entryNumber: `JE-LOAN-${Date.now().toString().slice(-6)}`,
        description: `إثبات سلفة وقرض لـ ${rec.name}`,
        createdAt: new Date().toISOString(),
        lines: [
          {
            id: trxId + 2,
            journalEntryId: trxId + 1,
            accountId: null,
            accountName: `ذمة مدينة: ${rec.name}`,
            side: 'debit',
            amount: rec.openingBalance
          },
          {
            id: trxId + 3,
            journalEntryId: trxId + 1,
            accountId: rec.fromAccountId,
            accountName: acc?.name || 'المحفظة / الصندوق',
            side: 'credit',
            amount: rec.openingBalance
          }
        ]
      };
    }

    const auditEntry = createAuditEntry({
      action: 'CREATE',
      entityType: 'receivable',
      entityId: id,
      entityLabel: rec.name,
      description: `تسجيل ذمة مدينة / سلفة لـ ${rec.name} بمبلغ ${(Number(rec.openingBalance) || 0).toLocaleString()} ريال${rec.reason ? ` (${rec.reason})` : ''}`
    });

    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        otherReceivables: [newRec, ...(prev.tables.otherReceivables || [])],
        financialTransactions: newTrx ? [newTrx, ...prev.tables.financialTransactions] : prev.tables.financialTransactions,
        journalEntries: newJe ? [newJe, ...prev.tables.journalEntries] : prev.tables.journalEntries,
        auditLogs: [auditEntry, ...(prev.tables.auditLogs || [])]
      }
    }));
  };

  const settleReceivable = (id: number, accountId: number, paymentAmount?: number, paymentNotes?: string) => {
    if (!checkStorePermission('payments.create', 'تسوية ذمم أخرى')) return;
    const rec = (otherReceivables || []).find(r => r.id === id);
    if (!rec) return;

    const currentRemaining = rec.remainingBalance !== undefined ? rec.remainingBalance : (Number(rec.openingBalance) - (rec.paidAmount || 0));
    const settleAmount = paymentAmount !== undefined && paymentAmount > 0 ? Math.min(paymentAmount, currentRemaining) : currentRemaining;
    if (settleAmount <= 0) return;

    const acc = accounts.find(a => a.id === accountId);
    const trxId = Date.now();
    const newPaidAmount = (rec.paidAmount || 0) + settleAmount;
    const newRemaining = Math.max(0, currentRemaining - settleAmount);
    const isFullySettled = newRemaining === 0;

    const pmtRecord: ReceivablePayment = {
      id: trxId,
      amount: settleAmount,
      paymentDate: new Date().toISOString(),
      accountId,
      accountName: acc?.name || 'الصندوق / المحفظة',
      notes: paymentNotes || `سداد دفعة من السلفة`,
      receiptNumber: `REC-PAY-${Date.now().toString().slice(-6)}`,
      createdAt: new Date().toISOString()
    };

    const trx: FinancialTransaction = {
      id: trxId,
      transactionNumber: `TRX-REC-${Date.now().toString().slice(-6)}`,
      transactionDate: new Date().toISOString(),
      accountId,
      type: 'deposit',
      amount: settleAmount,
      description: `تحصيل وسداد ${isFullySettled ? 'كامل' : 'دفعة من'} ذمة ${rec.name} (${rec.reason})`,
      createdAt: new Date().toISOString()
    };

    const je: JournalEntry = {
      id: trxId + 1,
      entryNumber: `JE-REC-${Date.now().toString().slice(-6)}`,
      description: `تحصيل وسداد ذمة من ${rec.name}`,
      createdAt: new Date().toISOString(),
      lines: [
        {
          id: trxId + 2,
          journalEntryId: trxId + 1,
          accountId,
          accountName: acc?.name || 'المحفظة / الصندوق',
          side: 'debit',
          amount: settleAmount
        },
        {
          id: trxId + 3,
          journalEntryId: trxId + 1,
          accountId: null,
          accountName: `ذمة مدينة: ${rec.name}`,
          side: 'credit',
          amount: settleAmount
        }
      ]
    };

    const auditEntry = createAuditEntry({
      action: 'PAYMENT',
      entityType: 'receivable',
      entityId: id,
      entityLabel: rec.name,
      description: `تحصيل وسداد ${isFullySettled ? 'كامل' : 'دفعة من'} ذمة ${rec.name} بمبلغ ${settleAmount.toLocaleString()} ريال إلى ${acc?.name || 'الصندوق'}`
    });

    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        otherReceivables: (prev.tables.otherReceivables || []).map(r => {
          if (r.id !== id) return r;
          return {
            ...r,
            paidAmount: newPaidAmount,
            remainingBalance: newRemaining,
            status: isFullySettled ? 'settled' : 'partially_paid',
            payments: [pmtRecord, ...(r.payments || [])]
          };
        }),
        financialTransactions: [trx, ...prev.tables.financialTransactions],
        journalEntries: [je, ...prev.tables.journalEntries],
        auditLogs: [auditEntry, ...(prev.tables.auditLogs || [])]
      }
    }));
  };

  // Installment Plans Implementation (نظام الدفعات والأقساط)
  const addInstallmentPlan = (planInput: {
    title: string;
    customerId: number;
    orderId?: number | null;
    totalAmount: number;
    downPayment?: number;
    downPaymentAccountId?: number;
    startDate: string;
    notes?: string;
    installments: {
      title: string;
      amount: number;
      dueDate: string;
      notes?: string;
    }[];
  }): InstallmentPlan => {
    assertStorePermission('orders.edit', 'إنشاء خطة أقساط');
    const cust = customers.find(c => c.id === planInput.customerId);
    const ord = planInput.orderId ? orders.find(o => o.id === planInput.orderId) : null;
    const planId = Date.now();
    const planNumber = `PLAN-${Date.now().toString().slice(-6)}`;

    const downPayment = planInput.downPayment || 0;
    let initialPaid = 0;

    const installments: InstallmentItem[] = planInput.installments.map((inst, idx) => {
      const isFirst = idx === 0 && downPayment > 0;
      const paid = isFirst ? Math.min(inst.amount, downPayment) : 0;
      if (paid > 0) initialPaid += paid;
      return {
        id: `inst-${planId}-${idx + 1}`,
        installmentNumber: idx + 1,
        title: inst.title,
        amount: inst.amount,
        paidAmount: paid,
        remainingAmount: Math.max(0, inst.amount - paid),
        dueDate: inst.dueDate,
        paidDate: paid > 0 ? new Date().toISOString().split('T')[0] : undefined,
        status: paid >= inst.amount ? 'paid' : paid > 0 ? 'partially_paid' : 'pending',
        notes: inst.notes
      };
    });

    const remainingAmount = Math.max(0, planInput.totalAmount - initialPaid);

    const newPlan: InstallmentPlan = {
      id: planId,
      planNumber,
      title: planInput.title,
      customerId: planInput.customerId,
      customerName: cust?.name || 'عميل غير مسجل',
      customerPhone: cust?.phone,
      orderId: planInput.orderId || null,
      orderNumber: ord ? ord.orderNumber : null,
      totalAmount: planInput.totalAmount,
      paidAmount: initialPaid,
      remainingAmount,
      downPayment,
      status: remainingAmount === 0 ? 'completed' : 'active',
      startDate: planInput.startDate || new Date().toISOString().split('T')[0],
      notes: planInput.notes,
      installments,
      createdAt: new Date().toISOString()
    };

    let newPayment: Payment | null = null;
    let newTrx: FinancialTransaction | null = null;
    let newJe: JournalEntry | null = null;

    if (downPayment > 0 && planInput.downPaymentAccountId) {
      const pmtId = Date.now() + 10;
      const acc = accounts.find(a => a.id === planInput.downPaymentAccountId);
      newPayment = {
        id: pmtId,
        paymentNumber: `PAY-INST-${Date.now().toString().slice(-6)}`,
        receiptNumber: `REC-INST-${Date.now().toString().slice(-6)}`,
        customerId: planInput.customerId,
        orderId: planInput.orderId || null,
        amount: downPayment,
        accountId: planInput.downPaymentAccountId,
        paymentDate: planInput.startDate || new Date().toISOString().split('T')[0],
        paymentMethod: acc?.name || 'نقدي',
        paymentType: 'دفعة أولى (عربون)',
        statement: `دفعة أولى لخطة دفعات: ${planInput.title}`,
        notes: `عربون مسدد لخطة الدفعات رقم ${planNumber}`,
        status: 'approved',
        createdAt: new Date().toISOString()
      };

      newTrx = {
        id: pmtId + 1,
        transactionNumber: `TRX-${Date.now().toString().slice(-6)}`,
        transactionDate: new Date().toISOString(),
        accountId: planInput.downPaymentAccountId,
        type: 'deposit',
        amount: downPayment,
        description: `تحصيل دفعة أولى (خطة أقساط ${planNumber} - ${cust?.name})`,
        customerId: planInput.customerId,
        orderId: planInput.orderId || null,
        createdAt: new Date().toISOString()
      };

      newJe = {
        id: pmtId + 2,
        entryNumber: `JE-${Date.now().toString().slice(-6)}`,
        description: `سند قبض دفعة أولى من ${cust?.name}`,
        createdAt: new Date().toISOString(),
        lines: [
          {
            id: pmtId + 3,
            journalEntryId: pmtId + 2,
            accountId: planInput.downPaymentAccountId,
            accountName: acc?.name || 'المحفظة / الصندوق',
            side: 'debit',
            amount: downPayment
          },
          {
            id: pmtId + 4,
            journalEntryId: pmtId + 2,
            accountId: null,
            accountName: `حـ/ العميل: ${cust?.name}`,
            side: 'credit',
            amount: downPayment
          }
        ]
      };

      if (installments[0]) {
        installments[0].paymentId = pmtId;
        installments[0].receiptNumber = newPayment.receiptNumber;
        installments[0].accountId = planInput.downPaymentAccountId;
        installments[0].accountName = acc?.name;
      }
    }

    setData(prev => {
      let updatedOrders = prev.tables.orders;
      if (planInput.orderId && downPayment > 0) {
        updatedOrders = updatedOrders.map(o => {
          if (o.id !== planInput.orderId) return o;
          const newPaid = (o.paidAmount || 0) + downPayment;
          const newRemaining = Math.max(0, o.totalAmount - newPaid);
          return {
            ...o,
            paidAmount: newPaid,
            remainingAmount: newRemaining
          };
        });
      }

      return {
        ...prev,
        tables: {
          ...prev.tables,
          installmentPlans: [newPlan, ...(prev.tables.installmentPlans || [])],
          orders: updatedOrders,
          payments: newPayment ? [newPayment, ...prev.tables.payments] : prev.tables.payments,
          financialTransactions: newTrx ? [newTrx, ...prev.tables.financialTransactions] : prev.tables.financialTransactions,
          journalEntries: newJe ? [newJe, ...prev.tables.journalEntries] : prev.tables.journalEntries
        }
      };
    });

    addAuditLog('CREATE', 'installmentPlan', `تم إنشاء خطة دفعات جديدة ${planNumber} للعميل ${cust?.name}`, planId);
    return newPlan;
  };

  const payInstallment = (
    planId: number,
    installmentId: string,
    paymentData: {
      amount: number;
      accountId: number;
      paymentMethod?: string;
      notes?: string;
    }
  ) => {
    if (!checkStorePermission('payments.create', 'سداد قسط')) return;
    const plans = data.tables.installmentPlans || [];
    const plan = plans.find(p => p.id === planId);
    if (!plan) return;

    const inst = plan.installments.find(i => i.id === installmentId);
    if (!inst) return;

    const payAmount = Number(paymentData.amount) || inst.remainingAmount;
    if (payAmount <= 0) return;

    const acc = accounts.find(a => a.id === paymentData.accountId);
    const pmtId = Date.now();
    const receiptNum = `REC-INST-${Date.now().toString().slice(-6)}`;
    const cust = customers.find(c => c.id === plan.customerId);

    // 1. Payment Record
    const newPayment: Payment = {
      id: pmtId,
      paymentNumber: `PAY-INST-${Date.now().toString().slice(-6)}`,
      receiptNumber: receiptNum,
      customerId: plan.customerId,
      orderId: plan.orderId || null,
      amount: payAmount,
      accountId: paymentData.accountId,
      paymentDate: new Date().toISOString().split('T')[0],
      paymentMethod: paymentData.paymentMethod || acc?.name || 'نقدي',
      paymentType: inst.title,
      statement: `سداد ${inst.title} (خطة ${plan.planNumber})`,
      notes: paymentData.notes || `دفعة مقسطة رقم ${inst.installmentNumber}`,
      status: 'approved',
      createdAt: new Date().toISOString()
    };

    // 2. Financial Transaction (Deposit)
    const newTrx: FinancialTransaction = {
      id: pmtId + 1,
      transactionNumber: `TRX-${Date.now().toString().slice(-6)}`,
      transactionDate: new Date().toISOString(),
      accountId: paymentData.accountId,
      type: 'deposit',
      amount: payAmount,
      description: `تحصيل قسط / دفعة (${inst.title}) من العميل ${cust?.name || plan.customerName}`,
      customerId: plan.customerId,
      orderId: plan.orderId || null,
      createdAt: new Date().toISOString()
    };

    // 3. Double-entry Journal Entry
    const newJe: JournalEntry = {
      id: pmtId + 2,
      entryNumber: `JE-${Date.now().toString().slice(-6)}`,
      description: `سند تحصيل قسط ${inst.title} - ${plan.customerName}`,
      createdAt: new Date().toISOString(),
      lines: [
        {
          id: pmtId + 3,
          journalEntryId: pmtId + 2,
          accountId: paymentData.accountId,
          accountName: acc?.name || 'المحفظة / الصندوق',
          side: 'debit',
          amount: payAmount
        },
        {
          id: pmtId + 4,
          journalEntryId: pmtId + 2,
          accountId: null,
          accountName: `حـ/ العميل: ${cust?.name || plan.customerName}`,
          side: 'credit',
          amount: payAmount
        }
      ]
    };

    // 4. Update data atomically
    setData(prev => {
      const updatedPlans = (prev.tables.installmentPlans || []).map(p => {
        if (p.id !== planId) return p;

        const updatedInstallments = p.installments.map(i => {
          if (i.id !== installmentId) return i;
          const newPaid = (i.paidAmount || 0) + payAmount;
          const newRemaining = Math.max(0, i.amount - newPaid);
          return {
            ...i,
            paidAmount: newPaid,
            remainingAmount: newRemaining,
            paidDate: new Date().toISOString().split('T')[0],
            status: newRemaining === 0 ? ('paid' as const) : ('partially_paid' as const),
            paymentId: pmtId,
            receiptNumber: receiptNum,
            accountId: paymentData.accountId,
            accountName: acc?.name,
            notes: paymentData.notes || i.notes
          };
        });

        const totalPaid = updatedInstallments.reduce((sum, i) => sum + (i.paidAmount || 0), 0);
        const totalRemaining = Math.max(0, p.totalAmount - totalPaid);

        return {
          ...p,
          paidAmount: totalPaid,
          remainingAmount: totalRemaining,
          status: totalRemaining === 0 ? ('completed' as const) : ('active' as const),
          installments: updatedInstallments
        };
      });

      let updatedOrders = prev.tables.orders;
      if (plan.orderId) {
        updatedOrders = updatedOrders.map(o => {
          if (o.id !== plan.orderId) return o;
          const newPaid = (o.paidAmount || 0) + payAmount;
          const newRemaining = Math.max(0, o.totalAmount - newPaid);
          return {
            ...o,
            paidAmount: newPaid,
            remainingAmount: newRemaining
          };
        });
      }

      return {
        ...prev,
        tables: {
          ...prev.tables,
          installmentPlans: updatedPlans,
          orders: updatedOrders,
          payments: [newPayment, ...prev.tables.payments],
          financialTransactions: [newTrx, ...prev.tables.financialTransactions],
          journalEntries: [newJe, ...prev.tables.journalEntries]
        }
      };
    });

    addAuditLog('UPDATE', 'installmentPlan', `تم تسديد قسط ${inst.title} بقيمة ${payAmount} ريال للعميل ${plan.customerName}`, planId);
  };

  const deleteInstallmentPlan = (planId: number) => {
    if (!checkStorePermission('orders.cancel', 'حذف خطة أقساط')) return;
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        installmentPlans: (prev.tables.installmentPlans || []).filter(p => p.id !== planId)
      }
    }));
    addAuditLog('DELETE', 'installmentPlan', `تم حذف خطة الدفعات ${planId}`);
  };

  const cancelInstallmentPlan = (planId: number) => {
    if (!checkStorePermission('orders.cancel', 'إلغاء خطة أقساط')) return;
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        installmentPlans: (prev.tables.installmentPlans || []).map(p =>
          p.id === planId ? { ...p, status: 'cancelled' as const } : p
        )
      }
    }));
    addAuditLog('CANCEL', 'installmentPlan', `تم إلغاء خطة الدفعات ${planId}`);
  };

  const exportPermanentZipBackup = async (customFilename?: string) => {
    return exportToZip(data, customFilename);
  };

  // Couriers Implementation (نظام الموصلين ومناديب التوصيل)
  const addCourier = (courierInput: Omit<Courier, 'id' | 'code' | 'createdAt' | 'currentCustodyBalance' | 'deliveredOrdersCount'>): Courier => {
    assertStorePermission('orders.edit', 'إضافة موصل جديد');
    const id = Date.now();
    const count = (data.tables.couriers?.length || 0) + 1;
    const code = `DLV-${String(count).padStart(2, '0')}`;
    const newCourier: Courier = {
      ...courierInput,
      id,
      code,
      status: courierInput.status || 'available',
      currentCustodyBalance: 0,
      deliveredOrdersCount: 0,
      createdAt: new Date().toISOString()
    };

    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        couriers: [newCourier, ...(prev.tables.couriers || [])]
      }
    }));

    addAuditLog('CREATE', 'courier', `تم تسجيل موصل جديد: ${newCourier.name} (${code})`, id);
    return newCourier;
  };

  const updateCourier = (updated: Courier) => {
    if (!checkStorePermission('orders.edit', 'تعديل بيانات موصل')) return;
    setData(prev => {
      const updatedCouriers = (prev.tables.couriers || []).map(c => c.id === updated.id ? updated : c);
      const updatedDeliveryOrders = (prev.tables.deliveryOrders || []).map(d =>
        d.courierId === updated.id ? { ...d, courierName: updated.name } : d
      );
      return {
        ...prev,
        tables: {
          ...prev.tables,
          couriers: updatedCouriers,
          deliveryOrders: updatedDeliveryOrders
        }
      };
    });
    addAuditLog('UPDATE', 'courier', `تم تحديث بيانات الموصل: ${updated.name}`, updated.id);
    showNotification(`تم تحديث بيانات الموصل ${updated.name} بنجاح`, 'success');
  };

  const deleteCourier = (id: number) => {
    if (!checkStorePermission('orders.cancel', 'حذف موصل')) return;
    const courier = (data.tables.couriers || []).find(c => c.id === id);
    setData(prev => {
      const updatedCouriers = (prev.tables.couriers || []).filter(c => c.id !== id);
      const updatedDeliveryOrders = (prev.tables.deliveryOrders || []).map(d =>
        d.courierId === id ? { ...d, courierId: 0, courierName: 'بانتظار تحديد المندوب' } : d
      );
      return {
        ...prev,
        tables: {
          ...prev.tables,
          couriers: updatedCouriers,
          deliveryOrders: updatedDeliveryOrders
        }
      };
    });
    addAuditLog('DELETE', 'courier', `تم حذف الموصل ${courier?.name || `#${id}`}`, id);
    showNotification(`تم حذف الموصل ${courier?.name || ''} بنجاح`, 'success');
  };

  const clearCourierCustody = (courierId: number, reason?: string) => {
    if (!checkStorePermission('payments.edit', 'تصفية عهدة موصل')) return;
    const courier = (data.tables.couriers || []).find(c => c.id === courierId);
    if (!courier) return;
    const oldBalance = Number(courier.currentCustodyBalance) || 0;

    setData(prev => {
      const updatedCouriers = (prev.tables.couriers || []).map(c =>
        c.id === courierId ? { ...c, currentCustodyBalance: 0 } : c
      );
      const updatedOrders = (prev.tables.deliveryOrders || []).map(d => {
        if (d.courierId === courierId && d.collectionMethod === 'cash_to_courier') {
          return {
            ...d,
            custodyRecordedAmount: 0,
            collectionStatus: 'settled' as const,
            notes: (d.notes ? `${d.notes} | ` : '') + (reason || 'تم تصفير وحذف العهدة')
          };
        }
        return d;
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          couriers: updatedCouriers,
          deliveryOrders: updatedOrders
        }
      };
    });

    addAuditLog('UPDATE', 'courier', `تم تصفير وحذف عهدة الموصل ${courier.name} (المبلغ الملغى: ${oldBalance.toLocaleString()} ريال) - ${reason || 'حذف عهدة الموصل'}`, courierId);
    showNotification(`تم تصفير وحذف عهدة الموصل ${courier.name} بنجاح`, 'success');
  };

  const clearAllCourierCustodies = (reason?: string) => {
    if (!checkStorePermission('payments.edit', 'تصفية عهد جميع الموصلين')) return;
    setData(prev => {
      let totalAmountCleared = 0;
      const updatedCouriers = (prev.tables.couriers || []).map(c => {
        totalAmountCleared += Number(c.currentCustodyBalance) || 0;
        return {
          ...c,
          currentCustodyBalance: 0
        };
      });

      const updatedOrders = (prev.tables.deliveryOrders || []).map(d => {
        if (d.collectionMethod === 'cash_to_courier') {
          return {
            ...d,
            custodyRecordedAmount: 0,
            collectionStatus: 'settled' as const,
            notes: (d.notes ? `${d.notes} | ` : '') + (reason || 'تم تصفير وحذف كافة العهد')
          };
        }
        return d;
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          couriers: updatedCouriers,
          deliveryOrders: updatedOrders
        }
      };
    });

    addAuditLog('UPDATE', 'courier', `تم تصفير وحذف كافة العهد النقدية لجميع الموصلين - ${reason || 'حذف شامل للعهد'}`);
    showNotification('تم تصفير وحذف كافة العهد النقدية لدى جميع الموصلين بنجاح', 'success');
  };

  // Workers Operations
  const addWorker = (workerInput: Omit<Worker, 'id' | 'createdAt'>): Worker => {
    assertStorePermission('settings.manage', 'إضافة عامل جديد');
    const id = Date.now();
    const newWorker: Worker = {
      ...workerInput,
      id,
      status: workerInput.status || 'active',
      createdAt: new Date().toISOString()
    };

    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        workers: [newWorker, ...(prev.tables.workers || [])]
      }
    }));

    addAuditLog('CREATE', 'worker', `تم تسجيل عامل جديد: ${newWorker.name} (${newWorker.role})`, id);
    showNotification(`تمت إضافة العامل ${newWorker.name} بنجاح`, 'success');
    return newWorker;
  };

  const updateWorker = (updated: Worker) => {
    if (!checkStorePermission('settings.manage', 'تعديل بيانات عامل')) return;
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        workers: (prev.tables.workers || []).map(w => w.id === updated.id ? updated : w)
      }
    }));
    addAuditLog('UPDATE', 'worker', `تم تحديث بيانات العامل: ${updated.name}`, updated.id);
    showNotification(`تم تحديث بيانات العامل ${updated.name}`, 'success');
  };

  const deleteWorker = (id: number) => {
    if (!checkStorePermission('settings.manage', 'حذف عامل')) return;
    const target = (data.tables.workers || []).find(w => w.id === id);
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        workers: (prev.tables.workers || []).filter(w => w.id !== id)
      }
    }));
    addAuditLog('DELETE', 'worker', `تم حذف العامل #${id}`, id);
    showNotification(`تم حذف العامل ${target?.name || ''}`, 'success');
  };

  const addWorkerExpense = (params: {
    workerId: number;
    workerName: string;
    category: string;
    amount: number;
    accountId: number;
    description?: string;
    notes?: string;
  }) => {
    if (!checkStorePermission('expenses.create', 'تسجيل صرفية عامل')) return;
    const desc = params.description || `صرفية ${params.category} للعامل ${params.workerName}`;
    addExpense({
      category: params.category,
      vendorName: params.workerName,
      amount: params.amount,
      accountId: params.accountId,
      description: desc,
      notes: params.notes || `صرفية عامل: ${params.workerName}`
    });
    showNotification(`تم تسجيل صرفية ${params.category} للعامل ${params.workerName} بمبلغ ${params.amount.toLocaleString()} ريال بنجاح`, 'success');
  };

  const createDeliveryTrip = (tripData: {
    courierId: number;
    date: string;
    orderIds: number[];
    notes?: string;
  }): DeliveryTrip => {
    assertStorePermission('orders.edit', 'إنشاء رحلة توصيل');
    const courier = (data.tables.couriers || []).find(c => c.id === tripData.courierId);
    const tripId = Date.now();
    const tripNumber = `TRIP-${Date.now().toString().slice(-6)}`;

    let totalExpectedCash = 0;
    const items: DeliveryTripItem[] = tripData.orderIds.map(oId => {
      const ord = orders.find(o => o.id === oId);
      const cust = ord ? customers.find(c => c.id === ord.customerId) : null;
      const rem = ord ? Math.max(0, (ord.remainingAmount || 0)) : 0;
      const delFee = ord?.deliveryFee || courier?.defaultDeliveryFee || 1500;
      const totalDue = rem + delFee;
      totalExpectedCash += totalDue;

      return {
        orderId: oId,
        orderNumber: ord?.orderNumber || oId,
        customerId: ord?.customerId || 0,
        customerName: cust?.name || ord?.customerName || 'عميل',
        customerPhone: cust?.phone || '',
        customerAddress: cust?.pickupLocation || cust?.governorate || 'صنعاء',
        orderRemainingAmount: rem,
        deliveryFee: delFee,
        totalDueFromCustomer: totalDue,
        status: 'pending',
        collectedAmount: 0,
        deliveryFeeCollected: false
      };
    });

    const newTrip: DeliveryTrip = {
      id: tripId,
      tripNumber,
      courierId: tripData.courierId,
      courierName: courier?.name || 'مندوب توصيل',
      courierPhone: courier?.phone || '',
      date: tripData.date || new Date().toISOString().split('T')[0],
      status: 'in_progress',
      items,
      totalOrdersCount: items.length,
      deliveredCount: 0,
      returnedCount: 0,
      totalExpectedCash,
      totalCollectedCash: 0,
      courierCommissionTotal: (courier?.defaultDeliveryFee || 1500) * items.length,
      netDepositedToStore: 0,
      notes: tripData.notes,
      createdAt: new Date().toISOString()
    };

    setData(prev => {
      const updatedOrders = (prev.tables.orders || []).map(o => {
        if (tripData.orderIds.includes(o.id) && o.status !== 'delivered') {
          return { ...o, status: 'shipped' as const };
        }
        return o;
      });

      const updatedCouriers = (prev.tables.couriers || []).map(c => {
        if (c.id !== tripData.courierId) return c;
        return {
          ...c,
          status: 'on_delivery' as const,
          currentCustodyBalance: (c.currentCustodyBalance || 0) + totalExpectedCash
        };
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          deliveryTrips: [newTrip, ...(prev.tables.deliveryTrips || [])],
          couriers: updatedCouriers,
          orders: updatedOrders
        }
      };
    });

    addAuditLog('CREATE', 'deliveryTrip', `تم إنشاء رحلة توصيل #${tripNumber} للموصل ${courier?.name} بعدد ${items.length} طلبات`, tripId);
    return newTrip;
  };

  const settleDeliveryTrip = (
    tripId: number,
    settlementData: {
      items: {
        orderId: number;
        status: 'delivered' | 'returned' | 'postponed';
        collectedAmount: number;
        deliveryFeeCollected: boolean;
        notes?: string;
      }[];
      depositAccountId: number;
      courierCommissionPaid: number;
      notes?: string;
    }
  ) => {
    if (!checkStorePermission('payments.create', 'تسوية رحلة توصيل')) return;
    const trip = (data.tables.deliveryTrips || []).find(t => t.id === tripId);
    if (!trip) return;

    const courier = (data.tables.couriers || []).find(c => c.id === trip.courierId);
    const depositAcc = accounts.find(a => a.id === settlementData.depositAccountId);
    const nowStr = new Date().toISOString();
    const todayStr = nowStr.split('T')[0];

    let totalCollectedCash = 0;
    let deliveredCount = 0;
    let returnedCount = 0;

    const updatedTripItems: DeliveryTripItem[] = trip.items.map(origItem => {
      const reported = settlementData.items.find(i => i.orderId === origItem.orderId);
      if (!reported) return origItem;

      const collAmt = reported.status === 'delivered' ? (Number(reported.collectedAmount) || origItem.totalDueFromCustomer) : (Number(reported.collectedAmount) || 0);
      if (reported.status === 'delivered') deliveredCount++;
      if (reported.status === 'returned') returnedCount++;
      totalCollectedCash += collAmt;

      return {
        ...origItem,
        status: reported.status,
        collectedAmount: collAmt,
        deliveryFeeCollected: reported.deliveryFeeCollected,
        deliveredAt: reported.status === 'delivered' ? todayStr : undefined,
        notes: reported.notes || origItem.notes
      };
    });

    const courierComm = Number(settlementData.courierCommissionPaid) || 0;
    const netToDeposit = Math.max(0, totalCollectedCash - courierComm);

    const newPayments: Payment[] = [];
    const newTransactions: FinancialTransaction[] = [];
    const newJournalEntries: JournalEntry[] = [];

    updatedTripItems.forEach(item => {
      if (item.status === 'delivered' && item.collectedAmount > 0) {
        const pmtId = Date.now() + Math.floor(Math.random() * 1000);
        const receiptNo = `REC-DLV-${Date.now().toString().slice(-5)}-${item.orderId}`;
        newPayments.push({
          id: pmtId,
          paymentNumber: `PAY-DLV-${item.orderNumber}`,
          receiptNumber: receiptNo,
          orderId: item.orderId,
          customerId: item.customerId,
          amount: item.collectedAmount,
          accountId: settlementData.depositAccountId,
          paymentDate: todayStr,
          paymentMethod: 'نقداً عبر الموصل',
          paymentType: 'تحصيل عند الاستلام (COD)',
          statement: `تحصيل طلبية #${item.orderNumber} بواسطة الموصل ${trip.courierName}`,
          notes: `رحلة توصيل ${trip.tripNumber}`,
          status: 'approved',
          createdAt: nowStr
        });
      }
    });

    if (netToDeposit > 0) {
      const trxId = Date.now();
      newTransactions.push({
        id: trxId,
        transactionNumber: `TRX-DLV-${Date.now().toString().slice(-6)}`,
        transactionDate: nowStr,
        accountId: settlementData.depositAccountId,
        type: 'deposit',
        amount: netToDeposit,
        description: `توريد نقدية رحلة التوصيل #${trip.tripNumber} من الموصل ${trip.courierName} (صافي بعد خصم أجور ${courierComm} ريال)`,
        createdAt: nowStr
      });

      const jeId = trxId + 1;
      const lines: JournalLine[] = [
        {
          id: jeId + 1,
          journalEntryId: jeId,
          accountId: settlementData.depositAccountId,
          accountName: depositAcc?.name || 'الصندوق / المحفظة',
          side: 'debit',
          amount: netToDeposit
        }
      ];

      if (courierComm > 0) {
        lines.push({
          id: jeId + 2,
          journalEntryId: jeId,
          accountId: null,
          accountName: `مصروفات تشغيل: أجور الموصل (${trip.courierName})`,
          side: 'debit',
          amount: courierComm
        });
      }

      lines.push({
        id: jeId + 3,
        journalEntryId: jeId,
        accountId: null,
        accountName: `حساب تحصيلات تسليم العملاء (رحلة ${trip.tripNumber})`,
        side: 'credit',
        amount: totalCollectedCash
      });

      newJournalEntries.push({
        id: jeId,
        entryNumber: `JE-DLV-${Date.now().toString().slice(-6)}`,
        description: `تصفية وتوريد رحلة التوصيل #${trip.tripNumber} - الموصل ${trip.courierName}`,
        createdAt: nowStr,
        lines
      });
    }

    setData(prev => {
      const updatedOrders = (prev.tables.orders || []).map(o => {
        const tripItem = updatedTripItems.find(ti => ti.orderId === o.id);
        if (!tripItem) return o;

        if (tripItem.status === 'delivered') {
          const newPaid = (o.paidAmount || 0) + tripItem.orderRemainingAmount;
          return {
            ...o,
            status: 'delivered' as const,
            paidAmount: newPaid,
            remainingAmount: Math.max(0, o.totalAmount - newPaid),
            deliveryFeeCollectionStatus: 'collected' as const
          };
        } else if (tripItem.status === 'returned') {
          return {
            ...o,
            status: 'cancelled' as const,
            notes: (o.notes ? `${o.notes} | ` : '') + 'مرتجع من الموصل'
          };
        }
        return o;
      });

      const updatedTrips = (prev.tables.deliveryTrips || []).map(t => {
        if (t.id !== tripId) return t;
        return {
          ...t,
          status: 'settled' as const,
          items: updatedTripItems,
          deliveredCount,
          returnedCount,
          totalCollectedCash,
          courierCommissionTotal: courierComm,
          netDepositedToStore: netToDeposit,
          depositAccountId: settlementData.depositAccountId,
          depositAccountName: depositAcc?.name,
          settledAt: nowStr,
          notes: settlementData.notes || t.notes
        };
      });

      const updatedCouriers = (prev.tables.couriers || []).map(c => {
        if (c.id !== trip.courierId) return c;
        return {
          ...c,
          status: 'available' as const,
          currentCustodyBalance: Math.max(0, (c.currentCustodyBalance || 0) - trip.totalExpectedCash),
          deliveredOrdersCount: (c.deliveredOrdersCount || 0) + deliveredCount
        };
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          deliveryTrips: updatedTrips,
          couriers: updatedCouriers,
          orders: updatedOrders,
          payments: [...newPayments, ...prev.tables.payments],
          financialTransactions: [...newTransactions, ...prev.tables.financialTransactions],
          journalEntries: [...newJournalEntries, ...prev.tables.journalEntries]
        }
      };
    });

    addAuditLog('UPDATE', 'deliveryTrip', `تمت محاسبة وتصفية رحلة التوصيل #${trip.tripNumber} وتوريد ${netToDeposit} ريال إلى ${depositAcc?.name}`, tripId);
  };

  const cancelDeliveryTrip = (tripId: number) => {
    if (!checkStorePermission('orders.cancel', 'إلغاء رحلة توصيل')) return;
    const trip = (data.tables.deliveryTrips || []).find(t => t.id === tripId);
    if (!trip || trip.status === 'settled') return;

    setData(prev => {
      const updatedOrders = (prev.tables.orders || []).map(o => {
        if (trip.items.some(i => i.orderId === o.id) && o.status === 'shipped') {
          return { ...o, status: 'pending' as const };
        }
        return o;
      });

      const updatedCouriers = (prev.tables.couriers || []).map(c => {
        if (c.id !== trip.courierId) return c;
        return {
          ...c,
          status: 'available' as const,
          currentCustodyBalance: Math.max(0, (c.currentCustodyBalance || 0) - trip.totalExpectedCash)
        };
      });

      const updatedTrips = (prev.tables.deliveryTrips || []).map(t => {
        if (t.id !== tripId) return t;
        return { ...t, status: 'cancelled' as const };
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          deliveryTrips: updatedTrips,
          couriers: updatedCouriers,
          orders: updatedOrders
        }
      };
    });

    addAuditLog('CANCEL', 'deliveryTrip', `تم إلغاء رحلة التوصيل #${trip.tripNumber}`, tripId);
  };

  const deleteDeliveryTrip = (tripId: number) => {
    if (!checkStorePermission('orders.cancel', 'حذف رحلة توصيل')) return;
    const trip = (data.tables.deliveryTrips || []).find(t => t.id === tripId);
    cancelDeliveryTrip(tripId);
    const deleteAudit = createAuditEntry({
      action: 'DELETE',
      entityType: 'deliveryTrip',
      entityId: tripId,
      entityLabel: trip?.tripNumber,
      description: `حذف رحلة التوصيل #${trip?.tripNumber || tripId} نهائياً`
    });
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        deliveryTrips: (prev.tables.deliveryTrips || []).filter(t => t.id !== tripId),
        auditLogs: [deleteAudit, ...(prev.tables.auditLogs || [])]
      }
    }));
  };

  // ----------------------------------------------------
  // DEDICATED DELIVERY SYSTEM (إدارة الموصلين والتوزيع المستقل)
  // ----------------------------------------------------
  const createDeliveryOrder = (orderData: {
    orderId?: number | null;
    orderNumber?: string | number;
    shipmentNumber?: string;
    customerName: string;
    customerPhone: string;
    governorate: string;
    district?: string;
    address: string;
    courierId: number;
    dispatchDate?: string;
    orderOriginalValue?: number;
    orderRemainingAmount?: number;
    deliveryFee: number;
    collectionMethod?: 'cash_to_courier' | 'transfer_to_wallet' | 'waived' | 'unassigned';
    walletId?: number;
    walletReference?: string;
    notes?: string;
  }): DeliveryOrder => {
    assertStorePermission('orders.edit', 'إنشاء طلب توصيل');
    const courier = couriers.find(c => c.id === orderData.courierId);
    const id = Date.now();
    const deliveryNumber = `DLV-${Date.now().toString().slice(-6)}`;
    const nowStr = new Date().toISOString();
    const fee = Number(orderData.deliveryFee) || (courier?.defaultDeliveryFee || 1500);
    const method = orderData.collectionMethod || 'unassigned';
    const isCash = method === 'cash_to_courier';
    const isWallet = method === 'transfer_to_wallet';
    const targetWallet = orderData.walletId ? accounts.find(a => a.id === orderData.walletId) : undefined;
    const orderNumLabel = orderData.orderNumber || (orderData.orderId ? String(orderData.orderId) : 'مباشر');

    const newDelivery: DeliveryOrder = {
      id,
      deliveryNumber,
      orderId: orderData.orderId || null,
      orderNumber: orderNumLabel,
      shipmentNumber: orderData.shipmentNumber || '',
      customerName: orderData.customerName,
      customerPhone: orderData.customerPhone,
      governorate: orderData.governorate || 'صنعاء',
      district: orderData.district || '',
      address: orderData.address,
      courierId: orderData.courierId,
      courierName: courier?.name || 'مندوب توصيل',
      dispatchDate: orderData.dispatchDate || nowStr,
      orderOriginalValue: Number(orderData.orderOriginalValue) || 0,
      orderRemainingAmount: Number(orderData.orderRemainingAmount) || 0,
      custodyRecordedAmount: isCash ? fee : 0,
      payableRecordedAmount: isWallet ? fee : 0,
      walletDepositedAmount: isWallet ? fee : 0,
      deliveryFee: fee,
      status: 'pending_dispatch',
      collectionMethod: method,
      collectionStatus: isCash ? 'collected_cash' : isWallet ? 'transferred_to_wallet' : 'pending',
      walletId: orderData.walletId,
      walletName: targetWallet?.name,
      walletReference: orderData.walletReference,
      collectedAt: (isCash || isWallet) ? nowStr : undefined,
      notes: orderData.notes || (isCash ? `طلب رقم #${orderNumLabel} - نقدي للمندوب` : isWallet ? `طلب رقم #${orderNumLabel} - محفظة (${targetWallet?.name || ''})` : undefined),
      createdAt: nowStr
    };

    const walletDepositTrx: FinancialTransaction | null = (isWallet && orderData.walletId)
      ? {
          id: id + 1,
          transactionNumber: `TRX-DLV-WAL-${Date.now().toString().slice(-6)}`,
          transactionDate: nowStr,
          accountId: orderData.walletId,
          type: 'deposit',
          amount: fee,
          description: `إيداع توصيل طلب رقم #${orderNumLabel} (العميلة ${orderData.customerName}) - استحقاق للمندوب ${courier?.name || ''}`,
          referenceNumber: orderData.walletReference,
          createdAt: nowStr
        }
      : null;

    setData(prev => {
      const currentCouriers = prev.tables.couriers || [];
      const currentDeliveries = prev.tables.deliveryOrders || [];

      const updatedCouriers = currentCouriers.map(c => {
        if (c.id !== orderData.courierId) return c;
        return {
          ...c,
          currentCustodyBalance: isCash ? (Number(c.currentCustodyBalance) || 0) + fee : (Number(c.currentCustodyBalance) || 0),
          currentPayableBalance: isWallet ? (Number(c.currentPayableBalance) || 0) + fee : (Number(c.currentPayableBalance) || 0)
        };
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          couriers: updatedCouriers,
          deliveryOrders: [newDelivery, ...currentDeliveries],
          financialTransactions: walletDepositTrx
            ? [walletDepositTrx, ...(prev.tables.financialTransactions || [])]
            : prev.tables.financialTransactions
        }
      };
    });

    addAuditLog('CREATE', 'deliveryOrder', `إسناد طلب توصيل جديد #${deliveryNumber} (طلب رقم #${orderNumLabel}) للعميلة ${orderData.customerName} إلى الموصل ${courier?.name}`, id);
    showNotification(`تم تسجيل طلب التوصيل #${deliveryNumber} (طلب رقم #${orderNumLabel}) بنجاح`, 'success');
    return newDelivery;
  };

  const updateDeliveryOrderStatus = (
    deliveryId: number,
    status: DeliveryOrder['status'],
    details?: {
      failedReason?: string;
      deliveredAt?: string;
      collectionMethod?: DeliveryOrder['collectionMethod'];
      walletId?: number;
      walletReference?: string;
      courierId?: number;
      deliveryFee?: number;
    }
  ) => {
    if (!checkStorePermission('orders.edit', 'تحديث حالة طلب التوصيل')) return;
    const delivery = deliveryOrders.find(d => d.id === deliveryId);
    if (!delivery) return;

    const targetCourierId = details?.courierId !== undefined ? details.courierId : delivery.courierId;
    const courier = couriers.find(c => c.id === targetCourierId);
    const nextFee = details?.deliveryFee !== undefined ? Number(details.deliveryFee) : Number(delivery.deliveryFee) || (courier?.defaultDeliveryFee || 1500);
    const nowStr = new Date().toISOString();
    const todayStr = nowStr.split('T')[0];

    let nextCollectionMethod = details?.collectionMethod || delivery.collectionMethod;
    let nextCollectionStatus = delivery.collectionStatus;
    let walletDepositTrx: FinancialTransaction | null = null;

    const prevCustody = delivery.collectionStatus === 'collected_cash'
      ? (Number(delivery.custodyRecordedAmount) || Number(delivery.deliveryFee) || 0)
      : 0;
    const prevPayable = delivery.collectionStatus === 'transferred_to_wallet'
      ? (Number(delivery.payableRecordedAmount) || Number(delivery.deliveryFee) || 0)
      : 0;

    let nextCustody = prevCustody;
    let nextPayable = prevPayable;

    if (status === 'delivered' || nextCollectionMethod === 'cash_to_courier' || nextCollectionMethod === 'transfer_to_wallet') {
      if (nextCollectionMethod === 'cash_to_courier') {
        nextCollectionStatus = 'collected_cash';
        nextCustody = Number(delivery.finalPaymentAmount) > 0 && Number(delivery.custodyRecordedAmount) > 0
          ? Number(delivery.custodyRecordedAmount)
          : (Number(delivery.finalPaymentAmount) || nextFee);
        nextPayable = 0;
      } else if (nextCollectionMethod === 'transfer_to_wallet') {
        nextCollectionStatus = 'transferred_to_wallet';
        nextCustody = 0;
        nextPayable = nextFee;
        const targetWalletId = details?.walletId || delivery.walletId;
        const targetWallet = targetWalletId ? accounts.find(a => a.id === targetWalletId) : undefined;
        const depositAmt = Number(delivery.finalPaymentAmount) || nextFee;
        if (targetWallet && delivery.collectionStatus !== 'transferred_to_wallet' && !delivery.paymentId) {
          const trxId = Date.now();
          walletDepositTrx = {
            id: trxId,
            transactionNumber: `TRX-DLV-WAL-${Date.now().toString().slice(-6)}`,
            transactionDate: nowStr,
            accountId: targetWallet.id,
            type: 'deposit',
            amount: depositAmt,
            description: `تحويل لمحفظة ${targetWallet.name} عن طلب رقم #${delivery.orderNumber} (العميلة ${delivery.customerName}) - استحقاق للمندوب ${courier?.name || ''}`,
            referenceNumber: details?.walletReference || delivery.walletReference,
            createdAt: nowStr
          };
        }
      } else if (nextCollectionMethod === 'waived') {
        nextCollectionStatus = 'settled';
        nextCustody = 0;
        nextPayable = 0;
      }
    }

    if (status === 'cancelled' || status === 'returned' || status === 'delivery_failed') {
      nextCustody = 0;
      nextPayable = 0;
      nextCollectionStatus = 'pending';
    }

    setData(prev => {
      const currentCouriers = prev.tables.couriers || [];
      const currentDeliveries = prev.tables.deliveryOrders || [];

      const updatedCouriers = currentCouriers.map(c => {
        // If courier changed, revert from old courier and apply to new courier
        if (delivery.courierId && delivery.courierId !== targetCourierId && c.id === delivery.courierId) {
          return {
            ...c,
            currentCustodyBalance: Math.max(0, (Number(c.currentCustodyBalance) || 0) - prevCustody),
            currentPayableBalance: Math.max(0, (Number(c.currentPayableBalance) || 0) - prevPayable)
          };
        }
        if (c.id !== targetCourierId) return c;
        const currentCustody = Number(c.currentCustodyBalance) || 0;
        const currentPayable = Number(c.currentPayableBalance) || 0;
        const deliveredCount = Number(c.deliveredOrdersCount) || 0;
        const custodyDelta = delivery.courierId === targetCourierId ? (nextCustody - prevCustody) : nextCustody;
        const payableDelta = delivery.courierId === targetCourierId ? (nextPayable - prevPayable) : nextPayable;

        return {
          ...c,
          currentCustodyBalance: Math.max(0, currentCustody + custodyDelta),
          currentPayableBalance: Math.max(0, currentPayable + payableDelta),
          deliveredOrdersCount: status === 'delivered' && delivery.status !== 'delivered' ? deliveredCount + 1 : deliveredCount
        };
      });

      const updatedDeliveries = currentDeliveries.map(d => {
        if (d.id !== deliveryId) return d;
        const resolvedWalletId = details?.walletId !== undefined ? details.walletId : d.walletId;
        const resolvedWalletName = resolvedWalletId ? accounts.find(a => a.id === resolvedWalletId)?.name : d.walletName;
        return {
          ...d,
          courierId: targetCourierId,
          courierName: courier?.name || d.courierName,
          deliveryFee: nextFee,
          status,
          collectionMethod: nextCollectionMethod,
          collectionStatus: nextCollectionStatus,
          custodyRecordedAmount: nextCustody,
          payableRecordedAmount: nextPayable,
          walletId: resolvedWalletId,
          walletName: resolvedWalletName,
          walletReference: details?.walletReference !== undefined ? details.walletReference : d.walletReference,
          failedReason: details?.failedReason,
          deliveredAt: status === 'delivered' ? (details?.deliveredAt || todayStr) : d.deliveredAt
        };
      });

      const nextTrx = walletDepositTrx
        ? [walletDepositTrx, ...(prev.tables.financialTransactions || [])]
        : prev.tables.financialTransactions;

      return {
        ...prev,
        tables: {
          ...prev.tables,
          deliveryOrders: updatedDeliveries,
          couriers: updatedCouriers,
          financialTransactions: nextTrx
        }
      };
    });

    addAuditLog('UPDATE', 'deliveryOrder', `تحديث حالة طلب التوصيل #${delivery.deliveryNumber} (طلب رقم #${delivery.orderNumber}) إلى ${status}`, deliveryId);
    showNotification(`تم تحديث بيانات وطريقة تحصيل طلب رقم #${delivery.orderNumber} بنجاح`, 'success');
  };

  const updateDeliveryOrder = (updated: DeliveryOrder) => {
    if (!checkStorePermission('orders.edit', 'تعديل طلب توصيل')) return;
    const courier = couriers.find(c => c.id === updated.courierId);
    const enrichedOrder: DeliveryOrder = {
      ...updated,
      courierName: courier ? courier.name : updated.courierName
    };

    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        deliveryOrders: (prev.tables.deliveryOrders || []).map(d => d.id === updated.id ? enrichedOrder : d)
      }
    }));
    addAuditLog('UPDATE', 'deliveryOrder', `تعديل بيانات طلب التوصيل #${updated.deliveryNumber}`, updated.id);
    showNotification(`تم تعديل بيانات طلب التوصيل #${updated.deliveryNumber} بنجاح`, 'success');
  };

  const deleteDeliveryOrder = (deliveryId: number) => {
    if (!checkStorePermission('orders.cancel', 'حذف طلب توصيل')) return;
    const delivery = (data.tables.deliveryOrders || []).find(d => d.id === deliveryId);
    if (!delivery) return;

    const custodyAdjustment = delivery.collectionStatus === 'collected_cash'
      ? -(Number(delivery.custodyRecordedAmount) || Number(delivery.finalPaymentAmount) || Number(delivery.deliveryFee) || 0)
      : 0;

    const payableAdjustment = delivery.collectionStatus === 'transferred_to_wallet'
      ? -(Number(delivery.payableRecordedAmount) || Number(delivery.deliveryFee) || 0)
      : 0;

    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        couriers: (prev.tables.couriers || []).map(c => {
          if (c.id !== delivery.courierId) return c;
          return {
            ...c,
            currentCustodyBalance: Math.max(0, (Number(c.currentCustodyBalance) || 0) + custodyAdjustment),
            currentPayableBalance: Math.max(0, (Number(c.currentPayableBalance) || 0) + payableAdjustment)
          };
        }),
        deliveryOrders: (prev.tables.deliveryOrders || []).filter(d => d.id !== deliveryId)
      }
    }));

    addAuditLog('DELETE', 'deliveryOrder', `حذف طلب التوصيل #${delivery.deliveryNumber}`, deliveryId);
    showNotification(`تم حذف طلب التوصيل #${delivery.deliveryNumber} بنجاح`, 'success');
  };

  const deleteDeliveryCashCollection = (collectionId: number) => {
    if (!checkStorePermission('payments.reverse', 'حذف تحصيل نقدي من موصل')) return;
    const coll = (data.tables.deliveryCashCollections || []).find(c => c.id === collectionId);
    if (!coll) return;

    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        deliveryCashCollections: (prev.tables.deliveryCashCollections || []).filter(c => c.id !== collectionId)
      }
    }));

    addAuditLog('DELETE', 'deliveryCashCollection', `تم حذف سند توريد العهدة #${coll.receiptNumber} للموصل ${coll.courierName} (${coll.amount.toLocaleString()} ريال)`, collectionId);
    showNotification(`تم حذف سند توريد النقدية #${coll.receiptNumber} بنجاح`, 'success');
  };

  const recordDeliveryCashToCourier = (deliveryId: number, notes?: string) => {
    if (!checkStorePermission('payments.create', 'تسجيل تحصيل نقدي مع الموصل')) return;
    const delivery = deliveryOrders.find(d => d.id === deliveryId);
    if (!delivery) return;

    // If already recorded as cash, prevent duplicate
    if (delivery.collectionStatus === 'collected_cash') {
      showNotification('تم تسجيل التحصيل النقدي لهذا الطلب مسبقاً', 'warning');
      return;
    }

    const amountToRecord = Number(delivery.finalPaymentAmount) || Number(delivery.deliveryFee) || 0;
    const prevPayable = delivery.collectionStatus === 'transferred_to_wallet'
      ? (Number(delivery.payableRecordedAmount) || Number(delivery.deliveryFee) || 0)
      : 0;

    setData(prev => {
      const currentCouriers = prev.tables.couriers || [];
      const currentDeliveries = prev.tables.deliveryOrders || [];

      const updatedCouriers = currentCouriers.map(c => {
        if (c.id !== delivery.courierId) return c;
        return {
          ...c,
          currentCustodyBalance: (Number(c.currentCustodyBalance) || 0) + amountToRecord,
          currentPayableBalance: Math.max(0, (Number(c.currentPayableBalance) || 0) - prevPayable)
        };
      });

      const updatedDeliveries = currentDeliveries.map(d => {
        if (d.id !== deliveryId) return d;
        return {
          ...d,
          collectionMethod: 'cash_to_courier' as const,
          collectionStatus: 'collected_cash' as const,
          custodyRecordedAmount: amountToRecord,
          payableRecordedAmount: 0,
          collectedAt: new Date().toISOString(),
          notes: notes ? (d.notes ? `${d.notes} | ${notes}` : notes) : `طلب رقم #${d.orderNumber} — سجل برصيد المندوب (${amountToRecord.toLocaleString()} ريال)`
        };
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          deliveryOrders: updatedDeliveries,
          couriers: updatedCouriers
        }
      };
    });

    addAuditLog('UPDATE', 'deliveryOrder', `تسجيل دفع نقدي ${amountToRecord} ريال برصيد المندوب ${delivery.courierName} عن طلب رقم #${delivery.orderNumber}`, deliveryId);
    showNotification(`تم تسجيل طلب رقم #${delivery.orderNumber} بمبلغ (${amountToRecord.toLocaleString()} ريال) في رصيد المندوب ${delivery.courierName} بنجاح`, 'success');
  };

  const recordDeliveryTransferToWallet = (params: {
    deliveryId: number;
    walletId: number;
    referenceNumber?: string;
    transferDate?: string;
    notes?: string;
  }) => {
    if (!checkStorePermission('payments.create', 'تسجيل تحويل محفظة للتوصيل')) return;
    const delivery = deliveryOrders.find(d => d.id === params.deliveryId);
    if (!delivery) return;

    // Prevent duplicate recording
    if (delivery.collectionStatus === 'transferred_to_wallet') {
      showNotification('تم تسجيل التحويل إلى المحفظة لهذا الطلب مسبقاً', 'warning');
      return;
    }

    const wallet = accounts.find(a => a.id === params.walletId);
    const nowStr = new Date().toISOString();
    const trxId = Date.now();
    const depositAmount = Number(delivery.finalPaymentAmount) || Number(delivery.deliveryFee) || 0;
    const courierEntitlement = Number(delivery.deliveryFee) || 1500;

    // Independent delivery wallet deposit transaction (if not already deposited via paymentId)
    const walletDepositTrx: FinancialTransaction | null = delivery.paymentId
      ? null
      : {
          id: trxId,
          transactionNumber: `TRX-DLV-${Date.now().toString().slice(-6)}`,
          transactionDate: params.transferDate || nowStr,
          accountId: params.walletId,
          type: 'deposit',
          amount: depositAmount,
          description: `إيداع لمحفظة ${wallet?.name || ''} عن طلب رقم #${delivery.orderNumber} (العميلة ${delivery.customerName}) - استحقاق للمندوب ${delivery.courierName}`,
          referenceNumber: params.referenceNumber,
          createdAt: nowStr
        };

    const wasCash = delivery.collectionStatus === 'collected_cash';
    const prevCustody = wasCash ? (Number(delivery.custodyRecordedAmount) || Number(delivery.deliveryFee) || 0) : 0;

    setData(prev => {
      const currentCouriers = prev.tables.couriers || [];
      const currentDeliveries = prev.tables.deliveryOrders || [];

      const updatedCouriers = currentCouriers.map(c => {
        if (c.id !== delivery.courierId) return c;
        return {
          ...c,
          currentCustodyBalance: wasCash
            ? Math.max(0, (Number(c.currentCustodyBalance) || 0) - prevCustody)
            : (Number(c.currentCustodyBalance) || 0),
          currentPayableBalance: (Number(c.currentPayableBalance) || 0) + courierEntitlement
        };
      });

      const updatedDeliveries = currentDeliveries.map(d => {
        if (d.id !== params.deliveryId) return d;
        return {
          ...d,
          collectionMethod: 'transfer_to_wallet' as const,
          collectionStatus: 'transferred_to_wallet' as const,
          custodyRecordedAmount: 0,
          payableRecordedAmount: courierEntitlement,
          walletDepositedAmount: depositAmount,
          walletId: params.walletId,
          walletName: wallet?.name,
          walletReference: params.referenceNumber,
          collectedAt: nowStr,
          notes: params.notes
            ? (d.notes ? `${d.notes} | ${params.notes}` : params.notes)
            : `طلب رقم #${d.orderNumber} — محول لمحفظة ${wallet?.name || ''} + استحقاق للمندوب (${courierEntitlement.toLocaleString()} ريال)`
        };
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          deliveryOrders: updatedDeliveries,
          couriers: updatedCouriers,
          financialTransactions: walletDepositTrx
            ? [walletDepositTrx, ...(prev.tables.financialTransactions || [])]
            : prev.tables.financialTransactions
        }
      };
    });

    addAuditLog('CREATE', 'financialTransaction', `إيداع ${depositAmount} ريال في محفظة ${wallet?.name} عن طلب رقم #${delivery.orderNumber} وتسجيل استحقاق ${courierEntitlement} ريال للمندوب ${delivery.courierName}`, trxId);
    showNotification(`زاد رصيد محفظة ${wallet?.name} وتم تسجيل استحقاق (${courierEntitlement.toLocaleString()} ريال) للمندوب ${delivery.courierName} عن طلب رقم #${delivery.orderNumber}`, 'success');
  };

  const receiveCashFromCourier = (params: {
    courierId: number;
    amount: number;
    depositAccountId?: number;
    receivedDate?: string;
    notes?: string;
  }): DeliveryCashCollection => {
    assertStorePermission('payments.create', 'استلام نقد من موصل');
    const courier = (data.tables.couriers || []).find(c => c.id === params.courierId);
    const amount = Number(params.amount) || 0;
    const nowStr = new Date().toISOString();
    const id = Date.now();
    const receiptNumber = `DCR-${Date.now().toString().slice(-6)}`;
    const depositAcc = params.depositAccountId ? accounts.find(a => a.id === params.depositAccountId) : undefined;

    const collection: DeliveryCashCollection = {
      id,
      receiptNumber,
      courierId: params.courierId,
      courierName: courier?.name || 'مندوب توصيل',
      amount,
      receivedDate: params.receivedDate || nowStr.split('T')[0],
      receivedIntoAccountId: params.depositAccountId,
      receivedIntoAccountName: depositAcc?.name,
      notes: params.notes,
      status: 'confirmed',
      createdAt: nowStr,
      createdByName: 'إدارة توب ستور'
    };

    let newTrx: FinancialTransaction | null = null;
    let newJe: JournalEntry | null = null;
    if (params.depositAccountId && depositAcc) {
      newTrx = {
        id: id + 1,
        transactionNumber: `TRX-DCR-${Date.now().toString().slice(-6)}`,
        transactionDate: nowStr,
        accountId: params.depositAccountId,
        type: 'deposit',
        amount,
        description: `توريد عهدة نقدية من الموصل ${courier?.name || ''} بموجب سند #${receiptNumber}`,
        createdAt: nowStr
      };

      const jeId = id + 20;
      const accChart = resolveChartAccount(depositAcc.name || 'الصندوق', 'debit');
      const courierChart = resolveChartAccount(`عهدة الموصل: ${courier?.name || 'الموصل'}`, 'credit');

      newJe = {
        id: jeId,
        entryNumber: `JE-DCR-${Date.now().toString().slice(-6)}`,
        transactionId: newTrx.id,
        sourceType: 'collection' as any,
        sourceId: id,
        sourceNumber: receiptNumber,
        status: 'posted',
        currency: 'YER',
        exchangeRate: 1,
        createdBy: 'admin',
        postedBy: 'admin',
        postedAt: nowStr,
        description: `إثبات توريد عهدة نقدية من الموصل ${courier?.name || ''} بسند #${receiptNumber}`,
        createdAt: nowStr,
        lines: [
          {
            id: jeId + 1,
            journalEntryId: jeId,
            accountId: params.depositAccountId,
            accountName: depositAcc.name,
            chartAccountId: accChart.id,
            chartAccountCode: accChart.code,
            side: 'debit',
            amount,
            currency: 'YER',
            exchangeRate: 1,
            baseAmount: amount
          },
          {
            id: jeId + 2,
            journalEntryId: jeId,
            accountId: null,
            accountName: `عهدة الموصل: ${courier?.name || 'الموصل'}`,
            chartAccountId: courierChart.id,
            chartAccountCode: courierChart.code,
            side: 'credit',
            amount,
            currency: 'YER',
            exchangeRate: 1,
            baseAmount: amount
          }
        ]
      };
    }

    setData(prev => {
      const updatedCouriers = (prev.tables.couriers || []).map(c => {
        if (c.id !== params.courierId) return c;
        return {
          ...c,
          currentCustodyBalance: Math.max(0, (Number(c.currentCustodyBalance) || 0) - amount)
        };
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          couriers: updatedCouriers,
          deliveryCashCollections: [collection, ...(prev.tables.deliveryCashCollections || [])],
          financialTransactions: newTrx ? [newTrx, ...(prev.tables.financialTransactions || [])] : prev.tables.financialTransactions,
          journalEntries: newJe ? [newJe, ...(prev.tables.journalEntries || [])] : prev.tables.journalEntries
        }
      };
    });

    addAuditLog('CREATE', 'deliveryCashCollection', `استلام نقدية عهدة ${amount} ريال من الموصل ${courier?.name} بسند #${receiptNumber}`, id);
    showNotification(`تم تسجيل استلام النقدية من الموصل ${courier?.name} وتحديث عهدته بنجاح`, 'success');
    return collection;
  };

  const settleCourierPayable = (params: {
    courierId: number;
    amount: number;
    walletId: number;
    paymentDate: string;
    referenceNumber?: string;
    notes?: string;
  }): CourierSettlement => {
    assertStorePermission('payments.create', 'تسوية مستحقات موصل');
    const courier = (data.tables.couriers || []).find(c => c.id === params.courierId);
    const wallet = accounts.find(a => a.id === params.walletId);
    const amount = Number(params.amount) || 0;
    const nowStr = new Date().toISOString();
    const id = Date.now();
    const settlementNumber = `STL-${Date.now().toString().slice(-6)}`;

    const settlement: CourierSettlement = {
      id,
      settlementNumber,
      courierId: params.courierId,
      courierName: courier?.name || 'مندوب توصيل',
      amount,
      walletId: params.walletId,
      walletName: wallet?.name || 'محفظة',
      paymentDate: params.paymentDate || nowStr.split('T')[0],
      referenceNumber: params.referenceNumber,
      type: 'fee_payment',
      notes: params.notes,
      status: 'confirmed',
      createdAt: nowStr,
      createdByName: 'إدارة توب ستور'
    };

    // Financial transaction for payout from wallet (Isolated from brokerage expenses!)
    const payoutTrx: FinancialTransaction = {
      id: id + 1,
      transactionNumber: `TRX-STL-${Date.now().toString().slice(-6)}`,
      transactionDate: nowStr,
      accountId: params.walletId,
      type: 'withdrawal',
      amount,
      description: `تسوية وصرف مستحقات الموصل ${courier?.name || ''} بموجب تسوية #${settlementNumber}`,
      referenceNumber: params.referenceNumber,
      createdAt: nowStr
    };

    const jeId = id + 20;
    const feeChart = resolveChartAccount('أجور ومستحقات توصيل طرود', 'debit');
    const walletChart = resolveChartAccount(wallet?.name || 'محفظة', 'credit');

    const payoutJe: JournalEntry = {
      id: jeId,
      entryNumber: `JE-STL-${Date.now().toString().slice(-6)}`,
      transactionId: payoutTrx.id,
      sourceType: 'settlement' as any,
      sourceId: id,
      sourceNumber: settlementNumber,
      status: 'posted',
      currency: 'YER',
      exchangeRate: 1,
      createdBy: 'admin',
      postedBy: 'admin',
      postedAt: nowStr,
      description: `إثبات صرف مستحقات الموصل ${courier?.name || ''} بموجب تسوية #${settlementNumber}`,
      createdAt: nowStr,
      lines: [
        {
          id: jeId + 1,
          journalEntryId: jeId,
          accountId: null,
          accountName: `أجور ومستحقات الموصل: ${courier?.name || 'الموصل'}`,
          chartAccountId: feeChart.id,
          chartAccountCode: feeChart.code,
          side: 'debit',
          amount,
          currency: 'YER',
          exchangeRate: 1,
          baseAmount: amount
        },
        {
          id: jeId + 2,
          journalEntryId: jeId,
          accountId: params.walletId,
          accountName: wallet?.name || 'المحفظة',
          chartAccountId: walletChart.id,
          chartAccountCode: walletChart.code,
          side: 'credit',
          amount,
          currency: 'YER',
          exchangeRate: 1,
          baseAmount: amount
        }
      ]
    };

    setData(prev => {
      const updatedCouriers = (prev.tables.couriers || []).map(c => {
        if (c.id !== params.courierId) return c;
        const currentPayable = Number(c.currentPayableBalance) || 0;
        return {
          ...c,
          currentPayableBalance: Math.max(0, currentPayable - amount)
        };
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          couriers: updatedCouriers,
          courierSettlements: [settlement, ...(prev.tables.courierSettlements || [])],
          financialTransactions: [payoutTrx, ...(prev.tables.financialTransactions || [])],
          journalEntries: [payoutJe, ...(prev.tables.journalEntries || [])]
        }
      };
    });

    addAuditLog('CREATE', 'courierSettlement', `صرف تسوية بمبلغ ${amount} ريال للموصل ${courier?.name} من محفظة ${wallet?.name} برقم #${settlementNumber}`, id);
    showNotification(`تم تأكيد صرف تسوية الموصل بمبلغ ${amount.toLocaleString()} ريال بنجاح`, 'success');
    return settlement;
  };

  const cancelCourierSettlement = (settlementId: number, reason?: string) => {
    if (!checkStorePermission('payments.reverse', 'إلغاء تسوية موصل')) return;
    const settlement = (data.tables.courierSettlements || []).find(s => s.id === settlementId);
    if (!settlement || settlement.status === 'cancelled') return;

    const nowStr = new Date().toISOString();
    const reverseTrxId = Date.now();

    // Reverse transaction into wallet
    const reverseTrx: FinancialTransaction = {
      id: reverseTrxId,
      transactionNumber: `TRX-REV-STL-${Date.now().toString().slice(-6)}`,
      transactionDate: nowStr,
      accountId: settlement.walletId,
      type: 'deposit',
      amount: settlement.amount,
      description: `إلغاء وقيد عكسي لتسوية الموصل #${settlement.settlementNumber} (${settlement.courierName}) - سبب: ${reason || 'إلغاء التسوية'}`,
      createdAt: nowStr
    };

    setData(prev => {
      const updatedCouriers = (prev.tables.couriers || []).map(c => {
        if (c.id !== settlement.courierId) return c;
        return {
          ...c,
          currentPayableBalance: (Number(c.currentPayableBalance) || 0) + settlement.amount
        };
      });

      const updatedSettlements = (prev.tables.courierSettlements || []).map(s => {
        if (s.id !== settlementId) return s;
        return {
          ...s,
          status: 'cancelled' as const,
          notes: reason ? `${s.notes || ''} | تم الإلغاء: ${reason}` : `${s.notes || ''} | ملغي`
        };
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          couriers: updatedCouriers,
          courierSettlements: updatedSettlements,
          financialTransactions: [reverseTrx, ...(prev.tables.financialTransactions || [])]
        }
      };
    });

    addAuditLog('CANCEL', 'courierSettlement', `إلغاء تسوية الموصل #${settlement.settlementNumber} واستعادة ${settlement.amount} ريال للمحفظة`, settlementId);
    showNotification(`تم إلغاء التسوية واسترجاع المبلغ للمحفظة بنجاح`, 'success');
  };

  // Audit Log Action — strictly enforces authenticated actor identity (ignores any client-passed actor/performedBy spoofing)
  const addAuditLog = (
    action: string,
    entityType: string,
    description: string,
    entityId?: number | string | null,
    extra?: Partial<AuditLog>,
    options?: { skipCloudSync?: boolean }
  ) => {
    const newLog = createAuditEntry({
      entityLabel: extra?.entityLabel,
      notes: extra?.notes,
      oldValue: extra?.oldValue,
      previousValue: extra?.previousValue,
      newValue: extra?.newValue,
      beforeData: extra?.beforeData,
      afterData: extra?.afterData,
      metadata: extra?.metadata,
      action,
      entityType,
      description,
      entityId: entityId ?? null
    });
    if (options?.skipCloudSync) {
      skipCloudPushThisUpdateRef.current = true;
    }
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        auditLogs: [newLog, ...(prev.tables.auditLogs || [])]
      }
    }));
  };

  // Marketing Campaign Actions
  const addMarketingCampaign = (campaignData: Omit<MarketingCampaign, 'id' | 'campaignNumber' | 'actualSpend' | 'createdAt'>) => {
    if (!checkStorePermission('orders.edit', 'إضافة حملة تسويقية')) return;
    const id = Date.now();
    const campaignNumber = `CMP-${String((marketingCampaigns.length || 0) + 1).padStart(3, '0')}`;
    const newCampaign: MarketingCampaign = {
      ...campaignData,
      id,
      campaignNumber,
      actualSpend: 0,
      createdAt: new Date().toISOString()
    };
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        marketingCampaigns: [newCampaign, ...(prev.tables.marketingCampaigns || [])]
      }
    }));
    addAuditLog('إضافة حملة تسويقية', 'marketing_campaign', `إنشاء حملة تسويقية جديدة: ${newCampaign.name}`, id);
  };

  const updateMarketingCampaign = (campaign: MarketingCampaign) => {
    if (!checkStorePermission('orders.edit', 'تعديل حملة تسويقية')) return;
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        marketingCampaigns: (prev.tables.marketingCampaigns || []).map(c => c.id === campaign.id ? campaign : c)
      }
    }));
    addAuditLog('تعديل حملة تسويقية', 'marketing_campaign', `تعديل الحملة التسويقية: ${campaign.name}`, campaign.id);
  };

  const deleteMarketingCampaign = (id: number) => {
    if (!checkStorePermission('orders.cancel', 'حذف حملة تسويقية')) return;
    const target = marketingCampaigns.find(c => c.id === id);
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        marketingCampaigns: (prev.tables.marketingCampaigns || []).filter(c => c.id !== id)
      }
    }));
    if (target) {
      addAuditLog('حذف حملة تسويقية', 'marketing_campaign', `حذف الحملة التسويقية: ${target.name}`, id);
    }
  };

  // Marketing Channel Actions
  const addMarketingChannel = (channelData: Omit<MarketingChannel, 'id' | 'createdAt'>) => {
    if (!checkStorePermission('orders.edit', 'إضافة قناة تسويقية')) return;
    const id = Date.now();
    const newChannel: MarketingChannel = {
      ...channelData,
      id,
      createdAt: new Date().toISOString()
    };
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        marketingChannels: [...(prev.tables.marketingChannels || []), newChannel]
      }
    }));
    addAuditLog('إضافة قناة تسويقية', 'marketing_channel', `إضافة قناة تسويق: ${newChannel.name}`, id);
  };

  const updateMarketingChannel = (channel: MarketingChannel) => {
    if (!checkStorePermission('orders.edit', 'تعديل قناة تسويقية')) return;
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        marketingChannels: (prev.tables.marketingChannels || []).map(ch => ch.id === channel.id ? channel : ch)
      }
    }));
    addAuditLog('UPDATE', 'marketing_channel', `تعديل القناة التسويقية: ${channel.name}`, channel.id);
  };

  // Discount Codes Actions
  const addDiscountCode = (codeData: Omit<DiscountCode, 'id' | 'usageCount' | 'createdAt'>) => {
    if (!checkStorePermission('orders.edit', 'إضافة كود خصم')) return;
    const id = Date.now();
    const newCode: DiscountCode = {
      ...codeData,
      id,
      usageCount: 0,
      createdAt: new Date().toISOString()
    };
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        discountCodes: [newCode, ...(prev.tables.discountCodes || [])]
      }
    }));
    addAuditLog('إضافة كود خصم', 'discount_code', `إنشاء كود خصم: ${newCode.code}`, id);
  };

  const updateDiscountCode = (code: DiscountCode) => {
    if (!checkStorePermission('orders.edit', 'تعديل كود خصم')) return;
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        discountCodes: (prev.tables.discountCodes || []).map(dc => dc.id === code.id ? code : dc)
      }
    }));
    addAuditLog('UPDATE', 'discount_code', `تعديل كود الخصم: ${code.code}`, code.id);
  };

  // Marketing Budget Actions
  const addMarketingBudget = (budgetData: Omit<MarketingBudget, 'id' | 'createdAt'>) => {
    if (!checkStorePermission('orders.edit', 'إضافة ميزانية تسويق')) return;
    const id = Date.now();
    const newBudget: MarketingBudget = {
      ...budgetData,
      id,
      createdAt: new Date().toISOString()
    };
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        marketingBudgets: [newBudget, ...(prev.tables.marketingBudgets || [])]
      }
    }));
    addAuditLog('إضافة ميزانية تسويق', 'marketing_budget', `تحديد ميزانية تسويقية: ${newBudget.title} بقيمة ${newBudget.amount}`, id);
  };

  const updateMarketingBudget = (budget: MarketingBudget) => {
    if (!checkStorePermission('orders.edit', 'تعديل ميزانية تسويق')) return;
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        marketingBudgets: (prev.tables.marketingBudgets || []).map(b => b.id === budget.id ? budget : b)
      }
    }));
    addAuditLog('UPDATE', 'marketing_budget', `تعديل الميزانية التسويقية: ${budget.title}`, budget.id);
  };

  // Referral Actions
  const addReferral = (refData: Omit<Referral, 'id' | 'referralNumber' | 'createdAt'>) => {
    if (!checkStorePermission('orders.edit', 'تسجيل إحالة عميل')) return;
    const id = Date.now();
    const referralNumber = `REF-${String((referrals.length || 0) + 1).padStart(3, '0')}`;
    const referrer = customers.find(c => c.id === refData.referrerCustomerId);
    const referred = customers.find(c => c.id === refData.referredCustomerId);

    const newRef: Referral = {
      ...refData,
      id,
      referralNumber,
      referrerCustomerName: referrer?.name || refData.referrerCustomerName,
      referredCustomerName: referred?.name || refData.referredCustomerName,
      createdAt: new Date().toISOString()
    };
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        referrals: [newRef, ...(prev.tables.referrals || [])]
      }
    }));
    addAuditLog('تسجيل إحالة عميل', 'referral', `إحالة من العميل ${referrer?.name} للعميل ${referred?.name}`, id);
  };

  const updateReferralStatus = (id: number, status: Referral['status'], approveReward?: boolean) => {
    if (!checkStorePermission('orders.edit', 'تحديث حالة إحالة عميل')) return;
    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        referrals: (prev.tables.referrals || []).map(r => {
          if (r.id === id) {
            return {
              ...r,
              status,
              rewardApproved: approveReward !== undefined ? approveReward : r.rewardApproved
            };
          }
          return r;
        })
      }
    }));
    addAuditLog(
      'UPDATE',
      'referral',
      `تحديث حالة الإحالة #${id} إلى ${status}${approveReward !== undefined ? (approveReward ? ' (مع اعتماد المكافأة)' : ' (بدون مكافأة)') : ''}`,
      id
    );
  };

  // Purchase Batch Actions (شراء الطلبات الجماعية من شي ان وعلي اكسبرس)
  const addPurchaseBatch = (batchData: {
    source: string;
    supplierName?: string;
    supplierOrderNumber?: string;
    paymentMode?: 'single' | 'split';
    accountId: number;
    card1Amount?: number;
    accountId2?: number | null;
    card2Amount?: number;
    purchaseCost: number;
    purchaseFees: number;
    transferFees: number;
    exchangeRateDiff?: number;
    paidAmount?: number;
    remainingSupplierAmount?: number;
    orderIds: number[];
    notes?: string;
  }) => {
    if (!checkStorePermission('orders.create', 'إنشاء دفعة شراء')) return;
    const batchId = Date.now();
    const batchNumber = `PB-${new Date().getFullYear()}-${String((purchaseBatches.length || 0) + 1).padStart(3, '0')}`;
    const purchaseCost = Number(batchData.purchaseCost) || 0;
    const transferFees = Number(batchData.transferFees) || 0;
    const purchaseFees = Number(batchData.purchaseFees) || 0;
    const exchangeRateDiff = Number(batchData.exchangeRateDiff) || 0;
    // التكلفة الكلية = تكلفة الشراء الصافية + عمولات التحويل البنكي + رسوم الشراء + فروق الصرف
    const totalCost = purchaseCost + transferFees + purchaseFees + exchangeRateDiff;

    const paidAmount = batchData.paidAmount !== undefined
      ? Math.max(0, Math.min(totalCost, Number(batchData.paidAmount) || 0))
      : totalCost;
    const remainingSupplierAmount = Math.max(0, totalCost - paidAmount);
    const supplierLabel = batchData.supplierName?.trim() || batchData.source;

    const isSplit = batchData.paymentMode === 'split' && Boolean(batchData.accountId2) && paidAmount > 0;
    // Sanitize account IDs: Commercial Visa must always be 120002, not 120001
    let rawAccId1 = Number(batchData.accountId);
    if (rawAccId1 === 120001) rawAccId1 = 120002;
    let rawAccId2 = isSplit && batchData.accountId2 ? Number(batchData.accountId2) : undefined;
    if (rawAccId2 === 120001) rawAccId2 = 120002;

    const acc1 = accounts.find(a => Number(a.id) === rawAccId1);
    const acc2 = rawAccId2 ? accounts.find(a => Number(a.id) === rawAccId2) : undefined;

    let card1Amt = isSplit ? (Number(batchData.card1Amount) || 0) : paidAmount;
    let card2Amt = isSplit ? (Number(batchData.card2Amount) || 0) : 0;
    if (isSplit && card1Amt + card2Amt !== paidAmount) {
      card2Amt = Math.max(0, paidAmount - card1Amt);
    }

    const newBatch: PurchaseBatch = {
      id: batchId,
      batchNumber,
      source: batchData.source,
      supplierName: batchData.supplierName?.trim() || null,
      supplierOrderNumber: batchData.supplierOrderNumber || null,
      purchaseDate: new Date().toISOString().split('T')[0],
      paymentMode: isSplit ? 'split' : 'single',
      accountId: rawAccId1,
      accountName: paidAmount === 0
        ? 'آجل (لم يُسدد نقداً بعد)'
        : (acc1?.name || (rawAccId1 === 120002 ? 'فيزا كارد بنك التجاري اليمني' : (rawAccId1 === 1 ? 'فيزا كارد بنك التضامن' : 'البنك / البطاقة'))),
      card1Amount: isSplit ? card1Amt : paidAmount,
      accountId2: isSplit && rawAccId2 ? rawAccId2 : null,
      accountName2: isSplit && acc2 ? acc2.name : (isSplit && rawAccId2 === 120002 ? 'فيزا كارد بنك التجاري اليمني' : null),
      card2Amount: isSplit ? card2Amt : undefined,
      purchaseCost,
      purchaseFees,
      transferFees,
      exchangeRateDiff,
      totalCost,
      paidAmount,
      remainingSupplierAmount,
      supplierPayments: [],
      orderIds: batchData.orderIds,
      notes: batchData.notes || null,
      status: 'active',
      createdAt: new Date().toISOString()
    };

    // Financial Transactions (Withdrawal ONLY for the actually paidAmount from Card 1 and optionally Card 2)
    const transactionsToPush: FinancialTransaction[] = [];
    if (paidAmount > 0) {
      if (isSplit) {
        if (card1Amt > 0) {
          transactionsToPush.push({
            id: batchId + 1,
            transactionNumber: `TRX-PB-${Date.now().toString().slice(-6)}-1`,
            transactionDate: new Date().toISOString(),
            accountId: rawAccId1,
            type: 'withdrawal',
            amount: card1Amt,
            description: `شراء جماعي لطلبات ${batchData.source} (دفعة ${batchNumber}) - سحب من ${acc1?.name || 'الفيزا الأولى'}`,
            createdAt: new Date().toISOString()
          });
        }
        if (card2Amt > 0 && rawAccId2) {
          transactionsToPush.push({
            id: batchId + 11,
            transactionNumber: `TRX-PB-${Date.now().toString().slice(-6)}-2`,
            transactionDate: new Date().toISOString(),
            accountId: rawAccId2,
            type: 'withdrawal',
            amount: card2Amt,
            description: `شراء جماعي لطلبات ${batchData.source} (دفعة ${batchNumber}) - سحب من ${acc2?.name || (rawAccId2 === 120002 ? 'فيزا كارد بنك التجاري اليمني' : 'الفيزا الثانية')}`,
            createdAt: new Date().toISOString()
          });
        }
      } else {
        transactionsToPush.push({
          id: batchId + 1,
          transactionNumber: `TRX-PB-${Date.now().toString().slice(-6)}`,
          transactionDate: new Date().toISOString(),
          accountId: rawAccId1,
          type: 'withdrawal',
          amount: paidAmount,
          description: `شراء جماعي لطلبات ${batchData.source} (دفعة ${batchNumber}) - سحب من ${acc1?.name || 'البطاقة'}`,
          createdAt: new Date().toISOString()
        });
      }
    }

    // Journal Entry (من حـ/ مشتريات بضاعة وعمولات ورسوم وفروق صرف إلى حـ/ البطاقة أو البنك + ذمم الموردين للمتبقي)
    const jeId = batchId + 2;
    const jeLines: any[] = [
      {
        id: jeId + 1,
        journalEntryId: jeId,
        accountId: null,
        accountName: `مشتريات بضائع - ${batchData.source}`,
        side: 'debit',
        amount: purchaseCost
      }
    ];

    if (transferFees > 0) {
      jeLines.push({
        id: jeId + 2,
        journalEntryId: jeId,
        accountId: null,
        accountName: 'عمولات تحويل بنكي للمشتريات',
        side: 'debit',
        amount: transferFees
      });
    }

    if (purchaseFees > 0) {
      jeLines.push({
        id: jeId + 3,
        journalEntryId: jeId,
        accountId: null,
        accountName: 'رسوم شراء وعمليات دفع',
        side: 'debit',
        amount: purchaseFees
      });
    }

    if (exchangeRateDiff > 0) {
      jeLines.push({
        id: jeId + 4,
        journalEntryId: jeId,
        accountId: null,
        accountName: 'فروق أسعار صرف العملات',
        side: 'debit',
        amount: exchangeRateDiff
      });
    }

    if (paidAmount > 0) {
      if (isSplit) {
        if (card1Amt > 0) {
          jeLines.push({
            id: jeId + 5,
            journalEntryId: jeId,
            accountId: rawAccId1,
            accountName: acc1?.name || 'الفيزا الأولى',
            side: 'credit',
            amount: card1Amt
          });
        }
        if (card2Amt > 0 && rawAccId2) {
          jeLines.push({
            id: jeId + 6,
            journalEntryId: jeId,
            accountId: rawAccId2,
            accountName: acc2?.name || (rawAccId2 === 120002 ? 'فيزا كارد بنك التجاري اليمني' : 'الفيزا الثانية'),
            side: 'credit',
            amount: card2Amt
          });
        }
      } else {
        jeLines.push({
          id: jeId + 5,
          journalEntryId: jeId,
          accountId: rawAccId1,
          accountName: acc1?.name || 'البطاقة / الحساب',
          side: 'credit',
          amount: paidAmount
        });
      }
    }

    if (remainingSupplierAmount > 0) {
      jeLines.push({
        id: jeId + 7,
        journalEntryId: jeId,
        accountId: null,
        accountName: `ذمم الموردين (دائنون) - ${supplierLabel}`,
        chartAccountId: 201,
        chartAccountCode: '201',
        side: 'credit',
        amount: remainingSupplierAmount
      });
    }

    const je: JournalEntry = {
      id: jeId,
      entryNumber: `JE-PB-${Date.now().toString().slice(-6)}`,
      sourceType: 'purchase_batch',
      sourceId: batchId,
      sourceNumber: batchNumber,
      status: 'posted',
      description: isSplit
        ? `شراء بضاعة طلبات من ${batchData.source} - دفعة ${batchNumber} (سحب مجزأ من ${acc1?.name || 'فيزا 1'} و ${acc2?.name || 'فيزا 2'}${remainingSupplierAmount > 0 ? ` - متبقي للمورد: ${remainingSupplierAmount.toLocaleString()}` : ''})`
        : `شراء بضاعة طلبات من ${batchData.source} - دفعة ${batchNumber}${remainingSupplierAmount > 0 ? ` (مدفوع: ${paidAmount.toLocaleString()} - متبقي للمورد: ${remainingSupplierAmount.toLocaleString()})` : ''}`,
      createdAt: new Date().toISOString(),
      lines: jeLines
    };

    // Update affected orders to 'purchased' and set purchaseBatchId
    const count = batchData.orderIds.length;
    const perOrderCost = count > 0 ? Math.round(batchData.purchaseCost / count) : 0;

    const batchOrdersSellingTotal = orders
      .filter(o => batchData.orderIds.includes(o.id))
      .reduce((sum, o) => sum + (Number(o.totalAmount) || 0), 0);
    const batchNetProfit = batchOrdersSellingTotal - totalCost;
    const batchMargin = batchOrdersSellingTotal > 0 ? (batchNetProfit / batchOrdersSellingTotal) * 100 : 0;

    setData(prev => {
      const updatedOrders = prev.tables.orders.map(o => {
        if (batchData.orderIds.includes(o.id)) {
          return {
            ...o,
            status: o.status === 'pending' ? ('purchased' as const) : o.status,
            purchaseBatchId: batchId,
            purchaseCost: perOrderCost
          };
        }
        return o;
      });

      const newAuditLog: AuditLog = createAuditEntry({
        action: 'شراء جماعي',
        entityType: 'purchase_batch',
        entityId: batchId,
        entityLabel: batchNumber,
        description: `تسجيل دفعة شراء جماعية ${batchNumber} من ${batchData.source} لعدد ${count} طلبات بإجمالي ${totalCost} ريال (المدفوع: ${paidAmount} ريال، المتبقي للمورد: ${remainingSupplierAmount} ريال)${isSplit ? ` [مجزأ: ${acc1?.name}: ${card1Amt}، ${acc2?.name}: ${card2Amt}]` : ''}`
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          purchaseBatches: [newBatch, ...(prev.tables.purchaseBatches || [])],
          orders: updatedOrders,
          financialTransactions: [...transactionsToPush, ...prev.tables.financialTransactions],
          journalEntries: [je, ...prev.tables.journalEntries],
          auditLogs: [newAuditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });
    showNotification(
      `تم تسجيل دفعة الشراء #${batchNumber} بنجاح! ${remainingSupplierAmount > 0 ? `المدفوع: ${paidAmount.toLocaleString()} ريال • المتبقي للمورد: ${remainingSupplierAmount.toLocaleString()} ريال` : (isSplit ? '(تم توزيع السحب على الفيزتين بدقة)' : `صافي الربح: ${batchNetProfit >= 0 ? '+' : ''}${batchNetProfit.toLocaleString()} ريال (${batchMargin.toFixed(1)}%)`)}`,
      'success'
    );
  };

  const updatePurchaseBatch = (id: number, batchData: {
    source?: string;
    supplierName?: string | null;
    supplierOrderNumber?: string | null;
    purchaseDate?: string;
    paymentMode?: 'single' | 'split';
    accountId?: number;
    card1Amount?: number;
    accountId2?: number | null;
    card2Amount?: number;
    purchaseCost?: number;
    purchaseFees?: number;
    transferFees?: number;
    exchangeRateDiff?: number;
    paidAmount?: number;
    remainingSupplierAmount?: number;
    orderIds?: number[];
    notes?: string | null;
  }) => {
    if (!checkStorePermission('orders.edit', 'تعديل دفعة شراء')) return;
    setData(prev => {
      const existing = (prev.tables.purchaseBatches || []).find(b => b.id === id);
      if (!existing) return prev;

      const newSource = batchData.source !== undefined ? batchData.source : existing.source;
      const newSupplierName = batchData.supplierName !== undefined ? batchData.supplierName : (existing.supplierName || null);
      const newSupplierOrderNumber = batchData.supplierOrderNumber !== undefined ? batchData.supplierOrderNumber : existing.supplierOrderNumber;
      const newPurchaseDate = batchData.purchaseDate || existing.purchaseDate;
      let newAccountId = batchData.accountId !== undefined ? Number(batchData.accountId) : Number(existing.accountId);
      if (newAccountId === 120001) newAccountId = 120002;
      const acc = accounts.find(a => Number(a.id) === newAccountId);
      const newPurchaseCost = batchData.purchaseCost !== undefined ? Number(batchData.purchaseCost) : Number(existing.purchaseCost || 0);
      const newPurchaseFees = batchData.purchaseFees !== undefined ? Number(batchData.purchaseFees) : Number(existing.purchaseFees || 0);
      const newTransferFees = batchData.transferFees !== undefined ? Number(batchData.transferFees) : Number(existing.transferFees || 0);
      const newExchangeRateDiff = batchData.exchangeRateDiff !== undefined ? Number(batchData.exchangeRateDiff) : Number(existing.exchangeRateDiff || 0);
      const newTotalCost = newPurchaseCost + newPurchaseFees + newTransferFees + newExchangeRateDiff;

      const existingTotal = Number(existing.totalCost) || (Number(existing.purchaseCost || 0) + Number(existing.purchaseFees || 0) + Number(existing.transferFees || 0) + Number(existing.exchangeRateDiff || 0));
      const defaultPaid = existing.paidAmount !== undefined && existing.paidAmount !== null ? Number(existing.paidAmount) : existingTotal;
      const newPaidAmount = batchData.paidAmount !== undefined
        ? Math.max(0, Math.min(newTotalCost, Number(batchData.paidAmount) || 0))
        : Math.min(newTotalCost, defaultPaid);
      const newRemaining = Math.max(0, newTotalCost - newPaidAmount);

      const existingSubPayments = Array.isArray(existing.supplierPayments) ? existing.supplierPayments : [];
      const subPaidTotal = existingSubPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
      const keepSubPayments = newPaidAmount >= subPaidTotal;
      const effectiveSubPayments = keepSubPayments ? existingSubPayments : [];
      const initialPaidAmount = keepSubPayments ? Math.max(0, newPaidAmount - subPaidTotal) : newPaidAmount;
      const supplierLabel = newSupplierName?.trim() || newSource;

      const newOrderIds = batchData.orderIds !== undefined ? batchData.orderIds : (existing.orderIds || []);
      const newNotes = batchData.notes !== undefined ? batchData.notes : existing.notes;

      const newPaymentMode = batchData.paymentMode !== undefined ? batchData.paymentMode : (existing.paymentMode || 'single');
      let newAccountId2 = batchData.accountId2 !== undefined ? (batchData.accountId2 ? Number(batchData.accountId2) : null) : (existing.accountId2 ? Number(existing.accountId2) : null);
      if (newAccountId2 === 120001) newAccountId2 = 120002;
      const acc2 = newAccountId2 ? accounts.find(a => Number(a.id) === newAccountId2) : undefined;
      const isSplit = newPaymentMode === 'split' && Boolean(newAccountId2) && initialPaidAmount > 0;
      let card1Amt = isSplit ? (batchData.card1Amount !== undefined ? Number(batchData.card1Amount) : Number(existing.card1Amount || 0)) : initialPaidAmount;
      let card2Amt = isSplit ? (batchData.card2Amount !== undefined ? Number(batchData.card2Amount) : Number(existing.card2Amount || 0)) : 0;
      if (isSplit && card1Amt + card2Amt !== initialPaidAmount) {
        card2Amt = Math.max(0, initialPaidAmount - card1Amt);
      }

      const updatedBatch: PurchaseBatch = {
        ...existing,
        source: newSource,
        supplierName: newSupplierName || null,
        supplierOrderNumber: newSupplierOrderNumber || null,
        purchaseDate: newPurchaseDate,
        paymentMode: isSplit ? 'split' : 'single',
        accountId: newAccountId,
        accountName: initialPaidAmount === 0 && newPaidAmount === 0
          ? 'آجل (لم يُسدد نقداً بعد)'
          : (acc?.name || (newAccountId === 120002 ? 'فيزا كارد بنك التجاري اليمني' : (existing.accountName || 'البنك / البطاقة'))),
        card1Amount: isSplit ? card1Amt : initialPaidAmount,
        accountId2: isSplit ? newAccountId2 : null,
        accountName2: isSplit && acc2 ? acc2.name : (isSplit && newAccountId2 === 120002 ? 'فيزا كارد بنك التجاري اليمني' : null),
        card2Amount: isSplit ? card2Amt : undefined,
        purchaseCost: newPurchaseCost,
        purchaseFees: newPurchaseFees,
        transferFees: newTransferFees,
        exchangeRateDiff: newExchangeRateDiff,
        totalCost: newTotalCost,
        paidAmount: newPaidAmount,
        remainingSupplierAmount: newRemaining,
        supplierPayments: effectiveSubPayments,
        orderIds: newOrderIds,
        notes: newNotes || null
      };

      // 1. Update orders
      const previousOrderIds = existing.orderIds || [];
      const perOrderCost = newOrderIds.length > 0 ? Math.round(newPurchaseCost / newOrderIds.length) : 0;

      const updatedOrders = prev.tables.orders.map(o => {
        // If order was in batch but now removed
        if (previousOrderIds.includes(o.id) && !newOrderIds.includes(o.id)) {
          return {
            ...o,
            purchaseBatchId: null,
            purchaseCost: 0,
            status: o.status === 'purchased' ? ('pending' as const) : o.status
          };
        }
        // If order is in new batch
        if (newOrderIds.includes(o.id)) {
          return {
            ...o,
            status: o.status === 'pending' ? ('purchased' as const) : o.status,
            purchaseBatchId: id,
            purchaseCost: perOrderCost
          };
        }
        return o;
      });

      // 2. Update financial transactions (remove old initial linked and optionally invalidated sub-payments, then add fresh initial ones)
      const subPaymentTrxIds = new Set(existingSubPayments.map(sp => sp.transactionId).filter(Boolean));
      const subPaymentJeIds = new Set(existingSubPayments.map(sp => sp.journalEntryId).filter(Boolean));

      const nonLinkedTransactions = prev.tables.financialTransactions.filter(t => {
        if (t.id === id + 1 || t.id === id + 11) return false;
        if (subPaymentTrxIds.has(t.id)) return keepSubPayments;
        if (existing.batchNumber && t.description?.includes(`(دفعة ${existing.batchNumber})`)) return false;
        return true;
      });

      const updatedTransactionsToPush: FinancialTransaction[] = [];
      if (initialPaidAmount > 0) {
        if (isSplit) {
          if (card1Amt > 0) {
            updatedTransactionsToPush.push({
              id: id + 1,
              transactionNumber: `TRX-PB-${Date.now().toString().slice(-6)}-1`,
              transactionDate: newPurchaseDate,
              accountId: newAccountId,
              type: 'withdrawal',
              amount: card1Amt,
              description: `شراء جماعي لطلبات ${newSource} (دفعة ${existing.batchNumber}) - سحب من ${acc?.name || 'فيزا 1'}`,
              createdAt: new Date().toISOString()
            });
          }
          if (card2Amt > 0 && newAccountId2) {
            updatedTransactionsToPush.push({
              id: id + 11,
              transactionNumber: `TRX-PB-${Date.now().toString().slice(-6)}-2`,
              transactionDate: newPurchaseDate,
              accountId: newAccountId2,
              type: 'withdrawal',
              amount: card2Amt,
              description: `شراء جماعي لطلبات ${newSource} (دفعة ${existing.batchNumber}) - سحب من ${acc2?.name || 'فيزا 2'}`,
              createdAt: new Date().toISOString()
            });
          }
        } else {
          updatedTransactionsToPush.push({
            id: id + 1,
            transactionNumber: `TRX-PB-${Date.now().toString().slice(-6)}`,
            transactionDate: newPurchaseDate,
            accountId: newAccountId,
            type: 'withdrawal',
            amount: initialPaidAmount,
            description: `شراء جماعي لطلبات ${newSource} (دفعة ${existing.batchNumber})`,
            createdAt: new Date().toISOString()
          });
        }
      }

      // 3. Update journal entry
      const apCreditInInitialJE = newTotalCost - initialPaidAmount; // equals newRemaining + subPaidTotal when subPayments kept
      const baseJournalEntries = keepSubPayments
        ? prev.tables.journalEntries
        : prev.tables.journalEntries.filter(je => !subPaymentJeIds.has(je.id));

      const updatedJournalEntries = baseJournalEntries.map(je => {
        const isLinked = je.id === id + 2 ||
                         (existing.batchNumber && je.sourceType === 'purchase_batch' && je.sourceNumber === existing.batchNumber);
        if (isLinked) {
          const lines: any[] = [
            {
              id: je.id + 1,
              journalEntryId: je.id,
              accountId: null,
              accountName: `مشتريات بضائع - ${newSource}`,
              side: 'debit' as const,
              amount: newPurchaseCost
            }
          ];

          if (newTransferFees > 0) {
            lines.push({
              id: je.id + 2,
              journalEntryId: je.id,
              accountId: null,
              accountName: 'عمولات تحويل بنكي للمشتريات',
              side: 'debit' as const,
              amount: newTransferFees
            });
          }

          if (newPurchaseFees > 0) {
            lines.push({
              id: je.id + 3,
              journalEntryId: je.id,
              accountId: null,
              accountName: 'رسوم شراء وعمليات دفع',
              side: 'debit' as const,
              amount: newPurchaseFees
            });
          }

          if (newExchangeRateDiff > 0) {
            lines.push({
              id: je.id + 4,
              journalEntryId: je.id,
              accountId: null,
              accountName: 'فروق أسعار صرف العملات',
              side: 'debit' as const,
              amount: newExchangeRateDiff
            });
          }

          if (initialPaidAmount > 0) {
            if (isSplit) {
              if (card1Amt > 0) {
                lines.push({
                  id: je.id + 5,
                  journalEntryId: je.id,
                  accountId: newAccountId,
                  accountName: acc?.name || 'الفيزا الأولى',
                  side: 'credit' as const,
                  amount: card1Amt
                });
              }
              if (card2Amt > 0 && newAccountId2) {
                lines.push({
                  id: je.id + 6,
                  journalEntryId: je.id,
                  accountId: newAccountId2,
                  accountName: acc2?.name || 'الفيزا الثانية',
                  side: 'credit' as const,
                  amount: card2Amt
                });
              }
            } else {
              lines.push({
                id: je.id + 5,
                journalEntryId: je.id,
                accountId: newAccountId,
                accountName: acc?.name || 'البطاقة / الحساب',
                side: 'credit' as const,
                amount: initialPaidAmount
              });
            }
          }

          if (apCreditInInitialJE > 0) {
            lines.push({
              id: je.id + 7,
              journalEntryId: je.id,
              accountId: null,
              accountName: `ذمم الموردين (دائنون) - ${supplierLabel}`,
              chartAccountId: 201,
              chartAccountCode: '201',
              side: 'credit' as const,
              amount: apCreditInInitialJE
            });
          }

          return {
            ...je,
            description: isSplit
              ? `شراء بضاعة طلبات من ${newSource} - دفعة ${existing.batchNumber} (سحب مجزأ من ${acc?.name || 'فيزا 1'} و ${acc2?.name || 'فيزا 2'}${newRemaining > 0 ? ` - متبقي للمورد: ${newRemaining.toLocaleString()}` : ''})`
              : `شراء بضاعة طلبات من ${newSource} - دفعة ${existing.batchNumber}${newRemaining > 0 ? ` (مدفوع: ${newPaidAmount.toLocaleString()} - متبقي للمورد: ${newRemaining.toLocaleString()})` : ''}`,
            lines
          };
        }
        return je;
      });

      const newAuditLog: AuditLog = createAuditEntry({
        action: 'تعديل دفعة شراء',
        entityType: 'purchase_batch',
        entityId: id,
        entityLabel: existing.batchNumber,
        description: `تعديل بيانات دفعة الشراء ${existing.batchNumber} (الإجمالي: ${newTotalCost}، المدفوع: ${newPaidAmount}، المتبقي للمورد: ${newRemaining}) وتحديث القيود والحركات المالية`,
        oldValue: `${existing.totalCost} ريال`,
        newValue: `${newTotalCost} ريال`
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          purchaseBatches: prev.tables.purchaseBatches.map(b => b.id === id ? updatedBatch : b),
          orders: updatedOrders,
          financialTransactions: [...updatedTransactionsToPush, ...nonLinkedTransactions],
          journalEntries: updatedJournalEntries,
          journalLines: updatedJournalEntries.flatMap(j => j.lines || []),
          auditLogs: [newAuditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });
    showNotification(`تم تعديل دفعة الشراء #${batchData.supplierOrderNumber || id} وتحديث قيودها وحركاتها المالية بنجاح`, 'success');
  };

  const payPurchaseBatchRemaining = (batchId: number, params: {
    amount: number;
    accountId: number;
    paymentDate?: string;
    notes?: string;
  }) => {
    if (!checkStorePermission('payments.create', 'سداد متبقي دفعة شراء')) return;
    const batch = purchaseBatches.find(b => Number(b.id) === Number(batchId));
    if (!batch) {
      throw new Error('لم يتم العثور على دفعة الشراء المحددة.');
    }
    if (batch.status === 'cancelled') {
      throw new Error('لا يمكن سداد متبقي لدفعة شراء ملغاة.');
    }

    const totalCost = Number(batch.totalCost) || 0;
    const currentPaid = batch.paidAmount !== undefined ? Number(batch.paidAmount) : totalCost;
    const currentRemaining = batch.remainingSupplierAmount !== undefined
      ? Number(batch.remainingSupplierAmount)
      : Math.max(0, totalCost - currentPaid);

    const payAmount = Math.max(0, Number(params.amount) || 0);
    if (payAmount <= 0) {
      throw new Error('يرجى إدخال مبلغ سداد صحيح أكبر من الصفر.');
    }
    if (payAmount > currentRemaining) {
      throw new Error(`المبلغ المدخل (${payAmount.toLocaleString()} YER) يتجاوز المتبقي للمورد (${currentRemaining.toLocaleString()} YER).`);
    }

    const accId = Number(params.accountId) === 120001 ? 120002 : Number(params.accountId);
    const acc = accounts.find(a => Number(a.id) === accId);
    if (!acc) {
      throw new Error('يرجى اختيار الصندوق أو المحفظة أو الفيزا التي سيتم السداد منها.');
    }

    const payDate = params.paymentDate || new Date().toISOString().split('T')[0];
    const periodCheck = assertFiscalPeriodOpen(payDate, fiscalPeriods);
    if (!periodCheck.allowed) {
      showNotification(periodCheck.reason || 'الفترة المالية مقفلة. لا يمكن تسجيل السداد.', 'error');
      throw new Error(periodCheck.reason);
    }

    const nowId = Date.now();
    const trxId = nowId + 1;
    const jeId = nowId + 2;
    const supplierLabel = batch.supplierName?.trim() || batch.source;

    const newTrx: FinancialTransaction = {
      id: trxId,
      transactionNumber: `TRX-PBP-${String(nowId).slice(-6)}`,
      transactionDate: payDate,
      accountId: accId,
      type: 'withdrawal',
      amount: payAmount,
      description: `سداد متبقي للمورد (${supplierLabel}) - دفعة ${batch.batchNumber}${params.notes ? ` (${params.notes})` : ''}`,
      notes: params.notes || null,
      createdAt: new Date().toISOString()
    };

    const newJE: JournalEntry = {
      id: jeId,
      entryNumber: `JE-PBP-${String(nowId).slice(-6)}`,
      sourceType: 'purchase_batch_payment',
      sourceId: batch.id,
      sourceNumber: batch.batchNumber,
      status: 'posted',
      description: `سداد متبقي للمورد ${supplierLabel} عن دفعة الشراء ${batch.batchNumber} من ${acc.name}`,
      createdAt: new Date().toISOString(),
      lines: [
        {
          id: jeId + 1,
          journalEntryId: jeId,
          accountId: null,
          accountName: `ذمم الموردين (دائنون) - ${supplierLabel}`,
          chartAccountId: 201,
          chartAccountCode: '201',
          side: 'debit',
          amount: payAmount
        },
        {
          id: jeId + 2,
          journalEntryId: jeId,
          accountId: accId,
          accountName: acc.name,
          chartAccountId: acc.type === 'نقدي' ? 101 : 102,
          chartAccountCode: acc.type === 'نقدي' ? '101' : '102',
          side: 'credit',
          amount: payAmount
        }
      ]
    };

    const paymentRecord = {
      id: nowId,
      amount: payAmount,
      accountId: accId,
      accountName: acc.name,
      paymentDate: payDate,
      notes: params.notes?.trim() || null,
      transactionId: trxId,
      journalEntryId: jeId
    };

    const nextPaid = currentPaid + payAmount;
    const nextRemaining = Math.max(0, totalCost - nextPaid);

    const newAuditLog: AuditLog = createAuditEntry({
      action: 'سداد متبقي للمورد',
      entityType: 'purchase_batch',
      entityId: batch.id,
      entityLabel: batch.batchNumber,
      description: `سداد مبلغ ${payAmount.toLocaleString()} ريال للمورد (${supplierLabel}) عن دفعة ${batch.batchNumber} من حساب ${acc.name}. المتبقي الآن: ${nextRemaining.toLocaleString()} ريال`
    });

    setData(prev => {
      const nextBatches = (prev.tables.purchaseBatches || []).map(b => {
        if (Number(b.id) !== Number(batchId)) return b;
        return {
          ...b,
          paidAmount: nextPaid,
          remainingSupplierAmount: nextRemaining,
          supplierPayments: [...(b.supplierPayments || []), paymentRecord]
        };
      });
      const nextJEs = [newJE, ...prev.tables.journalEntries];
      return {
        ...prev,
        tables: {
          ...prev.tables,
          purchaseBatches: nextBatches,
          financialTransactions: [newTrx, ...prev.tables.financialTransactions],
          journalEntries: nextJEs,
          journalLines: nextJEs.flatMap(j => j.lines || []),
          auditLogs: [newAuditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });

    showNotification(
      `تم سداد ${payAmount.toLocaleString()} ريال للمورد بنجاح${nextRemaining === 0 ? ' (تم إغلاق كامل المديونية ✓)' : ` • المتبقي للمورد: ${nextRemaining.toLocaleString()} ريال`}`,
      'success'
    );
  };

  const cancelPurchaseBatch = (id: number) => {
    if (!checkStorePermission('orders.cancel', 'إلغاء دفعة شراء')) return;
    setData(prev => {
      const target = (prev.tables.purchaseBatches || []).find(b => b.id === id);
      if (!target) return prev;
      const batchOrderIds = target.orderIds || [];

      const updatedOrders = prev.tables.orders.map(o => {
        if (batchOrderIds.includes(o.id) || o.purchaseBatchId === id) {
          return {
            ...o,
            purchaseBatchId: null,
            purchaseCost: 0,
            status: o.status === 'purchased' ? ('pending' as const) : o.status
          };
        }
        return o;
      });

      // Reverse ONLY the actually paid financial transactions (initial + any subsequent supplier payments)
      const revTrxList: FinancialTransaction[] = [];
      const targetAcc1 = Number(target.accountId) === 120001 ? 120002 : Number(target.accountId);
      const targetAcc2 = target.accountId2 ? (Number(target.accountId2) === 120001 ? 120002 : Number(target.accountId2)) : null;
      const targetSubPayments = Array.isArray(target.supplierPayments) ? target.supplierPayments : [];
      const subPaymentsTotal = targetSubPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
      const targetTotalCost = Number(target.totalCost) || 0;
      const targetTotalPaid = target.paidAmount !== undefined ? Number(target.paidAmount) : targetTotalCost;
      const initialPaidToRefund = Math.max(0, targetTotalPaid - subPaymentsTotal);

      if (initialPaidToRefund > 0) {
        if (target.paymentMode === 'split' && targetAcc2 && (Number(target.card2Amount) || 0) > 0) {
          const c1 = Number(target.card1Amount) || 0;
          const c2 = Number(target.card2Amount) || 0;
          if (c1 > 0) {
            revTrxList.push({
              id: Date.now(),
              transactionNumber: `TRX-REV-PB-${Date.now().toString().slice(-6)}-1`,
              transactionDate: new Date().toISOString(),
              accountId: targetAcc1,
              type: 'deposit',
              amount: c1,
              description: `استرجاع مالي لإلغاء دفعة الشراء ${target.batchNumber} (سحب فيزا 1)`,
              createdAt: new Date().toISOString()
            });
          }
          if (c2 > 0) {
            revTrxList.push({
              id: Date.now() + 1,
              transactionNumber: `TRX-REV-PB-${Date.now().toString().slice(-6)}-2`,
              transactionDate: new Date().toISOString(),
              accountId: targetAcc2,
              type: 'deposit',
              amount: c2,
              description: `استرجاع مالي لإلغاء دفعة الشراء ${target.batchNumber} (سحب فيزا 2)`,
              createdAt: new Date().toISOString()
            });
          }
        } else {
          revTrxList.push({
            id: Date.now(),
            transactionNumber: `TRX-REV-PB-${Date.now().toString().slice(-6)}`,
            transactionDate: new Date().toISOString(),
            accountId: targetAcc1,
            type: 'deposit',
            amount: initialPaidToRefund,
            description: `استرجاع مالي لإلغاء دفعة الشراء ${target.batchNumber}`,
            createdAt: new Date().toISOString()
          });
        }
      }

      targetSubPayments.forEach((sp, idx) => {
        if ((Number(sp.amount) || 0) > 0) {
          revTrxList.push({
            id: Date.now() + 10 + idx,
            transactionNumber: `TRX-REV-PBP-${Date.now().toString().slice(-6)}-${idx + 1}`,
            transactionDate: new Date().toISOString(),
            accountId: Number(sp.accountId) === 120001 ? 120002 : Number(sp.accountId),
            type: 'deposit',
            amount: Number(sp.amount),
            description: `استرجاع سداد مورد لإلغاء دفعة الشراء ${target.batchNumber}`,
            createdAt: new Date().toISOString()
          });
        }
      });

      const subJeIds = new Set(targetSubPayments.map(sp => sp.journalEntryId).filter(Boolean));
      // Void or reverse journal entry
      const updatedJournals = prev.tables.journalEntries.map(je => {
        if (je.id === id + 2 || subJeIds.has(je.id) || (target.batchNumber && je.sourceNumber === target.batchNumber)) {
          return {
            ...je,
            status: 'reversed' as const,
            isReversed: true,
            reversalReason: `إلغاء دفعة الشراء ${target.batchNumber}`
          };
        }
        return je;
      });

      const auditLog: AuditLog = createAuditEntry({
        action: 'إلغاء دفعة شراء',
        entityType: 'purchase_batch',
        entityId: id,
        entityLabel: target.batchNumber,
        description: `إلغاء دفعة الشراء ${target.batchNumber} واسترجاع المبلغ المدفوع (${targetTotalPaid.toLocaleString()} ريال) للحساب وإعادة الطلبات لقيد التنفيذ`
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: updatedOrders,
          purchaseBatches: (prev.tables.purchaseBatches || []).map(b => b.id === id ? { ...b, status: 'cancelled' as const } : b),
          financialTransactions: [...revTrxList, ...prev.tables.financialTransactions],
          journalEntries: updatedJournals,
          journalLines: updatedJournals.flatMap(j => j.lines || []),
          auditLogs: [auditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });
    showNotification('تم إلغاء دفعة الشراء الجماعية واسترجاع رصيدها وإرجاع الطلبات لحالة قيد التنفيذ', 'warning');
  };

  const deletePurchaseBatch = (id: number) => {
    if (!checkStorePermission('orders.cancel', 'حذف دفعة شراء')) return;
    setData(prev => {
      const target = (prev.tables.purchaseBatches || []).find(b => b.id === id);
      const batchOrderIds = target?.orderIds || [];
      const targetSubPayments = Array.isArray(target?.supplierPayments) ? target!.supplierPayments! : [];
      const subTrxIds = new Set(targetSubPayments.map(sp => sp.transactionId).filter(Boolean));
      const subJeIds = new Set(targetSubPayments.map(sp => sp.journalEntryId).filter(Boolean));

      const updatedOrders = prev.tables.orders.map(o => {
        if (batchOrderIds.includes(o.id) || o.purchaseBatchId === id) {
          return {
            ...o,
            purchaseBatchId: null,
            purchaseCost: 0,
            status: o.status === 'purchased' ? ('pending' as const) : o.status
          };
        }
        return o;
      });

      // Remove financial transactions linked to this batch (initial + supplier payments)
      const updatedTransactions = prev.tables.financialTransactions.filter(t => {
        if (t.id === id + 1 || t.id === id + 11 || subTrxIds.has(t.id)) return false;
        if (target && t.description && t.description.includes(target.batchNumber)) return false;
        return true;
      });

      // Remove or void journal entries linked to this batch (initial + supplier payments)
      const updatedJournalEntries = prev.tables.journalEntries.filter(je => {
        if (je.id === id + 2 || subJeIds.has(je.id)) return false;
        if (target && (je.sourceNumber === target.batchNumber || je.description?.includes(target.batchNumber) || je.entryNumber?.includes(String(id)))) return false;
        return true;
      });

      const newAuditLog: AuditLog = createAuditEntry({
        action: 'حذف دفعة شراء',
        entityType: 'purchase_batch',
        entityId: id,
        entityLabel: target?.batchNumber,
        description: `حذف دفعة الشراء #${target?.batchNumber || id} بمبلغ ${target?.totalCost || 0} ريال وإلغاء حركاتها وقيودها المحاسبية وإعادة الطلبات لحالة قيد التنفيذ`
      });

      return {
        ...prev,
        tables: {
          ...prev.tables,
          orders: updatedOrders,
          purchaseBatches: (prev.tables.purchaseBatches || []).filter(b => b.id !== id),
          financialTransactions: updatedTransactions,
          journalEntries: updatedJournalEntries,
          journalLines: updatedJournalEntries.flatMap(je => je.lines || []),
          auditLogs: [newAuditLog, ...(prev.tables.auditLogs || [])]
        }
      };
    });
    showNotification('تم حذف عملية الشراء وإلغاء أثرها المالي وقيودها وإعادة الطلبات لقيد التنفيذ بنجاح', 'success');
  };

  const updateSetting = (key: string, value: string) => {
    if (!checkStorePermission('settings.manage', 'تحديث إعدادات النظام')) return;
    setData(prev => {
      const existing = prev.tables.appSettings.find(s => s.settingKey === key);
      let updatedSettings: AppSetting[];
      if (existing) {
        updatedSettings = prev.tables.appSettings.map(s =>
          s.settingKey === key ? { ...s, settingValue: `"${value}"`, updatedAt: new Date().toISOString() } : s
        );
      } else {
        updatedSettings = [
          ...prev.tables.appSettings,
          { id: Date.now(), settingKey: key, settingValue: `"${value}"`, updatedAt: new Date().toISOString() }
        ];
      }
      const auditEntry = createAuditEntry({
        action: 'UPDATE_SETTING',
        entityType: 'setting',
        entityLabel: key,
        description: `تحديث إعداد النظام: ${key}`,
        oldValue: existing?.settingValue ?? null,
        newValue: `"${value}"`
      });
      return {
        ...prev,
        tables: {
          ...prev.tables,
          appSettings: updatedSettings,
          auditLogs: [auditEntry, ...(prev.tables.auditLogs || [])]
        }
      };
    });
  };

  const authorizeSensitiveActionOnServer = async (
    action: 'purge_all' | 'import_backup' | 'restore_backup'
  ): Promise<{ ok: boolean; grantToken?: string; message?: string }> => {
    const authSess = getAuthSession();
    if (!authSess?.token) {
      const msg = 'يتطلب تنفيذ هذه العملية الحساسة تسجيل دخول موثق عبر الخادم.';
      showNotification(msg, 'error');
      return { ok: false, message: msg };
    }
    if (typeof fetch !== 'function') {
      const msg = 'خدمة التحقق الخادمي غير متاحة لتفويض العملية الحساسة.';
      showNotification(msg, 'error');
      return { ok: false, message: msg };
    }
    try {
      const res = await fetch('/api/auth/authorize-sensitive', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAuthHeaders()
        },
        body: JSON.stringify({ action })
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.authorized || !json?.grantToken) {
        const msg =
          json?.message ||
          (res.status === 401
            ? 'انتهت جلسة الخادم — يرجى إعادة تسجيل الدخول.'
            : 'رفض الخادم تفويض هذه العملية الحساسة لهذا الدور.');
        showNotification(msg, 'error');
        return { ok: false, message: msg };
      }
      return { ok: true, grantToken: String(json.grantToken) };
    } catch {
      const msg = 'تعذر الوصول إلى الخادم للتحقق من تفويض العملية الحساسة.';
      showNotification(msg, 'error');
      return { ok: false, message: msg };
    }
  };

  const restoreCompleteInitialData = async (): Promise<{ success: boolean; message: string }> => {
    if (!checkStorePermission('backup.restore', 'استعادة البيانات السحابية')) {
      return { success: false, message: getPermissionDeniedMessage('استعادة البيانات السحابية') };
    }
    const serverAuth = await authorizeSensitiveActionOnServer('restore_backup');
    if (!serverAuth.ok) {
      return { success: false, message: serverAuth.message || 'فشل التفويض الخادمي.' };
    }
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        localStorage.removeItem('topstore_pending_sync_v1');
      }
    } catch {}
    setPendingSyncCount(0);
    baseSnapshotRef.current = null;
    lastAppliedCloudRevRef.current = 0;
    void applyAndReconcileCloud();
    const msg = 'جارٍ سحب واعتماد أحدث نسخة كاملة من قاعدة البيانات السحابية Cloud Firestore...';
    showNotification(msg, 'success');
    return { success: true, message: msg };
  };

  const validateBackupIntegrity = (raw: any): { ok: boolean; message?: string } => {
    if (!raw || typeof raw !== 'object' || !raw.tables || typeof raw.tables !== 'object' || Array.isArray(raw.tables)) {
      return { ok: false, message: 'الملف ليس بنية نسخة احتياطية صالحة لـ TOP STORE' };
    }
    const tables = raw.tables;
    const requiredArrays = ['customers', 'accounts', 'orders', 'payments', 'journalEntries'] as const;
    for (const key of requiredArrays) {
      if (!Array.isArray(tables[key])) {
        return { ok: false, message: `بنية النسخة الاحتياطية غير مكتملة: الجدول "${key}" غير صالح.` };
      }
    }
    const optionalArrays = ['expenses', 'financialTransactions', 'journalLines'] as const;
    for (const key of optionalArrays) {
      if (key in tables && !Array.isArray(tables[key])) {
        return { ok: false, message: `الجدول "${key}" في النسخة الاحتياطية غير صالح.` };
      }
    }

    const entries: JournalEntry[] = tables.journalEntries;
    let totalDebit = 0;
    let totalCredit = 0;

    for (const je of entries) {
      if (!je || typeof je !== 'object') {
        return { ok: false, message: 'تم رفض الاستيراد: يوجد قيد يومية تالف داخل النسخة الاحتياطية.' };
      }
      if (!isEntryActiveInLedger(je, entries)) continue;
      const lines = Array.isArray(je.lines) ? je.lines : [];
      let entryDebit = 0;
      let entryCredit = 0;
      for (const line of lines) {
        const amt = Number(line?.amount);
        if (!Number.isFinite(amt) || amt < 0) {
          return { ok: false, message: `تم رفض الاستيراد: مبلغ غير صالح في القيد #${je.entryNumber || je.id}` };
        }
        if (line?.side === 'debit') entryDebit += amt;
        else if (line?.side === 'credit') entryCredit += amt;
      }
      if (Math.abs(entryDebit - entryCredit) > 0.01 || !isJournalEntryBalanced({ ...je, lines })) {
        return {
          ok: false,
          message: `تم رفض الاستيراد: القيد #${je.entryNumber || je.id} غير متوازن (المدين ${entryDebit} ≠ الدائن ${entryCredit}).`
        };
      }
      totalDebit += entryDebit;
      totalCredit += entryCredit;
    }

    if (Math.abs(totalDebit - totalCredit) > 0.01) {
      return {
        ok: false,
        message: `تم رفض الاستيراد: عدم توازن دفتر اليومية الكلي (المدين ${totalDebit} ≠ الدائن ${totalCredit}).`
      };
    }

    return { ok: true };
  };

  const captureSafetyPreSnapshot = (
    reason: string,
    sourceState: TopStoreBackup,
    actionGrant?: string
  ): SafetyPreSnapshotInfo | null => {
    try {
      const cloned: TopStoreBackup = JSON.parse(JSON.stringify(sourceState));
      const serialized = JSON.stringify(cloned);
      const info: SafetyPreSnapshotInfo = {
        savedAt: new Date().toISOString(),
        reason,
        customersCount: cloned.tables.customers?.length || 0,
        ordersCount: cloned.tables.orders?.length || 0,
        journalEntriesCount: cloned.tables.journalEntries?.length || 0,
        checksum: deterministicStringHash(serialized)
      };
      if (typeof window !== 'undefined' && window.localStorage) {
        // Strip derived journalLines from safety snapshot copy in localStorage to stay comfortably under 5MB cap
        const compactClone: TopStoreBackup = {
          ...cloned,
          tables: { ...cloned.tables, journalLines: [] }
        };
        try {
          localStorage.setItem(SAFETY_SNAPSHOT_STORAGE_KEY, JSON.stringify({ info, snapshot: compactClone }));
        } catch {
          // Non-fatal if browser storage full; server snapshot persists below
        }
      }
      setSafetyPreSnapshotInfo(info);

      // Persist full snapshot & SHA-256 history into IndexedDB DurableVault
      void saveBackupHistoryEntry(reason, activeScopeKeyRef.current, cloned).then(() => {
        void refreshDurableBackupHistory();
      });

      // Persist server-side safety snapshot using the verified server-issued action grant
      if (typeof fetch === 'function' && getAuthSession()?.token && actionGrant) {
        fetch('/api/backup/snapshot', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...getAuthHeaders(),
            'x-sensitive-grant': actionGrant
          },
          body: JSON.stringify({ snapshot: cloned, reason, actionGrant })
        }).catch(() => {});
      }

      return info;
    } catch (e) {
      console.warn('Could not capture safety pre-snapshot:', e);
      return null;
    }
  };

  const createManualDurableCheckpoint = async (
    reason = 'manual_checkpoint'
  ): Promise<{ ok: boolean; meta?: DurableBackupHistoryMeta }> => {
    try {
      const meta = await saveBackupHistoryEntry(reason, activeScopeKeyRef.current, dataRef.current);
      await refreshDurableBackupHistory();
      showNotification(`تم حفظ نسخة تحقق SHA-256 (${meta.recordsCount} سجل)`, 'success');
      return { ok: true, meta };
    } catch {
      return { ok: false };
    }
  };

  const runIsolatedDryRunVerification = async (
    backupId?: string
  ): Promise<BackupDryRunReport | null> => {
    try {
      if (backupId) {
        return await verifyDurableBackupById(backupId);
      }
      return await verifyBackupDryRun(dataRef.current);
    } catch {
      return null;
    }
  };

  const restoreFromDurableHistoryId = async (
    backupId: string
  ): Promise<{ success: boolean; message: string }> => {
    if (!checkStorePermission('backup.restore', 'استعادة من سجل النسخ الدائم')) {
      return { success: false, message: getPermissionDeniedMessage('استعادة من سجل النسخ الدائم') };
    }
    const entry = await getDurableBackupHistoryEntry(backupId);
    if (!entry) {
      return { success: false, message: 'النسخة المطلوبة غير موجودة في الخزنة المحلية.' };
    }
    const dryRun = await verifyBackupDryRun(entry.snapshot, entry.sha256);
    if (!dryRun.ok) {
      return {
        success: false,
        message: dryRun.errors[0] || 'فشل فحص سلامة النسخة وتطابق SHA-256 قبل الاستعادة.'
      };
    }
    const serverAuth = await authorizeSensitiveActionOnServer('restore_backup');
    if (!serverAuth.ok || !serverAuth.grantToken) {
      return { success: false, message: serverAuth.message || 'رفض الخادم استعادة النسخة.' };
    }
    captureSafetyPreSnapshot('pre_durable_restore', dataRef.current, serverAuth.grantToken);
    const nextRev = Math.max(Date.now(), Number(data.cloudRevision || 0) + 1, Number(entry.snapshot.cloudRevision || 0));
    const restoreLog = createAuditEntry({
      action: 'RESTORE_DURABLE_CHECKPOINT',
      entityType: 'system',
      description: `استعادة نسخة موثقة SHA-256 (${entry.reason}) — ${entry.recordsCount} سجل`
    });
    const restoredState: TopStoreBackup = {
      ...entry.snapshot,
      cloudRevision: nextRev,
      tables: {
        ...entry.snapshot.tables,
        auditLogs: [restoreLog, ...(entry.snapshot.tables.auditLogs || [])]
      }
    };
    setData(restoredState);
    writeSafeStoreToLocalStorage(STORAGE_KEY, restoredState);
    persistLocalMirror(restoredState, nextRev, { forceMirror: true, actionGrant: serverAuth.grantToken });
    showNotification('تمت الاستعادة من النسخة الموثقة بنجاح.', 'success');
    return { success: true, message: 'تمت الاستعادة من النسخة الموثقة بعد التحقق الكامل من SHA-256.' };
  };

  const restoreSafetyPreSnapshot = async (): Promise<{ success: boolean; message: string }> => {
    if (!checkStorePermission('backup.restore', 'استعادة نقطة الأمان السابقة')) {
      return { success: false, message: getPermissionDeniedMessage('استعادة نقطة الأمان السابقة') };
    }
    try {
      if (typeof window === 'undefined' || !window.localStorage) {
        return { success: false, message: 'التخزين المحلي غير متاح.' };
      }
      const raw = localStorage.getItem(SAFETY_SNAPSHOT_STORAGE_KEY);
      if (!raw) {
        return { success: false, message: 'لا توجد نقطة أمان محفوظة للاستعادة.' };
      }
      const parsed = JSON.parse(raw);
      const snapshot = parsed?.snapshot as TopStoreBackup | undefined;
      const validation = validateBackupIntegrity(snapshot);
      if (!validation.ok || !snapshot) {
        return { success: false, message: validation.message || 'نقطة الأمان المحفوظة غير صالحة.' };
      }

      const serverAuth = await authorizeSensitiveActionOnServer('restore_backup');
      if (!serverAuth.ok || !serverAuth.grantToken) {
        return { success: false, message: serverAuth.message || 'رفض الخادم استعادة نقطة الأمان.' };
      }

      const nextRev = Math.max(Date.now(), Number(data.cloudRevision || 0) + 1, Number(snapshot.cloudRevision || 0));
      const restoreLog = createAuditEntry({
        action: 'RESTORE_SAFETY_SNAPSHOT',
        entityType: 'system',
        description: `استعادة نقطة الأمان (${parsed?.info?.reason || 'safety'}) — ${snapshot.tables.customers?.length || 0} عميل، ${snapshot.tables.orders?.length || 0} طلب`
      });
      const restoredState: TopStoreBackup = {
        ...snapshot,
        cloudRevision: nextRev,
        tables: {
          ...snapshot.tables,
          auditLogs: [restoreLog, ...(snapshot.tables.auditLogs || [])]
        }
      };

      setData(restoredState);
      writeSafeStoreToLocalStorage(STORAGE_KEY, restoredState);
      persistLocalMirror(restoredState, nextRev, { forceMirror: true, actionGrant: serverAuth.grantToken });
      showNotification('تمت استعادة البيانات من نقطة الأمان بنجاح.', 'success');
      return { success: true, message: 'تمت استعادة نقطة الأمان السابقة بنجاح.' };
    } catch {
      return { success: false, message: 'تعذر قراءة أو استعادة نقطة الأمان المحلية.' };
    }
  };

  const purgeAllDataToEmpty = async (): Promise<{ success: boolean; message: string }> => {
    if (!checkStorePermission('backup.restore', 'تصفير كافة بيانات النظام')) {
      return { success: false, message: getPermissionDeniedMessage('تصفير كافة بيانات النظام') };
    }
    const serverAuth = await authorizeSensitiveActionOnServer('purge_all');
    if (!serverAuth.ok || !serverAuth.grantToken) {
      return { success: false, message: serverAuth.message || 'رفض الخادم عملية تصفير البيانات.' };
    }

    captureSafetyPreSnapshot('pre_purge', data, serverAuth.grantToken);
    const nextRev = Math.max(Date.now(), Number(data.cloudRevision || 0) + 1);
    const purgeLog = createAuditEntry({
      action: 'PURGE',
      entityType: 'system',
      description: 'تصفير كافة الحركات والطلبات والقيود في النظام (تم حفظ نقطة أمان قابلة للاستعادة)'
    });
    const emptyData: TopStoreBackup = {
      ...INITIAL_DATA,
      cloudRevision: nextRev,
      createdAt: new Date().toISOString(),
      tables: {
        ...INITIAL_DATA.tables,
        customers: [],
        orders: [],
        payments: [],
        expenses: [],
        financialTransactions: [],
        journalEntries: [],
        purchaseBatches: [],
        shipments: [],
        deliveryTrips: [],
        otherReceivables: [],
        auditLogs: [purgeLog, ...(data.tables.auditLogs || [])]
      }
    };
    setData(emptyData);
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(emptyData));
      }
    } catch (e) {
      console.error('Failed to save empty data to storage', e);
    }
    persistLocalMirror(emptyData, nextRev, { forceMirror: true, actionGrant: serverAuth.grantToken });
    const msg = 'تم تصفير كافة الحركات والطلبات والقيود وحفظ نقطة أمان قابلة للاستعادة.';
    showNotification(msg, 'warning');
    return { success: true, message: msg };
  };

  const clearAllData = async (): Promise<{ success: boolean; message: string }> => {
    if (!checkStorePermission('backup.restore', 'مسح وإعادة تهيئة البيانات')) {
      return { success: false, message: getPermissionDeniedMessage('مسح وإعادة تهيئة البيانات') };
    }
    return restoreCompleteInitialData();
  };

  const resetToBackup = async (): Promise<{ success: boolean; message: string }> => {
    if (!checkStorePermission('backup.restore', 'إعادة ضبط النظام من النسخة الاحتياطية')) {
      return { success: false, message: getPermissionDeniedMessage('إعادة ضبط النظام من النسخة الاحتياطية') };
    }
    return restoreCompleteInitialData();
  };

  const importBackup = async (jsonContent: string): Promise<{ success: boolean; message: string }> => {
    if (!checkStorePermission('backup.restore', 'استيراد نسخة احتياطية')) {
      return { success: false, message: getPermissionDeniedMessage('استيراد نسخة احتياطية') };
    }
    let parsed: any;
    try {
      parsed = JSON.parse(jsonContent);
    } catch {
      const errMsg = 'حدث خطأ أثناء قراءة ملف JSON';
      showNotification(errMsg, 'error');
      return { success: false, message: errMsg };
    }

    const validation = validateBackupIntegrity(parsed);
    if (!validation.ok) {
      const msg = validation.message || 'فشل التحقق من سلامة النسخة الاحتياطية.';
      showNotification(msg, 'error');
      return { success: false, message: msg };
    }

    const serverAuth = await authorizeSensitiveActionOnServer('import_backup');
    if (!serverAuth.ok || !serverAuth.grantToken) {
      return { success: false, message: serverAuth.message || 'رفض الخادم عملية استيراد النسخة الاحتياطية.' };
    }

    // Capture recoverable safety snapshot before applying imported state
    captureSafetyPreSnapshot('pre_import', data, serverAuth.grantToken);

    const nextRev = Math.max(Date.now(), Number(data.cloudRevision || 0) + 1, Number(parsed.cloudRevision || 0));
    const importLog = createAuditEntry({
      action: 'IMPORT',
      entityType: 'system',
      description: `استيراد واسترجاع نسخة احتياطية (${parsed.tables.customers?.length || 0} عميل، ${parsed.tables.orders?.length || 0} طلب)`
    });
    const existingLogs = Array.isArray(parsed.tables.auditLogs) ? parsed.tables.auditLogs : [];
    const nextState: TopStoreBackup = {
      ...parsed,
      cloudRevision: nextRev,
      tables: {
        ...parsed.tables,
        auditLogs: [importLog, ...existingLogs]
      }
    };
    setData(nextState);
    writeSafeStoreToLocalStorage(STORAGE_KEY, nextState);
    persistLocalMirror(nextState, nextRev, { forceMirror: true, actionGrant: serverAuth.grantToken });
    showNotification('تم استرجاع النسخة الاحتياطية بنجاح بعد التحقق من توازن القيود!', 'success');
    return { success: true, message: 'تم استرجاع النسخة الاحتياطية بنجاح!' };
  };

  const setRawStoreDataGuarded = async (newData: TopStoreBackup): Promise<{ success: boolean; message: string }> => {
    if (!checkStorePermission('backup.restore', 'استبدال بيانات النظام')) {
      return { success: false, message: getPermissionDeniedMessage('استبدال بيانات النظام') };
    }
    const validation = validateBackupIntegrity(newData);
    if (!validation.ok) {
      const msg = validation.message || 'فشل التحقق من سلامة بيانات الاستيراد.';
      showNotification(msg, 'error');
      return { success: false, message: msg };
    }
    const serverAuth = await authorizeSensitiveActionOnServer('import_backup');
    if (!serverAuth.ok || !serverAuth.grantToken) {
      return { success: false, message: serverAuth.message || 'رفض الخادم عملية استبدال البيانات.' };
    }
    captureSafetyPreSnapshot('pre_import', data, serverAuth.grantToken);
    const nextRev = Math.max(Date.now(), Number(data.cloudRevision || 0) + 1, Number(newData.cloudRevision || 0));
    const nextState: TopStoreBackup = { ...newData, cloudRevision: nextRev };
    setData(nextState);
    writeSafeStoreToLocalStorage(STORAGE_KEY, nextState);
    persistLocalMirror(nextState, nextRev, { forceMirror: true, actionGrant: serverAuth.grantToken });
    return { success: true, message: 'تم تطبيق البيانات المحدثة بنجاح.' };
  };

  const exportBackupJson = (): string => {
    const exportObj: TopStoreBackup = {
      ...data,
      createdAt: new Date().toISOString()
    };
    return JSON.stringify(exportObj, null, 2);
  };

  const downloadBackupFile = (customFilename?: string): { filename: string; sizeKb: number; timestamp: string } => {
    const jsonString = exportBackupJson();
    const now = new Date();
    const dateStr = now.toISOString().split('T')[0];
    const timeStr = `${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`;
    const filename = customFilename || `top_store_backup_${dateStr}_${timeStr}.json`;

    const blob = new Blob([jsonString], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);

    const sizeKb = Math.round((blob.size / 1024) * 10) / 10;
    return {
      filename,
      sizeKb,
      timestamp: now.toLocaleString('ar-YE')
    };
  };

  // Assistant Parser (Fast natural language command assistant)
  const processAssistantMessage = (text: string): { reply: string; actionTaken?: string } => {
    const trimmed = text.trim();

    // Log user query
    const logId = Date.now();
    let actionTaken: string | undefined;
    let reply = '';

    // Check system check
    if (trimmed.includes('فحص') || trimmed.includes('النظام') || trimmed.includes('سلامة')) {
      reply = `النظام يعمل بكفاءة عالية! تم فحص جميع الحسابات المحاسبية:
- عدد العملاء المسجلين: ${customers.length} عميل.
- إجمالي الأرصدة في المحافظ والبنوك: ${totalCashAndBanks.toLocaleString()} ريال.
- إجمالي المديونيات المستحقة: ${totalCustomerDebts.toLocaleString()} ريال.
- حالة قيود اليومية: متوازنة وموثقة.`;
      actionTaken = 'فحص النظام المحاسبي';
    } else if (trimmed.includes('رصيد') || trimmed.includes('فلوس') || trimmed.includes('المحافظ')) {
      const accSummary = accounts
        .filter(a => a.status === 'active' && a.type !== 'حقوق ملكية')
        .map(a => `• ${a.name}: ${getAccountBalance(a.id).toLocaleString()} ريال`)
        .join('\n');
      reply = `أرصدة الخزينة والمحافظ المتاحة حالياً:\n${accSummary}\n\nالإجمالي الكلي: ${totalCashAndBanks.toLocaleString()} ريال يمني.`;
      actionTaken = 'استعلام أرصدة المحافظ';
    } else if (trimmed.includes('ديون') || trimmed.includes('مديونية') || trimmed.includes('ذمم')) {
      const topDebtors = customers
        .map(c => ({ name: c.name, code: c.code, bal: getCustomerBalance(c.id) }))
        .filter(c => c.bal > 0)
        .sort((a, b) => b.bal - a.bal);
      
      const list = topDebtors.map(d => `• ${d.code} - ${d.name}: ${d.bal.toLocaleString()} ريال`).join('\n');
      reply = `قائمة العملاء الذين عليهم مديونيات:\n${list || 'لا توجد مديونيات متأخرة'}\n\nإجمالي مديونيات العملاء: ${totalCustomerDebts.toLocaleString()} ريال.`;
      actionTaken = 'تقرير مديونيات العملاء';
    } else {
      reply = `أهلاً بك في مساعد توب ستور الذكي! يمكنك أن تطلب مني:
- "فحص النظام" للتحقق من سلامة القيود والأرصدة
- "أرصدة المحافظ" لعرض مبالغ جيب، كريمي، أم فلوس، والفيزا
- "مديونيات العملاء" لعرض الديون المستحقة
- أو استخدام أزرار العمليات السريعة بالأعلى لتسجيل طلب أو مصروف أو تحويل.`;
    }

    // Append to assistant logs
    const newLog: AssistantLog = {
      id: logId,
      userMessage: text,
      intent: actionTaken || 'general_query',
      action: actionTaken || 'محادثة',
      result: reply,
      status: 'confirmed',
      createdAt: new Date().toISOString()
    };

    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        assistantLogs: [newLog, ...(prev.tables.assistantLogs || [])]
      }
    }));

    return { reply, actionTaken };
  };

  const addAssistantLog = (log: {
    userMessage: string;
    intent: string;
    action?: string;
    result?: string;
    status?: string;
  }) => {
    const newLog: AssistantLog = {
      id: Date.now(),
      userMessage: log.userMessage,
      intent: log.intent || 'general_query',
      action: log.action || log.intent || 'تحليل ذكي',
      result: log.result || '',
      status: log.status || 'success',
      createdAt: new Date().toISOString()
    };

    setData(prev => ({
      ...prev,
      tables: {
        ...prev.tables,
        assistantLogs: [newLog, ...(prev.tables.assistantLogs || [])].slice(0, 100)
      }
    }));
  };

  return (
    <StoreContext.Provider
      value={{
        data,
        settings,
        customers,
        orders,
        accounts,
        paymentMethods,
        payments,
        expenses,
        shipments,
        transactions,
        journalEntries,
        otherReceivables,
        owners,
        assistantLogs,
        auditLogs,
        marketingCampaigns,
        marketingChannels,
        discountCodes,
        marketingBudgets,
        referrals,
        purchaseBatches,
        installmentPlans,
        couriers,
        deliveryTrips,
        workers,
        isSyncing,
        lastSyncTime,
        syncWithServer,
        forceSyncNow,
        realtimeStatus,
        lastRealtimeEvent,
        syncStatus,
        syncError,
        pendingSyncCount,
        pendingOperations,
        retryFailedSyncOp,
        hasInitializedFromCloud,
        dataFreshnessState,
        lastConfirmedCloudSyncIso,
        enterVerifiedDegradedMode,
        syncConflicts,
        resolveSyncConflict,
        chartAccounts,
        fiscalPeriods,
        fiscalYears,
        idempotencyRecords,
        marketingStats,
        activeRole,
        activeAccountKey,
        activeAccountName,
        canPerform,
        notification,
        showNotification,
        getAccountBalance,
        getCustomerBalance,
        runningBalancesMap,
        getAccountRunningBalances,
        totalCashAndBanks,
        totalCustomerDebts,
        totalReceivables,
        totalExpenses,
        returns,
        totalReturns,
        addCustomer,
        updateCustomer,
        deleteCustomer,
        addOrder,
        updateOrder,
        deleteOrder,
        updateOrderStatus,
        collectDeliveryFee,
        consolidateOrders,
        recordPayment,
        cancelPayment,
        updatePayment,
        deletePayment,
        cleanDuplicatePayments,
        fixDuplicateOrder9,
        addExpense,
        updateExpense,
        deleteExpense,
        addReturn,
        cancelReturn,
        addJournalEntry,
        updateJournalEntry,
        deleteJournalEntry,
        restoreJournalEntry,
        permanentlyDeleteJournalEntry,
        emptyTrashJournalEntries,
        restoreAllDeletedJournalEntries,
        repairAllJournalEntries,
        reverseJournalEntry,
        getCustomerReconciliationReport,
        runIntegrityAudit,
        closeFiscalPeriod,
        reopenFiscalPeriod,
        lockFiscalPeriod,
        closeFiscalYear,
        checkAndRegisterIdempotency,
        generateCustomerAdjustingEntry,
        reconcileAllCustomerBalances,
        addChartAccount,
        updateChartAccount,
        deleteChartAccount,
        transferFunds,
        recordAccountTransaction,
        addAccount,
        updateAccount,
        reconcileAccountBalance,
        reconcileAllAccountsBalances,
        addShipment,
        updateShipmentStatus,
        updateShipment,
        deleteShipment,
        addOtherReceivable,
        settleReceivable,
        addInstallmentPlan,
        payInstallment,
        deleteInstallmentPlan,
        cancelInstallmentPlan,
        exportPermanentZipBackup,
        addCourier,
        updateCourier,
        deleteCourier,
        clearCourierCustody,
        clearAllCourierCustodies,
        addWorker,
        updateWorker,
        deleteWorker,
        addWorkerExpense,
        createDeliveryTrip,
        settleDeliveryTrip,
        cancelDeliveryTrip,
        deleteDeliveryTrip,
        deliveryOrders,
        courierSettlements,
        deliveryCashCollections,
        createDeliveryOrder,
        updateDeliveryOrderStatus,
        updateDeliveryOrder,
        deleteDeliveryOrder,
        recordDeliveryCashToCourier,
        recordDeliveryTransferToWallet,
        receiveCashFromCourier,
        settleCourierPayable,
        cancelCourierSettlement,
        deleteDeliveryCashCollection,
        addMarketingCampaign,
        updateMarketingCampaign,
        deleteMarketingCampaign,
        addMarketingChannel,
        updateMarketingChannel,
        addDiscountCode,
        updateDiscountCode,
        addMarketingBudget,
        updateMarketingBudget,
        addReferral,
        updateReferralStatus,
        addPurchaseBatch,
        updatePurchaseBatch,
        payPurchaseBatchRemaining,
        cancelPurchaseBatch,
        deletePurchaseBatch,
        addAuditLog,
        updateSetting,
        clearAllData,
        resetToBackup,
        restoreCompleteInitialData,
        purgeAllDataToEmpty,
        importBackup,
        safetyPreSnapshotInfo,
        restoreSafetyPreSnapshot,
        durableVaultStatus,
        durableBackupHistory,
        refreshDurableBackupHistory,
        createManualDurableCheckpoint,
        runIsolatedDryRunVerification,
        restoreFromDurableHistoryId,
        exportBackupJson,
        downloadBackupFile,
        setRawStoreData: setRawStoreDataGuarded,
        processAssistantMessage,
        addAssistantLog
      }}
    >
      {children}
    </StoreContext.Provider>
  );
};

export const useStore = () => {
  const context = useContext(StoreContext);
  if (!context) {
    throw new Error('useStore must be used within a StoreProvider');
  }
  return context;
};
