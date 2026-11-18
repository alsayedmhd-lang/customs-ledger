export function invoicePrintRestriction(status: string | null | undefined, isAR: boolean): string {
  if (!window.electronAPI || status === "issued" || status === "paid") return "";
  if (status === "draft") {
    return isAR ? "أصدر الفاتورة أولًا لتتمكن من طباعتها أو حفظها PDF." : "Issue this invoice before printing or saving it as PDF.";
  }
  if (status === "cancelled") {
    return isAR ? "الطباعة وحفظ PDF غير متاحين لأن الفاتورة ملغاة." : "Cancelled invoices cannot be printed or saved as PDF.";
  }
  return isAR ? "حالة الفاتورة لا تسمح بالطباعة أو حفظ PDF." : "This invoice status does not allow printing or saving as PDF.";
}
