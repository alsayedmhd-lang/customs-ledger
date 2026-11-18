import { useCallback, useRef, useState } from "react";

// Measure the scroll viewport, never the table whose columns we are sizing.
export function useNumberedTableLayout() {
  const tableRef = useRef<HTMLTableElement | null>(null);
  const observer = useRef<ResizeObserver | null>(null);
  const [tableWidth, setTableWidth] = useState(0);
  const bindTableRef = useCallback((node: HTMLTableElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    tableRef.current = node;
    if (!node) return;
    const container = node.parentElement;
    if (!container) return;
    const measure = () => {
      if (tableRef.current !== node) return;
      const containerStyle = getComputedStyle(container);
      const tableStyle = getComputedStyle(node);
      const pixels = (value: string) => parseFloat(value) || 0;
      const width = Math.floor(container.clientWidth
        - pixels(containerStyle.paddingLeft) - pixels(containerStyle.paddingRight)
        - pixels(tableStyle.marginLeft) - pixels(tableStyle.marginRight));
      if (Number.isFinite(width) && width > 32) {
        setTableWidth((previous) => previous === width ? previous : width);
      }
    };
    measure();
    observer.current = new ResizeObserver(measure);
    observer.current.observe(container);
  }, []);
  return { tableRef, tableWidth, bindTableRef };
}

// A narrow display index, independent of database IDs and document numbers.
const numberStyle = {
  width: 32, minWidth: 32, maxWidth: 32, paddingInline: 2,
  textAlign: "center" as const, whiteSpace: "nowrap" as const,
  fontSize: 11, fontVariantNumeric: "tabular-nums" as const,
};

export function RowNumberHead({ rowSpan, sticky = false }: { rowSpan?: number; sticky?: boolean }) {
  return (
    <th scope="col" rowSpan={rowSpan} style={numberStyle}
      className={`font-medium text-muted-foreground ${sticky ? "sticky right-0 z-40 bg-muted" : ""}`}>
      #
    </th>
  );
}

export function RowNumberCell({ value, sticky = false }: { value?: number; sticky?: boolean }) {
  return (
    <td style={numberStyle}
      className={`font-normal text-muted-foreground ${sticky ? "sticky right-0 z-20 bg-card" : ""}`}>
      {value === undefined ? "" : String(value)}
    </td>
  );
}

export function RowNumberCol() {
  return <col style={{ width: 32 }} />;
}
