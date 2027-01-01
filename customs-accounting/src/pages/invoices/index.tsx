import { useCheques } from "@/pages/receipts/cheques";
import { InvoiceCostWarning } from "@/components/InvoiceCostWarning";
import { MultiFilter } from "@/components/MultiFilter";
import { matchesFilter, nameSeparator } from "@/lib/multi-filter";
import { useSessionTableFilter } from "@/lib/session-table-filters";
import { openPrintPreview } from "@/lib/open-print-preview";
import { TableExport, type ExportColumn } from "@/components/table-export";
import { receiptPartyName } from "@/lib/receipt-party";
import { invoicePrintRestriction } from "@/lib/invoice-print-restriction";
import { RowNumberHead, RowNumberCell, RowNumberCol, useNumberedTableLayout } from "@/components/layout/TableRowNumber";
import { lookupReceiptPath } from "@/lib/invoice-receipt-link";
import { describeDatePeriod } from "@/lib/date-period-description";
import ResizableScrollArea from "@/components/layout/ResizableScrollArea";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useParams, useSearch } from "wouter";
import { motion } from "framer-motion";
import { useListInvoices, useDeleteInvoice, getListReceiptsQueryKey, getListInvoicesQueryKey, getGetInvoiceQueryKey, useGetInvoice } from "@workspace/api-client-react";
import { formatCurrency, formatDate, dateInputProps, dateDirection } from "@/lib/utils";
import { ReceiptText, Plus, Search, Copy, Trash2, Printer, FileText, Send, CheckCircle2, XCircle, Eye, EyeOff, Filter, ChevronDown, ChevronUp, X } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/lib/auth-context";
import { useLanguage } from "@/lib/language-context";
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

const getInvoiceSalesman = (i: any) =>
  i.salesmanName ||
  i.representativeName ||
  i.delegateName ||
  i.createdByName ||
  i.createdByDisplayName ||
  i.userDisplayName ||
  i.username ||
  "";

