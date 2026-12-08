import type { DailyBar, IntradayInterval, MovingAverageResponse, RangeStatistics, TimeSharingResponse } from "./detailApi";
import type { ReplayResponseCache } from "./replayResponseCache";

export type ReplayPhase = "ready" | "open" | "close";
export type ReplayPeriod = "daily" | "weekly" | "monthly" | IntradayInterval;

export type BlindReplayPeriod = "month" | "half_year" | "year" | "two_years" | "unlimited";
export const BLIND_REPLAY_SOURCE = "blind";
export const STRATEGY_REPLAY_SOURCE = "strategy";
type ReplaySessionSource = typeof BLIND_REPLAY_SOURCE | typeof STRATEGY_REPLAY_SOURCE;

export type ReplayOrder = {
  id?: string;
  date: string;
  timestamp?: string;
  chart_dates?: Partial<Record<ReplayPeriod, string>>;
  phase: Exclude<ReplayPhase, "ready">;
  action: "buy" | "sell" | "skip";
  shares: number;
  price: number;
  status: "filled" | "rejected" | "skipped";
  reason: string | null;
  commission: number;
  stamp_duty: number;
  transfer_fee: number;
  settlement?: boolean;
  condition_source?: "minute" | "minute_estimate" | "daily_open" | "daily_close" | "daily_estimate";
  condition_id?: string;
  condition_kind?: ReplayConditionKind;
  condition_direction?: ReplayConditionDirection;
  condition_trigger_price?: number;
};

export type ReplayConditionKind = "fixed" | "trailing" | "stop";
export type ReplayConditionDirection = "up" | "down";
export type ReplayTradeSide = "buy" | "sell";
export type ReplayConditionValidity = "today" | "next_day" | "session";
type ReplayConditionSize = {
  shares: number | null;
  validity: ReplayConditionValidity;
  side: ReplayTradeSide;
};

export type ReplayConditionTerms = ReplayConditionSize & (
  | { kind: "trailing"; activation_price: number; pullback: number; direction: ReplayConditionDirection }
  | { kind: "fixed"; reference_price: number }
);

export type ReplayCondition = ReplayConditionSize & {
  id: string;
  kind: ReplayConditionKind;
  activation_price: number | null;
  pullback: number | null;
  reference_price?: number | null;
  price_offset?: number | null;
  direction?: ReplayConditionDirection | null;
  status: "waiting" | "tracking" | "filled" | "cancelled" | "expired" | "rejected";
  peak: number | null;
  trough: number | null;
  trigger_price: number | null;
  notice: "unconfirmed" | "insufficient_shares" | "insufficient_cash" | null;
  submitted_at: string;
  submitted_phase: Exclude<ReplayPhase, "ready">;
  closed_at: string | null;
  closed_phase: Exclude<ReplayPhase, "ready"> | null;
};

export type ReplaySession = {
  id: string;
  symbol: string;
  revision: number;
  status: "active" | "completed" | "ended_early";
  phase: ReplayPhase;
  timestamp?: string;
  available_periods?: ReplayPeriod[];
  decision_periods?: ReplayPeriod[];
  next_delay_seconds?: number;
  next_period_delays?: Partial<Record<ReplayPeriod, number>>;
  chart_updates?: Partial<Record<ReplayPeriod, ReplayChartUpdate>>;
  start_date: string;
  date: string;
  price: number;
  previous_close: number | null;
  initial_cash: number;
  commission_rate: number;
  cash: number;
  shares: number;
  sellable_shares: number;
  equity: number;
  pnl: number;
  return_percent: number;
  decided: boolean;
  can_rewind_day?: boolean;
  limits_verified: boolean;
  orders: ReplayOrder[];
  conditional_orders?: ReplayCondition[];
  bar: DailyBar | null;
  revealed_bars?: DailyBar[];
  has_history?: boolean;
  test_period?: BlindReplayPeriod;
  period_progress?: { remaining_days: number; final_day: boolean };
  awaiting_deadline?: boolean;
  sell_on_finish?: boolean;
  show_real_dates?: boolean;
  identity?: { symbol: string; name: string | null };
};

export type ReplayState = { active: ReplaySession | null; history: ReplaySession[] };

export type ReplayReportRound = {
  start: string;
  end: string;
  calendar_days: number;
  remaining_shares: number;
  order_indices: number[];
  fees: number;
  pnl: number;
  return_percent: number;
  market_return: number;
};

export type ReplayReportPoint = {
  timestamp: string;
  kind: "start" | "close" | "end";
  equity: number;
  price: number;
  account_return: number;
  market_return: number;
  position_percent: number;
  order_indices: number[];
};

