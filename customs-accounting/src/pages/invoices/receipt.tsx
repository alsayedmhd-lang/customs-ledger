import { MenubarItem } from "@/components/ui/menubar";
import { reportLedgerHealth } from "@/lib/ledger-health";
import { PrintStampSizeCounter, usePrintLogoAdjustment } from "@/components/print-logo-adjustment";
import { usePrintStampSize } from "@/lib/use-print-stamp-size";
import { getPrintBrandingAccess } from "@/lib/print-branding-access";
import { PrintPreviewOptions, usePrintPreference } from "@/components/print-preview-options";
import { invoicePrintRestriction } from "@/lib/invoice-print-restriction";
import { getInvoicePrintNetTotal } from "@/lib/invoice-print-totals";
import { lookupReceiptPath } from "@/lib/invoice-receipt-link";
import { toast } from "@/hooks/use-toast";
import { printFromPreview } from "@/lib/print-from-preview";
import { useState, useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useParams } from "wouter";
import { useGetInvoice } from "@workspace/api-client-react";
import { Calculator, Copy, Receipt } from "lucide-react";
import Barcode from "react-barcode";
import { A4PrintShell } from "@/components/a4-print-shell";
import InvoicePrintHeader from "@/components/invoice-print-header";
import { PrintDocumentFooter } from "@/components/print-document-parts";
import { fetchPrintAdvancePayments, getInvoicePaymentNoteGroups } from "@/lib/invoice-payment-notes";
import { arabicNums, formatNumber, formatPrintDate } from "@/lib/utils";
import { useLanguage } from "@/lib/language-context";
import { useCompanySettings } from "@/lib/company-settings-context";
import { useAuth } from "@/lib/auth-context";

// ── Number to English words ───────────────────────────────────────────────────
const engOnes = [
  "",
  "One",
  "Two",
  "Three",
  "Four",
  "Five",
  "Six",
  "Seven",
  "Eight",
  "Nine",
  "Ten",
  "Eleven",
  "Twelve",
  "Thirteen",
  "Fourteen",
  "Fifteen",
  "Sixteen",
  "Seventeen",
  "Eighteen",
  "Nineteen",
];
const engTens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function threeDigitsEn(n: number): string {
  if (n === 0) return "";

  const h = Math.floor(n / 100);
  const r = n % 100;
  const t = Math.floor(r / 10);
  const o = r % 10;
  const parts: string[] = [];

  if (h > 0) parts.push(engOnes[h] + " Hundred");
  if (r < 20 && r > 0) {
    parts.push(engOnes[r]);
  } else {
    if (t > 0) parts.push(engTens[t]);
    if (o > 0) parts.push(engOnes[o]);
  }

  return parts.join(" ");
}

function numberToEnglishWords(amount: number): string {
  const total = Math.round(amount);
  if (total === 0) return "Zero Qatari Riyals Only";

  const billions = Math.floor(total / 1_000_000_000);
  const millions = Math.floor((total % 1_000_000_000) / 1_000_000);
  const thousands = Math.floor((total % 1_000_000) / 1_000);
  const remainder = total % 1_000;

  const parts: string[] = [];
  if (billions > 0) parts.push(threeDigitsEn(billions) + " Billion");
  if (millions > 0) parts.push(threeDigitsEn(millions) + " Million");
  if (thousands > 0) parts.push(threeDigitsEn(thousands) + " Thousand");
  if (remainder > 0) parts.push(threeDigitsEn(remainder));

  return parts.join(" ") + " Qatari Riyals Only";
}

// ── Number to Arabic words ────────────────────────────────────────────────────
const ones = [
  "",
  "واحد",
  "اثنان",
  "ثلاثة",
  "أربعة",
  "خمسة",
  "ستة",
  "سبعة",
  "ثمانية",
  "تسعة",
  "عشرة",
  "أحد عشر",
  "اثنا عشر",
  "ثلاثة عشر",
  "أربعة عشر",
  "خمسة عشر",
  "ستة عشر",
  "سبعة عشر",
  "ثمانية عشر",
  "تسعة عشر",
];
const tens = ["", "", "عشرون", "ثلاثون", "أربعون", "خمسون", "ستون", "سبعون", "ثمانون", "تسعون"];
const hundreds = ["", "مئة", "مئتان", "ثلاثمئة", "أربعمئة", "خمسمئة", "ستمئة", "سبعمئة", "ثمانمئة", "تسعمئة"];

function threeDigits(n: number): string {
  if (n === 0) return "";

  const h = Math.floor(n / 100);
  const r = n % 100;
  const t = Math.floor(r / 10);
  const o = r % 10;
  const parts: string[] = [];

  if (h > 0) parts.push(hundreds[h]);
  if (r < 20 && r > 0) {
    parts.push(ones[r]);
  } else {
    if (t > 0) parts.push(tens[t]);
    if (o > 0) parts.push(ones[o]);
  }

  return parts.join(" و");
}

