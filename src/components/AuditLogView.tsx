import React, { useMemo, useState, useCallback } from 'react';
import {
  History,
  Search,
  Download,
  Printer,
  UserCheck,
  Laptop,
  Smartphone,
  Tablet,
  PlusCircle,
  Pencil,
  Trash2,
  Ban,
  ArrowLeftRight,
  LogIn,
  Settings,
  RotateCcw,
  ShieldCheck,
  Cloud,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  Calendar
} from 'lucide-react';
import { useStore } from '../context/StoreContext';
import { useFirebase, CloudAuditEntry } from '../firebase/FirebaseContext';
import { AuditLog } from '../types';
import { getActiveActorInfo, getAdminAccountFallbackLabel } from '../utils/authSession';

type ActionCategory = 'all' | 'create' | 'update' | 'delete' | 'cancel' | 'financial' | 'auth';
type ViewSourceTab = 'system' | 'cloud';

function classifyAction(rawAction: string): {
  category: Exclude<ActionCategory, 'all'>;
  label: string;
  badgeClass: string;
  Icon: React.FC<{ className?: string }>;
} {
  const act = (rawAction || '').trim();
  const upper = act.toUpperCase();

  if (
    upper === 'LOGIN' ||
    upper === 'LOGOUT' ||
    act.includes('دخول') ||
    act.includes('خروج')
  ) {
    return {
      category: 'auth',
      label: upper === 'LOGOUT' ? 'تسجيل خروج' : upper === 'LOGIN' ? 'تسجيل دخول' : act,
      badgeClass: 'bg-indigo-50 text-indigo-800 border-indigo-200',
      Icon: LogIn
    };
  }

  if (
    upper.includes('DELETE') ||
    upper === 'PURGE' ||
    upper === 'EMPTY_TRASH' ||
    act.includes('حذف') ||
    act.includes('تنظيف') ||
    act.includes('تصفير')
  ) {
    return {
      category: 'delete',
      label: upper === 'DELETE' ? 'حذف' : upper === 'PURGE' ? 'تصفير شامل' : upper === 'EMPTY_TRASH' ? 'إفراغ السلة' : act,
      badgeClass: 'bg-rose-50 text-rose-800 border-rose-200',
      Icon: Trash2
    };
  }

  if (
    upper.includes('CANCEL') ||
    upper === 'REVERSE' ||
    upper === 'LOCK' ||
    upper === 'CLOSE' ||
    act.includes('إلغاء') ||
    act.includes('عكس') ||
    act.includes('إقفال')
  ) {
    return {
      category: 'cancel',
      label:
        upper === 'CANCEL'
          ? 'إلغاء'
          : upper === 'REVERSE'
          ? 'قيد عكسي'
          : upper === 'LOCK'
          ? 'قفل نهائي'
          : upper === 'CLOSE'
          ? 'إقفال فترة'
          : act,
      badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
      Icon: Ban
    };
  }

  if (
    upper === 'PAYMENT' ||
    upper === 'TRANSFER' ||
    upper === 'DEPOSIT' ||
    upper === 'WITHDRAWAL' ||
    upper === 'COLLECT_DELIVERY' ||
    act.includes('سداد') ||
    act.includes('تحويل') ||
    act.includes('دفعة') ||
    act.includes('شراء جماعي')
  ) {
    return {
      category: 'financial',
      label:
        upper === 'PAYMENT'
          ? 'سند قبض / سداد'
          : upper === 'TRANSFER'
          ? 'تحويل مالي'
          : upper === 'COLLECT_DELIVERY'
          ? 'تحصيل توصيل'
          : upper === 'DEPOSIT'
          ? 'إيداع'
          : upper === 'WITHDRAWAL'
          ? 'سحب'
          : act,
      badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
      Icon: ArrowLeftRight
    };
  }

  if (
    upper.includes('CREATE') ||
    upper.includes('ADD') ||
    upper === 'RESTORE' ||
    upper === 'IMPORT' ||
    act.includes('إضافة') ||
    act.includes('تسجيل') ||
    act.includes('إنشاء') ||
    act.includes('استرجاع') ||
    act.includes('استعادة')
  ) {
    return {
      category: 'create',
      label:
        upper === 'CREATE'
          ? 'إضافة جديدة'
          : upper === 'RESTORE'
          ? 'استعادة'
          : upper === 'IMPORT'
          ? 'استيراد بيانات'
          : act,
      badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
      Icon: PlusCircle
    };
  }

  if (
    upper.includes('UPDATE') ||
    upper.includes('EDIT') ||
    upper.includes('RECONCILE') ||
    upper.includes('REOPEN') ||
    upper.includes('REPAIR') ||
    upper.includes('CONSOLIDATE') ||
    upper.includes('FIX') ||
    upper.includes('RESOLVE') ||
    act.includes('تعديل') ||
    act.includes('تحديث') ||
    act.includes('تسوية') ||
    act.includes('مطابقة') ||
    act.includes('إصلاح')
  ) {
    return {
      category: 'update',
      label:
        upper === 'UPDATE'
          ? 'تعديل'
          : upper === 'UPDATE_STATUS'
          ? 'تحديث حالة'
          : upper === 'UPDATE_SETTING'
          ? 'تحديث إعداد'
          : upper === 'RECONCILE'
          ? 'تسوية / مطابقة'
          : upper === 'REOPEN'
          ? 'إعادة فتح'
          : upper === 'CONSOLIDATE'
          ? 'دمج طلبات'
          : upper === 'RESOLVE_CONFLICT'
          ? 'حل تعارض مزامنة'
          : act,
      badgeClass: 'bg-sky-50 text-sky-800 border-sky-200',
      Icon: Pencil
    };
  }

  return {
    category: 'update',
    label: act || 'عملية',
    badgeClass: 'bg-slate-100 text-slate-800 border-slate-200',
    Icon: Settings
  };
}