export type ReplayReport = {
  rounds: ReplayReportRound[];
  open_round: ReplayReportRound | null;
  wins: number;
  losses: number;
  ties: number;
  win_rate: number | null;
  payoff_ratio: number | null;
  total_fees: number;
  realized_pnl: number;
  unrealized_pnl: number;
  market: {
    points: ReplayReportPoint[];
    market_return: number;
    amplitude_percent: number | null;
    max_drawdown: number;
    drawdown_range: { peak: number; trough: number } | null;
  } | null;
  market_message: string | null;
};

export type ReplayStartInput = {
  start_date: string | null;
  initial_cash: number;
  commission_rate: number;
  period?: BlindReplayPeriod;
  allow_extension?: boolean;
  sell_on_finish?: boolean;
  show_real_dates?: boolean;
  active_id?: string | null;
  revision?: number | null;
};

export type ReplayAction = { action: "advance"; steps?: number }
  | { action: "tick" }
  | { action: "advance_close" | "finish" | "skip" | "undo_trade" | "rewind_day" }
  | { action: "buy"; shares: number }
  | { action: "buy"; target_percent: number }
  | { action: "sell"; shares: number }
  | { action: "sell"; sell_all: true }
  | { action: "set_condition"; condition: ReplayConditionTerms }
  | { action: "cancel_condition"; condition_id: string };

export type ReplayActionInput = { revision: number; interval?: ReplayPeriod } & ReplayAction;

export type ReplayDaily = { rows: DailyBar[]; has_more: boolean };
export type ReplayChartUpdate = {
  rows: DailyBar[];
  forming: DailyBar | null;
  opening: { date: string; price: number } | null;
};
export type ReplayBars = ReplayDaily & ReplayChartUpdate;
export type ReplayOrderQuantities = {
  minimum: number;
  increment: number;
  max_buy: number;
  sellable_shares: number;
  quantities: { percent: number; buy: number; sell: number }[];
};
export type RangeStatisticsQuery = { start: string; end: string; through?: string; signal?: AbortSignal };

export class ReplayRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ReplayRequestError";
    this.status = status;
  }
}

async function requestReplay<T>(path: string, fallback: string, init: RequestInit, cache?: ReplayResponseCache): Promise<T> {
  const cached = cache?.read<T>(path);
  if (cached !== undefined) return cached;
  const response = await fetch(path, { ...init, cache: "no-store" });
  if (!response.ok) {
    const error = (await response.json().catch(() => null)) as { detail?: unknown } | null;
    throw new ReplayRequestError(typeof error?.detail === "string" ? error.detail : fallback, response.status);
  }
  const result = (await response.json()) as T;
  if (!init.signal?.aborted) cache?.write(path, result);
  return result;
}

function replayPath(symbol: string, id?: string) {
  const base = symbol === STRATEGY_REPLAY_SOURCE ? "/api/strategy-replay/sessions"
    : symbol === BLIND_REPLAY_SOURCE ? "/api/blind-replay" : `/api/replay/${encodeURIComponent(symbol)}`;
  return id ? `${base}/${encodeURIComponent(id)}` : base;
}

function jsonPost(input: object, signal?: AbortSignal): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal };
}

async function requestSession(symbol: string, path: string, fallback: string, init: RequestInit) {
  const session = await requestReplay<ReplaySession>(path, fallback, init);
  return symbol === BLIND_REPLAY_SOURCE || symbol === STRATEGY_REPLAY_SOURCE ? { ...session, symbol } : session;
}

export async function fetchReplayState(symbol: string, signal?: AbortSignal) {
  if (symbol === BLIND_REPLAY_SOURCE) {
    const { active } = await requestReplay<Pick<ReplayState, "active">>(
      `${replayPath(symbol)}/active`, "盲测记录读取失败", { signal },
    );
    return { active: active && { ...active, symbol }, history: [] };
  }
  return requestReplay<ReplayState>(replayPath(symbol), "盲测记录读取失败", { signal });
}

export function fetchBlindReplaySession(id: string, signal?: AbortSignal) {
  return fetchReplaySession(BLIND_REPLAY_SOURCE, id, signal);
}

export function fetchReplaySession(source: ReplaySessionSource, id: string, signal?: AbortSignal) {
  const fallback = source === STRATEGY_REPLAY_SOURCE ? "该策略场次已无法打开。" : "该盲测场次已无法打开。";
  return requestSession(source, replayPath(source, id), fallback, { signal });
}

