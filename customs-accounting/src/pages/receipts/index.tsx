import { MultiFilter } from "@/components/MultiFilter";
import { matchesFilter } from "@/lib/multi-filter";
import { useSessionTableFilter } from "@/lib/session-table-filters";
import { openPrintPreview } from "@/lib/open-print-preview";
import { receiptPartyName, readReceiptPartyColumn, RECEIPT_PARTY_STORAGE_KEY, type ReceiptPartyColumn } from "@/lib/receipt-party";
import { RowNumberHead, RowNumberCell, RowNumberCol, useNumberedTableLayout } from "@/components/layout/TableRowNumber";
import { describeDatePeriod } from "@/lib/date-period-description";
import ResizableScrollArea from "@/components/layout/ResizableScrollArea";
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "wouter";
import { walletBalancesQuery } from "@/lib/dashboard-balances";
import { motion } from "framer-motion";
import { useListReceipts, useDeleteReceipt, getListReceiptsQueryKey, getListInvoicesQueryKey, getGetInvoiceQueryKey, useListClients } from "@workspace/api-client-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { formatCurrency, formatDate, dateInputProps, dateDirection } from "@/lib/utils";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/lib/auth-context";
import { useLanguage } from "@/lib/language-context";
import {
  ChevronDown,
  Plus,
  Search,
  Printer,
  Pencil,
  Trash2,
  ReceiptText,
  Banknote,
  CreditCard,
  FileCheck,
  Eye,
  EyeOff,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

type ReceiptAllocation = {
  invoiceId: number;
  invoiceNumber: string;
  amount: number;
  remainingAfterReversal: number;
};

function receiptAllocations(receipt: { id: number } | undefined): ReceiptAllocation[] {
  return (receipt as { allocations?: ReceiptAllocation[] } | undefined)?.allocations ?? [];
}

const PAYMENT_METHOD_ICONS: Record<string, React.ReactNode> = {
  cash: <Banknote className="w-4 h-4" />,
  transfer: <CreditCard className="w-4 h-4" />,
  check: <FileCheck className="w-4 h-4" />,
};

const PAYMENT_METHOD_COLORS: Record<string, string> = {
  cash: "bg-green-100 text-green-700",
  transfer: "bg-blue-100 text-blue-700",
  check: "bg-amber-100 text-amber-700",
};

export default function ReceiptsList() {
  const { user, can } = useAuth();
  const isClient = user?.role === "client";
  const { t, lang } = useLanguage();
  const defaultColumnWidths = [12, 18, 12, 10, 11, 8, 8, 9, 12];
  const columnStorageKey = "ledger-receipts-column-widths-v1";
  const [columnWidths, setColumnWidths] = useState<number[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(columnStorageKey) || "null");
      if (Array.isArray(saved) && saved.length === 9 && saved.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 1) && Math.abs(saved.reduce((a, b) => a + b, 0) - 100) < 0.1) return saved;
    } catch { /* Use default widths when storage is unavailable. */ }
    return defaultColumnWidths;
  });
  const { tableRef, tableWidth, bindTableRef } = useNumberedTableLayout();
  const columnDrag = useRef<{ index: number; x: number; width: number; widths: number[]; rtl: boolean } | null>(null);
  useEffect(() => {
    try { localStorage.setItem(columnStorageKey, JSON.stringify(columnWidths)); } catch { /* Layout remains usable without storage. */ }
  }, [columnWidths]);
  const columnHandle = (index: number) => index < 8 ? (
    <span
      role="separator" aria-orientation="vertical" tabIndex={0}
      aria-label={lang === "ar" ? "تغيير عرض العمود" : "Resize column"}
      title={lang === "ar" ? "اسحب لتغيير العرض — انقر مرتين لاستعادة المقاسات" : "Drag to resize — double-click to reset widths"}
      className="absolute inset-y-0 end-0 w-2 cursor-col-resize touch-none select-none hover:bg-primary/10 focus:bg-primary/10 z-40"
      onDoubleClick={() => setColumnWidths(defaultColumnWidths)}
      onPointerDown={(event) => {
        if (event.button !== 0 || !tableRef.current) return;
        event.preventDefault(); event.stopPropagation();
        columnDrag.current = { index, x: event.clientX, width: Math.max(1, tableRef.current.getBoundingClientRect().width - 32), widths: [...columnWidths], rtl: getComputedStyle(tableRef.current).direction === "rtl" };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const drag = columnDrag.current;
        if (!drag || drag.index !== index || drag.width <= 0) return;
        const delta = (event.clientX - drag.x) * (drag.rtl ? -1 : 1) / drag.width * 100;
        const pair = drag.widths[index] + drag.widths[index + 1];
        const minimum = Math.min(28 / drag.width * 100, pair / 2);
        const next = [...drag.widths];
        next[index] = Math.max(minimum, Math.min(pair - minimum, drag.widths[index] + delta));
        next[index + 1] = pair - next[index];
        setColumnWidths(next);
      }}
      onPointerUp={() => { columnDrag.current = null; }}
      onPointerCancel={() => { columnDrag.current = null; }}
      onLostPointerCapture={() => { columnDrag.current = null; }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const rtl = tableRef.current && getComputedStyle(tableRef.current).direction === "rtl";
        const delta = (event.key === "ArrowRight" ? 0.5 : -0.5) * (rtl ? -1 : 1);
        setColumnWidths((current) => {
          const next = [...current]; const pair = current[index] + current[index + 1];
          next[index] = Math.max(1, Math.min(pair - 1, current[index] + delta));
          next[index + 1] = pair - next[index]; return next;
        });
      }}
    />
  ) : null;


  const isAR = lang === "ar";
  const tr = (ar: string, en: string) => (isAR ? ar : en);
  const [partyColumn, setPartyColumn] = useState<ReceiptPartyColumn>(readReceiptPartyColumn);
  useEffect(() => {
    try { localStorage.setItem(RECEIPT_PARTY_STORAGE_KEY, partyColumn); } catch {}
  }, [partyColumn]);
  const routeFilter=useParams<{filter?:string}>().filter;
  const showUnallocated=routeFilter==="unallocated";
  const chequeView=routeFilter==="cheques";
  const filterScope=chequeView?null:showUnallocated?"receipts:unallocated":"receipts:list";
  const [search, setSearch] = useSessionTableFilter(filterScope, "search", "");
  function formatDateInput(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");

  return `${year}-${month}-${day}`;
}

  function getDefaultDateRange() {
    const today = new Date();

    return {
      from: formatDateInput(new Date(today.getFullYear(), today.getMonth(), 1)),
      to: formatDateInput(today),
    };
  }

  const [unallocated, setUnallocated] = useSessionTableFilter(filterScope, "unallocated", showUnallocated);
  const wallet = useQuery({ ...walletBalancesQuery(user?.id), enabled: unallocated && !!user });
  const walletByReceipt = new Map(wallet.data?.receipts.map(receipt => [receipt.id, receipt.availableCents]));
  const [fromDate, setFromDate] = useSessionTableFilter(filterScope, "fromDate", () => showUnallocated||chequeView ? "" : getDefaultDateRange().from);
  const [toDate, setToDate] = useSessionTableFilter(filterScope, "toDate", () => showUnallocated||chequeView ? "" : getDefaultDateRange().to);
  
  const [paymentMethodFilter, setPaymentMethodFilter] = useSessionTableFilter(filterScope, "paymentMethodFilter", chequeView?"check":"");
  const [statusFilter, setStatusFilter] = useSessionTableFilter(filterScope, "statusFilter", "");
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [showAmounts, setShowAmounts] = useState(false);
  const hidden = <span className="tracking-widest opacity-35 font-mono">••••••</span>;
  const { data: receipts = [], isLoading } = useListReceipts();
  const { data: clients = [] } = useListClients();
  const deleteReceiptMutation = useDeleteReceipt();
  const queryClient = useQueryClient();
  const { toast } = useToast();

