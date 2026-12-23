import type { CSSProperties, ReactNode } from "react";
import { PrintStyles } from "@/components/print-styles";
import { cn } from "@/lib/utils";

type A4PrintShellProps = {
  children: ReactNode;
  controls?: ReactNode;
  dir?: "ltr" | "rtl";
  className?: string;
  pageClassName?: string;
  pageStyle?: CSSProperties;
};

const pageClassName =
  "print-page max-w-[185mm] mx-auto print:max-w-none print:w-auto print:mx-0 bg-white shadow-lg print:shadow-none border border-gray-200 print:border-none relative";

const pageStyle: CSSProperties = {
  fontFamily: "'Cairo', 'Arial', sans-serif",
};

export function A4PrintShell({
  children,
  controls,
  dir = "rtl",
  className,
  pageClassName: customPageClassName,
  pageStyle: customPageStyle,
}: A4PrintShellProps) {
  return (
    <div className={cn("bg-gray-100 print:bg-white print:h-auto print:min-h-0", className)} dir={dir}>
      <PrintStyles />

      {controls && (
        <div className="sticky top-0 z-40 print:hidden">
          {controls}
        </div>
      )}

      <div className={cn(pageClassName, customPageClassName)} style={{ ...pageStyle, ...customPageStyle }}>
        {children}
      </div>
    </div>
  );
}
