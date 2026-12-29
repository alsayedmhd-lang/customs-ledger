// Status codes travel in URLs. Names may contain commas.
export const nameSeparator = "\u001f";
export function matchesFilter(filter: string, value: unknown, separator = ",", normalize = (s: string) => s) {
  return !filter || filter === "all" && separator === "," ||
    filter.split(separator).some(item => normalize(item) === normalize(String(value ?? "")));
}
export function toggleFilter(value: string, key: string, separator = ",", all = "") {
  const keys = !value || value === all ? [] : value.split(separator);
  return (keys.includes(key) ? keys.filter(k => k !== key) : [...keys, key]).join(separator) || all;
}
