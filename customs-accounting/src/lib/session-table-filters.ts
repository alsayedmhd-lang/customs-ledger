import { useEffect, useState } from "react";

const prefix = "ledger:session-table-filter:";

export function clearSessionTableFilters() {
  for (let index = sessionStorage.length - 1; index >= 0; index--) {
    const key = sessionStorage.key(index);
    if (key?.startsWith(prefix)) sessionStorage.removeItem(key);
  }
}

export function useSessionTableFilter<T>(
  scope: string | null,
  name: string,
  initialValue: T | (() => T),
) {
  const key = scope === null ? null : `${prefix}${scope}:${name}`;
  const [value, setValue] = useState<T>(() => {
    const stored = key === null ? null : sessionStorage.getItem(key);
    if (stored !== null) {
      try {
        return JSON.parse(stored) as T;
      } catch {
        // Restore the table default if the stored value cannot be read.
      }
    }
    return typeof initialValue === "function" ? (initialValue as () => T)() : initialValue;
  });

  useEffect(() => {
    if (key === null) return;
    if (value === undefined) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
  }, [key, value]);

  return [value, setValue] as const;
}
