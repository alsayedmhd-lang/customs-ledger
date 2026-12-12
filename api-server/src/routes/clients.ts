import { requireAuth } from "../middleware/auth";
import { ensureAdvanceAllocationTables, readReceiptAllocations } from "../utils/advance-payment-sqlite";
import { getInvoiceStatusFilter } from "../utils/invoice-status-filter";
import { getLocalDb } from "../utils/local-db";
import { Router, type IRouter } from "express";
import { sqlite, clientsTable, invoicesTable, invoiceItemsTable, usersTable, receiptsTable } from "@workspace/db";
import { and, eq, desc, gte, lte, sql, isNull } from "drizzle-orm";

const router: IRouter = Router();

async function getClientScope(req: any) {
  if (req.user?.role !== "client") return null;
  const [user] = await getLocalDb()
    .select({ clientId: usersTable.clientId, clientViewPermissions: usersTable.clientViewPermissions })
    .from(usersTable)
    .where(sql`${usersTable.id} = ${req.user.userId}`)
    .limit(1);
  return user?.clientId ? { clientId: Number(user.clientId), permissions: user.clientViewPermissions as any } : { clientId: null, permissions: null };
}

function rejectClientWrite(req: any, res: any) {
  if (req.user?.role !== "client") return false;
  res.status(403).json({ error: "Client users have read-only access" });
  return true;
}

function normalizeClientIdentity(value: unknown) {
  return String(value ?? "").trim().toLowerCase();
}

function normalizeClientPhone(value: unknown) {
  return String(value ?? "").replace(/[^\d+]/g, "").trim();
}

