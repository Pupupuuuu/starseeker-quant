import type { TrainingAccount } from "./trainingAccountApi";

export type StrategyReplayBatch = {
  id: string;
  name: string;
  created_at: string;
  strategy: "V1" | null;
  session_count: number;
};

const batchesPath = "/api/strategy-replay/batches";

function batchPath(id: string) {
  return `${batchesPath}/${encodeURIComponent(id)}`;
}

async function requestStrategyReplay(path: string, fallback: string, init?: RequestInit) {
  const response = await fetch(path, { ...init, cache: "no-store" });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: unknown } | null;
    throw new Error(typeof body?.detail === "string" ? body.detail : fallback);
  }
  return response;
}

export async function fetchStrategyReplayBatches(signal: AbortSignal) {
  const response = await requestStrategyReplay(batchesPath, "读取策略记录失败，请重试。", { signal });
  return (await response.json()) as { batches: StrategyReplayBatch[] };
}

export async function fetchStrategyReplayStrategies(signal: AbortSignal) {
  const response = await requestStrategyReplay("/api/strategy-replay/strategies", "无法检查策略脚本，请重试。", { signal });
  return (await response.json()) as { v1_available: boolean };
}

export async function createStrategyReplayBatch(name: string) {
  const response = await requestStrategyReplay(batchesPath, "新建记录失败，请重试。", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  return (await response.json()) as StrategyReplayBatch;
}

export async function deleteStrategyReplayBatch(id: string) {
  await requestStrategyReplay(batchPath(id), "删除记录失败，请重试。", { method: "DELETE" });
}

export async function runStrategyReplayV1(id: string) {
  const response = await requestStrategyReplay(`${batchPath(id)}/run-v1`, "运行 V1 失败，请重试。", { method: "POST" });
  return (await response.json()) as StrategyReplayBatch;
}

export async function fetchStrategyReplayAccount(id: string, signal: AbortSignal, includeTrends: boolean) {
  const path = `${batchPath(id)}/account?include_trends=${includeTrends}`;
  const response = await requestStrategyReplay(path, "读取策略训练账户失败，请重试。", { signal });
  return (await response.json()) as TrainingAccount;
}

export async function fetchStrategyReplayAccountSessions(id: string, sessionIds: readonly string[], signal: AbortSignal) {
  const params = new URLSearchParams();
  for (const sessionId of sessionIds) params.append("session_id", sessionId);
  const response = await requestStrategyReplay(`${batchPath(id)}/account/sessions?${params}`, "读取策略场次失败，请重试。", { signal });
  return (await response.json()) as Pick<TrainingAccount, "sessions">;
}
