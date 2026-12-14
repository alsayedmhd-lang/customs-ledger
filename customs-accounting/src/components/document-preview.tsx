import { createContext, useCallback, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { Maximize2, Minimize2, X } from "lucide-react";
import { toast } from "@/hooks/use-toast";
import { savePdf } from "@/lib/pdf";
import { cn } from "@/lib/utils";

type DesktopApi = NonNullable<Window["electronAPI"]>;
type PreviewCommand = NonNullable<DesktopApi["runPrintPreviewCommand"]>;

export const DocumentPreviewCommand = createContext<PreviewCommand | undefined>(undefined);

export function DocumentPreview({ children, isAR, onClose }: {
  children: ReactNode;
  isAR: boolean;
  onClose: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [zoom, setZoom] = useState(1);
  const title = isAR ? "معاينة المستند" : "Document Preview";
  const close = isAR ? "إغلاق المعاينة" : "Close Preview";
  const resize = expanded
    ? (isAR ? "استعادة الحجم" : "Restore Size")
    : (isAR ? "تكبير المعاينة" : "Expand Preview");

  const command = useCallback<PreviewCommand>((action) => {
    switch (action) {
      case "ready": return;
      case "close": onClose(); return;
      case "fullscreen": setExpanded(value => !value); return;
      case "zoom-in": setZoom(value => Math.min(2, value + 0.1)); return;
      case "zoom-out": setZoom(value => Math.max(0.5, value - 0.1)); return;
      case "reset-zoom": setZoom(1); return;
      case "save":
        void savePdf(document.title || "Ledger", { preferCSSPageSize: true }).then(result => {
          if (result && !result.success && !result.canceled) throw new Error(result.error);
        }).catch(() => {
          toast({ title: isAR ? "تعذّر حفظ PDF" : "Could not save PDF", variant: "destructive" });
        });
        return;
      default:
        document.execCommand(action);
    }
  }, [isAR, onClose]);

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, [onClose]);

  return (
    <DocumentPreviewCommand.Provider value={command}>
      <div className="fixed inset-0 bg-black/45 p-2 sm:p-4 print:static print:bg-white print:p-0">
        <section
          aria-label={title}
          className={cn(
            "ledger-document-preview mx-auto flex h-full flex-col overflow-hidden rounded-xl bg-background shadow-xl print:block print:h-auto print:max-w-none print:overflow-visible print:rounded-none print:bg-white print:shadow-none",
            !expanded && "max-w-5xl",
          )}
          style={{ "--ledger-preview-document-zoom": zoom } as CSSProperties}
        >
          <header dir={isAR ? "rtl" : "ltr"} className="flex shrink-0 items-center justify-between border-b px-4 py-2 print:hidden">
            <h1 className="text-sm font-semibold">{title}</h1>
            <div className="flex gap-2">
              <button type="button" aria-label={resize} title={resize} onClick={() => command("fullscreen")} className="rounded p-2 hover:bg-muted">
                {expanded ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
              </button>
              <button type="button" aria-label={close} title={close} onClick={onClose} className="rounded p-2 hover:bg-muted">
                <X className="size-4" />
              </button>
            </div>
          </header>
          <div className="min-h-0 flex-1 overflow-auto print:overflow-visible">
            {children}
          </div>
        </section>
      </div>
    </DocumentPreviewCommand.Provider>
  );
}
