import { useEffect, useId, useRef, useState } from "react";

import { normalizeOptionSearch } from "@/lib/utils";

type ClientOption = { id: number | string; name: string };
export default function InvoiceClientSelect({ clients, value, onChange, placeholder, className, dir, disabled = false }: {
  clients: ClientOption[]; value: string; onChange: (value: string) => void;
  placeholder: string; className?: string; disabled?: boolean; dir: "rtl" | "ltr";
}) {
  const [open, setOpen] = useState(false);
  const [height, setHeight] = useState(180);
  const [limit, setLimit] = useState(480);
  const [active, setActive] = useState<number | null>(null);
  const [initialRow, setInitialRow] = useState(0);
  const [query, setQuery] = useState("");
  const listId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const drag = useRef<{ y: number; height: number } | null>(null);
  const selected = clients.find(c => String(c.id) === value);
  const rowHeight = 36;
  const searchTerm = normalizeOptionSearch(query);
  const matches = searchTerm
    ? clients.filter(client => normalizeOptionSearch(client.name).includes(searchTerm))
    : clients;
  const maxHeight = Math.min(limit, Math.max(rowHeight, matches.length * rowHeight));
  const actualHeight = Math.min(height, maxHeight);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const fit = () => {
      const available = window.innerHeight - (root.current?.getBoundingClientRect().bottom ?? 0);
      setLimit(Math.max(rowHeight, Math.min(480, available - 76)));
    };
    fit();
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", fit);
    return () => { document.removeEventListener("pointerdown", outside); window.removeEventListener("resize", fit); };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    search.current?.focus({ preventScroll: true });
    if (list.current) list.current.scrollTop = initialRow * rowHeight;
  }, [initialRow, open]);

  useEffect(() => {
    const viewport = list.current;
    if (!open || !viewport || active === null) return;
    const rowTop = active * rowHeight;
    if (rowTop < viewport.scrollTop) {
      viewport.scrollTop = rowTop;
    } else if (rowTop + rowHeight > viewport.scrollTop + viewport.clientHeight) {
      viewport.scrollTop = rowTop + rowHeight - viewport.clientHeight;
    }
  }, [active, open]);

  const show = () => {
    setQuery("");
    setActive(null);
    setInitialRow(Math.max(0, clients.findIndex(client => String(client.id) === value)));
    setOpen(true);
  };

  const close = () => {
    trigger.current?.focus({ preventScroll: true });
    setOpen(false);
  };

  const choose = (client: ClientOption) => {
    onChange(String(client.id));
    close();
  };

  return <div ref={root} className="relative min-w-0" dir={dir}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false); }}
    onKeyDown={event => {
      if (event.key === "Escape" && open && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    }}>
    <button ref={trigger} type="button" disabled={disabled}
      className={`${className ?? ""} flex items-center justify-between gap-2 text-start`}
      aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined}
      onClick={() => open ? close() : show()}
      onKeyDown={event => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          show();
        }
      }}>
      <span className="min-w-0 truncate">{selected?.name || placeholder}</span>
      <span aria-hidden="true" className="shrink-0 text-muted-foreground">▾</span>
    </button>
    {open && <div className="ledger-client-options absolute inset-x-0 top-full z-[9999] mt-1 overflow-hidden rounded-lg border border-border bg-card text-card-foreground shadow-xl" data-keyboard-navigation={active !== null ? "" : undefined}>
      <div className="border-b border-border p-1">
        <input
          ref={search}
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={true}
          aria-controls={listId}
          aria-activedescendant={active !== null && matches[active] ? `${listId}-${active}` : undefined}
          aria-label={dir === "rtl" ? "بحث في القائمة" : "Search options"}
          placeholder={dir === "rtl" ? "ابحث في القائمة…" : "Search options…"}
          autoComplete="off"
          className="w-full rounded-sm bg-background px-2 py-1 text-sm outline-none focus:ring-1 focus:ring-ring"
          value={query}
          onChange={event => {
            setQuery(event.target.value);
            setActive(null);
            if (list.current) list.current.scrollTop = 0;
          }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") {
              event.preventDefault();
              const client = matches[active ?? 0];
              if (client) choose(client);
            }
            if ((event.key === "ArrowDown" || event.key === "ArrowUp") && matches.length) {
              event.preventDefault();
              const step = event.key === "ArrowDown" ? 1 : -1;
              setActive(index => index === null
                ? (step > 0 ? 0 : matches.length - 1)
                : Math.max(0, Math.min(matches.length - 1, index + step)));
            }
          }}
        />
      </div>
      <div ref={list} id={listId} role="listbox" aria-label={dir === "rtl" ? "الخيارات" : "Options"}
        onPointerMove={() => { if (active !== null) setActive(null); }}
        style={{ height: actualHeight, overflowY: "auto", scrollbarGutter: "stable", overscrollBehavior: "contain" }}>
        {matches.map((client, index) => <button type="button" role="option" key={client.id}
          id={`${listId}-${index}`} tabIndex={-1}
          aria-selected={String(client.id) === value}
          className={`ledger-select-option block w-full truncate border-b border-border/50 px-3 text-start text-sm ${index === active ? "bg-muted" : ""}`}
          style={{ height: rowHeight, minHeight: rowHeight }} title={client.name}
          onMouseDown={event => event.preventDefault()}
          onClick={() => choose(client)}>
          {client.name}
        </button>)}
      </div>
      {!matches.length && <p role="status" className="absolute bottom-0 px-3 py-2 text-sm text-muted-foreground">
        {dir === "rtl" ? "لا توجد نتائج" : "No matches"}
      </p>}
      {!!matches.length && <div role="separator" aria-orientation="horizontal" tabIndex={0}
        aria-label={dir === "rtl" ? "اسحب لتغيير ارتفاع القائمة" : "Drag to resize list"}
        aria-valuemin={36} aria-valuemax={maxHeight} aria-valuenow={actualHeight}
        className="flex h-5 items-center justify-center border-t border-border bg-muted"
        style={{ cursor: "ns-resize", touchAction: "none", userSelect: "none" }}
        onKeyDown={event => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault(); setHeight(h => Math.max(36, Math.min(limit, clients.length * rowHeight, h + (event.key === "ArrowDown" ? 36 : -36))));
          }
        }}
        onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); drag.current = { y: event.clientY, height: actualHeight }; }}
        onPointerMove={event => { if (drag.current) setHeight(Math.max(36, Math.min(limit, clients.length * rowHeight, drag.current.height + event.clientY - drag.current.y))); }}
        onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }} onLostPointerCapture={() => { drag.current = null; }}>
        <span className="h-1 w-10 rounded-full bg-muted-foreground/50" />
      </div>}
    </div>}
  </div>;
}
