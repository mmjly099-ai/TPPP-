import React, { useState, useMemo, useEffect } from 'react';
import {
  FileSpreadsheet,
  Search,
  Printer,
  Download,
  Copy,
  Check,
  Receipt,
  Calendar,
  Filter,
  CheckSquare,
  Square,
  RotateCcw,
  Edit,
  Phone,
  MapPin,
  User,
  ChevronDown,
  ChevronUp,
  Layers
} from 'lucide-react';
import { useStore } from '../context/StoreContext';
import { Customer, Order, Payment } from '../types';
import { numberToArabicWords } from '../utils/tafqeet';
import topStoreLogo from '../assets/logo';

export type StatementDisplayMode = 'with_payments' | 'without_payments' | 'all_movements';

interface CustomerStatementViewProps {
  initialCustomerId?: number | null;
  onOpenPaymentForCustomer?: (customer: Customer, order?: Order) => void;
  onOpenOrderInvoice?: (order: Order) => void;
  onOpenReceipt?: (payment: Payment) => void;
  onEditPayment?: (payment: Payment) => void;
}

interface StatementRow {
  id: string;
  date: string;
  sortTime: number;
  category: 'opening' | 'order' | 'payment' | 'delivery' | 'adjustment' | 'cancelled_order' | 'cancelled_payment';
  typeLabel: string;
  referenceNumber: string;
  orderNumber: string;
  shipmentNumber: string;
  siteLabel: string;
  itemsCount?: number;
  description: string;
  debit: number;
  credit: number;
  runningBalance: number;
  affectsBalance: boolean;
  rawOrder?: Order;
  rawPayment?: Payment;
}

function getSafeTimestamp(dateStr?: string | null, fallbackIso?: string | null): number {
  const candidates = [dateStr, fallbackIso];
  for (const c of candidates) {
    if (!c) continue;
    const t = new Date(c).getTime();
    if (!isNaN(t)) return t;
  }
  return 0;
}

function normalizeDateOnly(dateStr?: string | null, fallbackIso?: string | null): string {
  const raw = (dateStr || fallbackIso || '').trim();
  if (!raw) return '—';
  if (raw.includes('T')) return raw.split('T')[0];
  return raw.slice(0, 10);
}

