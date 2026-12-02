export type MarketCacheInfo = {
  directory: string;
  files: Array<{ name: string; bytes: number }>;
  total_bytes: number;
  memory_dates?: string[];
  memory_symbols?: string[];
};

export type CacheScope = "market" | "detail";

async function cacheRequest<T>(scope: CacheScope, path: string, method: string, signal: AbortSignal): Promise<T> {
  const base = scope === "detail" ? "/api/cache/detail" : "/api/market/cache";
  const response = await fetch(`${base}${path}`, { method, signal });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: unknown } | null;
    throw new Error(typeof body?.detail === "string" ? body.detail : "行情缓存操作失败");
  }
  return (await response.json()) as T;
}

export const fetchMarketCacheInfo = (signal: AbortSignal, scope: CacheScope = "market") => cacheRequest<MarketCacheInfo>(scope, "", "GET", signal);
export const clearMarketCache = (signal: AbortSignal, scope: CacheScope = "market") => cacheRequest<MarketCacheInfo>(scope, "", "DELETE", signal);
export const openMarketCache = (signal: AbortSignal, scope: CacheScope = "market") => cacheRequest<{ directory: string }>(scope, "/open", "POST", signal);
