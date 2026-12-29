import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth-context";
import { useLanguage } from "@/lib/language-context";

type CostRow = { id: number; payments: number; transportation: number; labor: number; otherExpenses: number };

export function InvoiceCostWarning({ invoiceId }: { invoiceId: number }) {
  const { user, can } = useAuth();
  const ar = useLanguage().lang === "ar";
  const allowed = user?.role === "admin" || can("canViewAccounting");
  const { data, isFetching, isError } = useQuery({
    queryKey: ["invoice-cost-warning", user?.id, invoiceId],
    enabled: allowed && invoiceId > 0,
    retry: false,
    staleTime: 0,
    queryFn: async ({ signal }) => {
      const base = (import.meta.env.VITE_API_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
      const response = await fetch(base + "/api/accounting?invoiceId=" + invoiceId, {
        headers: { Authorization: "Bearer " + sessionStorage.getItem("auth_token") }, signal,
      });
      if (!response.ok) throw new Error("Accounting unavailable");
      const rows: CostRow[] = await response.json();
      return rows.find(row => row.id === invoiceId) ?? null;
    },
  });
  const missing = !allowed || isFetching || isError || !data;
  if (!missing && data && ![data.payments, data.transportation, data.labor, data.otherExpenses].some(Number)) return null;
  return <p role="alert" className="rounded-lg border border-amber-500 bg-amber-50 p-3 text-sm font-semibold text-amber-950">
    {missing
      ? (ar ? "راجع المدفوعات والمصروفات قبل الإلغاء. لم يتم التحقق منها بعد." : "Check costs before cancelling. They have not been verified.")
      : (ar ? "توجد مدفوعات أو مصروفات مسجلة. ستخرج من إجماليات الحسابات عند الإلغاء. راجع تسويتها أولًا، فالإلغاء لا يسترد المبالغ المدفوعة." : "Recorded costs will leave accounting totals. Reconcile them first. Cancellation does not refund money already paid.")}
  </p>;
}