export const CustomerStatementView: React.FC<CustomerStatementViewProps> = ({
  initialCustomerId,
  onOpenPaymentForCustomer,
  onOpenOrderInvoice,
  onOpenReceipt,
  onEditPayment
}) => {
  const {
    customers,
    orders,
    payments,
    journalEntries,
    settings,
    getCustomerBalance,
    showNotification
  } = useStore();

  // Customer selection state
  const [customerSearch, setCustomerSearch] = useState('');
  const [customerDebtFilter, setCustomerDebtFilter] = useState<'all' | 'with_debt' | 'settled'>('all');
  const [selectedCustomerId, setSelectedCustomerId] = useState<number | null>(() => {
    if (initialCustomerId) return initialCustomerId;
    return null;
  });

  // Statement options requested by user:
  // مع الدفعات | بدون الدفعات | جميع الحركات
  const [displayMode, setDisplayMode] = useState<StatementDisplayMode>('with_payments');
  const [includeOpeningBalance, setIncludeOpeningBalance] = useState(true);
  const [includeUnlinkedPayments, setIncludeUnlinkedPayments] = useState(true);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [selectedShipment, setSelectedShipment] = useState<string>('all');

  // Order multi-selection state
  const [orderSelectionMode, setOrderSelectionMode] = useState<'all' | 'custom'>('all');
  const [selectedOrderIds, setSelectedOrderIds] = useState<number[]>([]);
  const [orderSearchTerm, setOrderSearchTerm] = useState('');
  const [isOrderPickerExpanded, setIsOrderPickerExpanded] = useState(true);

  const [copied, setCopied] = useState(false);

  // Sync initialCustomerId when navigated from CustomersView
  useEffect(() => {
    if (initialCustomerId) {
      setSelectedCustomerId(initialCustomerId);
    }
  }, [initialCustomerId]);

  // Customer list with balances for picker
  const customersWithBalances = useMemo(() => {
    return (customers || []).map(c => ({
      customer: c,
      balance: getCustomerBalance(c.id)
    }));
  }, [customers, getCustomerBalance]);

  const filteredCustomers = useMemo(() => {
    const q = customerSearch.trim().toLowerCase();
    return customersWithBalances.filter(({ customer, balance }) => {
      if (customerDebtFilter === 'with_debt' && balance <= 0) return false;
      if (customerDebtFilter === 'settled' && balance > 0) return false;
      if (!q) return true;
      return (
        customer.name.toLowerCase().includes(q) ||
        customer.code.toLowerCase().includes(q) ||
        (customer.phone && customer.phone.toLowerCase().includes(q)) ||
        (customer.governorate && customer.governorate.toLowerCase().includes(q))
      );
    });
  }, [customersWithBalances, customerSearch, customerDebtFilter]);

  // Ensure a valid selected customer exists when customers are loaded
  const activeCustomer: Customer | null = useMemo(() => {
    if (selectedCustomerId) {
      const found = customers.find(c => c.id === selectedCustomerId);
      if (found) return found;
    }
    if (filteredCustomers.length > 0) return filteredCustomers[0].customer;
    return customers[0] || null;
  }, [selectedCustomerId, customers, filteredCustomers]);

  // Reset order selection & shipment filter whenever customer changes
  useEffect(() => {
    setOrderSelectionMode('all');
    setSelectedOrderIds([]);
    setSelectedShipment('all');
    setOrderSearchTerm('');
  }, [activeCustomer?.id]);

  // All orders for the active customer
  const customerAllOrders = useMemo(() => {
    if (!activeCustomer) return [];
    return (orders || [])
      .filter(o => o.customerId === activeCustomer.id)
      .sort((a, b) => getSafeTimestamp(b.orderDate, b.createdAt) - getSafeTimestamp(a.orderDate, a.createdAt));
  }, [orders, activeCustomer]);

  const customerActiveOrders = useMemo(
    () => customerAllOrders.filter(o => o.status !== 'cancelled'),
    [customerAllOrders]
  );

  // Orders shown in the multi-select box (include cancelled only in all_movements)
  const selectableOrders = useMemo(() => {
    const base = displayMode === 'all_movements' ? customerAllOrders : customerActiveOrders;
    const q = orderSearchTerm.trim().toLowerCase();
    return base.filter(o => {
      if (selectedShipment !== 'all' && o.shipmentNumber !== selectedShipment) return false;
      if (!q) return true;
      return (
        String(o.orderNumber).toLowerCase().includes(q) ||
        (o.site && o.site.toLowerCase().includes(q)) ||
        (o.shipmentNumber && o.shipmentNumber.toLowerCase().includes(q)) ||
        (o.invoiceNumber && o.invoiceNumber.toLowerCase().includes(q))
      );
    });
  }, [displayMode, customerAllOrders, customerActiveOrders, orderSearchTerm, selectedShipment]);

  const customerShipments = useMemo(() => {
    return Array.from(new Set(customerAllOrders.map(o => o.shipmentNumber).filter(Boolean))) as string[];
  }, [customerAllOrders]);

  // Effective selected order IDs
  const effectiveSelectedOrderIdSet = useMemo(() => {
    if (orderSelectionMode === 'all') {
      const base = displayMode === 'all_movements' ? customerAllOrders : customerActiveOrders;
      return new Set(
        base
          .filter(o => selectedShipment === 'all' || o.shipmentNumber === selectedShipment)
          .map(o => o.id)
      );
    }
    return new Set(selectedOrderIds);
  }, [orderSelectionMode, selectedOrderIds, displayMode, customerAllOrders, customerActiveOrders, selectedShipment]);

  const toggleOrderSelection = (orderId: number) => {
    if (orderSelectionMode === 'all') {
      const base = displayMode === 'all_movements' ? customerAllOrders : customerActiveOrders;
      const next = base.map(o => o.id).filter(id => id !== orderId);
      setOrderSelectionMode('custom');
      setSelectedOrderIds(next);
    } else {
      setSelectedOrderIds(prev =>
        prev.includes(orderId) ? prev.filter(id => id !== orderId) : [...prev, orderId]
      );
    }
  };

  const handleSelectAllOrders = () => {
    setOrderSelectionMode('all');
    setSelectedOrderIds([]);
  };

  const handleSelectUnpaidOrders = () => {
    const unpaidIds = customerActiveOrders
      .filter(o => (Number(o.remainingAmount) || 0) > 0)
      .map(o => o.id);
    setOrderSelectionMode('custom');
    setSelectedOrderIds(unpaidIds);
  };

  const handleClearOrderSelection = () => {
    setOrderSelectionMode('custom');
    setSelectedOrderIds([]);
  };

  // All payments for the active customer
  const customerAllPayments = useMemo(() => {
    if (!activeCustomer) return [];
    return (payments || []).filter(p => p.customerId === activeCustomer.id);
  }, [payments, activeCustomer]);

  // Customer adjusting journal entries (if any)
  const customerAdjustments = useMemo(() => {
    if (!activeCustomer) return [];
    return (journalEntries || []).filter(je => {
      if (je.isDeleted || je.status === 'reversed') return false;
      if (je.sourceType === 'customer_adjustment' && je.sourceId === activeCustomer.id) {
        return true;
      }
      return false;
    });
  }, [journalEntries, activeCustomer]);

  // Build chronological ledger rows according to mode + selected orders + filters
  const statementRows: StatementRow[] = useMemo(() => {
    if (!activeCustomer) return [];

    const openingVal = parseFloat(String(activeCustomer.openingBalance || 0)) || 0;
    const isCustomOrderScope = orderSelectionMode === 'custom' || selectedShipment !== 'all';

    type RawItem = Omit<StatementRow, 'runningBalance'>;
    const rawItems: RawItem[] = [];

    // 1. Opening balance (only if enabled AND either all orders selected or non-zero)
    if (includeOpeningBalance && openingVal !== 0 && !isCustomOrderScope) {
      const openDate = normalizeDateOnly(activeCustomer.openingBalanceDate, activeCustomer.createdAt || '2026-01-01');
      rawItems.push({
        id: `opening_${activeCustomer.id}`,
        date: openDate,
        sortTime: getSafeTimestamp(openDate, activeCustomer.createdAt) - 1000,
        category: 'opening',
        typeLabel: 'رصيد افتتاحي',
        referenceNumber: 'BAL-INIT',
        orderNumber: '—',
        shipmentNumber: '—',
        siteLabel: 'رصيد مرحل',
        description: activeCustomer.openingBalanceNotes || 'رصيد سابق / ذمة افتتاحية مرحلة',
        debit: openingVal > 0 ? openingVal : 0,
        credit: openingVal < 0 ? Math.abs(openingVal) : 0,
        affectsBalance: true
      });
    }

    // 2. Selected Orders
    const candidateOrders = displayMode === 'all_movements' ? customerAllOrders : customerActiveOrders;
    candidateOrders.forEach(order => {
      if (!effectiveSelectedOrderIdSet.has(order.id)) return;
      const isCancelled = order.status === 'cancelled';
      const dateOnly = normalizeDateOnly(order.orderDate, order.createdAt);
      const amount = Number(order.totalAmount) || 0;
      const refNum = order.invoiceNumber || `INV-${order.orderNumber}`;

      rawItems.push({
        id: `order_${order.id}`,
        date: dateOnly,
        sortTime: getSafeTimestamp(order.orderDate, order.createdAt),
        category: isCancelled ? 'cancelled_order' : 'order',
        typeLabel: isCancelled ? 'طلب ملغى' : 'فاتورة طلب',
        referenceNumber: refNum,
        orderNumber: `#${order.orderNumber}`,
        shipmentNumber: order.shipmentNumber ? `#${order.shipmentNumber}` : '—',
        siteLabel: order.site || 'متجر إلكتروني',
        itemsCount: order.itemsCount,
        description: `${isCancelled ? '[ملغى] ' : ''}طلب شراء من ${order.site || 'متجر'} (${order.itemsCount || 0} قطع)${order.notes ? ` — ${order.notes}` : ''}`,
        debit: isCancelled ? 0 : amount,
        credit: 0,
        affectsBalance: !isCancelled,
        rawOrder: order
      });

      // In all_movements mode, also surface collected delivery fee movement if recorded separately
      if (
        displayMode === 'all_movements' &&
        !isCancelled &&
        order.deliveryFeeCollectionStatus === 'collected' &&
        (Number(order.deliveryFee) || 0) > 0
      ) {
        const feeDate = normalizeDateOnly(order.deliveryFeeCollectedAt || order.deliverySettledAt, order.orderDate);
        rawItems.push({
          id: `dlv_${order.id}`,
          date: feeDate,
          sortTime: getSafeTimestamp(order.deliveryFeeCollectedAt || order.deliverySettledAt || order.orderDate, order.createdAt) + 50,
          category: 'delivery',
          typeLabel: 'رسوم توصيل',
          referenceNumber: `DLV-${order.orderNumber}`,
          orderNumber: `#${order.orderNumber}`,
          shipmentNumber: order.shipmentNumber ? `#${order.shipmentNumber}` : '—',
          siteLabel: 'التوصيل',
          description: `تحصيل رسوم توصيل الطلب #${order.orderNumber} (${(Number(order.deliveryFee) || 0).toLocaleString()} ر.ي)`,
          debit: 0,
          credit: 0,
          affectsBalance: false,
          rawOrder: order
        });
      }
    });

    // 3. Payments (Included in with_payments and all_movements; excluded in without_payments)
    if (displayMode !== 'without_payments') {
      customerAllPayments.forEach(payment => {
        const isCancelled = payment.status === 'cancelled';
        if (isCancelled && displayMode !== 'all_movements') return;

        // Scope filter when specific orders are selected
        if (isCustomOrderScope) {
          if (payment.orderId) {
            if (!effectiveSelectedOrderIdSet.has(payment.orderId)) return;
          } else if (!includeUnlinkedPayments) {
            return;
          }
        }

        const linkedOrder = payment.orderId ? orders.find(o => o.id === payment.orderId) : undefined;
        const dateOnly = normalizeDateOnly(payment.paymentDate, payment.createdAt);
        const amount = Number(payment.amount) || 0;
        const refNum = payment.receiptNumber || payment.paymentNumber || `RCT-${payment.id}`;

        rawItems.push({
          id: `pay_${payment.id}`,
          date: dateOnly,
          sortTime: getSafeTimestamp(payment.paymentDate, payment.createdAt) + 100,
          category: isCancelled ? 'cancelled_payment' : 'payment',
          typeLabel: isCancelled ? 'سند قبض ملغى' : 'سند قبض',
          referenceNumber: refNum,
          orderNumber: linkedOrder ? `#${linkedOrder.orderNumber}` : 'دفعة عامة',
          shipmentNumber: linkedOrder?.shipmentNumber ? `#${linkedOrder.shipmentNumber}` : '—',
          siteLabel: payment.paymentMethod || 'نقدي / تحويل',
          description: `${isCancelled ? '[ملغى] ' : ''}${payment.statement || payment.notes || `سداد دفعة عبر ${payment.paymentMethod || 'الصندوق'}`}`,
          debit: 0,
          credit: isCancelled ? 0 : amount,
          affectsBalance: !isCancelled,
          rawPayment: payment
        });
      });

      // 4. Customer adjustments in all_movements
      if (displayMode === 'all_movements' && !isCustomOrderScope) {
        customerAdjustments.forEach(je => {
          const totalJe = (je.lines || [])
            .filter(l => l.side === 'debit')
            .reduce((s, l) => s + (Number(l.amount) || 0), 0);
          const dateOnly = normalizeDateOnly(je.entryDate, je.createdAt);
          rawItems.push({
            id: `je_${je.id}`,
            date: dateOnly,
            sortTime: getSafeTimestamp(je.entryDate, je.createdAt) + 150,
            category: 'adjustment',
            typeLabel: 'قيد تسوية',
            referenceNumber: je.entryNumber,
            orderNumber: '—',
            shipmentNumber: '—',
            siteLabel: 'تسوية محاسبية',
            description: `${je.description} (${totalJe.toLocaleString()} ر.ي)`,
            debit: 0,
            credit: 0,
            affectsBalance: false
          });
        });
      }
    }

    // Apply Date Range Filter BEFORE calculating running balance on the visible window
    // Wait: if fromDate is set, calculate carry-forward opening balance for prior rows if chronological, OR filter rows cleanly
    rawItems.sort((a, b) => a.sortTime - b.sortTime);

    const dateFiltered = rawItems.filter(item => {
      if (fromDate && item.date !== '—' && item.date < fromDate) return false;
      if (toDate && item.date !== '—' && item.date > toDate) return false;
      return true;
    });

    let running = 0;
    return dateFiltered.map(item => {
      if (item.affectsBalance) {
        running += item.debit - item.credit;
      }
      return {
        ...item,
        runningBalance: running
      };
    });
  }, [
    activeCustomer,
    displayMode,
    includeOpeningBalance,
    includeUnlinkedPayments,
    orderSelectionMode,
    selectedShipment,
    effectiveSelectedOrderIdSet,
    customerAllOrders,
    customerActiveOrders,
    customerAllPayments,
    customerAdjustments,
    orders,
    fromDate,
    toDate
  ]);

  // Statement KPI calculations
  const statementStats = useMemo(() => {
    const orderRows = statementRows.filter(r => r.category === 'order');
    const paymentRows = statementRows.filter(r => r.category === 'payment');
    const totalDebit = statementRows.reduce((s, r) => s + r.debit, 0);
    const totalCredit = statementRows.reduce((s, r) => s + r.credit, 0);
    const netScopeBalance = totalDebit - totalCredit;
    const totalOrdersVal = orderRows.reduce((s, r) => s + r.debit, 0);
    const totalOrdersItems = orderRows.reduce((s, r) => s + (r.itemsCount || 0), 0);

    return {
      ordersCount: orderRows.length,
      paymentsCount: paymentRows.length,
      totalMovements: statementRows.length,
      totalOrdersVal,
      totalOrdersItems,
      totalDebit,
      totalCredit,
      netScopeBalance
    };
  }, [statementRows]);

  const actualCustomerDebt = activeCustomer ? getCustomerBalance(activeCustomer.id) : 0;
  const isCustomScope =
    orderSelectionMode === 'custom' ||
    selectedShipment !== 'all' ||
    Boolean(fromDate) ||
    Boolean(toDate) ||
    !includeOpeningBalance;

  const modeTitleMap: Record<StatementDisplayMode, string> = {
    with_payments: 'كشف حساب عميل (مع الدفعات)',
    without_payments: 'كشف حساب عميل (بدون الدفعات — الطلبات فقط)',
    all_movements: 'كشف حساب عميل (جميع الحركات الشامل)'
  };

  const selectedOrdersListLabel = useMemo(() => {
    if (orderSelectionMode === 'all' && selectedShipment === 'all') {
      return `جميع الطلبات (${customerActiveOrders.length})`;
    }
    const chosen = customerAllOrders.filter(o => effectiveSelectedOrderIdSet.has(o.id));
    if (chosen.length === 0) return 'لا توجد طلبات محددة';
    if (chosen.length <= 5) {
      return chosen.map(o => `#${o.orderNumber}`).join('، ');
    }
    return `${chosen.length} طلبات محددة (${chosen.slice(0, 3).map(o => `#${o.orderNumber}`).join('، ')}...)`;
  }, [orderSelectionMode, selectedShipment, customerAllOrders, customerActiveOrders.length, effectiveSelectedOrderIdSet]);

  const handleCopyWhatsApp = () => {
    if (!activeCustomer) return;
    const storeName = settings.storeName || 'TOP STORE – توب ستور';
    const whatsapp = settings.whatsapp || settings.phone || '784960100';

    const linesText =
      displayMode === 'without_payments'
        ? statementRows
            .map(r => `• ${r.date} | طلب ${r.orderNumber} (${r.siteLabel}) | ${r.debit.toLocaleString()} ر.ي`)
            .join('\n')
        : statementRows
            .map(
              r =>
                `• ${r.date} | ${r.typeLabel} (${r.referenceNumber}) | ${
                  r.debit > 0 ? `مدين: ${r.debit.toLocaleString()}` : r.credit > 0 ? `دائن: ${r.credit.toLocaleString()}` : 'معلومة'
                } | الرصيد: ${r.runningBalance.toLocaleString()}`
            )
            .join('\n');

    const summaryFooter =
      displayMode === 'without_payments'
        ? `🔹 *عدد الطلبات:* ${statementStats.ordersCount}\n🔹 *إجمالي قيمة الطلبات:* ${statementStats.totalOrdersVal.toLocaleString()} ريال يمني`
        : `🔹 *إجمالي المدين:* ${statementStats.totalDebit.toLocaleString()} ريال\n🔹 *إجمالي المدفوع (دائن):* ${statementStats.totalCredit.toLocaleString()} ريال\n🔹 *صافي الرصيد:* ${statementStats.netScopeBalance.toLocaleString()} ريال يمني`;

    const msg = `📋 *${modeTitleMap[displayMode]} — ${storeName}*
----------------------------------
🔹 *العميل:* ${activeCustomer.name} (${activeCustomer.code})
🔹 *نطاق الطلبات:* ${selectedOrdersListLabel}
----------------------------------
${linesText || 'لا توجد حركات مطابقة'}
----------------------------------
${summaryFooter}
${isCustomScope && displayMode !== 'without_payments' ? `🔹 *إجمالي المديونية الكلية للحساب:* ${actualCustomerDebt.toLocaleString()} ريال يمني\n` : ''}شكراً لتعاملكم مع توب ستور ✨
للاستفسار: ${whatsapp}`;

    navigator.clipboard.writeText(msg);
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
    showNotification('تم نسخ نص كشف الحساب للواتساب بنجاح', 'success');
  };

  const handleExportCsv = () => {
    if (!activeCustomer) return;
    const escapeCsv = (v: any) => `"${String(v ?? '').replace(/\r?\n/g, ' ').replace(/"/g, '""')}"`;

    const headers =
      displayMode === 'without_payments'
        ? ['التاريخ', 'رقم الفاتورة', 'رقم الطلب', 'الموقع', 'الشحنة', 'القطع', 'البيان', 'قيمة الطلب', 'الإجمالي التراكمي']
        : ['التاريخ', 'نوع الحركة', 'رقم المرجع', 'رقم الطلب', 'الشحنة', 'البيان', 'مدين (عليه)', 'دائن (له)', 'الرصيد التراكمي'];

    const rows = statementRows.map(r =>
      displayMode === 'without_payments'
        ? [
            r.date,
            r.referenceNumber,
            r.orderNumber,
            r.siteLabel,
            r.shipmentNumber,
            r.itemsCount ?? 0,
            r.description,
            r.debit,
            r.runningBalance
          ]
            .map(escapeCsv)
            .join(',')
        : [
            r.date,
            r.typeLabel,
            r.referenceNumber,
            r.orderNumber,
            r.shipmentNumber,
            r.description,
            r.debit,
            r.credit,
            r.runningBalance
          ]
            .map(escapeCsv)
            .join(',')
    );

    const csv = '\uFEFF' + [headers.map(escapeCsv).join(','), ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `statement_${activeCustomer.code.replace(/\s+/g, '_')}_${displayMode}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    showNotification('تم تصدير كشف الحساب إلى ملف CSV بنجاح', 'success');
  };

  const resetAllFilters = () => {
    setDisplayMode('with_payments');
    setIncludeOpeningBalance(true);
    setIncludeUnlinkedPayments(true);
    setFromDate('');
    setToDate('');
    setSelectedShipment('all');
    setOrderSelectionMode('all');
    setSelectedOrderIds([]);
    setOrderSearchTerm('');
  };

  const storeName = settings.storeName || 'TOP STORE – توب ستور';
  const phone = settings.phone || '772791991';
  const whatsapp = settings.whatsapp || '784960100';

  if (customers.length === 0) {
    return (
      <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center space-y-2">
        <FileSpreadsheet className="w-10 h-10 text-slate-300 mx-auto" />
        <h3 className="text-base font-bold text-slate-800">لا يوجد عملاء مسجلون بعد</h3>
        <p className="text-xs text-slate-500">قم بإضافة عميل أولاً لتتمكن من إصدار كشف حساب له.</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Control Header & Customer Selector (Hidden on Print) */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-4 print:hidden">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-[#1A3668] text-white flex items-center justify-center shrink-0">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-lg font-extrabold text-slate-900">قسم كشف حساب العميل</h2>
              <p className="text-xs text-slate-500">
                اختر العميل وطريقة العرض (مع الدفعات، بدون الدفعات، أو جميع الحركات) وحدد الطلبات المطلوبة
              </p>
            </div>
          </div>

          {/* Primary Statement Actions */}
          {activeCustomer && (
            <div className="flex flex-wrap items-center gap-2">
              {onOpenPaymentForCustomer && (
                <button
                  type="button"
                  onClick={() => onOpenPaymentForCustomer(activeCustomer)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Receipt className="w-3.5 h-3.5" />
                  <span>سند قبض جديد</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleCopyWhatsApp}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold transition-colors cursor-pointer whitespace-nowrap"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-emerald-700" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copied ? 'تم النسخ' : 'نسخ واتساب'}</span>
              </button>

              <button
                type="button"
                onClick={handleExportCsv}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold transition-colors cursor-pointer whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span>تصدير CSV</span>
              </button>

              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#1A3668] hover:bg-[#132950] text-white text-xs font-bold transition-colors cursor-pointer whitespace-nowrap"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>طباعة الكشف</span>
              </button>
            </div>
          )}
        </div>

        {/* Customer Search & Selection Grid */}
        <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 pt-2 border-t border-slate-100">
          <div className="md:col-span-4 relative">
            <Search className="w-4 h-4 text-slate-400 absolute right-3 top-2.5" />
            <input
              type="text"
              value={customerSearch}
              onChange={e => setCustomerSearch(e.target.value)}
              placeholder="بحث عن عميل بالاسم، الكود، أو الهاتف..."
              className="w-full pr-9 pl-3 py-2 text-xs rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:outline-none focus:border-[#1A3668]"
            />
          </div>

          <div className="md:col-span-3 flex items-center gap-1 p-1 bg-slate-100 rounded-xl">
            <button
              type="button"
              onClick={() => setCustomerDebtFilter('all')}
              className={`flex-1 py-1.5 px-2 rounded-lg text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap ${
                customerDebtFilter === 'all' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600'
              }`}
            >
              الكل ({customersWithBalances.length})
            </button>
            <button
              type="button"
              onClick={() => setCustomerDebtFilter('with_debt')}
              className={`flex-1 py-1.5 px-2 rounded-lg text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap ${
                customerDebtFilter === 'with_debt' ? 'bg-white text-amber-800 shadow-2xs' : 'text-slate-600'
              }`}
            >
              عليهم رصيد ({customersWithBalances.filter(x => x.balance > 0).length})
            </button>
            <button
              type="button"
              onClick={() => setCustomerDebtFilter('settled')}
              className={`flex-1 py-1.5 px-2 rounded-lg text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap ${
                customerDebtFilter === 'settled' ? 'bg-white text-emerald-800 shadow-2xs' : 'text-slate-600'
              }`}
            >
              خالصين ({customersWithBalances.filter(x => x.balance <= 0).length})
            </button>
          </div>

          <div className="md:col-span-5">
            <select
              value={activeCustomer?.id || ''}
              onChange={e => setSelectedCustomerId(Number(e.target.value))}
              className="w-full px-3 py-2 text-xs font-bold rounded-xl border border-slate-200 bg-white focus:outline-none focus:border-[#1A3668]"
            >
              {filteredCustomers.length === 0 ? (
                <option value="">لا يوجد عملاء مطابقون للبحث</option>
              ) : (
                filteredCustomers.map(({ customer, balance }) => (
                  <option key={customer.id} value={customer.id}>
                    {customer.code} — {customer.name} ({balance > 0 ? `متبقي: ${balance.toLocaleString()} ر.ي` : 'خالص'})
                  </option>
                ))
              )}
            </select>
          </div>
        </div>

        {/* Statement Mode Options: مع الدفعات / بدون الدفعات / جميع الحركات */}
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3 pt-2 border-t border-slate-100">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
              <Filter className="w-3.5 h-3.5 text-slate-500" />
              <span>خيارات عرض الكشف:</span>
            </span>

            <div className="inline-flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-xl">
              <button
                type="button"
                onClick={() => setDisplayMode('with_payments')}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                  displayMode === 'with_payments'
                    ? 'bg-[#1A3668] text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                مع الدفعات
              </button>
              <button
                type="button"
                onClick={() => setDisplayMode('without_payments')}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                  displayMode === 'without_payments'
                    ? 'bg-[#1A3668] text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                بدون الدفعات (الطلبات فقط)
              </button>
              <button
                type="button"
                onClick={() => setDisplayMode('all_movements')}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                  displayMode === 'all_movements'
                    ? 'bg-[#1A3668] text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                جميع الحركات
              </button>
            </div>
          </div>

          {/* Date Range, Shipment & Toggles */}
          <div className="flex flex-wrap items-center gap-2.5 text-xs">
            {customerShipments.length > 0 && (
              <select
                value={selectedShipment}
                onChange={e => setSelectedShipment(e.target.value)}
                className="px-2.5 py-1.5 text-xs font-semibold rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:outline-none"
              >
                <option value="all">كل الشحنات ({customerShipments.length})</option>
                {customerShipments.map(shp => (
                  <option key={shp} value={shp}>
                    شحنة #{shp}
                  </option>
                ))}
              </select>
            )}

            <div className="flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-slate-400" />
              <input
                type="date"
                value={fromDate}
                onChange={e => setFromDate(e.target.value)}
                className="px-2 py-1.5 text-xs rounded-xl border border-slate-200 bg-slate-50 focus:bg-white font-mono"
                title="من تاريخ"
              />
              <span className="text-slate-400">—</span>
              <input
                type="date"
                value={toDate}
                onChange={e => setToDate(e.target.value)}
                className="px-2 py-1.5 text-xs rounded-xl border border-slate-200 bg-slate-50 focus:bg-white font-mono"
                title="إلى تاريخ"
              />
            </div>

            {isCustomScope && (
              <button
                type="button"
                onClick={resetAllFilters}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>إعادة ضبط</span>
              </button>
            )}
          </div>
        </div>

        {/* Additional Checkboxes Row */}
        <div className="flex flex-wrap items-center gap-4 text-xs text-slate-700 pt-1">
          <label className="inline-flex items-center gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={includeOpeningBalance}
              onChange={e => setIncludeOpeningBalance(e.target.checked)}
              className="rounded border-slate-300 text-[#1A3668] focus:ring-[#1A3668]"
            />
            <span className="font-semibold">تضمين الرصيد الافتتاحي للعميل</span>
          </label>

          {displayMode !== 'without_payments' && orderSelectionMode === 'custom' && (
            <label className="inline-flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={includeUnlinkedPayments}
                onChange={e => setIncludeUnlinkedPayments(e.target.checked)}
                className="rounded border-slate-300 text-[#1A3668] focus:ring-[#1A3668]"
              />
              <span className="font-semibold">تضمين الدفعات العامة غير المربوطة برقم طلب</span>
            </label>
          )}
        </div>
      </div>

      {/* Multi-Order Selector Panel ("تحديد الطلبات") — Hidden on Print */}
      {activeCustomer && (
        <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden print:hidden">
          <div className="p-3.5 sm:px-5 bg-slate-50/70 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setIsOrderPickerExpanded(prev => !prev)}
              className="flex items-center gap-2 text-xs font-extrabold text-slate-900 cursor-pointer"
            >
              <Layers className="w-4 h-4 text-[#1A3668]" />
              <span>تحديد الطلبات المشمولة في الكشف</span>
              <span className="text-slate-500 font-semibold tabular-nums">
                · محدد {effectiveSelectedOrderIdSet.size} من {displayMode === 'all_movements' ? customerAllOrders.length : customerActiveOrders.length} طلب
              </span>
              {isOrderPickerExpanded ? (
                <ChevronUp className="w-4 h-4 text-slate-400" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-400" />
              )}
            </button>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={handleSelectAllOrders}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors cursor-pointer ${
                  orderSelectionMode === 'all'
                    ? 'bg-[#1A3668] text-white'
                    : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-100'
                }`}
              >
                تحديد كل الطلبات
              </button>
              <button
                type="button"
                onClick={handleSelectUnpaidOrders}
                className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-white border border-slate-200 text-amber-800 hover:bg-amber-50 transition-colors cursor-pointer"
              >
                الطلبات المتبقي عليها رصيد
              </button>
              <button
                type="button"
                onClick={handleClearOrderSelection}
                className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-white border border-slate-200 text-slate-600 hover:bg-slate-100 transition-colors cursor-pointer"
              >
                إلغاء التحديد
              </button>
            </div>
          </div>

          {isOrderPickerExpanded && (
            <div className="p-3.5 sm:px-5 space-y-3">
              {customerAllOrders.length > 4 && (
                <div className="relative max-w-sm">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute right-3 top-2.5" />
                  <input
                    type="text"
                    value={orderSearchTerm}
                    onChange={e => setOrderSearchTerm(e.target.value)}
                    placeholder="ابحث داخل طلبات العميل (رقم الطلب، الموقع، الشحنة)..."
                    className="w-full pr-8 pl-3 py-1.5 text-xs rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:outline-none"
                  />
                </div>
              )}

              {selectableOrders.length === 0 ? (
                <div className="py-4 text-center text-xs text-slate-400">
                  لا توجد طلبات مسجلة لهذا العميل تطابق التصفية الحالية.
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 max-h-60 overflow-y-auto pl-1">
                  {selectableOrders.map(order => {
                    const isChecked = effectiveSelectedOrderIdSet.has(order.id);
                    const isCancelled = order.status === 'cancelled';
                    const rem = Number(order.remainingAmount) || 0;
                    return (
                      <button
                        key={order.id}
                        type="button"
                        onClick={() => toggleOrderSelection(order.id)}
                        className={`text-right p-2.5 rounded-xl border transition-colors flex items-start gap-2.5 cursor-pointer ${
                          isChecked
                            ? 'border-[#1A3668] bg-[#1A3668]/5'
                            : 'border-slate-200 bg-white hover:bg-slate-50'
                        }`}
                      >
                        <div className="mt-0.5 shrink-0">
                          {isChecked ? (
                            <CheckSquare className="w-4 h-4 text-[#1A3668]" />
                          ) : (
                            <Square className="w-4 h-4 text-slate-400" />
                          )}
                        </div>
                        <div className="min-w-0 flex-1 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono font-extrabold text-slate-900">
                              طلب #{order.orderNumber}
                            </span>
                            <span className="font-mono font-bold text-slate-800 tabular-nums">
                              {(Number(order.totalAmount) || 0).toLocaleString()} ر.ي
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5 flex flex-wrap items-center gap-1">
                            <span>{order.site || 'متجر'}</span>
                            <span>·</span>
                            <span className="font-mono">{normalizeDateOnly(order.orderDate, order.createdAt)}</span>
                            {order.shipmentNumber && (
                              <>
                                <span>·</span>
                                <span className="font-mono">شحنة #{order.shipmentNumber}</span>
                              </>
                            )}
                          </div>
                          <div className="text-[11px] mt-1 font-semibold">
                            {isCancelled ? (
                              <span className="text-rose-700">ملغى</span>
                            ) : rem > 0 ? (
                              <span className="text-amber-800 font-mono tabular-nums">
                                متبقي: {rem.toLocaleString()} ر.ي
                              </span>
                            ) : (
                              <span className="text-emerald-700">مسدد بالكامل</span>
                            )}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Printable Official Customer Statement Sheet */}
      {activeCustomer && (
        <div className="bg-white border border-slate-200 rounded-2xl p-5 sm:p-7 space-y-5 print:border-none print:p-0">
          {/* Official Header */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 border-b border-slate-200">
            <div className="flex items-center gap-3.5">
              <div className="w-14 h-14 rounded-2xl bg-white p-1 border-2 border-[#C5A059] flex items-center justify-center shrink-0 overflow-hidden">
                <img src={topStoreLogo} alt="TOP STORE" className="w-full h-full object-contain" />
              </div>
              <div>
                <h1 className="text-lg font-black text-[#1A3668]">{storeName}</h1>
                <p className="text-xs font-bold text-[#8a6820]">{modeTitleMap[displayMode]}</p>
                <p className="text-[11px] text-slate-500 font-mono mt-0.5" dir="ltr">
                  {phone} · {whatsapp}
                </p>
              </div>
            </div>

            <div className="text-xs space-y-1 sm:text-left font-mono tabular-nums text-slate-600">
              <div>
                <span className="font-sans text-slate-400 ml-1">تاريخ الإصدار:</span>
                <strong className="text-slate-900">{new Date().toISOString().split('T')[0]}</strong>
              </div>
              <div>
                <span className="font-sans text-slate-400 ml-1">كود العميل:</span>
                <strong className="text-[#1A3668]">{activeCustomer.code}</strong>
              </div>
              <div>
                <span className="font-sans text-slate-400 ml-1">نطاق الطلبات:</span>
                <span className="font-sans font-bold text-slate-800">{selectedOrdersListLabel}</span>
              </div>
              {(fromDate || toDate) && (
                <div>
                  <span className="font-sans text-slate-400 ml-1">الفترة:</span>
                  <span>{fromDate || 'البداية'} إلى {toDate || 'اليوم'}</span>
                </div>
              )}
            </div>
          </div>

          {/* Customer Metadata Strip */}
          <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
            <div className="flex items-start gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-[#1A3668]/10 text-[#1A3668] flex items-center justify-center shrink-0">
                <User className="w-4 h-4" />
              </div>
              <div>
                <div className="text-sm font-extrabold text-slate-900">
                  {activeCustomer.name}
                </div>
                <div className="text-[11px] text-slate-500 flex flex-wrap items-center gap-2 mt-0.5">
                  <span className="inline-flex items-center gap-1 font-mono" dir="ltr">
                    <Phone className="w-3 h-3 text-slate-400" />
                    {activeCustomer.phone || '—'}
                  </span>
                  <span>·</span>
                  <span className="inline-flex items-center gap-1">
                    <MapPin className="w-3 h-3 text-slate-400" />
                    {activeCustomer.governorate || 'صنعاء'}
                    {activeCustomer.pickupLocation ? ` (${activeCustomer.pickupLocation})` : ''}
                  </span>
                </div>
              </div>
            </div>

            {displayMode !== 'without_payments' && (
              <div className="text-xs sm:text-left">
                <span className="text-slate-500 block">إجمالي الرصيد الفعلي على حساب العميل</span>
                <strong
                  className={`text-sm font-mono font-black tabular-nums ${
                    actualCustomerDebt > 0 ? 'text-amber-800' : 'text-emerald-700'
                  }`}
                >
                  {actualCustomerDebt > 0
                    ? `${actualCustomerDebt.toLocaleString()} ريال يمني`
                    : 'خالص الذمة (0 ريال)'}
                </strong>
              </div>
            )}
          </div>

          {/* KPI Summary Cards (Mode-Aware) */}
          {displayMode === 'without_payments' ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5">
                <div className="text-[11px] text-slate-500 font-semibold">عدد الطلبات المحددة</div>
                <div className="text-xl font-extrabold text-slate-900 mt-1 font-mono tabular-nums">
                  {statementStats.ordersCount}{' '}
                  <span className="text-xs font-sans font-semibold text-slate-500">طلب</span>
                </div>
              </div>

              <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5">
                <div className="text-[11px] text-slate-500 font-semibold">إجمالي عدد القطع</div>
                <div className="text-xl font-extrabold text-slate-900 mt-1 font-mono tabular-nums">
                  {statementStats.totalOrdersItems.toLocaleString('en-US')}{' '}
                  <span className="text-xs font-sans font-semibold text-slate-500">قطعة</span>
                </div>
              </div>

              <div className="col-span-2 sm:col-span-1 bg-amber-50/70 border border-amber-200 rounded-xl p-3.5">
                <div className="text-[11px] text-amber-900 font-bold">إجمالي قيمة الطلبات (بدون الدفعات)</div>
                <div className="text-xl font-black text-amber-900 mt-1 font-mono tabular-nums">
                  {statementStats.totalDebit.toLocaleString('en-US')}{' '}
                  <span className="text-xs font-sans font-semibold">ريال</span>
                </div>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5">
                <div className="text-[11px] text-slate-500 font-semibold">الطلبات / الحركات</div>
                <div className="text-lg font-extrabold text-slate-900 mt-1 font-mono tabular-nums">
                  {statementStats.ordersCount} طلب · {statementStats.paymentsCount} دفعة
                </div>
              </div>

              <div className="bg-rose-50/50 border border-rose-200 rounded-xl p-3.5">
                <div className="text-[11px] text-rose-800 font-semibold">إجمالي المدين (عليه)</div>
                <div className="text-lg font-extrabold text-rose-800 mt-1 font-mono tabular-nums">
                  {statementStats.totalDebit.toLocaleString('en-US')}{' '}
                  <span className="text-xs font-sans">ريال</span>
                </div>
              </div>

              <div className="bg-emerald-50/50 border border-emerald-200 rounded-xl p-3.5">
                <div className="text-[11px] text-emerald-800 font-semibold">إجمالي الدائن (المسدد)</div>
                <div className="text-lg font-extrabold text-emerald-800 mt-1 font-mono tabular-nums">
                  {statementStats.totalCredit.toLocaleString('en-US')}{' '}
                  <span className="text-xs font-sans">ريال</span>
                </div>
              </div>

              <div className="bg-amber-50/70 border border-amber-200 rounded-xl p-3.5">
                <div className="text-[11px] text-amber-900 font-bold">
                  {isCustomScope ? 'صافي رصيد النطاق المحدد' : 'صافي الرصيد النهائي'}
                </div>
                <div
                  className={`text-lg font-black mt-1 font-mono tabular-nums ${
                    statementStats.netScopeBalance > 0 ? 'text-amber-900' : 'text-emerald-800'
                  }`}
                >
                  {statementStats.netScopeBalance.toLocaleString('en-US')}{' '}
                  <span className="text-xs font-sans">ريال</span>
                </div>
              </div>
            </div>
          )}

          {/* Statement Table */}
          <div className="border border-slate-200 rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              {displayMode === 'without_payments' ? (
                <table className="w-full text-right text-xs">
                  <thead className="bg-[#1A3668] text-white font-bold">
                    <tr>
                      <th className="py-3 px-3 whitespace-nowrap">التاريخ</th>
                      <th className="py-3 px-3 whitespace-nowrap">رقم الفاتورة</th>
                      <th className="py-3 px-3 whitespace-nowrap">رقم الطلب</th>
                      <th className="py-3 px-3 whitespace-nowrap">الموقع / المصدر</th>
                      <th className="py-3 px-3 whitespace-nowrap">الشحنة</th>
                      <th className="py-3 px-3 whitespace-nowrap text-center">القطع</th>
                      <th className="py-3 px-3">البيان</th>
                      <th className="py-3 px-3 text-left whitespace-nowrap">قيمة الطلب</th>
                      <th className="py-3 px-3 text-left whitespace-nowrap">الإجمالي التراكمي</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {statementRows.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="py-10 text-center text-slate-400">
                          لا توجد طلبات محددة للعرض. يرجى تحديد طلب واحد على الأقل أو تعديل الفلاتر.
                        </td>
                      </tr>
                    ) : (
                      statementRows.map(row => (
                        <tr key={row.id} className="hover:bg-slate-50/70 transition-colors">
                          <td className="py-2.5 px-3 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                            {row.date}
                          </td>
                          <td className="py-2.5 px-3 font-mono font-bold whitespace-nowrap">
                            {row.rawOrder && onOpenOrderInvoice ? (
                              <button
                                type="button"
                                onClick={() => onOpenOrderInvoice(row.rawOrder!)}
                                className="text-[#1A3668] hover:underline cursor-pointer"
                              >
                                {row.referenceNumber}
                              </button>
                            ) : (
                              row.referenceNumber
                            )}
                          </td>
                          <td className="py-2.5 px-3 font-mono font-bold text-slate-800 whitespace-nowrap">
                            {row.orderNumber}
                          </td>
                          <td className="py-2.5 px-3 font-semibold text-slate-700 whitespace-nowrap">
                            {row.siteLabel}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-slate-500 whitespace-nowrap">
                            {row.shipmentNumber}
                          </td>
                          <td className="py-2.5 px-3 font-mono tabular-nums text-center text-slate-700">
                            {row.itemsCount ?? '—'}
                          </td>
                          <td className="py-2.5 px-3 text-slate-700 max-w-xs">
                            {row.description}
                          </td>
                          <td className="py-2.5 px-3 text-left font-mono tabular-nums font-bold text-slate-900 whitespace-nowrap">
                            {row.debit.toLocaleString('en-US')}
                          </td>
                          <td className="py-2.5 px-3 text-left font-mono tabular-nums font-black text-[#1A3668] whitespace-nowrap">
                            {row.runningBalance.toLocaleString('en-US')}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              ) : (
                <table className="w-full text-right text-xs">
                  <thead className="bg-[#1A3668] text-white font-bold">
                    <tr>
                      <th className="py-3 px-3 whitespace-nowrap">التاريخ</th>
                      <th className="py-3 px-3 whitespace-nowrap">نوع الحركة</th>
                      <th className="py-3 px-3 whitespace-nowrap">رقم المرجع</th>
                      <th className="py-3 px-3 whitespace-nowrap">رقم الطلب</th>
                      <th className="py-3 px-3 whitespace-nowrap">الشحنة</th>
                      <th className="py-3 px-3">البيان</th>
                      <th className="py-3 px-3 text-left whitespace-nowrap">مدين (عليه)</th>
                      <th className="py-3 px-3 text-left whitespace-nowrap">دائن (له)</th>
                      <th className="py-3 px-3 text-left whitespace-nowrap">الرصيد التراكمي</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {statementRows.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="py-10 text-center text-slate-400">
                          لا توجد حركات مسجلة تطابق الخيارات والطلبات المحددة.
                        </td>
                      </tr>
                    ) : (
                      statementRows.map(row => {
                        const typeClass =
                          row.category === 'order'
                            ? 'bg-sky-50 text-sky-800 border-sky-200'
                            : row.category === 'payment'
                            ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                            : row.category === 'cancelled_order' || row.category === 'cancelled_payment'
                            ? 'bg-rose-50 text-rose-700 border-rose-200'
                            : row.category === 'delivery' || row.category === 'adjustment'
                            ? 'bg-amber-50 text-amber-800 border-amber-200'
                            : 'bg-slate-100 text-slate-700 border-slate-200';

                        return (
                          <tr key={row.id} className="hover:bg-slate-50/70 transition-colors">
                            <td className="py-2.5 px-3 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                              {row.date}
                            </td>
                            <td className="py-2.5 px-3 whitespace-nowrap">
                              <span
                                className={`inline-block px-2 py-0.5 rounded-md border text-[11px] font-bold ${typeClass}`}
                              >
                                {row.typeLabel}
                              </span>
                            </td>
                            <td className="py-2.5 px-3 font-mono font-bold whitespace-nowrap">
                              {row.rawOrder && onOpenOrderInvoice ? (
                                <button
                                  type="button"
                                  onClick={() => onOpenOrderInvoice(row.rawOrder!)}
                                  className="text-[#1A3668] hover:underline cursor-pointer"
                                >
                                  {row.referenceNumber}
                                </button>
                              ) : row.rawPayment ? (
                                <div className="inline-flex items-center gap-1.5">
                                  {onOpenReceipt ? (
                                    <button
                                      type="button"
                                      onClick={() => onOpenReceipt(row.rawPayment!)}
                                      className="text-emerald-700 hover:underline cursor-pointer"
                                    >
                                      {row.referenceNumber}
                                    </button>
                                  ) : (
                                    <span>{row.referenceNumber}</span>
                                  )}
                                  {onEditPayment && row.rawPayment.status !== 'cancelled' && (
                                    <button
                                      type="button"
                                      onClick={() => onEditPayment(row.rawPayment!)}
                                      className="p-1 rounded hover:bg-amber-100 text-amber-700 print:hidden cursor-pointer"
                                      title="تعديل الدفعة"
                                    >
                                      <Edit className="w-3 h-3" />
                                    </button>
                                  )}
                                </div>
                              ) : (
                                row.referenceNumber
                              )}
                            </td>
                            <td className="py-2.5 px-3 font-mono font-semibold text-slate-700 whitespace-nowrap">
                              {row.orderNumber}
                            </td>
                            <td className="py-2.5 px-3 font-mono text-slate-500 whitespace-nowrap">
                              {row.shipmentNumber}
                            </td>
                            <td className="py-2.5 px-3 text-slate-700 max-w-md">
                              {row.description}
                            </td>
                            <td className="py-2.5 px-3 text-left font-mono tabular-nums font-bold text-rose-700 whitespace-nowrap">
                              {row.debit > 0 ? row.debit.toLocaleString('en-US') : '—'}
                            </td>
                            <td className="py-2.5 px-3 text-left font-mono tabular-nums font-bold text-emerald-700 whitespace-nowrap">
                              {row.credit > 0 ? row.credit.toLocaleString('en-US') : '—'}
                            </td>
                            <td className="py-2.5 px-3 text-left font-mono tabular-nums font-black text-slate-900 whitespace-nowrap">
                              {row.runningBalance.toLocaleString('en-US')}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              )}
            </div>
          </div>

          {/* Amount in Words + Official Print Sign-off */}
          <div className="bg-slate-50 border border-slate-200 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
            <div>
              <span className="text-slate-500">المبلغ كتابةً: </span>
              <strong className="text-[#1A3668] font-bold">
                {statementStats.netScopeBalance > 0
                  ? `${numberToArabicWords(statementStats.netScopeBalance)} ريال يمني لا غير`
                  : statementStats.netScopeBalance === 0
                  ? 'صفر ريال (خالص الذمة)'
                  : `رصيد دائن لصالح العميل بمقدار ${numberToArabicWords(Math.abs(statementStats.netScopeBalance))} ريال يمني`}
              </strong>
            </div>
            <div className="text-[11px] font-mono text-slate-500 tabular-nums">
              {displayMode === 'without_payments'
                ? `إجمالي الطلبات المحددة: ${statementStats.totalDebit.toLocaleString('en-US')} ر.ي`
                : `مدين (${statementStats.totalDebit.toLocaleString('en-US')}) - دائن (${statementStats.totalCredit.toLocaleString('en-US')}) = ${statementStats.netScopeBalance.toLocaleString('en-US')} ر.ي`}
            </div>
          </div>

          <div className="pt-4 border-t border-slate-200 grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs text-slate-500 text-center">
            <div>
              <span className="block font-semibold text-slate-700 mb-4">الإدارة المالية — توب ستور</span>
              <div className="h-px bg-slate-300 w-36 mx-auto" />
            </div>
            <div>
              <span className="block font-semibold text-slate-700 mb-4">ختم المتجر والاعتماد</span>
              <div className="h-px bg-slate-300 w-36 mx-auto" />
            </div>
            <div>
              <span className="block font-semibold text-slate-700 mb-4">توقيع العميل بالمطابقة</span>
              <div className="h-px bg-slate-300 w-36 mx-auto" />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