function getDeclarationBaseNumber(value: string | null | undefined) {
  return String(value ?? "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .trim()
    .slice(0, 14);
}

function invoiceCalendarDay(now = new Date()) {
  return now.toLocaleDateString("sv-SE", { timeZone: "Asia/Qatar" });
}

function dueDateColor(due: string, day: string) {
  return due.slice(0, 10) < day
    ? "text-red-700 dark:text-red-400"
    : "text-green-700 dark:text-green-400";
}

export default function InvoicesList() {
  const [dueToday, setDueToday] = useState(() => invoiceCalendarDay());
  useEffect(() => {
    let timer: number;
    function refreshDay() {
      window.clearTimeout(timer);
      const day = invoiceCalendarDay();
      setDueToday(day);
      const midnight = Date.parse(day + "T00:00:00+03:00") + 86400000;
      timer = window.setTimeout(refreshDay, Math.max(1000, midnight - Date.now() + 100));
    }
    refreshDay();
    window.addEventListener("focus", refreshDay);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", refreshDay);
    };
  }, []);
  const { user, can } = useAuth();
  const {data:cheques}=useCheques();
  const openChequesByInvoice = useMemo(() => {
    const index = new Map<number, NonNullable<typeof cheques>>();
    for (const cheque of cheques ?? []) {
      if (cheque.state !== "held" && cheque.state !== "pending") continue;
      // Multiple allocations of one cheque still produce one link per invoice.
      const ids = new Set(cheque.lines.map(line => line.invoiceId));
      for (const id of ids) {
        const list = index.get(id);
        if (list) list.push(cheque);
        else index.set(id, [cheque]);
      }
    }
    return index;
  }, [cheques]);
  const isClient = user?.role === "client";
  const { t, lang } = useLanguage();
  const [referenceColumn, setReferenceColumn] = useState<"shipmentRef" | "billOfLading">(() => {
    try {
      return localStorage.getItem("ledger-invoices-reference-column-v1") === "billOfLading"
        ? "billOfLading" : "shipmentRef";
    } catch { return "shipmentRef"; }
  });
  useEffect(() => {
    try { localStorage.setItem("ledger-invoices-reference-column-v1", referenceColumn); } catch { /* Selection remains usable without storage. */ }
  }, [referenceColumn]);

  const [partyColumn, setPartyColumn] = useState<"client" | "importerExporter">(() => {
    try {
      return localStorage.getItem("ledger-invoices-party-column-v1") === "importerExporter"
        ? "importerExporter" : "client";
    } catch { return "client"; }
  });
  useEffect(() => {
    try { localStorage.setItem("ledger-invoices-party-column-v1", partyColumn); } catch { /* Selection remains usable without storage. */ }
  }, [partyColumn]);

  const defaultColumnWidths = [12, 16, 17, 17, 10, 8, 8, 12];
  const columnStorageKey = "ledger-invoices-column-widths-v2";
  const [columnWidths, setColumnWidths] = useState<number[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(columnStorageKey) || "null");
      if (Array.isArray(saved) && saved.length === 8 && saved.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 1) && Math.abs(saved.reduce((a, b) => a + b, 0) - 100) < 0.1) return saved;
    } catch { /* Use default widths when storage is unavailable. */ }
    return defaultColumnWidths;
  });
  const { tableRef, tableWidth, bindTableRef } = useNumberedTableLayout();
  const columnDrag = useRef<{ index: number; x: number; width: number; widths: number[]; rtl: boolean } | null>(null);
  useEffect(() => {
    try { localStorage.setItem(columnStorageKey, JSON.stringify(columnWidths)); } catch { /* Layout remains usable without storage. */ }
  }, [columnWidths]);
  const columnHandle = (index: number) => index < 7 ? (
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
  const { data: invoices = [], isLoading } = useListInvoices();
  const { data: linkedReceipts = [] } = useQuery<Array<{ id: number; invoiceId?: number | null; status?: string; deletedAt?: string | null }>>({
    queryKey: getListReceiptsQueryKey(),
    enabled: !isClient && can("canEditReceipts"),
    queryFn: async () => {
      const token = sessionStorage.getItem("auth_token");
      const response = await fetch(`${import.meta.env.VITE_API_BASE_URL}/api/receipts`, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      if (!response.ok) throw new Error("Unable to load receipt statuses");
      const data = await response.json();
      if (!Array.isArray(data)) throw new Error("Invalid receipts response");
      return data;
    },
  });
  const receiptsByInvoice = useMemo(() => {
    const result = new Map<number, (typeof linkedReceipts)[number]>();
    for (const receipt of linkedReceipts) {
      const invoiceId = Number(receipt.invoiceId);
      if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0 || receipt.deletedAt != null) continue;
      const previous = result.get(invoiceId);
      if (!previous || Number(receipt.id) > Number(previous.id)) result.set(invoiceId, receipt);
    }
    return result;
  }, [linkedReceipts]);
  const receiptActionLabel = (invoiceId: number) => {
    const status = receiptsByInvoice.get(invoiceId)?.status;
    return status === "issued" ? tr("فتح سند القبض — مقبوض", "Open receipt — Received")
      : status === "cancelled" ? tr("فتح سند القبض — ملغى", "Open receipt — Cancelled")
      : status === "draft" ? tr("فتح سند القبض — مسودة", "Open receipt — Draft")
      : tr("سند قبض", "Receipt");
  };


  const invoiceStatusLabel: Record<string, string> = {
    draft: tr("مسودة", "Draft"),
    issued: tr("صادرة", "Issued"),
    paid: tr("مدفوعة", "Paid"),
    cancelled: tr("ملغاة", "Cancelled"),
  };
  const invoiceStatusClass: Record<string, string> = {
    draft: "bg-amber-500/10 text-amber-600 border-amber-500/30",
    issued: "bg-blue-500/10 text-blue-600 border-blue-500/30",
    paid: "bg-emerald-500/10 text-emerald-400 border-emerald-500/30",
    cancelled: "bg-rose-500/10 text-rose-600 border-rose-500/30",
  };

  const formatLocalDate = (date: Date) => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  };

  const now = new Date();
  const params = new URLSearchParams(useSearch());
  const { filter } = useParams<{ filter?: string }>();
  const showOverdue = filter === "overdue" || params.get("overdue") === "1";
  const showPartial = filter === "partial";
  const showOutstanding = filter === "outstanding";
  const showAll = filter === "all";
  const fromDashboard = showOverdue || showPartial || showOutstanding || showAll;
  const firstDayOfMonth = formatLocalDate(new Date(now.getFullYear(), now.getMonth(), 1));
  const today = formatLocalDate(now);

  const filtersStorageKey = `ledger:invoice-filters:${user?.id ?? "guest"}`;
  const [search, setSearch] = useSessionTableFilter(fromDashboard ? `invoices:${filter ?? "overdue"}` : "invoices:list", "search", "");
  const [fromDate, setFromDate] = useSessionTableFilter(fromDashboard ? `invoices:${filter ?? "overdue"}` : "invoices:list", "fromDate", "");
  const [toDate, setToDate] = useSessionTableFilter(fromDashboard ? `invoices:${filter ?? "overdue"}` : "invoices:list", "toDate", "");
  const [partiallyPaid, setPartiallyPaid] = useSessionTableFilter(fromDashboard ? `invoices:${filter ?? "overdue"}` : "invoices:list", "partiallyPaid", showPartial);
  const [outstanding, setOutstanding] = useSessionTableFilter(fromDashboard ? `invoices:${filter ?? "overdue"}` : "invoices:list", "outstanding", showOutstanding);
  const [hasCredit, setHasCredit] = useSessionTableFilter(fromDashboard ? `invoices:${filter ?? "overdue"}` : "invoices:list", "hasCredit", false);
  const [overdue, setOverdue] = useSessionTableFilter(fromDashboard ? `invoices:${filter ?? "overdue"}` : "invoices:list", "overdue", showOverdue);
  const [statusFilter, setStatusFilter] = useSessionTableFilter(fromDashboard ? `invoices:${filter ?? "overdue"}` : "invoices:list", "statusFilter", showAll ? "" : fromDashboard ? "issued" : "due-and-drafts");
  const dueAndDrafts = statusFilter === "due-and-drafts";
  const paymentFiltersActive = partiallyPaid || hasCredit || overdue || outstanding || dueAndDrafts;
  function choosePaymentFilter(checked: boolean, update: (value: boolean) => void) {
    if (checked) {
      setFromDate("");
      setToDate("");
      if (dueAndDrafts) setStatusFilter("");
    }
    update(checked);
  }
  function chooseDueAndDrafts(checked: boolean) {
    if (checked) {
      setFromDate("");
      setToDate("");
      setPartiallyPaid(false);
      setHasCredit(false);
      setOverdue(false);
      setOutstanding(false);
    }
    setStatusFilter(checked ? "due-and-drafts" : "");
  }
  const paymentFilter = useQuery({
    queryKey: [...getListInvoicesQueryKey(), "payment-filter", partiallyPaid, hasCredit, overdue, outstanding, dueAndDrafts, user?.id],
    enabled: paymentFiltersActive,
    refetchOnMount: "always",
    queryFn: async ({ signal }): Promise<number[]> => {
      const params = new URLSearchParams({ paymentFilterIds: "1" });
      if (partiallyPaid) params.set("partiallyPaid", "1");
      if (overdue) params.set("overdue", "1");
      if (outstanding || dueAndDrafts) params.set("outstanding", "1");
      if (hasCredit) params.set("hasCredit", "1");
      const token = sessionStorage.getItem("auth_token");
      const response = await fetch(`${import.meta.env.VITE_API_BASE_URL}/api/invoices?${params}`, {
        signal, headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error("Could not filter invoices");
      return response.json();
    },
  });
  const paymentFilterIds = useMemo(() => new Set(paymentFilter.data ?? []), [paymentFilter.data]);

  const [salesmanFilter, setSalesmanFilter] = useSessionTableFilter(fromDashboard ? `invoices:${filter ?? "overdue"}` : "invoices:list", "salesmanFilter", "");
  const [portFilter, setPortFilter] = useSessionTableFilter(fromDashboard ? `invoices:${filter ?? "overdue"}` : "invoices:list", "portFilter", "");
  const [filtersOpen, setFiltersOpen] = useSessionTableFilter(fromDashboard ? `invoices:${filter ?? "overdue"}` : "invoices:list", "filtersOpen", fromDashboard && !showAll);
  const activeFilterCount = [
    search, fromDate, toDate, statusFilter, salesmanFilter, portFilter, partiallyPaid, hasCredit, overdue, outstanding,
  ].filter(Boolean).length;

  const clearFilters = () => {
    setPartiallyPaid(false);
    setOutstanding(false);
    setHasCredit(false);
    setOverdue(false);
    setSearch("");
    setFromDate(firstDayOfMonth);
    setToDate(today);
    setStatusFilter("");
    setSalesmanFilter("");
    setPortFilter("");
  };

  const [showAmounts, setShowAmounts] = useState(false);
  const { data: paymentSummaries, isError: balancesFailed, isFetching: refreshingBalances } = useQuery({
    queryKey: [...getListInvoicesQueryKey(), "payment-summaries", user?.id],
    enabled: showAmounts,
    queryFn: async ({ signal }): Promise<Array<{ id: number; lastPaymentDate: string | null; remaining: number; partiallyPaid: boolean }>> => {
      const token = sessionStorage.getItem("auth_token");
      const response = await fetch(`${import.meta.env.VITE_API_BASE_URL}/api/invoices?paymentSummaries=1`, {
        signal, headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error("Could not load payment summaries");
      return response.json();
    },
  });
  const paymentsByInvoice = useMemo(() => new Map(paymentSummaries?.map((payment) => [payment.id, payment])), [paymentSummaries]);

  const hiddenAmount = <span className="inline-block min-w-[96px] tracking-widest opacity-35 font-mono text-end">••••••</span>;

  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [, setLocation] = useLocation();
  const [receiptLookupId, setReceiptLookupId] = useState<number | null>(null);
  const openReceipt = async (invoiceId: number) => {
    if (receiptLookupId !== null) return;
    setReceiptLookupId(invoiceId);
    try {
      const destination=await lookupReceiptPath(invoiceId, import.meta.env.VITE_API_BASE_URL || "", sessionStorage.getItem("auth_token"), fetch, isAR, ()=>{
        void queryClient.invalidateQueries();
      });
      if(destination)setLocation(destination);
    } catch {
      toast({ title: tr("تعذر فتح سند القبض", "Unable to open receipt"), variant: "destructive" });
    } finally {
      setReceiptLookupId(null);
    }
  };
  const [copyId, setCopyId] = useState<number | null>(null);

  const { data: invoiceToCopy } = useGetInvoice(copyId || 0, {
    query: { queryKey: getGetInvoiceQueryKey(copyId || 0), enabled: copyId !== null },
  });

  useEffect(() => {
    if (!invoiceToCopy) return;

    const copySource: typeof invoiceToCopy & {
      advancePayment?: number | null;
      importerExporterName?: string | null;
    } = invoiceToCopy;

    sessionStorage.setItem(
      "copy_invoice",
      JSON.stringify({
        clientId: invoiceToCopy.clientId,
        taxRate: invoiceToCopy.taxRate,
        advancePayment: copySource.advancePayment ?? 0,
        importerExporterName: copySource.importerExporterName ?? "",
        portOfEntry: invoiceToCopy.portOfEntry ?? "",
        shipmentRef: invoiceToCopy.shipmentRef ?? "",
        billOfLading: invoiceToCopy.billOfLading ?? "",
        packageCount: invoiceToCopy.packageCount ?? undefined,
        shipmentWeight: invoiceToCopy.shipmentWeight ?? undefined,
        notes: "",
        status: invoiceToCopy.status,
        issueDate: formatLocalDate(new Date()),
        dueDate: "",
        items: invoiceToCopy.items?.map((i: any) => ({
          description: i.description,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
        })),
      })
    );

    setCopyId(null);
    setLocation("/invoices/new");
  }, [invoiceToCopy, setLocation]);

  const salesmanOptions = isClient
    ? [user?.displayName || user?.displayNameAr || user?.displayNameEn || user?.username].filter(Boolean)
    : [
        ...new Set(
          invoices
            .map((i: any) => getInvoiceSalesman(i))
            .filter(Boolean)
        ),
      ];

  const portOptions = [
    ...new Set(
      invoices
        .map((i: any) => i.portOfEntry)
        .filter(Boolean)
    ),
  ];

  const deferredSearch = useDeferredValue(search);
  const q = deferredSearch.trim().toLowerCase();

  const filtered = useMemo(() => {
    const searchBase = getDeclarationBaseNumber(q);
    const matches = invoices.filter((i: (typeof invoices)[number] & { importerExporterName?: string | null }) => {
      const issueDate = String(i.issueDate || "").slice(0, 10);

      const shipmentBase = getDeclarationBaseNumber(i.shipmentRef);

      const matchesSearch =
        i.invoiceNumber?.toLowerCase().includes(q) ||
        i.clientName?.toLowerCase().includes(q) ||
        String(i.importerExporterName ?? "").toLowerCase().includes(q) ||
        (i.shipmentRef && i.shipmentRef.toLowerCase().includes(q)) ||
        (searchBase && shipmentBase && shipmentBase.startsWith(searchBase)) ||
        (i.billOfLading && i.billOfLading.toLowerCase().includes(q));

      const matchesFrom = !fromDate || issueDate >= fromDate;
      const matchesTo = !toDate || issueDate <= toDate;
      const matchesStatus = dueAndDrafts ? (i.status === "draft" || i.status === "issued") : matchesFilter(statusFilter, i.status);
      const matchesSalesman = matchesFilter(salesmanFilter, getInvoiceSalesman(i), nameSeparator);
      const matchesPort = matchesFilter(portFilter, i.portOfEntry, nameSeparator);

      return (!paymentFiltersActive || (dueAndDrafts && i.status === "draft") || paymentFilterIds.has(i.id)) && matchesSearch && matchesFrom && matchesTo && matchesStatus && matchesSalesman && matchesPort;
    });

    if (overdue) {
      matches.sort((a, b) => String(a.dueDate ?? "").localeCompare(String(b.dueDate ?? "")));
    }
    return matches;
  }, [invoices, q, fromDate, toDate, statusFilter, salesmanFilter, portFilter, paymentFiltersActive, paymentFilterIds, overdue, dueAndDrafts]);

  const invoiceStatusStats = [
    {
      status: "draft",
      label: t("draft"),
      icon: FileText,
      iconClassName: "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
    },
    {
      status: "issued",
      label: t("issued"),
      icon: Send,
      iconClassName: "bg-blue-100 text-blue-700 dark:bg-blue-950/40 dark:text-blue-300",
    },
    {
      status: "paid",
      label: t("paid"),
      icon: CheckCircle2,
      iconClassName: "bg-green-100 text-green-700 dark:bg-green-950/40 dark:text-green-300",
    },
    {
      status: "cancelled",
      label: t("cancelled"),
      icon: XCircle,
      iconClassName: "bg-red-100 text-red-700 dark:bg-red-950/40 dark:text-red-300",
    },
  ].map((item) => {
    const statusInvoices = filtered.filter((invoice: any) => invoice.status === item.status);
    // Match getOriginalInvoiceTotal in the invoices API, including legacy advances.
    let netCents = 0;
    const total = statusInvoices.reduce((sum: number, invoice: any) => {
      const gross = Number(invoice.subtotal ?? 0) + Number(invoice.taxAmount ?? 0);
      const original = gross > 0 ? gross : Number(invoice.total ?? 0) + Number(invoice.advancePayment ?? 0);
      const cents = Math.round(original * 100);
      netCents += Math.max(0, cents - Math.round(Number(invoice.advancePayment ?? 0) * 100));
      return sum + cents;
    }, 0) / 100;
    let due: number | null = item.status === "draft" || item.status === "cancelled" ? netCents / 100 : null;
    if (item.status === "issued" && showAmounts && !balancesFailed && !refreshingBalances) {
      let cents = 0;
      for (const invoice of statusInvoices) {
        const value = paymentsByInvoice.get(invoice.id)?.remaining;
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
          cents = -1;
          break;
        }
        cents += Math.round(value * 100);
      }
      if (cents >= 0) due = cents / 100;
    }

    return {
      ...item,
      count: statusInvoices.length,
      due,
      total,
    };
  });

  const queryClient = useQueryClient();
  const { toast } = useToast();

  const exportColumns: ExportColumn<NonNullable<typeof invoices>[number]>[] = [
    { id: "index", label: "#", kind: "count", width: 6, value: (_invoice, index) => index + 1 },
    { id: "invoice", label: t("invoiceNumber"), value: invoice => invoice.invoiceNumber },
    { id: referenceColumn, label: referenceColumn === "shipmentRef" ? tr("رقم البيان", "Declaration number") : tr("رقم البوليصة", "Bill of lading number"), width: 20, value: invoice => invoice[referenceColumn] },
    { id: partyColumn, label: partyColumn === "client" ? t("client") : tr("المستورد/المصدر", "Importer/Exporter"), width: 24, value: invoice => receiptPartyName(invoice, [], partyColumn) },
    { id: "notes", label: tr("الملاحظات", "Notes"), width: 28, value: invoice => invoice.notes },
    { id: "issueDate", label: t("date"), kind: "date", width: 13, value: invoice => invoice.issueDate },
    { id: "dueDate", label: t("dueDate"), kind: "date", width: 13, value: invoice => invoice.dueDate },
    { id: "status", label: t("status"), value: invoice => invoiceStatusLabel[invoice.status] || invoice.status },
    { id: "total", label: t("total"), kind: "amount", value: invoice => Number(invoice.total) || 0 },
  ];
  const exportFilters = [
    describeDatePeriod(fromDate, toDate, lang),
    deferredSearch && `${tr("بحث", "Search")}: ${deferredSearch}`,
    dueAndDrafts ? tr("الافتراضي", "Default") : statusFilter && statusFilter.split(",").map(key => invoiceStatusLabel[key] || key).join(isAR ? "، " : ", "),
    salesmanFilter && `${tr("المندوب", "Salesman")}: ${salesmanFilter.split(nameSeparator).join(lang === "ar" ? "، " : ", ")}`,
    portFilter && `${tr("منفذ الدخول", "Port of Entry")}: ${portFilter.split(nameSeparator).join(lang === "ar" ? "، " : ", ")}`,
    partiallyPaid ? tr("المسدّدة جزئيًا", "Partially paid") : "",
    hasCredit ? tr("يوجد رصيد للعميل", "Customer has credit") : "",
    overdue ? tr("الفواتير المتأخرة", "Overdue invoices") : "",
    outstanding ? tr("عليها مبلغ متبقٍ", "Outstanding balance") : "",
  ];

  const deleteInvoice = useDeleteInvoice({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries();
        toast({ title: t("invoices") + " - " + t("delete") });
      },
    },
  });

  return (
    <motion.div initial={window.electronAPI ? false : { opacity: 0, y: 10 }} animate={window.electronAPI ? undefined : { opacity: 1, y: 0 }} className="space-y-5">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1 className="text-2xl font-bold text-foreground">{t("invoices")}</h1>
          <p className="text-muted-foreground text-sm mt-0.5">{lang === "ar" ? "عرض الفواتير ومتابعة حالتها" : "Invoices and their status"} {describeDatePeriod(fromDate, toDate, lang)}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <TableExport storageKey="invoices" title={t("invoices")} filters={exportFilters}
            rows={filtered} columns={exportColumns} lang={lang} fromDate={fromDate} toDate={toDate} showAmounts={showAmounts} />
          <button data-ledger-action="amount"
            onClick={() => setShowAmounts((value) => !value)}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium transition-all ${showAmounts ? "bg-white/90 dark:bg-white/10 border-border text-slate-700 dark:text-white hover:bg-white dark:hover:bg-white/20" : "bg-amber-100 dark:bg-white/10 border-amber-200 dark:border-border text-amber-800 dark:text-white hover:bg-amber-200 dark:hover:bg-white/20"}`}
          >
            {showAmounts ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            {showAmounts ? tr("إخفاء الأرقام", "Hide numbers") : tr("إظهار الأرقام", "Show numbers")}
          </button>

          {!isClient && (
            <Link href="/invoices/new">
              <button className="bg-primary hover:bg-primary/90 text-primary-foreground px-4 py-2.5 rounded-xl font-medium shadow-lg shadow-primary/25 hover:shadow-xl hover:-translate-y-0.5 transition-all flex items-center gap-2 text-sm">
                <Plus className="w-4 h-4" />
                {t("createInvoiceBtn")}
              </button>
            </Link>
          )}
        </div>
      </div>

      <div data-ledger-grid="invoice" className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {invoiceStatusStats.map((stat) => {
          const Icon = stat.icon;

          return (
            <motion.div data-ledger-tile="invoice" data-ledger-tone={stat.status==="paid"?"green":stat.status==="cancelled"?"red":stat.status==="draft"?"slate":"blue"}
              key={stat.status}
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              dir={lang === "ar" ? "rtl" : "ltr"}
              className="bg-card rounded-2xl border border-border min-w-0 cursor-pointer hover:bg-muted/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary aria-pressed:ring-2 aria-pressed:ring-inset aria-pressed:ring-primary aria-pressed:bg-primary/5"
              data-ledger-filter-card="status"
              role="button" tabIndex={0}
              aria-pressed={statusFilter === stat.status}
              onClick={() => setStatusFilter(statusFilter === stat.status ? "" : stat.status)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  if (!event.repeat) event.currentTarget.click();
                }
              }}
              style={{display:"grid", gridTemplateColumns:"auto minmax(0,1fr)", alignItems:"center", gap:12, padding:"14px 16px"}}
            >
              <div style={{display:"flex",alignItems:"center",gap:10}}>
                <div className={`${stat.iconClassName} rounded-xl`} style={{padding:9}}>
                  <Icon className="w-5 h-5" />
                </div>
                <div className="text-start">
                  <p className="text-sm text-muted-foreground">{stat.label}</p>
                  <p className="text-xl font-bold text-foreground">{stat.count}</p>
                </div>
              </div>
              <div className="text-sm tabular-nums" style={{
                display:"grid",justifySelf:"end",maxWidth:"100%",minWidth:0,
                gridTemplateColumns:"minmax(0,auto) minmax(0,auto)",alignItems:"center",
                columnGap:12,rowGap:6,overflowWrap:"anywhere",lineHeight:1.45
              }}>
                <span className="text-muted-foreground">{t("total")}</span>
                <bdi dir="ltr" style={{textAlign:lang==="ar"?"left":"right"}} className="font-semibold text-foreground">
                  {showAmounts ? formatCurrency(stat.total, undefined, lang) : "••••••"}
                </bdi>
                {stat.status !== "paid" && <>
                  <span className="text-muted-foreground">{stat.status === "issued" ? tr("المستحق", "Balance due")
                    : stat.status === "draft" ? tr("المتبقي المتوقع", "Estimated balance")
                    : tr("الصافي الملغى", "Cancelled net")}</span>
                  <bdi dir="auto" style={{textAlign:lang==="ar"?"left":"right"}} className={`font-bold ${stat.status !== "issued" || !showAmounts || stat.due === null ? "text-muted-foreground" : stat.due > 0 ? "text-amber-700 dark:text-amber-300" : "text-emerald-700 dark:text-emerald-300"}`}>
                    {!showAmounts ? "••••••"
                      : stat.due !== null ? formatCurrency(stat.due, undefined, lang)
                      : refreshingBalances ? "…" : tr("غير متاح", "Unavailable")}
                  </bdi>
                </>}
              </div>
            </motion.div>
          );
        })}
      </div>

      <div className="bg-card rounded-lg border border-border shadow-sm overflow-hidden">
        <div dir={lang === "ar" ? "rtl" : "ltr"} data-ledger-compact-invoice-filters className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2 border-b border-border/50">
          <button
            type="button"
            onClick={() => setFiltersOpen(value => !value)}
            aria-expanded={filtersOpen}
            aria-controls="invoice-search-filters"
            className="flex items-center gap-2 text-sm font-semibold text-foreground hover:text-primary transition-colors"
          >
            <Filter className="h-4 w-4 text-primary" />
            <span>{tr("البحث", "Search")}</span>
            {activeFilterCount > 0 && <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">{activeFilterCount}</span>}
          </button>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2"><div className="relative min-w-[220px] flex-1 sm:min-w-[280px]">
              <Search className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <input type="text" autoComplete="off" name="ledger-invoices-search"
                aria-label={lang === "ar" ? "رقم البيان أو البوليصة أو العميل أو المستورد/المصدر أو الفاتورة" : "Declaration, bill of lading, client, importer/exporter or invoice"}
                placeholder={lang === "ar" ? "البيان / البوليصة / العميل / المستورد أو المصدر / الفاتورة" : "Declaration / B/L / client / importer or exporter / invoice"}
                value={search} onChange={(e) => setSearch(e.target.value)}
                className="h-8 w-full cursor-text rounded-lg border border-border bg-muted/40 ps-3 pe-9 text-sm caret-foreground transition-none focus:border-primary focus:outline-2 focus:outline-offset-0 focus:outline-primary" />
            </div>
            {!isLoading && (
              <div className="h-8 shrink-0 px-2 rounded-lg bg-muted/50 border border-border flex items-center justify-center text-xs text-muted-foreground whitespace-nowrap tabular-nums" role="status">
                {tr(
                  `${filtered.length}/${invoices?.length ?? 0} فاتورة`,
                  `${filtered.length}/${invoices?.length ?? 0} invoices`
                )}
              </div>
            )}
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground"><span>{tr("من", "From")}</span><span className="w-[140px]"><input
              type="date" {...dateInputProps(lang)} aria-label={tr("من", "From")}
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              className="w-full px-2 py-1 bg-muted/40 border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all text-sm"
            /></span></label>
<label className="flex items-center gap-1.5 text-xs text-muted-foreground"><span>{tr("إلى", "To")}</span><span className="w-[140px]"><input
              type="date" {...dateInputProps(lang)} aria-label={tr("إلى", "To")}
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              className="w-full px-2 py-1 bg-muted/40 border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all text-sm"
            /></span></label></div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={clearFilters} className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-destructive hover:bg-destructive/10 transition-colors">
              <X className="h-3.5 w-3.5" />
              {lang === "ar" ? "إعادة الضبط" : "Reset"}
            </button>
            <button
              type="button"
              onClick={() => setFiltersOpen(value => !value)}
              aria-expanded={filtersOpen}
              aria-controls="invoice-search-filters"
              aria-label={lang === "ar" ? (filtersOpen ? "طي الفلاتر" : "فتح الفلاتر") : (filtersOpen ? "Collapse filters" : "Expand filters")}
              className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted/30 transition-colors"
            >
              {filtersOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            </button>
          </div>
        </div>
        <div
          id="invoice-search-filters"
          hidden={!filtersOpen}
          className="px-3 py-2 space-y-2"
        >
          {/* Filters row */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,0.8fr)_minmax(0,2.6fr)] gap-2 items-center">





            <MultiFilter value={salesmanFilter} onChange={setSalesmanFilter} separator={nameSeparator}
              className="w-full px-4 py-1.5 bg-muted/40 border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all text-sm" label={tr("المندوب", "Salesman")}
              options={salesmanOptions.map(item => ({ value: String(item), label: String(item) }))} />

            <MultiFilter value={portFilter} onChange={setPortFilter} separator={nameSeparator}
              className="w-full px-4 py-1.5 bg-muted/40 border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all text-sm" label={tr("منفذ الدخول", "Port of Entry")}
              options={portOptions.map(item => ({ value: String(item), label: String(item) }))} />

            <MultiFilter value={dueAndDrafts ? "draft,issued" : statusFilter} onChange={setStatusFilter}
              className="w-full px-4 py-1.5 bg-muted/40 border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition-all text-sm" label={t("status")}
              options={[{ value: "draft", label: t("draft") }, { value: "issued", label: t("issued") }, { value: "paid", label: t("paid") }, { value: "cancelled", label: t("cancelled") }]} />
            <div className="col-span-full flex flex-wrap items-center gap-x-3 gap-y-2 lg:col-span-1">
              <label className="flex items-center gap-2 whitespace-nowrap px-1 text-sm">
                <input type="checkbox" checked={dueAndDrafts} onChange={e => chooseDueAndDrafts(e.target.checked)} />
                {tr("الافتراضي", "Default")}
              </label>
              <label className="flex items-center gap-2 whitespace-nowrap px-1 text-sm">
                <input type="checkbox" checked={partiallyPaid} onChange={(event) => choosePaymentFilter(event.target.checked, setPartiallyPaid)} />
                {tr("المسدّدة جزئيًا", "Partially paid")}
              </label>
              <label className="flex items-center gap-2 whitespace-nowrap px-1 text-sm">
                <input type="checkbox" checked={hasCredit} onChange={(event) => choosePaymentFilter(event.target.checked, setHasCredit)} />
                {tr("يوجد رصيد للعميل", "Customer has credit")}
              </label>
              <div className="flex max-w-full flex-wrap items-center gap-x-3 gap-y-2">
                <label className="flex items-center gap-2 whitespace-nowrap px-1 text-sm">
                  <input type="checkbox" checked={overdue} onChange={(event) => choosePaymentFilter(event.target.checked, setOverdue)} />
                  {tr("الفواتير المتأخرة", "Overdue invoices")}
                </label>
                <label className="flex items-center gap-2 whitespace-nowrap px-1 text-sm">
                  <input type="checkbox" checked={outstanding} onChange={(event) => choosePaymentFilter(event.target.checked, setOutstanding)} />
                  {tr("عليها مبلغ متبقٍ", "Outstanding balance")}
                </label>
              </div>
            </div>
            {paymentFiltersActive && paymentFilter.isError && (
              <p role="alert" className="col-span-full text-sm text-destructive">{tr("تعذّر تحميل فلتر الدفعات.", "Could not load payment filters.")}</p>
            )}



          </div>
        </div>

      </div>

      <div className="bg-card rounded-2xl border border-border shadow-sm overflow-hidden">
        <ResizableScrollArea storageKey="invoices-index" maxHeight={580} restoreScrollKey={`${filtersStorageKey}:scroll`} scrollReady={!isLoading}>
          <table ref={bindTableRef} className="w-full table-fixed text-sm [&_th]:text-center [&_td]:text-center [&_th]:align-middle [&_td]:align-middle [&_th]:whitespace-nowrap [&_th]:px-3 [&_td]:px-3 [&_td]:overflow-hidden [&_td]:text-ellipsis">
              <colgroup>
                <RowNumberCol />
                {columnWidths.map((width, index) => (
                  <col key={index} style={{ width: tableWidth > 32 ? `${(tableWidth - 32) * width / 100}px` : `${width}%` }} />
                ))}
              </colgroup>
            <thead className="bg-muted/40 text-muted-foreground font-medium border-b border-border/60 sticky top-0 z-10">
              <tr>
                <RowNumberHead />
                <th className="relative px-4 py-3 text-start text-xs font-semibold tracking-wide uppercase">{t("invoiceNumber")}{columnHandle(0)}</th>
                <th className="relative px-4 py-3 text-start text-xs font-semibold tracking-wide uppercase"><div className="relative min-w-0">
                  <select
                    value={referenceColumn}
                    onChange={(event) => setReferenceColumn(event.target.value === "billOfLading" ? "billOfLading" : "shipmentRef")}
                    aria-label={tr("عرض رقم البيان أو رقم البوليصة", "Show declaration or bill of lading number")}
                    dir={lang === "ar" ? "rtl" : "ltr"}
                    className="w-full min-w-0 cursor-pointer appearance-none rounded border-0 bg-transparent py-1 ps-1 pe-4 text-center text-xs font-semibold text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  >
                    <option className="bg-background text-foreground" value="shipmentRef">{tr("رقم البيان", "Declaration number")}</option>
                    <option className="bg-background text-foreground" value="billOfLading">{tr("رقم البوليصة", "Bill of lading number")}</option>
                  </select>
                  <ChevronDown className="pointer-events-none absolute end-0 top-1/2 h-3 w-3 -translate-y-1/2" />
                </div>{columnHandle(1)}</th>
                <th className="relative px-4 py-3 text-start text-xs font-semibold tracking-wide uppercase"><div className="relative min-w-0">
                  <select
                    value={partyColumn}
                    onChange={(event) => setPartyColumn(event.target.value === "importerExporter" ? "importerExporter" : "client")}
                    aria-label={tr("عرض العميل أو المستورد/المصدر", "Show client or importer/exporter")}
                    dir={lang === "ar" ? "rtl" : "ltr"}
                    className="w-full min-w-0 cursor-pointer appearance-none rounded border-0 bg-transparent py-1 ps-1 pe-4 text-center text-xs font-semibold text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  >
                    <option className="bg-background text-foreground" value="client">{t("client")}</option>
                    <option className="bg-background text-foreground" value="importerExporter">{tr("المستورد/المصدر", "Importer/Exporter")}</option>
                  </select>
                  <ChevronDown className="pointer-events-none absolute end-0 top-1/2 h-3 w-3 -translate-y-1/2" />
                </div>{columnHandle(2)}</th>
                <th className="relative px-4 py-3 text-start text-xs font-semibold tracking-wide uppercase">{tr("الملاحظات", "Notes")}{columnHandle(3)}</th>
                <th className="relative px-4 py-3 text-start text-xs font-semibold tracking-wide uppercase">{t("date")}{columnHandle(4)}</th>
                <th className="relative px-4 py-3 text-start text-xs font-semibold tracking-wide uppercase">{t("status")}{columnHandle(5)}</th>
                <th className="relative px-4 py-3 text-medium text-xs font-semibold tracking-wide uppercase">{t("total")}{columnHandle(6)}</th>
                <th className="relative px-4 py-3 text-medium text-xs font-semibold tracking-wide uppercase">{t("actions")}{columnHandle(7)}</th>
              </tr>
            </thead>

            <tbody className="divide-y divide-border/40">
              {isLoading ? (
                <tr>
                  <td colSpan={9} className="text-center py-12 text-muted-foreground animate-pulse">
                    {t("loadingInvoices")}
                  </td>
                </tr>
              ) : paymentFiltersActive && paymentFilter.isFetching && !paymentFilter.data ? (
                <tr><td colSpan={columnWidths.length + 1} className="py-6">{tr("جارٍ تحميل النتائج…", "Loading results…")}</td></tr>
              ) : filtered.length === 0 ? (
                <tr>
                  <td colSpan={9} className="text-center py-12 text-muted-foreground">
                    {t("noInvoices")}
                  </td>
                </tr>
              ) : (
                filtered.map((inv: any, idx: number) => {
                  const printRestriction = inv.status === "draft"
                    ? ""
                    : invoicePrintRestriction(inv.status, isAR);
                  const payment = showAmounts ? paymentsByInvoice.get(inv.id) : undefined;
                  const previewLabel = tr("معاينة الفاتورة", "Preview invoice");
                  return (
                  <tr key={inv.id} className={`transition-colors group hover:bg-primary/5 ${idx % 2 !== 0 ? "bg-muted/20" : ""}`}>
                    <RowNumberCell value={idx + 1} />
                    <td className="px-4 py-3">
                      {isClient ? (
                        <span className="font-mono font-bold text-primary text-sm">{inv.invoiceNumber}</span>
                      ) : (
                        <Link href={`/invoices/${inv.id}/edit?section=invoice`} className="font-mono font-bold text-primary text-sm hover:underline">
                          {inv.invoiceNumber}
                        </Link>
                      )}
                      {openChequesByInvoice.get(inv.id)?.map(c=>
                        <Link key={c.id} href="/receipts/dashboard/cheques" className="block text-xs text-amber-600">
                          {c.state==="held"?tr("شيك مستلم","Cheque held"):tr("تحت التحصيل","Pending clearance")} · CH-{c.id}
                        </Link>)}
                    </td>
                      <td className="px-4 py-3">
                        {String(inv[referenceColumn] ?? "").trim() ? (
                          <Link
                            href={`/invoices/${inv.id}/edit?section=attachments`}
                            title={tr("فتح المرفقات", "Open attachments")}
                            className="font-mono text-primary hover:underline"
                          >
                            {inv[referenceColumn]}
                          </Link>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                    <td className="px-4 py-3">
                      <span className="font-medium text-sm whitespace-normal [overflow-wrap:anywhere]" dir="auto">
                        {receiptPartyName(inv, [], partyColumn)}
                      </span>
                    </td>
                    <td className="px-4 py-3 break-words">
                      <span className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]" dir="auto" title={inv.notes || undefined}>{String(inv.notes ?? "").trim() || "—"}</span>
                    </td>

                    <td className="px-4 py-3">
                      <p className="text-sm"><bdi dir={dateDirection(lang)}>{formatDate(inv.issueDate, lang)}</bdi></p>
                      {inv.status !== "draft" && inv.dueDate && (
                        <p className={`text-xs font-medium mt-0.5 ${dueDateColor(inv.dueDate, dueToday)}`}>
                          {t("dueDate")}: <bdi dir={dateDirection(lang)}>{formatDate(inv.dueDate, lang)}</bdi>
                        </p>
                      )}
                    </td>

                    <td className="px-4 py-3">
                      <span className={`inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold ${invoiceStatusClass[inv.status] || "bg-muted/30 text-muted-foreground border-border"}`}>
                        {invoiceStatusLabel[inv.status] || inv.status}
                      </span>
                    </td>

                    <td className="px-4 py-3 text-end">
                      <span className="font-mono font-bold text-sm">{showAmounts ? formatCurrency(inv.total, undefined, lang) : hiddenAmount}</span>
                      {payment && inv.status !== "cancelled" && payment.partiallyPaid && (
                        <div className="text-xs leading-tight text-muted-foreground">
                          {payment.partiallyPaid && <div>{tr("المتبقي", "Due")} · <bdi>{formatCurrency(payment.remaining, undefined, lang)}</bdi></div>}
                        </div>
                      )}
                    </td>

                    <td className="px-4 py-3 text-end">
                      <div className="flex items-center justify-center gap-2 whitespace-nowrap">
                        {inv.status !== "draft" && (
                        <button
                          onClick={() => {
                            if (inv.status === "cancelled") return;
                            void openPrintPreview(`#/invoices/${inv.id}/receipt`);
                          }}
                          className="p-1.5 text-violet-600 dark:text-violet-400 bg-violet-50 dark:bg-violet-950/30 hover:bg-violet-100 dark:hover:bg-violet-900/40 rounded-lg transition-colors"
                          title={printRestriction ? `${previewLabel} — ${printRestriction}` : t("print")}
                          aria-label={printRestriction ? previewLabel : t("print")}
                          disabled={inv.status === "cancelled"}
                          type="button"
                        >
                          {printRestriction ? <Eye className="w-3.5 h-3.5" /> : <Printer className="w-3.5 h-3.5" />}
                        </button>
                        )}

                        <button
                          onClick={() => setCopyId(inv.id)}
                          className={`${isClient ? "hidden" : ""} p-1.5 text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/30 hover:bg-amber-100 dark:hover:bg-amber-900/40 rounded-lg transition-colors`}
                          title={t("copy")}
                        >
                          <Copy className="w-3.5 h-3.5" />
                        </button>

                        {!isClient && can("canEditInvoices") && inv.status === "draft" && (
                          <button type="button"
                            onClick={() => setLocation(`/invoices/${inv.id}/edit`)}
                            className="p-1.5 text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-950/30 hover:bg-blue-100 dark:hover:bg-blue-900/40 rounded-lg transition-colors"
                            title={tr("مراجعة وإصدار الفاتورة", "Review and issue invoice")}
                            aria-label={tr("مراجعة وإصدار الفاتورة", "Review and issue invoice")}>
                            <Send className="w-3.5 h-3.5" />
                          </button>
                        )}

                        {!isClient && can("canEditReceipts") && inv.status !== "cancelled" && (
                          <button type="button" onClick={() => void openReceipt(inv.id)}
                            disabled={receiptLookupId !== null}
                            className={`p-1.5 rounded-lg transition-colors disabled:opacity-50 ${receiptsByInvoice.get(inv.id)?.status === "issued" ? "text-emerald-500 hover:bg-emerald-500/10" : receiptsByInvoice.get(inv.id)?.status === "cancelled" ? "text-rose-600 hover:bg-rose-500/10" : "text-muted-foreground hover:bg-muted/50"}`}
                            title={receiptActionLabel(inv.id)}
                            aria-label={receiptActionLabel(inv.id)}>
                            {receiptsByInvoice.get(inv.id)?.status === "issued"
                              ? <CheckCircle2 className="w-3.5 h-3.5" />
                              : receiptsByInvoice.get(inv.id)?.status === "cancelled"
                                ? <XCircle className="w-3.5 h-3.5" />
                                : <ReceiptText className="w-3.5 h-3.5" /> }
                          </button>
                        )}



                        {!isClient && can("canDeleteInvoices") && (
                          <button
                            onClick={() => setDeleteId(inv.id)}
                            title={t("delete")} aria-label={t("delete")} type="button" className="p-1.5 text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/30 hover:bg-rose-100 dark:hover:bg-rose-900/40 rounded-lg transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </ResizableScrollArea>

        {!isLoading && filtered.length > 0 && (
          <div className="px-4 py-2.5 border-t border-border/40 bg-muted/20 text-center">
            <span className="text-xs text-muted-foreground">
              {paymentFiltersActive || search || fromDate || toDate || statusFilter || salesmanFilter || portFilter
                ? tr(`${filtered.length} من ${invoices?.length ?? 0} فاتورة`, `${filtered.length} of ${invoices?.length ?? 0} invoices`)
                : tr(`إجمالي ${filtered.length} فاتورة`, `Total ${filtered.length} invoices`)}
            </span>
          </div>
        )}

        <AlertDialog open={deleteId !== null} onOpenChange={() => setDeleteId(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t("confirmDeleteTitle")}</AlertDialogTitle>
              {deleteId !== null && <InvoiceCostWarning invoiceId={deleteId} />}
              <AlertDialogDescription>{lang === "ar" ? "سيتم تحويل سندات القبض المرتبطة بالفاتورة إلى ملغاة ونقلها إلى سلة المحذوفات أولاً، ثم إلغاء الفاتورة ونقلها إلى السلة. هل تريد المتابعة؟" : "Linked receipts will be cancelled and moved to trash first, then the invoice will be cancelled and moved to trash. Continue?"}</AlertDialogDescription>
            </AlertDialogHeader>

            <AlertDialogFooter className="flex-row-reverse gap-2">
              <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
              <AlertDialogAction
                onClick={() => {
                  if (deleteId !== null) {
                    deleteInvoice.mutate({ id: deleteId });
                    setDeleteId(null);
                  }
                }}
                className="bg-destructive hover:bg-destructive/90"
              >
                {t("delete")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </motion.div>
  );
}
