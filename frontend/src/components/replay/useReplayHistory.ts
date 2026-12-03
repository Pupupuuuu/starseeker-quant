import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DailyBar } from "../../app/detailApi";
import { fetchReplayBars, readCachedReplayBars, replayChartCutoff, type ReplayPeriod, type ReplayPhase, type ReplaySession } from "../../app/replayApi";
import type { ReplayResponseCache } from "../../app/replayResponseCache";
import {
  DEFAULT_BAR_SPACING, focusViewport, frameViewport, MAX_BAR_SPACING, panViewport, resolveViewport, zoomViewport,
  type ChartViewport, type ZoomDirection,
} from "../detail/chartViewport";
import { getDetailHistoryRequestSize, mergeDetailRows } from "../detail/detailLoading";
import { chartDatesWithOpening } from "../detail/chartWindow";

type ReplayOpening = { date: string; price: number };
type ReplaySlot = { forming: DailyBar | null; opening: ReplayOpening | null };
type ReplayCutoff = { through: string; throughPhase: ReplayPhase };

type ReplayHistory = {
  rows: DailyBar[];
  snapshotSlot?: ReplaySlot & ReplayCutoff;
  liveSlot?: ReplaySlot & ReplayCutoff;
  hasMore: boolean;
  viewport: ChartViewport;
  plotWidth: number;
  minimumSpacing: number;
  viewLocked: boolean;
  pendingPanBars: number;
  pendingZoomDate: string | null;
};

const NO_ROWS: DailyBar[] = [];

function barDates(rows: DailyBar[]) {
  return rows.map((row) => row.date);
}

function upsertRevealedBars(rows: DailyBar[], revealed: DailyBar[]): DailyBar[] {
  if (revealed.length === 0) return rows;
  const last = rows.at(-1);
  if (!last || last.date < revealed[0].date) return [...rows, ...revealed];
  if (revealed.length === 1 && last === revealed[0]) return rows;
  return mergeDetailRows(revealed, rows);
}

function mergeEarlier(current: ReplayHistory, prefix: DailyBar[], moreAvailable: boolean, slotDate?: string): ReplayHistory {
  const rows = mergeDetailRows(current.rows, prefix);
  const hasMore = moreAvailable && rows.length > current.rows.length;
  if (current.viewLocked) return { ...current, rows, hasMore };
  const dates = chartDatesWithOpening(barDates(rows), slotDate);
  const { pendingZoomDate, pendingPanBars, plotWidth } = current;
  const next = pendingZoomDate
    ? focusViewport(dates, current.viewport, pendingZoomDate, hasMore, plotWidth)
    : pendingPanBars > 0
      ? panViewport(dates, current.viewport, -pendingPanBars, hasMore, plotWidth)
      : { viewport: current.viewport, missingEarlierBars: 0 };
  const range = resolveViewport(dates, next.viewport, plotWidth);
  const viewport = !hasMore && range.visibleBars > 0 && range.requestedBars > range.visibleBars
    ? { ...next.viewport, barSpacing: plotWidth / range.visibleBars }
    : next.viewport;
  return {
    ...current, rows, hasMore, viewport,
    pendingZoomDate: next.missingEarlierBars > 0 ? pendingZoomDate : null,
    pendingPanBars: pendingZoomDate ? 0 : next.missingEarlierBars,
  };
}

