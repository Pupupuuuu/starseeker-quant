export type DailyBar = {
  date: string;
  bucket_first_date?: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume_shares: number;
  volume_ma5_shares: number | null;
  volume_ma10_shares: number | null;
  amount_cny: number;
  macd_dif: number | null;
  macd_dea: number | null;
  macd_hist: number | null;
  rsi_6: number | null;
  rsi_14: number | null;
  rsi_24: number | null;
  kdj_k: number | null;
  kdj_d: number | null;
  kdj_j: number | null;
};

export type IntradayBar = {
  timestamp: string;
  session_date: string;
  trade_time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  amount: number;
  volume_ma5: number | null;
  volume_ma10: number | null;
  macd_dif: number | null;
  macd_dea: number | null;
  macd_hist: number | null;
  rsi_6: number | null;
  rsi_14: number | null;
  rsi_24: number | null;
  kdj_k: number | null;
  kdj_d: number | null;
  kdj_j: number | null;
};

export type IntradayInterval = "1min" | "5min" | "15min" | "30min" | "60min";
export type CalendarBarPeriod = "daily" | "weekly" | "monthly";

export type PriceIndicators = Pick<DailyBar,
  "macd_dif" | "macd_dea" | "macd_hist" | "kdj_k" | "kdj_d" | "kdj_j" | "rsi_6" | "rsi_14" | "rsi_24">;

export type TimeSharingRow = PriceIndicators & {
  date: string;
  price: number | null;
  open: number | null;
  average: number | null;
  volume_shares: number | null;
};

export type TimeSharingResponse = {
  symbol: string;
  baseline: number | null;
  as_of: string | null;
  sessions: Array<{ date: string; rows: TimeSharingRow[] }>;
};

export const CHART_PERIOD_LABELS: Readonly<Record<"daily" | IntradayInterval, string>> = {
  daily: "日线",
  "1min": "1 分钟",
  "5min": "5 分钟",
  "15min": "15 分钟",
  "30min": "30 分钟",
  "60min": "60 分钟",
};

export type IntradayDetailResponse = {
  symbol: string;
  name: string | null;
  interval: IntradayInterval;
  rows: IntradayBar[];
  has_more: boolean;
  oldest_timestamp: string | null;
  newest_timestamp: string | null;
  source_version: string;
  total_count: number;
  min_timestamp: string | null;
  max_timestamp: string | null;
};

export type DailyQuote = {
  trade_date: string;
  close: number;
  previous_close: number | null;
  change: number | null;
  change_percent: number | null;
};

export type DailyDetailResponse = {
  symbol: string;
  name: string | null;
  quote: DailyQuote | null;
  rows: DailyBar[];
  as_of: string | null;
  source: string;
  has_more: boolean;
  oldest_date: string | null;
  newest_date: string | null;
  snapshot_version: string;
  total_count: number;
};

export type DailyDetailQuery = {
  limit?: number;
  before?: string;
  around?: string;
  snapshotVersion?: string;
  signal?: AbortSignal;
};

export type MovingAverageRow = {
  date: string;
  values: Record<string, number | null>;
};

export type MovingAverageResponse = {
  symbol: string;
  rows: MovingAverageRow[];
  previous: MovingAverageRow | null;
  snapshot_version: string;
};

export type IntradayMovingAverageResponse = {
  symbol: string;
  interval: IntradayInterval;
  rows: MovingAverageRow[];
  previous: MovingAverageRow | null;
  source_version: string;
  total_count: number;
};

export class DetailRequestError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "DetailRequestError";
    this.status = status;
  }
}

async function requireDetailSuccess(response: Response, fallback: string) {
  if (response.ok) return;
  const body = (await response.json().catch(() => null)) as { detail?: unknown } | null;
  throw new DetailRequestError(typeof body?.detail === "string" ? body.detail : fallback, response.status);
}

export type RangeStatistics = {
  symbol: string;
  start_date: string | null;
  end_date: string | null;
  count: number;
  start_price: number | null;
  end_price: number | null;
  highest_price: number | null;
  lowest_price: number | null;
  average_close: number | null;
  change_percent: number | null;
  amplitude_percent: number | null;
  volume_shares: number;
  amount_cny: number;
  bearish_count: number;
  bullish_count: number;
  flat_count: number;
  previous_start_date: string | null;
  next_start_date: string | null;
  previous_end_date: string | null;
  next_end_date: string | null;
};