export function fetchReplayReport(symbol: string, id: string, revision: number, signal: AbortSignal) {
  return requestReplay<ReplayReport>(`${replayPath(symbol, id)}/report?revision=${revision}`, "盲测分析加载失败", { signal });
}

export function startReplay(symbol: string, input: ReplayStartInput, signal?: AbortSignal) {
  return requestSession(symbol, `${replayPath(symbol)}/start`, "盲测开局失败", jsonPost(input, signal));
}

export function actOnReplay(symbol: string, id: string, input: ReplayActionInput, signal?: AbortSignal) {
  return requestSession(symbol, `${replayPath(symbol, id)}/action`, "盲测操作失败", jsonPost(input, signal));
}

export function setBlindReplayReveal(id: string, revision: number, revealed: boolean, signal: AbortSignal) {
  const path = `${replayPath(BLIND_REPLAY_SOURCE, id)}/reveal`;
  return requestSession(BLIND_REPLAY_SOURCE, path, "切换盲测时间显示失败", jsonPost({ revision, revealed }, signal));
}

export function extendBlindReplay(id: string, revision: number, signal: AbortSignal) {
  const path = `${replayPath(BLIND_REPLAY_SOURCE, id)}/extend`;
  return requestSession(BLIND_REPLAY_SOURCE, path, "盲测延长失败", jsonPost({ revision }, signal));
}

export function deleteBlindReplaySession(id: string, revision: number) {
  return requestReplay<{ id: string }>(`${replayPath(BLIND_REPLAY_SOURCE, id)}?revision=${revision}`,
    "删除盲测记录失败，请重试。", { method: "DELETE" });
}

export function fetchBlindDrawingCalendar(id: string, revision: number, signal: AbortSignal) {
  return requestReplay<{ first_day: number; dates: string[] }>(
    `${replayPath(BLIND_REPLAY_SOURCE, id)}/drawing-calendar?revision=${revision}`, "读取绘图定位失败", { signal },
  );
}

export function fetchReplayOrderQuantities(
  symbol: string, id: string, revision: number, percentages: number[], signal: AbortSignal, interval?: ReplayPeriod,
  forCondition = false,
) {
  const params = new URLSearchParams({ revision: String(revision) });
  if (interval) params.set("interval", interval);
  if (forCondition) params.set("for_condition", "true");
  for (const percent of percentages) params.append("percentages", String(percent));
  return requestReplay<ReplayOrderQuantities>(
    `${replayPath(symbol, id)}/order-quantities?${params}`, "快捷仓位股数加载失败", { signal },
  );
}

export function fetchReplayDaily(symbol: string, id: string, { before, through, limit = 300, signal }: {
  before?: string;
  through?: string;
  limit?: number;
  signal?: AbortSignal;
} = {}) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (before) params.set("before", before);
  if (through) params.set("through", through);
  return requestReplay<ReplayDaily>(`${replayPath(symbol, id)}/daily?${params}`, "盲测日线读取失败", { signal });
}

type ReplayChartQuery = {
  through?: string;
  throughPhase?: ReplayPhase;
  signal?: AbortSignal;
  cache?: ReplayResponseCache;
};

type ReplayBarsQuery = ReplayChartQuery & { before?: string; limit?: number };

export function replayChartCutoff({ timestamp, date, phase }: Pick<ReplaySession, "timestamp" | "date" | "phase">) {
  const through = timestamp ?? `${date}T${phase === "ready" ? "00:00:00" : phase === "open" ? "09:30:00" : "15:00:00"}`;
  return { through, throughPhase: phase };
}

type ReplayTimeSharing = Omit<TimeSharingResponse, "symbol"> & {
  timestamp: string;
  phase: "open" | "close";
  source_version: string | null;
  window_start_date: string | null;
};

function replayBarsPath(symbol: string, id: string, interval: ReplayPeriod, { before, through, throughPhase, limit = 300 }: ReplayBarsQuery) {
  const params = new URLSearchParams({ interval, limit: String(limit) });
  if (before) params.set("before", before);
  if (through) params.set("through", through);
  if (throughPhase) params.set("through_phase", throughPhase);
  return `${replayPath(symbol, id)}/bars?${params}`;
}

export function readCachedReplayBars(symbol: string, id: string, interval: ReplayPeriod, query: ReplayBarsQuery) {
  return query.cache?.read<ReplayBars>(replayBarsPath(symbol, id, interval, query));
}

export function fetchReplayBars(symbol: string, id: string, interval: ReplayPeriod, query: ReplayBarsQuery = {}) {
  const path = replayBarsPath(symbol, id, interval, query);
  return query.cache?.joinPrefetch<ReplayBars>(path, query.signal)
    ?? requestReplay<ReplayBars>(path, "盲测 K 线读取失败", { signal: query.signal }, query.cache);
}

