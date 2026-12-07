import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  DetailRequestError,
  fetchDailyDetail,
  fetchIntradayDetail,
  type DailyBar,
  type DailyDetailQuery,
  type DailyQuote,
  type IntradayBar,
} from "../../app/detailApi";
import { canonicalDetailSymbol } from "../../app/detailNavigation";
import { DEFAULT_SUB_CHARTS } from "./ChartTools";
import {
  initialPanelEndDate, isCalendarBarPeriod, isDetailLinePeriod, periodLabel,
  type DetailCandlePeriod, type DetailChartPeriod, type DetailDataRevisions,
} from "./chartPanelState";
import { DETAIL_INITIAL_PAGE_SIZE, getDetailHistoryRequestSize, isSameDetailSource, mergeDetailRows } from "./detailLoading";
import { createDetailPeriodCache, DETAIL_CACHED_BAR_LIMIT } from "./detailPeriodCache";
import { detailSignalBucket } from "./detailSignals";
import { useMovingAverages } from "./useMovingAverages";
import type { DrawingHistoryLoader } from "./drawingDates";
import {
  DEFAULT_BAR_SPACING,
  MAX_BAR_SPACING,
  frameViewport,
  focusViewport,
  panViewport,
  resolveViewport,
  zoomViewport,
  type ChartViewport,
  type ZoomDirection,
} from "./chartViewport";

type DetailPanelBar = DailyBar & { session_date?: string };

type DetailHistory = {
  symbol?: string;
  period: DetailChartPeriod;
  requestKey?: string;
  name: string | null;
  latestQuote: DailyQuote | null;
  quoteRevision?: number;
  rows: DetailPanelBar[];
  viewport: ChartViewport;
  pendingPanBars: number;
  pendingZoomDate: string | null;
  hasMore: boolean;
  snapshotVersion: string | null;
  totalCount: number;
};

function intradayBarAsDailyBar(row: IntradayBar): DetailPanelBar {
  return {
    date: row.timestamp,
    session_date: row.session_date,
    open: row.open,
    high: row.high,
    low: row.low,
    close: row.close,
    volume_shares: row.volume * 100,
    volume_ma5_shares: row.volume_ma5 == null ? null : row.volume_ma5 * 100,
    volume_ma10_shares: row.volume_ma10 == null ? null : row.volume_ma10 * 100,
    amount_cny: row.amount,
    macd_dif: row.macd_dif,
    macd_dea: row.macd_dea,
    macd_hist: row.macd_hist,
    rsi_6: row.rsi_6,
    rsi_14: row.rsi_14,
    rsi_24: row.rsi_24,
    kdj_k: row.kdj_k,
    kdj_d: row.kdj_d,
    kdj_j: row.kdj_j,
  };
}

export { periodLabel } from "./chartPanelState";

async function fetchPanelHistory(symbol: string, period: DetailCandlePeriod, query: DailyDetailQuery) {
  const calendar = isCalendarBarPeriod(period);
  const result = calendar ? await fetchDailyDetail(symbol, { ...query, period })
    : await fetchIntradayDetail(symbol, period, {
      limit: query.limit,
      before: query.before,
      sourceVersion: query.snapshotVersion,
      signal: query.signal,
    });
  const calendarResponse = !("interval" in result);
  if (canonicalDetailSymbol(symbol) !== result.symbol || calendarResponse !== calendar
    || (!calendarResponse && result.interval !== period)) {
    throw new Error(`${periodLabel(period)}响应与当前标的或周期不匹配`);
  }
  const snapshotVersion = calendarResponse ? result.snapshot_version : result.source_version;
  if (typeof snapshotVersion !== "string" || !snapshotVersion.trim()) {
    throw new Error(`${periodLabel(period)}响应缺少有效数据版本`);
  }
  if (query.snapshotVersion !== undefined && snapshotVersion !== query.snapshotVersion) {
    throw new DetailRequestError(`${periodLabel(period)}数据已更新，请重新加载`, 409);
  }
  return {
    name: result.name,
    quote: calendarResponse && period === "daily" ? result.quote ?? null : null,
    rows: calendarResponse ? result.rows : result.rows.map(intradayBarAsDailyBar),
    hasMore: result.has_more,
    snapshotVersion,
    totalCount: result.total_count,
  };
}

