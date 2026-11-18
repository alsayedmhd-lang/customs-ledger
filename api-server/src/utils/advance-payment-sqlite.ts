import {
  planAdvancePaymentAllocation,
  type AllocationPriority,
  type InvoiceForAllocation,
} from "./advance-payment-allocation";

type Statement = {
  get(...parameters: any[]): unknown;
  all(...parameters: any[]): unknown[];
  run(...parameters: any[]): { changes: number; lastInsertRowid: number | bigint };
};

type LedgerDatabase = {
  readonly inTransaction?: boolean;
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
  transaction<T>(callback: () => T): { immediate(): T };
};

type AdvanceRequest = {
  requestId: string;
  invoiceId: number;
  clientId: number;
  amountCents: number;
  priority: AllocationPriority;
  receiptDate: string;
  paymentMethod: "cash" | "transfer" | "check";
  userId: number;
  importerExporterName?: string | null;
};

type Snapshot = {
  sourceAdvanceCents: number;
  creditRows: {
    id: number;
    invoiceId: number;
    clientId: number;
    amountCents: number;
    entryDate: string;
  }[];
};

type Plan = Extract<ReturnType<typeof planAdvancePaymentAllocation>, { ok: true }>["plan"];

function cents(value: number): number {
  return Math.round(Number((Number(value ?? 0) * 100).toFixed(6)));
}

const initializedDatabases = new WeakSet<LedgerDatabase>();

