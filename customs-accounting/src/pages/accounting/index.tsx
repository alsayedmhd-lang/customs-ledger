import { accountingAmounts, posted, activeStatus } from "@/lib/accounting-profit";
import { MultiFilter } from "@/components/MultiFilter";
import { matchesFilter, nameSeparator } from "@/lib/multi-filter";
import { useSessionTableFilter } from "@/lib/session-table-filters";
import { TableExport, type ExportColumn } from "@/components/table-export";
import FeePaymentsReview from "./FeePaymentsReview";
import { RowNumberHead, RowNumberCell, RowNumberCol, useNumberedTableLayout } from "@/components/layout/TableRowNumber";
import { useListInvoices } from "@workspace/api-client-react";
import { describeDatePeriod } from "@/lib/date-period-description";
import ResizableScrollArea from "@/components/layout/ResizableScrollArea";
import { useState, useRef, useMemo, useEffect, useCallback, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { motion, AnimatePresence } from "framer-motion";
import {
  Calculator,
  Search,
  Filter,
  X,
  ShieldOff,
  Save,
  Check,
  Loader2,
  Users,
  Truck,
  MapPin,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
} from "lucide-react";
import { Link, useParams } from "wouter";
import { accountingBalanceCents, accountingBalanceFields, invoiceBalancesQuery } from "@/lib/dashboard-balances";
import { useToast } from "@/hooks/use-toast";
import { formatCurrency, dateInputProps, formatDate, dateDirection } from "@/lib/utils";
import { useLanguage } from "@/lib/language-context";
import { useAuth } from "@/lib/auth-context";

const API_BASE = (
  import.meta.env.VITE_API_BASE_URL || "http://localhost:3000"
).replace(/\/$/, "");
interface AccountingRow {
  id: number;
  invoiceNumber: string;
  status: string;
  clientName: string;
  issueDate: string;
  subtotal: number;
  total: number;
  payments: number;
  transportation: number;
  driverName: string;
  Notes: string;
  labor: number;
  otherExpenses: number;
  transportationPaid: boolean;
  laborPaid: boolean;
  otherExpensesPaid: boolean;
}

interface RowEdit {
  payments: string;
  transportation: string;
  driverName: string;
  Notes: string;
  labor: string;
  otherExpenses: string;
  transportationPaid: boolean;
  laborPaid: boolean;
  otherExpensesPaid: boolean;
}

const invoiceStatuses = [
  { value: "paid", badgeClass: "bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300" },
  { value: "issued", badgeClass: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300" },
  { value: "draft", badgeClass: "bg-yellow-100 text-yellow-800 dark:bg-yellow-950 dark:text-yellow-300" },
  { value: "cancelled", badgeClass: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300" },
] as const;

type PaidField = "transportationPaid" | "laborPaid" | "otherExpensesPaid";

function getToken() {
  return sessionStorage.getItem("auth_token");
}

async function fetchAccounting(): Promise<AccountingRow[]> {
  const res = await fetch(`${API_BASE}/api/accounting`, {
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  if (!res.ok) throw new Error("Failed to fetch");

  return res.json();
}

async function patchAccounting(invoiceId: number, data: object) {
  const res = await fetch(`${API_BASE}/api/accounting/${invoiceId}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${getToken()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error("Failed to save");
}

function rowToEdit(row: AccountingRow): RowEdit {
  return {
    payments: row.payments === 0 ? "" : String(row.payments),
    transportation: row.transportation === 0 ? "" : String(row.transportation),
    driverName: row.driverName ?? "",
    Notes: row.Notes ?? "",
    labor: row.labor === 0 ? "" : String(row.labor),
    otherExpenses: row.otherExpenses === 0 ? "" : String(row.otherExpenses),
    transportationPaid: row.transportationPaid ?? false,
    laborPaid: row.laborPaid ?? false,
    otherExpensesPaid: row.otherExpensesPaid ?? false,
  };
}

function p(v: string) {
  return parseFloat(v) || 0;
}

function calcIncome(row: AccountingRow, e: RowEdit) {
  return (
    row.subtotal -
    p(e.payments) -
    p(e.transportation) -
    p(e.labor) -
    p(e.otherExpenses)
  );
}

function unpaidCosts(row: RowEdit | AccountingRow) {
  const cents = (value: string | number, paid: boolean) =>
    paid ? 0 : Math.round(p(String(value)) * 100);
  const transportation = cents(row.transportation, row.transportationPaid);
  const labor = cents(row.labor, row.laborPaid);
  const other = cents(row.otherExpenses, row.otherExpensesPaid);
  return { transportation, labor, other, total: transportation + labor + other };
}

type ExtraSummaryFilter = "unpaidInvoices" | "netIncome" | "expected" | "operatingExpenses";

function isDirty(row: AccountingRow, e: RowEdit) {
  return (
    p(e.payments) !== row.payments ||
    p(e.transportation) !== row.transportation ||
    (e.driverName ?? "") !== (row.driverName ?? "") ||
    (e.Notes ?? "") !== (row.Notes ?? "") ||
    p(e.labor) !== row.labor ||
    p(e.otherExpenses) !== row.otherExpenses ||
    e.transportationPaid !== (row.transportationPaid ?? false) ||
    e.laborPaid !== (row.laborPaid ?? false) ||
    e.otherExpensesPaid !== (row.otherExpensesPaid ?? false)
  );
}

/* ── tiny checkbox toggle ────────────────────── */
function PaidToggle({
  checked,
  onChange,
  color,
}: {
  checked: boolean;
  onChange: () => void;
  color: string;
}) {
  return (
    <button
      onClick={onChange}
      className={`w-6 h-6 rounded-md border-2 flex items-center justify-center mx-auto transition-all ${
        checked
          ? `${color} text-white shadow-sm`
          : "border-border bg-background text-transparent hover:opacity-70"
      }`}
    >
      <Check className="w-3.5 h-3.5" />
    </button>
  );
}

/* ── compact number input ────────────────────── */
function NumInput({
  value,
  onChange,
  paid,
  visible,
  disabled = false,
}: {
  value: string;
  onChange: (v: string) => void;
  paid?: boolean;
  visible: boolean;
  disabled?: boolean;
}) {
  if (!visible) {
    return <span className="inline-block w-20 px-1.5 py-1 text-right tracking-widest text-muted-foreground">••••••</span>;
  }
  return (
    <input
      type="number"
      disabled={disabled}
      min="0"
      step="0.01"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder="0"
      className={`w-20 px-1.5 py-1 rounded-md border border-border bg-background text-xs text-right
        focus:outline-none focus:ring-1 focus:ring-primary/40 focus:border-primary transition-opacity
        ${paid === false ? "opacity-40" : ""}`}
    />
  );
}

/* ── compact text input ──────────────────────── */
function normalizeFilterText(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().toLocaleLowerCase();
}

function uniqueTextOptions(values: readonly (string | null | undefined)[]): string[] {
  const unique = new Map<string, string>();
  values.forEach((entry) => {
    if (entry == null) return;
    const key = normalizeFilterText(entry);
    if (key && !unique.has(key)) unique.set(key, entry);
  });
  return Array.from(unique.values()).sort((a, b) => a.localeCompare(b));
}
function TxtInput({
  value,
  onChange,
  placeholder,
  suggestions,
  fullWidth = false,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  suggestions: readonly string[];
  fullWidth?: boolean;
}) {
  const [showCompletion, setShowCompletion] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const query = normalizeFilterText(value);

  const matches = useMemo(() => {
    if (!showCompletion || !query) return [];

    return suggestions.filter((entry) =>
      normalizeFilterText(entry).includes(query)
    );
  }, [showCompletion, query, suggestions]);

  const selectedIndex = Math.min(
    activeIndex,
    Math.max(0, matches.length - 1)
  );

  const selectSuggestion = (entry: string) => {
    onChange(entry);
    setShowCompletion(false);
    setActiveIndex(0);
  };

  useEffect(() => {
    const selected = listRef.current?.children[selectedIndex];

    if (selected && listRef.current) {
      const list = listRef.current;
      const item = selected as HTMLElement;

      if (item.offsetTop < list.scrollTop) {
        list.scrollTop = item.offsetTop;
      } else if (
        item.offsetTop + item.offsetHeight >
        list.scrollTop + list.clientHeight
      ) {
        list.scrollTop =
          item.offsetTop + item.offsetHeight - list.clientHeight;
      }
    }
  }, [selectedIndex, matches.length]);

  return (
    <div className={fullWidth ? "relative w-full min-w-0" : "relative w-24"}>
      <input
        type="text"
        value={value}
        autoComplete="off"
        aria-autocomplete="list"
        onChange={(event) => {
          const inputEvent = event.nativeEvent as InputEvent;

          onChange(event.currentTarget.value);
          setActiveIndex(0);
          setShowCompletion(!inputEvent.isComposing);
        }}
        onCompositionEnd={() => {
          setActiveIndex(0);
          setShowCompletion(true);
        }}
        onBlur={() => {
          setShowCompletion(false);
          setActiveIndex(0);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;

          if (event.key === "Escape") {
            setShowCompletion(false);
            setActiveIndex(0);
            return;
          }

          if (!matches.length) return;

          if (event.key === "ArrowDown") {
            event.preventDefault();
            setActiveIndex((selectedIndex + 1) % matches.length);
            return;
          }

          if (event.key === "ArrowUp") {
            event.preventDefault();
            setActiveIndex(
              (selectedIndex - 1 + matches.length) % matches.length
            );
            return;
          }

          if (
            event.key === "Enter" ||
            (event.key === "Tab" && !event.shiftKey)
          ) {
            if (event.key === "Enter") event.preventDefault();
            selectSuggestion(matches[selectedIndex]);
          }
        }}
        placeholder={placeholder}
        className="w-full min-w-0 px-1.5 py-1 rounded-md border border-border bg-background text-xs text-right
          focus:outline-none focus:ring-1 focus:ring-primary/40 focus:border-primary"
      />

      {matches.length > 0 && (
        <div
          ref={listRef}
          role="listbox"
          aria-label={placeholder}
          className="absolute start-0 top-full z-50 mt-1 w-full max-h-48 overflow-y-auto overflow-x-hidden rounded-md border border-border bg-background shadow-lg"
        >
          {matches.map((entry, index) => (
            <div
              key={entry}
              role="option"
              aria-selected={index === selectedIndex}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => selectSuggestion(entry)}
              className={`w-full cursor-pointer whitespace-normal break-words px-2 py-1.5 text-right text-xs border-b border-border/30 last:border-b-0 ${
                index === selectedIndex
                  ? "bg-primary/10 text-primary"
                  : "bg-background"
              }`}
              title={entry}
            >
              {entry}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
function subscribeToAccountingLocation(onChange: () => void) {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

function readAccountingInvoiceLink() {
  const [pathname, query] = window.location.hash.slice(1).split("?", 2);
  if (pathname !== "/accounting") return "";
  return new URLSearchParams(query).get("invoice") ?? "";
}

export default function AccountingPage() {
  const { t, lang, currencySymbol } = useLanguage();

  const [partyColumn, setPartyColumn] = useState<"client" | "importerExporter">(() => {
    try {
      return localStorage.getItem("ledger-accounting-party-column-v1") === "importerExporter"
        ? "importerExporter" : "client";
    } catch { return "client"; }
  });
  useEffect(() => {
    try { localStorage.setItem("ledger-accounting-party-column-v1", partyColumn); } catch { /* Keep selection usable without storage. */ }
  }, [partyColumn]);

  const [referenceColumn, setReferenceColumn] = useState<"invoiceNumber" | "shipmentRef">(() => {
    try {
      return localStorage.getItem("ledger-accounting-reference-column-v1") === "shipmentRef"
        ? "shipmentRef" : "invoiceNumber";
    } catch { return "invoiceNumber"; }
  });
  useEffect(() => {
    try { localStorage.setItem("ledger-accounting-reference-column-v1", referenceColumn); } catch { /* Selection remains usable without storage. */ }
  }, [referenceColumn]);

  const defaultColumnWidths = [10, 8, 16, 8, 7, 7, 2, 8, 8, 5, 2, 5, 2, 7, 2, 3];
  const columnStorageKey = "ledger-accounting-column-widths-v1";
  const [columnWidths, setColumnWidths] = useState<number[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(columnStorageKey) || "null");
      if (Array.isArray(saved) && saved.length === 16 && saved.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 1) && Math.abs(saved.reduce((a, b) => a + b, 0) - 100) < 0.1) return saved;
    } catch { /* Use default widths when storage is unavailable. */ }
    return defaultColumnWidths;
  });
  const { tableRef, tableWidth, bindTableRef } = useNumberedTableLayout();
  const columnDrag = useRef<{ index: number; x: number; width: number; widths: number[]; rtl: boolean } | null>(null);
  useEffect(() => {
    try { localStorage.setItem(columnStorageKey, JSON.stringify(columnWidths)); } catch { /* Layout remains usable without storage. */ }
  }, [columnWidths]);
  const columnHandle = (index: number) => index < 15 ? (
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

  const { toast } = useToast();
  const { user, can } = useAuth();
  const queryClient = useQueryClient();
  const isClient = user?.role === "client";

  const { data: sourceRows, isLoading } = useQuery({
    queryKey: ["accounting"],
    queryFn: fetchAccounting,
    enabled: !isClient && (user?.role === "admin" || can("canViewAccounting")),
  });

  const rows = useMemo(() => (sourceRows ?? []).filter(row => activeStatus(row.status)), [sourceRows]);

  const { data: searchInvoices = [] } = useListInvoices();
  const invoiceSearchFields = useMemo(() => new Map(
    searchInvoices.map((invoice) => [invoice.id, invoice]),
  ), [searchInvoices]);

  const { filter } = useParams<{ filter?: string }>();
  const openedFromInvoice = useRef(Boolean(useParams<{ invoiceId?: string }>().invoiceId || readAccountingInvoiceLink()));
  type CostTarget={kind:"invoice"|"client"|"driver"|"place";value:string;at:number};
  const [costTarget,setCostTarget]=useState<CostTarget|undefined>(() => {
    const pending=(window as Window & {ledgerCostTarget?:CostTarget}).ledgerCostTarget;
    return pending && Date.now()-pending.at<15000 ? pending : undefined;
  });
  const costVisit=useRef(Boolean(costTarget));
  useEffect(()=>{delete (window as Window & {ledgerCostTarget?:CostTarget}).ledgerCostTarget},[]);
  const filterScope = costVisit.current || openedFromInvoice.current ? null : `accounting:${filter ?? "list"}`;
  const [balanceFilter, setBalanceFilter] = useSessionTableFilter(filterScope, "balanceFilter", () => accountingBalanceFields.find(field => field === filter));
  const paymentBalances = useQuery({
    ...invoiceBalancesQuery(user?.id),
    enabled: !isClient && (user?.role === "admin" || can("canViewAccounting")),
  });
  const paidByInvoice = useMemo(() => new Map(
    paymentBalances.data?.map(invoice => [invoice.id, invoice.paidCents]),
  ), [paymentBalances.data]);
  const { invoiceId: linkedInvoiceParam } = useParams<{ invoiceId?: string }>();
  const linkedInvoiceId = linkedInvoiceParam ? Number(linkedInvoiceParam) : undefined;
  const invoiceFromQuery = useSyncExternalStore(
    subscribeToAccountingLocation,
    readAccountingInvoiceLink,
  );
  const initialInvoice = linkedInvoiceId
    ? rows.find((row) => row.id === linkedInvoiceId)?.invoiceNumber ?? ""
    : invoiceFromQuery;

  const [search, setSearch] = useSessionTableFilter(filterScope, "search", initialInvoice);
  const [linkedInvoice, setLinkedInvoice] = useState(initialInvoice);
  const consumingInvoiceLink = useRef(false);
  const [clientFilter, setClientFilter] = useSessionTableFilter(filterScope, "clientFilter", "");
  const [driverFilter, setDriverFilter] = useSessionTableFilter(filterScope, "driverFilter", "");
  const [locationFilter, setLocationFilter] = useSessionTableFilter(filterScope, "locationFilter", "");
  const [statusFilter, setStatusFilter] = useSessionTableFilter(filterScope, "activeInvoiceStatuses", "");
  // نطاق التاريخ الافتراضي: من اول أشهر حتى اليوم
  const [dateFrom, setDateFrom] = useSessionTableFilter(filterScope, "dateFrom", () => {
    if (costVisit.current) return "";
    if (balanceFilter || linkedInvoiceId) return "";
    const date = new Date();
    date.setDate(1);
    //من 3 شهور حتى اليوم 
    // date.setMonth(date.getMonth() - 3);

    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");

    return `${year}-${month}-${day}`;
  });

  const [dateTo, setDateTo] = useSessionTableFilter(filterScope, "dateTo", () => {
    if (costVisit.current) return "";
    if (balanceFilter || linkedInvoiceId) return "";
    const date = new Date();

    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");

    return `${year}-${month}-${day}`;
  });
  const [filtersOpen, setFiltersOpen] = useSessionTableFilter(filterScope, "filtersOpen", false);
  const [showAmounts, setShowAmounts] = useState(false);
  const [rowAmountVisibility, setRowAmountVisibility] = useState<Record<number, boolean>>({});
  const toggleRowAmounts = (id: number) => {
    setRowAmountVisibility((prev) => ({
      ...prev,
      [id]: !(prev[id] ?? showAmounts),
    }));
  };

  const [edits, setEdits] = useState<Record<number, RowEdit>>({});
  // Track only checks added by the header, separately for each column.
  const bulkAdded = useRef<Record<PaidField, Set<number>>>({
    transportationPaid: new Set(),
    laborPaid: new Set(),
    otherExpensesPaid: new Set(),
  });
  const [bulkActive, setBulkActive] = useState<Record<PaidField, boolean>>({
    transportationPaid: false,
    laborPaid: false,
    otherExpensesPaid: false,
  });
  const [saving, setSaving] = useState<Record<number, boolean>>({});
  const [saved, setSaved] = useState<Record<number, boolean>>({});
  const savedTimer = useRef<Record<number, ReturnType<typeof setTimeout>>>({});
  const highlightRef = useRef<HTMLTableRowElement | null>(null);

  useEffect(() => {
    if (rows.length > 0) {
      setEdits((prev) => {
        const next = { ...prev };
        rows.forEach((row) => {
          if (!next[row.id]) next[row.id] = rowToEdit(row);

        });
        return next;
      });
    }
  }, [rows]);

  useEffect(() => {
    if (!initialInvoice && consumingInvoiceLink.current) {
      consumingInvoiceLink.current = false;
      return;
    }
    if (!initialInvoice) return;
    setSearch(initialInvoice);
    setLinkedInvoice(initialInvoice);

    // Use the invoice link once; future visits start with an empty search.
    const url = new URL(window.location.href);
    const [pathname, query] = url.hash.split("?", 2);
    const params = new URLSearchParams(query);
    params.delete("invoice");
    url.hash = params.size ? `${pathname}?${params}` : pathname;
    consumingInvoiceLink.current = true;
    window.history.replaceState(window.history.state, "", url);
    window.dispatchEvent(new Event("hashchange"));
  }, [initialInvoice]);

  useEffect(() => {
    if (!linkedInvoice) return;
    const timer = setTimeout(() => {
      highlightRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 400);
    return () => clearTimeout(timer);
  }, [linkedInvoice]);

  const getEdit = useCallback(
    (row: AccountingRow): RowEdit => edits[row.id] ?? rowToEdit(row),
    [edits],
  );

  const setField = (
    row: AccountingRow,
    field: keyof RowEdit,
    value: string | boolean,
  ) => {
    // An explicit row toggle takes ownership away from the header.
    if (field === "transportationPaid" || field === "laborPaid" || field === "otherExpensesPaid") {
      bulkAdded.current[field].delete(row.id);
    }
    setEdits((prev) => ({
      ...prev,
      [row.id]: {
        ...(prev[row.id] ?? rowToEdit(row)),
        [field]: value,
      },
    }));
    setSaved((prev) => ({ ...prev, [row.id]: false }));
  };

  const saveRow = useCallback(
    async (row: AccountingRow) => {
      const e = edits[row.id] ?? rowToEdit(row);
      setSaving((prev) => ({ ...prev, [row.id]: true }));
      try {
        await patchAccounting(row.id, {
          payments: p(e.payments),
          transportation: p(e.transportation),
          driverName: e.driverName,
          Notes: e.Notes,
          labor: p(e.labor),
          otherExpenses: p(e.otherExpenses),
          transportationPaid: e.transportationPaid,
          laborPaid: e.laborPaid,
          otherExpensesPaid: e.otherExpensesPaid,
        });
        // Once saved successfully, these checks must survive a header undo.
        for (const field of ["transportationPaid", "laborPaid", "otherExpensesPaid"] as const) {
          bulkAdded.current[field].delete(row.id);
        }
        await queryClient.invalidateQueries({ queryKey: ["accounting"] });
        setSaved((prev) => ({ ...prev, [row.id]: true }));
        if (savedTimer.current[row.id])
          clearTimeout(savedTimer.current[row.id]);
        savedTimer.current[row.id] = setTimeout(
          () => setSaved((prev) => ({ ...prev, [row.id]: false })),
          2000,
        );
      } catch {
        toast({
          title: t("saveFailed"),
          description: t("tryAgain"),
          variant: "destructive",
        });
      } finally {
        setSaving((prev) => ({ ...prev, [row.id]: false }));
      }
    },
    [edits, queryClient, toast],
  );

  const saveAll = useCallback(async () => {
    const dirtyRows = rows.filter((r) =>
      isDirty(r, edits[r.id] ?? rowToEdit(r)),
    );
    if (!dirtyRows.length) return;
    await Promise.all(dirtyRows.map(saveRow));
    toast({
      title: `${t("savedRowsSuccess")} ${dirtyRows.length}`,
    });
  }, [rows, edits, saveRow, toast]);

  const clients = useMemo(
    () => uniqueTextOptions(rows.map((r) => r.clientName)),
    [rows],
  );
  const drivers = useMemo(
    () => uniqueTextOptions(rows.map((r) => r.driverName)),
    [rows],
  );
  const locations = useMemo(
    () => uniqueTextOptions(rows.map((r) => r.Notes)),
    [rows],
  );

  const [extraSummaryFilter, setExtraSummaryFilter] = useState<ExtraSummaryFilter>();
  const summaryFilter = extraSummaryFilter ?? balanceFilter;

  const filtered = useMemo(
    () =>
      rows.filter((r) => {
        if (costTarget) {
          const data=r as unknown as Record<string,unknown>;
          const actual=costTarget.kind==="invoice" ? data.invoiceNumber :
            costTarget.kind==="client" ? data.clientName :
            costTarget.kind==="driver" ? data.driverName :
            String(data.Notes || data.unloadLocation || "").trim();
          if(String(actual ?? "").trim()!==costTarget.value) return false;
        }
        const e = edits[r.id] ?? rowToEdit(r);

        const invoiceNumber = normalizeFilterText(r.invoiceNumber);
        const clientName = normalizeFilterText(r.clientName);
        const searchValue = normalizeFilterText(search);
        const invoice = invoiceSearchFields.get(r.id);
        const shipmentRef = normalizeFilterText(invoice?.shipmentRef);
        const billOfLading = normalizeFilterText(invoice?.billOfLading);
        const importerExporterName = normalizeFilterText((invoice as { importerExporterName?: string | null } | undefined)?.importerExporterName);
        const declarationBase = shipmentRef.replace(/[^a-z0-9]/g, "").slice(0, 14);
        const searchBase = searchValue.replace(/[^a-z0-9]/g, "").slice(0, 14);

        const driverName = normalizeFilterText(e.driverName);
        const Notes = normalizeFilterText(e.Notes);
        const issueDate = String(r.issueDate ?? "");

        if (searchValue &&
          !invoiceNumber.includes(searchValue) &&
          !clientName.includes(searchValue) &&
          !importerExporterName.includes(searchValue) &&
          !shipmentRef.includes(searchValue) &&
          !billOfLading.includes(searchValue) &&
          !(searchBase && declarationBase.startsWith(searchBase))
        )
          return false;
        if (!matchesFilter(clientFilter, r.clientName, nameSeparator, normalizeFilterText))
          return false;
        if (!matchesFilter(driverFilter, driverName, nameSeparator, normalizeFilterText)) return false;
        if (!matchesFilter(locationFilter, Notes, nameSeparator, normalizeFilterText)) return false;
        if (!matchesFilter(statusFilter, r.status)) return false;
        if (dateFrom && issueDate < dateFrom) return false;
        if (dateTo && issueDate > dateTo) return false;

        switch (summaryFilter) {
          case "unpaidInvoices":
            return r.status === "issued";
          case "netIncome":
            return accountingAmounts(r, e).realized !== 0;
          case "operatingExpenses":
            return unpaidCosts(e).total > 0;
          case "expected":
            return accountingAmounts(r, e).expected !== 0;
          case "payments":
            return accountingBalanceCents(r, summaryFilter, paidByInvoice.get(r.id)) > 0;
          case "transportation":
          case "labor":
          case "otherExpenses":
            return !e[(summaryFilter + "Paid") as "laborPaid" | "transportationPaid" | "otherExpensesPaid"] && p(e[summaryFilter]) > 0;
        }

        return true;
      }),
    [
      rows,
      summaryFilter, costTarget,
      paidByInvoice,
      invoiceSearchFields,
      search,
      clientFilter,
      driverFilter,
      locationFilter,
      statusFilter,
      dateFrom,
      dateTo,
      edits,
    ],
  );

  const togglePaidColumn = (field: PaidField) => {
    if (Object.values(saving).some(Boolean)) return;
    const undo = bulkActive[field];
    const owned = bulkAdded.current[field];
    const next = { ...edits };
    const changed: number[] = [];
    // Undo the original batch even if the filters have changed since selection.
    for (const row of undo ? rows : filtered) {
      const current = next[row.id] ?? rowToEdit(row);
      if (undo) {
        if (owned.has(row.id) && current[field] && !row[field]) {
          next[row.id] = { ...current, [field]: false };
          changed.push(row.id);
        }
      } else if (!current[field]) {
        next[row.id] = { ...current, [field]: true };
        owned.add(row.id);
        changed.push(row.id);
      }
    }
    if (undo) owned.clear();
    setEdits(next);
    setSaved((previous) => {
      const result = { ...previous };
      changed.forEach((id) => { result[id] = false; });
      return result;
    });
    setBulkActive((previous) => ({ ...previous, [field]: !undo }));
  };

  const paidColumnButton = (field: PaidField, label: string) => {
    const title = lang === "ar"
      ? `${label}: ${bulkActive[field] ? "إلغاء العلامات المضافة جماعيًا فقط" : "تحديد كل الصفوف المعروضة"}`
      : `${label}: ${bulkActive[field] ? "Undo only checks added by select all" : "Select all displayed rows"}`;
    return (
      <button
        type="button"
        aria-label={title}
        title={title}
        aria-pressed={bulkActive[field]}
        disabled={Object.values(saving).some(Boolean)}
        onClick={() => togglePaidColumn(field)}
        className={`relative z-10 inline-flex items-center justify-center w-5 h-6 rounded transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-40 disabled:cursor-wait ${bulkActive[field] ? "bg-primary/15 ring-1 ring-primary/40" : ""}`}
      >
        ✓
      </button>
    );
  };

  const totalInvoices = useMemo(
    () => filtered.reduce((s, r) => s + (posted(r.status) ? r.total : 0), 0),
    [filtered],
  );
  const unpaidInvoicesTotal = useMemo(
    () => filtered.reduce((sum, row) => sum + (row.status === "issued" ? row.total : 0), 0),
    [filtered],
  );
  const totalPayments = useMemo(
    () => filtered.reduce((s, r) => s + p(getEdit(r).payments), 0),
    [filtered, getEdit],
  );
  const accountingColumnTotals = useMemo(() => filtered.reduce((sum, row) => {
    const edit = getEdit(row);
    sum.transportation += Math.round(p(String(edit.transportation)) * 100);
    sum.labor += Math.round(p(String(edit.labor)) * 100);
    sum.other += Math.round(p(String(edit.otherExpenses)) * 100);
    return sum;
  }, { transportation: 0, labor: 0, other: 0 }), [filtered, getEdit]);
  const outstanding = useMemo(() => filtered.reduce((sum, row) => {
    const costs = unpaidCosts(getEdit(row));
    sum.transportation += costs.transportation;
    sum.labor += costs.labor;
    sum.other += costs.other;
    return sum;
  }, { transportation: 0, labor: 0, other: 0 }), [filtered, getEdit]);
  const totalTransportation = outstanding.transportation / 100;
  const totalLabor = outstanding.labor / 100;
  const totalOther = outstanding.other / 100;
  const totalClaims = (outstanding.transportation + outstanding.labor + outstanding.other) / 100;
  const profit = useMemo(() => filtered.reduce((sum, row) => {
    const amounts = accountingAmounts(row, getEdit(row));
    sum.realized += amounts.realized;
    sum.expected += amounts.expected;
    return sum;
  }, { realized: 0, expected: 0 }), [filtered, getEdit]);
  const realizedProfit = profit.realized / 100;
  const totalIncome = useMemo(
    () => filtered.reduce((s, r) => s + calcIncome(r, getEdit(r)), 0),
    [filtered, getEdit],
  );



  const anyDirty = useMemo(
    () => rows.some((r) => isDirty(r, edits[r.id] ?? rowToEdit(r))),
    [rows, edits],
  );
  const hasFilters = Boolean(costTarget) ||
    summaryFilter ||
    search ||
    clientFilter ||
    driverFilter ||
    locationFilter ||
    statusFilter ||
    dateFrom ||
    dateTo;
  const selectSummaryFilter = (filter?: typeof summaryFilter) => {
    if (filter === "unpaidInvoices" || filter === "netIncome" || filter === "expected" || filter === "operatingExpenses") {
      setExtraSummaryFilter(filter);
      setBalanceFilter(undefined);
    } else {
      setExtraSummaryFilter(undefined);
      setBalanceFilter(filter);
    }
  };
  const clearFilters = () => {
    setCostTarget(undefined);
    selectSummaryFilter();
    setSearch("");
    setClientFilter("");
    setDriverFilter("");
    setLocationFilter("");
    setStatusFilter("");
    const now = new Date();
    const localDate = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    setDateFrom(localDate(new Date(now.getFullYear(), now.getMonth(), 1)));
    setDateTo(localDate(now));
  };

  const reportText = (ar: string, en: string) => lang === "ar" ? ar : en;
  const paidLabel = (paid: boolean) => paid ? t("paid") : reportText("غير مسدد", "Unpaid");
  const realizedLabel = reportText("صافي الدخل المحقق", "Realized net income");
  const expectedLabel = reportText("صافي الدخل المتوقع", "Expected net income");
  const costsLabel = reportText("إجمالي المطالبات", "Total payable");
  const exportColumns: ExportColumn<AccountingRow>[] = [
    { id: "index", label: "#", kind: "count", width: 6, value: (_row, index) => index + 1 },
    { id: referenceColumn, label: referenceColumn === "invoiceNumber" ? t("invoiceNumber") : reportText("رقم البيان", "Declaration number"), width: 18, value: row => referenceColumn === "invoiceNumber" ? row.invoiceNumber : invoiceSearchFields.get(row.id)?.shipmentRef },
    { id: "total", label: reportText("قيمة الصادرة والمدفوعة", "Issued and paid amount"), kind: "amount", width: 14, value: row => posted(row.status) ? row.total : null },
    { id: "draftAmount", label: reportText("قيمة المسودات", "Draft amount"), kind: "amount", width: 15, value: row => row.status === "draft" ? row.total : null },
    { id: partyColumn, label: partyColumn === "client" ? t("client") : reportText("المستورد/المصدر", "Importer/Exporter"), width: 22, value: row => partyColumn === "client" ? row.clientName : (invoiceSearchFields.get(row.id) as { importerExporterName?: string | null } | undefined)?.importerExporterName },
    { id: "date", label: t("date"), kind: "date", width: 13, value: row => row.issueDate },
    { id: "status", label: t("status"), width: 12, value: row => {
      const status = invoiceStatuses.find(option => option.value === row.status);
      return status ? t(status.value) : row.status;
    } },
    { id: "payments", label: t("payments"), kind: "amount", width: 14, value: row => -Math.abs(row.payments) },
    { id: "transportation", label: t("transportation"), kind: "amount", width: 14, value: row => row.transportation },
    { id: "transportationPaid", label: reportText("حالة سداد النقليات", "Transport status"), width: 13, value: row => paidLabel(row.transportationPaid) },
    { id: "driver", label: t("driverName"), width: 18, value: row => row.driverName },
    { id: "notes", label: t("Notes"), width: 25, value: row => row.Notes },
    { id: "labor", label: t("labor"), kind: "amount", width: 14, value: row => row.labor },
    { id: "laborPaid", label: reportText("حالة سداد العمال", "Labor status"), width: 13, value: row => paidLabel(row.laborPaid) },
    { id: "otherExpenses", label: t("otherExpenses"), kind: "amount", width: 14, value: row => row.otherExpenses },
    { id: "otherExpensesPaid", label: reportText("حالة سداد المصاريف", "Expense status"), width: 13, value: row => paidLabel(row.otherExpensesPaid) },
    { id: "income", label: t("income"), kind: "amount", width: 14, value: row => calcIncome(row, rowToEdit(row)) },
    { id: "realized", label: realizedLabel, kind: "amount", width: 16, value: row => posted(row.status) ? accountingAmounts(row, row).realized / 100 : null },
    { id: "expected", label: expectedLabel, kind: "amount", width: 16, value: row => row.status === "draft" ? accountingAmounts(row, row).expected / 100 : null },
    { id: "operatingExpenses", label: costsLabel, kind: "amount", width: 20, value: row => unpaidCosts(row).total / 100 },
  ];
  const exportStatus = invoiceStatuses.filter(option => statusFilter.split(",").includes(option.value));
  const summaryLabels = {
    unpaidInvoices: lang === "ar" ? "إجمالي الفواتير غير المدفوعة" : "Unpaid invoices total",
    payments: t("payments"),
    transportation: t("unpaidTransportation"),
    labor: t("unpaidLabor"),
    otherExpenses: t("unpaidOtherExpenses"),
    netIncome: realizedLabel, expected: expectedLabel, operatingExpenses: costsLabel,
  };
  const exportFilters = [
    costTarget?.value || "",
    describeDatePeriod(dateFrom, dateTo, lang),
    search && `${reportText("بحث", "Search")}: ${search}`,
    clientFilter && `${t("client")}: ${clientFilter.split(nameSeparator).join(lang === "ar" ? "، " : ", ")}`,
    driverFilter && `${t("driverName")}: ${driverFilter.split(nameSeparator).join(lang === "ar" ? "، " : ", ")}`,
    locationFilter && `${t("Notes")}: ${locationFilter.split(nameSeparator).join(lang === "ar" ? "، " : ", ")}`,
    exportStatus.map(option => t(option.value)).join(lang === "ar" ? "، " : ", "),
    summaryFilter ? summaryLabels[summaryFilter] : "",
  ];

  const summaryCards = [
    {
      filter: "unpaidInvoices",
      value: unpaidInvoicesTotal,
      color: "text-foreground",
      bg: "bg-muted/40",
      icon: "📋",
    },
    {
      filter: "payments",
      value: paymentBalances.data
        ? filtered.reduce((sum, row) => sum + accountingBalanceCents(row, "payments", paidByInvoice.get(row.id)), 0) / 100
        : undefined,
      color: "text-blue-500",
      bg: "bg-blue-50/60 dark:bg-blue-900/15",
      icon: "💳",
    },
    {
      filter: "transportation",
      value: totalTransportation,
      color: "text-orange-500",
      bg: "bg-orange-50/60 dark:bg-orange-900/15",
      icon: "🚚",
    },
    {
      filter: "labor",
      value: totalLabor,
      color: "text-violet-500",
      bg: "bg-violet-50/60 dark:bg-violet-900/20",
      icon: "👷",
    },
    {
      filter: "otherExpenses",
      value: totalOther,
      color: "text-red-500",
      bg: "bg-red-50/60 dark:bg-red-900/15",
      icon: "📌",
    },
    {
      filter: "operatingExpenses", value: totalClaims,
      color: "text-sky-600", bg: "bg-sky-50/60 dark:bg-sky-900/15", icon: "🧾",
    },
    {
      filter: "expected", value: profit.expected / 100,
      color: profit.expected < 0 ? "text-red-500" : "text-amber-600",
      bg: "bg-amber-50/60 dark:bg-amber-900/15", icon: "⏳",
    },
    {
      filter: "netIncome",
      value: realizedProfit,
      color: realizedProfit >= 0 ? "text-green-600" : "text-red-500",
      bg:
        realizedProfit >= 0
          ? "bg-green-50/60 dark:bg-green-900/15"
          : "bg-red-50/60 dark:bg-red-900/15",
      icon: "💰",
    },
  ] as const;

  const tableTotal = (value: number, label: string) => {
    const amount = showAmounts ? formatCurrency(value, currencySymbol, lang) : "••••••";
    return (
      <div className="truncate whitespace-nowrap font-semibold tabular-nums" title={`${label}: ${amount}`}>
        {amount}
      </div>
    );
  };

  if (user?.role !== "admin" && !can("canViewAccounting")) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] gap-4 text-center">
        <ShieldOff className="w-16 h-16 text-muted-foreground/40" />
        <h2 className="text-xl font-semibold text-foreground">
          {t("noPermission")}
        </h2>
        <p className="text-muted-foreground">{t("noAccountingPermission")}</p>
      </div>
    );
  }

  /* ── common select style ── */
  const selCls =
    "w-full px-3 py-2 rounded-xl border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 appearance-none cursor-pointer";

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      className="space-y-5"
    >
      {/* ── Header ── */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-foreground flex items-center gap-2">
            <span className="p-2 rounded-xl bg-primary/10 text-primary">
              <Calculator className="w-6 h-6" />
            </span>
            {t("accounting")}
          </h1>
          <p className="text-muted-foreground text-sm mt-1 mr-10">
            {t("accountingDetailedTable")} {describeDatePeriod(dateFrom, dateTo, lang)} • {filtered.length} {t("invoices")}
            {hasFilters && (
              <span className="text-primary font-medium">
                {" "}
                • {t("showing")} {filtered.length}
              </span>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <TableExport storageKey="accounting-profit-v2" title={t("accounting")} filters={exportFilters}
            rows={filtered} columns={exportColumns} lang={lang} fromDate={dateFrom} toDate={dateTo} showAmounts={showAmounts} hasUnsavedChanges={anyDirty} />
          <button data-ledger-action="amount"
            onClick={() => {
              setShowAmounts((v) => !v);
              setRowAmountVisibility({});
            }}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-medium transition-all ${showAmounts ? "bg-white/90 dark:bg-white/10 border-border text-slate-700 dark:text-white hover:bg-white dark:hover:bg-white/20" : "bg-amber-100 dark:bg-white/10 border-amber-200 dark:border-border text-amber-800 dark:text-white hover:bg-amber-200 dark:hover:bg-white/20"}`}
          >
            {showAmounts ? (
              <EyeOff className="w-4 h-4" />
            ) : (
              <Eye className="w-4 h-4" />
            )}
            {showAmounts ? t("hideAmounts") : t("showAmounts")}
          </button>
          <AnimatePresence>
            {anyDirty && (
              <motion.button
                initial={{ opacity: 0, scale: 0.9 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.9 }}
                onClick={saveAll}
                className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-primary text-primary-foreground font-semibold shadow-lg hover:bg-primary/90 transition-all text-sm"
              >
                <Save className="w-4 h-4" />
                {t("saveAllChanges")}
              </motion.button>
            )}
          </AnimatePresence>
        </div>
      </div>

      {/* ── Summary Cards ── */}
      <div data-ledger-grid="accounts" className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-8 gap-3">
        {summaryCards.map((card) => (
          <button data-ledger-tile="accounts"
            key={card.filter}
            title={card.filter === "operatingExpenses" ? reportText("غير المسدد من النقليات والعمالة والمصروفات الأخرى حسب تاريخ الفاتورة، دون المدفوعات", "Unpaid transport, labor and other expenses by invoice date, excluding payments") : undefined}
            type="button"
            aria-pressed={summaryFilter === card.filter}
            onClick={() => selectSummaryFilter(summaryFilter === card.filter ? undefined : card.filter)}
            className={`${card.bg} rounded-2xl border border-border/60 p-3 flex flex-col gap-1 text-start transition-shadow hover:ring-1 hover:ring-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${summaryFilter === card.filter ? "ring-2 ring-primary" : ""}`}
          >
            <div className="flex items-center justify-between">
              <span className="text-lg">{card.icon}</span>
              <span className={`text-xs font-medium ${card.color}`}>QAR</span>
            </div>
            <p
              className={`text-lg font-bold ${card.color} tabular-nums transition-all`}
            >
              {showAmounts ? (
                card.value === undefined ? "—" : formatCurrency(card.value, currencySymbol, lang)
              ) : (
                <span className="tracking-widest opacity-40 text-base">
                  ••••••
                </span>
              )}
            </p>
            <p className="text-[11px] text-muted-foreground leading-tight">
              {summaryLabels[card.filter]}
            </p>
          </button>
        ))}
      </div>

      {/* ── Filters ── */}
      <div className="bg-card rounded-2xl border border-border shadow-sm overflow-hidden">
        <div dir={lang === "ar" ? "rtl" : "ltr"} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2 border-b border-border/50">
          <button
            type="button"
            onClick={() => setFiltersOpen(value => !value)}
            aria-expanded={filtersOpen}
            aria-controls="accounting-search-filters"
            className="flex items-center gap-2 text-sm font-semibold text-foreground hover:text-primary transition-colors"
          >
            <Filter className="h-4 w-4 text-primary" />
            <span>{lang === "ar" ? "البحث" : "Search"}</span>
            {hasFilters && <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">{[costTarget, search, clientFilter, driverFilter, locationFilter, statusFilter, dateFrom, dateTo, summaryFilter].filter(Boolean).length}</span>}
          </button>
          {costTarget && <button type="button" className="inline-flex items-center gap-2 rounded-lg border border-primary/40 bg-primary/5 px-3 py-1 text-sm text-primary hover:bg-primary/10" onClick={()=>setCostTarget(undefined)}>
            {costTarget.kind==="invoice" ? (lang==="ar"?"رقم الفاتورة":"Invoice no.") : costTarget.kind==="driver" ? (lang==="ar"?"السائق":"Driver") : costTarget.kind==="place" ? (lang==="ar"?"الموقع - المندوب":"Location / representative") : (lang==="ar"?"اسم العميل":"Client")} <bdi>{costTarget.value}</bdi> ×
          </button>}
          {summaryFilter && (
            <button type="button" onClick={() => selectSummaryFilter()}
              className="rounded-full bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary">
              {summaryLabels[summaryFilter]} ×
            </button>
          )}
          {balanceFilter === "payments" && paymentBalances.isError && (
            <span role="alert" className="text-xs text-destructive">{lang === "ar" ? "تعذّر تحميل المدفوعات" : "Could not load payments"}</span>
          )}

<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2"><div className="relative min-w-[220px] flex-1 sm:min-w-[280px]">
              <Search className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <input autoComplete="off" name="ledger-accounting-search"
                aria-label={lang === "ar" ? "رقم البيان أو البوليصة أو العميل أو المستورد/المصدر أو الفاتورة" : "Declaration, bill of lading, client, importer/exporter or invoice"}
                placeholder={lang === "ar" ? "البيان / البوليصة / العميل / المستورد أو المصدر / الفاتورة" : "Declaration / B/L / client / importer or exporter / invoice"}
                value={search} onChange={(e) => setSearch(e.target.value)}
                className="h-8 w-full ps-3 pe-9 rounded-lg border border-border bg-muted/40 text-sm focus:outline-none focus:ring-2 focus:ring-primary/20" />
            </div><label className="flex items-center gap-1.5 text-xs text-muted-foreground"><span>{lang === "ar" ? "من" : "From"}</span><input
                      type="date" {...dateInputProps(lang)} aria-label={lang === "ar" ? "من" : "From"}
                      value={dateFrom}
                      onChange={(e) => setDateFrom(e.target.value)}
                      className="h-8 w-[140px] px-2 rounded-lg border border-border bg-muted/40 text-sm focus:outline-none focus:ring-2 focus:ring-primary/20"
                    /></label>
<label className="flex items-center gap-1.5 text-xs text-muted-foreground"><span>{lang === "ar" ? "إلى" : "To"}</span><input
                      type="date" {...dateInputProps(lang)} aria-label={lang === "ar" ? "إلى" : "To"}
                      value={dateTo}
                      onChange={(e) => setDateTo(e.target.value)}
                      className="h-8 w-[140px] px-2 rounded-lg border border-border bg-muted/40 text-sm focus:outline-none focus:ring-2 focus:ring-primary/20"
                    /></label>
</div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={clearFilters} className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-destructive hover:bg-destructive/10 transition-colors">
              <X className="h-3.5 w-3.5" />
              {lang === "ar" ? "إعادة الضبط" : "Reset"}
            </button>
            <button
              type="button"
              onClick={() => setFiltersOpen(value => !value)}
              aria-expanded={filtersOpen}
              aria-controls="accounting-search-filters"
              aria-label={lang === "ar" ? (filtersOpen ? "طي الفلاتر" : "فتح الفلاتر") : (filtersOpen ? "Collapse filters" : "Expand filters")}
              className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted/30 transition-colors"
            >
              {filtersOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            </button>
          </div>
        </div>

        {/* filter body */}
        <div id="accounting-search-filters">
        <AnimatePresence initial={false}>
          {filtersOpen && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.2 }}
              className="overflow-hidden border-t border-border/60"
            >
              <div className="p-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                {/* العملاء */}
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground flex items-center gap-1">
                    <Users className="w-3 h-3" /> {t("client")}
                  </label>
                  <div className="relative">
                    <MultiFilter value={clientFilter} onChange={setClientFilter} separator={nameSeparator}
              className={selCls} label={t("allClients")}
              options={clients.map(item => ({ value: String(item), label: String(item) }))} />
                  </div>
                </div>

                {/*driver السائق */}
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground flex items-center gap-1">
                    <Truck className="w-3 h-3" /> {t("driver")}
                  </label>
                  <div className="relative">
                    <MultiFilter value={driverFilter} onChange={setDriverFilter} separator={nameSeparator}
              className={selCls} label={t("allDrivers")}
              options={drivers.map(item => ({ value: String(item), label: String(item) }))} />
                  </div>
                </div>

                {/* Location  المندوب/الموقع */}
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground flex items-center gap-1">
                    <MapPin className="w-3 h-3" /> {t("Notes")}
                  </label>
                  <div className="relative">
                    <MultiFilter value={locationFilter} onChange={setLocationFilter} separator={nameSeparator}
              className={selCls} label={t("allLocations")}
              options={locations.map(item => ({ value: String(item), label: String(item) }))} />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="accounting-invoice-status" className="text-xs font-medium text-muted-foreground flex items-center gap-1">
                    {lang === "ar" ? "حالة الفاتورة" : "Invoice status"}
                  </label>
                  <div className="relative">
                    <MultiFilter value={statusFilter} onChange={setStatusFilter} id="accounting-invoice-status"
              className={selCls.replace("rounded-xl", "rounded-full pe-8")} label={lang === "ar" ? "جميع الحالات النشطة" : "All active statuses"}
              options={invoiceStatuses.filter(item => activeStatus(item.value)).map(({ value }) => ({ value, label: t(value) }))} />
                  </div>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
        </div>
      </div>

      {/* ── Table ── */}
      <div className="bg-card rounded-2xl border border-border overflow-hidden shadow-sm">
        {isLoading ? (
          <div className="p-16 text-center text-muted-foreground flex flex-col items-center gap-3">
            <Loader2 className="w-8 h-8 animate-spin text-primary" />
            <span>{t("loading")}</span>
          </div>
        ) : filtered.length === 0 ? (
          <div className="p-16 text-center text-muted-foreground">
            {t("noData")}
          </div>
        ) : (
          <ResizableScrollArea storageKey="accounting-index" maxHeight={440} className="overflow-x-hidden">
            <style>{`
              .ledger-accounting-table { width: calc(100% - 12px); margin-inline-start: 12px; table-layout: fixed; }
              .ledger-accounting-table th, .ledger-accounting-table td {
                padding-inline: 2px; white-space: normal; overflow-wrap: anywhere; text-align: center; vertical-align: middle;
              }
              .ledger-accounting-table th { position: relative; padding-inline: 8px; font-size: 10px; line-height: 1.3; }
              .ledger-accounting-table thead tr { background: hsl(var(--muted) / 0.92); }
              .ledger-accounting-table thead th {
                background: hsl(var(--muted) / 0.92);
                border-inline: 0; border-inline-end: 1px solid hsl(var(--border) / 0.12);
                box-shadow: none;
              }
              .ledger-accounting-table thead td { border-color: transparent; }
              .ledger-accounting-table thead .ledger-accounting-totals td {
                height: 23px; padding-block: 4px; line-height: 15px;
                white-space: nowrap; overflow: hidden;
              }
              .ledger-accounting-table input { width: 100%; min-width: 0; padding-inline: 2px; text-align: center; }
              .ledger-accounting-table td > span { max-width: 100%; width: auto; padding-inline: 0; text-align: center; }
              .ledger-accounting-table td button { width: 20px; height: 22px; }
              .ledger-accounting-table td button[role="checkbox"] { width: 18px; height: 18px; }
            `}</style>
            <table ref={bindTableRef} className="ledger-accounting-table w-full text-xs">
              <colgroup>
                <RowNumberCol />
                {columnWidths.map((width, index) => (
                  <col key={index} style={{ width: tableWidth > 32 ? `${(tableWidth - 32) * width / 100}px` : `${width}%` }} />
                ))}
              </colgroup>
              <thead className="sticky top-0 z-20">
                <tr className="border-b-2 border-border bg-muted/50 text-[11px]">
                  <RowNumberHead />
                  {/* ─ static cols ─ */}
                  <th className="px-3 py-2.5 text-right font-semibold text-muted-foreground whitespace-nowrap">
                    <div className="relative min-w-0">
                      <select
                        value={referenceColumn}
                        onChange={(event) => setReferenceColumn(event.target.value === "shipmentRef" ? "shipmentRef" : "invoiceNumber")}
                        aria-label={lang === "ar" ? "عرض رقم الفاتورة أو رقم البيان" : "Show invoice or declaration number"}
                        dir={lang === "ar" ? "rtl" : "ltr"}
                        className="w-full min-w-0 cursor-pointer appearance-none rounded border-0 bg-transparent py-1 ps-1 pe-4 text-center text-[10px] font-semibold text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                      >
                        <option className="bg-background text-foreground" value="invoiceNumber">{t("invoiceNumber")}</option>
                        <option className="bg-background text-foreground" value="shipmentRef">{lang === "ar" ? "رقم البيان" : "Declaration number"}</option>
                      </select>
                      <ChevronDown className="pointer-events-none absolute end-0 top-1/2 h-3 w-3 -translate-y-1/2" />
                    </div>
                    {columnHandle(0)}
                  </th>
                  <th className="px-3 py-2.5 text-right font-semibold text-muted-foreground whitespace-nowrap">
                    {t("invoiceAmount")}
                    {columnHandle(1)}
                  </th>
                  <th className="px-3 py-2.5 text-right font-semibold text-muted-foreground whitespace-nowrap">
                    <div className="relative min-w-0">
                      <select
                        value={partyColumn}
                        onChange={(event) => setPartyColumn(event.target.value === "importerExporter" ? "importerExporter" : "client")}
                        aria-label={lang === "ar" ? "عرض العميل أو المستورد/المصدر" : "Show client or importer/exporter"}
                        dir={lang === "ar" ? "rtl" : "ltr"}
                        className="w-full min-w-0 cursor-pointer appearance-none rounded border-0 bg-transparent py-1 ps-1 pe-4 text-center text-[10px] font-semibold text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                      >
                        <option className="bg-background text-foreground" value="client">{t("client")}</option>
                        <option className="bg-background text-foreground" value="importerExporter">{lang === "ar" ? "المستورد/المصدر" : "Importer/Exporter"}</option>
                      </select>
                      <ChevronDown className="pointer-events-none absolute end-0 top-1/2 h-3 w-3 -translate-y-1/2" />
                    </div>
                    {columnHandle(2)}
                  </th>
                  <th className="px-3 py-2.5 text-right font-semibold text-muted-foreground whitespace-nowrap">
                    {t("date")}
                    {columnHandle(3)}
                  </th>
                  {/* ─ payments ─ */}
                  <th className="px-2 py-2.5 text-right font-semibold text-blue-500 whitespace-nowrap border-r border-border/40">
                    {t("payments")}
                    {columnHandle(4)}
                  </th>
                  {/* ─ transport group ─ */}
                  <th className="px-2 py-2.5 text-right font-semibold text-orange-500 whitespace-nowrap border-r border-border/40">
                    {t("transportation")}
                    {columnHandle(5)}
                  </th>
                  <th
                    className="px-2 py-2.5 text-center font-semibold text-orange-400 whitespace-nowrap"
                    title={t("markTransportationPaid")}
                  >
                    {paidColumnButton("transportationPaid", t("transportation"))}
                    {columnHandle(6)}
                  </th>
                  <th className="px-2 py-2.5 text-right font-semibold text-sky-500 whitespace-nowrap">
                    {t("driverName")}
                    {columnHandle(7)}
                  </th>
                  <th className="px-2 py-2.5 text-right font-semibold text-teal-500 whitespace-nowrap">
                    {t("Notes")}
                    {columnHandle(8)}
                  </th>
                  {/* ─ labor group ─ */}
                  <th className="px-2 py-2.5 text-right font-semibold text-purple-500 whitespace-nowrap border-r border-border/40">
                    {t("labor")}
                    {columnHandle(9)}
                  </th>
                  <th
                    className="px-2 py-2.5 text-center font-semibold text-purple-400 whitespace-nowrap"
                    title={t("markLaborPaid")}
                  >
                    {paidColumnButton("laborPaid", t("labor"))}
                    {columnHandle(10)}
                  </th>
                  {/* ─ other group ─ */}
                  <th className="px-2 py-2.5 text-right font-semibold text-red-500 whitespace-nowrap border-r border-border/40">
                    {t("otherExpenses")}
                    {columnHandle(11)}
                  </th>
                  <th
                    className="px-2 py-2.5 text-center font-semibold text-red-400 whitespace-nowrap"
                    title={t("markOtherExpensesPaid")}
                  >
                    {paidColumnButton("otherExpensesPaid", t("otherExpenses"))}
                    {columnHandle(12)}
                  </th>
                  {/* ─ income + save ─ */}
                  <th className="px-3 py-2.5 text-right font-semibold text-green-600 whitespace-nowrap bg-green-50/40 dark:bg-green-900/10 border-r border-border/40">
                    {t("income")}
                    {columnHandle(13)}
                  </th>
                  <th className="px-2 py-2.5 text-center font-semibold text-muted-foreground whitespace-nowrap">
                    💾
                    {columnHandle(14)}
                  </th>
                  <th className="px-2 py-2.5 text-center text-muted-foreground whitespace-nowrap">
                    {<Eye className="h-4 w-4" />}
                    {columnHandle(15)}
                  </th>
                </tr>
                {/* Compact totals stay aligned with their numeric columns. */}
                <tr className="ledger-accounting-totals h-[23px] text-[10px] bg-muted/20 border-b border-border/40">
                  <RowNumberCell />
                  <td className="text-muted-foreground">
                    <div className="truncate whitespace-nowrap" title={`${t("total")} (${filtered.length})`}>
                      {t("total")} ({filtered.length})
                    </div>
                  </td>
                  <td className="text-foreground">
                    {tableTotal(totalInvoices, t("invoiceAmount"))}
                  </td>
                  <td colSpan={2} />
                  <td className="text-blue-500 border-r border-border/40">
                    {tableTotal(totalPayments, t("payments"))}
                  </td>
                  <td className="text-orange-500 border-r border-border/40">
                    {tableTotal(accountingColumnTotals.transportation / 100, t("transportation"))}
                  </td>
                  <td colSpan={3} />
                  <td className="text-purple-500 border-r border-border/40">
                    {tableTotal(accountingColumnTotals.labor / 100, t("labor"))}
                  </td>
                  <td />
                  <td className="text-red-500 border-r border-border/40">
                    {tableTotal(accountingColumnTotals.other / 100, t("otherExpenses"))}
                  </td>
                  <td />
                  <td className={totalIncome >= 0 ? "text-green-600" : "text-red-500"}>
                    {tableTotal(totalIncome, t("income"))}
                  </td>
                  <td colSpan={2} />
                </tr>
              </thead>
              <tbody>
                {filtered.map((row, idx) => {
                  const invoiceParty = invoiceSearchFields.get(row.id) as { importerExporterName?: string | null } | undefined;
                  const partyName = partyColumn === "client"
                    ? row.clientName
                    : invoiceParty?.importerExporterName?.trim() || "—";
                  const e = getEdit(row);
                  const rowAmountsVisible = rowAmountVisibility[row.id] ?? showAmounts;
                  const income = calcIncome(row, e);
                  const dirty = isDirty(row, e);
                  const isSaving = saving[row.id];
                  const isSaved = saved[row.id];
                  const isHighlighted =
                    linkedInvoice && row.invoiceNumber === linkedInvoice;

                  const invoiceStatus = invoiceStatuses.find(({ value }) => value === row.status);
                  const rowColor = idx % 2 === 0 ? "hover:bg-muted/20" : "bg-muted/10 hover:bg-muted/25";

                  return (
                    <tr
                      key={row.id}
                      ref={isHighlighted ? highlightRef : undefined}
                      className={`border-b border-border/40 transition-colors group ${rowColor} ${
                        isHighlighted ? "ring-2 ring-inset ring-primary/40"
                          : dirty ? "ring-1 ring-inset ring-amber-400/50" : ""
                      }`}
                    >
                      <RowNumberCell value={idx + 1} />
                      {/* invoiceNumber رقم الفاتورة – sticky */}
                      <td className="px-3 py-1.5 whitespace-nowrap">
                        <Link href={`/invoices/${row.id}/edit`}>
                          <span
                            title={invoiceStatus ? t(invoiceStatus.value) : undefined}
                            className={`inline-block max-w-full truncate rounded-full px-1.5 py-0.5 align-middle font-mono font-semibold hover:underline cursor-pointer text-xs ${invoiceStatus?.badgeClass ?? "text-primary"}`}
                          >
                            {referenceColumn === "invoiceNumber" ? row.invoiceNumber : (String(invoiceSearchFields.get(row.id)?.shipmentRef ?? "").trim() || "—")}
                          </span>
                        </Link>
                      </td>
                      <td className="px-3 py-1.5 whitespace-nowrap font-semibold text-foreground">
                        {rowAmountsVisible ? formatCurrency(row.total, currencySymbol, lang) : "••••••"}
                      </td>
                      <td className="px-3 py-1.5">
                        <div
                          className="w-full min-w-0 whitespace-normal [overflow-wrap:anywhere] leading-relaxed"
                          dir="auto"
                          title={partyName}
                          aria-label={partyName}
                        >
                          {partyName}
                        </div>
                      </td>
                      <td className="px-3 py-1.5 whitespace-nowrap text-muted-foreground">
                        <bdi dir={dateDirection(lang)}>{formatDate(row.issueDate, lang, { year: "numeric", month: "numeric", day: "numeric" })}</bdi>
                      </td>

                      {/* payments المدفوعات */}
                      <td className="px-1.5 py-1.5 border-r border-border/40">
                        <div className="flex min-w-0 items-center justify-center gap-0.5">
                          <div className="min-w-0 flex-1">
                            <NumInput
                              visible={rowAmountsVisible}
                              value={e.payments}
                              onChange={(v) => setField(row, "payments", v)}
                            />
                          </div>
                          <FeePaymentsReview
                            invoiceId={row.id}
                            invoiceNumber={row.invoiceNumber}
                            currentPayments={e.payments}
                            disabled={!!isSaving}
                            onApply={(amount) => setField(row, "payments", amount)}
                          />
                        </div>
                      </td>

                      {/* transportation النقليات */}
                      <td className="px-1.5 py-1.5 border-r border-border/40">
                        <NumInput
                          visible={rowAmountsVisible}
                          value={e.transportation}
                          onChange={(v) =>
                            setField(row, "transportation", v)
                          }
                          paid={e.transportationPaid}
                        />
                      </td>
                      <td className="px-1.5 py-1.5 text-center">
                        <PaidToggle
                          checked={e.transportationPaid}
                          onChange={() =>
                            setField(row,
                              "transportationPaid",
                              !e.transportationPaid,
                            )
                          }
                          color="bg-orange-500 border-orange-500"
                        />
                      </td>
                      <td className="px-1.5 py-1.5">
                        <TxtInput
                          value={e.driverName}
                          fullWidth
                          suggestions={drivers}
                          onChange={(v) => setField(row, "driverName", v)}
                          placeholder={t("driver")}
                        />
                      </td>
                      <td className="px-1.5 py-1.5">
                        <TxtInput
                          value={e.Notes}
                          fullWidth
                          suggestions={locations}
                          onChange={(v) =>
                            setField(row, "Notes", v)
                          }
                          placeholder={t("Location")}
                        />
                      </td>

                      {/* labor العمال */}
                      <td className="px-1.5 py-1.5 border-r border-border/40">
                        <NumInput
                          visible={rowAmountsVisible}
                          value={e.labor}
                          onChange={(v) => setField(row, "labor", v)}
                          paid={e.laborPaid}
                        />
                      </td>
                      <td className="px-1.5 py-1.5 text-center">
                        <PaidToggle
                          checked={e.laborPaid}
                          onChange={() =>
                            setField(row, "laborPaid", !e.laborPaid)
                          }
                          color="bg-purple-500 border-purple-500"
                        />
                      </td>

                      {/* otherExpenses مصاريف أخرى */}
                      <td className="px-1.5 py-1.5 border-r border-border/40">
                        <NumInput
                          visible={rowAmountsVisible}
                          value={e.otherExpenses}
                          onChange={(v) => setField(row, "otherExpenses", v)}
                          paid={e.otherExpensesPaid}
                        />
                      </td>
                      <td className="px-1.5 py-1.5 text-center">
                        <PaidToggle
                          checked={e.otherExpensesPaid}
                          onChange={() =>
                            setField(row,
                              "otherExpensesPaid",
                              !e.otherExpensesPaid,
                            )
                          }
                          color="bg-red-500 border-red-500"
                        />
                      </td>

                      {/* income الدخل */}
                      <td
                        className={`px-3 py-1.5 whitespace-nowrap font-bold border-r border-border/40 ${income >= 0 ? "text-green-600" : "text-red-500"}`}
                      >
                        {row.status === "draft" && <span className="block text-[10px] text-amber-600">{reportText("متوقع", "Expected")}</span>}
                        {rowAmountsVisible ? formatCurrency(income, currencySymbol, lang) : "••••••"}
                      </td>

                      {/* save  حفظ */}
                      <td className="px-2 py-1.5 text-center">
                        <button
                          onClick={() => saveRow(row)}
                          disabled={isSaving || (!dirty && !isSaved)}
                          title={t("save")}
                          className={`inline-flex items-center justify-center w-7 h-7 rounded-lg transition-all ${
                            isSaved
                              ? "bg-green-100 text-green-600 dark:bg-green-900/30"
                              : dirty
                                ? "bg-primary text-primary-foreground hover:bg-primary/90 shadow-sm"
                                : "bg-transparent text-muted-foreground/40 cursor-not-allowed"
                          }`}
                        >
                          {isSaving ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : isSaved ? (
                            <Check className="w-3.5 h-3.5" />
                          ) : (
                            <Save className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </td>
                      <td className="px-2 py-1.5 text-center">
                        <button
                          type="button"
                          onClick={() => toggleRowAmounts(row.id)}
                          aria-pressed={rowAmountsVisible}
                          aria-label={`${rowAmountsVisible ? t("hideAmounts") : t("showAmounts")} — ${row.invoiceNumber}`}
                          title={rowAmountsVisible ? t("hideAmounts") : t("showAmounts")}
                          className="inline-flex items-center justify-center w-7 h-7 rounded-lg text-muted-foreground hover:bg-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                        >
                          {rowAmountsVisible ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </ResizableScrollArea>
        )}
      </div>
    </motion.div>
  );
}