function getEntityTypeLabel(entityType: string): { key: string; label: string } {
  const raw = (entityType || '').trim();
  const lower = raw.toLowerCase();

  if (lower === 'order') return { key: 'order', label: 'الطلبات' };
  if (lower === 'customer') return { key: 'customer', label: 'العملاء' };
  if (lower === 'payment') return { key: 'payment', label: 'سندات القبض والدفعات' };
  if (lower === 'expense') return { key: 'expense', label: 'المصاريف والتشغيل' };
  if (lower === 'account' || lower === 'financial_transaction' || lower === 'financialtransaction') {
    return { key: 'financial', label: 'الصناديق والمحافظ' };
  }
  if (lower === 'journalentry' || lower === 'journal_entry' || lower === 'chartaccount') {
    return { key: 'accounting', label: 'القيود وشجرة الحسابات' };
  }
  if (lower === 'purchase_batch' || lower === 'purchasebatch') {
    return { key: 'purchase_batch', label: 'دفعات الشراء (الفيزا)' };
  }
  if (lower === 'shipment') return { key: 'shipment', label: 'الشحنات الدولية' };
  if (
    lower === 'courier' ||
    lower === 'deliveryorder' ||
    lower === 'deliverytrip' ||
    lower === 'couriersettlement' ||
    lower === 'deliverycashcollection'
  ) {
    return { key: 'delivery', label: 'الموصلين والتوصيل' };
  }
  if (lower === 'worker') return { key: 'worker', label: 'العمال والصرفيات' };
  if (lower === 'installmentplan') return { key: 'installmentPlan', label: 'خطط الدفعات' };
  if (lower === 'receivable') return { key: 'receivable', label: 'الذمم المدينة' };
  if (
    lower.includes('marketing') ||
    lower === 'discount_code' ||
    lower === 'referral'
  ) {
    return { key: 'marketing', label: 'التسويق والإحالات' };
  }
  if (lower === 'fiscalperiod' || lower === 'fiscalyear') {
    return { key: 'fiscal', label: 'الفترات والسنوات المالية' };
  }
  if (lower === 'session') return { key: 'session', label: 'الجلسة وتسجيل الدخول' };
  if (lower === 'setting' || lower === 'sync_conflict' || lower === 'system') {
    return { key: 'system', label: 'الإعدادات والنظام' };
  }

  return { key: lower || 'other', label: raw || 'عام' };
}

function getLogTimestamp(log: AuditLog): string {
  return log.createdAt || log.timestamp || '';
}

function getLogActorDisplay(log: AuditLog): {
  accountKey: string;
  actorLabel: string;
  deviceName: string;
  deviceType: string;
} {
  const accountKey = log.actorAccountKey || '';
  const rawName = (log.actorName || log.performedBy || '').trim();
  const actorLabel =
    rawName ||
    (accountKey ? getAdminAccountFallbackLabel(accountKey) : '') ||
    log.actorRoleLabel ||
    'سجل تاريخي';
  const deviceName = (log.deviceName || '').trim();
  const deviceType = (log.deviceType || '').trim();
  return {
    accountKey,
    actorLabel,
    deviceName,
    deviceType
  };
}

