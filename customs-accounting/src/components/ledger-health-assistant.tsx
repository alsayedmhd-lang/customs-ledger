import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { checkDesktopSaveResult } from "@workspace/api-client-react";
import { Activity, ChevronDown, X } from "lucide-react";
import { useLanguage } from "@/lib/language-context";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import type { HealthCode, HealthNotice } from "@/lib/ledger-health";

const messages: Record<HealthCode, [string, string]> = {
  "backend-ready": ["خدمة Ledger المحلية تستجيب. يمكنك متابعة العمل.", "The local Ledger service is responding. You can continue."],
  "backend-restored": ["عاد الاتصال بخدمة Ledger تلقائيًا. تابع عملك، وراجع قائمة المستندات إذا انقطع الاتصال أثناء الحفظ.", "Ledger restored the connection automatically. Continue working and check the document list if a save was interrupted."],
  "backend-recovering": ["توقفت خدمة Ledger المحلية. يحاول البرنامج تشغيلها تلقائيًا. انتظر قليلًا واضغط «فحص الاتصال».", "The local Ledger service stopped. Ledger is trying to restart it. Wait briefly and select Check connection."],
  "backend-unreachable": ["خدمة Ledger المحلية لا تستجيب. انتظر انتهاء أي حفظ أو مزامنة ثم أعد الفحص. إذا استمر العطل، انسخ التقرير وأعد فتح Ledger بعد تأمين بياناتك غير المحفوظة.", "The local Ledger service is unresponsive. Wait for any save or sync to finish and check again. If the problem persists, copy the report, secure any unsaved work, and reopen Ledger."],
  "session-expired": ["تعذّر التحقق من جلسة الدخول. احتفظ بالبيانات التي كتبتها، ثم سجّل الدخول مجددًا. إذا كنت تحفظ مستندًا، ابحث عنه قبل إعادة الحفظ.", "Ledger could not verify your session. Keep a copy of your entries, then sign in again. If you were saving a document, look for it before saving again."],
  "permission": ["حسابك لا يملك الصلاحية اللازمة لهذه العملية. اطلب من مسؤول Ledger مراجعة صلاحيات حسابك للعملية المطلوبة.", "Your account lacks permission for this action. Ask your Ledger administrator to review the required access."],
  "connection": ["تعذّر الاتصال أثناء الطلب. افحص الاتصال ثم حدّث الصفحة بعد حفظ أي عمل مفتوح.", "The request lost its connection. Check the connection, then refresh after securing any unsaved work."],
  "server-error": ["واجهت خدمة Ledger خطأ أثناء تنفيذ العملية. أعد فحص الاتصال، وانسخ التقرير للدعم إذا تكرر الخطأ.", "The Ledger service encountered an error. Check the connection and copy the report for support if it happens again."],
  "receipt-balance": ["المبلغ أكبر من المتبقي على الفاتورة. راجع المدفوعات الظاهرة وخفّض مبلغ السند إلى المتبقي، أو سجّل الفائض رصيدًا للعميل من شاشة التوزيع.", "The receipt exceeds the remaining invoice balance. Review the payments and lower the amount, or record the excess as customer credit from the allocation screen."],
  "allocation-changed": ["تعذّر تطبيق التوزيع بالأرصدة الحالية. أعد تحميل الفواتير، ثم راجع المبلغ المخصص لكل فاتورة قبل التأكيد.", "Ledger could not apply the allocation with the current balances. Reload the invoices and review the proposed amounts before confirming."],
  "validation": ["رفض Ledger بيانات العملية. راجع الرسالة الظاهرة بجوار العملية، صحّح الحقل المذكور، ثم أعد المحاولة.", "Ledger rejected the submitted details. Read the message next to the failed action, correct the indicated field, and try again."],
  "save-unconfirmed": ["لم تصل نتيجة الحفظ بشكل مؤكّد. افحص الاتصال ثم أعد المحاولة من نفس النموذج بالبيانات نفسها. إذا بقيت النتيجة معلّقة، ابحث عن المستند في القائمة وانسخ التقرير للدعم.", "The save result could not be confirmed. Check the connection, then retry from the same form with the same entries. If the result remains uncertain, look for the document in the list and copy the report for support."],
  "save-input-changed": ["تغيّرت البيانات بعد محاولة حفظ لم تتأكد نتيجتها. ابحث عن المستند في القائمة. إذا وجدته، افتحه وعدّل بياناته من شاشة التعديل. إذا لم تجده، أعد البيانات السابقة أو انسخ التقرير للدعم.", "The entries changed after a save with an uncertain result. Look for the document in its list. If you find it, open it to make edits. Otherwise restore the previous entries or copy the report for support."],
  "save-in-progress": ["طلب الحفظ الأول قيد التنفيذ. انتظر ظهور النتيجة.", "A save is already in progress. Wait for its result."],
  "save-recovered": ["وجد Ledger المستند الذي حفظه الطلب السابق وأعاد فتح نتيجة الحفظ.", "Ledger found the document saved by the previous request and recovered its result."],
  "invoice-possible-match": ["عُثر على فاتورة لها رقم بيان أو بوليصة مطابق. افتحها وراجع المستندين قبل المتابعة.", "Another invoice has a matching declaration or bill of lading. Open it and compare both documents before continuing."],
  "receipt-client-mismatch": ["عميل السند مختلف عن عميل الفاتورة. افتح الفاتورة للتحقق من العميل الصحيح.", "The receipt customer differs from the invoice customer. Open the invoice to check the correct customer."],
  "print-logo": ["تعذّر تحميل الشعار في المعاينة. أعد فتح المعاينة، أو أعد اختيار ملف الشعار من إعدادات الشركة. يمكنك إخفاؤه من خيارات الطباعة عند الحاجة.", "The logo could not load. Reopen the preview or select the logo again in company settings. You can hide it in print options if needed."],
  "print-stamp": ["تعذّر تحميل الختم في المعاينة. أعد فتح المعاينة، أو أعد اختيار ملف الختم من إعدادات الشركة. يمكنك إخفاؤه من خيارات الطباعة عند الحاجة.", "The stamp could not load. Reopen the preview or select the stamp again in company settings. You can hide it in print options if needed."],
  "print-preview": ["تعذّر فتح معاينة الطباعة. افتح المستند من قائمته ثم اضغط طباعة مرة أخرى.", "The print preview could not open. Open the document from its list and select Print again."],
};

