import { reportLedgerHealth } from "@/lib/ledger-health";
import { PrintStampSizeCounter, usePrintLogoAdjustment } from "@/components/print-logo-adjustment";
import { usePrintStampSize } from "@/lib/use-print-stamp-size";
import { getPrintBrandingAccess } from "@/lib/print-branding-access";
import { PrintPreviewOptions, usePrintPreference } from "@/components/print-preview-options";
import { receiptPartyName, receiptPrintPartyColumn } from "@/lib/receipt-party";
import { printFromPreview } from "@/lib/print-from-preview";
import { useEffect, useState } from "react";
import { useParams, Link } from "wouter";
import { ArrowRight, ArrowLeft } from "lucide-react";
import Barcode from "react-barcode";
import { A4PrintShell } from "@/components/a4-print-shell";
import { PrintDocumentFooter, ReceiptPrintHeader } from "@/components/print-document-parts";
import { formatNumber, formatPrintDate } from "@/lib/utils";
import { useLanguage } from "@/lib/language-context";
import { useCompanySettings } from "@/lib/company-settings-context";
import { useAuth } from "@/lib/auth-context";
import { useGetReceipt, useListClients } from "@workspace/api-client-react";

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
  if (r < 20 && r > 0) parts.push(engOnes[r]);
  else {
    if (t > 0) parts.push(engTens[t]);
    if (o > 0) parts.push(engOnes[o]);
  }

  return parts.join(" ");
}

function numberToEnglishWords(amount: number): string {
  const total = Math.round(amount);
  if (total === 0) return "Zero Qatari Riyals Only";

  const parts: string[] = [];
  const b = Math.floor(total / 1_000_000_000);
  const m = Math.floor((total % 1_000_000_000) / 1_000_000);
  const k = Math.floor((total % 1_000_000) / 1_000);
  const r = total % 1_000;

  if (b > 0) parts.push(threeDigitsEn(b) + " Billion");
  if (m > 0) parts.push(threeDigitsEn(m) + " Million");
  if (k > 0) parts.push(threeDigitsEn(k) + " Thousand");
  if (r > 0) parts.push(threeDigitsEn(r));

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
  if (r < 20 && r > 0) parts.push(ones[r]);
  else {
    if (t > 0) parts.push(tens[t]);
    if (o > 0) parts.push(ones[o]);
  }

  return parts.join(" و");
}

function numberToArabicWords(amount: number): string {
  const total = Math.round(amount);
  if (total === 0) return "صفر ريال قطري فقط";

  const b = Math.floor(total / 1_000_000_000);
  const m = Math.floor((total % 1_000_000_000) / 1_000_000);
  const k = Math.floor((total % 1_000_000) / 1_000);
  const r = total % 1_000;
  const parts: string[] = [];

  if (b === 1) parts.push("مليار");
  else if (b === 2) parts.push("ملياران");
  else if (b > 2) parts.push(threeDigits(b) + " مليارات");

  if (m === 1) parts.push("مليون");
  else if (m === 2) parts.push("مليونان");
  else if (m > 2) parts.push(threeDigits(m) + " ملايين");

  if (k === 1) parts.push("ألف");
  else if (k === 2) parts.push("ألفان");
  else if (k > 2 && k < 11) parts.push(threeDigits(k) + " آلاف");
  else if (k >= 11) parts.push(threeDigits(k) + " ألف");

  if (r > 0) parts.push(threeDigits(r));

  return "ريال قطري " + parts.join(" و") + " فقط لا غير";
}

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  cash: "نقداً / Cash",
  transfer: "تحويل بنكي / Bank Transfer",
  check: "شيك / Cheque",
};

