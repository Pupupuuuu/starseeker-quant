export type SelectionPeriod = "daily" | "weekly" | "monthly";
export type ConditionSide = "start" | "end";

export type ConditionDefinition = {
  id: string;
  name: string;
  kind: "fixed" | "custom";
  indicator?: string;
  description?: string;
  code?: string;
};

export type CustomCondition = {
  id: string;
  name: string;
  code: string;
  kind: "custom";
};

export type ConditionUse = {
  key: string;
  condition_id: string;
  period: SelectionPeriod;
  fast_window: number;
  slow_window: number;
};
export type ConditionSnapshot = Omit<ConditionUse, "key"> & { name: string };

export type ForwardHorizon = "3" | "5" | "10";
export type SelectionForwardReturn = { date: string; close: number; return_pct: number };
export type SelectionForwardReturns = Record<ForwardHorizon, SelectionForwardReturn | null>;
export type HorizonStatistics = {
  average_return_pct: number | null;
  median_return_pct: number | null;
  win_rate_pct: number | null;
  sample_count: number;
};
export type SelectionStatistics = Record<ForwardHorizon, HorizonStatistics>;

export type SelectionHit = {
  start_date: string;
  end_date: string;
  kind: "marker" | "band";
  complete: boolean;
  close_reason: "marker" | "duration" | "end_trigger" | "restarted" | "range_end" | "data_end";
  start_labels: string[];
  end_labels: string[];
  signal_close: number | null;
  forward_returns: SelectionForwardReturns;
};

export type SelectionResult = {
  symbol: string;
  name: string | null;
  hits: SelectionHit[];
  statistics: SelectionStatistics;
};

export type SelectionRequest = {
  start_date: string;
  end_date: string;
  start_conditions: ConditionUse[];
  end_conditions: ConditionUse[];
  duration_bars: number | null;
  duration_period: SelectionPeriod;
  initial_period: SelectionPeriod;
};

export type SelectionRequestSnapshot = Omit<SelectionRequest, "start_conditions" | "end_conditions"> & {
  start_conditions: ConditionSnapshot[];
  end_conditions: ConditionSnapshot[];
};

export type SelectionRun = {
  id: string;
  created_at: string;
  request: SelectionRequestSnapshot;
  condition_names: string[];
  results: SelectionResult[];
  statistics: SelectionStatistics;
  source_version: string;
};

export class SelectionRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SelectionRequestError";
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) {
    let message = `请求失败（${response.status}）`;
    try {
      const body = await response.json() as { detail?: unknown };
      if (typeof body.detail === "string") message = body.detail;
    } catch {
      // 使用状态码提示，保留原始网络错误可见性。
    }
    throw new SelectionRequestError(message);
  }
  return response.json() as Promise<T>;
}

export async function fetchSelectionConditions(signal?: AbortSignal): Promise<{
  fixed: ConditionDefinition[];
  custom: CustomCondition[];
}> {
  return requestJson("/api/selection/conditions", { signal });
}

export async function saveCustomCondition(
  condition: Pick<CustomCondition, "name" | "code">,
  id?: string,
  signal?: AbortSignal,
): Promise<CustomCondition> {
  const response = await requestJson<{ item: CustomCondition }>(
    id ? `/api/selection/conditions/${encodeURIComponent(id)}` : "/api/selection/conditions",
    {
      method: id ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(condition),
      signal,
    },
  );
  return response.item;
}

export async function deleteCustomCondition(id: string, signal?: AbortSignal): Promise<void> {
  const response = await fetch(`/api/selection/conditions/${encodeURIComponent(id)}`, {
    method: "DELETE",
    signal,
  });
  if (response.ok) return;
  let message = `请求失败（${response.status}）`;
  try {
    const body = await response.json() as { detail?: unknown };
    if (typeof body.detail === "string") message = body.detail;
  } catch {
    // 使用状态码提示，保留原始网络错误可见性。
  }
  throw new SelectionRequestError(message);
}

export function runSelection(request: SelectionRequest, signal?: AbortSignal): Promise<SelectionRun> {
  const payload = {
    start_date: request.start_date,
    end_date: request.end_date,
    start_conditions: request.start_conditions.map(({ condition_id, period, fast_window, slow_window }) => ({
      condition_id, period, fast_window, slow_window,
    })),
    end_conditions: request.end_conditions.map(({ condition_id, period, fast_window, slow_window }) => ({
      condition_id, period, fast_window, slow_window,
    })),
    duration_bars: request.duration_bars,
    duration_period: request.duration_period,
  };
  return requestJson("/api/selection/scan", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
}
