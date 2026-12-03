import type { BlindReplayPeriod, ReplayPeriod, ReplaySession } from "./replayApi";

export type TrainingNoteInput = {
  session_id: string;
  period: ReplayPeriod;
  date: string;
  order_index: number | null;
  tag: string;
  text: string;
};

export type TrainingNote = TrainingNoteInput & {
  id: string;
  // date 是固定的匿名定位键，display_date 是账户列表采用的真实时间。
  display_date: string;
};

export type TrainingTradeStats = {
  count: number;
  average_return: number | null;
};

export type TrainingTrendPoint = {
  progress: number;
  market_return: number;
  account_return: number;
};

export type TrainingAccountSession = {
  id: string;
  revision: number;
  period: BlindReplayPeriod;
  status: ReplaySession["status"];
  trained_days: number;
  initial_cash: number;
  final_equity: number | null;
  pnl: number | null;
  return_percent: number | null;
  market_return: number | null;
  max_drawdown: number | null;
  outcomes: { wins: number; ties: number; losses: number } | null;
  round_pnl?: { profit: number; loss: number } | null;
  trend: TrainingTrendPoint[] | null;
  order_count: number;
  short_trades: TrainingTradeStats;
  long_trades: TrainingTradeStats;
  identity: NonNullable<ReplaySession["identity"]> | null;
  start_date?: string;
  end_date?: string;
};

export type TrainingAccount = {
  sessions: TrainingAccountSession[];
  notes: TrainingNote[];
};

const accountPath = "/api/training-account";

async function requestTrainingAccount<T>(path: string, fallback: string, init: RequestInit): Promise<T> {
  if (!init.method && init.signal) {
    // 总览挂载后可能立即切换或取消，让已失效的读取在发请求前退出。
    await Promise.resolve();
    init.signal.throwIfAborted();
  }
  const response = await fetch(path, { ...init, cache: "no-store" });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: unknown } | null;
    throw new Error(typeof body?.detail === "string" ? body.detail : fallback);
  }
  return (await response.json()) as T;
}

export function fetchTrainingAccount(signal?: AbortSignal, includeTrends = true) {
  const path = includeTrends ? accountPath : `${accountPath}?include_trends=false`;
  return requestTrainingAccount<TrainingAccount>(path, "读取训练账户失败", { signal });
}

export function fetchTrainingAccountSessions(sessionIds: readonly string[], signal?: AbortSignal) {
  const params = new URLSearchParams();
  for (const id of sessionIds) params.append("session_id", id);
  return requestTrainingAccount<Pick<TrainingAccount, "sessions">>(
    `${accountPath}/sessions?${params}`, "读取已结束场次失败", { signal },
  );
}

export function createTrainingNote(input: TrainingNoteInput, signal?: AbortSignal) {
  return requestTrainingAccount<TrainingNote>(`${accountPath}/notes`, "保存操作笔记失败", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
}
