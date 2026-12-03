import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DetailRequestError, fetchIntradayMovingAverages, fetchMovingAverages, type DailyBar } from "../../app/detailApi";
import { fetchReplayMovingAverages, ReplayRequestError, type ReplayPeriod, type ReplayPhase } from "../../app/replayApi";
import type { ReplayResponseCache } from "../../app/replayResponseCache";
import { isCalendarBarPeriod, periodLabel } from "./chartPanelState";
import { getMissingMovingAverageRange } from "./detailLoading";
import { createDetailPeriodCache, DETAIL_CACHED_BAR_LIMIT } from "./detailPeriodCache";
import {
  getMovingAverageLines,
  getMovingAveragePeriods,
  readMovingAverageSettings,
  saveMovingAverageSettings,
  type MovingAverageInterval,
  type MovingAverageSetting,
} from "./movingAverageSettings";

const NO_VALUES: ReadonlyMap<string, Record<string, number | null>> = new Map();

type MovingAverageData = {
  key: string;
  coverage: { start: string; end: string; previousDate: string | null } | null;
  values: ReadonlyMap<string, Record<string, number | null>>;
  forming: { key: string; values: Record<string, number | null> | null; previousDate: string | null } | null;
};

type MovingAverageError = { key: string; message: string; stale: boolean };
type ReplayMovingAverageCutoff = {
  through: string;
  throughPhase: ReplayPhase;
  forming: DailyBar | null;
  cache?: ReplayResponseCache;
};

function cacheableAverages(data: MovingAverageData, dates: readonly string[]): MovingAverageData {
  const start = dates.at(-DETAIL_CACHED_BAR_LIMIT);
  const { coverage } = data;
  if (!start || !coverage || start <= coverage.start || start > coverage.end) return data;
  const previousDate = dates.at(-DETAIL_CACHED_BAR_LIMIT - 1) ?? null;
  return {
    ...data,
    coverage: { ...coverage, start, previousDate },
    values: new Map([...data.values].filter(([date]) => date >= start || date === previousDate)),
  };
}