function numberToArabicWords(amount: number): string {
  const total = Math.round(amount);
  if (total === 0) return "صفر ريال قطري فقط";

  const billions = Math.floor(total / 1_000_000_000);
  const millions = Math.floor((total % 1_000_000_000) / 1_000_000);
  const thousands = Math.floor((total % 1_000_000) / 1_000);
  const remainder = total % 1_000;

  const parts: string[] = [];

  if (billions === 1) parts.push("مليار");
  else if (billions === 2) parts.push("ملياران");
  else if (billions > 2) parts.push(threeDigits(billions) + " مليارات");

  if (millions === 1) parts.push("مليون");
  else if (millions === 2) parts.push("مليونان");
  else if (millions > 2) parts.push(threeDigits(millions) + " ملايين");

  if (thousands === 1) parts.push("ألف");
  else if (thousands === 2) parts.push("ألفان");
  else if (thousands > 2 && thousands < 11) parts.push(threeDigits(thousands) + " آلاف");
  else if (thousands >= 11) parts.push(threeDigits(thousands) + " ألف");

  if (remainder > 0) parts.push(threeDigits(remainder));

  return "ريال قطري " + parts.join(" و") + " فقط لا غير";
}

export default function InvoiceReceipt() {
  const { id } = useParams<{ id: string }>();
  const invoiceId = Number(id || "0");
  return <InvoicePrintPreview key={invoiceId} invoiceId={invoiceId} />;
}

