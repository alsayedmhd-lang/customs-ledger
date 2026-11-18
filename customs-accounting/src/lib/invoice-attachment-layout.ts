// A row is independent of its files.  Persist only saved file identities in the layout.
export type AttachmentLayoutRow = { key: string; nature?: string };
export type AttachmentLayout = {
  rows: AttachmentLayoutRow[];
  assignments: Array<{ fileKey: string; rowKey: string }>;
};
export type LayoutFile = { id: number; syncId?: string | null };

export function defaultAttachmentLayout(): AttachmentLayout {
  return { rows: Array.from({ length: 7 }, (_, i) => ({ key: `empty-${i}` })), assignments: [] };
}
export function attachmentFileKey(file: LayoutFile): string {
  return file.syncId ? `sync:${file.syncId}` : `id:${file.id}`;
}
export function attachmentFileRow(layout: AttachmentLayout, file: LayoutFile): string | undefined {
  return layout.assignments.find(a => a.fileKey === attachmentFileKey(file))?.rowKey;
}
export function setRowNature(layout: AttachmentLayout, key: string, nature: string): AttachmentLayout {
  return { ...layout, rows: layout.rows.map(row => row.key === key ? { ...row, nature } : row) };
}
export function addAttachmentRow(layout: AttachmentLayout, key: string, nature?: string): AttachmentLayout {
  return layout.rows.some(r => r.key === key) ? layout : { ...layout, rows: [...layout.rows, { key, nature }] };
}
export function assignAttachmentFile(layout: AttachmentLayout, file: LayoutFile, rowKey: string): AttachmentLayout {
  if (!layout.rows.some(r => r.key === rowKey) || attachmentFileRow(layout, file)) return layout;
  return { ...layout, assignments: [...layout.assignments, { fileKey: attachmentFileKey(file), rowKey }] };
}
export function removeAttachmentFile(layout: AttachmentLayout, file: LayoutFile): AttachmentLayout {
  return { ...layout, assignments: layout.assignments.filter(a => a.fileKey !== attachmentFileKey(file)) };
}
export function removeAttachmentRows(layout: AttachmentLayout, rowKeys: ReadonlySet<string>, fallbackKey: string): AttachmentLayout {
  const rows = layout.rows.filter(r => !rowKeys.has(r.key));
  return { rows: rows.length ? rows : [{ key: fallbackKey, nature: "" }], assignments: layout.assignments.filter(a => !rowKeys.has(a.rowKey)) };
}
export function reconcileAttachmentLayout(layout: AttachmentLayout, files: LayoutFile[], pendingRowKeys: string[] = []): AttachmentLayout {
  const validRows = new Set(layout.rows.map(r => r.key));
  const activeFiles = new Set(files.map(attachmentFileKey));
  const next: AttachmentLayout = { rows: [...layout.rows], assignments: layout.assignments.filter(a => validRows.has(a.rowKey) && activeFiles.has(a.fileKey)) };
  for (const file of files) {
    if (attachmentFileRow(next, file)) continue;
    // Preserve the old behavior for legacy files: one file per original row, in order.
    const vacant = next.rows.find(r => /^empty-[0-6]$/.test(r.key) && r.nature === undefined && !pendingRowKeys.includes(r.key) && !next.assignments.some(a => a.rowKey === r.key));
    let rowKey = vacant?.key || `saved-${file.id}`;
    if (!vacant) {
      while (next.rows.some(r => r.key === rowKey)) rowKey += "-file";
      next.rows.push({ key: rowKey });
    }
    next.assignments.push({ fileKey: attachmentFileKey(file), rowKey });
  }
  return next;
}
