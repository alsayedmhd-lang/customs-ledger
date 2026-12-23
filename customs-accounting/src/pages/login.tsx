import { PasswordInput } from "@/components/ui/password-input";
import { useCompanySettings } from "@/lib/company-settings-context";
import { resolvedPrimaryPreset, useDisplaySettings } from "@/lib/display-settings-context";
import { useState, FormEvent, useRef, KeyboardEvent, useEffect, ChangeEvent } from "react";
import { useAuth, type OtpPending } from "@/lib/auth-context";
import { useLocation } from "wouter";
import { useLanguage } from "@/lib/language-context";
import { Eye, EyeOff, ShieldCheck, RefreshCw, ArrowRight, ArrowLeft, LogIn, UserPlus, CheckCircle, KeyRound } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";

const BUILD_VERSION = (import.meta.env.VITE_APP_VERSION || "").replace(/^v/, "");
const IS_HOSTED_LEDGER = window.location.protocol === "http:" &&
  window.location.pathname.startsWith("/ledger/");
const API_BASE = (import.meta.env.VITE_API_BASE_URL || "").replace(/\/$/, "");
const LOGIN_FOOTER_TEXT_AR = "نظام المحاسبة الداخلي للشركات - alsayed.mhd@gmail.com - تلفون  - 00201009697521 - 0097460020446 ";
const LOGIN_FOOTER_TEXT_EN = "Internal Accounting System For Companes - alsayed.mhd@gmail.com - Phone - 00201009697521 - 0097460020446";
type LoginMessageType = "welcome" | "notice" | "warning" | "quote";

function OtpInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const inputs = useRef<(HTMLInputElement | null)[]>([]);
  const digits = value.split("").concat(Array(6).fill("")).slice(0, 6);

  function handleChange(i: number, v: string) {
    const digit = v.replace(/\D/, "").slice(-1);
    const next = digits.map((d, idx) => (idx === i ? digit : d)).join("");
    onChange(next);
    if (digit && i < 5) inputs.current[i + 1]?.focus();
  }

  function handleKeyDown(i: number, e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Backspace" && !digits[i] && i > 0) {
      const next = digits.map((d, idx) => (idx === i - 1 ? "" : d)).join("");
      onChange(next);
      inputs.current[i - 1]?.focus();
    }
  }

  function handlePaste(e: React.ClipboardEvent) {
    const pasted = e.clipboardData.getData("text").replace(/\D/g, "").slice(0, 6);
    onChange(pasted.padEnd(6, "").slice(0, 6).trimEnd());
    if (pasted.length > 0) inputs.current[Math.min(pasted.length, 5)]?.focus();
  }

  return (
    <div className="flex gap-2 justify-center" dir="ltr" onPaste={handlePaste}>
      {digits.map((digit, i) => (
        <input
          key={i}
          ref={(el) => { inputs.current[i] = el; }}
          type="text"
          inputMode="numeric"
          maxLength={1}
          value={digit}
          onChange={(e) => handleChange(i, e.target.value)}
          onKeyDown={(e) => handleKeyDown(i, e)}
          onFocus={(e) => e.target.select()}
          className="w-11 min-w-0 h-12 text-center text-xl font-bold bg-white/10 border-2 border-white/25 rounded-xl text-white outline-none focus:ring-2 focus:ring-blue-300/60 focus:border-blue-300 transition-all placeholder-white/20"
        />
      ))}
    </div>
  );
}

type Mode = "login" | "register" | "otp" | "registered" | "forgot" | "reset-otp" | "new-password";

type ElectronAPI = {
  getAppVersion?: () => Promise<string>;
  developerUnlock?: (password: string) => Promise<{ ok?: boolean } | null | undefined>;
  getLicenseDeviceId?: () => Promise<string>;
  getLicenseStatus?: () => Promise<{ valid?: boolean; licensePath?: string } | null | undefined>;
  saveCurrentLicense?: (license: unknown) => Promise<{ ok?: boolean; success?: boolean; message?: string } | null | undefined>;
};

