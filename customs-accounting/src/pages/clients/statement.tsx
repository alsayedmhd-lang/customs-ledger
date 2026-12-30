import { ChequeSummary } from "@/pages/receipts/cheques";
import { PrintStampSizeCounter, usePrintLogoAdjustment } from "@/components/print-logo-adjustment";
import { usePrintStampSize } from "@/lib/use-print-stamp-size";
import { getPrintBrandingAccess } from "@/lib/print-branding-access";
import { PrintInvoiceStatusMenu, PrintPreviewOptions, usePrintPreference } from "@/components/print-preview-options";
import { InvoiceStatusCaption, readInvoiceStatus } from "@/components/InvoiceStatusFilter";
import { getClientInvoiceReference, getInvoiceReferenceValue, invoiceReferenceLabels, readInvoiceReference } from "@/lib/client-invoice-reference";
import { printFromPreview } from "@/lib/print-from-preview";
import { useAuth } from "@/lib/auth-context";
import { useState, useEffect } from "react";
import { useParams, Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { formatCurrency, formatNumber, arabicNums, formatPrintDate } from "@/lib/utils";
import { ArrowRight, ArrowLeft } from "lucide-react";
import Barcode from "react-barcode";
import { useLanguage } from "@/lib/language-context";
import { useCompanySettings } from "@/lib/company-settings-context";
import { A4PrintShell } from "@/components/a4-print-shell";
import { PrintTitleBlock } from "@/components/print-document-parts";

const STATUS_AR: Record<string, string> = {
  draft: "مسودة",
  issued: "صادرة",
  paid: "مدفوعة",
  cancelled: "ملغاة",
};

const STATUS_EN: Record<string, string> = {
  draft: "Draft",
  issued: "Issued",
  paid: "Paid",
  cancelled: "Cancelled",
};

const STATUS_COLOR: Record<string, string> = {
  draft: "text-gray-500",
  issued: "text-blue-700 font-semibold",
  paid: "text-green-700 font-semibold",
  cancelled: "text-red-600 line-through",
};

function getToken() {
  return sessionStorage.getItem("auth_token");
}

async function fetchClientStatement(id: number, fromDate = "", toDate = "", invoiceStatus = "", asOf = "", search = "") {
  const query = new URLSearchParams();
  if (asOf) query.set("asOf", asOf);
  if (fromDate) query.set("from", fromDate);
  if (toDate) query.set("to", toDate);
  if (invoiceStatus) query.set("invoiceStatus", invoiceStatus);
  if (search) query.set("search", search);
  const queryString = query.toString();

  const res = await fetch(`${import.meta.env.VITE_API_BASE_URL}/api/clients/${id}/statement${queryString ? `?${queryString}` : ""}`, {
    headers: {
      Authorization: `Bearer ${getToken()}`,
    },
  });

  console.log("statement status:", res.status);
  console.log("statement id:", id);

  if (!res.ok) {
    throw new Error(`Failed to fetch client statement: ${res.status}`);
  }

  return res.json();
}

export default function ClientStatement() {
  const { id } = useParams<{ id: string }>();
  const clientId = parseInt(id || "0", 10);
  const params = new URLSearchParams(
    window.location.hash.split("?")[1] || ""
  );
  const invoiceReference = params.has("invoiceReference")
    ? readInvoiceReference(params.get("invoiceReference"))
    : getClientInvoiceReference();
  const referenceLabel = invoiceReferenceLabels[invoiceReference];
  const asOf = params.get("asOf") || "";
  const search = asOf ? "" : (params.get("search") ?? "").trim();
  const fromDate = params.get("from") || "";
  const toDate = params.get("to") || "";
  const [invoiceStatus, setInvoiceStatus] = useState(() => readInvoiceStatus(params.get("invoiceStatus") || "issued"));

  const { data: statement, isLoading } = useQuery({
    queryKey: ["client-statement", clientId, fromDate, toDate, invoiceStatus, asOf, search],
    queryFn: () => fetchClientStatement(clientId, fromDate, toDate, invoiceStatus, asOf, search),
    enabled: Number.isFinite(clientId) && clientId > 0,
  });
  const { lang, currencySymbol } = useLanguage();
  const { user } = useAuth();
  const isAR = lang === "ar";
  const isClient = user?.role === "client";
  const { settings, logoSrc, stampSrc, watermarkSrc } = useCompanySettings();
  const canCustomize = user?.permissions?.canCustomizePrintContact;
  const printPhone = canCustomize && user?.phone ? user.phone : settings.phone;
  const printEmail = canCustomize && user?.email ? user.email : settings.email;
  const brandingAccess = getPrintBrandingAccess(user, settings.managerSettingsAccess);
  const stamp = usePrintStampSize("statement", brandingAccess.stamp, isAR);
  const [showLogo, setShowLogo] = usePrintPreference("statement_show_logo", true);
  const logo = usePrintLogoAdjustment("statement", brandingAccess.logo && showLogo, isAR);
  const [showWatermark, setShowWatermark] = usePrintPreference("statement_show_watermark", true);
  const [showStamp, setShowStamp] = useState<boolean>(() => {
    try { return sessionStorage.getItem("statement_show_stamp") !== "false"; }
    catch { return true; }
  });
  const [stampOverAccountant, setStampOverAccountant] = useState<boolean>(() => {
    try { return sessionStorage.getItem("statement_stamp_over_accountant") === "true"; }
    catch { return false; }
  });

  function toggleStamp(val: boolean) {
    setShowStamp(val);
    try { sessionStorage.setItem("statement_show_stamp", val ? "true" : "false"); } catch {}
  }

  const [stampOverride, setStampOverride] = useState<boolean>();
  const canToggleStamp = settings.showStampOnStatements || brandingAccess.stamp;
  const stampVisible = settings.showStampOnStatements
    ? showStamp
    : brandingAccess.stamp && stampOverride === true;
  const [showAccountantSignature, setShowAccountantSignature] = usePrintPreference("statement_show_accountant_signature", false);
  const accountantSignature = !isClient && settings.showAccountantSignature
    ? settings.accountantSignatureBase64
    : null;

  function updatePreviewStamp(checked: boolean) {
    if (settings.showStampOnStatements) {
      toggleStamp(checked);
    } else if (brandingAccess.stamp) {
      setStampOverride(checked);
    }
  }

  function toggleStampPosition(val: boolean) {
    setStampOverAccountant(val);
    try { sessionStorage.setItem("statement_stamp_over_accountant", val ? "true" : "false"); } catch {}
  }

  useEffect(() => {
    if (!statement) return;
    const prev = document.title;
    document.title = `ST-${new Date().toLocaleDateString("en-CA")} - ${statement.client.name}`;
    return () => { document.title = prev; };
  }, [statement]);

  if (isLoading) return <div className="p-8 text-center">{isAR ? "جارٍ إنشاء كشف الحساب..." : "Loading statement..."}</div>;
  if (!statement) return <div className="p-8 text-center text-red-600">{isAR ? "كشف الحساب غير موجود" : "Statement not found"}</div>;

  const { client, invoices } = statement;
  const today = formatPrintDate(new Date());
  const statementRef = `ST-${client.id}-${new Date().getFullYear()}`;
  console.log("[STATEMENT DATE FILTER]", JSON.stringify({ fromDate, toDate }));

  const fromDateText = formatPrintDate(fromDate);
  const toDateText = formatPrintDate(toDate);
  const hasDateRange = !!fromDate && !!toDate;

  // Running balance table
  const filteredInvoices = invoices.filter((inv) => {
    const issueDate = String(inv.issueDate || "").slice(0, 10);

    return (
      (!fromDate || issueDate >= fromDate) &&
      (!toDate || issueDate <= toDate)
    );
  });

  const rows = filteredInvoices.map((inv) => {
    const debitAmount = Number(inv.debitAmount ?? inv.total ?? 0);
    const paidAmount = Number(inv.paidAmount ?? inv.advancePayment ?? 0);
    const remainingAmount = inv.status === "paid" || inv.status === "cancelled"
      ? 0
      : Math.max(0, Number((debitAmount - paidAmount).toFixed(2)));
    return { ...inv, debitAmount, paidAmount, remainingAmount };
  });

  const filteredTotalDue = Number(statement.totalDue ?? 0);

  const filteredTotalPaid = Number(statement.totalPaid ?? 0);

  const filteredBalance = filteredTotalDue - filteredTotalPaid;

  return (
    <A4PrintShell
      dir="rtl"
      pageClassName="max-w-4xl shadow-xl financial-statement-page"
      controls={
        <>
      {/* Print CSS */}
        <style>{`
          @media print {
            @page {
              size: A4 portrait;
              margin: 10mm 10mm 10mm 15mm;
            }

            html,
            body {
              margin: 0 !important;
              padding: 0 !important;
            }

            .print\\:hidden {
              display: none !important;
            }

            .print-page.financial-statement-page {
              width: 185mm !important;
              max-width: none !important;
              min-height: 0 !important;
              height: auto !important;
              margin: 0 !important;
              padding: 0 !important;
              display: block !important;
              overflow: visible !important;
              box-sizing: border-box !important;
              break-inside: auto !important;
            }

            .financial-statement-page .print-content {
              display: block !important;
              height: auto !important;
              min-height: 0 !important;
              overflow: visible !important;
              break-inside: auto !important;
            }

            .financial-statement-page thead {
              display: table-header-group !important;
            }

            .financial-statement-page tr,
            .financial-statement-page .statement-totals,
            .financial-statement-page .print-footer {
              break-inside: avoid !important;
              page-break-inside: avoid !important;
            }

            .financial-statement-page .print-footer {
              margin-top: 4mm !important;
            }
          }
          `}</style>

      {/* Controls */}
      <div className="print:hidden flex items-center gap-2 border-b border-gray-200 bg-slate-50 px-3 py-1.5 flex-wrap" dir={isAR ? "rtl" : "ltr"}>
        {stamp.error && <span role="alert" className="text-sm text-red-700">{stamp.error}</span>}
        <PrintPreviewOptions isAR={isAR} onPrint={() => printFromPreview(isAR)} extraMenus={!asOf && (
          <PrintInvoiceStatusMenu isAR={isAR} value={invoiceStatus} onChange={(value) => setInvoiceStatus(readInvoiceStatus(value))} />
        )} options={isClient ? [] : [
          ...(brandingAccess.logo ? [{ id: "logo", label: isAR ? "الشعار" : "Logo", checked: showLogo, onChange: setShowLogo } as const] : []),
          ...(brandingAccess.watermark && settings.showWatermark ? [{ id: "watermark", label: isAR ? "الخلفية" : "Watermark", checked: showWatermark, onChange: setShowWatermark } as const] : []),
          { id: "stamp", label: isAR ? "الختم" : "Stamp", checked: stampVisible, onChange: updatePreviewStamp, disabled: !canToggleStamp },
          { id: "accountantSignature", label: isAR ? "توقيع المحاسب" : "Accountant Signature", checked: showAccountantSignature, onChange: setShowAccountantSignature, disabled: !accountantSignature },
          { id: "stampPosition", label: isAR ? "الختم فوق المحاسب" : "Stamp Over Accountant", checked: stampOverAccountant, onChange: toggleStampPosition, disabled: !stampVisible },
        ]} />
        {logo.controls}
        {stamp.enabled && stampVisible && <PrintStampSizeCounter isAR={isAR} offset={stamp.offset} />}
        {asOf && (
          <p className="text-xs text-muted-foreground">
            {isAR ? "الحركات حتى التاريخ المحدد حسب السجلات المتاحة. قد تؤثر التعديلات القديمة غير الموثّقة على الرصيد التاريخي."
              : "Transactions through the selected date use available records. Unrecorded past changes may affect the historical balance."}
          </p>
        )}
      </div>
        </>
      }
    >

      {/* ── A4 Statement Document ────────────────────────────────────────────── */}
        <main className="print-content">
        {/* ══ WATERMARK ═══════════════════════════════════════════════════ */}
        {settings.showWatermark && (!brandingAccess.watermark || showWatermark) && (
          <div
            className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none select-none"
            style={{ opacity: 0.07, zIndex: 0 }}
            aria-hidden="true"
          >
            <img src={watermarkSrc} alt="" className="w-72 object-contain mb-4" />
            <div className="text-center leading-tight">
              <div className="text-5xl font-black text-blue-800" style={{ fontFamily: "'Cairo', sans-serif" }}>
                {settings.nameAr}
              </div>
              <div className="text-3xl font-black text-blue-800 mt-2">{settings.nameEn.split(" ").slice(0, 3).join(" ")}</div>
              <div className="text-2xl font-bold text-blue-800">{settings.subtitleEn}</div>
            </div>
          </div>
        )}

        {/* ══ LETTERHEAD ══════════════════════════════════════════════════ */}
        <div className="border-b-4 border-double border-gray-800 pb-3 pt-4 px-6" style={{ position: "relative", zIndex: 1 }}>
          <div className="flex items-start justify-between">
            {/* Right: Arabic */}
            <div className="text-right">
              <div className="text-2xl font-black text-gray-900 leading-tight">{settings.nameAr.split(" ").slice(0, 2).join(" ")}</div>
              <div className="text-lg font-bold text-gray-700">{settings.subtitleAr}</div>
              <div className="text-xs text-gray-500 mt-1">{settings.nameEn}</div>
              <div className="text-xs text-gray-500">{settings.taglineAr}</div>
            </div>
            {/* Center: Logo */}
            <div className="flex flex-col items-center justify-center">
              {(!brandingAccess.logo || showLogo) && <img {...logo.logoProps} src={logoSrc} alt={settings.nameAr} className="h-24 w-auto object-contain" />}
            </div>
            {/* Left: English */}
            <div className="text-left">
              <div className="text-2xl font-black text-gray-900 leading-tight">{settings.nameEn.split(" ").slice(0, 3).join(" ").toUpperCase()}</div>
              <div className="text-lg font-bold text-gray-700">{settings.subtitleEn}</div>
              <div className="text-xs text-gray-500 mt-1">{printEmail}</div>
              <div className="text-xs text-gray-500">Tel: {printPhone} · {settings.poBox} {settings.address}</div>
            </div>
          </div>
        </div>

        {/* ══ STATEMENT TITLE / META ═══════════════════════════════════════ */}
        <div className="border-b border-gray-400 px-6 py-2 bg-gray-50" style={{ position: "relative", zIndex: 1 }}>
          <div className="flex items-center justify-between text-sm">
            <div className="font-bold text-gray-800">
              Ref : <span className="font-mono text-blue-800">{statementRef}</span>
            </div>
            <PrintTitleBlock
              visible={settings.statementTitleVisible}
              align={settings.statementTitleAlign || "center"}
              bold={settings.statementTitleBold}
              titleAr={settings.statementTitleAr || "كشف حساب"}
              titleEn={settings.statementTitleEn || "Statement"}
              titleFontSize={settings.statementTitleFontSize || 18}
              subtitleAr={settings.statementSubtitleAr || ""}
              subtitleEn={settings.statementSubtitleEn || ""}
              subtitleFontSize={settings.statementSubtitleFontSize || 12}
              className="flex-1"
            />
            <div className="font-bold text-gray-800 text-left">
              Date : <bdi dir="ltr" className="font-mono">{today}</bdi>
            </div>
          </div>
          <div className="flex justify-center py-1">
            <Barcode
              value={statementRef}
              format="CODE128"
              width={1.4}
              height={40}
              fontSize={11}
              margin={0}
              displayValue={true}
            />
          </div>
        </div>

        {/* ══ CLIENT INFO + SUMMARY ════════════════════════════════════════ */}
        <div className="px-6 py-3 border-b border-gray-300" style={{ position: "relative", zIndex: 1 }}>
          <div data-lgr-pair="yes" className="grid grid-cols-2 gap-6">
            {/* Client details */}
            <div>
              <p className="text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">بيانات العميل / Client Details</p>
              <p className="text-base font-black text-gray-900">{client.name}</p>
              {client.address && <p className="text-sm text-gray-600 mt-0.5">{client.address}</p>}
              {client.taxId && <p className="text-sm text-gray-600">الرقم الضريبي: {client.taxId}</p>}
              {client.email && <p className="text-sm text-gray-500">{client.email}</p>}
              {client.phone && <p className="text-sm text-gray-500">☎ {client.phone}</p>}

              {!asOf && <InvoiceStatusCaption value={invoiceStatus} />}
              {asOf && (
                <p className="mt-2 text-xs text-gray-600">
                  {isAR ? "حتى تاريخ" : "Through date"} <bdi dir="ltr">{formatPrintDate(asOf)}</bdi>
                </p>
              )}
              {hasDateRange && (
                <div className="mt-3 grid grid-cols-2 gap-3 text-xs" dir={isAR ? "rtl" : "ltr"}>
                  <div className="rounded border border-gray-200 bg-gray-50 px-3 py-2 text-center">
                    <div className="font-bold text-gray-600">
                      {isAR ? "من تاريخ" : "From Date"}
                    </div>
                    <div className="mt-1 font-mono text-gray-900" dir="ltr">
                      {fromDateText}
                    </div>
                  </div>
                  <div className="rounded border border-gray-200 bg-gray-50 px-3 py-2 text-center">
                    <div className="font-bold text-gray-600">
                      {isAR ? "إلى تاريخ" : "To Date"}
                    </div>
                    <div className="mt-1 font-mono text-gray-900" dir="ltr">
                      {toDateText}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Summary box */}
            <div data-lgr-panel="yes" className="border-2 border-gray-700 rounded text-sm">
              <div className="bg-gray-800 text-white text-center py-1 font-bold text-xs uppercase tracking-widest" data-lgr-grid="title"><span>ACCOUNT SUMMARY</span><span>ملخص الحساب</span><style>{"\n[data-lgr-grid] {display:grid!important;grid-template-columns:minmax(max-content,1fr) max-content minmax(max-content,1fr)!important;gap:0 4px!important;direction:ltr!important;align-items:center!important;padding-inline:8px!important;break-inside:avoid}\n[data-lgr-grid] > :is(span,div,strong,b) {white-space:nowrap!important;width:auto!important;min-width:0!important;max-width:none!important;padding-inline:0!important;margin-inline:0!important;letter-spacing:normal!important;line-height:1.35!important;text-align:left!important;direction:ltr!important}\n[data-lgr-grid] > :nth-child(3) {text-align:right!important;direction:rtl!important;}\n[data-lgr-grid] > :nth-child(2),[data-lgr-grid] > :nth-child(2) * {text-align:center!important;direction:ltr!important;font-variant-numeric:tabular-nums;font-weight:700!important;letter-spacing:0!important}\n[data-lgr-grid=\"due\"] > * {font-weight:800!important}\n[data-lgr-grid=\"title\"] {grid-template-columns:55fr 45fr!important;}\n[data-lgr-grid=\"title\"] > span:nth-child(2) {direction:rtl!important;text-align:right!important;}\n\n[data-lgr-grid] > *,[data-lgr-grid] > * * {font-family:inherit!important;font-size:inherit!important}\n[data-lgr-grid]:not([data-lgr-grid=\"title\"]) {font-size:inherit!important;font-family:inherit!important}\n[data-lgr-grid=\"title\"] {font-family:inherit!important;letter-spacing:normal!important}\n\n[data-lgr-pair] {display:flex!important;flex-wrap:nowrap!important;column-gap:3%!important;align-items:stretch!important;min-width:0!important}\n[data-lgr-pair] > * {box-sizing:border-box!important;width:auto!important;min-width:0!important;max-width:none!important;flex:1 1 0%!important}\n[data-lgr-pair] > [data-lgr-panel] {flex:0 0 max-content!important;min-width:52.38%!important;max-width:55.775%!important}\n[data-lgr-panel] [data-lgr-grid] {container-type:normal!important;box-sizing:border-box!important}\n"}</style></div>

              <div className="divide-y divide-gray-200">
                <div className="flex justify-between px-4 py-1.5" data-lgr-grid="line"><span className="text-gray-600">Total Invoiced</span><span className="font-mono font-bold text-gray-800">
                    {formatCurrency(filteredTotalDue, currencySymbol, lang)}
                  </span><span className="text-gray-600">إجمالي الفواتير</span></div>

                <div className="flex justify-between px-4 py-1.5" data-lgr-grid="line"><span className="text-gray-600">Total Paid</span><span className="font-mono font-bold text-green-700">
                    {formatCurrency(filteredTotalPaid, currencySymbol, lang)}
                  </span><span className="text-gray-600">إجمالي المدفوع</span></div>

                <div className="flex justify-between px-4 py-2 bg-gray-50" data-lgr-grid="due"><span className="font-black text-gray-900">Balance Due</span><span
                    className={`font-mono font-black text-base ${
                      filteredBalance > 0 ? "text-red-700" : "text-green-700"
                    }`}
                  >
                    {formatCurrency(filteredBalance, currencySymbol, lang)}
                  </span><span className="font-black text-gray-900">الرصيد المستحق</span></div>
              </div>
            </div>
           </div>
           </div>
         
        {/* ══ TRANSACTIONS TABLE ══════════════════════════════════════════ */}
        <div className="px-6 pt-4" style={{ position: "relative", zIndex: 1 }}>
          {!asOf && <ChequeSummary clientId={clientId} balance={!fromDate&&!toDate&&!search&&(!invoiceStatus||invoiceStatus==="issued")?filteredBalance:undefined}/>}
          <table className="w-full table-auto text-sm border-collapse">
            <thead>
              <tr className="border-y-2 border-gray-700 bg-gray-100">
                <th className="text-right py-2 px-2 font-bold text-gray-700">#</th>
                <th className="text-right py-2 px-2 font-bold text-gray-700">
                  <span className="block">{referenceLabel.ar}</span>
                  <span className="block text-xs">{referenceLabel.en}</span>
                </th>
                <th className="text-right py-2 px-2 font-bold text-gray-700">
                  <span className="block">التاريخ</span>
                  <span className="block text-xs">Date</span>
                </th>
                <th className="text-center py-2 px-2 font-bold text-gray-700">
                  <span className="block">الحالة</span>
                  <span className="block text-xs">Status</span>
                </th>
                <th className="text-right py-2 px-2 font-bold text-gray-700">
                  <span className="block">المستورد/المصدر</span>
                  <span className="block text-xs">Importer / Exporter</span>
                </th>
                <th className="text-left py-2 px-2 font-bold text-gray-700">
                  <span className="block">مدين</span>
                  <span className="block text-xs">Debit</span>
                </th>
                <th className="text-left py-2 px-2 font-bold text-gray-700 text-green-700">
                  <span className="block">المدفوع</span>
                  <span className="block text-xs">Paid</span>
                </th>
                <th className="text-left py-2 px-2 font-bold text-gray-700">
                  <span className="block">الرصيد</span>
                  <span className="block text-xs">Balance</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="text-center py-8 text-gray-500 border-b border-dashed border-gray-300">
                    لا توجد فواتير مسجلة.
                  </td>
                </tr>
              ) : (
                rows.map((inv, idx) => (
                  <tr key={inv.id} className="border-b border-dashed border-gray-300 hover:bg-gray-50">
                    <td className="py-2 px-2 text-gray-500 text-center font-mono text-xs">
                      {arabicNums(String(idx + 1).padStart(3, "0"), lang)}
                    </td>
                    <td className="py-2 px-2 text-gray-600">
                      <bdi dir="ltr" className="[overflow-wrap:anywhere]">
                        {getInvoiceReferenceValue(inv, invoiceReference) || "—"}
                      </bdi>
                    </td>
                    <td className="py-2 px-2 text-gray-600 text-xs whitespace-nowrap">
                      <bdi dir="ltr">{formatPrintDate(inv.issueDate)}</bdi>
                    </td>
                    <td className="py-2 px-2 text-center">
                      <span className={`text-xs ${STATUS_COLOR[inv.status] || ""}`}>
                        <span className="block">{STATUS_AR[inv.status] || inv.status}</span>
                        <span className="block">{STATUS_EN[inv.status] || inv.status}</span>
                      </span>
                    </td>
                    <td className="py-2 px-2 text-gray-600 text-xs">
                      <span className="block [overflow-wrap:anywhere] leading-snug">
                        {(inv as any).importerExporterName || <span className="text-gray-300">—</span>}
                      </span>
                    </td>
                    <td dir="ltr" className="py-2 px-2 text-left text-xs whitespace-nowrap font-mono font-bold text-gray-800">
                      {formatNumber(inv.debitAmount, 2, lang)}
                    </td>
                    <td dir="ltr" className="py-2 px-2 text-left text-xs whitespace-nowrap font-mono font-bold text-green-700">
                      {inv.paidAmount > 0
                        ? formatNumber(inv.paidAmount, 2, lang)
                        : <span className="text-gray-300">—</span>}
                    </td>
                    <td dir="ltr" className="py-2 px-2 text-left text-xs whitespace-nowrap font-mono text-gray-700">
                      {formatNumber(inv.remainingAmount, 2, lang)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* ══ TOTALS + STAMP OVERLAY ══════════════════════════════════════ */}
        <div className="statement-totals relative px-6 pb-3" style={{ zIndex: 1 }}>
          <div className="border-t-2 border-gray-700 pt-2 space-y-1">
            <div className="flex justify-between items-center text-sm">
              <span className="text-gray-700">إجمالي الفواتير / Total Invoiced</span>
              <span className="font-mono font-bold text-gray-800">{formatCurrency(filteredTotalDue, currencySymbol, lang)}</span>
            </div>
            <div className="flex justify-between items-center text-sm">
              <span className="text-gray-700">إجمالي المدفوع / Total Paid</span>
              <span className="font-mono font-bold text-green-700">{formatCurrency(filteredTotalPaid, currencySymbol, lang)}</span>
            </div>
            <div className="flex justify-between items-center border-t-2 border-double border-gray-700 pt-2 mt-1">
              <span className="font-black text-base text-gray-800">الرصيد المستحق / Balance Due</span>
              <span className={`font-black font-mono text-base ${filteredBalance > 0 ? "text-red-700" : "text-green-700"}`}>
                {formatCurrency(filteredBalance, currencySymbol, lang)}
              </span>
            </div>
          </div>
          {/* Notice */}
          <div className="border border-gray-300 bg-gray-50 rounded px-3 py-2 mt-3 text-xs text-gray-600 text-center">
            يُرجى سداد المبالغ المستحقة في أقرب وقت ممكن — Please settle outstanding balances promptly.
          </div>

        </div>

        </main>

        {/* ══ FOOTER ══════════════════════════════════════════════════════ */}
        <footer className="print-footer" style={{ position: "relative", zIndex: 1 }}>
          {showAccountantSignature && accountantSignature && (
            <div className="relative h-20 break-inside-avoid">
              <img
                src={accountantSignature}
                alt={isAR ? "توقيع المحاسب" : "Accountant Signature"}
                className="absolute bottom-1 left-[22%] h-[4.5rem] max-w-[28%] -translate-x-1/2 object-contain mix-blend-multiply"
              />
            </div>
          )}
          {stampVisible && (
            <div
              className="print-signature-stamp-area pointer-events-none absolute bottom-8"
              style={{
                zIndex: 30,
                mixBlendMode: "multiply",
                left: stampOverAccountant ? "22%" : "50%",
                transform: "translateX(-50%) rotate(-8deg)",
              }}
            >
              <img
                {...stamp.props}
                src={stampSrc}
                alt="الختم الرسمي"
                className="w-auto object-contain"
                style={{ height: stamp.size, maxWidth: stamp.size * 230 / 150, opacity: 0.92, pointerEvents: stamp.props.title ? "auto" : undefined }}
              />
            </div>
          )}
          <div className="border-t-4 border-double border-gray-700 px-6 py-3 bg-gray-50">
          <div className="flex items-center justify-between text-xs text-gray-600">
            <span>✉ {printEmail}</span>
            <span className="font-bold text-gray-800">{settings.nameAr} · {settings.nameEn.split(" ").slice(0, 3).join(" ")} C.C</span>
            <span>{settings.poBox} {settings.address} · ☎ {printPhone}</span>
          </div>
          {settings.footerText && (
            <div className="text-center text-xs text-gray-500 mt-1">{settings.footerText}</div>
          )}
          <div className="text-center text-xs text-gray-400 mt-1">
            طُبعت في: <bdi dir="ltr">{today}</bdi>
            {" — "}المرجع: {statementRef}
            {" — "}عدد الفواتير: {arabicNums(invoices.length, lang)}
          </div>
          </div>
        </footer>
    </A4PrintShell>
  );
}
