export interface FeeItem {
  id?: number;
  description?: string | null;
  quantity?: unknown;
  unitPrice?: unknown;
  total?: unknown;
}

export function isFeeDescription(value: unknown): boolean {
  const description = String(value ?? "")
    .normalize("NFKC")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[’‘ʼ]/g, "'");
  return description.includes("رسوم") || /(?:^|[^\p{L}\p{N}_])fee(?:s|'s)?(?=$|[^\p{L}\p{N}_])/iu.test(description);
}

export function itemAmountCents(item: FeeItem): number | null {
  // Use the stored line total, including any adjustment, as shown on the invoice.
  const hasTotal = item.total !== null && item.total !== undefined && String(item.total).trim() !== "";
  const quantity = Number(item.quantity);
  const price = Number(item.unitPrice);
  if (!hasTotal && (item.quantity == null || item.unitPrice == null || String(item.quantity).trim() === "" || String(item.unitPrice).trim() === "")) return null;
  const amount = hasTotal ? Number(item.total) : quantity * price;
  if (!Number.isFinite(amount)) return null;
  const cents = Math.sign(amount) * Math.round((Math.abs(amount) + Number.EPSILON) * 100);
  return Number.isSafeInteger(cents) ? cents : null;
}

export function selectedFeeTotal(items: FeeItem[], selected: boolean[]): number | null {
  let cents = 0;
  for (let i = 0; i < items.length; i++) {
    if (!selected[i]) continue;
    const amount = itemAmountCents(items[i]);
    if (amount === null) return null;
    cents += amount;
    if (!Number.isSafeInteger(cents)) return null;
  }
  return cents;
}
