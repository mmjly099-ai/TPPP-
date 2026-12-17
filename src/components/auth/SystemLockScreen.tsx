import React, { useState, useEffect } from 'react';
import {
  Lock,
  KeyRound,
  Eye,
  EyeOff,
  ShieldCheck,
  Smartphone,
  RefreshCw,
  AlertCircle,
  UserCheck,
  CheckCircle2,
  Mail
} from 'lucide-react';
import { PWAInstallButton } from '../common/PWAInstallButton';
import { useFirebase } from '../../firebase/FirebaseContext';
import { APPROVED_OWNER_EMAIL, isApprovedOwnerEmail, setAuthSession } from '../../utils/authSession';
import { SyncAuthRole } from '../../types';
import topStoreLogo from '../../assets/logo';

interface SystemLockScreenProps {
  onUnlock: () => void;
  syncTime?: string | null;
}

export const SystemLockScreen: React.FC<SystemLockScreenProps> = ({ onUnlock }) => {
  const {
    currentUser,
    connectCloudWithPasswordSession,
    signInWithGoogleOwner,
    authError
  } = useFirebase();

  const [password, setPassword] = useState('');
  const [selectedRole, setSelectedRole] = useState<SyncAuthRole>('owner');
  const [showPassword, setShowPassword] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isLinkingGoogle, setIsLinkingGoogle] = useState(false);

  const isOwnerGoogleVerified =
    Boolean(currentUser) &&
    !currentUser?.isAnonymous &&
    isApprovedOwnerEmail(currentUser?.email) &&
    currentUser?.emailVerified === true;

  useEffect(() => {
    if (authError) {
      setErrorMsg(authError);
    }
  }, [authError]);

  const handleLinkGoogleOwner = async () => {
    setErrorMsg('');
    setIsLinkingGoogle(true);
    try {
      const res = await signInWithGoogleOwner();
      if (!res.ok && res.errorMessage) {
        setErrorMsg(res.errorMessage);
      }
    } finally {
      setIsLinkingGoogle(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setIsSubmitting(true);

    const trimmed = password.replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '').trim();
    if (!trimmed) {
      setIsSubmitting(false);
      setErrorMsg('يرجى إدخال كلمة مرور النظام.');
      return;
    }

    let token = '';
    let role: SyncAuthRole = selectedRole;
    let firebaseProof = '';
    let issuedAtMs = Date.now();
    let expiresAtMs = issuedAtMs + 24 * 60 * 60 * 1000;

    try {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timeoutId = controller ? setTimeout(() => controller.abort(), 8000) : null;
      let res: Response;
      try {
        res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            password: trimmed,
            role: selectedRole
          }),
          ...(controller ? { signal: controller.signal } : {})
        });
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }

      const contentType = res.headers.get('content-type') || '';
      const json = contentType.includes('application/json') ? await res.json().catch(() => null) : null;

      if (res.ok && json?.success && json?.token && json?.firebaseProof) {
        token = String(json.token);
        role = (json.role as SyncAuthRole) || selectedRole;
        firebaseProof = String(json.firebaseProof);
        issuedAtMs = Number(json.issuedAtMs || issuedAtMs);
        expiresAtMs = Number(json.expiresAtMs || expiresAtMs);
      } else if ((res.status === 401 || res.status === 403 || res.status === 429) && json?.message) {
        setIsSubmitting(false);
        setErrorMsg(String(json.message));
        return;
      } else {
        setIsSubmitting(false);
        setErrorMsg('تعذر الاتصال بخادم التحقق الخلفي. تأكد من الاتصال بالإنترنت ثم أعد المحاولة.');
        return;
      }
    } catch {
      setIsSubmitting(false);
      setErrorMsg('تعذر الاتصال بخادم التحقق الخلفي. تأكد من الاتصال بالإنترنت ثم أعد المحاولة.');
      return;
    }

    // Store Bearer token & Firebase proof strictly in JS memory (never localStorage/sessionStorage)
    try {
      localStorage.removeItem('topstore_auth_session');
      sessionStorage.removeItem('topstore_session_auth');
    } catch {
      // ignore storage errors
    }

    const ownerEmail =
      currentUser?.email && isApprovedOwnerEmail(currentUser.email)
        ? currentUser.email.trim().toLowerCase()
        : APPROVED_OWNER_EMAIL;
    const ownerAccountKey = ownerEmail === APPROVED_OWNER_EMAIL ? 'admin_1' : 'admin_2';
    const ownerAccountName = `مالك المتجر (${ownerEmail})`;

    setAuthSession({
      token,
      role: 'owner',
      firebaseProof,
      issuedAtMs,
      expiresAtMs,
      accountKey: ownerAccountKey,
      accountName: ownerAccountName,
      identifier: ownerEmail
    });

    // Establish verified Firebase owner Auth & store_sessions/{uid} gate before unlocking
    const cloudConnected = await connectCloudWithPasswordSession(firebaseProof, 'owner', trimmed);

    if (!cloudConnected) {
      setIsSubmitting(false);
      setErrorMsg((prev) =>
        prev ||
        authError ||
        `يرجى ربط الحساب المعتمد (${APPROVED_OWNER_EMAIL}) عبر زر Google أعلاه لإتمام الاتصال بقاعدة البيانات السحابية.`
      );
      return;
    }

    setIsSubmitting(false);
    onUnlock();
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-gradient-to-br from-slate-900 via-slate-800 to-amber-950 flex items-center justify-center p-4 min-h-screen overflow-y-auto"
      dir="rtl"
    >
      <div className="w-full max-w-md bg-white rounded-3xl shadow-2xl overflow-hidden border border-amber-500/20 relative my-auto">
        <div className="h-2 bg-gradient-to-r from-amber-500 via-amber-400 to-amber-600" />

        <div className="p-6 sm:p-8 space-y-5">
          <div className="text-center space-y-2">
            <div className="w-20 h-20 rounded-2xl bg-white p-1 border-2 border-amber-500 shadow-xl mx-auto overflow-hidden flex items-center justify-center">
              <img
                src={topStoreLogo}
                alt="شعار توب ستور TOP STORE"
                className="w-full h-full object-contain"
              />
            </div>

            <h1 className="text-xl font-black text-slate-900 pt-2 tracking-tight">
              توب ستور | TOP STORE
            </h1>
            <p className="text-xs text-slate-500 font-medium">
              نظام إدارة الطلبيات والحسابات والتشغيل المالي المتزامن
            </p>
          </div>

          <div className="p-3 bg-amber-50/80 border border-amber-200/70 rounded-2xl flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-amber-100 text-amber-800 flex items-center justify-center shrink-0">
                <Smartphone className="w-4 h-4" />
              </div>
              <div className="text-right min-w-0">
                <div className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                  <span>تزامن سحابي فوري موحد</span>
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
                </div>
                <p className="text-[11px] text-slate-500 truncate">
                  Cloud Firestore هو المصدر الرئيسي لكافة الأجهزة
                </p>
              </div>
            </div>
            <PWAInstallButton />
          </div>

          {/* Approved Owner Cloud Account Status */}
          <div
            className={`p-3 rounded-2xl border flex items-center justify-between gap-2.5 ${
              isOwnerGoogleVerified
                ? 'bg-emerald-50/90 border-emerald-200'
                : 'bg-slate-50 border-slate-200'
            }`}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <div
                className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${
                  isOwnerGoogleVerified
                    ? 'bg-emerald-100 text-emerald-700'
                    : 'bg-amber-100 text-amber-700'
                }`}
              >
                {isOwnerGoogleVerified ? (
                  <CheckCircle2 className="w-4 h-4" />
                ) : (
                  <Mail className="w-4 h-4" />
                )}
              </div>
              <div className="min-w-0">
                <div className="text-[11px] font-bold text-slate-800">
                  {isOwnerGoogleVerified ? 'الحساب المعتمد متصل' : 'الحساب المعتمد للدخول الحصري'}
                </div>
                <div className="text-[11px] font-mono text-slate-600 truncate" dir="ltr">
                  {isOwnerGoogleVerified ? currentUser?.email : APPROVED_OWNER_EMAIL}
                </div>
              </div>
            </div>

            {!isOwnerGoogleVerified && (
              <button
                type="button"
                onClick={() => void handleLinkGoogleOwner()}
                disabled={isLinkingGoogle || isSubmitting}
                className="shrink-0 px-3 py-1.5 rounded-xl bg-white hover:bg-amber-50 border border-amber-300 text-amber-900 text-[11px] font-bold shadow-2xs transition-colors cursor-pointer disabled:opacity-60"
              >
                {isLinkingGoogle ? 'جارٍ الربط...' : 'ربط Google'}
              </button>
            )}
          </div>

          <form onSubmit={handleSubmit} autoComplete="off" className="space-y-4">
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700 flex items-center justify-between">
                <span>دور المستخدم / الصلاحية</span>
                <span className="text-[11px] text-slate-400 font-normal">دخول حصري للمالك</span>
              </label>
              <div className="relative">
                <div className="absolute right-3.5 top-3 text-amber-600">
                  <UserCheck className="w-4 h-4" />
                </div>
                <select
                  value={selectedRole}
                  onChange={(e) => setSelectedRole(e.target.value as SyncAuthRole)}
                  className="w-full pr-10 pl-4 py-2.5 text-xs font-bold rounded-xl border border-slate-200 bg-slate-50/50 focus:bg-white focus:border-amber-500 text-slate-800"
                >
                  <option value="owner">المالك / المدير العام (صلاحية كاملة)</option>
                </select>
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700 flex items-center justify-between">
                <span>كلمة مرور النظام</span>
                <span className="text-[11px] text-slate-400 font-normal">يتم التحقق عبر الخادم المشفر</span>
              </label>

              <div className="relative">
                <div className="absolute right-3.5 top-3.5 text-slate-400">
                  <KeyRound className="w-4 h-4" />
                </div>

                <input
                  type={showPassword ? 'text' : 'password'}
                  name="topstore-unlock-passcode"
                  dir="ltr"
                  required
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  autoComplete="new-password"
                  placeholder="أدخل كلمة المرور..."
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (errorMsg) setErrorMsg('');
                  }}
                  className={`w-full pr-10 pl-11 py-3 text-sm rounded-xl border bg-slate-50/50 focus:bg-white transition-all font-mono tracking-wider text-left placeholder:text-right ${
                    errorMsg
                      ? 'border-rose-400 focus:border-rose-500 focus:ring-2 focus:ring-rose-100 text-rose-900'
                      : 'border-slate-200 focus:border-amber-500 focus:ring-2 focus:ring-amber-100 text-slate-800'
                  }`}
                />

                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute left-3.5 top-3.5 text-slate-400 hover:text-slate-600 cursor-pointer p-0.5"
                  title={showPassword ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'}
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>

              {errorMsg && (
                <div className="flex items-start gap-1.5 text-xs text-rose-600 font-bold pt-1">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>{errorMsg}</span>
                </div>
              )}
            </div>

            <div className="p-3 bg-amber-50/70 border border-amber-200/60 rounded-xl flex items-start gap-2.5 text-xs text-amber-950">
              <Lock className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <div className="leading-relaxed">
                <span className="font-bold block text-slate-800">حماية وتفويض سحابي حصري</span>
                <span className="text-[11px] text-slate-600">
                  الدخول مقصور على الحساب المعتمد ({APPROVED_OWNER_EMAIL}) مع التحقق من كلمة المرور على الخادم بدون تخزين أي كلمات مرور في المتصفح.
                </span>
              </div>
            </div>

            <button
              type="submit"
              disabled={isSubmitting}
              className="w-full py-3.5 px-4 rounded-2xl bg-gradient-to-r from-amber-500 via-amber-600 to-amber-500 hover:from-amber-600 hover:to-amber-600 text-white text-sm font-bold shadow-lg shadow-amber-500/25 transition-all transform active:scale-[0.99] cursor-pointer flex items-center justify-center gap-2 disabled:opacity-75"
            >
              {isSubmitting ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  <span>جارٍ التحقق السحابي والمزامنة...</span>
                </>
              ) : (
                <>
                  <ShieldCheck className="w-4 h-4" />
                  <span>دخول النظام ومزامنة أحدث البيانات</span>
                </>
              )}
            </button>
          </form>

          <div className="pt-2 border-t border-slate-100 text-center">
            <p className="text-[11px] text-slate-400">
              نظام محمي ومشفر • متجر توب ستور اليمن
            </p>
          </div>
        </div>
      </div>
    </div>
  );
};