export function useReplayHistory(
  session: ReplaySession, period: ReplayPeriod, anchorDate: string | undefined, dataRevision: number, cache: ReplayResponseCache,
) {
  const { symbol, id, date, phase, bar, revealed_bars, timestamp, chart_updates, price } = session;
  const calendarPeriod = period === "weekly" || period === "monthly";
  const { through: currentTime } = replayChartCutoff(session);
  const anchorTime = anchorDate && (period === "daily" || calendarPeriod ? `${anchorDate}T15:00:00` : anchorDate);
  const historical = Boolean(anchorTime && anchorTime < currentTime);
  const through = anchorTime && historical ? anchorTime : currentTime;
  const throughPhase = historical ? "close" : phase;
  const cutoff = useMemo<ReplayCutoff>(() => ({ through, throughPhase }), [through, throughPhase]);
  const cachedPage = readCachedReplayBars(symbol, id, period, { ...cutoff, cache });
  const [history, setHistory] = useState<ReplayHistory>(() => ({
    rows: cachedPage?.rows ?? [], hasMore: cachedPage?.has_more ?? false,
    snapshotSlot: cachedPage ? { ...cutoff, forming: cachedPage.forming, opening: cachedPage.opening } : undefined,
    viewport: { barSpacing: DEFAULT_BAR_SPACING, endDate: null },
    plotWidth: 0, minimumSpacing: 0, viewLocked: false, pendingPanBars: 0, pendingZoomDate: null,
  }));
  const [loading, setLoading] = useState(!cachedPage);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [error, setError] = useState<{ message: string; earlier: boolean } | null>(null);
  const [initialAttempt, setInitialAttempt] = useState(0);
  const earlierRequest = useRef<AbortController | null>(null);
  const fillingHistory = useRef(false);
  const cutoffRef = useRef(cutoff);
  const dataRefresh = useRef({ dataRevision, sessionRevision: -1 });
  const loadedDataRevision = useRef(dataRevision);
  cutoffRef.current = cutoff;
  if (dataRefresh.current.dataRevision !== dataRevision) {
    dataRefresh.current = { dataRevision, sessionRevision: session.revision };
  }
  const { viewport, plotWidth, hasMore, viewLocked, minimumSpacing, snapshotSlot, liveSlot } = history;
  const update = historical || session.revision <= dataRefresh.current.sessionRevision ? undefined : chart_updates?.[period];
  const legacyDaily = !historical && period === "daily" && !timestamp && !chart_updates;
  const calendarCutoff = calendarPeriod ? cutoff : null;
  const revealed = useMemo(() => {
    if (update) return update.rows;
    if (!legacyDaily) return NO_ROWS;
    return revealed_bars?.length ? revealed_bars : bar ? [bar] : NO_ROWS;
  }, [update, legacyDaily, revealed_bars, bar]);
  const closedRows = useMemo(() => upsertRevealedBars(history.rows, revealed), [history.rows, revealed]);
  const slot = update ?? [snapshotSlot, liveSlot].find((slot) => slot?.through === through && slot.throughPhase === throughPhase);
  const lastClosedDate = closedRows.at(-1)?.date;
  const forming = slot?.forming && (!lastClosedDate || slot.forming.date > lastClosedDate) ? slot.forming : null;
  const openingCandidate = slot?.opening ?? (!slot && legacyDaily && phase === "open" ? { date, price } : null);
  const opening = !forming && openingCandidate && (!lastClosedDate || openingCandidate.date > lastClosedDate)
    ? openingCandidate : null;
  const rows = useMemo(() => forming ? [...closedRows, forming] : closedRows, [closedRows, forming]);
  const dates = useMemo(() => barDates(rows), [rows]);
  const openingDate = opening?.date;
  const chartDates = useMemo(() => chartDatesWithOpening(dates, openingDate), [dates, openingDate]);
  const range = resolveViewport(chartDates, viewport, plotWidth);
  const slotDate = forming?.date ?? openingDate;
  const slotDateRef = useRef(slotDate);
  slotDateRef.current = slotDate;

  useEffect(() => {
    setLoadingEarlier(false);
    setError(null);
    const request = new AbortController();
    // 日线和分钟线优先使用推进增量，周月线由服务端按当前时点重算。
    const requestCutoff = calendarCutoff ?? cutoffRef.current;
    setLoading(!readCachedReplayBars(symbol, id, period, { ...requestCutoff, cache }));
    void Promise.resolve()
      .then(async () => {
        // 首次挂载被清理时无需启动网络请求。
        if (request.signal.aborted) return;
        const result = await fetchReplayBars(symbol, id, period, { ...requestCutoff, cache, signal: request.signal });
        if (request.signal.aborted) return;
        const replacesData = dataRevision !== loadedDataRevision.current;
        loadedDataRevision.current = dataRevision;
        setHistory((current) => {
          const keepsEarlier = !replacesData && current.rows[0] && result.rows[0] && current.rows[0].date < result.rows[0].date;
          return {
            ...current,
            rows: replacesData
              ? [...result.rows, ...current.rows.filter((row) => result.rows.length && row.date > result.rows.at(-1)!.date)]
              : mergeDetailRows(current.rows, result.rows),
            hasMore: keepsEarlier ? current.hasMore : result.has_more,
            snapshotSlot: { ...requestCutoff, forming: result.forming, opening: result.opening },
            liveSlot: replacesData ? undefined : current.liveSlot,
          };
        });
      })
      .catch((reason: unknown) => {
        if (!request.signal.aborted) setError({ message: reason instanceof Error ? reason.message : "盲测图表读取失败", earlier: false });
      })
      .finally(() => {
        if (!request.signal.aborted) setLoading(false);
      });
    return () => request.abort();
  }, [symbol, id, period, initialAttempt, calendarCutoff, dataRevision, cache]);

  useEffect(() => {
    if (!update && !revealed.length) return;
    setHistory((current) => ({
      ...current, rows: upsertRevealedBars(current.rows, revealed),
      // 买卖或跳过可能省略图表增量，同一时点继续使用已确认的形成状态。
      liveSlot: update ? { ...cutoff, forming: update.forming, opening: update.opening } : current.liveSlot,
    }));
  }, [cutoff, revealed, update]);

  useEffect(() => () => {
    earlierRequest.current?.abort();
    earlierRequest.current = null;
  }, [calendarCutoff, cache, initialAttempt]);

  // 形成中的 K 线可能是当前唯一可见的 K 线，仍可向它之前分页。
  const earliest = closedRows[0]?.date ?? slotDate;
  useEffect(() => {
    if (loading || loadingEarlier || error || viewLocked || !earliest || plotWidth <= 0 || earlierRequest.current) return;
    const limit = getDetailHistoryRequestSize({
      hasMore, availableBeforeEnd: range.endIndex + 1, requestedBars: range.requestedBars,
      pendingPanBars: history.pendingPanBars, filling: fillingHistory.current,
    });
    if (limit === 0) {
      fillingHistory.current = false;
      return;
    }

    const request = new AbortController();
    earlierRequest.current = request;
    fillingHistory.current = true;
    setLoadingEarlier(true);
    void fetchReplayBars(symbol, id, period, { before: earliest, ...cutoffRef.current, limit, cache, signal: request.signal })
      .then((result) => {
        if (!request.signal.aborted) {
          setHistory((current) => mergeEarlier(current, result.rows, result.has_more, slotDateRef.current));
        }
      })
      .catch((reason: unknown) => {
        if (!request.signal.aborted) setError({ message: reason instanceof Error ? reason.message : "更早历史读取失败", earlier: true });
      })
      .finally(() => {
        if (earlierRequest.current === request) {
          earlierRequest.current = null;
          setLoadingEarlier(false);
        }
      });
  }, [earliest, error, hasMore, history.pendingPanBars, id, loading, loadingEarlier,
    period, plotWidth, range.endIndex, range.requestedBars, symbol, viewLocked, cache]);

  const setPlotWidth = useCallback((width: number) => {
    setHistory((current) => current.plotWidth === width ? current : { ...current, plotWidth: width, minimumSpacing: 0 });
  }, []);

  const setMinimumSpacing = useCallback((minimum: number) => {
    setHistory((current) => {
      if (minimum <= current.minimumSpacing) return current;
      const viewport = { ...current.viewport, barSpacing: Math.max(current.viewport.barSpacing, minimum) };
      const next = current.pendingZoomDate && current.plotWidth > 0
        ? focusViewport(chartDatesWithOpening(barDates(current.rows), slotDateRef.current),
          viewport, current.pendingZoomDate, current.hasMore, current.plotWidth)
        : { viewport, missingEarlierBars: 0 };
      return {
        ...current, minimumSpacing: minimum, viewport: next.viewport, pendingPanBars: 0,
        pendingZoomDate: next.missingEarlierBars > 0 ? current.pendingZoomDate : null,
      };
    });
  }, []);

  const zoom = useCallback((direction: ZoomDirection, focusDate?: string | null) => {
    if (loading) return;
    setHistory((current) => {
      if (current.viewLocked || current.plotWidth <= 0) return current;
      const dates = chartDatesWithOpening(barDates(current.rows), slotDateRef.current);
      if (!dates.length) return current;
      const range = resolveViewport(dates, current.viewport, current.plotWidth);
      const focus = focusDate ?? dates[Math.floor((range.startIndex + range.endIndex) / 2)];
      const minSpacing = Math.max(current.minimumSpacing, current.hasMore ? 0 : current.plotWidth / dates.length);
      const scaled = zoomViewport(current.viewport, direction, minSpacing);
      if (scaled.barSpacing === current.viewport.barSpacing) return current;
      const next = focusViewport(dates, scaled, focus, current.hasMore, current.plotWidth);
      return {
        ...current, viewport: next.viewport, pendingPanBars: 0,
        pendingZoomDate: next.missingEarlierBars > 0 ? focus : null,
      };
    });
  }, [loading]);

  const pan = useCallback((shift: number) => {
    if (loading || shift === 0) return;
    setHistory((current) => {
      if (current.viewLocked || current.plotWidth <= 0) return current;
      const dates = chartDatesWithOpening(barDates(current.rows), slotDateRef.current);
      const next = panViewport(dates, current.viewport, shift - current.pendingPanBars, current.hasMore, current.plotWidth);
      return { ...current, viewport: next.viewport, pendingPanBars: next.missingEarlierBars, pendingZoomDate: null };
    });
  }, [loading]);

  const frame = useCallback((start: string, end: string) => {
    if (loading) return;
    setHistory((current) => current.viewLocked ? current : {
      ...current, viewport: frameViewport(chartDatesWithOpening(barDates(current.rows), slotDateRef.current),
        current.viewport, start, end, current.plotWidth),
      pendingPanBars: 0, pendingZoomDate: null,
    });
  }, [loading]);

  const returnToCurrent = useCallback(() => {
    setHistory((current) => current.viewLocked ? current : {
      ...current, viewport: { ...current.viewport, endDate: null }, pendingPanBars: 0, pendingZoomDate: null,
    });
  }, []);

  const toggleViewLock = useCallback(() => {
    setHistory((current) => {
      if (current.viewLocked) return { ...current, viewLocked: false };
      if (current.plotWidth <= 0) return current;
      const dates = chartDatesWithOpening(barDates(current.rows), slotDateRef.current);
      if (!dates.length) return current;
      const range = resolveViewport(dates, current.viewport, current.plotWidth);
      return {
        ...current, viewLocked: true,
        viewport: { endDate: dates[range.endIndex], barSpacing: Math.max(current.viewport.barSpacing, current.plotWidth / range.visibleBars) },
        pendingPanBars: 0, pendingZoomDate: null,
      };
    });
  }, []);

  return {
    rows, dates, closedRows, lastClosedDate, forming, opening, cutoff, range, viewport, plotWidth, setPlotWidth, setMinimumSpacing,
    hasInitialPage: snapshotSlot !== undefined && loadedDataRevision.current === dataRevision,
    loading, loadingEarlier, viewLocked, toggleViewLock,
    error: error?.message ?? null,
    retry: () => {
      if (error?.earlier) setError(null);
      else setInitialAttempt((attempt) => attempt + 1);
    },
    canZoomIn: !loading && !viewLocked && plotWidth > 0 && dates.length > 0 && viewport.barSpacing < MAX_BAR_SPACING,
    canZoomOut: !loading && !viewLocked && plotWidth > 0 && dates.length > 0
      && viewport.barSpacing > Math.max(minimumSpacing, hasMore ? 0 : plotWidth / chartDates.length),
    atCurrent: range.endIndex === chartDates.length - 1,
    returnToCurrent, zoom, pan, frame,
  };
}
