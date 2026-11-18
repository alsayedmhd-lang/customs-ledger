import { sqlite } from "@workspace/db";
import { changeDocumentDeletion, ensureDocumentDeletionState } from "./document-deletion-sync";
import { ensureAdvanceAllocationTables, hasManagedAdvanceAllocation } from "./advance-payment-sqlite";

const trashDelayMs = 48 * 60 * 60 * 1000;
const scanIntervalMs = 15 * 60 * 1000;
const documentTables = ["receipts", "invoices"] as const;

function installCancellationClock(now: number) {
  if (!sqlite) return;
  sqlite.transaction(() => {
    sqlite!.exec(`CREATE TABLE IF NOT EXISTS ledger_cancelled_document_clock (
      document_table TEXT NOT NULL, document_id INTEGER NOT NULL, cancelled_at INTEGER NOT NULL,
      PRIMARY KEY (document_table, document_id)
    ); CREATE INDEX IF NOT EXISTS ledger_cancelled_document_due
      ON ledger_cancelled_document_clock(document_table, cancelled_at);`);
    for (const table of documentTables) {
      const elapsedAt = "(CAST(strftime('%s','now') AS INTEGER) * 1000 + CAST(substr(strftime('%f','now'), 4, 3) AS INTEGER))";
      sqlite!.exec(`
        CREATE TRIGGER IF NOT EXISTS ledger_${table}_cancel_clock_insert AFTER INSERT ON ${table}
        WHEN NEW.status = 'cancelled' AND NEW.deleted_at IS NULL BEGIN
          INSERT OR IGNORE INTO ledger_cancelled_document_clock VALUES ('${table}', NEW.id, ${elapsedAt});
        END;
        CREATE TRIGGER IF NOT EXISTS ledger_${table}_cancel_clock_update AFTER UPDATE OF status, deleted_at ON ${table} BEGIN
          INSERT OR IGNORE INTO ledger_cancelled_document_clock
            SELECT '${table}', NEW.id, ${elapsedAt} WHERE NEW.status = 'cancelled' AND NEW.deleted_at IS NULL;
          DELETE FROM ledger_cancelled_document_clock WHERE document_table = '${table}' AND document_id = NEW.id
            AND (NEW.status IS NOT 'cancelled' OR NEW.deleted_at IS NOT NULL);
        END;
        CREATE TRIGGER IF NOT EXISTS ledger_${table}_cancel_clock_delete AFTER DELETE ON ${table} BEGIN
          DELETE FROM ledger_cancelled_document_clock WHERE document_table = '${table}' AND document_id = OLD.id;
        END;
      `);
      // For cancellations already present at installation, allow the full grace period.
      sqlite!.prepare(`INSERT OR IGNORE INTO ledger_cancelled_document_clock
        SELECT ?, id, ? FROM ${table} WHERE status = 'cancelled' AND deleted_at IS NULL`).run(table, now);
    }
  }).immediate();
}

export function sweepCancelledDocuments(now = Date.now()) {
  const db = sqlite;
  if (!db) return 0;
  const cutoff = now - trashDelayMs;
  let moved = 0;
  for (const table of documentTables) {
    const kind = table === "receipts" ? "receipt" : "invoice";
    const pending = db.prepare(`SELECT document_id AS id FROM ledger_cancelled_document_clock
      WHERE document_table = ? AND cancelled_at <= ? ORDER BY cancelled_at`).all(table, cutoff) as {id: number}[];
    for (const { id } of pending) {
      try {
        const movedOne = db.transaction(() => {
          if (!db.prepare(`SELECT 1 FROM ${table} d JOIN ledger_cancelled_document_clock c
            ON c.document_id = d.id AND c.document_table = ?
            WHERE d.id = ? AND d.status = 'cancelled' AND d.deleted_at IS NULL AND c.cancelled_at <= ?`).get(table, id, cutoff)) return false;
          // The existing trash routine cascades to linked receipts. Let every receipt age out on its own.
          if (kind === "invoice" && (db.prepare("SELECT 1 FROM receipts WHERE invoice_id = ? AND deleted_at IS NULL LIMIT 1").get(id)
            || hasManagedAdvanceAllocation(db, kind, id))) return false;
          return changeDocumentDeletion(kind, id);
        }).immediate();
        if (movedOne) moved++;
      } catch (error) {
        console.error("[CANCELLED_TRASH] Document could not be moved", { kind, id, error });
      }
    }
  }
  return moved;
}

export function startCancelledDocumentTrash() {
  if (!sqlite) return undefined;
  installCancellationClock(Date.now());
  ensureDocumentDeletionState();
  ensureAdvanceAllocationTables(sqlite);
  const run = () => {
    try { sweepCancelledDocuments(); }
    catch (error) { console.error("[CANCELLED_TRASH] Scan failed", error); }
  };
  run();
  const timer = setInterval(run, scanIntervalMs);
  timer.unref();
  return timer;
}
