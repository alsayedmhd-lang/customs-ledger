export type ReceiptPartyColumn = "client" | "importerExporter";
export const RECEIPT_PARTY_STORAGE_KEY = "ledger-receipts-party-column-v1";

export function readReceiptPartyColumn(): ReceiptPartyColumn {
  try {
    return localStorage.getItem(RECEIPT_PARTY_STORAGE_KEY) === "importerExporter"
      ? "importerExporter" : "client";
  } catch { return "client"; }
}

export function receiptPartyName(
  receipt: { clientName?: string | null; clientId?: number | null; importerExporterName?: string | null },
  clients: readonly { id: number; name: string }[],
  column: ReceiptPartyColumn,
): string {
  if (column === "importerExporter" && receipt.importerExporterName?.trim()) return receipt.importerExporterName.trim();
  return receipt.clientName?.trim()
    || clients.find((client) => Number(client.id) === Number(receipt.clientId))?.name?.trim()
    || "—";
}

// Explicit mode keeps an already-open preview independent of later table changes.
export function receiptPrintPartyColumn(): ReceiptPartyColumn {
  const hash = window.location.hash;
  const query = hash.includes("?") ? hash.slice(hash.indexOf("?")) : window.location.search;
  const column = new URLSearchParams(query).get("party");
  return column === "client" || column === "importerExporter" ? column : readReceiptPartyColumn();
}
