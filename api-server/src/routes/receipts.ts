import { internalConnectionEnabled } from "../utils/connection-state";
import { invoiceAuditLogsTableSqlite } from "../../../lib/db/src/schema/invoices-sqlite";
import { ensureSyncQueueTable } from "../utils/ensure-sync-queue-table";
import {nextLocalReceiptNumber,uniqueLocalReceiptNumber,receiptNumberBase} from '../utils/receipt-sync-identity';
import { getLocalDb } from "../utils/local-db";
import { Router, type IRouter } from "express";
import { sqlite, receiptsTable, clientsTable, invoicesTable, customerLedgerTableSqlite, usersTable, syncQueueTable } from "@workspace/db";
import { eq, desc, isNull, and, ne, or, sql } from "drizzle-orm";
import { requireAuth } from "../middleware/auth";
import { enqueueSyncChangeInTransaction } from "../utils/sync-queue";
import { refreshAndQueueInvoicePaymentStatus } from "../utils/invoice-payment-state";
import { ensureAdvanceAllocationTables, hasManagedAdvanceAllocation, readAllocatedReceiptCents, readReceiptAllocationDetails, readAdvanceReceiptImporter } from "../utils/advance-payment-sqlite";
import { changeDocumentDeletion } from "../utils/document-deletion-sync";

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

function removeUniqueActiveReceiptPerInvoice() {
  if (!sqlite) return;

  try {
    sqlite.exec("DROP INDEX IF EXISTS receipts_invoice_id_unique_active;");
  } catch (error) {
    console.error("Failed to remove receipts invoice unique index:", error);
  }
}

removeUniqueActiveReceiptPerInvoice();

try {
  sqlite?.exec(`ALTER TABLE receipts ADD COLUMN created_by INTEGER;`);
} catch {}

try {
  sqlite?.exec(`ALTER TABLE receipts ADD COLUMN status TEXT NOT NULL DEFAULT 'issued';`);
} catch {}

type ReceiptStatus = "draft" | "issued" | "cancelled";

function normalizeReceiptStatus(value: unknown, fallback: ReceiptStatus = "draft"): ReceiptStatus {
  return value === "cancelled" ? "cancelled" : value === "issued" ? "issued" : value === "draft" ? "draft" : fallback;
}

function deleteReceiptLedgerEntry(receiptId: number) {
  getLocalDb()
    .delete(customerLedgerTableSqlite)
    .where(eq(customerLedgerTableSqlite.receiptId, receiptId)).run();
}

export function syncIssuedReceiptLedgerEntry(receipt: typeof receiptsTable.$inferSelect) {
  deleteReceiptLedgerEntry(receipt.id);

  if (receipt.deletedAt != null || receipt.status !== "issued" || receipt.clientId === null) return;

  getLocalDb().insert(customerLedgerTableSqlite).values({
    clientId: receipt.clientId,
    invoiceId: receipt.invoiceId ?? null,
    receiptId: receipt.id,
    entryDate: receipt.receiptDate,
    entryType: "receipt",
    descriptionAr: `سند قبض رقم ${receipt.receiptNumber}`,
    descriptionEn: `Receipt ${receipt.receiptNumber}`,
    referenceType: "receipt",
    referenceNumber: receipt.receiptNumber,
    debit: 0,
    credit: Number(receipt.amount ?? 0),
    balanceImpact: -Number(receipt.amount ?? 0),
    createdBy: receipt.createdBy ?? null,
  }).run();
}

