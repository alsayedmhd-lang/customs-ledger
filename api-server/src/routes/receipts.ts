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
  if (invoiceId === null) return { ok: true as const };

  const invoice = getLocalDb().select().from(invoicesTable)
    .where(and(eq(invoicesTable.id, invoiceId), isNull(invoicesTable.deletedAt))).get();
  if (!invoice) return { ok: false as const, status: 400, error: "الفاتورة المرتبطة غير موجودة.", errorEn: "Linked invoice not found." };
  if (clientId !== undefined && invoice.clientId !== clientId) {
    return { ok: false as const, status: 409, error: "عميل السند يجب أن يطابق عميل الفاتورة.", errorEn: "The receipt customer must match the invoice customer." };
  }
  if (status === "cancelled" && excludeReceiptId !== undefined) {
    const prior=getLocalDb().select().from(receiptsTable).where(eq(receiptsTable.id,excludeReceiptId)).get();
    if(prior?.invoiceId===invoiceId)return {ok:true as const};
  }
  if (invoice.status === "cancelled" || invoice.status === "draft") {
    return { ok: false as const, status: 409, error: "أصدر الفاتورة أولاً قبل تسجيل القبض عليها.", errorEn: "Issue the invoice before recording its payment." };
  }
  const remainingCents = status === "issued" ? getReceiptInvoiceBalance(invoice, excludeReceiptId) : 0;
  if (status === "issued" && amountCents > remainingCents) {
    return { ok: false as const, status: 400, error: "قيمة سند القبض أكبر من المتبقي على الفاتورة",
      errorEn: "Receipt amount exceeds the remaining invoice balance", remainingAmount: Math.max(0, remainingCents) / 100 };
  }
  return { ok: true as const, remainingAmount: remainingCents / 100 };
}

function linkedReceiptDrafts(invoiceId:number, except=0) {
  const db=sqlite!;
  const cheques=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_cheques'").get();
  const skip=cheques?"AND NOT EXISTS (SELECT 1 FROM ledger_cheques h WHERE h.receiptId=r.id)":"";
  return db.prepare(`SELECT r.id,r.receipt_number AS number,ROUND(r.amount*100) AS cents
    FROM receipts r WHERE r.invoice_id=? AND r.id<>? AND r.status='draft' AND r.deleted_at IS NULL
    ${skip} ORDER BY r.id DESC`).all(invoiceId,except) as {id:number;number:string;cents:number}[];
}
function draftReserved(invoiceId:number,except=0){
  return linkedReceiptDrafts(invoiceId,except).reduce((sum,d)=>sum+Math.max(0,d.cents),0);
}

