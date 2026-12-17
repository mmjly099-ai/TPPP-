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
  Mail,
  ArrowRight,
  CheckCircle2
} from 'lucide-react';
import { PWAInstallButton } from '../common/PWAInstallButton';
import { useFirebase } from '../../firebase/FirebaseContext';
import { setAuthSession, isValidAdminAccountKey, CloudAuthMode, getAuthSession } from '../../utils/authSession';
import { AdminAccountKey } from '../../types';
import topStoreLogo from '../../assets/logo';

interface SystemLockScreenProps {
  onUnlock: () => void;
  syncTime?: string | null;
}

interface AuthPolicyStatus {
  maxAccounts: number;
  selfRegistrationEnabled: boolean;
  configuredCount: number;
  ready: boolean;
  duplicateIdentifier?: boolean;
  missingSlots?: string[];
  cloudAuthMethod?: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const SystemLockScreen: React.FC<SystemLockScreenProps> = ({ onUnlock }) => {
  const {
    connectCloudWithPasswordSession,
    signInCloudWithGoogle,
    signInCloudWithEmailPassword,
    logout,
    authError,
    cloudAuthIssue
  } = useFirebase();

  const [step, setStep] = useState<'credentials' | 'cloud_auth'>('credentials');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [verifiedStep1, setVerifiedStep1] = useState<{
    accountKey: AdminAccountKey;
    accountName: string;
    expectedEmail?: string;
  } | null>(null);

  const [firebaseEmail, setFirebaseEmail] = useState('');
  const [firebasePassword, setFirebasePassword] = useState('');
  const [showFirebasePassword, setShowFirebasePassword] = useState(false);
  const [showEmailForm, setShowEmailForm] = useState(false);

  const [errorMsg, setErrorMsg] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [policyStatus, setPolicyStatus] = useState<AuthPolicyStatus | null>(null);

  useEffect(() => {
    if (authError) {
      setErrorMsg(authError);
    }
  }, [authError]);

  useEffect(() => {
    if (
      step === 'cloud_auth' &&
      (cloudAuthIssue === 'provider_disabled' ||
        cloudAuthIssue === 'email_mismatch' ||
        cloudAuthIssue === 'popup_blocked')
    ) {
      setShowEmailForm(true);
    }
  }, [cloudAuthIssue, step]);

  const [policyError, setPolicyError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch('/api/auth/policy')
      .then(async (r) => {
        const json = await r.json().catch(() => null);
        return { ok: r.ok, status: r.status, json };
      })
      .then(({ ok, status, json }) => {
        if (!active) return;
        if (ok && json && typeof json.maxAccounts === 'number') {
          setPolicyError(null);
          setPolicyStatus({
            maxAccounts: json.maxAccounts,
            selfRegistrationEnabled: Boolean(json.selfRegistrationEnabled),
            configuredCount: Number(json.configuredCount || 0),
            ready: Boolean(json.ready),
            duplicateIdentifier: Boolean(json.duplicateIdentifier),
            missingSlots: Array.isArray(json.missingSlots) ? json.missingSlots : [],
            cloudAuthMethod: typeof json.cloudAuthMethod === 'string' ? json.cloudAuthMethod : undefined
          });
        } else {
          setPolicyError(
            json?.message
              ? String(json.message)
              : `تعذر استجابة واجهة التحقق الخادمي (/api/auth/policy • HTTP ${status}).`
          );
        }
      })
      .catch(() => {
        if (active) {
          setPolicyError('تعذر الاتصال بخادم التحقق الخلفي (/api). يرجى التحقق من تشغيل الخادم.');
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const handleStep1Submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setIsSubmitting(true);

    const cleanIdentifier = identifier
      .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
      .trim();
    const trimmedPassword = password
      .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
      .trim();

    if (!cleanIdentifier) {
      setIsSubmitting(false);
      setErrorMsg('يرجى إدخال معرّف الحساب الإداري المعتمد.');
      return;
    }

    if (!trimmedPassword) {
      setIsSubmitting(false);
      setErrorMsg('يرجى إدخال كلمة المرور.');
      return;
    }

    let token = '';
    let accountKey: AdminAccountKey = 'admin_1';
    let accountId = '';
    let accountName = '';
    let resolvedIdentifier = cleanIdentifier;
    let expectedEmail = '';
    let firebaseProof = '';
    let firebaseCustomToken = '';
    let cloudAuthMode: CloudAuthMode = 'firebase_client_auth';
    let firebaseUid = '';
    let issuedAtMs = Date.now();
    let expiresAtMs = issuedAtMs + 24 * 60 * 60 * 1000;

    try {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timeoutId = controller ? setTimeout(() => controller.abort(), 15_000) : null;
      let res: Response;
      try {
        res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            identifier: cleanIdentifier,
            password: trimmedPassword
          }),
          ...(controller ? { signal: controller.signal } : {})
        });
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }

      const json = await res.json().catch(() => null);

      if (
        res.ok &&
        json?.success &&
        json?.token &&
        json?.role === 'owner' &&
        isValidAdminAccountKey(json?.accountKey) &&
        json?.accountName
      ) {
        token = String(json.token);
        accountKey = json.accountKey;
        accountId = String(json.accountId || json.accountKey);
        accountName = String(json.accountName).trim();
        resolvedIdentifier = String(json.identifier || cleanIdentifier).trim();
        expectedEmail = typeof json.expectedEmail === 'string' ? json.expectedEmail.trim().toLowerCase() : '';
        cloudAuthMode = json.cloudAuthMode === 'custom_token' ? 'custom_token' : 'firebase_client_auth';
        firebaseProof = String(json.firebaseProof || '');
        firebaseCustomToken = String(json.firebaseCustomToken || '');
        firebaseUid = String(json.firebaseUid || '');
        issuedAtMs = Number(json.issuedAtMs || issuedAtMs);
        expiresAtMs = Number(json.expiresAtMs || expiresAtMs);
      } else {
        setIsSubmitting(false);
        const serverMsg = json?.message || json?.error;
        setErrorMsg(
          serverMsg
            ? String(serverMsg)
            : !res.ok
            ? `تعذر الوصول إلى واجهة التحقق على الخادم (HTTP ${res.status}). يرجى التأكد من تفعيل مسارات /api وإعدادات البيئة.`
            : 'تعذر التحقق من بيانات الحساب عبر الخادم. تأكد من المعرّف وكلمة المرور.'
        );
        return;
      }
    } catch {
      setIsSubmitting(false);
      setErrorMsg('تعذر الوصول إلى خادم التحقق. يرجى التأكد من الاتصال ثم إعادة المحاولة.');
      return;
    }

    try {
      localStorage.removeItem('topstore_auth_session');
      sessionStorage.removeItem('topstore_session_auth');
    } catch {}

    setAuthSession({
      token,
      role: 'owner',
      accountKey,
      accountId,
      accountName,
      identifier: resolvedIdentifier,
      ...(expectedEmail ? { expectedEmail } : {}),
      firebaseProof,
      ...(firebaseCustomToken ? { firebaseCustomToken } : {}),
      ...(firebaseUid ? { uid: firebaseUid } : {}),
      cloudAuthMode,
      issuedAtMs,
      expiresAtMs
    });

    const candidateEmail =
      expectedEmail || (EMAIL_PATTERN.test(cleanIdentifier.toLowerCase()) ? cleanIdentifier.toLowerCase() : '');

    const cloudConnected = await connectCloudWithPasswordSession(
      firebaseProof,
      'owner',
      firebaseCustomToken || undefined,
      accountKey,
      accountName,
      cloudAuthMode === 'firebase_client_auth'
        ? {
            email: candidateEmail || undefined,
            password: trimmedPassword,
            silentAttempt: true
          }
        : undefined
    );

    if (cloudConnected) {
      setIsSubmitting(false);
      onUnlock();
      return;
    }

    setIsSubmitting(false);
    if (cloudAuthMode === 'firebase_client_auth' || Boolean(expectedEmail)) {
      setVerifiedStep1({
        accountKey,
        accountName,
        ...(expectedEmail ? { expectedEmail } : {})
      });
      setFirebaseEmail(expectedEmail || candidateEmail);
      setFirebasePassword('');
      setStep('cloud_auth');
      return;
    }

    // authError (if any) is synced automatically via useEffect([authError]) without stale closure overwrite
  };

