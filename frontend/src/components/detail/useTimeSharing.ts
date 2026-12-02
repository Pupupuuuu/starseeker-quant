import { useEffect, useMemo, useState } from "react";
import { fetchTimeSharing, type TimeSharingResponse } from "../../app/detailApi";
import { canonicalDetailSymbol } from "../../app/detailNavigation";
import { createDetailPeriodCache } from "./detailPeriodCache";

export function useTimeSharing(
  symbol: string | undefined, days: number, minuteRevision: number, dailyRevision: number,
) {
  const [retry, setRetry] = useState(0);
  const [cache] = useState(createDetailPeriodCache<number, TimeSharingResponse>);
  const request = useMemo(() => symbol ? { symbol, days, version: JSON.stringify([symbol, minuteRevision, dailyRevision]) } : null,
    [symbol, days, minuteRevision, dailyRevision, retry]);
  const cached = request ? cache.read(days, request.version) : undefined;
  const [result, setResult] = useState<{
    request: NonNullable<typeof request>;
    error: string | null;
  } | null>(null);

  useEffect(() => {
    if (!request || cache.read(request.days, request.version)) return;
    const controller = new AbortController();
    void fetchTimeSharing(request.symbol, { days: request.days, signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        if (canonicalDetailSymbol(request.symbol) !== data.symbol) throw new Error("分时响应与当前标的不匹配");
        cache.write(request.days, request.version, data);
        setResult({ request, error: null });
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        setResult({ request, error: caught instanceof Error ? caught.message : "分时数据加载失败" });
      });
    return () => controller.abort();
  }, [cache, request]);

  const current = result?.request === request ? result : null;
  return {
    data: cached ?? null,
    error: current?.error ?? null,
    loading: Boolean(request && !current && !cached),
    reload: () => setRetry((count) => count + 1),
  };
}
