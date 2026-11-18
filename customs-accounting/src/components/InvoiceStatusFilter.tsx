import { useLanguage } from "@/lib/language-context";

const labels = {
  draft: ["مسودة", "Draft"],
  issued: ["صادرة", "Issued"],
  paid: ["مدفوعة", "Paid"],
  cancelled: ["ملغاة", "Cancelled"],
} as const;

type InvoiceStatus = keyof typeof labels;

function isInvoiceStatus(value: string | null): value is InvoiceStatus {
  return value !== null && Object.prototype.hasOwnProperty.call(labels, value);
}

export function readInvoiceStatus(value: string | null): InvoiceStatus | "" {
  return isInvoiceStatus(value) ? value : "";
}

export function InvoiceStatusCaption({ value }: { value: string }) {
  const { lang } = useLanguage();
  if (value !== "all" && !isInvoiceStatus(value)) return null;
  const isAR = lang === "ar";
  const label = value === "all" ? (isAR ? "كل الحالات" : "All statuses") : labels[value][isAR ? 0 : 1];
  return <p className="mt-2 text-xs font-semibold text-gray-700">{isAR ? "حالة الفاتورة" : "Invoice status"} · {label}</p>;
}

export function InvoiceStatusFilter({
  value,
  onChange,
  className,
  disabled,
  includeDefault = false,
}: {
  value: string;
  onChange: (value: string) => void;
  className: string;
  disabled?: boolean;
  includeDefault?: boolean;
}) {
  const { lang } = useLanguage();
  const isAR = lang === "ar";
  return (
    <select
      aria-label={isAR ? "حالة الفاتورة" : "Invoice status"}
      className={className}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    >
      {includeDefault && <option value="">{isAR ? "الحركات الافتراضية" : "Default transactions"}</option>}
      <option value={includeDefault ? "all" : ""}>{isAR ? "كل حالات الفاتورة" : "All invoice statuses"}</option>
      {Object.entries(labels).map(([status, label]) => (
        <option key={status} value={status}>{label[isAR ? 0 : 1]}</option>
      ))}
    </select>
  );
}
