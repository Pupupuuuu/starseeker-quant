import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import AppSidebar from "../components/AppSidebar";
import GlobalMarketBar from "../components/GlobalMarketBar";
import MarketPage from "../pages/MarketPage";
import SectionPlaceholder from "../pages/SectionPlaceholder";
import WatchlistPage from "../pages/WatchlistPage";
import { DEFAULT_DETAIL_CHART_LAYOUT, type DetailChartLayoutState } from "../components/detail/chartLayoutTree";
import { DETAIL_PERIOD_ORDER, type DetailChartPeriod, type DetailDataRevisions } from "../components/detail/chartPanelState";
import { ReplayControls } from "../components/replay/ReplayControls";
import { useReplaySession } from "../components/replay/useReplaySession";
import { DataImportContext, useDataImport } from "../components/useDataImport";
import { appSections, type SectionId } from "./sections";
import { isSupplementJob, type DataImportJob } from "./dataImportApi";
import { canonicalDetailSymbol, type DetailContext, type DetailDirection } from "./detailNavigation";
import { addToWatchlist, deleteFromWatchlist, fetchWatchlist, type WatchlistItem } from "./watchlistApi";
import { createWatchlistDetailSource } from "./watchlistNavigation";
import type { TrainingNote } from "./trainingAccountApi";
import {
  closeDetailSession,
  createNavigationHistory,
  currentPage,
  moveHistory,
  pushDetail,
  pushSection,
  pushTrainingReplay,
  type TrainingReplayTarget,
} from "./navigationHistory";

const StockDetailPage = lazy(() => import("../pages/StockDetailPage"));
const StockReplayPage = lazy(() => import("../pages/StockReplayPage"));
const BlindReplayPage = lazy(() => import("../pages/BlindReplayPage"));
const SelectionPage = lazy(() => import("../pages/SelectionPage"));

function bumpDataRevisions(revisions: DetailDataRevisions, periods: readonly DetailChartPeriod[]): DetailDataRevisions {
  const next = { ...revisions };
  const affected = new Set(periods);
  if (affected.has("1min")) {
    affected.add("time-sharing");
    affected.add("multi-day");
  }
  for (const period of affected) next[period] = (next[period] ?? 0) + 1;
  return next;
}

function ReplayEntryDialog({ symbol, name, onEnter, onDismiss }: {
  symbol: string;
  name?: string;
  onEnter: () => void;
  onDismiss: () => void;
}) {
  const replay = useReplaySession(symbol);

  useEffect(() => { replay.open(); }, [replay.open]);

  return <ReplayControls replay={replay} name={name} dialog={null} onDialogChange={() => {}}
    entryOnly onSessionEnter={onEnter} onDismiss={onDismiss} />;
}