export default function ReceiptPrint() {
  const { id } = useParams<{ id: string }>();
  const [partyColumn] = useState(receiptPrintPartyColumn);
  const { data: receipt, isLoading } = useGetReceipt(parseInt(id || "0"));

  console.log("PRINT RECEIPT ID:", id);
  console.log("PRINT RECEIPT DATA:", receipt);

  const { data: clients } = useListClients();
  const { currencySymbol, lang } = useLanguage();
  const isAR = lang === "ar";
  const { settings, logoSrc, stampSrc, watermarkSrc } = useCompanySettings();
  const { user } = useAuth();
  const isClient = user?.role === "client";

  const canCustomize = user?.permissions?.canCustomizePrintContact;
  const printPhone = canCustomize && user?.phone ? user.phone : settings.phone;
  const printEmail = canCustomize && user?.email ? user.email : settings.email;

  const brandingAccess = getPrintBrandingAccess(user, settings.managerSettingsAccess);
  const stamp = usePrintStampSize("receipt", brandingAccess.stamp, isAR);
  const [showChequeStatus,setChequeStatus]=usePrintPreference("receipt_show_cheque_status",true);
  const [showChequeClause,setChequeClause]=usePrintPreference("receipt_cheque_clause",true);
  const [showLogo, setShowLogo] = usePrintPreference("receipt_show_logo", true);
  const logo = usePrintLogoAdjustment("receipt", brandingAccess.logo && showLogo, isAR);
  const [showWatermark, setShowWatermark] = usePrintPreference("receipt_show_watermark", true);
  const [showReceiverSignature, setShowReceiverSignature] = usePrintPreference("receipt_show_receiver_signature", false);
  const [showAccountantSignature, setShowAccountantSignature] = usePrintPreference("receipt_show_accountant_signature", false);
  const printUser = user as (typeof user & { signatureBase64?: string; receiverSignatureBase64?: string });
  const receiverSignature = printUser?.signatureBase64 || printUser?.receiverSignatureBase64;
  const [showStamp, setShowStamp] = useState<boolean>(() => {
    try {
      return localStorage.getItem("receipt_show_stamp") !== "false";
    } catch {
      return true;
    }
  });

  const [stampOverAccountant, setStampOverAccountant] = useState<boolean>(() => {
    try {
      return localStorage.getItem("receipt_stamp_over_accountant") === "true";
    } catch {
      return false;
    }
  });

  function toggleStamp(val: boolean) {
    setShowStamp(val);
    try {
      localStorage.setItem("receipt_show_stamp", val ? "true" : "false");
    } catch {}
  }

  function toggleStampPosition(val: boolean) {
  setStampOverAccountant(val);
  try {
    localStorage.setItem("receipt_stamp_over_accountant", val ? "true" : "false");
  } catch {}
}

  const getClientName = (r: { clientName?: string | null; clientId?: number | null }) => {
    if (r.clientName && r.clientName.trim()) return r.clientName;

    const client = (clients ?? []).find((c) => Number(c.id) === Number(r.clientId));
    return client?.name || "لا يوجد";
  };

  useEffect(() => {
    if (!receipt) return;
    const prev = document.title;
    document.title = `${receipt.receiptNumber} - ${getClientName(receipt)}`;
    return () => {
      document.title = prev;
    };
  }, [receipt, clients]);

  if (isLoading) {
    return <div className="p-8 text-center">{isAR ? "جارٍ تحميل السند..." : "Loading receipt..."}</div>;
  }

  if (!receipt) {
    return <div className="p-8 text-center text-red-600">{isAR ? "السند غير موجود" : "Receipt not found"}</div>;
  }

  const amountWords = numberToArabicWords(Number(receipt.amount));
  const amountWordsEn = numberToEnglishWords(Number(receipt.amount));
  const receiptNum = receipt.receiptNumber;
  const allocations = (receipt as { allocations?: { invoiceNumber: string }[] }).allocations ?? [];
  const cheque=(receipt as {cheque?:{state:string;serial:string;bank:string;received:string;due:string;deposited?:string;returned?:string;cleared?:string;invoices:string[]}}).cheque;
  const chequeLabel=cheque?({
    held:isAR?"شيك مستلم":"Cheque received",pending:isAR?"تحت التحصيل":"Pending clearance",
    returned:isAR?"شيك مرتجع":"Returned cheque",cleared:isAR?"مقبوض":"Cleared",
  } as Record<string,string>)[cheque.state]:undefined;
  const conditional=cheque?.state==="held"||cheque?.state==="pending";
  const invoiceNumbers = cheque&&cheque.state!=="cleared"?cheque.invoices:receipt.invoiceNumber
    ? [receipt.invoiceNumber]
    : [...new Set(allocations.map(({ invoiceNumber }) => invoiceNumber).filter(Boolean))];

  
  const previewPartial = false;

  const previewStatus = String(receipt.status ?? "draft");

  const previewStatusColor =
    cheque?.state==="held"?"bg-blue-100 border-blue-300 text-blue-800"
    : cheque?.state==="pending"?"bg-amber-100 border-amber-300 text-amber-900"
    : previewStatus === "cancelled"
      ? "bg-red-100 border-red-300 text-red-800"
    : previewPartial
      ? "bg-orange-100 border-orange-400 text-orange-900"
    : previewStatus === "paid" ||
      (true && previewStatus === "issued")
      ? "bg-green-100 border-green-400 text-green-800"
    : previewStatus === "issued"
      ? "bg-yellow-200 border-yellow-400 text-yellow-900"
    : "bg-slate-100 border-slate-300 text-slate-700";

  const statusLabels = {
    draft: isAR ? "مسودة" : "Draft",
    issued: isAR ? "مقبوض" : "Received",
    cancelled: isAR ? "ملغى" : "Cancelled",
  };

  return (
    <A4PrintShell
      dir="rtl"
      pageClassName="receipt-print-page mt-2 print:mt-0"
      controls={
        <>
        <style>{`
          @media print {
            .receipt-print-content {
              flex: 0 0 auto !important;
              min-height: 0 !important;
              display: block !important;
            }

            .receipt-signature-stamp-area {
              page-break-inside: avoid;
              break-inside: avoid;
            }
          }

          @media print and (min-resolution: 300dpi) {
            html body .receipt-print-page {
              padding-left: 5mm !important;
              padding-right: 3mm !important;
              box-sizing: border-box !important;
            }
          }
        `}</style>

        <div className="print:hidden flex items-center gap-2 border-b border-gray-200 bg-slate-50 px-3 py-1.5 flex-wrap" dir={isAR ? "rtl" : "ltr"}>



        {stamp.error && <span role="alert" className="text-sm text-red-700">{stamp.error}</span>}
        <span
          className={"print:hidden inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium whitespace-nowrap " + previewStatusColor}
        >
          {isAR ? "حالة السند" : "Receipt status"}{": "}{chequeLabel??statusLabels[receipt.status ?? "draft"]}
        </span>
        <PrintPreviewOptions isAR={isAR} onPrint={() => {
            const previousTitle = document.title;
            const fileName = `${receipt.receiptNumber} - ${getClientName(receipt)}`.replace(/[\/\\:*?"<>|]/g, "-");
            void navigator.clipboard?.writeText(fileName).catch(() => {});
            document.title = fileName;
            printFromPreview(isAR);
            setTimeout(() => {
              document.title = previousTitle;
            }, 1000);
          }} options={isClient ? [] : [
          ...(cheque?[{id:"chequeStatus",label:isAR?"إظهار حالة السند":"Show receipt status",checked:showChequeStatus,onChange:setChequeStatus} as const]:[]),
          ...(conditional?[{id:"chequeClause",label:isAR?"عبارة التحصيل المشروط":"Cheque clearance clause",checked:showChequeClause,onChange:setChequeClause} as const]:[]),
          ...(brandingAccess.logo ? [{ id: "logo", label: isAR ? "الشعار" : "Logo", checked: showLogo, onChange: setShowLogo } as const] : []),
          ...(brandingAccess.watermark && settings.showWatermark ? [{ id: "watermark", label: isAR ? "الخلفية" : "Watermark", checked: showWatermark, onChange: setShowWatermark } as const] : []),
          ...(settings.showStampOnReceipts ? [{ id: "stamp", label: isAR ? "الختم" : "Stamp", checked: showStamp, onChange: toggleStamp } as const] : []),
          ...(settings.showStampOnReceipts ? [{ id: "stampPosition", label: isAR ? "الختم فوق المحاسب" : "Stamp Over Accountant", checked: stampOverAccountant, onChange: toggleStampPosition } as const] : []),
          { id: "accountantSignature", label: isAR ? "توقيع المحاسب" : "Accountant Signature", checked: showAccountantSignature, onChange: setShowAccountantSignature, disabled: !(settings.showAccountantSignature && settings.accountantSignatureBase64) },
          { id: "receiverSignature", label: isAR ? "توقيع المستلم" : "Receiver Signature", checked: showReceiverSignature, onChange: setShowReceiverSignature, disabled: !(settings.showReceiverSignature && receiverSignature) },
        ]} />
        {logo.controls}
        {stamp.enabled && settings.showStampOnReceipts && showStamp && <PrintStampSizeCounter isAR={isAR} offset={stamp.offset} />}
        </div>
        </>
      }
    >
        <main className="receipt-print-content">
        {settings.showWatermark && (!brandingAccess.watermark || showWatermark) && (
          <div
            className="absolute left-0 right-0 top-40 h-1/2 flex flex-col items-center justify-center pointer-events-none select-none"
            style={{ opacity: 0.1, zIndex: 0 }}
            aria-hidden="true"
          >
            <img src={watermarkSrc} alt="" className="w-80 object-contain mb-4" />
            <div className="text-center leading-tight">
              <div className="text-5xl font-black text-blue-800" style={{ fontFamily: "'Cairo', sans-serif" }}>
                {settings.nameAr}
              </div>
              <div className="text-3xl font-black text-blue-800 mt-2">{settings.nameEn.split(" ").slice(0, 3).join(" ")}</div>
              <div className="text-2xl font-bold text-blue-800">{settings.subtitleEn}</div>
            </div>
          </div>
        )}

        {/* ══ LETTERHEAD / راس السند والشعار ════════════════════════════ */}

        <ReceiptPrintHeader receiptNumber={receiptNum} showLogo={!brandingAccess.logo || showLogo} logoProps={logo.logoProps} />
        <div className="hidden">
          <div className="flex items-center justify-between">
            <div className="text-right">
              <div className="text-sm font-black text-gray-900 leading-tight">
                {settings.nameAr}
                {/* {company.nameAr.split(" ").slice(0, 5).join(" ")} */}
              </div>
              <div className="text-xs font-bold text-gray-700">{settings.subtitleAr}</div>
              {/* <div className="text-[10px] text-gray-500 mt-0.5">{settings.nameEn}</div> */}
              <div className="text-[10px] text-gray-500">{settings.taglineAr}</div>
              <div className="text-[10px] text-gray-500 mt-0.5">{printEmail}</div>
            </div>

            <div className="flex flex-col items-center gap-0.5 relative top-1">
              {(!brandingAccess.logo || showLogo) && <img src={logoSrc} data-ledger-print-asset="logo" onError={() => reportLedgerHealth("print-logo", "print")} alt={settings.nameAr} className="h-10 w-auto object-contain" />}
              <div className="text-center">
                <div className="font-black text-gray-900 text-base leading-tight">سند قبض</div>
                <div className="text-gray-400 text-[10px] font-normal">RECEIPT VOUCHER</div>
              </div>
            </div>

            <div className="text-left">
              <div className="text-sm font-black text-gray-900 leading-tight">
                {settings.nameEn.toUpperCase()}
                {/* {settings.nameEn.split(" ").slice(0, 3).join(" ").toUpperCase()} */}
              </div>
              <div className="text-xs font-bold text-gray-700">{settings.subtitleEn}</div>
              {/* <div className="text-[10px] text-gray-500 mt-0.5">{printEmail}</div> */}
              <div className="text-[10px] text-gray-500">{settings.taglineEn}</div>
              <div className="text-[10px] text-gray-500">
                Tel: {printPhone} · {settings.address}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between mt-1 pt-1 border-t border-gray-200">
            <div className="text-right">
              <span className="text-xs font-bold text-gray-500">رقم السند / No: </span>
              <span className="font-mono text-blue-800 font-bold text-sm">{receiptNum}</span>
            </div>

            <Barcode
              value={receiptNum}
              format="CODE128"
              width={1.1}
              height={22}
              fontSize={7}
              margin={0}
              displayValue={false}
            />
          </div>
        </div>

        <div className="border-b border-gray-400 px-5 py-1.5" style={{ position: "relative", zIndex: 1 }}>
          <table className="w-full text-xs border-collapse border border-gray-300">
            <tbody>
              <tr className="border-b border-gray-200">
                <td className="px-3 py-1.5 font-bold text-gray-700 text-right bg-gray-50 w-32 border-l border-gray-200">
                  العميل
                </td>
                <td className="px-3 py-1.5 font-semibold text-gray-900 text-center border-l border-gray-200">
                  {receiptPartyName(receipt, clients ?? [], partyColumn)}
                </td>
                <td className="px-3 py-1.5 font-bold text-gray-400 text-left bg-gray-50 w-32 tracking-wide">
                  Customer
                </td>
              </tr>

              <tr className="border-b border-gray-200">
                <td className="px-3 py-1.5 font-bold text-gray-700 text-right bg-gray-50 border-l border-gray-200">
                  طريقة الدفع
                </td>
                <td className="px-3 py-1.5 font-semibold text-gray-900 text-center border-l border-gray-200">
                  {PAYMENT_METHOD_LABELS[receipt.paymentMethod] ?? receipt.paymentMethod}
                </td>
                <td className="px-3 py-1.5 font-bold text-gray-400 text-left bg-gray-50 tracking-wide">
                  Payment Method
                </td>
              </tr>

              <tr className="border-b border-gray-200">
                <td className="px-3 py-1.5 font-bold text-gray-700 text-right bg-gray-50 border-l border-gray-200">
                  {invoiceNumbers.length > 1 ? "أرقام الفواتير" : "رقم الفاتورة"}
                </td>
                <td className="px-3 py-1.5 font-semibold text-gray-900 text-center font-mono border-l border-gray-200">
                  {invoiceNumbers.length > 0
                    ? invoiceNumbers.map((number, index) => (
                        <bdi key={number} className="mx-1 inline-block whitespace-nowrap leading-relaxed">
                          {number}{index < invoiceNumbers.length - 1 ? "،" : ""}
                        </bdi>
                      ))
                    : "—"}
                </td>
                <td className="px-3 py-1.5 font-bold text-gray-400 text-left bg-gray-50 tracking-wide">
                  {invoiceNumbers.length > 1 ? "Invoice Nos." : "Invoice No."}
                </td>
              </tr>

              <tr>
                <td className="px-3 py-1.5 font-bold text-gray-700 text-right bg-gray-50 border-l border-gray-200">
                  التاريخ
                </td>
                <td className="px-3 py-1.5 font-semibold text-gray-900 text-center border-l border-gray-200">
                  <bdi dir="ltr">{formatPrintDate(cheque?.cleared||cheque?.returned||cheque?.deposited||cheque?.received||receipt.receiptDate)}</bdi>
                </td>
                <td className="px-3 py-1.5 font-bold text-gray-400 text-left bg-gray-50 tracking-wide">
                  Date
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div className="px-5 py-1.5" style={{ position: "relative", zIndex: 1 }}>
          <table className="w-full text-sm border-collapse border border-gray-700">
            <thead>
              <tr className="border-b-2 border-gray-700 bg-gray-100">
                <th className="text-right py-1.5 px-3 font-bold text-gray-700">البيان / Description</th>
                <th className="text-left py-1.5 px-3 font-bold text-gray-700 w-36 border-r border-gray-700" dir="ltr">
                  {currencySymbol}
                </th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-dashed border-gray-300">
                <td className="py-2.5 px-3 text-right" dir="rtl">
                  <span className="font-medium text-gray-800">
                    {cheque?(receipt.notes||"استلام شيك"):receipt.notes || `استلام مبلغ${receipt.invoiceNumber ? ` مقابل ${receipt.invoiceNumber}` : ""}`}
                  </span>
                </td>
                <td className="py-2.5 px-3 text-left font-mono font-bold text-gray-800 border-r border-gray-300" dir="ltr">
                  {formatNumber(receipt.amount, 2, lang)}
                </td>
              </tr>
            </tbody>
          </table>

          {cheque&&<div dir="rtl" className="my-1 border border-gray-300 rounded px-2 py-1 text-xs text-gray-900 break-inside-avoid">
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {showChequeStatus&&<strong>{isAR?"حالة السند":"Receipt status"} · {chequeLabel}</strong>}
              <span>رقم الشيك <bdi>{cheque.serial}</bdi></span>
              <span>البنك <bdi>{cheque.bank}</bdi></span>
              {cheque.received && (cheque.deposited || cheque.returned || cheque.cleared) && <span>{isAR?"الاستلام":"Received"} <bdi dir="ltr">{formatPrintDate(cheque.received)}</bdi></span>}
              <span>الاستحقاق <bdi dir="ltr">{formatPrintDate(cheque.due)}</bdi></span>
              {cheque.deposited&&<span>الإيداع <bdi dir="ltr">{formatPrintDate(cheque.deposited)}</bdi></span>}
              {cheque.cleared&&<span>التحصيل <bdi dir="ltr">{formatPrintDate(cheque.cleared)}</bdi></span>}
              {cheque.returned&&<strong>تاريخ الارتجاع <bdi dir="ltr">{formatPrintDate(cheque.returned)}</bdi></strong>}
            </div>
            {conditional&&showChequeClause&&<p className="mt-1 text-center font-semibold">تم استلام الشيك المذكور أعلاه، ويعتبر السداد نهائيًا بعد تحصيل قيمته من البنك.</p>}
          </div>}
          <div className="flex justify-between items-center border-t-2 border-double border-gray-700 pt-1.5 mt-0">
            <span className="font-black text-sm text-gray-800">Grand Total / الإجمالي الكلي</span>
            <span className="font-black font-mono text-lg text-gray-900">
              {formatNumber(receipt.amount, 2, lang)} {currencySymbol}
            </span>
          </div>

          <div className="border border-gray-300 bg-gray-50 rounded px-3 py-1.5 mt-2">
            <div className="text-xs text-right font-bold leading-snug" dir="rtl">
              <span className="text-gray-500">المبلغ الأجمالي: </span>
              <span className="text-gray-800">{amountWords}</span>
            </div>
            <div className="text-xs text-left font-bold leading-snug border-t border-gray-200 mt-1 pt-1" dir="ltr">
              <span className="text-gray-500">Amount Total: </span>
              <span className="text-gray-800">{amountWordsEn}</span>
            </div>
          </div>
        </div>

        </main>

        <div className="print-footer">
          <div className="receipt-signature-stamp-area print-signature-stamp-area relative grid grid-cols-2 gap-8 px-10 pb-3 pt-1 " style={{ zIndex: 3 }}>
            <div className="text-center">
              <div className="h-12 border-b border-gray-300" />
              <p className="text-xs text-gray-500 mt-1 font-bold">توقيع المستلم</p>
              <p className="text-xs text-gray-400">Receiver Signature</p>
            </div>

            <div className="text-center">
              <div className="h-12 border-b border-gray-300" />
              <p className="text-xs text-gray-500 mt-1 font-bold">توقيع المحاسب</p>
              <p className="text-xs text-gray-400">Accountant Signature</p>
            </div>

              {!isClient && showReceiverSignature &&
                settings.showReceiverSignature &&
                receiverSignature && (
                  <>
                    {/* التوقيع */}
                    <img
                      src={receiverSignature}
                      alt="Receiver Signature"
                      className="absolute bottom-10 right-[9%] h-20 w-auto object-contain bg-transparent pointer-events-none"
                      style={{ zIndex: 3, opacity: 1, mixBlendMode: "multiply",background: "transparent", }}
                    />

                    {/* اسم المستلم بجانب التوقيع */}
                    <span
                      className="absolute text-xs font-semibold text-gray-700"
                      style={{
                        bottom: "20px",
                        right: "calc(12% - 70px)", // بجانب التوقيع
                        width: "120px",
                        textAlign: "center"
                      }}
                    >
                      {(user as any)?.displayNameAr || (user as any)?.displayName || (user as any)?.username || ""}
                    </span>
                  </>
                )}

            {!isClient && showAccountantSignature && settings.showAccountantSignature && settings.accountantSignatureBase64 && (
              <img
                src={settings.accountantSignatureBase64}
                alt="Accountant Signature"
                className="absolute bottom-10 left-[12%] h-20 w-auto object-contain pointer-events-none"
                style={{ zIndex: 3, opacity: 1, mixBlendMode: "multiply",background: "transparent", }}
              />
            )}

            {settings.showStampOnReceipts && showStamp && (
              <div
                className="absolute inset-0 pointer-events-none"
                style={{ zIndex: 50 }}
              >
                <img
                  {...stamp.props}
                  src={stampSrc} data-ledger-print-asset="stamp" onError={() => reportLedgerHealth("print-stamp", "print")}
                  alt="الختم الرسمي"
                  className="absolute w-auto object-contain select-none"
                  style={{
                    height: stamp.size,
                    maxWidth: stamp.size * 200 / 150,
                    pointerEvents: stamp.props.title ? "auto" : undefined,
                    opacity: 0.95,
                    bottom: "-8px",
                    left: stampOverAccountant ? "22%" : "50%",
                    transform: stampOverAccountant
                      ? "translateX(-50%) rotate(-8deg)"
                      : "translateX(-50%) rotate(-8deg)",
                    mixBlendMode: "multiply",
                  }}
                />
              </div>
            )}
            </div>
          {settings.footerText && (
            <div className="px-6 py-1 text-center text-xs text-gray-500 whitespace-pre-line">{settings.footerText}</div>
          )}
        </div>
    </A4PrintShell>
  );
};



