import React, { useState, useMemo } from 'react';
import {
  RotateCcw,
  RefreshCw,
  Search,
  Wallet,
  ShoppingBag,
  TrendingDown,
  Download,
  Printer,
  CheckCircle2,
  XCircle,
  Calendar,
  AlertTriangle,
  FileText,
  Plus
} from 'lucide-react';
import { useStore } from '../context/StoreContext';
import { Order, ReturnRecord, ReturnRecordType } from '../types';

interface ReturnsViewProps {
  onOpenOrderInvoice?: (order: Order) => void;
}

export const ReturnsView: React.FC<ReturnsViewProps> = ({ onOpenOrderInvoice }) => {
  const {
    orders,
    customers,
    accounts,
    returns,
    getAccountBalance,
    addReturn,
    cancelReturn,
    showNotification
  } = useStore();

  // Form state
  const [returnType, setReturnType] = useState<ReturnRecordType>('return');
  const [orderSearch, setOrderSearch] = useState('');
  const [selectedOrderId, setSelectedOrderId] = useState<string>('');
  const [amount, setAmount] = useState<string>('');
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');
  const [returnDate, setReturnDate] = useState<string>(() => new Date().toISOString().split('T')[0]);
  const [reason, setReason] = useState<string>('');
  const [notes, setNotes] = useState<string>('');
  const [isFormOpen, setIsFormOpen] = useState<boolean>(true);
  const [formError, setFormError] = useState<string | null>(null);

  // Table filter state
  const [listSearch, setListSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | 'return' | 'exchange' | 'cancelled'>('all');
  const [walletFilter, setWalletFilter] = useState<string>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  // In-UI cancel confirmation state (no window.confirm)
  const [confirmCancelRecord, setConfirmCancelRecord] = useState<ReturnRecord | null>(null);
  const [cancelReasonInput, setCancelReasonInput] = useState('');

  // Active wallets/accounts eligible for withdrawal
  const activeWallets = useMemo(() => {
    return (accounts || []).filter(a => a.status === 'active' && a.type !== 'حقوق ملكية');
  }, [accounts]);

  // Active orders searchable for return/exchange
  const eligibleOrders = useMemo(() => {
    const q = orderSearch.trim().toLowerCase();
    return (orders || [])
      .filter(o => o.status !== 'cancelled')
      .map(o => {
        const cust = customers.find(c => Number(c.id) === Number(o.customerId));
        return {
          order: o,
          customerName: cust?.name || o.customerName || 'عميل',
          customerCode: cust?.code || o.customerCode || '',
          customerPhone: cust?.phone || ''
        };
      })
      .filter(item => {
        if (!q) return true;
        return (
          String(item.order.orderNumber).toLowerCase().includes(q) ||
          item.customerName.toLowerCase().includes(q) ||
          item.customerCode.toLowerCase().includes(q) ||
          item.customerPhone.toLowerCase().includes(q) ||
          (item.order.site && item.order.site.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => {
        const ta = new Date(a.order.orderDate || a.order.createdAt || 0).getTime() || 0;
        const tb = new Date(b.order.orderDate || b.order.createdAt || 0).getTime() || 0;
        return tb - ta;
      });
  }, [orders, customers, orderSearch]);

  const selectedOrderInfo = useMemo(() => {
    if (!selectedOrderId) return null;
    const found = eligibleOrders.find(x => String(x.order.id) === String(selectedOrderId));
    if (found) return found;
    const fallback = (orders || []).find(o => String(o.id) === String(selectedOrderId));
    if (!fallback) return null;
    const cust = customers.find(c => Number(c.id) === Number(fallback.customerId));
    return {
      order: fallback,
      customerName: cust?.name || fallback.customerName || 'عميل',
      customerCode: cust?.code || fallback.customerCode || '',
      customerPhone: cust?.phone || ''
    };
  }, [selectedOrderId, eligibleOrders, orders, customers]);

  const selectedWallet = useMemo(() => {
    if (!selectedAccountId) return null;
    return activeWallets.find(w => String(w.id) === String(selectedAccountId)) || null;
  }, [selectedAccountId, activeWallets]);

  const selectedWalletBalance = selectedWallet ? getAccountBalance(selectedWallet.id) : 0;
  const numericAmount = parseFloat(amount) || 0;
  const walletBalanceAfter = selectedWalletBalance - numericAmount;

  // Existing returns for selected order (to warn/display previous refunds on that order)
  const previousReturnsForSelectedOrder = useMemo(() => {
    if (!selectedOrderInfo) return [];
    return (returns || []).filter(
      r => r.status !== 'cancelled' && Number(r.orderId) === Number(selectedOrderInfo.order.id)
    );
  }, [returns, selectedOrderInfo]);

  // Summary Metrics
  const stats = useMemo(() => {
    const active = (returns || []).filter(r => r.status !== 'cancelled');
    const retOnly = active.filter(r => r.type === 'return');
    const excOnly = active.filter(r => r.type === 'exchange');
    const cancelled = (returns || []).filter(r => r.status === 'cancelled');

    const totalDeductedFromProfits = active.reduce((s, r) => s + (Number(r.amount) || 0), 0);
    const totalReturnsAmount = retOnly.reduce((s, r) => s + (Number(r.amount) || 0), 0);
    const totalExchangesAmount = excOnly.reduce((s, r) => s + (Number(r.amount) || 0), 0);

    return {
      activeCount: active.length,
      returnsCount: retOnly.length,
      exchangesCount: excOnly.length,
      cancelledCount: cancelled.length,
      totalDeductedFromProfits,
      totalReturnsAmount,
      totalExchangesAmount
    };
  }, [returns]);

  // Filtered list of records
  const filteredReturns = useMemo(() => {
    const q = listSearch.trim().toLowerCase();
    return (returns || [])
      .filter(r => {
        if (typeFilter === 'return' && (r.status === 'cancelled' || r.type !== 'return')) return false;
        if (typeFilter === 'exchange' && (r.status === 'cancelled' || r.type !== 'exchange')) return false;
        if (typeFilter === 'cancelled' && r.status !== 'cancelled') return false;
        if (typeFilter === 'all' && r.status === 'cancelled') {
          // Keep all non-cancelled by default unless searching or explicitly viewing cancelled?
          // Actually show all records in 'all' so user has full visibility, sorted newest first
        }
        if (walletFilter !== 'all' && String(r.accountId) !== walletFilter) return false;
        const dateOnly = (r.returnDate || r.createdAt || '').slice(0, 10);
        if (fromDate && dateOnly < fromDate) return false;
        if (toDate && dateOnly > toDate) return false;
        if (!q) return true;
        return (
          r.returnNumber.toLowerCase().includes(q) ||
          String(r.orderNumber).toLowerCase().includes(q) ||
          (r.customerName && r.customerName.toLowerCase().includes(q)) ||
          (r.customerCode && r.customerCode.toLowerCase().includes(q)) ||
          (r.accountName && r.accountName.toLowerCase().includes(q)) ||
          (r.reason && r.reason.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => (b.id || 0) - (a.id || 0));
  }, [returns, listSearch, typeFilter, walletFilter, fromDate, toDate]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!selectedOrderId) {
      setFormError('يرجى اختيار الطلب المراد الاسترجاع أو الاستبدال منه.');
      return;
    }
    if (!numericAmount || numericAmount <= 0) {
      setFormError('يرجى إدخال مبلغ صحيح أكبر من صفر.');
      return;
    }
    if (!selectedAccountId) {
      setFormError('يرجى اختيار المحفظة أو الحساب الذي تم سحب المبلغ منه.');
      return;
    }
    const cleanReason = reason.trim() || (returnType === 'exchange' ? 'عملية استبدال للطلب' : 'عملية استرجاع للطلب');

    try {
      addReturn({
        type: returnType,
        orderId: Number(selectedOrderId),
        amount: numericAmount,
        accountId: Number(selectedAccountId),
        returnDate,
        reason: cleanReason,
        notes: notes.trim() || undefined
      });
      setAmount('');
      setReason('');
      setNotes('');
      setSelectedOrderId('');
    } catch (err: any) {
      setFormError(err?.message || 'تعذر تسجيل العملية.');
    }
  };

  const handleConfirmCancel = () => {
    if (!confirmCancelRecord) return;
    cancelReturn(confirmCancelRecord.id, cancelReasonInput.trim() || 'إلغاء العملية من سجل الاسترجاع والاستبدال');
    setConfirmCancelRecord(null);
    setCancelReasonInput('');
  };

  const handleExportCsv = () => {
    const escapeCsv = (v: any) => `"${String(v ?? '').replace(/\r?\n/g, ' ').replace(/"/g, '""')}"`;
    const headers = [
      'رقم العملية',
      'التاريخ',
      'النوع',
      'رقم الطلب',
      'العميل',
      'المحفظة المسحوب منها',
      'المبلغ المخصوم من الأرباح',
      'السبب',
      'الملاحظات',
      'الحالة'
    ];
    const rows = filteredReturns.map(r =>
      [
        r.returnNumber,
        r.returnDate,
        r.type === 'exchange' ? 'استبدال' : 'استرجاع',
        `#${r.orderNumber}`,
        r.customerName || '—',
        r.accountName,
        r.amount,
        r.reason,
        r.notes || '',
        r.status === 'cancelled' ? 'ملغى' : 'معتمد ومخصوم'
      ]
        .map(escapeCsv)
        .join(',')
    );
    const csv = '\uFEFF' + [headers.map(escapeCsv).join(','), ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `returns_exchanges_${new Date().toISOString().split('T')[0]}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    showNotification('تم تصدير سجل الاسترجاع والاستبدال إلى ملف CSV بنجاح', 'success');
  };

  return (
    <div className="space-y-5">
      {/* Header Bar */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 print:hidden">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-rose-700 text-white flex items-center justify-center shrink-0">
            <RefreshCw className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-lg font-extrabold text-slate-900">قسم الاسترجاع والاستبدال</h2>
            <p className="text-xs text-slate-500">
              اختر الطلب، حدد المبلغ والمحفظة المسحوب منها ليُخصم تلقائياً من رصيد المحفظة وصافي أرباح المتجر
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setIsFormOpen(prev => !prev)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#1A3668] hover:bg-[#132950] text-white text-xs font-bold transition-colors cursor-pointer whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{isFormOpen ? 'إخفاء نموذج التسجيل' : 'تسجيل استرجاع / استبدال'}</span>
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
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold transition-colors cursor-pointer whitespace-nowrap"
          >
            <Printer className="w-3.5 h-3.5" />
            <span>طباعة السجل</span>
          </button>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
        <div className="bg-white border border-rose-200 rounded-2xl p-4">
          <div className="flex items-center justify-between text-xs text-rose-800 font-bold">
            <span>إجمالي المخصوم من الأرباح</span>
            <TrendingDown className="w-4 h-4 text-rose-600" />
          </div>
          <div className="text-2xl font-black text-rose-800 mt-1.5 font-mono tabular-nums">
            -{stats.totalDeductedFromProfits.toLocaleString('en-US')}{' '}
            <span className="text-xs font-sans font-semibold">ريال</span>
          </div>
          <div className="text-[11px] text-slate-500 mt-1">
            {stats.activeCount} عملية معتمدة مخصومة من صافي الربح
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-600 font-bold">
            <span>عمليات الاسترجاع</span>
            <RotateCcw className="w-4 h-4 text-amber-600" />
          </div>
          <div className="text-2xl font-black text-slate-900 mt-1.5 font-mono tabular-nums">
            {stats.totalReturnsAmount.toLocaleString('en-US')}{' '}
            <span className="text-xs font-sans font-semibold text-slate-500">ريال</span>
          </div>
          <div className="text-[11px] text-slate-500 mt-1 font-mono tabular-nums">
            {stats.returnsCount} عملية استرجاع
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-600 font-bold">
            <span>عمليات الاستبدال</span>
            <RefreshCw className="w-4 h-4 text-blue-600" />
          </div>
          <div className="text-2xl font-black text-slate-900 mt-1.5 font-mono tabular-nums">
            {stats.totalExchangesAmount.toLocaleString('en-US')}{' '}
            <span className="text-xs font-sans font-semibold text-slate-500">ريال</span>
          </div>
          <div className="text-[11px] text-slate-500 mt-1 font-mono tabular-nums">
            {stats.exchangesCount} عملية استبدال
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-600 font-bold">
            <span>العمليات الملغاة والمستردة</span>
            <XCircle className="w-4 h-4 text-slate-400" />
          </div>
          <div className="text-2xl font-black text-slate-700 mt-1.5 font-mono tabular-nums">
            {stats.cancelledCount}{' '}
            <span className="text-xs font-sans font-semibold text-slate-500">عملية</span>
          </div>
          <div className="text-[11px] text-slate-500 mt-1">
            يُعاد رصيدها للمحفظة والأرباح بقيد عكسي
          </div>
        </div>
      </div>

      {/* Create Return / Exchange Form */}
      {isFormOpen && (
        <form
          onSubmit={handleSubmit}
          className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-6 space-y-4 print:hidden"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
            <div>
              <h3 className="text-sm font-extrabold text-slate-900">تسجيل عملية استرجاع أو استبدال جديدة</h3>
              <p className="text-xs text-slate-500 mt-0.5">
                المبلغ المسجل يتم سحبه من المحفظة المختارة وخصمه مباشرة من صافي أرباح المتجر
              </p>
            </div>

            {/* Segmented Return / Exchange Toggle */}
            <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-xl self-start sm:self-auto">
              <button
                type="button"
                onClick={() => setReturnType('return')}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                  returnType === 'return'
                    ? 'bg-rose-700 text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                استرجاع (مبلغ مرتجع)
              </button>
              <button
                type="button"
                onClick={() => setReturnType('exchange')}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                  returnType === 'exchange'
                    ? 'bg-[#1A3668] text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                استبدال (تكلفة / فرق استبدال)
              </button>
            </div>
          </div>

          {formError && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-bold flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{formError}</span>
            </div>
          )}

          {/* Row 1: Order Search + Order Select */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
            <div className="lg:col-span-4 space-y-1.5">
              <label className="text-xs font-bold text-slate-700 block">بحث سريع عن الطلب</label>
              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute right-3 top-2.5" />
                <input
                  type="text"
                  value={orderSearch}
                  onChange={e => setOrderSearch(e.target.value)}
                  placeholder="رقم الطلب، اسم العميل، الكود أو الهاتف..."
                  className="w-full pr-9 pl-3 py-2 text-xs rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:outline-none focus:border-[#1A3668]"
                />
              </div>
            </div>

            <div className="lg:col-span-8 space-y-1.5">
              <label className="text-xs font-bold text-slate-700 block">
                اختيار الطلب المراد {returnType === 'exchange' ? 'الاستبدال' : 'الاسترجاع'} منه *
              </label>
              <select
                value={selectedOrderId}
                onChange={e => setSelectedOrderId(e.target.value)}
                required
                className="w-full px-3 py-2 text-xs font-bold rounded-xl border border-slate-200 bg-white focus:outline-none focus:border-[#1A3668]"
              >
                <option value="">— اختر الطلب ({eligibleOrders.length} طلب متاح) —</option>
                {eligibleOrders.map(({ order, customerName, customerCode }) => (
                  <option key={order.id} value={order.id}>
                    طلب #{order.orderNumber} — {customerName} {customerCode ? `(${customerCode})` : ''} — الإجمالي:{' '}
                    {(Number(order.totalAmount) || 0).toLocaleString('en-US')} ر.ي — {order.site || 'متجر'} (
                    {(order.orderDate || order.createdAt || '').slice(0, 10)})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Selected Order Context Line */}
          {selectedOrderInfo && (
            <div className="bg-slate-50 border border-slate-200 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-2 text-slate-700">
                <ShoppingBag className="w-4 h-4 text-[#1A3668]" />
                <span className="font-bold text-slate-900">طلب #{selectedOrderInfo.order.orderNumber}</span>
                <span>·</span>
                <span>{selectedOrderInfo.customerName}</span>
                <span>·</span>
                <span>الموقع: {selectedOrderInfo.order.site || 'متجر'}</span>
                <span>·</span>
                <span className="font-mono tabular-nums">
                  إجمالي الطلب: {(Number(selectedOrderInfo.order.totalAmount) || 0).toLocaleString('en-US')} ر.ي
                </span>
                <span>·</span>
                <span className="font-mono tabular-nums text-emerald-700">
                  المدفوع: {(Number(selectedOrderInfo.order.paidAmount) || 0).toLocaleString('en-US')} ر.ي
                </span>
              </div>

              {previousReturnsForSelectedOrder.length > 0 && (
                <span className="text-[11px] font-bold text-amber-800 font-mono tabular-nums">
                  مسجل سابقاً على هذا الطلب: {previousReturnsForSelectedOrder.length} عملية (
                  {previousReturnsForSelectedOrder
                    .reduce((s, r) => s + (Number(r.amount) || 0), 0)
                    .toLocaleString('en-US')}{' '}
                  ر.ي)
                </span>
              )}
            </div>
          )}

          {/* Row 2: Amount + Wallet + Date */}
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
            <div className="md:col-span-4 space-y-1.5">
              <label className="text-xs font-bold text-slate-700 block">
                المبلغ المسحوب والمخصوم من الأرباح (ر.ي) *
              </label>
              <input
                type="number"
                min="1"
                step="any"
                required
                value={amount}
                onChange={e => setAmount(e.target.value)}
                placeholder="مثال: 15000"
                className="w-full px-3 py-2 text-xs font-mono font-bold rounded-xl border border-slate-200 bg-white focus:outline-none focus:border-[#1A3668]"
              />
            </div>

            <div className="md:col-span-5 space-y-1.5">
              <label className="text-xs font-bold text-slate-700 block">
                من أي محفظة / حساب انسحب المبلغ؟ *
              </label>
              <select
                value={selectedAccountId}
                onChange={e => setSelectedAccountId(e.target.value)}
                required
                className="w-full px-3 py-2 text-xs font-bold rounded-xl border border-slate-200 bg-white focus:outline-none focus:border-[#1A3668]"
              >
                <option value="">— اختر المحفظة أو الصندوق —</option>
                {activeWallets.map(acc => {
                  const bal = getAccountBalance(acc.id);
                  return (
                    <option key={acc.id} value={acc.id}>
                      {acc.name} ({acc.type}) — الرصيد: {bal.toLocaleString('en-US')} ر.ي
                    </option>
                  );
                })}
              </select>
            </div>

            <div className="md:col-span-3 space-y-1.5">
              <label className="text-xs font-bold text-slate-700 block">تاريخ العملية</label>
              <input
                type="date"
                value={returnDate}
                onChange={e => setReturnDate(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono rounded-xl border border-slate-200 bg-white focus:outline-none focus:border-[#1A3668]"
              />
            </div>
          </div>

          {/* Row 3: Reason + Notes */}
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
            <div className="md:col-span-6 space-y-1.5">
              <label className="text-xs font-bold text-slate-700 block">
                سبب {returnType === 'exchange' ? 'الاستبدال وتفاصيل القطعة' : 'الاسترجاع'} *
              </label>
              <input
                type="text"
                required
                value={reason}
                onChange={e => setReason(e.target.value)}
                placeholder={
                  returnType === 'exchange'
                    ? 'مثال: استبدال مقاس فستان أو فرق شحن استبدال...'
                    : 'مثال: قطعة تالفة / مقاس غير مناسب / إلغاء منتج بعد الشراء...'
                }
                className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 bg-white focus:outline-none focus:border-[#1A3668]"
              />
            </div>

            <div className="md:col-span-6 space-y-1.5">
              <label className="text-xs font-bold text-slate-700 block">ملاحظات إضافية (اختياري)</label>
              <input
                type="text"
                value={notes}
                onChange={e => setNotes(e.target.value)}
                placeholder="رقم مرجع الحوالة أو ملاحظة للعميل أو الإدارة..."
                className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 bg-white focus:outline-none focus:border-[#1A3668]"
              />
            </div>
          </div>

          {/* Financial Impact Preview & Submit */}
          <div className="pt-2 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="text-xs text-slate-600 space-y-0.5">
              {selectedWallet && numericAmount > 0 ? (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <Wallet className="w-3.5 h-3.5 text-slate-500" />
                    <span>رصيد {selectedWallet.name}:</span>
                    <span className="font-mono font-bold text-slate-800 tabular-nums">
                      {selectedWalletBalance.toLocaleString('en-US')} ر.ي
                    </span>
                    <span>←</span>
                    <span
                      className={`font-mono font-black tabular-nums ${
                        walletBalanceAfter < 0 ? 'text-rose-700' : 'text-emerald-700'
                      }`}
                    >
                      {walletBalanceAfter.toLocaleString('en-US')} ر.ي
                    </span>
                    {walletBalanceAfter < 0 && (
                      <span className="text-rose-700 font-bold">(تنبيه: الرصيد سيصبح بالسالب)</span>
                    )}
                  </div>
                  <div className="text-[11px] text-rose-700 font-semibold">
                    الأثر على الأرباح: خصم {numericAmount.toLocaleString('en-US')} ر.ي من صافي الأرباح (تحليلات المتجر وقائمة الدخل)
                  </div>
                </>
              ) : (
                <span>اختر الطلب وأدخل المبلغ والمحفظة لمعاينة الأثر المالي على المحفظة والأرباح.</span>
              )}
            </div>

            <button
              type="submit"
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-rose-700 hover:bg-rose-800 text-white text-xs font-bold transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>تأكيد السحب والخصم من الأرباح</span>
            </button>
          </div>
        </form>
      )}

      {/* Cancel Confirmation Dialog (In-UI Modal) */}
      {confirmCancelRecord && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 print:hidden">
          <div className="bg-white border border-slate-200 rounded-2xl max-w-md w-full p-5 space-y-4 shadow-xl">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-xl bg-amber-50 text-amber-700 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div>
                <h4 className="text-sm font-extrabold text-slate-900">
                  تأكيد إلغاء عملية #{confirmCancelRecord.returnNumber}
                </h4>
                <p className="text-xs text-slate-600 mt-1">
                  سيتم إصدار قيد عكسي لإلغاء العملية، وإرجاع مبلغ{' '}
                  <strong className="font-mono text-slate-900">
                    {Number(confirmCancelRecord.amount).toLocaleString('en-US')} ر.ي
                  </strong>{' '}
                  إلى محفظة <strong>{confirmCancelRecord.accountName}</strong> وإعادته لصافي الأرباح.
                </p>
              </div>
            </div>

            <div>
              <label className="text-xs font-bold text-slate-700 block mb-1">سبب الإلغاء (اختياري)</label>
              <input
                type="text"
                value={cancelReasonInput}
                onChange={e => setCancelReasonInput(e.target.value)}
                placeholder="مثال: إدخال خاطئ أو إلغاء طلب الاسترجاع من العميل..."
                className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 focus:outline-none focus:border-[#1A3668]"
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setConfirmCancelRecord(null);
                  setCancelReasonInput('');
                }}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
              >
                تراجع
              </button>
              <button
                type="button"
                onClick={handleConfirmCancel}
                className="px-4 py-2 rounded-xl bg-rose-700 hover:bg-rose-800 text-white text-xs font-bold cursor-pointer"
              >
                نعم، إلغاء واستعادة الرصيد
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Filters & Log Table */}
      <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
        <div className="p-4 border-b border-slate-200 space-y-3 print:hidden">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="relative flex-1 max-w-md">
              <Search className="w-4 h-4 text-slate-400 absolute right-3 top-2.5" />
              <input
                type="text"
                value={listSearch}
                onChange={e => setListSearch(e.target.value)}
                placeholder="بحث برقم العملية، رقم الطلب، اسم العميل، المحفظة أو السبب..."
                className="w-full pr-9 pl-3 py-2 text-xs rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:outline-none focus:border-[#1A3668]"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-xl">
                <button
                  type="button"
                  onClick={() => setTypeFilter('all')}
                  className={`px-3 py-1.5 rounded-lg text-[11px] font-bold cursor-pointer whitespace-nowrap ${
                    typeFilter === 'all' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600'
                  }`}
                >
                  الكل ({(returns || []).length})
                </button>
                <button
                  type="button"
                  onClick={() => setTypeFilter('return')}
                  className={`px-3 py-1.5 rounded-lg text-[11px] font-bold cursor-pointer whitespace-nowrap ${
                    typeFilter === 'return' ? 'bg-white text-rose-800 shadow-2xs' : 'text-slate-600'
                  }`}
                >
                  استرجاع ({stats.returnsCount})
                </button>
                <button
                  type="button"
                  onClick={() => setTypeFilter('exchange')}
                  className={`px-3 py-1.5 rounded-lg text-[11px] font-bold cursor-pointer whitespace-nowrap ${
                    typeFilter === 'exchange' ? 'bg-white text-[#1A3668] shadow-2xs' : 'text-slate-600'
                  }`}
                >
                  استبدال ({stats.exchangesCount})
                </button>
                <button
                  type="button"
                  onClick={() => setTypeFilter('cancelled')}
                  className={`px-3 py-1.5 rounded-lg text-[11px] font-bold cursor-pointer whitespace-nowrap ${
                    typeFilter === 'cancelled' ? 'bg-white text-slate-800 shadow-2xs' : 'text-slate-600'
                  }`}
                >
                  ملغاة ({stats.cancelledCount})
                </button>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 text-xs">
            <select
              value={walletFilter}
              onChange={e => setWalletFilter(e.target.value)}
              className="px-3 py-1.5 text-xs font-semibold rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:outline-none"
            >
              <option value="all">جميع المحافظ والحسابات</option>
              {accounts
                .filter(a => a.type !== 'حقوق ملكية')
                .map(acc => (
                  <option key={acc.id} value={String(acc.id)}>
                    {acc.name}
                  </option>
                ))}
            </select>

            <div className="flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-slate-400" />
              <input
                type="date"
                value={fromDate}
                onChange={e => setFromDate(e.target.value)}
                className="px-2 py-1.5 text-xs rounded-xl border border-slate-200 bg-slate-50 font-mono"
                title="من تاريخ"
              />
              <span className="text-slate-400">—</span>
              <input
                type="date"
                value={toDate}
                onChange={e => setToDate(e.target.value)}
                className="px-2 py-1.5 text-xs rounded-xl border border-slate-200 bg-slate-50 font-mono"
                title="إلى تاريخ"
              />
            </div>

            {(listSearch || typeFilter !== 'all' || walletFilter !== 'all' || fromDate || toDate) && (
              <button
                type="button"
                onClick={() => {
                  setListSearch('');
                  setTypeFilter('all');
                  setWalletFilter('all');
                  setFromDate('');
                  setToDate('');
                }}
                className="px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
              >
                إعادة ضبط الفلاتر
              </button>
            )}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-right text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-bold">
              <tr>
                <th className="py-3 px-4 whitespace-nowrap">رقم العملية</th>
                <th className="py-3 px-4 whitespace-nowrap">التاريخ</th>
                <th className="py-3 px-4 whitespace-nowrap">النوع</th>
                <th className="py-3 px-4 whitespace-nowrap">الطلب والعميل</th>
                <th className="py-3 px-4 whitespace-nowrap">المحفظة المسحوب منها</th>
                <th className="py-3 px-4">السبب والتفاصيل</th>
                <th className="py-3 px-4 text-left whitespace-nowrap">المبلغ (خصم من الأرباح)</th>
                <th className="py-3 px-4 whitespace-nowrap">الحالة</th>
                <th className="py-3 px-4 text-center whitespace-nowrap print:hidden">إجراءات</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredReturns.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-12 text-center text-slate-400 space-y-2">
                    <div className="text-sm font-bold text-slate-600">لا توجد عمليات استرجاع أو استبدال مسجلة</div>
                    <div className="text-xs text-slate-400">
                      اختر الطلب وأدخل المبلغ والمحفظة من النموذج أعلاه لتسجيل أول عملية وخصمها من الأرباح.
                    </div>
                  </td>
                </tr>
              ) : (
                filteredReturns.map(ret => {
                  const linkedOrder = orders.find(o => Number(o.id) === Number(ret.orderId));
                  const isCancelled = ret.status === 'cancelled';
                  const isExchange = ret.type === 'exchange';

                  return (
                    <tr
                      key={ret.id}
                      className={`transition-colors ${
                        isCancelled ? 'bg-slate-50/70 opacity-65' : 'hover:bg-slate-50/70'
                      }`}
                    >
                      <td className="py-3 px-4 font-mono font-bold text-slate-900 whitespace-nowrap">
                        {ret.returnNumber}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                        {ret.returnDate}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <span
                          className={`inline-block px-2 py-0.5 rounded-md border text-[11px] font-bold ${
                            isExchange
                              ? 'bg-sky-50 text-[#1A3668] border-sky-200'
                              : 'bg-rose-50 text-rose-800 border-rose-200'
                          }`}
                        >
                          {isExchange ? 'استبدال' : 'استرجاع'}
                        </span>
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          {linkedOrder && onOpenOrderInvoice ? (
                            <button
                              type="button"
                              onClick={() => onOpenOrderInvoice(linkedOrder)}
                              className="font-mono font-extrabold text-[#1A3668] hover:underline cursor-pointer"
                              title="عرض فاتورة الطلب"
                            >
                              طلب #{ret.orderNumber}
                            </button>
                          ) : (
                            <span className="font-mono font-extrabold text-slate-800">
                              طلب #{ret.orderNumber}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                          {ret.customerName || '—'}
                          {ret.customerCode ? ` (${ret.customerCode})` : ''}
                        </div>
                      </td>
                      <td className="py-3 px-4 font-bold text-slate-800 whitespace-nowrap">
                        {ret.accountName}
                      </td>
                      <td className="py-3 px-4 text-slate-700 max-w-xs">
                        <div className="font-semibold">{ret.reason}</div>
                        {ret.notes && (
                          <div className="text-[11px] text-slate-400 mt-0.5">{ret.notes}</div>
                        )}
                      </td>
                      <td className="py-3 px-4 text-left font-mono tabular-nums font-black whitespace-nowrap">
                        <span className={isCancelled ? 'line-through text-slate-400' : 'text-rose-700'}>
                          -{Number(ret.amount || 0).toLocaleString('en-US')} ر.ي
                        </span>
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        {isCancelled ? (
                          <span className="text-[11px] font-bold text-slate-500">ملغى (تم استرداد الرصيد)</span>
                        ) : (
                          <span className="text-[11px] font-bold text-emerald-700">مخصوم من المحفظة والأرباح</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-center whitespace-nowrap print:hidden">
                        <div className="inline-flex items-center gap-1.5">
                          {linkedOrder && onOpenOrderInvoice && (
                            <button
                              type="button"
                              onClick={() => onOpenOrderInvoice(linkedOrder)}
                              className="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer"
                              title="عرض فاتورة الطلب"
                            >
                              <FileText className="w-3 h-3" />
                              <span>الفاتورة</span>
                            </button>
                          )}

                          {!isCancelled && (
                            <button
                              type="button"
                              onClick={() => setConfirmCancelRecord(ret)}
                              className="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-bold cursor-pointer"
                              title="إلغاء العملية واستعادة الرصيد للمحفظة والأرباح"
                            >
                              إلغاء
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