async function findActiveReceiptByInvoiceId(invoiceId: number) {
  const rows = await getLocalDb()
    .select()
    .from(receiptsTable)
    .leftJoin(invoicesTable, eq(receiptsTable.invoiceId, invoicesTable.id))
    .leftJoin(clientsTable, eq(receiptsTable.clientId, clientsTable.id))
    .leftJoin(usersTable, eq(usersTable.id, receiptsTable.createdBy))
    .where(
      and(
        eq(receiptsTable.invoiceId, invoiceId),
        isNull(receiptsTable.deletedAt),
        ne(receiptsTable.status, "cancelled"),
      ),
    )
    .orderBy(sql`CASE WHEN ${receiptsTable.status} = 'draft' THEN 0 ELSE 1 END`, desc(receiptsTable.id))
    .limit(1);

  return rows[0] ?? null;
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

function getReceiptInvoiceBalance(invoice: typeof invoicesTable.$inferSelect, excludeReceiptId?: number) {
  if (!sqlite) throw new Error("SQLite unavailable");
  ensureAdvanceAllocationTables(sqlite);
  const filters = [eq(receiptsTable.invoiceId, invoice.id), isNull(receiptsTable.deletedAt), eq(receiptsTable.status, "issued")];
  if (excludeReceiptId !== undefined) filters.push(ne(receiptsTable.id, excludeReceiptId));
  const linkedCents = getLocalDb().select({ amount: receiptsTable.amount }).from(receiptsTable)
    .where(and(...filters)).all().reduce((sum, row) => sum + Math.round(Number(row.amount ?? 0) * 100), 0);
  return Math.round(getOriginalInvoiceTotal(invoice) * 100) -
    Math.round(Number(invoice.advancePayment ?? 0) * 100) -
    readAllocatedReceiptCents(sqlite, invoice.id) - linkedCents;
}

function validateReceiptDoesNotExceedRemaining(
  invoiceId: number | null,
  amount: unknown,
  excludeReceiptId?: number,
  clientId?: number | null,
  status: ReceiptStatus = "issued",
) {
  const amountNumber = Number(amount);
  const amountCents = Math.round(amountNumber * 100);
  if (status === "issued" && (!Number.isSafeInteger(amountCents) || amountCents <= 0 || Math.abs(amountNumber * 100 - amountCents) > 0.000001)) {
    return { ok: false as const, status: 400, error: "أدخل مبلغ قبض موجبًا بدقة منزلتين عشريتين.", errorEn: "Enter a positive receipt amount with at most two decimals." };
  }
  if (status === "issued" && clientId === null) {
    return { ok: false as const, status: 400, error: "اختر عميل السند قبل تسجيل القبض.", errorEn: "Choose a customer before issuing the receipt." };
  }
  if (invoiceId === null || status === "cancelled") return { ok: true as const };

  const invoice = getLocalDb().select().from(invoicesTable)
    .where(and(eq(invoicesTable.id, invoiceId), isNull(invoicesTable.deletedAt))).get();
  if (!invoice) return { ok: false as const, status: 400, error: "الفاتورة المرتبطة غير موجودة.", errorEn: "Linked invoice not found." };
  if (clientId !== undefined && invoice.clientId !== clientId) {
    return { ok: false as const, status: 409, error: "عميل السند يجب أن يطابق عميل الفاتورة.", errorEn: "The receipt customer must match the invoice customer." };
  }
  if (invoice.status === "cancelled" || (status === "issued" && invoice.status === "draft")) {
    return { ok: false as const, status: 409, error: "أصدر الفاتورة أولاً قبل تسجيل القبض عليها.", errorEn: "Issue the invoice before recording its payment." };
  }
  const remainingCents = status === "issued" ? getReceiptInvoiceBalance(invoice, excludeReceiptId) : 0;
  if (status === "issued" && amountCents > remainingCents) {
    return { ok: false as const, status: 400, error: "قيمة سند القبض أكبر من المتبقي على الفاتورة",
      errorEn: "Receipt amount exceeds the remaining invoice balance", remainingAmount: Math.max(0, remainingCents) / 100 };
  }
  return { ok: true as const, remainingAmount: remainingCents / 100 };
}

function assertReceiptCanBeSaved(invoiceId: number | null, amount: unknown, receiptId: number | undefined,
  clientId: number | null, status: ReceiptStatus) {
  const result = validateReceiptDoesNotExceedRemaining(invoiceId, amount, receiptId, clientId, status);
  if (!result.ok) throw Object.assign(new Error(result.error), { receiptStatusCode: result.status, errorEn: result.errorEn });
  if (invoiceId === null || status !== "draft") return;

  const draft = getLocalDb().select({ id: receiptsTable.id }).from(receiptsTable)
    .where(and(eq(receiptsTable.invoiceId, invoiceId), eq(receiptsTable.status, "draft"),
      isNull(receiptsTable.deletedAt), receiptId === undefined ? undefined : ne(receiptsTable.id, receiptId))).get();
  if (draft) throw Object.assign(new Error("توجد مسودة سند لهذه الفاتورة."), {
    receiptStatusCode: 409, receiptId: draft.id, errorEn: "A draft receipt already exists for this invoice.",
  });
}

export async function refreshInvoicePaidStatus(invoiceId: number | null | undefined) {
  refreshAndQueueInvoicePaymentStatus(invoiceId);
}

function enqueueReceiptSyncChangeIfNeeded(input: {
  operation: "create" | "update";
  receipt: typeof receiptsTable.$inferSelect;
  userId?: number | string | null;
}) {
  const existing = getLocalDb()
    .select({ id: syncQueueTable.id })
    .from(syncQueueTable)
    .where(
      and(
        eq(syncQueueTable.entityType, "receipt"),
        eq(syncQueueTable.entityId, String(input.receipt.id)),
        eq(syncQueueTable.operation, input.operation),
        eq(syncQueueTable.status, "pending"),
      ),
    )
    .limit(1).all();

  if (existing.length > 0) return;

  console.log("[SYNC][QUEUE][RECEIPT]", {
    operation: input.operation,
    receiptId: input.receipt.id,
  });

  enqueueSyncChangeInTransaction({
    entityType: "receipt",
    entityId: input.receipt.id,
    action: input.operation,
    payload: {
      receiptId: input.receipt.id,
      receiptNumber: input.receipt.receiptNumber,
      invoiceId: input.receipt.invoiceId ?? null,
      clientId: input.receipt.clientId,
      amount: input.receipt.amount,
      paymentMethod: input.receipt.paymentMethod,
      receiptDate: input.receipt.receiptDate,
      status: input.receipt.status,
    },
    userId: input.userId ?? null,
  });
}

async function generateReceiptNumber(): Promise<string> {
  return nextLocalReceiptNumber(sqlite,new Date().getFullYear());
}

// List all receipts (non-deleted)
router.get("/receipts", requireAuth, async (req, res) => {
  try {
    const clientScope = await getClientScope(req);
    if (clientScope && (!clientScope.clientId || clientScope.permissions?.canViewReceipts === false)) {
      return res.status(403).json({ error: "Receipts are not allowed for this client user" });
    }
    const clientId = clientScope?.clientId ?? (req.query.clientId ? parseInt(req.query.clientId as string) : null);
    const isAdmin = req.user!.role === "admin" || req.user!.role === "supervisor" || req.user!.role === "client";
    const userId = req.user!.userId;

    const buildFilters = (extra: ReturnType<typeof and>[] = []) => {
      const filters: ReturnType<typeof and>[] = [isNull(receiptsTable.deletedAt), ...extra];
      if (!isAdmin) filters.push(or(
        eq(invoicesTable.createdBy, userId),
        and(isNull(receiptsTable.invoiceId), eq(receiptsTable.createdBy, userId)),
      ));
      return and(...filters);
    };

    let rows;

    if (clientId) {
      rows = await getLocalDb()
        .select()
        .from(receiptsTable)
        .leftJoin(invoicesTable, eq(receiptsTable.invoiceId, invoicesTable.id))
        .leftJoin(clientsTable, eq(receiptsTable.clientId, clientsTable.id))
        .leftJoin(usersTable, eq(usersTable.id, receiptsTable.createdBy))
        .where(buildFilters([or(eq(receiptsTable.clientId, clientId),
          and(isNull(receiptsTable.clientId), eq(invoicesTable.clientId, clientId)))]))
        .orderBy(desc(receiptsTable.id));
    } else {
      rows = await getLocalDb()
        .select()
        .from(receiptsTable)
        .leftJoin(invoicesTable, eq(receiptsTable.invoiceId, invoicesTable.id))
        .leftJoin(clientsTable, eq(receiptsTable.clientId, clientsTable.id))
        .leftJoin(usersTable, eq(usersTable.id, receiptsTable.createdBy))
        .where(buildFilters())
        .orderBy(desc(receiptsTable.id));
    }

    //----------------------------------------------
    const data = await Promise.all(
      rows.map(async (row) => {
        const [client] = await getLocalDb()
          .select()
          .from(clientsTable)
          .where(eq(clientsTable.id, Number(row.receipts.clientId)));

        let clientName = client?.name || "";
        let invoiceClient: typeof client | undefined = undefined;

        if (!clientName && row.invoices?.clientId) {
          [invoiceClient] = await getLocalDb()
            .select()
            .from(clientsTable)
            .where(eq(clientsTable.id, Number(row.invoices.clientId)));

          clientName = invoiceClient?.name || "";
        }

        console.log("ROW RECEIPT CLIENT ID:", row.receipts.clientId);
        console.log("ROW INVOICE CLIENT ID:", row.invoices?.clientId);
        console.log("CLIENT OBJECT:", client);
        console.log("INVOICE CLIENT OBJECT:", invoiceClient);
        console.log("FINAL CLIENT NAME:", clientName);

        return formatReceipt(
          row.receipts,
          clientName || "لا يوجد",
          row.invoices?.invoiceNumber || null,
          row.users?.displayNameEn || row.users?.displayName || "—",
          row.invoices?.importerExporterName ?? null,
        );
      }),
    );
    //------------------------------------------------------
    console.log("DATA AFTER FORMAT:", data);
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }

  return undefined;
});

router.get("/receipts/by-invoice/:invoiceId", requireAuth, async (req, res) => {
  try {
    const invoiceId = Number(req.params.invoiceId);

    if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0) {
      return res.status(400).json({ error: "Invalid invoice id" });
    }

    const clientScope = await getClientScope(req);
    if (clientScope && (!clientScope.clientId || clientScope.permissions?.canViewReceipts === false)) {
      return res.status(403).json({ error: "Receipts are not allowed for this client user" });
    }
    const isAdmin = req.user!.role === "admin" || req.user!.role === "supervisor" || req.user!.role === "client";
    const userId = req.user!.userId;

    const invoiceRows = await getLocalDb()
      .select()
      .from(invoicesTable)
      .where(and(isNull(invoicesTable.deletedAt),
        isAdmin
          ? clientScope
            ? and(eq(invoicesTable.id, invoiceId), eq(invoicesTable.clientId, clientScope.clientId))
            : eq(invoicesTable.id, invoiceId)
          : and(eq(invoicesTable.id, invoiceId), eq(invoicesTable.createdBy, userId)),
      ))
      .limit(1);

    if (!invoiceRows.length) {
      return res.status(404).json({ error: "Invoice not found" });
    }
    if (invoiceRows[0].status === "cancelled") {
      return res.status(409).json({ error: "Restore the invoice before linking a receipt" });
    }

    const row = await findActiveReceiptByInvoiceId(invoiceId);
    if (!clientScope && req.query.forCollection === "1" && row?.receipts.status !== "draft" &&
        invoiceRows[0].status === "issued") {
      const remainingCents = getReceiptInvoiceBalance(invoiceRows[0]);
      if (remainingCents > 0) return res.json({ remainingAmount: remainingCents / 100 });
    }

    if (!row) {
      return res.json(null);
    }

    return res.json(
      formatReceipt(
        row.receipts,
        row.clients?.name || "",
        row.invoices?.invoiceNumber || null,
      ),
    );
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Create receipt
function availableReceiptInvoices(clientId: number) {
  ensureAdvanceAllocationTables(sqlite!);
  const rows = sqlite!.prepare(`
    SELECT id, invoice_number AS number, issue_date AS date, subtotal,
      tax_amount AS taxAmount, total, advance_payment AS advancePayment,
      COALESCE((SELECT SUM(ROUND(r.amount * 100)) FROM receipts r
        WHERE r.invoice_id = i.id AND r.status = 'issued' AND r.deleted_at IS NULL), 0) AS directCents
    FROM invoices i
    WHERE client_id = ? AND status = 'issued' AND deleted_at IS NULL
    ORDER BY issue_date, id
  `).all(clientId) as { id: number; number: string; date: string; subtotal: number;
    taxAmount: number; total: number; advancePayment: number; directCents: number }[];
  return rows.map((invoice) => ({
    id: invoice.id, number: invoice.number, date: invoice.date,
    remainingCents: Math.round(getOriginalInvoiceTotal(invoice) * 100)
      - Math.round(Number(invoice.advancePayment ?? 0) * 100)
      - invoice.directCents - readAllocatedReceiptCents(sqlite!, invoice.id),
  })).filter(({ remainingCents }) => remainingCents > 0);
}

function canAllocateReceipt(userId: number) {
  const account = getLocalDb().select().from(usersTable).where(eq(usersTable.id, userId)).get();
  return Boolean(account && account.role !== "client" && (account.role === "admin" ||
    (account.permissions?.canEditInvoices && account.permissions?.canEditReceipts)));
}

router.get("/receipts/allocation-invoices/:clientId", requireAuth, (req, res) => {
  if (rejectClientWrite(req, res)) return;
  const clientId = Number(req.params.clientId);
  if (!Number.isSafeInteger(clientId) || clientId <= 0) return res.sendStatus(400);
  if (!sqlite || internalConnectionEnabled()) return res.sendStatus(503);
  if (!canAllocateReceipt(req.user!.userId)) return res.sendStatus(403);
  return res.json(availableReceiptInvoices(clientId));
});

router.post("/receipts/check-balance", requireAuth, (req, res) => {
  if (rejectClientWrite(req, res)) return;
  const { clientId, invoiceId, amount, receiptId } = req.body ?? {};
  if (!Number.isSafeInteger(clientId) || clientId <= 0 ||
      !Number.isSafeInteger(invoiceId) || invoiceId <= 0 ||
      (receiptId !== undefined && (!Number.isSafeInteger(receiptId) || receiptId <= 0))) {
    return res.status(400).json({ error: "Invalid receipt or invoice reference" });
  }
  const balance = validateReceiptDoesNotExceedRemaining(invoiceId, amount, receiptId, clientId);
  if (!balance.ok) {
    return res.status(balance.status).json({
      error: balance.error, errorEn: balance.errorEn, remainingAmount: balance.remainingAmount,
    });
  }
  return res.json({ remainingAmount: balance.remainingAmount });
});

router.post("/receipts", requireAuth, async (req, res) => {
  try {
    if (rejectClientWrite(req, res)) return;
    const invoiceId =
      req.body.invoiceId === "" ||
      req.body.invoiceId === null ||
      req.body.invoiceId === undefined
        ? null
        : Number(req.body.invoiceId);

    if (invoiceId !== null && Number.isNaN(invoiceId)) {
      return res.status(400).json({ error: "Invalid invoiceId" });
    }

    const receiptStatus = normalizeReceiptStatus(req.body.status, "draft");

    const clientId =
      req.body.clientId
        ? Number(req.body.clientId)
        : invoiceId
          ? (
              await getLocalDb()
                .select()
                .from(invoicesTable)
                .where(eq(invoicesTable.id, invoiceId))
            )[0]?.clientId ?? null
          : null;

    if (clientId === null || !Number.isSafeInteger(clientId) || clientId <= 0) {
      return res.status(400).json({ error: "A valid clientId is required" });
    }

    if (req.body.allocation !== undefined) {
      if (!sqlite || internalConnectionEnabled()) return res.status(409).json({
        error: "التوزيع من السند متاح عند استخدام قاعدة ليدجر المحلية.", errorEn: "Receipt allocation requires the local Ledger database.",
      });
      const { requestId, lines } = req.body.allocation ?? {};
      const amount = Number(req.body.amount);
      const amountCents = Math.round(amount * 100);
      const date = req.body.receiptDate;
      const method = req.body.paymentMethod;
      if (invoiceId !== null || receiptStatus !== "issued" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(requestId)) || !Array.isArray(lines) || !lines.length ||
          !Number.isSafeInteger(amountCents) || amountCents <= 0 || Math.abs(amount - amountCents / 100) > 0.000001 ||
          typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
          !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date ||
          !["cash", "transfer", "check"].includes(method) ||
          lines.some(line => !line || !Number.isSafeInteger(line.invoiceId) || line.invoiceId <= 0 ||
            !Number.isSafeInteger(line.cents) || line.cents <= 0) ||
          new Set(lines.map(line => line.invoiceId)).size !== lines.length ||
          lines.reduce((sum, line) => sum + line.cents, 0) > amountCents) {
        return res.status(400).json({ error: "بيانات توزيع السند غير صالحة.", errorEn: "Invalid receipt allocation." });
      }
      const db = sqlite;
      const local = getLocalDb();
      const user = req.user!;
      const normalizedLines = lines.map(({ invoiceId: id, cents }) => ({ invoiceId: id, cents }));
      const creditCents = amountCents - normalizedLines.reduce((sum, line) => sum + line.cents, 0);
      const key = `multi:${requestId}`;
      const notes = req.body.notes || null;
      const plan = JSON.stringify({ clientId, amountCents, date, method, notes, lines: normalizedLines });
      ensureAdvanceAllocationTables(db);
      ensureSyncQueueTable();

      if (!canAllocateReceipt(user.userId)) return res.sendStatus(403);
      const saved = db.transaction(() => {
        const previous = db.prepare("SELECT receipt_id AS id, plan_json AS plan FROM advance_receipt_conversions WHERE request_id = ?")
          .get(key) as { id: number; plan: string } | undefined;
        if (previous) {
          if (previous.plan !== plan) return null;
          const receipt = local.select().from(receiptsTable).where(and(eq(receiptsTable.id, previous.id), isNull(receiptsTable.deletedAt))).get();
          return receipt ?? null;
        }
        const available = new Map(availableReceiptInvoices(clientId).map(row => [row.id, row.remainingCents]));
        if (normalizedLines.some(line => line.cents > (available.get(line.invoiceId) ?? 0))) return null;

        const number = nextLocalReceiptNumber(db, Number(date.slice(0, 4)));
        const [receipt] = local.insert(receiptsTable).values({
          receiptNumber: number, clientId, invoiceId: null, amount: amountCents / 100,
          paymentMethod: method, status: "issued", receiptDate: date, notes, createdBy: user.userId,
        }).returning().all();

        local.insert(customerLedgerTableSqlite).values({
          clientId, receiptId: receipt.id, entryDate: date, entryType: "receipt",
          referenceType: "receipt", referenceNumber: number, descriptionAr: `سند قبض رقم ${number}`,
          descriptionEn: `Receipt ${number}`, debit: 0, credit: amountCents / 100,
          balanceImpact: -amountCents / 100, createdBy: user.userId,
        }).run();

        db.prepare(`INSERT INTO advance_receipt_conversions
          (request_id, source_invoice_id, receipt_id, amount_cents, customer_credit_cents, payment_method, plan_json)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(key, normalizedLines[0].invoiceId, receipt.id, amountCents, creditCents, method, plan);
        const insert = db.prepare("INSERT INTO advance_receipt_allocations (receipt_id, invoice_id, amount_cents) VALUES (?, ?, ?)");
        for (const line of normalizedLines) {
          insert.run(receipt.id, line.invoiceId, line.cents);
          refreshAndQueueInvoicePaymentStatus(line.invoiceId);
          local.insert(invoiceAuditLogsTableSqlite).values({
            invoiceId: line.invoiceId, action: "updated", userId: user.userId, username: user.username ?? null,
            changesJson: JSON.stringify({
              paymentMovement: { receiptId: receipt.id, receiptNumber: number, kind: "apply", cents: line.cents },
              changes: [{
                field: "paymentMovement",
                messageAr: `تخصيص دفعة — ${number} — ${(line.cents / 100).toFixed(2)}`,
                messageEn: `Payment allocated — ${number} — ${(line.cents / 100).toFixed(2)}`,
              }],
            }), createdAt: new Date(),
          }).run();
        }
        enqueueSyncChangeInTransaction({ entityType: "receipt", entityId: receipt.id, action: "create", userId: user.userId });
        return receipt;
      }).immediate();
      if (!saved) return res.status(409).json({ error: "تغيّرت الأرصدة. أعد اختيار الفواتير.", errorEn: "Balances changed. Select the invoices again." });
      const client = local.select().from(clientsTable).where(eq(clientsTable.id, clientId)).get();
      return res.status(201).json(formatReceipt(saved, client?.name ?? "", null));
    }

    ensureSyncQueueTable();
    const receipt = sqlite!.transaction(() => {
      assertReceiptCanBeSaved(invoiceId, req.body.amount, undefined, clientId, receiptStatus);
      const receiptNumber=nextLocalReceiptNumber(sqlite,new Date().getFullYear());
      const result=sqlite!.prepare(`INSERT INTO receipts
        (receipt_number,client_id,invoice_id,amount,payment_method,status,notes,receipt_date,created_by,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
          receiptNumber,clientId,invoiceId,Number(req.body.amount),req.body.paymentMethod||'cash',receiptStatus,
          req.body.notes||null,req.body.receiptDate||req.body.receivedAt||new Date().toISOString().slice(0,10),req.user!.userId,Date.now()
        );
      const saved = getLocalDb().select().from(receiptsTable)
        .where(eq(receiptsTable.id, Number(result.lastInsertRowid))).get();
      if (!saved) throw new Error("Receipt insert failed");
      syncIssuedReceiptLedgerEntry(saved);
      refreshAndQueueInvoicePaymentStatus(saved.invoiceId);
      enqueueReceiptSyncChangeIfNeeded({ operation: "create", receipt: saved, userId: req.user?.userId });
      return saved;
    }).immediate();

    const [client] = receipt.clientId
      ? await getLocalDb()
          .select()
          .from(clientsTable)
          .where(eq(clientsTable.id, receipt.clientId))
      : [];

    const invoiceNumber = receipt.invoiceId
      ? (
          await getLocalDb()
            .select()
            .from(invoicesTable)
            .where(eq(invoicesTable.id, receipt.invoiceId))
        )[0]?.invoiceNumber || null
      : null;

    res.status(201).json(
      formatReceipt(
        receipt,
        client?.name || "",
        invoiceNumber,
      ),
    );
  } catch (err) {
    const receiptError = err as { receiptStatusCode?: number; message?: string; errorEn?: string; receiptId?: number };
    if (receiptError?.receiptStatusCode) {
      return res.status(receiptError.receiptStatusCode).json({
        error: receiptError.message, errorEn: receiptError.errorEn, receiptId: receiptError.receiptId,
      });
    }
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }

  return undefined;
});

//------Soft update receipt----------
router.put("/receipts/:id", requireAuth, async (req, res) => {
  try {
    if (rejectClientWrite(req, res)) return;
    const id = parseInt(String(req.params.id), 10);
    if (sqlite && hasManagedAdvanceAllocation(sqlite, "receipt", id)) {
      return res.status(409).json({
        error: "هذا سند دفعة موزّعة. يلزم عكس توزيعها قبل تعديل السند.",
        errorEn: "Reverse the advance allocation before editing this receipt.",
      });
    }

    if (isNaN(id)) {
      return res.status(400).json({ error: "Invalid receipt id" });
    }

    const [oldReceipt] = await getLocalDb()
      .select()
      .from(receiptsTable)
      .where(eq(receiptsTable.id, id))
      .limit(1);

    if (!oldReceipt) {
      return res.status(404).json({ error: "Receipt not found" });
    }

    const invoiceId =
      req.body.invoiceId === "" ||
      req.body.invoiceId === null ||
      req.body.invoiceId === undefined
        ? null
        : Number(req.body.invoiceId);

    if (invoiceId !== null && Number.isNaN(invoiceId)) {
      return res.status(400).json({ error: "Invalid invoiceId" });
    }

    const clientId =
      req.body.clientId !== undefined &&
      req.body.clientId !== null &&
      req.body.clientId !== ""
        ? Number(req.body.clientId)
        : invoiceId !== null
        ? (
            await getLocalDb()
              .select()
              .from(invoicesTable)
              .where(eq(invoicesTable.id, invoiceId))
          )[0]?.clientId ?? null
        : null;

    if (clientId !== null && Number.isNaN(clientId)) {
      return res.status(400).json({ error: "Invalid clientId" });
    }

    const amount =
      req.body.amount === "" ||
      req.body.amount === null ||
      req.body.amount === undefined
        ? null
        : req.body.amount;

    const targetInvoiceId =
      req.body.invoiceId === undefined ? oldReceipt.invoiceId ?? null : invoiceId;
    const targetAmount =
      req.body.amount === undefined ? oldReceipt.amount ?? 0 : amount ?? 0;
    const targetStatus = normalizeReceiptStatus(
      req.body.status,
      normalizeReceiptStatus(oldReceipt.status, "draft"),
    );

    const targetClientId = req.body.clientId === undefined && req.body.invoiceId === undefined
      ? oldReceipt.clientId : req.body.clientId === undefined && invoiceId === null ? oldReceipt.clientId : clientId;
    if (oldReceipt.status === "cancelled" && targetStatus === "issued") {
      return res.status(409).json({
        error: "حوّل السند الملغى إلى مسودة قبل إصداره، أو أنشئ سندًا جديدًا.",
        errorEn: "Move the cancelled receipt to draft before issuing it, or create a new receipt.",
      });
    }

      const patchData: any = {};

      if (oldReceipt.receiptNumber.startsWith("REC-W-") && req.body.receiptNumber !== undefined && req.body.receiptNumber !== oldReceipt.receiptNumber) {
        return res.status(409).json({ error: "لا يمكن تغيير رقم سند الويب", errorEn: "Web receipt numbers cannot be changed" });
      }
      if (req.body.receiptNumber !== undefined) patchData.receiptNumber = uniqueLocalReceiptNumber(sqlite,String(req.body.receiptNumber),id);
      if (req.body.date !== undefined) patchData.receiptDate = req.body.date;
      if (req.body.receiptDate !== undefined) patchData.receiptDate = req.body.receiptDate;
      if (req.body.paymentMethod !== undefined) patchData.paymentMethod = req.body.paymentMethod;
      if (req.body.status !== undefined) patchData.status = targetStatus;
      if (req.body.notes !== undefined) patchData.notes = req.body.notes;
      if (req.body.invoiceId !== undefined) patchData.invoiceId = invoiceId;

      if (
        req.body.clientId !== undefined ||
        req.body.invoiceId !== undefined
      ) {
        patchData.clientId = targetClientId;
      }
      if (req.body.amount !== undefined) {
        patchData.amount = amount;
      }

    ensureSyncQueueTable();
    const updatedReceipt = sqlite!.transaction(() => {
      const current = getLocalDb().select().from(receiptsTable)
        .where(and(eq(receiptsTable.id, id), isNull(receiptsTable.deletedAt))).get();
      if (!current || JSON.stringify(current) !== JSON.stringify(oldReceipt) ||
          hasManagedAdvanceAllocation(sqlite!, "receipt", id)) {
        throw Object.assign(new Error("تغيّر السند. أعد فتحه قبل الحفظ."), { receiptStatusCode: 409 });
      }
      assertReceiptCanBeSaved(targetInvoiceId, targetAmount, id, targetClientId, targetStatus);
      const saved = getLocalDb().update(receiptsTable).set(patchData)
        .where(eq(receiptsTable.id, id)).returning().get();
      if (!saved) throw new Error("Receipt update failed");
      syncIssuedReceiptLedgerEntry(saved);
      refreshAndQueueInvoicePaymentStatus(current.invoiceId);
      if (saved.invoiceId !== current.invoiceId) refreshAndQueueInvoicePaymentStatus(saved.invoiceId);
      enqueueReceiptSyncChangeIfNeeded({ operation: "update", receipt: saved, userId: req.user?.userId });
      return saved;
    }).immediate();

    res.json({
      success: true,
      message: "Receipt updated successfully",
      id,
      patchData,
      ...(updatedReceipt ? formatReceipt(updatedReceipt, "", null) : {}),
    });
  } catch (err) {
    const receiptError = err as { receiptStatusCode?: number; message?: string; errorEn?: string; receiptId?: number };
    if (receiptError?.receiptStatusCode) {
      return res.status(receiptError.receiptStatusCode).json({
        error: receiptError.message, errorEn: receiptError.errorEn, receiptId: receiptError.receiptId,
      });
    }
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }

  return undefined;
});

// Soft delete receipt (move to trash)
router.delete("/receipts/:id", requireAuth, async (req, res) => {
  try {
    if (rejectClientWrite(req, res)) return;
    const id = parseInt(String(req.params.id), 10);

    if (!changeDocumentDeletion("receipt", id, false, req.user?.userId ?? null)) {
      res.status(404).json({ error: "Receipt not found" });
      return;
    }

    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export function formatReceipt(
  r: typeof receiptsTable.$inferSelect,
  clientName: string,
  invoiceNumber: string | null,
  receivedByName: string = "",
  importerExporterName: string | null = null,
) {
  return {
    id: r.id,
    receiptNumber: r.receiptNumber,
    clientId: r.clientId,
    clientName,
    invoiceId: r.invoiceId ?? null,
    invoiceNumber,
    importerExporterName: importerExporterName ?? (sqlite && r.invoiceId == null && r.clientId != null
      ? readAdvanceReceiptImporter(sqlite, r.id, r.clientId) : null),
    amount: Number(r.amount ?? 0),
    allocations: sqlite && r.invoiceId == null && r.status === "issued" ? readReceiptAllocationDetails(sqlite, r.id) : [],
    paymentMethod: r.paymentMethod,
    status: normalizeReceiptStatus(r.status, "draft"),
    notes: r.notes ?? null,
    receiptDate: r.receiptDate,
    deletedAt: r.deletedAt ?? null,
    receivedByName,
  };
}

router.post("/receipts/:id/issue", requireAuth, async (req, res) => {
  try {
    if (rejectClientWrite(req, res)) return;
    const id = parseInt(String(req.params.id), 10);

    if (isNaN(id)) {
      return res.status(400).json({ error: "Invalid receipt id" });
    }

    const [receipt] = await getLocalDb()
      .select()
      .from(receiptsTable)
      .where(and(eq(receiptsTable.id, id), isNull(receiptsTable.deletedAt)))
      .limit(1);

    if (!receipt) {
      return res.status(404).json({ error: "Receipt not found" });
    }

    if (receipt.status !== "issued" && sqlite && hasManagedAdvanceAllocation(sqlite, "receipt", id)) {
      return res.status(409).json({
        error: "أُزيل أثر هذا السند عند عكس التوزيع. سجّل توزيعًا جديدًا لإعادة القبض.",
        errorEn: "This allocation was reversed. Record a new distribution to issue the payment.",
      });
    }

    if (receipt.status === "cancelled") {
      return res.status(409).json({ error: "حوّل السند الملغى إلى مسودة للمراجعة قبل إصداره", errorEn: "Change the cancelled receipt to draft before issuing" });
    }

    ensureSyncQueueTable();
    const issuedReceipt = sqlite!.transaction(() => {
      const current = getLocalDb().select().from(receiptsTable)
        .where(and(eq(receiptsTable.id, id), isNull(receiptsTable.deletedAt))).get();
      if (!current || JSON.stringify(current) !== JSON.stringify(receipt) ||
          (current.status !== "issued" && hasManagedAdvanceAllocation(sqlite!, "receipt", id))) {
        throw Object.assign(new Error("تغيّر السند. أعد فتحه قبل الإصدار."), { receiptStatusCode: 409 });
      }
      if (current.status === "issued") return current;
      assertReceiptCanBeSaved(current.invoiceId ?? null, current.amount, id, current.clientId, "issued");
      const saved = getLocalDb().update(receiptsTable).set({ status: "issued" })
        .where(eq(receiptsTable.id, id)).returning().get();
      if (!saved) throw new Error("Receipt issue failed");
      syncIssuedReceiptLedgerEntry(saved);
      refreshAndQueueInvoicePaymentStatus(saved.invoiceId);
      enqueueReceiptSyncChangeIfNeeded({ operation: "update", receipt: saved, userId: req.user?.userId });
      return saved;
    }).immediate();

    const [client] = issuedReceipt.clientId
      ? await getLocalDb()
          .select()
          .from(clientsTable)
          .where(eq(clientsTable.id, issuedReceipt.clientId))
      : [];

    const invoiceNumber = issuedReceipt.invoiceId
      ? (
          await getLocalDb()
            .select()
            .from(invoicesTable)
            .where(eq(invoicesTable.id, issuedReceipt.invoiceId))
        )[0]?.invoiceNumber || null
      : null;

    return res.json(formatReceipt(issuedReceipt, client?.name || "", invoiceNumber));
  } catch (err) {
    const receiptError = err as { receiptStatusCode?: number; message?: string; errorEn?: string; receiptId?: number };
    if (receiptError?.receiptStatusCode) {
      return res.status(receiptError.receiptStatusCode).json({
        error: receiptError.message, errorEn: receiptError.errorEn, receiptId: receiptError.receiptId,
      });
    }
    console.error(err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/receipts/:id", requireAuth, async (req, res) => {
  try {
    const id = parseInt(String(req.params.id), 10);

    const rows = await getLocalDb()
      .select()
      .from(receiptsTable)
      .leftJoin(invoicesTable, eq(receiptsTable.invoiceId, invoicesTable.id))
      .leftJoin(clientsTable, eq(receiptsTable.clientId, clientsTable.id))
      .leftJoin(usersTable, eq(usersTable.id, receiptsTable.createdBy))
      .where(eq(receiptsTable.id, id));

    if (!rows.length) {
      return res.status(404).json({ error: "Receipt not found" });
    }

    const row = rows[0];
    let clientName = row.clients?.name || "";
    if (!clientName && row.invoices?.clientId) {
      const [invoiceClient] = await getLocalDb().select().from(clientsTable)
        .where(eq(clientsTable.id, Number(row.invoices.clientId))).limit(1);
      clientName = invoiceClient?.name || "";
    }
    const clientScope = await getClientScope(req);
    const receiptClientId = row.receipts.clientId ?? row.invoices?.clientId ?? null;
    if (clientScope && (!clientScope.clientId || receiptClientId !== clientScope.clientId || clientScope.permissions?.canViewReceipts === false)) {
      return res.status(403).json({ error: "Receipt is not allowed for this client user" });
    }

    res.json(
      formatReceipt(
        row.receipts,
        clientName,
        row.invoices?.invoiceNumber || null,
        row.users?.displayNameEn || row.users?.displayName || "غير محدد",
        row.invoices?.importerExporterName ?? null,
      ),
    );
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }

  return undefined;
});

router.post("/receipts/import", requireAuth, async (req, res) => {
  try {
    if (rejectClientWrite(req, res)) return;
    const rows = req.body.data;

    if (!Array.isArray(rows)) {
      return res.status(400).json({ error: "Invalid data" });
    }

    let inserted = 0;
    let updated = 0;
    let skipped = 0;
    let duplicates = 0;
    let drafted = 0;
    const errors: Array<{ receiptNumber: string; reason: string }> = [];
    const invoiceIdMap = req.body.invoiceIdMap as Record<string, number> | undefined;
    const clientIdMap = req.body.clientIdMap as Record<string, number> | undefined;

    for (const row of rows) {
      const receiptNumber = String(row.receiptNumber ?? "").trim();
      if (!receiptNumber) {
        skipped++;
        errors.push({ receiptNumber, reason: "Missing receipt number" });
        continue;
      }
      const clientId = clientIdMap ? Number(clientIdMap[String(row.clientId)]) : Number(row.clientId);
      const [client] = await getLocalDb().select({ id: clientsTable.id }).from(clientsTable)
        .where(eq(clientsTable.id, clientId)).limit(1);
      if (!client) {
        skipped++;
        errors.push({ receiptNumber, reason: "Client not found" });
        continue;
      }
      const sourceInvoiceId = row.invoiceId ? String(row.invoiceId) : null;
      const mappedInvoiceId = sourceInvoiceId && invoiceIdMap
        ? Number(invoiceIdMap[sourceInvoiceId])
        : null;
      const invoiceNumber = String(row.invoiceNumber ?? "").trim();
      let invoice: typeof invoicesTable.$inferSelect | null = null;
      if (sourceInvoiceId && invoiceIdMap) {
        // A full restore must use the ID returned by the invoice import.
        if (Number.isInteger(mappedInvoiceId) && mappedInvoiceId! > 0) {
          [invoice] = await getLocalDb().select().from(invoicesTable)
            .where(and(eq(invoicesTable.id, mappedInvoiceId!), isNull(invoicesTable.deletedAt))).limit(1);
        }
      } else if (invoiceNumber) {
        [invoice] = await getLocalDb().select().from(invoicesTable)
          .where(and(eq(invoicesTable.invoiceNumber, invoiceNumber), isNull(invoicesTable.deletedAt))).limit(1);
      } else if (sourceInvoiceId) {
        // Legacy backups without an invoice number can only use an ID when
        // the matching invoice really belongs to the same client.
        [invoice] = await getLocalDb().select().from(invoicesTable)
          .where(and(eq(invoicesTable.id, Number(sourceInvoiceId)), isNull(invoicesTable.deletedAt))).limit(1);
      }
      if (sourceInvoiceId && (!invoice || invoice.clientId !== clientId)) {
        skipped++;
        errors.push({ receiptNumber, reason: "Invoice not found or client does not match" });
        continue;
      }
      const [numberMatch] = await getLocalDb()
        .select()
        .from(receiptsTable)
        .where(eq(receiptsTable.receiptNumber, receiptNumber))
        .limit(1);
      const targetInvoiceId = invoice?.id ?? null;
      const sameDocument = (receipt: typeof receiptsTable.$inferSelect) =>
        receipt.clientId === clientId && receipt.invoiceId === targetInvoiceId;
      let existing = numberMatch && sameDocument(numberMatch) ? numberMatch : undefined;
      let finalReceiptNumber = receiptNumber;

      // A receipt number already used by another invoice/client belongs to
      // that receipt. Assign a numbered copy instead of overwriting it.
      if (numberMatch && !existing) {
        const base = receiptNumberBase(receiptNumber.replace(/\s*\(\d+\)$/, ""));
        for (let counter = 1; ; counter++) {
          const candidate = `${base}-${counter}`;
          const [used] = await getLocalDb().select().from(receiptsTable)
            .where(eq(receiptsTable.receiptNumber, candidate)).limit(1);
          if (!used) {
            finalReceiptNumber = candidate;
            break;
          }
          if (sameDocument(used)) {
            finalReceiptNumber = candidate;
            existing = used;
            break;
          }
        }
      }

      const values = {
        receiptNumber: finalReceiptNumber,
        clientId,
        invoiceId: targetInvoiceId,
        amount: Number(row.amount ?? 0),
        paymentMethod: row.paymentMethod ?? "cash",
        status: normalizeReceiptStatus(row.status, "issued"),
        notes: row.notes ?? null,
        receiptDate: row.receiptDate
          ? String(row.receiptDate)
          : new Date().toISOString().slice(0, 10),
        deletedAt: null,
      };

      if (targetInvoiceId !== null) {
        const invoiceReceipts = await getLocalDb().select().from(receiptsTable).where(and(
          eq(receiptsTable.invoiceId, targetInvoiceId),
          isNull(receiptsTable.deletedAt),
        ));
        const duplicate = invoiceReceipts.some((receipt) =>
          receipt.id !== existing?.id &&
          receipt.clientId === clientId &&
          receipt.status === values.status &&
          Math.abs(Number(receipt.amount) - Number(values.amount)) < 0.000001
        );
        if (duplicate) {
          duplicates++;
          continue;
        }
      }

      let convertedToDraft = false;
      if (values.status === "issued") {
        const remainingValidation = await validateReceiptDoesNotExceedRemaining(
          values.invoiceId,
          values.amount,
          existing?.id,
          values.clientId,
        );

        if (!remainingValidation.ok) {
          if (remainingValidation.error === "قيمة سند القبض أكبر من المتبقي على الفاتورة") {
            values.status = "draft";
            convertedToDraft = true;
          } else {
            skipped++;
            errors.push({
              receiptNumber,
              reason: "errorEn" in remainingValidation
                ? remainingValidation.errorEn ?? remainingValidation.error
                : remainingValidation.error,
            });
            continue;
          }
        }
      }

      if (existing &&
        existing.deletedAt === null &&
        existing.receiptNumber === values.receiptNumber &&
        existing.invoiceId === values.invoiceId &&
        Number(existing.amount) === Number(values.amount) &&
        existing.status === values.status &&
        existing.paymentMethod === values.paymentMethod &&
        existing.receiptDate === values.receiptDate &&
        (existing.notes ?? null) === values.notes) {
        duplicates++;
        continue;
      }

      if (existing) {
        await getLocalDb()
          .update(receiptsTable)
          .set(values)
          .where(eq(receiptsTable.id, existing.id));

        const [updatedReceipt] = await getLocalDb()
          .select()
          .from(receiptsTable)
          .where(eq(receiptsTable.id, existing.id))
          .limit(1);

        if (updatedReceipt) {
          await syncIssuedReceiptLedgerEntry(updatedReceipt);
        }

        await refreshInvoicePaidStatus(existing.invoiceId);
        await refreshInvoicePaidStatus(values.invoiceId);
        updated++;
        if (convertedToDraft) drafted++;
      } else {
        const [insertedReceipt] = await getLocalDb().insert(receiptsTable).values(values).returning();
        await syncIssuedReceiptLedgerEntry(insertedReceipt);
        await refreshInvoicePaidStatus(values.invoiceId);
        inserted++;
        if (convertedToDraft) drafted++;
      }
    }

    return res.json({ ok: true, inserted, updated, duplicates, drafted, skipped, errors });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Import failed" });
  }
});

export default router;
