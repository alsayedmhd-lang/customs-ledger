import { randomUUID } from "node:crypto";
import { refreshAndQueueInvoicePaymentStatus } from "../utils/invoice-payment-state";
import { getLocalDb } from "../utils/local-db";
import { Router, type IRouter } from "express";

import { invoicesTable, invoiceItemsTable, clientsTable, usersTable, sqlite, receiptsTable, customerLedgerTableSqlite } from "@workspace/db";
import { invoiceAuditLogsTableSqlite } from "../../../lib/db/src/schema/invoices-sqlite";
import { eq, desc, isNull, and, like, isNotNull, sql, ne } from "drizzle-orm";
import { ensureSyncQueueTable } from "../utils/ensure-sync-queue-table";
import { hasManagedAdvanceAllocation,
  commitAdvancePayment, ensureAdvanceAllocationTables, previewAdvancePayment,
  listAdvanceImporters, readAllocatedReceiptCents, readReceiptAllocations, type AdvancePreview,
} from "../utils/advance-payment-sqlite";
import { internalConnectionEnabled } from "../utils/connection-state";
import { nextLocalReceiptNumber } from "../utils/receipt-sync-identity";
import type { Request, Response } from "express";
import { requireAuth } from "../middleware/auth";
import { enqueueSyncChange, enqueueSyncChangeInTransaction } from "../utils/sync-queue";
import { changeDocumentDeletion, ensureDocumentDeletionState } from "../utils/document-deletion-sync";

const router: IRouter = Router();

async function getClientScope(req: any) {
  if (req.user?.role !== "client") return null;
  const [user] = await getLocalDb()
    .select({ clientId: usersTable.clientId, clientViewPermissions: usersTable.clientViewPermissions })
    .from(usersTable)
    .where(eq(usersTable.id, req.user.userId))
    .limit(1);
  return user?.clientId ? { clientId: Number(user.clientId), permissions: user.clientViewPermissions as any } : { clientId: null, permissions: null };
}

function rejectClientWrite(req: any, res: any) {
  if (req.user?.role !== "client") return false;
  res.status(403).json({ error: "Client users have read-only access" });
  return true;
}

const invoiceDescriptionAr = (invoiceNumber: string) =>
  `\u0641\u0627\u062a\u0648\u0631\u0629 \u0631\u0642\u0645 ${invoiceNumber}`;
const advancePaymentDescriptionAr = (invoiceNumber: string) =>
  `\u062f\u0641\u0639\u0629 \u0645\u0642\u062f\u0645\u0629 \u0639\u0644\u0649 \u0641\u0627\u062a\u0648\u0631\u0629 \u0631\u0642\u0645 ${invoiceNumber}`;
const directClosingPaymentDescriptionAr =
  "\u0633\u062f\u0627\u062f \u0646\u0642\u062f\u064a \u0645\u0628\u0627\u0634\u0631 \u0639\u0646\u062f \u0625\u063a\u0644\u0627\u0642 \u0627\u0644\u0641\u0627\u062a\u0648\u0631\u0629";
const directClosingPaymentDescriptionEn =
  "Direct cash payment on invoice closing";

try {
  sqlite?.exec("DROP INDEX IF EXISTS receipts_invoice_id_unique_active;");
} catch {}

function activeInvoiceReceiptCondition(invoiceId: number) {
  return and(
    eq(receiptsTable.invoiceId, invoiceId),
    eq(receiptsTable.status, "issued"),
    isNull(receiptsTable.deletedAt),
  );
}

function getActiveInvoiceReceipts(invoiceId: number) {
  return getLocalDb()
    .select({
      id: receiptsTable.id,
      number: receiptsTable.receiptNumber,
      amount: receiptsTable.amount,
      date: receiptsTable.receiptDate,
    })
    .from(receiptsTable)
    .where(activeInvoiceReceiptCondition(invoiceId))
    .orderBy(receiptsTable.id)
    .all();
}

function invoiceReceiptTotal(receipts: ReturnType<typeof getActiveInvoiceReceipts>) {
  return Number(receipts.reduce((sum, receipt) => sum + Number(receipt.amount ?? 0), 0).toFixed(2));
}

function invoiceReceiptBalanceConflict(
  receipts: ReturnType<typeof getActiveInvoiceReceipts>,
  invoiceTotal: number,
  advancePayment: number,
  availableForReceipts: number,
) {
  const receivedAmount = invoiceReceiptTotal(receipts);
  return {
    code: "INVOICE_TOTAL_BELOW_RECEIPTS",
    error: "إجمالي الفاتورة المتاح للسندات أقل من المبلغ المقبوض.",
    errorEn: "The invoice amount available for receipts is below the amount received.",
    invoiceTotal,
    advancePayment,
    availableForReceipts,
    receivedAmount,
    receipts: receipts.map(({ id, number, amount, date }) => ({ id, number, amount: Number(amount), date })),
  };
}

function draftIssueDates(
  previous: {status?:string|null;issueDate?:string|null;dueDate?:string|null}|undefined,
  next: {status?:string|null;issueDate?:string|null;dueDate?:string|null},
  now = new Date()
) {
  if (next.status === "draft") return {dueDate:null};
  if (next.status !== "issued" && next.status !== "paid") return {};
  if (previous && previous.status !== "draft") return {};
  const today = now.toLocaleDateString("sv-SE-u-ca-iso8601-nu-latn", {timeZone:"Asia/Qatar"});
  const issueDate = previous ? today : next.issueDate?.slice(0,10) || today;
  const date = new Date(issueDate + "T00:00:00Z");
  if (!Number.isFinite(date.getTime())) throw new Error("Invalid invoice issue date");
  date.setUTCDate(date.getUTCDate()+7);
  const dueDate = !previous && next.dueDate ? next.dueDate : date.toISOString().slice(0,10);
  return {issueDate, dueDate};
}

function resolveInvoiceStatus(
  requestedStatus: string | undefined,
  paidAmount: number,
  invoiceTotal: number
) {
  if (requestedStatus === "cancelled" || requestedStatus === "draft") return requestedStatus;
  if (paidAmount >= invoiceTotal) return "paid";
  return requestedStatus === "paid" ? "issued" : requestedStatus ?? "draft";
}

function getOriginalInvoiceTotal(input: {
  subtotal?: unknown;
  taxAmount?: unknown;
  total?: unknown;
  advancePayment?: unknown;
}) {
  const subtotal = Number(input.subtotal ?? 0);
  const taxAmount = Number(input.taxAmount ?? 0);
  const grossTotal = subtotal + taxAmount;

  if (grossTotal > 0) return grossTotal;
  return Number(input.total ?? 0) + Number(input.advancePayment ?? 0);
}

async function generateInvoiceNumber(): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `INV-${year}-`;

  // Use MAX of existing invoice numbers for this year to avoid race conditions
    const [row] = await getLocalDb()
      .select({ maxNum: invoicesTable.invoiceNumber })
      .from(invoicesTable)
      .where(like(invoicesTable.invoiceNumber, `${prefix}%`))
      .orderBy(desc(invoicesTable.invoiceNumber))
      .limit(1);

  let nextSeq = 1;
  if (row?.maxNum) {
    const parts = row.maxNum.split("-");
    const lastSeq = parseInt(parts[parts.length - 1], 10);
    if (!isNaN(lastSeq)) nextSeq = lastSeq + 1;
  }

  return `${prefix}${String(nextSeq).padStart(4, "0")}`;
}

type ClosingPayment = {
  updateReceiptDate?: boolean;
  paymentMethod: "cash" | "transfer" | "check";
  notes: string;
  remainingCents: number;
  receiptId: number | null;
  expectedReceiptCents: number | null;
};

class ClosingPaymentError extends Error {
  constructor(readonly status: number, readonly ar: string, readonly en: string) {
    super(en);
  }
}

function closingPaymentConflict() {
  return new ClosingPaymentError(409, "تغيّر الرصيد أو السند. أعد فتح نافذة السداد وراجع المبلغ.",
    "The balance or receipt changed. Reopen the payment dialog and review the amount.");
}

function validateClosingPayment(req: Request): ClosingPayment | undefined {
  const payment = req.body.closingPayment as ClosingPayment | undefined;
  if (payment === undefined) return;
  const account = req.user && getLocalDb().select().from(usersTable)
    .where(eq(usersTable.id, req.user.userId)).get();
  if (!account || account.role === "client" ||
      (account.role !== "admin" && (!account.permissions?.canEditInvoices ||
        (payment?.remainingCents !== 0 && !account.permissions?.canEditReceipts)))) {
    throw new ClosingPaymentError(403, "يلزم إذن تعديل الفواتير وسندات القبض لتسجيل السداد.",
      "Invoice and receipt editing permissions are required to record payment.");
  }
  if (!payment || req.body.status !== "paid" || req.body.advanceAllocation ||
      req.body.receiptCorrection || req.body.receiptReductions ||
      !["cash", "transfer", "check"].includes(payment.paymentMethod) ||
      typeof payment.notes !== "string" || payment.notes.length > 2000 ||
      !Number.isSafeInteger(payment.remainingCents) || payment.remainingCents < 0 ||
      (payment.receiptId === null
        ? payment.expectedReceiptCents !== null
        : !Number.isSafeInteger(payment.receiptId) || payment.receiptId <= 0 ||
          !Number.isSafeInteger(payment.expectedReceiptCents) || payment.remainingCents === 0)) {
    throw new ClosingPaymentError(400, "بيانات السداد غير صالحة.", "Invalid payment details.");
  }
  return payment;
}

function closingReceiptCandidates(invoiceId: number, clientId: number) {
  return getLocalDb().select().from(receiptsTable)
    .where(and(eq(receiptsTable.invoiceId, invoiceId), eq(receiptsTable.clientId, clientId),
      isNull(receiptsTable.deletedAt), sql`${receiptsTable.status} IN ('issued', 'draft')`))
    .orderBy(desc(receiptsTable.id)).all()
    .filter(receipt => !hasManagedAdvanceAllocation(sqlite!, "receipt", receipt.id) &&
      readReceiptAllocations(sqlite!, receipt.id).length === 0);
}

function createDirectClosingReceipt(input: {
  clientId: number;
  invoiceId: number;
  amount: number;
  receiptDate: string;
  createdBy: number | null;
  closingPayment?: ClosingPayment;
}) {
  const payment = input.closingPayment;
  const drafts = getLocalDb()
    .select()
    .from(receiptsTable)
    .where(and(
      eq(receiptsTable.invoiceId, input.invoiceId),
      eq(receiptsTable.clientId, input.clientId),
      eq(receiptsTable.status, "draft"),
      isNull(receiptsTable.deletedAt),
    )).all();

  if (!payment && drafts.length > 1) {
    throw new Error("DRAFT_RECEIPT_CONFLICT: Multiple draft receipts for this invoice");
  }
  if (!payment && drafts.length === 1 && Math.abs(Number(drafts[0].amount) - input.amount) > 0.005) {
    throw new Error("DRAFT_RECEIPT_CONFLICT: Draft receipt amount differs from the invoice balance");
  }

  const selected = payment
    ? closingReceiptCandidates(input.invoiceId, input.clientId).find(receipt => receipt.id === payment.receiptId)
    : drafts[0];
  if (payment && payment.receiptId !== null &&
      (!selected || Math.round(selected.amount * 100) !== payment.expectedReceiptCents)) {
    throw closingPaymentConflict();
  }
  let receipt: typeof receiptsTable.$inferSelect;
  if (selected) {
    if (sqlite && selected.paymentMethod === "check" &&
        sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_cheques'").get() &&
        sqlite.prepare("SELECT id FROM ledger_cheques WHERE receiptId = ? LIMIT 1").get(selected.id)) {
      throw new ClosingPaymentError(409, "سجّل حركة الشيك من سند الشيك أو اختر سندًا آخر.", "Use the cheque register or a different receipt.");
    }
    const amount = selected.status === "issued"
      ? (Math.round(selected.amount * 100) + Math.round(input.amount * 100)) / 100
      : input.amount;
    receipt = getLocalDb().update(receiptsTable)
      .set(payment ? {
        status: "issued", amount, paymentMethod: payment.paymentMethod,
        receiptDate: payment.updateReceiptDate === true && payment.paymentMethod !== "check" ? input.receiptDate : selected.receiptDate,
        notes: payment.notes.trim() || null,
      } : { status: "issued" })
      .where(eq(receiptsTable.id, selected.id)).returning().get()!;
    if (!receipt) throw closingPaymentConflict();
    getLocalDb().delete(customerLedgerTableSqlite)
      .where(and(eq(customerLedgerTableSqlite.receiptId, receipt.id),
        eq(customerLedgerTableSqlite.entryType, "receipt"))).run();
  } else {
    const receiptNumber = nextLocalReceiptNumber(sqlite!, Number(input.receiptDate.slice(0, 4)));
    receipt = getLocalDb()
      .insert(receiptsTable)
      .values({
        receiptNumber,
        clientId: input.clientId,
        invoiceId: input.invoiceId,
        amount: Number(input.amount.toFixed(2)),
        paymentMethod: payment?.paymentMethod ?? "cash",
        status: "issued",
        notes: payment ? payment.notes.trim() || null : directClosingPaymentDescriptionEn,
        receiptDate: input.receiptDate,
        createdBy: input.createdBy,
      })
      .returning().get()!;
  }

  if (!receipt) throw new Error("Closing receipt could not be saved");
  getLocalDb().insert(customerLedgerTableSqlite).values({
    clientId: receipt.clientId,
    invoiceId: receipt.invoiceId ?? null,
    receiptId: receipt.id,

    entryDate: receipt.receiptDate,
    entryType: "receipt",

    descriptionAr: payment ? `سند قبض رقم ${receipt.receiptNumber}` : directClosingPaymentDescriptionAr,
    descriptionEn: payment ? `Receipt ${receipt.receiptNumber}` : directClosingPaymentDescriptionEn,

    referenceType: "receipt",
    referenceNumber: receipt.receiptNumber,

    debit: 0,
    credit: Number(receipt.amount ?? 0),

    balanceImpact: -Number(receipt.amount ?? 0),

    createdBy: input.createdBy,
  }).run();

  enqueueSyncChangeInTransaction({
    entityType: "receipt",
    entityId: receipt.id,
    action: selected ? "update" : "create",
    payload: {
      receiptId: receipt.id,
      receiptNumber: receipt.receiptNumber,
      invoiceId: receipt.invoiceId ?? null,
      clientId: receipt.clientId,
      amount: receipt.amount,
      paymentMethod: receipt.paymentMethod,
      receiptDate: receipt.receiptDate,
      status: receipt.status,
    },
    userId: input.createdBy,
  });

  return receipt;
}