export default function App() {
  const [history, setHistory] = useState(() => createNavigationHistory(
    window.location.protocol === "starseeker:" ? "market" : "overview",
  ));
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [marketVisited, setMarketVisited] = useState(() => currentPage(history).sectionId === "market");
  const [selectionVisited, setSelectionVisited] = useState(() => currentPage(history).sectionId === "selection");
  const [blindReplayVisited, setBlindReplayVisited] = useState(() => currentPage(history).sectionId === "blindReplay");
  const [marketLibraryRevision, setMarketLibraryRevision] = useState(0);
  const [dataRevisions, setDataRevisions] = useState<DetailDataRevisions>({});
  const [symbolRevisions, setSymbolRevisions] = useState<Partial<Record<string, DetailDataRevisions>>>({});
  const [blindDataRevision, setBlindDataRevision] = useState(0);
  const [detailSidebarOpen, setDetailSidebarOpen] = useState(false);
  const [detailLayout, setDetailLayout] = useState<{ sessionId: number; layout: DetailChartLayoutState } | null>(null);
  const [replayEntryId, setReplayEntryId] = useState<number | null>(null);
  const [replayDialogEntryId, setReplayDialogEntryId] = useState<number | null>(null);
  const [hiddenDrawingViews, setHiddenDrawingViews] = useState(() => new Set<string>());
  const [navigationLoading, setNavigationLoading] = useState(false);
  const [navigationError, setNavigationError] = useState<string | null>(null);
  const [watchlist, setWatchlist] = useState<WatchlistItem[]>([]);
  const [watchlistLoading, setWatchlistLoading] = useState(true);
  const [watchlistError, setWatchlistError] = useState<string | null>(null);
  const [watchlistRefresh, setWatchlistRefresh] = useState(0);
  const [watchlistPendingSymbols, setWatchlistPendingSymbols] = useState<ReadonlySet<string>>(() => new Set());
  const watchlistWriteSymbols = useRef(new Set<string>());
  const watchlistItemsRef = useRef(watchlist);
  watchlistItemsRef.current = watchlist;
  const watchlistRead = useRef<AbortController | null>(null);
  const navigationRequest = useRef<AbortController | null>(null);
  const navigationVersion = useRef(0);
  const navigationPending = useRef(false);
  const lastWheelTime = useRef<number | null>(null);
  const entry = currentPage(history);
  const detailContext = entry.detail;
  const detailSymbol = canonicalDetailSymbol(detailContext?.symbol);
  const replayOpen = Boolean(detailContext && replayEntryId === entry.id);
  const replayDialogOpen = Boolean(detailContext && replayDialogEntryId === entry.id && !replayOpen);
  const activeSection = appSections.find((section) => section.id === entry.sectionId);
  const watchlistActive = entry.sectionId === "watchlist" && !detailContext;
  const blindReplayActive = entry.sectionId === "blindReplay" && !detailContext;
  const selectionActive = entry.sectionId === "selection" && !detailContext;
  const trainingReplayTarget = entry.detail === null ? entry.replayTarget : undefined;
  const marketRevision = dataRevisions.daily ?? 0;
  const watchlistSymbols = useMemo(() => new Set(watchlist.map(({ symbol }) => symbol)), [watchlist]);
  const toggleSidebar = useCallback(() => setSidebarHidden((hidden) => !hidden), []);
  const refreshImportedData = useCallback((job: DataImportJob) => {
    if (isSupplementJob(job)) {
      const periods = job.results.filter(({ status }) => status === "completed")
        .flatMap(({ period, refreshed_periods }) => [period, ...(refreshed_periods ?? [])]);
      if (periods.length === 0) return;
      const symbol = canonicalDetailSymbol(job.symbol ?? undefined);
      if (symbol) {
        setSymbolRevisions((current) => ({ ...current, [symbol]: bumpDataRevisions(current[symbol] ?? {}, periods) }));
      } else {
        setDataRevisions((current) => bumpDataRevisions(current, periods));
      }
    } else if (job.status === "completed") {
      setDataRevisions((current) => bumpDataRevisions(
        current, job.period === "daily" ? DETAIL_PERIOD_ORDER : [job.period, ...(job.refreshed_periods ?? [])],
      ));
    } else {
      return;
    }
    setBlindDataRevision((current) => current + 1);
  }, []);
  const importer = useDataImport(refreshImportedData);
  const currentSymbolRevisions = detailSymbol ? symbolRevisions[detailSymbol] : undefined;
  const detailRevisions = useMemo(() => {
    if (!currentSymbolRevisions) return dataRevisions;
    const revisions = { ...dataRevisions };
    for (const period of DETAIL_PERIOD_ORDER) {
      revisions[period] = (dataRevisions[period] ?? 0) + (currentSymbolRevisions[period] ?? 0);
    }
    return revisions;
  }, [currentSymbolRevisions, dataRevisions]);

  useEffect(() => {
    let controller: AbortController | undefined;
    const refresh = () => {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      watchlistRead.current = request;
      setWatchlistLoading(true);
      setWatchlistError(null);
      void fetchWatchlist(request.signal).then((items) => {
        if (request.signal.aborted) return;
        setWatchlist(items);
      }).catch((error: unknown) => {
        if (!request.signal.aborted) setWatchlistError(error instanceof Error ? error.message : "读取自选失败");
      }).finally(() => {
        if (!request.signal.aborted) setWatchlistLoading(false);
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      controller?.abort();
      if (watchlistRead.current === controller) watchlistRead.current = null;
      window.removeEventListener("focus", refresh);
    };
  }, [watchlistActive, watchlistRefresh]);

  const setWatchlistMembership = useCallback(async (item: WatchlistItem, include: boolean) => {
    const pending = watchlistWriteSymbols.current;
    if (pending.has(item.symbol)) return;
    pending.add(item.symbol);
    setWatchlistPendingSymbols(new Set(pending));
    try {
      const saved = include ? await addToWatchlist(item) : null;
      if (!include) await deleteFromWatchlist(item.symbol);
      // 写入成功后丢弃此前发出的读取，避免旧列表把删除的标的加回来。
      watchlistRead.current?.abort();
      setWatchlist((current) => {
        if (!saved) return current.filter(({ symbol }) => symbol !== item.symbol);
        return current.some(({ symbol }) => symbol === saved.symbol)
          ? current.map((entry) => entry.symbol === saved.symbol ? saved : entry)
          : [...current, saved];
      });
      setWatchlistRefresh((current) => current + 1);
    } finally {
      pending.delete(item.symbol);
      setWatchlistPendingSymbols(new Set(pending));
    }
  }, []);

  const drawingViewKey = (symbol: string, panelId: number, period: string) => `${symbol}:${panelId}:${period}`;
  const isDrawingViewHidden = (symbol: string, panelId: number, period: string) => (
    hiddenDrawingViews.has(drawingViewKey(symbol, panelId, period))
  );
  const changeDrawingViewHidden = (symbol: string, panelId: number, period: string, hidden: boolean) => {
    setHiddenDrawingViews((current) => {
      const key = drawingViewKey(symbol, panelId, period);
      if (current.has(key) === hidden) return current;
      const next = new Set(current);
      if (hidden) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const cancelNavigation = useCallback(() => {
    navigationVersion.current += 1;
    navigationRequest.current?.abort();
    navigationRequest.current = null;
    navigationPending.current = false;
    setNavigationLoading(false);
    setNavigationError(null);
    setReplayEntryId(null);
    setReplayDialogEntryId(null);
  }, []);

  const changeMarketLibrary = () => {
    cancelNavigation();
    lastWheelTime.current = null;
    setHistory((current) => pushSection(createNavigationHistory(), currentPage(current).sectionId));
    setMarketLibraryRevision((current) => current + 1);
    setDetailLayout(null);
    importer.refreshMarketLibrary();
  };

  const openDetail = useCallback((context: DetailContext) => {
    cancelNavigation();
    lastWheelTime.current = null;
    setHistory((current) => pushDetail(current, context));
  }, [cancelNavigation]);

  const openWatchlistDetail = useCallback((context: DetailContext) => {
    openDetail({ ...context, source: createWatchlistDetailSource(() => watchlistItemsRef.current) });
  }, [openDetail]);

  const selectSection = useCallback((sectionId: SectionId) => {
    cancelNavigation();
    lastWheelTime.current = null;
    if (sectionId === "market") setMarketVisited(true);
    if (sectionId === "selection") setSelectionVisited(true);
    if (sectionId === "blindReplay") setBlindReplayVisited(true);
    setHistory((current) => pushSection(current, sectionId));
  }, [cancelNavigation]);

  const openTrainingReplay = useCallback((sessionId: string, note?: TrainingNote, source?: TrainingReplayTarget["source"]) => {
    cancelNavigation();
    setHistory((current) => pushTrainingReplay(current, { sessionId, note, source }));
  }, [cancelNavigation]);

  const goBack = useCallback(() => {
    cancelNavigation();
    lastWheelTime.current = null;
    setHistory((current) => moveHistory(current, -1));
  }, [cancelNavigation]);

  const goForward = useCallback(() => {
    cancelNavigation();
    lastWheelTime.current = null;
    setHistory((current) => moveHistory(current, 1));
  }, [cancelNavigation]);

  const closeDetail = useCallback(() => {
    cancelNavigation();
    lastWheelTime.current = null;
    setHistory(closeDetailSession);
  }, [cancelNavigation]);

  const navigateDetail = useCallback(async (direction: DetailDirection) => {
    const now = performance.now();
    const previous = lastWheelTime.current;
    lastWheelTime.current = now;
    // 连续事件属于同一滚动惯性；忽略的事件也延长当前滚动段。
    if (previous !== null && now - previous < 180) return;
    const context = detailContext;
    if (!context?.source || navigationPending.current) return;
    const controller = new AbortController();
    const version = ++navigationVersion.current;
    navigationRequest.current = controller;
    navigationPending.current = true;
    setNavigationLoading(true);
    setNavigationError(null);
    try {
      const item = await context.source.getAdjacent(context.symbol, direction, controller.signal);
      if (controller.signal.aborted || version !== navigationVersion.current) return;
      if (item && item.symbol !== context.symbol) {
        setHistory((current) => currentPage(current).id === entry.id
          ? pushDetail(current, { ...item, source: context.source }) : current);
      }
    } catch (caught) {
      if (!controller.signal.aborted && version === navigationVersion.current) {
        const reason = caught instanceof Error ? caught.message : String(caught);
        setNavigationError(`切换失败，请再次滚轮重试（${reason}）`);
      }
    } finally {
      if (version === navigationVersion.current) {
        navigationRequest.current = null;
        navigationPending.current = false;
        setNavigationLoading(false);
      }
    }
  }, [detailContext, entry.id]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Backspace" || event.defaultPrevented || event.isComposing || event.repeat
        || event.altKey || event.shiftKey || event.metaKey) return;
      const canNavigate = event.ctrlKey ? history.index < history.entries.length - 1 : history.index > 0;
      if (!canNavigate) return;
      const target = event.target;
      if (target instanceof Element && target.closest(
        'input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])',
      )) return;
      const dialogOpen = [...document.querySelectorAll<HTMLElement>('[role="dialog"], dialog[open]')]
        .some((dialog) => dialog.getClientRects().length > 0 && getComputedStyle(dialog).visibility !== "hidden");
      if (dialogOpen) return;
      event.preventDefault();
      if (event.ctrlKey) goForward();
      else goBack();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [goBack, goForward, history.entries.length, history.index]);

  useEffect(() => () => {
    navigationVersion.current += 1;
    navigationRequest.current?.abort();
  }, []);

  if (!activeSection) {
    return null;
  }

  const workspace = (
    <div className={`app-shell${sidebarHidden ? " is-sidebar-hidden" : ""}`}>
      <AppSidebar
        activeSectionId={entry.sectionId}
        hidden={sidebarHidden}
        onSelect={selectSection}
        onToggle={toggleSidebar}
        onMarketLibraryChange={changeMarketLibrary}
      />
      <div className="workspace">
        <main className="main-content">
          {marketVisited ? (
            <MarketPage key={marketLibraryRevision} active={activeSection.id === "market" && !detailContext}
              onOpenDetail={openDetail} marketRevision={marketRevision}
              watchlistSymbols={watchlistSymbols} watchlistPendingSymbols={watchlistPendingSymbols}
              onSetWatchlist={setWatchlistMembership} />
          ) : null}
          {selectionVisited ? (
            <Suspense fallback={<div className="detail-route-loading">正在打开选股工作台…</div>}>
              <SelectionPage key={marketLibraryRevision} active={selectionActive} onOpenDetail={openDetail} />
            </Suspense>
          ) : null}
          {blindReplayVisited ? (
            <Suspense fallback={blindReplayActive ? <div className="detail-route-loading">正在打开盲测…</div> : null}>
              <BlindReplayPage key={marketLibraryRevision} active={blindReplayActive} entryId={entry.id}
                target={trainingReplayTarget} dataRevision={blindDataRevision}
                onOpenReplay={openTrainingReplay} onReturnToOverview={goBack} />
            </Suspense>
          ) : null}
          {detailContext ? (
            <Suspense fallback={<div className="detail-route-loading">正在打开详情页…</div>}>
              {replayOpen ? (
                <StockReplayPage key={entry.id} symbol={detailContext.symbol} name={detailContext.name}
                  dataRevision={Object.values(detailRevisions).reduce((total, revision) => total + revision, 0)}
                  autoResume onReturnToDetail={() => setReplayEntryId(null)} />
              ) : <StockDetailPage
                key={entry.id}
                symbol={detailContext.symbol}
                name={detailContext.name}
                initialAnchor={detailContext.anchorDate}
                initialPeriod={detailContext.initialPeriod}
                signalRanges={detailContext.signalRanges}
                dataRevisions={detailRevisions}
                sidebarOpen={detailSidebarOpen}
                onToggleSidebar={() => setDetailSidebarOpen((current) => !current)}
                layout={detailLayout?.sessionId === entry.sessionId ? detailLayout.layout : DEFAULT_DETAIL_CHART_LAYOUT}
                onLayoutChange={(layout) => setDetailLayout({ sessionId: entry.sessionId, layout })}
                onNavigate={detailContext.source ? navigateDetail : undefined}
                navigationLoading={navigationLoading}
                navigationError={navigationError}
                onReturnToList={closeDetail}
                onOpenReplay={() => {
                  cancelNavigation();
                  setReplayDialogEntryId(entry.id);
                }}
                drawingsHidden={(panelId, period) => isDrawingViewHidden(detailContext.symbol, panelId, period)}
                onDrawingsHiddenChange={(panelId, period, hidden) => changeDrawingViewHidden(detailContext.symbol, panelId, period, hidden)}
                inWatchlist={watchlistSymbols.has(detailContext.symbol)}
                watchlistPending={watchlistPendingSymbols.has(detailContext.symbol)}
                onSetWatchlist={setWatchlistMembership}
              />}
              {replayDialogOpen ? <ReplayEntryDialog symbol={detailContext.symbol} name={detailContext.name}
                onEnter={() => {
                  setReplayDialogEntryId(null);
                  setReplayEntryId(entry.id);
                }}
                onDismiss={() => setReplayDialogEntryId(null)} /> : null}
            </Suspense>
          ) : watchlistActive ? (
            <WatchlistPage key={marketLibraryRevision} items={watchlist} loading={watchlistLoading}
              error={watchlistError} marketRevision={marketRevision}
              onOpenDetail={openWatchlistDetail} onRetry={() => setWatchlistRefresh((current) => current + 1)} />
          ) : selectionActive || blindReplayActive ? null : activeSection.id !== "market" ? (
            <SectionPlaceholder section={activeSection} />
          ) : null}
        </main>
      </div>
      {!replayOpen && !trainingReplayTarget
        && <GlobalMarketBar key={marketLibraryRevision}
          onSelect={({ symbol, name }) => openDetail({ symbol, name: name ?? undefined })} />}
    </div>
  );
  return <DataImportContext value={importer}>{workspace}</DataImportContext>;
}