function formatDateTimeArabic(isoStr: string): { date: string; time: string } {
  if (!isoStr) return { date: '—', time: '—' };
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return { date: isoStr, time: '' };
  const date = d.toLocaleDateString('en-GB', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const time = d.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
  return { date, time };
}

function getDeviceIcon(deviceType?: string) {
  if (deviceType === 'mobile') return Smartphone;
  if (deviceType === 'tablet') return Tablet;
  return Laptop;
}

export const AuditLogView: React.FC = () => {
  const { auditLogs, showNotification } = useStore();
  const { getRecentCloudAuditLogs, sessionAuthorized } = useFirebase();

  const [sourceTab, setSourceTab] = useState<ViewSourceTab>('system');
  const [searchTerm, setSearchTerm] = useState('');
  const [accountFilter, setAccountFilter] = useState<string>('all');
  const [deviceFilter, setDeviceFilter] = useState<string>('all');
  const [actionCategoryFilter, setActionCategoryFilter] = useState<ActionCategory>('all');
  const [sectionFilter, setSectionFilter] = useState<string>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [visibleLimit, setVisibleLimit] = useState(50);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const actorInfo = getActiveActorInfo();

  // Cloud Audit tab state
  const [cloudLogs, setCloudLogs] = useState<CloudAuditEntry[]>([]);
  const [loadingCloud, setLoadingCloud] = useState(false);
  const [cloudLoadedOnce, setCloudLoadedOnce] = useState(false);

  const loadCloudLogs = useCallback(async () => {
    if (!sessionAuthorized) return;
    setLoadingCloud(true);
    try {
      const list = await getRecentCloudAuditLogs();
      setCloudLogs(list);
      setCloudLoadedOnce(true);
    } catch (e) {
      console.warn('Failed to fetch cloud audit logs:', e);
    } finally {
      setLoadingCloud(false);
    }
  }, [getRecentCloudAuditLogs, sessionAuthorized]);

  // Sorted audit logs descending by timestamp
  const sortedLogs = useMemo(() => {
    return [...(auditLogs || [])].sort((a, b) => {
      const ta = new Date(getLogTimestamp(a) || 0).getTime();
      const tb = new Date(getLogTimestamp(b) || 0).getTime();
      if (tb !== ta) return tb - ta;
      return Number(b.id || 0) - Number(a.id || 0);
    });
  }, [auditLogs]);

  const uniqueDevices = useMemo(() => {
    const set = new Set<string>();
    sortedLogs.forEach(log => {
      if (log.deviceName) set.add(log.deviceName);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'ar'));
  }, [sortedLogs]);

  const uniqueSections = useMemo(() => {
    const map = new Map<string, string>();
    sortedLogs.forEach(log => {
      const { key, label } = getEntityTypeLabel(log.entityType);
      if (!map.has(key)) map.set(key, label);
    });
    return Array.from(map.entries()).map(([key, label]) => ({ key, label }));
  }, [sortedLogs]);

  // KPI metrics
  const metrics = useMemo(() => {
    const todayStr = new Date().toISOString().split('T')[0];
    let todayCount = 0;
    let sensitiveCount = 0;
    const rolesSet = new Set<string>();
    const devicesSet = new Set<string>();

    sortedLogs.forEach(log => {
      const ts = getLogTimestamp(log);
      if (ts.startsWith(todayStr)) todayCount++;
      const cls = classifyAction(log.action);
      if (cls.category === 'delete' || cls.category === 'cancel' || cls.category === 'update') {
        sensitiveCount++;
      }
      const actorDisp = getLogActorDisplay(log);
      if (actorDisp.actorLabel) rolesSet.add(actorDisp.actorLabel);
      if (actorDisp.deviceName) devicesSet.add(actorDisp.deviceName);
    });

    return {
      total: sortedLogs.length,
      today: todayCount,
      rolesCount: rolesSet.size,
      devicesCount: devicesSet.size,
      sensitive: sensitiveCount
    };
  }, [sortedLogs]);

  const uniqueActorAccounts = useMemo(() => {
    const map = new Map<string, string>();
    sortedLogs.forEach(log => {
      if (log.actorAccountKey === 'admin_1' || log.actorAccountKey === 'admin_2') {
        const label = (log.actorName || log.performedBy || '').trim() || getAdminAccountFallbackLabel(log.actorAccountKey);
        if (!map.has(log.actorAccountKey)) {
          map.set(log.actorAccountKey, label);
        }
      }
    });
    return Array.from(map.entries()).map(([key, label]) => ({ key, label }));
  }, [sortedLogs]);

  // Filtered logs
  const filteredLogs = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return sortedLogs.filter(log => {
      const actorDisp = getLogActorDisplay(log);
      const cls = classifyAction(log.action);
      const sec = getEntityTypeLabel(log.entityType);
      const ts = getLogTimestamp(log);
      const dateOnly = ts ? ts.split('T')[0] : '';

      if (accountFilter === 'historical') {
        if (log.actorAccountKey === 'admin_1' || log.actorAccountKey === 'admin_2') return false;
      } else if (accountFilter !== 'all' && actorDisp.accountKey !== accountFilter) {
        return false;
      }
      if (deviceFilter !== 'all' && actorDisp.deviceName !== deviceFilter) return false;
      if (actionCategoryFilter !== 'all' && cls.category !== actionCategoryFilter) return false;
      if (sectionFilter !== 'all' && sec.key !== sectionFilter) return false;
      if (fromDate && dateOnly && dateOnly < fromDate) return false;
      if (toDate && dateOnly && dateOnly > toDate) return false;

      if (q) {
        const haystack = [
          log.description,
          log.details,
          log.notes,
          log.action,
          cls.label,
          sec.label,
          actorDisp.actorLabel,
          actorDisp.accountKey,
          log.actorIdentifier,
          actorDisp.deviceName,
          log.entityLabel,
          log.entityId != null ? String(log.entityId) : '',
          log.oldValue,
          log.newValue
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }

      return true;
    });
  }, [
    sortedLogs,
    searchTerm,
    accountFilter,
    deviceFilter,
    actionCategoryFilter,
    sectionFilter,
    fromDate,
    toDate
  ]);

  const visibleLogs = useMemo(
    () => filteredLogs.slice(0, visibleLimit),
    [filteredLogs, visibleLimit]
  );

  const hasActiveFilters =
    Boolean(searchTerm.trim()) ||
    accountFilter !== 'all' ||
    deviceFilter !== 'all' ||
    actionCategoryFilter !== 'all' ||
    sectionFilter !== 'all' ||
    Boolean(fromDate) ||
    Boolean(toDate);

  const resetFilters = () => {
    setSearchTerm('');
    setAccountFilter('all');
    setDeviceFilter('all');
    setActionCategoryFilter('all');
    setSectionFilter('all');
    setFromDate('');
    setToDate('');
    setVisibleLimit(50);
  };

  const toggleExpand = (idKey: string) => {
    setExpandedIds(prev => ({ ...prev, [idKey]: !prev[idKey] }));
  };

  const handleExportCsv = () => {
    const headers = [
      'التاريخ',
      'الوقت',
      'الحساب الإداري (المنفّذ)',
      'الجهاز',
      'نوع العملية',
      'القسم',
      'رقم/مرجع السجل',
      'وصف العملية',
      'القيمة السابقة',
      'القيمة الجديدة'
    ];

    const escapeCsv = (val: any) => {
      const s = String(val ?? '').replace(/\r?\n/g, ' ').replace(/"/g, '""');
      return `"${s}"`;
    };

    const rows = filteredLogs.map(log => {
      const dt = formatDateTimeArabic(getLogTimestamp(log));
      const actorDisp = getLogActorDisplay(log);
      const cls = classifyAction(log.action);
      const sec = getEntityTypeLabel(log.entityType);
      return [
        dt.date,
        dt.time,
        actorDisp.actorLabel,
        actorDisp.deviceName || 'غير محدد',
        cls.label,
        sec.label,
        log.entityLabel || (log.entityId != null ? `#${log.entityId}` : ''),
        log.description || log.details || '',
        log.oldValue || log.previousValue || '',
        log.newValue || ''
      ]
        .map(escapeCsv)
        .join(',');
    });

    const csvContent = '\uFEFF' + [headers.map(escapeCsv).join(','), ...rows].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `topstore_audit_log_${new Date().toISOString().split('T')[0]}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    showNotification(`تم تصدير ${filteredLogs.length} سجل إلى ملف CSV بنجاح`, 'success');
  };

  const ActiveDeviceIcon = getDeviceIcon(actorInfo.deviceType);

  return (
    <div className="space-y-4">
      {/* Header & Active Role Identity Card */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-xl bg-slate-900 text-amber-400 flex items-center justify-center shrink-0">
              <History className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-lg font-extrabold text-slate-900">
                سجل النشاط والتدقيق المحاسبي
              </h2>
              <p className="text-xs text-slate-500">
                توثيق تلقائي لكل عملية مالية وإدارية مع اعتماد الحساب الإداري المنفّذ والجهاز المسجِّل
              </p>
            </div>
          </div>
        </div>

        {/* Active Account Display & Actions */}
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2.5 px-3 py-2 rounded-xl bg-slate-50 border border-slate-200">
            <div className="w-8 h-8 rounded-lg bg-amber-100 text-amber-900 flex items-center justify-center shrink-0">
              <UserCheck className="w-4 h-4" />
            </div>
            <div className="text-xs">
              <div className="font-bold text-slate-900">
                الحساب النشط: {actorInfo.performedBy}
              </div>
              <div className="text-[11px] text-slate-500 flex items-center gap-1 mt-0.5">
                <ActiveDeviceIcon className="w-3 h-3 inline text-slate-400" />
                <span>{actorInfo.deviceName}</span>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={handleExportCsv}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition-colors cursor-pointer print:hidden"
          >
            <Download className="w-4 h-4" />
            <span>تصدير CSV</span>
          </button>

          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold transition-colors cursor-pointer print:hidden"
          >
            <Printer className="w-4 h-4" />
            <span>طباعة</span>
          </button>
        </div>
      </div>

      {/* KPI Summary Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <div className="text-xs text-slate-500 font-semibold">إجمالي العمليات المسجلة</div>
          <div className="text-2xl font-extrabold text-slate-900 mt-1 font-mono tabular-nums">
            {metrics.total.toLocaleString('en-US')}
          </div>
          <div className="text-[11px] text-slate-400 mt-1">متزامن عبر كافة الأجهزة</div>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <div className="text-xs text-slate-500 font-semibold">عمليات اليوم</div>
          <div className="text-2xl font-extrabold text-emerald-700 mt-1 font-mono tabular-nums">
            {metrics.today.toLocaleString('en-US')}
          </div>
          <div className="text-[11px] text-slate-400 mt-1">مسجلة بتاريخ اليوم</div>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <div className="text-xs text-slate-500 font-semibold">الحسابات والأجهزة النشطة</div>
          <div className="text-2xl font-extrabold text-slate-900 mt-1 font-mono tabular-nums">
            {metrics.rolesCount} <span className="text-xs font-semibold text-slate-500">حساب</span>
            {' · '}
            {metrics.devicesCount} <span className="text-xs font-semibold text-slate-500">جهاز</span>
          </div>
          <div className="text-[11px] text-slate-400 mt-1">مسجلة في السجل التاريخي</div>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <div className="text-xs text-slate-500 font-semibold">تعديلات وحذف وإلغاء</div>
          <div className="text-2xl font-extrabold text-amber-700 mt-1 font-mono tabular-nums">
            {metrics.sensitive.toLocaleString('en-US')}
          </div>
          <div className="text-[11px] text-slate-400 mt-1">عمليات حساسة خاضعة للتدقيق</div>
        </div>
      </div>

      {/* View Source Tabs (System Audit Log vs Cloud Protected Log) */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-white border border-slate-200 rounded-2xl p-2 print:hidden">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSourceTab('system')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
              sourceTab === 'system'
                ? 'bg-slate-900 text-white'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <History className="w-4 h-4" />
            <span>سجل عمليات النظام الشامل ({sortedLogs.length})</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setSourceTab('cloud');
              if (!cloudLoadedOnce) void loadCloudLogs();
            }}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
              sourceTab === 'cloud'
                ? 'bg-slate-900 text-white'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <Cloud className="w-4 h-4" />
            <span>سجل المزامنة السحابي (Cloud Audit)</span>
          </button>
        </div>

        {sourceTab === 'cloud' && (
          <button
            type="button"
            onClick={() => void loadCloudLogs()}
            disabled={loadingCloud}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingCloud ? 'animate-spin' : ''}`} />
            <span>تحديث السجل السحابي</span>
          </button>
        )}
      </div>

      {sourceTab === 'cloud' ? (
        /* Cloud Firestore Audit Log View */
        <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
          <div className="p-4 border-b border-slate-100 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-emerald-700" />
              <span className="text-sm font-bold text-slate-900">
                آخر 20 عملية مزامنة وتوثيق سحابية محصّنة (غير قابلة للحذف)
              </span>
            </div>
            <span className="text-[11px] font-mono text-slate-400">cloud_audit_logs</span>
          </div>

          {loadingCloud ? (
            <div className="p-10 text-center text-xs text-slate-500">
              جارٍ جلب السجل المحصّن من Cloud Firestore...
            </div>
          ) : cloudLogs.length === 0 ? (
            <div className="p-10 text-center text-xs text-slate-500">
              لا توجد قيود سحابية مسجلة لهذه الجلسة بعد.
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {cloudLogs.map(entry => {
                const dt = formatDateTimeArabic(entry.createdAtIso);
                return (
                  <div
                    key={entry.id}
                    className="p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 hover:bg-slate-50/60"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="px-2 py-0.5 rounded-md text-[11px] font-bold bg-slate-100 text-slate-800 border border-slate-200 font-mono">
                          {entry.action}
                        </span>
                        {entry.entityType && (
                          <span className="text-xs text-slate-500">{entry.entityType}</span>
                        )}
                      </div>
                      <p className="text-xs font-semibold text-slate-800">{entry.details}</p>
                    </div>
                    <div className="text-[11px] text-slate-500 font-mono tabular-nums shrink-0 text-left">
                      <div>{dt.date}</div>
                      <div>{dt.time}</div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Filter Toolbar */}
          <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3 print:hidden">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-2.5">
              {/* Search */}
              <div className="relative lg:col-span-2">
                <Search className="w-4 h-4 text-slate-400 absolute right-3 top-2.5" />
                <input
                  type="text"
                  value={searchTerm}
                  onChange={e => {
                    setSearchTerm(e.target.value);
                    setVisibleLimit(50);
                  }}
                  placeholder="بحث في الوصف، اسم الحساب الإداري، الجهاز، أو رقم الطلب/السند..."
                  className="w-full pr-9 pl-3 py-2 text-xs rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:outline-none focus:border-amber-500"
                />
              </div>

              {/* Filter by Admin Account */}
              <select
                value={accountFilter}
                onChange={e => {
                  setAccountFilter(e.target.value);
                  setVisibleLimit(50);
                }}
                className="px-3 py-2 text-xs font-semibold rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:outline-none focus:border-amber-500"
              >
                <option value="all">الحساب الإداري (المنفّذ): الكل</option>
                <option value="admin_1">
                  {uniqueActorAccounts.find(a => a.key === 'admin_1')?.label || 'المسؤول الأول (Admin 1)'}
                </option>
                <option value="admin_2">
                  {uniqueActorAccounts.find(a => a.key === 'admin_2')?.label || 'المسؤول الثاني (Admin 2)'}
                </option>
                <option value="historical">سجلات تاريخية / نظامية سابقة</option>
              </select>

              {/* Filter by Device */}
              <select
                value={deviceFilter}
                onChange={e => {
                  setDeviceFilter(e.target.value);
                  setVisibleLimit(50);
                }}
                className="px-3 py-2 text-xs font-semibold rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:outline-none focus:border-amber-500"
              >
                <option value="all">الجهاز: الكل ({uniqueDevices.length})</option>
                {uniqueDevices.map(dev => (
                  <option key={dev} value={dev}>
                    {dev}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              {/* Filter by Action Type */}
              <select
                value={actionCategoryFilter}
                onChange={e => {
                  setActionCategoryFilter(e.target.value as ActionCategory);
                  setVisibleLimit(50);
                }}
                className="px-3 py-2 text-xs font-semibold rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:outline-none focus:border-amber-500"
              >
                <option value="all">نوع العملية: الكل</option>
                <option value="create">إضافة / إنشاء / استعادة</option>
                <option value="update">تعديل / تحديث / تسوية</option>
                <option value="financial">تحصيل / سداد / تحويل مالي</option>
                <option value="cancel">إلغاء / عكس / إقفال</option>
                <option value="delete">حذف / تصفير</option>
                <option value="auth">تسجيل دخول وخروج</option>
              </select>

              {/* Filter by Section */}
              <select
                value={sectionFilter}
                onChange={e => {
                  setSectionFilter(e.target.value);
                  setVisibleLimit(50);
                }}
                className="px-3 py-2 text-xs font-semibold rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:outline-none focus:border-amber-500"
              >
                <option value="all">القسم: الكل</option>
                {uniqueSections.map(sec => (
                  <option key={sec.key} value={sec.key}>
                    {sec.label}
                  </option>
                ))}
              </select>

              {/* From Date */}
              <div className="relative">
                <Calendar className="w-3.5 h-3.5 text-slate-400 absolute right-3 top-2.5 pointer-events-none" />
                <input
                  type="date"
                  value={fromDate}
                  onChange={e => {
                    setFromDate(e.target.value);
                    setVisibleLimit(50);
                  }}
                  className="w-full pr-8 pl-2 py-2 text-xs rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:outline-none focus:border-amber-500 font-mono"
                  title="من تاريخ"
                />
              </div>

              {/* To Date */}
              <div className="relative">
                <Calendar className="w-3.5 h-3.5 text-slate-400 absolute right-3 top-2.5 pointer-events-none" />
                <input
                  type="date"
                  value={toDate}
                  onChange={e => {
                    setToDate(e.target.value);
                    setVisibleLimit(50);
                  }}
                  className="w-full pr-8 pl-2 py-2 text-xs rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:outline-none focus:border-amber-500 font-mono"
                  title="إلى تاريخ"
                />
              </div>
            </div>

            {/* Active Filter Summary */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
              <span className="text-slate-500 font-semibold tabular-nums">
                عرض {visibleLogs.length.toLocaleString('en-US')} من أصل{' '}
                {filteredLogs.length.toLocaleString('en-US')} عملية مطابقة
              </span>

              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={resetFilters}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>إعادة ضبط الفلاتر</span>
                </button>
              )}
            </div>
          </div>

          {/* Empty State */}
          {filteredLogs.length === 0 ? (
            <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center space-y-2">
              <History className="w-8 h-8 text-slate-300 mx-auto" />
              <p className="text-sm font-bold text-slate-700">
                لا توجد عمليات مطابقة لمعايير البحث الحالية
              </p>
              <p className="text-xs text-slate-500">
                جرّب تعديل الفلاتر أو مسح حقل البحث لعرض كافة العمليات المسجلة
              </p>
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={resetFilters}
                  className="mt-2 inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-bold cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>عرض كافة العمليات</span>
                </button>
              )}
            </div>
          ) : (
            <>
              {/* Desktop Table View */}
              <div className="hidden md:block bg-white border border-slate-200 rounded-2xl overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-right text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-bold">
                      <tr>
                        <th className="py-3 px-4 whitespace-nowrap">التاريخ والوقت</th>
                        <th className="py-3 px-4 whitespace-nowrap">الحساب الإداري (المنفّذ)</th>
                        <th className="py-3 px-4 whitespace-nowrap">نوع العملية</th>
                        <th className="py-3 px-4 whitespace-nowrap">القسم</th>
                        <th className="py-3 px-4">تفاصيل العملية</th>
                        <th className="py-3 px-4 whitespace-nowrap text-center">مقارنة</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {visibleLogs.map((log, index) => {
                        const dt = formatDateTimeArabic(getLogTimestamp(log));
                        const actorDisp = getLogActorDisplay(log);
                        const cls = classifyAction(log.action);
                        const sec = getEntityTypeLabel(log.entityType);
                        const DevIcon = getDeviceIcon(actorDisp.deviceType);
                        const ActionIcon = cls.Icon;
                        const rowKey = `${log.id}_${index}`;
                        const hasDetails = Boolean(
                          log.oldValue ||
                            log.previousValue ||
                            log.newValue ||
                            log.notes ||
                            log.beforeData ||
                            log.afterData
                        );
                        const isExpanded = Boolean(expandedIds[rowKey]);

                        return (
                          <React.Fragment key={rowKey}>
                            <tr className="hover:bg-slate-50/80 align-top transition-colors">
                              <td className="py-3 px-4 whitespace-nowrap font-mono tabular-nums text-slate-600">
                                <div className="font-bold text-slate-800">{dt.date}</div>
                                <div className="text-[11px] text-slate-400">{dt.time}</div>
                              </td>

                              <td className="py-3 px-4 min-w-[190px]">
                                <div className="font-bold text-slate-900">{actorDisp.actorLabel}</div>
                                {actorDisp.accountKey && (
                                  <div className="text-[10px] font-mono text-emerald-700 mt-0.5">
                                    {actorDisp.accountKey}
                                  </div>
                                )}
                                {actorDisp.deviceName && (
                                  <div className="text-[11px] text-slate-500 mt-0.5 flex items-center gap-1">
                                    <DevIcon className="w-3 h-3 text-slate-400 shrink-0" />
                                    <span>{actorDisp.deviceName}</span>
                                  </div>
                                )}
                              </td>

                              <td className="py-3 px-4 whitespace-nowrap">
                                <span
                                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-bold ${cls.badgeClass}`}
                                >
                                  <ActionIcon className="w-3.5 h-3.5 shrink-0" />
                                  <span>{cls.label}</span>
                                </span>
                              </td>

                              <td className="py-3 px-4 whitespace-nowrap">
                                <div className="font-semibold text-slate-800">{sec.label}</div>
                                {(log.entityLabel || log.entityId != null) && (
                                  <div className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5">
                                    {log.entityLabel || `#${log.entityId}`}
                                  </div>
                                )}
                              </td>

                              <td className="py-3 px-4 text-slate-700 leading-relaxed max-w-md">
                                <div>{log.description || log.details || '—'}</div>
                                {log.notes && (
                                  <div className="text-[11px] text-slate-500 mt-1">
                                    ملاحظة: {log.notes}
                                  </div>
                                )}
                              </td>

                              <td className="py-3 px-4 text-center whitespace-nowrap">
                                {hasDetails ? (
                                  <button
                                    type="button"
                                    onClick={() => toggleExpand(rowKey)}
                                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-bold cursor-pointer"
                                  >
                                    <span>التفاصيل</span>
                                    {isExpanded ? (
                                      <ChevronUp className="w-3.5 h-3.5" />
                                    ) : (
                                      <ChevronDown className="w-3.5 h-3.5" />
                                    )}
                                  </button>
                                ) : (
                                  <span className="text-slate-300">—</span>
                                )}
                              </td>
                            </tr>

                            {isExpanded && hasDetails && (
                              <tr className="bg-slate-50/70">
                                <td colSpan={6} className="px-4 py-3">
                                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                                    {(log.oldValue || log.previousValue) && (
                                      <div className="bg-white border border-slate-200 rounded-xl p-3">
                                        <span className="text-[11px] font-bold text-rose-700 block mb-1">
                                          القيمة السابقة
                                        </span>
                                        <span className="font-mono text-slate-700 break-words">
                                          {log.oldValue || log.previousValue}
                                        </span>
                                      </div>
                                    )}
                                    {log.newValue && (
                                      <div className="bg-white border border-slate-200 rounded-xl p-3">
                                        <span className="text-[11px] font-bold text-emerald-700 block mb-1">
                                          القيمة الجديدة
                                        </span>
                                        <span className="font-mono text-slate-700 break-words">
                                          {log.newValue}
                                        </span>
                                      </div>
                                    )}
                                    {log.beforeData && (
                                      <div className="bg-white border border-slate-200 rounded-xl p-3">
                                        <span className="text-[11px] font-bold text-slate-600 block mb-1">
                                          بيانات ما قبل التعديل
                                        </span>
                                        <pre
                                          className="text-[11px] font-mono text-slate-600 overflow-x-auto whitespace-pre-wrap"
                                          dir="ltr"
                                        >
                                          {JSON.stringify(log.beforeData, null, 2)}
                                        </pre>
                                      </div>
                                    )}
                                    {log.afterData && (
                                      <div className="bg-white border border-slate-200 rounded-xl p-3">
                                        <span className="text-[11px] font-bold text-slate-600 block mb-1">
                                          بيانات ما بعد التعديل
                                        </span>
                                        <pre
                                          className="text-[11px] font-mono text-slate-600 overflow-x-auto whitespace-pre-wrap"
                                          dir="ltr"
                                        >
                                          {JSON.stringify(log.afterData, null, 2)}
                                        </pre>
                                      </div>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Mobile Cards View */}
              <div className="md:hidden space-y-2.5">
                {visibleLogs.map((log, index) => {
                  const dt = formatDateTimeArabic(getLogTimestamp(log));
                  const actorDisp = getLogActorDisplay(log);
                  const cls = classifyAction(log.action);
                  const sec = getEntityTypeLabel(log.entityType);
                  const DevIcon = getDeviceIcon(actorDisp.deviceType);
                  const ActionIcon = cls.Icon;
                  const rowKey = `mob_${log.id}_${index}`;
                  const hasDetails = Boolean(
                    log.oldValue ||
                      log.previousValue ||
                      log.newValue ||
                      log.beforeData ||
                      log.afterData
                  );
                  const isExpanded = Boolean(expandedIds[rowKey]);

                  return (
                    <div
                      key={rowKey}
                      className="bg-white border border-slate-200 rounded-2xl p-3.5 space-y-2.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-lg border text-[11px] font-bold ${cls.badgeClass}`}
                        >
                          <ActionIcon className="w-3 h-3 shrink-0" />
                          <span>{cls.label}</span>
                        </span>
                        <span className="text-[11px] font-mono tabular-nums text-slate-400">
                          {dt.date} · {dt.time}
                        </span>
                      </div>

                      <p className="text-xs font-semibold text-slate-800 leading-relaxed">
                        {log.description || log.details || '—'}
                      </p>

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-[11px] text-slate-500">
                        <div>
                          <span className="font-bold text-slate-800">{actorDisp.actorLabel}</span>
                          {actorDisp.deviceName && (
                            <span className="inline-flex items-center gap-1 mr-1.5">
                              · <DevIcon className="w-3 h-3" /> {actorDisp.deviceName}
                            </span>
                          )}
                        </div>
                        <span className="font-semibold text-slate-600">{sec.label}</span>
                      </div>

                      {hasDetails && (
                        <div>
                          <button
                            type="button"
                            onClick={() => toggleExpand(rowKey)}
                            className="text-[11px] font-bold text-amber-700 flex items-center gap-1 cursor-pointer"
                          >
                            <span>{isExpanded ? 'إخفاء المقارنة' : 'عرض القيم السابقة والجديدة'}</span>
                            {isExpanded ? (
                              <ChevronUp className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronDown className="w-3.5 h-3.5" />
                            )}
                          </button>
                          {isExpanded && (
                            <div className="mt-2 space-y-2 text-[11px]">
                              {(log.oldValue || log.previousValue) && (
                                <div className="p-2 rounded-xl bg-rose-50/70 border border-rose-200">
                                  <span className="font-bold text-rose-800">السابق: </span>
                                  <span className="font-mono text-slate-700">
                                    {log.oldValue || log.previousValue}
                                  </span>
                                </div>
                              )}
                              {log.newValue && (
                                <div className="p-2 rounded-xl bg-emerald-50/70 border border-emerald-200">
                                  <span className="font-bold text-emerald-800">الجديد: </span>
                                  <span className="font-mono text-slate-700">{log.newValue}</span>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Load More Pagination */}
              {visibleLogs.length < filteredLogs.length && (
                <div className="text-center pt-2 print:hidden">
                  <button
                    type="button"
                    onClick={() => setVisibleLimit(prev => prev + 50)}
                    className="px-5 py-2.5 rounded-xl bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 text-xs font-bold cursor-pointer"
                  >
                    عرض 50 عملية إضافية ({filteredLogs.length - visibleLogs.length} متبقية)
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
};