type InvoiceAuditChange = {
  field: string;
  labelAr: string;
  labelEn: string;
  before: string | number | null;
  after: string | number | null;
  messageAr: string;
  messageEn: string;
};

const emptyToNull = (value: unknown) => {
  if (value === undefined || value === null) return null;
  const stringValue = String(value).trim();
  return stringValue === "" ? null : stringValue;
};

const normalizeAuditString = (value: unknown) => emptyToNull(value);

const normalizeAuditDate = (value: unknown) => {
  const stringValue = emptyToNull(value);
  if (stringValue === null) return null;
  return String(stringValue).slice(0, 10);
};

const normalizeAuditNumber = (value: unknown, digits = 2) => {
  const stringValue = emptyToNull(value);
  if (stringValue === null) return null;
  const numberValue = Number(stringValue);
  if (!Number.isFinite(numberValue)) return null;
  return Number(numberValue.toFixed(digits));
};

const formatAuditValue = (value: string | number | null) =>
  value === null ? "-" : String(value);

const invoiceAuditFields = [
  { key: "clientId", labelAr: "\u0627\u0644\u0639\u0645\u064a\u0644", labelEn: "Client", type: "number", digits: 0 },
  { key: "issueDate", labelAr: "\u062a\u0627\u0631\u064a\u062e \u0627\u0644\u0625\u0635\u062f\u0627\u0631", labelEn: "Issue date", type: "date" },
  { key: "dueDate", labelAr: "\u062a\u0627\u0631\u064a\u062e \u0627\u0644\u0627\u0633\u062a\u062d\u0642\u0627\u0642", labelEn: "Due date", type: "date" },
  { key: "status", labelAr: "\u0627\u0644\u062d\u0627\u0644\u0629", labelEn: "Status", type: "string" },
  { key: "subtotal", labelAr: "\u0627\u0644\u0645\u062c\u0645\u0648\u0639 \u0627\u0644\u0641\u0631\u0639\u064a", labelEn: "Subtotal", type: "number", digits: 2 },
  { key: "taxRate", labelAr: "\u0627\u0644\u0636\u0631\u064a\u0628\u0629", labelEn: "Tax", type: "number", digits: 2 },
  { key: "taxAmount", labelAr: "\u0642\u064a\u0645\u0629 \u0627\u0644\u0636\u0631\u064a\u0628\u0629", labelEn: "Tax amount", type: "number", digits: 2 },
  { key: "advancePayment", labelAr: "\u0627\u0644\u062f\u0641\u0639\u0629 \u0627\u0644\u0645\u0642\u062f\u0645\u0629", labelEn: "Advance payment", type: "number", digits: 2 },
  { key: "total", labelAr: "\u0627\u0644\u0625\u062c\u0645\u0627\u0644\u064a", labelEn: "Total", type: "number", digits: 2 },
  { key: "notes", labelAr: "\u0627\u0644\u0645\u0644\u0627\u062d\u0638\u0627\u062a", labelEn: "Notes", type: "string" },
  { key: "shipmentRef", labelAr: "\u0631\u0642\u0645 \u0627\u0644\u0628\u064a\u0627\u0646", labelEn: "Shipment reference", type: "string" },
  { key: "billOfLading", labelAr: "\u0628\u0648\u0644\u064a\u0635\u0629 \u0627\u0644\u0634\u062d\u0646", labelEn: "Bill of lading", type: "string" },
  { key: "packageCount", labelAr: "\u0639\u062f\u062f \u0627\u0644\u0637\u0631\u0648\u062f", labelEn: "Package count", type: "number", digits: 0 },
  { key: "shipmentWeight", labelAr: "\u0648\u0632\u0646 \u0627\u0644\u0634\u062d\u0646\u0629", labelEn: "Shipment weight", type: "number", digits: 3 },
  { key: "portOfEntry", labelAr: "\u0645\u064a\u0646\u0627\u0621 \u0627\u0644\u062f\u062e\u0648\u0644", labelEn: "Port of entry", type: "string" },
  { key: "importerExporterName", labelAr: "\u0627\u0644\u0645\u0633\u062a\u0648\u0631\u062f / \u0627\u0644\u0645\u0635\u062f\u0631", labelEn: "Importer / exporter", type: "string" },
  { key: "createdBy", labelAr: "\u0627\u0644\u0645\u0646\u062f\u0648\u0628", labelEn: "Agent", type: "number", digits: 0 },
] as const;

function normalizeAuditFieldValue(value: unknown, field: (typeof invoiceAuditFields)[number]) {
  if (field.type === "date") return normalizeAuditDate(value);
  if (field.type === "number") return normalizeAuditNumber(value, field.digits);
  return normalizeAuditString(value);
}

function createFieldAuditChange(
  field: (typeof invoiceAuditFields)[number],
  before: string | number | null,
  after: string | number | null
): InvoiceAuditChange {
  return {
    field: field.key,
    labelAr: field.labelAr,
    labelEn: field.labelEn,
    before,
    after,
    messageAr: `\u062a\u0645 \u062a\u063a\u064a\u064a\u0631 ${field.labelAr} \u0645\u0646 ${formatAuditValue(before)} \u0625\u0644\u0649 ${formatAuditValue(after)}`,
    messageEn: `${field.labelEn} changed from ${formatAuditValue(before)} to ${formatAuditValue(after)}`,
  };
}

function normalizeInvoiceAuditItem(item: any) {
  return {
    description: String(item.description ?? "").trim(),
    quantity: normalizeAuditNumber(item.quantity, 3) ?? 0,
    unitPrice: normalizeAuditNumber(item.unitPrice, 2) ?? 0,
    total: normalizeAuditNumber(item.total, 2) ?? 0,
  };
}

function buildInvoiceAuditChanges(input: {
  beforeInvoice: any;
  afterInvoice: any;
  beforeItems: any[];
  afterItems: any[];
}) {
  const changes: InvoiceAuditChange[] = [];
  const beforeInvoiceChanges: Record<string, string | number | null> = {};
  const afterInvoiceChanges: Record<string, string | number | null> = {};

  for (const field of invoiceAuditFields) {
    const before = normalizeAuditFieldValue(input.beforeInvoice?.[field.key], field);
    const after = normalizeAuditFieldValue(input.afterInvoice?.[field.key], field);

    if (before === after) continue;

    changes.push(createFieldAuditChange(field, before, after));
    beforeInvoiceChanges[field.key] = before;
    afterInvoiceChanges[field.key] = after;
  }

  const itemChanges: string[] = [];
  const beforeItems = input.beforeItems.map(normalizeInvoiceAuditItem);
  const afterItems = input.afterItems.map(normalizeInvoiceAuditItem);
  const maxItemsLength = Math.max(beforeItems.length, afterItems.length);

  for (let i = 0; i < maxItemsLength; i++) {
    const before = beforeItems[i];
    const after = afterItems[i];

    if (!before && after) {
      const messageAr = `\u062a\u0645\u062a \u0625\u0636\u0627\u0641\u0629 \u0635\u0646\u0641: ${after.description}`;
      const messageEn = `Item added: ${after.description}`;
      itemChanges.push(messageAr);
      changes.push({
        field: `items.${i}`,
        labelAr: "\u0627\u0644\u0623\u0635\u0646\u0627\u0641",
        labelEn: "Items",
        before: null,
        after: after.description,
        messageAr,
        messageEn,
      });
      continue;
    }

    if (before && !after) {
      const messageAr = `\u062a\u0645 \u062d\u0630\u0641 \u0635\u0646\u0641: ${before.description}`;
      const messageEn = `Item removed: ${before.description}`;
      itemChanges.push(messageAr);
      changes.push({
        field: `items.${i}`,
        labelAr: "\u0627\u0644\u0623\u0635\u0646\u0627\u0641",
        labelEn: "Items",
        before: before.description,
        after: null,
        messageAr,
        messageEn,
      });
      continue;
    }

    if (!before || !after) continue;

    const itemFields = [
      { key: "description", labelAr: "\u0648\u0635\u0641 \u0627\u0644\u0635\u0646\u0641", labelEn: "Item description" },
      { key: "quantity", labelAr: "\u0643\u0645\u064a\u0629 \u0627\u0644\u0635\u0646\u0641", labelEn: "Item quantity" },
      { key: "unitPrice", labelAr: "\u0633\u0639\u0631 \u0627\u0644\u0635\u0646\u0641", labelEn: "Item unit price" },
      { key: "total", labelAr: "\u0625\u062c\u0645\u0627\u0644\u064a \u0627\u0644\u0635\u0646\u0641", labelEn: "Item total" },
    ] as const;

    for (const itemField of itemFields) {
      if (before[itemField.key] === after[itemField.key]) continue;
      const itemName = after.description || before.description || `${i + 1}`;
      const beforeValue = before[itemField.key];
      const afterValue = after[itemField.key];
      const messageAr = `\u062a\u0645 \u062a\u063a\u064a\u064a\u0631 ${itemField.labelAr} "${itemName}" \u0645\u0646 ${formatAuditValue(beforeValue)} \u0625\u0644\u0649 ${formatAuditValue(afterValue)}`;
      const messageEn = `${itemField.labelEn} "${itemName}" changed from ${formatAuditValue(beforeValue)} to ${formatAuditValue(afterValue)}`;
      itemChanges.push(messageAr);
      changes.push({
        field: `items.${i}.${itemField.key}`,
        labelAr: itemField.labelAr,
        labelEn: itemField.labelEn,
        before: beforeValue,
        after: afterValue,
        messageAr,
        messageEn,
      });
    }
  }

  return {
    changes,
    before: {
      invoice: beforeInvoiceChanges,
    },
    after: {
      invoice: afterInvoiceChanges,
    },
    itemChanges,
  };
}

router.get("/invoices", requireAuth, async (req, res) => {
  try {
    const clientScope = await getClientScope(req);
    if (clientScope && (!clientScope.clientId || clientScope.permissions?.canViewInvoices === false)) {
      return res.status(403).json({ error: "Invoices are not allowed for this client user" });
    }
    const clientId = clientScope?.clientId ?? (req.query.clientId ? parseInt(req.query.clientId as string) : null);
    const isAdmin = req.user!.role === "admin" || req.user!.role === "supervisor" || req.user!.role === "client";
    const userId = req.user!.userId;

    // Non-admins/supervisors only see their own invoices
    const ownerFilter = isAdmin ? null : eq(invoicesTable.createdBy, userId);

    let rows;
    if (clientId) {
      const filters = [eq(invoicesTable.clientId, clientId), isNull(invoicesTable.deletedAt)];
      if (ownerFilter) filters.push(ownerFilter);
      rows = await getLocalDb()
      .select()
      .from(invoicesTable)
      .innerJoin(clientsTable, eq(invoicesTable.clientId, clientsTable.id))
      .leftJoin(usersTable, eq(invoicesTable.createdBy, usersTable.id))
      .where(and(...filters))
      .orderBy(desc(invoicesTable.id));
    } else {
      const filters = [isNull(invoicesTable.deletedAt)];
      if (ownerFilter) filters.push(ownerFilter);
      rows = await getLocalDb()
      .select()
      .from(invoicesTable)
      .innerJoin(clientsTable, eq(invoicesTable.clientId, clientsTable.id))
      .leftJoin(usersTable, eq(invoicesTable.createdBy, usersTable.id))
      .where(and(...filters))
      .orderBy(desc(invoicesTable.id));
    }

    const outstanding = req.query.outstanding === "1";
    const overdue = req.query.overdue === "1";
    const partiallyPaid = req.query.partiallyPaid === "1";
    const paymentSummaries = req.query.paymentSummaries === "1";
    const filterIds = req.query.paymentFilterIds === "1";
    if (!sqlite && (filterIds || paymentSummaries)) return res.sendStatus(503);

    if (sqlite && (filterIds || paymentSummaries || partiallyPaid || outstanding || overdue || req.query.hasCredit === "1")) {
      const db = sqlite;
      ensureAdvanceAllocationTables(db);
      const today = new Intl.DateTimeFormat("sv-SE", {
        timeZone: "Asia/Qatar", year: "numeric", month: "2-digit", day: "2-digit",
      }).format(new Date());
      const payments = db.prepare(`
        SELECT SUM(amount) AS paid, MAX(date) AS lastPaymentDate FROM (
          SELECT r.amount, r.receipt_date AS date FROM receipts r
          WHERE r.invoice_id = @id AND (r.client_id = @clientId OR r.client_id IS NULL)
            AND r.status = 'issued' AND r.deleted_at IS NULL
          UNION ALL
          SELECT a.amount_cents / 100.0, r.receipt_date
          FROM advance_receipt_allocations a JOIN receipts r ON r.id = a.receipt_id
          WHERE a.invoice_id = @id AND r.invoice_id IS NULL AND r.client_id = @clientId
            AND r.status = 'issued' AND r.deleted_at IS NULL
          UNION ALL
          SELECT @advance, (SELECT MAX(entry_date) FROM customer_ledger
            WHERE invoice_id = @id AND client_id = @clientId AND entry_type = 'advance_payment'
              AND ROUND(credit * 100) = ROUND(@advance * 100))
          WHERE @advance > 0
        )
      `);
      const customersWithCredit = req.query.hasCredit === "1" ? new Set((db.prepare(`
        SELECT DISTINCT r.client_id AS id FROM receipts r
        WHERE r.invoice_id IS NULL AND r.status = 'issued' AND r.deleted_at IS NULL
          AND ROUND(r.amount * 100) > COALESCE((
            SELECT SUM(a.amount_cents) FROM advance_receipt_allocations a WHERE a.receipt_id = r.id
          ), 0)
      `).all() as { id: number }[]).map(({ id }) => id)) : null;
      const includeDrafts=paymentSummaries && req.query.receiptDrafts==="1" && !clientScope;
      const withCheques=includeDrafts && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_cheques'").get();
      const draftMap=new Map<number,{id:number;number:string;cents:number}[]>();
      if(includeDrafts){
        const skip=withCheques?"AND NOT EXISTS (SELECT 1 FROM ledger_cheques h WHERE h.receiptId=r.id)":"";
        const drafts=db.prepare(`SELECT r.invoice_id AS invoiceId,r.id,r.receipt_number AS number,ROUND(r.amount*100) AS cents
          FROM receipts r WHERE r.invoice_id IS NOT NULL AND r.status='draft' AND r.deleted_at IS NULL
          ${skip} ORDER BY r.id DESC`).all() as {invoiceId:number;id:number;number:string;cents:number}[];
        for(const {invoiceId,...draft} of drafts){
          const list=draftMap.get(invoiceId)??[];
          list.push(draft);draftMap.set(invoiceId,list);
        }
      }
      const summaries = rows.map(({ invoices: invoice }) => {
        const payment = payments.get({
          id: invoice.id, clientId: invoice.clientId, advance: Number(invoice.advancePayment ?? 0),
        }) as { paid: number | null; lastPaymentDate: string | null };
        const totalCents = Math.round(getOriginalInvoiceTotal(invoice) * 100);
        const paidCents = Math.round(Number(payment.paid ?? 0) * 100);
        const issued = invoice.status === "issued";
        const remainingCents = Math.max(0, totalCents - paidCents);
        const dueDate = invoice.dueDate?.slice(0, 10) ?? "";
        return {
          invoice, id: invoice.id, lastPaymentDate: payment.lastPaymentDate,
          paidCents, remaining: remainingCents / 100,
          ...(includeDrafts?{receiptDrafts:draftMap.get(invoice.id)??[]}:{}),
          outstanding: issued && remainingCents > 0,
          overdue: issued && remainingCents > 0 && /^\d{4}-\d{2}-\d{2}$/.test(dueDate) && dueDate < today,
          partiallyPaid: issued && paidCents > 0 && remainingCents > 0,
        };
      }).filter(summary =>
        (!customersWithCredit || customersWithCredit.has(summary.invoice.clientId)) &&
        (!outstanding || summary.outstanding) &&
        (!overdue || summary.overdue) &&
        (!partiallyPaid || summary.partiallyPaid),
      );
      if (filterIds) return res.json(summaries.map(({ id }) => id));
      if (paymentSummaries) return res.json(summaries.map(({ invoice, ...summary }) => summary));
      const ids = new Set(summaries.map(({ id }) => id));
      rows = rows.filter(({ invoices: invoice }) => ids.has(invoice.id));
    }

    const invoicesWithItems = await Promise.all(
      rows.map(async (row) => {
        const items = await getLocalDb()
          .select()
          .from(invoiceItemsTable)
          .where(eq(invoiceItemsTable.invoiceId, row.invoices.id));
        return {
          ...formatInvoice(
            {
              ...row.invoices,
              createdByName:
                row.users?.displayNameAr ||
                row.users?.displayNameEn ||
                row.users?.displayName ||
                row.users?.username ||
                null,
            },
            row.clients.name
          ),
          items: items.map(formatItem),
        };
      })
    );

    res.json(invoicesWithItems);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }

  return undefined;
});

