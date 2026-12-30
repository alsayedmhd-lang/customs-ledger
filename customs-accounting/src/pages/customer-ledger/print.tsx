import { PrintStampSizeCounter, usePrintLogoAdjustment } from "@/components/print-logo-adjustment";
import { usePrintStampSize } from "@/lib/use-print-stamp-size";
import { getPrintBrandingAccess } from "@/lib/print-branding-access";
import { PrintInvoiceStatusMenu, PrintPreviewOptions, usePrintPreference } from "@/components/print-preview-options";
import { InvoiceStatusCaption, readInvoiceStatus } from "@/components/InvoiceStatusFilter";
import { getClientInvoiceReference, getLedgerReferenceValue, invoiceReferenceLabels, readInvoiceReference } from "@/lib/client-invoice-reference";
import { printFromPreview } from "@/lib/print-from-preview";
import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { toast } from "@/hooks/use-toast";
import { FileDown } from "lucide-react";
import Barcode from "react-barcode";
import { A4PrintShell } from "@/components/a4-print-shell";
import { PrintDocumentFooter, PrintTitleBlock, StatementPrintHeader } from "@/components/print-document-parts";

import { useAuth } from "@/lib/auth-context";
import { useCompanySettings } from "@/lib/company-settings-context";
import { useLanguage } from "@/lib/language-context";
import { formatPrintDate } from "@/lib/utils";

const API_BASE = import.meta.env.VITE_API_BASE_URL;

function getToken() {
  return sessionStorage.getItem("auth_token");
}

function formatDateYMD(value: Date | string | null | undefined = new Date()) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (!value) return new Date().toISOString().slice(0, 10);

  const normalized = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(normalized)) return normalized.slice(0, 10);

  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? normalized : parsed.toISOString().slice(0, 10);
}

async function fetchCustomerLedger(clientId: string, from?: string | null, to?: string | null, invoiceStatus = "") {
  const params = new URLSearchParams({ from: from || "", to: to || "", invoiceStatus });
  const res = await fetch(
    `${API_BASE}/api/customer-ledger/${clientId}?${params}`,
    {
      headers: {
        Authorization: `Bearer ${getToken()}`,
      },
    }
  );

  if (!res.ok) {
    throw new Error(`Failed to load customer ledger: ${res.status}`);
  }

  return res.json();
}

async function fetchClients() {
  const res = await fetch(`${API_BASE}/api/clients`, {
    headers: {
      Authorization: `Bearer ${getToken()}`,
    },
  });

  if (!res.ok) {
    return [];
  }

  return res.json();
}

function getPrintQueryParams() {
  const { hash, search } = window.location;
  const hashQueryIndex = hash.indexOf("?");
  const query = hashQueryIndex === -1 ? search : hash.slice(hashQueryIndex + 1);

  return new URLSearchParams(query);
}

function formatCustomerLedgerReference(clientId: string | number | null | undefined) {
  const year = new Date().getFullYear();
  const idText = String(clientId || "").trim();
  const formattedId = /^\d+$/.test(idText)
    ? idText.padStart(4, "0")
    : idText.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "") || "0000";

  return `CL-${year}-${formattedId}`;
}

