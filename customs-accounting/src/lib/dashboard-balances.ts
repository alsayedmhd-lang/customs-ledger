import { getListInvoicesQueryKey, getListReceiptsQueryKey } from "@workspace/api-client-react";

const apiBase = (import.meta.env.VITE_API_BASE_URL || "http://localhost:3000").replace(/\/$/, "");

type PaymentSummary = {
  id: number;
  paidCents: number;
  remaining: number;
  outstanding: boolean;
  overdue: boolean;
  partiallyPaid: boolean;
};

type WalletSummary = {
  totalCents: number;
  receipts: { id: number; availableCents: number }[];
};

async function fetchBalance<T>(path: string, signal: AbortSignal): Promise<T> {
  const token = sessionStorage.getItem("auth_token");
  const response = await fetch(`${apiBase}/api/${path}`, {
    signal,
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error("Failed to load balances");
  return response.json();
}

export const invoiceBalancesQuery = (userId: number | undefined) => ({
  queryKey: [...getListInvoicesQueryKey(), "dashboard-balances", userId],
  queryFn: ({ signal }: { signal: AbortSignal }) => fetchBalance<PaymentSummary[]>("invoices?paymentSummaries=1", signal),
});

export const walletBalancesQuery = (userId: number | undefined) => ({
  queryKey: [...getListReceiptsQueryKey(), "dashboard-client-wallet", userId],
  queryFn: ({ signal }: { signal: AbortSignal }) => fetchBalance<WalletSummary>("clients/wallet-summary", signal),
});

export const accountingBalanceFields = ["payments", "transportation", "labor", "otherExpenses"] as const;

type AccountingBalanceField = (typeof accountingBalanceFields)[number];

type AccountingBalances = {
  status: string;
  payments: number;
  transportation: number;
  labor: number;
  otherExpenses: number;
  transportationPaid: boolean;
  laborPaid: boolean;
  otherExpensesPaid: boolean;
};

export function accountingBalanceCents(row: AccountingBalances, field: AccountingBalanceField, paidCents?: number) {
  const cents = Math.round(Number(row[field] || 0) * 100);
  if (field === "payments") return row.status === "issued" && paidCents !== undefined
    ? Math.max(0, cents - paidCents) : 0;
  return row[`${field}Paid`] ? 0 : Math.max(0, cents);
}
