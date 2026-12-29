import { MultiFilter } from "./MultiFilter";
import { useLanguage } from "@/lib/language-context";

const labels = {
  issued: ["صادرة", "Issued"],
  paid: ["مدفوعة", "Paid"],
} as const;

type InvoiceStatus = keyof typeof labels;

function isInvoiceStatus(value: string | null): value is InvoiceStatus {
  return value !== null && Object.prototype.hasOwnProperty.call(labels, value);
}

export function readInvoiceStatus(value: string | null): string {
  const selected = [...new Set((value ?? "").split(",").filter(isInvoiceStatus))];
  return selected.length === 1 ? selected[0] : "all";
}

export function matchesStatementStatus(filter: string, status: unknown) {
  return (status === "issued" || status === "paid") && (!filter || filter === "all" || status === filter);
}

export function InvoiceStatusCaption({ value }: { value: string }) {
  const { lang } = useLanguage();
  if (!value) return null;
  const isAR = lang === "ar";
  const label = value === "all" ? (isAR ? "صادرة ومدفوعة" : "Issued and paid") : value.split(",").filter(isInvoiceStatus).map(key => labels[key][isAR ? 0 : 1]).join(isAR ? "، " : ", ");
  return <p className="mt-2 text-xs font-semibold text-gray-700">{isAR ? "حالة الفاتورة" : "Invoice status"} · {label}</p>;
}

export function InvoiceStatusFilter({
  value,
  onChange,
  className,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  className: string;
  disabled?: boolean;
}) {
  const { lang } = useLanguage();
  const isAR = lang === "ar";
  return (
    <MultiFilter value={value || "all"} onChange={next => {
        const status = readInvoiceStatus(next);
        onChange(status === "all" ? "" : status);
      }} className={className} disabled={disabled}
      label={isAR ? "الكل (صادرة ومدفوعة)" : "All (issued and paid)"}
      allSelection="issued,paid"
      options={Object.entries(labels).map(([value, names]) => ({ value, label: names[isAR ? 0 : 1] }))} />
  );
}
