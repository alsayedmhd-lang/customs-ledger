import { useRef, useState, type PointerEvent } from "react";
import { FileSpreadsheet, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { savePdf } from "@/lib/pdf";
import { formatNumber, formatPrintDate, type DisplayLanguage } from "@/lib/utils";
import "./table-export.css";

type Orientation = "auto" | "portrait" | "landscape";
type CellValue = string | number | null | undefined;

export interface ExportColumn<Row> {
  id: string;
  label: string;
  kind?: "amount" | "date" | "count";
  width?: number;
  value: (row: Row, index: number) => CellValue;
}

interface TableExportProps<Row> {
  storageKey: string;
  title: string;
  filters: string[];
  rows: readonly Row[];
  columns: readonly ExportColumn<Row>[];
  lang: DisplayLanguage;
  fromDate: string;
  toDate: string;
  showAmounts: boolean;
  hasUnsavedChanges?: boolean;
}

interface Report {
  columns: (Pick<ExportColumn<never>, "id" | "label" | "kind" | "width"> & { resizedWidth?: number })[];
  rows: CellValue[][];
  totals: (number | undefined)[];
  showGrandTotal: boolean;
  orientation: Exclude<Orientation, "auto">;
  fileName: string;
  description: string;
}

const COLUMN_WIDTH = 16;
const COLUMN_DRAG_TYPE = "application/x-ledger-report-column";

function moveReportColumn(report: Report, from: number, to: number): Report {
  const order = report.columns.map((_, index) => index);
  order.splice(to, 0, ...order.splice(from, 1));
  return {
    ...report,
    columns: order.map(index => report.columns[index]),
    rows: report.rows.map(row => order.map(index => row[index])),
    totals: order.map(index => report.totals[index]),
  };
}
const AMOUNT_FORMAT = "#,##0.00";

function sumTotals(totals: (number | undefined)[]) {
  return totals.reduce<number>((sum, total) => sum + Math.round((total ?? 0) * 100), 0) / 100;
}

function reportDateRange(from: string, to: string, dates: CellValue[]) {
  const isoDay = (value: CellValue) => /^\d{4}-\d{2}-\d{2}(?=$|[T ])/.exec(String(value ?? ""))?.[0];
  let first: string | undefined;
  let last: string | undefined;
  for (const value of dates) {
    const day = isoDay(value);
    if (!day) continue;
    if (!first || day < first) first = day;
    if (!last || day > last) last = day;
  }
  return { start: isoDay(from) ?? first, end: isoDay(to) ?? last };
}

function tableFileName(title: string, lang: DisplayLanguage, range: ReturnType<typeof reportDateRange>) {
  const start = range.start ?? (lang === "ar" ? "البداية" : "Beginning");
  const end = range.end ?? (lang === "ar" ? "النهاية" : "End");
  const safeTitle = title.replace(/[<>:"/\\|?*]+/g, "-").trim();
  return lang === "ar" ? `${safeTitle} - من ${start} إلى ${end}` : `${safeTitle} - From ${start} to ${end}`;
}

function reportDescription(title: string, lang: DisplayLanguage, range: ReturnType<typeof reportDateRange>, count: number) {
  const isolate = (value: string) => lang === "ar" ? `\u2066${value}\u2069` : value;
  const from = range.start ? isolate(formatPrintDate(range.start)) : "—";
  const to = range.end ? isolate(formatPrintDate(range.end)) : "—";
  const invoices = isolate(formatNumber(count, 0, lang));
  return lang === "ar"
    ? `ملخص ${title} · من تاريخ ${from} · إلى تاريخ ${to} · عدد الفواتير ${invoices}`
    : `${title} summary · From ${from} · To ${to} · Invoice count ${invoices}`;
}

function excelDate(value: CellValue): Date | string {
  if (!value) return "";
  const text = String(value);
  const ISO = /^\d{4}-\d{2}-\d{2}(?=$|[T ])/;
  if (ISO.test(text)) {
    const day = text.slice(0, 10);
    const date = new Date(`${day}T00:00:00Z`);
    if (!Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day) return date;
  }
  return text;
}

async function writeExcel(report: Report, title: string, lang: DisplayLanguage) {
  const { default: ExcelJS } = await import("exceljs");
  const workbook = new ExcelJS.Workbook();
  const columnCount = report.columns.length;
  const summary: { label: string; value: number; column?: number }[] = report.totals.flatMap((total, index) =>
    total === undefined ? [] : [{ label: report.columns[index].label, value: total, column: index + 1 }],
  );
  if (report.showGrandTotal && summary.length) summary.push({
    label: lang === "ar" ? "الإجمالي" : "Grand total",
    value: sumTotals(report.totals),
  });
  const headerRowNumber = summary.length ? 4 + 2 * Math.ceil(summary.length / columnCount) : 3;
  const sheet = workbook.addWorksheet(title.slice(0, 31), {
    views: [{ state: "frozen", ySplit: headerRowNumber, rightToLeft: lang === "ar", showGridLines: false }],
    pageSetup: { paperSize: 9, orientation: report.orientation, fitToPage: true, fitToWidth: 1, fitToHeight: 1 },
  });
  sheet.columns = report.columns.map(column => ({ width: column.resizedWidth ?? (column.kind === "count" && summary.length ? 11 : (column.width ?? COLUMN_WIDTH)) }));
  if (columnCount > 1) {
    sheet.mergeCells(1, 1, 1, columnCount);
    sheet.mergeCells(2, 1, 2, columnCount);
  }
  sheet.getCell("A1").value = title;
  sheet.getCell("A1").font = { bold: true, size: 15, color: { argb: "FF172033" } };
  sheet.getCell("A1").alignment = { horizontal: "center", vertical: "middle" };
  sheet.getRow(1).height = 30;
  const description = sheet.getCell("A2");
  // Some spreadsheet viewers display the direction marks that PDF needs.
  const plainDescription = report.description.replace(/[\u2066-\u2069]/g, "");
  description.value = plainDescription;
  description.font = { size: 10, color: { argb: "FF475569" } };
  description.alignment = { horizontal: "center", wrapText: true, vertical: "middle", readingOrder: lang === "ar" ? "rtl" : "ltr" };
  const descriptionWidth = sheet.columns.reduce((sum, column) => sum + (column.width ?? COLUMN_WIDTH), 0);
  sheet.getRow(2).height = Math.max(24, 16 * Math.ceil(plainDescription.length / Math.max(1, descriptionWidth - 2)));
  const summaryAmountRows: number[] = [];
  for (let offset = 0; offset < summary.length; offset += columnCount) {
    const entries = summary.slice(offset, offset + columnCount);
    const labels = sheet.addRow(entries.map(entry => entry.label));
    const amounts = sheet.addRow(entries.map(entry => entry.value));
    summaryAmountRows.push(amounts.number);
    labels.alignment = { horizontal: "center", wrapText: true, vertical: "middle" };
    amounts.alignment = { horizontal: "center", vertical: "middle" };
    amounts.height = 20;
    labels.height = 30;
    entries.forEach((entry, index) => {
      const labelCell = labels.getCell(index + 1);
      const amountCell = amounts.getCell(index + 1);
      const isGrandTotal = entry.column === undefined;
      const color = isGrandTotal ? "FFE2E8F0" : "FFEFF3F8";
      labelCell.fill = amountCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: color } };
      amountCell.font = { bold: true };
      amountCell.numFmt = AMOUNT_FORMAT;
    });
  }
  const header = sheet.getRow(headerRowNumber);
  header.values = report.columns.map(column => column.label);
  header.font = { bold: true, color: { argb: "FFFFFFFF" } };
  header.eachCell({ includeEmpty: true }, cell => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF334155" } };
  });
  header.alignment = { horizontal: "center", wrapText: true, vertical: "middle" };
  header.height = 32;
  for (const values of report.rows) {
    const row = sheet.addRow(values.map((value, index) => report.columns[index].kind === "date"
      ? excelDate(value)
      : value ?? ""));
    row.alignment = { horizontal: "center", wrapText: true, vertical: "middle" };
    let lineCount = 1;
    report.columns.forEach((column, index) => {
      const cell = row.getCell(index + 1);
      if (column.kind === "date") {
        cell.numFmt = "dd/mm/yyyy";
        cell.alignment = { horizontal: "center", vertical: "middle", readingOrder: "ltr" };
      }
      if (column.kind === "amount") cell.numFmt = AMOUNT_FORMAT;
      if (row.number % 2 === headerRowNumber % 2) {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF4F7FA" } };
      }
      if (column.id.toLowerCase() === "notes") {
        cell.alignment = { horizontal: lang === "ar" ? "right" : "left", vertical: "middle", wrapText: true };
      }
      if (typeof cell.value === "string") {
        const available = Math.max(1, (sheet.getColumn(index + 1).width ?? COLUMN_WIDTH) - 2);
        const lines = cell.value.split(/\r?\n/).reduce((count, part) => count + Math.max(1, Math.ceil(part.length / available)), 0);
        lineCount = Math.max(lineCount, lines);
      }
    });
    row.height = Math.min(409, Math.max(21, lineCount * 16));
  }
  const lastDataRow = sheet.rowCount;
  sheet.autoFilter = { from: { row: headerRowNumber, column: 1 }, to: { row: lastDataRow, column: columnCount } };
  if (report.rows.length) {
    let countColumn = report.columns.findIndex((_, index) =>
      report.rows.every(row => row[index] != null && row[index] !== ""),
    ) + 1;
    if (countColumn === 0) {
      countColumn = columnCount + 1;
      sheet.getColumn(countColumn).hidden = true;
      for (let row = headerRowNumber + 1; row <= lastDataRow; row++) {
        sheet.getCell(row, countColumn).value = 1;
      }
    }
    const first = sheet.getCell(headerRowNumber + 1, countColumn).address;
    const last = sheet.getCell(lastDataRow, countColumn).address;
    const countLabel = lang === "ar" ? "عدد الفواتير" : "Invoice count";
    const prefix = plainDescription.slice(0, plainDescription.lastIndexOf(" · "));
    const caption = `${prefix} · ${countLabel} `.replace(/"/g, '""');
    description.value = {
      formula: `"${caption}"&SUBTOTAL(3,${first}:${last})`,
      result: plainDescription,
    };
  }
  if (summary.length) {
    const labelIndex = report.columns.findIndex(column => column.kind !== "amount");
    const label = lang === "ar" ? "الإجمالي" : "Totals";
    if (labelIndex === -1) {
      const labelRow = sheet.getRow(sheet.rowCount + 1);
      if (columnCount > 1) sheet.mergeCells(labelRow.number, 1, labelRow.number, columnCount);
      labelRow.getCell(1).value = label;
      labelRow.font = { bold: true };
      labelRow.alignment = { horizontal: "center", vertical: "middle" };
    }
    const totalsRow = sheet.addRow(report.totals.map((total, index) => total ?? (index === labelIndex ? "Σ" : "")));
    totalsRow.font = { bold: true, color: { argb: "FF172033" } };
    totalsRow.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    totalsRow.height = 22;
    report.totals.forEach((total, index) => {
      const cell = totalsRow.getCell(index + 1);
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } };
      if (total === undefined) return;
      cell.numFmt = AMOUNT_FORMAT;
      if (lastDataRow > headerRowNumber) {
        const first = sheet.getCell(headerRowNumber + 1, index + 1).address;
        const last = sheet.getCell(lastDataRow, index + 1).address;
        cell.value = { formula: `SUBTOTAL(9,${first}:${last})`, result: total };
      }
    });
    if (report.rows.length) {
      const firstTotal = totalsRow.getCell(1).address;
      const lastTotal = totalsRow.getCell(columnCount).address;
      summary.forEach((entry, index) => {
        const row = summaryAmountRows[Math.floor(index / columnCount)];
        const cell = sheet.getCell(row, index % columnCount + 1);
        cell.value = {
          formula: entry.column === undefined
            ? `SUM(${firstTotal}:${lastTotal})`
            : totalsRow.getCell(entry.column).address,
          result: entry.value,
        };
      });
    }
  }
  sheet.pageSetup.printArea = `A1:${sheet.getCell(sheet.rowCount, columnCount).address}`;
  sheet.pageSetup.printTitlesRow = `${headerRowNumber}:${headerRowNumber}`;
  const buffer = await workbook.xlsx.writeBuffer();
  const bytes = new Uint8Array(buffer);
  if (window.electronAPI?.saveSummaryExcel) {
    const result = await window.electronAPI.saveSummaryExcel(report.fileName, bytes);
    if (!result.success && !result.canceled) throw new Error(result.error);
    return;
  }
  const url = URL.createObjectURL(new Blob([bytes], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${report.fileName}.xlsx`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function TableExport<Row>({
  storageKey, title, filters, rows, columns, lang, fromDate, toDate, showAmounts, hasUnsavedChanges,
}: TableExportProps<Row>) {
  const isAR = lang === "ar";
  const tr = (ar: string, en: string) => isAR ? ar : en;
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<string[]>([]);
  const [orientation, setOrientation] = useState<Orientation>("auto");
  const [preview, setPreview] = useState<Report>();
  const [expanded, setExpanded] = useState(false);
  const previewDialog = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({});
  const resize = useRef<{ id: string; start: number; width: number; unitsPerPixel: number } | null>(null);
  const [error, setError] = useState("");
  const defaultColumns = () => columns.filter(column => showAmounts || column.kind !== "amount").map(column => column.id);
  const selected = selection.flatMap(id => {
    const column = columns.find(candidate => candidate.id === id);
    return column ? [column] : [];
  });
  const selectionKey = `ledger-table-export:${storageKey}`;

  function openOptions() {
    const defaults = defaultColumns();
    let saved = defaults;
    try {
      const value: unknown = JSON.parse(localStorage.getItem(selectionKey) ?? "null");
      if (Array.isArray(value)) {
        saved = [...new Set(value.filter((id): id is string => typeof id === "string" && columns.some(column => column.id === id)))];
      }
    } catch { /* Keep default columns when storage is unavailable. */ }
    setSelection(saved.length ? saved : defaults);
    setOrientation("auto");
    setError("");
    setPreview(undefined);
    setExpanded(false);
    setOpen(true);
  }

  function saveSelection(ids: string[]) {
    try {
      localStorage.setItem(selectionKey, JSON.stringify(ids));
    } catch { /* Export remains available without storage. */ }
  }

  function moveColumn(from: number, to: number) {
    if (!preview || busy || !Number.isInteger(from) || from < 0 || from >= preview.columns.length ||
        to < 0 || to >= preview.columns.length || from === to) return;
    const reordered = moveReportColumn(preview, from, to);
    const ids = reordered.columns.map(column => column.id);
    setPreview(reordered);
    setSelection(ids);
    saveSelection(ids);
  }

  function startResize(event: PointerEvent<HTMLButtonElement>, column: Report["columns"][number]) {
    if (!preview || busy || event.button !== 0) return;
    const tableWidth = event.currentTarget.closest("table")?.getBoundingClientRect().width;
    if (!tableWidth) return;
    const totalWidth = preview.columns.reduce((sum, item) => sum + (item.resizedWidth ?? item.width ?? COLUMN_WIDTH), 0);
    resize.current = {
      id: column.id,
      start: event.clientX,
      width: column.resizedWidth ?? column.width ?? COLUMN_WIDTH,
      unitsPerPixel: totalWidth / tableWidth,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  function resizeColumn(id: string, width: number) {
    const resizedWidth = Math.min(80, Math.max(4, width));
    setColumnWidths(previous => ({ ...previous, [id]: resizedWidth }));
    setPreview(previous => previous && ({
      ...previous,
      columns: previous.columns.map(column => column.id === id ? { ...column, resizedWidth } : column),
    }));
  }

  function makeReport(): Report {
    saveSelection(selected.map(column => column.id));
    const wide = selected.reduce((width, column) => width + (column.width ?? COLUMN_WIDTH), 0) > 105;
    const data = rows.map((row, index) => selected.map(column => column.value(row, index)));
    const totals = selected.map((column, index) => {
      if (column.kind !== "amount") return undefined;
      return data.reduce((sum, row) => {
        const value = row[index];
        return sum + (typeof value === "number" && Number.isFinite(value)
          ? Math.sign(value) * Math.round((Math.abs(value) + Number.EPSILON) * 100)
          : 0);
      }, 0) / 100;
    });
    const dateColumn = columns.find(column => column.kind === "date");
    const range = reportDateRange(fromDate, toDate, dateColumn ? rows.map(dateColumn.value) : []);
    return {
      columns: selected.map(({ id, label, kind, width }) => ({ id, label, kind, width, resizedWidth: columnWidths[id] })),
      rows: data,
      totals,
      showGrandTotal: storageKey !== "invoices",
      orientation: orientation === "auto" ? (wide ? "landscape" : "portrait") : orientation,
      fileName: tableFileName(title, lang, range),
      description: reportDescription(title, lang, range, data.length),
    };
  }

  async function exportExcel() {
    setBusy(true);
    setError("");
    try {
      await writeExcel(preview ?? makeReport(), title, lang);
    } catch {
      setError(tr("تعذّر حفظ ملف Excel.", "Could not save the Excel file."));
    } finally {
      setBusy(false);
    }
  }

  async function exportPdf() {
    if (!preview) return;
    setBusy(true);
    setError("");
    try {
      const result = await savePdf(preview.fileName, { preferCSSPageSize: true });
      if (result && !result.success && !result.canceled) throw new Error(result.error);
    } catch {
      setError(tr("تعذّر حفظ ملف PDF.", "Could not save the PDF."));
    } finally {
      setBusy(false);
    }
  }

  const previewLabelIndex = preview?.columns.findIndex(column => column.kind !== "amount");

  return (
    <>
      <Button type="button" variant="outline" onClick={openOptions} disabled={!rows.length}>
        <Printer className="h-4 w-4" />
        {tr("طباعة الجدول / Excel", "Print Table / Excel")}
      </Button>
      <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value); }}>
        <DialogContent
          ref={previewDialog}
          dir={isAR ? "rtl" : "ltr"}
          data-expanded={preview ? expanded : undefined}
          className={preview ? "ledger-table-export-preview w-[min(94vw,1050px)] max-w-none overflow-auto" : "max-h-[90dvh] w-[min(95vw,36rem)] overflow-auto"}
        >
          <div className="ledger-table-export-controls space-y-3 px-4">
            <DialogTitle>{preview ? tr("معاينة الجدول", "Table Preview") : tr("طباعة وتصدير الجدول", "Print and Export Table")}</DialogTitle>
            <DialogDescription>
              {title} · {formatNumber((preview?.rows ?? rows).length, 0, lang)} {tr("صف", "rows")}
            </DialogDescription>
            {!preview && filters.some(Boolean) && <p dir="auto" className="break-words text-sm text-muted-foreground">{filters.filter(Boolean).join(" · ")}</p>}
            {hasUnsavedChanges && !preview && (
              <p role="status" className="rounded-md border bg-muted p-2 text-sm">
                {tr("هناك تعديلات غير محفوظة. يعرض التصدير القيم المحفوظة.", "There are unsaved edits. The export uses saved values.")}
              </p>
            )}
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            {preview ? (
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" disabled={busy} onClick={() => {
                  previewDialog.current?.style.removeProperty("width");
                  previewDialog.current?.style.removeProperty("height");
                  setExpanded(false);
                  setPreview(undefined);
                  setError("");
                }}>{tr("رجوع للأعمدة", "Back to Columns")}</Button>
                <Button type="button" variant="outline" aria-pressed={expanded} onClick={() => setExpanded(value => !value)}>
                  {expanded ? tr("استعادة الحجم", "Restore Size") : tr("تكبير المعاينة", "Expand Preview")}
                </Button>
                <Button type="button" variant="outline" disabled={busy} onClick={() => window.print()}>{tr("طباعة", "Print")}</Button>
                <Button type="button" disabled={busy} onClick={() => void exportPdf()}>{tr("حفظ PDF", "Save PDF")}</Button>
                <Button type="button" variant="outline" disabled={busy} onClick={() => void exportExcel()}>{tr("حفظ Excel", "Save Excel")}</Button>
              </div>
            ) : (
              <>
                <fieldset className="space-y-2">
                  <legend className="text-sm font-semibold">{tr("الأعمدة", "Columns")}</legend>
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="ghost" size="sm" onClick={() => setSelection(columns.map(column => column.id))}>{tr("تحديد الكل", "Select All")}</Button>
                    <Button type="button" variant="ghost" size="sm" onClick={() => setSelection([])}>{tr("إلغاء التحديد", "Clear Selection")}</Button>
                    <Button type="button" variant="ghost" size="sm" onClick={() => setSelection(defaultColumns())}>{tr("استعادة الافتراضي", "Restore Defaults")}</Button>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {columns.map(column => (
                      <label key={column.id} className="flex items-center gap-2 rounded-md border p-2 text-sm">
                        <input type="checkbox" checked={selection.includes(column.id)} onChange={event => {
                          const checked = event.target.checked;
                          setSelection(previous => checked ? [...previous, column.id] : previous.filter(id => id !== column.id));
                        }} />
                        {column.label}
                      </label>
                    ))}
                  </div>
                </fieldset>
                <label className="flex flex-wrap items-center gap-2 text-sm">
                  {tr("اتجاه الورقة", "Page Orientation")}
                  <select value={orientation} onChange={event => setOrientation(event.target.value as Orientation)} className="rounded-md border bg-background p-2">
                    <option value="auto">{tr("تلقائي", "Automatic")}</option>
                    <option value="portrait">{tr("عمودي", "Portrait")}</option>
                    <option value="landscape">{tr("أفقي", "Landscape")}</option>
                  </select>
                </label>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" disabled={!selected.length || !rows.length || busy} onClick={() => { setError(""); setPreview(makeReport()); }}>
                    <Printer className="h-4 w-4" />{tr("معاينة PDF", "Preview PDF")}
                  </Button>
                  <Button type="button" variant="outline" disabled={!selected.length || !rows.length || busy} onClick={() => void exportExcel()}>
                    <FileSpreadsheet className="h-4 w-4" />{tr("حفظ Excel", "Save Excel")}
                  </Button>
                </div>
              </>
            )}
          </div>
          {preview && (
            <article className={`ledger-table-export-report ledger-table-export-${preview.orientation}`}>
              <h2>{title}</h2>
              <p className="ledger-table-export-description">{preview.description}</p>
              {preview.totals.some(total => total !== undefined) && (
                <dl className="ledger-table-export-summary" aria-label={tr("إجماليات المبالغ", "Amount totals")}>
                  {preview.totals.map((total, index) => total === undefined ? null : (
                    <div key={preview.columns[index].id}>
                      <dt>{preview.columns[index].label}</dt>
                      <dd><bdi dir="ltr">{formatNumber(total, 2, lang)}</bdi></dd>
                    </div>
                  ))}
                  {preview.showGrandTotal && (
                    <div className="ledger-table-export-grand-total">
                      <dt>{tr("الإجمالي", "Grand total")}</dt>
                      <dd><bdi dir="ltr">{formatNumber(sumTotals(preview.totals), 2, lang)}</bdi></dd>
                    </div>
                  )}
                </dl>
              )}
              <table>
                <colgroup>{preview.columns.map(column => (
                  <col key={column.id} style={{ width: `${100 * (column.resizedWidth ?? column.width ?? COLUMN_WIDTH) /
                    preview.columns.reduce((sum, col) => sum + (col.resizedWidth ?? col.width ?? COLUMN_WIDTH), 0)}%` }} />
                ))}</colgroup>
                <thead>
                  <tr>{preview.columns.map((column, index) => (
                    <th key={column.id} scope="col" className="ledger-table-export-resizable-column"
                      onDragOver={event => {
                        if (!busy && event.dataTransfer.types.includes(COLUMN_DRAG_TYPE)) {
                          event.preventDefault();
                          event.dataTransfer.dropEffect = "move";
                        }
                      }}
                      onDrop={event => {
                        const source = event.dataTransfer.getData(COLUMN_DRAG_TYPE);
                        if (!source) return;
                        event.preventDefault();
                        moveColumn(Number(source), index);
                      }}>
                      <div className="ledger-table-export-column-heading">
                        <span className="ledger-table-export-column-label">{column.label}</span>
                        {preview.columns.length > 1 && (
                          <div className="ledger-table-export-column-controls">
                            <button type="button" disabled={busy || index === 0}
                              aria-label={tr(`نقل ${column.label} إلى اليمين`, `Move ${column.label} left`)}
                              onClick={() => moveColumn(index, index - 1)}>{isAR ? "→" : "←"}</button>
                            <span draggable={!busy} title={tr("اسحب لإعادة ترتيب العمود", "Drag to reorder column")}
                              onDragStart={event => {
                                event.dataTransfer.effectAllowed = "move";
                                event.dataTransfer.setData(COLUMN_DRAG_TYPE, String(index));
                              }}>⠿</span>
                            <button type="button" disabled={busy || index === preview.columns.length - 1}
                              aria-label={tr(`نقل ${column.label} إلى اليسار`, `Move ${column.label} right`)}
                              onClick={() => moveColumn(index, index + 1)}>{isAR ? "←" : "→"}</button>
                          </div>
                        )}
                      </div>
                      {preview.columns.length > 1 && (
                        <button type="button" className="ledger-table-export-resize-handle" disabled={busy}
                          aria-label={tr(`تغيير عرض ${column.label}`, `Resize ${column.label}`)}
                          title={tr("اسحب لتغيير عرض العمود", "Drag to resize column")}
                          onPointerDown={event => startResize(event, column)}
                          onPointerMove={event => {
                            const drag = resize.current;
                            if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
                            const offset = (event.clientX - drag.start) * (isAR ? -1 : 1);
                            resizeColumn(drag.id, drag.width + offset * drag.unitsPerPixel);
                          }}
                          onLostPointerCapture={() => { resize.current = null; }}
                          onKeyDown={event => {
                            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                            event.preventDefault();
                            const direction = (event.key === "ArrowRight" ? 1 : -1) * (isAR ? -1 : 1);
                            resizeColumn(column.id, (column.resizedWidth ?? column.width ?? COLUMN_WIDTH) + direction);
                          }} />
                      )}
                    </th>
                  ))}</tr>
                </thead>
                <tbody>
                  {preview.rows.map((row, index) => (
                    <tr key={index}>{preview.columns.map((column, columnIndex) => {
                      const value = row[columnIndex];
                      const text = column.kind === "date" ? formatPrintDate(String(value ?? ""))
                        : column.kind === "amount" && typeof value === "number" ? formatNumber(value, 2, lang)
                        : value ?? "—";
                      return <td key={column.id}><bdi dir={column.kind ? "ltr" : "auto"}>{text}</bdi></td>;
                    })}</tr>
                  ))}
                </tbody>
                {preview.totals.some(total => total !== undefined) && (
                  <tbody className="ledger-table-export-totals">
                    {previewLabelIndex === -1 && (
                      <tr><th colSpan={preview.columns.length}>{tr("الإجمالي", "Totals")}</th></tr>
                    )}
                    <tr>
                      {preview.totals.map((total, index) => index === previewLabelIndex ? (
                        <th key={preview.columns[index].id} scope="row" className="ledger-table-export-total-symbol"
                          aria-label={tr("الإجمالي", "Totals")} title={tr("الإجمالي", "Totals")}>Σ</th>
                      ) : (
                        <td key={preview.columns[index].id}>
                          {total !== undefined && <bdi dir="ltr">{formatNumber(total, 2, lang)}</bdi>}
                        </td>
                      ))}
                    </tr>
                  </tbody>
                )}
              </table>
            </article>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