export function useMovingAverages(
  symbol: string | undefined, rows: DailyBar[], snapshotVersion?: string, replayId?: string,
  interval: MovingAverageInterval = "daily", replayCutoff?: ReplayMovingAverageCutoff, detailRequestKey?: string,
) {
  const [settingsRevision, setSettingsRevision] = useState(0);
  const settings = useMemo(() => readMovingAverageSettings(interval), [interval, settingsRevision]);
  const [data, setData] = useState<MovingAverageData | null>(null);
  const [detailCache] = useState(createDetailPeriodCache<MovingAverageInterval, MovingAverageData>);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<MovingAverageError | null>(null);
  const [retry, setRetry] = useState(0);
  const dataRef = useRef<MovingAverageData | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const lines = useMemo(() => getMovingAverageLines(settings), [settings]);
  const periods = useMemo(() => getMovingAveragePeriods(settings).join(","), [settings]);
  const dates = useMemo(() => rows.map((row) => row.date), [rows]);
  const start = dates[0];
  const end = dates.at(-1);
  const { through, throughPhase, forming, cache } = replayCutoff ?? {};
  const formingDate = replayId ? forming?.date : undefined;
  const formingKey = formingDate ? [formingDate, forming?.close, through, throughPhase].join("|") : null;
  const key = JSON.stringify([symbol, snapshotVersion, replayId, interval, periods, detailRequestKey]);
  const targetKeyRef = useRef(key);
  targetKeyRef.current = key;

  useEffect(() => {
    requestRef.current?.abort();
    requestRef.current = null;
    dataRef.current = detailRequestKey ? detailCache.read(interval, key) ?? null : null;
    setData(dataRef.current);
    setFailure(null);
    setLoading(false);
    return () => {
      requestRef.current?.abort();
      requestRef.current = null;
    };
  }, [detailCache, detailRequestKey, interval, key]);

  useEffect(() => {
    if (!symbol || (!snapshotVersion && !replayId) || !periods || requestRef.current
      || failure?.key === key) return;
    const cached = dataRef.current?.key === key ? dataRef.current : null;
    const coverage = cached?.coverage ?? null;
    const missing = getMissingMovingAverageRange(dates, coverage);
    const includeForming = Boolean(formingDate && formingKey !== cached?.forming?.key && (!missing || missing.end === end));
    const queryStart = missing?.start ?? formingDate;
    const queryEnd = includeForming ? formingDate : missing?.end;
    if (!queryStart || !queryEnd) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    const query = { start: queryStart, end: queryEnd, periods: periods.split(",").map(Number), signal: controller.signal };
    const request = replayId
      ? Promise.resolve().then(() => {
        // 切换回放图表时，让已清理的挂载直接结束。
        query.signal.throwIfAborted();
        return fetchReplayMovingAverages(symbol, replayId, { ...query, interval: interval as ReplayPeriod, through, throughPhase, cache });
      })
      : isCalendarBarPeriod(interval)
        ? fetchMovingAverages(symbol, { ...query, snapshotVersion, period: interval })
        : fetchIntradayMovingAverages(symbol, interval, { ...query, sourceVersion: snapshotVersion });
    void request.then((result) => {
      if (controller.signal.aborted || targetKeyRef.current !== key) return;
      const responseVersion = replayId ? snapshotVersion
        : "source_version" in result ? result.source_version
          : "snapshot_version" in result ? result.snapshot_version : snapshotVersion;
      if (!replayId && responseVersion !== snapshotVersion) {
        throw new DetailRequestError(
          isCalendarBarPeriod(interval) ? `${periodLabel(interval)}数据已更新，请重新加载${periodLabel(interval)}`
            : "分钟线数据已更新，请重新加载分钟线",
          409,
        );
      }
      const values = new Map(cached?.values ?? NO_VALUES);
      let formingValues: Record<string, number | null> | null = null;
      for (const row of result.rows) {
        if (includeForming && row.date === formingDate) formingValues = row.values;
        else values.set(row.date, row.values);
      }
      if (result.previous) values.set(result.previous.date, result.previous.values);
      const addsEarlier = Boolean(missing && (!coverage || missing.start < coverage.start));
      const next = {
        key,
        values,
        coverage: missing ? {
          start: coverage && coverage.start < missing.start ? coverage.start : missing.start,
          end: coverage && coverage.end > missing.end ? coverage.end : missing.end,
          previousDate: addsEarlier ? result.previous?.date ?? null : coverage?.previousDate ?? null,
        } : coverage,
        // 形成值单独缓存，后续同格更新和收盘都必须使用新结果。
        forming: includeForming && formingKey
          ? { key: formingKey, values: formingValues, previousDate: result.previous?.date ?? null }
          : cached?.forming ?? null,
      };
      if (detailRequestKey) detailCache.write(interval, key, cacheableAverages(next, dates));
      dataRef.current = next;
      setData(next);
    }).catch((caught: unknown) => {
      if (controller.signal.aborted || targetKeyRef.current !== key) return;
      const stale = (caught instanceof DetailRequestError || caught instanceof ReplayRequestError) && caught.status === 409;
      if (stale && detailRequestKey) detailCache.invalidate(interval, key);
      setFailure({
        key, message: caught instanceof Error ? caught.message : "均线数据加载失败",
        stale,
      });
    }).finally(() => {
      if (requestRef.current !== controller) return;
      requestRef.current = null;
      setLoading(false);
    });
    // 保留在途请求的已收盘结果，返回后再补历史或更新形成值。
  }, [symbol, snapshotVersion, replayId, interval, key, end, periods, dates, data, failure, retry, loading,
    through, throughPhase, formingDate, formingKey, cache, detailCache, detailRequestKey]);

  const saveSettings = useCallback((next: MovingAverageSetting[]) => {
    try {
      saveMovingAverageSettings(next, interval);
    } catch (caught) {
      if (!(caught instanceof DOMException)) throw caught;
      throw new Error("无法保存均线设置，请检查浏览器存储后重试", { cause: caught });
    }
    setSettingsRevision((current) => current + 1);
  }, [interval]);
  const retryLoad = useCallback(() => {
    if (failure?.key === key && failure.stale) return;
    setFailure(null);
    setRetry((current) => current + 1);
  }, [failure, key]);
  const current = data?.key === key ? data : detailRequestKey ? detailCache.read(interval, key) ?? null : null;
  const currentFailure = failure?.key === key ? failure : null;
  const currentForming = current?.forming?.key === formingKey ? current?.forming : null;
  const values = useMemo(() => {
    const closed = current?.values ?? NO_VALUES;
    if (!formingDate || !currentForming?.values) return closed;
    return new Map(closed).set(formingDate, currentForming.values);
  }, [current?.values, currentForming, formingDate]);

  return {
    settings, lines, saveSettings, loading, error: currentFailure?.message ?? null, retryLoad,
    stale: currentFailure?.stale ?? false,
    values,
    previousDate: current?.coverage && current.coverage.start === start
      ? current.coverage.previousDate : !start ? currentForming?.previousDate ?? null : null,
  };
}
