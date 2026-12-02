export type MarketLibrary = {
  id: string;
  path: string;
  exists: boolean;
  name?: string;
};

export type MarketLibrariesState = {
  libraries: MarketLibrary[];
  active_id: string | null;
};

export type MarketLibraryAction =
  | { type: "add"; directory: string }
  | { type: "activate" | "delete"; id: string };

export async function requestMarketLibraries(
  signal?: AbortSignal, action?: MarketLibraryAction,
): Promise<MarketLibrariesState> {
  const root = "/api/market-libraries";
  const url = !action || action.type === "add" ? root
    : `${root}/${encodeURIComponent(action.id)}${action.type === "activate" ? "/activate" : ""}`;
  const response = await fetch(url, {
    signal,
    cache: "no-store",
    method: !action ? "GET" : action.type === "delete" ? "DELETE" : "POST",
    ...(action?.type === "add" && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ directory: action.directory }),
    }),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { detail?: unknown } | null;
    const fallback = action?.type === "add" ? "添加行情库失败"
      : action?.type === "activate" ? "切换行情库失败"
      : action?.type === "delete" ? "删除行情库失败" : "读取行情库列表失败";
    throw new Error(typeof body?.detail === "string" ? body.detail : fallback);
  }
  return (await response.json()) as MarketLibrariesState;
}
