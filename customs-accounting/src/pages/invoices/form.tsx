import { InvoiceCostWarning } from "@/components/InvoiceCostWarning";
import { saveBrowserAttachment, selectBrowserAttachments } from "@/lib/browser-invoice-attachments";
import { openPrintPreview } from "@/lib/open-print-preview";
import { reportLedgerHealth } from "@/lib/ledger-health";
import { invoicePrintRestriction } from "@/lib/invoice-print-restriction";
import { RowNumberHead, RowNumberCell } from "@/components/layout/TableRowNumber";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import InvoiceClientSelect from "@/components/InvoiceClientSelect";
import { attachmentDeclarationBase, persistPendingInvoiceAttachments, type PendingInvoiceAttachment, type AttachmentSaveContext } from "@/lib/pending-invoice-attachments";
import { addAttachmentRow, assignAttachmentFile, attachmentFileKey, attachmentFileRow, defaultAttachmentLayout, reconcileAttachmentLayout, removeAttachmentFile, removeAttachmentRows, setRowNature, type AttachmentLayout } from "@/lib/invoice-attachment-layout";
import { lookupReceiptPath } from "@/lib/invoice-receipt-link";
import ResizableScrollArea from "@/components/layout/ResizableScrollArea";
import { useUnsavedChanges } from "@/hooks/use-unsaved-changes";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useParams, Link } from "wouter";
import { useSearch } from "wouter";
import { motion } from "framer-motion";
import { useForm, useFieldArray } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  verticalListSortingStrategy,
  useSortable,
  arrayMove,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  useListClients,
  useListInvoiceItemTemplates,
  useCreateInvoice,
  useGetInvoice,
  useUpdateInvoice,
  getListInvoicesQueryKey,
  getListReceiptsQueryKey,
  getGetInvoiceQueryKey,
  CreateInvoiceRequestStatus,
} from "@workspace/api-client-react";
import { defaultDueAfterWeek, formatCurrency, dateInputProps, formatDate, formatDateTime, dateDirection, normalizeOptionSearch } from "@/lib/utils";
import { fetchPrintAdvancePayments, getInvoicePaymentNoteGroups } from "@/lib/invoice-payment-notes";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useLanguage } from "@/lib/language-context";
import {
  ArrowRight,
  ArrowLeft,
  Plus,
  Trash2,
  ExternalLink,
  Search,
  Loader2,
  Upload,
  Save,
  FileText,
  Ship,
  Calculator,
  StickyNote,
  Printer,
  GripVertical,
  ReceiptText,
  ChevronDown,
} from "lucide-react";
import { useAuth } from "@/lib/auth-context";

import { useReceiptDateChoice } from "@/components/receipt-date-choice";
type ClosingReceipt = {
  date: string;
  id: number;
  number: string;
  cents: number;
  status: "draft" | "issued";
  method: string;
  notes: string | null;
};

type ClosingPayment = {
  updateReceiptDate?: boolean;
  paymentMethod: "cash" | "transfer" | "check";
  notes: string;
  remainingCents: number;
  receiptId: number | null;
  expectedReceiptCents: number | null;
};

const itemSchema = z.object({
  description: z.string().trim().min(1, "وصف البند فارغ"),
  quantity: z.coerce.number().min(0.01),
  unitPrice: z.coerce.number().min(0.01, "مبلغ البند يجب أن يكون أكبر من صفر"),
});

const formSchema = z.object({
  createdBy: z.string().optional(),
  clientId: z.coerce.number().min(1, "العميل مطلوب"),
  issueDate: z.string().min(1, "التاريخ مطلوب"),
  dueDate: z.string().optional().nullable(),
  status: z.enum(["draft", "issued", "paid", "cancelled"]),
  importerExporterName: z.string().optional().nullable(),
  taxRate: z.coerce.number().min(0),
  advancePayment: z.coerce.number().min(0),
  shipmentRef: z.string().optional().nullable(),
  billOfLading: z.string().optional().nullable(),
  packageCount: z.coerce.number().int().optional().nullable(),
  shipmentWeight: z.coerce.number().optional().nullable(),
  portOfEntry: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  items: z.array(itemSchema).min(1, "يجب إضافة بند واحد على الأقل"),
});

const STATUS_LABELS: Record<string, { ar: string; en: string }> = {
  draft: { ar: "مسودة", en: "Draft" },
  issued: { ar: "صادرة", en: "Issued" },
  paid: { ar: "مدفوعة", en: "Paid" },
  cancelled: { ar: "ملغاة", en: "Cancelled" },
};

type ReceiptCorrection = {
  id: number;
  expectedAmount: number;
} & ({ action: "edit"; amount: number } | { action: "trash" });

type ReceiptCorrectionConflict = {
  invoiceTotal: number;
  advancePayment: number;
  availableForReceipts: number;
  receivedAmount: number;
  receipts: { id: number; number: string; amount: number; date: string }[];
};

type AdvancePriority = "current-first" | "oldest-first";
type AdvanceMethod = "cash" | "transfer" | "check";
type AdvancePreview = {
  requestId: string;
  paymentMethod: AdvanceMethod;
  plan: {
    receipt: { amountCents: number; date: string };
    allocations: { invoiceId: number; invoiceNumber: string; allocatedCents: number; remainingAfterCents: number }[];
    customerCreditCents: number;
  };
};
type AdvanceAllocation = {
  requestId: string;
  priority: AdvancePriority;
  paymentMethod: AdvanceMethod;
  importerExporterName: string | null;
} & ({ phase: "preview" } | { phase: "commit"; confirmed: AdvancePreview });

type InvoiceFormValues = {
  clientId?: string;
  issueDate?: string;
  dueDate?: string;
  status?: string;
  importerExporterName?: string;
  taxRate?: number;
  advancePayment?: number;
  shipmentRef?: string;
  billOfLading?: string;
  packageCount?: number;
  shipmentWeight?: number;
  portOfEntry?: string;
  notes?: string;
  createdBy?: string;
  items: {
    description: string;
    quantity: number;
    unitPrice: number;
  }[];
};

const inputCls =
  "w-full px-3 h-10 text-sm bg-background border border-border rounded-lg outline-none focus:ring-2 focus:ring-primary/20 transition-colors";
const labelCls =
  "block text-xs font-semibold text-muted-foreground mb-1 uppercase tracking-wide";

const IMPORTER_EXPORTER_SUGGESTIONS_KEY = "invoice_importer_exporter_suggestions";
const ENTRY_PORT_SUGGESTIONS_KEY = "invoice_entry_port_suggestions";
const ATTACHMENT_MAX_SIZE_BYTES = 5 * 1024 * 1024;
const ALLOWED_ATTACHMENT_EXTENSIONS = new Set(["pdf", "jpg", "jpeg", "png", "doc", "docx", "xls", "xlsx"]);
const PRESET_ATTACHMENT_CATEGORIES = [
  { key: "customs_declaration", ar: "البيان الجمركي", en: "Customs Declaration" },
  { key: "bill_of_lading", ar: "بوليصة الشحن", en: "Bill of Lading" },
  { key: "commercial_invoice", ar: "الفاتورة التجارية", en: "Commercial Invoice" },
  { key: "packing_list", ar: "قائمة التعبئة", en: "Packing List" },
  { key: "certificate_of_origin", ar: "شهادة المنشأ", en: "Certificate of Origin" },
  { key: "payment_receipt", ar: "إيصال الدفع", en: "Payment Receipt" },
  { key: "delivery_order", ar: "إذن التسليم", en: "Delivery Order" },
  { key: "arrival_notice", ar: "إشعار الوصول", en: "Arrival Notice" },
] as const;
const ATTACHMENT_NATURE_SUGGESTIONS_KEY = "invoice_attachment_nature_suggestions";
function attachmentNature(category: string | null | undefined, isAR: boolean) {
  const preset = PRESET_ATTACHMENT_CATEGORIES.find((item) => item.key === category);
  return preset ? (isAR ? preset.ar : preset.en) : category === "other" ? "" : String(category || "");
}

type InvoiceAttachment = {
  id: number;
  syncId?: string | null;
  fileHash?: string | null;
  fileName: string;
  mimeType?: string | null;
  fileSize?: number | null;
  category?: string | null;
  storageProvider?: string | null;
  createdAt?: string | null;
  declarationNumber?: string | null;
  declarationBaseNumber?: string | null;
  storedName?: string | null;
  relativePath?: string | null;
};

type AttachmentSaveResult = {
  ok: boolean;
  missing?: boolean;
  relativePath?: string;
  fileHash?: string;
  fullPath?: string;
  storedName?: string;
  duplicate?: boolean;
  error?: string;
};

type AttachmentSelectResult = {
  canceled?: boolean;
  filePath?: string;
  fileName?: string;
  size?: number;
  ext?: string;
  error?: string;
};

function isValidDeclarationNumber(value: string | null | undefined) {
  const number = String(value ?? "").trim()
    .replace(/^\(\d+\)\s*/, "")
    .replace(/(?:\s*\(\s*\d+\s*\))+$/, "")
    .replace(/\s*[-/]\s*\d+$/, "");
  return /^[a-zA-Z0-9]{14}$/.test(number) && /[0-9]/.test(number);
}

function getDeclarationBaseNumber(value: string | null | undefined) {
  return attachmentDeclarationBase(String(value ?? ""));
}

function sanitizeStoredFileName(fileName: string) {
  const cleaned = String(fileName || "attachment")
    .replace(/[<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^\.+/, "")
    .trim();

  return cleaned || "attachment";
}

function getFileExtension(fileName: string) {
  const parts = String(fileName || "").split(".");
  return parts.length > 1 ? String(parts.pop() || "").toLowerCase() : "";
}

function getAttachmentApiBase() {
  return `${import.meta.env.VITE_API_BASE_URL}/api/invoice-attachments`;
}

function readSuggestions(storageKey: string) {
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey) || "[]");
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

function writeSuggestions(storageKey: string, suggestions: string[]) {
  localStorage.setItem(storageKey, JSON.stringify([...new Set(suggestions)]));
}

function rememberSuggestion(storageKey: string, value: string | null | undefined) {
  const normalized = String(value ?? "").trim();
  if (!normalized) return;

  writeSuggestions(storageKey, [
    normalized,
    ...readSuggestions(storageKey).filter((item) => item !== normalized),
  ]);
}

function removeSuggestion(storageKey: string, value: string) {
  writeSuggestions(
    storageKey,
    readSuggestions(storageKey).filter((item) => item !== value)
  );
}

function SuggestionInput({
  storageKey,
  value,
  onChange,
  placeholder,
  className,
  dir,
  resizable = false,
}: {
  storageKey: string;
  value?: string | null;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  dir?: "rtl" | "ltr";
  resizable?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [suggestions, setSuggestions] = useState<string[]>([]);

  const containerRef = useRef<HTMLDivElement>(null);
  const [listHeight, setListHeight] = useState(180);
  const [maximumHeight, setMaximumHeight] = useState(480);
  useEffect(() => {
    if (!resizable || !open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const fit = () => {
      const bottom = containerRef.current?.getBoundingClientRect().bottom ?? 0;
      setMaximumHeight(Math.max(36, Math.min(480, window.innerHeight - bottom - 40)));
    };
    fit();
    document.addEventListener("pointerdown", closeOutside);
    window.addEventListener("resize", fit);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      window.removeEventListener("resize", fit);
    };
  }, [open, resizable]);
  const dragRef = useRef<{ y: number; height: number } | null>(null);
  const refreshSuggestions = () => setSuggestions(readSuggestions(storageKey));
  const searchTerm = normalizeOptionSearch(query);
  const visibleSuggestions = searchTerm
    ? suggestions.filter(suggestion => normalizeOptionSearch(suggestion).includes(searchTerm))
    : suggestions;
  const visibleHeight = Math.min(listHeight, maximumHeight, visibleSuggestions.length * 36);

  return (
    <div className="relative" ref={containerRef}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}>
      <input
        value={value ?? ""}
        onFocus={() => {
          refreshSuggestions();
          setQuery("");
          setOpen(true);
        }}
        onChange={(event) => {
          onChange(event.target.value);
          setQuery(event.target.value);
          setOpen(true);
        }}
        onKeyDown={(event) => {
          if (open && event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.stopPropagation();
            setOpen(false);
          }
        }}
        placeholder={placeholder}
        className={className}
        dir={dir}
      />

      {open && visibleSuggestions.length > 0 && (
        <div
          className="absolute left-0 right-0 top-full z-[9999] mt-1 max-h-56 overflow-auto rounded-lg border border-border bg-popover text-popover-foreground shadow-xl"
          style={resizable ? {
            backgroundColor: "hsl(var(--card, 0 0% 100%))",
            color: "hsl(var(--card-foreground, 222 47% 11%))",
            maxHeight: "none", overflow: "hidden", opacity: 1,
          } : undefined}
          dir={dir}
          onMouseDown={resizable ? (event) => event.preventDefault() : undefined}
        >
          <div style={resizable ? {
            height: visibleHeight,
            overflowY: "scroll", overscrollBehavior: "contain", scrollbarGutter: "stable",
          } : undefined}>
          {visibleSuggestions.map((suggestion) => (
            <div
              key={suggestion}
              style={resizable ? { height: 36, boxSizing: "border-box" } : undefined}
              className="ledger-select-option flex items-center gap-2 border-b border-border/50 last:border-b-0"
            >
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  onChange(suggestion);
                  setOpen(false);
                }}
                className="min-w-0 flex-1 truncate px-3 py-2 text-start text-sm hover:bg-muted"
              >
                {suggestion}
              </button>
              <button
                type="button"
                aria-label="Remove suggestion"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  removeSuggestion(storageKey, suggestion);
                  refreshSuggestions();
                  setOpen(true);
                }}
                className="shrink-0 px-3 py-2 text-sm font-semibold text-muted-foreground hover:bg-muted hover:text-destructive"
              >
                ×
              </button>
            </div>
          ))}
          </div>
          {resizable && (
            <div
              role="separator" aria-orientation="horizontal" tabIndex={0}
              aria-label={dir === "rtl" ? "اسحب لتغيير ارتفاع القائمة" : "Drag to resize list"}
              aria-valuemin={36} aria-valuemax={maximumHeight}
              aria-valuenow={visibleHeight}
              className="flex h-5 items-center justify-center border-t border-border bg-muted"
              style={{ cursor: "ns-resize", touchAction: "none", userSelect: "none" }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  setListHeight(h => Math.max(36, Math.min(maximumHeight, h + (event.key === "ArrowDown" ? 36 : -36))));
                }
              }}
              onPointerDown={(event) => {
                event.preventDefault();
                event.currentTarget.setPointerCapture(event.pointerId);
                dragRef.current = { y: event.clientY, height: visibleHeight };
              }}
              onPointerMove={(event) => {
                const drag = dragRef.current;
                if (drag) setListHeight(Math.max(36, Math.min(maximumHeight, drag.height + event.clientY - drag.y)));
              }}
              onPointerUp={() => { dragRef.current = null; }}
              onPointerCancel={() => { dragRef.current = null; }}
              onLostPointerCapture={() => { dragRef.current = null; }}
            >
              <span className="h-1 w-10 rounded-full bg-muted-foreground/50" />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface SortableRowProps {
  id: string;
  index: number;
  register: any;
  watch: any;
  remove: (index: number) => void;
  applyTemplate: (index: number, templateIdStr: string) => void;
  templates: any[] | undefined;
  canRemove: boolean;
  isAR: boolean;
}

function SortableRow({
  id,
  index,
  register,
  watch,
  remove,
  applyTemplate,
  templates,
  canRemove,
  isAR,
}: SortableRowProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
    zIndex: isDragging ? 10 : undefined,
    position: isDragging ? ("relative" as const) : undefined,
  };

  const qty = Number(watch(`items.${index}.quantity`) || 0);
  const price = Number(watch(`items.${index}.unitPrice`) || 0);

  return (
    <tr
      ref={setNodeRef}
      style={style}
      className="hover:bg-muted/20 transition-colors bg-background"
    >
      <RowNumberCell value={index + 1} />
      <td className="px-2 py-2 text-center">
        <button
          type="button"
          {...attributes}
          {...listeners}
          className="p-1 text-muted-foreground/50 hover:text-muted-foreground cursor-grab active:cursor-grabbing rounded transition-colors touch-none"
          title={isAR ? "اسحب لإعادة الترتيب" : "Drag to reorder"}
        >
          <GripVertical className="w-4 h-4" />
        </button>
      </td>

      <td className="px-3 py-2">
        <select
          onChange={(e) => applyTemplate(index, e.target.value)}
          className="w-full px-2 py-1 text-xs bg-muted/40 border border-border rounded-md outline-none focus:border-primary"
        >
          <option value="">{isAR ? "اختر..." : "Pick..."}</option>
          {templates?.map((t: any) => (
            <option key={t.id} value={t.id}>
              {t.description.substring(0, 22)}
            </option>
          ))}
        </select>
      </td>

      <td className="px-3 py-2">
        <input
          {...register(`items.${index}.description`)}
          className="w-full px-2 py-1 text-sm bg-background border border-border rounded-md outline-none focus:ring-2 focus:ring-primary/20"
          placeholder={isAR ? "وصف الخدمة..." : "Service description..."}
        />
      </td>

      <td className="px-3 py-2">
        <input
          type="number"
          step="0.01"
          {...register(`items.${index}.quantity`)}
          className="w-full px-2 py-1 text-sm bg-background border border-border rounded-md outline-none focus:ring-2 focus:ring-primary/20 text-end"
        />
      </td>

      <td className="px-3 py-2">
        <input
          type="number"
          step="0.01"
          {...register(`items.${index}.unitPrice`)}
          className="w-full px-2 py-1 text-sm bg-background border border-border rounded-md outline-none focus:ring-2 focus:ring-primary/20 text-end"
        />
      </td>

      <td className="px-4 py-2 text-end font-mono text-sm font-semibold text-foreground">
        {formatCurrency(qty * price, undefined, isAR ? "ar" : "en")}
      </td>

      <td className="px-2 py-2 text-center">
        {canRemove && (
          <button
            type="button"
            onClick={() => remove(index)}
            className="p-1 text-muted-foreground hover:text-destructive hover:bg-destructive/10 rounded transition-colors"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        )}
      </td>
    </tr>
  );
}

type DuplicateInvoiceMatch = {
  id: number;
  invoiceNumber: string;
  shipmentRef: string | null;
  billOfLading: string | null;
  createdByName: string | null;
  createdAt: string | null;
  invoiceTotal: number;
};

type DuplicateInvoiceResult = {
  shipmentMatches: DuplicateInvoiceMatch[];
  billMatches: DuplicateInvoiceMatch[];
};

