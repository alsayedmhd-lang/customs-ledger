import { refreshAndQueueInvoicePaymentStatus } from "./invoice-payment-state";
import { ensureAdvanceAllocationTables } from "./advance-payment-sqlite";
import {createHash} from 'node:crypto';
import {receiptNumberBase,onlineReceiptLink,localReceiptLink,rememberReceiptLink,uniqueLocalReceiptNumber,uniqueOnlineReceiptNumber,sharedReceiptNumber,normalizeOnlineReceiptNumber} from './receipt-sync-identity';
import { syncOnlineAccounting } from "./online-accounting-sync";
import { ensureLocalTemplateUpdates, ensurePgTemplateUpdates } from "./template-update-tracking";
import { pullWebInvoices, pullWebReceipts } from "./web-draft-sync";
import { withSyncLock, guardSyncClient } from "./sync-operation-lock";
import { ensureLocalTemplateNumbers, ensurePgTemplateNumbers, pullAllocatedTemplateNumbers } from "./template-numbering";
import { reconcileInvoiceItems } from "./reconcile-invoice-items";
import { sqlite } from "@workspace/db";
import { createRequire } from "module";
import { ensureSyncQueueTable } from "./ensure-sync-queue-table";
import { queueUntrackedDocumentDeletions, currentDocumentDeletion, pushDocumentDeletion, blocksDocumentPull, acceptOnlineDocumentDeletion, readDocumentRestoreMarkers } from "./document-deletion-sync";
import { pushOnlineAttachmentMetadata, pullOnlineAttachmentMetadata } from "./online-attachment-metadata-sync";

const require = createRequire(process.cwd() + "/package.json");
const { Client: PgClient } = require("pg") as {
  Client: new (config: { connectionString: string; connectionTimeoutMillis?: number; query_timeout?: number }) => {
    connect: () => Promise<void>;
    query: (sql: string, params?: unknown[]) => Promise<{ rowCount?: number }>;
    end: () => Promise<void>;
  };
};

type SyncQueueRow = {
  id: number;
  entityType: string;
  entityId: string;
  operation: string;
  payloadJson: string | null;
  retryCount: number;
};

type SyncRunStats = {
  autoRestoredCount: number;
};

type LocalInvoiceRow = {
  id: number;
  invoiceNumber: string;
  clientId: number;
  issueDate: string;
  dueDate: string | null;
  status: string | null;
  subtotal: number | null;
  taxRate: number | null;
  taxAmount: number | null;
  total: number | null;
  notes: string | null;
  shipmentRef: string | null;
  billOfLading: string | null;
  packageCount: number | null;
  shipmentWeight: number | null;
  portOfEntry: string | null;
  importerExporterName: string | null;
  advancePayment: number | null;
  createdBy: number | null;
  deletedAt: number | null;
  createdAt: number | null;
  updatedAt: number | null;
};

type LocalInvoiceItemRow = {
  id: number;
  invoiceId: number;
  description: string;
  quantity: number;
  unitPrice: number;
  total: number;
};

type LocalReceiptRow = {
  id: number;
  receiptNumber: string;
  clientId: number;
  invoiceId: number | null;
  amount: number;
  paymentMethod: string | null;
  status: string | null;
  notes: string | null;
  receiptDate: string;
  createdBy: number | null;
  deletedAt: number | null;
  createdAt: number | null;
};

type LocalAccountingRow = {
  id: number;
  clientId: number;
  invoiceId: number | null;
  receiptId: number | null;
  entryDate: string;
  entryType: string;
  descriptionAr: string;
  descriptionEn: string;
  referenceType: string;
  referenceNumber: string | null;
  debit: number;
  credit: number;
  balanceImpact: number;
  createdBy: number | null;
  createdAt: string | null;
};

type LocalUserRow = {
  id: number;
  username: string;
  passwordHash: string;
  displayName: string;
  displayNameAr: string | null;
  displayNameEn: string | null;
  role: string | null;
  isActive: number | null;
  pendingApproval: number | null;
  permissions: string | null;
  clientId: number | null;
  clientViewPermissions: string | null;
  email: string | null;
  phone: string | null;
  whatsappApiKey: string | null;
  receiverSignatureBase64: string | null;
  twoFactorEmail: number | null;
  twoFactorWhatsapp: number | null;
  createdAt: number | null;
};

type LocalClientRow = {
  id: number;
  name: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  taxId: string | null;
  notes: string | null;
  createdAt: number | null;
  updatedAt: number | null;
};

type LocalTemplateRow = {
  id: number;
  itemCode: string | null;
  description: string;
  defaultUnitPrice: number | null;
  updatedAt?: number | null;
  createdAt: number | null;
};

type OnlineClientRow = {
  id: number;
  name: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  tax_id: string | null;
  notes: string | null;
  created_at: string | Date | null;
  updated_at: string | Date | null;
};

type OnlineInvoiceRow = {
  id: number;
  invoice_number: string;
  client_id: number;
  issue_date: string;
  due_date: string | null;
  status: string | null;
  subtotal: number | string | null;
  tax_rate: number | string | null;
  tax_amount: number | string | null;
  total: number | string | null;
  notes: string | null;
  shipment_ref: string | null;
  bill_of_lading: string | null;
  package_count: number | string | null;
  shipment_weight: number | string | null;
  port_of_entry: string | null;
  importer_exporter_name: string | null;
  advance_payment: number | string | null;
  created_by: number | null;
  deleted_at: string | Date | null;
  created_at: string | Date | null;
  updated_at: string | Date | null;
};

type OnlineInvoiceItemRow = {
  id: number;
  invoice_id: number;
  description: string;
  quantity: number | string;
  unit_price: number | string;
  total: number | string;
};

type OnlineReceiptRow = {
  id: number;
  receipt_number: string;
  client_id: number;
  invoice_id: number | null;
  amount: number | string;
  payment_method: string | null;
  status: string | null;
  notes: string | null;
  receipt_date: string;
  created_by: number | null;
  deleted_at: string | Date | null;
  created_at: string | Date | null;
};

function getOnlineConnectionString() {
  if (!sqlite) return "";

  const row = sqlite
    .prepare(`
      SELECT database_connection_string AS connectionString
      FROM company_settings
      ORDER BY id ASC
      LIMIT 1
    `)
    .get() as { connectionString?: string | null } | undefined;

  return String(row?.connectionString || "").trim();
}