function InvoicePrintPreview({ invoiceId }: { invoiceId: number }) {
  const { isFetching: invoicePreviewFetching, isError: invoicePreviewFailed, data: invoice, isLoading } = useGetInvoice(invoiceId);
  const [receiptLookupPending, setReceiptLookupPending] = useState(false);
  const [showPaymentDetails, setShowPaymentDetails] = useState(true);
  const [editedPrintNotes, setEditedPrintNotes] = useState<string | null>(null);
  const { data: advancePayments, isFetching: loadingAdvancePayments, isError: advancePaymentsFailed } = useQuery({
    queryKey: ["invoice-print-advance-payments", invoiceId],
    queryFn: ({ signal }) => fetchPrintAdvancePayments(invoiceId, signal),
    enabled: Number.isSafeInteger(invoiceId) && invoiceId > 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    retry: false,
  });
  const { currencySymbol, lang } = useLanguage();
  const { settings: company, logoSrc, stampSrc, watermarkSrc } = useCompanySettings();
  const isAR = lang === "ar";
  const queryClient = useQueryClient();
  const { user, can } = useAuth();
  const [, setLocation] = useLocation();
  const isClient = user?.role === "client";
  const isExternalPrintWindow = window.name === "external-print-window";

  const canCustomize = user?.permissions?.canCustomizePrintContact;
  const printPhone = canCustomize && user?.phone ? user.phone : company.phone;
  const printEmail = canCustomize && user?.email ? user.email : company.email;

  const brandingAccess = getPrintBrandingAccess(user, company.managerSettingsAccess);
  const [showInvoiceDue, setShowInvoiceDue] = usePrintPreference("invoice_show_due_date", true);
  const dueDateOption = { id: "invoiceDueDate", label: isAR ? "إظهار تاريخ الاستحقاق" : "Show due date",
    checked: showInvoiceDue, onChange: setShowInvoiceDue } as const;
  const [showLogo, setShowLogo] = usePrintPreference("invoice_show_logo", true);
  const logo = usePrintLogoAdjustment("invoice", brandingAccess.logo && showLogo, isAR);
  const stamp = usePrintStampSize("invoice", brandingAccess.stamp, isAR);
  const [showWatermark, setShowWatermark] = usePrintPreference("invoice_show_watermark", true);
  const [showReceiverSignature, setShowReceiverSignature] = usePrintPreference("invoice_show_receiver_signature", false);
  const [showAccountantSignature, setShowAccountantSignature] = usePrintPreference("invoice_show_accountant_signature", false);
  const printUser = user as (typeof user & { signatureBase64?: string; receiverSignatureBase64?: string });
  const receiverSignature = printUser?.signatureBase64 || printUser?.receiverSignatureBase64;
  const [showStamp, setShowStamp] = useState<boolean>(() => {
    try {
      return localStorage.getItem("invoice_show_stamp") !== "false";
    } catch {
      return true;
    }
  });

  const [stampOverAccountant, setStampOverAccountant] = useState<boolean>(() => {
    try {
      return localStorage.getItem("invoice_stamp_over_accountant") === "true";
    } catch {
      return false;
    }
  });

  function toggleStamp(val: boolean) {
    setShowStamp(val);
    try {
      localStorage.setItem("invoice_show_stamp", val ? "true" : "false");
    } catch {}
  }

  function toggleStampPosition(val: boolean) {
    setStampOverAccountant(val);
    try {
      localStorage.setItem("invoice_stamp_over_accountant", val ? "true" : "false");
    } catch {}
  }

  useEffect(() => {
    if (!invoice) return;
    const prev = document.title;
    document.title = `${invoice.invoiceNumber} - ${invoice.shipmentRef}`;
    return () => {
      document.title = prev;
    };
  }, [invoice]);

  if (isLoading) {
    return <div className="p-8 text-center">{isAR ? "جارٍ تحميل ال..." : "Loading invoice..."}</div>;
  }

  if (!invoice) {
    return <div className="p-8 text-center text-red-600">{isAR ? "ال غير موجودة" : "Invoice not found"}</div>;
  }

  const paymentRows = getInvoicePaymentNoteGroups(invoice.status === "paid" && advancePayments
    ? { ...advancePayments, direct: null }
    : advancePayments, lang, currencySymbol, true);
  const printNotes = editedPrintNotes ?? invoice.notes ?? "";
  const hasInvoiceAdvance = invoice.status !== "paid" && Number(invoice.advancePayment ?? 0) > 0;
  const printedAdvance = showPaymentDetails && hasInvoiceAdvance ? Number(invoice.advancePayment) : 0;

  const printRestriction = invoicePrintRestriction(invoice.status, isAR);
  const invNum = invoice.invoiceNumber;
  const printedGrandTotal = getInvoicePrintNetTotal({ ...invoice, advancePayment: printedAdvance });
  const amountWords = numberToArabicWords(printedGrandTotal);
  const amountWordsEn = numberToEnglishWords(printedGrandTotal);

const salesManName =
  (invoice as any).salesMan ||
  (invoice as any).createdByName ||
  (user as any)?.displayNameEn ||
  (user as any)?.displayNameAr ||
  "-";

const impExpValue =
  (invoice as any).importerExporterName ||
  (invoice as any).impExp ||
  "-";

  const handleReceiptClick = async () => {
    if (receiptLookupPending) return;
    setReceiptLookupPending(true);
    try {
      const destination=await lookupReceiptPath(invoiceId, import.meta.env.VITE_API_BASE_URL || "", sessionStorage.getItem("auth_token"), fetch, isAR, ()=>{
        void queryClient.invalidateQueries();
      });
      if(destination)setLocation(destination);
    } catch {
      toast({
        title: isAR ? "تعذّر فتح سند القبض" : "Unable to open receipt",
        variant: "destructive",
      });
    } finally {
      setReceiptLookupPending(false);
    }
  };

  const getInvoicePdfFileName = () =>
    `${invoice.invoiceNumber || "invoice"} - ${invoice.clientName || "client"}.pdf`;

  const handleCopyFileName = async () => {
    try {
      const fileName =
        typeof getInvoicePdfFileName === "function"
          ? getInvoicePdfFileName().replace(/\.pdf$/i, "")
          : "invoice";

      await navigator.clipboard.writeText(fileName);
    } catch (error) {
      console.error("Failed to copy file name:", error);
    }
  };

  if (window.electronAPI?.openExternalPrintWindow) {
    if (invoicePreviewFetching) return <div className="print:hidden p-8 text-center" role="status">{isAR ? "جارٍ تحميل الفاتورة..." : "Loading invoice..."}</div>;
    if (invoicePreviewFailed) return <div className="print:hidden p-8 text-center" role="alert">{isAR ? "تعذّر تحميل الفاتورة" : "Unable to load the invoice"}</div>;
    if (invoice?.status === "draft") {
      return (
        <div className="print:hidden p-8 text-center" dir={isAR ? "rtl" : "ltr"}
          data-invoice-output="blocked"
          data-output-reason={isAR ? "أصدر الفاتورة للطباعة" : "Issue the invoice to print"}>
          <p className="mb-1 text-sm font-semibold">{isAR ? "حالة الفاتورة: مسودة" : "Invoice status: Draft"}</p>
          <p>{isAR ? "أصدر الفاتورة للطباعة" : "Issue the invoice to print"}</p>
          {window.name === "external-print-window" && (
            <button type="button" className="mt-3 underline" onClick={() => window.close()}>
              {isAR ? "إغلاق" : "Close"}
            </button>
          )}
        </div>
      );
    }
  }

  
  const previewPartial =
    invoice.status === "issued" &&
    (
      advancePayments?.remaining != null
        ? Number(advancePayments.remaining) > 0 &&
          Number(advancePayments.remaining) <
          getInvoicePrintNetTotal({...invoice, advancePayment: 0})
        : Number(invoice.advancePayment ?? 0) > 0 &&
          getInvoicePrintNetTotal(invoice) > 0
    );

  const previewStatus = String(invoice.status ?? "draft");

  const previewStatusColor =
    previewStatus === "cancelled"
      ? "bg-red-100 border-red-300 text-red-800"
    : previewPartial
      ? "bg-orange-100 border-orange-400 text-orange-900"
    : previewStatus === "paid" ||
      (false && previewStatus === "issued")
      ? "bg-green-100 border-green-400 text-green-800"
    : previewStatus === "issued"
      ? "bg-blue-500/10 text-blue-600 border-blue-500/30"
    : "bg-slate-100 border-slate-300 text-slate-700";

  const statusLabels = {
    draft: isAR ? "مسودة" : "Draft",
    issued: isAR ? "صادرة" : "Issued",
    paid: isAR ? "مدفوعة" : "Paid",
    cancelled: isAR ? "ملغاة" : "Cancelled",
  };

  return (
    <A4PrintShell
      dir="rtl"
      className={printRestriction ? "invoice-output-blocked" : undefined}
      pageClassName="invoice-print-page max-w-4xl shadow-xl"
      controls={
        <>
      <span hidden data-invoice-output={printRestriction || loadingAdvancePayments ? "blocked" : "allowed"} data-output-reason={printRestriction} />
      {printRestriction && <style>{`@media print { .invoice-output-blocked { display: none !important; } }`}</style>}
      <style>{`
        @media print {
          @page {
            size: A4;
            margin: 4mm;
          }

          html, body {
            margin: 0 !important;
            padding: 0 !important;
            background: white !important;
          }

          .print-page {
            width: 185mm !important;
            max-width: none !important;
            min-height: 0 !important;
            height: auto !important;
            background: white !important;
            margin: 0 auto !important;
            padding: 4mm 4mm 24mm !important;
            box-sizing: border-box;
            display: flex;
            flex-direction: column;
            overflow: visible !important;
          }

          .print-content {
            flex: 1 1 auto;
            min-height: 0;
            display: flex;
            flex-direction: column;
          }

          .invoice-signature-stamp-area {
            flex: 0 0 auto;
            margin-top: auto;
            padding-bottom: 5mm;
            page-break-inside: avoid;
            break-inside: avoid;
          }

          .print-document-footer {
            position: fixed !important;
            left: 4mm !important;
            right: 4mm !important;
            bottom: 4mm !important;
            z-index: 100 !important;
            background: white !important;
            page-break-inside: avoid;
            break-inside: avoid;
          }
        }

        @media print and (min-resolution: 300dpi) {
          @page {
            size: A4;
            margin: 6mm;
          }

          html body .print-page {
            width: 198mm !important;
            min-height: 0 !important;
          }
        }
      `}</style>
      {/* ledger-invoice-pagination-fix */}
      <style>{`
        @media print {
          .print-page.invoice-print-page {
            display: block !important;
            height: auto !important;
            min-height: 0 !important;
            max-height: none !important;
            overflow: visible !important;
            width: 185mm !important;
            padding: 4mm !important;
          }

          .invoice-print-page .print-content {
            display: block !important;
            flex: none !important;
            height: auto !important;
            max-height: none !important;
            overflow: visible !important;
          }

          .invoice-print-page .invoice-signature-stamp-area {
            margin-top: 1mm !important;
            padding-bottom: 0 !important;
            break-inside: avoid !important;
            page-break-inside: avoid !important;
          }

          .invoice-print-page .invoice-signature-stamp-area .invoice-signature-grid {
            padding-block: 0;
          }

          .invoice-print-page .invoice-signature-space {
            height: 13mm;
          }

          .invoice-print-page .invoice-signature-image {
            bottom: 7mm;
            height: 14mm;
          }

          .invoice-print-page .print-document-footer {
            position: static !important;
            inset: auto !important;
            width: auto !important;
            margin-top: 1mm !important;
            break-inside: avoid !important;
            page-break-inside: avoid !important;
          }

          .invoice-print-page .print-document-footer > :first-child {
            padding-block: 1.5mm;
          }

          .invoice-print-page table {
            break-inside: auto !important;
            page-break-inside: auto !important;
          }

          .invoice-print-page thead {
            display: table-header-group !important;
          }

          .invoice-print-page tr {
            break-inside: avoid !important;
            page-break-inside: avoid !important;
          }
        }
      `}</style>

      {/* Controls - hidden on print */}
      <div className="print:hidden flex items-center gap-2 border-b border-gray-200 bg-slate-50 px-3 py-1.5 flex-wrap" dir={isAR ? "rtl" : "ltr"}>
        <span
          className={"print:hidden inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium whitespace-nowrap " + previewStatusColor}
        >
          {isAR ? "حالة الفاتورة" : "Invoice status"}{": "}{previewPartial ? (isAR ? "\u0645\u0633\u062f\u062f\u0629 \u062c\u0632\u0626\u064a\u0627\u064b" : "Partially paid") : statusLabels[invoice.status ?? "draft"]}
        </span>
        <PrintPreviewOptions
          isAR={isAR}
          settingsActions={!isClient && !isExternalPrintWindow && (
            <>
              {can("canEditInvoices") && (
                <MenubarItem onSelect={() => setLocation(`/invoices/${invoice.id}/edit?edit-copy`)}>
                  <Copy className="me-2 size-4" aria-hidden="true" />
                  {isAR ? "نسخ الفاتورة" : "Copy Invoice"}
                </MenubarItem>
              )}
              {can("canEditReceipts") && invoice.status !== "cancelled" && (
                <MenubarItem disabled={receiptLookupPending} onSelect={() => void handleReceiptClick()}>
                  <Receipt className="me-2 size-4" aria-hidden="true" />
                  {isAR ? "سند القبض" : "Payment Receipt"}
                </MenubarItem>
              )}
              <MenubarItem onSelect={() => { window.location.hash = `#/accounting/invoice/${invoice.id}`; }}>
                <Calculator className="me-2 size-4" aria-hidden="true" />
                {isAR ? "الحسابات" : "Calculate Invoice"}
              </MenubarItem>
            </>
          )}
          outputDisabled={Boolean(printRestriction) || loadingAdvancePayments}
          onPrint={() => {
              if (printRestriction || loadingAdvancePayments) return;
              const fileName = `${invoice.invoiceNumber || "invoice"} - ${invoice.clientName || "client"}`.replace(/[\/\\:*?"<>|]/g, "-");
              void navigator.clipboard?.writeText(fileName).catch(() => {});
              printFromPreview(isAR);
            }} options={isClient ? [dueDateOption, ...(((paymentRows.length > 0 || hasInvoiceAdvance)) ? [{ id: "advanceAndRemaining", label: isAR ? "إظهار الدفعة والمتبقي" : "Show payment and balance due", checked: showPaymentDetails, onChange: (checked: boolean) => setShowPaymentDetails(checked) } as const] : [])] : [
          dueDateOption,
          ...(brandingAccess.logo ? [{ id: "logo", label: isAR ? "الشعار" : "Logo", checked: showLogo, onChange: setShowLogo } as const] : []),
          ...(brandingAccess.watermark && company.showWatermark ? [{ id: "watermark", label: isAR ? "الخلفية" : "Watermark", checked: showWatermark, onChange: setShowWatermark } as const] : []),
          ...(company.showStampOnInvoices ? [{ id: "stamp", label: isAR ? "الختم" : "Stamp", checked: showStamp, onChange: toggleStamp } as const] : []),
          ...(company.showStampOnInvoices ? [{ id: "stampPosition", label: isAR ? "الختم فوق المحاسب" : "Stamp Over Accountant", checked: stampOverAccountant, onChange: toggleStampPosition } as const] : []),
          { id: "accountantSignature", label: isAR ? "توقيع المحاسب" : "Accountant Signature", checked: showAccountantSignature, onChange: setShowAccountantSignature, disabled: !(company.showAccountantSignature && company.accountantSignatureBase64) },
          { id: "receiverSignature", label: isAR ? "توقيع المستلم" : "Receiver Signature", checked: showReceiverSignature, onChange: setShowReceiverSignature, disabled: !(receiverSignature) },
          ...(((paymentRows.length > 0 || hasInvoiceAdvance)) ? [{ id: "advanceAndRemaining", label: isAR ? "إظهار الدفعة والمتبقي" : "Show payment and balance due", checked: showPaymentDetails, onChange: (checked: boolean) => setShowPaymentDetails(checked) } as const] : []),
        ]} />
        {logo.controls}
        {stamp.enabled && company.showStampOnInvoices && showStamp && <PrintStampSizeCounter isAR={isAR} offset={stamp.offset} />}
        {stamp.error && <span role="alert" className="text-sm text-red-700">{stamp.error}</span>}
        {printRestriction && <p role="status" className="text-sm text-amber-800">{printRestriction}</p>}

      </div>
        </>
      }
    >

      {/* ── A4 Invoice ────────────────────────────────────────────────────── */}
        <div className="print-content">
        {/* ══ WATERMARK ═══════════════════════════════════════════════════ */}
        {company.showWatermark && (!brandingAccess.watermark || showWatermark) && (
          <div
            className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none select-none"
            style={{ opacity: 0.07, zIndex: 0 }}
            aria-hidden="true"
          >
            <img src={watermarkSrc} alt="" className="w-72 object-contain mb-4" />
            <div className="text-center leading-tight">
              <div className="text-5xl font-black text-blue-800" style={{ fontFamily: "'Cairo', sans-serif" }}>
                {company.nameAr}
              </div>
              <div className="text-3xl font-black text-blue-800 mt-2" style={{ fontFamily: "'Arial', sans-serif" }}>
                {company.nameEn.split(" ").slice(0, 3).join(" ")}
              </div>
              <div className="text-2xl font-bold text-blue-800" style={{ fontFamily: "'Arial', sans-serif" }}>
                {company.subtitleEn}
              </div>
            </div>
          </div>
        )}

        {/* ══ LETTERHEAD / راس الفاتورة والشعار ════════════════════════════ */}
        <InvoicePrintHeader
          company={{ ...company, logoSize: logo.size, phone: printPhone, email: printEmail }}
          logoSrc={logoSrc}
          showLogo={!brandingAccess.logo || showLogo}
          resizeLogoHint={logo.logoProps.title}
          isAR={isAR}
          invoiceNumber={invNum}
        />
        <div className="hidden">
          <div className="relative flex items-start justify-between gap-4">
            <div className="text-right flex-1 min-w-0">
              <div className="text-2xl font-black text-gray-900 leading-tight break-words">
                {company.nameAr}
                {/* {company.nameAr.split(" ").slice(0, 5).join(" ")} */}
              </div>
              <div className="text-lg font-bold text-gray-700">{company.subtitleAr}</div>
              {/* <div className="text-xs text-gray-500 mt-1">{company.nameEn}</div> */}
              <div className="text-xs text-gray-500">{company.taglineAr}</div>
            </div>

            <div className="absolute left-1/2 -top-8 -translate-x-1/2 pointer-events-none">
              <img
                src={logoSrc}
                alt={company.nameAr}
                className="h-30 w-auto object-contain opacity-95"
              />
            </div>

            <div className="text-left flex-1 min-w-0">
              <div className="text-xl font-black text-gray-900 leading-tight break-words">
                {company.nameEn.toUpperCase()}
                {/* {company.nameEn.split(" ").slice(0, 5).join(" ").toUpperCase()} */}
              </div>
              <div className="text-lg font-bold text-gray-700">{company.subtitleEn}</div>
              {/* <div className="text-xs text-gray-500 mt-1">{printEmail}</div> */}
              <div className="text-xs text-gray-500">{company.taglineEn}</div>
              {/* <div className="text-xs text-gray-500">
                Tel: {printPhone} · {company.poBox} {company.address}
              </div> */}
            </div>
          </div>
        </div>
        {/* ══ INVOICE META ════════════════════════════════════════════════ */}
        <div className="hidden" dir="ltr">
          <div className="flex flex-col justify-center px-6 py-2.5" style={{ width: "40%", borderRight: "1px solid #d1d5db" }}>
            <div className="text-[10px] font-bold text-gray-400 uppercase tracking-widest mb-1">Invoice No/رقم الفاتورة</div>
            <div className="font-mono font-black text-blue-800 text-xl leading-none">{invNum}</div>
            <div className="mt-1.5">
              <Barcode value={invNum} format="CODE128" width={1.2} height={28} fontSize={0} margin={0} displayValue={false} />
              <div className="text-center text-[9px] font-mono text-gray-500">{invNum}</div>
            </div>
          </div>

          <div className="flex-1 flex flex-col items-center justify-center px-6 py-2.5">
            <div
              className="font-black text-gray-900 leading-tight"
              dir={isAR ? "rtl" : "ltr"}
              style={{ fontSize: `${company.invoiceTitleFontSize || 30}px` }}
            >
              {company.invoiceCreditTitleAr || "فاتورة نقدًا / على الحساب"}  
            </div>
          
            <div className="mt-1 flex items-center gap-2.5 text-sm text-gray-500 font-semibold">
              <span>
              {company.invoiceCreditTitleEn || "Cash / Credit Invoice"}
              </span>
          
          
            </div>
          </div>
          </div>

        {/* ══ INFO GRID ═══════════════════════════════════════════════════ */}
        <div className="border-b-2 border-gray-700" dir="ltr">
          {([
            [
              { label: "Customer / العميل", value: invoice.clientName, mono: false },
              { label: "Inv. Date / تاريخ الفاتورة", value: formatPrintDate(invoice.issueDate), mono: true },
            ],
            [
              { label: "Sales Man / المندوب", value: salesManName, mono: false },
              { label: "B.L / M AWB / رقم البوليصة", value: invoice.billOfLading ?? "—", mono: true },
            ],
            [
              { label: "Port / منفذالدخول", value: invoice.portOfEntry ?? "—", mono: false },
              {
                label: "Wight / الوزن",
                value: invoice.shipmentWeight != null ? `${invoice.shipmentWeight} Kg` : "—",
                mono: true,
              },
            ],
            [
              {
                label: "PeC No / عدد الطرود",
                value: invoice.packageCount != null ? `${invoice.packageCount} Pec` : "—",
                mono: false,
              },
              { label: "BAIAN No / رقم البيان", value: invoice.shipmentRef ?? "—", mono: true },
            ],
          ] as { label: string; value: string; mono: boolean }[][]).map((row, ri) => (
            <div key={ri} className="grid grid-cols-2 border-b border-dashed border-gray-200 last:border-b-0">
              {row.map((cell, ci) => (
                <div key={ci} className={`px-5 py-1.5 ${ci === 0 ? "border-r border-dashed border-gray-200" : ""}`}>
                  <div className="text-[9px] font-bold text-gray-400 uppercase tracking-wider mb-0 leading-tight">
                    {cell.label}
                  </div>
                  <div className={`text-[13px] leading-tight font-bold text-gray-900 ${cell.mono ? "font-mono" : ""}`}>
                    {cell.value}
                  </div>
                </div>
              ))}
            </div>
          ))}

          {/* Row 5: IMP/EXP + importer/exporter name + barcode */}
          <div className="grid grid-cols-2">
            <div className="px-5 py-1.5 border-r border-dashed border-gray-200">
              <div className="text-[9px] font-bold text-gray-400 uppercase tracking-wider mb-0 leading-tight">
                IMP / EXP - المستورد / المصدر
              </div>
              <div className="text-[13px] leading-tight font-bold text-gray-900">
                {impExpValue}
              </div>
              
              <div className="text-[13px] leading-tight font-bold text-gray-900 mt-1">
              </div>

              {showInvoiceDue && invoice.dueDate && (
                <div className="text-[9px] text-gray-400 mt-0.5 leading-tight">
                  Due Date : <bdi dir="ltr" className="font-mono text-gray-600">{formatPrintDate(invoice.dueDate)}</bdi>
                </div>
              )}
            </div>

            <div className="px-5 py-1 flex items-center">
              {invoice.shipmentRef && (
                <Barcode
                  value={invoice.shipmentRef}
                  format="CODE128"
                  width={1.1}
                  height={26}
                  fontSize={8}
                  margin={0}
                  displayValue={true}
                />
              )}
            </div>
          </div>
        </div>

        {/* ══ ITEMS TABLE ═════════════════════════════════════════════════ */}
        <div className="w-full max-w-none pt-3 pr-[2mm] pl-[4mm]">
          <table className="w-full text-sm border-collapse">
            <thead>
              <tr className="border-y border-slate-700">
                <th className="text-right py-1 px-2 font-bold text-gray-700 w-10">#</th>
                <th className="text-right py-1 px-2 font-bold text-gray-700">الوصف Description</th>
                <th className="text-center py-1 px-2 font-bold text-gray-700 w-16">الكمية  Quantity</th>
                <th className="text-center py-1 px-2 font-bold text-gray-700 w-24">سعر الوحدة  Unit Price</th>
                <th className="text-left py-1 px-2 font-bold text-gray-700 w-32">المبلغ الإجمالي  Total Amount</th>
              </tr>
            </thead>
            <tbody>
              {invoice.items.map((item, idx) => (
                <tr key={item.id} className="border-b border-dashed border-slate-300">
                  <td className="py-1 px-2 text-gray-500 text-center font-mono text-xs">
                    {arabicNums(String(idx + 1).padStart(4, "0"), lang)}
                  </td>
                  <td className="py-1 px-2 text-gray-800">{item.description}</td>
                  <td className="py-1 px-2 text-center text-gray-700">{arabicNums(item.quantity, lang)}</td>
                  <td className="py-1 px-2 text-center font-mono text-gray-700">
                    {formatNumber(item.unitPrice, 2, lang)}
                  </td>
                  <td className="py-1 px-2 text-left font-mono font-bold text-gray-800">
                    {formatNumber(item.unitPrice * item.quantity, 2, lang)}
                  </td>
                </tr>
              ))}

              {invoice.items.length < 1 &&
                Array.from({ length: 1 - invoice.items.length }).map((_, i) => (
                  <tr key={`empty-${i}`} className="border-b border-dashed border-slate-300">
                    <td className="py-1 px-2" />
                    <td className="py-1 px-2" />
                    <td className="py-1 px-2" />
                    <td className="py-1 px-2" />
                    <td className="py-1 px-2" />
                  </tr>
                ))}
            </tbody>
          </table>
        </div>

        {/* ══ TOTALS ══════════════════════════════════════════════════════ */}
        <div className="w-full max-w-none pb-2 pl-[5mm]">
          <div className="border-t border-slate-700 pt-2 space-y-1">
            <TotalRow label="إجمالي الفاتورة / Invoice Amount" value={invoice.subtotal} lang={lang} />
            {invoice.taxRate > 0 && (
              <TotalRow label={`ضريبة / Tax (${arabicNums(invoice.taxRate, lang)}%)`} value={invoice.taxAmount} lang={lang} />
            )}
            {printedAdvance > 0 && (
              <TotalRow label="الدفعة المقدمة / Advance Payment" value={printedAdvance} negative lang={lang} />
            )}

            <div className="flex justify-between items-center border-t border-slate-700 pt-2 mt-1 px-2">
              <span className="font-black text-base text-gray-800">الإجمالي الكلي / Grand Total</span>
              <span className="font-black font-mono text-base text-gray-900">
                {formatNumber(printedGrandTotal, 2, lang)} {currencySymbol}
              </span>
            </div>
          </div>

          <div className="border border-slate-300 bg-gray-50 rounded px-3 py-2 mt-3">
            <div className="text-sm text-right" dir="rtl">
              <span className="font-bold text-gray-600">المبلغ الأجمالي : </span>
              <span className="font-bold text-gray-800">{amountWords}</span>
            </div>
            <div className="text-sm text-left border-t border-slate-300 mt-1.5 pt-1.5" dir="ltr">
              <span className="font-bold text-gray-600">Amount Total: </span>
              <span className="font-bold text-gray-800">{amountWordsEn}</span>
            </div>
          </div>

          <div className="relative z-10 mt-3 border-t border-dashed border-slate-300 pt-2 print:hidden">
            <label htmlFor="invoice-preview-notes" className="mb-1 block text-xs font-bold text-gray-700">
              {isAR ? "ملاحظات الطباعة (قابلة للتعديل)" : "Print notes (editable)"}
            </label>
            <textarea
              id="invoice-preview-notes"
              className="block w-full resize-y rounded border border-slate-300 bg-white p-2 text-xs text-gray-800"
              dir={isAR ? "rtl" : "ltr"}
              rows={Math.min(8, Math.max(2, printNotes.split("\n").length))}
              value={printNotes}
              onChange={(event) => setEditedPrintNotes(event.target.value)}
            />
            {loadingAdvancePayments && (
              <p role="status" className="mt-1 text-xs text-gray-500">
                {isAR ? "جارٍ تحميل تفاصيل الدفعات…" : "Loading payment details…"}
              </p>
            )}
            {advancePaymentsFailed && (
              <p role="status" className="mt-1 text-xs text-amber-800">
                {isAR ? "تعذّر تحميل تفاصيل الدفعات." : "Could not load payment details."}
              </p>
            )}
          </div>

          {printNotes.trim() && (
            <div className="hidden print:block mt-3 text-xs text-gray-500 border-t border-dashed border-slate-300 pt-2">
              <div className="font-bold">{isAR ? "ملاحظات" : "Notes"}</div>
              <div className="whitespace-pre-wrap [overflow-wrap:anywhere]" dir={isAR ? "rtl" : "ltr"}>
                {printNotes}
              </div>
            </div>
          )}
          {showPaymentDetails && paymentRows.length > 0 && (
            <table
              data-invoice-print-payment-rows
              aria-label={isAR ? "تفاصيل الدفعات والمتبقي" : "Payments and balance due"}
              dir={isAR ? "rtl" : "ltr"}
              className="mt-2 w-full table-fixed text-xs text-gray-700"
              style={{ borderCollapse: "collapse" }}
            >
              <colgroup>
                <col style={{ width: "42%" }} />
                <col style={{ width: "30%" }} />
                <col style={{ width: "28%" }} />
              </colgroup>
              <tbody>
                {paymentRows.map((row, rowIndex) => (
                  <tr key={rowIndex} style={{ breakInside: "avoid", pageBreakInside: "avoid" }}>
                    {row.map((cell, cellIndex) => (
                      <td key={cellIndex} colSpan={row.length === 1 ? 3 : 1}
                        className="px-2 py-1 align-top text-start [overflow-wrap:anywhere]">
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        </div>

        {/* ══ SIGNATURES / STAMP ══════════════════════════════════════════ */}
        <div className="invoice-signature-stamp-area relative">
        <div className="invoice-signature-grid relative grid grid-cols-[1fr_0.8fr_1fr] items-end gap-8 px-12 pb-3 pt-6" style={{ zIndex: 30, direction: "ltr" }}>
          <div className="order-3 relative z-10 text-center">
            <div className="invoice-signature-space h-24 border-b-2 border-gray-400" />
            <p className="text-xs text-gray-500 mt-1 font-bold">Received By / المستلم </p>
          </div>

          <div className="order-1 relative z-10 text-center">
            <div className="invoice-signature-space h-24 border-b-2 border-gray-400" />
            <p className="text-xs text-gray-500 mt-1 font-bold">Accountant / المحاسب</p>
          </div>

          {!isClient && showReceiverSignature && receiverSignature && (
            <img
              src={receiverSignature}
              alt="Receiver Signature"
              className="invoice-signature-image absolute bottom-12 right-[10%] h-24 max-w-[220px] object-contain pointer-events-none"
              style={{ zIndex: 3, opacity: 0.9, mixBlendMode: "multiply" }}
            />
          )}

          {!isClient && showAccountantSignature && company.showAccountantSignature && company.accountantSignatureBase64 && (
            <img
              src={company.accountantSignatureBase64}
              alt="Accountant Signature"
              className="invoice-signature-image absolute bottom-12 left-[10%] h-24 max-w-[220px] object-contain pointer-events-none"
              style={{
                zIndex: 3,
                opacity: 0.9,
                mixBlendMode: "multiply",
                filter: "brightness(1.4) contrast(1.2)"
              }}
            />
          )}

          <div
            className={`order-2 relative flex items-center justify-center pointer-events-none overflow-visible min-h-32 ${company.showStampOnInvoices && showStamp ? "" : "print:min-h-0"}`}
          >
            {company.showStampOnInvoices && showStamp && (
              <img
                {...stamp.props}
                src={stampSrc} data-ledger-print-asset="stamp" onError={() => reportLedgerHealth("print-stamp", "print")}
                alt="الختم الرسمي"
                className="absolute object-contain select-none"
                style={{
                  height: `${stamp.size}px`,
                  pointerEvents: stamp.enabled ? "auto" : undefined,
                  maxWidth: `${(stamp.size) * 4 / 3}px`,
                  width: "auto",
                  opacity: 0.55,
                  zIndex: 60,
                  left: stampOverAccountant ? "-80%" : "50%",
                  bottom: "-12px",
                  transform: "translateX(-50%) rotate(-8deg)",
                  mixBlendMode: "multiply",
                }}
              />
            )}
          </div>
        </div>
        {/* ══ FOOTER ══════════════════════════════════════════════════════ */}
        <div className="print-document-footer relative z-10">
          <PrintDocumentFooter kind="invoice" reference={invNum} />
        </div>
        <div className="hidden">
          <div className="flex items-center justify-between text-xs text-gray-600">
            <span>✉ {printEmail}</span>
            <span className="font-bold text-gray-800">
              {company.nameAr} - {company.nameEn}
            </span>
            <span>
              {company.poBox} {company.address} · ☎ {printPhone}
            </span>
          </div>

          {company.footerText && (
            <div className="text-center text-xs text-gray-500 mt-1">{company.footerText}</div>
          )}

          <div className="text-center text-xs text-gray-400 mt-1">
            طُبعت في:{" "}
            <bdi dir="ltr">{formatPrintDate(new Date())}</bdi>
            {" — "}رقم الفاتورة: {invNum}
          </div>
        </div>
        </div>
    </A4PrintShell>
  );
}

// ── Helper Components ─────────────────────────────────────────────────────────
function TotalRow({
  label,
  value,
  negative,
  lang,
}: {
  label: string;
  value: number;
  negative?: boolean;
  lang: Parameters<typeof formatNumber>[2];
}) {
  return (
    <div className="flex justify-between items-center text-sm px-2">
      <span className="text-gray-700">{label}</span>
      <span className={`font-mono font-bold ${negative ? "text-green-700" : "text-gray-800"}`}>
        {negative ? "- " : ""}
        {formatNumber(value, 2, lang)}
      </span>
    </div>
  );
}