async function processExcessAdvance(
  req: Request,
  res: Response,
  invoiceId: number,
  amounts: { subtotal: number; taxAmount: number; taxRate: number; total: number; advance: number },
  shipmentRef: string | null,
  clientName: string,
) {
  const { user, body } = req;
  const account = user && getLocalDb().select().from(usersTable).where(eq(usersTable.id, user.userId)).get();
  if (!user || !account || (account.role !== "admin" &&
    (!account.permissions?.canEditReceipts || !account.permissions?.canEditInvoices))) {
    return res.status(403).json({ error: "لا توجد صلاحية لحفظ الفاتورة وإصدار سند قبض.", errorEn: "Invoice and receipt edit permissions are required." });
  }

  if (internalConnectionEnabled()) {
    return res.status(409).json({
      code: "ADVANCE_INTERNAL_SYNC_UNAVAILABLE",
      error: "توزيع الدفعات غير متاح أثناء الاتصال بالخادم الداخلي. مزامنة التوزيع مدعومة عبر Online.",
      errorEn: "Advance allocation is unavailable while connected to the internal server. Allocation sync is supported through Online.",
    });
  }

  const selection = body.advanceAllocation;
  if (
    !selection || !["preview", "commit"].includes(selection.phase) ||
    !["current-first", "oldest-first"].includes(selection.priority) ||
    !["cash", "transfer", "check"].includes(selection.paymentMethod) ||
    typeof selection.requestId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(selection.requestId) ||
    !["issued", "paid"].includes(body.status) ||
    !Array.isArray(body.items) || !body.issueDate ||
    !Number.isFinite(amounts.total) || amounts.total < 0 || !Number.isFinite(amounts.advance)
  ) {
    return res.status(409).json({
      code: "ADVANCE_ALLOCATION_REQUIRED",
      error: "اختر أولوية توزيع الدفعة المقدّمة من فاتورة صادرة.",
      errorEn: "Choose how to allocate the excess advance on an issued invoice.",
    });
  }

  const clientId = Number(body.clientId);
  if (!sqlite) throw new Error("SQLite unavailable");
  const importers = listAdvanceImporters(sqlite, clientId, typeof body.importerExporterName === "string" ? body.importerExporterName : "");
  const requestedImporter = typeof selection.importerExporterName === "string" ? selection.importerExporterName.trim().toLowerCase() : "";
  const importerExporterName = importers.length === 1 ? importers[0] :
    importers.find((name) => name.toLowerCase() === requestedImporter) ?? null;
  if (importers.length > 1 && !importerExporterName) {
    return res.status(409).json({
      error: "اختر المستورد/المصدر للسند.", errorEn: "Select the importer/exporter for the receipt.",
    });
  }

  const date = new Date().toLocaleDateString("sv-SE",{timeZone:"Asia/Qatar"});
  const request = {
    requestId: selection.requestId, invoiceId, clientId, amountCents: Math.round(amounts.advance * 100),
    priority: selection.priority, receiptDate: date, paymentMethod: selection.paymentMethod, userId: user.userId, importerExporterName,
  };
  const newNumber = invoiceId ? null : await generateInvoiceNumber();
  const db = getLocalDb();
  let auditBefore: Record<string, unknown> | undefined;
  const saveInvoice = () => {
    const previous = invoiceId ? db.select().from(invoicesTable)
      .where(and(eq(invoicesTable.id, invoiceId), isNull(invoicesTable.deletedAt))).get() : undefined;
    if (invoiceId && (!previous || previous.clientId !== clientId || previous.status === "cancelled")) {
      throw new Error("ADVANCE_SOURCE_INVOICE_CHANGED");
    }
    auditBefore = previous;
    const values = {
      clientId, issueDate: body.issueDate, dueDate: body.dueDate || null,
      ...draftIssueDates(previous, {status:"issued",issueDate:body.issueDate,dueDate:body.dueDate}),
      status: "issued" as const, subtotal: Number(amounts.subtotal.toFixed(2)),
      taxRate: Number(amounts.taxRate.toFixed(2)), taxAmount: Number(amounts.taxAmount.toFixed(2)),
      advancePayment: 0, total: amounts.total, notes: body.notes ?? null, shipmentRef,
      billOfLading: body.billOfLading ?? null, packageCount: body.packageCount ? parseInt(body.packageCount, 10) : null,
      shipmentWeight: body.shipmentWeight ? Number(Number(body.shipmentWeight).toFixed(3)) : null,
      portOfEntry: body.portOfEntry ?? null, importerExporterName: body.importerExporterName ?? null,
      createdBy: Number(body.createdBy) || previous?.createdBy || user.userId, updatedAt: new Date(),
    };
    const invoice = previous
      ? db.update(invoicesTable).set(values).where(eq(invoicesTable.id, invoiceId)).returning().get()
      : db.insert(invoicesTable).values({ ...values, invoiceNumber: newNumber! }).returning().get();
    if (!invoice) throw new Error("ADVANCE_INVOICE_WRITE_FAILED");

    db.delete(invoiceItemsTable).where(eq(invoiceItemsTable.invoiceId, invoice.id)).run();
    for (const item of body.items) {
      const quantity = Number(item.quantity);
      const unitPrice = Number(item.unitPrice);
      if (!Number.isFinite(quantity) || !Number.isFinite(unitPrice)) throw new Error("ADVANCE_INVALID_ITEMS");
      db.insert(invoiceItemsTable).values({
        invoiceId: invoice.id, description: item.description,
        quantity: Number(quantity.toFixed(3)), unitPrice: Number(unitPrice.toFixed(2)),
        total: Number((quantity * unitPrice).toFixed(2)),
      }).run();
    }

    const ledgerFilter = and(
      eq(customerLedgerTableSqlite.invoiceId, invoice.id), eq(customerLedgerTableSqlite.entryType, "invoice"),
      isNull(customerLedgerTableSqlite.receiptId),
    );
    const prior = db.select({ id: customerLedgerTableSqlite.id }).from(customerLedgerTableSqlite).where(ledgerFilter).all();
    if (prior.length > 1) throw new Error("ADVANCE_AMBIGUOUS_INVOICE_DEBIT");
    if (prior.length === 1) {
      db.update(customerLedgerTableSqlite).set({ debit: amounts.total, balanceImpact: amounts.total })
        .where(eq(customerLedgerTableSqlite.id, prior[0].id)).run();
    } else {
      db.insert(customerLedgerTableSqlite).values({
        clientId, invoiceId: invoice.id, receiptId: null, entryDate: invoice.issueDate, entryType: "invoice",
        descriptionAr: invoiceDescriptionAr(invoice.invoiceNumber), descriptionEn: `Invoice ${invoice.invoiceNumber}`,
        referenceType: "invoice", referenceNumber: invoice.invoiceNumber,
        debit: amounts.total, credit: 0, balanceImpact: amounts.total, createdBy: user.userId,
      }).run();
    }
    return invoice.id;
  };

  try {
    if (!sqlite) throw new Error("SQLite unavailable");
    if (selection.phase === "commit" && !selection.confirmed) throw new Error("INVALID_ADVANCE_REQUEST");
    if (selection.phase === "preview") return res.json({ advancePreview: previewAdvancePayment(sqlite, request, saveInvoice) });

    ensureSyncQueueTable();
    const result = commitAdvancePayment(sqlite, request, selection.confirmed as AdvancePreview, {
      saveInvoice,
      nextReceiptNumber: (year) => nextLocalReceiptNumber(sqlite, year),
      onCommitWrites: ({ receiptId, invoiceIds }) => {
        for (const id of invoiceIds) {
          const creating = !invoiceId && id === invoiceIds[0];
          enqueueSyncChangeInTransaction({ entityType: "invoice", entityId: id, action: creating ? "create" : "update", userId: user.userId });
        }
        enqueueSyncChangeInTransaction({ entityType: "receipt", entityId: receiptId, action: "create", userId: user.userId });
        db.insert(invoiceAuditLogsTableSqlite).values({
          invoiceId: invoiceIds[0], action: invoiceId ? "updated" : "created",
          userId: user.userId, username: user.username ?? null,
          changesJson: JSON.stringify({ before: auditBefore, advanceAllocation: { receiptId, amount: amounts.advance, priority: selection.priority } }),
          createdAt: new Date(),
        }).run();
      },
    });
    const invoice = db.select().from(invoicesTable).where(eq(invoicesTable.id, result.invoiceId)).get();
    if (!invoice) throw new Error("ADVANCE_INVOICE_NOT_FOUND_AFTER_SAVE");
    const items = db.select().from(invoiceItemsTable).where(eq(invoiceItemsTable.invoiceId, result.invoiceId)).all();
    return res.status(invoiceId ? 200 : 201).json({
      ...formatInvoice(invoice, clientName), items: items.map(formatItem), advanceReceiptId: result.receiptId,
    });
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "ADVANCE_PREVIEW_CHANGED") {
      return res.status(409).json({ code, error: "تغيّرت الأرصدة. أعد معاينة التوزيع.", errorEn: "Balances changed. Preview the allocation again." });
    }
    if (code === "HISTORICAL_ADVANCE_NEEDS_REVIEW") {
      return res.status(409).json({ code, error: "تعذّرت مطابقة الدفعة القديمة بقيد واحد. راجع كشف الحساب أولًا.", errorEn: "The historical advance did not match a single ledger credit." });
    }
    if (/^(ADVANCE_|INVALID_|CURRENT_|NOT_AN_)[A-Z_]+$/.test(code)) {
      return res.status(409).json({ code, error: "تعذّر توزيع الدفعة على هذه الفاتورة. راجع بياناتها والأرصدة.", errorEn: "Review the invoice and customer balances before allocating this advance." });
    }
    throw error;
  }
}

