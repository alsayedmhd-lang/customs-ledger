let previewHash: string | undefined;

export async function openPrintPreview(hash: `#/${string}`) {
  if (window.location.hash !== hash) {
    previewHash = hash;
    window.location.hash = hash;
  }
}

export function closePrintPreview(fallback: () => void) {
  if (previewHash && window.location.hash === previewHash) {
    previewHash = undefined;
    window.history.back();
    return;
  }
  fallback();
}
