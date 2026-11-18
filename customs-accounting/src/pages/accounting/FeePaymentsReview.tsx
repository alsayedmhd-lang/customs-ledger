import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Calculator, Loader2, X } from "lucide-react";
import { formatCurrency } from "@/lib/utils";
import { useLanguage } from "@/lib/language-context";
import { isFeeDescription, itemAmountCents, selectedFeeTotal, type FeeItem } from "./fee-calculation";

const API_BASE = (import.meta.env.VITE_API_BASE_URL || "http://localhost:3000").replace(/\/$/, "");

export default function FeePaymentsReview({ invoiceId, invoiceNumber, currentPayments, disabled, onApply }: {
  invoiceId: number;
  invoiceNumber: string;
  currentPayments: string;
  disabled?: boolean;
  onApply: (amount: string) => void;
}) {
  const { lang, currencySymbol } = useLanguage();
  const ar = lang === "ar";
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<FeeItem[]>([]);
  const [selected, setSelected] = useState<boolean[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const total = selectedFeeTotal(items, selected);
  const count = selected.filter(Boolean).length;
  const money = (amount: number) => formatCurrency(amount, currencySymbol, lang);

  useEffect(() => {
    if (!open) return;
    const element = dialog.current;
    element?.showModal();
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setItems([]);
    setSelected([]);
    (async () => {
      try {
        const token = sessionStorage.getItem("auth_token");
        const response = await fetch(`${API_BASE}/api/invoices/${invoiceId}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("fetch");
        const invoice = await response.json();
        if (!Array.isArray(invoice.items)) throw new Error("items");
        const next: FeeItem[] = invoice.items;
        if (controller.signal.aborted) return;
        setItems(next);
        setSelected(next.map((item) => isFeeDescription(item.description) && itemAmountCents(item) !== null));
      } catch {
        if (!controller.signal.aborted) setError(ar ? "تعذر تحميل بنود الفاتورة. أغلق النافذة وحاول مجددًا." : "Unable to load invoice items. Close and try again.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => { controller.abort(); element?.close(); };
  }, [open, invoiceId, ar]);

  return <>
    <button type="button" disabled={disabled} onClick={() => setOpen(true)}
      aria-label={`${ar ? "احتساب الرسوم" : "Calculate fees"} — ${invoiceNumber}`}
      title={ar ? "احتساب الرسوم من بنود الفاتورة" : "Calculate fees from invoice items"}
      className="shrink-0 inline-flex items-center justify-center rounded text-primary hover:bg-primary/10 focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-40">
      <Calculator className="h-3.5 w-3.5" />
    </button>
    {open && createPortal(
      <dialog ref={dialog} onCancel={() => setOpen(false)} onClose={() => setOpen(false)}
        aria-labelledby={`fees-title-${invoiceId}`} dir={ar ? "rtl" : "ltr"}
        className="fixed inset-0 m-auto w-[min(94vw,720px)] max-h-[85vh] overflow-auto rounded-2xl border border-border bg-card p-5 text-foreground shadow-xl backdrop:bg-black/50">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id={`fees-title-${invoiceId}`} className="text-lg font-semibold">{ar ? "احتساب الرسوم" : "Calculate fees"}</h2>
            <p className="font-mono text-sm text-muted-foreground">{invoiceNumber}</p>
          </div>
          <button autoFocus type="button" onClick={() => setOpen(false)} aria-label={ar ? "إغلاق" : "Close"} className="rounded p-2 hover:bg-muted"><X className="h-4 w-4" /></button>
        </div>
        <p className="my-3 text-sm text-muted-foreground">{ar
          ? "حدد المبالغ التي دفعتها نيابةً عن العميل. حُددت البنود التي تحتوي على رسوم أو fee أو fees أو fee’s مبدئيًا؛ راجعها قبل التطبيق."
          : "Select amounts paid on the client's behalf. Items containing رسوم, fee, fees or fee’s are initially selected; review before applying."}</p>
        {loading ? <div role="status" className="flex justify-center p-8"><Loader2 className="h-6 w-6 animate-spin" /><span className="sr-only">{ar ? "تحميل البنود" : "Loading items"}</span></div>
          : error ? <p role="alert" className="py-4 text-destructive">{error}</p>
          : <>
            <div className="max-h-[42vh] overflow-auto rounded-lg border border-border">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-muted"><tr>
                  <th className="p-2">{ar ? "احتساب" : "Include"}</th>
                  <th className="p-2 text-start">{ar ? "البند" : "Item"}</th>
                  <th className="p-2">{ar ? "إجمالي البند" : "Line total"}</th>
                </tr></thead>
                <tbody>{items.map((item, index) => {
                  const cents = itemAmountCents(item);
                  return <tr key={item.id ?? index} className="border-t border-border">
                    <td className="p-2 text-center"><input type="checkbox" checked={selected[index] ?? false} disabled={cents === null}
                      aria-label={`${ar ? "احتساب" : "Include"} ${item.description || index + 1}`}
                      onChange={(event) => { const checked = event.target.checked; setSelected((previous) => previous.map((value, i) => i === index ? checked : value)); }} /></td>
                    <td className="p-2 whitespace-pre-wrap break-words" dir="auto">{item.description || "—"}</td>
                    <td className="p-2 text-center tabular-nums">{cents === null ? (ar ? "مبلغ غير صالح" : "Invalid amount") : money(cents / 100)}</td>
                  </tr>;
                })}</tbody>
              </table>
              {!items.length && <p className="p-5 text-center text-muted-foreground">{ar ? "لا توجد بنود في الفاتورة" : "No invoice items"}</p>}
            </div>
            <div className="my-4 space-y-1 text-sm">
              <p>{ar ? "المدفوعات الحالية:" : "Current payments:"} <strong>{money(Number(currentPayments) || 0)}</strong></p>
              <p>{ar ? "مجموع البنود المحددة:" : "Selected items total:"} <strong>{total === null ? "—" : money(total / 100)}</strong> ({count})</p>
              {total !== null && total < 0 && <p role="alert" className="text-destructive">{ar ? "لا يمكن تطبيق مجموع سالب." : "Cannot apply a negative total."}</p>}
              {!count && <p className="text-muted-foreground">{ar ? "حدد بندًا واحدًا على الأقل." : "Select at least one item."}</p>}
              <p className="text-muted-foreground">{ar ? "التطبيق يستبدل قيمة المدفوعات بالمجموع، ثم اضغط حفظ في الجدول لتثبيته." : "Apply replaces payments with this total. Save the row in the table to keep it."}</p>
            </div>
          </>}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button type="button" onClick={() => setOpen(false)} className="rounded-lg border border-border px-4 py-2 text-sm">{ar ? "إلغاء" : "Cancel"}</button>
          <button type="button" disabled={loading || !!error || !count || total === null || total < 0 || disabled}
            onClick={() => { if (total !== null && total >= 0 && count) { onApply((total / 100).toFixed(2)); setOpen(false); } }}
            className="rounded-lg bg-primary px-4 py-2 text-sm text-primary-foreground disabled:opacity-40">
            {ar ? "وضع المجموع في المدفوعات" : "Set payments to total"}
          </button>
        </div>
      </dialog>, document.body)}
  </>;
}
