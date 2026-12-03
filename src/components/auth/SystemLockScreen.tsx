import React, { useState, useEffect } from 'react';
import { Lock, KeyRound, Eye, EyeOff, ShieldCheck, Smartphone, RefreshCw, AlertCircle, UserCheck } from 'lucide-react';
import { PWAInstallButton } from '../common/PWAInstallButton';
import { useFirebase } from '../../firebase/FirebaseContext';
import { setAuthSession } from '../../utils/authSession';
import { SyncAuthRole } from '../../types';
import topStoreLogo from '../../assets/logo';

interface SystemLockScreenProps {
  onUnlock: () => void;
  syncTime?: string | null;
}

export const SystemLockScreen: React.FC<SystemLockScreenProps> = ({ onUnlock }) => {
  const { connectCloudWithPasswordSession, authError } = useFirebase();
  const [password, setPassword] = useState('');
  const [selectedRole, setSelectedRole] = useState<SyncAuthRole>('owner');
  const [showPassword, setShowPassword] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (authError) {
      setErrorMsg(authError);
    }
  }, [authError]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setIsSubmitting(true);

    const trimmed = password.trim();
    if (!trimmed) {
      setIsSubmitting(false);
      setErrorMsg('يرجى إدخال كلمة مرور النظام.');
      return;
    }

    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: trimmed, role: selectedRole })
      });

      const json = await res.json().catch(() => null);

      if (!res.ok || !json?.success || !json?.token || !json?.firebaseProof) {
        setIsSubmitting(false);
        setErrorMsg(json?.message || 'كلمة المرور غير صحيحة أو تعذر التحقق من الخادم.');
        return;
      }

      // Store Bearer token & Firebase proof strictly in JS memory (never localStorage/sessionStorage)
      try {
        localStorage.removeItem('topstore_auth_session');
        sessionStorage.removeItem('topstore_session_auth');
      } catch {}

      setAuthSession({
        token: json.token,
        role: json.role || selectedRole,
        firebaseProof: json.firebaseProof,
        issuedAtMs: Number(json.issuedAtMs || Date.now()),
        expiresAtMs: Number(json.expiresAtMs || Date.now() + 24 * 60 * 60 * 1000)
      });

      // Establish Firebase Auth & verified store_sessions/{uid} gate before unlocking
      const cloudConnected = await connectCloudWithPasswordSession(
        json.firebaseProof,
        json.role || selectedRole
      );

      if (!cloudConnected) {
        setIsSubmitting(false);
        setErrorMsg(
          authError ||
            'تعذر تأسيس جلسة المزامنة مع Cloud Firestore. تأكد من الاتصال بالإنترنت ثم أعد المحاولة.'
        );
        return;
      }

      setIsSubmitting(false);
      onUnlock();
    } catch {
      setIsSubmitting(false);
      setErrorMsg('تعذر الاتصال بخادم التحقق الأمني. تأكد من الاتصال بالإنترنت وأعد المحاولة.');
    }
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

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700 flex items-center justify-between">
                <span>دور المستخدم / الصلاحية</span>
                <span className="text-[11px] text-slate-400 font-normal">مربوط بصلاحيات السحابة</span>
              </label>
              <div className="relative">
                <div className="absolute right-3.5 top-3 text-slate-400">
                  <UserCheck className="w-4 h-4" />
                </div>
                <select
                  value={selectedRole}
                  onChange={(e) => setSelectedRole(e.target.value as SyncAuthRole)}
                  className="w-full pr-10 pl-4 py-2.5 text-xs font-bold rounded-xl border border-slate-200 bg-slate-50/50 focus:bg-white focus:border-amber-500 text-slate-800"
                >
                  <option value="owner">المالك / المدير العام (صلاحية كاملة)</option>
                  <option value="accountant">محاسب (القيود والمالية والتسويات)</option>
                  <option value="manager">مدير تشغيل (الطلبات والشحنات والعملاء)</option>
                  <option value="cashier">أمين صندوق (سندات القبض والمصاريف)</option>
                  <option value="viewer">مشاهد فقط (استعراض بدون تعديل)</option>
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
                  required
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  autoComplete="current-password"
                  placeholder="أدخل كلمة المرور..."
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (errorMsg) setErrorMsg('');
                  }}
                  className={`w-full pr-10 pl-11 py-3 text-sm rounded-xl border bg-slate-50/50 focus:bg-white transition-all font-mono tracking-wider ${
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
                <div className="flex items-center gap-1.5 text-xs text-rose-600 font-bold pt-1">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  <span>{errorMsg}</span>
                </div>
              )}
            </div>

            <div className="p-3 bg-amber-50/70 border border-amber-200/60 rounded-xl flex items-start gap-2.5 text-xs text-amber-950">
              <Lock className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <div className="leading-relaxed">
                <span className="font-bold block text-slate-800">حماية وتفويض سحابي متكامل</span>
                <span className="text-[11px] text-slate-600">
                  يتم التحقق من كلمة المرور على الخادم وإصدار تفويض جلسة موثوق لقاعدة Cloud Firestore بدون تخزين كلمات مرور في المتصفح.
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