export function ensureAdvanceAllocationTables(db: LedgerDatabase): void {
  if (initializedDatabases.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS advance_receipt_conversions (
      request_id TEXT PRIMARY KEY,
      source_invoice_id INTEGER NOT NULL,
      receipt_id INTEGER NOT NULL UNIQUE,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      customer_credit_cents INTEGER NOT NULL CHECK (customer_credit_cents >= 0),
      prior_ledger_id INTEGER UNIQUE,
      payment_method TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      importer_exporter_name TEXT
    );
    CREATE TABLE IF NOT EXISTS advance_receipt_allocations (
      receipt_id INTEGER NOT NULL,
      invoice_id INTEGER NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      PRIMARY KEY (receipt_id, invoice_id)
    );
    CREATE INDEX IF NOT EXISTS advance_receipt_allocations_by_invoice
      ON advance_receipt_allocations(invoice_id);
  `);
  const columns = db.prepare("PRAGMA table_info(advance_receipt_conversions)").all() as { name: string }[];
  if (!columns.some((column) => column.name === "importer_exporter_name")) {
    db.exec("ALTER TABLE advance_receipt_conversions ADD COLUMN importer_exporter_name TEXT");
  }
  if (!db.inTransaction) initializedDatabases.add(db);
}

function readSnapshot(db: LedgerDatabase, invoiceId: number): Snapshot {
  const invoice = db.prepare("SELECT advance_payment FROM invoices WHERE id = ? AND deleted_at IS NULL")
    .get(invoiceId) as { advance_payment: number } | undefined;
  const creditRows = db.prepare(`
    SELECT id, invoice_id AS invoiceId, client_id AS clientId,
      ROUND(credit * 100) AS amountCents, entry_date AS entryDate
    FROM customer_ledger
    WHERE invoice_id = ? AND entry_type = 'advance_payment' AND receipt_id IS NULL
  `).all(invoiceId) as Snapshot["creditRows"];
  return { sourceAdvanceCents: cents(invoice?.advance_payment ?? 0), creditRows };
}

export function listAdvanceImporters(db: LedgerDatabase, clientId: number, currentName = ""): string[] {
  const rows = db.prepare(`
    SELECT DISTINCT TRIM(importer_exporter_name) AS name FROM invoices
    WHERE client_id = ? AND deleted_at IS NULL AND status <> 'cancelled'
      AND TRIM(COALESCE(importer_exporter_name, '')) <> ''
    ORDER BY name COLLATE NOCASE, name
  `).all(clientId) as { name: string }[];
  const names = new Map<string, string>();
  for (const name of [...rows.map((row) => row.name), currentName.trim()]) {
    const key = name.toLowerCase();
    if (name && !names.has(key)) names.set(key, name);
  }
  return [...names.values()];
}

export function readAdvanceReceiptImporter(db: LedgerDatabase, receiptId: number, clientId: number): string | null {
  ensureAdvanceAllocationTables(db);
  const row = db.prepare("SELECT importer_exporter_name AS name FROM advance_receipt_conversions WHERE receipt_id = ?")
    .get(receiptId) as { name: string | null } | undefined;
  if (!row) return null;
  if (row.name) return row.name;
  const names = listAdvanceImporters(db, clientId);
  return names.length === 1 ? names[0] : null;
}

export function hasManagedAdvanceAllocation(db: LedgerDatabase, kind: "invoice" | "receipt", id: number): boolean {
  ensureAdvanceAllocationTables(db);
  if (kind === "receipt") {
    return Boolean(db.prepare("SELECT 1 FROM advance_receipt_conversions WHERE receipt_id = ?").get(id));
  }
  return readAllocatedReceiptCents(db, id) > 0;
}

export function readReceiptAllocations(db: LedgerDatabase, receiptId: number): { invoiceId: number; amount: number }[] {
  ensureAdvanceAllocationTables(db);
  return db.prepare(`
    SELECT invoice_id AS invoiceId, amount_cents / 100.0 AS amount
    FROM advance_receipt_allocations WHERE receipt_id = ? ORDER BY invoice_id
  `).all(receiptId) as { invoiceId: number; amount: number }[];
}

export function readReceiptAllocationDetails(db: LedgerDatabase, receiptId: number) {
  const allocations = readReceiptAllocations(db, receiptId);
  const readInvoice = db.prepare(`
    SELECT i.invoice_number AS invoiceNumber,
      CASE WHEN COALESCE(i.subtotal, 0) + COALESCE(i.tax_amount, 0) > 0
        THEN COALESCE(i.subtotal, 0) + COALESCE(i.tax_amount, 0)
        ELSE COALESCE(i.total, 0) + COALESCE(i.advance_payment, 0) END AS total,
      COALESCE(i.advance_payment, 0) + COALESCE((
        SELECT SUM(r.amount) FROM receipts r
        WHERE r.invoice_id = i.id AND r.status = 'issued' AND r.deleted_at IS NULL
      ), 0) AS paidDirectly
    FROM invoices i WHERE i.id = ? AND i.deleted_at IS NULL
  `);
  return allocations.flatMap((allocation) => {
    const invoice = readInvoice.get(allocation.invoiceId) as { invoiceNumber: string; total: number; paidDirectly: number } | undefined;
    if (!invoice) return [];
    const otherAllocations = readAllocatedReceiptCents(db, allocation.invoiceId) - cents(allocation.amount);
    return [{
      ...allocation,
      invoiceNumber: invoice.invoiceNumber,
      remainingAfterReversal: Math.max(0, cents(invoice.total) - cents(invoice.paidDirectly) - otherAllocations) / 100,
    }];
  });
}

export function readAllocatedReceiptCents(db: LedgerDatabase, invoiceId: number): number {
  const row = db.prepare(`
    SELECT COALESCE(SUM(a.amount_cents), 0) AS paid
    FROM advance_receipt_allocations a
    JOIN receipts r ON r.id = a.receipt_id AND r.status = 'issued' AND r.deleted_at IS NULL
    WHERE a.invoice_id = ?
  `).get(invoiceId) as { paid: number };
  return row.paid;
}

function readCustomerInvoices(db: LedgerDatabase, clientId: number): InvoiceForAllocation[] {
  const rows = db.prepare(`
    SELECT i.id, i.invoice_number AS number, i.client_id AS clientId, i.issue_date AS issueDate,
      i.status, i.total, i.subtotal, i.tax_amount AS taxAmount, i.advance_payment AS advance,
      COALESCE((
        SELECT SUM(r.amount) FROM receipts r
        WHERE r.invoice_id = i.id AND r.status = 'issued' AND r.deleted_at IS NULL
      ), 0) AS linked,
      COALESCE((
        SELECT SUM(a.amount_cents) FROM advance_receipt_allocations a
        JOIN receipts r ON r.id = a.receipt_id AND r.status = 'issued' AND r.deleted_at IS NULL
        WHERE a.invoice_id = i.id
      ), 0) AS allocated
    FROM invoices i
    WHERE i.client_id = ? AND i.deleted_at IS NULL
  `).all(clientId) as (Pick<InvoiceForAllocation, "id" | "number" | "clientId" | "issueDate" | "status"> & {
    total: number;
    subtotal: number;
    taxAmount: number;
    advance: number;
    linked: number;
    allocated: number;
  })[];

  return rows.map((row) => {
    const gross = cents(Number(row.subtotal ?? 0) + Number(row.taxAmount ?? 0));
    return {
      id: row.id, number: row.number, clientId: row.clientId, issueDate: row.issueDate, status: row.status,
      totalCents: gross > 0 ? gross : cents(Number(row.total ?? 0) + Number(row.advance ?? 0)),
      advanceCents: cents(row.advance),
      linkedReceiptCents: cents(row.linked),
      allocatedReceiptCents: row.allocated,
    };
  });
}

function buildPlan(db: LedgerDatabase, request: AdvanceRequest, invoiceId: number, previous: Snapshot): Plan {
  const customerInvoices = readCustomerInvoices(db, request.clientId);
  const current = customerInvoices.find((invoice) => invoice.id === invoiceId);
  if (!current) throw new Error("ADVANCE_SOURCE_INVOICE_NOT_FOUND");

  // Historical credits can remain after an advance was redistributed manually.
  const source = previous.sourceAdvanceCents !== 0
    ? {
        kind: "historical" as const,
        storedAdvanceCents: previous.sourceAdvanceCents,
        advanceCredits: previous.creditRows,
        convertedReceiptId: null,
      }
    : { kind: "new" as const };
  const result = planAdvancePaymentAllocation({
    current: { ...current, advanceCents: previous.sourceAdvanceCents },
    customerInvoices,
    amountCents: request.amountCents,
    priority: request.priority,
    receiptDate: request.receiptDate,
    source,
  });
  if (!result.ok) throw new Error(result.code);
  return result.plan;
}

export type AdvancePreview = { requestId: string; paymentMethod: AdvanceRequest["paymentMethod"]; importerExporterName?: string | null; plan: Plan };

/** Use the proposed invoice values for preview, with rollback after calculation. */
export function previewAdvancePayment(
  db: LedgerDatabase,
  request: AdvanceRequest,
  saveInvoice: () => number,
): AdvancePreview {
  ensureAdvanceAllocationTables(db);
  let preview: AdvancePreview | undefined;
  const rollbackPreview = new Error("ROLLBACK_ADVANCE_PREVIEW");
  try {
    db.transaction(() => {
      const previous = readSnapshot(db, request.invoiceId);
      const invoiceId = saveInvoice();
      if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0 || (request.invoiceId !== 0 && request.invoiceId !== invoiceId)) {
        throw new Error("ADVANCE_INVOICE_ID_MISMATCH");
      }
      preview = { requestId: request.requestId, paymentMethod: request.paymentMethod, importerExporterName: request.importerExporterName ?? null, plan: buildPlan(db, request, invoiceId, previous) };
      throw rollbackPreview;
    }).immediate();
  } catch (error) {
    if (error !== rollbackPreview) throw error;
  }
  if (!preview) throw new Error("ADVANCE_PREVIEW_FAILED");
  return preview;
}

type ConversionRecord = {
  source_invoice_id: number;
  receipt_id: number;
  amount_cents: number;
  plan_json: string;
  importer_exporter_name: string | null;
  payment_method: string;
};

type AdvanceCommitHooks = {
  saveInvoice: () => number;
  nextReceiptNumber: (receiptYear: number) => string;
  onCommitWrites: (change: {
    receiptId: number;
    invoiceIds: number[];
    ledgerId: number;
    replacedLedgerId: number | null;
  }) => void;
};

/**
 * All hooks run synchronously inside SQLite's immediate transaction.
 * saveInvoice must write the proposed invoice and items with advance_payment=0.
 * onCommitWrites is for local audit/sync queue writes only, never network I/O.
 */
export function commitAdvancePayment(
  db: LedgerDatabase,
  request: AdvanceRequest,
  confirmed: AdvancePreview,
  hooks: AdvanceCommitHooks,
) {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(request.requestId) ||
    confirmed.requestId !== request.requestId || confirmed.paymentMethod !== request.paymentMethod ||
    (confirmed.importerExporterName ?? null) !== (request.importerExporterName ?? null) ||
    !["cash", "transfer", "check"].includes(request.paymentMethod)
  ) throw new Error("INVALID_ADVANCE_REQUEST");

  ensureAdvanceAllocationTables(db);
  return db.transaction(() => {
    const existing = db.prepare("SELECT * FROM advance_receipt_conversions WHERE request_id = ?")
      .get(request.requestId) as ConversionRecord | undefined;
    if (existing) {
      const previousPlan = JSON.parse(existing.plan_json) as Plan;
      if (
        previousPlan.receipt.clientId !== request.clientId ||
        existing.amount_cents !== request.amountCents || existing.payment_method !== request.paymentMethod ||
        existing.importer_exporter_name !== (request.importerExporterName ?? null) ||
        (request.invoiceId !== 0 && existing.source_invoice_id !== request.invoiceId) ||
        existing.plan_json !== JSON.stringify(confirmed.plan)
      ) throw new Error("ADVANCE_REQUEST_ID_REUSED");

      return { invoiceId: existing.source_invoice_id, receiptId: existing.receipt_id, plan: previousPlan };
    }

    const previous = readSnapshot(db, request.invoiceId);
    const invoiceId = hooks.saveInvoice();
    if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0 || (request.invoiceId !== 0 && request.invoiceId !== invoiceId)) {
      throw new Error("ADVANCE_INVOICE_ID_MISMATCH");
    }
    if (readSnapshot(db, invoiceId).sourceAdvanceCents !== 0) {
      throw new Error("ADVANCE_MUST_BE_ZERO_BEFORE_ALLOCATION");
    }
    const plan = buildPlan(db, request, invoiceId, previous);
    const planJson = JSON.stringify(plan);
    if (planJson !== JSON.stringify(confirmed.plan)) throw new Error("ADVANCE_PREVIEW_CHANGED");

    const amount = plan.receipt.amountCents / 100;
    const now = Date.now();
    const number = hooks.nextReceiptNumber(Number(plan.receipt.date.slice(0, 4)));
    const receiptId = Number(db.prepare(`
      INSERT INTO receipts
        (receipt_number, client_id, invoice_id, amount, payment_method, status, receipt_date, created_by, created_at)
      VALUES (?, ?, NULL, ?, ?, 'issued', ?, ?, ?)
    `).run(number, request.clientId, amount, request.paymentMethod, plan.receipt.date, request.userId, now).lastInsertRowid);

    let ledgerId: number;
    if (plan.advanceCreditToReplaceId !== null) {
      ledgerId = plan.advanceCreditToReplaceId;
      const result = db.prepare(`
        UPDATE customer_ledger
        SET invoice_id = NULL, receipt_id = ?, entry_type = 'receipt', reference_type = 'receipt',
          reference_number = ?, description_ar = ?, description_en = ?, debit = 0, credit = ?, balance_impact = ?
        WHERE id = ? AND client_id = ? AND invoice_id = ? AND entry_type = 'advance_payment' AND receipt_id IS NULL
      `).run(receiptId, number, `سند قبض رقم ${number}`, `Receipt ${number}`, amount, -amount,
        ledgerId, request.clientId, invoiceId);
      if (result.changes !== 1) throw new Error("ADVANCE_LEDGER_CREDIT_CHANGED");
    } else {
      ledgerId = Number(db.prepare(`
        INSERT INTO customer_ledger
          (client_id, invoice_id, receipt_id, entry_date, entry_type, description_ar, description_en,
           reference_type, reference_number, debit, credit, balance_impact, created_by)
        VALUES (?, NULL, ?, ?, 'receipt', ?, ?, 'receipt', ?, 0, ?, ?, ?)
      `).run(request.clientId, receiptId, plan.receipt.date, `سند قبض رقم ${number}`, `Receipt ${number}`,
        number, amount, -amount, request.userId).lastInsertRowid);
    }

    db.prepare(`
      INSERT INTO advance_receipt_conversions
        (request_id, source_invoice_id, receipt_id, amount_cents, customer_credit_cents, prior_ledger_id, payment_method, plan_json, importer_exporter_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(request.requestId, invoiceId, receiptId, plan.receipt.amountCents,
      plan.customerCreditCents, plan.advanceCreditToReplaceId, request.paymentMethod, planJson, request.importerExporterName ?? null);

    const writeAllocation = db.prepare(`
      INSERT INTO advance_receipt_allocations (receipt_id, invoice_id, amount_cents) VALUES (?, ?, ?)
    `);
    const writeStatus = db.prepare("UPDATE invoices SET status = ?, updated_at = ? WHERE id = ?");
    for (const line of plan.allocations) {
      writeAllocation.run(receiptId, line.invoiceId, line.allocatedCents);
      if (line.invoiceId !== invoiceId) writeStatus.run(line.statusAfter, now, line.invoiceId);
    }
    writeStatus.run(plan.currentStatusAfter, now, invoiceId);

    hooks.onCommitWrites({
      receiptId,
      invoiceIds: [invoiceId, ...plan.allocations.filter((line) => line.invoiceId !== invoiceId).map((line) => line.invoiceId)],
      ledgerId,
      replacedLedgerId: plan.advanceCreditToReplaceId,
    });
    return { invoiceId, receiptId, plan };
  }).immediate();
}
