export function formatNumber(value: number | null, digits = 2) {
  if (value === null || Number.isNaN(value)) return "—";
  return value.toLocaleString("zh-CN", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function formatChange(value: number | null, suffix = "") {
  if (value === null || Number.isNaN(value)) return "—";
  return `${value > 0 ? "+" : ""}${formatNumber(value)}${suffix}`;
}