router.post("/invoices", requireAuth, async (req, res) => {
  try {
    if (rejectClientWrite(req, res)) return;
    const closingPayment = validateClosingPayment(req);
    const {
      clientId,
      createdBy,
      issueDate,
      dueDate,
      status,
      taxRate,
      advancePayment,
      notes,
      shipmentRef,
      billOfLading,
      packageCount,
      shipmentWeight,
      portOfEntry,
      importerExporterName,
      items,
    } = req.body;

    if (!clientId || !issueDate || !items || !Array.isArray(items)) {
      res.status(400).json({ error: "clientId, issueDate, and items are required" });
      return;
    }

    const [client] = await getLocalDb().select().from(clientsTable).where(eq(clientsTable.id, clientId));

    if (!client) {
      res.status(400).json({ error: "Client not found" });
      return;
    }

    const resolvedShipmentRef = await generateNextDeclarationNumber(shipmentRef);

    const parsedTaxRate = parseFloat(taxRate ?? "0") || 0;
    const parsedAdvancePayment = parseFloat(advancePayment ?? "0") || 0;
    const subtotal = items.reduce((sum: number, item: { quantity: number; unitPrice: number }) => {
      return sum + parseFloat(String(item.quantity)) * parseFloat(String(item.unitPrice));
    }, 0);
    const taxAmount = subtotal * (parsedTaxRate / 100);
    const total = Number((subtotal + taxAmount).toFixed(2));
    if (Number(parsedAdvancePayment.toFixed(2)) > total || req.body.advanceAllocation) {
      if (closingPayment) throw closingPaymentConflict();
      return await processExcessAdvance(req, res, 0, {
        subtotal, taxAmount, taxRate: parsedTaxRate, total, advance: Number(parsedAdvancePayment.toFixed(2)),
      }, resolvedShipmentRef, client.name);
    }
    const initialClosingCents = status === "paid"
      ? Math.max(0, Math.round(total * 100) - Math.round(parsedAdvancePayment * 100))
      : 0;
    if (closingPayment && (closingPayment.receiptId !== null ||
        closingPayment.remainingCents !== initialClosingCents)) throw closingPaymentConflict();
    const resolvedStatus = resolveInvoiceStatus(status,
      Math.round(parsedAdvancePayment * 100) + initialClosingCents, Math.round(total * 100));

    const deletedInvoiceWithSameShipment = resolvedShipmentRef
      ? await getLocalDb()
          .select()
          .from(invoicesTable)
          .where(
            and(
              eq(invoicesTable.shipmentRef, resolvedShipmentRef),
              isNotNull(invoicesTable.deletedAt)
            )
          )
          .limit(1)
      : [];

    // Retry up to 5 times if invoice number collides (race condition)
    ensureSyncQueueTable();
    let result;
    for (let attempt = 0; attempt < 5; attempt++) {
      const invoiceNumber = await generateInvoiceNumber();
      try {
        result = sqlite!.transaction(() => {
          const inserted = getLocalDb()
            .insert(invoicesTable)
            .values({
              invoiceNumber,
              clientId,
              issueDate,
              dueDate: dueDate || null,
              ...draftIssueDates(undefined,{status:resolvedStatus,issueDate,dueDate}),
              status: resolvedStatus,
              subtotal: Number(subtotal.toFixed(2)),
              taxRate: Number(parsedTaxRate.toFixed(2)),
              taxAmount: Number(taxAmount.toFixed(2)),
              advancePayment: Number(parsedAdvancePayment.toFixed(2)),
              total: Number(total.toFixed(2)),
              notes: notes ?? null,
              shipmentRef: resolvedShipmentRef,
              billOfLading: billOfLading ?? null,
              packageCount: packageCount ? parseInt(packageCount) : null,
              shipmentWeight: shipmentWeight ? Number(parseFloat(shipmentWeight).toFixed(3)) : null,
              portOfEntry: portOfEntry ?? null,
              importerExporterName: importerExporterName ?? null,
              createdBy: createdBy ? Number(createdBy) : req.user!.userId,
            })
            .returning().get();
          if (!inserted) throw new Error("Invoice could not be saved.");
          const invoiceLedgerDebit = getOriginalInvoiceTotal(inserted);
  
          getLocalDb().insert(customerLedgerTableSqlite).values({
            clientId: inserted.clientId,
            invoiceId: inserted.id,
            receiptId: null,
  
            entryDate: new Date().toISOString().split("T")[0],
            entryType: "invoice",
  
            descriptionAr: invoiceDescriptionAr(inserted.invoiceNumber),
            descriptionEn: `Invoice ${inserted.invoiceNumber}`,
  
            referenceType: "invoice",
            referenceNumber: inserted.invoiceNumber,
  
            debit: invoiceLedgerDebit,
            credit: 0,
  
            balanceImpact: invoiceLedgerDebit,
  
            createdBy: req.user?.userId ?? null,
          }).run();
  
          if (Number(inserted.advancePayment ?? 0) > 0) {
            getLocalDb().insert(customerLedgerTableSqlite).values({
              clientId: inserted.clientId,
              invoiceId: inserted.id,
              receiptId: null,
  
              entryDate: new Date().toISOString().split("T")[0],
              entryType: "advance_payment",
  
              descriptionAr: advancePaymentDescriptionAr(inserted.invoiceNumber),
              descriptionEn: `Advance payment for invoice ${inserted.invoiceNumber}`,
  
              referenceType: "invoice",
              referenceNumber: inserted.invoiceNumber,
  
              debit: 0,
              credit: Number(inserted.advancePayment ?? 0),
  
              balanceImpact: -Number(inserted.advancePayment ?? 0),
  
              createdBy: req.user?.userId ?? null,
            }).run();
          }
  
        getLocalDb().insert(invoiceAuditLogsTableSqlite).values({
          invoiceId: inserted.id,
          action:
            Array.isArray(deletedInvoiceWithSameShipment) &&
            deletedInvoiceWithSameShipment.length > 0
              ? "recreated"
              : "created",
          userId: req.user?.userId ?? null,
          username: req.user?.username ?? null,
          userEmail: req.user?.email ?? null,
          userPhone: req.user?.phone ?? null,
          changesJson: JSON.stringify({ created: true }),
          createdAt: new Date(),
        }).run();
          const insertedItems = items.map((item: { description: string; quantity: number; unitPrice: number }) => {
              const qty = parseFloat(String(item.quantity));
              const price = parseFloat(String(item.unitPrice));
              const itemTotal = qty * price;
              const line = getLocalDb()
                .insert(invoiceItemsTable)
                .values({
                  invoiceId: inserted.id,
                  description: item.description,
                  quantity: Number(qty.toFixed(3)),
                  unitPrice: Number(price.toFixed(2)),
                  total: Number(itemTotal.toFixed(2)),
                })
                .returning().get();
              if (!line) throw new Error("Invoice item could not be saved.");
              return formatItem(line);
            });
          enqueueSyncChangeInTransaction({
            entityType: "invoice",
            entityId: inserted.id,
            action: "create",
            payload: {
              invoiceId: inserted.id,
              invoiceNumber: inserted.invoiceNumber,
              shipmentRef: inserted.shipmentRef,
              clientId: inserted.clientId,
              total: inserted.total,
              status: inserted.status,
            },
            userId: req.user?.userId,
          });
          if (initialClosingCents > 0) {
            createDirectClosingReceipt({
              clientId, invoiceId: inserted.id, amount: initialClosingCents / 100,
              receiptDate: new Date().toLocaleDateString("sv-SE",{timeZone:"Asia/Qatar"}),
              createdBy: (closingPayment ? req.user?.userId : inserted.createdBy) ?? null,
              closingPayment,
            });
          }
          return { invoice: inserted, insertedItems };
        }).immediate();
        break;
      } catch (error: any) {
        const details = error?.cause ?? error;
        if (details?.code === "23505" ||
            (details?.code === "SQLITE_CONSTRAINT_UNIQUE" && /invoices\.invoice_number/.test(details.message))) continue;
        throw error;
      }
    }
    if (!result) {
      return res.status(500).json({ error: "تعذر إنشاء رقم فاتورة فريد. حاول مرة أخرى." });
    }
    const { invoice, insertedItems } = result;

    res.status(201).json({
      ...formatInvoice(invoice, client.name),
      items: insertedItems,
    });
  } catch (err) {
    if (err instanceof ClosingPaymentError) {
      return res.status(err.status).json({ error: err.ar, errorEn: err.en });
    }
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
  return undefined;
});

// Legacy invoices may place the repeat counter before the declaration.
function getDuplicateShipmentBase(value: unknown) {
  return getShipmentBase(String(value ?? "").replace(/^\s*\(\d+\)\s*/, ""));
}

// Advisory checks only: creation and update remain unchanged.
router.get("/invoices/advance-importers", requireAuth, (req, res) => {
  if (rejectClientWrite(req, res)) return;
  const clientId = Number(req.query.clientId);
  if (!sqlite || !Number.isSafeInteger(clientId) || clientId <= 0) {
    res.status(400).json({ error: "Invalid client" });
    return;
  }
  res.json(listAdvanceImporters(sqlite, clientId));
});

router.get("/invoices/duplicate-check", requireAuth, async (req, res) => {
  try {
    const clientScope = await getClientScope(req);
    if (clientScope && (!clientScope.clientId || clientScope.permissions?.canViewInvoices === false)) {
      return res.status(403).json({ error: "Invoices are not allowed for this client user" });
    }
    const shipmentBase = getDuplicateShipmentBase(typeof req.query.shipmentRef === "string" ? req.query.shipmentRef : "");
    const bill = typeof req.query.billOfLading === "string" ? req.query.billOfLading.trim().toUpperCase() : "";
    const excludeId = Number(req.query.excludeInvoiceId) || 0;
    const checkShipment = shipmentBase.length > 0;
    const checkBill = Boolean(bill);
    if (!checkShipment && !checkBill) return res.json({ shipmentMatches: [], billMatches: [] });

    const filters = [isNull(invoicesTable.deletedAt)];
    if (checkShipment) {
      const trimmedRef = sql`trim(${invoicesTable.shipmentRef})`;
      const referenceWithoutPrefix = sql`case
        when substr(${trimmedRef}, 1, 1) = '(' and instr(${trimmedRef}, ')') > 0
        then substr(${trimmedRef}, instr(${trimmedRef}, ')') + 1)
        else ${trimmedRef} end`;
      const normalizedRef = sql`replace(replace(replace(replace(replace(replace(${referenceWithoutPrefix}, ' ', ''), '-', ''), '/', ''), '(', ''), ')', ''), '.', '')`;
      filters.push(like(normalizedRef, `${shipmentBase}%`));
    } else {
      filters.push(sql`upper(trim(${invoicesTable.billOfLading})) = ${bill}`);
    }
    if (clientScope?.clientId) filters.push(eq(invoicesTable.clientId, clientScope.clientId));
    if (!["admin", "supervisor", "client"].includes(req.user!.role ?? "")) {
      filters.push(eq(invoicesTable.createdBy, req.user!.userId));
    }
    // Fetch reference fields only; do not load items or attachments.
    const rows = await getLocalDb().select({
      id: invoicesTable.id,
      invoiceNumber: invoicesTable.invoiceNumber,
      shipmentRef: invoicesTable.shipmentRef,
      billOfLading: invoicesTable.billOfLading,
      subtotal: invoicesTable.subtotal,
      taxAmount: invoicesTable.taxAmount,
      total: invoicesTable.total,
      advancePayment: invoicesTable.advancePayment,
      createdAt: invoicesTable.createdAt,
      displayNameAr: usersTable.displayNameAr,
      displayNameEn: usersTable.displayNameEn,
      displayName: usersTable.displayName,
      username: usersTable.username,
    }).from(invoicesTable)
      .leftJoin(usersTable, eq(invoicesTable.createdBy, usersTable.id))
      .where(and(...filters))
      .orderBy(desc(invoicesTable.id));

    const shipmentMatches = [];
    const billMatches = [];
    for (const row of rows) {
      if (row.id === excludeId) continue;
      const sameShipment = checkShipment && getDuplicateShipmentBase(row.shipmentRef) === shipmentBase;
      const sameBill = checkBill && String(row.billOfLading ?? "").trim().toUpperCase() === bill;
      if (!sameShipment && !sameBill) continue;
      const match = {
        id: row.id,
        invoiceNumber: row.invoiceNumber,
        shipmentRef: row.shipmentRef,
        billOfLading: row.billOfLading,
        createdByName: row.displayNameAr || row.displayNameEn || row.displayName || row.username || null,
        createdAt: row.createdAt ? row.createdAt.toISOString() : null,
        invoiceTotal: getOriginalInvoiceTotal(row),
      };
      if (sameShipment) shipmentMatches.push(match);
      if (sameBill) billMatches.push(match);
    }
    res.setHeader("Cache-Control", "no-store");
    return res.json({ shipmentMatches, billMatches });
  } catch (err) {
    console.error("Invoice duplicate check failed", err);
    return res.status(500).json({ error: "Could not check duplicate references" });
  }
});

router.get("/invoices/:id", async (req, res) => {
  try {
    const id = parseInt(String(req.params.id), 10);
    const rows = await getLocalDb()
      .select()
      .from(invoicesTable)
      .innerJoin(clientsTable, eq(invoicesTable.clientId, clientsTable.id))
      .leftJoin(usersTable, eq(invoicesTable.createdBy, usersTable.id))
      .where(and(eq(invoicesTable.id, id), isNull(invoicesTable.deletedAt)));

    if (!rows.length) {
      res.status(404).json({ error: "Invoice not found" });
      return;
    }

    const row = rows[0];
    const clientScope = await getClientScope(req);
    if (clientScope && (!clientScope.clientId || row.invoices.clientId !== clientScope.clientId || clientScope.permissions?.canViewInvoices === false)) {
      return res.status(403).json({ error: "Invoice is not allowed for this client user" });
    }
    const items = await getLocalDb()
      .select()
      .from(invoiceItemsTable)
      .where(eq(invoiceItemsTable.invoiceId, id));

    const formatted = formatInvoice(
        {
          ...row.invoices,
          createdByName: row.users?.displayName || row.users?.username || null,
        },
        row.clients.name
      );

      res.json({
        ...formatted,
        clientName: row.clients.name,
        invoiceNumber: row.invoices.invoiceNumber,
        items: items.map(formatItem),
      });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }

  return undefined;
});

router.get("/invoices/:id/closing-payment", requireAuth, (req, res) => {
  if (rejectClientWrite(req, res)) return;
  const account = req.user && getLocalDb().select().from(usersTable)
    .where(eq(usersTable.id, req.user.userId)).get();
  if (!account || (account.role !== "admin" && !account.permissions?.canEditInvoices)) {
    return res.status(403).json({ error: "Invoice editing permission is required." });
  }
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid invoice ID" });
  const invoice = getLocalDb().select().from(invoicesTable)
    .where(and(eq(invoicesTable.id, id), isNull(invoicesTable.deletedAt))).get();
  if (!invoice || !sqlite) return res.status(404).json({ error: "Invoice not found" });

  ensureAdvanceAllocationTables(sqlite);
  const receiptCents = Math.round(invoiceReceiptTotal(getActiveInvoiceReceipts(id)) * 100) +
    readAllocatedReceiptCents(sqlite, id);
  const candidates = account.role === "admin" || account.permissions?.canEditReceipts
    ? closingReceiptCandidates(id, invoice.clientId) : [];
  const receipts = candidates.map(receipt => ({
    id: receipt.id, number: receipt.receiptNumber, cents: Math.round(receipt.amount * 100),
    status: receipt.status, method: receipt.paymentMethod, notes: receipt.notes, date: receipt.receiptDate,
  }));
  return res.json({ receiptCents, receipts });
});

router.get("/invoices/:id/print-advance-payments", requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid invoice ID" });
    if (!sqlite) return res.json({ direct: null, receipts: [] });

    const invoice = sqlite.prepare(`
      SELECT client_id AS clientId, advance_payment AS advancePayment, total, subtotal, tax_amount AS taxAmount
      FROM invoices WHERE id = ? AND deleted_at IS NULL
    `).get(id) as { clientId: number; advancePayment: number; total: number; subtotal: number; taxAmount: number } | undefined;
    if (!invoice) return res.status(404).json({ error: "Invoice not found" });

    const scope = await getClientScope(req);
    if (scope && (scope.clientId !== invoice.clientId || scope.permissions?.canViewInvoices === false)) {
      return res.status(403).json({ error: "Invoice is not allowed for this client user" });
    }

    let direct: { amount: number; date: string | null; receiptNumber: string | null; receiptId: number | null } | null = null;
    if (invoice.advancePayment > 0) {
      const entry = sqlite.prepare(`
        SELECT l.entry_date AS date, r.receipt_number AS receiptNumber, r.id AS receiptId
        FROM customer_ledger l
        LEFT JOIN receipts r ON r.id = l.receipt_id AND r.client_id = l.client_id
          AND r.deleted_at IS NULL AND r.status = 'issued'
        WHERE l.invoice_id = ? AND l.client_id = ? AND l.entry_type = 'advance_payment'
          AND ROUND(l.credit * 100) = ROUND(? * 100)
        ORDER BY l.id DESC LIMIT 1
      `).get(id, invoice.clientId, invoice.advancePayment) as { date: string; receiptNumber: string | null; receiptId: number | null } | undefined;
      direct = { amount: invoice.advancePayment, date: entry?.date ?? null, receiptNumber: entry?.receiptNumber ?? null, receiptId: entry?.receiptId ?? null };
    }

    const hasDistributionTables = sqlite.prepare(`
      SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'
        AND name IN ('advance_receipt_conversions', 'advance_receipt_allocations')
    `).get() as { count: number };
    const hasDistributions = hasDistributionTables.count === 2;
    const receiptSource = hasDistributions ? `
      SELECT r.id, r.receipt_number AS receiptNumber, r.receipt_date AS date,
        CASE WHEN r.invoice_id IS NOT NULL OR (c.source_invoice_id = @id AND (c.plan_json <> '{}' OR c.request_id NOT LIKE 'wallet:%'))
          THEN r.amount ELSE incoming.amount_cents / 100.0 END AS amount,
        CASE WHEN r.invoice_id IS NOT NULL THEN r.amount ELSE COALESCE(incoming.amount_cents, 0) / 100.0 END AS appliedAmount,
        CASE WHEN c.source_invoice_id = @id AND (c.plan_json <> '{}' OR c.request_id NOT LIKE 'wallet:%') THEN c.customer_credit_cents / 100.0 ELSE 0 END AS customerCredit,
        CASE WHEN c.source_invoice_id = @id AND (c.plan_json <> '{}' OR c.request_id NOT LIKE 'wallet:%') THEN 1 ELSE 0 END AS isSource,
        CASE WHEN r.invoice_id IS NOT NULL THEN 1 ELSE 0 END AS isLinked
      FROM receipts r
      LEFT JOIN advance_receipt_conversions c ON c.receipt_id = r.id AND r.invoice_id IS NULL
      LEFT JOIN advance_receipt_allocations incoming
        ON incoming.receipt_id = r.id AND incoming.invoice_id = @id AND r.invoice_id IS NULL
      WHERE r.status = 'issued' AND r.deleted_at IS NULL AND r.client_id = @clientId
        AND (r.invoice_id = @id OR (c.source_invoice_id = @id AND (c.plan_json <> '{}' OR c.request_id NOT LIKE 'wallet:%') AND EXISTS (
          SELECT 1 FROM advance_receipt_allocations a WHERE a.receipt_id = r.id
        )) OR incoming.invoice_id IS NOT NULL)
      ORDER BY r.receipt_date, r.id
    ` : `
      SELECT r.id, r.receipt_number AS receiptNumber, r.receipt_date AS date,
        r.amount, r.amount AS appliedAmount, 0 AS customerCredit, 0 AS isSource, 1 AS isLinked
      FROM receipts r
      WHERE r.status = 'issued' AND r.deleted_at IS NULL AND r.client_id = @clientId AND r.invoice_id = @id
      ORDER BY r.receipt_date, r.id
    `;
    const receipts = sqlite.prepare(receiptSource).all({ id, clientId: invoice.clientId }) as {
      id: number; receiptNumber: string; date: string; amount: number; customerCredit: number;
      isSource: number; isLinked: number; appliedAmount: number;
    }[];

    const readAllocations = hasDistributions ? sqlite.prepare(`
      SELECT i.invoice_number AS invoiceNumber, a.amount_cents / 100.0 AS amount
      FROM advance_receipt_allocations a
      JOIN invoices i ON i.id = a.invoice_id AND i.client_id = @clientId
      WHERE a.receipt_id = @receiptId AND (@isSource = 1 OR a.invoice_id = @id)
      ORDER BY i.issue_date, i.id
    `) : null;
    const grossCents = Math.round(getOriginalInvoiceTotal(invoice) * 100);
    const paidCents = receipts.reduce((sum, receipt) => sum + Math.round(receipt.appliedAmount * 100),
      Math.round(Number(invoice.advancePayment ?? 0) * 100));
    return res.json({
      direct,
      receiptPaid: (paidCents - Math.round(Number(invoice.advancePayment ?? 0) * 100)) / 100,
      wallet: hasDistributions && req.user?.role !== "client" ? sqlite.prepare(`
        SELECT r.id, r.receipt_number AS receiptNumber,
          ROUND(r.amount * 100) / 100.0 - COALESCE(SUM(a.amount_cents), 0) / 100.0 AS amount
        FROM receipts r LEFT JOIN advance_receipt_allocations a ON a.receipt_id = r.id
        WHERE r.invoice_id IS NULL AND r.client_id = ? AND r.status = 'issued' AND r.deleted_at IS NULL
        GROUP BY r.id HAVING ROUND(r.amount * 100) > COALESCE(SUM(a.amount_cents), 0)
        ORDER BY r.receipt_date, r.id
      `).all(invoice.clientId) : [],
      remaining: Math.max(0, grossCents - paidCents) / 100,
      receipts: receipts.filter((receipt) => receipt.id !== direct?.receiptId)
        .map(({ id: receiptId, isSource, isLinked, receiptNumber, date, amount, customerCredit, appliedAmount }) => ({
          id: receiptId, receiptNumber, date, amount, customerCredit, appliedAmount,
          isLinked: Boolean(isLinked),
          allocations: isLinked ? [] : readAllocations?.all({ receiptId, isSource, id, clientId: invoice.clientId }) ?? [],
        })),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Could not read invoice advance payments" });
  }
});

router.post("/invoices/:id/receipt-allocation", requireAuth, (req, res) => {
  const invoiceId = Number(req.params.id);
  const { receiptId, action, expectedAmount, expectedOutstanding, expectedWallet } = req.body ?? {};
  if (!Number.isSafeInteger(invoiceId) || !Number.isSafeInteger(receiptId) ||
      invoiceId <= 0 || receiptId <= 0 || !Number.isFinite(expectedAmount) || expectedAmount <= 0 ||
      !["preview", "apply"].includes(action)) {
    return res.status(400).json({ error: "Invalid receipt allocation request" });
  }
  if (!sqlite || internalConnectionEnabled()) {
    return res.status(409).json({ error: "تخصيص المحفظة متاح في قاعدة ليدجر المحلية ومزامنة Online.", errorEn: "Wallet allocation is available in the local Ledger database and Online sync." });
  }

  const db = sqlite;
  try {
    const account = req.user && getLocalDb().select().from(usersTable).where(eq(usersTable.id, req.user.userId)).get();
    if (!account || account.role === "client" ||
        (account.role !== "admin" && (!account.permissions?.canEditReceipts || !account.permissions?.canEditInvoices))) {
      return res.status(403).json({ error: "لا توجد صلاحية لتعديل تخصيص الدفعة.", errorEn: "Invoice and receipt edit permissions are required." });
    }
    ensureAdvanceAllocationTables(db);
    ensureSyncQueueTable();
    const result = db.transaction(() => {
      const invoice = getLocalDb().select().from(invoicesTable)
        .where(and(eq(invoicesTable.id, invoiceId), isNull(invoicesTable.deletedAt))).get();
      const receipt = getLocalDb().select().from(receiptsTable)
        .where(and(eq(receiptsTable.id, receiptId), isNull(receiptsTable.deletedAt))).get();
      if (!invoice || invoice.status !== "issued" || !receipt || receipt.status !== "issued" ||
          receipt.clientId !== invoice.clientId) return null;

      const allocations = readReceiptAllocations(db, receiptId);
      const cents = (amount: number) => Math.round(amount * 100);
      const receiptCents = cents(receipt.amount);
      const freeCents = receiptCents - allocations.reduce((sum, line) => sum + cents(line.amount), 0);
      const conversion = db.prepare("SELECT 1 FROM advance_receipt_conversions WHERE receipt_id = ?").get(receiptId);
      if (receiptCents <= 0 || freeCents < 0) return null;

      if (receipt.invoiceId != null || freeCents <= 0 || freeCents !== cents(expectedAmount)) return null;
      const outstanding = cents(getOriginalInvoiceTotal(invoice)) - cents(Number(invoice.advancePayment ?? 0))
        - cents(invoiceReceiptTotal(getActiveInvoiceReceipts(invoiceId))) - readAllocatedReceiptCents(db, invoiceId);
      const changeCents = Math.min(freeCents, outstanding);
      if (changeCents <= 0) return null;
      const credits = db.prepare(`
        SELECT COALESCE(SUM(MAX(0, ROUND(r.amount * 100) - COALESCE((
          SELECT SUM(a.amount_cents) FROM advance_receipt_allocations a WHERE a.receipt_id = r.id
        ), 0))), 0) AS cents
        FROM receipts r WHERE r.client_id = ? AND r.invoice_id IS NULL
          AND r.status = 'issued' AND r.deleted_at IS NULL
      `).get(invoice.clientId) as { cents: number };
      const preview = { amount: changeCents / 100, remaining: (outstanding - changeCents) / 100,
        walletRemaining: (credits.cents - changeCents) / 100, outstanding, wallet: credits.cents };
      if (action === "preview") return preview;
      if ((expectedOutstanding !== undefined && expectedOutstanding !== outstanding) ||
          (expectedWallet !== undefined && expectedWallet !== credits.cents)) return null;
      db.prepare(`
        INSERT INTO advance_receipt_allocations (receipt_id, invoice_id, amount_cents) VALUES (?, ?, ?)
        ON CONFLICT(receipt_id, invoice_id) DO UPDATE SET amount_cents = amount_cents + excluded.amount_cents
      `).run(receiptId, invoiceId, changeCents);
      const creditCents = freeCents - changeCents;
      if (conversion) {
        db.prepare("UPDATE advance_receipt_conversions SET customer_credit_cents = ? WHERE receipt_id = ?").run(creditCents, receiptId);
      } else {
        db.prepare(`
          INSERT INTO advance_receipt_conversions
            (request_id, source_invoice_id, receipt_id, amount_cents, customer_credit_cents, payment_method, plan_json)
          VALUES (?, ?, ?, ?, ?, ?, '{}')
        `).run(`wallet:${randomUUID()}`, invoiceId, receiptId, receiptCents, creditCents, receipt.paymentMethod);
      }

      refreshAndQueueInvoicePaymentStatus(invoiceId);
      enqueueSyncChangeInTransaction({
        entityType: "receipt", entityId: receiptId, action: "update",
        payload: { receiptId, invoiceId, allocationAction: action, amount: changeCents / 100 },
        userId: account.id,
      });
      recordPaymentMovement(invoiceId, receiptId, receipt.receiptNumber, "apply", changeCents, req.user);
      return preview;
    }).immediate();

    if (result === null) return res.status(409).json({
      error: "تعذّر تخصيص الدفعة. حدّث الصفحة وتحقق من حالة الفاتورة والرصيد المتاح.",
      errorEn: "Allocation unavailable. Refresh and check the invoice status and available credit.",
    });
    return res.json(result);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "تعذّر حفظ تخصيص الدفعة.", errorEn: "Could not save the receipt allocation." });
  }
});

