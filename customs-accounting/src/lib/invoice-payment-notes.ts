import { formatCurrency, formatDate, formatPrintDate } from "@/lib/utils";

type PrintAdvancePayment = {
  amount: number;
  date: string | null;
  receiptNumber: string | null;
};

type InvoicePrintAdvancePayments = {
  direct: (PrintAdvancePayment & { receiptId?: number | null }) | null;
  remaining?: number;
  receiptPaid?: number;
  wallet?: Array<{ id: number; receiptNumber: string; amount: number }>;
  receipts: Array<PrintAdvancePayment & {
    id?: number;
    appliedAmount?: number;
    customerCredit: number;
    isLinked: boolean;
    allocations: Array<{ invoiceNumber: string; amount: number }>;
  }>;
};

export async function fetchPrintAdvancePayments(invoiceId: number, signal: AbortSignal) {
  const token = sessionStorage.getItem("auth_token");
  const base = import.meta.env.VITE_API_BASE_URL ?? "";
  const response = await fetch(`${base}/api/invoices/${invoiceId}/print-advance-payments`, {
    signal,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!response.ok) throw new Error("Could not load invoice advance payments");
  return await response.json() as InvoicePrintAdvancePayments;
}

export function getInvoicePaymentNoteGroups(
  advancePayments: InvoicePrintAdvancePayments | undefined,
  lang: "ar" | "en",
  currencySymbol: string | undefined,
  forPrint = false,
) {
  const isAR = lang === "ar";
  const advanceNotes: string[][] = [];
  const formatAmount = (amount: number) => formatCurrency(amount, currencySymbol, lang);
  const dateIsolate = forPrint || !isAR ? "\u2066" : "\u2067";
  const paymentLine = (payment: PrintAdvancePayment, label = isAR ? "دفعة مقدّمة" : "Advance payment") => [
    `${label} — \u2068${formatAmount(payment.amount)}\u2069`,
    payment.date ? `${isAR ? "التاريخ" : "Date"} — ${dateIsolate}${forPrint ? formatPrintDate(payment.date) : formatDate(payment.date, lang)}\u2069` : "",
    payment.receiptNumber ? `${isAR ? "سند قبض" : "Receipt"} \u2066${payment.receiptNumber}\u2069` : "",
  ];

  if (advancePayments?.direct) advanceNotes.push(paymentLine(advancePayments.direct));
  for (const receipt of advancePayments?.receipts ?? []) {
    const label = receipt.isLinked
      ? (isAR ? "دفعة على الفاتورة" : "Invoice payment")
      : (isAR ? "دفعة موزّعة من رصيد العميل" : "Allocated customer payment");
    advanceNotes.push(paymentLine(receipt, label));
    for (const allocation of receipt.allocations) {
      advanceNotes.push([
        `${isAR ? "سُدّد للفاتورة" : "Applied to invoice"} ${allocation.invoiceNumber} — ${formatAmount(allocation.amount)}`,
      ]);
    }
    if (receipt.customerCredit > 0) {
      advanceNotes.push([`${isAR ? "رصيد متبقٍ للعميل" : "Remaining customer credit"} — ${formatAmount(receipt.customerCredit)}`]);
    }
  }
  if (advanceNotes.length && advancePayments?.remaining !== undefined) {
    advanceNotes.push([`${isAR ? "المتبقي على الفاتورة" : "Invoice balance due"} — ${formatAmount(advancePayments.remaining)}`]);
  }
  return advanceNotes;
}

export function formatInvoicePaymentNotes(
  ...args: Parameters<typeof getInvoicePaymentNoteGroups>
) {
  return getInvoicePaymentNoteGroups(...args).flat().filter(Boolean).join("\n");
}