export default function LoginPage() {
  useEffect(() => {
    window.electronAPI?.developerLock?.().catch(console.error);
  }, []);

  const { login, verifyOtp, resendOtp } = useAuth();
  const [, setLocation] = useLocation();
  const { lang, setLang } = useLanguage();
  const isAR = lang === "ar";
  const isDark = true; // حاليا ثابت
  const { settings, logoSrc } = useCompanySettings();
  const { display } = useDisplaySettings();
  const displayPrimary = resolvedPrimaryPreset(display);
  const primaryColor = "hsl(var(--primary))";
  const primaryShadow = "0 6px 20px hsl(var(--primary) / 0.35)";
  const logoShadow = `drop-shadow(0 0 24px ${displayPrimary.hex}66)`;
  const loginFooterText = settings.loginFooterText?.trim() || (isAR ? LOGIN_FOOTER_TEXT_AR : LOGIN_FOOTER_TEXT_EN);
  const loginMessageText = settings.loginMessageText?.trim() || "";
  const loginMessageType = (settings.loginMessageType || "welcome") as LoginMessageType;

  const loginTheme = isDark
    ? {
        pageBg: `linear-gradient(135deg, ${primaryColor} 0%, #111827 45%, ${primaryColor} 100%)`,
        cardBg: "rgba(255,255,255,0.08)",
        cardBorder: "rgba(255,255,255,0.15)",
        textMain: "#ffffff",
        textMuted: "rgba(255,255,255,0.7)",
        inputBg: "rgba(255,255,255,0.1)",
        inputText: "#ffffff",
        inputPlaceholder: "rgba(255,255,255,0.4)",
      }
    : {
        pageBg: "#f1f5f9",
        cardBg: "#ffffff",
        cardBorder: "#e2e8f0",
        textMain: "#0f172a",
        textMuted: "#64748b",
        inputBg: "#ffffff",
        inputText: "#0f172a",
        inputPlaceholder: "#94a3b8",
      };


  // Login state
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPass, setShowPass] = useState(false);
  const [otpPending, setOtpPending] = useState<OtpPending | null>(null);
  const [otpCode, setOtpCode] = useState("");
  const [resendCooldown, setResendCooldown] = useState(0);

  // Register state
  const [reg, setReg] = useState({ displayName: "", username: "", email: "", phone: "", password: "", confirm: "" });
  const [showRegPass, setShowRegPass] = useState(false);
  const [showRegConfirm, setShowRegConfirm] = useState(false);
  const [mode, setMode] = useState<Mode>("login");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [appVersion, setAppVersion] = useState(BUILD_VERSION);

  const [licenseDeviceId, setLicenseDeviceId] = useState("");
  const [missingLicensePath, setMissingLicensePath] = useState("");
  const [licenseNotConfigured, setLicenseNotConfigured] = useState(true);
  const [licenseText, setLicenseText] = useState("");
  const [licenseMessage, setLicenseMessage] = useState("");
  const [licenseMessageType, setLicenseMessageType] = useState<"success" | "error">("success");
  const [licenseLoading, setLicenseLoading] = useState(false);
  const [showManualLicenseInput, setShowManualLicenseInput] = useState(false);
  const licenseFileInputRef = useRef<HTMLInputElement | null>(null);
  const [showDeveloperUnlockModal, setShowDeveloperUnlockModal] = useState(false);
  const [developerPassword, setDeveloperPassword] = useState("");
  const [developerUnlockMessage, setDeveloperUnlockMessage] = useState("");
  const [isDeveloperUnlocking, setIsDeveloperUnlocking] = useState(false);
  const versionClickCountRef = useRef(0);
  const versionClickResetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    let active = true;
    const api = (window as Window & { electronAPI?: ElectronAPI }).electronAPI;

    if (!api?.getAppVersion) {
      setAppVersion(BUILD_VERSION);
      return;
    }

    api.getAppVersion()
      .then((version) => {
        if (active) setAppVersion(version || BUILD_VERSION);
      })
      .catch(() => {
        if (active) setAppVersion(BUILD_VERSION);
      });

    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    async function loadLicenseDeviceId() {
      try {
        if (IS_HOSTED_LEDGER) {
          const response = await fetch("/ledger/license-status", { cache: "no-store" });
          if (!response.ok) throw new Error("Ledger license status is unavailable");
          const status = await response.json();
          setLicenseNotConfigured(status.valid !== true);
          return;
        }

        const api = (window as Window & { electronAPI?: ElectronAPI }).electronAPI;

        const id = await api?.getLicenseDeviceId?.();
        const status = await api?.getLicenseStatus?.();

        if (id) {
          setLicenseDeviceId(id);
        }

        setMissingLicensePath(status?.licensePath || "");
        setLicenseNotConfigured(!status?.valid);
      } catch (error) {
        console.error("Failed to load license status", error);
        setLicenseNotConfigured(true);
      }
    }

    loadLicenseDeviceId();
  }, []);

  useEffect(() => {
    function handleDeveloperShortcut(event: globalThis.KeyboardEvent) {
      if (event.ctrlKey && event.shiftKey && event.code === "KeyD") {
        event.preventDefault();
        setShowDeveloperUnlockModal(true);
      }
    }

    window.addEventListener("keydown", handleDeveloperShortcut, true);

    return () => {
      window.removeEventListener("keydown", handleDeveloperShortcut, true);
      if (versionClickResetTimerRef.current) {
        window.clearTimeout(versionClickResetTimerRef.current);
      }
    };
  }, []);

  async function saveClientLicense(parsedLicense: unknown) {
    const api = (window as Window & { electronAPI?: ElectronAPI }).electronAPI;

    if (!api?.saveCurrentLicense) {
      throw new Error(isAR ? "خدمة حفظ الترخيص غير متاحة" : "License save service is not available");
    }

    const result = await api.saveCurrentLicense(parsedLicense);

    if (!result?.ok && !result?.success) {
      throw new Error(result?.message || (isAR ? "فشل تفعيل الترخيص" : "Failed to activate license"));
    }

    setLicenseMessageType("success");
    setLicenseMessage(isAR ? "تم تفعيل النسخة بنجاح" : "License activated successfully");
    setLicenseText("");

    const status = await api.getLicenseStatus?.();
    setLicenseNotConfigured(!status?.valid);
  }

  async function handleLicenseFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";

    if (!file) return;

    setLicenseLoading(true);
    setLicenseMessage("");

    try {
      if (
        !file.name.toLowerCase().endsWith(".json") &&
        !file.name.toLowerCase().endsWith(".license") &&
        !file.name.toLowerCase().endsWith(".lic")
      ) {
        throw new Error(
          isAR
            ? "صيغة ملف الترخيص غير مدعومة"
            : "Unsupported license file format"
        );
      }

      const content = await file.text();
      const parsedLicense = JSON.parse(content);
      await saveClientLicense(parsedLicense);
    } catch (err: unknown) {
      setLicenseMessageType("error");
      setLicenseMessage(err instanceof Error ? err.message : (isAR ? "تعذر قراءة ملف الترخيص" : "Unable to read license file"));
    } finally {
      setLicenseLoading(false);
    }
  }

  async function handleManualLicenseActivation() {
    setLicenseLoading(true);
    setLicenseMessage("");

    try {
      const parsedLicense = JSON.parse(licenseText);
      await saveClientLicense(parsedLicense);
    } catch (err: unknown) {
      setLicenseMessageType("error");
      setLicenseMessage(err instanceof Error ? err.message : (isAR ? "صيغة الترخيص غير صحيحة" : "Invalid license format"));
    } finally {
      setLicenseLoading(false);
    }
  }

  async function handleDeveloperUnlock(e: FormEvent) {
    e.preventDefault();
    setDeveloperUnlockMessage("");
    setIsDeveloperUnlocking(true);

    try {
      const result = await (window as Window & { electronAPI?: ElectronAPI }).electronAPI?.developerUnlock?.(developerPassword);

      if (!result?.ok) {
        throw new Error("Invalid developer password");
      }

      enterDeveloperModeFromLogin();
      setDeveloperUnlockMessage("تم تفعيل وضع المطور");
      setShowDeveloperUnlockModal(false);
      setDeveloperPassword("");
    } catch {
      setDeveloperUnlockMessage("كلمة مرور المطور غير صحيحة");
    } finally {
      setIsDeveloperUnlocking(false);
    }
  }

  function enterDeveloperModeFromLogin() {
    sessionStorage.setItem("developer_unlocked", "true");
    sessionStorage.setItem("developer_unlocked_at", Date.now().toString());
    sessionStorage.setItem("developer_entry_from_login", "true");
    window.dispatchEvent(new Event("developer-temp-login"));
    setLocation("/settings/developer");
  }


  // Forgot password state
  const [forgotUsername, setForgotUsername] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [resetMaskedEmail, setResetMaskedEmail] = useState<string | null>(null);
  const [resetVisibleCode, setResetVisibleCode] = useState<string | undefined>(undefined);
  const [resetOtpCode, setResetOtpCode] = useState("");
  const [passwordChangeToken, setPasswordChangeToken] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showNewPass, setShowNewPass] = useState(false);
  const [showConfirmPass, setShowConfirmPass] = useState(false);

  async function handleLogin(e: FormEvent) {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const result = await login(username, password);
      if (result?.requiresOtp) {
        setOtpPending(result);
        setOtpCode("");
        setMode("otp");
        startResendCooldown();
      } else {
        setLocation("/");
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : (isAR ? "خطأ في تسجيل الدخول" : "Sign in failed"));
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifyOtp(e: FormEvent) {
    e.preventDefault();
    if (!otpPending || otpCode.length < 6) return;
    setError("");
    setLoading(true);
    try {
      await verifyOtp(otpPending.otpToken, otpCode);
      setLocation("/");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : (isAR ? "رمز التحقق غير صحيح" : "Invalid verification code"));
      setOtpCode("");
    } finally {
      setLoading(false);
    }
  }

  async function handleRegister(e: FormEvent) {
    e.preventDefault();
    setError("");
    if (reg.password !== reg.confirm) {
      setError(isAR ? "كلمتا السر غير متطابقتين" : "Passwords do not match");
      return;
    }
    if (reg.password.length < 6) {
      setError(isAR ? "كلمة السر يجب أن تكون 6 أحرف على الأقل" : "Password must be at least 6 characters");
      return;
    }
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: reg.username.trim().toLowerCase(),
          displayName: reg.displayName.trim(),
          email: reg.email.trim() || undefined,
          phone: reg.phone.trim() || undefined,
          password: reg.password,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || (isAR ? "فشل التسجيل" : "Registration failed"));
      setMode("registered");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : (isAR ? "فشل التسجيل" : "Registration failed"));
    } finally {
      setLoading(false);
    }
  }

  function startResendCooldown() {
    setResendCooldown(60);
    const interval = setInterval(() => {
      setResendCooldown((v) => {
        if (v <= 1) { clearInterval(interval); return 0; }
        return v - 1;
      });
    }, 1000);
  }

  async function handleResend() {
    if (!otpPending || resendCooldown > 0) return;
    setError("");
    setLoading(true);
    try {
      const result = await resendOtp(otpPending.otpToken);
      setOtpPending(result);
      setOtpCode("");
      startResendCooldown();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : (isAR ? "فشل إعادة الإرسال" : "Resend failed"));
    } finally {
      setLoading(false);
    }
  }

  async function handleForgotPassword(e: FormEvent) {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/api/auth/forgot-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: forgotUsername.trim().toLowerCase() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || (isAR ? "فشل الطلب" : "Request failed"));
      if (data.resetToken) {
        setResetToken(data.resetToken);
        setResetMaskedEmail(data.maskedEmail ?? null);
        setResetVisibleCode(data.visibleCode);
        setResetOtpCode("");
        setMode("reset-otp");
      } else {
        setError(isAR ? "لم يتم إرسال الرمز — تأكد من صحة اسم المستخدم" : "Code not sent — check your username");
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : (isAR ? "فشل الطلب" : "Request failed"));
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifyResetOtp(e: FormEvent) {
    e.preventDefault();
    if (resetOtpCode.length < 6) return;
    setError("");
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/api/auth/verify-reset-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resetToken, code: resetOtpCode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || (isAR ? "رمز غير صحيح" : "Invalid code"));
      setPasswordChangeToken(data.passwordChangeToken);
      setNewPassword("");
      setConfirmPassword("");
      setMode("new-password");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : (isAR ? "رمز غير صحيح" : "Invalid code"));
      setResetOtpCode("");
    } finally {
      setLoading(false);
    }
  }

  async function handleSetNewPassword(e: FormEvent) {
    e.preventDefault();
    setError("");
    if (newPassword !== confirmPassword) {
      setError(isAR ? "كلمتا السر غير متطابقتين" : "Passwords do not match");
      return;
    }
    if (newPassword.length < 6) {
      setError(isAR ? "كلمة السر يجب أن تكون 6 أحرف على الأقل" : "Password must be at least 6 characters");
      return;
    }
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/api/auth/set-new-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passwordChangeToken, newPassword }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || (isAR ? "فشل تغيير كلمة السر" : "Failed to change password"));
      setMode("login");
      setUsername(forgotUsername);
      setPassword("");
      setError("");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : (isAR ? "فشل تغيير كلمة السر" : "Failed to change password"));
    } finally {
      setLoading(false);
    }
  }

  function buildContactHint() {
    const parts: string[] = [];
    if (otpPending?.maskedEmail) parts.push(`${isAR ? "البريد" : "email"} ${otpPending.maskedEmail}`);
    if (otpPending?.maskedPhone) parts.push(`${isAR ? "الهاتف" : "phone"} ${otpPending.maskedPhone}`);
    return parts.join(isAR ? " أو " : " or ");
  }

  function handleVersionClick() {
    if (versionClickResetTimerRef.current) {
      window.clearTimeout(versionClickResetTimerRef.current);
    }

    versionClickCountRef.current += 1;

    if (versionClickCountRef.current >= 5) {
      versionClickCountRef.current = 0;
      versionClickResetTimerRef.current = null;
      setShowDeveloperUnlockModal(true);
      return;
    }

    versionClickResetTimerRef.current = window.setTimeout(() => {
      versionClickCountRef.current = 0;
      versionClickResetTimerRef.current = null;
    }, 2000);
  }

  const inputCls =
  "w-full px-4 py-[var(--login-field-padding)] bg-white/90 border border-slate-200 rounded-xl text-slate-900 placeholder-slate-400 outline-none focus:ring-2 focus:ring-blue-400/60 focus:border-blue-400 transition-all text-sm font-medium shadow-sm";
  const loginMessageBaseClass = "mb-5 whitespace-pre-wrap rounded-2xl border px-4 py-3.5 text-[15px] font-medium leading-8 tracking-normal shadow-lg backdrop-blur-md";
  const loginMessageClass: Record<LoginMessageType, string> = {
    welcome: "border-cyan-200/30 bg-gradient-to-br from-emerald-400/20 via-cyan-400/10 to-blue-500/15 text-cyan-50 shadow-cyan-950/15",
    notice: "border-amber-200/35 bg-gradient-to-br from-amber-300/20 via-yellow-300/15 to-orange-300/10 text-amber-50 shadow-amber-950/15",
    warning: "border-red-200/30 bg-gradient-to-br from-red-400/20 via-rose-400/10 to-red-500/10 text-red-50 shadow-red-950/15",
    quote: "border-white/25 bg-gradient-to-br from-white/15 via-sky-200/10 to-emerald-200/10 text-base font-semibold italic leading-8 tracking-wide text-white/90 shadow-slate-950/15",
  };

  return (
    <div
      className="ledger-login relative flex min-h-dvh flex-col items-center px-4"
      dir={isAR ? "rtl" : "ltr"}
      style={{ background: loginTheme.pageBg }}
    >

      <motion.div
        initial={{ opacity: 0, y: 24 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5, ease: "easeOut" }}
        className="ledger-login-content relative z-10 my-auto w-full min-w-0 shrink-0"
      >
        {/* Company Logo & Name */}
        <div className="text-center mb-[var(--login-gap)] [overflow-wrap:anywhere]">
          <div className="inline-flex max-w-full flex-col items-center gap-[var(--login-field-gap)]">
            <img
              src={logoSrc}
              alt="اسم الشركة "
              className="ledger-login-logo object-contain drop-shadow-2xl"
              style={{ filter: logoShadow }}
              onError={(e) => { e.currentTarget.style.display = "none"; }}
            />
            <div>
              <h1
                className="text-[clamp(1.25rem,4vmin,1.875rem)] font-black leading-tight tracking-wide"
                style={{ color: loginTheme.textMain }}
              >{isAR ? settings.nameAr || "اسم الشركة " : settings.nameEn || "Company Name"}</h1>
              <p
              className="font-semibold mt-0.5 text-sm tracking-widest uppercase"
              style={{ color: loginTheme.textMuted }}
            > {isAR ? settings.subtitleAr || "نشاط الشركة" : settings.subtitleEn || "Company Subtitle"}</p>
            </div>
          </div>
        </div>
        {loginMessageText && (
          <div dir="auto" className={`${loginMessageBaseClass} ${loginMessageClass[loginMessageType] || loginMessageClass.welcome}`}>
            {loginMessageText}
          </div>
        )}
        <AnimatePresence mode="wait">

          {/* ── LOGIN ── */}
          {mode === "login" && (
            <motion.div key="login" initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -20 }}
              className="rounded-3xl p-[var(--login-card-padding)] shadow-xl backdrop-blur-xl"
              style={{
                background: loginTheme.cardBg,
                borderColor: loginTheme.cardBorder,
              }}
            >
              <div className="flex items-center justify-between mb-[var(--login-gap)]">
                <div className="flex items-center gap-2">
                  <div className="p-2 rounded-xl bg-blue-500/20"><LogIn className="w-5 h-5 text-blue-300" /></div>
                  <h2
                className="text-lg font-bold"
                style={{ color: loginTheme.textMain }}
              >{isAR ? "تسجيل الدخول " : "Sign In "}</h2>
                </div>
                <button type="button" onClick={() => setLang(isAR ? "en" : "ar")}
                  className="text-white/35 hover:text-white/80 text-xs font-semibold tracking-widest transition-colors uppercase"
                >
                  {isAR ? "EN" : "عربي"}
                </button>
              </div>

              {licenseNotConfigured && IS_HOSTED_LEDGER && (
                <p className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm">
                  {isAR
                    ? "تحقق من تفعيل Ledger Desktop على جهاز ويندوز، ثم حدّث هذه الصفحة."
                    : "Check that Ledger Desktop is activated on Windows, then refresh this page."}
                </p>
              )}
              {licenseNotConfigured && !IS_HOSTED_LEDGER && (
                <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 space-y-3">
                  {missingLicensePath && (
                    <div className="space-y-2">
                      <p dir="ltr" className="break-all text-xs">{missingLicensePath}</p>
                      <button type="button" className="rounded-lg border px-3 py-1 text-xs"
                        onClick={async () => {
                          try {
                            const status = await window.electronAPI?.getLicenseStatus?.();
                            setMissingLicensePath(status?.licensePath || "");
                            setLicenseNotConfigured(!status?.valid);
                          } catch (error) {
                            console.error("Failed to recheck license", error);
                          }
                        }}>
                        {isAR ? "إعادة فحص الترخيص" : "Recheck license"}
                      </button>
                    </div>
                  )}
                  <div className="text-sm font-bold text-amber-700 dark:text-amber-300">
                    {isAR
                      ? "تفعيل نسخة العميل"
                      : "This software is not activated"}
                  </div>

                  <div className="text-xs text-amber-700/80 dark:text-amber-200/80">
                    {isAR
                      ? "أرسل رقم الجهاز التالي لتفعيل البرنامج"
                      : "Send the following device ID to activate the software"}
                  </div>

                  <div className="rounded-lg border bg-background px-3 py-2 font-mono text-xs break-all text-center">
                    {licenseDeviceId || "Loading..."}
                  </div>

                  <button
                    type="button"
                    onClick={async () => {
                      await navigator.clipboard?.writeText(licenseDeviceId || "");
                    }}
                    className="w-full rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm font-medium text-amber-700 hover:bg-amber-500/20 transition"
                  >
                    {isAR ? "نسخ رقم الجهاز" : "Copy Device ID"}
                  </button>

                  <input
                    ref={licenseFileInputRef}
                    type="file"
                    accept=".json,.license,.lic"
                    className="hidden"
                    onChange={handleLicenseFileChange}
                  />

                  <button
                    type="button"
                    onClick={() => licenseFileInputRef.current?.click()}
                    disabled={licenseLoading}
                    className="w-full rounded-xl bg-emerald-600 px-3 py-2 text-sm font-bold text-white hover:bg-emerald-500 disabled:opacity-50 transition"
                  >
                    {licenseLoading
                      ? (isAR ? "جاري التفعيل..." : "Activating...")
                      : (isAR ? "اختيار ملف الترخيص" : "Choose license file")}
                  </button>

                  <button
                    type="button"
                    onClick={() => setShowManualLicenseInput((value) => !value)}
                    className="text-xs font-semibold text-amber-700/80 underline-offset-4 transition hover:text-amber-700 hover:underline dark:text-amber-200/80 dark:hover:text-amber-200"
                    aria-expanded={showManualLicenseInput}
                  >
                    {isAR ? "لدي كود ترخيص يدوي" : "I have a manual license code"}
                  </button>

                  {showManualLicenseInput && (
                    <div className="space-y-2">
                      <label className="block text-xs font-semibold text-amber-700/80 dark:text-amber-200/80">
                        {isAR ? "أو الصق الترخيص يدويًا" : "Or paste the license manually"}
                      </label>
                      <textarea
                        value={licenseText}
                        onChange={(event) => setLicenseText(event.target.value)}
                        className="min-h-[110px] w-full rounded-xl border border-amber-500/30 bg-white/90 px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:ring-2 focus:ring-amber-400/50"
                        dir="ltr"
                        placeholder='{"licenseId":"..."}'
                      />
                      <button
                        type="button"
                        onClick={handleManualLicenseActivation}
                        disabled={licenseLoading || !licenseText.trim()}
                        className="w-full rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm font-medium text-amber-700 hover:bg-amber-500/20 disabled:opacity-50 transition"
                      >
                        {isAR ? "تفعيل الترخيص يدويًا" : "Activate manual license"}
                      </button>
                    </div>
                  )}

                  {licenseMessage && (
                    <div
                      className={`rounded-xl px-3 py-2 text-sm font-medium ${
                        licenseMessageType === "success"
                          ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-200"
                          : "bg-red-500/15 text-red-700 dark:text-red-200"
                      }`}
                    >
                      {licenseMessage}
                    </div>
                  )}
                </div>
              )}
              {!licenseNotConfigured && (
                <>
                  {licenseMessage && licenseMessageType === "success" && (
                    <div className="mb-4 rounded-xl bg-emerald-500/15 px-3 py-2 text-sm font-medium text-emerald-700 dark:text-emerald-200">
                      {licenseMessage}
                    </div>
                  )}
<form onSubmit={handleLogin} className="space-y-[var(--login-field-gap)]">
                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold uppercase tracking-wider"
                    style={{ color: loginTheme.textMuted }}>{isAR ? "اسم المستخدم" : "Username"}</label>
                  <input
                    type="text"
                    value={username}
                    onChange={e => setUsername(e.target.value)}
                    className={inputCls}
                    placeholder={isAR ? "أدخل اسم المستخدم" : "Enter username"}
                    autoComplete="username"
                    required
                    dir={isAR ? "rtl" : "ltr"}
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold uppercase tracking-wider"
                    style={{ color: loginTheme.textMuted }}>{isAR ? "كلمة السر" : "Password"}</label>
                  <div className="relative">
                    <input
                      type={showPass ? "text" : "password"}
                      value={password}
                      onChange={e => setPassword(e.target.value)}
                      className={`${inputCls} ${isAR ? "pl-12" : "pr-12"}`}
                      placeholder="••••••••"
                      autoComplete="current-password"
                      required
                      dir={isAR ? "rtl" : "ltr"}
                    />
                    <button type="button" onClick={() => setShowPass(v => !v)} className={`absolute ${isAR ? "left-3" : "right-3"} top-1/2 -translate-y-1/2 text-white/40 hover:text-white transition-colors`}>
                      {showPass ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                    </button>
                  </div>
                </div>

                {error && (
                  <motion.div initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }}
                    className="bg-red-500/20 border border-red-400/40 text-red-200 rounded-xl px-4 py-3 text-sm font-medium"
                  >{error}</motion.div>
                )}

                <button
                    type="submit"
                    disabled={loading}
                    style={{
                      background: `linear-gradient(to left, ${primaryColor}, ${primaryColor})`,
                      boxShadow: primaryShadow,
                    }}
                    className="w-full text-white font-bold py-3 rounded-xl transition-all shadow-lg flex items-center justify-center gap-2 mt-2 disabled:opacity-50"
                  >
                  {loading ? <span className="flex items-center gap-2"><svg className="animate-spin w-4 h-4" fill="none" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" /></svg>{isAR ? "جارٍ التحقق..." : "Signing in..."}</span> : <><LogIn className="w-4 h-4" />{isAR ? "دخول" : "Sign In"}</>}
                </button>
              </form>

              <div className="mt-[var(--login-gap)] pt-[var(--login-field-gap)] border-t border-white/10 space-y-[var(--login-field-gap)] text-center">
                <button
                  type="button"
                  onClick={() => { setMode("forgot"); setForgotUsername(username); setError(""); }}
                  className="flex items-center gap-1.5 text-amber-300/80 hover:text-amber-200 text-sm font-medium transition-colors mx-auto"
                >
                  <KeyRound className="w-4 h-4" />
                  {isAR ? "نسيت كلمة المرور؟" : "Forgot password?"}
                </button>
                <p className="text-white/40 text-xs">{isAR ? "ليس لديك حساب؟" : "Don't have an account?"}</p>
                <button onClick={() => { setMode("register"); setError(""); }} className="flex items-center gap-1.5 text-blue-300 hover:text-white text-sm font-medium transition-colors mx-auto">
                  <UserPlus className="w-4 h-4" />
                  {isAR ? "إنشاء حساب جديد" : "Create new account"}
                </button>
              </div>
                </>
              )}
            </motion.div>
          )}

          {/* ── REGISTER ── */}
          {mode === "register" && (
            <motion.div key="register" initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -20 }}
              className="rounded-3xl p-[var(--login-card-padding)] shadow-xl backdrop-blur-xl"
              style={{
                background: loginTheme.cardBg,
                borderColor: loginTheme.cardBorder,
              }}
            >
              <div className="flex items-center justify-between mb-5">
                <div className="flex items-center gap-2">
                  <div className="p-2 rounded-xl bg-emerald-500/20"><UserPlus className="w-5 h-5 text-emerald-300" /></div>
                  <h2
                  className="text-lg font-bold"
                  style={{ color: loginTheme.textMain }}
                >{isAR ? "إنشاء حساب جديد" : "Create New Account"}</h2>
                </div>
                <button type="button" onClick={() => setLang(isAR ? "en" : "ar")}
                  className="text-white/35 hover:text-white/80 text-xs font-semibold tracking-widest transition-colors uppercase"
                >
                  {isAR ? "EN" : "عربي"}
                </button>
              </div>

              <form onSubmit={handleRegister} className="space-y-3" autoComplete="off">
                <div className="space-y-1">
                  <label className="block text-xs font-semibold uppercase tracking-wider"
                    style={{ color: loginTheme.textMuted }}>{isAR ? "الاسم الكامل" : "Full Name"} <span className="text-red-400">*</span></label>
                  <input type="text" value={reg.displayName} onChange={e => setReg(p => ({ ...p, displayName: e.target.value }))} className={inputCls} placeholder={isAR ? "الاسم العربي" : "John Smith"} required dir={isAR ? "rtl" : "ltr"} autoComplete="off" />
                </div>
                <div className="space-y-1">
                  <label className="block text-xs font-semibold uppercase tracking-wider"
                    style={{ color: loginTheme.textMuted }}>{isAR ? "اسم المستخدم (للدخول)" : "Username (for login)"} <span className="text-red-400">*</span></label>
                  <input type="text" value={reg.username} onChange={e => setReg(p => ({ ...p, username: e.target.value }))} className={inputCls} placeholder="User123" required dir="ltr" autoComplete="off" />
                </div>
                <div className="space-y-1">
                  <label className="block text-xs font-semibold uppercase tracking-wider"
                    style={{ color: loginTheme.textMuted }}>{isAR ? "البريد الإلكتروني" : "Email"}</label>
                  <input type="email" value={reg.email} onChange={e => setReg(p => ({ ...p, email: e.target.value }))} className={inputCls} placeholder="user@example.com" dir="ltr" autoComplete="off" />
                </div>
                <div className="space-y-1">
                  <label className="block text-xs font-semibold uppercase tracking-wider"
                    style={{ color: loginTheme.textMuted }}>{isAR ? "رقم الهاتف" : "Phone Number"}</label>
                  <input type="tel" value={reg.phone} onChange={e => setReg(p => ({ ...p, phone: e.target.value }))} className={inputCls} placeholder="974XXXXXXXX" dir="ltr" autoComplete="off" />
                </div>
                <div className="space-y-1">
                  <label className="block text-xs font-semibold uppercase tracking-wider"
                    style={{ color: loginTheme.textMuted }}>{isAR ? "كلمة السر" : "Password"} <span className="text-red-400">*</span></label>
                  <div className="relative">
                    <input type={showRegPass ? "text" : "password"} value={reg.password} onChange={e => setReg(p => ({ ...p, password: e.target.value }))} className={`${inputCls} ${isAR ? "pl-12" : "pr-12"}`} placeholder={isAR ? "6 أحرف على الأقل" : "At least 6 characters"} required autoComplete="new-password" dir={isAR ? "rtl" : "ltr"} />
                    <button type="button" onClick={() => setShowRegPass(v => !v)} className={`absolute ${isAR ? "left-3" : "right-3"} top-1/2 -translate-y-1/2 text-white/40 hover:text-white transition-colors`}>
                      {showRegPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
                <div className="space-y-1">
                  <label className="block text-xs font-semibold uppercase tracking-wider"
                    style={{ color: loginTheme.textMuted }}>{isAR ? "تأكيد كلمة السر" : "Confirm Password"} <span className="text-red-400">*</span></label>
                  <div className="relative">
                    <input type={showRegConfirm ? "text" : "password"} value={reg.confirm} onChange={e => setReg(p => ({ ...p, confirm: e.target.value }))} className={`${inputCls} ${isAR ? "pl-12" : "pr-12"}`} placeholder="••••••••" required autoComplete="new-password" dir={isAR ? "rtl" : "ltr"} />
                    <button type="button" onClick={() => setShowRegConfirm(v => !v)} className={`absolute ${isAR ? "left-3" : "right-3"} top-1/2 -translate-y-1/2 text-white/40 hover:text-white transition-colors`}>
                      {showRegConfirm ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                {error && (
                  <motion.div initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }}
                    className="bg-red-500/20 border border-red-400/40 text-red-200 rounded-xl px-4 py-3 text-sm font-medium"
                  >{error}</motion.div>
                )}

                <button type="submit" disabled={loading}
                  className="w-full bg-gradient-to-l from-emerald-500 to-emerald-600 hover:from-emerald-400 hover:to-emerald-500 disabled:opacity-50 text-white font-bold py-3 rounded-xl transition-all shadow-lg mt-2 flex items-center justify-center gap-2"
                >
                  {loading ? (isAR ? "جارٍ التسجيل..." : "Registering...") : <><UserPlus className="w-4 h-4" />{isAR ? "إنشاء الحساب" : "Create Account"}</>}
                </button>
              </form>

              <div className="mt-4 text-center">
                <button onClick={() => { setMode("login"); setError(""); }} className="text-blue-300 hover:text-white text-sm font-medium transition-colors flex items-center gap-1.5 mx-auto">
                  {isAR ? <ArrowRight className="w-4 h-4" /> : <ArrowLeft className="w-4 h-4" />}
                  {isAR ? "العودة لتسجيل الدخول" : "Back to Sign In"}
                </button>
              </div>
            </motion.div>
          )}

          {/* ── REGISTERED SUCCESS ── */}
          {mode === "registered" && (
            <motion.div key="registered" initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }}
              className="bg-white/10 backdrop-blur-xl border border-white/15 rounded-3xl p-[var(--login-card-padding)] shadow-2xl text-center"
            >
              <div className="flex flex-col items-center gap-4 mb-6">
                <div className="bg-emerald-500/20 p-4 rounded-2xl ring-1 ring-emerald-400/30">
                  <CheckCircle className="w-10 h-10 text-emerald-300" />
                </div>
                <div>
                  <h2 className="text-xl font-bold text-white mb-2">{isAR ? "تم إنشاء حسابك بنجاح!" : "Account Created!"}</h2>
                  <p className="text-blue-200 text-sm leading-relaxed">
                    {isAR ? <>حسابك الآن في انتظار <span className="font-bold text-white">تفعيل من قبل المدير</span>.<br />بعد التفعيل ستتمكن من تسجيل الدخول.</> : <>Your account is pending <span className="font-bold text-white">admin approval</span>.<br />You can sign in once it's activated.</>}
                  </p>
                </div>
              </div>
              <button onClick={() => { setMode("login"); setError(""); }}
                className="w-full bg-gradient-to-l from-blue-500 to-blue-600 hover:from-blue-400 hover:to-blue-500 text-white font-bold py-3 rounded-xl transition-all flex items-center justify-center gap-2"
              >
                <LogIn className="w-4 h-4" />
                {isAR ? "العودة لتسجيل الدخول" : "Back to Sign In"}
              </button>
            </motion.div>
          )}

          {/* ── OTP ── */}
          {mode === "otp" && (
            <motion.div key="otp" initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -20 }}
              className="rounded-3xl p-[var(--login-card-padding)] shadow-xl backdrop-blur-xl"
              style={{
                background: loginTheme.cardBg,
                borderColor: loginTheme.cardBorder,
              }}
            >
              <div className="flex flex-col items-center mb-6">
                <div className="bg-blue-500/20 p-3 rounded-2xl mb-3 ring-1 ring-blue-400/30">
                  <ShieldCheck className="w-8 h-8 text-blue-300" />
                </div>
                <h2 className="text-xl font-bold text-white">{isAR ? "التحقق بخطوتين" : "Two-Step Verification"}</h2>
                {otpPending?.visibleCode ? (
                  <p className="text-blue-200 text-sm text-center mt-2 leading-relaxed">{isAR ? "أدخل الرمز الظاهر أدناه لإتمام تسجيل الدخول" : "Enter the code shown below to complete sign in"}</p>
                ) : (
                  <p className="text-blue-200 text-sm text-center mt-2 leading-relaxed">
                    {isAR ? "تم إرسال رمز التحقق إلى" : "Verification code sent to"} <span className="font-bold text-white">{buildContactHint()}</span>
                  </p>
                )}
              </div>

              <form onSubmit={handleVerifyOtp} className="space-y-5">
                {otpPending?.visibleCode && (
                  <div className="bg-amber-500/15 border border-amber-400/40 rounded-2xl px-5 py-4 text-center">
                    <p className="text-amber-200 text-xs font-semibold mb-3 uppercase tracking-wider">{isAR ? "رمز التحقق" : "Verification Code"}</p>
                    <div className="flex justify-center gap-2" dir="ltr">
                      {otpPending.visibleCode.split("").map((d, i) => (
                        <span key={i} className="w-10 h-11 flex items-center justify-center bg-white/15 border border-amber-400/50 rounded-xl text-white text-xl font-black">{d}</span>
                      ))}
                    </div>
                  </div>
                )}

                <OtpInput value={otpCode} onChange={setOtpCode} />

                {error && (
                  <motion.div initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }}
                    className="bg-red-500/20 border border-red-400/40 text-red-200 rounded-xl px-4 py-3 text-sm font-medium text-center"
                  >{error}</motion.div>
                )}

                <button type="submit" disabled={loading || otpCode.length < 6}
                  className="w-full bg-primary text-primary-foreground font-bold py-3 rounded-xl transition-all shadow-lg shadow-primary/20 hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2 focus-visible:ring-offset-transparent disabled:pointer-events-none disabled:opacity-50"
                >
                  {loading ? (isAR ? "جارٍ التحقق..." : "Verifying...") : (isAR ? "تأكيد الرمز" : "Confirm Code")}
                </button>

                <div className="flex items-center justify-between text-sm pt-1">
                  <button type="button" onClick={() => { setMode("login"); setError(""); setOtpCode(""); }}
                    className="text-blue-300 hover:text-white flex items-center gap-1.5 transition-colors font-medium"
                  >
                    {isAR ? <ArrowRight className="w-4 h-4" /> : <ArrowLeft className="w-4 h-4" />} {isAR ? "العودة" : "Back"}
                  </button>
                  <button type="button" onClick={handleResend} disabled={resendCooldown > 0 || loading}
                    className="text-blue-300 hover:text-white disabled:text-blue-300/40 flex items-center gap-1.5 transition-colors font-medium"
                  >
                    <RefreshCw className={`w-4 h-4 ${resendCooldown > 0 ? "" : "hover:rotate-180 transition-transform duration-500"}`} />
                    {resendCooldown > 0
                      ? (isAR ? `إعادة الإرسال (${resendCooldown}ث)` : `Resend (${resendCooldown}s)`)
                      : (isAR ? "إعادة إرسال الرمز" : "Resend Code")}
                  </button>
                </div>
              </form>
            </motion.div>
          )}

          {/* ── FORGOT PASSWORD ── */}
          {mode === "forgot" && (
            <motion.div key="forgot" initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -20 }}
              className="rounded-3xl p-[var(--login-card-padding)] shadow-xl backdrop-blur-xl"
              style={{
                background: loginTheme.cardBg,
                borderColor: loginTheme.cardBorder,
              }}
            >
              <div className="flex items-center justify-between mb-[var(--login-gap)]">
                <div className="flex items-center gap-2">
                  <div className="p-2 rounded-xl bg-amber-500/20"><KeyRound className="w-5 h-5 text-amber-300" /></div>
                  <h2
                  className="text-lg font-bold"
                  style={{ color: loginTheme.textMain }}
                >{isAR ? "نسيت كلمة المرور؟" : "Forgot Password?"}</h2>
                </div>
                <button type="button" onClick={() => setLang(isAR ? "en" : "ar")}
                  className="text-white/35 hover:text-white/80 text-xs font-semibold tracking-widest transition-colors uppercase"
                >{isAR ? "EN" : "عربي"}</button>
              </div>

              <p className="text-blue-200 text-sm mb-5 leading-relaxed">
                {isAR
                  ? "أدخل اسم المستخدم الخاص بك وسنرسل رمز التحقق إلى بريدك الإلكتروني المسجّل."
                  : "Enter your username and we'll send a verification code to your registered email."}
              </p>

              <form onSubmit={handleForgotPassword} className="space-y-4">
                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold uppercase tracking-wider"
                    style={{ color: loginTheme.textMuted }}>{isAR ? "اسم المستخدم" : "Username"}</label>
                  <input type="text" value={forgotUsername} onChange={e => setForgotUsername(e.target.value)}
                    className={inputCls} placeholder={isAR ? "أدخل اسم المستخدم" : "Enter username"} dir={isAR ? "rtl" : "ltr"} required autoComplete="username" />
                </div>

                {error && (
                  <motion.div initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }}
                    className="bg-red-500/20 border border-red-400/40 text-red-200 rounded-xl px-4 py-3 text-sm font-medium"
                  >{error}</motion.div>
                )}

                <button type="submit" disabled={loading || !forgotUsername.trim()}
                  className="w-full bg-gradient-to-l from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 disabled:opacity-50 text-white font-bold py-3 rounded-xl transition-all shadow-lg flex items-center justify-center gap-2"
                >
                  {loading
                    ? (isAR ? "جارٍ الإرسال..." : "Sending...")
                    : <><KeyRound className="w-4 h-4" />{isAR ? "إرسال رمز التحقق" : "Send Verification Code"}</>}
                </button>
              </form>

              <div className="mt-5 text-center">
                <button onClick={() => { setMode("login"); setError(""); }} className="text-blue-300 hover:text-white text-sm font-medium transition-colors flex items-center gap-1.5 mx-auto">
                  {isAR ? <ArrowRight className="w-4 h-4" /> : <ArrowLeft className="w-4 h-4" />}
                  {isAR ? "العودة لتسجيل الدخول" : "Back to Sign In"}
                </button>
              </div>
            </motion.div>
          )}

          {/* ── RESET OTP ── */}
          {mode === "reset-otp" && (
            <motion.div key="reset-otp" initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -20 }}
              className="rounded-3xl p-[var(--login-card-padding)] shadow-xl backdrop-blur-xl"
              style={{
                background: loginTheme.cardBg,
                borderColor: loginTheme.cardBorder,
              }}
            >
              <div className="flex flex-col items-center mb-6">
                <div className="bg-amber-500/20 p-3 rounded-2xl mb-3 ring-1 ring-amber-400/30">
                  <ShieldCheck className="w-8 h-8 text-amber-300" />
                </div>
                <h2 className="text-xl font-bold text-white">{isAR ? "رمز إعادة التعيين" : "Reset Verification Code"}</h2>
                {resetVisibleCode ? (
                  <p className="text-blue-200 text-sm text-center mt-2 leading-relaxed">{isAR ? "أدخل الرمز الظاهر أدناه لإعادة تعيين كلمة السر" : "Enter the code shown below to reset your password"}</p>
                ) : (
                  <p className="text-blue-200 text-sm text-center mt-2 leading-relaxed">
                    {isAR ? "تم إرسال رمز التحقق إلى" : "Verification code sent to"}{" "}
                    <span className="font-bold text-white">{resetMaskedEmail || (isAR ? "بريدك الإلكتروني" : "your email")}</span>
                  </p>
                )}
              </div>

              <form onSubmit={handleVerifyResetOtp} className="space-y-5">
                {resetVisibleCode && (
                  <div className="bg-amber-500/15 border border-amber-400/40 rounded-2xl px-5 py-4 text-center">
                    <p className="text-amber-200 text-xs font-semibold mb-3 uppercase tracking-wider">{isAR ? "رمز التحقق" : "Verification Code"}</p>
                    <div className="flex justify-center gap-2" dir="ltr">
                      {resetVisibleCode.split("").map((d, i) => (
                        <span key={i} className="w-10 h-11 flex items-center justify-center bg-white/15 border border-amber-400/50 rounded-xl text-white text-xl font-black">{d}</span>
                      ))}
                    </div>
                  </div>
                )}

                <OtpInput value={resetOtpCode} onChange={setResetOtpCode} />

                {error && (
                  <motion.div initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }}
                    className="bg-red-500/20 border border-red-400/40 text-red-200 rounded-xl px-4 py-3 text-sm font-medium text-center"
                  >{error}</motion.div>
                )}

                <button type="submit" disabled={loading || resetOtpCode.length < 6}
                  className="w-full bg-primary text-primary-foreground font-bold py-3 rounded-xl transition-all shadow-lg shadow-primary/20 hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2 focus-visible:ring-offset-transparent disabled:pointer-events-none disabled:opacity-50"
                >
                  {loading ? (isAR ? "جارٍ التحقق..." : "Verifying...") : (isAR ? "تأكيد الرمز" : "Confirm Code")}
                </button>

                <div className="flex items-center justify-between text-sm pt-1">
                  <button type="button" onClick={() => { setMode("forgot"); setError(""); setResetOtpCode(""); }}
                    className="text-blue-300 hover:text-white flex items-center gap-1.5 transition-colors font-medium"
                  >
                    {isAR ? <ArrowRight className="w-4 h-4" /> : <ArrowLeft className="w-4 h-4" />} {isAR ? "العودة" : "Back"}
                  </button>
                </div>
              </form>
            </motion.div>
          )}

          {/* ── NEW PASSWORD ── */}
          {mode === "new-password" && (
            <motion.div key="new-password" initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -20 }}
              className="rounded-3xl p-[var(--login-card-padding)] shadow-xl backdrop-blur-xl"
              style={{
                background: loginTheme.cardBg,
                borderColor: loginTheme.cardBorder,
              }}
            >
              <div className="flex items-center gap-2 mb-6">
                <div className="p-2 rounded-xl bg-emerald-500/20"><KeyRound className="w-5 h-5 text-emerald-300" /></div>
                <h2
                className="text-lg font-bold"
                style={{ color: loginTheme.textMain }}
              >{isAR ? "تعيين كلمة مرور جديدة" : "Set New Password"}</h2>
              </div>

              <form onSubmit={handleSetNewPassword} className="space-y-4">
                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold uppercase tracking-wider"
                    style={{ color: loginTheme.textMuted }}>{isAR ? "كلمة السر الجديدة" : "New Password"}</label>
                  <div className="relative">
                    <input type={showNewPass ? "text" : "password"} value={newPassword} onChange={e => setNewPassword(e.target.value)}
                      className={`${inputCls} ${isAR ? "pl-12" : "pr-12"}`}
                      placeholder={isAR ? "6 أحرف على الأقل" : "At least 6 characters"} required autoComplete="new-password" dir={isAR ? "rtl" : "ltr"} />
                    <button type="button" onClick={() => setShowNewPass(v => !v)}
                      className={`absolute ${isAR ? "left-3" : "right-3"} top-1/2 -translate-y-1/2 text-white/40 hover:text-white transition-colors`}>
                      {showNewPass ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                    </button>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold uppercase tracking-wider"
                    style={{ color: loginTheme.textMuted }}>{isAR ? "تأكيد كلمة السر" : "Confirm Password"}</label>
                  <div className="relative">
                    <input type={showConfirmPass ? "text" : "password"} value={confirmPassword} onChange={e => setConfirmPassword(e.target.value)}
                      className={`${inputCls} ${isAR ? "pl-12" : "pr-12"}`}
                      placeholder="••••••••" required autoComplete="new-password" dir={isAR ? "rtl" : "ltr"} />
                    <button type="button" onClick={() => setShowConfirmPass(v => !v)}
                      className={`absolute ${isAR ? "left-3" : "right-3"} top-1/2 -translate-y-1/2 text-white/40 hover:text-white transition-colors`}>
                      {showConfirmPass ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                    </button>
                  </div>
                </div>

                {error && (
                  <motion.div initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }}
                    className="bg-red-500/20 border border-red-400/40 text-red-200 rounded-xl px-4 py-3 text-sm font-medium"
                  >{error}</motion.div>
                )}

                <button type="submit" disabled={loading || !newPassword || !confirmPassword}
                  className="w-full bg-gradient-to-l from-emerald-500 to-emerald-600 hover:from-emerald-400 hover:to-emerald-500 disabled:opacity-50 text-white font-bold py-3 rounded-xl transition-all shadow-lg flex items-center justify-center gap-2"
                >
                  {loading ? (isAR ? "جارٍ الحفظ..." : "Saving...") : <><CheckCircle className="w-4 h-4" />{isAR ? "حفظ كلمة السر الجديدة" : "Save New Password"}</>}
                </button>
              </form>
            </motion.div>
          )}

        </AnimatePresence>

        <p className="text-center text-white/25 text-xs mt-[var(--login-gap)] font-medium [overflow-wrap:anywhere]">
          {loginFooterText}
                  </p>
        <p
          onClick={handleVersionClick}
          className="text-center text-white/25 text-xs mt-2 font-medium cursor-default select-none"
        >
          Version {appVersion}
        </p>
      </motion.div>

      {showDeveloperUnlockModal && (
        <div className="fixed inset-0 z-50 flex overflow-y-auto bg-black/60 p-4 backdrop-blur-sm">
          <form
            onSubmit={handleDeveloperUnlock}
            className="m-auto w-full max-w-sm rounded-2xl border border-white/15 bg-slate-950/95 p-[var(--login-card-padding)] shadow-2xl"
            dir="rtl"
          >
            <h2 className="mb-5 text-center text-xl font-bold text-white">دخول المطور</h2>

            <div className="space-y-2">
              <label className="block text-xs font-semibold text-white/70">كلمة المرور</label>
              <PasswordInput
                isAR={isAR}
                toggleClassName="border-white/15 bg-white/5 text-white/80 hover:bg-white/10"
                value={developerPassword}
                onChange={(event) => setDeveloperPassword(event.target.value)}
                className={inputCls}
                autoComplete="off"
                autoFocus
                dir="ltr"
              />
            </div>

            {developerUnlockMessage && (
              <div className="mt-4 rounded-xl bg-red-500/15 px-3 py-2 text-sm font-medium text-red-200">
                {developerUnlockMessage}
              </div>
            )}

            <div className="mt-6 flex items-center gap-3">
              <button
                type="button"
                onClick={() => {
                  setShowDeveloperUnlockModal(false);
                  setDeveloperPassword("");
                  setDeveloperUnlockMessage("");
                }}
                className="flex-1 rounded-xl border border-white/20 px-4 py-2.5 text-sm font-bold text-white/80 transition hover:bg-white/10"
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={isDeveloperUnlocking || !developerPassword.trim()}
                className="flex-1 rounded-xl bg-primary px-4 py-2.5 text-sm font-bold text-primary-foreground transition hover:bg-primary/90 disabled:opacity-50"
              >
                {isDeveloperUnlocking ? "جاري الدخول..." : "دخول"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}


