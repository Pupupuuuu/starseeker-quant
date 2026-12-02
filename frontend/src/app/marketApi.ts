import type { DetailDirection } from "./detailNavigation";

export type MarketCategory =
  | "all"
  | "sh_a"
  | "sz_a"
  | "bj_a"
  | "gem"
  | "star"
  | "cdr"
  | "risk"
  | "b_share"
  | "stock_transfer"
  | "etf"
  | "lof"
  | "money_fund";

export type MarketItem = {
  symbol: string;
  name: string | null;
  market: string;
  trade_date: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  previous_close: number | null;
  change: number | null;
  change_percent: number | null;
  volume_shares: number | null;
  amount_cny: number | null;
};

export type MarketSymbol = Pick<MarketItem, "symbol" | "name">;
export type MarketSort = "change_percent" | "close" | "amount_cny" | "volume_shares" | "symbol";
export type MarketOrder = "asc" | "desc";

export type MarketResponse = {
  items: MarketItem[];
  next_cursor: string | null;
  has_more: boolean;
  as_of: string | null;
  source: string;
  total_count: number;
  snapshot_version: string;
};

type MarketQuery = {
  category: MarketCategory;
  tradeDate?: string;
  limit?: number;
  cursor?: string | null;
  filters?: string[];
  sort?: MarketSort;
  order?: MarketOrder;
  snapshotVersion?: string;
  signal?: AbortSignal;
};

type MarketNeighborQuery = {
  symbol: string;
  direction: DetailDirection;
  category: MarketCategory;
  tradeDate?: string;
  filters?: string[];
  sort?: MarketSort;
  order?: MarketOrder;
  snapshotVersion?: string;
  signal?: AbortSignal;
};

type MarketNeighborResponse = {
  item: MarketItem | null;
  wrapped: boolean;
};

export class MarketRequestError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "MarketRequestError";
    this.status = status;
  }
}

async function requireMarketSuccess(response: Response, fallback: string): Promise<void> {
  if (response.ok) return;
  const body = (await response.json().catch(() => null)) as { detail?: unknown } | null;
  throw new MarketRequestError(typeof body?.detail === "string" ? body.detail : fallback, response.status);
}

export async function fetchMarketInstruments(query: MarketQuery): Promise<MarketResponse> {
  const params = new URLSearchParams({
    category: query.category,
    limit: String(query.limit ?? 100),
    sort: query.sort ?? "change_percent",
    order: query.order ?? "desc",
  });

  if (query.tradeDate) params.set("trade_date", query.tradeDate);
  if (query.snapshotVersion) params.set("snapshot_version", query.snapshotVersion);

  if (query.cursor) {
    params.set("cursor", query.cursor);
  }
  if (query.filters?.length) {
    params.set("filters", query.filters.join(","));
  }

  const response = await fetch(`/api/market/instruments?${params.toString()}`, {
    cache: "no-store",
    signal: query.signal,
  });
  await requireMarketSuccess(response, "行情数据加载失败");
  return (await response.json()) as MarketResponse;
}

export async function fetchMarketNeighbor(query: MarketNeighborQuery): Promise<MarketNeighborResponse> {
  const params = new URLSearchParams({
    symbol: query.symbol,
    direction: query.direction,
    category: query.category,
    sort: query.sort ?? "change_percent",
    order: query.order ?? "desc",
  });
  if (query.tradeDate) params.set("trade_date", query.tradeDate);
  if (query.snapshotVersion) params.set("snapshot_version", query.snapshotVersion);
  if (query.filters?.length) params.set("filters", query.filters.join(","));
  const response = await fetch(`/api/market/neighbor?${params.toString()}`, { signal: query.signal });
  await requireMarketSuccess(response, "相邻标的加载失败");
  return (await response.json()) as MarketNeighborResponse;
}

export async function searchMarketSymbols(query: string, signal: AbortSignal): Promise<MarketSymbol[]> {
  const params = new URLSearchParams({ q: query, limit: "12" });
  const response = await fetch(`/api/market/search?${params.toString()}`, { signal });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: unknown } | null;
    throw new Error(typeof body?.detail === "string" ? body.detail : "标的搜索失败，请重试");
  }
  const result = (await response.json()) as { items: MarketSymbol[] };
  return result.items;
}
