type StatementInvoice = {
  id: number;
  total: number;
  subtotal?: number;
  taxAmount?: number;
  advancePayment?: number;
  status: string;
};

type StatementReceipt = {
  invoiceId?: number | null;
  amount: number;
  status?: string;
  receiptDate: string;
  allocations?: { invoiceId: number; amount: number }[];
};

export function statementReceiptTotals(
  invoices: StatementInvoice[], receipts: StatementReceipt[],
  from: string, to: string, filterByInvoice: boolean,
) {
  const ids = new Set(invoices.map(invoice => invoice.id));
  const cents = (value: number) => Math.round(value * 100);
  const due = invoices.reduce((sum, invoice) => {
    if (invoice.status === "cancelled") return sum;
    const gross = Number(invoice.subtotal ?? 0) + Number(invoice.taxAmount ?? 0);
    return sum + cents(gross > 0 ? gross : Number(invoice.total) + Number(invoice.advancePayment ?? 0));
  }, 0);
  const advances = invoices.reduce((sum, invoice) => sum + cents(Number(invoice.advancePayment ?? 0)), 0);
  const received = receipts.reduce((sum, receipt) => {
    const date = String(receipt.receiptDate).slice(0, 10);
    if (receipt.status !== "issued" || (from && date < from) || (to && date > to)) return sum;
    if (receipt.invoiceId != null) return ids.has(receipt.invoiceId) ? sum + cents(receipt.amount) : sum;
    if (!filterByInvoice) return sum + cents(receipt.amount);
    return sum + (receipt.allocations ?? []).reduce((part, line) =>
      ids.has(line.invoiceId) ? part + cents(line.amount) : part, 0);
  }, 0);
  const paid = advances + received;
  return { totalInvoiced: due / 100, totalPaid: paid / 100, balance: (due - paid) / 100 };
}