function assertReceiptCanBeSaved(invoiceId: number | null, amount: unknown, receiptId: number | undefined,
  clientId: number | null, status: ReceiptStatus) {
  const result = validateReceiptDoesNotExceedRemaining(invoiceId, amount, receiptId, clientId, status);
  if (!result.ok) throw Object.assign(new Error(result.error), { receiptStatusCode: result.status, errorEn: result.errorEn });
  if (invoiceId === null || status === "cancelled") return;
  const invoice=getLocalDb().select().from(invoicesTable).where(eq(invoicesTable.id,invoiceId)).get();
  if (!invoice) throw new Error("Invoice unavailable");
  const reserved=draftReserved(invoiceId,receiptId);
  const available=getReceiptInvoiceBalance(invoice,receiptId)-reserved;
  const cents=Math.round(Number(amount)*100);
  if (!Number.isSafeInteger(cents)||cents<=0||cents>available||Math.abs(Number(amount)*100-cents)>0.000001)
    throw Object.assign(new Error("راجع المبلغ المتاح بعد حجز مسودات السندات الأخرى."),{
      receiptStatusCode:409,errorEn:"Check the available amount after other draft receipts.",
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
    if(sqlite && !internalConnectionEnabled() && req.user?.role!=="client" && canAllocateReceipt(req.user!.userId)) chequeDB();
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

function issueForReceipt(db: NonNullable<typeof sqlite>, id:number, actor:number, elevated:boolean, expected:string) {
  const local=getLocalDb();
  const invoice=local.select().from(invoicesTable)
    .where(and(eq(invoicesTable.id,id),isNull(invoicesTable.deletedAt))).get();
  if(!invoice || (!elevated && invoice.createdBy!==actor) || invoice.status!=="draft" ||
     expected!==JSON.stringify([invoice.id,invoice.updatedAt,invoice.total,invoice.clientId,invoice.advancePayment]))
    throw new Error("DRAFT_CHANGED");
  const remaining=getReceiptInvoiceBalance(invoice);
  if(!Number.isSafeInteger(remaining)||remaining<=0)throw new Error("NO_BALANCE");
  const day=new Date().toLocaleDateString("sv-SE",{timeZone:"Asia/Qatar"});
  const due=new Date(day+"T00:00:00Z");
  due.setUTCDate(due.getUTCDate()+7);
  const dueDay=due.toISOString().slice(0,10);
  const drafts=db.prepare("SELECT id,client_id,amount FROM receipts WHERE invoice_id=? AND status='draft' AND deleted_at IS NULL").all(id) as {id:number;client_id:number;amount:number}[];
  if(drafts.length>1 || drafts.some(r=>r.client_id!==invoice.clientId || Math.round(r.amount*100)>remaining))throw new Error("REVIEW_RECEIPT");
  const now=Date.now();
  if(db.prepare("UPDATE invoices SET status='issued',issue_date=?,due_date=?,updated_at=? WHERE id=? AND status='draft' AND deleted_at IS NULL").run(day,dueDay,now,id).changes!==1)throw new Error("DRAFT_CHANGED");
  db.prepare("UPDATE customer_ledger SET entry_date=? WHERE invoice_id=? AND entry_type='invoice' AND receipt_id IS NULL").run(day,id);
  let receiptId=drafts[0]?.id;
  if(!receiptId){
    const number=nextLocalReceiptNumber(db,Number(day.slice(0,4)));
    const insert=db.prepare(`INSERT INTO receipts
      (receipt_number,client_id,invoice_id,amount,payment_method,status,receipt_date,created_by,created_at)
      VALUES(?,?,?,?,'cash','draft',?,?,?)`).run(number,invoice.clientId,id,remaining/100,day,actor,now);
    receiptId=Number(insert.lastInsertRowid);
  }
  const receipt=local.select().from(receiptsTable).where(eq(receiptsTable.id,receiptId)).get();
  if(!receipt)throw new Error("REVIEW_RECEIPT");
  local.insert(invoiceAuditLogsTableSqlite).values({invoiceId:id,action:"updated",userId:actor,createdAt:new Date(now),
    changesJson:JSON.stringify({receiptId,changes:[
      {field:"status",before:"draft",after:"issued",messageAr:"إصدار الفاتورة لعمل سند قبض",messageEn:"Issued for receipt"},
      {field:"issueDate",before:invoice.issueDate,after:day},{field:"dueDate",before:invoice.dueDate,after:dueDay}
    ]})}).run();
  enqueueSyncChangeInTransaction({entityType:"invoice",entityId:id,action:"update",userId:actor,
    payload:{invoiceId:id,invoiceNumber:invoice.invoiceNumber,status:"issued",clientId:invoice.clientId,issueDate:day,dueDate:dueDay,total:invoice.total,updatedAt:new Date(now)}});
  if(!drafts.length)enqueueReceiptSyncChangeIfNeeded({operation:"create",receipt,userId:actor});
  return {id:receiptId};
}

router.post("/receipts/issue-draft-invoice/:invoiceId",requireAuth,(req,res)=>{
  const id=Number(req.params.invoiceId),user=req.user!;
  if(!Number.isSafeInteger(id)||id<=0||req.body?.confirmed!==true)return res.sendStatus(400);
  if(!sqlite||internalConnectionEnabled())return res.status(409).json({code:"LOCAL_ONLY"});
  if(!canAllocateReceipt(user.userId))return res.sendStatus(403);
  try{
    const db=sqlite;
    ensureAdvanceAllocationTables(db);
    ensureSyncQueueTable();
    const result=db.transaction(()=>issueForReceipt(db,id,user.userId,user.role==="admin"||user.role==="supervisor",req.body.version)).immediate();
    return res.json(result);
  }catch(e){
    const code=(e as Error).message;
    if(["NO_BALANCE","DRAFT_CHANGED","REVIEW_RECEIPT"].includes(code))return res.status(409).json({code});
    console.error(e);
    return res.status(500).json({code:"ISSUE_FAILED"});
  }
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

    if(req.query.forCollection==="1" && invoiceRows[0].status==="draft"){
      const inv=invoiceRows[0];
      if(clientScope||!canAllocateReceipt(userId))return res.sendStatus(403);
      return res.json({requiresInvoiceIssue:true,number:inv.invoiceNumber,
        version:JSON.stringify([inv.id,inv.updatedAt,inv.total,inv.clientId,inv.advancePayment])});
    }
    const row = await findActiveReceiptByInvoiceId(invoiceId);
    if (!clientScope && req.query.forCollection==="1" && invoiceRows[0].status==="issued" && row?.receipts.status==="draft") {
      const drafts=linkedReceiptDrafts(invoiceId);
      if(drafts.length){
        const free=getReceiptInvoiceBalance(invoiceRows[0])-drafts.reduce((n,d)=>n+Math.max(0,d.cents),0);
        return res.json(free>0?{remainingAmount:free/100}:{id:drafts[0].id});
      }
    }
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

    if(receiptStatus==="issued"&&req.body.paymentMethod==="check")return res.status(409).json({error:"يجب تأكيد تحصيل الشيك من بيانات الشيك أولًا",errorEn:"Confirm cheque clearance first."});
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
          req.body.notes||null,req.body.receiptDate||req.body.receivedAt||new Date().toLocaleDateString("sv-SE",{timeZone:"Asia/Qatar"}),req.user!.userId,Date.now()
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
    if(Number.isSafeInteger(id)&&chequeDetails(id)) return res.status(409).json({
      error:"هذا السند مرتبط بشيك. استخدم سجل الشيكات.",errorEn:"Manage this voucher through the cheque register."
    });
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

    if(targetStatus==="issued"&&oldReceipt.status!=="issued"&&(req.body.paymentMethod??oldReceipt.paymentMethod)==="check")return res.status(409).json({error:"يجب تأكيد تحصيل الشيك من بيانات الشيك أولًا",errorEn:"Confirm cheque clearance first."});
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
      if (oldReceipt.status === "draft" && targetStatus === "issued" &&
          req.body.updateReceiptDate === true && ["cash","transfer"].includes(req.body.paymentMethod ?? oldReceipt.paymentMethod)) {
        patchData.receiptDate = new Date().toLocaleDateString("sv-SE",{timeZone:"Asia/Qatar"});
      }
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
      if((current.status==="issued"||saved.status==="issued") && saved.invoiceId && (Number(current.amount)!==Number(saved.amount)||current.status!==saved.status||current.invoiceId!==saved.invoiceId)){
        const kind=current.status==="issued"&&saved.status!=="issued"?"cancel":current.invoiceId!==saved.invoiceId?"link":current.status!==saved.status?
          (saved.status==="draft"?"draft":saved.status==="issued"?"paid":"cancel"): "amount";
        getLocalDb().insert(invoiceAuditLogsTableSqlite).values({
          invoiceId:saved.invoiceId,action:"updated",userId:req.user!.userId,createdAt:new Date(),
          changesJson:JSON.stringify({receiptEvent:{kind,financial:true,receiptId:saved.id,receiptNumber:saved.receiptNumber,
            beforeCents:Math.round(Number(current.amount)*100),cents:Math.round(Number(saved.amount)*100)},
            changes:[{field:"receipt",messageAr:"تعديل سند "+saved.receiptNumber,messageEn:"Receipt updated "+saved.receiptNumber}]})
        }).run();
      }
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
    if(sqlite && Number.isSafeInteger(id) && chequeDetails(id)){
      const account=getLocalDb().select().from(usersTable).where(eq(usersTable.id,req.user!.userId)).get();
      if(!account || (account.role!=="admin"&&!account.permissions?.canDeleteReceipts))return res.sendStatus(403);
      const db=sqlite;
      ensureAdvanceAllocationTables(db);
      db.transaction(()=>{
        detachCheque(db,id,req.user!.userId,"trash");
        if(!changeDocumentDeletion("receipt",id,false,req.user!.userId))chequeFail("تعذر حذف السند");
      }).immediate();
      return res.status(204).end();
    }

    if (!changeDocumentDeletion("receipt", id, false, req.user?.userId ?? null)) {
      res.status(404).json({ error: "Receipt not found" });
      return;
    }

    res.status(204).end();
  } catch (err) {
    if((err as any)?.chequeConflict)return res.status(409).json({error:(err as Error).message});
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
  const cheque = r.paymentMethod==="check" ? chequeDetails(r.id) : null;
  return {
    id: r.id,
    receiptNumber: r.receiptNumber,
    cheque,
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
    receiptDate: cheque?.cleared || cheque?.returned || cheque?.deposited || cheque?.received || r.receiptDate,
    deletedAt: r.deletedAt ?? null,
    receivedByName,
  };
}

router.post("/receipts/:id/issue", requireAuth, async (req, res) => {
  try {
    if (rejectClientWrite(req, res)) return;
    const id = parseInt(String(req.params.id), 10);
    if(Number.isSafeInteger(id)&&chequeDetails(id)) return res.status(409).json({
      error:"هذا السند مرتبط بشيك. استخدم سجل الشيكات.",errorEn:"Manage this voucher through the cheque register."
    });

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

    if(receipt.status==="draft"&&receipt.paymentMethod==="check")return res.status(409).json({error:"يجب تأكيد تحصيل الشيك من بيانات الشيك أولًا",errorEn:"Confirm cheque clearance first."});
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
      const saved = getLocalDb().update(receiptsTable).set({ status: "issued",
        receiptDate: req.query.updateReceiptDate === "true" && ["cash","transfer"].includes(current.paymentMethod ?? "")
          ? new Date().toLocaleDateString("sv-SE",{timeZone:"Asia/Qatar"}) : current.receiptDate })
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

      if(existing&&chequeDetails(existing.id)){
        skipped++;
        errors.push({receiptNumber,reason:"Receipt belongs to a registered cheque"});
        continue;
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
              reason: remainingValidation.errorEn,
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

// Number the voucher on handover. Only bank clearance posts a ledger credit.
function chequeDetails(receiptId:number) {
  if(!sqlite || internalConnectionEnabled() || !sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_cheques'").get()) return null;
  const row=sqlite.prepare("SELECT * FROM ledger_cheques WHERE receiptId=?").get(receiptId) as
    {state:string;bank:string;serial:string;received:string;due:string;deposited:string|null;cleared:string|null;returned:string|null;plan:string}|undefined;
  if(!row)return null;
  const {plan,...detail}=row;
  return {state:detail.state,bank:detail.bank,serial:detail.serial,received:detail.received,due:detail.due,deposited:detail.deposited,cleared:detail.cleared,returned:detail.returned,totalCents:(row as any).totalCents??(row as any).cents,revision:JSON.stringify(row),invoices:(JSON.parse(plan) as HoldLine[]).map(l=>l.number)};
}
function numberCheque(db:NonNullable<typeof sqlite>,id:number){
  const h=db.prepare("SELECT * FROM ledger_cheques WHERE id=?").get(id) as HeldCheque;
  if(h.receiptId!=null)return h.receiptId;
  if(h.state==="cleared")chequeFail("راجع سند الشيك المحصل");
  const number=nextLocalReceiptNumber(db,Number(h.received.slice(0,4)));
  const result=db.prepare(`INSERT INTO receipts
    (receipt_number,client_id,invoice_id,amount,payment_method,status,notes,receipt_date,created_by,created_at)
    VALUES(?,?,NULL,?,'check',?,?,?,?,?)`).run(number,h.clientId,h.cents/100,h.state==="returned"?"cancelled":"draft",
      h.notes||null,h.received,h.creator,Date.now());
  const receiptId=Number(result.lastInsertRowid);
  db.prepare("UPDATE ledger_cheques SET receiptId=? WHERE id=?").run(receiptId,id);
  return receiptId;
}
function migrateCheques(db:NonNullable<typeof sqlite>){
  if(!db.prepare("SELECT 1 FROM ledger_cheques WHERE receiptId IS NULL AND state!='cleared' LIMIT 1").get())return;
  db.transaction(()=>{
    const rows=db.prepare("SELECT id FROM ledger_cheques WHERE receiptId IS NULL AND state!='cleared' ORDER BY id").all() as {id:number}[];
    for(const row of rows)numberCheque(db,row.id);
  }).immediate();
}
type HoldLine = {invoiceId:number; cents:number; number:string};
type HeldCheque = {cleared?:string|null;returned?:string|null;receiptId:number|null;creator:number;id:number; clientId:number; bank:string; serial:string; cents:number;
  received:string; due:string; deposited:string|null; state:string; notes:string; plan:string; ref:string};
function chequeDB() {
  if (!sqlite || internalConnectionEnabled()) throw new Error("Local SQLite required");
  sqlite.exec(`CREATE TABLE IF NOT EXISTS ledger_cheques (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT UNIQUE NOT NULL, clientId INTEGER NOT NULL,
    bank TEXT COLLATE NOCASE NOT NULL, serial TEXT COLLATE NOCASE NOT NULL,
    cents INTEGER NOT NULL CHECK(cents>0), received TEXT NOT NULL, due TEXT NOT NULL,
    deposited TEXT, cleared TEXT, returned TEXT, notes TEXT NOT NULL, plan TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('held','pending','cleared','returned')),
    receiptId INTEGER UNIQUE, creator INTEGER NOT NULL, depositor INTEGER, closer INTEGER,
    UNIQUE(clientId,bank,serial))`);
  const conn=sqlite;
  if(!conn.prepare("SELECT 1 FROM pragma_table_info('ledger_cheques') WHERE name='totalCents'").get()){
    conn.transaction(()=>{
      const schema=(conn.prepare("SELECT sql FROM sqlite_master WHERE name='ledger_cheques' AND type='table'").get() as any).sql;
      const next=schema.replace(/UNIQUE\s*\(clientId,\s*bank,\s*serial\)/i,"totalCents INTEGER NOT NULL CHECK(totalCents>=cents)");
      if(next===schema||conn.prepare("SELECT 1 FROM sqlite_master WHERE tbl_name='ledger_cheques' AND type IN ('index','trigger') AND sql IS NOT NULL").get())
        throw Error("Unexpected cheque schema");
      conn.exec(next.replace("ledger_cheques","ledger_cheques_new"));
      conn.exec(`INSERT INTO ledger_cheques_new SELECT *, cents FROM ledger_cheques;
        DROP TABLE ledger_cheques;
        ALTER TABLE ledger_cheques_new RENAME TO ledger_cheques;
        CREATE INDEX ledger_cheque_group ON ledger_cheques(clientId,bank,serial)`);
    }).immediate();
  }
  migrateCheques(sqlite);
  return sqlite;
}
function validDay(d: unknown): d is string {
  return typeof d==="string" && /^\d{4}-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d))
    && new Date(d).toISOString().slice(0,10)===d;
}
function chequeFail(error:string):never { throw Object.assign(new Error(error),{chequeConflict:true}); }
function chequeDay(day:string, first:string) {
  if(!validDay(day) || day<first || day>new Date().toLocaleDateString("sv-SE",{timeZone:"Asia/Qatar"}))
    chequeFail("راجع تاريخ العملية وترتيب التواريخ");
}
function checkPlan(clientId:number, lines:HoldLine[], cents:number, exclude=0) {
  const available=new Map(availableReceiptInvoices(clientId).map(i=>[i.id,i]));
  const reserved=new Map<number,number>();
  if(!exclude) for(const row of sqlite!.prepare("SELECT plan FROM ledger_cheques WHERE clientId=? AND state IN ('held','pending')").all(clientId) as {plan:string}[]) {
    for(const l of JSON.parse(row.plan)) reserved.set(l.invoiceId,(reserved.get(l.invoiceId)||0)+l.cents);
  }
  if(!Array.isArray(lines)||new Set(lines.map(l=>l?.invoiceId)).size!==lines.length) chequeFail("توزيع غير صالح");
  return lines.map(l=>{
    const inv=available.get(l?.invoiceId);
    if(!inv || !Number.isSafeInteger(l.cents)||l.cents<=0 || (cents-=l.cents)<0 ||
      l.cents+(reserved.get(l.invoiceId)||0)>inv.remainingCents)
      chequeFail("راجع رصيد الفواتير والشيكات المعلقة. يمكنك تأكيد التحصيل كرصيد للعميل دون توزيع.");
    return {invoiceId:inv.id,number:inv.number,cents:l.cents};
  });
}
router.get("/cheques",requireAuth,(req,res)=>{
  if(!canAllocateReceipt(req.user!.userId)) return res.sendStatus(403);
  if(!sqlite||internalConnectionEnabled()) return res.json([]);
  const rows=chequeDB().prepare(`SELECT h.*, c.name AS client, r.receipt_number AS receiptNumber,
    r.status AS posting, r.deleted_at AS removed FROM ledger_cheques h
    LEFT JOIN clients c ON c.id=h.clientId LEFT JOIN receipts r ON r.id=h.receiptId ORDER BY h.id DESC`).all() as HeldCheque[];
  return res.json(rows.map(({plan,...row})=>({...row,lines:JSON.parse(plan)})));
});
function detachCheque(db:NonNullable<typeof sqlite>,id:number,userId:number,reason:string){
  const h=db.prepare("SELECT * FROM ledger_cheques WHERE receiptId=?").get(id) as HeldCheque|undefined;
  const r=db.prepare("SELECT * FROM receipts WHERE id=? AND deleted_at IS NULL AND payment_method='check'").get(id) as any;
  if(!h||!r||r.client_id!==h.clientId||Math.round(r.amount*100)!==h.cents||
    r.status!==(h.state==="cleared"?"issued":h.state==="returned"?"cancelled":"draft"))chequeFail("تغير السند. أعد فتحه");
  if(!["voidChequePart","creditChequePart"].includes(reason)&&db.prepare("SELECT 1 FROM ledger_cheques WHERE clientId=? AND bank=? AND serial=? AND id<>?").get(h.clientId,h.bank,h.serial,h.id))
    chequeFail("شيك مشترك. استخدم سجل الشيكات لتغيير حالة جميع السندات معًا");
  const conversion=db.prepare("SELECT * FROM advance_receipt_conversions WHERE receipt_id=?").get(id) as any;
  const allocations=db.prepare("SELECT * FROM advance_receipt_allocations WHERE receipt_id=?").all(id) as any[];
  if(conversion && conversion.request_id!=="multi:"+h.ref || !conversion && allocations.length)
    chequeFail("راجع توزيع الدفعة المرتبط بالسند");
  if(h.state==="cleared"||!["voidChequePart","creditChequePart"].includes(reason)){
  db.exec("CREATE TABLE IF NOT EXISTS ledger_cheque_history (receipt_id INTEGER, changed_at INTEGER, actor INTEGER, reason TEXT, snapshot TEXT)");
  db.prepare("INSERT INTO ledger_cheque_history VALUES(?,?,?,?,?)").run(id,Date.now(),userId,reason,JSON.stringify({h,r,conversion,allocations}));
  }
  db.prepare("DELETE FROM ledger_cheques WHERE id=?").run(h.id);
  db.prepare("DELETE FROM advance_receipt_allocations WHERE receipt_id=?").run(id);
  db.prepare("DELETE FROM advance_receipt_conversions WHERE receipt_id=?").run(id);
  db.prepare("UPDATE receipts SET status='draft',invoice_id=NULL WHERE id=?").run(id);
  deleteReceiptLedgerEntry(id);
  if(r.invoice_id)refreshAndQueueInvoicePaymentStatus(r.invoice_id);
  for(const line of allocations)refreshAndQueueInvoicePaymentStatus(line.invoice_id);
  return {h,r,allocations};
}
router.post("/cheques",requireAuth,(req,res)=>{
  const user=req.user!;
  if(!canAllocateReceipt(user.userId)) return res.sendStatus(403);
  if(!sqlite||internalConnectionEnabled()) return res.status(409).json({error:"متاح في قاعدة ليدجر المحلية فقط"});
  try {
    const db=chequeDB(), local=getLocalDb();
    let b=req.body;
    ensureAdvanceAllocationTables(db);
    ensureSyncQueueTable();
    const result=db.transaction(()=>{
      if(b.action==="cancelVoucher"){
        const id=b.receiptId;
        if(!Number.isSafeInteger(id)||id<=0||!b.revision||chequeDetails(id)?.revision!==b.revision)
          chequeFail("تغير الشيك. أعد فتح السند");
        const keep=b.decision==="credit";
        if(!keep&&b.decision!=="reverse"&&b.decision!=="draft")chequeFail("اختر طريقة الإلغاء");
        const {h,r}=detachCheque(db,id,user.userId,keep?"creditChequePart":"voidChequePart");
        if(h.state==="returned"||(h.state==="cleared")!==(b.decision!=="draft")||
          r.receipt_number!==b.number||r.client_id!==b.clientId||h.cents!==b.cents)
          chequeFail("تغيرت حالة السند أو قيمته. أعد فتحه");
        const ref="شيك رقم "+h.serial+" - "+h.bank;
        db.prepare("UPDATE receipts SET status='draft',invoice_id=?,receipt_date=? WHERE id=?").run(r.invoice_id,h.received,id);
        enqueueSyncChangeInTransaction({entityType:"receipt",entityId:id,action:"update",userId:user.userId});
        let creditNumber:string|null=null;
        if(keep){
          const day=h.cleared!;
          chequeDay(day,h.received);
          creditNumber=nextLocalReceiptNumber(db,Number(day.slice(0,4)));
          const result=db.prepare(`INSERT INTO receipts
            (receipt_number,client_id,invoice_id,amount,payment_method,status,notes,receipt_date,created_by,created_at)
            VALUES(?,?,NULL,?,'check','issued',?,?,?,?)`).run(creditNumber,h.clientId,h.cents/100,
            "رصيد غير مخصص من "+ref+" بدل السند "+r.receipt_number,day,user.userId,Date.now());
          const creditId=Number(result.lastInsertRowid);
          const replacement=local.select().from(receiptsTable).where(eq(receiptsTable.id,creditId)).get();
          if(!replacement)chequeFail("تعذر حفظ الرصيد");
          syncIssuedReceiptLedgerEntry(replacement);
          enqueueSyncChangeInTransaction({entityType:"receipt",entityId:creditId,action:"create",userId:user.userId});
        }
        const last=!db.prepare("SELECT 1 FROM ledger_cheques WHERE clientId=? AND bank=? AND serial=?").get(h.clientId,h.bank,h.serial);
        return {receiptId:id,last,creditNumber};
      }
      let previous:HeldCheque|undefined;
      if(b.action==="revise"){
        if(b.asDraft===true)chequeFail("استخدم زر إعادة السند إلى مسودة");
        const d=b.draft;
        if(!Number.isSafeInteger(d?.id)||!b.revision||chequeDetails(d.id)?.revision!==b.revision)
          chequeFail("تغير الشيك. أعد فتح السند");
        const {h,r,allocations}=detachCheque(db,d.id,user.userId,"edit");
        previous=h;
        if(d.number!==r.receipt_number||d.clientId!==r.client_id||d.date!==(h.cleared||h.returned||h.deposited||h.received)||
          d.invoiceId!==r.invoice_id||d.notes!==(r.notes??"")||Math.round(d.amount*100)!==h.cents)
          chequeFail("تغير السند. أعد فتحه");
        if(b.keepPlan&&b.clientId===h.clientId&&!b.invoiceId&&!d.invoiceId){
          b.lines=h.state==="cleared"?allocations.map(l=>({invoiceId:l.invoice_id,cents:l.amount_cents})):JSON.parse(h.plan);
          if(b.lines.length===1&&b.lines[0].cents===h.cents)b.lines[0].cents=Math.round(b.amount*100);
        }
        b={...b,action:"registerDraft",draft:{...d,date:r.receipt_date,invoiceId:null}};
      }
      if(b.action==="create"||b.action==="registerDraft"){
        const {clientId,received,due,ref}=b;
        const bank=String(b.bank??"").trim(), serial=String(b.serial??"").trim();
        const cents=Math.round(b.amount*100);
        if(!bank||!serial||bank.length>100||serial.length>60||!validDay(due)||!Number.isSafeInteger(cents)||cents<=0||
          Math.abs(cents-b.amount*100)>0.000001||!Number.isSafeInteger(clientId)||!db.prepare("SELECT id FROM clients WHERE id=?").get(clientId)||
          typeof ref!=="string"||!/^[a-f0-9-]{36}$/i.test(ref)) chequeFail("راجع البنك ورقم الشيك والعميل والقيمة والاستحقاق");
        chequeDay(received,"1900-01-01");
        if(b.deposited) chequeDay(b.deposited,received);
        const rawTotal=Number(b.chequeTotal??b.amount)*100;
        const totalCents=Math.round(rawTotal);
        if(!Number.isSafeInteger(totalCents)||totalCents<cents||Math.abs(rawTotal-totalCents)>0.000001)
          chequeFail("القيمة الإجمالية للشيك يجب أن تغطي مبلغ السند");
        if(db.prepare("SELECT id FROM ledger_cheques WHERE ref=?").get(ref))chequeFail("سبق حفظ العملية");
        const peers=db.prepare("SELECT * FROM ledger_cheques WHERE clientId=? AND bank=? AND serial=?").all(clientId,bank,serial) as any[];
        if(!peers.length&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_cheque_history'").get()&&
           db.prepare(`SELECT 1 FROM ledger_cheque_history v
             WHERE v.reason='creditChequePart' AND json_extract(v.snapshot,'$.h.clientId')=?
             AND json_extract(v.snapshot,'$.h.bank')=? COLLATE NOCASE AND json_extract(v.snapshot,'$.h.serial')=? COLLATE NOCASE`).get(clientId,bank,serial))
          chequeFail("سبق تحويل قيمة من هذا الشيك إلى رصيد العميل");
        if(peers.some(x=>!["held","pending"].includes(x.state)||x.due!==due||x.received!==received||
          (x.deposited||null)!==(b.deposited||null))||(peers.length&&b.finish))
          chequeFail("راجع حالة الشيك وتواريخ الاستلام والاستحقاق والإيداع");
        if(b.confirmSharedReceipt){
          const prior=peers[0];
          if(previous||b.action!=="registerDraft"||peers.length!==1||prior.receiptId!==b.confirmSharedReceipt||
            prior.totalCents!==prior.cents||prior.cents!==b.priorCents||totalCents!==prior.cents+cents||
            !db.prepare("SELECT 1 FROM receipts WHERE id=? AND client_id=? AND status='draft' AND deleted_at IS NULL AND payment_method='check' AND ROUND(amount*100)=?").get(prior.receiptId,clientId,prior.cents))
            chequeFail("تغير السند السابق. أعد فتح السند وتحقق من إجمالي الشيك");
          db.prepare("UPDATE ledger_cheques SET totalCents=? WHERE id=?").run(totalCents,prior.id);
          prior.totalCents=totalCents;
        }
        if(peers.some(x=>x.totalCents!==totalCents))
          chequeFail("راجع إجمالي الشيك في السند الأول: "+(peers[0].totalCents/100).toFixed(2));
        const free=totalCents-peers.reduce((n,x)=>n+x.cents,0);
        if(cents>free)chequeFail("المتاح من قيمة الشيك: "+(free/100).toFixed(2));
        if(totalCents>cents&&b.finish)chequeFail("أكمل التوزيع ثم أكد الحركة من سجل الشيكات");
        const lines=checkPlan(clientId,b.lines,cents);
        const availableById=new Map(availableReceiptInvoices(clientId).map(row=>[row.id,row.remainingCents]));
        for(const line of lines){
          const exclude=b.action==="registerDraft"?Number(b.draft?.id):0;
          if(line.cents+draftReserved(line.invoiceId,exclude)>(availableById.get(line.invoiceId)??0))
            chequeFail("راجع المبلغ المحجوز في مسودات السندات");
        }
        let id=db.prepare(`INSERT INTO ledger_cheques
          (ref,clientId,bank,serial,cents,received,due,deposited,state,notes,plan,creator,depositor,totalCents)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(ref,clientId,bank,serial,cents,received,due,b.deposited||null,
          "held",String(b.notes||""),JSON.stringify(lines),user.userId,b.deposited?user.userId:null,totalCents).lastInsertRowid;
        if(previous){
          db.prepare("UPDATE ledger_cheques SET id=?,creator=? WHERE id=?").run(previous.id,previous.creator,id);
          id=previous.id;
        }
        let receiptId:number;
        if(b.action==="registerDraft"){
          const draft=b.draft;
          if(!draft||!Number.isSafeInteger(draft.id)||draft.id<=0||hasManagedAdvanceAllocation(db,"receipt",draft.id))
            chequeFail("تعذر تسجيل الشيك على هذه المسودة");
          // Reuse the same voucher. Check the original snapshot inside the write transaction.
          const link=lines.length===1&&lines[0].cents===cents?lines[0].invoiceId:null;

          const saved=db.prepare(`UPDATE receipts SET payment_method='check', client_id=?, invoice_id=?, amount=?, receipt_date=?, notes=?
            WHERE id=? AND receipt_number=? AND status='draft' AND deleted_at IS NULL
            AND client_id=? AND invoice_id IS ? AND ROUND(amount*100)=? AND payment_method=? AND receipt_date=?
            AND COALESCE(notes,'')=? AND NOT EXISTS(SELECT 1 FROM ledger_cheques WHERE receiptId=receipts.id)`)
            .run(clientId,link,cents/100,received,String(b.notes||"")||null,draft.id,draft.number,draft.clientId,
              draft.invoiceId??null,Math.round(draft.amount*100),draft.method,draft.date,draft.notes??"");
          if(saved.changes!==1)chequeFail("تغيّرت المسودة أو سبق تسجيل الشيك. أعد فتح السند.");
          receiptId=draft.id;
          db.prepare("UPDATE ledger_cheques SET receiptId=? WHERE id=?").run(receiptId,id);
        }else receiptId=numberCheque(db,Number(id));
        if(b.deposited) db.prepare("UPDATE receipts SET receipt_date=? WHERE id=? AND status='draft'").run(b.deposited,receiptId);
        if(previous&&!b.finish){
          const saved=local.select().from(receiptsTable).where(eq(receiptsTable.id,receiptId)).get();
          if(!saved)chequeFail("تعذر حفظ السند");
          enqueueReceiptSyncChangeIfNeeded({operation:"update",receipt:saved,userId:user.userId});
        }
        if(!b.finish)return {id:Number(id),receiptId};
        if(!["cleared","returned"].includes(b.finish))chequeFail("حالة غير صالحة");
        b={action:b.finish==="cleared"?"clear":"return",id:Number(id),date:b.date,expected:"held"};
      }
      const h=db.prepare("SELECT * FROM ledger_cheques WHERE id=?").get(Number(b.id)) as HeldCheque|undefined;
      if(!h||!["held","pending"].includes(h.state)||b.expected!==h.state) chequeFail("تغيّرت حالة الشيك. حدّث القائمة");
      const group=db.prepare("SELECT * FROM ledger_cheques WHERE clientId=? AND bank=? AND serial=? ORDER BY id").all(h.clientId,h.bank,h.serial) as (HeldCheque & {totalCents:number})[];
      if(group.some(x=>!["held","pending"].includes(x.state)||x.totalCents!==group[0].totalCents)||(b.action==="clear"&&group.reduce((n,x)=>n+x.cents,0)!==group[0].totalCents))
        chequeFail("أكمل توزيع إجمالي الشيك على السندات أولًا");
      if(b.registerSnapshot!==undefined){
        const current=[...group].sort((a,b)=>b.id-a.id).map(p=>[p.id,p.receiptId,p.state,p.cents,p.totalCents,p.received,p.due,p.deposited,p.ref,p.serial,p.bank,p.clientId]);
        if(JSON.stringify(current)!==JSON.stringify(b.registerSnapshot))
          chequeFail("تغيرت بيانات الشيك أو توزيع السندات. أغلق النافذة وحدّث السجل");
      }
      if(group.length>1&&b.creditOnly)chequeFail("اختر التحصيل حسب توزيع السندات");
      const results=group.map(h=>{
      const planned=JSON.parse(h.plan) as HoldLine[];
      const linkedId=planned.length===1&&planned[0].cents===h.cents?planned[0].invoiceId:null;
      const voucher=db.prepare(`SELECT id,receipt_number AS number FROM receipts WHERE id=? AND payment_method='check'
        AND client_id=? AND ROUND(amount*100)=? AND status='draft' AND deleted_at IS NULL AND (invoice_id IS NULL OR invoice_id=?)`)
        .get(h.receiptId,h.clientId,h.cents,linkedId) as {id:number;number:string}|undefined;
      if(!voucher)chequeFail("تغيّر السند المرتبط بالشيك. راجع السجل");
      const date=b.date;
      chequeDay(date,h.deposited||h.received);
      if(b.action==="deposit"&&!h.deposited){
        db.prepare("UPDATE receipts SET receipt_date=? WHERE id=? AND status='draft'").run(date,voucher.id);
        db.prepare("UPDATE ledger_cheques SET deposited=?,depositor=?,state='held' WHERE id=?").run(date,user.userId,h.id);
        return {id:h.id};
      }
      if(b.action==="return"){
        db.prepare("UPDATE receipts SET status='cancelled', receipt_date=? WHERE id=?").run(date,voucher.id);
        db.prepare("UPDATE ledger_cheques SET returned=?,closer=?,state='returned' WHERE id=?").run(date,user.userId,h.id);
        if(previous){
          const saved=local.select().from(receiptsTable).where(eq(receiptsTable.id,voucher.id)).get();
          if(saved)enqueueReceiptSyncChangeIfNeeded({operation:"update",receipt:saved,userId:user.userId});
        }
        return {id:h.id,receiptId:voucher.id};
      }
      if(b.action!=="clear") chequeFail("حركة شيك غير صالحة");
      const clientId=h.clientId, amountCents=h.cents, method="check";
      if(!db.prepare("SELECT id FROM clients WHERE id=?").get(clientId)) chequeFail("العميل غير موجود");
      const normalizedLines=checkPlan(clientId,b.creditOnly===true?[]:JSON.parse(h.plan),amountCents,h.id);
      const creditCents=amountCents-normalizedLines.reduce((s,l)=>s+l.cents,0);
      const notes=[`شيك رقم ${h.serial} • ${h.bank} • CH-${h.id}`,h.notes].filter(Boolean).join(" — ");
      const key="multi:"+h.ref;
      const plan=JSON.stringify({clientId,amountCents,date,method,notes,lines:normalizedLines});
      const number=voucher.number;
      const [receipt]=local.update(receiptsTable).set({
        invoiceId:normalizedLines.length===1&&!creditCents?normalizedLines[0].invoiceId:null,
        status:"issued",receiptDate:date,
      }).where(eq(receiptsTable.id,voucher.id)).returning().all();
      if(!receipt)chequeFail("تعذر ترحيل السند");
      syncIssuedReceiptLedgerEntry(receipt);
      if(receipt.invoiceId) refreshAndQueueInvoicePaymentStatus(receipt.invoiceId);
      else if(normalizedLines.length){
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

      }
      enqueueSyncChangeInTransaction({entityType:"receipt",entityId:receipt.id,action:previous?"update":"create",userId:user.userId});
      db.prepare("UPDATE ledger_cheques SET cleared=?,closer=?,state='cleared',receiptId=? WHERE id=?").run(date,user.userId,receipt.id,h.id);
      return {id:h.id,receiptId:receipt.id};
      });
      return results.find(x=>x.id===h.id)!;
    }).immediate();
    return res.json(result);
  } catch(err:any) {
    if(err?.chequeConflict) return res.status(409).json({error:err.message});
    console.error("Cheque transaction failed",err);
    return res.status(500).json({error:"تعذّر حفظ عملية الشيك"});
  }
});
