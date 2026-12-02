import type { MarketItem, MarketResponse } from "./marketApi";

export type WatchlistItem = { symbol: string; name: string | null };
export type WatchlistQuote = Omit<MarketItem, "trade_date"> & { trade_date: string | null };

async function requireSuccess(response: Response, fallback: string): Promise<void> {
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: unknown } | null;
    throw new Error(typeof body?.detail === "string" ? body.detail : fallback);
  }
}

async function readResponse<T>(response: Response, fallback: string): Promise<T> {
  await requireSuccess(response, fallback);
  return (await response.json()) as T;
}

export async function fetchWatchlist(signal: AbortSignal): Promise<WatchlistItem[]> {
  const response = await fetch("/api/watchlist", { signal, cache: "no-store" });
  const { items } = await readResponse<{ items: WatchlistItem[] }>(response, "读取自选失败");
  return items;
}

export async function fetchWatchlistQuotes(signal: AbortSignal): Promise<Pick<MarketResponse, "as_of" | "source"> & {
  items: WatchlistQuote[];
}> {
  const response = await fetch("/api/watchlist/quotes", { signal, cache: "no-store" });
  return readResponse(response, "读取自选行情失败");
}

export async function addToWatchlist({ symbol, name }: WatchlistItem): Promise<WatchlistItem> {
  const response = await fetch(`/api/watchlist/${encodeURIComponent(symbol)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  return readResponse<WatchlistItem>(response, "添加自选失败");
}

export async function deleteFromWatchlist(symbol: string): Promise<void> {
  const response = await fetch(`/api/watchlist/${encodeURIComponent(symbol)}`, { method: "DELETE" });
  await requireSuccess(response, "删除自选失败");
}