const validOperations = new Set(["backend", "invoice", "receipt", "print", "application"]);

type ConnectionResult = {
  service: "healthy" | "recovering" | "unreachable" | "checking" | "unavailable";
  session: "valid" | "expired" | "missing" | "unknown";
  checkedAt: number;
  serviceCheckMs: number | null;
};

export default function LedgerHealthAssistant() {
  const { lang } = useLanguage();
  const [location] = useLocation();
  const page = location.split("?")[0];
  const currentPage = useRef(page);
  currentPage.current = page;
  const isAR = lang === "ar";
  const tr = (ar: string, en: string) => isAR ? ar : en;
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [connection, setConnection] = useState<ConnectionResult | null>(null);
  const [entries, setEntries] = useState<(HealthNotice & { at: string; page: string; count: number })[]>([]);
  const [backup, setBackup] = useState<Awaited<ReturnType<NonNullable<NonNullable<Window["electronAPI"]>["getLedgerHealthBackupStatus"]>>>>(null);
  const [saveChecks, setSaveChecks] = useState<Record<string, "checking" | "unconfirmed" | "failed" | number>>({});
  const [report, setReport] = useState<string | null>(null);
  const [reportStatus, setReportStatus] = useState("");
  const [reportBusy, setReportBusy] = useState(false);
  const reportView = useRef(0);
  const runCheck = useRef<(() => void) | null>(null);
  const printWindow = window.name === "external-print-window";

  function closeReport() {
    reportView.current++;
    setReport(null);
    setReportStatus("");
  }

  useEffect(() => {
    const checkBackend = window.electronAPI?.checkLedgerHealth;
    if (!checkBackend) return;
    let disposed = false;
    let busy = false;
    let hadFailure = false;
    let retry: number | undefined;

    function record(notice: HealthNotice, show: boolean) {
      const entry = { ...notice, at: new Date().toISOString(), page: currentPage.current };
      setEntries(previous => {
        const same = (item: typeof previous[number]) =>
          item.code === entry.code && item.operation === entry.operation && item.page === entry.page &&
          item.savePath === entry.savePath && item.documentId === entry.documentId;
        return [{ ...entry, count: (previous.find(same)?.count ?? 0) + 1 }, ...previous.filter(item => !same(item))].slice(0, 12);
      });
      if (show) setOpen(true);
    }
    function receive(event: Event) {
      const notice = (event as CustomEvent<HealthNotice>).detail;
      if (!notice || !Object.hasOwn(messages, notice.code) || !validOperations.has(notice.operation)) return;
      const documentId = ["save-recovered", "invoice-possible-match", "receipt-client-mismatch"].includes(notice.code) &&
        Number.isSafeInteger(notice.documentId) &&
        Number(notice.documentId) > 0 ? notice.documentId : undefined;
      const savePath = (notice.code === "save-unconfirmed" || notice.code === "save-input-changed") &&
        typeof notice.savePath === "string" && /^\/api\/(?:invoices|receipts)(?:\/\d+(?:\/issue)?)?$/.test(notice.savePath)
        ? notice.savePath : undefined;
      if (savePath) setSaveChecks(previous => ({ ...previous, [savePath]: "unconfirmed" }));
      record({ code: notice.code, operation: notice.operation, documentId, savePath }, false);
    }
    async function check(manual = false, remainingRetries = 3) {
      if (printWindow || busy || disposed) return;
      window.clearTimeout(retry);
      retry = undefined;
      busy = true;
      setChecking(true);
      const started = performance.now();
      const result: ConnectionResult = {
        service: "unavailable",
        session: "unknown",
        checkedAt: Date.now(),
        serviceCheckMs: null,
      };
      let waiting = false;
      try {
        result.service = await checkBackend!();
        if (disposed) return;
        if (result.service === "healthy") result.serviceCheckMs = Math.round(performance.now() - started);
        if (result.service === "checking" && remainingRetries > 0) {
          waiting = true;
          retry = window.setTimeout(() => void check(manual, remainingRetries - 1), 1200);
          return;
        }
        if (result.service === "healthy") {
          if (hadFailure) record({ code: "backend-restored", operation: "backend" }, !manual);
          hadFailure = false;
          const token = sessionStorage.getItem("auth_token");
          if (!token) {
            result.session = "missing";
          } else {
            try {
              const auth = await fetch(`${import.meta.env.VITE_API_BASE_URL}/api/auth/me`, {
                headers: { Authorization: `Bearer ${token}` },
                cache: "no-store",
                signal: AbortSignal.timeout(5000),
              });
              if (!disposed && sessionStorage.getItem("auth_token") === token) {
                if (auth.ok) result.session = "valid";
                if (auth.status === 401) {
                  result.session = "expired";
                  record({ code: "session-expired", operation: "application" }, !manual);
                }
              }
            } catch {
              // A failed session check does not change the measured service status.
            }
          }
        } else if (result.service !== "checking") {
          hadFailure = true;
          record({ code: result.service === "recovering" ? "backend-recovering" : "backend-unreachable", operation: "backend" }, !manual);
          if (result.service === "recovering") retry = window.setTimeout(() => void check(), 6000);
        }
      } catch {
        if (!disposed) record({ code: "connection", operation: "backend" }, !manual);
      } finally {
        busy = false;
        if (!disposed && !waiting) {
          setChecking(false);
          if (manual) setConnection({ ...result, checkedAt: Date.now() });
        }
      }
    }

    let lastCheck = Date.now();
    function focus() {
      const now = Date.now();
      if (busy || retry !== undefined || now - lastCheck < 10000) return;
      lastCheck = now;
      void check();
    }
    runCheck.current = () => { setReportStatus(""); setConnection(null); void check(true); };
    const unsubscribeMinimize = window.electronAPI?.onLedgerWindowMinimized?.(() => {
      closeReport();
      setOpen(false);
    });
    const unsubscribePrint = window.electronAPI?.onLedgerPrintFailure?.(() => {
      record({ code: "print-preview", operation: "print" }, false);
    });
    const openAssistant = () => setOpen(true);
    window.addEventListener("ledger-health-open", openAssistant);
    window.addEventListener("ledger-health", receive);
    window.addEventListener("focus", focus);
    return () => {
      disposed = true;
      unsubscribePrint?.();
      unsubscribeMinimize?.();
      window.clearTimeout(retry);
      window.removeEventListener("ledger-health-open", openAssistant);
      window.removeEventListener("ledger-health", receive);
      window.removeEventListener("focus", focus);
      runCheck.current = null;
    };
  }, [printWindow]);

  useEffect(() => {
    if (!open || printWindow) return;
    let active = true;
    void window.electronAPI?.getLedgerHealthBackupStatus?.()
      .then(result => { if (active) setBackup(result); })
      .catch(() => { if (active) setBackup(null); });
    return () => { active = false; };
  }, [open, printWindow]);

  async function verifySave(path: string) {
    setSaveChecks(previous => ({ ...previous, [path]: "checking" }));
    try {
      const result = await checkDesktopSaveResult(path);
      setSaveChecks(previous => ({ ...previous, [path]: result.state === "saved" ? result.id : "unconfirmed" }));
    } catch {
      setSaveChecks(previous => ({ ...previous, [path]: "failed" }));
    }
  }

  function openSettings(target: "branding" | "backup") {
    sessionStorage.setItem("ledger-health-settings-tab", target);
    window.dispatchEvent(new Event("ledger-health-settings"));
  }

  if (!window.electronAPI?.checkLedgerHealth || (printWindow && !open && !entries.length)) return null;

  const pageNotice = entries.find(entry => entry.page === page && entry.operation !== "backend")
    ?? entries.find(entry => entry.operation === "backend" || entry.code === "session-expired");
  const pageHasIssue = Boolean(pageNotice && !["backend-ready", "backend-restored", "save-recovered"].includes(pageNotice.code));

  const summary = Array.from(entries.reduce((groups, entry) => {
    const key = entry.code + ":" + entry.operation;
    const current = groups.get(key);
    groups.set(key, current ? { ...current, count: current.count + entry.count } : entry);
    return groups;
  }, new Map<string, typeof entries[number]>()).values());

  const backupDate = backup?.lastSuccessfulAt
    ? new Date(backup.lastSuccessfulAt).toLocaleString(isAR ? "ar-QA" : "en-GB") : null;
  const backupWarning = backup?.folderUnavailable
    ? tr("تعذّر الكتابة في مجلد النسخ. راجع صلاحيات المجلد.", "The backup folder is not writable. Check its permissions.")
    : backup?.lowSpace
    ? tr("المساحة المتاحة أقل من حجم قاعدة البيانات. حرّر مساحة قبل النسخ.", "Free space is below the database size. Free up space before backing up.")
    : backup?.lastAttemptFailed
    ? tr("فشلت آخر محاولة نسخ خلال هذه الجلسة. راجع إعدادات النسخ الاحتياطي.", "The last backup attempt in this session failed. Check backup settings.")
    : null;

  const connectionRows = connection ? [
    [tr("نوع الاتصال", "Connection type"), tr("خدمة Ledger على هذا الجهاز", "Ledger service on this device")],
    [tr("حالة الخدمة", "Service status"), {
      healthy: tr("تستجيب", "Responding"),
      recovering: tr("جارٍ استعادة الاتصال", "Recovering"),
      unreachable: tr("لا تستجيب", "Not responding"),
      checking: tr("الفحص جارٍ في الخدمة. حاول مجددًا بعد قليل.", "The service is still checking. Try again shortly."),
      unavailable: tr("تعذّر فحص الخدمة", "Unable to check service"),
    }[connection.service]],
    [tr("جلسة الدخول", "Sign-in session"), {
      valid: tr("نشطة", "Active"),
      expired: tr("انتهت. سجّل الدخول مجددًا.", "Expired. Sign in again."),
      missing: tr("لا توجد جلسة دخول", "No sign-in session"),
      unknown: tr("تعذّر التحقق", "Could not verify"),
    }[connection.session]],
    ...(connection.serviceCheckMs === null ? [] : [[
      tr("مدة فحص الخدمة", "Service check time"),
      connection.serviceCheckMs.toLocaleString(isAR ? "ar-QA" : "en-GB") + " " + tr("مللي ثانية", "ms"),
    ]]),
    [tr("وقت الفحص", "Checked at"), new Date(connection.checkedAt).toLocaleString(isAR ? "ar-QA" : "en-GB")],
  ] : [];

  async function buildReport() {
    const version = await window.electronAPI?.getAppVersion?.().catch(() => undefined);
    const language = isAR ? 0 : 1;
    const reportOperationLabels = {
      backend: ["الاتصال بخدمة ليدجر", "Ledger service connection"],
      invoice: ["الفواتير", "Invoices"],
      receipt: ["سندات القبض", "Receipts"],
      print: ["الطباعة والمعاينة", "Printing and preview"],
      application: ["البرنامج", "Application"],
    } as const;
    const formatDate = new Intl.DateTimeFormat(isAR ? "ar-QA" : "en-GB", {
      dateStyle: "medium",
      timeStyle: "medium",
    });
    const sections: string[] = [];
    for (const { at, code, operation, count } of summary) {
      sections.push([
        reportOperationLabels[operation][language],
        tr("آخر تسجيل", "Last recorded") + " — " + formatDate.format(new Date(at)),
        messages[code][language],
        ...(count > 1 ? [tr("عدد مرات التسجيل في هذه الجلسة", "Times recorded in this session") + " — " + count.toLocaleString(isAR ? "ar-QA" : "en-GB")] : []),
      ].join("\n"));
    }
    if (connectionRows.length) {
      sections.unshift([
        tr("نتيجة فحص الاتصال", "Connection check result"),
        ...connectionRows.map(([label, value]) => label + " — " + value),
      ].join("\n"));
    }
    if (backup) {
      sections.push([
        tr("النسخ الاحتياطي لقاعدة البيانات", "Database backups"),
        backupDate ? tr("آخر نسخة مكتملة", "Last completed backup") + " — " + backupDate
          : tr("لم يُعثر على نسخة مكتملة في المجلد الحالي.", "No completed backup was found in the current folder."),
        ...(backupWarning ? [backupWarning] : []),
      ].join("\n"));
    }
    const title = tr("Ledger Desktop — تقرير صحة البرنامج", "Ledger Desktop — Program health report");
    const versionLine = tr("الإصدار", "Version") + " " + (version ?? tr("غير معروف", "unknown"));
    const generated = tr("أُعدّ التقرير", "Report created") + " — " + formatDate.format(new Date());
    return [
      [title, versionLine, generated].join("\n"),
      ...(sections.length ? sections : [
        tr("لم تسجّل هذه النافذة أي تنبيهات أو نتائج للفحص بعد.",
           "This window has not recorded any alerts or check results yet."),
      ]),
    ].join("\n\n");
  }

  async function handleReport(action: "show" | "copy" | "save") {
    const view = reportView.current;
    setReportBusy(true);
    setReportStatus("");
    let content: string | undefined;
    try {
      content = await buildReport();
      if (view !== reportView.current) return;
      if (action === "show") setReport(content);
      if (action === "copy") {
        const copy = window.electronAPI?.copyLedgerHealthReport;
        if (copy) {
          if (!(await copy(content))) throw new Error("Clipboard unavailable");
        } else {
          await navigator.clipboard.writeText(content);
        }
        if (view !== reportView.current) return;
        setReportStatus(tr("تم النسخ. للصق النص افتح المفكرة واضغط Ctrl+V، أو اختر «حفظ وفتح التقرير».", "Copied. Paste in Notepad with Ctrl+V, or choose Save and open report."));
      } else if (action === "save") {
        const result = await window.electronAPI?.saveLedgerHealthReport?.(content);
        if (view !== reportView.current) return;
        if (result === "opened") setReportStatus(tr("تم حفظ التقرير وفتحه.", "Report saved and opened."));
        else if (result === "saved") setReportStatus(tr("تم الحفظ. افتح الملف النصي من المجلد الذي اخترته.", "Saved. Open the text file from the folder you selected."));
        else if (result !== "canceled") throw new Error("Save failed");
      }
    } catch {
      if (view !== reportView.current) return;
      if (content) setReport(content);
      setReportStatus(action === "copy"
        ? tr("تعذّر النسخ. يمكنك تحديد النص الظاهر ونسخه، أو حفظه كملف.", "Copy failed. Select the visible text to copy it, or save it as a file.")
        : tr("تعذّر حفظ التقرير. اختر مجلدًا آخر أو انسخ النص الظاهر.", "Could not save the report. Choose another folder or copy the visible text."));
    } finally {
      setReportBusy(false);
    }
  }

  return (
    <aside dir={isAR ? "rtl" : "ltr"} className="fixed bottom-3 end-3 z-40 max-w-[calc(100vw-1.5rem)] print:hidden">
      {open ? <section aria-label={tr("صحة البرنامج", "Program health")} className="w-96 max-w-full rounded-xl border bg-card p-4 text-card-foreground shadow-xl">
        <div data-ledger-health-toolbar="header" className="mb-3 space-y-1 border-b pb-2">
          <div data-ledger-health-title-row="" className="flex items-center justify-between gap-2">
            <h2 className="font-semibold">{tr("صحة البرنامج", "Program health")}</h2>
            <Button variant="ghost" size="icon" className="size-7 shrink-0" onClick={() => { closeReport(); setOpen(false); }} aria-label={tr("إغلاق", "Close")}><X className="size-4" /></Button>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {!printWindow && <Button size="sm" variant="outline" disabled={checking} onClick={() => runCheck.current?.()}>
              {checking ? tr("جارٍ الفحص…", "Checking…") : tr("فحص الاتصال", "Check connection")}
            </Button>}
            <DropdownMenu dir={isAR ? "rtl" : "ltr"}>
              <DropdownMenuTrigger asChild>
                <Button size="sm" variant="outline" disabled={reportBusy}>
                  {tr("التقرير", "Report")}<ChevronDown className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" side="bottom" sideOffset={6} className="bg-white text-slate-900" style={{ backgroundColor: "#ffffff", color: "#0f172a", opacity: 1, animation: "none" }}>
                <DropdownMenuItem className="focus:bg-slate-100 focus:text-slate-900" onSelect={() => void handleReport("show")}>{tr("عرض التقرير", "Show report")}</DropdownMenuItem>
                <DropdownMenuItem className="focus:bg-slate-100 focus:text-slate-900" onSelect={() => void handleReport("copy")}>{tr("نسخ التقرير", "Copy report")}</DropdownMenuItem>
                <DropdownMenuItem className="focus:bg-slate-100 focus:text-slate-900" onSelect={() => void handleReport("save")}>{tr("حفظ وفتح التقرير", "Save and open report")}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        {connectionRows.length > 0 && <div className="mb-3 rounded-md bg-muted/60 p-2 text-xs" role="status">
          <h3 className="mb-1 font-semibold">{tr("نتيجة فحص الاتصال", "Connection check result")}</h3>
          <dl className="space-y-1">
            {connectionRows.map(([label, value]) => <div key={label} className="flex justify-between gap-3">
              <dt className="shrink-0 text-muted-foreground">{label}</dt>
              <dd className="text-end font-medium">{value}</dd>
            </div>)}
          </dl>
        </div>}
        <div aria-live="polite" className="max-h-56 space-y-2 overflow-auto text-sm">
          {summary.length ? summary.slice(0, 5).map(({ code, at, operation, documentId, count, savePath }) => (
            <div key={`${code}-${at}-${operation}`} className="rounded-md bg-muted/60 p-2">
              <p>{messages[code][isAR ? 0 : 1]}</p>
              {count > 1 && <p className="text-xs text-muted-foreground">{tr("مرات التسجيل في هذه الجلسة", "Times recorded this session")} · {count.toLocaleString(isAR ? "ar-QA" : "en-GB")} · {new Date(at).toLocaleTimeString(isAR ? "ar-QA" : "en-GB")}</p>}
              {(code === "print-stamp" || code === "print-logo") && (
                <Link className="underline" href="/settings" onClick={() => openSettings("branding")}>{tr("فتح إعدادات الشعار والختم", "Open logo and stamp settings")}</Link>
              )}
              {savePath && <div className="mt-1 space-y-1">
                <Button type="button" size="sm" variant="outline" disabled={saveChecks[savePath] === "checking"}
                  onClick={() => void verifySave(savePath)}>{tr("تحقق من نتيجة الحفظ", "Check save result")}</Button>
                {typeof saveChecks[savePath] === "number" && <Link className="block underline"
                  href={`/${operation}s/${saveChecks[savePath]}/edit`}>{tr("تم تأكيد الحفظ. افتح المستند", "Save confirmed. Open the document")}</Link>}
                {saveChecks[savePath] === "unconfirmed" && <p>{tr("لم تتأكد نتيجة الحفظ بعد. ابحث عن المستند في القائمة قبل إعادة الحفظ.", "The save is still unconfirmed. Check the document list before saving again.")}</p>}
                {saveChecks[savePath] === "failed" && <p>{tr("تعذّر التحقق. افحص الاتصال وحاول مجددًا.", "Could not check the result. Check the connection and try again.")}</p>}
              </div>}
              {documentId && (operation === "invoice" || operation === "receipt") && (
                <Link className="underline underline-offset-2" href={`/${code === "receipt-client-mismatch" ? "invoice" : operation}s/${documentId}/edit`}>
                  {code === "save-recovered" ? tr("فتح المستند المحفوظ", "Open saved document")
                    : tr("فتح الفاتورة للمراجعة", "Open invoice for review")}
                </Link>
              )}
            </div>
          )) : connectionRows.length ? null : <p>{tr("لم يُسجَّل عطل في هذه النافذة. يمكنك فحص الاتصال الآن.", "No issue has been recorded in this window. You can check the connection now.")}</p>}
        </div>
        {backup && <div className="mt-2 border-t pt-2 text-xs">
          <p>{backupDate ? tr("آخر نسخة من قاعدة البيانات", "Last database backup") + " · " + backupDate
            : tr("لم يُعثر على نسخة مكتملة من قاعدة البيانات في المجلد الحالي.", "No completed database backup was found in the current folder.")}</p>
          {backupWarning && <p role="status">{backupWarning}</p>}
          <Link className="underline" href="/settings" onClick={() => openSettings("backup")}>
            {tr("فتح إعدادات النسخ الاحتياطي", "Open backup settings")}
          </Link>
        </div>}
        {report && <div className="mt-3 space-y-1">
          <div className="flex justify-end">
            <Button type="button" size="sm" variant="ghost" onClick={closeReport}>
              <X className="size-4" />{tr("إغلاق التقرير", "Close report")}
            </Button>
          </div>
          <textarea dir={isAR ? "rtl" : "ltr"} aria-label={tr("نص تقرير التشخيص", "Diagnostic report text")}
            className="h-28 w-full rounded-md border bg-background p-2 text-start text-sm leading-relaxed"
            readOnly value={report} onFocus={event => event.currentTarget.select()} />
        </div>}
        {reportStatus && <p role="status" className="mt-2 text-sm">{reportStatus}</p>}
      </section> : <div className="group relative">
        <Button variant="outline" size="sm" onClick={() => setOpen(true)} className="shadow"
          aria-describedby="ledger-health-page-hint">
          <Activity className="size-4" />{tr("صحة البرنامج", "Program health")}
          {pageHasIssue && <span className="size-2 rounded-full bg-amber-500" aria-hidden="true" />}
        </Button>
        <p id="ledger-health-page-hint" role="tooltip"
          className="pointer-events-none absolute bottom-full end-0 mb-2 hidden w-[min(27rem,calc(100vw-1.5rem))] text-start text-base font-semibold leading-relaxed text-foreground [text-shadow:0_0_3px_hsl(var(--background)),0_0_7px_hsl(var(--background)),0_0_12px_hsl(var(--background))] group-hover:block group-focus-within:block sm:bottom-0 sm:end-full sm:mb-0 sm:me-3">
          {pageNotice ? messages[pageNotice.code][isAR ? 0 : 1]
            : tr("لم يُسجَّل عطل في هذه الصفحة.", "No issue has been recorded on this page.")}
        </p>
      </div>}
    </aside>
  );
}
