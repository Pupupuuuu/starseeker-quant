export function formatNumber(value: number | null, digits = 2) {
  if (value === null || Number.isNaN(value)) return "—";
  return value.toLocaleString("zh-CN", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function formatChange(value: number | null, suffix = "") {
  if (value === null || Number.isNaN(value)) return "—";
  return `${value > 0 ? "+" : ""}${formatNumber(value)}${suffix}`;
}

export function marketChangeClass(value: number | null) {
  if (value === null) return undefined;
  if (value > 0) return "is-positive";
  if (value < 0) return "is-negative";
  return undefined;
}
