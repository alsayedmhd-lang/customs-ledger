export type HealthCode =
  | "backend-ready" | "backend-restored" | "backend-recovering" | "backend-unreachable"
  | "session-expired" | "permission" | "connection" | "server-error"
  | "receipt-balance" | "allocation-changed" | "validation"
  | "save-unconfirmed" | "save-input-changed" | "save-in-progress" | "save-recovered"
  | "invoice-possible-match" | "receipt-client-mismatch"
  | "print-logo" | "print-stamp" | "print-preview";
export type HealthOperation = "backend" | "invoice" | "receipt" | "print" | "application";
export type HealthNotice = { code: HealthCode; operation: HealthOperation; documentId?: number; savePath?: string };

export function reportLedgerHealth(code: HealthCode, operation: HealthOperation, documentId?: number) {
  if (!window.electronAPI?.checkLedgerHealth) return;
  window.dispatchEvent(new CustomEvent<HealthNotice>("ledger-health", { detail: { code, operation, documentId } }));
}
