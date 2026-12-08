import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { fetchBlindDrawingCalendar, prefetchReplayBars, replayChartCutoff, type ReplayPeriod, type ReplaySession } from "../../app/replayApi";
import { createReplayResponseCache } from "../../app/replayResponseCache";
import type { TrainingNote } from "../../app/trainingAccountApi";
import { DetailChartPeriodControls } from "../detail/ChartTools";
import DetailChartLayout from "../detail/DetailChartLayout";
import { chartPanels, DEFAULT_DETAIL_CHART_LAYOUT, type DetailChartLayoutState } from "../detail/chartLayoutTree";
import { isCalendarBarPeriod, isDetailLinePeriod, type DetailChartPeriod } from "../detail/chartPanelState";
import type { DrawingDateMapping } from "../detail/useChartDrawings";
import { createBlindDrawingDates } from "./blindDrawingDates";
import ReplayChart from "./ReplayChart";
import ReplayTimeSharingPanel from "./ReplayTimeSharingPanel";

type WorkspaceProps = {
  session: ReplaySession;
  loadVersion: number;
  dataRevision?: number;
  readOnly?: boolean;
  prefetchEnabled?: boolean;
  onPeriodChange: (period: ReplayPeriod) => void;
  onNoteBar?: (period: ReplayPeriod, date: string) => void;
  note?: TrainingNote;
  onClearNote?: () => void;
  statisticsVisible?: boolean;
  onToggleStatistics?: () => void;
};

type PanelView = { period: DetailChartPeriod; multiDayCount?: number };
type PrefetchIntent = { period: ReplayPeriod; timer: number; request?: AbortController; selected: boolean };

const DAILY_ONLY: ReplayPeriod[] = ["daily"];
const DEFAULT_MULTI_DAY_COUNT = 5;
const PREFETCH_DELAY_MS = 140;

function actionPeriod(period: DetailChartPeriod): ReplayPeriod {
  if (period === "time-sharing") return "1min";
  if (period === "multi-day") return "daily";
  return period;
}

export default function ReplayChartWorkspace(props: WorkspaceProps) {
  const { symbol, id } = props.session;
  return <SessionCharts key={`${symbol}:${id}`} {...props} />;
}