export default function CustomerLedgerPrintPage() {
  const [, navigate] = useLocation();
  const { user } = useAuth();
  const { lang } = useLanguage();
  const isAR = lang === "ar";
  const isClient = user?.role === "client";

  const { settings, logoSrc, stampSrc, watermarkSrc } = useCompanySettings();

  const params = getPrintQueryParams();
  const clientId = isClient && user?.clientId ? String(user.clientId) : params.get("clientId");
  const from = params.get("from");
  const to = params.get("to");
  const invoiceReference = params.has("invoiceReference")
    ? readInvoiceReference(params.get("invoiceReference"))
    : getClientInvoiceReference();
  const referenceLabel = invoiceReferenceLabels[invoiceReference];
  const referenceSearch = params.get("q") || "";
  const [invoiceStatus, setInvoiceStatus] = useState(() => readInvoiceStatus(params.get("invoiceStatus")));

  const brandingAccess = getPrintBrandingAccess(user, settings.managerSettingsAccess);
  const stamp = usePrintStampSize("summary", brandingAccess.stamp, isAR);
  const [showLogo, setShowLogo] = usePrintPreference("financial_summary_show_logo", true);
  const logo = usePrintLogoAdjustment("summary", brandingAccess.logo && showLogo, isAR);
  const [showWatermark, setShowWatermark] = usePrintPreference("financial_summary_show_watermark", true);
  const [showStamp, setShowStamp] = usePrintPreference("financial_summary_show_stamp", true);
  const [stampOverAccountant, setStampOverAccountant] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem("customer_ledger_stamp_over_accountant") === "true";
    } catch {
      return false;
    }
  });

  const [stampOverride, setStampOverride] = useState<boolean>();
  const canToggleStamp = settings.showStampOnStatements || brandingAccess.stamp;
  const stampVisible = settings.showStampOnStatements
    ? showStamp
    : brandingAccess.stamp && stampOverride === true;
  const [showAccountantSignature, setShowAccountantSignature] = usePrintPreference("financial_summary_show_accountant_signature", false);
  const accountantSignature = !isClient && settings.showAccountantSignature
    ? settings.accountantSignatureBase64
    : null;

  function updatePreviewStamp(checked: boolean) {
    if (settings.showStampOnStatements) {
      setShowStamp(checked);
    } else if (brandingAccess.stamp) {
      setStampOverride(checked);
    }
  }

  function toggleStampPosition(val: boolean) {
    setStampOverAccountant(val);
    try {
      sessionStorage.setItem("customer_ledger_stamp_over_accountant", val ? "true" : "false");
    } catch {}
  }

  useEffect(() => {
    if (!isClient && !user?.permissions?.canViewStatements) {
      navigate("/");
    }
  }, [isClient, user, navigate]);

  const { data, isLoading } = useQuery({
    queryKey: ["customer-ledger-print", clientId, from, to, referenceSearch, invoiceStatus],
    queryFn: () => fetchCustomerLedger(clientId || "", from, to, invoiceStatus),
    enabled: !!clientId && (isClient || !!user?.permissions?.canViewStatements),
  });

  const { data: clients = [] } = useQuery<any[]>({
    queryKey: ["customer-ledger-print-clients"],
    queryFn: fetchClients,
    enabled: !!clientId && (isClient || !!user?.permissions?.canViewStatements),
  });

  const clientFromList = clients.find((c: any) => String(c.id) === String(clientId));
  const client =
    data?.client ||
    clientFromList ||
    {};

  const clientName =
    clientFromList?.nameAr ||
    clientFromList?.nameEn ||
    clientFromList?.name ||
    data?.client?.nameAr ||
    data?.client?.nameEn ||
    data?.clientName ||
    "-";

  const statementRef = formatCustomerLedgerReference(clientId);

  useEffect(() => {
    if (!clientId || !data) return;

    const previousTitle = document.title;
    document.title = `${statementRef} - ${clientName}`;

    return () => {
      document.title = previousTitle;
    };
  }, [clientId, clientName, data, statementRef]);

  if (!isClient && !user?.permissions?.canViewStatements) return null;
  if (!clientId) return <div className="p-8">Missing clientId</div>;
  if (isLoading) return <div className="p-8 text-center">Loading...</div>;

  const q = referenceSearch.trim().toLowerCase();
  const rows = (data?.rows || []).filter((row: any) => {
    if (!q) return true;
    return (
      String(row.referenceNumber || "").toLowerCase().includes(q) ||
      String(row.descriptionAr || "").toLowerCase().includes(q) ||
      String(row.descriptionEn || "").toLowerCase().includes(q)
    );
  });
  const openingBalance = Number(data?.openingBalance || 0);

  const clientAddress = client.address || client.city || "";

  const today = formatPrintDate(new Date());
  const fromDateText = formatPrintDate(from);
  const toDateText = formatPrintDate(to);

  const totalDebit = rows.reduce((sum: number, row: any) => sum + Number(row.debit || 0), 0);
  const totalCredit = rows.reduce((sum: number, row: any) => sum + Number(row.credit || 0), 0);
  const finalBalance = openingBalance + totalDebit - totalCredit;

  const formatMoney = (value: number) =>
    Number(value || 0).toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

  // Calculate balances in chronological order, then display newest entries first.
  let runningBalance = openingBalance;
  const printRows = [...rows]
    .sort((a: any, b: any) =>
      String(a.entryDate || "").localeCompare(String(b.entryDate || "")) ||
      Number(a.id || 0) - Number(b.id || 0)
    )
    .map((row: any) => {
      runningBalance += Number(row.debit || 0) - Number(row.credit || 0);
      return { ...row, printBalance: runningBalance };
    })
    .reverse();

  const exportExcel = async () => {
    try {
      const ExcelJS = (await import("exceljs")).default;
      const workbook = new ExcelJS.Workbook();
      const totals = [
        [isAR ? "الرصيد السابق" : "Opening Balance", openingBalance],
        [isAR ? "إجمالي المدين" : "Total Debit", totalDebit],
        [isAR ? "إجمالي الدائن" : "Total Credit", totalCredit],
        [isAR ? "الرصيد النهائي" : "Closing Balance", finalBalance],
      ] as const;
      const headerRowNumber = totals.length + 2;
      const sheet = workbook.addWorksheet(isAR ? "ملخص الحساب" : "Customer Ledger", {
        views: [{ state: "frozen", ySplit: headerRowNumber, rightToLeft: isAR }],
      });

      sheet.columns = [7, 15, 45, 30, 15, 15, 15].map((width) => ({ width }));

      for (const [label, amount] of totals) {
        const row = sheet.addRow([null, null, label, amount]);
        row.font = { bold: true };
        row.getCell(4).numFmt = "#,##0.00";
      }
      sheet.addRow([]);
      const header = sheet.addRow(isAR
        ? ["#", "التاريخ", "البيان", `${referenceLabel.ar} أو رقم السند`, "مدين", "دائن", "الرصيد"]
        : ["#", "Date", "Description", `${referenceLabel.en} or Receipt No.`, "Debit", "Credit", "Balance"]);
      header.font = { bold: true };

      for (const column of [5, 6, 7]) {
        sheet.getColumn(column).numFmt = "#,##0.00";
      }

      printRows.forEach((row, index) => {
        sheet.addRow([
          index + 1,
          String(row.entryDate ?? ""),
          isAR ? row.descriptionAr || row.descriptionEn || "" : row.descriptionEn || row.descriptionAr || "",
          String(getLedgerReferenceValue(row, invoiceReference) ?? ""),
          Number(row.debit || 0),
          Number(row.credit || 0),
          row.printBalance,
        ]);
      });

      sheet.autoFilter = `A${headerRowNumber}:G${sheet.rowCount}`;

      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([new Uint8Array(buffer)], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const fileName = isAR
        ? `كشف-ملخص-الحساب-${clientName}-${formatDateYMD(from)}-${formatDateYMD(to)}.xlsx`
        : `Customer-Ledger-${clientName}-${formatDateYMD(from)}-${formatDateYMD(to)}.xlsx`;
      link.href = url;
      link.download = fileName.replace(/[\/\\:*?"<>|]/g, "-");
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      console.error("Customer ledger Excel export failed:", error);
      toast({ variant: "destructive", title: isAR ? "تعذر تصدير ملخص الحساب إلى Excel." : "Could not export the customer ledger to Excel." });
    }
  };

  return (
    <A4PrintShell
      dir="rtl"
      pageClassName="max-w-4xl shadow-xl financial-summary-page"
      controls={
        <>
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

              /* Normal block flow allows Chromium to paginate long summaries. */
              .print-page.financial-summary-page {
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

              .financial-summary-page .print-content {
                display: block !important;
                height: auto !important;
                min-height: 0 !important;
                overflow: visible !important;
                break-inside: auto !important;
                page-break-inside: auto !important;
              }

              .financial-summary-page thead {
                display: table-header-group !important;
              }

              .financial-summary-page tr,
              .financial-summary-page .summary-totals,
              .financial-summary-page .print-footer {
                break-inside: avoid !important;
                page-break-inside: avoid !important;
              }

              .financial-summary-page .print-footer {
                position: relative !important;
                inset: auto !important;
                margin-top: 4mm !important;
                flex: none !important;
              }
            }
          `}</style>

      {/* CONTROLS */}
      <div className="print:hidden flex items-center gap-2 border-b border-gray-200 bg-slate-50 px-3 py-1.5 flex-wrap" dir={isAR ? "rtl" : "ltr"}>
        {stamp.error && <span role="alert" className="text-sm text-red-700">{stamp.error}</span>}
        <PrintPreviewOptions
          isAR={isAR}
          onPrint={() => printFromPreview(isAR)}
          extraMenus={
            <PrintInvoiceStatusMenu isAR={isAR} value={invoiceStatus} onChange={(value) => setInvoiceStatus(readInvoiceStatus(value))} />
          }
          options={isClient ? [] : [
          ...(brandingAccess.logo ? [{ id: "logo", label: isAR ? "الشعار" : "Logo", checked: showLogo, onChange: setShowLogo } as const] : []),
          ...(brandingAccess.watermark && settings.showWatermark ? [{ id: "watermark", label: isAR ? "الخلفية" : "Watermark", checked: showWatermark, onChange: setShowWatermark } as const] : []),
          { id: "stamp", label: isAR ? "الختم" : "Stamp", checked: stampVisible, onChange: updatePreviewStamp, disabled: !canToggleStamp },
          { id: "accountantSignature", label: isAR ? "توقيع المحاسب" : "Accountant Signature", checked: showAccountantSignature, onChange: setShowAccountantSignature, disabled: !accountantSignature },
          { id: "stampPosition", label: isAR ? "الختم فوق المحاسب" : "Stamp Over Accountant", checked: stampOverAccountant, onChange: toggleStampPosition, disabled: !stampVisible },
        ]} />
        {logo.controls}
        {stamp.enabled && stampVisible && <PrintStampSizeCounter isAR={isAR} offset={stamp.offset} />}

        {!isClient && (
        <button
            onClick={exportExcel}
            disabled={!rows.length}
            className="flex items-center gap-2 px-5 py-2 border border-green-600 rounded-lg bg-white text-green-700 hover:bg-green-50 font-medium disabled:opacity-50 disabled:cursor-not-allowed"
            >
            <FileDown className="w-4 h-4" />
            {isAR ? "تصدير Excel" : "Export Excel"}
            </button>
        )}

      </div>
        </>
      }
    >

      {/* A4 DOCUMENT */}
        <main className="print-content">
        {/* WATERMARK */}
        {settings.showWatermark && (!brandingAccess.watermark || showWatermark) && (
          <div
            className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none select-none"
            style={{ opacity: 0.06, zIndex: 0 }}
            aria-hidden="true"
          >
            <img src={watermarkSrc} alt="" className="w-72 object-contain mb-3" />
            <div className="text-center leading-tight text-blue-800">
              <div className="text-5xl font-black">{settings.nameAr}</div>
              <div className="text-3xl font-black mt-2">{settings.nameEn}</div>
              <div className="text-2xl font-bold">{settings.subtitleEn}</div>
            </div>
          </div>
        )}

        {/* LETTERHEAD */}
        <StatementPrintHeader
          showLogo={!brandingAccess.logo || showLogo} logoProps={logo.logoProps}
          statementRef={statementRef}
          dateText={today}
          titleAr={settings.customerLedgerTitleAr}
          titleEn={settings.customerLedgerTitleEn}
          titleFontSize={settings.customerLedgerTitleFontSize}
          titleVisible={settings.customerLedgerTitleVisible}
          titleAlign={settings.customerLedgerTitleAlign}
          titleBold={settings.customerLedgerTitleBold}
          subtitleAr={settings.customerLedgerSubtitleAr}
          subtitleEn={settings.customerLedgerSubtitleEn}
          subtitleFontSize={settings.customerLedgerSubtitleFontSize}
        />
        <div className="hidden">
          <div className="flex items-start justify-between flex-row-reverse">
            <div className="text-left" dir="ltr">
              <div className="text-2xl font-black text-gray-900 leading-tight uppercase">
                {settings.nameEn}
              </div>
              <div className="text-lg font-bold text-gray-700">{settings.subtitleEn}</div>
              <div className="text-xs text-gray-500 mt-1">{settings.email}</div>
              <div className="text-xs text-gray-500">
                Tel: {settings.phone} · {settings.poBox} {settings.address}
              </div>
            </div>

            <div className="flex flex-col items-center justify-center">
              {(!brandingAccess.logo || showLogo) && <img src={logoSrc} alt={settings.nameAr} className="h-24 w-auto object-contain" />}
            </div>

            <div className="text-right">
              <div className="text-2xl font-black text-gray-900 leading-tight">{settings.nameAr}</div>
              <div className="text-lg font-bold text-gray-700">{settings.subtitleAr}</div>
              <div className="text-xs text-gray-500 mt-1">{settings.nameEn}</div>
              <div className="text-xs text-gray-500">{settings.taglineAr}</div>
            </div>
          </div>
        </div>

        {/* TITLE / META */}
        <div className="hidden">
          <div className="flex items-center justify-between text-sm">
            <div className="font-bold text-gray-800" dir="ltr">
              Date : <bdi dir="ltr" className="font-mono">{today}</bdi>
            </div>

            <PrintTitleBlock
              visible={settings.customerLedgerTitleVisible}
              align={settings.customerLedgerTitleAlign || "center"}
              bold={settings.customerLedgerTitleBold}
              titleAr={settings.customerLedgerTitleAr || "ملخص العميل المالي"}
              titleEn={settings.customerLedgerTitleEn || "Customer Financial Summary"}
              titleFontSize={settings.customerLedgerTitleFontSize || 18}
              subtitleAr={settings.customerLedgerSubtitleAr || ""}
              subtitleEn={settings.customerLedgerSubtitleEn || ""}
              subtitleFontSize={settings.customerLedgerSubtitleFontSize || 12}
              className="flex-1"
            />

            <div className="font-bold text-gray-800 text-left" dir="ltr">
              Ref : <span className="font-mono text-blue-800">{statementRef}</span>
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

        {/* CLIENT INFO + SUMMARY */}
        <div className="px-6 py-3 border-b border-gray-300 relative z-10">
        <div data-lgr-pair="yes" className="grid grid-cols-2 gap-6">

            {/* بيانات العميل (يمين) */}
            <div className="text-right">
            <p className="text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">
                بيانات العميل / CLIENT DETAILS
            </p>

            <p className="text-base font-black text-gray-900">
                {clientName}
            </p>

            {clientAddress && (
                <p className="text-sm text-gray-600 mt-0.5">
                {clientAddress}
                </p>
            )}

            <div className="mt-3 grid grid-cols-2 gap-3 text-xs">
                <div className="rounded border border-gray-200 bg-gray-50 px-3 py-2 text-center">
                    <div className="font-bold text-gray-600">
                    من تاريخ / From Date
                    </div>
                    <div className="mt-1 font-mono text-gray-900">
                    <bdi dir="ltr">{fromDateText}</bdi>
                    </div>
                </div>

                <div className="rounded border border-gray-200 bg-gray-50 px-3 py-2 text-center">
                    <div className="font-bold text-gray-600">
                    إلى تاريخ / To Date
                    </div>
                    <div className="mt-1 font-mono text-gray-900">
                    <bdi dir="ltr">{toDateText}</bdi>
                    </div>
                </div>
                </div>
                <InvoiceStatusCaption value={invoiceStatus} />
            </div>

            {/* ملخص الحساب (يسار) */}
            <div data-lgr-panel="yes" className="border-2 border-gray-700 rounded text-sm">
            <div className="bg-gray-800 text-white text-center py-1 font-bold text-xs uppercase tracking-widest" data-lgr-grid="title"><span>ACCOUNT SUMMARY</span><span>ملخص الحساب</span><style>{"\n[data-lgr-grid] {display:grid!important;grid-template-columns:minmax(max-content,1fr) max-content minmax(max-content,1fr)!important;gap:0 4px!important;direction:ltr!important;align-items:center!important;padding-inline:8px!important;break-inside:avoid}\n[data-lgr-grid] > :is(span,div,strong,b) {white-space:nowrap!important;width:auto!important;min-width:0!important;max-width:none!important;padding-inline:0!important;margin-inline:0!important;letter-spacing:normal!important;line-height:1.35!important;text-align:left!important;direction:ltr!important}\n[data-lgr-grid] > :nth-child(3) {text-align:right!important;direction:rtl!important;}\n[data-lgr-grid] > :nth-child(2),[data-lgr-grid] > :nth-child(2) * {text-align:center!important;direction:ltr!important;font-variant-numeric:tabular-nums;font-weight:700!important;letter-spacing:0!important}\n[data-lgr-grid=\"due\"] > * {font-weight:800!important}\n[data-lgr-grid=\"title\"] {grid-template-columns:55fr 45fr!important;}\n[data-lgr-grid=\"title\"] > span:nth-child(2) {direction:rtl!important;text-align:right!important;}\n\n[data-lgr-grid] > *,[data-lgr-grid] > * * {font-family:inherit!important;font-size:inherit!important}\n[data-lgr-grid]:not([data-lgr-grid=\"title\"]) {font-size:inherit!important;font-family:inherit!important}\n[data-lgr-grid=\"title\"] {font-family:inherit!important;letter-spacing:normal!important}\n\n[data-lgr-pair] {display:flex!important;flex-wrap:nowrap!important;column-gap:3%!important;align-items:stretch!important;min-width:0!important}\n[data-lgr-pair] > * {box-sizing:border-box!important;width:auto!important;min-width:0!important;max-width:none!important;flex:1 1 0%!important}\n[data-lgr-pair] > [data-lgr-panel] {flex:0 0 max-content!important;min-width:52.38%!important;max-width:55.775%!important}\n[data-lgr-panel] [data-lgr-grid] {container-type:normal!important;box-sizing:border-box!important}\n"}</style></div>

            <div className="divide-y divide-gray-200">

                <div className="flex justify-between px-4 py-1.5" data-lgr-grid="line"><span className="text-gray-600">Total Debit</span><span className="font-mono font-bold text-gray-800">
                    QR {formatMoney(totalDebit)}
                </span><span className="text-gray-600">إجمالي المدين</span></div>

                <div className="flex justify-between px-4 py-1.5" data-lgr-grid="line"><span className="text-gray-600">Total Credit</span><span className="font-mono font-bold text-green-700">
                    QR {formatMoney(totalCredit)}
                </span><span className="text-gray-600">إجمالي الدائن</span></div>

                <div className="flex justify-between px-4 py-2 bg-gray-50" data-lgr-grid="due"><span className="font-black text-gray-900">Balance</span><span className={`font-mono font-black text-base ${finalBalance > 0 ? "text-red-700" : "text-green-700"}`}>
                    QR {formatMoney(finalBalance)}
                </span><span className="font-black text-gray-900">الرصيد</span></div>

            </div>
            </div>

        </div>
        </div>

        {/* TRANSACTIONS TABLE */}
        <div className="px-6 pt-4 relative z-10">
          <table className="w-full text-sm border-collapse">
            <thead>
              <tr className="border-y-2 border-gray-700 bg-gray-100">
                <th className="text-right py-2 px-2 font-bold text-gray-700 w-10">#</th>
                <th className="text-right py-2 px-3 font-bold text-gray-700">التاريخ / Date</th>
                <th className="text-right py-2 px-3 font-bold text-gray-700">البيان / Description</th>
                <th className="text-center py-2 px-2 font-bold text-gray-700">{isAR ? `${referenceLabel.ar} أو رقم السند` : `${referenceLabel.en} or Receipt No.`}</th>
                <th className="text-left py-2 px-2 font-bold text-gray-700 w-24">مدين / Debit</th>
                <th className="text-left py-2 px-2 font-bold text-green-700 w-24">دائن / Credit</th>
                <th className="text-left py-2 px-2 font-bold text-gray-700 w-24">الرصيد / Balance</th>
              </tr>
            </thead>

            <tbody>
              <tr className="border-b border-dashed border-gray-300 bg-gray-50">
                <td className="py-2 px-2 text-gray-500 text-center font-mono text-xs">000</td>
                <td className="py-2 px-3 text-gray-600">—</td>
                <td className="py-2 px-3 font-semibold text-gray-800">رصيد سابق / Opening Balance</td>
                <td className="py-2 px-2 text-center">—</td>
                <td className="py-2 px-2 text-left font-mono">0.00</td>
                <td className="py-2 px-2 text-left font-mono text-green-700">0.00</td>
                <td className="py-2 px-2 text-left font-mono font-bold">
                  {formatMoney(openingBalance)}
                </td>
              </tr>

              {rows.length === 0 ? (
                <tr>
                  <td colSpan={7} className="text-center py-8 text-gray-500 border-b border-dashed border-gray-300">
                    لا توجد حركات مسجلة.
                  </td>
                </tr>
              ) : (
                printRows.map((row: any, idx: number) => {

                  return (
                    <tr key={row.id || idx} className="border-b border-dashed border-gray-300 hover:bg-gray-50">
                      <td className="py-2 px-2 text-gray-500 text-center font-mono text-xs">
                        {String(idx + 1).padStart(3, "0")}
                      </td>

                      <td className="py-2 px-3 text-gray-600">
                        <bdi dir="ltr">{formatPrintDate(row.entryDate)}</bdi>
                      </td>

                      <td className="py-2 px-3 font-semibold text-gray-800">
                        {isAR ? row.descriptionAr || row.descriptionEn : row.descriptionEn || row.descriptionAr}
                      </td>

                      <td className="py-2 px-2 text-center text-blue-800 font-semibold">
                        {getLedgerReferenceValue(row, invoiceReference) || "—"}
                      </td>

                      <td className="py-2 px-2 text-left font-mono font-bold text-gray-800">
                        {formatMoney(Number(row.debit || 0))}
                      </td>

                      <td className="py-2 px-2 text-left font-mono font-bold text-green-700">
                        {Number(row.credit || 0) > 0 ? formatMoney(Number(row.credit || 0)) : <span className="text-gray-300">—</span>}
                      </td>

                      <td className="py-2 px-2 text-left font-mono text-gray-700">
                        {formatMoney(row.printBalance)}
                      </td>
                    </tr>
                  );
                })
              )}

            </tbody>
          </table>
        </div>

        {/* TOTALS */}
        <div className="summary-totals relative px-6 pb-3 pt-1 z-10">
          <div className="border-t-2 border-gray-700 pt-2 space-y-1">
            <div className="flex justify-between items-center text-sm">
              <span className="text-gray-700">إجمالي المدين / Total Debit</span>
              <span className="font-mono font-bold text-gray-800">QR {formatMoney(totalDebit)}</span>
            </div>

            <div className="flex justify-between items-center text-sm">
              <span className="text-gray-700">إجمالي الدائن / Total Credit</span>
              <span className="font-mono font-bold text-green-700">QR {formatMoney(totalCredit)}</span>
            </div>

            <div className="flex justify-between items-center border-t-2 border-double border-gray-700 pt-2 mt-1">
              <span className="font-black text-base text-gray-800">الرصيد / Balance</span>
              <span className={`font-black font-mono text-base ${finalBalance > 0 ? "text-red-700" : "text-green-700"}`}>
                QR {formatMoney(finalBalance)}
              </span>
            </div>
          </div>

          <div className="border border-gray-300 bg-gray-50 rounded px-3 py-2 mt-3 text-xs text-gray-600 text-center">
            يُرجى مراجعة الحركات والرصيد — Please review the transactions and balance.
          </div>

        </div>

        </main>

        {/* FOOTER */}
        <footer className="print-footer relative z-[110]">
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
              zIndex: 110,
              mixBlendMode: "multiply",
              left: stampOverAccountant ? "22%" : "50%",
              transform: "translateX(-50%) rotate(-8deg)",
            }}
          >
            <img
              {...stamp.props}
              src={stampSrc}
              alt="stamp"
              className="w-auto object-contain"
              style={{ height: stamp.size, maxWidth: stamp.size * 230 / 150, opacity: 0.92, pointerEvents: stamp.props.title ? "auto" : undefined }}
            />
          </div>
        )}
        <PrintDocumentFooter kind="statement" reference={statementRef} count={rows.length} />
        <div className="hidden">
          <div className="flex items-center justify-between text-xs text-gray-600">
            <span>✉ {settings.email}</span>

            <span className="font-bold text-gray-800">
              {settings.nameAr} · {settings.nameEn}
            </span>

            <span>
              {settings.poBox} {settings.address} · ☎ {settings.phone}
            </span>
          </div>

          {settings.footerText && (
            <div className="text-center text-xs text-gray-500 mt-1">
              {settings.footerText}
            </div>
          )}

          <div className="text-center text-xs text-gray-400 mt-1">
            طُبعت في: <bdi dir="ltr">{today}</bdi>
            {" — "}المرجع: {statementRef}
            {" — "}عدد الحركات: {rows.length}
          </div>
        </div>
        </footer>
    </A4PrintShell>
  );
}
