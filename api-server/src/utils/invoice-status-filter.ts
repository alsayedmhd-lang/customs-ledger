const statuses = ["issued", "paid"] as const;
type Status = typeof statuses[number];

export function getInvoiceStatusFilter(value: unknown): Status[] | undefined {
  if (typeof value !== "string") return undefined;
  const requested = value.split(",");
  const result = statuses.filter(status => requested.includes(status));
  return result.length === 1 ? result : undefined;
}
