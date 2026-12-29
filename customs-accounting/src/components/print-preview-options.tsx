import { readInvoiceStatus } from "./InvoiceStatusFilter";
import { toggleFilter } from "@/lib/multi-filter";
import { useContext } from "react";
import { DocumentPreviewCommand } from "@/components/document-preview";
import { useEffect, useState, type ReactNode } from "react";
import { FileDown, Printer, ZoomIn, ZoomOut } from "lucide-react";
import {
  Menubar, MenubarCheckboxItem, MenubarContent, MenubarItem, MenubarMenu,
  MenubarSeparator, MenubarShortcut, MenubarTrigger,
} from "@/components/ui/menubar";

type PrintOptionId = "invoiceDueDate" | "chequeStatus" | "chequeClause" | "logo" | "watermark" | "stamp" | "stampPosition" | "receiverSignature" | "accountantSignature" | "advanceAndRemaining";

type PrintOption = {
  id: PrintOptionId;
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
};

export function usePrintPreference(key: string, fallback: boolean) {
  const [checked, setChecked] = useState(() => {
    try {
      return (localStorage.getItem(key) ?? String(fallback)) === "true";
    } catch {
      return fallback;
    }
  });

  function update(value: boolean) {
    setChecked(value);
    try {
      localStorage.setItem(key, String(value));
    } catch {
      // The preview still works when storage is unavailable.
    }
  }

  return [checked, update] as const;
}

export function PrintInvoiceStatusMenu({ isAR, value, onChange }: {
  isAR: boolean;
  value: string;
  onChange: (value: string) => void;
}) {
  const selected = value === "all" || !value ? "issued,paid" : value;
  const statuses = [
    ["all", "الكل (صادرة ومدفوعة)", "All (issued and paid)"],
    ["issued", "صادرة", "Issued"],
    ["paid", "مدفوعة", "Paid"],
  ];
  return (
    <MenubarMenu>
      <MenubarTrigger>{isAR ? "حالات الفاتورة" : "Invoice Statuses"}</MenubarTrigger>
      <MenubarContent className="print:hidden z-[100] bg-white text-slate-900 opacity-100 animate-none">
        {statuses.map(([id, ar, en]) => (
          <MenubarCheckboxItem key={id} checked={id === "all" ? value === "all" : selected.split(",").includes(id)}
            onSelect={event => event.preventDefault()}
            onCheckedChange={() => onChange(id === "all" ? "all" : readInvoiceStatus(toggleFilter(selected, id, ",", "all")))}>
            {isAR ? ar : en}
          </MenubarCheckboxItem>
        ))}
      </MenubarContent>
    </MenubarMenu>
  );
}