async function findClientByIdentity(input: {
  taxId?: unknown;
  email?: unknown;
  phone?: unknown;
  excludeId?: number;
}) {
  const taxId = normalizeClientIdentity(input.taxId);
  const email = normalizeClientIdentity(input.email);
  const phone = normalizeClientPhone(input.phone);

  const matchedClients = new Map<number, typeof clientsTable.$inferSelect>();

  if (taxId) {
    const rows = await getLocalDb().select().from(clientsTable);
    for (const client of rows) {
      if (normalizeClientIdentity(client.taxId) === taxId) {
        if (client.id !== input.excludeId) {
          matchedClients.set(client.id, client);
        }
      }
    }
  }

  if (email) {
    const rows = await getLocalDb().select().from(clientsTable);
    for (const client of rows) {
      if (normalizeClientIdentity(client.email) === email) {
        if (client.id !== input.excludeId) {
          matchedClients.set(client.id, client);
        }
      }
    }
  }

  if (phone) {
    const rows = await getLocalDb().select().from(clientsTable);
    for (const client of rows) {
      if (normalizeClientPhone(client.phone) === phone) {
        if (client.id !== input.excludeId) {
          matchedClients.set(client.id, client);
        }
      }
    }
  }

  const matches = Array.from(matchedClients.values());

  if (matches.length > 1) {
    throw new Error(
      "CLIENT_IDENTITY_CONFLICT: tax ID, email, or phone match different clients"
    );
  }

  return matches[0] ?? null;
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

router.get("/clients", async (req, res) => {
  try {
    const clientScope = await getClientScope(req);
    if (clientScope && !clientScope.clientId) return res.status(403).json({ error: "Client is not linked" });
    const query = getLocalDb()
      .select()
      .from(clientsTable)
      .orderBy(sql`created_at DESC`);
    const clients = clientScope
      ? await getLocalDb().select().from(clientsTable).where(sql`${clientsTable.id} = ${clientScope.clientId}`)
      : await query;
    res.json(clients.map(formatClient));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }

  return undefined;
});

router.post("/clients", async (req, res) => {
  try {
    if (rejectClientWrite(req, res)) return;
    const { name, email, phone, address, taxId, notes } = req.body;
    if (!name) {
      res.status(400).json({ error: "name is required" });
      return;
    }
    const hasIdentity =
      normalizeClientIdentity(taxId) ||
      normalizeClientIdentity(email) ||
      normalizeClientPhone(phone);

    if (!hasIdentity) {
      return res.status(400).json({
        error: "CLIENT_IDENTITY_REQUIRED",
        message: "Phone, email, or tax ID is required",
      });
    }

      const existingClient = await findClientByIdentity({
    taxId,
    email,
    phone,
  });

  if (existingClient) {
    return res.status(409).json({
      error: "CLIENT_ALREADY_EXISTS",
      message: "A client with the same tax ID, email, or phone already exists",
      clientId: existingClient.id,
      clientName: existingClient.name,
    });
  }

    const [client] = await getLocalDb()
      .insert(clientsTable)
      .values({ name, email: email ?? null, phone: phone ?? null, address: address ?? null, taxId: taxId ?? null, notes: notes ?? null })
      .returning();
    res.status(201).json(formatClient(client));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }

  return undefined;
});

router.get("/clients/wallet-summary", requireAuth, async (req, res) => {
  if (!sqlite) return res.sendStatus(503);
  try {
    const scope = await getClientScope(req);
    if (scope && (!scope.clientId || scope.permissions?.canViewStatement === false
        || scope.permissions?.canViewReceipts === false)) return res.sendStatus(403);
    const role = req.user!.role;
    const ownerId = role === "admin" || role === "supervisor" || scope ? null : req.user!.userId;
    ensureAdvanceAllocationTables(sqlite);
    const receipts = sqlite.prepare(`
      SELECT wallet.id, wallet.amountCents - wallet.appliedCents AS availableCents
      FROM (
        SELECT r.id, ROUND(r.amount * 100) AS amountCents, COALESCE(SUM(a.amount_cents), 0) AS appliedCents
        FROM receipts r
        JOIN clients c ON c.id = r.client_id
        LEFT JOIN advance_receipt_allocations a ON a.receipt_id = r.id
        WHERE r.invoice_id IS NULL AND r.status = 'issued' AND r.deleted_at IS NULL
          AND (@clientId IS NULL OR r.client_id = @clientId)
          AND (@ownerId IS NULL OR r.created_by = @ownerId)
        GROUP BY r.id
      ) wallet
      WHERE wallet.amountCents > wallet.appliedCents
    `).all({ clientId: scope?.clientId ?? null, ownerId }) as { id: number; availableCents: number }[];
    return res.json({ totalCents: receipts.reduce((sum, receipt) => sum + receipt.availableCents, 0), receipts });
  } catch (error) {
    console.error(error);
    return res.sendStatus(500);
  }
});

router.get("/clients/:id", async (req, res) => {
  try {
    const id = parseInt(String(req.params.id), 10);
    const clientScope = await getClientScope(req);
    if (clientScope && clientScope.clientId !== id) return res.status(403).json({ error: "Client is not allowed" });
    const [client] = await getLocalDb().select().from(clientsTable).where(eq(clientsTable.id, id));
    if (!client) {
      res.status(404).json({ error: "Client not found" });
      return;
    }
    res.json(formatClient(client));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }

  return undefined;
});

router.put("/clients/:id", async (req, res) => {
  try {
    if (rejectClientWrite(req, res)) return;
    const id = parseInt(String(req.params.id), 10);
    const { name, email, phone, address, taxId, notes } = req.body;
    if (!name) {
      res.status(400).json({ error: "name is required" });
      return;
    }
    const hasIdentity =
      normalizeClientIdentity(taxId) ||
      normalizeClientIdentity(email) ||
      normalizeClientPhone(phone);

    if (!hasIdentity) {
      return res.status(400).json({
        error: "CLIENT_IDENTITY_REQUIRED",
        message: "Phone, email, or tax ID is required",
      });
    }

      const conflictingClient = await findClientByIdentity({
    taxId,
    email,
    phone,
    excludeId: id,
  });

  if (conflictingClient) {
    return res.status(409).json({
      error: "CLIENT_IDENTITY_CONFLICT",
      message: "The tax ID, email, or phone is already used by another client",
      clientId: conflictingClient.id,
      clientName: conflictingClient.name,
    });
  }

    const [client] = await getLocalDb()
      .update(clientsTable)
      .set({ name, email: email ?? null, phone: phone ?? null, address: address ?? null, taxId: taxId ?? null, notes: notes ?? null, updatedAt: new Date() })
      .where(eq(clientsTable.id, id))
      .returning();
    if (!client) {
      res.status(404).json({ error: "Client not found" });
      return;
    }
    res.json(formatClient(client));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }

  return undefined;
});

router.delete("/clients/:id", async (req, res) => {
  try {
    if (rejectClientWrite(req, res)) return;
    const id = parseInt(String(req.params.id), 10);
    await getLocalDb().delete(clientsTable).where(eq(clientsTable.id, id));
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/clients/:id/wallet", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.sendStatus(400);
  if (!sqlite) return res.sendStatus(503);
  try {
    const scope = await getClientScope(req);
    if (scope && (scope.clientId !== id || scope.permissions?.canViewStatement === false)) return res.sendStatus(403);
    ensureAdvanceAllocationTables(sqlite);
    const receipts = sqlite.prepare(`
      SELECT r.id, r.receipt_number AS number, r.receipt_date AS date,
        ROUND(r.amount * 100) AS amountCents, COALESCE(SUM(a.amount_cents), 0) AS appliedCents
      FROM receipts r LEFT JOIN advance_receipt_allocations a ON a.receipt_id = r.id
      WHERE r.client_id = ? AND r.invoice_id IS NULL AND r.status = 'issued' AND r.deleted_at IS NULL
      GROUP BY r.id HAVING ROUND(r.amount * 100) > COALESCE(SUM(a.amount_cents), 0)
      ORDER BY r.receipt_date DESC, r.id DESC
    `).all(id) as { id: number; number: string; date: string; amountCents: number; appliedCents: number }[];
    const totalCents = receipts.reduce((sum, receipt) => sum + receipt.amountCents - receipt.appliedCents, 0);
    return res.json({ totalCents, receipts });
  } catch (error) {
    console.error(error);
    return res.sendStatus(500);
  }
});

router.get("/clients/:id/statement", async (req, res) => {
  try {
    const id = parseInt(String(req.params.id), 10);
    const clientScope = await getClientScope(req);
    if (clientScope && (clientScope.clientId !== id || clientScope.permissions?.canViewStatement === false)) {
      return res.status(403).json({ error: "Statement is not allowed for this client user" });
    }
    const [client] = await getLocalDb().select().from(clientsTable).where(eq(clientsTable.id, id));
    if (!client) {
      res.status(404).json({ error: "Client not found" });
      return;
    }
    const asOf = typeof req.query.asOf === "string" ? req.query.asOf : "";
    if (asOf && (!/^\d{4}-\d{2}-\d{2}$/.test(asOf) || !Number.isFinite(Date.parse(asOf)) ||
        new Date(asOf).toISOString().slice(0, 10) !== asOf)) {
      return res.status(400).json({ error: "Invalid statement date" });
    }
    const fromDate = !asOf && typeof req.query.from === "string" ? req.query.from : "";
    const toDate = asOf || (typeof req.query.to === "string" ? req.query.to : "");
    const invoiceStatus = asOf ? "" : getInvoiceStatusFilter(req.query.invoiceStatus);
    const search = !asOf && typeof req.query.search === "string" ? req.query.search.trim().toLowerCase() : "";
    const invoiceConditions = [
      sql`${invoicesTable.clientId} = ${id}`,
    ];

    if (asOf) {
      invoiceConditions.push(isNull(invoicesTable.deletedAt), sql`${invoicesTable.status} IN ('issued', 'paid')`);
    }

    if (invoiceStatus) {
      invoiceConditions.push(sql`${invoicesTable.status} = ${invoiceStatus}`, isNull(invoicesTable.deletedAt));
    }

    if (fromDate) {
      invoiceConditions.push(sql`${invoicesTable.issueDate} >= ${fromDate}`);
    }

    if (toDate) {
      invoiceConditions.push(sql`${invoicesTable.issueDate} <= ${toDate}`);
    }

    const invoiceRows = await getLocalDb()
      .select()
      .from(invoicesTable)
      .where(and(...invoiceConditions))
      .orderBy(sql`${invoicesTable.issueDate} desc`);
    const invoices = search ? invoiceRows.filter((invoice) =>
      [invoice.invoiceNumber, invoice.importerExporterName, invoice.shipmentRef, invoice.billOfLading]
        .some((value) => String(value ?? "").toLowerCase().includes(search))
    ) : invoiceRows;

    const receiptConditions = [
      sql`${receiptsTable.clientId} = ${id}`,
      sql`${receiptsTable.status} = ${"issued"}`,
      isNull(receiptsTable.deletedAt),
    ];

    if (fromDate) {
      receiptConditions.push(sql`${receiptsTable.receiptDate} >= ${fromDate}`);
    }

    if (toDate) {
      receiptConditions.push(sql`${receiptsTable.receiptDate} <= ${toDate}`);
    }

    const issuedReceipts = await getLocalDb()
      .select()
      .from(receiptsTable)
      .where(and(...receiptConditions));

    const advanceDates = asOf && sqlite ? sqlite.prepare(`
      SELECT MAX(entry_date) AS date FROM customer_ledger
      WHERE invoice_id = ? AND client_id = ? AND entry_type = 'advance_payment' AND ROUND(credit * 100) = ?
    `) : null;
    const paidByInvoice = new Map(invoices.map((invoice) => {
      const advance = Number(invoice.advancePayment ?? 0);
      const entry = advance > 0 ? advanceDates?.get(invoice.id, id, Math.round(advance * 100)) as { date: string | null } | undefined : undefined;
      return [invoice.id, asOf && advance > 0 && (!entry?.date || entry.date.slice(0, 10) > asOf) ? 0 : advance];
    }));
    const laterMovements = new Map<number, Map<number, number>>();
    if (asOf && sqlite && issuedReceipts.length > 0) {
      const cutoff = Date.parse(`${asOf}T23:59:59.999+03:00`);
      const movements = sqlite.prepare(`
        SELECT l.invoice_id AS invoiceId, l.changes_json AS details
        FROM invoice_audit_logs l JOIN invoices i ON i.id = l.invoice_id
        WHERE i.client_id = ? AND l.created_at > ?
          AND json_type(CASE WHEN json_valid(l.changes_json) THEN l.changes_json ELSE '{}' END, '$.paymentMovement') = 'object'
      `).all(id, cutoff) as { invoiceId: number; details: string }[];
      for (const row of movements) {
        const movement = JSON.parse(row.details).paymentMovement;
        if (!Number.isSafeInteger(movement.receiptId) || !Number.isSafeInteger(movement.cents) ||
            movement.cents <= 0 || !["apply", "release"].includes(movement.kind)) continue;
        const byInvoice = laterMovements.get(movement.receiptId) ?? new Map<number, number>();
        const delta = movement.kind === "release" ? movement.cents : -movement.cents;
        byInvoice.set(row.invoiceId, (byInvoice.get(row.invoiceId) ?? 0) + delta);
        laterMovements.set(movement.receiptId, byInvoice);
      }
    }

    let unappliedPaid = 0;
    const addPaid = (invoiceId: number, amount: number) => {
      const paid = paidByInvoice.get(invoiceId);
      if (paid === undefined) return false;
      paidByInvoice.set(invoiceId, paid + amount);
      return true;
    };
    for (const receipt of issuedReceipts) {
      const amount = Number(receipt.amount ?? 0);
      if (asOf) {
        const current = receipt.invoiceId != null
          ? [{ invoiceId: receipt.invoiceId, amount }]
          : sqlite ? readReceiptAllocations(sqlite, receipt.id) : [];
        const allocations = new Map(current.map((line) => [line.invoiceId, Math.round(line.amount * 100)]));
        for (const [invoiceId, delta] of laterMovements.get(receipt.id) ?? []) {
          allocations.set(invoiceId, (allocations.get(invoiceId) ?? 0) + delta);
        }
        let remainingCents = Math.round(amount * 100);
        for (const [invoiceId, cents] of allocations) {
          const applied = Math.max(0, Math.min(cents, remainingCents));
          if (addPaid(invoiceId, applied / 100)) remainingCents -= applied;
        }
        unappliedPaid += remainingCents / 100;
        continue;
      }
      if (receipt.invoiceId != null) {
        addPaid(receipt.invoiceId, amount);
        continue;
      }
      let attributed = 0;
      for (const allocation of sqlite ? readReceiptAllocations(sqlite, receipt.id) : []) {
        if (addPaid(allocation.invoiceId, allocation.amount)) attributed += allocation.amount;
      }
      if (!invoiceStatus && !search) unappliedPaid += amount - attributed;
    }

    const invoicesWithItems = await Promise.all(
      invoices.map(async (inv) => {
        const items = await getLocalDb()
          .select()
          .from(invoiceItemsTable)
          .where(sql`${invoiceItemsTable.invoiceId} = ${inv.id}`);
        return {
          ...formatInvoice(inv, client.name),
          items: items.map(formatItem),
          debitAmount: getOriginalInvoiceTotal(inv),
          paidAmount: Number((paidByInvoice.get(inv.id) ?? 0).toFixed(2)),
        };
      })
    );

    const totalDue = invoicesWithItems
      .filter((invoice) => invoice.status !== "cancelled")
      .reduce((sum, invoice) => sum + invoice.debitAmount, 0);
    const totalPaid = Number((invoicesWithItems.reduce((sum, invoice) => sum + invoice.paidAmount, unappliedPaid)).toFixed(2));

    res.json({
      client: formatClient(client),
      invoices: invoicesWithItems,
      totalDue,
      totalPaid,
      balance: totalDue - totalPaid,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }

  return undefined;
});

function formatClient(c: typeof clientsTable.$inferSelect) {
  return {
    id: c.id,
    name: c.name,
    email: c.email ?? null,
    phone: c.phone ?? null,
    address: c.address ?? null,
    taxId: c.taxId ?? null,
    notes: c.notes ?? null,
    createdAt: c.createdAt ? new Date(c.createdAt).toISOString() : null,
    updatedAt: c.updatedAt ? new Date(c.updatedAt).toISOString() : null,
  };
}

function formatInvoice(inv: typeof invoicesTable.$inferSelect, clientName: string) {
  return {
    id: inv.id,
    invoiceNumber: inv.invoiceNumber,
    clientId: inv.clientId,
    clientName,
    issueDate: inv.issueDate,
    dueDate: inv.dueDate ?? null,
    status: inv.status,
    subtotal: parseFloat(String(inv.subtotal ?? "0")),
    taxRate: parseFloat(String(inv.taxRate ?? "0")),
    taxAmount: parseFloat(String(inv.taxAmount ?? "0")),
    advancePayment: parseFloat(String((inv as any).advancePayment ?? "0")),
    total: parseFloat(String(inv.total ?? "0")),
    notes: inv.notes ?? null,
    importerExporterName: inv.importerExporterName ?? null,
    shipmentRef: inv.shipmentRef ?? null,
    billOfLading: inv.billOfLading ?? null,
    portOfEntry: inv.portOfEntry ?? null,
    createdAt: inv.createdAt ? inv.createdAt.toISOString() : null,
    updatedAt: inv.updatedAt ? inv.updatedAt.toISOString() : null,
  };
}

function formatItem(item: typeof invoiceItemsTable.$inferSelect) {
  return {
    id: item.id,
    invoiceId: item.invoiceId,
    description: item.description,
    quantity: parseFloat(String(item.quantity ?? "0")),
    unitPrice: parseFloat(String(item.unitPrice ?? "0")),
    total: parseFloat(String(item.total ?? "0")),
  };
}

router.post("/clients/import", async (req: any, res: any) => {
  try {
    if (rejectClientWrite(req, res)) return;
    const rows = req.body.data;

    if (!Array.isArray(rows)) {
      return res.status(400).json({ error: "Invalid data" });
    }

    let inserted = 0;
    let updated = 0;
    const clientIdMap: Record<string, number> = {};

    for (const row of rows) {
      const existing = await findClientByIdentity({
          taxId: row.taxId,
          email: row.email,
          phone: row.phone,
        });

      const values = {
        name: String(row.name),
        email: row.email ?? null,
        phone: row.phone ?? null,
        address: row.address ?? null,
        taxId: row.taxId ?? null,
        notes: row.notes ?? null,
        updatedAt: new Date(),
      };

      if (existing) {
        await getLocalDb()
          .update(clientsTable)
          .set(values)
          .where(sql`${clientsTable.id} = ${existing.id}`);

        updated++;
        if (row.id != null) clientIdMap[String(row.id)] = existing.id;
      } else {
        const [created] = await getLocalDb().insert(clientsTable).values({
          ...values,
          createdAt: new Date(),
        }).returning();

        inserted++;
        if (row.id != null) clientIdMap[String(row.id)] = created.id;
      }
    }

    res.json({ ok: true, inserted, updated, clientIdMap });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Import failed" });
  }
});

export default router;