function normalizeText(value: string | null | undefined) {
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function getLocalInvoice(entityId: string) {
  return sqlite
    ?.prepare(`
      SELECT
        id,
        invoice_number AS invoiceNumber,
        client_id AS clientId,
        issue_date AS issueDate,
        due_date AS dueDate,
        status,
        subtotal,
        tax_rate AS taxRate,
        tax_amount AS taxAmount,
        total,
        notes,
        shipment_ref AS shipmentRef,
        bill_of_lading AS billOfLading,
        package_count AS packageCount,
        shipment_weight AS shipmentWeight,
        port_of_entry AS portOfEntry,
        importer_exporter_name AS importerExporterName,
        advance_payment AS advancePayment,
        created_by AS createdBy,
        deleted_at AS deletedAt,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM invoices
      WHERE id = ?
      LIMIT 1
    `)
    .get(Number(entityId)) as LocalInvoiceRow | undefined;
}

function findLocalInvoiceIdByShipmentRef(
  shipmentRef: string | null | undefined
) {
  if (!sqlite) return null;

  const normalizedShipmentRef = String(shipmentRef ?? "").trim();

  if (!normalizedShipmentRef) {
    return null;
  }

  const rows = sqlite
    .prepare(`
      SELECT id
      FROM invoices
      WHERE trim(COALESCE(shipment_ref, '')) = ? AND created_source <> 'web'
      LIMIT 2
    `)
    .all(normalizedShipmentRef) as Array<{ id: number }>;

  if (rows.length > 1) {
    throw new Error(
      `Ambiguous local invoice match for shipment_ref ${normalizedShipmentRef}`
    );
  }

  return rows[0]?.id ? Number(rows[0].id) : null;
}

function getAvailableLocalInvoiceNumber(
  requestedInvoiceNumber: string | null | undefined
) {
  if (!sqlite) {
    throw new Error("SQLite database is not available");
  }

  const requested = String(requestedInvoiceNumber ?? "").trim();

  if (!requested) {
    throw new Error("Online invoice has no invoice number");
  }

  const exactMatch = sqlite
    .prepare(`
      SELECT id
      FROM invoices
      WHERE trim(COALESCE(invoice_number, '')) = ?
      LIMIT 1
    `)
    .get(requested) as { id: number } | undefined;

  if (!exactMatch) {
    return requested;
  }

  let suffix = 1;

  while (true) {
    const candidate = `${requested} (${suffix})`;

    const existing = sqlite
      .prepare(`
        SELECT id
        FROM invoices
        WHERE trim(COALESCE(invoice_number, '')) = ?
        LIMIT 1
      `)
      .get(candidate) as { id: number } | undefined;

    if (!existing) {
      return candidate;
    }

    suffix += 1;
  }
}

function getLocalInvoiceItems(localInvoiceId: number) {
  return sqlite
    ?.prepare(`
      SELECT
        id,
        invoice_id AS invoiceId,
        description,
        quantity,
        unit_price AS unitPrice,
        total
      FROM invoice_items
      WHERE invoice_id = ?
      ORDER BY id ASC
    `)
    .all(Number(localInvoiceId)) as LocalInvoiceItemRow[] | undefined;
}

function getLocalReceipt(entityId: string) {
  return sqlite
    ?.prepare(`
      SELECT
        id,
        receipt_number AS receiptNumber,
        client_id AS clientId,
        invoice_id AS invoiceId,
        amount,
        payment_method AS paymentMethod,
        status,
        notes,
        receipt_date AS receiptDate,
        created_by AS createdBy,
        deleted_at AS deletedAt,
        created_at AS createdAt
      FROM receipts
      WHERE id = ?
      LIMIT 1
    `)
    .get(Number(entityId)) as LocalReceiptRow | undefined;
}

function findLocalReceiptIdForOnlineReceipt(localClientId: number, localInvoiceId: number | null, amount: number, receiptNumber: string) {
  if (!sqlite) throw new Error("SQLite database is not available");
  const byNumber = sqlite.prepare(`SELECT id FROM receipts
    WHERE COALESCE(created_source,'desktop') <> 'web' AND client_id=? AND invoice_id IS ? AND receipt_number=? ORDER BY id LIMIT 2`).all(localClientId,localInvoiceId,receiptNumber) as Array<{id:number}>;
  if(byNumber.length>1)throw Error(`AMBIGUOUS_RECEIPT: duplicate number and invoice: ${receiptNumber}`);
  if(byNumber.length===1)return Number(byNumber[0].id);
  const rows=sqlite.prepare(`SELECT id FROM receipts
    WHERE COALESCE(created_source,'desktop') <> 'web' AND client_id=? AND invoice_id IS ? AND amount=?
      AND (receipt_number=? OR substr(receipt_number,1,length(?)+1)=?||'-') ORDER BY id LIMIT 2`).all(localClientId,localInvoiceId,amount,receiptNumberBase(receiptNumber),receiptNumberBase(receiptNumber),receiptNumberBase(receiptNumber)) as Array<{id:number}>;
  if(rows.length>1)throw Error(`AMBIGUOUS_RECEIPT: duplicate client/invoice/amount: ${receiptNumber}`);
  return rows[0]?.id ? Number(rows[0].id) : null;
}

function getLocalAccountingEntry(entityId: string) {
  return sqlite
    ?.prepare(`
      SELECT
        id,
        client_id AS clientId,
        invoice_id AS invoiceId,
        receipt_id AS receiptId,
        entry_date AS entryDate,
        entry_type AS entryType,
        description_ar AS descriptionAr,
        description_en AS descriptionEn,
        reference_type AS referenceType,
        reference_number AS referenceNumber,
        debit,
        credit,
        balance_impact AS balanceImpact,
        created_by AS createdBy,
        created_at AS createdAt
      FROM customer_ledger
      WHERE id = ?
      LIMIT 1
    `)
    .get(Number(entityId)) as LocalAccountingRow | undefined;
}

function getLocalUser(userId: number | null | undefined) {
  if (!sqlite || !userId) return undefined;

  return sqlite
    .prepare(`
      SELECT
        id,
        username,
        password_hash AS passwordHash,
        display_name AS displayName,
        display_name_ar AS displayNameAr,
        display_name_en AS displayNameEn,
        role,
        is_active AS isActive,
        pending_approval AS pendingApproval,
        permissions,
        client_id AS clientId,
        client_view_permissions AS clientViewPermissions,
        email,
        phone,
        whatsapp_api_key AS whatsappApiKey,
        receiver_signature_base64 AS receiverSignatureBase64,
        two_factor_email AS twoFactorEmail,
        two_factor_whatsapp AS twoFactorWhatsapp,
        created_at AS createdAt
      FROM users
      WHERE id = ?
      LIMIT 1
    `)
    .get(Number(userId)) as LocalUserRow | undefined;
}

function getLocalUsers() {
  if (!sqlite) return [];

  return sqlite
    .prepare(`
      SELECT
        id,
        username,
        password_hash AS passwordHash,
        display_name AS displayName,
        display_name_ar AS displayNameAr,
        display_name_en AS displayNameEn,
        role,
        is_active AS isActive,
        pending_approval AS pendingApproval,
        permissions,
        client_id AS clientId,
        client_view_permissions AS clientViewPermissions,
        email,
        phone,
        whatsapp_api_key AS whatsappApiKey,
        receiver_signature_base64 AS receiverSignatureBase64,
        two_factor_email AS twoFactorEmail,
        two_factor_whatsapp AS twoFactorWhatsapp,
        created_at AS createdAt
      FROM users
      ORDER BY id ASC
    `)
    .all() as LocalUserRow[];
}

// User IDs are local to each database. A username identifies the same account.
// Existing accounts are left intact because users has no updated_at column to
// resolve concurrent password, permission, or activation changes safely.
async function syncUsersBeforeQueue(client: any) {
  let inserted = 0;
  for (const user of getLocalUsers()) {
    const username = String(user.username || "").trim();
    if (!username || !user.passwordHash) {
      throw new Error(`Local user ${user.id} has no username or password hash`);
    }
    const existing = await client.query(
      "SELECT id FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM($1)) LIMIT 2",
      [username]
    ) as { rows?: Array<{ id: number }> };
    if ((existing.rows?.length ?? 0) > 1) {
      throw new Error(`Ambiguous online user match for username: ${username}`);
    }
    if (existing.rows?.length) continue;

    const onlineClientId = user.clientId
      ? await resolveOnlineClientIdForLocalClientId(client, user.clientId)
      : null;
    await client.query(
      `INSERT INTO users (
        username, password_hash, display_name, display_name_ar, display_name_en,
        role, is_active, pending_approval, permissions, client_id,
        client_view_permissions, email, phone, whatsapp_api_key,
        receiver_signature_base64, two_factor_email, two_factor_whatsapp, created_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10,
        $11::jsonb, $12, $13, $14, $15, $16, $17, $18
      )`,
      [
        username, user.passwordHash, user.displayName,
        user.displayNameAr, user.displayNameEn, user.role || "user",
        user.isActive !== 0, user.pendingApproval === 1,
        user.permissions, onlineClientId, user.clientViewPermissions,
        user.email, user.phone, user.whatsappApiKey,
        user.receiverSignatureBase64, user.twoFactorEmail === 1,
        user.twoFactorWhatsapp === 1, toPgTimestamp(user.createdAt) ?? new Date(),
      ]
    );
    inserted += 1;
  }
  console.log("[SYNC][PUSH][USERS][DONE]", { inserted });
}

async function pullUsersFromOnline(client: any, clientIdMap: Map<number, number>) {
  if (!sqlite) throw new Error("SQLite database is not available");
  const result = await client.query(`
    SELECT id, user_sync_id, username, password_hash, display_name, display_name_ar,
      display_name_en, role, is_active, pending_approval, permissions,
      client_id, client_view_permissions, email, phone, whatsapp_api_key,
      receiver_signature_base64, two_factor_email, two_factor_whatsapp, created_at
    FROM users ORDER BY id ASC
  `) as { rows?: Array<Record<string, any>> };
  const rows = result.rows || [];
  let inserted = 0;
  let skipped = 0;

  for (const user of rows) {
    const username = String(user.username || "").trim();
    if (!username || !user.password_hash) {
      throw new Error(`Online user ${user.id} has no username or password hash`);
    }
    const existing = sqlite.prepare(
      "SELECT id FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM(?)) LIMIT 2"
    ).all(username) as Array<{ id: number }>;
    if (existing.length > 1) {
      throw new Error(`Ambiguous local user match for username: ${username}`);
    }
    if (existing.length) {
      skipped += 1;
      continue;
    }
    const localClientId = user.client_id == null
      ? null
      : clientIdMap.get(Number(user.client_id));
    if (user.client_id != null && !localClientId) {
      throw new Error(`No local client mapping for online user ${username}`);
    }
    sqlite.prepare(`
      INSERT INTO users (
        username, password_hash, display_name, display_name_ar, display_name_en,
        role, is_active, pending_approval, permissions, client_id,
        client_view_permissions, email, phone, whatsapp_api_key,
        receiver_signature_base64, two_factor_email, two_factor_whatsapp, created_at, user_sync_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      username, user.password_hash, user.display_name,
      user.display_name_ar, user.display_name_en, user.role || "user",
      user.is_active === false ? 0 : 1, user.pending_approval === true ? 1 : 0,
      user.permissions == null ? null : JSON.stringify(user.permissions),
      localClientId,
      user.client_view_permissions == null ? null : JSON.stringify(user.client_view_permissions),
      user.email, user.phone, user.whatsapp_api_key,
      user.receiver_signature_base64, user.two_factor_email === true ? 1 : 0,
      user.two_factor_whatsapp === true ? 1 : 0,
      toSqliteTimestamp(user.created_at) ?? Date.now(),
      user.user_sync_id ?? null
    );
    inserted += 1;
  }
  console.log("[SYNC][PULL][USERS][DONE]", { total: rows.length, inserted, skipped });
  return { total: rows.length, inserted, skipped };
}

async function pullTemplatesFromOnline(client: any) {
  ensureLocalTemplateUpdates();
  await ensurePgTemplateUpdates(client);
  ensureLocalTemplateNumbers();
  await ensurePgTemplateNumbers(client, true);
  if (!sqlite) throw new Error("SQLite database is not available");
  const result = await client.query(
    "SELECT item_code, description, default_unit_price, created_at, updated_at FROM invoice_item_templates ORDER BY item_code ASC"
  ) as { rows?: Array<{
    item_code: string | null;
    description: string;
    default_unit_price: number | string | null;
    updated_at: string | Date | null;
    created_at: string | Date | null;
  }> };
  const rows = result.rows || [];
  let inserted = 0;
  const local = sqlite.prepare(
    "SELECT id, item_code AS itemCode, description, updated_at AS updatedAt FROM invoice_item_templates"
  ).all() as Array<{ id: number; itemCode: string | null; description: string; updatedAt?: number | null }>;

  for (const template of rows) {
    const code = String(template.item_code || "").trim();
    const description = String(template.description || "").trim();
    if (!code || !description) throw new Error("Online template has no code or description");

    const byDescription = local.filter(
      row => normalizeText(row.description) === normalizeText(description)
    );
    if (byDescription.length > 1) throw new Error(`AMBIGUOUS_LOCAL_TEMPLATE_DESCRIPTION: ${description}`);
    if (byDescription.length === 1) {
      const matched = byDescription[0];
      const localTime = Number(matched.updatedAt ?? 0);
      const onlineTime = toSqliteTimestamp(template.updated_at) ?? 0;
      if (localTime === 0 || onlineTime > localTime) {
        sqlite.prepare(`UPDATE invoice_item_templates SET default_unit_price=?, updated_at=?
          WHERE id=? AND COALESCE(updated_at,0)=?`).run(
          Number(template.default_unit_price ?? 0), onlineTime || null, matched.id, localTime
        );
      }
      // Do not replace the local code with a different Online code.
      continue;
    }
    if (local.some(row => row.itemCode === code)) {
      throw new Error(`TEMPLATE_DESCRIPTION_CONFLICT: ${code}: ${description}`);
    }

    const insertedRow = sqlite.prepare(`
      INSERT INTO invoice_item_templates (item_code, description, default_unit_price, created_at)
      VALUES (?, ?, ?, ?)
    `).run(
      code, description, Number(template.default_unit_price ?? 0),
      toSqliteTimestamp(template.created_at) ?? Date.now()
    );
    sqlite.prepare("UPDATE invoice_item_templates SET updated_at=? WHERE id=?").run(toSqliteTimestamp(template.updated_at), Number(insertedRow.lastInsertRowid));
    local.push({ id: Number(insertedRow.lastInsertRowid), itemCode: code, description, updatedAt: toSqliteTimestamp(template.updated_at) });
    inserted += 1;
  }
  await pullAllocatedTemplateNumbers(client);
  console.log("[SYNC][PULL][TEMPLATES][DONE]", { total: rows.length, inserted });
  return { total: rows.length, inserted };
}

function getLocalClient(clientId: number) {
  return sqlite
    ?.prepare(`
      SELECT
        id,
        name,
        email,
        phone,
        address,
        tax_id AS taxId,
        notes,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM clients
      WHERE id = ?
      LIMIT 1
    `)
    .get(Number(clientId)) as LocalClientRow | undefined;
}

function getLocalClients() {
  return sqlite?.prepare(`
    SELECT id, name, email, phone, address, tax_id AS taxId, notes,
           created_at AS createdAt, updated_at AS updatedAt
    FROM clients ORDER BY id ASC
  `).all() as LocalClientRow[] | undefined;
}

function getLocalTemplates() {
  return sqlite?.prepare(`
    SELECT id, item_code AS itemCode, description,
           default_unit_price AS defaultUnitPrice, created_at AS createdAt, updated_at AS updatedAt
    FROM invoice_item_templates ORDER BY item_code ASC
  `).all() as LocalTemplateRow[] | undefined;
}

function toPgTimestamp(value: number | null | undefined) {
  return value ? new Date(Number(value)) : null;
}

function toSqliteTimestamp(value: string | Date | null | undefined) {
  if (!value) return null;

  const timestamp = value instanceof Date
    ? value.getTime()
    : new Date(value).getTime();

  return Number.isFinite(timestamp) ? timestamp : null;
}

function todayIsoDate() {
  return new Date().toISOString().split("T")[0];
}

function getInvoiceIssueDate(invoice: LocalInvoiceRow) {
  return String(invoice.issueDate || "").trim() || todayIsoDate();
}

function errorMessage(err: unknown) {
  return err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500);
}

function logInvoiceSync(operation: string, invoice: LocalInvoiceRow) {
  console.log("[SYNC][INVOICE]", {
    operation,
    invoiceId: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
  });
}

function hasDeletedAt(row: { deleted_at?: unknown } | null | undefined) {
  return row?.deleted_at !== null && row?.deleted_at !== undefined;
}

function keepOnlineInvoiceDeletion(row: { deleted_at?: unknown } | null | undefined, invoice: LocalInvoiceRow) {
  if (!row || !hasDeletedAt(row)) return false;
  acceptOnlineDocumentDeletion("invoice", invoice.id, row.deleted_at);
  return true;
}
function keepOnlineReceiptDeletion(row: { deleted_at?: unknown } | null | undefined, receipt: LocalReceiptRow) {
  if (!row || !hasDeletedAt(row)) return false;
  acceptOnlineDocumentDeletion("receipt", receipt.id, row.deleted_at);
  return true;
}

function isSupportedSyncRow(row: SyncQueueRow) {
  return (
    (row.entityType === "invoice" || row.entityType === "receipt" || row.entityType === "accounting" || row.entityType === "customer_ledger") &&
    (row.operation === "create" || row.operation === "update" ||
      ((row.entityType === "invoice" || row.entityType === "receipt") && (row.operation === "delete" || row.operation === "restore")))
  );
}

function markSynced(id: number) {
  const now = Date.now();
  sqlite
    ?.prepare(`
      UPDATE sync_queue
      SET status = 'synced',
          synced_at = ?,
          last_error = NULL,
          updated_at = ?
      WHERE id = ?
    `)
    .run(now, now, id);
}

function markFailed(row: SyncQueueRow, message: string) {
  sqlite
    ?.prepare(`
      UPDATE sync_queue
      SET status = 'failed',
          retry_count = ?,
          last_error = ?,
          updated_at = ?
      WHERE id = ?
    `)
    .run(Number(row.retryCount || 0) + 1, message, Date.now(), row.id);
}

function markRetrying(row: SyncQueueRow) {
  sqlite
    ?.prepare(`
      UPDATE sync_queue
      SET status = 'pending',
          updated_at = ?
      WHERE id = ?
    `)
    .run(Date.now(), row.id);
}

async function createOnlineClient(connectionString: string) {
  const client = new PgClient({
    connectionString,
    connectionTimeoutMillis: 5000,
    query_timeout: 10000,
  });

  await client.connect();
  guardSyncClient(client);
  await client.query("select 1");
  console.log("Sync worker PostgreSQL select 1 succeeded");

  return client;
}

async function getOnlineClientColumns(client: any) {
  const result = await client.query(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_name = 'clients'
  `) as { rows?: Array<{ column_name: string }> };

  return new Set((result.rows || []).map((row) => row.column_name));
}


function matchClientNameFallback(rows: any[], source: { name: string; taxId?: string | null; email?: string | null; phone?: string | null }): number | null {
  if (rows.length > 1) throw new Error(`AMBIGUOUS_CLIENT_NAME: ${source.name}`);
  const row = rows[0];
  if (!row) return null;
  const cleanPhone = (v: unknown) => String(v || "").replace(/[^0-9+]/g, "");
  for (const [local, online] of [
    [String(source.taxId || "").trim(), String(row.tax_id || "").trim()],
    [normalizeText(source.email), normalizeText(row.email)],
    [cleanPhone(source.phone), cleanPhone(row.phone)],
  ]) if (local && online && local !== online) throw new Error(`CLIENT_IDENTITY_CONFLICT: same name, different identifiers: ${source.name}`);
  return Number(row.id);
}

async function findOnlineClientId(client: any, localClient: LocalClientRow) {
  const taxId = String(localClient.taxId || "").trim();
  const email = String(localClient.email || "").trim().toLowerCase();
  const phone = String(localClient.phone || "")
    .replace(/[^\d+]/g, "")
    .trim();

  const matchedIds = new Set<number>();

  if (taxId) {
    const result = await client.query(
      `
        SELECT id
        FROM clients
        WHERE trim(COALESCE(tax_id, '')) = $1
        LIMIT 2
      `,
      [taxId]
    ) as { rows?: Array<{ id: number }> };

    if ((result.rows?.length || 0) > 1) {
      throw new Error(
        `Ambiguous online client match by tax_id for local client ${localClient.id}`
      );
    }

    if (result.rows?.[0]?.id) {
      matchedIds.add(Number(result.rows[0].id));
    }
  }

  if (email) {
    const result = await client.query(
      `
        SELECT id
        FROM clients
        WHERE lower(trim(COALESCE(email, ''))) = $1
        LIMIT 2
      `,
      [email]
    ) as { rows?: Array<{ id: number }> };

    if ((result.rows?.length || 0) > 1) {
      throw new Error(
        `Ambiguous online client match by email for local client ${localClient.id}`
      );
    }

    if (result.rows?.[0]?.id) {
      matchedIds.add(Number(result.rows[0].id));
    }
  }

  if (phone) {
    const result = await client.query(
      `
        SELECT id
        FROM clients
        WHERE regexp_replace(COALESCE(phone, ''), '[^0-9+]', '', 'g') = $1
        LIMIT 2
      `,
      [phone]
    ) as { rows?: Array<{ id: number }> };

    if ((result.rows?.length || 0) > 1) {
      throw new Error(
        `Ambiguous online client match by phone for local client ${localClient.id}`
      );
    }

    if (result.rows?.[0]?.id) {
      matchedIds.add(Number(result.rows[0].id));
    }
  }

  if (matchedIds.size > 1) {
    throw new Error(
      `CLIENT_IDENTITY_CONFLICT: tax ID, email, or phone for local client ${localClient.id} match different online clients`
    );
  }

  let onlineClientId: number | null = Array.from(matchedIds)[0] ?? null;
  if (!onlineClientId && normalizeText(localClient.name)) {
    const candidates = await client.query(
      `SELECT id,name,email,phone,tax_id FROM clients
       WHERE lower(regexp_replace(trim(name), '\\s+', ' ', 'g')) = $1 LIMIT 2`,
      [normalizeText(localClient.name)]
    );
    onlineClientId = matchClientNameFallback(candidates.rows || [], localClient);
  }

  if (onlineClientId) {
    console.log("[SYNC][CLIENT_MAPPING]", {
      localClientId: localClient.id,
      onlineClientId,
      matchedBy: "tax_id/email/phone",
    });
  }

  return onlineClientId;
}

function findLocalClientIdForOnlineClient(onlineClient: OnlineClientRow) {
  if (!sqlite) return null;

  const taxId = String(onlineClient.tax_id || "").trim();
  const email = String(onlineClient.email || "").trim().toLowerCase();
  const phone = String(onlineClient.phone || "")
    .replace(/[^\d+]/g, "")
    .trim();

  const matchedIds = new Set<number>();

  if (taxId) {
    const rows = sqlite
      .prepare(`
        SELECT id
        FROM clients
        WHERE trim(COALESCE(tax_id, '')) = ?
        LIMIT 2
      `)
      .all(taxId) as Array<{ id: number }>;

    if (rows.length > 1) {
      throw new Error(
        `Ambiguous local client match by tax_id for online client ${onlineClient.id}`
      );
    }

    if (rows[0]?.id) {
      matchedIds.add(Number(rows[0].id));
    }
  }

  if (email) {
    const rows = sqlite
      .prepare(`
        SELECT id
        FROM clients
        WHERE lower(trim(COALESCE(email, ''))) = ?
        LIMIT 2
      `)
      .all(email) as Array<{ id: number }>;

    if (rows.length > 1) {
      throw new Error(
        `Ambiguous local client match by email for online client ${onlineClient.id}`
      );
    }

    if (rows[0]?.id) {
      matchedIds.add(Number(rows[0].id));
    }
  }

  if (phone) {
    const rows = sqlite
      .prepare(`
        SELECT id
        FROM clients
        WHERE replace(
                replace(
                  replace(
                    replace(
                      replace(COALESCE(phone, ''), ' ', ''),
                    '-', ''),
                  '(', ''),
                ')', ''),
              '.', '') = ?
        LIMIT 2
      `)
      .all(phone) as Array<{ id: number }>;

    if (rows.length > 1) {
      throw new Error(
        `Ambiguous local client match by phone for online client ${onlineClient.id}`
      );
    }

    if (rows[0]?.id) {
      matchedIds.add(Number(rows[0].id));
    }
  }

  if (matchedIds.size > 1) {
    throw new Error(
      `CLIENT_IDENTITY_CONFLICT: tax ID, email, or phone for online client ${onlineClient.id} match different local clients`
    );
  }

  let localClientId: number | null = Array.from(matchedIds)[0] ?? null;
  if (!localClientId && normalizeText(onlineClient.name)) {
    const candidates = (getLocalClients() || []).filter(row => normalizeText(row.name) === normalizeText(onlineClient.name));
    localClientId = matchClientNameFallback(candidates.map(row => ({ ...row, tax_id: row.taxId })), {
      name: onlineClient.name, taxId: onlineClient.tax_id, email: onlineClient.email, phone: onlineClient.phone,
    });
  }

  if (localClientId) {
    console.log("[SYNC][CLIENT_MAPPING][ONLINE_TO_LOCAL]", {
      onlineClientId: onlineClient.id,
      localClientId,
      matchedBy: "tax_id/email/phone",
    });
  }

  return localClientId;
}

async function pullClientsFromOnline(client: any) {
  if (!sqlite) {
    throw new Error("SQLite database is not available");
  }

  const result = await client.query(`
    SELECT
      id,
      name,
      email,
      phone,
      address,
      tax_id,
      notes,
      created_at,
      updated_at
    FROM clients
    ORDER BY id ASC
  `) as { rows?: OnlineClientRow[] };

  const onlineClients = result.rows || [];
  const clientIdMap = new Map<number, number>();

  let inserted = 0;
  let updated = 0;

  for (const onlineClient of onlineClients) {
    const name = String(onlineClient.name || "").trim();

    if (!name) {
      throw new Error(
        `Online client ${onlineClient.id} has no name`
      );
    }

    const existingLocalId =
      findLocalClientIdForOnlineClient(onlineClient);

    if (existingLocalId) {
      const existing = sqlite
        .prepare(`
          SELECT
            id,
            name,
            email,
            phone,
            address,
            tax_id AS taxId,
            notes,
            created_at AS createdAt,
            updated_at AS updatedAt
          FROM clients
          WHERE id = ?
          LIMIT 1
        `)
        .get(existingLocalId) as
        | {
            id: number;
            name: string;
            email: string | null;
            phone: string | null;
            address: string | null;
            taxId: string | null;
            notes: string | null;
            createdAt: number | null;
            updatedAt: number | null;
          }
        | undefined;

      if (!existing) {
        throw new Error(
          `Mapped local client ${existingLocalId} was not found`
        );
      }
    const localUpdatedAt = existing.updatedAt
      ? new Date(existing.updatedAt).getTime()
      : 0;

    const onlineUpdatedAt = onlineClient.updated_at
      ? new Date(onlineClient.updated_at).getTime()
      : 0;

    if (localUpdatedAt > onlineUpdatedAt) {
      clientIdMap.set(Number(onlineClient.id), existingLocalId);

      console.log("[SYNC][PULL][CLIENT][SKIP_OLDER_ONLINE]", {
        onlineClientId: onlineClient.id,
        localClientId: existingLocalId,
        localUpdatedAt,
        onlineUpdatedAt,
      });

      continue;
    }

    if (
      localUpdatedAt > 0 &&
      onlineUpdatedAt > 0 &&
      localUpdatedAt === onlineUpdatedAt
    ) {
      clientIdMap.set(Number(onlineClient.id), existingLocalId);

      console.log("[SYNC][PULL][CLIENT][SKIP_SAME_TIMESTAMP]", {
        onlineClientId: onlineClient.id,
        localClientId: existingLocalId,
        localUpdatedAt,
        onlineUpdatedAt,
      });

      continue;
    }

      sqlite
        .prepare(`
          UPDATE clients
          SET
            name = ?,
            email = ?,
            phone = ?,
            address = ?,
            tax_id = ?,
            notes = ?,
            created_at = ?,
            updated_at = ?
          WHERE id = ?
        `)
        .run(
          name,
          onlineClient.email ?? existing.email,
          onlineClient.phone ?? existing.phone,
          onlineClient.address ?? existing.address,
          onlineClient.tax_id ?? existing.taxId,
          onlineClient.notes ?? existing.notes,
          toSqliteTimestamp(onlineClient.created_at) ?? existing.createdAt,
          toSqliteTimestamp(onlineClient.updated_at) ??
            existing.updatedAt ??
            Date.now(),
          existingLocalId
        );

      clientIdMap.set(Number(onlineClient.id), existingLocalId);
      updated += 1;

      console.log("[SYNC][PULL][CLIENT][UPDATE]", {
        onlineClientId: onlineClient.id,
        localClientId: existingLocalId,
      });

      continue;
    }

    const insertResult = sqlite
      .prepare(`
        INSERT INTO clients (
          name,
          email,
          phone,
          address,
          tax_id,
          notes,
          created_at,
          updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        name,
        onlineClient.email ?? null,
        onlineClient.phone ?? null,
        onlineClient.address ?? null,
        onlineClient.tax_id ?? null,
        onlineClient.notes ?? null,
        toSqliteTimestamp(onlineClient.created_at) ?? Date.now(),
        toSqliteTimestamp(onlineClient.updated_at) ?? Date.now()
      );

    const localClientId = Number(insertResult.lastInsertRowid);

    clientIdMap.set(Number(onlineClient.id), localClientId);
    inserted += 1;

    console.log("[SYNC][PULL][CLIENT][INSERT]", {
      onlineClientId: onlineClient.id,
      localClientId,
    });
  }

  console.log("[SYNC][PULL][CLIENTS][DONE]", {
    online: onlineClients.length,
    inserted,
    updated,
  });

  return {
    clientIdMap,
    total: onlineClients.length,
    inserted,
    updated,
  };
}

async function pullInvoicesFromOnline(
  client: any,
  clientIdMap: Map<number, number>
) {
  if (!sqlite) {
    throw new Error("SQLite database is not available");
  }

  const result = await client.query(`
    SELECT
      id,
      invoice_number,
      client_id,
      issue_date,
      due_date,
      status,
      subtotal,
      tax_rate,
      tax_amount,
      total,
      notes,
      shipment_ref,
      bill_of_lading,
      package_count,
      shipment_weight,
      port_of_entry,
      importer_exporter_name,
      advance_payment,
      created_by,
      deleted_at,
      created_at,
      updated_at
    FROM invoices i
    WHERE COALESCE(to_jsonb(i)->>'created_source','desktop') <> 'web'
    ORDER BY id ASC
  `) as { rows?: OnlineInvoiceRow[] };

  const onlineInvoices = result.rows || [];
  const restoreMarkers = await readDocumentRestoreMarkers(client, "invoice");
  const invoiceIdMap = new Map<number, number>();
  const invoiceIdsAllowedForItemPull = new Set<number>();

  let inserted = 0;
  let updated = 0;
  let skipped = 0;

  for (const onlineInvoice of onlineInvoices) {
    const localClientId =
      clientIdMap.get(Number(onlineInvoice.client_id));

    if (!localClientId) {
      console.warn("[SYNC][PULL][INVOICE][SKIP_CLIENT]", {
        onlineInvoiceId: onlineInvoice.id,
        onlineClientId: onlineInvoice.client_id,
      });

      skipped += 1;
      continue;
    }

    const localCreatedBy = await resolveLocalUserIdFromOnline(client, onlineInvoice.created_by);
    const shipmentRef =
      String(onlineInvoice.shipment_ref ?? "").trim() || null;

    const numberMatches = sqlite.prepare("SELECT id FROM invoices WHERE invoice_number=? AND client_id=? AND created_source<>'web' LIMIT 2")
      .all(String(onlineInvoice.invoice_number), localClientId) as Array<{id:number}>;
    if (numberMatches.length > 1) throw new Error("Ambiguous local invoice number during pull");
    const existingLocalId = numberMatches[0]?.id ?? findLocalInvoiceIdByShipmentRef(shipmentRef);
    if (blocksDocumentPull("invoice", onlineInvoice, existingLocalId, localClientId, null, restoreMarkers.get(Number(onlineInvoice.id)))) {
      if (existingLocalId) invoiceIdMap.set(Number(onlineInvoice.id), existingLocalId);
      skipped += 1;
      continue;
    }

    if (existingLocalId) {
      const localInvoice = getLocalInvoice(String(existingLocalId));

      const localUpdatedAt = localInvoice?.updatedAt
        ? new Date(localInvoice.updatedAt).getTime()
        : 0;

      const onlineUpdatedAt = onlineInvoice.updated_at
        ? new Date(onlineInvoice.updated_at).getTime()
        : 0;

      if (!hasDeletedAt(onlineInvoice) && localUpdatedAt > onlineUpdatedAt) {
        console.log("[SYNC][PULL][INVOICE][SKIP_OLDER_ONLINE]", {
          onlineInvoiceId: onlineInvoice.id,
          localInvoiceId: existingLocalId,
          shipmentRef,
          localUpdatedAt,
          onlineUpdatedAt,
        });

        invoiceIdMap.set(
          Number(onlineInvoice.id),
          existingLocalId
        );

        skipped += 1;
        continue;
      }

      if (
        !hasDeletedAt(onlineInvoice) &&
        localUpdatedAt > 0 &&
        onlineUpdatedAt > 0 &&
        localUpdatedAt === onlineUpdatedAt
      ) {
        invoiceIdMap.set(
          Number(onlineInvoice.id),
          existingLocalId
        );



        skipped += 1;
        continue;
      }

      sqlite
        .prepare(`
          UPDATE invoices
          SET
            client_id = ?,
            issue_date = ?,
            due_date = ?,
            status = ?,
            subtotal = ?,
            tax_rate = ?,
            tax_amount = ?,
            total = ?,
            notes = ?,
            shipment_ref = ?,
            bill_of_lading = ?,
            package_count = ?,
            shipment_weight = ?,
            port_of_entry = ?,
            importer_exporter_name = ?,
            advance_payment = ?,
            created_by = COALESCE(?, created_by),
            deleted_at = ?,
            created_at = COALESCE(?, created_at),
            updated_at = COALESCE(?, updated_at)
          WHERE id = ?
        `)
        .run(
          localClientId,
          String(onlineInvoice.issue_date || todayIsoDate()),
          onlineInvoice.due_date
            ? String(onlineInvoice.due_date)
            : null,
          onlineInvoice.status ?? "draft",
          Number(onlineInvoice.subtotal ?? 0),
          Number(onlineInvoice.tax_rate ?? 0),
          Number(onlineInvoice.tax_amount ?? 0),
          Number(onlineInvoice.total ?? 0),
          onlineInvoice.notes ?? null,
          shipmentRef,
          onlineInvoice.bill_of_lading ?? null,
          onlineInvoice.package_count === null
            ? null
            : Number(onlineInvoice.package_count),
          onlineInvoice.shipment_weight === null
            ? null
            : Number(onlineInvoice.shipment_weight),
          onlineInvoice.port_of_entry ?? null,
          onlineInvoice.importer_exporter_name ?? null,
          Number(onlineInvoice.advance_payment ?? 0),
          localCreatedBy,
          toSqliteTimestamp(onlineInvoice.deleted_at),
          toSqliteTimestamp(onlineInvoice.created_at),
          toSqliteTimestamp(onlineInvoice.updated_at),
          existingLocalId
        );

      invoiceIdMap.set(
        Number(onlineInvoice.id),
        existingLocalId
      );

      invoiceIdsAllowedForItemPull.add(Number(onlineInvoice.id));

      updated += 1;

      console.log("[SYNC][PULL][INVOICE][UPDATE]", {
        onlineInvoiceId: onlineInvoice.id,
        localInvoiceId: existingLocalId,
        shipmentRef,
        localUpdatedAt,
        onlineUpdatedAt,
      });

      continue;
    }

  const localInvoiceNumber =
    getAvailableLocalInvoiceNumber(onlineInvoice.invoice_number);

    const insertResult = sqlite
      .prepare(`
        INSERT INTO invoices (
          invoice_number,
          client_id,
          issue_date,
          due_date,
          status,
          subtotal,
          tax_rate,
          tax_amount,
          total,
          notes,
          shipment_ref,
          bill_of_lading,
          package_count,
          shipment_weight,
          port_of_entry,
          importer_exporter_name,
          advance_payment,
          created_by,
          deleted_at,
          created_at,
          updated_at
        )
        VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
      `)
      .run(
        localInvoiceNumber,
        localClientId,
        String(onlineInvoice.issue_date || todayIsoDate()),
        onlineInvoice.due_date
          ? String(onlineInvoice.due_date)
          : null,
        onlineInvoice.status ?? "draft",
        Number(onlineInvoice.subtotal ?? 0),
        Number(onlineInvoice.tax_rate ?? 0),
        Number(onlineInvoice.tax_amount ?? 0),
        Number(onlineInvoice.total ?? 0),
        onlineInvoice.notes ?? null,
        shipmentRef,
        onlineInvoice.bill_of_lading ?? null,
        onlineInvoice.package_count === null
          ? null
          : Number(onlineInvoice.package_count),
        onlineInvoice.shipment_weight === null
          ? null
          : Number(onlineInvoice.shipment_weight),
        onlineInvoice.port_of_entry ?? null,
        onlineInvoice.importer_exporter_name ?? null,
        Number(onlineInvoice.advance_payment ?? 0),
        localCreatedBy,
        toSqliteTimestamp(onlineInvoice.deleted_at),
        toSqliteTimestamp(onlineInvoice.created_at) ?? Date.now(),
        toSqliteTimestamp(onlineInvoice.updated_at) ?? Date.now()
      );

    const localInvoiceId =
      Number(insertResult.lastInsertRowid);

    invoiceIdMap.set(
      Number(onlineInvoice.id),
      localInvoiceId
    );

    invoiceIdsAllowedForItemPull.add(Number(onlineInvoice.id));

    inserted += 1;

    console.log("[SYNC][PULL][INVOICE][INSERT]", {
      onlineInvoiceId: onlineInvoice.id,
      localInvoiceId,
      shipmentRef,
    });
  }

  console.log("[SYNC][PULL][INVOICES][DONE]", {
    online: onlineInvoices.length,
    inserted,
    updated,
    skipped,
  });

  return {
    invoiceIdMap,
    invoiceIdsAllowedForItemPull,
    total: onlineInvoices.length,
    inserted,
    updated,
    skipped,
  };
}

async function pullInvoiceItemsFromOnline(
  client: any,
  invoiceIdMap: Map<number, number>,
  invoiceIdsAllowedForItemPull: Set<number>
) {
  if (!sqlite) {
    throw new Error("SQLite database is not available");
  }

  const result = await client.query(`
    SELECT
      id,
      invoice_id,
      description,
      quantity,
      unit_price,
      total
    FROM invoice_items
    ORDER BY invoice_id ASC, id ASC
  `) as { rows?: OnlineInvoiceItemRow[] };

  const onlineItems = result.rows || [];

  const itemsByOnlineInvoiceId =
    new Map<number, OnlineInvoiceItemRow[]>();

  for (const onlineItem of onlineItems) {
    const onlineInvoiceId = Number(onlineItem.invoice_id);

    const currentItems =
      itemsByOnlineInvoiceId.get(onlineInvoiceId) || [];

    currentItems.push(onlineItem);
    itemsByOnlineInvoiceId.set(onlineInvoiceId, currentItems);
  }

  let invoicesProcessed = 0;
  let inserted = 0;
  let skipped = 0;

  for (const onlineInvoiceId of invoiceIdsAllowedForItemPull) {
    const localInvoiceId =
      invoiceIdMap.get(Number(onlineInvoiceId));

    if (!localInvoiceId) {
      console.warn("[SYNC][PULL][INVOICE_ITEMS][SKIP_MAPPING]", {
        onlineInvoiceId,
      });

      skipped += 1;
      continue;
    }

    const invoiceItems =
      itemsByOnlineInvoiceId.get(Number(onlineInvoiceId)) || [];

    // Reuse local identities for matching occurrences. Repeated Online pulls
    // must not create a new batch of IDs that internal sync would merge back.
    const reconciled = reconcileInvoiceItems(sqlite, localInvoiceId, invoiceItems.map(item => ({
      description: String(item.description || ""),
      quantity: Number(item.quantity ?? 0),
      unit_price: Number(item.unit_price ?? 0),
      total: Number(item.total ?? 0),
    })));
    inserted += reconciled.inserted;

    invoicesProcessed += 1;

    console.log("[SYNC][PULL][INVOICE_ITEMS][INVOICE_DONE]", {
      onlineInvoiceId,
      localInvoiceId,
      items: invoiceItems.length,
    });
  }

  console.log("[SYNC][PULL][INVOICE_ITEMS][DONE]", {
    onlineItems: onlineItems.length,
    invoicesProcessed,
    inserted,
    skipped,
  });

  return {
    total: onlineItems.length,
    invoicesProcessed,
    inserted,
    skipped,
  };
}

async function resolveLocalUserIdFromOnline(
  client: any,
  onlineUserId: number | null | undefined
): Promise<number | null> {
  if (!sqlite || !onlineUserId) return null;

  const result = await client.query(
    `
      SELECT username
      FROM users
      WHERE id = $1
      LIMIT 1
    `,
    [Number(onlineUserId)]
  ) as { rows?: Array<{ username: string }> };

  const username = String(result.rows?.[0]?.username || "").trim();
  if (!username) return null;

  const localUser = sqlite
    .prepare(`
      SELECT id
      FROM users
      WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))
      LIMIT 2
    `)
    .all(username) as Array<{ id: number }>;

  if (localUser.length > 1) {
    throw new Error(`Ambiguous local user match for username: ${username}`);
  }

  return localUser[0]?.id ? Number(localUser[0].id) : null;
}

async function pullReceiptsFromOnline(
  client: any,
  clientIdMap: Map<number, number>,
  invoiceIdMap: Map<number, number>
) {
  if (!sqlite) {
    throw new Error("SQLite database is not available");
  }

  const result = await client.query(`
    SELECT
      id,
      receipt_number,
      client_id,
      invoice_id,
      amount,
      payment_method,
      status,
      notes,
      receipt_date,
      created_by,
      deleted_at,
      created_at
    FROM receipts r
    WHERE COALESCE(to_jsonb(r)->>'created_source','desktop') <> 'web'
    ORDER BY id ASC
  `) as { rows?: OnlineReceiptRow[] };

  const onlineReceipts = result.rows || [];
  const restoreMarkers = await readDocumentRestoreMarkers(client, "receipt");

  let inserted = 0;
  let updated = 0;
  let skipped = 0;

  for (const onlineReceipt of onlineReceipts) {
    const localClientId =
      clientIdMap.get(Number(onlineReceipt.client_id));

    if (!localClientId) {
      console.warn("[SYNC][PULL][RECEIPT][SKIP_CLIENT_MAPPING]", {
        onlineReceiptId: onlineReceipt.id,
        onlineClientId: onlineReceipt.client_id,
      });

      skipped += 1;
      continue;
    }

    let localInvoiceId: number | null = null;

    if (onlineReceipt.invoice_id !== null) {
      localInvoiceId =
        invoiceIdMap.get(Number(onlineReceipt.invoice_id)) ?? null;

      if (!localInvoiceId) {
        console.warn("[SYNC][PULL][RECEIPT][SKIP_INVOICE_MAPPING]", {
          onlineReceiptId: onlineReceipt.id,
          onlineInvoiceId: onlineReceipt.invoice_id,
        });

        skipped += 1;
        continue;
      }
    }

    const amount = Number(onlineReceipt.amount ?? 0);

    const localCreatedBy = await resolveLocalUserIdFromOnline(
      client,
      onlineReceipt.created_by
    );

    const key = receiptSyncTargetKey();
    const linkedId = localReceiptLink(sqlite, key, Number(onlineReceipt.id));
    if(linkedId && !sqlite.prepare('SELECT id FROM receipts WHERE id=?').get(linkedId))
      throw Error('RECEIPT_IDENTITY_CONFLICT: linked local receipt is missing');
    const existingLocalId = linkedId || findLocalReceiptIdForOnlineReceipt(
      localClientId, localInvoiceId, amount, String(onlineReceipt.receipt_number || '')
    );
    if(existingLocalId) rememberReceiptLink(sqlite,key,existingLocalId,Number(onlineReceipt.id));

    if (blocksDocumentPull("receipt", onlineReceipt, existingLocalId, localClientId, localInvoiceId, restoreMarkers.get(Number(onlineReceipt.id)))) {
      skipped += 1;
      continue;
    }
    onlineReceipt.receipt_number = await normalizeOnlineReceiptNumber(client,onlineReceipt,sqlite,existingLocalId);
    const synchronizedNumber = uniqueLocalReceiptNumber(sqlite,String(onlineReceipt.receipt_number || ''),existingLocalId);
    if (existingLocalId) {
      sqlite
        .prepare(`
          UPDATE receipts
          SET
            receipt_number = ?,
            client_id = ?,
            invoice_id = ?,
            amount = ?,
            payment_method = ?,
            status = ?,
            notes = ?,
            receipt_date = ?,
            created_by = ?,
            deleted_at = ?,
            created_at = ?
          WHERE id = ?
        `)
        .run(
          synchronizedNumber,
          localClientId,
          localInvoiceId,
          amount,
          String(onlineReceipt.payment_method || "cash"),
          String(onlineReceipt.status || "draft"),
          onlineReceipt.notes ?? null,
          String(onlineReceipt.receipt_date || ""),
          localCreatedBy,
          toSqliteTimestamp(onlineReceipt.deleted_at),
          toSqliteTimestamp(onlineReceipt.created_at),
          existingLocalId
        );

      sqlite.prepare("UPDATE customer_ledger SET reference_number=?, invoice_id=? WHERE receipt_id=? AND reference_type='receipt'").run(synchronizedNumber,localInvoiceId,existingLocalId);
      updated += 1;
      continue;
    }

    const insertedReceipt = sqlite
      .prepare(`
        INSERT INTO receipts (
          receipt_number,
          client_id,
          invoice_id,
          amount,
          payment_method,
          status,
          notes,
          receipt_date,
          created_by,
          deleted_at,
          created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        synchronizedNumber,
        localClientId,
        localInvoiceId,
        amount,
        String(onlineReceipt.payment_method || "cash"),
        String(onlineReceipt.status || "draft"),
        onlineReceipt.notes ?? null,
        String(onlineReceipt.receipt_date || ""),
        localCreatedBy,
        toSqliteTimestamp(onlineReceipt.deleted_at),
        toSqliteTimestamp(onlineReceipt.created_at)
      );

    rememberReceiptLink(sqlite,key,Number(insertedReceipt.lastInsertRowid),Number(onlineReceipt.id));
    inserted += 1;
  }

  console.log("[SYNC][PULL][RECEIPTS][DONE]", {
    total: onlineReceipts.length,
    inserted,
    updated,
    skipped,
  });

  return {
    total: onlineReceipts.length,
    inserted,
    updated,
    skipped,
  };
}

async function unlockedOnlineToLocalSyncOnce(): Promise<{
  onlineConnected: boolean;
  lastError: string | null;
  attachments: { total: number; inserted: number; updated: number; skipped: number };
  templates: { total: number; inserted: number };
  clients: {
    total: number;
    inserted: number;
    updated: number;
  };
  users: { total: number; inserted: number; skipped: number };
  invoices: {
    total: number;
    inserted: number;
    updated: number;
    skipped: number;
  };
  invoiceItems: {
    total: number;
    invoicesProcessed: number;
    inserted: number;
    skipped: number;
  };
  receipts: {
    total: number;
    inserted: number;
    updated: number;
    skipped: number;
  };
}> {
  const emptyResult = {
    onlineConnected: false,
    lastError: null as string | null,
    attachments: { total: 0, inserted: 0, updated: 0, skipped: 0 },
    templates: { total: 0, inserted: 0 },
    clients: {
      total: 0,
      inserted: 0,
      updated: 0,
    },
    users: { total: 0, inserted: 0, skipped: 0 },
    invoices: {
      total: 0,
      inserted: 0,
      updated: 0,
      skipped: 0,
    },
    invoiceItems: {
      total: 0,
      invoicesProcessed: 0,
      inserted: 0,
      skipped: 0,
    },
    receipts: {
      total: 0,
      inserted: 0,
      updated: 0,
      skipped: 0,
    },
  };

  if (!sqlite) {
    return {
      ...emptyResult,
      lastError: "SQLite database is unavailable",
    };
  }

  const connectionString = getOnlineConnectionString();

  if (!connectionString) {
    return {
      ...emptyResult,
      lastError: "Online database connection string is not configured",
    };
  }

  let client: any = null;

  try {
    client = await createOnlineClient(connectionString);

    console.log("[SYNC][PULL] Online database connection: Connected");

    const clientsResult =
      await pullClientsFromOnline(client);

    const templatesResult = await pullTemplatesFromOnline(client);
    const usersResult = await pullUsersFromOnline(client, clientsResult.clientIdMap);

    ensureSyncQueueTable();
    queueUntrackedDocumentDeletions();
    const webInvoices = await pullWebInvoices(client, clientsResult.clientIdMap, resolveLocalUserIdFromOnline);

    const invoicesResult =
      await pullInvoicesFromOnline(
        client,
        clientsResult.clientIdMap
      );

    for (const [onlineId, localId] of webInvoices.map) invoicesResult.invoiceIdMap.set(onlineId, localId);
    invoicesResult.total += webInvoices.total;
    invoicesResult.inserted += webInvoices.inserted;
    invoicesResult.updated += webInvoices.updated;
    invoicesResult.skipped += webInvoices.skipped;

    const invoiceItemsResult =
      await pullInvoiceItemsFromOnline(
        client,
        invoicesResult.invoiceIdMap,
        invoicesResult.invoiceIdsAllowedForItemPull
      );

    const receiptsResult =
      await pullReceiptsFromOnline(
        client,
        clientsResult.clientIdMap,
        invoicesResult.invoiceIdMap
      );

    const webReceipts = await pullWebReceipts(client, clientsResult.clientIdMap, invoicesResult.invoiceIdMap, resolveLocalUserIdFromOnline);
    receiptsResult.total += webReceipts.total;
    receiptsResult.inserted += webReceipts.inserted;
    receiptsResult.updated += webReceipts.updated;
    receiptsResult.skipped += webReceipts.skipped;

    await pullAdvanceAllocations(client, invoicesResult.invoiceIdMap);

    const attachmentsResult = await pullOnlineAttachmentMetadata(client);

    console.log("[SYNC][PULL][DONE]", {
      attachments: attachmentsResult,
      templates: templatesResult,
      clients: clientsResult,
      users: usersResult,
      invoices: {
        total: invoicesResult.total,
        inserted: invoicesResult.inserted,
        updated: invoicesResult.updated,
        skipped: invoicesResult.skipped,
      },
      invoiceItems: invoiceItemsResult,
      receipts: receiptsResult,
    });

    return {
      onlineConnected: true,
      lastError: null,
      attachments: attachmentsResult,
      templates: templatesResult,
      clients: {
        total: clientsResult.total,
        inserted: clientsResult.inserted,
        updated: clientsResult.updated,
      },
      users: usersResult,
      invoices: {
        total: invoicesResult.total,
        inserted: invoicesResult.inserted,
        updated: invoicesResult.updated,
        skipped: invoicesResult.skipped,
      },
      invoiceItems: invoiceItemsResult,
      receipts: receiptsResult,
    };
  } catch (err) {
    const lastError = errorMessage(err);

    console.error("[SYNC][PULL][ERROR]", err);

    return {
      ...emptyResult,
      lastError,
    };
  } finally {
    if (client) {
      try {
        await client.end();
      } catch {
        // Ignore connection close errors.
      }
    }
  }
}

// A template has no invoice dependency. Copy missing templates before clients.
// Match templates by their shared code; local numeric IDs differ across devices.
async function syncTemplatesBeforeQueue(client: any) {
  ensureLocalTemplateUpdates();
  await ensurePgTemplateUpdates(client);
  ensureLocalTemplateNumbers();
  await ensurePgTemplateNumbers(client, true);
  const online = await client.query(
    "SELECT item_code, description, updated_at FROM invoice_item_templates"
  ) as { rows?: Array<{ item_code: string | null; description: string; updated_at?: string | Date | null }> };
  const onlineRows = online.rows || [];

  const templateErrors: string[] = [];
  const localTemplates = getLocalTemplates() || [];
  for (const template of localTemplates) {
    try {
    const code = String(template.itemCode || "").trim();
    const description = String(template.description || "").trim();
    if (!code || !description) {
      throw new Error(`Local template ${template.id} has no code or description`);
    }

    if (localTemplates.filter(row => normalizeText(row.description) === normalizeText(description)).length > 1) {
      throw new Error(`AMBIGUOUS_LOCAL_TEMPLATE_DESCRIPTION: ${description}`);
    }
    const byDescription = onlineRows.filter(
      (row) => normalizeText(row.description) === normalizeText(description)
    );
    if (byDescription.length > 1) throw new Error(`AMBIGUOUS_TEMPLATE_DESCRIPTION: ${description}`);
    if (byDescription.length === 1) {
      // Match the description, retaining the existing Online code/ID.
      const matched = byDescription[0];
      const modifiedAt = toPgTimestamp(template.updatedAt);
      const onlineTime = toSqliteTimestamp(matched.updated_at) ?? 0;
      if (matched.item_code && modifiedAt && modifiedAt.getTime() > onlineTime) {
        await client.query(
          `UPDATE invoice_item_templates SET default_unit_price=$1, updated_at=$2
           WHERE item_code=$3 AND (updated_at IS NULL OR updated_at < $2)`,
          [Number(template.defaultUnitPrice ?? 0), modifiedAt, matched.item_code]
        );
      }
      continue;
    }
    // An equal code with a different description is a conflict, never a rename.
    if (onlineRows.some(row => row.item_code === code)) {
      throw new Error(`TEMPLATE_DESCRIPTION_CONFLICT: ${code}: ${description}`);
    }

    await client.query(
      `INSERT INTO invoice_item_templates (item_code, description, default_unit_price, created_at)
       VALUES ($1, $2, $3, $4)`,
      [code, description, Number(template.defaultUnitPrice ?? 0),
       toPgTimestamp(template.createdAt) ?? new Date()]
    );
    await client.query("UPDATE invoice_item_templates SET updated_at=$1 WHERE item_code=$2 AND updated_at IS NULL", [toPgTimestamp(template.updatedAt), code]);
    onlineRows.push({ item_code: code, description });
    } catch (error) { templateErrors.push(errorMessage(error)); }
  }
  await ensurePgTemplateNumbers(client, true);
  await pullAllocatedTemplateNumbers(client);
  if (templateErrors.length) throw new Error(templateErrors.join("; "));
}

// Every invoice and receipt refers to a client, so create missing clients first.
// PostgreSQL IDENTITY generates the online ID; later references resolve it by
// the same business-field matching already used by this worker.
async function syncClientsBeforeQueue(client: any, clients: LocalClientRow[] = getLocalClients() || []) {
  for (const localClient of clients) {
    const name = String(localClient.name || "").trim();
    if (!name) throw new Error(`Local client ${localClient.id} has no name`);
    const existingOnlineId = await findOnlineClientId(client, localClient);
    if (existingOnlineId) {
      const modifiedAt = toPgTimestamp(localClient.updatedAt);
      if (modifiedAt && Number.isFinite(modifiedAt.getTime())) {
        const result = await client.query(
          `UPDATE clients
           SET name=$1, email=$2, phone=$3, address=$4, tax_id=$5,
               notes=$6, updated_at=$7
           WHERE id=$8
             AND (updated_at IS NULL OR updated_at < $7)
           RETURNING id`,
          [name, localClient.email, localClient.phone, localClient.address,
           localClient.taxId, localClient.notes, modifiedAt, existingOnlineId]
        );
        if (result.rows?.length) {
          console.log("[SYNC][PUSH][CLIENT][UPDATE]", {
            localClientId: localClient.id,
            onlineClientId: existingOnlineId,
          });
        }
      }
      continue;
    }
    await client.query(
      `INSERT INTO clients (name, email, phone, address, tax_id, notes, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [name, localClient.email, localClient.phone, localClient.address,
       localClient.taxId, localClient.notes,
       toPgTimestamp(localClient.createdAt) ?? new Date(),
       toPgTimestamp(localClient.updatedAt) ?? new Date()]
    );
  }
}

async function resolveOnlineClientId(client: any, invoice: LocalInvoiceRow) {
  return resolveOnlineClientIdForLocalClientId(client, invoice.clientId);
}

async function resolveOnlineClientIdForLocalClientId(client: any, localClientId: number) {
  const localClient = getLocalClient(localClientId);
  if (!localClient) {
    throw new Error(`Local client not found for local clientId: ${localClientId}`);
  }

  let onlineClientId = await findOnlineClientId(client, localClient);
  if (!onlineClientId) {
    await syncClientsBeforeQueue(client, [localClient]);
    onlineClientId = await findOnlineClientId(client, localClient);
  }
  if (!onlineClientId) throw new Error(`Online client mapping not found for local clientId: ${localClientId}`);
  return onlineClientId;
}

async function pushInvoiceCreate(client: any, invoice: LocalInvoiceRow, onlineClientId: number, stats: SyncRunStats) {
  const issueDate = getInvoiceIssueDate(invoice);
  const onlineCreatedBy = await resolveOnlineUserId(client, invoice.createdBy);
  logInvoiceSync("create", invoice);
  console.log("Sync worker pushing invoice", { invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, issueDate });
  console.log("[SYNC][INVOICE][PAYLOAD]", {
    operation: "create",
    localInvoiceId: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    onlineClientId,
  });

  const existing = await client.query(
    `
      SELECT id, invoice_number, deleted_at
      FROM invoices
      WHERE invoice_number = $1 OR (id = $2 AND $1 NOT LIKE 'INV-W-%' AND COALESCE(to_jsonb(invoices)->>'created_source','desktop') <> 'web')
      ORDER BY CASE WHEN invoice_number = $1 THEN 0 ELSE 1 END
      LIMIT 1
    `,
    [String(invoice.invoiceNumber || ""), Number(invoice.id)]
  ) as { rowCount?: number; rows?: Array<{ id: number; invoice_number: string; deleted_at: unknown }> };
  console.log("[SYNC][INVOICE][FOUND]", existing.rows?.[0] || null);

  if (invoice.invoiceNumber.startsWith("INV-W-") && !existing.rows?.[0]) {
    throw new Error("WEB_INVOICE_MISSING_ONLINE: refusing to recreate without Web identity");
  }

  if (existing.rowCount && existing.rows?.[0]) {
    if (keepOnlineInvoiceDeletion(existing.rows[0], invoice)) return false;
    await client.query(
      `
        UPDATE invoices
        SET invoice_number = $1,
            issue_date = $2,
            due_date = $3,
            client_id = $4,
            shipment_ref = $5,
            status = $6,
            total = $7,
            updated_at = $8,
            importer_exporter_name = $10
        WHERE id = $9
      `,
      [
        String(invoice.invoiceNumber || ""),
        issueDate,
        invoice.dueDate ?? null,
        onlineClientId,
        invoice.shipmentRef ?? null,
        String(invoice.status || "draft"),
        Number(invoice.total ?? 0),
        toPgTimestamp(invoice.updatedAt) ?? new Date(),
        Number(existing.rows[0].id),
        invoice.importerExporterName ?? null,
      ]
    );
    return;
  }

  await client.query(
    `
        INSERT INTO invoices (
          id,
          invoice_number,
          client_id,
          issue_date,
          due_date,
          status,
          subtotal,
          tax_rate,
          tax_amount,
          total,
          notes,
          shipment_ref,
          bill_of_lading,
          package_count,
          shipment_weight,
          port_of_entry,
          importer_exporter_name,
          advance_payment,
          created_by,
          deleted_at,
          created_at,
          updated_at
        )
        VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
          $11, $12, $13, $14, $15, $16, $17, $18, $19,
          $20, $21, $22
        )
      `,
    [
      Number(invoice.id),
      String(invoice.invoiceNumber || ""),
      onlineClientId,
      issueDate,
      invoice.dueDate ?? null,
      String(invoice.status || "draft"),
      Number(invoice.subtotal ?? 0),
      Number(invoice.taxRate ?? 0),
      Number(invoice.taxAmount ?? 0),
      Number(invoice.total ?? 0),
      invoice.notes ?? null,
      invoice.shipmentRef ?? null,
      invoice.billOfLading ?? null,
      invoice.packageCount ?? null,
      invoice.shipmentWeight ?? null,
      invoice.portOfEntry ?? null,
      invoice.importerExporterName ?? null,
      Number(invoice.advancePayment ?? 0),
      onlineCreatedBy,
      toPgTimestamp(invoice.deletedAt),
      toPgTimestamp(invoice.createdAt) ?? new Date(),
      toPgTimestamp(invoice.updatedAt) ?? new Date(),
    ]
  );
  return undefined;
}

async function pushInvoiceUpdate(client: any, invoice: LocalInvoiceRow, onlineClientId: number, stats: SyncRunStats) {
  const issueDate = getInvoiceIssueDate(invoice);
  logInvoiceSync("update", invoice);
  console.log("Sync worker updating invoice", { invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, issueDate });
  console.log("[SYNC][INVOICE][PAYLOAD]", {
    operation: "update",
    localInvoiceId: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    onlineClientId,
  });

  const existing = await client.query(
    `
      SELECT id, invoice_number, deleted_at
      FROM invoices
      WHERE invoice_number = $1
      LIMIT 1
    `,
    [String(invoice.invoiceNumber || "")]
  ) as { rowCount?: number; rows?: Array<{ id: number; invoice_number: string; deleted_at: unknown }> };
  console.log("[SYNC][INVOICE][FOUND]", existing.rows?.[0] || null);
  if (keepOnlineInvoiceDeletion(existing.rows?.[0], invoice)) return false;

  const result = await client.query(
    `
      UPDATE invoices
      SET issue_date = $1,
          due_date = $2,
          client_id = $3,
          shipment_ref = $4,
          status = $5,
          total = $6,
          updated_at = $7,
          importer_exporter_name = $9,
          advance_payment = $10,
          subtotal = $11,
          tax_rate = $12,
          tax_amount = $13
      WHERE invoice_number = $8
    `,
    [
      issueDate,
      invoice.dueDate ?? null,
      onlineClientId,
      invoice.shipmentRef ?? null,
      String(invoice.status || "draft"),
      Number(invoice.total ?? 0),
      toPgTimestamp(invoice.updatedAt) ?? new Date(),
      String(invoice.invoiceNumber || ""),
      invoice.importerExporterName ?? null,
      Number(invoice.advancePayment ?? 0),
      Number(invoice.subtotal ?? 0),
      Number(invoice.taxRate ?? 0),
      Number(invoice.taxAmount ?? 0),
    ]
  );

  if (!result.rowCount) {
    throw new Error(`Online invoice not found for update: ${invoice.invoiceNumber}`);
  }
  return undefined;
}

async function getOnlineInvoiceId(client: any, invoiceNumber: string) {
  const result = await client.query(
    `
      SELECT id
      FROM invoices
      WHERE invoice_number = $1
      LIMIT 1
    `,
    [String(invoiceNumber || "")]
  ) as { rows?: Array<{ id: number }> };

  const onlineInvoiceId = result.rows?.[0]?.id;
  if (!onlineInvoiceId) {
    throw new Error(`Online invoice not found for item sync: ${invoiceNumber}`);
  }

  return Number(onlineInvoiceId);
}

async function getOnlineInvoiceMapping(client: any, invoiceNumber: string) {
  const result = await client.query(
    `
      SELECT id, client_id
      FROM invoices
      WHERE invoice_number = $1
      LIMIT 1
    `,
    [String(invoiceNumber || "")]
  ) as { rows?: Array<{ id: number; client_id: number }> };

  const row = result.rows?.[0];
  if (!row) return null;

  return {
    onlineInvoiceId: Number(row.id),
    onlineClientId: Number(row.client_id),
  };
}

async function hasOnlineInvoice(client: any, invoiceNumber: string) {
  return Boolean(await getOnlineInvoiceMapping(client, invoiceNumber));
}

async function getOnlineReceiptId(client: any, receiptNumber: string, localReceipt?: LocalReceiptRow | null) {
  let result: { rows?: Array<{ id: number }> };
  if(localReceipt){const linked=onlineReceiptLink(sqlite,receiptSyncTargetKey(),localReceipt.id);if(linked)return linked;}
  if (localReceipt && !receiptNumber.startsWith("REC-W-")) {
    const mapping = await resolveReceiptOnlineMapping(client, localReceipt);
    result = await client.query(
      `SELECT id FROM receipts WHERE client_id = $1
         AND invoice_id IS NOT DISTINCT FROM $2 AND receipt_number = $3 LIMIT 2`,
      [mapping.onlineClientId, mapping.onlineInvoiceId, String(localReceipt.receiptNumber)]
    );
  } else {
    result = await client.query(
      `SELECT id FROM receipts WHERE receipt_number = $1 LIMIT 2`,
      [String(receiptNumber || "")]
    );
  }
  if ((result.rows?.length ?? 0) > 1) {
    throw new Error(`Ambiguous online receipt for accounting: ${receiptNumber}`);
  }
  const onlineReceiptId = result.rows?.[0]?.id;
  return onlineReceiptId ? Number(onlineReceiptId) : null;
}

async function syncInvoiceItems(client: any, invoice: LocalInvoiceRow) {
  const onlineInvoiceId = await getOnlineInvoiceId(client, invoice.invoiceNumber);
  const items = getLocalInvoiceItems(invoice.id) || [];

  console.log("[SYNC][INVOICE_ITEMS]", {
    localInvoiceId: invoice.id,
    onlineInvoiceId,
    count: items.length,
  });

  await client.query("BEGIN");
  try {
    await client.query("DELETE FROM invoice_items WHERE invoice_id = $1", [onlineInvoiceId]);

    for (const item of items) {
      await client.query(
        `
          INSERT INTO invoice_items (
            invoice_id,
            description,
            quantity,
            unit_price,
            total
          )
          VALUES ($1, $2, $3, $4, $5)
        `,
        [
          onlineInvoiceId,
          String(item.description || ""),
          Number(item.quantity ?? 0),
          Number(item.unitPrice ?? 0),
          Number(item.total ?? 0),
        ]
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  }
}

function logReceiptSync(operation: string, receipt: LocalReceiptRow) {
  console.log("[SYNC][RECEIPT]", {
    operation,
    receiptId: receipt.id,
    receiptNumber: receipt.receiptNumber,
    createdBy: receipt.createdBy,
  });
}

async function resolveReceiptOnlineMapping(client: any, receipt: LocalReceiptRow) {
  if (receipt.invoiceId) {
    const localInvoice = getLocalInvoice(String(receipt.invoiceId));
    if (!localInvoice) {
      throw new Error(`Local invoice mapping not found for receiptId: ${receipt.id}`);
    }

    const onlineInvoice = await getOnlineInvoiceMapping(client, localInvoice.invoiceNumber);
    if (!onlineInvoice) {
      throw new Error(`Online invoice mapping not found for receiptId: ${receipt.id}`);
    }

    console.log("[SYNC][RECEIPT][MAPPING]", {
      localInvoiceId: receipt.invoiceId,
      onlineInvoiceId: onlineInvoice.onlineInvoiceId,
      onlineClientId: onlineInvoice.onlineClientId,
    });

    return onlineInvoice;
  }

  const onlineClientId = await resolveOnlineClientIdForLocalClientId(client, receipt.clientId);
  console.log("[SYNC][RECEIPT][MAPPING]", {
    localInvoiceId: null,
    onlineInvoiceId: null,
    onlineClientId,
  });

  return {
    onlineInvoiceId: null,
    onlineClientId,
  };
}

async function resolveOnlineUserId(
  client: any,
  localUserId: number | null | undefined
): Promise<number | null> {
  if (!localUserId) return null;

  const localUser = getLocalUser(localUserId);
  if (!localUser) {
    throw new Error(`Local user not found for userId: ${localUserId}`);
  }

  const username = String(localUser.username || "").trim();
  if (!username) {
    throw new Error(`Local user has no username for userId: ${localUserId}`);
  }

  const existing = await client.query(
    `
      SELECT id
      FROM users
      WHERE LOWER(TRIM(username)) = LOWER(TRIM($1))
      LIMIT 2
    `,
    [username]
  ) as { rows?: Array<{ id: number }> };

  if ((existing.rows?.length ?? 0) > 1) {
    throw new Error(`Ambiguous online user match for username: ${username}`);
  }

  if (existing.rows?.[0]?.id) {
    return Number(existing.rows[0].id);
  }

  const inserted = await client.query(
    `
      INSERT INTO users (
        username,
        password_hash,
        display_name,
        display_name_ar,
        display_name_en,
        role,
        email,
        phone,
        receiver_signature_base64,
        created_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING id
    `,
    [
      username,
      localUser.passwordHash,
      localUser.displayName,
      localUser.displayNameAr ?? null,
      localUser.displayNameEn ?? null,
      localUser.role || "user",
      localUser.email ?? null,
      localUser.phone ?? null,
      localUser.receiverSignatureBase64 ?? null,
      toPgTimestamp(localUser.createdAt) ?? new Date(),
    ]
  ) as { rows?: Array<{ id: number }> };

  const onlineUserId = inserted.rows?.[0]?.id;
  if (!onlineUserId) {
    throw new Error(`Failed to create online user for username: ${username}`);
  }

  return Number(onlineUserId);
}

type AdvanceSyncRow = {
  request_id: string;
  source_invoice_id: number;
  receipt_id: number;
  amount_cents: number;
  customer_credit_cents: number;
  prior_ledger_id: number | null;
  payment_method: string;
  plan_json: string;
  importer_exporter_name: string | null;
};

async function pushAdvanceAllocation(
  client: any,
  receipt: LocalReceiptRow,
  onlineReceiptId: number,
  onlineClientId: number,
  onlineCreatedBy: number | null,
  receiptNumber: string,
) {
  if (!sqlite) throw new Error("SQLite unavailable");
  ensureAdvanceAllocationTables(sqlite);
  const conversion = sqlite.prepare("SELECT * FROM advance_receipt_conversions WHERE receipt_id = ?")
    .get(receipt.id) as AdvanceSyncRow | undefined;
  if (!conversion) return;

  const mapInvoice = async (id: number) => {
    const local = getLocalInvoice(String(id));
    if (!local || local.clientId !== receipt.clientId) throw new Error("Advance invoice mapping not found locally");
    const matches = await client.query(
      "SELECT id FROM invoices WHERE invoice_number = $1 AND client_id = $2 AND deleted_at IS NULL LIMIT 2",
      [local.invoiceNumber, onlineClientId],
    );
    if (matches.rows.length !== 1) throw new Error("Advance invoice mapping is missing or ambiguous Online");
    return Number(matches.rows[0].id);
  };
  const sourceId = await mapInvoice(conversion.source_invoice_id);
  const allocations = sqlite.prepare("SELECT invoice_id, amount_cents FROM advance_receipt_allocations WHERE receipt_id = ? ORDER BY invoice_id")
    .all(receipt.id) as { invoice_id: number; amount_cents: number }[];
  const onlineAllocations = [];
  for (const row of allocations) {
    onlineAllocations.push({ invoiceId: await mapInvoice(row.invoice_id), amountCents: row.amount_cents });
  }

  await client.query(`
    CREATE TABLE IF NOT EXISTS ledger_advance_receipt_distributions (
      receipt_id INTEGER PRIMARY KEY REFERENCES receipts(id),
      request_id TEXT NOT NULL UNIQUE,
      source_invoice_id INTEGER NOT NULL REFERENCES invoices(id),
      amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
      customer_credit_cents BIGINT NOT NULL CHECK (customer_credit_cents >= 0),
      historical BOOLEAN NOT NULL,
      allocations JSONB NOT NULL,
      importer_exporter_name TEXT
    )
  `);
  await client.query("ALTER TABLE ledger_advance_receipt_distributions ADD COLUMN IF NOT EXISTS importer_exporter_name TEXT");
  const historical = conversion.prior_ledger_id !== null;
  if (historical) {
    const old = await client.query(`
      SELECT id, credit, entry_date::text AS date FROM customer_ledger
      WHERE invoice_id = $1 AND client_id = $2 AND receipt_id IS NULL AND entry_type = 'advance_payment'
      FOR UPDATE
    `, [sourceId, onlineClientId]);
    if (old.rows.length > 1 || (old.rows.length === 1 && (
      Math.round(Number(old.rows[0].credit) * 100) !== conversion.amount_cents ||
      String(old.rows[0].date).slice(0, 10) !== receipt.receiptDate
    ))) throw new Error("Historical advance credit is ambiguous Online");
    if (old.rows.length) await client.query("DELETE FROM customer_ledger WHERE id = $1", [old.rows[0].id]);
  }

  const entry = await client.query("SELECT id FROM customer_ledger WHERE receipt_id = $1 AND entry_type = 'receipt' FOR UPDATE", [onlineReceiptId]);
  if (entry.rows.length > 1) throw new Error("Duplicate advance receipt ledger entries Online");
  const amount = conversion.amount_cents / 100;
  if (entry.rows.length === 0) {
    await client.query(`
      INSERT INTO customer_ledger
        (client_id, invoice_id, receipt_id, entry_date, entry_type, description_ar, description_en,
         reference_type, reference_number, debit, credit, balance_impact, created_by)
      VALUES ($1, NULL, $2, $3, 'receipt', $4, $5, 'receipt', $6, 0, $7, $8, $9)
    `, [onlineClientId, onlineReceiptId, receipt.receiptDate, `سند قبض رقم ${receiptNumber}`,
      `Receipt ${receiptNumber}`, receiptNumber, amount, -amount, onlineCreatedBy]);
  } else {
    await client.query("UPDATE customer_ledger SET invoice_id = NULL, credit = $1, balance_impact = $2 WHERE id = $3", [amount, -amount, entry.rows[0].id]);
  }

  const saved = await client.query(`
    INSERT INTO ledger_advance_receipt_distributions
      (receipt_id, request_id, source_invoice_id, amount_cents, customer_credit_cents, historical, allocations, importer_exporter_name)
    VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
    ON CONFLICT (receipt_id) DO UPDATE SET allocations = EXCLUDED.allocations,
      customer_credit_cents = EXCLUDED.customer_credit_cents,
      importer_exporter_name = COALESCE(EXCLUDED.importer_exporter_name, ledger_advance_receipt_distributions.importer_exporter_name)
    WHERE ledger_advance_receipt_distributions.request_id = EXCLUDED.request_id
    RETURNING receipt_id
  `, [onlineReceiptId, conversion.request_id, sourceId, conversion.amount_cents,
    conversion.customer_credit_cents, historical, JSON.stringify(onlineAllocations), conversion.importer_exporter_name]);
  if (saved.rows.length !== 1) throw new Error("Conflicting advance receipt identity Online");
}

async function pullAdvanceAllocations(client: any, invoiceIds: Map<number, number>) {
  if (!sqlite || !(await hasOnlineTable(client, "ledger_advance_receipt_distributions"))) return;
  const db = sqlite;
  ensureAdvanceAllocationTables(db);
  const rows = await client.query("SELECT * FROM ledger_advance_receipt_distributions ORDER BY receipt_id");
  for (const row of rows.rows) {
    const receiptId = localReceiptLink(db, receiptSyncTargetKey(), Number(row.receipt_id));
    const sourceId = invoiceIds.get(Number(row.source_invoice_id));
    if (!receiptId || !sourceId) continue;
    const receipt = getLocalReceipt(String(receiptId));
    if (!receipt || receipt.deletedAt != null || receipt.status !== "issued" || receipt.invoiceId != null) continue;
    const mapped = (row.allocations as { invoiceId: number; amountCents: number }[]).map((line) => ({
      invoiceId: invoiceIds.get(Number(line.invoiceId)),
      amountCents: Number(line.amountCents),
    }));
    if (mapped.some((line) => !line.invoiceId)) continue;
    const source = getLocalInvoice(String(sourceId));
    const amountCents = Number(row.amount_cents);
    const credit = Number(row.customer_credit_cents);
    if (
      !source || source.clientId !== receipt.clientId ||
      !Number.isSafeInteger(amountCents) || amountCents !== Math.round(Number(receipt.amount) * 100) ||
      !Number.isSafeInteger(credit) || credit < 0 ||
      mapped.some((line) => !Number.isSafeInteger(line.amountCents) || line.amountCents <= 0 ||
        getLocalInvoice(String(line.invoiceId))?.clientId !== receipt.clientId) ||
      mapped.reduce((sum, line) => sum + line.amountCents, credit) !== amountCents
    ) throw new Error("Invalid Online advance distribution");

    db.transaction(() => {
      const conversion = db.prepare("SELECT request_id FROM advance_receipt_conversions WHERE receipt_id = ?").get(receiptId) as { request_id: string } | undefined;
      if (conversion) {
        if (conversion.request_id !== row.request_id) throw new Error("Conflicting local advance receipt identity");
        if (typeof row.importer_exporter_name === "string" && row.importer_exporter_name) {
          db.prepare("UPDATE advance_receipt_conversions SET importer_exporter_name = ? WHERE receipt_id = ? AND importer_exporter_name IS NULL")
            .run(row.importer_exporter_name, receiptId);
        }
        const pending = db.prepare(`
          SELECT 1 FROM sync_queue WHERE entity_type = 'receipt' AND entity_id = ?
            AND status IN ('pending', 'retrying', 'failed') LIMIT 1
        `).get(String(receiptId));
        if (pending) return;
        const previous = db.prepare("SELECT invoice_id FROM advance_receipt_allocations WHERE receipt_id = ?")
          .all(receiptId) as { invoice_id: number }[];
        db.prepare("DELETE FROM advance_receipt_allocations WHERE receipt_id = ?").run(receiptId);
        const insert = db.prepare("INSERT INTO advance_receipt_allocations (receipt_id, invoice_id, amount_cents) VALUES (?, ?, ?)");
        for (const line of mapped) insert.run(receiptId, line.invoiceId, line.amountCents);
        db.prepare("UPDATE advance_receipt_conversions SET customer_credit_cents = ? WHERE receipt_id = ?").run(credit, receiptId);
        for (const id of new Set([...previous.map((line) => line.invoice_id), ...mapped.map((line) => line.invoiceId!)])) {
          refreshAndQueueInvoicePaymentStatus(id);
        }
        return;
      }
      const old = row.historical ? db.prepare(`
        SELECT id, credit, entry_date FROM customer_ledger
        WHERE invoice_id = ? AND client_id = ? AND receipt_id IS NULL AND entry_type = 'advance_payment'
      `).all(sourceId, receipt.clientId) as { id: number; credit: number; entry_date: string }[] : [];
      if (old.length > 1 || (old.length === 1 && (
        Math.round(old[0].credit * 100) !== amountCents || old[0].entry_date.slice(0, 10) !== receipt.receiptDate
      ))) throw new Error("Historical advance credit is ambiguous locally");
      const existingEntry = db.prepare("SELECT id FROM customer_ledger WHERE receipt_id = ? AND entry_type = 'receipt'")
        .all(receiptId) as { id: number }[];
      if (existingEntry.length > 1) throw new Error("Duplicate local advance receipt ledger entries");
      const amount = amountCents / 100;
      const ar = `سند قبض رقم ${receipt.receiptNumber}`;
      const en = `Receipt ${receipt.receiptNumber}`;
      if (old.length && !existingEntry.length) {
        db.prepare(`UPDATE customer_ledger
          SET invoice_id = NULL, receipt_id = ?, entry_type = 'receipt', reference_type = 'receipt',
            reference_number = ?, description_ar = ?, description_en = ?, debit = 0, credit = ?, balance_impact = ?
          WHERE id = ?`).run(receiptId, receipt.receiptNumber, ar, en, amount, -amount, old[0].id);
      } else {
        if (old.length) db.prepare("DELETE FROM customer_ledger WHERE id = ?").run(old[0].id);
        if (!existingEntry.length) db.prepare(`
          INSERT INTO customer_ledger
            (client_id, invoice_id, receipt_id, entry_date, entry_type, description_ar, description_en,
             reference_type, reference_number, debit, credit, balance_impact, created_by)
          VALUES (?, NULL, ?, ?, 'receipt', ?, ?, 'receipt', ?, 0, ?, ?, ?)
        `).run(receipt.clientId, receiptId, receipt.receiptDate, ar, en, receipt.receiptNumber, amount, -amount, receipt.createdBy);
      }
      db.prepare(`
        INSERT INTO advance_receipt_conversions
          (request_id, source_invoice_id, receipt_id, amount_cents, customer_credit_cents, prior_ledger_id, payment_method, plan_json, importer_exporter_name)
        VALUES (?, ?, ?, ?, ?, NULL, ?, '{}', ?)
      `).run(row.request_id, sourceId, receiptId, amountCents, credit, receipt.paymentMethod, row.importer_exporter_name ?? null);
      for (const line of mapped) db.prepare(`
        INSERT INTO advance_receipt_allocations (receipt_id, invoice_id, amount_cents) VALUES (?, ?, ?)
      `).run(receiptId, line.invoiceId, line.amountCents);
    }).immediate();
  }
}

async function pushReceipt(client: any, receipt: LocalReceiptRow, operation: string, stats: SyncRunStats) {
  logReceiptSync(operation, receipt);
  const mapping = await resolveReceiptOnlineMapping(client, receipt);
  const onlineCreatedBy = await resolveOnlineUserId(client, receipt.createdBy);
  const amount = Number(receipt.amount ?? 0);
  const key=receiptSyncTargetKey();
  const linkedId=onlineReceiptLink(sqlite,key,receipt.id);
  const walletSource = receipt.invoiceId == null
    ? sqlite!.prepare("SELECT source_invoice_id FROM advance_receipt_conversions WHERE receipt_id = ? AND request_id LIKE 'wallet:%'").get(receipt.id) as { source_invoice_id: number } | undefined
    : undefined;
  const walletSourceInvoice = walletSource ? getLocalInvoice(String(walletSource.source_invoice_id)) : null;
  const walletSourceMapping = !linkedId && walletSourceInvoice
    ? await getOnlineInvoiceMapping(client, walletSourceInvoice.invoiceNumber)
    : null;
  const localDuplicates=sqlite!.prepare(`SELECT id FROM receipts WHERE id<>? AND client_id=?
    AND invoice_id IS ? AND receipt_number=? AND deleted_at IS NULL LIMIT 1`).get(receipt.id,receipt.clientId,receipt.invoiceId,receipt.receiptNumber);
  if(localDuplicates)throw Error('AMBIGUOUS_RECEIPT: duplicate local receipt number for the same invoice; review existing records first');
  await client.query('BEGIN');
  let onlineId: number | null=null;
  let finalNumber=String(receipt.receiptNumber || '');
  try {
  await client.query('SELECT pg_advisory_xact_lock(68291306)');
  if(operation==='restore' && mapping.onlineInvoiceId!==null){
    const parent=await client.query('SELECT id,deleted_at FROM invoices WHERE id=$1 FOR UPDATE',[mapping.onlineInvoiceId]);
    if(!parent.rows?.[0]||parent.rows[0].deleted_at!=null)throw Error('RESTORE_INVOICE_FIRST');
  }
  const existing = linkedId ? await client.query(
    "SELECT id,receipt_number,deleted_at FROM receipts WHERE id=$1 FOR UPDATE",[linkedId]
  ) : await client.query(
    `SELECT id, receipt_number, deleted_at FROM receipts
     WHERE ($4 LIKE 'REC-W-%' AND receipt_number = $4)
       OR ($4 NOT LIKE 'REC-W-%' AND COALESCE(to_jsonb(receipts)->>'created_source','desktop') <> 'web'
         AND client_id = $1 AND ((invoice_id = $7 AND receipt_number = $4 AND amount = $3 AND receipt_date = $5)
         OR (invoice_id IS NOT DISTINCT FROM $2
         AND (receipt_number=$4 OR (amount=$3 AND receipt_date=$5
           AND (receipt_number=$6 OR left(receipt_number,length($6)+1)=$6||'-') AND NOT EXISTS (
           SELECT 1 FROM receipts n WHERE n.client_id=$1 AND n.invoice_id IS NOT DISTINCT FROM $2 AND n.receipt_number=$4)) ))))
     ORDER BY id LIMIT 2`,
    [mapping.onlineClientId, mapping.onlineInvoiceId, amount, String(receipt.receiptNumber || ""),String(receipt.receiptDate || ''),receiptNumberBase(receipt.receiptNumber), walletSourceMapping?.onlineInvoiceId ?? null]
  ) as { rows?: Array<{ id: number; receipt_number: string; deleted_at: unknown }> };
  if ((existing.rows?.length ?? 0) > 1) {
    throw new Error(`Ambiguous online receipt match for local receiptId: ${receipt.id}`);
  }
  const row = existing.rows?.[0];
  if (receipt.receiptNumber.startsWith("REC-W-") && !row) {
    throw new Error("WEB_RECEIPT_MISSING_ONLINE: refusing to recreate without Web identity");
  }

  if (row) {
    if (operation !== 'restore' && keepOnlineReceiptDeletion(row, receipt)) { await client.query('COMMIT'); return false; }
    onlineId=Number(row.id);
    const owner=localReceiptLink(sqlite,key,onlineId);
    if(owner!==null&&owner!==receipt.id)throw Error('RECEIPT_IDENTITY_CONFLICT: Online receipt already belongs to another local record');
    finalNumber=await sharedReceiptNumber(sqlite,client,finalNumber,receipt.id,onlineId);
    await client.query(
      `UPDATE receipts SET receipt_number = $1, client_id = $2,
        invoice_id = $3, amount = $4, payment_method = $5,
        status = $6, notes = $7, receipt_date = $8,
        created_by = $9 WHERE id = $10`,
      [
        finalNumber,
        mapping.onlineClientId,
        mapping.onlineInvoiceId,
        amount,
        String(receipt.paymentMethod || "cash"),
        String(receipt.status || "draft"),
        receipt.notes ?? null,
        String(receipt.receiptDate || todayIsoDate()),
        onlineCreatedBy,
        Number(row.id),
      ]
    );
  } else {
  if(linkedId && operation!=='restore')throw Error('RECEIPT_IDENTITY_CONFLICT: linked Online receipt is missing');
  finalNumber=await sharedReceiptNumber(sqlite,client,finalNumber,receipt.id,null);
  const inserted=await client.query(
    `INSERT INTO receipts (
      receipt_number, client_id, invoice_id, amount,
      payment_method, status, notes, receipt_date, created_by, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [
      finalNumber,
      mapping.onlineClientId,
      mapping.onlineInvoiceId,
      amount,
      String(receipt.paymentMethod || "cash"),
      String(receipt.status || "draft"),
      receipt.notes ?? null,
      String(receipt.receiptDate || todayIsoDate()),
      onlineCreatedBy,
      toPgTimestamp(receipt.createdAt) ?? new Date()
    ]
  );
  onlineId=Number(inserted.rows?.[0]?.id);
  }
  if(!onlineId)throw Error('Receipt sync did not return an Online ID');
  await pushAdvanceAllocation(client, receipt, onlineId, mapping.onlineClientId, onlineCreatedBy, finalNumber);
  await client.query("UPDATE customer_ledger SET reference_number=$1 WHERE receipt_id=$2 AND reference_type='receipt'",[finalNumber,onlineId]);
  await client.query('COMMIT');
  } catch(error) { await client.query('ROLLBACK').catch(()=>{});throw error; }
  sqlite!.transaction(()=>{
    if(linkedId && linkedId!==onlineId && operation==='restore')sqlite!.prepare('DELETE FROM ledger_online_receipt_links WHERE target_key=? AND local_id=? AND online_id=?').run(key,receipt.id,linkedId);
    rememberReceiptLink(sqlite,key,receipt.id,onlineId!);
    const localNumber=uniqueLocalReceiptNumber(sqlite,finalNumber,receipt.id);
    sqlite!.prepare('UPDATE receipts SET receipt_number=? WHERE id=?').run(localNumber,receipt.id);
    sqlite!.prepare("UPDATE customer_ledger SET reference_number=? WHERE receipt_id=? AND reference_type='receipt'").run(localNumber,receipt.id);
    receipt.receiptNumber=localNumber;
  })();
  return undefined;
}

async function hasOnlineTable(client: any, tableName: string) {
  const result = await client.query(
    `
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = $1
      LIMIT 1
    `,
    [tableName]
  ) as { rowCount?: number };

  return Number(result.rowCount || 0) > 0;
}

async function resolveAccountingOnlineMapping(client: any, entry: LocalAccountingRow) {
  let onlineInvoiceId: number | null = null;
  let onlineReceiptId: number | null = null;
  let onlineClientId: number | null = null;

  if (entry.referenceType === "invoice" || entry.invoiceId) {
    const localInvoice = entry.invoiceId ? getLocalInvoice(String(entry.invoiceId)) : null;
    const invoiceNumber = localInvoice?.invoiceNumber || entry.referenceNumber || "";
    const onlineInvoice = await getOnlineInvoiceMapping(client, invoiceNumber);

    if (!onlineInvoice) {
      throw new Error(`Online invoice mapping not found for accountingId: ${entry.id}`);
    }

    onlineInvoiceId = onlineInvoice.onlineInvoiceId;
    onlineClientId = onlineInvoice.onlineClientId;
  }

  if (entry.referenceType === "receipt" || entry.receiptId) {
    const localReceipt = entry.receiptId ? getLocalReceipt(String(entry.receiptId)) : null;
    const receiptNumber = localReceipt?.receiptNumber || entry.referenceNumber || "";
    onlineReceiptId = await getOnlineReceiptId(client, receiptNumber, localReceipt);

    if (!onlineReceiptId) {
      throw new Error(`Online receipt mapping not found for accountingId: ${entry.id}`);
    }

    if (localReceipt?.invoiceId) {
      const localInvoice = getLocalInvoice(String(localReceipt.invoiceId));
      const onlineInvoice = localInvoice ? await getOnlineInvoiceMapping(client, localInvoice.invoiceNumber) : null;
      if (!onlineInvoice) {
        throw new Error(`Online invoice mapping not found for accountingId: ${entry.id}`);
      }
      onlineInvoiceId = onlineInvoice.onlineInvoiceId;
      onlineClientId = onlineInvoice.onlineClientId;
    } else if (!onlineClientId) {
      onlineClientId = await resolveOnlineClientIdForLocalClientId(client, entry.clientId);
    }
  }

  if (!onlineClientId) {
    onlineClientId = await resolveOnlineClientIdForLocalClientId(client, entry.clientId);
  }

  return { onlineClientId, onlineInvoiceId, onlineReceiptId };
}

async function pushAccountingEntry(client: any, entry: LocalAccountingRow, operation: string) {
  console.log("[SYNC][ACCOUNTING]", {
    operation,
    referenceType: entry.referenceType,
    referenceNumber: entry.referenceNumber,
  });

  if (!(await hasOnlineTable(client, "customer_ledger"))) {
    console.log("[SYNC][ACCOUNTING][SKIPPED_NO_TABLE]", {
      referenceType: entry.referenceType,
      referenceNumber: entry.referenceNumber,
      entryType: entry.entryType,
    });
    return;
  }

  const mapping = await resolveAccountingOnlineMapping(client, entry);
  const existing = await client.query(
    `
      SELECT id
      FROM customer_ledger
      WHERE reference_type = $1
        AND reference_number = $2
        AND entry_type = $3
      LIMIT 1
    `,
    [String(entry.referenceType || ""), String(entry.referenceNumber || ""), String(entry.entryType || "")]
  ) as { rowCount?: number; rows?: Array<{ id: number }> };

  if (existing.rowCount && existing.rows?.[0]) {
    console.log("[SYNC][ACCOUNTING][SKIPPED_ALREADY_EXISTS]", {
      referenceType: entry.referenceType,
      referenceNumber: entry.referenceNumber,
      entryType: entry.entryType,
    });

    await client.query(
      `
        UPDATE customer_ledger
        SET client_id = $1,
            invoice_id = $2,
            receipt_id = $3,
            entry_date = $4,
            description_ar = $5,
            description_en = $6,
            debit = $7,
            credit = $8,
            balance_impact = $9
        WHERE id = $10
      `,
      [
        mapping.onlineClientId,
        mapping.onlineInvoiceId,
        mapping.onlineReceiptId,
        String(entry.entryDate || todayIsoDate()),
        String(entry.descriptionAr || ""),
        String(entry.descriptionEn || ""),
        Number(entry.debit ?? 0),
        Number(entry.credit ?? 0),
        Number(entry.balanceImpact ?? 0),
        Number(existing.rows[0].id),
      ]
    );
    return;
  }

  await client.query(
    `
      INSERT INTO customer_ledger (
        client_id,
        invoice_id,
        receipt_id,
        entry_date,
        entry_type,
        description_ar,
        description_en,
        reference_type,
        reference_number,
        debit,
        credit,
        balance_impact,
        created_by,
        created_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
    `,
    [
      mapping.onlineClientId,
      mapping.onlineInvoiceId,
      mapping.onlineReceiptId,
      String(entry.entryDate || todayIsoDate()),
      String(entry.entryType || ""),
      String(entry.descriptionAr || ""),
      String(entry.descriptionEn || ""),
      String(entry.referenceType || ""),
      String(entry.referenceNumber || ""),
      Number(entry.debit ?? 0),
      Number(entry.credit ?? 0),
      Number(entry.balanceImpact ?? 0),
      entry.createdBy ?? null,
      entry.createdAt ? new Date(entry.createdAt) : new Date(),
    ]
  );
}

async function unlockedSyncWorkerOnce(): Promise<{
  pendingCount: number;
  processedCount: number;
  onlineConnected: boolean;
  lastError: string | null;
  autoRestoredCount: number;
}> {
  try {
    ensureSyncQueueTable();

    if (!sqlite) {
      console.log("Sync worker pending items: 0");
      return { pendingCount: 0, processedCount: 0, onlineConnected: false, lastError: "SQLite database is unavailable", autoRestoredCount: 0 };
    }

    queueUntrackedDocumentDeletions();
    const pending = sqlite
      .prepare(`
        SELECT
          id,
          entity_type AS entityType,
          entity_id AS entityId,
          operation,
          payload_json AS payloadJson,
          retry_count AS retryCount
        FROM sync_queue
        WHERE status = 'pending'
           OR (status = 'failed' AND retry_count < 5)
        ORDER BY CASE entity_type
          WHEN 'invoice' THEN 0
          WHEN 'receipt' THEN 1
          WHEN 'accounting' THEN 2
          WHEN 'customer_ledger' THEN 2
          ELSE 3 END, created_at ASC, id ASC
        LIMIT 10
      `)
      .all() as SyncQueueRow[];

    console.log(`Sync worker items to process: ${pending.length}`);

    const connectionString = getOnlineConnectionString();
    console.log("Sync worker connection string loaded:", Boolean(connectionString));
    let processedCount = 0;
    let onlineConnected = false;
    let lastError: string | null = null;
    let client: any = null;
    const stats: SyncRunStats = { autoRestoredCount: 0 };

    if (!connectionString) {
      lastError = "Online database connection string is not configured";
      console.warn("Online database connection: Disconnected", lastError);
      return { pendingCount: pending.length, processedCount: 0, onlineConnected: false, lastError, autoRestoredCount: stats.autoRestoredCount };
    }

    try {
      client = await createOnlineClient(connectionString);
      onlineConnected = true;
      console.log("Online database connection: Connected");
    } catch (err) {
      lastError = errorMessage(err);
      console.warn("Online database connection: Disconnected", lastError);
      return { pendingCount: pending.length, processedCount: 0, onlineConnected: false, lastError, autoRestoredCount: stats.autoRestoredCount };
    }

    try {
      try {
        // A failed prerequisite keeps the queue untouched so it can be retried.
        // Clients come first. A bad record is reported without blocking unrelated documents.
        for (const localClient of getLocalClients() || []) {
          try { await syncClientsBeforeQueue(client, [localClient]); }
          catch (error) { lastError ||= errorMessage(error); console.error("[SYNC][CLIENT_PREREQUISITE]", errorMessage(error)); }
        }
        try { await syncTemplatesBeforeQueue(client); }
        catch (error) { lastError ||= errorMessage(error); console.error("[SYNC][TEMPLATE_PREREQUISITE]", errorMessage(error)); }
        await syncUsersBeforeQueue(client);
        try { const attachments = await pushOnlineAttachmentMetadata(client); processedCount += attachments.processed; }
        catch (error) { lastError ||= errorMessage(error); console.error("[SYNC][ATTACHMENTS]", errorMessage(error)); }
        try { await backfillMissingOnlineImporterNames(); }
        catch (error) { lastError ||= errorMessage(error); console.error("[SYNC][IMPORTER_NAMES]", errorMessage(error)); }
      } catch (err) {
        lastError = errorMessage(err);
        console.error("[SYNC][PREREQUISITES][ERROR]", err);
        return { pendingCount: pending.length, processedCount, onlineConnected: true,
          lastError, autoRestoredCount: stats.autoRestoredCount };
      }
      for (const row of pending) {
        if (!isSupportedSyncRow(row)) {
          continue;
        }

        try {
          markRetrying(row);

          if (row.entityType === "invoice" || row.entityType === "receipt") {
            const change = currentDocumentDeletion(row.entityType, Number(row.entityId));
            if (change) {
              let result;
              const receiptLinkId = row.entityType==='receipt' ? onlineReceiptLink(sqlite,receiptSyncTargetKey(),Number(row.entityId)) : null;
              try { result = await pushDocumentDeletion(client, change, resolveOnlineClientIdForLocalClientId, receiptLinkId); }
              catch(error) {
                if(row.entityType!=='receipt'||change.operation!=='restore'||errorMessage(error)!=='Online document not found for explicit restore')throw error;
                const restored=getLocalReceipt(row.entityId);
                if(!restored||restored.deletedAt!=null||restored.status!=='draft'||restored.receiptNumber.startsWith('REC-W-'))throw error;
                await pushReceipt(client,restored,'restore',stats);
                const freshChange={...change,document:{...change.document,receipt_number:restored.receiptNumber}};
                result=await pushDocumentDeletion(client,freshChange,resolveOnlineClientIdForLocalClientId,onlineReceiptLink(sqlite,receiptSyncTargetKey(),restored.id));
              }
              if (result.restored) stats.autoRestoredCount += 1;
              markSynced(row.id);
              processedCount += 1;
              continue;
            }
            if (row.operation === "delete" || row.operation === "restore") {
              // A newer completed explicit restore supersedes this old queue event.
              markSynced(row.id);
              processedCount += 1;
              continue;
            }
          }
          if (row.entityType === "invoice") {
            const invoice = getLocalInvoice(row.entityId);
            if (!invoice) {
              throw new Error(`Local invoice not found for sync entityId ${row.entityId}`);
            }

            console.log("Sync worker loaded local invoice", {
              invoiceId: invoice.id,
              issueDate: getInvoiceIssueDate(invoice),
            });

            const onlineClientId = await resolveOnlineClientId(client, invoice);

            let pushed: boolean | void;
            if (row.operation === "create") {
              pushed = await pushInvoiceCreate(client, invoice, onlineClientId, stats);
            } else if (await hasOnlineInvoice(client, invoice.invoiceNumber)) {
              pushed = await pushInvoiceUpdate(client, invoice, onlineClientId, stats);
            } else {
              console.log("[SYNC][INVOICE][FALLBACK_CREATE]", {
                invoiceId: invoice.id,
                invoiceNumber: invoice.invoiceNumber,
              });
              pushed = await pushInvoiceCreate(client, invoice, onlineClientId, stats);
            }

            if (pushed !== false) await syncInvoiceItems(client, invoice);
          } else if (row.entityType === "receipt") {
            const receipt = getLocalReceipt(row.entityId);
            if (!receipt) {
              throw new Error(`Local receipt not found for sync entityId ${row.entityId}`);
            }

            await pushReceipt(client, receipt, row.operation, stats);
          } else {
            const accountingEntry = getLocalAccountingEntry(row.entityId);
            if (!accountingEntry) {
              throw new Error(`Local accounting entry not found for sync entityId ${row.entityId}`);
            }

            await pushAccountingEntry(client, accountingEntry, row.operation);
          }

          markSynced(row.id);
          processedCount += 1;
        } catch (err) {
          console.error(`[SYNC][${row.entityType.toUpperCase()}][ERROR]`, err);
          lastError = errorMessage(err);
          markFailed(row, lastError);
        }
      }
    } finally {
      if (client) {
        try {
          await client.end();
        } catch {
          // Ignore close errors; queue status records the push result.
        }
      }
    }

    return { pendingCount: pending.length, processedCount, onlineConnected, lastError, autoRestoredCount: stats.autoRestoredCount };
  } catch (err) {
    console.warn("Sync worker failed", err);
    return { pendingCount: 0, processedCount: 0, onlineConnected: false, lastError: errorMessage(err), autoRestoredCount: 0 };
  }
}

export type ConfiguredSyncResult = {
  syncMode: string;
  pendingCount: number;
  processedCount: number;
  onlineConnected: boolean;
  lastError: string | null;
  autoRestoredCount: number;
  pullResult?: Awaited<ReturnType<typeof runOnlineToLocalSyncOnce>>;
  accountingResult?: Awaited<ReturnType<typeof syncOnlineAccounting>>;
};

let configuredSyncInFlight: Promise<ConfiguredSyncResult> | null = null;

export function isOnlineSyncRunning(): boolean {
  return configuredSyncInFlight !== null;
}

// A shared run prevents a login trigger and a manual request from interleaving.
export function runConfiguredSyncOnce(mode: string): Promise<ConfiguredSyncResult> {
  if (configuredSyncInFlight) return configuredSyncInFlight;
  const saved = sqlite?.prepare("SELECT database_mode AS mode FROM company_settings LIMIT 1").get() as { mode: string } | undefined;
  if (saved?.mode !== "online") return Promise.resolve({ syncMode: mode, pendingCount: 0, processedCount: 0, onlineConnected: false, lastError: "Online connection is disconnected on this device", autoRestoredCount: 0 });
  configuredSyncInFlight = withSyncLock("online", getOnlineConnectionString(), () => performConfiguredSync(mode)).catch((error) => ({
    syncMode: mode, pendingCount: 0, processedCount: 0, onlineConnected: false,
    lastError: error instanceof Error ? error.message : "Synchronization could not start", autoRestoredCount: 0,
  })).finally(() => {
    configuredSyncInFlight = null;
  });
  return configuredSyncInFlight;
}

async function runAccountingSync(mode: string) {
  const client = await createOnlineClient(getOnlineConnectionString());
  try {
    const result = await syncOnlineAccounting(sqlite, client, mode, getOnlineConnectionString());
    console.log("[SYNC][INVOICE_ACCOUNTING]", result);
    return result;
  } finally { await client.end().catch(() => {}); }
}

// Repair names omitted by older push updates before an outbound/bidirectional sync.
async function backfillMissingOnlineImporterNames() {
  if (!sqlite) return;
  const rows = sqlite.prepare(`SELECT id FROM invoices
    WHERE deleted_at IS NULL AND trim(COALESCE(importer_exporter_name,'')) NOT IN ('','-','—')`).all() as Array<{ id: number }>;
  if (!rows.length) return;
  const client = await createOnlineClient(getOnlineConnectionString());
  let repaired = 0;
  try {
    for (const row of rows) {
      const invoice = getLocalInvoice(String(row.id));
      if (!invoice) continue;
      const existing = await getOnlineInvoiceMapping(client, invoice.invoiceNumber);
      if (!existing) continue; // New invoices will carry the importer in the normal push.
      let onlineClientId: number;
      try { onlineClientId = await resolveOnlineClientId(client, invoice); }
      catch (error) { console.error("[SYNC][IMPORTER_NAMES][CLIENT_ERROR]", errorMessage(error)); continue; }
      const result = await client.query(`UPDATE invoices SET importer_exporter_name=$1,updated_at=clock_timestamp()
        WHERE invoice_number=$2 AND client_id=$3 AND deleted_at IS NULL
          AND trim(COALESCE(importer_exporter_name,'')) IN ('','-','—')
          AND (SELECT count(*) FROM invoices WHERE invoice_number=$2 AND client_id=$3 AND deleted_at IS NULL)=1`,
        [invoice.importerExporterName, invoice.invoiceNumber, onlineClientId]);
      repaired += result.rowCount || 0;
    }
    console.log("[SYNC][IMPORTER_NAMES]", { repaired });
  } finally { await client.end().catch(() => {}); }
}

async function performConfiguredSync(mode: string): Promise<ConfiguredSyncResult> {
  const syncMode = ["local-to-online", "online-to-local", "bidirectional"].includes(mode)
    ? mode : "local-to-online";
  let pendingCount = 0;
  let processedCount = 0;
  let autoRestoredCount = 0;
  let onlineConnected = false;
  let lastError: string | null = null;

  if (syncMode !== "online-to-local") {
    // Each worker pass processes at most ten queue entries. Finish the queue
    // before pulling online data into a bidirectional installation.
    for (let pass = 0; pass < (syncMode === "bidirectional" ? 100 : 1); pass++) {
      const pushed = await runSyncWorkerOnce();
      processedCount += pushed.processedCount;
      autoRestoredCount += pushed.autoRestoredCount;
      onlineConnected = pushed.onlineConnected;
      lastError = pushed.lastError;
      if (lastError || !onlineConnected) break;
      if (syncMode !== "bidirectional") {
        pendingCount = pushed.pendingCount;
        break;
      }
      const outstanding = sqlite!.prepare(
        "SELECT COUNT(*) AS count FROM sync_queue WHERE status = 'pending' OR (status = 'failed' AND retry_count < 5)"
      ).get() as { count: number };
      pendingCount = outstanding.count;
      if (!pendingCount) break;
      if (!pushed.processedCount || pass === 99) {
        lastError = `Local to Online queue remains unfinished (${pendingCount} items)`;
        break;
      }
    }
    if (syncMode === "local-to-online" || lastError || pendingCount) {
      let accountingResult;
      if (syncMode === "local-to-online" && onlineConnected && !lastError) {
        accountingResult = await runAccountingSync(syncMode);
        processedCount += accountingResult.pushed;
        if (accountingResult.conflicts.length) lastError = "Accounting conflict; existing values preserved: " + accountingResult.conflicts.join(", ");
      }
      return { syncMode, pendingCount, processedCount, onlineConnected, lastError, autoRestoredCount, accountingResult };
    }
  }

  const pullResult = await runOnlineToLocalSyncOnce();
  onlineConnected = pullResult.onlineConnected;
  lastError = pullResult.lastError;
  processedCount += pullResult.attachments.inserted + pullResult.attachments.updated +
    pullResult.templates.inserted + pullResult.users.inserted +
    pullResult.clients.inserted + pullResult.clients.updated +
    pullResult.invoices.inserted + pullResult.invoices.updated +
    pullResult.invoiceItems.inserted +
    pullResult.receipts.inserted + pullResult.receipts.updated;
  let accountingResult;
  if (onlineConnected && !lastError) {
    accountingResult = await runAccountingSync(syncMode);
    processedCount += accountingResult.pushed + accountingResult.pulled;
    if (accountingResult.conflicts.length) lastError = "Accounting conflict; existing values preserved: " + accountingResult.conflicts.join(", ");
  }
  return { syncMode, pendingCount, processedCount, onlineConnected, lastError, autoRestoredCount, pullResult, accountingResult };
}

export function runSyncWorkerOnce() {
  return withSyncLock("online", getOnlineConnectionString(), () => unlockedSyncWorkerOnce());
}
export function runOnlineToLocalSyncOnce() {
  return withSyncLock("online", getOnlineConnectionString(), () => unlockedOnlineToLocalSyncOnce());
}

function receiptSyncTargetKey() { return createHash("sha256").update(getOnlineConnectionString()).digest("hex"); }
