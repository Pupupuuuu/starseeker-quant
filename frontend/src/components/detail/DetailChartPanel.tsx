import { useEffect, useState, type ReactNode } from "react";
import type { DailyQuote } from "../../app/detailApi";
import type { DetailSignalRange, SelectionDetailPeriod } from "../../app/detailNavigation";
import { isCalendarBarPeriod, isDetailLinePeriod, type DetailChartPeriod, type DetailDataRevisions } from "./chartPanelState";
import { ChartViewTools, DetailChartPeriodControls, SubChartToolbar } from "./ChartTools";
import { MAX_BAR_SPACING } from "./chartViewport";
import ClearDrawingsDialog from "./ClearDrawingsDialog";
import DailyDetailChart from "./DailyDetailCharts";
import DrawingEditDialog from "./DrawingEditDialog";
import type { DrawingToolbarProps } from "./DrawingToolbar";
import MovingAverageToolbar from "./MovingAverageToolbar";
import RangeStatisticsDialog from "./RangeStatisticsDialog";
import TimeSharingChart from "./TimeSharingChart";
import { useChartDrawings } from "./useChartDrawings";
import { periodLabel, useDetailChartPanel } from "./useDetailChartPanel";
import { useTimeSharing } from "./useTimeSharing";
import "../../styles/detail-time-sharing.css";

export type PanelSummary = {
  symbol?: string;
  name: string | null;
  quote: DailyQuote | null;
  status: string | null;
  retry?: () => void;
};

type DetailChartPanelProps = {
  id: number;
  symbol?: string;
  initialPeriod: DetailChartPeriod;
  initialAnchor?: string;
  initialPeriodOverride?: SelectionDetailPeriod;
  signalRanges?: DetailSignalRange[];
  dataRevisions: DetailDataRevisions;
  onAnchorChange: (id: number, date?: string) => void;
  onSummary?: (summary: PanelSummary) => void;
  focused: boolean;
  onDrawingToolbarChange: (id: number, props: DrawingToolbarProps | null, stateKey?: string) => void;
  drawingsHidden: (period: DetailChartPeriod) => boolean;
  onDrawingsHiddenChange: (period: DetailChartPeriod, hidden: boolean) => void;
  layoutControls: ReactNode;
  children?: ReactNode;
};

const disabledDrawingProps: ReturnType<typeof useChartDrawings>["chartProps"] = {
  drawings: [],
  drawingDraft: null,
  drawingDatePick: null,
  autoSnap: false,
  onDrawingPoint: () => {},
  onEditDrawing: () => {},
  onMoveDrawing: () => {},
  eraserActive: false,
  rulerActive: false,
  onEraseDrawings: () => {},
};