  const handleGoogleDualAuth = async () => {
    setErrorMsg('');
    setIsSubmitting(true);
    const ok = await signInCloudWithGoogle();
    setIsSubmitting(false);
    if (ok) {
      onUnlock();
    }
  };

  const handleEmailPasswordDualAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setIsSubmitting(true);
    const targetEmail = verifiedStep1?.expectedEmail || firebaseEmail;
    const ok = await signInCloudWithEmailPassword(targetEmail, firebasePassword);
    setIsSubmitting(false);
    if (ok) {
      onUnlock();
    }
  };

  const handleBackToCredentials = async () => {
    setErrorMsg('');
    const currentMem = getAuthSession();
    if (currentMem?.token) {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${currentMem.token}` }
      }).catch(() => {});
    }
    await logout({ revokeCloudSession: false });
    setVerifiedStep1(null);
    setFirebasePassword('');
    setShowEmailForm(false);
    setStep('credentials');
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
                  <span>تزامن سحابي فوري بتحقق مزدوج</span>
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
                </div>
                <p className="text-[11px] text-slate-500 truncate">
                  دخول محصور لحسابين إداريين معتمدين فقط بصلاحيات كاملة
                </p>
              </div>
            </div>
            <PWAInstallButton />
          </div>

          {policyStatus && !policyStatus.ready && (
            <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl flex items-start gap-2 text-xs text-rose-800">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
              <div className="leading-relaxed">
                <span className="font-bold block">إعدادات الحسابات الإدارية على الخادم غير مكتملة</span>
                <span className="text-[11px] text-rose-700">
                  {policyStatus.duplicateIdentifier
                    ? 'يوجد تعارض في معرّفات أو عناوين البريد الخاصة بالحسابين الإداريين في متغيرات البيئة.'
                    : 'يجب ضبط متغيرات البيئة الخاصة بالحسابين الإداريين (Admin 1 و Admin 2) قبل تفعيل الدخول.'}
                </span>
              </div>
            </div>
          )}

          {!policyStatus && policyError && (
            <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl flex items-start gap-2 text-xs text-rose-800">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
              <div className="leading-relaxed">
                <span className="font-bold block">تعذر الاتصال بخادم التحقق الخلفي</span>
                <span className="text-[11px] text-rose-700">{policyError}</span>
              </div>
            </div>
          )}

          {step === 'credentials' ? (
            <form onSubmit={handleStep1Submit} className="space-y-4">
              <div className="p-2.5 bg-slate-50 border border-slate-200/80 rounded-xl text-[11px] text-slate-600 font-medium text-center">
                الخطوة 1 من 2: التحقق من معرّف الحساب وكلمة المرور على الخادم (يمنع إنشاء حساب ثالث).
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-700 flex items-center justify-between">
                  <span>معرّف الحساب الإداري</span>
                  <span className="text-[11px] text-slate-400 font-normal">حساب 1 أو حساب 2</span>
                </label>

                <div className="relative">
                  <div className="absolute right-3.5 top-3.5 text-slate-400">
                    <UserCheck className="w-4 h-4" />
                  </div>

                  <input
                    type="text"
                    dir="ltr"
                    required
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    autoComplete="username"
                    placeholder="أدخل معرّف الحساب الإداري..."
                    value={identifier}
                    onChange={(e) => {
                      setIdentifier(e.target.value);
                      if (errorMsg) setErrorMsg('');
                    }}
                    className="w-full pr-10 pl-4 py-3 text-sm rounded-xl border border-slate-200 bg-slate-50/50 focus:bg-white focus:border-amber-500 focus:ring-2 focus:ring-amber-100 text-slate-800 transition-all font-mono text-left placeholder:text-right"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-700 flex items-center justify-between">
                  <span>كلمة المرور</span>
                  <span className="text-[11px] text-slate-400 font-normal">تحقق مشفر عبر الخادم</span>
                </label>

                <div className="relative">
                  <div className="absolute right-3.5 top-3.5 text-slate-400">
                    <KeyRound className="w-4 h-4" />
                  </div>

                  <input
                    type={showPassword ? 'text' : 'password'}
                    dir="ltr"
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
                  <span className="font-bold block text-slate-800">حماية وتفويض مزدوج صارم</span>
                  <span className="text-[11px] text-slate-600">
                    يتم التحقق من بيانات الحساب عبر الخادم ثم توثيق الهوية السحابية عبر Firebase لحماية جميع السجلات.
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
                    <span>جارٍ التحقق الخادمي والسحابي...</span>
                  </>
                ) : (
                  <>
                    <ShieldCheck className="w-4 h-4" />
                    <span>دخول النظام ومزامنة أحدث البيانات</span>
                  </>
                )}
              </button>
            </form>
          ) : (
            <div className="space-y-4">
              <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-2xl space-y-1">
                <div className="flex items-center gap-2 text-xs font-bold text-emerald-900">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>تم اجتياز التحقق الخادمي: {verifiedStep1?.accountName}</span>
                </div>
                {verifiedStep1?.expectedEmail && (
                  <p className="text-[11px] text-emerald-800 pr-6 font-mono" dir="ltr">
                    {verifiedStep1.expectedEmail}
                  </p>
                )}
              </div>

              <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-700 leading-relaxed">
                <span className="font-bold block text-slate-900 mb-0.5">
                  الخطوة 2 من 2: تأكيد الهوية السحابية (Firebase Auth)
                </span>
                <span className="text-[11px] text-slate-600">
                  يرجى المصادقة بالبريد الإلكتروني الإداري المعتمد نفسه عبر Google أو البريد وكلمة المرور لتفعيل المزامنة الآمنة.
                </span>
              </div>

              {errorMsg && (
                <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl flex items-start gap-2 text-xs text-rose-700 font-bold">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
                  <span className="leading-relaxed">{errorMsg}</span>
                </div>
              )}

              {cloudAuthIssue === 'unauthorized_domain' && typeof window !== 'undefined' && (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-[11px] text-amber-900 leading-relaxed">
                  <span className="font-bold block mb-0.5">إجراء مطلوب في Firebase Console:</span>
                  أضف النطاق <span className="font-mono font-bold" dir="ltr">{window.location.hostname}</span> إلى{' '}
                  <span className="font-mono" dir="ltr">Authentication → Settings → Authorized domains</span>.
                </div>
              )}

              {cloudAuthIssue === 'email_missing_on_server' && (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-[11px] text-amber-900 leading-relaxed">
                  <span className="font-bold block mb-0.5">إجراء مطلوب في إعدادات الخادم (Secrets):</span>
                  اضبط البريد السحابي للحساب عبر{' '}
                  <span className="font-mono" dir="ltr">TOPSTORE_ADMIN1_EMAIL</span> أو{' '}
                  <span className="font-mono" dir="ltr">TOPSTORE_ADMIN2_EMAIL</span> لربط الحساب بالتحقق المزدوج.
                </div>
              )}

              <button
                type="button"
                onClick={handleGoogleDualAuth}
                disabled={isSubmitting}
                className="w-full py-3.5 px-4 rounded-2xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-bold shadow-md transition-all cursor-pointer flex items-center justify-center gap-2.5 disabled:opacity-70"
              >
                {isSubmitting ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    <span>جارٍ تأكيد الهوية عبر Firebase...</span>
                  </>
                ) : (
                  <>
                    <ShieldCheck className="w-4 h-4 text-amber-400" />
                    <span>تأكيد الدخول عبر حساب Google المعتمد</span>
                  </>
                )}
              </button>

              <div className="pt-1">
                <button
                  type="button"
                  onClick={() => setShowEmailForm((v) => !v)}
                  className="w-full text-center text-xs font-bold text-amber-700 hover:text-amber-800 py-1.5 cursor-pointer"
                >
                  {showEmailForm
                    ? 'إخفاء نموذج البريد الإلكتروني وكلمة المرور'
                    : 'أو التحقق عبر البريد الإلكتروني وكلمة مرور Firebase'}
                </button>

                {showEmailForm && (
                  <form onSubmit={handleEmailPasswordDualAuth} className="mt-3 space-y-3 p-3.5 bg-slate-50 rounded-2xl border border-slate-200">
                    <div className="space-y-1">
                      <label className="text-[11px] font-bold text-slate-700 block">
                        البريد الإلكتروني الإداري في Firebase
                      </label>
                      <div className="relative">
                        <div className="absolute right-3 top-2.5 text-slate-400">
                          <Mail className="w-4 h-4" />
                        </div>
                        <input
                          type="email"
                          dir="ltr"
                          required
                          readOnly={Boolean(verifiedStep1?.expectedEmail)}
                          value={verifiedStep1?.expectedEmail || firebaseEmail}
                          onChange={(e) => setFirebaseEmail(e.target.value)}
                          placeholder="admin@gmail.com"
                          className={`w-full pr-9 pl-3 py-2 text-xs rounded-xl border border-slate-200 font-mono text-left ${
                            verifiedStep1?.expectedEmail ? 'bg-slate-100 text-slate-600' : 'bg-white text-slate-800'
                          }`}
                        />
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label className="text-[11px] font-bold text-slate-700 block">
                        كلمة مرور حساب Firebase Auth
                      </label>
                      <div className="relative">
                        <div className="absolute right-3 top-2.5 text-slate-400">
                          <KeyRound className="w-4 h-4" />
                        </div>
                        <input
                          type={showFirebasePassword ? 'text' : 'password'}
                          dir="ltr"
                          required
                          value={firebasePassword}
                          onChange={(e) => setFirebasePassword(e.target.value)}
                          placeholder="كلمة مرور Firebase..."
                          className="w-full pr-9 pl-9 py-2 text-xs rounded-xl border border-slate-200 bg-white text-slate-800 font-mono text-left placeholder:text-right"
                        />
                        <button
                          type="button"
                          onClick={() => setShowFirebasePassword((v) => !v)}
                          className="absolute left-2.5 top-2 text-slate-400 hover:text-slate-600 cursor-pointer p-0.5"
                        >
                          {showFirebasePassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                    </div>

                    <button
                      type="submit"
                      disabled={isSubmitting}
                      className="w-full py-2.5 px-3 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold cursor-pointer disabled:opacity-70"
                    >
                      تأكيد بالبريد الإلكتروني وكلمة المرور
                    </button>
                  </form>
                )}
              </div>

              <button
                type="button"
                onClick={() => void handleBackToCredentials()}
                disabled={isSubmitting}
                className="w-full py-2 px-3 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-600 text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <ArrowRight className="w-3.5 h-3.5" />
                <span>العودة وتغيير الحساب الإداري</span>
              </button>
            </div>
          )}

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
