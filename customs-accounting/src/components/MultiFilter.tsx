import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useLanguage } from "@/lib/language-context";
import { toggleFilter } from "@/lib/multi-filter";

export function MultiFilter({ value, onChange, options, label, className, id, disabled,
  separator = ",", allSelection }: {
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
  label: string;
  className: string;
  id?: string;
  disabled?: boolean;
  separator?: string;
  allSelection?: string;
}) {
  const ar = useLanguage().lang === "ar";
  const [query, setQuery] = useState("");
  const all = allSelection ? "all" : "";
  const selected = value === all && allSelection ? allSelection : value;
  const keys = value && value !== all ? value.split(separator) : [];
  const checkedKeys = new Set(selected.split(separator));
  const labels = new Map<string, string>();
  if (keys.length) {
    for (const option of options) {
      if (!labels.has(option.value)) labels.set(option.value, option.label);
    }
  }
  const summary = keys.map(k => labels.get(k) ?? k).join(ar ? "، " : ", ")
    || label;
  const needle = query.trim().toLowerCase();
  const visible = needle ? options.filter(o => o.label.toLowerCase().includes(needle)) : options;
  const row = "flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-muted cursor-pointer";
  return <Popover onOpenChange={() => setQuery("")}>
    <PopoverTrigger asChild>
      <button type="button" id={id} disabled={disabled} title={summary} aria-label={label + " · " + summary}
        className={className + " flex min-w-0 items-center justify-between gap-1 text-start"}>
        <span className="truncate">{summary}</span>
        {keys.length > 1 && <span className="text-primary font-bold">{keys.length}</span>}
        <ChevronDown className="h-4 w-4 shrink-0" />
      </button>
    </PopoverTrigger>
    <PopoverContent dir={ar ? "rtl" : "ltr"} aria-label={label} collisionPadding={8}
      className="z-[150] w-[max(14rem,var(--radix-popover-trigger-width))] max-w-[94vw] p-2 text-sm print:hidden">
      {options.length > 6 && <input type="search" value={query} onChange={e => setQuery(e.target.value)}
        placeholder={ar ? "بحث…" : "Search…"} className="w-full rounded border bg-background p-2" />}
      <label className={row + " font-semibold text-primary"}>
        <input type="checkbox" checked={value === all} onChange={() => onChange(all)} />
        {allSelection ? label : ar ? "الكل" : "All"}
      </label>
      <div className="max-h-[35vh] overflow-y-auto border-y py-1">
        {visible.map(o => <label key={o.value} className={row}>
          <input type="checkbox" checked={checkedKeys.has(o.value)}
            onChange={() => onChange(toggleFilter(selected, o.value, separator, all))} />
          {o.label}
        </label>)}
        {!visible.length && <p className="p-2">{ar ? "لا توجد نتائج" : "No results"}</p>}
      </div>
      <button type="button" className="w-full pt-2 text-primary" onClick={() => { setQuery(""); onChange(all); }}>
        {ar ? "مسح الاختيارات" : "Clear selections"}
      </button>
    </PopoverContent>
  </Popover>;
}