export function PrintPreviewOptions({
  isAR, options, onPrint, outputDisabled = false, extraMenus, settingsActions,
}: {
  isAR: boolean;
  options: PrintOption[];
  onPrint: () => void;
  outputDisabled?: boolean;
  extraMenus?: ReactNode;
  settingsActions?: ReactNode;
}) {
  const inlineCommand = useContext(DocumentPreviewCommand);
  const command = window.name === "external-print-window"
    ? window.electronAPI?.runPrintPreviewCommand
    : inlineCommand;
  const text = (ar: string, en: string) => isAR ? ar : en;
  const print = text("طباعة", "Print");
  const save = text("حفظ PDF", "Save PDF");
  const zoomIn = text("تكبير", "Zoom In");
  const zoomOut = text("تصغير", "Zoom Out");

  useEffect(() => {
    command?.("ready");
  }, [command]);

  useEffect(() => {
    if (!command) return;
    const handleKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.defaultPrevented) return;
      switch (event.code) {
        case "KeyP": event.preventDefault(); if (!outputDisabled) onPrint(); break;
        case "KeyS": event.preventDefault(); if (!outputDisabled) command("save"); break;
        case "KeyW": event.preventDefault(); command("close"); break;
        case "Digit0": event.preventDefault(); command("reset-zoom"); break;
        case "NumpadAdd":
        case "Equal": event.preventDefault(); command("zoom-in"); break;
        case "NumpadSubtract":
        case "Minus": event.preventDefault(); command("zoom-out"); break;
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [command, onPrint, outputDisabled]);

  const quickActions = [
    { label: print, icon: Printer, run: onPrint, disabled: outputDisabled },
    ...(command ? [
      { label: save, icon: FileDown, run: () => command("save"), disabled: outputDisabled },
      { label: zoomIn, icon: ZoomIn, run: () => command("zoom-in") },
      { label: zoomOut, icon: ZoomOut, run: () => command("zoom-out") },
    ] : []),
  ];

  return (
    <div className="flex items-center gap-2" dir={isAR ? "rtl" : "ltr"}>
      <style>{`
        @media screen {
          .ledger-document-preview .print-page,
          .print-page:has(> .print-content),
          .print-page.receipt-print-page {
            margin-top: 16px;
            margin-bottom: 16px;
            zoom: var(--ledger-preview-document-zoom, 1);
          }
        }
      `}</style>
      <Menubar dir={isAR ? "rtl" : "ltr"} className="h-8 gap-0 border-0 bg-transparent p-0 shadow-none space-x-0">
        <MenubarMenu>
          <MenubarTrigger>{text("ملف", "File")}</MenubarTrigger>
          <MenubarContent className="print:hidden z-[100] bg-white text-slate-900 opacity-100 animate-none">
            <MenubarItem disabled={outputDisabled} onSelect={onPrint}>{print}<MenubarShortcut className="ml-0 ms-auto ps-4" dir="ltr">Ctrl+P</MenubarShortcut></MenubarItem>
            {command && <>
              <MenubarItem disabled={outputDisabled} onSelect={() => command("save")}>{save}<MenubarShortcut className="ml-0 ms-auto ps-4" dir="ltr">Ctrl+S</MenubarShortcut></MenubarItem>
              <MenubarSeparator />
              <MenubarItem onSelect={() => command("close")}>
                {text("إغلاق المعاينة", "Close Preview")}<MenubarShortcut className="ml-0 ms-auto ps-4" dir="ltr">Ctrl+W</MenubarShortcut>
              </MenubarItem>
            </>}
          </MenubarContent>
        </MenubarMenu>
        {command && <MenubarMenu>
          <MenubarTrigger>{text("تحرير", "Edit")}</MenubarTrigger>
          <MenubarContent className="print:hidden z-[100] bg-white text-slate-900 opacity-100 animate-none">
            <MenubarItem onSelect={() => command("undo")}>{text("تراجع", "Undo")}</MenubarItem>
            <MenubarItem onSelect={() => command("redo")}>{text("إعادة", "Redo")}</MenubarItem>
            <MenubarSeparator />
            <MenubarItem onSelect={() => command("cut")}>{text("قص", "Cut")}</MenubarItem>
            <MenubarItem onSelect={() => command("copy")}>{text("نسخ", "Copy")}</MenubarItem>
            <MenubarItem onSelect={() => command("paste")}>{text("لصق", "Paste")}</MenubarItem>
            <MenubarItem onSelect={() => command("selectAll")}>{text("تحديد الكل", "Select All")}</MenubarItem>
          </MenubarContent>
        </MenubarMenu>}
        {command && <MenubarMenu>
          <MenubarTrigger>{text("عرض", "View")}</MenubarTrigger>
          <MenubarContent className="print:hidden z-[100] bg-white text-slate-900 opacity-100 animate-none">
            <MenubarItem onSelect={() => command("zoom-in")}>{zoomIn}<MenubarShortcut className="ml-0 ms-auto ps-4" dir="ltr">Ctrl++</MenubarShortcut></MenubarItem>
            <MenubarItem onSelect={() => command("zoom-out")}>{zoomOut}<MenubarShortcut className="ml-0 ms-auto ps-4" dir="ltr">Ctrl+-</MenubarShortcut></MenubarItem>
            <MenubarItem onSelect={() => command("reset-zoom")}>
              {text("الحجم الفعلي", "Actual Size")}<MenubarShortcut className="ml-0 ms-auto ps-4" dir="ltr">Ctrl+0</MenubarShortcut>
            </MenubarItem>
            <MenubarItem onSelect={() => command("fullscreen")}>{text("ملء الشاشة", "Full Screen")}</MenubarItem>
          </MenubarContent>
        </MenubarMenu>}
        {(options.length > 0 || settingsActions) && <MenubarMenu>
          <MenubarTrigger>{text("الضبط", "Settings")}</MenubarTrigger>
          <MenubarContent className="print:hidden z-[100] bg-white text-slate-900 opacity-100 animate-none">
            {options.map(({ id, label, checked, disabled, onChange }) => (
              <MenubarCheckboxItem key={id} checked={checked && !disabled} disabled={disabled} onCheckedChange={onChange}>
                {label}
              </MenubarCheckboxItem>
            ))}
            {options.length > 0 && settingsActions && <MenubarSeparator />}
            {settingsActions}
          </MenubarContent>
        </MenubarMenu>}
        {extraMenus}
      </Menubar>
      <div className="flex items-center gap-0.5 border-s border-gray-300 ps-2">
        {quickActions.map(({ label, icon: Icon, run, disabled }) => (
          <button key={label} type="button" title={label} aria-label={label} disabled={disabled} onClick={run}
            className="grid size-8 place-items-center rounded text-slate-700 hover:bg-blue-100 disabled:opacity-40 disabled:hover:bg-transparent focus-visible:outline-2 focus-visible:outline-blue-600">
            <Icon className="size-4" />
          </button>
        ))}
      </div>
    </div>
  );
}