export function prefetchReplayBars(symbol: string, id: string, interval: ReplayPeriod, query: {
  through: string; throughPhase: ReplayPhase; signal: AbortSignal; cache: ReplayResponseCache;
}) {
  const path = replayBarsPath(symbol, id, interval, query);
  return query.cache.prefetch(path, query.signal, (signal) => requestReplay<ReplayBars>(path, "盲测 K 线读取失败", { signal }));
}

function timeSharingCacheKey(symbol: string, id: string, days: number) {
  return `${replayPath(symbol, id)}/time-sharing?days=${days}`;
}

export function readCachedReplayTimeSharing(symbol: string, id: string, days: number, query: ReplayChartQuery) {
  const cached = query.cache?.read<ReplayTimeSharing>(timeSharingCacheKey(symbol, id, days));
  const phase = query.throughPhase === "open" ? "open" : "close";
  return cached?.timestamp === query.through && cached?.phase === phase ? cached : undefined;
}

async function requestReplayTimeSharing(
  key: string, query: ReplayChartQuery, previous: ReplayTimeSharing | undefined,
) {
  const params = new URLSearchParams();
  if (query.through) params.set("through", query.through);
  if (query.throughPhase) params.set("through_phase", query.throughPhase);
  if (previous?.source_version && previous.sessions.length && query.through && (
    previous.timestamp < query.through || (
      previous.timestamp === query.through && previous.phase === "close" && query.throughPhase === "open"
    )
  )) {
    params.set("previous", previous.timestamp);
    params.set("previous_phase", previous.phase);
    params.set("source_version", previous.source_version);
  }
  return requestReplay<ReplayTimeSharing>(
    `${key}&${params}`, "盲测分时读取失败", { signal: query.signal },
  );
}

function mergeReplayTimeSharing(previous: ReplayTimeSharing, update: ReplayTimeSharing, start: string): ReplayTimeSharing {
  if (!update.sessions.length && previous.sessions[0]?.date === start && previous.as_of === update.as_of) {
    return { ...update, window_start_date: null, sessions: previous.sessions };
  }
  const sessions = new Map(previous.sessions
    .filter(({ date }) => date >= start && date <= (update.as_of ?? ""))
    .map((session) => [session.date, session]));
  for (const session of update.sessions) {
    const prior = sessions.get(session.date);
    const first = session.rows[0]?.date;
    sessions.set(session.date, prior && first ? {
      ...session, rows: [...prior.rows.filter(({ date }) => date < first), ...session.rows],
    } : session);
  }
  return { ...update, window_start_date: null, sessions: [...sessions.values()] };
}

export async function fetchReplayTimeSharing(symbol: string, id: string, days: number, query: ReplayChartQuery = {}) {
  const cached = readCachedReplayTimeSharing(symbol, id, days, query);
  if (cached) return cached;
  const key = timeSharingCacheKey(symbol, id, days);
  const previous = query.cache?.read<ReplayTimeSharing>(key);
  const response = await requestReplayTimeSharing(key, query, previous);
  const result = response.window_start_date && previous
    ? mergeReplayTimeSharing(previous, response, response.window_start_date) : response;
  if (!query.signal?.aborted && result.timestamp === query.through &&
      result.phase === (query.throughPhase === "open" ? "open" : "close")) {
    // 每种交易日窗口只保留最近一次的合并结果，避免累计存储重叠的分钟序列。
    query.cache?.write(key, result);
  }
  return result;
}

export function fetchReplayMovingAverages(symbol: string, id: string, { start, end, periods, signal, interval, through, throughPhase, cache }: ReplayChartQuery & {
  start: string;
  end: string;
  periods: number[];
  interval?: ReplayPeriod;
}) {
  const params = new URLSearchParams({ start, end, periods: periods.join(",") });
  if (interval) params.set("interval", interval);
  if (through) params.set("through", through);
  if (throughPhase) params.set("through_phase", throughPhase);
  return requestReplay<Omit<MovingAverageResponse, "snapshot_version">>(
    `${replayPath(symbol, id)}/moving-averages?${params}`, "盲测均线加载失败", { signal }, cache,
  );
}

export function fetchReplayRangeStatistics(
  symbol: string, id: string, { start, end, through, signal }: RangeStatisticsQuery,
) {
  const params = new URLSearchParams({ start, end });
  if (through) params.set("through", through);
  return requestReplay<RangeStatistics>(
    `${replayPath(symbol, id)}/range-statistics?${params}`, "盲测区间统计加载失败", { signal },
  );
}