function recordPaymentMovement(invoiceId: number, receiptId: number, receiptNumber: string,
  kind: "apply" | "release" | "cancel", cents: number, user: Request["user"]) {
  getLocalDb().insert(invoiceAuditLogsTableSqlite).values({
    invoiceId, action: "updated", userId: user?.userId ?? null, username: user?.username ?? null,
    changesJson: JSON.stringify({
      paymentMovement: { receiptId, receiptNumber, kind, cents },
      changes: [{
        field: "paymentMovement",
        messageAr: `${kind === "cancel" ? "إلغاء سند القبض" : kind === "apply" ? "تخصيص دفعة" : "إعادة إلى رصيد العميل"} — ${receiptNumber} — ${(cents / 100).toFixed(2)}`,
        messageEn: `${kind === "cancel" ? "Receipt cancelled" : kind === "apply" ? "Payment allocated" : "Returned to customer credit"} — ${receiptNumber} — ${(cents / 100).toFixed(2)}`,
      }],
    }),
    createdAt: new Date(),
  }).run();
}

router.get("/invoices/:id/payment-history", requireAuth, (req, res) => {
  const invoiceId = Number(req.params.id);
  if (!sqlite || !Number.isSafeInteger(invoiceId) || invoiceId <= 0) {
    return res.status(400).json({ error: "Invalid invoice" });
  }
  try {
    const invoice = getLocalDb().select().from(invoicesTable)
      .where(and(eq(invoicesTable.id, invoiceId), isNull(invoicesTable.deletedAt))).get();
    const user = req.user!;
    if (!invoice || user.role === "client" ||
        (user.role !== "admin" && user.role !== "supervisor" && invoice.createdBy !== user.userId)) {
      return res.sendStatus(404);
    }
    const logs = getLocalDb().select().from(invoiceAuditLogsTableSqlite)
      .where(eq(invoiceAuditLogsTableSqlite.invoiceId, invoiceId)).all();
    const movements = logs.flatMap((log) => {
      let data;
      try { data = JSON.parse(log.changesJson ?? "{}"); } catch { return []; }
      return data?.paymentMovement
        ? [{ ...data.paymentMovement, date: log.createdAt, actor: log.username, historical: false }]
        : [];
    });
    ensureAdvanceAllocationTables(sqlite);
    const historical = sqlite.prepare(`
      SELECT r.id AS receiptId, r.receipt_number AS receiptNumber,
        json_extract(line.value, '$.allocatedCents') AS cents, r.receipt_date AS date,
        u.username AS actor
      FROM advance_receipt_conversions c
      JOIN receipts r ON r.id = c.receipt_id
      LEFT JOIN users u ON u.id = r.created_by
      JOIN json_each(CASE WHEN json_valid(c.plan_json) THEN c.plan_json ELSE '{}' END, '$.allocations') line
      WHERE json_extract(line.value, '$.invoiceId') = ? AND r.client_id = ?
    `).all(invoiceId, invoice.clientId) as { receiptId: number; receiptNumber: string; cents: number; date: string; actor: string | null }[];
    const availableReceipt = sqlite.prepare(`
      SELECT receipt_number AS number FROM receipts WHERE id = ? AND client_id = ? AND deleted_at IS NULL
    `);
    const receiptNumber = String(req.query.receiptNumber ?? "");
    // Linked receipts predate allocation audit entries in some databases.
    const activePaymentRows = sqlite.prepare(`
      SELECT r.id AS receiptId, r.receipt_number AS receiptNumber,
        CASE WHEN r.invoice_id = ? THEN CAST(ROUND(r.amount * 100) AS INTEGER)
             ELSE a.amount_cents END AS cents,
        r.receipt_date AS date, u.username AS actor
      FROM receipts r
      LEFT JOIN advance_receipt_allocations a ON a.receipt_id = r.id AND a.invoice_id = ?
      LEFT JOIN users u ON u.id = r.created_by
      WHERE r.client_id = ? AND r.status = 'issued' AND r.deleted_at IS NULL
        AND (r.invoice_id = ? OR a.amount_cents > 0)
    `).all(invoiceId, invoiceId, invoice.clientId, invoiceId) as typeof historical;
    const recordedReceiptIds = new Set([
      ...historical.map((row) => row.receiptId),
      ...movements.filter((row) => row.kind === "apply").map((row) => row.receiptId),
    ]);
    // Show current confirmed receipts only when no recorded application exists.
    const linkedHistory = activePaymentRows.filter((row) =>
      row.cents > 0 && !recordedReceiptIds.has(row.receiptId)
    );
    if(req.query.receiptEvents==="1"){
      const db=sqlite;
      const events:{kind:string;date:string|number|Date;receiptNumber:string;cents:number;beforeCents?:number;receiptId:number}[]=[];
      const direct=db.prepare("SELECT id,receipt_number AS number,status,amount,created_at AS created,receipt_date AS day,deleted_at AS removed FROM receipts WHERE invoice_id=? AND client_id=?")
        .all(invoiceId,invoice.clientId) as {id:number;number:string;status:string;amount:number;created:number;day:string;removed:number|null}[];
      for(const log of logs){
        let detail;
        try{detail=JSON.parse(log.changesJson||"{}").receiptEvent}catch{continue}
        if(detail&&log.createdAt&&(detail.kind==="paid"||detail.financial===true)&&direct.some(r=>r.id===detail.receiptId))
          events.push({...detail,date:log.createdAt});
      }
      const archived=new Set<number>();
      if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_cheque_history'").get()){
        const history=db.prepare("SELECT receipt_id,reason,changed_at,snapshot FROM ledger_cheque_history WHERE reason IN ('voidChequePart','creditChequePart') AND json_extract(snapshot,'$.h.clientId')=?").all(invoice.clientId) as any[];
        for(const v of history){
          const {h,r,allocations}=JSON.parse(v.snapshot);
          const cents=r.invoice_id===invoiceId?h.cents:allocations.find((x:any)=>x.invoice_id===invoiceId)?.amount_cents;
          if(!cents||!h.cleared)continue;
          archived.add(v.receipt_id);
          const item={receiptId:v.receipt_id,receiptNumber:r.receipt_number+" / "+h.serial,cents};
          events.push({...item,kind:"cleared",date:h.cleared},{...item,kind:v.reason==="creditChequePart"?"release":"cancel",date:v.changed_at});
        }
      }
      const cheques=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_cheques'").get()
        ? db.prepare("SELECT h.receiptId AS id,r.receipt_number AS number,h.received,h.deposited,h.cleared,h.returned,h.cents,h.plan,r.invoice_id AS linked FROM ledger_cheques h JOIN receipts r ON r.id=h.receiptId WHERE h.clientId=? AND r.client_id=?").all(invoice.clientId,invoice.clientId) as any[]:[];
      const chequeIds=new Set<number>();
      for(const h of cheques){
        const planned=JSON.parse(h.plan||"[]").find((l:any)=>l.invoiceId===invoiceId);
        if(h.linked!==invoiceId&&!planned)continue;
        if(h.cleared&&!activePaymentRows.some(x=>x.receiptId===h.id))continue;
        chequeIds.add(h.id);
        for(const kind of ["cleared"]){
          if(h[kind])events.push({kind,date:h[kind],receiptNumber:h.number,cents:planned?.cents??h.cents,receiptId:h.id});
        }
      }
      for(const row of direct){
        const base={receiptId:row.id,receiptNumber:row.number,cents:Math.round(row.amount*100)};
        if(!row.removed&&row.status==="issued"&&!chequeIds.has(row.id)&&!events.some(e=>e.kind==="paid"&&e.receiptId===row.id))
          events.push({...base,date:row.day,kind:"paid"});
      }
      for(const item of [...movements,...[...historical,...linkedHistory].map(x=>({...x,kind:"apply"}))]){
        if(item.date&&!archived.has(item.receiptId)&&!chequeIds.has(item.receiptId)&&!direct.some(r=>r.id===item.receiptId))events.push(item);
      }
      const stamp=(date:string|number|Date)=>typeof date==="string"&&date.length===10?
        Date.parse(date+"T23:59:59+03:00"):new Date(date).getTime();
      return res.json(events.reverse().sort((a,b)=>stamp(b.date)-stamp(a.date)));
    }
    return res.json([
      ...movements,
      ...[...historical, ...linkedHistory].map((row) => ({ ...row, kind: "apply", historical: true })),
    ]
      .map((row) => {
        const receipt = availableReceipt.get(row.receiptId, invoice.clientId) as { number: string } | undefined;
        return { ...row, viewableReceiptId: receipt ? row.receiptId : null, currentReceiptNumber: receipt?.number };
      })
      .filter((row) => !receiptNumber || row.receiptNumber === receiptNumber || row.currentReceiptNumber === receiptNumber)
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()));
  } catch (error) {
    console.error(error);
    return res.sendStatus(500);
  }
});

