export async function savePdf(fileName: string, options?: { preferCSSPageSize?: boolean }) {
  const safeName = fileName
    .replace(/[<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, " ")
    .trim();

  if (window.electronAPI?.saveCurrentPagePDF) {
    return await window.electronAPI.saveCurrentPagePDF(safeName, options);
  }

  const oldTitle = document.title;
  document.title = safeName;

  window.print();

  setTimeout(() => {
    document.title = oldTitle;
  }, 1000);
}