function DuplicateInvoiceWarning({ matches, kind, isAR }: {
  matches: DuplicateInvoiceMatch[];
  kind: "shipment" | "bill";
  isAR: boolean;
}) {
  if (!matches.length) return null;
  return (
    <div role="status" className={`pointer-events-none absolute top-20 inset-x-4 z-50 max-w-2xl rounded-xl border border-amber-500/50 bg-amber-50/85 p-4 text-sm leading-6 font-medium text-slate-950 shadow-lg dark:bg-slate-900/85 dark:text-slate-50 ${isAR ? "ml-auto" : "mr-auto"}`}>
      <p className="font-bold text-amber-800 dark:text-amber-300">
        {kind === "shipment"
          ? (isAR ? `تنبيه: هذا البيان له ${matches.length} فاتورة سابقة.` : `Warning: this declaration has ${matches.length} previous invoice(s).`)
          : (isAR ? `تنبيه: هذه البوليصة موجودة في ${matches.length} فاتورة سابقة.` : `Warning: this bill of lading appears in ${matches.length} previous invoice(s).`)}
      </p>
      <ul className="mt-2 max-h-52 space-y-2 overflow-y-auto">
        {matches.map((match) => (
          <li key={match.id} className="border-b border-amber-500/20 pb-2 last:border-0">
            <span className="font-bold">
              {isAR ? "الفاتورة" : "Invoice"} <bdi>{match.invoiceNumber}</bdi>
            </span>
            {" — "}{isAR ? "البيان" : "Declaration"}: <bdi>{match.shipmentRef || "—"}</bdi>
            <div className="mt-1">
              {isAR ? "أنشأها" : "Created by"}: {match.createdByName || (isAR ? "غير معروف" : "Unknown")}
              {" — "}{isAR ? "وقت الإنشاء" : "Created at"}: <bdi dir={dateDirection(isAR ? "ar" : "en")}>{match.createdAt && !Number.isNaN(new Date(match.createdAt).getTime())
                ? formatDateTime(match.createdAt, isAR ? "ar" : "en")
                : (isAR ? "غير متوفر" : "Unavailable")}</bdi>
              {" — "}{isAR ? "إجمالي الفاتورة" : "Invoice total"}: {formatCurrency(match.invoiceTotal, undefined, isAR ? "ar" : "en")}
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs">{isAR ? "يمكنك متابعة الحفظ إذا كان التكرار مقصودًا." : "You can continue saving if the duplicate is intentional."}</p>
    </div>
  );
}

export default function InvoiceForm() {
  const { user, can } = useAuth();
  const [, setLocation] = useLocation();
  const search = useSearch();
  const invoiceStartRef = useRef<HTMLDivElement>(null);
  const attachmentsSectionRef = useRef<HTMLDetailsElement>(null);
  const attachmentNavigationRef = useRef<string | null>(null);
  const urlClientId = new URLSearchParams(search).get("clientId");
  const { id } = useParams<{ id: string }>();
  const isCopyMode = window.location.href.includes("edit-copy");
  const hasInvoiceId = Boolean(id);
  const isEdit = hasInvoiceId && !isCopyMode;
  const invoiceDueManual = useRef(false);
  const invoiceToday = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Qatar" });
  const invoiceId = parseInt(id || "0");
  const { lang, isRTL, currencySymbol } = useLanguage();
  const isAR = lang === "ar";
  const paymentDates = useReceiptDateChoice(isAR);
  const [users, setUsers] = useState<any[]>([]);
  const [focusCopiedShipment, setFocusCopiedShipment] = useState(false);
  const [receiptConflict, setReceiptConflict] = useState<ReceiptCorrectionConflict | null>(null);
  const [correctionReceiptId, setCorrectionReceiptId] = useState<number | null>(null);
  const [correctionAmount, setCorrectionAmount] = useState("");
  const [correctionError, setCorrectionError] = useState("");
  const [advanceRequestId, setAdvanceRequestId] = useState<string | null>(null);
  const [advancePriority, setAdvancePriority] = useState<AdvancePriority>("current-first");
  const [advanceMethod, setAdvanceMethod] = useState<AdvanceMethod | "">("");
  const [advanceClient, setAdvanceClient] = useState<{ id: number; currentName: string } | null>(null);
  const [advanceImporter, setAdvanceImporter] = useState("");
  const advanceImportersQuery = useQuery({
    queryKey: ["advance-importers", advanceClient?.id],
    enabled: advanceRequestId !== null && !!advanceClient?.id,
    queryFn: async (): Promise<string[]> => {
      const response = await fetch(`${import.meta.env.VITE_API_BASE_URL}/api/invoices/advance-importers?clientId=${advanceClient!.id}`, {
        headers: { Authorization: `Bearer ${sessionStorage.getItem("auth_token")}` },
      });
      if (!response.ok) throw new Error("Could not load importer names");
      return response.json();
    },
  });
  const advanceImporters = [...(advanceImportersQuery.data ?? [])];
  const currentAdvanceImporter = advanceClient?.currentName ?? "";
  if (currentAdvanceImporter && !advanceImporters.some((name) => name.toLowerCase() === currentAdvanceImporter.toLowerCase())) {
    advanceImporters.push(currentAdvanceImporter);
  }
  const selectedAdvanceImporter = advanceImporters.length === 1 ? advanceImporters[0] : advanceImporter;

  const [advancePreview, setAdvancePreview] = useState<AdvancePreview | null>(null);
  const [advanceError, setAdvanceError] = useState("");
  const [receiptLookupPending, setReceiptLookupPending] = useState(false);
  const [attachments, setAttachments] = useState<InvoiceAttachment[]>([]);
  const attachmentsRef = useRef<InvoiceAttachment[]>([]);
  const replaceAttachments = (next: InvoiceAttachment[]) => {
    attachmentsRef.current = next;
    setAttachments(next);
  };
  const [attachmentsLoading, setAttachmentsLoading] = useState(false);
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState<PendingInvoiceAttachment[]>([]);
  const pendingAttachmentsRef = useRef<PendingInvoiceAttachment[]>([]);
  const [savedAttachmentContext, setSavedAttachmentContext] = useState<AttachmentSaveContext | null>(null);
  const savedAttachmentContextRef = useRef<AttachmentSaveContext | null>(null);
  const uploadLockRef = useRef(false);
  const [attachmentSaveFailed, setAttachmentSaveFailed] = useState(false);
  const updatePendingAttachments = (next: PendingInvoiceAttachment[]) => {
    pendingAttachmentsRef.current = next;
    setPendingAttachments(next);
  };
  const openingAttachmentIdsRef = useRef(new Set<number>());
  const [missingAttachmentIds, setMissingAttachmentIds] = useState<Set<number>>(new Set());
  const [openingAttachmentIds, setOpeningAttachmentIds] = useState<Set<number>>(new Set());
  const [attachmentLayout, setAttachmentLayoutState] = useState<AttachmentLayout>(defaultAttachmentLayout);
  const attachmentLayoutRef = useRef(attachmentLayout);
  const attachmentLayoutBaseRef = useRef<string | null>(null);
  const attachmentFetchIdRef = useRef(0);
  const [attachmentLayoutDirty, setAttachmentLayoutDirty] = useState(false);
  const attachmentLayoutDirtyRef = useRef(false);
  const [selectedAttachmentRows, setSelectedAttachmentRows] = useState<string[]>([]);
  const setAttachmentLayout = (next: AttachmentLayout, dirty?: boolean) => {
    attachmentLayoutRef.current = next;
    setAttachmentLayoutState(next);
    if (dirty !== undefined) {
      attachmentLayoutDirtyRef.current = dirty;
      setAttachmentLayoutDirty(dirty);
    }
  };
  const pendingRowKey = (entry: PendingInvoiceAttachment) => entry.rowKey || entry.key;
  const getRowNature = (key: string, layout = attachmentLayoutRef.current, files = attachmentsRef.current, pending = pendingAttachmentsRef.current) => {
    const row = layout.rows.find(entry => entry.key === key);
    if (row?.nature !== undefined) return row.nature;
    const file = files.find(entry => attachmentFileRow(layout, entry) === key);
    const selected = pending.find(entry => pendingRowKey(entry) === key);
    if (file || selected) return attachmentNature(file?.category ?? selected?.category, isAR);
    const defaultNatures = isAR
      ? ["البيان الجمركي", "بوليصة الشحن", "الفاتورة", "شهادة المنشأ", "قائمة التعبئة", "إذن التسليم", "إشعار الوصول"]
      : ["Customs Declaration", "Bill of Lading", "Invoice", "Certificate of Origin", "Packing List", "Delivery Order", "Arrival Notice"];
    const defaultIndex = /^empty-[0-6]$/.test(key) ? Number(key.slice(6)) : -1;
    return defaultNatures[defaultIndex] ?? "";
  };
  const updateAttachmentNature = (key: string, value: string) => {
    const nature = value.slice(0, 200);
    setAttachmentLayout(setRowNature(attachmentLayoutRef.current, key, nature), true);
    updatePendingAttachments(pendingAttachmentsRef.current.map(entry =>
      pendingRowKey(entry) === key ? { ...entry, category: nature.trim() || "other" } : entry));
  };
  const hasAttachmentNatureEdits = attachments.some(entry => {
    const row = attachmentLayout.rows.find(r => r.key === attachmentFileRow(attachmentLayout, entry));
    return row?.nature !== undefined && row.nature.trim() !== attachmentNature(entry.category, isAR);
  });
  const { data: clients } = useListClients();
  const { data: templates } = useListInvoiceItemTemplates();
  const { data: existingInvoice } = useGetInvoice(invoiceId, {
    query: { queryKey: getGetInvoiceQueryKey(invoiceId), enabled: hasInvoiceId },
  });

  const paymentNotesQuery = useQuery({
    queryKey: ["invoice-print-advance-payments", invoiceId],
    queryFn: ({ signal }) => fetchPrintAdvancePayments(invoiceId, signal),
    enabled: isEdit && invoiceId > 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    retry: false,
  });
  const [historyReceipt, setHistoryReceipt] = useState<string | null>(null);
  const historyQuery = useQuery({
    queryKey: ["invoice-payment-history", invoiceId, historyReceipt],
    enabled: isEdit && historyReceipt !== null,
    refetchOnMount: "always",
    queryFn: async ({ signal }): Promise<Array<{
      receiptNumber: string; viewableReceiptId: number | null; kind: "apply" | "release" | "cancel"; cents: number;
      date: string; actor: string | null; historical: boolean;
    }>> => {
      const params = new URLSearchParams();
      if (historyReceipt) params.set("receiptNumber", historyReceipt);
      const token = sessionStorage.getItem("auth_token");
      const response = await fetch(`${import.meta.env.VITE_API_BASE_URL}/api/invoices/${invoiceId}/payment-history?${params}`, {
        signal, headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error("Could not load payment history");
      return response.json();
    },
  });

  function renderPaymentReceipt(line: string) {
    const receiptNumber = line.split("\u2066")[1]?.split("\u2069")[0];
    if (!receiptNumber || user?.role === "client") return line;
    return <button type="button" className="text-primary underline" onClick={() => setHistoryReceipt(receiptNumber)}>{line}</button>;
  }

  const editPayments = paymentNotesQuery.data;
  const paymentNotes = getInvoicePaymentNoteGroups(existingInvoice?.status === "paid" && editPayments
    ? { ...editPayments, direct: null }
    : editPayments, lang, currencySymbol);

  const printRestriction = invoicePrintRestriction(existingInvoice?.status, isAR);

  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const pendingShipmentRefRef = useRef("");
  const pendingSuggestionsRef = useRef({
    importerExporterName: "",
    portOfEntry: "",
  });

  const fetchAuditLogs = async () => {
    if (!isEdit) return;

    const token = sessionStorage.getItem("auth_token");

    const response = await fetch(`${import.meta.env.VITE_API_BASE_URL}/api/invoices/${invoiceId}/audit-logs`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    const data = await response.json();
    setAuditLogs(Array.isArray(data) ? data : []);
  };

  useEffect(() => {
  const token = sessionStorage.getItem("auth_token");

  fetch(`${import.meta.env.VITE_API_BASE_URL}/api/users`, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  })
    .then((r) => r.json())
    .then((data) => setUsers(Array.isArray(data) ? data : data.data || []));
}, []);

  const queryClient = useQueryClient();
  const [allocationBusy, setAllocationBusy] = useState(false);
  const [allocationError, setAllocationError] = useState("");
  const [paymentEdit, setPaymentEdit] = useState<{ invoiceId: number; reductions: Record<number, number>; input?: string }>();
  const reductions = paymentEdit?.invoiceId === invoiceId ? paymentEdit.reductions : {};
  const appliedReceipts = (paymentNotesQuery.data?.receipts ?? []).flatMap((receipt) =>
    receipt.id && receipt.appliedAmount ? [{ id: receipt.id, amount: Math.round(receipt.appliedAmount * 100), number: receipt.receiptNumber }] : []);
  const releasedCents = appliedReceipts.reduce((sum, receipt) => sum + receipt.amount - (reductions[receipt.id] ?? receipt.amount), 0);
  const walletCredit = (paymentNotesQuery.data?.wallet ?? []).reduce((sum, credit) => sum + credit.amount, 0);
  const receiptPaid = paymentNotesQuery.data?.receiptPaid ?? 0;
  const canChangeAllocation = isEdit && existingInvoice?.status === "issued" &&
    (user?.role === "admin" || (can("canEditInvoices") && can("canEditReceipts")));

  const [creditPreview, setCreditPreview] = useState<{
    receiptId: number; expectedAmount: number; amount: number; remaining: number;
    walletRemaining: number; outstanding: number; wallet: number;
  } | null>(null);

  async function changeReceiptAllocation(receiptId: number, expectedAmount: number, confirm = false) {
    if (allocationBusy) return;
    setAllocationBusy(true);
    setAllocationError("");
    try {
      const token = sessionStorage.getItem("auth_token");
      const response = await fetch(`${import.meta.env.VITE_API_BASE_URL}/api/invoices/${invoiceId}/receipt-allocation`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ receiptId, action: confirm ? "apply" : "preview", expectedAmount,
          ...(confirm && creditPreview ? { expectedOutstanding: creditPreview.outstanding, expectedWallet: creditPreview.wallet } : {}) }),
      });
      if (!response.ok) {
        const result = await response.json();
        throw new Error(isAR ? result.error : result.errorEn ?? result.error);
      }
      if (!confirm) {
        const result = await response.json();
        setCreditPreview({ ...result, receiptId, expectedAmount });
        return;
      }
      setCreditPreview(null);
      await Promise.all([
        paymentNotesQuery.refetch(),
        queryClient.invalidateQueries({ queryKey: ["invoice-payment-history", invoiceId] }),
        queryClient.invalidateQueries({ queryKey: getGetInvoiceQueryKey(invoiceId) }),
        queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() }),
        queryClient.invalidateQueries({ queryKey: getListReceiptsQueryKey() }),
      ]);
    } catch (error) {
      if (confirm) { setCreditPreview(null); void paymentNotesQuery.refetch(); }
      setAllocationError(error instanceof Error ? error.message : String(error));
    } finally {
      setAllocationBusy(false);
    }
  }

  const { toast: showToast } = useToast();
  const toast = (options: Parameters<typeof showToast>[0]) =>
    showToast({ ...options, duration: options.variant === "destructive" ? 5000 : 3000 });
  const isDesktop = Boolean(window.electronAPI?.openExternalPrintWindow);
  const canIssueForPrint = user?.role !== "client" && can("canEditInvoices");
  const [closingInvoice, setClosingInvoice] = useState<InvoiceFormValues | null>(null);
  const [closingReceiptId, setClosingReceiptId] = useState<number | null>(null);
  const [closingMethod, setClosingMethod] = useState<ClosingPayment["paymentMethod"]>("cash");
  const [closingNotes, setClosingNotes] = useState("");
  const [closingError, setClosingError] = useState("");
  const [checkingClosingReferences, setCheckingClosingReferences] = useState(false);
  const closingInvoiceId = isEdit ? invoiceId : savedAttachmentContextRef.current?.invoiceId;
  const closingQuery = useQuery({
    queryKey: ["invoice-closing-payment", closingInvoiceId],
    enabled: closingInvoice !== null && Boolean(closingInvoiceId),
    staleTime: 0,
    queryFn: async ({ signal }) => {
      const token = sessionStorage.getItem("auth_token");
      const response = await fetch(`${import.meta.env.VITE_API_BASE_URL ?? ""}/api/invoices/${closingInvoiceId}/closing-payment`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal,
      });
      if (!response.ok) throw new Error("Could not load receipts");
      return response.json() as Promise<{ receiptCents: number; receipts: ClosingReceipt[] }>;
    },
  });
  const [invoiceConfirmation, setInvoiceConfirmation] = useState<
    { action: "print" } | { action: "print-declined" } | { action: "issue-on-save" | "pay-on-save" | "reopen-paid" | "cancel-with-receipts"; values: InvoiceFormValues } | null
  >(null);
  useEffect(() => {
    if (invoiceConfirmation?.action !== "print-declined") return;
    const timeout = window.setTimeout(() => setInvoiceConfirmation(null), 2500);
    return () => window.clearTimeout(timeout);
  }, [invoiceConfirmation?.action]);
  const handledPrintRequest = useRef<unknown>(null);
  const saveIntent = useRef<{
    status?: "draft" | "issued" | "paid";
    preview: "saved" | "issued" | "paid" | "none";
  }>({ preview: "saved" });

  // Open the same desktop preview used by the invoice list after saving.
  const openSavedInvoicePreview = (savedInvoiceId: number, openInBrowser = false) => {
    if (!isDesktop && !openInBrowser) return;
    if (!Number.isInteger(savedInvoiceId) || savedInvoiceId <= 0) return;
    try {
      void openPrintPreview(`#/invoices/${savedInvoiceId}/receipt`).catch((error) => {
        reportLedgerHealth("print-preview", "print");
        console.error("Unable to open saved invoice preview:", error);
      });
    } catch (error) {
      reportLedgerHealth("print-preview", "print");
      console.error("Unable to open saved invoice preview:", error);
    }
  };

  const previewAfterSave = (invoice: { id: number; status: string }) => {
    const intent = saveIntent.current.preview;
    if (intent === "none" ||
        (intent === "saved" && (invoice.status === "draft" || invoice.status === "cancelled"))) return;
    const transitionCompleted = intent === "saved" || invoice.status === intent ||
      (intent === "issued" && invoice.status === "paid");
    if (!transitionCompleted) {
      toast({
        title: isAR ? "تعذر إتمام تغيير حالة الفاتورة" : "The invoice status could not be changed",
        variant: "destructive",
      });
      return;
    }
    openSavedInvoicePreview(invoice.id, intent === "issued");
  };

  useEffect(() => {
    const request = window.history.state;
    if (!isEdit || existingInvoice?.id !== invoiceId ||
        request?.printDraftInvoice !== invoiceId || request === handledPrintRequest.current) return;
    handledPrintRequest.current = request;
    if (existingInvoice.status === "draft") {
      if (canIssueForPrint) setInvoiceConfirmation({ action: "print" });
    } else {
      openSavedInvoicePreview(invoiceId, true);
    }
  }, [isDesktop, isEdit, invoiceId, existingInvoice, canIssueForPrint]);

  const handleAdvanceResponse = (data: unknown) => {
    const response = data as { advancePreview?: AdvancePreview; advanceReceiptId?: number };
    if (response.advancePreview) {
      setAdvancePreview(response.advancePreview);
      return true;
    }
    if (response.advanceReceiptId) {
      setAdvanceRequestId(null);
      setAdvancePreview(null);
      void queryClient.invalidateQueries({ queryKey: getListReceiptsQueryKey() });
    }
    return false;
  };

  const handleAdvanceError = (error: { data?: { code?: string; error?: string; errorEn?: string } }) => {
    if (!advanceRequestId) return false;
    if (error.data?.code === "ADVANCE_PREVIEW_CHANGED") setAdvancePreview(null);
    setAdvanceError((isAR ? error.data?.error : error.data?.errorEn ?? error.data?.error)
      || (isAR ? "تعذّر توزيع الدفعة المقدّمة." : "The advance could not be allocated."));
    return true;
  };

  const createMut = useCreateInvoice({
    mutation: {
      onSuccess: async (data) => {
        setClosingInvoice(null);
        if (handleAdvanceResponse(data)) return;
        rememberSuggestion(
          IMPORTER_EXPORTER_SUGGESTIONS_KEY,
          pendingSuggestionsRef.current.importerExporterName
        );
        rememberSuggestion(
          ENTRY_PORT_SUGGESTIONS_KEY,
          pendingSuggestionsRef.current.portOfEntry
        );
        queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() });
        const savedShipmentRef = String((data as any)?.shipmentRef ?? "").trim();
        const requestedShipmentRef = pendingShipmentRefRef.current;
        const declarationNumberChanged =
          savedShipmentRef &&
          normalizeDeclarationFullNumber(savedShipmentRef) !==
            normalizeDeclarationFullNumber(requestedShipmentRef);
        toast({
          title: declarationNumberChanged
            ? isAR
              ? `تم حفظ الفاتورة برقم بيان: ${savedShipmentRef}`
              : `Invoice saved with shipment ref: ${savedShipmentRef}`
            : isAR
            ? "تم إنشاء الفاتورة بنجاح"
            : "Invoice created",
        });
        const context = rememberSavedAttachmentContext(data);
        const complete = await savePendingAttachments(context);
        if (JSON.stringify(getValues()) === submittedValuesRef.current) reset({
            ...getValues(),
            issueDate: data.issueDate?.slice(0,10) || getValues("issueDate"),
            dueDate: data.dueDate?.slice(0,10) ?? "",
            shipmentRef: context.declarationNumber,
            advancePayment: data.advancePayment ?? 0,
            status: data.status as InvoiceFormValues["status"],
          });
        if (complete) {
          markChangesSaved();
          setLocation("/invoices");
          previewAfterSave(data);
        }
      },
      onError: (err: any) => {
        if (closingInvoice) {
          setClosingError((isAR ? err?.data?.error : err?.data?.errorEn ?? err?.data?.error) ??
            (isAR ? "تعذّر تسجيل السداد." : "Could not record payment."));
          return;
        }
        if (handleAdvanceError(err)) return;
        const msg =
          err?.data?.error ||
          err?.message ||
          (isAR ? "حدث خطأ" : "An error occurred");
        toast({
          title: isAR ? "خطأ" : "Error",
          description: msg,
          variant: "destructive",
        });
      },
    },
  });

  const updateMut = useUpdateInvoice({
    mutation: {
      onSuccess: async (data, variables) => {
        const savedInvoiceId = Number(data.id || invoiceId);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["invoice-print-advance-payments", savedInvoiceId] }),
          queryClient.invalidateQueries({ queryKey: ["invoice-payment-history", savedInvoiceId] }),
          queryClient.invalidateQueries({ queryKey: getListReceiptsQueryKey() }),
        ]);
        setClosingInvoice(null);
        if (handleAdvanceResponse(data)) return;
        if ((variables.data as { receiptReductions?: unknown }).receiptReductions) {
          setPaymentEdit(undefined);
        }
        if ((variables.data as { receiptCorrection?: ReceiptCorrection }).receiptCorrection) {
          setReceiptConflict(null);
          void queryClient.invalidateQueries({ queryKey: getListReceiptsQueryKey() });
        }
        const context = rememberSavedAttachmentContext(data);
        const complete = await savePendingAttachments(context);
        if (JSON.stringify(getValues()) === submittedValuesRef.current) {
          if (complete) markChangesSaved();
          reset({
            ...getValues(),
            issueDate: data.issueDate?.slice(0,10) || getValues("issueDate"),
            dueDate: data.dueDate?.slice(0,10) ?? "",
            shipmentRef: context.declarationNumber,
            advancePayment: data.advancePayment ?? 0,
            status: data.status as InvoiceFormValues["status"],
          });
        }
        if (complete && !isEdit && savedAttachmentContextRef.current) {
          markChangesSaved();
          setLocation("/invoices");
        }
        rememberSuggestion(
          IMPORTER_EXPORTER_SUGGESTIONS_KEY,
          pendingSuggestionsRef.current.importerExporterName
        );
        rememberSuggestion(
          ENTRY_PORT_SUGGESTIONS_KEY,
          pendingSuggestionsRef.current.portOfEntry
        );
        await queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() });
        await queryClient.invalidateQueries({ queryKey: getGetInvoiceQueryKey(Number((data as any)?.id || invoiceId)) });
        await fetchAuditLogs();
        const savedShipmentRef = String((data as any)?.shipmentRef ?? "").trim();
        const requestedShipmentRef = pendingShipmentRefRef.current;
        const declarationNumberChanged =
          savedShipmentRef &&
          normalizeDeclarationFullNumber(savedShipmentRef) !==
            normalizeDeclarationFullNumber(requestedShipmentRef);

        toast({
          title: declarationNumberChanged
            ? isAR
              ? `تم حفظ الفاتورة برقم بيان: ${savedShipmentRef}`
              : `Invoice saved with shipment ref: ${savedShipmentRef}`
            : isAR
            ? "تم تحديث الفاتورة"
            : "Invoice updated",
        });
        if (saveIntent.current.preview === "paid") {
          void queryClient.invalidateQueries({ queryKey: getListReceiptsQueryKey() });
        }
        if (complete) previewAfterSave(data);
      },
      onError: (err: any) => {
        if (closingInvoice) {
          setClosingError((isAR ? err?.data?.error : err?.data?.errorEn ?? err?.data?.error) ??
            (isAR ? "تعذّر تسجيل السداد." : "Could not record payment."));
          return;
        }
        if (handleAdvanceError(err)) return;
        const conflict = err?.data;
        if (conflict?.code === "INVOICE_TOTAL_BELOW_RECEIPTS") {
          const receipts: { id: number; number: string }[] = conflict.receipts ?? [];
          if (isEdit && can("canEditReceipts") && receipts.length > 0 &&
              receipts.every((receipt) => Number.isFinite((receipt as { amount?: number }).amount))) {
            setCorrectionError(receiptConflict
              ? (isAR ? "تغيّرت بيانات السندات أو لم يكفِ التصحيح. راجع الأرقام وحاول مجددًا." : "Receipt details changed or the correction was insufficient. Review and try again.")
              : "");
            setReceiptConflict(conflict);
            setCorrectionReceiptId(receipts.length === 1 ? receipts[0].id : null);
            setCorrectionAmount("");
            return;
          }
          const money = (amount: number) => formatCurrency(amount, undefined, lang);
          const total = money(conflict.invoiceTotal);
          const available = money(conflict.availableForReceipts);
          const received = money(conflict.receivedAmount);
          const advance = conflict.advancePayment > 0
            ? (isAR
              ? ` بعد خصم الدفعة المقدّمة يتبقى ${available} للسندات.`
              : ` After the advance payment, ${available} is available for receipts.`)
            : "";
          const openReceipt = (receiptId: number) => {
            void openPrintPreview(`#/receipts/${receiptId}/print`);
          };
          toast({
            title: isAR ? "تعذّر حفظ تعديل الفاتورة" : "Invoice changes could not be saved",
            description: (
              <div dir={isAR ? "rtl" : "ltr"} className="space-y-2">
                <p>{isAR
                  ? `إجمالي الفاتورة الجديد ${total}، والمبلغ المقبوض ${received}.${advance}`
                  : `New invoice total: ${total}. Amount received: ${received}.${advance}`}</p>
                {receipts.length > 0 && (
                  <div>
                    <p className="font-semibold">{isAR ? "معاينة سندات القبض" : "Preview receipts"}</p>
                    <ul className="mt-1 flex max-h-32 flex-wrap gap-1.5 overflow-y-auto p-0.5">
                      {receipts.map((receipt) => (
                        <li key={receipt.id}>
                          <button
                            type="button"
                            className="rounded border border-current px-2 py-1 underline focus-visible:outline focus-visible:outline-2"
                            aria-label={isAR ? `معاينة سند القبض ${receipt.number}` : `Preview receipt ${receipt.number}`}
                            onClick={() => openReceipt(receipt.id)}
                          >
                            <bdi>{receipt.number}</bdi>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            ),
            duration: 5000,
            variant: "destructive",
          });
          return;
        }
        const msg =
          err?.data?.error ||
          err?.message ||
          (isAR ? "حدث خطأ" : "An error occurred");
        toast({
          title: isAR ? "خطأ" : "Error",
          description: msg,
          variant: "destructive",
        });
      },
    },
  });

  const {
    register,
    control,
    handleSubmit,
    watch,
    setValue,
    setFocus,
    reset,
    getValues,
    formState: { errors, isDirty },
  } = useForm<InvoiceFormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      createdBy: user?.id ? String(user.id) : "",
      clientId: "",
      issueDate: invoiceToday,
      dueDate: "",
      status: "draft",
      importerExporterName: "",
      taxRate: 0,
      advancePayment: 0,
      shipmentRef: "",
      billOfLading: "",
      packageCount: undefined,
      shipmentWeight: undefined,
      portOfEntry: "",
      notes: "",
      items: [{ description: "", quantity: 1, unitPrice: 0 }],
    },
  });

  const submittedValuesRef = useRef("");
  const { markChangesSaved } = useUnsavedChanges(releasedCents > 0 || isDirty || pendingAttachments.length > 0 || hasAttachmentNatureEdits || attachmentLayoutDirty || attachmentBusy, isAR);

  const { fields, append, remove, move } = useFieldArray({
    control,
    name: "items",
  });

  useEffect(() => {
    if (isEdit || isCopyMode || !urlClientId) return;

    setValue("clientId", urlClientId);
  }, [isEdit, isCopyMode, urlClientId, setValue]);

  useEffect(() => {
    register("importerExporterName");
    register("portOfEntry");
  }, [register]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } })
  );

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (over && active.id !== over.id) {
      const oldIndex = fields.findIndex((f) => f.id === active.id);
      const newIndex = fields.findIndex((f) => f.id === over.id);

      if (oldIndex !== -1 && newIndex !== -1) {
        const snapshot = getValues("items");
        const reordered = arrayMove([...snapshot], oldIndex, newIndex);

        move(oldIndex, newIndex);

        reordered.forEach((item, i) => {
          setValue(`items.${i}.description`, item.description, {
            shouldDirty: true,
          });
          setValue(`items.${i}.quantity`, item.quantity, {
            shouldDirty: true,
          });
          setValue(`items.${i}.unitPrice`, item.unitPrice, {
            shouldDirty: true,
          });
        });
      }
    }
  };

  useEffect(() => {
    if (isEdit && existingInvoice && !isCopyMode) {
      reset({
        createdBy: String((existingInvoice as any).createdBy ?? ""),
        clientId: String(existingInvoice.clientId ?? ""),
        issueDate: existingInvoice.issueDate.split("T")[0],
        dueDate: existingInvoice.status !== "draft" && existingInvoice.dueDate
          ? existingInvoice.dueDate.split("T")[0]
          : "",
        status: existingInvoice.status as any,
        importerExporterName:
          (existingInvoice as any).importerExporterName ?? "",
        taxRate: existingInvoice.taxRate,
        advancePayment: (existingInvoice as any).advancePayment ?? 0,
        shipmentRef: String(existingInvoice.shipmentRef ?? ""),
        billOfLading: String(existingInvoice.billOfLading ?? ""),
        packageCount: existingInvoice.packageCount?? undefined,
        shipmentWeight: existingInvoice.shipmentWeight ?? undefined,
        portOfEntry: String(existingInvoice.portOfEntry ?? ""),
        notes: String(existingInvoice.notes ?? ""),
        items: Array.isArray(existingInvoice.items)
        ? existingInvoice.items.map((i) => ({
            description: i.description ?? "",
            quantity: i.quantity ?? 1,
            unitPrice: i.unitPrice ?? 0,
          }))
        : [
            {
              description: "",
              quantity: 1,
              unitPrice: 0,
            },
          ],
      });
    }

    else if (hasInvoiceId && existingInvoice && isCopyMode) {
      sessionStorage.setItem(
        "copy_invoice",
        JSON.stringify({
          ...(existingInvoice as any),
          id: undefined,
          invoiceNumber: undefined,
          issueDate: invoiceToday,
          dueDate: "",
          status: "draft",
          notes: "",
        })
      );

      setLocation("/invoices/new");
    }

    else {
  const copied = sessionStorage.getItem("copy_invoice");
  if (copied) {
    const data = JSON.parse(copied);
    reset({
      createdBy: user?.id ? String(user.id) : "",
      clientId: String(data.clientId ?? ""),
      issueDate: data.issueDate?.split("T")[0] ?? "",
      dueDate: "",
      status: "draft",
      importerExporterName: data.importerExporterName ?? "",
      taxRate: data.taxRate,
      advancePayment: 0,
      shipmentRef: String(data.shipmentRef ?? ""),
      billOfLading: String(data.billOfLading ?? ""),
      packageCount: data.packageCount ?? undefined,
      shipmentWeight: data.shipmentWeight ?? undefined,
      portOfEntry: String(data.portOfEntry ?? ""),
      notes: String(data.notes ?? ""),
      items: data.items?.map((i: any) => ({
        description: i.description,
        quantity: i.quantity,
        unitPrice: i.unitPrice,
      })) ?? [],
    });
    sessionStorage.removeItem("copy_invoice");
    setFocusCopiedShipment(true);
  }
  if (!isEdit && !sessionStorage.getItem("copy_invoice") && user?.id) {
    setValue("createdBy", String(user.id));
  }
}

  }, [hasInvoiceId, isEdit, existingInvoice, isCopyMode, reset, setLocation, setValue, user?.id]);

  // Apply the requested destination once per invoice navigation.
  useEffect(() => {
    if (!isEdit || !existingInvoice) return;
    const navigationKey = `${invoiceId}:${search}`;
    if (attachmentNavigationRef.current === navigationKey) return;
    const showAttachments = new URLSearchParams(search).get("section") === "attachments";
    let secondFrame = 0;
    const frame = window.requestAnimationFrame(() => {
      const section = attachmentsSectionRef.current;
      if (!section) return;
      section.open = showAttachments;
      secondFrame = window.requestAnimationFrame(() => {
        if (showAttachments) {
          section.focus({ preventScroll: true });
          section.scrollIntoView({ behavior: "smooth", block: "start" });
        } else {
          invoiceStartRef.current?.scrollIntoView({ behavior: "instant", block: "start" });
        }
        attachmentNavigationRef.current = navigationKey;
      });
    });
    return () => {
      window.cancelAnimationFrame(frame);
      window.cancelAnimationFrame(secondFrame);
    };
  }, [search, isEdit, invoiceId, existingInvoice]);

  // Focus once, after copied values and input refs have been rendered.
  useEffect(() => {
    if (!focusCopiedShipment) return;
    const frame = window.requestAnimationFrame(() => {
      setFocus("shipmentRef");
      setFocusCopiedShipment(false);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusCopiedShipment, setFocus]);

  useEffect(() => {
  if (!isEdit && user?.id) {
    setValue("createdBy", String(user.id));
  }
}, [isEdit, user?.id, users.length, setValue]);

  useEffect(() => {
    fetchAuditLogs();
  }, [invoiceId, isEdit]);


  const itemsWatch = watch("items") || [];
  const taxRateWatch = watch("taxRate") || 0;
  const advancePaymentWatch = watch("advancePayment") || 0;
  const combinedAdvance = Number(advancePaymentWatch) + receiptPaid - releasedCents / 100;

  function updateCombinedAdvance(input: string) {
    const value = Number(input);
    if (!Number.isFinite(value) || value < 0) return;
    const currentDirect = Math.round(Number(advancePaymentWatch) * 100);
    const target = Math.round(value * 100);
    const maximum = Math.round((Number(existingInvoice?.advancePayment ?? 0) + receiptPaid) * 100);
    if (target > maximum) return;
    let receiptBudget = Math.max(0, target - currentDirect);
    const next: Record<number, number> = {};
    for (const receipt of appliedReceipts) {
      const kept = Math.min(receipt.amount, receiptBudget);
      if (kept !== receipt.amount) next[receipt.id] = kept;
      receiptBudget -= kept;
    }
    setPaymentEdit({ invoiceId, reductions: next, input });
    const retained = appliedReceipts.reduce((sum, receipt) => sum + (next[receipt.id] ?? receipt.amount), 0);
    const direct = (target - retained) / 100;
    setValue("advancePayment", direct, { shouldDirty: true, shouldValidate: true });
  }

  const shipmentRefWatch = watch("shipmentRef");
  const declarationBaseNumber = getDeclarationBaseNumber(shipmentRefWatch);
  const [duplicateField, setDuplicateField] = useState<"shipment" | "bill" | null>(null);
  const billOfLadingWatch = watch("billOfLading");
  const duplicateDeclarationBase = getDeclarationBaseNumber(
    String(shipmentRefWatch ?? "").replace(/^\s*\(\d+\)\s*/, "")
  );
  const duplicateShipmentBase = duplicateField === "shipment" && duplicateDeclarationBase.length === 14 ? duplicateDeclarationBase : "";
  const normalizedDuplicateBill = String(billOfLadingWatch ?? "").trim().toUpperCase();
  const duplicateBill = duplicateField === "bill" && normalizedDuplicateBill.length > 0 ? normalizedDuplicateBill : "";
  const duplicateExcludeId = isEdit ? invoiceId : 0;
  const duplicateKey = JSON.stringify([duplicateShipmentBase, duplicateBill, duplicateExcludeId]);
  const [duplicateCheck, setDuplicateCheck] = useState<{
    key: string;
    result: DuplicateInvoiceResult;
    failed: boolean;
  } | null>(null);

  useEffect(() => {
    if (!duplicateShipmentBase && !duplicateBill) {
      setDuplicateCheck(null);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams();
        if (duplicateShipmentBase) params.set("shipmentRef", duplicateShipmentBase);
        if (duplicateBill) params.set("billOfLading", duplicateBill);
        if (duplicateExcludeId) params.set("excludeInvoiceId", String(duplicateExcludeId));
        const response = await fetch(`${import.meta.env.VITE_API_BASE_URL}/api/invoices/duplicate-check?${params}`, {
          headers: { Authorization: `Bearer ${sessionStorage.getItem("auth_token")}` },
          signal: controller.signal,
          cache: "no-store",
        });
        if (!response.ok) throw new Error("Duplicate check failed");
        const result: DuplicateInvoiceResult = await response.json();
        if (!Array.isArray(result.shipmentMatches) || !Array.isArray(result.billMatches)) {
          throw new Error("Invalid duplicate check result");
        }
        if (!controller.signal.aborted) setDuplicateCheck({ key: duplicateKey, result, failed: false });
      } catch {
        if (!controller.signal.aborted) {
          setDuplicateCheck({ key: duplicateKey, result: { shipmentMatches: [], billMatches: [] }, failed: true });
        }
      }
    }, 500);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [duplicateShipmentBase, duplicateBill, duplicateExcludeId, duplicateKey]);

  // Hide results immediately when the typed references change.
  const currentDuplicateCheck = duplicateCheck?.key === duplicateKey ? duplicateCheck : null;

  const attachmentRows = attachmentLayout.rows.map(row => ({
    ...row,
    files: attachments.filter(entry => attachmentFileRow(attachmentLayout, entry) === row.key),
    pendingFiles: pendingAttachments.filter(entry => pendingRowKey(entry) === row.key),
  }));
  const canViewInvoiceAuditLog =
    user?.role === "admin" || Boolean((user as any)?.permissions?.canViewInvoiceAuditLog);
  const showInvoiceAuditLog = Boolean(isEdit && canViewInvoiceAuditLog && auditLogs.length > 0);
  const attachmentButtonCls =
    "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-60";
  const attachmentDeleteButtonCls =
    "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-destructive/30 text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-60";

  const subtotal = itemsWatch.reduce(
    (acc, item) =>
      acc + Number(item.quantity || 0) * Number(item.unitPrice || 0),
    0
  );
  const taxAmount = subtotal * (Number(taxRateWatch) / 100);
  const total = subtotal + taxAmount - Number(advancePaymentWatch);
  const isPaidInvoice = !isCopyMode && existingInvoice?.status === "paid" && watch("status") === "paid";

  function normalizeDeclarationFullNumber(value: string | null | undefined) {
    return String(value ?? "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "");
  }

  const warnInvalidDeclaration = () => {
    toast({
      title: isAR ? "رقم البيان غير صحيح" : "Invalid declaration number",
      description: isAR ? "أدخل رقم بيان أساسيًا من 14 حرفًا أو رقمًا يتضمن أرقامًا. يمكنك إضافة لاحقة مثل ‎-1 أو ‎/1 أو (1)." : "Enter a 14-character alphanumeric declaration containing digits. You can add a suffix such as -1, /1, or (1).",
      variant: "destructive",
      duration: 5000,
    });
  };

  const checkingReferencesBeforeSave = useRef(false);

  const onSubmit = async (data: InvoiceFormValues, receiptCorrection?: ReceiptCorrection, advanceAllocation?: AdvanceAllocation, closingPayment?: ClosingPayment) => {
    if (createMut.isPending || updateMut.isPending || allocationBusy || attachmentBusy || attachmentsLoading || uploadLockRef.current) return;
    if (saveIntent.current.status) data = { ...data, status: saveIntent.current.status };
    if (String(data.shipmentRef ?? "").trim() && !isValidDeclarationNumber(data.shipmentRef)) {
      warnInvalidDeclaration();
      setFocus("shipmentRef");
      return;
    }
    const shipmentRef = getDeclarationBaseNumber(String(data.shipmentRef ?? "").replace(/^\s*\(\d+\)\s*/, ""));
    const bill = String(data.billOfLading ?? "").trim().toUpperCase();
    const referencesChanged = !isEdit || isCopyMode ||
      data.shipmentRef !== (existingInvoice?.shipmentRef ?? "") ||
      data.billOfLading !== (existingInvoice?.billOfLading ?? "");
    if (isDesktop && referencesChanged && !advanceAllocation && !receiptCorrection && data.status !== "cancelled" &&
        (shipmentRef.length === 14 || bill)) {
      if (checkingReferencesBeforeSave.current) return;
      checkingReferencesBeforeSave.current = true;
      if (closingPayment) setCheckingClosingReferences(true);
      const before = JSON.stringify(getValues());
      try {
        const params = new URLSearchParams();
        if (shipmentRef.length === 14) params.set("shipmentRef", shipmentRef);
        if (bill) params.set("billOfLading", bill);
        if (isEdit && !isCopyMode) params.set("excludeInvoiceId", String(invoiceId));
        const response = await fetch(`${import.meta.env.VITE_API_BASE_URL}/api/invoices/duplicate-check?${params}`, {
          headers: { Authorization: `Bearer ${sessionStorage.getItem("auth_token")}` },
          cache: "no-store", signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw new Error("Reference check failed");
        const matches: DuplicateInvoiceResult = await response.json();
        const match = [...matches.shipmentMatches, ...matches.billMatches][0];
        if (JSON.stringify(getValues()) !== before) return;
        if (match) {
          reportLedgerHealth("invoice-possible-match", "invoice", match.id);
          if (!window.confirm(isAR
            ? `هناك رقم بيان أو بوليصة مطابق في الفاتورة ${match.invoiceNumber}. هل تريد حفظ الفاتورة الحالية؟`
            : `Invoice ${match.invoiceNumber} has a matching declaration or bill of lading. Save the current invoice?`)) return;
        }
      } catch {
        if (JSON.stringify(getValues()) !== before) return;
        toast({ title: isAR ? "تعذّر فحص تكرار رقم البيان أو البوليصة" : "Could not check for duplicate references" });
      } finally {
        checkingReferencesBeforeSave.current = false;
        if (closingPayment) setCheckingClosingReferences(false);
      }
    }
    const gross = data.items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0);
    const grossWithTax = Number((gross + gross * (Number(data.taxRate ?? 0) / 100)).toFixed(2));
    if (!advanceAllocation && Number((data.advancePayment ?? 0).toFixed(2)) > grossWithTax) {
      if (data.status === "draft" || data.status === "cancelled") {
        toast({ title: isAR ? "اختر حالة صادرة لحفظ الدفعة الزائدة" : "Select Issued to save the excess advance", variant: "destructive" });
        return;
      }
      setAdvanceRequestId(crypto.randomUUID());
      setAdvancePriority("current-first");
      setAdvanceMethod("");
      setAdvanceClient({ id: Number(data.clientId), currentName: (data.importerExporterName ?? "").trim() });
      setAdvanceImporter("");
      setAdvancePreview(null);
      setAdvanceError("");
      return;
    }
    if (pendingAttachmentsRef.current.length > 0) {
      const base = attachmentDeclarationBase(String(data.shipmentRef || ""));
      if (base.length !== 14) {
        toast({ title: isAR ? "أدخل رقم بيان صحيحًا من 14 حرفًا أو رقمًا أولًا" : "Enter a valid 14-character declaration number first", variant: "destructive" });
        setFocus("shipmentRef");
        return;
      }
      if (pendingAttachmentsRef.current.some((entry) => entry.selectedBase !== base)) {
        if (!window.confirm(isAR ? "تغيّر رقم البيان. هل تريد ربط المرفقات المختارة بالرقم الجديد؟" : "Declaration number changed. Link selected attachments to the new number?")) return;
        updatePendingAttachments(pendingAttachmentsRef.current.map((entry) => ({ ...entry, selectedBase: base })));
      }
    }
    if (data.status === "draft") data = {...data, dueDate:null};
    submittedValuesRef.current = JSON.stringify(getValues());
    pendingShipmentRefRef.current = String(data.shipmentRef ?? "").trim();
    pendingSuggestionsRef.current = {
      importerExporterName: data.importerExporterName ?? "",
      portOfEntry: data.portOfEntry ?? "",
    };

    if (isEdit || savedAttachmentContextRef.current) {
        updateMut.mutate({
          id: isEdit ? invoiceId : savedAttachmentContextRef.current!.invoiceId,
          data: {
            ...data,
            ...(advanceAllocation ? { advanceAllocation } : {}),
            ...(closingPayment ? { closingPayment } : {}),
            ...(releasedCents > 0 ? { receiptReductions: appliedReceipts
              .filter((receipt) => (reductions[receipt.id] ?? receipt.amount) < receipt.amount)
              .map((receipt) => ({ id: receipt.id, before: receipt.amount, after: reductions[receipt.id] })) } : {}),
            ...(receiptCorrection ? { receiptCorrection } : {}),
            createdBy: Number(data.createdBy),
          } as any,
        });
      } else {
        createMut.mutate({
          data: {
            ...data,
            ...(advanceAllocation ? { advanceAllocation } : {}),
            ...(closingPayment ? { closingPayment } : {}),
            createdBy: Number(data.createdBy),
          } as any,
        });
      }
  };

  const closingSubtotal = closingInvoice?.items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0) ?? 0;
  const closingTotal = Number((closingSubtotal + closingSubtotal * (Number(closingInvoice?.taxRate ?? 0) / 100)).toFixed(2));
  const closingRemaining = Math.round(closingTotal * 100) -
    Math.round(Number((closingInvoice?.advancePayment ?? 0).toFixed(2)) * 100) -
    (closingInvoiceId ? closingQuery.data?.receiptCents ?? 0 : 0);
  const closingReceipts = closingInvoiceId ? closingQuery.data?.receipts ?? [] : [];
  const closingReceipt = closingReceipts.find(receipt => receipt.id === closingReceiptId);
  const closingBusy = createMut.isPending || updateMut.isPending || checkingClosingReferences;
  const closingMoney = (cents: number) => formatCurrency(cents / 100, currencySymbol, lang);

  function requestClosingPayment(values: InvoiceFormValues) {
    if (closingBusy || checkingReferencesBeforeSave.current || allocationBusy || attachmentBusy || attachmentsLoading) return;
    if (releasedCents > 0) {
      toast({ title: isAR ? "احفظ تعديلات توزيع الدفعات قبل تسجيل السداد." : "Save payment allocation changes before closing the invoice.", variant: "destructive" });
      return;
    }
    const gross = values.items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0);
    if (Number((values.advancePayment ?? 0).toFixed(2)) > Number((gross + gross * ((values.taxRate ?? 0) / 100)).toFixed(2))) {
      saveIntent.current = { status: "paid", preview: "paid" };
      void onSubmit({ ...values, status: "paid" });
      return;
    }
    setClosingError("");
    setClosingReceiptId(null);
    setClosingMethod("cash");
    setClosingNotes("");
    setClosingInvoice(values);
  }

  async function confirmClosingPayment() {
    if (!closingInvoice || closingBusy || closingRemaining < 0 ||
        (closingInvoiceId && (!closingQuery.isSuccess || closingQuery.isFetching)) ||
        (closingRemaining > 0 && !can("canEditReceipts")) ||
        (closingReceiptId !== null && !closingReceipt)) return;
    const updateReceiptDate = closingReceipt && closingRemaining > 0
      ? await paymentDates.ask(closingReceipt.date, closingMethod) : false;
    if (updateReceiptDate === null) return;
    setClosingError("");
    saveIntent.current = { status: "paid", preview: "paid" };
    void onSubmit({ ...closingInvoice, status: "paid" }, undefined, undefined, {
      updateReceiptDate,
      paymentMethod: closingMethod,
      notes: closingNotes,
      remainingCents: closingRemaining,
      receiptId: closingReceipt?.id ?? null,
      expectedReceiptCents: closingReceipt?.cents ?? null,
    });
  }

  const handleInvoiceValidationError = () => {
    const items = getValues("items") ?? [];
    const emptyItems = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => !String(item?.description ?? "").trim())
      .map(({ index }) => index + 1);
    const zeroAmountItems = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => Number(item?.unitPrice ?? 0) === 0)
      .map(({ index }) => index + 1);

    if (emptyItems.length === 0 && zeroAmountItems.length === 0) return;

    const messages = [
      ...(emptyItems.length ? [isAR
        ? `وصف البند فارغ في البند رقم: ${emptyItems.join("، ")}.`
        : `Description is empty in item(s): ${emptyItems.join(", ")}.`] : []),
      ...(zeroAmountItems.length ? [isAR
        ? `مبلغ البند يساوي صفرًا في البند رقم: ${zeroAmountItems.join("، ")}. راجع المبلغ قبل الحفظ.`
        : `The amount is zero in item(s): ${zeroAmountItems.join(", ")}. Review the amount before saving.`] : []),
    ];

    toast({
      title: isAR ? "لا يمكن حفظ الفاتورة" : "Invoice cannot be saved",
      description: messages.join(" "),
      variant: "destructive",
      duration: 5000,
    });
  };

  const requestSave = (values: InvoiceFormValues) => {
    if (checkingReferencesBeforeSave.current) return;
    if (isEdit && existingInvoice && existingInvoice.status !== "cancelled" && values.status === "cancelled") {
      setInvoiceConfirmation({ action: "cancel-with-receipts", values });
      return;
    }
    if (isEdit && existingInvoice?.status === "paid" && values.status === "issued") {
      setInvoiceConfirmation({ action: "reopen-paid", values });
      return;
    }
    if (isDesktop && canIssueForPrint && values.status === "draft" &&
        (!existingInvoice || isCopyMode || existingInvoice.status === "draft")) {
      setInvoiceConfirmation({ action: "issue-on-save", values });
      return;
    }
    const previousStatus = isCopyMode ? undefined : existingInvoice?.status;
    const transition = values.status !== previousStatus;
    if (isDesktop && canIssueForPrint && transition && values.status === "paid") {
      requestClosingPayment(values);
      return;
    }
    if (isDesktop && canIssueForPrint && previousStatus === "issued" && values.status === "issued") {
      setInvoiceConfirmation({ action: "pay-on-save", values });
      return;
    }
    saveIntent.current = {
      preview: transition && (values.status === "issued" || values.status === "paid")
        ? values.status : "none",
    };
    void onSubmit(values);
  };

  const answerInvoiceConfirmation = (confirmed: boolean) => {
    const confirmation = invoiceConfirmation;
    if (!confirmation || confirmation.action === "print-declined") return;
    if (confirmation.action === "print") {
      if (!confirmed) {
        setInvoiceConfirmation({ action: "print-declined" });
        return;
      }
      setInvoiceConfirmation(null);
      saveIntent.current = { status: "issued", preview: "issued" };
      void handleSubmit((values) => onSubmit(values), handleInvoiceValidationError)();
      return;
    }
    setInvoiceConfirmation(null);
    if (confirmation.action === "reopen-paid" || confirmation.action === "cancel-with-receipts") {
      if (confirmed) {
        saveIntent.current = { preview: "none" };
        void onSubmit(confirmation.values);
      }
      return;
    }
    if (confirmation.action === "pay-on-save") {
      if (confirmed) requestClosingPayment({ ...confirmation.values, status: "paid" });
      else {
        saveIntent.current = { preview: "none" };
        void onSubmit(confirmation.values);
      }
      return;
    }
    saveIntent.current = confirmed
      ? { status: "issued", preview: "issued" }
      : { status: "draft", preview: "none" };
    void onSubmit(confirmation.values);
  };

  const requestPrint = () => {
    if (!existingInvoice || existingInvoice.status === "cancelled") return;
    if (existingInvoice.status === "draft") {
      if (canIssueForPrint) {
        setInvoiceConfirmation({ action: "print" });
      } else {
        toast({ title: isAR ? "يلزم إصدار الفاتورة للطباعة" : "Issue the invoice before printing", variant: "destructive" });
      }
      return;
    }
    openSavedInvoicePreview(invoiceId, true);
  };

  const applyTemplate = (index: number, templateIdStr: string) => {
    if (!templateIdStr) return;
    const template = templates?.find((t) => t.id === parseInt(templateIdStr));
    if (template) {
      setValue(`items.${index}.description`, template.description);
      setValue(`items.${index}.unitPrice`, template.defaultUnitPrice);
    }
  };

  const persistAttachmentLayout = async (base: string): Promise<boolean> => {
    if (!base || user?.role === "client") return true;
    const snapshot = attachmentLayoutRef.current;
    try {
      const token = sessionStorage.getItem("auth_token");
      const response = await fetch(`${getAttachmentApiBase()}/layout/${encodeURIComponent(base)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(snapshot),
      });
      if (!response.ok) throw new Error(`Attachment layout save failed (${response.status})`);
      if (attachmentLayoutRef.current === snapshot) setAttachmentLayout(snapshot, false);
      return true;
    } catch (error) {
      setAttachmentLayout(attachmentLayoutRef.current, true);
      toast({ title: isAR ? "تعذر حفظ ترتيب المرفقات" : "Unable to save attachment rows", description: error instanceof Error ? error.message : String(error), variant: "destructive" });
      return false;
    }
  };

  const fetchAttachments = async (baseNumber = declarationBaseNumber): Promise<boolean> => {
    const requestId = ++attachmentFetchIdRef.current;
    const savedBase = savedAttachmentContextRef.current?.declarationBaseNumber || getDeclarationBaseNumber(existingInvoice?.shipmentRef);
    if (((!isEdit || !invoiceId) && !savedAttachmentContextRef.current) || !baseNumber || (baseNumber.length !== 14 && baseNumber !== savedBase)) {
      replaceAttachments([]);
      setAttachmentsLoading(false);
      return true;
    }
    const previousBase = attachmentLayoutBaseRef.current;
    const scopeChanged = previousBase !== baseNumber;
    const previousFiles = attachmentsRef.current;
    if (scopeChanged) {
      replaceAttachments([]);
      setSelectedAttachmentRows([]);
    }
    try {
      setAttachmentsLoading(true);
      const token = sessionStorage.getItem("auth_token");
      const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
      const [response, layoutResponse] = await Promise.all([
        fetch(`${getAttachmentApiBase()}/${encodeURIComponent(baseNumber)}`, { headers, cache: "no-store" }),
        scopeChanged ? fetch(`${getAttachmentApiBase()}/layout/${encodeURIComponent(baseNumber)}`, { headers, cache: "no-store" }) : Promise.resolve(null),
      ]);
      if (!response.ok) throw new Error(`Attachments request failed with status ${response.status}`);
      if (layoutResponse && !layoutResponse.ok) throw new Error(`Attachment rows request failed with status ${layoutResponse.status}`);
      const data: InvoiceAttachment[] = await response.json();
      if (!Array.isArray(data)) throw new Error("Invalid attachments response");
      const stored: { layout: AttachmentLayout | null } | null = layoutResponse ? await layoutResponse.json() : null;
      if (requestId !== attachmentFetchIdRef.current) return false;
      let next = attachmentLayoutRef.current;
      if (scopeChanged) {
        // New unsaved rows are kept. A different declaration never inherits old saved files.
        const draft = next;
        const preserveDraft = previousBase === null && (!isEdit || attachmentLayoutDirtyRef.current);
        const selectedFiles = pendingAttachmentsRef.current;
        const preserveKeys = new Set(selectedFiles.map(pendingRowKey));
        if (preserveDraft) for (const row of draft.rows) {
          if (row.nature !== undefined || !/^empty-[0-6]$/.test(row.key)) preserveKeys.add(row.key);
        }
        if (preserveDraft && !stored?.layout && !data.length) {
          next = { rows: draft.rows, assignments: [] };
        } else {
          next = reconcileAttachmentLayout(stored?.layout ?? defaultAttachmentLayout(), data);
          const remap = new Map<string, string>();
          for (const row of draft.rows) {
            if (!preserveKeys.has(row.key)) continue;
            const key = next.rows.some(entry => entry.key === row.key) ? `row-${crypto.randomUUID()}` : row.key;
            remap.set(row.key, key);
            next = addAttachmentRow(next, key, getRowNature(row.key, draft, previousFiles, selectedFiles));
          }
          if (remap.size) updatePendingAttachments(selectedFiles.map(entry => ({ ...entry, rowKey: remap.get(pendingRowKey(entry)) || pendingRowKey(entry) })));
        }
        attachmentLayoutBaseRef.current = baseNumber;
        setAttachmentLayout(next, preserveDraft || selectedFiles.length > 0);
      }
      next = reconcileAttachmentLayout(next, data, pendingAttachmentsRef.current.map(pendingRowKey));
      replaceAttachments(data);
      setAttachmentLayout(next);
      return true;
    } catch (error) {
      if (requestId !== attachmentFetchIdRef.current) return false;
      console.error("Failed to load attachments:", error);
      toast({ title: isAR ? "تعذر تحميل المرفقات" : "Failed to load attachments", description: error instanceof Error ? error.message : String(error), variant: "destructive" });
      return false;
    } finally {
      if (requestId === attachmentFetchIdRef.current) setAttachmentsLoading(false);
    }
  };

  useEffect(() => {
    if (!uploadLockRef.current && !attachmentBusy) void fetchAttachments(declarationBaseNumber);
  }, [declarationBaseNumber, invoiceId, isEdit, attachmentBusy]);

  function rememberSavedAttachmentContext(data: any): AttachmentSaveContext {
    const declarationNumber = String(data?.shipmentRef ?? pendingShipmentRefRef.current).trim();
    const context = {
      invoiceId: Number(data?.id || invoiceId || savedAttachmentContextRef.current?.invoiceId),
      declarationNumber,
      declarationBaseNumber: attachmentDeclarationBase(declarationNumber),
    };
    savedAttachmentContextRef.current = context;
    setSavedAttachmentContext(context);
    if (pendingAttachmentsRef.current.length > 0) updatePendingAttachments(pendingAttachmentsRef.current.map((entry) => ({ ...entry, selectedBase: context.declarationBaseNumber })));
    return context;
  }

  const savePendingAttachments = async (context: AttachmentSaveContext): Promise<boolean> => {
    const base = context.declarationBaseNumber;
    if (!base && !pendingAttachmentsRef.current.length) return true;
    const hasNatureEdits = attachmentsRef.current.some(file => {
      const current = attachmentLayoutRef.current;
      const row = current.rows.find(r => r.key === attachmentFileRow(current, file));
      return row?.nature !== undefined && row.nature.trim() !== attachmentNature(file.category, isAR);
    });
    // Unrelated invoice saves must not depend on a layout request.
    if (!pendingAttachmentsRef.current.length && !attachmentLayoutDirtyRef.current && !hasNatureEdits) return true;
    if (uploadLockRef.current) return false;
    uploadLockRef.current = true;
    setAttachmentBusy(true);
    try {
      if (attachmentLayoutBaseRef.current !== base && !(await fetchAttachments(base))) throw new Error(isAR ? "تعذر تحميل ترتيب المرفقات" : "Unable to load attachment rows");
      const layout = attachmentLayoutRef.current;
      const natureEdits = attachmentsRef.current.flatMap(attachment => {
        const row = layout.rows.find(r => r.key === attachmentFileRow(layout, attachment));
        return row?.nature !== undefined && row.nature.trim() !== attachmentNature(attachment.category, isAR)
          ? [{ attachment, value: row.nature.trim() }] : [];
      });
      const api = (window as any).electronAPI;
      const token = sessionStorage.getItem("auth_token");
      for (const { attachment, value } of natureEdits) {
        const response = await fetch(`${getAttachmentApiBase()}/${attachment.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ category: value || "other" }),
        });
        if (!response.ok) {
          const result = await response.json().catch(() => ({}));
          throw new Error(result?.error || (isAR ? "تعذر حفظ طبيعة المرفق" : "Unable to save attachment nature"));
        }
        rememberSuggestion(ATTACHMENT_NATURE_SUGGESTIONS_KEY, value);
      }
      const rowOrder = attachmentLayoutRef.current.rows.map(row => row.key);
      const complete = !pendingAttachmentsRef.current.length || await persistPendingInvoiceAttachments(
        [...pendingAttachmentsRef.current].sort((a, b) => rowOrder.indexOf(pendingRowKey(a)) - rowOrder.indexOf(pendingRowKey(b))), context,
        {
          saveFile: (input, entry) => entry.browserFile
            ? saveBrowserAttachment(getAttachmentApiBase(), context.invoiceId, input.storedName, entry.browserFile, token)
            : api.saveAttachmentFile(input),
          registerFile: async (body, entry) => {
            const response = await fetch(getAttachmentApiBase(), {
              method: "POST",
              headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
              body: JSON.stringify(body),
            });
            const result = await response.json().catch(() => ({}));
            if (!response.ok || !Number.isSafeInteger(result.id)) throw new Error(result?.error || (isAR ? "تعذر تسجيل المرفق" : "Unable to register attachment"));
            // A duplicate keeps its original row and existing sync identity.
            if (response.status === 201 || !attachmentsRef.current.some(file => attachmentFileKey(file) === attachmentFileKey(result))) {
              setAttachmentLayout(assignAttachmentFile(attachmentLayoutRef.current, result, pendingRowKey(entry)), true);
            }
          },
        },
        (key, entry) => {
          if (!entry) {
            const savedEntry = pendingAttachmentsRef.current.find(item => item.key === key);
            if (savedEntry) rememberSuggestion(ATTACHMENT_NATURE_SUGGESTIONS_KEY, attachmentNature(savedEntry.category, isAR));
          }
          updatePendingAttachments(entry
            ? pendingAttachmentsRef.current.map(item => item.key === key ? entry : item)
            : pendingAttachmentsRef.current.filter(item => item.key !== key));
        },
      );
      const refreshed = await fetchAttachments(base);
      const layoutSaved = await persistAttachmentLayout(base);
      if (!refreshed) setAttachmentLayout(attachmentLayoutRef.current, true);
      const allSaved = complete && refreshed && layoutSaved;
      if (!allSaved) toast({ title: isAR ? "الفاتورة محفوظة، بعض المرفقات تحتاج إلى إعادة المحاولة" : "Invoice saved; some attachments need retrying", variant: "destructive" });
      setAttachmentSaveFailed(!allSaved);
      return allSaved;
    } catch (error) {
      setAttachmentSaveFailed(true);
      toast({ title: isAR ? "الفاتورة محفوظة، تعذر حفظ المرفقات" : "Invoice saved; attachments failed", description: error instanceof Error ? error.message : String(error), variant: "destructive" });
      return false;
    } finally {
      uploadLockRef.current = false;
      setAttachmentBusy(false);
    }
  };

  const retryPendingAttachments = async () => {
    const context = savedAttachmentContextRef.current;
    if (!context || createMut.isPending || updateMut.isPending || uploadLockRef.current) return;
    if (attachmentDeclarationBase(String(getValues("shipmentRef") || "")) !== context.declarationBaseNumber || pendingAttachmentsRef.current.some((entry) => entry.selectedBase !== context.declarationBaseNumber)) {
      toast({ title: isAR ? "احفظ تغيير رقم البيان أولًا" : "Save the declaration number change first", variant: "destructive" });
      return;
    }
    const complete = await savePendingAttachments(context);
    if (complete) {
      toast({ title: isAR ? "تم حفظ المرفقات" : "Attachments saved" });
      if (!isDirty) {
        markChangesSaved();
        if (!isEdit) setLocation("/invoices");
      }
    }
  };

  const handleAddAttachmentClick = async (nature: string, rowKey: string) => {
    if (attachmentBusy || attachmentsLoading || uploadLockRef.current || createMut.isPending || updateMut.isPending || user?.role === "client") return;
    const base = attachmentDeclarationBase(String(getValues("shipmentRef") || ""));
    if (!isValidDeclarationNumber(getValues("shipmentRef"))) {
      warnInvalidDeclaration();
      setFocus("shipmentRef");
      return;
    }
    const api = (window as any).electronAPI;
    uploadLockRef.current = true;
    try {
      setAttachmentBusy(true);
      const selected: AttachmentSelectResult & { files?: (AttachmentSelectResult & { browserFile?: File })[] } =
        api?.selectAttachmentFile && api?.saveAttachmentFile
          ? await api.selectAttachmentFile()
          : await selectBrowserAttachments();
      if (selected.error) throw new Error(selected.error);
      if (selected.canceled) return;
      const next = [...pendingAttachmentsRef.current];
      const currentRow = attachmentLayoutRef.current.rows.find(row => row.key === rowKey);
      const previousFile = attachmentsRef.current.find(file => attachmentFileRow(attachmentLayoutRef.current, file) === rowKey);
      const category = currentRow?.nature === undefined && previousFile?.category ? previousFile.category : (nature.trim() || "other");
      const rejected: string[] = [];
      const files: (AttachmentSelectResult & { browserFile?: File })[] =
        selected.files?.length ? selected.files : [selected];
      for (const file of files) {
        const extension = (file.ext || getFileExtension(file.fileName || "")).toLowerCase();
        if (!file.filePath || !file.fileName || !ALLOWED_ATTACHMENT_EXTENSIONS.has(extension) || !Number.isFinite(file.size) || Number(file.size) <= 0 || Number(file.size) > ATTACHMENT_MAX_SIZE_BYTES) {
          rejected.push(file.fileName || "?");
          continue;
        }
        if (next.some(entry => entry.filePath === file.filePath)) continue;
        next.push({
          key: crypto.randomUUID(), rowKey, filePath: file.filePath, browserFile: file.browserFile, fileName: file.fileName, size: Number(file.size),
          extension, category, selectedBase: base,
          storedName: `${crypto.randomUUID()}-${sanitizeStoredFileName(file.fileName)}`,
        });
      }
      if (next.length !== pendingAttachmentsRef.current.length) {
        if (!previousFile) setAttachmentLayout(setRowNature(attachmentLayoutRef.current, rowKey, nature), true);
        else setAttachmentLayout(attachmentLayoutRef.current, true);
        updatePendingAttachments(next);
      }
      if (rejected.length) toast({ title: isAR ? "بعض الملفات غير مدعومة أو تتجاوز 5MB" : "Some files are unsupported or exceed 5MB", description: rejected.join(", "), variant: "destructive", duration: 5000 });
    } catch (error) {
      toast({ title: isAR ? "تعذر اختيار المرفقات" : "Unable to select attachments", description: error instanceof Error ? error.message : String(error), variant: "destructive" });
    } finally {
      uploadLockRef.current = false;
      setAttachmentBusy(false);
    }
  };

  const openPendingAttachment = async (entry: PendingInvoiceAttachment) => {
    try {
      if (entry.browserFile) {
        const url = URL.createObjectURL(entry.browserFile);
        const link = document.createElement("a");
        link.href = url;
        link.download = entry.fileName;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
        return;
      }
      const api = (window as any).electronAPI;
      if (!api?.openSelectedAttachmentFile) throw new Error(isAR ? "واجهة فتح المستند غير متاحة" : "Document opening is unavailable");
      const result = await api.openSelectedAttachmentFile(entry.filePath);
      if (!result?.ok) throw new Error(result?.error || "Unable to open document");
    } catch (error) {
      toast({ title: isAR ? "تعذر فتح المستند" : "Unable to open document", description: error instanceof Error ? error.message : String(error), variant: "destructive" });
    }
  };

  const handleOpenAttachment = async (attachment: InvoiceAttachment, recover = false) => {
    if (openingAttachmentIdsRef.current.has(attachment.id)) return;
    const api = (window as any).electronAPI;
    // Lock synchronously before React renders, including rapid double clicks.
    openingAttachmentIdsRef.current.add(attachment.id);
    setOpeningAttachmentIds(new Set(openingAttachmentIdsRef.current));
    const progress = toast({
      title: recover ? (isAR ? "جارٍ البحث عن المرفق…" : "Searching for attachment…") : (isAR ? "جارٍ فتح المرفق…" : "Opening attachment…"),
      duration: 5000,
    });
    try {
      if (recover) {
        const recovery = await api.recoverAttachmentFile({ ...attachment, arabic: isAR });
        if (recovery.canceled) return;
        if (!recovery.ok) throw new Error(recovery.error || (isAR ? "تعذرت استعادة المرفق" : "Could not restore attachment"));
      }
      if (!api?.openAttachmentFile) {
        const token = sessionStorage.getItem("auth_token");
        if (!token || !attachment.syncId) {
          throw new Error(isAR ? "يلزم تسجيل الدخول وتوفر بيانات مزامنة المرفق" : "Sign-in and attachment sync metadata are required");
        }
        const response = await fetch(`${getAttachmentApiBase()}/file/${encodeURIComponent(attachment.syncId)}`, {
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        if (response.status === 404) {
          throw new Error(isAR ? "ملف المرفق غير متوفر على خادم الويب" : "The attachment file is unavailable on the web server");
        }
        if (!response.ok) throw new Error(isAR ? `تعذّر تنزيل المرفق (${response.status})` : `Attachment download failed (${response.status})`);
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement("a");
        link.href = url;
        link.download = attachment.fileName || "attachment";
        document.body.append(link);
        try {
          link.click();
        } finally {
          link.remove();
          window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
        }
        return;
      }
      if (!attachment.relativePath) {
        throw new Error(isAR ? "مسار المرفق غير متوفر" : "Attachment path is unavailable");
      }
      const result: AttachmentSaveResult = await api.openAttachmentFile({
        relativePath: attachment.relativePath,
        syncId: attachment.syncId,
        fileHash: attachment.fileHash,
        fileSize: attachment.fileSize,
        storedName: attachment.storedName,
        declarationBaseNumber: attachment.declarationBaseNumber,
      });
      if (result.ok || result.missing) {
        setMissingAttachmentIds(previous => {
          const next = new Set(previous);
          if (result.missing) next.add(attachment.id);
          else next.delete(attachment.id);
          return next;
        });
      }
      if (!result.ok) throw new Error(result.error || (isAR ? "تعذر فتح الملف" : "Failed to open file"));
    } catch (error) {
      progress.dismiss();
      toast({
        title: isAR ? "تعذر فتح الملف" : "Failed to open file",
        description: error instanceof Error ? error.message : String(error),
        variant: "destructive",
      });
    } finally {
      progress.dismiss();
      openingAttachmentIdsRef.current.delete(attachment.id);
      setOpeningAttachmentIds(new Set(openingAttachmentIdsRef.current));
    }
  };

  // Deleting a file is deliberately separate from deleting its containing row.
  const deleteSavedAttachmentFile = async (attachment: InvoiceAttachment) => {
    const token = sessionStorage.getItem("auth_token");
    const response = await fetch(`${getAttachmentApiBase()}/${attachment.id}`, {
      method: "DELETE",
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    if (!response.ok && response.status !== 404) throw new Error(`Delete request failed (${response.status})`);
    const layout = attachmentLayoutRef.current;
    const key = attachmentFileRow(layout, attachment);
    const nature = key ? getRowNature(key) : "";
    const next = removeAttachmentFile(layout, attachment);
    replaceAttachments(attachmentsRef.current.filter(entry => entry.id !== attachment.id));
    setAttachmentLayout(key ? setRowNature(next, key, nature) : next, true);
  };

  const handleDeleteAttachment = async (attachmentId: number) => {
    if (attachmentBusy || attachmentsLoading || uploadLockRef.current || user?.role === "client" || openingAttachmentIdsRef.current.has(attachmentId)) return;
    const attachment = attachmentsRef.current.find(entry => entry.id === attachmentId);
    if (!attachment || attachmentLayoutBaseRef.current !== attachmentDeclarationBase(String(getValues("shipmentRef") || ""))) return;
    uploadLockRef.current = true;
    setAttachmentBusy(true);
    try {
      await deleteSavedAttachmentFile(attachment);
      if (attachmentLayoutBaseRef.current && attachmentLayoutBaseRef.current === attachmentDeclarationBase(String(getValues("shipmentRef") || ""))) await persistAttachmentLayout(attachmentLayoutBaseRef.current);
    } catch (error) {
      toast({ title: isAR ? "تعذر حذف المستند" : "Unable to delete document", description: error instanceof Error ? error.message : String(error), variant: "destructive" });
    } finally {
      uploadLockRef.current = false;
      setAttachmentBusy(false);
    }
  };

  const deletePendingAttachment = (entry: PendingInvoiceAttachment) => {
    if (attachmentBusy || uploadLockRef.current || user?.role === "client") return;
    const key = pendingRowKey(entry);
    setAttachmentLayout(setRowNature(attachmentLayoutRef.current, key, getRowNature(key)), true);
    updatePendingAttachments(pendingAttachmentsRef.current.filter(file => file.key !== entry.key));
  };

  const deleteSelectedAttachmentRows = async () => {
    if (!selectedAttachmentRows.length || attachmentBusy || attachmentsLoading || uploadLockRef.current || user?.role === "client") return;
    const keys = new Set(selectedAttachmentRows.filter(key => attachmentLayoutRef.current.rows.some(row => row.key === key)));
    const selectedFiles = attachmentsRef.current.filter(file => keys.has(attachmentFileRow(attachmentLayoutRef.current, file) || ""));
    const currentBase = attachmentDeclarationBase(String(getValues("shipmentRef") || ""));
    if (attachmentLayoutBaseRef.current && attachmentLayoutBaseRef.current !== currentBase) return;
    if (selectedFiles.some(file => openingAttachmentIdsRef.current.has(file.id))) return;
    if (!keys.size || !window.confirm(isAR ? `حذف ${keys.size} من سطور المرفقات وجميع المستندات الموجودة فيها؟` : `Delete ${keys.size} selected attachment rows and all their documents?`)) return;
    uploadLockRef.current = true;
    setAttachmentBusy(true);
    const removed = new Set<string>();
    try {
      for (const key of keys) {
        let success = true;
        for (const file of selectedFiles.filter(entry => attachmentFileRow(attachmentLayoutRef.current, entry) === key)) {
          try { await deleteSavedAttachmentFile(file); }
          catch (error) {
            success = false;
            toast({ title: isAR ? "تعذر حذف أحد المستندات؛ تم الإبقاء على السطر" : "A document could not be deleted; its row was kept", description: error instanceof Error ? error.message : String(error), variant: "destructive" });
            break;
          }
        }
        if (success) removed.add(key);
      }
      updatePendingAttachments(pendingAttachmentsRef.current.filter(entry => !removed.has(pendingRowKey(entry))));
      setAttachmentLayout(removeAttachmentRows(attachmentLayoutRef.current, removed, `row-${crypto.randomUUID()}`), true);
      setSelectedAttachmentRows(current => current.filter(key => !removed.has(key)));
      if (attachmentLayoutBaseRef.current && attachmentLayoutBaseRef.current === attachmentDeclarationBase(String(getValues("shipmentRef") || ""))) await persistAttachmentLayout(attachmentLayoutBaseRef.current);
    } finally {
      uploadLockRef.current = false;
      setAttachmentBusy(false);
    }
  };

  const handleReceiptClick = async () => {
    if(receiptLookupPending)return;
    if(existingInvoice?.status==="draft" && (isDirty || pendingAttachments.length || hasAttachmentNatureEdits || attachmentLayoutDirty || attachmentBusy || updateMut.isPending)){
      toast({title:isAR?"احفظ تعديلات المسودة أولًا ثم اضغط سند قبض.":"Save your draft changes before creating a receipt."});
      return;
    }
    if (!invoiceId) return;

    try {
      setReceiptLookupPending(true);

      const destination=await lookupReceiptPath(invoiceId, import.meta.env.VITE_API_BASE_URL || "", sessionStorage.getItem("auth_token"), fetch, isAR, ()=>{
        void queryClient.invalidateQueries();
      });
      if(destination)setLocation(destination);
    } catch (error) {
      console.error("Receipt lookup failed:", error);
      toast({
        title: isAR ? "خطأ" : "Error",
        description: isAR
          ? "تعذر التحقق من سند القبض المرتبط بهذه الفاتورة"
          : "Failed to check the receipt linked to this invoice",
        variant: "destructive",
      });
    } finally {
      setReceiptLookupPending(false);
    }
  };

    const getAuditSummary = (log: any) => {
    try {
      const changes = log.changesJson ? JSON.parse(log.changesJson) : null;

      if (!changes) return [];

      if (log.action === "created") {
        return [isAR ? "تم إنشاء الفاتورة" : "Invoice was created"];
      }

      if (log.action === "recreated") {
        return isAR
          ? "تم إعادة إنشاء الفاتورة بعد حذف سابق"
          : "Invoice recreated after previous deletion";
      }

      if (log.action === "deleted") {
        return [
          isAR
            ? "تم نقل الفاتورة إلى سلة المحذوفات"
            : "Invoice moved to trash"
        ];
      }

      if (log.action === "attachments_updated") {
        const summary = [isAR ? (changes.messageAr || "تم تعديل المرفقات") : (changes.messageEn || "Attachments updated")];
        const actionText =
          changes.attachmentAction === "added"
            ? isAR
              ? `إضافة: ${changes.fileName ?? "-"}${changes.category ? ` (${changes.category})` : ""}`
              : `Added: ${changes.fileName ?? "-"}${changes.category ? ` (${changes.category})` : ""}`
            : changes.attachmentAction === "deleted"
              ? isAR
                ? `حذف: ${changes.fileName ?? "-"}`
                : `Deleted: ${changes.fileName ?? "-"}`
              : changes.attachmentAction === "updated"
                ? isAR ? `طبيعة المرفق: ${changes.category || "-"}` : `Attachment nature: ${changes.category || "-"}`
                : null;
        if (actionText) summary.push(actionText);
        return summary;
      }

      if (Array.isArray(changes.changes) && changes.changes.length > 0) {
        return changes.changes.map((change: any) =>
          isAR
            ? change.messageAr || `${change.labelAr ?? change.field} تغير من ${change.before ?? "-"} إلى ${change.after ?? "-"}`
            : change.messageEn || `${change.labelEn ?? change.field} changed from ${change.before ?? "-"} to ${change.after ?? "-"}`
        );
      }

      if (Array.isArray(changes.itemChanges) && changes.itemChanges.length > 0) {
        return changes.itemChanges;
      }

      if (log.action === "updated") {
        const before = changes.before?.invoice || {};
        const after = changes.after?.invoice || {};
        const result: string[] = [];

        const changeText = (labelAr: string, labelEn: string, from: any, to: any) =>
          isAR
            ? `تم تغيير ${labelAr} من ${from ?? "-"} إلى ${to ?? "-"}`
            : `${labelEn} changed from ${from ?? "-"} to ${to ?? "-"}`;

        if (before.notes !== after.notes) {
            result.push(changeText("الملاحظات", "Notes", before.notes, after.notes));
          }

          if (before.taxRate !== after.taxRate) {
            result.push(
              isAR
                ? `تم تغيير الضريبة من ${before.taxRate ?? "-"} إلى ${after.taxRate ?? "-"}`
                : `Tax changed from ${before.taxRate ?? "-"} to ${after.taxRate ?? "-"}`
            );
          }

          if (before.advancePayment !== after.advancePayment) {
            result.push(
              isAR
                ? `تم تغيير الدفعة المقدمة من ${before.advancePayment ?? "-"} إلى ${after.advancePayment ?? "-"}`
                : `Advance payment changed from ${before.advancePayment ?? "-"} to ${after.advancePayment ?? "-"}`
            );
          }

          if (before.importerExporterName !== after.importerExporterName) {
            result.push(changeText("المستورد / المصدر", "Importer / exporter", before.importerExporterName, after.importerExporterName));
          }

          if (before.billOfLading !== after.billOfLading) {
            result.push(changeText("بوليصة الشحن", "Bill of lading", before.billOfLading, after.billOfLading));
          }

          const addChange = (key: string, labelAr: string, labelEn: string) => {
            if (String(before[key] ?? "") !== String(after[key] ?? "")) {
              result.push(changeText(labelAr, labelEn, before[key], after[key]));
            }
          };

          addChange("portOfEntry", "ميناء الدخول", "Port of entry");
          addChange("issueDate", "تاريخ الإصدار", "Issue date");
          addChange("dueDate", "تاريخ الاستحقاق", "Due date");
          addChange("status", "الحالة", "Status");
          addChange("subtotal", "المجموع الفرعي", "Subtotal");
          addChange("taxAmount", "قيمة الضريبة", "Tax amount");
          addChange("shipmentWeight", "وزن الشحنة", "Shipment weight");

      if (before.packageCount !== after.packageCount) {
        result.push(changeText("عدد الطرود", "Package count", before.packageCount, after.packageCount));
      }

      if (before.clientId !== after.clientId) {
        result.push(changeText("العميل", "Client", before.clientId, after.clientId));
      }

      if (before.shipmentRef !== after.shipmentRef) {
        result.push(changeText("رقم البيان", "Shipment reference", before.shipmentRef, after.shipmentRef));
      }

      if (before.total !== after.total) {
        result.push(changeText("الإجمالي", "Total", before.total, after.total));
      }

      if (before.createdBy !== after.createdBy) {
        result.push(changeText("المندوب", "Agent", before.createdBy, after.createdBy));
      }

      return result.length > 0
        ? result
        : [isAR ? "تم تعديل بيانات الفاتورة" : "Invoice details updated"];
      }

      return [log.action];
      } catch {
        return [isAR ? "تعذر قراءة تفاصيل التغيير" : "Could not read change details"];
      }
  };

  const getAuditUsername = (log: any) => {
    const auditUser = users.find((u) => String(u.id) === String(log.userId));
    if (!auditUser) return log.username || "-";

    return (
      (isAR
        ? auditUser.displayNameAr || auditUser.displayName || auditUser.displayNameEn
        : auditUser.displayNameEn || auditUser.displayName || auditUser.displayNameAr) ||
      auditUser.username ||
      log.username ||
      "-"
    );
  };

  const selectedCorrection = receiptConflict?.receipts.find((receipt) => receipt.id === correctionReceiptId);
  const editingReceipt = receiptConflict?.receipts.length === 1;
  const correctedAmount = Number(correctionAmount);
  const receivedAfterCorrection = receiptConflict && selectedCorrection
    ? Number((receiptConflict.receivedAmount - selectedCorrection.amount + (editingReceipt ? correctedAmount : 0)).toFixed(2))
    : undefined;
  const validCorrection = !!receiptConflict && !!selectedCorrection &&
    receivedAfterCorrection !== undefined && receivedAfterCorrection <= receiptConflict.availableForReceipts &&
    (!editingReceipt || (Number.isFinite(correctedAmount) && correctedAmount > 0 &&
      Number(correctedAmount.toFixed(2)) === correctedAmount && correctedAmount < selectedCorrection.amount));
  const correctionMoney = (value: number) => formatCurrency(value, undefined, lang);

 return (
    <motion.div
      ref={invoiceStartRef}
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25 }}
      dir={isRTL ? "rtl" : "ltr"}
      className="w-full min-w-0 space-y-4 pb-24"
    >
      {paymentDates.dialog}
      <Dialog open={closingInvoice !== null} onOpenChange={(open) => {
        if (!open && !closingBusy) setClosingInvoice(null);
      }}>
        <DialogContent dir={isRTL ? "rtl" : "ltr"}>
          <DialogHeader>
            <DialogTitle>{isAR ? "تسجيل سداد الفاتورة" : "Record invoice payment"}</DialogTitle>
            <DialogDescription>
              {isAR ? "راجع المبلغ واختر طريقة تسجيل السداد." : "Review the amount and choose how to record the payment."}
            </DialogDescription>
          </DialogHeader>
          {closingInvoiceId && closingQuery.isFetching ? (
            <p role="status">{isAR ? "جارٍ تحميل السندات…" : "Loading receipts…"}</p>
          ) : closingInvoiceId && closingQuery.isError ? (
            <button type="button" className="underline text-primary text-start" onClick={() => void closingQuery.refetch()}>
              {isAR ? "تعذّر تحميل السندات. أعد المحاولة." : "Could not load receipts. Try again."}
            </button>
          ) : (
            <div className="space-y-4">
              <p className="font-semibold">{isAR ? "المبلغ المتبقي" : "Remaining balance"} <bdi>{closingMoney(Math.max(0, closingRemaining))}</bdi></p>
              {closingRemaining < 0 && <p role="alert" className="text-destructive">
                {isAR ? "الدفعات المسجلة تتجاوز إجمالي الفاتورة. راجع المبالغ قبل السداد." : "Recorded payments exceed the invoice total. Review the amounts before closing."}
              </p>}
              {closingRemaining === 0 && <p>{isAR ? "الدفعات المسجلة تغطي كامل الفاتورة." : "Recorded payments cover the invoice in full."}</p>}
              {closingRemaining > 0 && !can("canEditReceipts") && <p role="alert" className="text-destructive">
                {isAR ? "يلزم إذن تعديل سندات القبض لتسجيل السداد." : "Receipt editing permission is required to record payment."}
              </p>}
              {closingRemaining > 0 && can("canEditReceipts") && <>
                <label className="block space-y-2">
                  <span>{isAR ? "إجراء سند القبض" : "Receipt action"}</span>
                  <select className={inputCls} value={closingReceiptId ?? ""} onChange={(event) => {
                    const receipt = closingReceipts.find(row => row.id === Number(event.target.value));
                    setClosingReceiptId(receipt?.id ?? null);
                    setClosingMethod(receipt?.method === "transfer" || receipt?.method === "check" ? receipt.method : "cash");
                    setClosingNotes(receipt?.notes ?? "");
                  }}>
                    <option value="">{isAR ? "إصدار سند جديد بالمبلغ المتبقي" : "Issue a new receipt for the balance"}</option>
                    {closingReceipts.map(receipt => (
                      <option key={receipt.id} value={receipt.id}>
                        {receipt.status === "draft" ? (isAR ? "تحديث المسودة وإصدارها" : "Update and issue draft") : (isAR ? "تحديث السند" : "Update receipt")}
                        {" "}{receipt.number} ({closingMoney(receipt.cents)})
                      </option>
                    ))}
                  </select>
                </label>
                {closingReceipt && <p>{isAR ? "مبلغ السند بعد التحديث" : "Updated receipt amount"} <bdi>
                  {closingMoney(closingRemaining + (closingReceipt.status === "issued" ? closingReceipt.cents : 0))}
                </bdi></p>}
                <label className="block space-y-2">
                  <span>{isAR ? "طريقة الدفع" : "Payment method"}</span>
                  <select className={inputCls} value={closingMethod} onChange={event => setClosingMethod(event.target.value as ClosingPayment["paymentMethod"])}>
                    <option value="cash">{isAR ? "نقدًا" : "Cash"}</option>
                    <option value="transfer">{isAR ? "تحويل بنكي" : "Bank transfer"}</option>
                    <option value="check">{isAR ? "شيك محصّل بالفعل فقط — للمعلّق استخدم سندًا جديدًا" : "Cleared cheque only — register pending cheques via New receipt"}</option>
                  </select>
                </label>
                <label className="block space-y-2">
                  <span>{isAR ? "ملاحظات سند القبض" : "Receipt notes"}</span>
                  <textarea className={inputCls} rows={3} maxLength={2000} value={closingNotes} onChange={event => setClosingNotes(event.target.value)} />
                </label>
              </>}
            </div>
          )}
          {closingError && <p role="alert" className="text-sm text-destructive">{closingError}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className="rounded-lg border px-4 py-2" disabled={closingBusy} onClick={() => setClosingInvoice(null)}>
              {isAR ? "إلغاء" : "Cancel"}
            </button>
            <button type="button" className="rounded-lg bg-primary px-4 py-2 text-primary-foreground disabled:opacity-50"
              disabled={closingBusy || closingRemaining < 0 || (Boolean(closingInvoiceId) && (!closingQuery.isSuccess || closingQuery.isFetching)) ||
                (closingRemaining > 0 && !can("canEditReceipts"))}
              onClick={confirmClosingPayment}>
              {closingBusy ? (isAR ? "جارٍ الحفظ…" : "Saving…") : (isAR ? "تأكيد السداد" : "Confirm payment")}
            </button>
          </div>
        </DialogContent>
      </Dialog>
      <AlertDialog open={invoiceConfirmation !== null} onOpenChange={(open) => {
        if (!open) setInvoiceConfirmation(null);
      }}>
        <AlertDialogContent dir={isAR ? "rtl" : "ltr"}>
          <AlertDialogHeader>
            <AlertDialogTitle>
{invoiceConfirmation?.action === "cancel-with-receipts"
                ? (isAR ? "إلغاء الفاتورة" : "Cancel invoice")
                : invoiceConfirmation?.action === "reopen-paid"
                ? (isAR ? "إعادة الفاتورة إلى صادرة" : "Reopen paid invoice")
                : invoiceConfirmation?.action === "pay-on-save"
                ? (isAR ? "سداد الفاتورة" : "Pay invoice")
                : (isAR ? "إصدار الفاتورة" : "Issue invoice")}
            </AlertDialogTitle>
            {invoiceConfirmation?.action === "cancel-with-receipts" && existingInvoice && (
              <InvoiceCostWarning invoiceId={existingInvoice.id} />
            )}
            <AlertDialogDescription aria-live="polite">
              {invoiceConfirmation?.action === "print-declined"
                ? (isAR ? "لا يمكنك معاينة الطباعة قبل الإصدار أو الدفع" : "Print preview is available once the invoice is issued or paid.")
                : invoiceConfirmation?.action === "cancel-with-receipts"
                  ? (isAR
                    ? "ستُلغى الفاتورة وسنداتها المباشرة، ويعود نصيبها من السند المجمّع إلى رصيد العميل. هل تريد المتابعة؟"
                    : "Cancel this invoice and its direct receipts, and return its share of any shared receipt to customer credit?")
                : invoiceConfirmation?.action === "reopen-paid"
                  ? (isAR
                    ? "سيُلغى سند القبض المباشر، ويعود نصيب هذه الفاتورة من أي سند مجمّع إلى رصيد العميل. هل تريد المتابعة؟"
                    : "Direct receipts will be cancelled. This invoice’s share of shared receipts will return to the customer’s credit. Continue?")
                  : invoiceConfirmation?.action === "pay-on-save"
                  ? (isAR ? "هل تريد تحويل الفاتورة إلى مدفوعة؟ اختر «لا» لحفظ التعديلات بالحالة الحالية." : "Mark this invoice as paid? Choose No to save your edits with the current status.")
                  : invoiceConfirmation?.action === "issue-on-save"
                  ? (isAR ? "هل تريد إصدار الفاتورة؟ اختر «لا» لحفظها كمسودة." : "Issue this invoice? Choose No to save it as a draft.")
                  : (isAR ? "هل تريد إصدار الفاتورة؟" : "Do you want to issue the invoice?")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {invoiceConfirmation?.action !== "print-declined" && (
            <AlertDialogFooter>
              <AlertDialogCancel onClick={(event) => {
                if (invoiceConfirmation?.action === "print") event.preventDefault();
                answerInvoiceConfirmation(false);
              }}>
                {isAR ? "لا" : "No"}
              </AlertDialogCancel>
              <AlertDialogAction
                disabled={createMut.isPending || updateMut.isPending || allocationBusy || attachmentBusy || attachmentsLoading}
                onClick={() => answerInvoiceConfirmation(true)}
              >
                {isAR ? "نعم" : "Yes"}
              </AlertDialogAction>
            </AlertDialogFooter>
          )}
        </AlertDialogContent>
      </AlertDialog>
      <Dialog open={creditPreview !== null} onOpenChange={(open) => { if (!open && !allocationBusy) setCreditPreview(null); }}>
        <DialogContent dir={isAR ? "rtl" : "ltr"}>
          <DialogHeader>
            <DialogTitle>{isAR ? "معاينة استخدام رصيد العميل" : "Preview customer credit"}</DialogTitle>
            <DialogDescription>{isAR ? "راجع المبالغ قبل تأكيد التخصيص." : "Review the amounts before confirming the allocation."}</DialogDescription>
          </DialogHeader>
          {creditPreview && (
            <>
              <dl className="grid grid-cols-[1fr_auto] gap-2 text-sm">
                <dt>{isAR ? "سيُخصّص للفاتورة" : "Applied to invoice"}</dt>
                <dd><bdi>{formatCurrency(creditPreview.amount, currencySymbol, lang)}</bdi></dd>
                <dt>{isAR ? "المتبقي على الفاتورة" : "Invoice balance due"}</dt>
                <dd><bdi>{formatCurrency(creditPreview.remaining, currencySymbol, lang)}</bdi></dd>
                <dt>{isAR ? "المتبقي في المحفظة" : "Remaining wallet credit"}</dt>
                <dd><bdi>{formatCurrency(creditPreview.walletRemaining, currencySymbol, lang)}</bdi></dd>
              </dl>
              <div className="flex gap-2">
                <button type="button" disabled={allocationBusy} className="rounded bg-primary px-3 py-2 text-primary-foreground disabled:opacity-50"
                  onClick={() => void changeReceiptAllocation(creditPreview.receiptId, creditPreview.expectedAmount, true)}>
                  {isAR ? "تأكيد التخصيص" : "Confirm allocation"}
                </button>
                <button type="button" disabled={allocationBusy} className="rounded border px-3 py-2"
                  onClick={() => setCreditPreview(null)}>{isAR ? "إلغاء" : "Cancel"}</button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={historyReceipt !== null} onOpenChange={(open) => { if (!open) setHistoryReceipt(null); }}>
        <DialogContent dir={isAR ? "rtl" : "ltr"} className="max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{isAR ? "سجل حركة الدفعة" : "Payment history"}</DialogTitle>
            <DialogDescription>
              {historyReceipt ? <bdi>{historyReceipt}</bdi> : isAR ? "حركات الدفعات الموثّقة لهذه الفاتورة" : "Recorded payment activity for this invoice"}
            </DialogDescription>
          </DialogHeader>
          {historyQuery.isFetching && <p role="status">{isAR ? "جارٍ تحميل السجل…" : "Loading history…"}</p>}
          {historyQuery.isError && <p role="alert">{isAR ? "تعذّر تحميل سجل الدفعة." : "Could not load payment history."}</p>}
          {historyQuery.isSuccess && historyQuery.data.length === 0 && (
            <p>{isAR ? "لا توجد حركات موثّقة لهذه الدفعة." : "There is no recorded activity for this payment."}</p>
          )}
          <ul className="divide-y divide-border text-sm">
            {historyQuery.data?.map((movement, index) => (
              <li key={index} className="space-y-1 py-2">
                <div className="flex flex-wrap justify-between gap-2">
                  <span>{movement.kind === "cancel"
                    ? (isAR ? "إلغاء سند القبض" : "Receipt cancelled")
                    : movement.kind === "release"
                    ? (isAR ? "إعادة إلى رصيد العميل" : "Returned to customer credit")
                    : (isAR ? "تخصيص للفاتورة" : "Applied to invoice")}</span>
                  <bdi>{formatCurrency(movement.cents / 100, currencySymbol, lang)}</bdi>
                </div>
                {movement.viewableReceiptId && (
                  <button type="button" className="text-primary underline"
                    onClick={() => {
                      void openPrintPreview(`#/receipts/${movement.viewableReceiptId}/print`);
                    }}>
                    {isAR ? "عرض السند" : "View receipt"}
                  </button>
                )}
                <div className="text-muted-foreground">
                  <bdi>{movement.receiptNumber}</bdi>{" · "}
                  <bdi dir={dateDirection(lang)}>{movement.historical ? formatDate(movement.date, lang) : formatDateTime(movement.date, lang)}</bdi>
                  {" · "}{movement.actor || (isAR ? "غير مسجّل" : "Unrecorded")}
                </div>
              </li>
            ))}
          </ul>
        </DialogContent>
      </Dialog>
      <Dialog open={advanceRequestId !== null} onOpenChange={(open) => {
        if (!open && !createMut.isPending && !updateMut.isPending) setAdvanceRequestId(null);
      }}>
        {advanceRequestId && (
          <DialogContent dir={isAR ? "rtl" : "ltr"} className="max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{isAR ? "كيف تريد توزيع الدفعة المقدّمة؟" : "How should the advance be allocated?"}</DialogTitle>
              <DialogDescription>
                {isAR ? "يصدر سند قبض واحد باسم العميل بكامل الدفعة." : "One customer receipt will be issued for the full advance."}
              </DialogDescription>
            </DialogHeader>
            <fieldset className="grid gap-3" disabled={createMut.isPending || updateMut.isPending}>
              <label className="grid gap-1 text-sm">
                {isAR ? "أولوية السداد" : "Payment priority"}
                <select className="rounded-md border bg-background p-2" value={advancePriority} onChange={(event) => {
                  setAdvancePriority(event.target.value as AdvancePriority);
                  setAdvancePreview(null);
                  setAdvanceError("");
                }}>
                  <option value="current-first">{isAR ? "الفاتورة الحالية أولًا" : "Current invoice first"}</option>
                  <option value="oldest-first">{isAR ? "الفواتير الأقدم أولًا" : "Oldest invoices first"}</option>
                </select>
              </label>
              <label className="grid gap-1 text-sm">
                {isAR ? "طريقة القبض" : "Payment method"}
                <select className="rounded-md border bg-background p-2" value={advanceMethod} onChange={(event) => {
                  setAdvanceMethod(event.target.value as AdvanceMethod);
                  setAdvancePreview(null);
                  setAdvanceError("");
                }}>
                  <option value="">{isAR ? "اختر الطريقة" : "Choose a method"}</option>
                  <option value="cash">{isAR ? "نقدًا" : "Cash"}</option>
                  <option value="transfer">{isAR ? "تحويل" : "Transfer"}</option>
                  <option value="check">{isAR ? "شيك محصّل بالفعل فقط — للمعلّق استخدم سندًا جديدًا" : "Cleared cheque only — register pending cheques via New receipt"}</option>
                </select>
              </label>
              {advanceImportersQuery.isError && (
                <p role="alert" className="text-sm text-destructive">
                  {isAR ? "تعذّر تحميل أسماء المستوردين." : "Could not load importer names."}
                  <button type="button" className="ms-2 underline" onClick={() => void advanceImportersQuery.refetch()}>
                    {isAR ? "إعادة المحاولة" : "Retry"}
                  </button>
                </p>
              )}
              {advanceImporters.length > 1 && (
                <label className="grid gap-1 text-sm">
                  {isAR ? "المستورد/المصدر للسند" : "Receipt importer/exporter"}
                  <select className="rounded-md border bg-background p-2" value={advanceImporter} onChange={(event) => {
                    setAdvanceImporter(event.target.value);
                    setAdvancePreview(null);
                    setAdvanceError("");
                  }}>
                    <option value="">{isAR ? "اختر الاسم" : "Select a name"}</option>
                    {advanceImporters.map((name) => <option key={name} value={name}>{name}</option>)}
                  </select>
                </label>
              )}
              {advanceImporters.length === 1 && (
                <p className="text-sm">{isAR ? "المستورد/المصدر للسند" : "Receipt importer/exporter"} · <bdi>{selectedAdvanceImporter}</bdi></p>
              )}
              {advancePreview && (
                <div className="grid gap-2 text-sm">
                  <p>{isAR ? "مبلغ السند" : "Receipt amount"} · {correctionMoney(advancePreview.plan.receipt.amountCents / 100)}</p>
                  <ul className="max-h-40 space-y-1 overflow-y-auto">
                    {advancePreview.plan.allocations.map((line) => (
                      <li key={line.invoiceId} className="rounded border p-2">
                        <bdi>{line.invoiceNumber}</bdi> · {correctionMoney(line.allocatedCents / 100)}
                        {" · "}{isAR ? "المتبقي" : "Remaining"} {correctionMoney(line.remainingAfterCents / 100)}
                      </li>
                    ))}
                  </ul>
                  <p>{isAR ? "رصيد العميل من هذه الدفعة" : "Customer credit from this advance"} · {correctionMoney(advancePreview.plan.customerCreditCents / 100)}</p>
                </div>
              )}
              {advanceError && <p role="alert" className="text-sm text-destructive">{advanceError}</p>}
              <button type="button" className="rounded bg-primary p-2 text-sm text-primary-foreground disabled:opacity-50"
                disabled={!advanceMethod || !advanceImportersQuery.isSuccess || (advanceImporters.length > 1 && !selectedAdvanceImporter)}
                onClick={() => {
                  if (!advanceMethod) return;
                  setAdvanceError("");
                  const selection = {
                    requestId: advanceRequestId, priority: advancePriority, paymentMethod: advanceMethod,
                    importerExporterName: selectedAdvanceImporter || null,
                  };
                  const allocation: AdvanceAllocation = advancePreview
                    ? { ...selection, phase: "commit", confirmed: advancePreview }
                    : { ...selection, phase: "preview" };
                  void handleSubmit((data) => onSubmit(data, undefined, allocation), () => { setAdvanceRequestId(null); handleInvoiceValidationError(); })();
                }}>
                {advancePreview
                  ? (isAR ? "حفظ الفاتورة وإصدار السند" : "Save invoice and issue receipt")
                  : (isAR ? "معاينة التوزيع" : "Preview allocation")}
              </button>
            </fieldset>
          </DialogContent>
        )}
      </Dialog>
      <Dialog open={receiptConflict !== null} onOpenChange={(open) => {
        if (!open && !updateMut.isPending) setReceiptConflict(null);
      }}>
        {receiptConflict && (
          <DialogContent dir={isAR ? "rtl" : "ltr"} className="max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{isAR ? "تسوية سندات القبض" : "Correct linked receipts"}</DialogTitle>
              <DialogDescription>
                {isAR ? "صحّح مبلغًا مسجّلًا بالخطأ أو اختر السند الزائد إذا كان مكررًا." : "Correct an incorrectly recorded amount or select an extra receipt if it was duplicated."}
              </DialogDescription>
            </DialogHeader>
            <dl className="grid grid-cols-2 gap-2 text-sm">
              <dt>{isAR ? "إجمالي الفاتورة الجديد" : "New invoice total"}</dt>
              <dd>{correctionMoney(receiptConflict.invoiceTotal)}</dd>
              {receiptConflict.advancePayment > 0 && <>
                <dt>{isAR ? "الدفعة المقدّمة" : "Advance payment"}</dt>
                <dd>{correctionMoney(receiptConflict.advancePayment)}</dd>
              </>}
              <dt>{isAR ? "المبلغ المقبوض" : "Amount received"}</dt>
              <dd>{correctionMoney(receiptConflict.receivedAmount)}</dd>
              <dt>{isAR ? "الفرق المطلوب تصحيحه" : "Difference to correct"}</dt>
              <dd>{correctionMoney(Math.max(0, receiptConflict.receivedAmount - receiptConflict.availableForReceipts))}</dd>
            </dl>
            <label className="grid gap-1 text-sm">
              {editingReceipt ? (isAR ? "سند القبض" : "Receipt") : (isAR ? "اختر السند الزائد لنقله إلى السلة" : "Select the extra receipt to move to trash")}
              <select className="rounded-md border bg-background p-2" value={correctionReceiptId ?? ""}
                disabled={updateMut.isPending || editingReceipt}
                onChange={(event) => setCorrectionReceiptId(Number(event.target.value) || null)}>
                <option value="">{isAR ? "اختر سندًا" : "Select a receipt"}</option>
                {receiptConflict.receipts.map((receipt) => (
                  <option key={receipt.id} value={receipt.id}>
                    {receipt.number} · {receipt.date} · {correctionMoney(receipt.amount)}
                  </option>
                ))}
              </select>
            </label>
            {selectedCorrection && (
              <button type="button" className="justify-self-start text-sm underline"
                onClick={() => void openPrintPreview(`#/receipts/${selectedCorrection.id}/print`)}>
                {isAR ? "معاينة السند المحدد" : "Preview selected receipt"}
              </button>
            )}
            {editingReceipt && (
              <label className="grid gap-1 text-sm">
                {isAR ? "المبلغ المقبوض فعليًا" : "Amount actually received"}
                <input className="rounded-md border bg-background p-2" type="number" min="0.01" step="0.01"
                  value={correctionAmount} disabled={updateMut.isPending}
                  onChange={(event) => setCorrectionAmount(event.target.value)} />
              </label>
            )}
            {validCorrection && receivedAfterCorrection !== undefined && selectedCorrection && (
              <p className="text-sm">
                {isAR
                  ? `السند ${selectedCorrection.number} · المقبوض بعد التصحيح ${correctionMoney(receivedAfterCorrection)} · المتبقي ${correctionMoney(receiptConflict.availableForReceipts - receivedAfterCorrection)}`
                  : `Receipt ${selectedCorrection.number} · Received after correction ${correctionMoney(receivedAfterCorrection)} · Remaining ${correctionMoney(receiptConflict.availableForReceipts - receivedAfterCorrection)}`}
              </p>
            )}
            {receivedAfterCorrection !== undefined && receivedAfterCorrection > receiptConflict.availableForReceipts && (
              <p className="text-sm text-destructive">{isAR ? "لا يزال المبلغ المقبوض أعلى من المتاح للسندات." : "The amount received still exceeds the balance available for receipts."}</p>
            )}
            {correctionError && <p role="alert" className="text-sm text-destructive">{correctionError}</p>}
            <div className="flex flex-wrap gap-2">
              <button type="button" className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
                disabled={!validCorrection || updateMut.isPending || attachmentBusy || attachmentsLoading}
                onClick={() => {
                  if (!validCorrection || !selectedCorrection) return;
                  const selection = { id: selectedCorrection.id, expectedAmount: selectedCorrection.amount };
                  const correction: ReceiptCorrection = editingReceipt
                    ? { ...selection, action: "edit", amount: correctedAmount }
                    : { ...selection, action: "trash" };
                  void handleSubmit((data) => onSubmit(data, correction), () => { setReceiptConflict(null); handleInvoiceValidationError(); })();
                }}>
                {isAR ? "حفظ التسوية والفاتورة" : "Save correction and invoice"}
              </button>
              <button type="button" className="rounded-md border px-3 py-2 text-sm" disabled={updateMut.isPending}
                onClick={() => setReceiptConflict(null)}>
                {isAR ? "العودة للتعديل" : "Back to editing"}
              </button>
            </div>
          </DialogContent>
        )}
      </Dialog>
      <div className="flex items-start gap-4 w-full">
        <div className="flex items-center gap-3 self-start">
          <button
            onClick={() => setLocation("/invoices")}
            className="p-2 bg-card border border-border/50 rounded-xl hover:bg-muted transition-colors"
          >
            {isAR ? (
              <ArrowRight className="w-4 h-4" />
            ) : (
              <ArrowLeft className="w-4 h-4" />
            )}
          </button>

          <div className="text-right self-start">
            <h1 className="text-xl font-bold leading-tight">
              {isEdit
                ? `${isAR ? "تعديل" : "Edit"} ${
                    existingInvoice?.invoiceNumber || ""
                  }`
                : isAR
                ? "إنشاء فاتورة جديدة"
                : "New Invoice"}
            </h1>
            <p className="text-xs text-muted-foreground mt-0.5">
              {isAR
                ? "أدخل بيانات الفاتورة ثم احفظ"
                : "Fill in the details and save"}

            </p>
            </div>
            </div>

        {isEdit && invoiceId ? (
          <div data-invoice-actions-toolbar className={`flex flex-wrap items-start gap-2 ${isAR ? "order-1" : "order-3"}`}>
            <details className={`rounded-xl border border-border bg-card shadow-sm`}>
              <summary className="cursor-pointer px-4 py-2 text-sm font-semibold">{isAR ? "الإجراءات" : "Actions"}</summary>
              <div className="flex flex-wrap items-center gap-2 border-t border-border/40 p-3">

              <button
                type="button"
                onClick={() => {
                  if (!existingInvoice) return;

                  sessionStorage.setItem(
                    "copy_invoice",
                    JSON.stringify({
                      ...(existingInvoice as any),
                      id: undefined,
                      invoiceNumber: undefined,
                      issueDate: invoiceToday,
                      dueDate: "",
                      status: "draft",
                      notes: "",
                    })
                  );

                  setLocation("/invoices/new");
                }}
                className="flex items-center gap-1.5 px-3 py-2 bg-primary text-primary-foreground text-sm font-medium rounded-xl hover:bg-primary/90 shadow-sm"
              >
                {isAR ? "نسخ الفاتورة" : "Copy Invoice"}
              </button>

                {isEdit && invoiceId && user?.role !== "client" && can("canEditReceipts") && existingInvoice?.status !== "cancelled" && (
                  <>
                    <button
                      type="button"
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        void handleReceiptClick();
                      }}
                      disabled={receiptLookupPending}
                      className="flex items-center gap-1.5 px-3 py-2 border border-border rounded-xl bg-muted/30 text-foreground text-sm font-medium hover:bg-muted/50 shadow-sm disabled:opacity-60"
                    >
                      <ReceiptText className="w-3.5 h-3.5" />
                      {isAR ? "سند قبض" : "Receipt"}
                    </button>
                  </>
                )}

              <Link href={`/accounting/invoice/${invoiceId}`}>
                <button className="flex items-center gap-1.5 px-3 py-2 border border-border rounded-xl bg-muted/30 text-foreground text-sm font-medium hover:bg-muted/50">
                  <Calculator className="w-3.5 h-3.5" />
                  {isAR ? "الحسابات" : "Calculate"}
                </button>
              </Link>



              </div>
            </details>
            <button
              type="button"
              title={printRestriction || undefined}
              onClick={requestPrint}
              disabled={!existingInvoice || existingInvoice.status === "cancelled" || createMut.isPending || updateMut.isPending || attachmentBusy || attachmentsLoading}
              className="flex items-center gap-1.5 px-3 py-2 border border-emerald-200 rounded-xl bg-emerald-50 text-emerald-800 text-sm font-medium hover:bg-emerald-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-200 dark:hover:bg-emerald-900"
            >
              <Printer className="w-3.5 h-3.5" />
              {isAR ? "طباعة" : "Print"}
            </button>
          </div>
        ) : null}
        </div>
      <form
        onSubmit={handleSubmit(requestSave, handleInvoiceValidationError)}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            event.target instanceof HTMLInputElement
          ) {
            event.preventDefault();
          }
        }}
        className="space-y-4"
      >
        <fieldset disabled={createMut.isPending || updateMut.isPending || attachmentBusy} className="space-y-4 min-w-0 border-0 p-0 m-0">
        <div className="bg-card rounded-2xl border border-border/50 shadow-sm overflow-visible">
          <div className="flex items-center gap-2 px-4 py-3 border-b border-border/40 bg-muted/30">
            <FileText className="w-4 h-4 text-muted-foreground" />
            <h2 className="text-sm font-bold text-foreground">
              {isAR ? "البيانات الأساسية" : "Basic Details"}
            </h2>
          </div>

          <div className="p-4 grid grid-cols-2 md:grid-cols-4 gap-3">
            <div className="col-span-2 md:col-span-2">
              <label className={labelCls}>{isAR ? "العميل" : "Client"}</label>
              <>
              <input type="hidden" {...register("clientId")} />
              <InvoiceClientSelect clients={clients ?? []} value={String(watch("clientId") ?? "")}
                onChange={(value) => setValue("clientId", value, { shouldDirty: true, shouldValidate: true, shouldTouch: true })}
                placeholder={isAR ? "اختر العميل..." : "Select client..."} className={inputCls} dir={isRTL ? "rtl" : "ltr"}  />
              </>
              {errors.clientId && (
                <p className="text-xs text-destructive mt-0.5">
                  {errors.clientId.message}
                </p>
              )}
            </div>

            <div>
              <label className={labelCls}>
                {isAR ? "تاريخ الإصدار" : "Issue Date"}
              </label>
              <input
                type="date" {...dateInputProps(lang)}
                {...register("issueDate", { onChange: (event) => {
                  if (!isEdit && watch("status") !== "draft" && !invoiceDueManual.current) {
                    setValue("dueDate", defaultDueAfterWeek(event.target.value), { shouldDirty: true });
                  }
                } })}
                className={inputCls}
              />
              {errors.issueDate && (
                <p className="text-xs text-destructive mt-0.5">
                  {errors.issueDate.message}
                </p>
              )}
            </div>

            <div>
              <label className={labelCls}>
                {isAR ? "تاريخ الاستحقاق" : "Due Date"}
              </label>
              <input
                type="date" {...dateInputProps(lang)}
                {...register("dueDate", { onChange: () => { invoiceDueManual.current = true; } })}
                disabled={watch("status") === "draft"}
                className={inputCls}
              />
              {watch("status") === "draft" && <p className="mt-1 text-xs text-muted-foreground">
                {isAR ? "يستحق السداد بعد 7 أيام من إصدار الفاتورة" : "Due 7 days after issue"}
              </p>}
            </div>

           <div className="col-span-2 md:col-span-2">
            <label className={labelCls}>
              {isAR ? "اسم المستورد / المصدر" : "Importer / Exporter Name"}
            </label>
            <SuggestionInput
              resizable
              storageKey={IMPORTER_EXPORTER_SUGGESTIONS_KEY}
              value={watch("importerExporterName") ?? ""}
              onChange={(value) =>
                setValue("importerExporterName", value, {
                  shouldDirty: true,
                  shouldValidate: true,
                })
              }
              placeholder={isAR ? "ادخل الاسم" : "Enter the name"}
              className={inputCls}
              dir={isRTL ? "rtl" : "ltr"}
            />
          </div>

            <div>
              <label className={labelCls}>{isAR ? "الحالة" : "Status"}</label>
              <>
              <input type="hidden" {...register("status")} />
              <InvoiceClientSelect clients={Object.values(CreateInvoiceRequestStatus).map((s) => ({ id: String(s), name: STATUS_LABELS[String(s)]?.[lang] || String(s) }))} value={String(watch("status") ?? "")}
                onChange={(value) => {
                  if (value === "paid" && isDesktop && canIssueForPrint &&
                      (isCopyMode || existingInvoice?.status !== "paid")) {
                    void handleSubmit(requestClosingPayment, handleInvoiceValidationError)();
                    return;
                  }
                  if (value === "draft") {
                    invoiceDueManual.current = false;
                    setValue("dueDate", "");
                  } else if (watch("status") === "draft" && value === "issued") {
                    setValue("dueDate", defaultDueAfterWeek(isEdit ? invoiceToday : getValues("issueDate")));
                  }
                  setValue("status", value, { shouldDirty: true, shouldValidate: true, shouldTouch: true });
                }}
                placeholder={isAR ? "الحالة" : "Status"} className={inputCls} dir={isRTL ? "rtl" : "ltr"}  />
              </>
            </div>

            <div>
              <label className={labelCls}>
                {isAR ? "المندوب" : "Salesman"}
              </label>
              <>
              <input type="hidden" {...register("createdBy")} />
              <InvoiceClientSelect clients={[...(user && !users.some((u) => String(u.id) === String(user.id)) ? [{ id: user.id, name: user.displayName || user.username }] : []), ...users.map((u) => ({ id: u.id, name: u.displayName || u.username }))]} value={String(watch("createdBy") || (user?.id ? String(user.id) : ""))}
                onChange={(value) => setValue("createdBy", value, { shouldDirty: true, shouldValidate: true, shouldTouch: true })}
                placeholder={isAR ? "المندوب" : "Salesman"} className={inputCls} dir={isRTL ? "rtl" : "ltr"} disabled={!isEdit || (user?.role !== "admin" && user?.role !== "supervisor")} />
              </>
            </div>
          </div>
        </div>

        <div className="bg-card rounded-2xl border border-border/50 shadow-sm overflow-visible">
          <div className="flex items-center gap-2 px-4 py-3 border-b border-border/40 bg-muted/30">
            <Ship className="w-4 h-4 text-muted-foreground" />
            <h2 className="text-sm font-bold text-foreground">
              {isAR ? "بيانات الشحنة" : "Shipment Info"}
            </h2>
          </div>

          <div className="relative p-4 grid grid-cols-2 md:grid-cols-4 gap-3">
            <div>
              <label className={labelCls}>
                {isAR ? "رقم البيان" : "Declaration Number"}
              </label>
              <input
                {...register("shipmentRef")}
                onFocus={() => setDuplicateField("shipment")}
                onBlur={(event) => {
                  void register("shipmentRef").onBlur(event);
                  setDuplicateField(null);
                  if (event.target.value.trim() && !isValidDeclarationNumber(event.target.value)) warnInvalidDeclaration();
                }}
                placeholder={isAR ? "رقم البيان " : "Declaration Number"}
                className={inputCls}
              />
          </div>
             <div>
              <label className={labelCls}>
                {isAR ? "رقم البوليصة " : "AWB or B/L Number"}
              </label>

              <input
                {...register("billOfLading")}
                onFocus={() => setDuplicateField("bill")}
                onBlur={(event) => {
                  void register("billOfLading").onBlur(event);
                  setDuplicateField(null);
                }}
                placeholder={isAR ? "رقم البوليصة " : "AWB or B/L Number"}
                className={inputCls}
              />
            </div>

            <DuplicateInvoiceWarning matches={currentDuplicateCheck?.result.shipmentMatches || []} kind="shipment" isAR={isAR} />
            <DuplicateInvoiceWarning matches={currentDuplicateCheck?.result.billMatches || []} kind="bill" isAR={isAR} />
            {currentDuplicateCheck?.failed && (
              <p role="status" className="pointer-events-none absolute top-20 inset-x-4 z-50 rounded-lg border border-amber-500/40 bg-amber-50/85 p-3 text-sm font-medium text-amber-900 shadow-lg dark:bg-slate-900/85 dark:text-amber-200">
                {isAR ? "تعذر فحص تكرار البيان والبوليصة حاليًا. يمكنك متابعة الحفظ." : "Duplicate references could not be checked. You can continue saving."}
              </p>
            )}

            <div>
              <label className={labelCls}>
                {isAR ? "ميناء الدخول" : "Port of Entry"}
              </label>
              <SuggestionInput
                storageKey={ENTRY_PORT_SUGGESTIONS_KEY}
                value={watch("portOfEntry") ?? ""}
                onChange={(value) =>
                  setValue("portOfEntry", value, {
                    shouldDirty: true,
                    shouldValidate: true,
                  })
                }
                placeholder={isAR ? "ميناء الدخول" : "Port of Entry"}
                className={inputCls}
                dir={isRTL ? "rtl" : "ltr"}
              />
            </div>

            <div>
              <label className={labelCls}>
                {isAR ? "عدد الطرود" : "Packages"}
              </label>
              <input
                type="number"
                min="0"
                step="1"
                {...register("packageCount")}
                placeholder={isAR ? "عدد الطرود" : "Packages"}
                className={inputCls}
              />
            </div>

            <div>
              <label className={labelCls}>
                {isAR ? "الوزن (كجم)" : "Weight (kg)"}
              </label>
              <input
                type="number"
                min="0"
                step="0.001"
                {...register("shipmentWeight")}
                placeholder={isAR ? "الوزن (كجم)" : "Weight (kg)"}
                className={inputCls}
              />
            </div>
          </div>
        </div>

        <div className="bg-card rounded-2xl border border-border/50 shadow-sm overflow-hidden">
          <div className="flex items-center justify-between px-4 py-3 border-b border-border/40 bg-green-500/5">
            <div className="flex items-center gap-2">
              <Calculator className="w-4 h-4 text-green-600" />
              <h2 className="text-sm font-bold text-foreground">
                {isAR ? "بنود الفاتورة" : "Line Items"}
              </h2>
            </div>

            <button
              type="button"
              onClick={() =>
                append({ description: "", quantity: 1, unitPrice: 0 })
              }
              className="text-xs font-semibold text-primary hover:bg-primary/10 px-2.5 py-1.5 rounded-lg transition-colors flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" />
              {isAR ? "إضافة بند" : "Add Item"}
            </button>
          </div>

          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleDragEnd}
          >
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-muted/30 text-muted-foreground text-xs">
                  <tr>
                    <RowNumberHead />
                    <th className="px-2 py-2 w-8"></th>
                    <th className="px-4 py-2 font-semibold text-start w-36">
                      {isAR ? "نموذج" : "Template"}
                    </th>
                    <th className="px-4 py-2 font-semibold text-start">
                      {isAR ? "الوصف" : "Description"}
                    </th>
                    <th className="px-4 py-2 font-semibold text-start w-20">
                      {isAR ? "الكمية" : "Qty"}
                    </th>
                    <th className="px-4 py-2 font-semibold text-start w-28">
                      {isAR ? "سعر الوحدة" : "Unit Price"}
                    </th>
                    <th className="px-4 py-2 font-semibold text-end w-28">
                      {isAR ? "الإجمالي" : "Total"}
                    </th>
                    <th className="px-3 py-2 w-10"></th>
                  </tr>
                </thead>

                <SortableContext
                  items={fields.map((f) => f.id)}
                  strategy={verticalListSortingStrategy}
                >
                  <tbody className="divide-y divide-border/40">
                    {fields.map((field, index) => (
                      <SortableRow
                        key={field.id}
                        id={field.id}
                        index={index}
                        register={register}
                        watch={watch}
                        remove={remove}
                        applyTemplate={applyTemplate}
                        templates={templates}
                        canRemove={fields.length > 1}
                        isAR={isAR}
                      />
                    ))}
                  </tbody>
                </SortableContext>
              </table>
            </div>
          </DndContext>

          {errors.items && (
            <p className="text-xs text-destructive px-4 py-2 border-t border-border/40">
              {errors.items.message}
            </p>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="bg-card rounded-2xl border border-border/50 shadow-sm overflow-hidden">
            <div className="flex items-center gap-2 px-4 py-3 border-b border-border/40 bg-muted/30">
              <StickyNote className="w-4 h-4 text-muted-foreground" />
              <h3 className="text-sm font-bold text-foreground">
                {isAR ? "ملاحظات" : "Notes"}
              </h3>
            </div>

            <div className="p-3">
              <textarea
                {...register("notes")}
                rows={3}
                className="block w-full px-3 py-1.5 text-sm bg-background border border-border rounded-xl outline-none focus:ring-2 focus:ring-primary/20 resize-y"
                placeholder={
                  isAR
                    ? "شروط الدفع، تعليمات التحويل، إلخ..."
                    : "Payment terms, notes..."
                }
              />
              {isEdit && user?.role !== "client" && (
                <button type="button" className="mt-1 text-xs text-primary underline" onClick={() => setHistoryReceipt("")}>
                  {isAR ? "سجل حركة الدفعات" : "Payment history"}
                </button>
              )}
              {isEdit && (paymentNotes.length > 0 || walletCredit > 0) && (
                <div className="mt-2 space-y-1 rounded-xl border border-border/50 bg-muted/30 px-3 py-2 text-sm leading-tight">
                  <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
                    <div className="font-medium">{isAR ? "تفاصيل الدفعات والمتبقي" : "Payments and balance due"}</div>
                    {canChangeAllocation && appliedReceipts.length > 0 && (
                      <div className="flex flex-wrap justify-end gap-x-3 gap-y-1">
                        {appliedReceipts.map((receipt) => (
                          <button key={receipt.id} type="button"
                            disabled={reductions[receipt.id] === 0 || updateMut.isPending || allocationBusy}
                            className="text-destructive underline disabled:opacity-50"
                            onClick={() => setPaymentEdit({ invoiceId, reductions: { ...reductions, [receipt.id]: 0 } })}>
                            {isAR ? "إلغاء الربط بالسند" : "Unlink receipt"}
                            {appliedReceipts.length > 1 && <> <bdi>{receipt.number}</bdi></>}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <div data-invoice-edit-payment-rows className="space-y-1">
                    {paymentNotes.map(([amount, date, receiptNumber], index) => (
                      <div key={index} className="grid grid-cols-1 gap-x-3 gap-y-0.5 sm:grid-cols-[1.4fr_1fr_1fr]">
                        <div className={date || receiptNumber ? "min-w-0 [overflow-wrap:anywhere]" : "col-span-full min-w-0 [overflow-wrap:anywhere]"}>
                          {amount}
                        </div>
                        {(date || receiptNumber) && <div className="min-w-0 [overflow-wrap:anywhere]">{date}</div>}
                        {receiptNumber && <div className="min-w-0 [overflow-wrap:anywhere]">{renderPaymentReceipt(receiptNumber)}</div>}
                      </div>
                    ))}
                    {walletCredit > 0 && (
                      <div className="min-w-0 text-muted-foreground">
                        {isAR ? "رصيد العميل المتاح" : "Available customer credit"}
                        {" · "}<bdi className="font-mono">{formatCurrency(walletCredit, currencySymbol, lang)}</bdi>
                      </div>
                    )}
                  </div>
              {releasedCents > 0 && (
                <p className="text-sm text-muted-foreground">
                  {isAR ? "يعود إلى رصيد العميل عند الحفظ" : "Returned to customer credit on save"}
                  {" · "}{formatCurrency(releasedCents / 100, currencySymbol, lang)}
                </p>
              )}
              {canChangeAllocation && (Boolean(paymentNotesQuery.data?.wallet?.length) || allocationError) && (
                <div className="space-y-1 text-sm">
                  {paymentNotesQuery.data?.wallet?.map((credit) => (
                    <div key={credit.id} className="flex flex-wrap justify-between gap-2">
                      <bdi>{credit.receiptNumber} · {formatCurrency(credit.amount, currencySymbol, lang)}</bdi>
                      <button type="button" disabled={releasedCents > 0 || isDirty || allocationBusy || paymentNotesQuery.isFetching || paymentNotesQuery.data?.remaining === 0}
                        className="text-primary underline disabled:opacity-50"
                        onClick={() => void changeReceiptAllocation(credit.id, credit.amount)}>
                        {isAR ? "استخدام رصيد العميل" : "Apply customer credit"}
                      </button>
                    </div>
                  ))}
                  {isDirty && (receiptPaid > 0 || Boolean(paymentNotesQuery.data?.wallet?.length)) && (
                    <p className="text-xs text-muted-foreground">
                      {isAR ? "احفظ تغييرات الفاتورة قبل تخصيص الدفعات." : "Save invoice changes before changing payment allocations."}
                    </p>
                  )}
                  {allocationError && <p role="alert" className="text-destructive">{allocationError}</p>}
                </div>
              )}
                </div>
              )}
              {isEdit && paymentNotesQuery.isError && (
                <p role="status" className="mt-2 text-xs text-muted-foreground">
                  {isAR ? "تعذّر تحميل تفاصيل الدفعات." : "Could not load payment details."}
                </p>
              )}
            </div>
          </div>

          <div className="bg-card rounded-2xl border border-border/50 shadow-sm overflow-hidden">
            <div className="flex items-center gap-2 px-4 py-3 border-b border-border/40 bg-muted/30">
              <Calculator className="w-4 h-4 text-muted-foreground" />
              <h3 className="text-sm font-bold text-foreground">
                {isAR ? "الملخص المالي" : "Financial Summary"}
              </h3>
            </div>

            <div className="p-4 space-y-3">
              <div className="flex justify-between items-center text-sm text-muted-foreground">
                <span>{isAR ? "المجموع الجزئي" : "Subtotal"}</span>
                <span className="font-mono font-medium text-foreground">
                  {formatCurrency(subtotal, undefined, lang)}
                </span>
              </div>

              <div className="flex justify-between items-center text-sm">
                <div className="flex items-center gap-2">
                  <span className="text-muted-foreground">
                    {isAR ? "الضريبة %" : "Tax %"}
                  </span>
                  <input
                    type="number"
                    step="0.01"
                    {...register("taxRate")}
                    className="w-16 px-2 py-1 text-sm bg-background border border-border rounded-lg outline-none focus:border-primary text-end"
                  />
                </div>
                <span className="font-mono text-muted-foreground">
                  {formatCurrency(taxAmount, undefined, lang)}
                </span>
              </div>

              {!isPaidInvoice && (
                <div className="flex justify-between items-center text-sm">
                  <div className="flex items-center gap-2">
                    <span className="text-muted-foreground">
                      {isAR ? "دفعة مقدمة" : "Advance"}
                    </span>
                    {appliedReceipts.length > 0 && existingInvoice?.status === "issued" ? (
                      <input type="number" step="0.01" min="0" aria-label={isAR ? "دفعة مقدمة" : "Advance"}
                        value={(paymentEdit?.invoiceId === invoiceId ? paymentEdit.input : undefined) ?? combinedAdvance}
                        max={Number(existingInvoice?.advancePayment ?? 0) + receiptPaid}
                        disabled={!canChangeAllocation || updateMut.isPending || allocationBusy}
                        onChange={(event) => updateCombinedAdvance(event.target.value)}
                        className="w-24 px-2 py-1 text-sm bg-background border border-border rounded-lg text-end" />
                    ) : (
                      <input type="number" step="0.01" min="0" {...register("advancePayment")}
                        className="w-24 px-2 py-1 text-sm bg-background border border-border rounded-lg text-end"
                        placeholder="0.00" />
                    )}
                  </div>
                  <span className="font-mono text-green-600 font-medium">
                    − {formatCurrency(combinedAdvance, undefined, lang)}
                  </span>
                </div>
              )}

              <div className="pt-3 border-t border-border/50 flex justify-between items-center">
                <span className="text-base font-bold">
                  {isAR ? "الصافي المستحق" : "Net Due"}
                </span>
                <span className="text-lg font-bold font-mono text-primary">
                  {formatCurrency(isPaidInvoice ? 0 : Math.max(0, total - receiptPaid + releasedCents / 100), undefined, lang)}
                </span>
              </div>
            </div>
          </div>
        </div>

        <div className={showInvoiceAuditLog ? "grid grid-cols-1 lg:grid-cols-2 gap-4 items-start" : ""}>
        <details id="invoice-attachments" ref={attachmentsSectionRef} tabIndex={-1} className="group scroll-mt-4 bg-card rounded-2xl border border-border/50 shadow-sm overflow-hidden min-w-0">
          <summary className="cursor-pointer list-none px-4 py-3 bg-slate-500/5 [&::-webkit-details-marker]:hidden">
            <span className="flex items-center justify-between gap-3 w-full" dir={isAR ? "rtl" : "ltr"}>
              <span className="inline-flex items-center gap-2">
                <FileText className="w-4 h-4 text-slate-600" />
                <span className="text-sm font-bold">
                  {isAR ? "المرفقات" : "Attachments"}
                </span>
                <span className="rounded-full border border-border bg-background px-2.5 py-1 text-xs font-semibold text-muted-foreground">
                  {attachments.length + pendingAttachments.length}
                </span>
              </span>
              <span className="inline-flex shrink-0 items-center gap-2">
                {user?.role !== "client" && (window as any).electronAPI?.showAttachmentFolder && (
                  <button
                    type="button"
                    className="rounded-md border border-border bg-background px-2 py-1 text-xs font-medium"
                    onClick={async (event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      const base = attachmentDeclarationBase(String(getValues("shipmentRef") || ""));
                      try {
                        const result = await (window as any).electronAPI.showAttachmentFolder(base);
                        if (result?.ok) return;
                      } catch (error) {
                        console.error("Could not open attachment folder:", error);
                      }
                      toast({ title: isAR ? "مجلد مرفقات البيان غير متاح" : "Declaration attachment folder is unavailable", variant: "destructive" });
                    }}
                  >
                    {isAR ? "إظهار مجلد المرفقات" : "Show attachment folder"}
                  </button>
                )}
                {user?.role !== "client" && (
                  <button
                    type="button"
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      if (attachmentsSectionRef.current) attachmentsSectionRef.current.open = true;
                      setAttachmentLayout(addAttachmentRow(attachmentLayoutRef.current, `row-${crypto.randomUUID()}`, ""), true);
                    }}
                    disabled={attachmentBusy || attachmentsLoading}
                    className="text-xs font-semibold text-primary hover:bg-primary/10 px-2.5 py-1.5 rounded-lg transition-colors flex items-center gap-1 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    {isAR ? "إضافة مرفق" : "Add attachment"}
                  </button>
                )}
                {user?.role !== "client" && (
                  <button type="button" disabled={!selectedAttachmentRows.length || attachmentBusy || attachmentsLoading}
                    onClick={event => { event.preventDefault(); event.stopPropagation(); void deleteSelectedAttachmentRows(); }}
                    className="flex items-center gap-1 text-xs font-semibold text-destructive hover:bg-destructive/10 px-2 py-1.5 rounded-lg disabled:opacity-40 disabled:cursor-not-allowed"
                    title={isAR ? "حذف السطور المحددة مع جميع مستنداتها" : "Delete selected rows and their documents"}>
                    <Trash2 className="w-3.5 h-3.5" />{isAR ? "حذف المحدد" : "Delete selected"}{selectedAttachmentRows.length > 0 ? ` (${selectedAttachmentRows.length})` : ""}
                  </button>
                )}
                <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
              </span>
            </span>
          </summary>

          <div className="p-3 space-y-2" dir={isAR ? "rtl" : "ltr"}>
            {user?.role !== "client" && savedAttachmentContext && attachmentSaveFailed && (pendingAttachments.length > 0 || hasAttachmentNatureEdits || attachmentLayoutDirty) && (
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => void retryPendingAttachments()} disabled={attachmentBusy}
                  className="h-8 rounded-lg border border-border px-2 text-xs">{isAR ? "إعادة المحاولة" : "Retry"}</button>
              </div>
            )}
            {attachmentsLoading && <p role="status" className="text-xs text-muted-foreground">{isAR ? "جارٍ التحميل…" : "Loading…"}</p>}
            <ResizableScrollArea storageKey="invoice-attachments" maxHeight={340} minHeight={120} maxDragHeight={1200} className="divide-y divide-border/50">
              {attachmentRows.map((row, index) => {
                const nature = getRowNature(row.key, attachmentLayout, attachments, pendingAttachments);
                const readOnly = user?.role === "client";
                const disabled = readOnly || attachmentBusy || attachmentsLoading;
                const checked = selectedAttachmentRows.includes(row.key);
                return (
                  <div key={row.key} className="py-2">
                    <div className="flex items-start gap-2">
                      <div className="w-16 shrink-0 flex flex-col items-center gap-1 pt-1 text-xs font-semibold text-foreground">
                        <span>{isAR ? `مرفق ${index + 1}` : `File ${index + 1}`}</span>
                        {!readOnly && <input type="checkbox" className="h-4 w-4 accent-primary cursor-pointer" checked={checked} disabled={attachmentBusy || attachmentsLoading}
                          onChange={event => setSelectedAttachmentRows(current => event.target.checked ? [...current, row.key] : current.filter(key => key !== row.key))}
                          title={isAR ? "تحديد السطر للحذف" : "Select row for deletion"} aria-label={isAR ? `تحديد مرفق ${index + 1}` : `Select row ${index + 1}`} />}
                      </div>
                      <div className="min-w-0 flex-1" onBlur={(event) => {
                        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) rememberSuggestion(ATTACHMENT_NATURE_SUGGESTIONS_KEY, nature);
                      }}>
                        <fieldset disabled={disabled} className="min-w-0 border-0 p-0 m-0">
                          <SuggestionInput storageKey={ATTACHMENT_NATURE_SUGGESTIONS_KEY} value={nature}
                            onChange={(value) => updateAttachmentNature(row.key, value)}
                            placeholder={isAR ? "طبيعة المرفق" : "Attachment nature"} dir={isAR ? "rtl" : "ltr"}
                            className="h-8 w-full rounded-lg border border-border bg-background px-2 text-xs text-foreground" resizable />
                        </fieldset>
                        <div className="space-y-1 mt-1">
                          {row.files.map(file => {
                            const opening = openingAttachmentIds.has(file.id);
                            return <div key={attachmentFileKey(file)} className="flex items-center gap-1.5 rounded-md bg-muted/20 px-1.5 py-1 text-xs">
                              <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                              <span className="min-w-0 flex-1 truncate text-muted-foreground" dir="auto" title={file.fileName}>{file.fileName}</span>
                              <button type="button" onClick={() => void handleOpenAttachment(file)} disabled={opening} aria-busy={opening} title={isAR ? "فتح المستند" : "Open document"}
                                aria-label={isAR ? `فتح ${file.fileName}` : `Open ${file.fileName}`} className={attachmentButtonCls}>
                                {opening ? <Loader2 className="h-4 w-4 animate-spin" /> : <ExternalLink className="h-4 w-4" />}
                              </button>
                              {!readOnly && missingAttachmentIds.has(file.id) && (window as any).electronAPI?.recoverAttachmentFile &&
                                <button type="button" onClick={() => void handleOpenAttachment(file, true)} disabled={disabled || opening}
                                  title={isAR ? "البحث عن المرفق" : "Find attachment"} aria-label={isAR ? "البحث عن المرفق" : "Find attachment"} className={attachmentButtonCls}>
                                  <Search className="h-4 w-4" />
                                </button>}
                              {!readOnly && <button type="button" onClick={() => void handleDeleteAttachment(file.id)} disabled={disabled || opening}
                                title={isAR ? "حذف المستند فقط" : "Delete document only"} aria-label={isAR ? `حذف ${file.fileName}` : `Delete ${file.fileName}`} className={attachmentDeleteButtonCls}><Trash2 className="h-4 w-4" /></button>}
                            </div>;
                          })}
                          {row.pendingFiles.map(file => <div key={file.key}>
                            <div className="flex items-center gap-1.5 rounded-md bg-muted/20 px-1.5 py-1 text-xs">
                              <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                              <span className="min-w-0 flex-1 truncate text-muted-foreground" dir="auto" title={file.fileName}>{file.fileName}</span>
                              <button type="button" onClick={() => void openPendingAttachment(file)} title={isAR ? "فتح المستند المختار" : "Open selected document"} className={attachmentButtonCls}><ExternalLink className="h-4 w-4" /></button>
                              {!readOnly && <button type="button" onClick={() => deletePendingAttachment(file)} disabled={disabled}
                                title={isAR ? "حذف المستند فقط" : "Delete document only"} aria-label={isAR ? `حذف ${file.fileName}` : `Delete ${file.fileName}`} className={attachmentDeleteButtonCls}><Trash2 className="h-4 w-4" /></button>}
                            </div>
                            {file.error && <p role="alert" className="mt-1 text-xs text-destructive">{file.error}</p>}
                          </div>)}
                        </div>
                      </div>
                      {!readOnly && <button type="button" onClick={() => void handleAddAttachmentClick(nature, row.key)} disabled={disabled}
                        title={isAR ? "إضافة مستند أو عدة مستندات" : "Add one or more documents"} aria-label={isAR ? `إضافة مستندات إلى مرفق ${index + 1}` : `Add documents to row ${index + 1}`} className={attachmentButtonCls}><Upload className="h-4 w-4" /></button>}
                    </div>
                  </div>
                );
              })}
            </ResizableScrollArea>

          </div>
        </details>

        {showInvoiceAuditLog && (
          <details className="group rounded-2xl border border-border/50 bg-card shadow-sm overflow-hidden min-w-0">
            <summary className="cursor-pointer list-none px-4 py-3 bg-muted/30 flex items-center justify-between gap-3 [&::-webkit-details-marker]:hidden">
              <h3 className="text-sm font-bold">
                {isAR ? "سجل تغييرات الفاتورة" : "Invoice Audit Log"}
              </h3>
              <span className="text-xs text-muted-foreground">
                {auditLogs.length} {isAR ? "عملية" : "events"}
              </span>
              <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
            </summary>

            <ResizableScrollArea storageKey="invoices-form" maxHeight={520} className="divide-y divide-border/40">
              {auditLogs.map((log, i) => {
                const rawDate =
                  log.createdAt ??
                  log.created_at ??
                  JSON.parse(log.changesJson || "{}")?.after?.invoice?.updatedAt ??
                  JSON.parse(log.changesJson || "{}")?.before?.invoice?.updatedAt;
                const dateText = rawDate ? formatDateTime(rawDate, lang) : "-";
                const actionLabel =
                  log.action === "created"
                    ? isAR ? "إنشاء الفاتورة" : "Invoice Created"
                    : log.action === "attachments_updated"
                      ? isAR ? "تم تعديل المرفقات" : "Attachments Updated"
                    : log.action === "updated"
                      ? isAR ? "تعديل الفاتورة" : "Invoice Updated"
                      : log.action === "deleted"
                        ? isAR ? "حذف الفاتورة" : "Invoice Deleted"
                        : log.action === "restored"
                          ? isAR ? "استعادة الفاتورة" : "Invoice Restored"
                          : log.action;
                const summary = getAuditSummary(log);

                return (
                  <div key={i} className="px-4 py-3 space-y-2">
                    <div className="flex flex-nowrap items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="inline-flex rounded-full border border-border bg-muted/40 px-2.5 py-1 text-xs font-bold">
                          {actionLabel}
                        </div>
                        <div className="mt-1 text-xs text-muted-foreground">
                          {isAR ? "بواسطة" : "By"}: {getAuditUsername(log)}
                        </div>
                      </div>
                      <div className="shrink-0 text-xs text-muted-foreground">
                        <bdi dir={dateDirection(lang)}>{dateText}</bdi>
                      </div>
                    </div>
                    <div className="text-xs text-muted-foreground leading-6 break-words">
                      {(Array.isArray(summary) ? summary : [String(summary ?? "")]).map((s: string, idx: number) => (
                        <div key={idx}>• {s}</div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </ResizableScrollArea>
          </details>
        )}
        </div>

        </fieldset>
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 w-[calc(100%-2rem)] max-w-md bg-card/90 backdrop-blur-md border border-border/60 px-4 py-3 rounded-2xl shadow-2xl flex items-center justify-between gap-3 z-40">
          <p className="text-xs text-muted-foreground hidden sm:block truncate">
            {isAR
              ? "تأكد من اكتمال الحقول المطلوبة"
              : "Fill all required fields"}
          </p>

          <div className="flex gap-2 ms-auto">
            <button
              type="button"
              onClick={() => setLocation("/invoices")}
              className="px-4 py-2 text-sm font-medium rounded-xl hover:bg-muted transition-colors"
            >
              {isAR ? "إلغاء" : "Cancel"}
            </button>

            <button
              type="submit"
              disabled={createMut.isPending || updateMut.isPending || attachmentBusy || attachmentsLoading}
              className="px-5 py-2 bg-primary text-primary-foreground text-sm font-semibold rounded-xl shadow-lg shadow-primary/20 hover:-translate-y-0.5 transition-all flex items-center gap-1.5 disabled:opacity-60"
            >
              <Save className="w-4 h-4" />
              {createMut.isPending || updateMut.isPending || attachmentBusy
                ? (isAR ? "جارٍ الحفظ..." : "Saving...")
                : isEdit || Boolean(savedAttachmentContext)
                ? isAR
                  ? "حفظ التغييرات"
                  : "Save Changes"
                : isAR
                ? "إنشاء الفاتورة"
                : "Create Invoice"}
            </button>
          </div>
        </div>
      </form>

     {false && isEdit && user?.role === "admin" && auditLogs.length > 0 && (
        <div className="rounded-2xl border border-border/50 bg-card shadow-sm overflow-hidden">
          <div className="px-5 py-3 border-b border-border/40 flex items-center justify-between">
            <h3 className="text-sm font-bold">
              {isAR ? "سجل تغييرات الفاتورة" : "Invoice Audit Log"}
            </h3>
            <span className="text-xs text-muted-foreground">
              {auditLogs.length} {isAR ? "عملية" : "events"}
            </span>
          </div>

          <div className="divide-y divide-border/40 max-h-80 overflow-y-auto">
            {Array.isArray(auditLogs) &&
              auditLogs.map((log, i) => {
              const rawDate =
                log.createdAt ??
                log.created_at ??
                JSON.parse(log.changesJson || "{}")?.after?.invoice?.updatedAt ??
                JSON.parse(log.changesJson || "{}")?.before?.invoice?.updatedAt;

              const dateText = rawDate
                ? formatDateTime(rawDate, lang)
                : "-";

              const actionLabel =
                log.action === "created"
                  ? isAR ? "إنشاء الفاتورة" : "Invoice Created"
                  : log.action === "updated"
                    ? isAR ? "تعديل الفاتورة" : "Invoice Updated"
                    : log.action === "deleted"
                      ? isAR ? "حذف الفاتورة" : "Invoice Deleted"
                      : log.action === "restored"
                        ? isAR ? "استعادة الفاتورة" : "Invoice Restored"
                        : log.action;
              const actionStyle =
                log.action === "created"
                  ? "bg-muted/30 text-foreground border-border"
                  : log.action === "attachments_updated"
                    ? "bg-muted/30 text-muted-foreground border-border"
                  : log.action === "updated"
                    ? "bg-muted/30 text-muted-foreground border-border"
                    : log.action === "deleted"
                      ? "bg-destructive/10 text-destructive border-destructive/30"
                      : "bg-muted/30 text-muted-foreground border-border";

              const summary = getAuditSummary(log);

              return (
                <div
                    key={i}
                    className="px-5 py-3 grid grid-cols-1 md:grid-cols-[0.6fr_3fr_0.7fr] gap-4 items-start"
                  >
                  <div className="min-w-0">
                    <div className={`inline-flex rounded-full border px-2.5 py-1 text-xs font-bold ${actionStyle}`}>
                      {actionLabel}
                    </div>
                    <div className="text-xs text-muted-foreground mt-2 leading-5">
                      {isAR ? "بواسطة" : "By"}: {getAuditUsername(log)}
                    </div>
                  </div>

                  <div className="min-w-0 text-xs text-muted-foreground space-y-2 leading-6 break-words whitespace-normal px-2">
                    {(Array.isArray(summary) ? summary : [String(summary ?? "")]).map((s: string, idx: number) => (
                      <div key={idx}>• {s}</div>
                    ))}
                  </div>

                  <div className="min-w-0 text-xs text-muted-foreground break-words whitespace-normal md:text-start pl-2">
                    <bdi dir={dateDirection(lang)}>{dateText}</bdi>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </motion.div>
  );
}