export async function fetchDailyDetail(
  symbol: string,
  { limit = 300, before, around, snapshotVersion, signal, period = "daily" }: DailyDetailQuery & { period?: CalendarBarPeriod } = {},
): Promise<DailyDetailResponse> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (period !== "daily") params.set("period", period);
  if (before) params.set("before", before);
  if (around) params.set("around", around);
  if (snapshotVersion) params.set("snapshot_version", snapshotVersion);
  const response = await fetch(`/api/detail/${encodeURIComponent(symbol)}/daily?${params.toString()}`, { signal });
  await requireDetailSuccess(response, period === "weekly" ? "周线数据加载失败"
    : period === "monthly" ? "月线数据加载失败" : "日线数据加载失败");
  return (await response.json()) as DailyDetailResponse;
}

export async function fetchTimeSharing(
  symbol: string,
  { days, through, signal }: { days: number; through?: string; signal?: AbortSignal },
): Promise<TimeSharingResponse> {
  const params = new URLSearchParams({ days: String(days) });
  if (through) params.set("through", through);
  const response = await fetch(`/api/detail/${encodeURIComponent(symbol)}/time-sharing?${params.toString()}`, { signal });
  await requireDetailSuccess(response, "分时数据加载失败");
  return (await response.json()) as TimeSharingResponse;
}

export async function fetchIntradayDetail(
  symbol: string,
  interval: IntradayInterval,
  { limit = 500, before, sourceVersion, signal }: {
    limit?: number;
    before?: string;
    sourceVersion?: string;
    signal?: AbortSignal;
  } = {},
): Promise<IntradayDetailResponse> {
  const params = new URLSearchParams({ interval, limit: String(limit) });
  if (before) params.set("before", before);
  if (sourceVersion) params.set("source_version", sourceVersion);
  const response = await fetch(`/api/detail/${encodeURIComponent(symbol)}/bars?${params.toString()}`, { signal });
  await requireDetailSuccess(response, "分钟线数据加载失败");
  return (await response.json()) as IntradayDetailResponse;
}

export async function fetchRangeStatistics(
  symbol: string,
  { start, end, signal }: { start: string; end: string; signal?: AbortSignal },
): Promise<RangeStatistics> {
  const params = new URLSearchParams({ start, end });
  const response = await fetch(`/api/detail/${encodeURIComponent(symbol)}/range-statistics?${params.toString()}`, { signal });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: string } | null;
    throw new Error(body?.detail ?? "区间统计加载失败");
  }
  return (await response.json()) as RangeStatistics;
}

export async function fetchMovingAverages(
  symbol: string,
  { start, end, periods, snapshotVersion, signal, period = "daily" }: {
    start: string;
    end: string;
    periods: number[];
    snapshotVersion?: string;
    signal?: AbortSignal;
    period?: CalendarBarPeriod;
  },
): Promise<MovingAverageResponse> {
  const params = new URLSearchParams({ start, end, periods: periods.join(",") });
  if (period !== "daily") params.set("period", period);
  if (snapshotVersion) params.set("snapshot_version", snapshotVersion);
  const response = await fetch(`/api/detail/${encodeURIComponent(symbol)}/moving-averages?${params.toString()}`, { signal });
  await requireDetailSuccess(response, "均线数据加载失败");
  return (await response.json()) as MovingAverageResponse;
}

export async function fetchIntradayMovingAverages(
  symbol: string,
  interval: IntradayInterval,
  { start, end, periods, sourceVersion, signal }: {
    start: string;
    end: string;
    periods: number[];
    sourceVersion?: string;
    signal?: AbortSignal;
  },
): Promise<IntradayMovingAverageResponse> {
  const params = new URLSearchParams({
    start, end, periods: periods.join(","), interval,
  });
  if (sourceVersion) params.set("source_version", sourceVersion);
  const response = await fetch(`/api/detail/${encodeURIComponent(symbol)}/moving-averages?${params.toString()}`, { signal });
  await requireDetailSuccess(response, "分钟均线数据加载失败");
  return (await response.json()) as IntradayMovingAverageResponse;
}