router.get("/invoices/:id/audit-logs", requireAuth, async (req, res) => {
  try {
    const id = parseInt(String(req.params.id), 10);
    if (req.user?.role === "client") {
      return res.status(403).json({ error: "Audit logs are not allowed for client users" });
    }

    const logs = await getLocalDb()
      .select()
      .from(invoiceAuditLogsTableSqlite)
      .where(eq(invoiceAuditLogsTableSqlite.invoiceId, id))
      .orderBy(desc(invoiceAuditLogsTableSqlite.createdAt));

    res.json(logs);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }

  return undefined;
});

router.put("/invoices/:id", async (req, res) => {
  try {
    if (rejectClientWrite(req, res)) return;
    const closingPayment = validateClosingPayment(req);
    const id = parseInt(String(req.params.id), 10);

    const correction = req.body.receiptCorrection;
    if (correction != null) {
      const account = req.user && getLocalDb().select().from(usersTable)
        .where(eq(usersTable.id, req.user.userId)).get();
      if (!account || account.role === "client" ||
          (account.role !== "admin" && account.permissions?.canEditReceipts !== true)) {
        return res.status(403).json({ error: "لا توجد صلاحية لتعديل سندات القبض.", errorEn: "Receipt editing permission is required." });
      }
      if (!Number.isSafeInteger(correction.id) || correction.id <= 0 ||
          !Number.isFinite(correction.expectedAmount) ||
          !["edit", "trash"].includes(correction.action) ||
          (correction.action === "edit" && (!Number.isFinite(correction.amount) || correction.amount <= 0 ||
            Number(correction.amount.toFixed(2)) !== correction.amount))) {
        return res.status(400).json({ error: "بيانات تصحيح السند غير صالحة.", errorEn: "Invalid receipt correction." });
      }
    }

    let reductions = req.body.receiptReductions as Array<{ id: number; before: number; after: number }> | undefined;
    if (reductions !== undefined) {
      const account = req.user && getLocalDb().select().from(usersTable)
        .where(eq(usersTable.id, req.user.userId)).get();
      if (!account || account.role === "client" ||
          (account.role !== "admin" && (!account.permissions?.canEditReceipts || !account.permissions?.canEditInvoices))) {
        return res.status(403).json({ error: "لا توجد صلاحية لتعديل تخصيص الدفعة." });
      }
      if (internalConnectionEnabled() || correction || req.body.advanceAllocation || !Array.isArray(reductions) ||
          reductions.length === 0 || reductions.some((row) => !row ||
            !Number.isSafeInteger(row.id) || row.id <= 0 ||
            !Number.isSafeInteger(row.before) || !Number.isSafeInteger(row.after) ||
            row.after < 0 || row.before <= row.after) ||
          new Set(reductions.map((row) => row.id)).size !== reductions.length) {
        return res.status(409).json({ error: "تعذّر تعديل تخصيص الدفعة في عملية الحفظ الحالية." });
      }
    }

    const [beforeInvoice] = await getLocalDb()
      .select()
      .from(invoicesTable)
      .where(eq(invoicesTable.id, id));

    if (!beforeInvoice) {
      res.status(404).json({ error: "Invoice not found" });
      return;
    }

    const beforeItems = await getLocalDb()
      .select()
      .from(invoiceItemsTable)
      .where(eq(invoiceItemsTable.invoiceId, id));

    const {
      clientId,
      createdBy,
      issueDate,
      dueDate,
      status,
      taxRate,
      advancePayment,
      notes,
      shipmentRef,
      billOfLading,
      packageCount,
      shipmentWeight,
      portOfEntry,
      importerExporterName,
      items,
    } = req.body;



    const [client] = await getLocalDb()
      .select()
      .from(clientsTable)
      .where(eq(clientsTable.id, clientId));

    if (!client) {
      res.status(400).json({ error: "Client not found" });
      return;
    }

    const requestedShipmentFull = normalizeShipmentFullNumber(shipmentRef);
    const previousShipmentFull = normalizeShipmentFullNumber(beforeInvoice.shipmentRef);
    const resolvedShipmentRef =
      requestedShipmentFull && requestedShipmentFull !== previousShipmentFull
        ? await generateNextDeclarationNumber(shipmentRef, id)
        : String(shipmentRef ?? "").trim() || null;

    const parsedTaxRate = parseFloat(taxRate ?? "0") || 0;
    const reopeningPaidInvoice = beforeInvoice.status === "paid" && status === "issued";
    const cancellingInvoice = status === "cancelled" && beforeInvoice.status !== "cancelled";
    const reversesInvoicePayments = reopeningPaidInvoice || cancellingInvoice;
    if (reversesInvoicePayments) {
      const account = req.user && getLocalDb().select().from(usersTable)
        .where(eq(usersTable.id, req.user.userId)).get();
      const changesReceipts = reopeningPaidInvoice || getActiveInvoiceReceipts(id).length > 0 ||
        Boolean(sqlite && hasManagedAdvanceAllocation(sqlite, "invoice", id)) ||
        Boolean(getLocalDb().select({ id: receiptsTable.id }).from(receiptsTable)
          .where(and(eq(receiptsTable.invoiceId, id), eq(receiptsTable.status, "draft"), isNull(receiptsTable.deletedAt))).get());
      if (!account || (account.role !== "admin" && (!account.permissions?.canEditInvoices ||
          (changesReceipts && !account.permissions?.canEditReceipts)))) {
        return res.status(403).json({ error: "يلزم إذن تعديل الفواتير وسندات القبض لإعادة الفاتورة إلى صادرة.",
          errorEn: "Invoice and receipt editing permissions are required to reopen this invoice." });
      }
      if (clientId !== beforeInvoice.clientId || correction || reductions || req.body.advanceAllocation) {
        return res.status(409).json({ error: "أعد الفاتورة إلى صادرة في عملية مستقلة عن تغيير العميل أو تصحيح الدفعات.",
          errorEn: "Reopen the invoice separately from client changes and payment corrections." });
      }
    }
    const effectiveAdvancePayment = Number((reversesInvoicePayments
      ? Number(beforeInvoice.advancePayment ?? 0)
      : (parseFloat(advancePayment ?? "0") || 0)).toFixed(2));

    const subtotal = (items ?? []).reduce(
      (sum: number, item: { quantity: number; unitPrice: number }) => {
        return (
          sum +
          parseFloat(String(item.quantity)) *
            parseFloat(String(item.unitPrice))
        );
      },
      0
    );

    const taxAmount = subtotal * (parsedTaxRate / 100);
    const total = Number((subtotal + taxAmount).toFixed(2));
    if (reopeningPaidInvoice && effectiveAdvancePayment > 0 && effectiveAdvancePayment >= total) {
      return res.status(409).json({
        error: "توجد دفعة مقدمة مباشرة تغطي الفاتورة. راجع هذه الدفعة أولاً لأنها غير مرتبطة بسند قبض.",
        errorEn: "An advance without a receipt covers this invoice. Review that advance before reopening.",
      });
    }
    if (!cancellingInvoice && (effectiveAdvancePayment > total || req.body.advanceAllocation)) {
      if (correction) return res.status(409).json({ error: "احفظ توزيع الدفعة وتصحيح السند في عمليتين منفصلتين." });
      if (closingPayment) throw closingPaymentConflict();
      return await processExcessAdvance(req, res, id, {
        subtotal, taxAmount, taxRate: parsedTaxRate, total, advance: effectiveAdvancePayment,
      }, resolvedShipmentRef, client.name);
    }
    if (!sqlite) throw new Error("SQLite unavailable");
    ensureAdvanceAllocationTables(sqlite);
    const originalAllocated = readAllocatedReceiptCents(sqlite, id) / 100;
    const activeReceipts = getActiveInvoiceReceipts(id);
    if (!cancellingInvoice && (activeReceipts.length || originalAllocated > 0) && (clientId !== beforeInvoice.clientId ||
        (status !== beforeInvoice.status && (status === "cancelled" || status === "draft")))) {
      return res.status(409).json({
        code: "UNLINK_DIRECT_RECEIPTS_FIRST",
        error: "راجع سندات القبض المرتبطة قبل تغيير العميل أو جعل الفاتورة ملغاة أو مسودة.",
        errorEn: "Review linked receipts before changing customer, cancelling the invoice, or making it a draft.",
      });
    }
    const linkedIds = new Set(activeReceipts.map((receipt) => receipt.id));
    const originalReceiptTotal = invoiceReceiptTotal(activeReceipts);
    let allocated = originalAllocated;
    let receiptTotal = originalReceiptTotal;
    if (reversesInvoicePayments) {
      const allocations = sqlite.prepare(`
        SELECT a.receipt_id AS id, a.amount_cents AS before, 0 AS after
        FROM advance_receipt_allocations a
        JOIN receipts r ON r.id = a.receipt_id
        WHERE a.invoice_id = ? AND r.status = 'issued' AND r.deleted_at IS NULL
      `).all(id) as NonNullable<typeof reductions>;
      if (allocations.length && internalConnectionEnabled()) {
        return res.status(409).json({ error: "فك تخصيص السند المجمّع غير مدعوم أثناء الاتصال الداخلي.",
          errorEn: "Releasing a shared receipt allocation is unavailable in internal connection mode." });
      }
      reductions = allocations.length ? allocations : undefined;
      receiptTotal = 0;
    }
    if (reductions) {
      if (!reversesInvoicePayments && (beforeInvoice.status !== "issued" || status !== "issued" || clientId !== beforeInvoice.clientId)) {
        return res.status(409).json({ error: "تعديل تخصيص الدفعة متاح للفاتورة الصادرة مع العميل نفسه." });
      }
      for (const row of reductions) {
        if (linkedIds.has(row.id)) {
          receiptTotal -= row.before / 100;
          allocated += row.after / 100;
        } else {
          allocated -= (row.before - row.after) / 100;
        }
      }
      allocated = Number(allocated.toFixed(2));
      receiptTotal = Number(receiptTotal.toFixed(2));
    }
    if (allocated > 0 && (clientId !== beforeInvoice.clientId || status === "cancelled")) {
      return res.status(409).json({ error: "توجد دفعات موزّعة على الفاتورة. راجع توزيعها قبل تغيير العميل أو الإلغاء." });
    }
    const availableForReceipts = Number((total - effectiveAdvancePayment - allocated).toFixed(2));
    if (allocated > 0 && availableForReceipts < 0) {
      return res.status(409).json({ error: "الإجمالي الجديد أقل من المبلغ الموزّع على الفاتورة." });
    }
    if (!cancellingInvoice && !correction && receiptTotal > availableForReceipts) {
      return res.status(409).json(invoiceReceiptBalanceConflict(
        activeReceipts, total, effectiveAdvancePayment, availableForReceipts,
      ));
    }
    const resolvedStatus = resolveInvoiceStatus(
      status,
      effectiveAdvancePayment + allocated + receiptTotal,
      total
    );

    const updateData: any = {
      clientId,
      issueDate,
      dueDate: dueDate ?? null,
      status: resolvedStatus,
      subtotal: Number(subtotal.toFixed(2)),
      taxRate: Number(parsedTaxRate.toFixed(2)),
      taxAmount: Number(taxAmount.toFixed(2)),
      advancePayment: Number(effectiveAdvancePayment.toFixed(2)),
      total: Number(total.toFixed(2)),
      notes: notes ?? null,
      shipmentRef: resolvedShipmentRef,
      billOfLading: billOfLading ?? null,
      packageCount: packageCount ? parseInt(packageCount) : null,
      shipmentWeight: shipmentWeight
        ? parseFloat(shipmentWeight).toFixed(3)
        : null,
      portOfEntry: portOfEntry ?? null,
      importerExporterName: importerExporterName ?? null,
      updatedAt: new Date(),
    };

    if (
      typeof createdBy !== "undefined" &&
      createdBy !== null &&
      createdBy !== "" &&
      !Number.isNaN(Number(createdBy))
    ) {
      updateData.createdBy = Number(createdBy);
    }

    ensureSyncQueueTable();
    if (correction?.action === "trash") ensureDocumentDeletionState();
    const result = sqlite!.transaction(() => {
      const currentInvoice = getLocalDb().select().from(invoicesTable)
        .where(and(eq(invoicesTable.id, id), isNull(invoicesTable.deletedAt))).get();
      if (!currentInvoice) return { kind: "missing" } as const;

      const db = sqlite!;
      if (!cancellingInvoice && (clientId !== currentInvoice.clientId ||
          (status !== currentInvoice.status && (status === "cancelled" || status === "draft"))) &&
          (getActiveInvoiceReceipts(id).length || readAllocatedReceiptCents(db, id) > 0)) {
        throw new Error("ADVANCE_BALANCE_CHANGED");
      }
      if (readAllocatedReceiptCents(db, id) / 100 !== originalAllocated) throw new Error("ADVANCE_BALANCE_CHANGED");
      if (reversesInvoicePayments) {
        const currentReceipts = getActiveInvoiceReceipts(id);
        if (currentInvoice.status !== beforeInvoice.status || currentInvoice.clientId !== clientId ||
            Number(currentInvoice.advancePayment ?? 0) !== effectiveAdvancePayment ||
            currentReceipts.length !== activeReceipts.length ||
            currentReceipts.some((receipt, index) => receipt.id !== activeReceipts[index].id ||
              receipt.amount !== activeReceipts[index].amount)) {
          throw new Error("ADVANCE_BALANCE_CHANGED");
        }
        const directReceipts = cancellingInvoice
          ? getLocalDb().select({
              id: receiptsTable.id, number: receiptsTable.receiptNumber, amount: receiptsTable.amount,
            }).from(receiptsTable)
              .where(and(eq(receiptsTable.invoiceId, id), isNull(receiptsTable.deletedAt),
                ne(receiptsTable.status, "cancelled"))).all()
          : currentReceipts;
        if (cancellingInvoice && directReceipts.length && req.user?.role !== "admin") {
          const account = req.user && getLocalDb().select().from(usersTable)
            .where(eq(usersTable.id, req.user.userId)).get();
          if (!account?.permissions?.canEditReceipts) throw new Error("CANCEL_LINKED_RECEIPTS_PERMISSION");
        }
        for (const receipt of directReceipts) {
          if (readReceiptAllocations(db, receipt.id).length > 0) throw new Error("ADVANCE_BALANCE_CHANGED");
          const paymentReversalWhere = cancellingInvoice
            ? and(eq(receiptsTable.invoiceId, id), isNull(receiptsTable.deletedAt), ne(receiptsTable.status, "cancelled"))
            : activeInvoiceReceiptCondition(id);
          const cancelledReceipt = getLocalDb().update(receiptsTable).set({ status: "cancelled" })
            .where(and(paymentReversalWhere, eq(receiptsTable.id, receipt.id),
              eq(receiptsTable.clientId, clientId))).returning().get();
          if (!cancelledReceipt) throw new Error("ADVANCE_BALANCE_CHANGED");
          getLocalDb().delete(customerLedgerTableSqlite)
            .where(and(eq(customerLedgerTableSqlite.receiptId, receipt.id),
              eq(customerLedgerTableSqlite.entryType, "receipt"))).run();
          recordPaymentMovement(id, receipt.id, receipt.number, "cancel",
            Math.round(Number(receipt.amount) * 100), req.user);
          enqueueSyncChangeInTransaction({ entityType: "receipt", entityId: receipt.id, action: "update",
            payload: { receiptId: receipt.id, receiptNumber: receipt.number, invoiceId: id,
              clientId, amount: receipt.amount, status: "cancelled",
              receiptDate: cancelledReceipt.receiptDate, paymentMethod: cancelledReceipt.paymentMethod },
            userId: req.user?.userId });
        }
      }
      if (reductions) {
        if (currentInvoice.status !== (reversesInvoicePayments ? beforeInvoice.status : "issued") || currentInvoice.clientId !== clientId ||
            invoiceReceiptTotal(getActiveInvoiceReceipts(id)) !== (reversesInvoicePayments ? 0 : originalReceiptTotal)) {
          throw new Error("ADVANCE_BALANCE_CHANGED");
        }
        for (const change of reductions) {
          const receipt = getLocalDb().select().from(receiptsTable)
            .where(and(eq(receiptsTable.id, change.id), isNull(receiptsTable.deletedAt))).get();
          const lines = readReceiptAllocations(db, change.id);
          const previous = lines.find((line) => line.invoiceId === id);
          const linked = receipt?.invoiceId === id;
          const before = Math.round(Number(linked ? receipt?.amount : previous?.amount ?? 0) * 100);
          if (!receipt || receipt.status !== "issued" || receipt.clientId !== clientId ||
              (receipt.invoiceId != null && !linked) || before !== change.before || linked !== linkedIds.has(change.id)) {
            throw new Error("ADVANCE_BALANCE_CHANGED");
          }
          const receiptCents = Math.round(receipt.amount * 100);
          const otherCents = lines.filter((line) => line.invoiceId !== id)
            .reduce((sum, line) => sum + Math.round(line.amount * 100), 0);
          if (receiptCents < otherCents + change.after || (linked && lines.length > 0)) {
            throw new Error("ADVANCE_BALANCE_CHANGED");
          }
          if (linked) {
            db.prepare("UPDATE receipts SET invoice_id = NULL WHERE id = ?").run(change.id);
            db.prepare("UPDATE customer_ledger SET invoice_id = NULL WHERE receipt_id = ? AND entry_type = 'receipt'").run(change.id);
          }
          db.prepare("DELETE FROM advance_receipt_allocations WHERE receipt_id = ? AND invoice_id = ?").run(change.id, id);
          if (change.after > 0) {
            db.prepare("INSERT INTO advance_receipt_allocations (receipt_id, invoice_id, amount_cents) VALUES (?, ?, ?)")
              .run(change.id, id, change.after);
          }
          db.prepare(`
            INSERT INTO advance_receipt_conversions
              (request_id, source_invoice_id, receipt_id, amount_cents, customer_credit_cents, payment_method, plan_json)
            VALUES (?, ?, ?, ?, ?, ?, '{}')
            ON CONFLICT(receipt_id) DO UPDATE SET customer_credit_cents = excluded.customer_credit_cents
          `).run(`wallet:${randomUUID()}`, id, change.id, receiptCents, receiptCents - otherCents - change.after, receipt.paymentMethod);
          recordPaymentMovement(id, change.id, receipt.receiptNumber, "release", change.before - change.after, req.user);
          enqueueSyncChangeInTransaction({ entityType: "receipt", entityId: change.id, action: "update",
            payload: { invoiceId: id, releasedAmount: (change.before - change.after) / 100 }, userId: req.user?.userId });
        }
      }
      const latestAllocated = readAllocatedReceiptCents(db, id) / 100;
      let receiptAudit: InvoiceAuditChange | undefined;
      const latestReceipts = getActiveInvoiceReceipts(id);
      if (!cancellingInvoice && reductions && Number((effectiveAdvancePayment + latestAllocated + invoiceReceiptTotal(latestReceipts)).toFixed(2)) > total) {
        throw new Error("ADVANCE_BALANCE_CHANGED");
      }
      if (correction) {
        const selected = latestReceipts.find((receipt) => receipt.id === correction.id);
        const editing = correction.action === "edit";
        const nextAmount = editing ? correction.amount : 0;
        const afterTotal = Number((invoiceReceiptTotal(latestReceipts) - Number(selected?.amount ?? 0) + nextAmount).toFixed(2));

        if (!selected || Number(selected.amount) !== correction.expectedAmount ||
            currentInvoice.clientId !== clientId ||
            (editing ? latestReceipts.length !== 1 || nextAmount >= Number(selected.amount) : latestReceipts.length < 2) ||
            afterTotal > availableForReceipts) {
          return { kind: "conflict", receipts: latestReceipts } as const;
        }

        if (editing) {
          const receipt = getLocalDb().update(receiptsTable).set({ amount: nextAmount })
            .where(eq(receiptsTable.id, selected.id)).returning().get();
          if (!receipt) throw new Error("Receipt changed during correction");
          getLocalDb().delete(customerLedgerTableSqlite)
            .where(eq(customerLedgerTableSqlite.receiptId, receipt.id)).run();
          if (receipt.clientId !== null) {
            getLocalDb().insert(customerLedgerTableSqlite).values({
              clientId: receipt.clientId, invoiceId: id, receiptId: receipt.id,
              entryDate: receipt.receiptDate, entryType: "receipt",
              descriptionAr: `سند قبض رقم ${receipt.receiptNumber}`,
              descriptionEn: `Receipt ${receipt.receiptNumber}`,
              referenceType: "receipt", referenceNumber: receipt.receiptNumber,
              debit: 0, credit: nextAmount, balanceImpact: -nextAmount,
              createdBy: receipt.createdBy ?? null,
            }).run();
          }
          enqueueSyncChangeInTransaction({
            entityType: "receipt", entityId: receipt.id, action: "update",
            payload: { receiptId: receipt.id, receiptNumber: receipt.receiptNumber, invoiceId: id,
              clientId: receipt.clientId, amount: nextAmount, paymentMethod: receipt.paymentMethod,
              receiptDate: receipt.receiptDate, status: receipt.status },
            userId: req.user?.userId,
          });
        } else if (!changeDocumentDeletion("receipt", selected.id, false, req.user?.userId ?? null)) {
          throw new Error("Receipt could not be moved to trash");
        }

        receiptAudit = {
          field: "receiptCorrection", labelAr: "تصحيح سند القبض", labelEn: "Receipt correction",
          before: Number(selected.amount), after: editing ? nextAmount : null,
          messageAr: editing
            ? `تم تصحيح مبلغ السند ${selected.number} من ${selected.amount} إلى ${nextAmount}`
            : `تم نقل السند ${selected.number} بمبلغ ${selected.amount} إلى سلة المحذوفات`,
          messageEn: editing
            ? `Receipt ${selected.number} amount corrected from ${selected.amount} to ${nextAmount}`
            : `Receipt ${selected.number} for ${selected.amount} moved to trash`,
        };
      } else if (!cancellingInvoice && !reductions && invoiceReceiptTotal(latestReceipts) > availableForReceipts) {
        return { kind: "conflict", receipts: latestReceipts } as const;
      }

      const invoiceTotalCents = Math.round(total * 100);
      let paidCents = Math.round(effectiveAdvancePayment * 100) +
        Math.round(latestAllocated * 100) +
        Math.round(invoiceReceiptTotal(getActiveInvoiceReceipts(id)) * 100);
      const closingBalanceCents = invoiceTotalCents - paidCents;
      if (closingPayment && (currentInvoice.status !== beforeInvoice.status ||
          closingBalanceCents !== closingPayment.remainingCents)) throw closingPaymentConflict();
      if (status === "paid" && !correction && closingBalanceCents > 0) {
        createDirectClosingReceipt({
          clientId,
          invoiceId: id,
          amount: closingBalanceCents / 100,
          receiptDate: new Date().toLocaleDateString("sv-SE",{timeZone:"Asia/Qatar"}),
          createdBy: (closingPayment ? req.user?.userId : updateData.createdBy ?? req.user?.userId) ?? null,
          closingPayment,
        });
        paidCents += closingBalanceCents;
      }
      updateData.status = reopeningPaidInvoice ? "issued" : resolveInvoiceStatus(status, paidCents, invoiceTotalCents);
      Object.assign(updateData, draftIssueDates(currentInvoice, {
        status:updateData.status, issueDate, dueDate
      }));
      const invoice = getLocalDb().update(invoicesTable).set(updateData)
        .where(eq(invoicesTable.id, id)).returning().get();
      if (!invoice) throw new Error("Invoice changed during update");

      getLocalDb()
        .delete(invoiceItemsTable)
        .where(eq(invoiceItemsTable.invoiceId, id)).run();

      const insertedItems = (items ?? []).map((item: {
        description: string;
        quantity: number;
        unitPrice: number;
      }) => {
        const qty = parseFloat(String(item.quantity));
        const price = parseFloat(String(item.unitPrice));
        const itemTotal = qty * price;
        const inserted = getLocalDb().insert(invoiceItemsTable).values({
          invoiceId: invoice.id,
          description: item.description,
          quantity: Number(qty.toFixed(3)),
          unitPrice: Number(price.toFixed(2)),
          total: Number(itemTotal.toFixed(2)),
        }).returning().get();
        if (!inserted) throw new Error("Invoice item insert failed");
        return formatItem(inserted);
      });

      const auditChanges = buildInvoiceAuditChanges({
        beforeInvoice: currentInvoice,
        afterInvoice: invoice,
        beforeItems,
        afterItems: insertedItems,
      });

      if (receiptAudit) auditChanges.changes.push(receiptAudit);
      if (auditChanges.changes.length > 0) {
        getLocalDb().insert(invoiceAuditLogsTableSqlite).values({
          invoiceId: invoice.id,
          action: "updated",
          userId: req.user?.userId ?? null,
          username: req.user?.username ?? null,
          userEmail: req.user?.email ?? null,
          userPhone: req.user?.phone ?? null,
          changesJson: JSON.stringify(auditChanges),
          createdAt: new Date(),
        }).run();
      }

      enqueueSyncChangeInTransaction({
        entityType: "invoice",
        entityId: invoice.id,
        action: "update",
        payload: {
          invoiceId: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          shipmentRef: invoice.shipmentRef,
          clientId: invoice.clientId,
          total: invoice.total,
          status: invoice.status,
          updatedAt: invoice.updatedAt,
        },
        userId: req.user?.userId,
      });

      return { kind: "saved", invoice, insertedItems } as const;
    }).immediate();

    if (result.kind === "missing") {
      return res.status(404).json({ error: "Invoice not found" });
    }
    if (result.kind === "conflict") {
      return res.status(409).json(invoiceReceiptBalanceConflict(
        result.receipts, total, effectiveAdvancePayment, availableForReceipts,
      ));
    }
    const { invoice, insertedItems } = result;
    res.json({
      ...formatInvoice(invoice, client.name),
      items: insertedItems,
    });
  } catch (err) {
    if (err instanceof ClosingPaymentError) {
      return res.status(err.status).json({ error: err.ar, errorEn: err.en });
    }
    if (err instanceof Error && err.message === "CANCEL_LINKED_RECEIPTS_PERMISSION") {
      return res.status(403).json({ error: "يلزم إذن تعديل سندات القبض لإلغاء الفاتورة المرتبطة." });
    }
    if (err instanceof Error && err.message === "ADVANCE_BALANCE_CHANGED") {
      return res.status(409).json({ error: "تغيّر مبلغ الدفعات الموزّعة. راجع الفاتورة ثم أعد الحفظ." });
    }
    if (err instanceof Error && err.message.startsWith("DRAFT_RECEIPT_CONFLICT:")) {
      return res.status(409).json({ error: err.message });
    }
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }

  return undefined;
});

