import { useState } from "react";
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
  columns: Pick<ExportColumn<never>, "id" | "label" | "kind" | "width">[];
  rows: CellValue[][];
  totals: (number | undefined)[];
  orientation: Exclude<Orientation, "auto">;
  fileName: string;
  description: string;
}

const COLUMN_WIDTH = 16;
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
  const summary = report.totals.flatMap((total, index) =>
    total === undefined ? [] : [{ label: report.columns[index].label, value: total }],
  );
  if (summary.length) summary.push({
    label: lang === "ar" ? "الإجمالي" : "Grand total",
    value: sumTotals(report.totals),
  });
  const headerRowNumber = summary.length ? 4 + 2 * Math.ceil(summary.length / columnCount) : 3;
  const sheet = workbook.addWorksheet(title.slice(0, 31), {
    views: [{ state: "frozen", ySplit: headerRowNumber, rightToLeft: lang === "ar", showGridLines: false }],
    pageSetup: { paperSize: 9, orientation: report.orientation, fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  sheet.columns = report.columns.map(column => ({ width: column.kind === "count" && summary.length ? 11 : (column.width ?? COLUMN_WIDTH) }));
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
  for (let offset = 0; offset < summary.length; offset += columnCount) {
    const entries = summary.slice(offset, offset + columnCount);
    const labels = sheet.addRow(entries.map(entry => entry.label));
    const amounts = sheet.addRow(entries.map(entry => entry.value));
    labels.alignment = { horizontal: "center", wrapText: true, vertical: "middle" };
    amounts.alignment = { horizontal: "center", vertical: "middle" };
    amounts.height = 20;
    labels.height = 30;
    entries.forEach((_, index) => {
      const labelCell = labels.getCell(index + 1);
      const amountCell = amounts.getCell(index + 1);
      const isGrandTotal = offset + index === summary.length - 1;
      const color = isGrandTotal ? "FFE2E8F0" : "FFEFF3F8";
      labelCell.fill = amountCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: color } };
      amountCell.font = { bold: true };
      amountCell.numFmt = AMOUNT_FORMAT;
    });
  }
  const header = sheet.getRow(headerRowNumber);
  header.values = report.columns.map(column => column.label);
  header.font = { bold: true, color: { argb: "FFFFFFFF" } };
  header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF334155" } };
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
  sheet.autoFilter = { from: { row: headerRowNumber, column: 1 }, to: { row: sheet.rowCount, column: columnCount } };
  if (report.totals.some(total => total !== undefined)) {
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
    totalsRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } };
    totalsRow.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    totalsRow.height = 22;
    report.totals.forEach((total, index) => {
      if (total !== undefined) totalsRow.getCell(index + 1).numFmt = AMOUNT_FORMAT;
    });
  }
  sheet.pageSetup.printTitlesRow = `${headerRowNumber}:${headerRowNumber}`;
  const buffer = await workbook.xlsx.writeBuffer();
  const url = URL.createObjectURL(new Blob([new Uint8Array(buffer)], {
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const defaultColumns = () => columns.filter(column => showAmounts || column.kind !== "amount").map(column => column.id);
  const selected = columns.filter(column => selection.includes(column.id));
  const selectionKey = `ledger-table-export:${storageKey}`;

  function openOptions() {
    const defaults = defaultColumns();
    let saved = defaults;
    try {
      const value: unknown = JSON.parse(localStorage.getItem(selectionKey) ?? "null");
      if (Array.isArray(value)) saved = defaults.filter(id => value.includes(id));
    } catch { /* Keep default columns when storage is unavailable. */ }
    setSelection(saved.length ? saved : defaults);
    setOrientation("auto");
    setError("");
    setPreview(undefined);
    setOpen(true);
  }

  function makeReport(): Report {
    try {
      // Keep the last choice even when the export preview is closed without saving.
      localStorage.setItem(selectionKey, JSON.stringify(selected.map(column => column.id)));
    } catch { /* Export remains available without storage. */ }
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
      columns: selected.map(({ id, label, kind, width }) => ({ id, label, kind, width })),
      rows: data,
      totals,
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
          dir={isAR ? "rtl" : "ltr"}
          className={preview ? "ledger-table-export-preview max-h-[90dvh] w-[min(95vw,1050px)] max-w-none overflow-auto" : "max-h-[90dvh] w-[min(95vw,36rem)] overflow-auto"}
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
                <Button type="button" variant="outline" disabled={busy} onClick={() => { setPreview(undefined); setError(""); }}>{tr("رجوع للأعمدة", "Back to Columns")}</Button>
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
                  <div className="ledger-table-export-grand-total">
                    <dt>{tr("الإجمالي", "Grand total")}</dt>
                    <dd><bdi dir="ltr">{formatNumber(sumTotals(preview.totals), 2, lang)}</bdi></dd>
                  </div>
                </dl>
              )}
              <table>
                <colgroup>{preview.columns.map(column => (
                  <col key={column.id} style={{ width: `${100 * (column.width ?? COLUMN_WIDTH) / preview.columns.reduce((sum, col) => sum + (col.width ?? COLUMN_WIDTH), 0)}%` }} />
                ))}</colgroup>
                <thead><tr>{preview.columns.map(column => <th key={column.id} scope="col">{column.label}</th>)}</tr></thead>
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