const paymentMethodLabel: Record<string, string> = {
  cash: t("cash"),
  transfer: t("transfer"),
  check: t("check"),
};

function voucherState(r:any):string {
  return r.cheque&&r.cheque.state!=="cleared"?r.cheque.state:r.status||"draft";
}
const receiptStatusLabel: Record<string, string> = {
  held:tr("شيك مستلم","Cheque held"),pending:tr("تحت التحصيل","Pending clearance"),returned:tr("شيك مرتجع","Returned cheque"),
  draft: tr("مسودة", "Draft"),
  issued: tr("مقبوض", "Received"),
  cancelled: tr("ملغى", "Cancelled"),
};

const receiptStatusClass: Record<string, string> = {
  held:"text-blue-700 border-blue-300 bg-blue-50",pending:"text-amber-800 border-amber-300 bg-amber-50",returned:"text-red-700 border-red-300 bg-red-50",
  cancelled: "bg-rose-500/10 text-rose-600 border-rose-500/30",
  draft: "bg-muted/30 text-muted-foreground border-border",
  issued: "bg-emerald-500/10 text-emerald-400 border-emerald-500/30",
};

const getPartyName = (receipt: Parameters<typeof receiptPartyName>[0]) =>
  receiptPartyName(receipt, clients ?? [], partyColumn);

  const filtered = (receipts ?? []).filter((r) => {
    if (unallocated && !walletByReceipt.has(r.id)) return false;
    const q = search.toLowerCase();
    const receiptDate = String((r as any).receiptDate || (r as any).receivedAt || "").slice(0, 10);
    return (
      ((r as any).cheque?.serial?.toLowerCase().includes(q) || (r.receiptNumber ?? "").toLowerCase().includes(q) ||
        receiptPartyName(r, clients ?? [], "client").toLowerCase().includes(q) ||
        receiptPartyName(r, clients ?? [], "importerExporter").toLowerCase().includes(q) ||
        (r.invoiceNumber?.toLowerCase().includes(q) ?? false) ||
        (r.notes?.toLowerCase().includes(q) ?? false)) &&
      (!fromDate || receiptDate >= fromDate) &&
      (!toDate || receiptDate <= toDate) &&
      matchesFilter(paymentMethodFilter, r.paymentMethod) &&
      matchesFilter(statusFilter, voucherState(r))
    );
  });

  const displayAmount = (receipt: (typeof receipts)[number]) => unallocated
    ? (walletByReceipt.get(receipt.id) ?? 0) / 100
    : Number(receipt.amount) || 0;

  const receiptStatusTotals = [
    {status:"issued",label:tr("المقبوض","Received"),color:"text-emerald-700 dark:text-emerald-400",dot:"bg-emerald-500"},
    {status:"held",label:tr("شيكات مستلمة","Held cheques"),color:"text-blue-700 dark:text-blue-400",dot:"bg-blue-500"},
    {status:"pending",label:tr("تحت التحصيل","Pending clearance"),color:"text-amber-700 dark:text-amber-400",dot:"bg-amber-500"},
    {status:"returned",label:tr("شيكات مرتجعة","Returned cheques"),color:"text-red-700 dark:text-red-400",dot:"bg-red-500"},
    {status:"draft",label:tr("المسودات","Drafts"),color:"text-slate-600 dark:text-slate-300",dot:"bg-slate-400"},
    {status:"cancelled",label:tr("الملغى","Cancelled"),color:"text-rose-700 dark:text-rose-400",dot:"bg-rose-500"},
  ].map(entry=>{
    const rows=filtered.filter(receipt=>voucherState(receipt)===entry.status);
    return {...entry,count:rows.length,total:rows.reduce((sum,row)=>sum+Math.round(displayAmount(row)*100),0)/100};
  });

  const deleteAllocations = receiptAllocations(receipts?.find((receipt) => receipt.id === deleteId));

  const renderAllocatedInvoices = (allocations: ReceiptAllocation[]) => {
    if (allocations.length === 0) return <span className="text-xs italic">{t("independentPayment")}</span>;
    if (allocations.length === 1) {
      return <bdi className="rounded bg-muted px-2 py-1 font-mono text-xs">{allocations[0].invoiceNumber}</bdi>;
    }
    return (
      <details className="text-xs">
        <summary className="cursor-pointer text-primary underline">{tr("عرض التوزيع", "View allocation")} ({allocations.length})</summary>
        <ul className="mt-1 space-y-1">
          {allocations.map((allocation) => (
            <li key={allocation.invoiceId} className="flex flex-wrap gap-x-2">
              <bdi className="font-mono">{allocation.invoiceNumber}</bdi>
              <span>{showAmounts ? formatCurrency(allocation.amount, undefined, lang) : hidden}</span>
            </li>
          ))}
        </ul>
      </details>
    );
  };

  const handleDelete = async () => {
    if (deleteId == null || deleteReceiptMutation.isPending) return;

    try {
      await deleteReceiptMutation.mutateAsync({ id: deleteId });
      void queryClient.invalidateQueries({queryKey:["receipt-cheques"]});
      void queryClient.invalidateQueries({ queryKey: getListReceiptsQueryKey() });
      void queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() });
      void queryClient.invalidateQueries({ queryKey: ["client-statement"] });
      void queryClient.invalidateQueries({ queryKey: ["customer-ledger-print"] });
      void queryClient.invalidateQueries({ queryKey: ["trash-receipts"] });
      for (const allocation of deleteAllocations) {
        void queryClient.invalidateQueries({ queryKey: getGetInvoiceQueryKey(allocation.invoiceId) });
      }
      toast({ title: tr("تم حذف سند القبض", "Receipt deleted"), duration: 3000 });
    } catch (error) {
      const detail = (error as { data?: { error?: string; errorEn?: string } }).data;
      toast({
        duration: 3000,
        title: tr("تعذر حذف سند القبض", "Unable to delete receipt"),
        description: (isAR ? detail?.error : detail?.errorEn ?? detail?.error)
          || tr("فشل حذف سند القبض", "Failed to delete receipt"),
        variant: "destructive",
      });
    } finally {
      setDeleteId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-foreground">{t("receipts")}</h1>
          <p className="text-muted-foreground text-sm mt-1">{lang === "ar" ? "عرض سندات القبض والتحصيلات" : "Receipt vouchers and collections"} {describeDatePeriod(fromDate, toDate, lang)}</p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowAmounts((v) => !v)}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium transition-all ${
              showAmounts
                ? "bg-card border-border text-muted-foreground hover:bg-muted/40"
                : "bg-amber-50 dark:bg-amber-950/30 border-amber-300 dark:border-amber-700 text-amber-700 dark:text-amber-400"
            }`}
          >
            {showAmounts ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            {showAmounts ? tr("إخفاء الأرقام", "Hide") : tr("إظهار الأرقام", "Show")}
          </button>

          {!isClient && <Link href="/receipts/new">
            <Button className="gap-2">
              <Plus className="w-4 h-4" />
              {t("newReceiptBtn")}
            </Button>
          </Link>}
        </div>
      </div>

      <motion.div
        initial={{ opacity: 0, y: -8 }}
        animate={{ opacity: 1, y: 0 }}
        className="receipt-summary rounded-2xl border border-border bg-card shadow-sm overflow-hidden"
      >
        <style>{`
          .receipt-summary { container-type:inline-size; }
          .receipt-summary-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:1px; }
          .receipt-summary-count { grid-column:1/-1; }
          .receipt-summary-value { font-size:clamp(14px,1.36cqi,20px); overflow-wrap:anywhere; }
          @container (min-width: 540px) {
            .receipt-summary-grid { grid-template-columns:repeat(3,minmax(0,1fr)); }
          }
          @container (min-width: 920px) {
            .receipt-summary-grid { grid-template-columns: .85fr repeat(6,minmax(0,1fr)); }
            .receipt-summary-count { grid-column:auto; }
          }
        `}</style>
        <div className="receipt-summary-grid bg-border" dir={isAR?"rtl":"ltr"}>
          <div role="button" tabIndex={0} onClick={() => setStatusFilter("")}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  event.currentTarget.click();
                }
              }}
              className="cursor-pointer hover:bg-muted/50 focus-visible:outline focus-visible:-outline-offset-2 receipt-summary-count flex flex-col items-center justify-center gap-1.5 bg-card px-2 py-3">
            <span className="flex items-center justify-center gap-1.5 text-xs font-medium text-muted-foreground">
              <ReceiptText className="h-4 w-4 text-primary" />{t("receiptCount")}
            </span>
            <strong className="receipt-summary-value tabular-nums text-foreground">{filtered.length}</strong>
          </div>
          {receiptStatusTotals.map(({status,label,color,dot,count,total})=>(
            <div key={status} className="flex min-w-0 flex-col items-center justify-center gap-1.5 bg-card px-1.5 py-3 text-center cursor-pointer hover:bg-muted/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary aria-pressed:ring-2 aria-pressed:ring-inset aria-pressed:ring-primary aria-pressed:bg-primary/5"
              data-ledger-filter-card="status"
              role="button" tabIndex={0}
              aria-pressed={statusFilter === status}
              onClick={() => setStatusFilter(statusFilter === status ? "" : status)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  if (!event.repeat) event.currentTarget.click();
                }
              }}>
              <div className="flex items-center justify-center gap-1.5 text-xs font-medium text-muted-foreground">
                <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${dot}`}/>
                <span>{label}</span>
                <span className="rounded-md bg-muted px-1.5 text-[11px] font-semibold tabular-nums">{count}</span>
              </div>
              <strong className={`receipt-summary-value max-w-full tabular-nums ${color}`}>
                {showAmounts ? formatCurrency(total,undefined,lang) : hidden}
              </strong>
            </div>
          ))}
        </div>
      </motion.div>

      {unallocated && (
        <div className="flex items-center gap-3">
          <button type="button" onClick={() => setUnallocated(false)} className="rounded-full bg-primary/10 px-3 py-1 text-xs font-medium text-primary">
            {tr("الرصيد غير الموزّع", "Unallocated credit")} ×
          </button>
          {wallet.isPending && <span role="status">{tr("جارٍ التحميل", "Loading")}</span>}
          {wallet.isError && <span role="alert" className="text-destructive">{tr("تعذّر تحميل الرصيد", "Could not load credit")}</span>}
        </div>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-[minmax(200px,1fr)_140px_140px_150px_130px] gap-3">
        <div className="relative">
          <Search className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground w-4 h-4" />
          <Input
            placeholder={t("searchReceiptPlaceholder")}
            className="h-10 pr-9"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <Input className="h-10" type="date" {...dateInputProps(lang)} value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
        <Input className="h-10" type="date" {...dateInputProps(lang)} value={toDate} onChange={(e) => setToDate(e.target.value)} />
        <MultiFilter value={paymentMethodFilter} onChange={setPaymentMethodFilter}
              className="h-10 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]" label={t("paymentMethod")}
              options={[{ value: "cash", label: t("cash") }, { value: "transfer", label: t("transfer") }, { value: "check", label: t("check") }]} />
        <MultiFilter value={statusFilter} onChange={setStatusFilter}
              className="h-10 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]" label={tr("كل الحالات", "All statuses")}
              options={[...["held","pending","returned"].map(value=>({value,label:receiptStatusLabel[value]})),{ value: "issued", label: receiptStatusLabel.issued }, { value: "draft", label: receiptStatusLabel.draft }, { value: "cancelled", label: receiptStatusLabel.cancelled }]} />
      </div>

      {isLoading ? (
        <div className="space-y-3">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="h-16 rounded-xl bg-muted animate-pulse" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="text-center py-16 text-muted-foreground">
          <ReceiptText className="w-12 h-12 mx-auto mb-3 opacity-30" />
          <p className="text-lg font-medium">{t("noReceipts")}</p>
          <p className="text-sm mt-1">{t("noReceiptsDesc")}</p>
        </div>
      ) : (
        <div className="bg-card rounded-2xl border border-border overflow-hidden">
          <ResizableScrollArea storageKey="receipts-index" maxHeight={490}>
            <table ref={bindTableRef} className="w-full table-fixed text-sm [&_th]:text-center [&_td]:text-center [&_th]:align-middle [&_td]:align-middle [&_th]:whitespace-nowrap [&_th]:px-3 [&_td]:px-3 [&_td]:overflow-hidden [&_td]:text-ellipsis">
              <colgroup>
                <RowNumberCol />
                {columnWidths.map((width, index) => (
                  <col key={index} style={{ width: tableWidth > 32 ? `${(tableWidth - 32) * width / 100}px` : `${width}%` }} />
                ))}
              </colgroup>
              <thead className="sticky top-0 z-10">
                <tr className="border-b border-border bg-muted/40">
                  <RowNumberHead />
                  <th className="relative text-center px-4 py-3 font-semibold text-muted-foreground">
                    {tr("رقم السند", "Receipt No")}
                  {columnHandle(0)}</th>
                  <th className="relative text-center px-4 py-3 font-semibold text-muted-foreground">
                    <div className="relative min-w-0">
                      <select
                        value={partyColumn}
                        onChange={(event) => setPartyColumn(event.target.value === "importerExporter" ? "importerExporter" : "client")}
                        aria-label={tr("عرض العميل أو المستورد/المصدر", "Show client or importer/exporter")}
                        dir={isAR ? "rtl" : "ltr"}
                        className="w-full min-w-0 cursor-pointer appearance-none rounded border-0 bg-transparent py-1 ps-1 pe-4 text-center text-xs font-semibold text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                      >
                        <option className="bg-background text-foreground" value="client">{tr("العميل", "Client")}</option>
                        <option className="bg-background text-foreground" value="importerExporter">{tr("المستورد/المصدر", "Importer/Exporter")}</option>
                      </select>
                      <ChevronDown className="pointer-events-none absolute end-0 top-1/2 h-3 w-3 -translate-y-1/2" />
                    </div>
                  {columnHandle(1)}</th>
                  <th className="relative text-center px-4 py-3 font-semibold text-muted-foreground">
                    {tr("الفاتورة", "Invoice")}
                  {columnHandle(2)}</th>
                  <th className="relative text-center px-4 py-3 font-semibold text-muted-foreground">
                    {tr("المبلغ", "Amount")}
                  {columnHandle(3)}</th>
                  <th className="relative text-center px-4 py-3 font-semibold text-muted-foreground">
                    {tr("طريقة الدفع", "Payment Method")}
                  {columnHandle(4)}</th>
                  <th className="relative text-center px-4 py-3 font-semibold text-muted-foreground">
                    {tr("حالة السند", "Receipt status")}
                  {columnHandle(5)}</th>
                  <th className="relative text-center px-4 py-3 font-semibold text-muted-foreground">
                    {tr("المستلم", "Received By")}
                  {columnHandle(6)}</th>
                  <th className="relative text-center px-4 py-3 font-semibold text-muted-foreground">
                    {tr("التاريخ", "Date")}
                  {columnHandle(7)}</th>
                  <th className="relative text-center px-4 py-3 font-semibold text-muted-foreground">
                    {tr("الإجراءات", "Actions")}
                  {columnHandle(8)}</th>
                </tr>
              </thead>

              <tbody>
                {filtered.map((receipt, i) => (
                  <motion.tr
                    key={receipt.id}
                    initial={{ opacity: 0, x: 10 }}
                    animate={{ opacity: 1, x: 0 }}
                    transition={{ delay: i * 0.04 }}
                    className="border-b border-border/50 last:border-0 hover:bg-muted/30 transition-colors"
                  >
                    <RowNumberCell value={i + 1} />
                    <td className="px-4 py-3">
                      <Link
                        href={`/receipts/${receipt.id}/edit`}
                        className="font-mono font-semibold text-primary hover:underline cursor-pointer"
                      >
                        {receipt.receiptNumber}
                      </Link>
                    </td>

                    <td className="px-4 py-3 font-medium">
                      {getPartyName(receipt)}
                    </td>

                    <td className="px-4 py-3 text-muted-foreground">
                      {receipt.invoiceNumber ? (
                        <span className="font-mono text-xs bg-muted px-2 py-1 rounded">
                          {receipt.invoiceNumber}
                        </span>
                      ) : (
                        renderAllocatedInvoices(receiptAllocations(receipt))
                      )}
                    </td>

                    <td className="px-4 py-3 font-bold text-green-700">
                      {showAmounts ? formatCurrency(displayAmount(receipt), undefined, lang) : hidden}
                    </td>

                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium ${
                          PAYMENT_METHOD_COLORS[receipt.paymentMethod]
                        }`}
                      >
                        {PAYMENT_METHOD_ICONS[receipt.paymentMethod]}
                        {paymentMethodLabel[receipt.paymentMethod] ?? receipt.paymentMethod}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold ${
                          receiptStatusClass[voucherState(receipt)] || receiptStatusClass.draft
                        }`}
                      >
                        {receiptStatusLabel[voucherState(receipt)] || receiptStatusLabel.draft}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-center">
                      <span className="px-2 py-1 rounded bg-blue-50 text-blue-700 text-xs font-semibold">
                        {(receipt as any).receivedByName || "—"}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      <bdi dir={dateDirection(lang)}>{formatDate((receipt as any).receiptDate || (receipt as any).receivedAt, lang)}</bdi>
                    </td>

                    <td className="px-4 py-3">
                      <div className="flex items-center justify-center gap-2 whitespace-nowrap">
                        <Button
                          type="button"
                          onClick={() => {
                            void openPrintPreview(`#/receipts/${receipt.id}/print?party=${partyColumn}`);
                          }}
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 shrink-0 text-violet-600 dark:text-violet-400 bg-violet-50 dark:bg-violet-950/30 hover:bg-violet-100 dark:hover:bg-violet-900/40 hover:text-violet-700 dark:hover:text-violet-300"
                          title={t("print")}
                          aria-label={t("print")}
                        >
                          <Printer className="w-4 h-4" />
                        </Button>

                        {!isClient && can("canEditReceipts") && (
                          <Link href={`/receipts/${receipt.id}/edit`}>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 shrink-0 text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-950/30 hover:bg-blue-100 dark:hover:bg-blue-900/40 hover:text-blue-700 dark:hover:text-blue-300"
                              title={t("edit")}
                              aria-label={t("edit")}
                            >
                              <Pencil className="w-4 h-4" />
                            </Button>
                          </Link>
                        )}

                        {!isClient && can("canDeleteReceipts") && (
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={t("delete")} className="h-8 w-8 shrink-0 text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/30 hover:bg-rose-100 dark:hover:bg-rose-900/40 hover:text-rose-700 dark:hover:text-rose-300"
                            onClick={() => setDeleteId(receipt.id)}
                            title={t("delete")}
                          >
                            <Trash2 className="w-4 h-4" />
                          </Button>
                        )}
                      </div>
                    </td>
                  </motion.tr>
                ))}
              </tbody>
            </table>
          </ResizableScrollArea>
        </div>
      )}

      <AlertDialog open={deleteId !== null} onOpenChange={(open) => {
        if (!open && !deleteReceiptMutation.isPending) setDeleteId(null);
      }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("deleteReceiptTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{tr("سيتم تحويل سند القبض إلى ملغى ثم نقله إلى سلة المحذوفات وإلغاء أثره في التحصيل. هل تريد المتابعة؟", "This receipt will be cancelled and moved to trash, removing its collection effect. Continue?")}</AlertDialogDescription>
          </AlertDialogHeader>

          {deleteAllocations.length > 0 && (
            <div className="max-h-48 overflow-y-auto rounded border p-3 text-sm">
              <p className="mb-2 font-medium">{tr("رصيد الفواتير بعد عكس التوزيع", "Invoice balances after reversal")}</p>
              <ul className="space-y-1">
                {deleteAllocations.map((allocation) => (
                  <li key={allocation.invoiceId} className="flex justify-between gap-2">
                    <bdi className="font-mono">{allocation.invoiceNumber}</bdi>
                    <span>{showAmounts ? formatCurrency(allocation.remainingAfterReversal, undefined, lang) : hidden}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <AlertDialogFooter className="flex-row-reverse gap-2">
            <AlertDialogCancel disabled={deleteReceiptMutation.isPending}>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleteReceiptMutation.isPending}
              onClick={(event) => {
                event.preventDefault();
                void handleDelete();
              }}
              className="bg-destructive hover:bg-destructive/90"
            >
              {deleteAllocations.length
                ? tr("عكس التوزيع ونقل إلى السلة", "Reverse allocation and move to trash")
                : t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