// Soft delete invoice (move to trash)
router.delete("/invoices/:id", async (req, res) => {
  try {
    if (rejectClientWrite(req, res)) return;
    const id = parseInt(String(req.params.id), 10);
     const [oldInvoice] = await getLocalDb()
      .select()
      .from(invoicesTable)
      .where(eq(invoicesTable.id, id));
    if (!changeDocumentDeletion("invoice", id, false, req.user?.userId ?? null)) {
      res.status(404).json({ error: "Invoice not found" });
      return;
    }

    await getLocalDb().insert(invoiceAuditLogsTableSqlite).values({
        invoiceId: id,
        action: "deleted",
        userId: req.user?.userId ?? null,
        username: req.user?.username ?? null,
        userEmail: req.user?.email ?? null,
        userPhone: req.user?.phone ?? null,
        changesJson: JSON.stringify({
          before: oldInvoice,
          after: { status: "cancelled", deletedAt: new Date(), linkedReceipts: "cancelled and moved to trash" },
        }),
        createdAt: new Date(),
      });

    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export function formatInvoice(inv: typeof invoicesTable.$inferSelect & { createdByName?: string | null; createdByNameEn?: string | null }, clientName: string) {
  if (sqlite) ensureAdvanceAllocationTables(sqlite);
  return {
    id: inv.id,
    invoiceNumber: inv.invoiceNumber,
    clientId: inv.clientId,
    clientName,
    issueDate: inv.issueDate,
    dueDate: inv.status === "draft" ? null : inv.dueDate ?? null,
    status: inv.status,
    subtotal: Number(inv.subtotal ?? 0),
    taxRate: Number(inv.taxRate ?? 0),
    taxAmount: Number(inv.taxAmount ?? 0),
    total: Number(inv.total ?? 0),
    advancePayment: Number(inv.advancePayment ?? 0),
    allocatedReceiptAmount: sqlite ? readAllocatedReceiptCents(sqlite, inv.id) / 100 : 0,
    notes: inv.notes ?? null,
    shipmentRef: inv.shipmentRef ?? null,
    billOfLading: inv.billOfLading ?? null,
    packageCount: inv.packageCount ?? null,
    shipmentWeight: inv.shipmentWeight ? Number(inv.shipmentWeight) : null,
    portOfEntry: inv.portOfEntry ?? null,
    importerExporterName: inv.importerExporterName ?? null,
    createdBy: inv.createdBy ?? null,
    createdByName: (inv as any).createdByName ?? null,
    deletedAt: inv.deletedAt ? inv.deletedAt.toISOString() : null,
    createdAt: inv.createdAt ? inv.createdAt.toISOString() : null,
    updatedAt: inv.updatedAt ? inv.updatedAt.toISOString() : null,
  };
}

export function formatItem(item: typeof invoiceItemsTable.$inferSelect) {
  return {
    id: item.id,
    invoiceId: item.invoiceId,
    description: item.description,
    quantity: Number(item.quantity ?? 0),
    unitPrice: Number(item.unitPrice ?? 0),
    total: Number(item.total ?? 0),
  };
}

function getShipmentBase(value: unknown) {
  return String(value ?? "").trim()
    .replace(/^\(\d+\)\s*/, "")
    .replace(/(?:\s*\(\s*\d+\s*\))+$/, "")
    .replace(/\s*[-/]\s*\d+$/, "")
    .replace(/[^a-zA-Z0-9]/g, "");
}

function normalizeShipmentFullNumber(value: string | null | undefined) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getDeclarationSuffixNumber(value: unknown, declarationBaseNumber: string) {
  const normalized = String(value ?? "")
    .trim()
    .replace(/\s+/g, "");

  if (normalized === declarationBaseNumber) return 0;

  const match = normalized.match(
    new RegExp(
      `^${escapeRegExp(declarationBaseNumber)}(?:[-/]\\d+)?(?:\\(\\d+\\))*\\((\\d+)\\)$`
    )
  );

  if (!match) return null;

  const suffix = Number.parseInt(match[1], 10);
  return Number.isFinite(suffix) ? suffix : null;
}

async function generateNextDeclarationNumber(
  requestedDeclarationNumber: unknown,
  excludeInvoiceId?: number
) {
  const requested = String(requestedDeclarationNumber ?? "").trim();
  const declarationBaseNumber = getShipmentBase(requested);

  if (!requested || !declarationBaseNumber) {
    return requested || null;
  }

  const allInvoices = await getLocalDb().select().from(invoicesTable);
  const matchingInvoices = allInvoices.filter((inv: any) => {
    if (excludeInvoiceId && String(inv.id) === String(excludeInvoiceId)) return false;
    return getShipmentBase(inv.shipmentRef) === declarationBaseNumber;
  });

  if (matchingInvoices.length === 0) {
    return requested;
  }

  const normalizedRequested = normalizeShipmentFullNumber(requested);
  if (
    normalizedRequested !== normalizeShipmentFullNumber(declarationBaseNumber) &&
    !matchingInvoices.some((inv) => normalizeShipmentFullNumber(inv.shipmentRef) === normalizedRequested)
  ) {
    return requested;
  }

  const maxSuffix = matchingInvoices.reduce((max, inv: any) => {
    const suffix = getDeclarationSuffixNumber(inv.shipmentRef, declarationBaseNumber);
    return Math.max(max, suffix ?? 0);
  }, 0);

  return `${requested} (${maxSuffix + 1})`;
}

router.post("/invoices/import", requireAuth, async (req, res) => {
  try {
    if (rejectClientWrite(req, res)) return;
    const rows = req.body.data;

    if (!Array.isArray(rows)) {
      return res.status(400).json({ error: "Invalid data" });
    }

    let inserted = 0;
    let updated = 0;
    const invoiceIdMap: Record<string, number> = {};
    const clientIdMap = req.body.clientIdMap as Record<string, number> | undefined;
    let skipped = 0;
    const errors: Array<{ invoiceNumber: string; reason: string }> = [];

    for (const row of rows) {

      // A suffix is part of the declaration identity during backup import.
      // Do not collapse 123...-1, 123.../1 or 123...(1) into the base declaration.
      const shipmentRef = String(row.shipmentRef ?? "").trim() || null;
      const [existing] = await getLocalDb()
        .select()
        .from(invoicesTable)
        .where(
          shipmentRef
            ? eq(invoicesTable.shipmentRef, shipmentRef)
            : eq(invoicesTable.invoiceNumber, "__never_match__")
        )
        .limit(1);
      const requestedClientId = clientIdMap
        ? Number(clientIdMap[String(row.clientId)])
        : Number(row.clientId);

      const [clientExists] = await getLocalDb()
        .select()
        .from(clientsTable)
        .where(eq(clientsTable.id, requestedClientId))
        .limit(1);

      if (!clientExists) {
        skipped++;
        errors.push({ invoiceNumber: String(row.invoiceNumber ?? ""), reason: "Client not found" });
        continue;
      }
      const safeClientId = requestedClientId;

      // Keep an existing invoice's number stable; ledger and receipts may refer to it.
      let finalInvoiceNumber = existing?.invoiceNumber ?? String(row.invoiceNumber);

      const [sameInvoiceNumber] = await getLocalDb()
        .select()
        .from(invoicesTable)
        .where(eq(invoicesTable.invoiceNumber, finalInvoiceNumber))
        .limit(1);

      if (
        sameInvoiceNumber &&
        sameInvoiceNumber.id !== existing?.id
      ) {
        const baseInvoice = String(row.invoiceNumber).replace(/\(\d+\)$/, "");
        let counter = 1;

        while (true) {
          const candidate = `${baseInvoice} (${counter})`;

          const [existsCandidate] = await getLocalDb()
            .select()
            .from(invoicesTable)
            .where(eq(invoicesTable.invoiceNumber, candidate))
            .limit(1);

          if (!existsCandidate) {
            finalInvoiceNumber = candidate;
            break;
          }

          counter++;
        }
      }

      const values = {
        shipmentRef,
        invoiceNumber: finalInvoiceNumber,
        clientId: safeClientId,
        issueDate: row.issueDate ? String(row.issueDate) : new Date().toISOString().slice(0, 10),
        dueDate: existing && shipmentRef && existing.status !== "draft" && row.dueDate ? String(row.dueDate) : null,
        subtotal: Number(row.subtotal ?? 0),
        taxRate: Number(row.taxRate ?? 0),
        taxAmount: Number(row.taxAmount ?? 0),
        total:
          Number(row.subtotal ?? 0) + Number(row.taxAmount ?? 0) > 0
            ? Number(row.subtotal ?? 0) + Number(row.taxAmount ?? 0)
            : Number(row.total ?? 0),
        advancePayment: Number(row.advancePayment ?? 0),
        notes: row.notes ? String(row.notes) : null,
        createdBy: row.createdBy ?? req.user?.userId ?? null,
        deletedAt: null,
        updatedAt: new Date(),
      };

      let invoiceId: number;

      if (existing && shipmentRef) {

        await getLocalDb()
          .update(invoicesTable)
          .set(values)
          .where(eq(invoicesTable.id, existing.id));

        invoiceId = existing.id;

        await getLocalDb()
          .delete(invoiceItemsTable)
          .where(eq(invoiceItemsTable.invoiceId, invoiceId));

        updated++;
      } else {
        const [created] = await getLocalDb()
          .insert(invoicesTable)
          .values({
            ...values,
            createdAt: new Date(),
          })
          .returning();

        invoiceId = created.id;

          const invoiceAmount = getOriginalInvoiceTotal(values);

          await getLocalDb().insert(customerLedgerTableSqlite).values({
            clientId: values.clientId,

            invoiceId: created.id,
            receiptId: null,

            entryDate: new Date().toISOString().split("T")[0],

            entryType: "invoice",

            descriptionAr: invoiceDescriptionAr(created.invoiceNumber),
            descriptionEn: `Invoice ${created.invoiceNumber}`,

            referenceType: "invoice",
            referenceNumber: created.invoiceNumber,

            debit: invoiceAmount,
            credit: 0,

            balanceImpact: invoiceAmount,

            createdBy: null,
          });

          if (Number(values.advancePayment ?? 0) > 0) {
            await getLocalDb().insert(customerLedgerTableSqlite).values({
              clientId: values.clientId,
              invoiceId: created.id,
              receiptId: null,

              entryDate: new Date().toISOString().split("T")[0],
              entryType: "advance_payment",

              descriptionAr: advancePaymentDescriptionAr(created.invoiceNumber),
              descriptionEn: `Advance payment for invoice ${created.invoiceNumber}`,

              referenceType: "invoice",
              referenceNumber: created.invoiceNumber,

              debit: 0,
              credit: Number(values.advancePayment ?? 0),

              balanceImpact: -Number(values.advancePayment ?? 0),

              createdBy: null,
            });
          }

        inserted++;
      }

      if (Array.isArray(row.items) && row.items.length > 0) {
        await getLocalDb().insert(invoiceItemsTable).values(
          row.items.map((item: any) => ({
            invoiceId,
            description: String(item.description ?? ""),
            quantity: Number(item.quantity ?? 0),
            unitPrice: Number(item.unitPrice ?? 0),
            total: Number(
              item.total ??
              Number(item.quantity ?? 0) * Number(item.unitPrice ?? 0)
            ),
          }))
        );
      }
      if (row.id !== null && row.id !== undefined) {
        invoiceIdMap[String(row.id)] = invoiceId;
      }
    }

    return res.json({ ok: true, inserted, updated, skipped, errors, invoiceIdMap });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Import failed" });
  }
});
export default router;