function SessionCharts({ session, loadVersion, dataRevision = 0, readOnly = false, prefetchEnabled = false, onPeriodChange, onNoteBar, note, onClearNote,
  statisticsVisible = true, onToggleStatistics }: WorkspaceProps) {
  const [layout, setLayout] = useState(DEFAULT_DETAIL_CHART_LAYOUT);
  const availablePeriods = !readOnly && session.available_periods?.length ? session.available_periods : DAILY_ONLY;
  const [panelViews, setPanelViews] = useState<Record<number, PanelView>>(() =>
    note && availablePeriods.includes(note.period) ? { [DEFAULT_DETAIL_CHART_LAYOUT.root.id]: { period: note.period } } : {});
  const [focusedId, setFocusedId] = useState(DEFAULT_DETAIL_CHART_LAYOUT.root.id);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const settledCharts = useRef(new Map<number, string>());
  const prefetchIntent = useRef<PrefetchIntent | null>(null);
  // 回退、重载场次或补数后，重新按当前回放时点取图。
  const chartCache = useMemo(createReplayResponseCache, [loadVersion, dataRevision]);
  const [drawingDates, setDrawingDates] = useState<{
    revision: number;
    mapping?: DrawingDateMapping;
    error?: string;
  } | null>(null);
  const [drawingAttempt, setDrawingAttempt] = useState(0);
  const { id: sessionId, revision, identity, show_real_dates } = session;
  const usesRealDates = Boolean(identity || show_real_dates);
  const needsMapping = !readOnly && usesRealDates && (!show_real_dates || Boolean(note));
  const currentDrawingDates = needsMapping && drawingDates?.revision === revision ? drawingDates : null;
  const panels = chartPanels(layout.root);
  const focused = panels.find(({ id }) => id === focusedId) ?? panels[0];
  const focusedView = panelViews[focused.id];
  const focusedChartPeriod = focusedView?.period ?? focused.period;
  const focusedPeriod = actionPeriod(focusedChartPeriod);
  const { through, throughPhase } = replayChartCutoff(session);
  const chartVersion = JSON.stringify([revision, through, throughPhase, loadVersion, dataRevision]);
  const panelKey = (id: number, period: DetailChartPeriod) =>
    JSON.stringify([chartVersion, period, panelViews[id]?.multiDayCount]);
  const noteDate = note && (usesRealDates ? currentDrawingDates?.mapping?.toChart(note.date) : note.date);
  const onPeriodChangeRef = useRef(onPeriodChange);
  onPeriodChangeRef.current = onPeriodChange;

  const cancelPrefetch = useCallback(() => {
    const intent = prefetchIntent.current;
    if (!intent) return;
    prefetchIntent.current = null;
    window.clearTimeout(intent.timer);
    intent.request?.abort();
  }, []);

  useLayoutEffect(() => {
    const stopWhenHidden = () => { if (document.hidden) cancelPrefetch(); };
    document.addEventListener("visibilitychange", stopWhenHidden);
    return () => {
      document.removeEventListener("visibilitychange", stopWhenHidden);
      cancelPrefetch();
    };
  }, [cancelPrefetch, prefetchEnabled, chartCache, focused.id, chartVersion, identity, show_real_dates, note]);

  function handleCandleIntent(period: ReplayPeriod, active: boolean) {
    const current = prefetchIntent.current;
    if (!active) {
      if (current?.period === period && !current.selected) cancelPrefetch();
      return;
    }
    if (current?.period === period) return;
    cancelPrefetch();
    if (!prefetchEnabled || note || !availablePeriods.includes(period)
      || panels.some((panel) => (panelViews[panel.id]?.period ?? panel.period) === period)) return;
    const intent: PrefetchIntent = { period, timer: window.setTimeout(() => {
      if (document.hidden || panels.some(({ id, period }) =>
        settledCharts.current.get(id) !== panelKey(id, panelViews[id]?.period ?? period))) {
        prefetchIntent.current = null;
        return;
      }
      intent.request = new AbortController();
      const clear = () => { if (prefetchIntent.current === intent) prefetchIntent.current = null; };
      // 预测请求失败时由用户实际选中周期后的正常请求处理。
      void prefetchReplayBars(session.symbol, sessionId, period, {
        through, throughPhase, signal: intent.request.signal, cache: chartCache,
      }).then(clear, clear);
    }, PREFETCH_DELAY_MS), selected: false };
    prefetchIntent.current = intent;
  }

  function focusPanel(id: number) {
    if (id !== focused.id) cancelPrefetch();
    setFocusedId(id);
  }

  useEffect(() => {
    onPeriodChangeRef.current(focusedPeriod);
  }, [focusedPeriod]);

  useEffect(() => {
    if (!needsMapping) return;
    const controller = new AbortController();
    void fetchBlindDrawingCalendar(sessionId, revision, controller.signal)
      .then(({ first_day, dates }) => {
        if (!controller.signal.aborted) setDrawingDates({ revision, mapping: createBlindDrawingDates(first_day, dates) });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setDrawingDates({ revision, error: error instanceof Error ? error.message : "读取绘图定位失败" });
        }
      });
    return () => controller.abort();
  }, [drawingAttempt, needsMapping, revision, sessionId]);

  const changeLayout = (next: DetailChartLayoutState) => {
    cancelPrefetch();
    const nextPanels = chartPanels(next.root);
    const ids = new Set(nextPanels.map(({ id }) => id));
    setLayout(next);
    setFocusedId((current) => ids.has(current) ? current : nextPanels[0].id);
    setPanelViews((current) => Object.fromEntries(
      nextPanels.filter(({ id }) => current[id]).map(({ id }) => [id, current[id]]),
    ));
  };

  const addPanel = (id: number) => {
    const displayed = new Set(panels.map((panel) => panelViews[panel.id]?.period ?? panel.period));
    const period = availablePeriods.find((candidate) => candidate !== "daily" && !displayed.has(candidate)) ?? "daily";
    setPanelViews((current) => ({ ...current, [id]: { period } }));
    setFocusedId(id);
  };

  const retryDrawingDates = () => {
    setDrawingDates(null);
    setDrawingAttempt((value) => value + 1);
  };

  return (
    <div className="replay-chart-workspace" ref={workspaceRef} tabIndex={-1}>
      <DetailChartLayout layout={layout} onChange={changeLayout}
        focusedPanelId={focused.id} onPanelFocus={focusPanel} onPanelAdded={addPanel}
        renderPanel={(panel, controls, _narrow, isFocused) => {
          const view = panelViews[panel.id];
          const period = readOnly ? "daily" : view?.period ?? panel.period;
          const multiDayCount = view?.multiDayCount ?? DEFAULT_MULTI_DAY_COUNT;
          const panelNote = isFocused ? note : undefined;
          const onSettled = prefetchEnabled ? (settled: boolean) => {
            if (settled) settledCharts.current.set(panel.id, panelKey(panel.id, period));
            else settledCharts.current.delete(panel.id);
          } : undefined;
          const changeView = (next: DetailChartPeriod, days = multiDayCount) => {
            const intent = prefetchIntent.current;
            if (intent?.period === next && intent.request) {
              // 点击会移动焦点。保留已开始的请求供即将挂载的图表使用。
              intent.selected = true;
            } else {
              cancelPrefetch();
            }
            setPanelViews((current) => ({ ...current, [panel.id]: { period: next, multiDayCount: days } }));
            setFocusedId(panel.id);
          };
          const periodControls = readOnly ? <span>日线</span> : <DetailChartPeriodControls label="盲测周期" activePeriod={period}
            multiDayCount={multiDayCount} onChange={changeView} onMultiDayChange={(days) => changeView("multi-day", days)}
            onCandleIntent={prefetchEnabled && isFocused ? handleCandleIntent : undefined}
            onPointerSelect={() => workspaceRef.current?.focus({ preventScroll: true })} />;
          const statisticsControl = panel.id === 0 && onToggleStatistics && (
            <button type="button" className="detail-tool-button replay-analysis-toggle"
              aria-pressed={statisticsVisible} aria-label={statisticsVisible ? "隐藏统计" : "显示统计"}
              title={statisticsVisible ? "隐藏右侧统计" : "显示右侧统计"} onClick={onToggleStatistics}>分析</button>
          );
          if (isDetailLinePeriod(period)) {
            return <ReplayTimeSharingPanel key={`time-sharing:${loadVersion}`} session={session} dataRevision={dataRevision} chartCache={chartCache}
              days={period === "multi-day" ? multiDayCount : 1} focused={isFocused} onSettled={onSettled}
              periodControls={periodControls} layoutControls={controls} statisticsControl={statisticsControl}
              note={panelNote} onOpenNote={panelNote ? () => changeView(panelNote.period) : undefined} onClearNote={onClearNote} />;
          }
          const panelAnchor = panelNote?.period === period ? noteDate ?? undefined : undefined;
          const canAddNote = period === "daily" || !isCalendarBarPeriod(period);
          return <ReplayChart key={`${period}:${loadVersion}:${panelAnchor ?? ""}`} session={session} period={period}
            dataRevision={dataRevision} chartCache={chartCache} readOnly={readOnly}
            drawingDateMapping={show_real_dates ? undefined : currentDrawingDates?.mapping}
            drawingCalendarError={currentDrawingDates?.error} onRetryDrawingCalendar={retryDrawingDates}
            availablePeriods={availablePeriods} focused={isFocused} onSettled={onSettled}
            onNoteBar={canAddNote && onNoteBar ? (date) => onNoteBar(period, date) : undefined}
            note={panelNote} noteDate={panelAnchor} onClearNote={onClearNote}
            periodControls={periodControls} layoutControls={controls} statisticsControl={statisticsControl} />;
        }} />
    </div>
  );
}
