export const invoiceReferenceLabels = {
  invoiceNumber: { ar: "رقم الفاتورة", en: "Invoice No." },
  shipmentRef: { ar: "رقم البيان", en: "Declaration No." },
  billOfLading: { ar: "رقم البوليصة", en: "Bill of Lading No." },
} as const;

export type InvoiceReference = keyof typeof invoiceReferenceLabels;

const storageKey = "ledger-client-invoice-reference";

export function readInvoiceReference(value: string | null): InvoiceReference {
  if (value === "shipmentRef" || value === "billOfLading") return value;
  return "invoiceNumber";
}

export function getClientInvoiceReference(): InvoiceReference {
  try { return readInvoiceReference(localStorage.getItem(storageKey)); }
  catch { return "invoiceNumber"; }
}

export function saveClientInvoiceReference(value: InvoiceReference) {
  try { localStorage.setItem(storageKey, value); } catch {}
}

type InvoiceReferences = Partial<Record<InvoiceReference, string | null>>;

export function getInvoiceReferenceValue(invoice: InvoiceReferences & { invoiceNo?: string }, reference: InvoiceReference) {
  return invoice[reference]?.trim() || (reference === "invoiceNumber" ? invoice.invoiceNo : "") || "";
}

export function getLedgerReferenceValue(
  row: InvoiceReferences & { referenceNumber?: string | null; entryType?: string },
  reference: InvoiceReference,
) {
  if (row.entryType === "invoice" || row.entryType === "advance_payment") {
    return reference === "invoiceNumber" ? row.referenceNumber || "" : getInvoiceReferenceValue(row, reference);
  }
  return row.referenceNumber || "";
}
