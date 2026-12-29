type Costs = {
  payments: number | string;
  transportation: number | string;
  labor: number | string;
  otherExpenses: number | string;
  transportationPaid: boolean;
  laborPaid: boolean;
  otherExpensesPaid: boolean;
};

const cents = (value: number | string) => Math.round((Number.parseFloat(String(value)) || 0) * 100);
export const posted = (status: string) => status === "issued" || status === "paid";
export const activeStatus = (status: string) => posted(status) || status === "draft";

export function accountingAmounts(row: { status: string; subtotal: number }, costs: Costs) {
  const payments = cents(costs.payments);
  const transport = cents(costs.transportation);
  const labor = cents(costs.labor);
  const other = cents(costs.otherExpenses);
  const net = cents(row.subtotal) - payments - transport - labor - other;
  const paidCosts = payments + (costs.transportationPaid ? transport : 0)
    + (costs.laborPaid ? labor : 0) + (costs.otherExpensesPaid ? other : 0);
  return {
    realized: posted(row.status) ? net : 0,
    expected: row.status === "draft" ? net : 0,
    paidCosts: activeStatus(row.status) ? paidCosts : 0,
  };
}