export default function DetailChartPanel({
  id, symbol, initialPeriod, initialAnchor, initialPeriodOverride, signalRanges = [], dataRevisions, onAnchorChange, onSummary, drawingsHidden, onDrawingsHiddenChange,
  focused, onDrawingToolbarChange, layoutControls, children,
}: DetailChartPanelProps) {
  const primary = Boolean(onSummary);
  const {
    activePeriod, activeSubCharts, candlePeriod, changePeriod, chartState: candleState, error, history, historyError, historyLoading,
    snapshotStale, reloadDetail, retryHistory, rows, viewport, viewLocked, minimumBarSpacing, range, movingAverages,
    currentInfoDate, previousInfoDate, plotWidth, crosshairEnabled, changeCrosshairEnabled, changeFocusDate,
    setInfoDate, zoom, pan, changePlotWidth, changeMinimumSpacing, frameRange, toggleViewLock, setActiveSubCharts,
    isCurrentHistory, dates, reloadKey, periodRevision, summaryStatus, summaryError, needsSummary,
    retrySummary, loadDrawingHistory, currentQuote,
  } = useDetailChartPanel({ symbol, initialPeriod: initialPeriodOverride ?? initialPeriod, initialAnchor, includeSummary: primary, dataRevisions });
  const daily = activePeriod === "daily";
  const line = isDetailLinePeriod(activePeriod);
  const intraday = candlePeriod && !isCalendarBarPeriod(candlePeriod) ? candlePeriod : undefined;
  const [multiDayCount, setMultiDayCount] = useState(5);
  const label = activePeriod === "multi-day" ? `${multiDayCount}日` : periodLabel(activePeriod);
  const timeSharing = useTimeSharing(
    line ? symbol : undefined, activePeriod === "multi-day" ? multiDayCount : 1,
    dataRevisions["1min"] ?? 0, dataRevisions.daily ?? 0,
  );
  const hasTimeSharingData = timeSharing.data?.sessions.some(({ rows }) => rows.some((row) => row.price !== null));
  const lineState = timeSharing.loading ? `正在加载${label}…` : timeSharing.error
    ?? (hasTimeSharingData ? null : "暂无正式 1 分钟行情，请补充数据");
  const chartState = line ? lineState : candleState;
  const chartError = line ? timeSharing.error : error;
  const chartReload = line ? timeSharing.reload : reloadDetail;
  const drawing = useChartDrawings({
    symbol: candlePeriod && isCurrentHistory ? symbol : undefined,
    scope: candlePeriod ? symbol : undefined,
    period: candlePeriod,
    rows, dates, hidden: drawingsHidden(activePeriod),
    onHiddenChange: (hidden) => onDrawingsHiddenChange(activePeriod, hidden),
    loadHistory: loadDrawingHistory,
  });
  const { datePick, dismissEdit, reset: resetDrawings } = drawing;
  const [statisticsRange, setStatisticsRange] = useState<{ startDate: string; endDate: string } | null>(null);
  const anchor = chartState ? undefined : line ? timeSharing.data?.as_of ?? undefined : dates[range.endIndex];
  const summaryName = history.symbol === symbol ? history.name : null;
  const currentPrice = rows.at(-1)?.close ?? null;
  const retry = needsSummary && summaryError ? retrySummary : undefined;

  useEffect(() => {
    resetDrawings();
    setStatisticsRange(null);
  }, [activePeriod, resetDrawings, symbol, reloadKey, periodRevision]);

  useEffect(() => {
    if (!focused && datePick) dismissEdit();
  }, [datePick, dismissEdit, focused]);

  useEffect(() => {
    onAnchorChange(id, anchor);
    return () => onAnchorChange(id);
  }, [anchor, id, onAnchorChange]);

  useEffect(() => {
    onSummary?.({ symbol, name: summaryName, quote: currentQuote, status: summaryStatus, retry });
  }, [onSummary, symbol, summaryName, currentQuote, summaryStatus, retry]);

  const toolbarDisabled = line || Boolean(chartState);
  useEffect(() => {
    onDrawingToolbarChange(id, {
      ...drawing.toolbarProps,
      period: candlePeriod,
      disabled: toolbarDisabled,
    }, `${drawing.toolbarStateKey}|${toolbarDisabled}`);
    return () => onDrawingToolbarChange(id, null);
  }, [candlePeriod, toolbarDisabled, drawing.toolbarStateKey, id, onDrawingToolbarChange, symbol]);

  return (
    <section className={`detail-panel detail-chart-panel${line ? " is-time-sharing" : intraday ? " is-intraday" : ""}`}
      aria-label={`${label}图${focused ? "，当前视图" : ""}`}>
      <header className="detail-toolbar">
        <DetailChartPeriodControls label="图表周期" multiDayCount={multiDayCount}
          activePeriod={activePeriod} onChange={changePeriod} onMultiDayChange={(days) => {
            setMultiDayCount(days);
            changePeriod("multi-day");
          }} />
        <div className="detail-tools" aria-label="图表工具">
          {!line && historyLoading ? <span className="detail-history-status">正在加载更早历史…</span> : null}
          {!line && (snapshotStale || historyError) ? (
            <button
              className="detail-tool-button detail-history-status is-error"
              type="button"
              title={snapshotStale ? `${label}数据已更新，重新加载后继续` : historyError ?? undefined}
              disabled={!snapshotStale && viewLocked}
              onClick={snapshotStale ? reloadDetail : retryHistory}
            >
              {snapshotStale ? `重新加载${label}` : "重试历史"}
            </button>
          ) : null}
          {!line && <ChartViewTools locked={viewLocked} canLock={!chartState && rows.length > 0}
            canZoomIn={!chartState && !viewLocked && rows.length > 0 && viewport.barSpacing < MAX_BAR_SPACING}
            canZoomOut={!chartState && !viewLocked && rows.length > 0 && viewport.barSpacing > minimumBarSpacing
              && (range.requestedBars < rows.length || history.hasMore)}
            onToggleLock={toggleViewLock} onZoom={zoom} />}
          {primary && !line && drawing.error && <span className="detail-history-status is-error" role="alert">{drawing.error}</span>}
          {children}
        </div>
        {layoutControls}
      </header>
      {candlePeriod && <MovingAverageToolbar
          interval={candlePeriod}
          settings={movingAverages.settings}
          currentValues={movingAverages.values.get(currentInfoDate) ?? null}
          previousValues={previousInfoDate ? movingAverages.values.get(previousInfoDate) ?? null : null}
          onSave={movingAverages.saveSettings}
          loading={movingAverages.loading}
          error={movingAverages.error}
          onRetry={snapshotStale ? reloadDetail : movingAverages.retryLoad}
        />}
      <div className="detail-chart-canvas">
        {chartState ? (
          <div className="detail-chart-state" role="status">
            {chartState}{chartError && <> <button className="detail-tool-button" type="button" onClick={chartReload}>重新加载{label}</button></>}
          </div>
        ) : line ? timeSharing.data && (
          <TimeSharingChart data={timeSharing.data} label={label} activeSubCharts={activeSubCharts}
            crosshairEnabled={crosshairEnabled} onCrosshairEnabledChange={changeCrosshairEnabled} />
        ) : (
          <DailyDetailChart
            rows={rows}
            intraday={intraday}
            calendarPeriod={candlePeriod && isCalendarBarPeriod(candlePeriod) ? candlePeriod : undefined}
            signalRanges={intraday ? [] : signalRanges}
            currentPrice={currentPrice}
            viewport={viewport}
            plotWidth={plotWidth}
            viewLocked={viewLocked}
            crosshairEnabled={crosshairEnabled}
            onCrosshairEnabledChange={changeCrosshairEnabled}
            onFocusDateChange={changeFocusDate}
            activeSubCharts={activeSubCharts}
            movingAverageLines={movingAverages.lines}
            movingAverageValues={movingAverages.values}
            onInfoDateChange={setInfoDate}
            onZoom={zoom}
            onPan={pan}
            onPlotWidthChange={changePlotWidth}
            onMinimumSpacingChange={changeMinimumSpacing}
            preserveBarSpacing
            onFrameRange={frameRange}
            onRangeStatistics={primary && daily ? (startDate, endDate) => setStatisticsRange({ startDate, endDate }) : undefined}
            {...(focused ? drawing.chartProps : disabledDrawingProps)}
          />
        )}
      </div>
      <SubChartToolbar active={activeSubCharts} onChange={setActiveSubCharts} />
      {symbol && daily && statisticsRange && (
        <RangeStatisticsDialog symbol={symbol} {...statisticsRange} onClose={() => setStatisticsRange(null)} />
      )}
      {symbol && candlePeriod && drawing.clearing && (
        <ClearDrawingsDialog symbol={symbol} period={label} onCancel={drawing.cancelClear} onConfirm={drawing.confirmClear} />
      )}
      {candlePeriod && drawing.editing && (
        <DrawingEditDialog key={drawing.editing.id} drawing={drawing.editing} period={candlePeriod} loadPointQuote={drawing.loadPointQuote}
          datePick={drawing.datePick} onDatePick={drawing.setDatePick} prepareConversion={drawing.prepareDrawingConversion}
          onDismiss={dismissEdit} onSave={drawing.saveDrawingEdit} />
      )}
    </section>
  );
}