type DetailHistoryPage = Awaited<ReturnType<typeof fetchPanelHistory>>;

function cacheableHistory(history: DetailHistory, snapshotVersion: string): DetailHistoryPage {
  const trimmed = history.rows.length > DETAIL_CACHED_BAR_LIMIT;
  return {
    name: history.name,
    quote: history.period === "daily" ? history.latestQuote : null,
    rows: trimmed ? history.rows.slice(-DETAIL_CACHED_BAR_LIMIT) : history.rows,
    hasMore: trimmed || history.hasMore,
    snapshotVersion,
    totalCount: history.totalCount,
  };
}

function initialHistory(period: DetailChartPeriod): DetailHistory {
  return {
    period,
    name: null,
    latestQuote: null,
    rows: [],
    viewport: { barSpacing: DEFAULT_BAR_SPACING, endDate: null },
    pendingPanBars: 0,
    pendingZoomDate: null,
    hasMore: false,
    snapshotVersion: null,
    totalCount: 0,
  };
}

type DetailChartPanelOptions = {
  symbol?: string;
  initialPeriod?: DetailChartPeriod;
  initialAnchor?: string;
  includeSummary?: boolean;
  dataRevisions?: DetailDataRevisions;
};

export function useDetailChartPanel({
  symbol, initialPeriod = "daily", initialAnchor, includeSummary = false, dataRevisions = {},
}: DetailChartPanelOptions) {
  const initialAnchorRef = useRef(initialAnchor);
  const [history, setHistory] = useState(() => initialHistory(initialPeriod));
  const [activePeriod, setActivePeriod] = useState(initialPeriod);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [summaryRetry, setSummaryRetry] = useState(0);
  const [reloadKeys, setReloadKeys] = useState<DetailDataRevisions>({});
  const [sourceStale, setSourceStale] = useState(false);
  const [viewLocked, setViewLocked] = useState(false);
  const [crosshairEnabled, setCrosshairEnabled] = useState(false);
  const [infoDate, setInfoDate] = useState<string | null>(null);
  const cursorDateRef = useRef<string | null>(null);
  const [activeSubCharts, setActiveSubCharts] = useState(DEFAULT_SUB_CHARTS);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [plotWidth, setPlotWidth] = useState(0);
  const [minimumBarSpacing, setMinimumBarSpacing] = useState(0);
  const historyRequest = useRef<AbortController | null>(null);
  const historyRef = useRef(history);
  const [periodCache] = useState(createDetailPeriodCache<DetailCandlePeriod, DetailHistoryPage>);
  const fillingHistoryRef = useRef(false);
  const interactionRef = useRef({ plotWidth, viewLocked, loading, minimumBarSpacing, crosshairEnabled });
  interactionRef.current = { plotWidth, viewLocked, loading, minimumBarSpacing, crosshairEnabled };
  const { rows, viewport } = history;
  const candlePeriod = isDetailLinePeriod(activePeriod) ? undefined : activePeriod;
  const dailyRevision = dataRevisions.daily ?? 0;
  const periodRevision = dataRevisions[activePeriod] ?? 0;
  const reloadKey = reloadKeys[activePeriod] ?? 0;
  const requestKey = JSON.stringify([symbol, activePeriod, periodRevision, reloadKey, initialAnchor ?? null]);
  const isCurrentHistory = history.requestKey === requestKey;
  const dates = useMemo(() => rows.map((row) => row.date), [rows]);
  const datesRef = useRef({ rows, dates });
  datesRef.current = { rows, dates };
  const dateIndexes = useMemo(() => new Map(dates.map((date, index) => [date, index])), [dates]);
  const range = useMemo(() => resolveViewport(dates, viewport, plotWidth), [dates, viewport, plotWidth]);
  const movingAverages = useMovingAverages(
    isCurrentHistory ? symbol : undefined,
    rows,
    history.snapshotVersion ?? undefined,
    undefined,
    candlePeriod,
    undefined,
    requestKey,
  );
  const snapshotStale = sourceStale || movingAverages.stale;
  const pointedIndex = infoDate ? dateIndexes.get(infoDate) ?? -1 : -1;
  const infoIndex = pointedIndex >= range.startIndex && pointedIndex <= range.endIndex ? pointedIndex : range.endIndex;
  const currentInfoDate = dates[infoIndex];
  const previousInfoDate = dates[infoIndex - 1] ?? movingAverages.previousDate;
  const currentQuote = history.symbol === symbol && history.quoteRevision === dailyRevision ? history.latestQuote : null;
  const needsSummary = Boolean(includeSummary && symbol && isCurrentHistory && !loading && !currentQuote
    && (activePeriod !== "daily" || (!error && rows.length > 0)));
  const updateHistory = useCallback((change: DetailHistory | ((current: DetailHistory) => DetailHistory)) => {
    const next = typeof change === "function" ? change(historyRef.current) : change;
    historyRef.current = next;
    setHistory(next);
  }, []);

  const reloadDetail = useCallback(() => {
    if (candlePeriod) periodCache.invalidate(candlePeriod, requestKey);
    setReloadKeys((current) => ({ ...current, [activePeriod]: (current[activePeriod] ?? 0) + 1 }));
  }, [activePeriod, candlePeriod, periodCache, requestKey]);
  const retrySummary = useCallback(() => setSummaryRetry((current) => current + 1), []);
  const changePeriod = useCallback((next: DetailChartPeriod) => {
    if (next === activePeriod) return;
    initialAnchorRef.current = undefined;
    historyRequest.current?.abort();
    historyRequest.current = null;
    setHistoryLoading(false);
    setHistoryError(null);
    setSourceStale(false);
    setError(null);
    setActivePeriod(next);
  }, [activePeriod]);
  const loadDrawingHistory = useCallback<DrawingHistoryLoader>(async (targetSymbol, query) => {
    if (!candlePeriod) return { rows: [], has_more: false };
    const result = await fetchPanelHistory(targetSymbol, candlePeriod, {
      limit: query.limit,
      before: query.before,
      snapshotVersion: history.snapshotVersion ?? undefined,
      signal: query.signal,
    });
    return { rows: result.rows, has_more: result.hasMore };
  }, [candlePeriod, history.snapshotVersion]);
  const currentDates = useCallback((current: DetailHistory) => current.rows === datesRef.current.rows
    ? datesRef.current.dates : current.rows.map((row) => row.date), []);

  useLayoutEffect(() => {
    historyRequest.current?.abort();
    historyRequest.current = null;
    fillingHistoryRef.current = false;
    const previous = historyRef.current;
    const preserveSummary = previous.symbol === symbol;
    const emptyHistory = {
      ...initialHistory(activePeriod),
      symbol,
      requestKey,
      name: preserveSummary ? previous.name : null,
      latestQuote: preserveSummary ? previous.latestQuote : null,
      quoteRevision: preserveSummary ? previous.quoteRevision : undefined,
    };
    setHistoryLoading(false);
    setHistoryError(null);
    setSummaryError(null);
    setSourceStale(false);
    setViewLocked(false);
    setCrosshairEnabled(false);
    setInfoDate(null);
    cursorDateRef.current = null;
    setMinimumBarSpacing(0);
    setActiveSubCharts(DEFAULT_SUB_CHARTS);
    setError(null);
    if (!symbol || !candlePeriod) {
      updateHistory(emptyHistory);
      setLoading(false);
      return;
    }
    const applyPage = ({ name, quote, ...page }: DetailHistoryPage) => {
      const anchor = initialAnchorRef.current;
      const period = candlePeriod === "weekly" || candlePeriod === "monthly" ? candlePeriod : undefined;
      const anchorBucket = anchor && period ? detailSignalBucket(anchor, period) : undefined;
      const endDate = anchorBucket
        ? page.rows.find((row) => detailSignalBucket(row.date, period) === anchorBucket)?.date ?? null
        : initialPanelEndDate(page.rows, anchor);
      initialAnchorRef.current = undefined;
      updateHistory({
        ...emptyHistory,
        ...page,
        name: name ?? emptyHistory.name,
        latestQuote: candlePeriod === "daily" ? quote : emptyHistory.latestQuote,
        quoteRevision: candlePeriod === "daily" ? periodRevision : emptyHistory.quoteRevision,
        viewport: { barSpacing: DEFAULT_BAR_SPACING, endDate },
      });
    };
    const cached = periodCache.read(candlePeriod, requestKey);
    if (cached) {
      applyPage(cached);
      setLoading(false);
      return;
    }
    updateHistory(emptyHistory);
    const controller = new AbortController();
    historyRequest.current = controller;
    setLoading(true);
    const around = isCalendarBarPeriod(candlePeriod) ? initialAnchorRef.current : undefined;
    const limit = around ? 1000
      : isCalendarBarPeriod(candlePeriod) ? DETAIL_INITIAL_PAGE_SIZE : candlePeriod === "1min" ? 600 : 400;
    void fetchPanelHistory(symbol, candlePeriod, {
      limit, around, signal: controller.signal,
    })
      .then((result) => {
        if (controller.signal.aborted) return;
        periodCache.write(candlePeriod, requestKey, result);
        applyPage(result);
      })
      .catch((caught) => {
        if (!controller.signal.aborted) {
          setError(caught instanceof Error ? caught.message : `${periodLabel(activePeriod)}加载失败`);
        }
      })
      .finally(() => {
        if (historyRequest.current === controller) {
          historyRequest.current = null;
          if (!controller.signal.aborted) setLoading(false);
        }
      });
    return () => {
      controller.abort();
      historyRequest.current?.abort();
      historyRequest.current = null;
    };
  }, [activePeriod, candlePeriod, symbol, requestKey, periodRevision, periodCache, updateHistory]);

  useEffect(() => {
    if (!symbol || !needsSummary) return;
    const snapshotVersion = activePeriod === "daily" ? history.snapshotVersion : null;
    if (activePeriod === "daily" && (snapshotStale || !snapshotVersion
      || !isSameDetailSource({ symbol, snapshotVersion }, historyRef.current))) return;
    const controller = new AbortController();
    setSummaryError(null);
    // 日线摘要可独立补查，也适用于主图切到分钟线或关闭后由分钟图接续的情况。
    void fetchPanelHistory(symbol, "daily", { limit: 30, snapshotVersion: snapshotVersion ?? undefined, signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (!result.quote) throw new Error("最新日线未返回摘要数据");
        updateHistory((current) => {
          if (current.requestKey !== requestKey || (snapshotVersion && current.snapshotVersion !== snapshotVersion)) {
            return current;
          }
          const updated = { ...current, name: result.name ?? current.name, latestQuote: result.quote, quoteRevision: dailyRevision };
          if (activePeriod === "daily" && snapshotVersion) {
            periodCache.write("daily", requestKey, cacheableHistory(updated, snapshotVersion));
          }
          return updated;
        });
      })
      .catch((caught) => {
        if (!controller.signal.aborted) {
          if (caught instanceof DetailRequestError && caught.status === 409) setSourceStale(true);
          setSummaryError(caught instanceof Error ? caught.message : "摘要加载失败");
        }
      });
    return () => controller.abort();
  }, [activePeriod, symbol, needsSummary, summaryRetry, history.snapshotVersion, snapshotStale,
    periodCache, updateHistory, requestKey, dailyRevision]);

  useEffect(() => {
    if (historyRef.current !== history) return;
    if (snapshotStale) {
      if (candlePeriod) periodCache.invalidate(candlePeriod, requestKey);
      historyRequest.current?.abort();
      historyRequest.current = null;
      setHistoryLoading(false);
      return;
    }
    if (!symbol || !candlePeriod || !isCurrentHistory || loading || viewLocked || historyError
      || !Number.isFinite(plotWidth) || plotWidth <= 0 || rows.length === 0 || !history.snapshotVersion || historyRequest.current) return;
    const limit = getDetailHistoryRequestSize({
      hasMore: history.hasMore,
      availableBeforeEnd: range.endIndex + 1,
      requestedBars: range.requestedBars,
      pendingPanBars: history.pendingPanBars,
      filling: fillingHistoryRef.current,
    });
    if (limit === 0) {
      fillingHistoryRef.current = false;
      return;
    }
    const requestedSource = { symbol, snapshotVersion: history.snapshotVersion };
    const before = rows[0].date;
    const controller = new AbortController();
    historyRequest.current = controller;
    fillingHistoryRef.current = true;
    setHistoryLoading(true);
    void fetchPanelHistory(symbol, candlePeriod, { limit, before, snapshotVersion: history.snapshotVersion, signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        updateHistory((current) => {
          if (current.requestKey !== requestKey || !isSameDetailSource(requestedSource, current)) return current;
          const mergedRows = mergeDetailRows(current.rows, result.rows);
          const mergedDates = mergedRows.map((row) => row.date);
          const hasMore = result.hasMore && mergedRows.length > current.rows.length;
          const currentWidth = interactionRef.current.plotWidth;
          const next = current.pendingZoomDate
            ? focusViewport(mergedDates, current.viewport, current.pendingZoomDate, hasMore, currentWidth)
            : current.pendingPanBars > 0
              ? panViewport(mergedDates, current.viewport, -current.pendingPanBars, hasMore, currentWidth)
              : { viewport: current.viewport, missingEarlierBars: 0 };
          const nextRange = resolveViewport(mergedDates, next.viewport, currentWidth);
          // 缩小目标超出完整历史时，只在确认源头耗尽的这一刻夹到全部历史。
          const nextViewport = !current.pendingZoomDate && current.hasMore && !hasMore
            && nextRange.requestedBars > nextRange.endIndex + 1
            ? { ...next.viewport, barSpacing: currentWidth / (nextRange.endIndex + 1) }
            : next.viewport;
          const updated = {
            ...current,
            rows: mergedRows,
            viewport: nextViewport,
            pendingPanBars: current.pendingZoomDate ? 0 : next.missingEarlierBars,
            pendingZoomDate: current.pendingZoomDate && next.missingEarlierBars > 0 ? current.pendingZoomDate : null,
            hasMore,
          };
          periodCache.write(candlePeriod, requestKey, cacheableHistory(updated, requestedSource.snapshotVersion));
          return updated;
        });
      })
      .catch((caught) => {
        if (!controller.signal.aborted) {
          if (caught instanceof DetailRequestError && caught.status === 409) setSourceStale(true);
          setHistoryError(caught instanceof Error ? caught.message : "更早历史加载失败");
        }
      })
      .finally(() => {
        if (historyRequest.current === controller) {
          historyRequest.current = null;
          if (!controller.signal.aborted) setHistoryLoading(false);
        }
      });
    // 视口变化只更新最终目标，同一快照的在途前缀返回后继续判断缺口。
  }, [candlePeriod, history, isCurrentHistory, range, historyError, historyLoading, loading, plotWidth, snapshotStale,
    symbol, viewLocked, periodCache, requestKey, updateHistory]);

  const zoom = useCallback((direction: ZoomDirection, focusDate?: string | null) => {
    const { viewLocked, loading, plotWidth, minimumBarSpacing, crosshairEnabled } = interactionRef.current;
    if (viewLocked || loading || plotWidth <= 0 || historyRef.current.rows.length === 0) return;
    if (direction === "in" && historyRef.current.viewport.barSpacing >= MAX_BAR_SPACING) return;
    updateHistory((current) => {
      const dates = currentDates(current);
      const currentRange = resolveViewport(dates, current.viewport, plotWidth);
      const focus = focusDate ?? (crosshairEnabled ? cursorDateRef.current : null)
        ?? dates[Math.floor((currentRange.startIndex + currentRange.endIndex) / 2)];
      const minSpacing = Math.max(
        minimumBarSpacing,
        current.hasMore ? 0 : plotWidth / dates.length,
      );
      const scaled = zoomViewport(current.viewport, direction, minSpacing);
      if (scaled === current.viewport) return current;
      const next = focusViewport(dates, scaled,
        focus, current.hasMore, plotWidth);
      return {
        ...current,
        viewport: next.viewport,
        pendingPanBars: 0,
        pendingZoomDate: next.missingEarlierBars > 0 ? focus : null,
      };
    });
  }, [currentDates, updateHistory]);

  const frameRange = useCallback((startDate: string, endDate: string) => {
    const { viewLocked, loading, plotWidth } = interactionRef.current;
    if (viewLocked || loading || plotWidth <= 0) return;
    updateHistory((current) => ({
      ...current,
      viewport: frameViewport(currentDates(current), current.viewport, startDate, endDate, plotWidth),
      pendingPanBars: 0,
      pendingZoomDate: null,
    }));
  }, [currentDates, updateHistory]);

  const changeCrosshairEnabled = useCallback((enabled: boolean) => {
    if (!enabled) cursorDateRef.current = null;
    setCrosshairEnabled(enabled);
  }, []);

  const changeFocusDate = useCallback((date: string | null) => {
    cursorDateRef.current = date;
  }, []);

  const changePlotWidth = useCallback((width: number) => {
    if (width === interactionRef.current.plotWidth) return;
    setPlotWidth(width);
  }, []);

  const pan = useCallback((shiftBars: number) => {
    const { viewLocked, loading, plotWidth } = interactionRef.current;
    if (viewLocked || loading || plotWidth <= 0 || historyRef.current.rows.length === 0 || shiftBars === 0) return;
    updateHistory((current) => {
      const next = panViewport(
        currentDates(current),
        current.viewport,
        shiftBars - current.pendingPanBars,
        current.hasMore,
        plotWidth,
      );
      return { ...current, viewport: next.viewport, pendingPanBars: next.missingEarlierBars, pendingZoomDate: null };
    });
  }, [currentDates, updateHistory]);

  const toggleViewLock = useCallback(() => {
    const { plotWidth, viewLocked } = interactionRef.current;
    updateHistory((current) => {
      const currentRange = resolveViewport(currentDates(current), current.viewport, plotWidth);
      const barSpacing = !viewLocked && currentRange.visibleBars > 0
        && currentRange.requestedBars > currentRange.visibleBars
        ? Math.max(current.viewport.barSpacing, plotWidth / currentRange.visibleBars)
        : current.viewport.barSpacing;
      return {
        ...current,
        viewport: { ...current.viewport, barSpacing },
        pendingPanBars: 0,
        pendingZoomDate: null,
      };
    });
    setViewLocked((current) => !current);
  }, [currentDates, updateHistory]);

  const chartState = loading || !isCurrentHistory ? `正在加载${periodLabel(activePeriod)}…`
    : error ?? (rows.length === 0 ? `暂无${periodLabel(activePeriod)}数据` : null);
  const summaryStatus = needsSummary ? summaryError ?? "正在补充摘要…"
    : activePeriod === "daily" ? chartState : null;

  return {
    activePeriod, changePeriod, history, isCurrentHistory, rows, dates, viewport, range, error, chartState, loading,
    movingAverages, currentInfoDate, previousInfoDate, summaryStatus, summaryError, needsSummary, currentQuote, candlePeriod,
    retrySummary,
    snapshotStale, historyLoading, historyError, retryHistory: () => setHistoryError(null),
    reloadDetail, reloadKey, plotWidth, minimumBarSpacing, viewLocked, crosshairEnabled, activeSubCharts,
    setActiveSubCharts, setInfoDate, changeCrosshairEnabled, changeFocusDate, changePlotWidth, changeMinimumSpacing: setMinimumBarSpacing,
    frameRange, pan, zoom, toggleViewLock,
    loadDrawingHistory, periodRevision,
  };
}
