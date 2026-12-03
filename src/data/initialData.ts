import { TopStoreBackup } from '../types';
import { DEFAULT_CHART_OF_ACCOUNTS } from './defaultChartOfAccounts';
import { DEFAULT_FISCAL_PERIODS, DEFAULT_FISCAL_YEARS } from '../services/AccountingEngine';

/**
 * Clean minimal structural schema used strictly as an initial shell BEFORE
 * Cloud Firestore (`store_state/main_backup`) hydrates the live database.
 * Contains zero historical/stale operational records.
 */
export const INITIAL_DATA: TopStoreBackup = {
  format: 'top-store-backup',
  datasetId: 'top-store-cloud-bootstrap-v5',
  version: 5,
  createdAt: new Date().toISOString(),
  tables: {
    appSettings: [
      { id: 1, settingKey: 'storeName', settingValue: '"TOP STORE – توب ستور"', updatedBy: 1, updatedAt: '2026-08-23T19:28:47.000Z' },
      { id: 2, settingKey: 'businessName', settingValue: '"وسيط شراء وتسوق إلكتروني"', updatedBy: 1, updatedAt: '2026-08-23T19:28:47.000Z' },
      { id: 3, settingKey: 'country', settingValue: '"اليمن"', updatedBy: 1, updatedAt: '2026-08-23T19:28:47.000Z' },
      { id: 4, settingKey: 'currency', settingValue: '"الريال اليمني"', updatedBy: 1, updatedAt: '2026-08-23T19:28:47.000Z' },
      { id: 5, settingKey: 'currencySymbol', settingValue: '"ريال"', updatedBy: 1, updatedAt: '2026-08-23T19:28:47.000Z' },
      { id: 6, settingKey: 'language', settingValue: '"العربية"', updatedBy: 1, updatedAt: '2026-08-23T19:28:47.000Z' },
      { id: 7, settingKey: 'direction', settingValue: '"RTL"', updatedBy: 1, updatedAt: '2026-08-23T19:28:47.000Z' },
      { id: 8, settingKey: 'timezone', settingValue: '"Asia/Aden"', updatedBy: 1, updatedAt: '2026-08-23T19:28:47.000Z' },
      { id: 9, settingKey: 'dateFormat', settingValue: '"YYYY/MM/DD"', updatedBy: 1, updatedAt: '2026-08-23T19:28:47.000Z' },
      { id: 10, settingKey: 'managerName', settingValue: '"مالك مجلي"', updatedBy: 1, updatedAt: '2026-08-23T19:28:47.000Z' },
      { id: 11, settingKey: 'phone', settingValue: '"772791991"', updatedBy: 1, updatedAt: '2026-08-23T19:28:47.000Z' },
      { id: 12, settingKey: 'whatsapp', settingValue: '"784960100"', updatedBy: 1, updatedAt: '2026-08-23T19:28:47.000Z' },
      { id: 13, settingKey: 'address', settingValue: '"صنعاء ـ عصر ـ جوار جامعة سبأ"', updatedBy: 1, updatedAt: '2026-08-23T19:28:47.000Z' }
    ],
    customers: [],
    orders: [],
    accounts: [],
    paymentMethods: [],
    payments: [],
    purchaseBatches: [],
    purchaseBatchOrders: [],
    shipments: [],
    shipmentItems: [],
    financialTransactions: [],
    journalEntries: [],
    journalLines: [],
    expenses: [],
    marketingCampaigns: [],
    marketingChannels: [],
    discountCodes: [],
    marketingBudgets: [],
    referrals: [],
    returns: [],
    auditLogs: [],
    assistantLogs: [],
    owners: [],
    equityTransactions: [],
    liabilities: [],
    otherReceivables: [],
    installmentPlans: [],
    couriers: [],
    deliveryTrips: [],
    deliveryOrders: [],
    courierSettlements: [],
    deliveryCashCollections: [],
    workers: [],
    chartAccounts: DEFAULT_CHART_OF_ACCOUNTS,
    fiscalPeriods: DEFAULT_FISCAL_PERIODS,
    fiscalYears: DEFAULT_FISCAL_YEARS,
    idempotencyRecords: []
  }
};
