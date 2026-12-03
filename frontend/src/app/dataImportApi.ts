import { CHART_PERIOD_LABELS, type IntradayInterval } from "./detailApi.ts";

export type SupplementPeriod = IntradayInterval | "weekly" | "monthly";
export type DataImportPeriod = "daily" | SupplementPeriod;

export const SUPPLEMENT_PERIODS: readonly SupplementPeriod[] = [
  "1min", "5min", "15min", "30min", "60min", "weekly", "monthly",
];

export const DATA_IMPORT_PERIOD_LABELS: Readonly<Record<DataImportPeriod, string>> = {
  ...CHART_PERIOD_LABELS,
  weekly: "周线",
  monthly: "月线",
};

type ImportStatus = "running" | "completed" | "failed";

type ImportProgress = {
  files_total: number;
  files_done: number;
};

export type ImportReport = ImportProgress & {
  added: number;
  replaced?: number;
  synthesized?: number;
  updated?: number;
  refreshed_periods?: SupplementPeriod[];
  duplicates: number;
  conflicts: number;
  invalid: number;
  errors: string[];
  error?: string | null;
};

export type FolderImportJob = ImportReport & {
  kind?: "folder";
  id: string;
  period: DataImportPeriod;
  directory: string;
  status: ImportStatus;
  previous_latest_date: string | null;
  latest_date: string | null;
};

export type SymbolImportResult = ImportReport & {
  period: SupplementPeriod;
  status: Exclude<ImportStatus, "running">;
};

type SupplementReport = ImportProgress & {
  id: string;
  periods: SupplementPeriod[];
  status: ImportStatus;
  error?: string | null;
  results: SymbolImportResult[];
};

type SymbolImportJob = SupplementReport & { kind: "symbol"; symbol: string };
type ReplayImportJob = SupplementReport & { kind: "replay"; session_id: string } & (
  | { source: "stock"; symbol: string }
  | { source: "blind"; symbol: null }
);
export type SupplementJob = SymbolImportJob | ReplayImportJob;
export type DataImportJob = FolderImportJob | SupplementJob;

export function isSupplementJob(job: DataImportJob): job is SupplementJob {
  return job.kind === "symbol" || job.kind === "replay";
}

export type DataImportState = {
  directories: Partial<Record<DataImportPeriod, string>>;
  job: DataImportJob | null;
  has_active_library?: boolean;
};

export type SupplementTarget =
  | { type: "supplement"; symbol: string }
  | ({ type: "replay-supplement"; session_id: string } & (
    | { source: "stock"; symbol: string }
    | { source: "blind" }
  ));

export type DataImportAction =
  | { type: "directory"; period: DataImportPeriod; directory: string }
  | { type: "start"; period: DataImportPeriod }
  | (SupplementTarget & { periods: SupplementPeriod[]; allow_synthesis?: boolean });

export type DataImportDirectories = {
  directory: string | null;
  parent: string | null;
  entries: { name: string; directory: string }[];
};

export async function requestDataImport(signal: AbortSignal, action?: DataImportAction): Promise<DataImportState> {
  const { type, ...payload } = action ?? { type: undefined };
  const path = type ? `/api/data-import/${type}` : "/api/data-import";
  const response = await fetch(path, {
    signal,
    cache: "no-store",
    ...(type && {
      method: type === "directory" ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: unknown } | null;
    if (response.status === 404 && (type === "directory" || type === "supplement"
      || (type === "replay-supplement" && body?.detail === "Not Found"))) {
      throw new Error("本机后端尚未加载新版数据接口，请重新启动觅星量化后再试。");
    }
    const fallback = type === "directory" ? "无法保存目录" : type ? "无法开始导入" : "无法读取导入状态";
    throw new Error(typeof body?.detail === "string" ? body.detail : fallback);
  }
  return (await response.json()) as DataImportState;
}

export async function browseImportDirectories(directory: string | null, signal: AbortSignal): Promise<DataImportDirectories> {
  const query = directory === null ? "" : `?${new URLSearchParams({ directory })}`;
  const response = await fetch(`/api/data-import/directories${query}`, { signal, cache: "no-store" });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: unknown } | null;
    throw new Error(typeof body?.detail === "string" ? body.detail : "无法读取本机目录");
  }
  return (await response.json()) as DataImportDirectories;
}
