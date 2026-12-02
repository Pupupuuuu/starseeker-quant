export type DetailDirection = "previous" | "next";

export type DetailItem = {
  symbol: string;
  name?: string;
};

export type DetailListSource = {
  id: string;
  getAdjacent: (
    symbol: string,
    direction: DetailDirection,
    signal: AbortSignal,
  ) => Promise<DetailItem | null>;
};

export type DetailContext = DetailItem & { source?: DetailListSource };

export function canonicalDetailSymbol(symbol?: string): string | undefined {
  const requested = symbol?.trim().toUpperCase();
  if (!requested) return undefined;
  if (requested.includes(".")) return requested;
  if (requested.startsWith("6")) return `${requested}.SH`;
  if (requested.startsWith("0") || requested.startsWith("3")) return `${requested}.SZ`;
  if (["4", "8", "92"].some((prefix) => requested.startsWith(prefix))) return `${requested}.BJ`;
  return undefined;
}
