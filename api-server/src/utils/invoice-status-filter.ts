export function getInvoiceStatusFilter(value: unknown) {
  switch (value) {
    case "draft":
    case "issued":
    case "paid":
    case "cancelled":
      return value;
    default:
      return undefined;
  }
}
