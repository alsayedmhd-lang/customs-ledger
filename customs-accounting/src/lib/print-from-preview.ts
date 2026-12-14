import { reportLedgerHealth } from "@/lib/ledger-health";

export function printFromPreview(isAR?: boolean) {
  if (typeof isAR === "boolean") {
    const assets = [...document.querySelectorAll<HTMLImageElement>("img[data-ledger-print-asset]")];
    if (assets.some(asset => !asset.complete)) {
      window.alert(isAR ? "الصور قيد التحميل. انتظر قليلًا ثم اضغط طباعة مرة أخرى." : "Print images are loading. Wait briefly and select Print again.");
      return;
    }
    const failed = assets.filter(asset => !asset.naturalWidth);
    for (const asset of failed) {
      reportLedgerHealth(asset.dataset.ledgerPrintAsset === "stamp" ? "print-stamp" : "print-logo", "print");
    }
    if (failed.length && !window.confirm(isAR
      ? "تعذّر تحميل الشعار أو الختم. هل تريد متابعة الطباعة بالصورة الحالية؟"
      : "A logo or stamp could not be loaded. Print the current preview?")) return;
  }

  const electronPrint = (window as any).electronAPI?.printExternalPreview;
  if (window.name === "external-print-window" && typeof electronPrint === "function") {
    void electronPrint().then((handled: boolean) => {
      if (!handled) window.print();
    }).catch(() => window.print());
    return;
  }
  window.print();
}
