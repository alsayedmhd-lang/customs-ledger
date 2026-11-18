export type AllocationPriority = "current-first" | "oldest-first";

export type InvoiceForAllocation = {
  id: number;
  number: string;
  clientId: number;
  issueDate: string;
  status: "draft" | "issued" | "paid" | "cancelled";
  totalCents: number;
  advanceCents: number;
  linkedReceiptCents: number;
  allocatedReceiptCents: number;
};

type AdvanceCredit = {
  id: number;
  invoiceId: number;
  clientId: number;
  amountCents: number;
  entryDate: string;
};

type AllocationInput = {
  current: InvoiceForAllocation;
  customerInvoices: readonly InvoiceForAllocation[];
  amountCents: number;
  priority: AllocationPriority;
  receiptDate: string;
  source:
    | { kind: "new" }
    | {
        kind: "historical";
        storedAdvanceCents: number;
        advanceCredits: readonly AdvanceCredit[];
        convertedReceiptId: number | null;
      };
};

type AllocationLine = {
  invoiceId: number;
  invoiceNumber: string;
  remainingBeforeCents: number;
  allocatedCents: number;
  remainingAfterCents: number;
  statusAfter: "issued" | "paid";
};

type AllocationPlan = {
  receipt: {
    clientId: number;
    invoiceId: null;
    amountCents: number;
    date: string;
  };
  advanceCreditToReplaceId: number | null;
  sourceInvoiceAdvanceAfterCents: 0;
  allocations: AllocationLine[];
  currentStatusAfter: "issued" | "paid";
  currentRemainingAfterCents: number;
  customerCreditCents: number;
};

export type AllocationResult =
  | { ok: true; plan: AllocationPlan }
  | {
      ok: false;
      code:
        | "INVALID_INPUT"
        | "NOT_AN_EXCESS_ADVANCE"
        | "ALREADY_CONVERTED"
        | "HISTORICAL_ADVANCE_NEEDS_REVIEW"
        | "CURRENT_INVOICE_OVERPAID";
    };

function validCents(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const time = Date.parse(date);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date;
}

function validInvoice(invoice: InvoiceForAllocation): boolean {
  return Number.isSafeInteger(invoice.id) && invoice.id > 0 &&
    validDate(invoice.issueDate) &&
    [
      invoice.totalCents,
      invoice.advanceCents,
      invoice.linkedReceiptCents,
      invoice.allocatedReceiptCents,
    ].every(validCents) &&
    Number.isSafeInteger(invoice.advanceCents + invoice.linkedReceiptCents + invoice.allocatedReceiptCents);
}

function compareInvoiceOrder(a: InvoiceForAllocation, b: InvoiceForAllocation): number {
  if (a.issueDate !== b.issueDate) return a.issueDate < b.issueDate ? -1 : 1;
  return a.id - b.id;
}

function outstanding(invoice: InvoiceForAllocation, advanceCents: number): number {
  return invoice.totalCents - advanceCents - invoice.linkedReceiptCents - invoice.allocatedReceiptCents;
}

/**
 * Calculates a preview using integer minor units. Before committing, rebuild
 * the plan from a fresh SQLite snapshot inside the write transaction.
 * A historical source requires the exact old advance credit to replace.
 */
export function planAdvancePaymentAllocation(input: AllocationInput): AllocationResult {
  const { current, source, amountCents, priority } = input;
  if (
    !validInvoice(current) || !Number.isSafeInteger(current.clientId) || current.clientId <= 0 ||
    current.status === "cancelled" || !validCents(amountCents) || !validDate(input.receiptDate) ||
    (priority !== "current-first" && priority !== "oldest-first")
  ) {
    return { ok: false, code: "INVALID_INPUT" };
  }
  if (source.kind === "historical" && source.convertedReceiptId !== null) {
    return { ok: false, code: "ALREADY_CONVERTED" };
  }
  if (amountCents <= current.totalCents) {
    return { ok: false, code: "NOT_AN_EXCESS_ADVANCE" };
  }

  let advanceCreditToReplaceId: number | null = null;
  let receiptDate = input.receiptDate;
  if (source.kind === "historical") {
    const [credit] = source.advanceCredits;
    if (
      source.storedAdvanceCents !== amountCents || current.advanceCents !== amountCents ||
      source.advanceCredits.length !== 1 || !credit || credit.amountCents !== amountCents ||
      credit.invoiceId !== current.id || credit.clientId !== current.clientId ||
      !Number.isSafeInteger(credit.id) || credit.id <= 0 || !validDate(credit.entryDate)
    ) {
      return { ok: false, code: "HISTORICAL_ADVANCE_NEEDS_REVIEW" };
    }
    advanceCreditToReplaceId = credit.id;
    receiptDate = credit.entryDate;
  } else if (current.advanceCents !== 0) {
    return { ok: false, code: "HISTORICAL_ADVANCE_NEEDS_REVIEW" };
  }

  const currentOutstanding = outstanding(current, 0);
  if (currentOutstanding < 0) return { ok: false, code: "CURRENT_INVOICE_OVERPAID" };

  const older = input.customerInvoices.filter((invoice) =>
    invoice.clientId === current.clientId &&
    invoice.id !== current.id &&
    invoice.status === "issued" &&
    compareInvoiceOrder(invoice, current) < 0,
  );
  if (older.some((invoice) => !validInvoice(invoice)) || new Set(older.map(({ id }) => id)).size !== older.length) {
    return { ok: false, code: "INVALID_INPUT" };
  }
  older.sort(compareInvoiceOrder);
  const ordered = priority === "current-first" ? [current, ...older] : [...older, current];
  let unallocatedCents = amountCents;
  let currentRemainingAfterCents = currentOutstanding;
  const allocations: AllocationLine[] = [];
  for (const invoice of ordered) {
    const isCurrent = invoice.id === current.id;
    const remainingBeforeCents = isCurrent ? currentOutstanding : outstanding(invoice, invoice.advanceCents);
    if (remainingBeforeCents <= 0 || unallocatedCents === 0) continue;
    const allocatedCents = Math.min(unallocatedCents, remainingBeforeCents);
    const remainingAfterCents = remainingBeforeCents - allocatedCents;
    allocations.push({
      invoiceId: invoice.id,
      invoiceNumber: invoice.number,
      remainingBeforeCents,
      allocatedCents,
      remainingAfterCents,
      statusAfter: remainingAfterCents === 0 ? "paid" : "issued",
    });
    unallocatedCents -= allocatedCents;
    if (isCurrent) currentRemainingAfterCents = remainingAfterCents;
  }

  return {
    ok: true,
    plan: {
      receipt: { clientId: current.clientId, invoiceId: null, amountCents, date: receiptDate },
      advanceCreditToReplaceId,
      sourceInvoiceAdvanceAfterCents: 0,
      allocations,
      currentStatusAfter: currentRemainingAfterCents === 0 ? "paid" : "issued",
      currentRemainingAfterCents,
      customerCreditCents: unallocatedCents,
    },
  };
}
