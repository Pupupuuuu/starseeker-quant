import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { fetchReplayBars, fetchReplayRangeStatistics, type RangeStatisticsQuery, type ReplayPeriod, type ReplaySession } from "../../app/replayApi";
import type { ReplayResponseCache } from "../../app/replayResponseCache";
import { formatReplayDay, formatReplayTimestamp } from "../../app/replayTime";
import type { TrainingNote } from "../../app/trainingAccountApi";
import { ChartViewTools, DEFAULT_SUB_CHARTS, SubChartToolbar } from "../detail/ChartTools";
import ClearDrawingsDialog from "../detail/ClearDrawingsDialog";
import DailyDetailChart from "../detail/DailyDetailCharts";
import DrawingEditDialog from "../detail/DrawingEditDialog";
import DrawingToolbar from "../detail/DrawingToolbar";
import MovingAverageToolbar from "../detail/MovingAverageToolbar";
import RangeStatisticsDialog from "../detail/RangeStatisticsDialog";
import { isCalendarBarPeriod, periodLabel } from "../detail/chartPanelState";
import type { ZoomDirection } from "../detail/chartViewport";
import { useChartDrawings, type DrawingDateMapping } from "../detail/useChartDrawings";
import { useMovingAverages } from "../detail/useMovingAverages";
import { ReplayTradeModeControl, ReplayTradeProfitPanel } from "./ReplayTradeControls";
import ReplayTradeOverlay from "./ReplayTradeOverlay";
import { plotTradeX } from "./replayTradeBand";
import { buildReplayTradeMarks, calculateReplayProfit, placeCalendarTrades, replayFillId, type ReplayProfitMode } from "./replayTrades";
import { useReplayHistory } from "./useReplayHistory";

type TradeSide = "buy" | "sell";

type ReplayChartProps = {
  session: ReplaySession;
  period: ReplayPeriod;
  dataRevision: number;
  chartCache: ReplayResponseCache;
  readOnly?: boolean;
  availablePeriods: readonly ReplayPeriod[];
  focused: boolean;
  periodControls: ReactNode;
  layoutControls: ReactNode;
  statisticsControl?: ReactNode;
  drawingDateMapping?: DrawingDateMapping;
  drawingCalendarError?: string;
  onRetryDrawingCalendar: () => void;
  onNoteBar?: (date: string) => void;
  note?: TrainingNote;
  noteDate?: string;
  onClearNote?: () => void;
  onSettled?: (settled: boolean) => void;
};

export default function ReplayChart({
  session, period, dataRevision, chartCache, readOnly = false, availablePeriods, focused, periodControls, layoutControls, statisticsControl,
  drawingDateMapping, drawingCalendarError, onRetryDrawingCalendar,
  onNoteBar, note, noteDate, onClearNote, onSettled,
}: ReplayChartProps) {
  const { symbol, id } = session;
  const independent = Boolean(session.test_period);
  const numberedDays = independent && !session.identity && !session.show_real_dates;
  const drawingsReady = !readOnly && (session.show_real_dates || !session.identity || Boolean(drawingDateMapping));
  const showMinuteStatus = !readOnly && focused && period === "daily"
    && !availablePeriods.some((candidate) => !isCalendarBarPeriod(candidate));
  const label = periodLabel(period);
  const calendar = isCalendarBarPeriod(period);
  const history = useReplayHistory(session, period, noteDate, dataRevision, chartCache);
  const { rows, dates, closedRows, lastClosedDate, forming, cutoff, range, viewport, plotWidth, viewLocked } = history;
  const available = availablePeriods.includes(period) || rows.length > 0 || history.opening !== null;
  const [infoDate, setInfoDate] = useState<string | null>(null);
  const [crosshair, setCrosshair] = useState(false);
  const [activeSubCharts, setActiveSubCharts] = useState(DEFAULT_SUB_CHARTS);
  const [drawingsHidden, setDrawingsHidden] = useState(false);
  const [statisticsRange, setStatisticsRange] = useState<{ startDate: string; endDate: string } | null>(null);
  const [profitMode, setProfitMode] = useState<ReplayProfitMode>("fifo");
  const [pickingNote, setPickingNote] = useState(false);
  const [selectedFill, setSelectedFill] = useState<{ side: TradeSide; id: string } | null>(() => {
    const order = noteDate && note?.order_index != null ? session.orders[note.order_index] : null;
    return order && order.action !== "skip" ? { side: order.action, id: replayFillId(order) } : null;
  });
  const [selectedProfitRow, setSelectedProfitRow] = useState<string | null>(null);
  const cursorDateRef = useRef<string | null>(null);
  const scope = useMemo(() => independent ? { blindReplayId: id, realDates: session.show_real_dates } : { replayId: id },
    [id, independent, session.show_real_dates]);
  const loadHistory = useCallback((symbol: string, options: { limit: number; before: string; signal: AbortSignal }) =>
    fetchReplayBars(symbol, id, period, { ...options, ...cutoff, cache: chartCache }), [id, period, cutoff, chartCache]);
  const loadStatistics = useCallback((_symbol: string, options: RangeStatisticsQuery) =>
    fetchReplayRangeStatistics(symbol, id, { ...options, through: lastClosedDate }), [id, lastClosedDate, symbol]);
  const drawing = useChartDrawings({
    symbol: drawingsReady ? symbol : undefined, scope: drawingsReady ? scope : undefined, period, rows, dates,
    hidden: drawingsHidden, onHiddenChange: setDrawingsHidden, loadHistory, loadStatistics,
    numberedDays, dateMapping: drawingDateMapping,
  });
  const { reset: resetDrawings } = drawing;
  useEffect(resetDrawings, [available, focused, resetDrawings]);
  useEffect(() => {
    if (!focused) setPickingNote(false);
  }, [focused]);
  useEffect(() => {
    if (!pickingNote) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        setPickingNote(false);
      }
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [pickingNote]);

  const movingAverages = useMovingAverages(
    // 冷切周期时先取得 K 线首批历史，避免单独为最近一次推进的增量查询均线。
    available && history.hasInitialPage ? symbol : undefined, closedRows, String(dataRevision), id, period,
    { ...cutoff, forming, cache: chartCache },
  );
  const settled = !history.loading && !history.loadingEarlier && !history.error && !movingAverages.loading;
  useEffect(() => { onSettled?.(settled); }, [onSettled, settled]);
  const pointedIndex = infoDate ? dates.indexOf(infoDate) : -1;
  const infoIndex = pointedIndex >= range.startIndex && pointedIndex <= range.endIndex ? pointedIndex
    : Math.min(range.endIndex, rows.length - 1);
  const info = rows[infoIndex];
  const previousDate = dates[infoIndex - 1] ?? movingAverages.previousDate;
  const changeFocusDate = (date: string | null) => { cursorDateRef.current = date; };
  const toolbarZoom = (direction: ZoomDirection) => history.zoom(direction, cursorDateRef.current);
  const openingDate = history.opening?.date;
  const orders = useMemo(() => period === "weekly" || period === "monthly"
    ? placeCalendarTrades(session.orders, period, rows, openingDate) : session.orders, [session.orders, period, rows, openingDate]);
  const tradeMarks = useMemo(() => buildReplayTradeMarks(orders, period), [orders, period]);
  const tradeSide = selectedFill?.side ?? "sell";
  // 买点追踪的是实际买入批次，始终使用先进先出配对。
  const detailMode = tradeSide === "buy" ? "fifo" : profitMode;
  // 未选中成交时不需要构造完整的 FIFO/均价明细；推进只更新图表和标记。
  const tradeProfit = useMemo(() => selectedFill
    ? calculateReplayProfit(orders, detailMode, session.price, period) : null,
    [selectedFill, orders, detailMode, session.price, period]);
  // 收盘出现 T 时，保留开盘时已选的那笔成交。
  const selectedTrade = selectedFill && tradeMarks.find((mark) => {
    const fill = mark[selectedFill.side];
    return fill && replayFillId(fill) === selectedFill.id;
  });
  const matchesByFill = tradeSide === "buy" ? tradeProfit?.byBuyId : tradeProfit?.bySellId;
  const profitRows = selectedFill && matchesByFill ? matchesByFill.get(selectedFill.id) ?? [] : [];
  const activeRow = profitRows.find(({ id }) => id === selectedProfitRow);
  const bands = activeRow ? [activeRow] : profitRows;
  const priceTone = session.previous_close === null || session.price === session.previous_close
    ? "var(--color-text-muted)" : session.price > session.previous_close ? "var(--color-market-up)" : "var(--color-market-down)";
  const opening = useMemo(() => history.opening ? { ...history.opening, color: priceTone } : undefined, [history.opening, priceTone]);
  const showEmpty = !history.loading && !history.error && !rows.length && !opening;
  const selectTrade = (markId: string | null, side?: TradeSide) => {
    const mark = markId ? tradeMarks.find((mark) => mark.id === markId) : null;
    const nextSide = side ?? (mark?.sell ? "sell" : "buy");
    const fill = mark?.[nextSide];
    setSelectedFill(fill ? { side: nextSide, id: replayFillId(fill) } : null);
    setSelectedProfitRow(null);
  };
  const changeProfitMode = (mode: ReplayProfitMode) => {
    setProfitMode(mode);
    setSelectedProfitRow(null);
  };
  const openRangeStatistics = (startDate: string, endDate: string) => {
    if (!lastClosedDate || startDate > lastClosedDate) return;
    setStatisticsRange({ startDate, endDate: endDate > lastClosedDate ? lastClosedDate : endDate });
  };

  return (
    <section className="replay-chart" aria-label={`盲测${label}${focused ? "，当前视图" : ""}`} onKeyDown={(event) => {
      if (event.code === "Space" && event.target instanceof HTMLButtonElement) event.stopPropagation();
    }}>
      <div className="replay-chart-toolbar">
        <header className="replay-chart-header">
          <div className="replay-chart-period-controls">
            {periodControls}
            {showMinuteStatus && <span className="replay-chart-period-status" role="status">当日暂无分钟数据</span>}
          </div>
          <div className="detail-tools" role="group" aria-label="图表工具">
            {available && !history.atCurrent && <button type="button" className="detail-tool-button" disabled={viewLocked}
              onClick={history.returnToCurrent}>回到当前</button>}
            <ChartViewTools locked={viewLocked} canLock={available && Boolean(rows.length || opening) && plotWidth > 0}
              canZoomIn={available && history.canZoomIn} canZoomOut={available && history.canZoomOut}
              onToggleLock={history.toggleViewLock} onZoom={toolbarZoom} />
            {!readOnly && <DrawingToolbar period={period} disabled={pickingNote || !available || !rows.length || !drawingsReady} {...drawing.toolbarProps} />}
            {onNoteBar && <button type="button" className="detail-tool-button" aria-pressed={pickingNote}
              disabled={!available || !rows.length} onClick={() => {
                resetDrawings();
                setPickingNote(!pickingNote);
              }}>{pickingNote ? "取消选点" : "K 线笔记"}</button>}
            <ReplayTradeModeControl mode={profitMode} onModeChange={changeProfitMode} />
            {statisticsControl}
          </div>
          {layoutControls}
        </header>
        {available && <MovingAverageToolbar
          interval={period}
          settings={movingAverages.settings}
          currentValues={info ? movingAverages.values.get(info.date) ?? null : null}
          previousValues={previousDate ? movingAverages.values.get(previousDate) ?? null : null}
          onSave={movingAverages.saveSettings}
          loading={movingAverages.loading}
          error={movingAverages.error}
          onRetry={movingAverages.stale ? undefined : movingAverages.retryLoad}
        />}
      </div>
      {pickingNote && <div className="replay-chart-message" role="status">单击一根 K 线添加笔记，按 Esc 退出选点。</div>}
      {note && <div className="replay-note-context" role="status">
        <div><strong>{note.tag || "操作笔记"}</strong>
          {noteDate && <span> · {formatReplayTimestamp(noteDate)} · {label}</span>}
          <p>{note.text}</p>
          {note.period !== period && <span>笔记位于{periodLabel(note.period)}{availablePeriods.includes(note.period) ? "" : "，本局当前无法打开该周期"}。</span>}
          {noteDate && !history.loading && !history.error && !dates.includes(noteDate) && opening?.date !== noteDate
            && <span>这根 K 线的本地行情暂不可用。</span>}
        </div>
        <button type="button" className="detail-tool-button" onClick={onClearNote}>查看结算位置</button>
      </div>}
      {history.error && <div className="replay-chart-message" role="alert">
        {history.error} <button type="button" className="detail-tool-button" onClick={history.retry}>重试</button>
      </div>}
      {available && drawing.error && <div className="replay-chart-message" role="alert">{drawing.error}</div>}
      {available && focused && drawingCalendarError && <div className="replay-chart-message" role="alert">
        {drawingCalendarError} <button type="button" className="detail-tool-button" onClick={onRetryDrawingCalendar}>重试</button>
      </div>}
      {(history.loading || history.loadingEarlier) && <p className="replay-chart-message" role="status">
        {history.loadingEarlier ? "正在加载更早历史…" : `正在加载已揭晓${label}…`}
      </p>}
      {!showEmpty ? <div className="detail-chart-canvas replay-chart-canvas">
        <DailyDetailChart
          rows={rows} intraday={calendar ? undefined : period} calendarPeriod={calendar ? period : undefined}
          opening={opening} currentPrice={noteDate ? undefined : session.price}
          formatDay={numberedDays ? formatReplayDay : undefined}
          viewport={viewport} plotWidth={plotWidth} viewLocked={viewLocked}
          activeSubCharts={activeSubCharts} movingAverageLines={movingAverages.lines} movingAverageValues={movingAverages.values}
          onInfoDateChange={setInfoDate} crosshairEnabled={crosshair} onCrosshairEnabledChange={setCrosshair}
          onFocusDateChange={changeFocusDate} onPlotWidthChange={history.setPlotWidth}
          onMinimumSpacingChange={history.setMinimumSpacing} onPan={history.pan} onZoom={history.zoom}
          onFrameRange={history.frame}
          onPickBar={pickingNote && onNoteBar ? (date) => { setPickingNote(false); onNoteBar(date); } : undefined}
          onRangeStatistics={period === "daily" && lastClosedDate ? openRangeStatistics : undefined}
          renderTradeOverlay={(plot, enabled) => {
            const index = noteDate ? plot.dates.indexOf(noteDate) : -1;
            const noteX = noteDate && plot.openingDate === noteDate ? plot.openingX
              : index >= plot.startIndex && index <= plot.endIndex ? plotTradeX(plot, index) : undefined;
            return <>
              {noteX !== undefined && <div className="replay-note-anchor" aria-hidden="true" data-training-note-anchor={noteDate}
                style={{ left: noteX, top: plot.top, height: plot.height }} />}
              <ReplayTradeOverlay plot={plot} enabled={enabled} rows={rows} marks={tradeMarks}
                selectedId={selectedTrade?.id ?? null} bands={bands} side={tradeSide} onSelect={selectTrade} />
            </>;
          }}
          {...drawing.chartProps}
        />
        {selectedTrade && tradeProfit && <ReplayTradeProfitPanel
          selectedDate={selectedTrade.date} side={tradeSide} mode={detailMode} fill={selectedTrade[tradeSide]}
          rows={profitRows} activeRow={activeRow?.id ?? null}
          onActiveRow={setSelectedProfitRow} onClose={() => selectTrade(null)} summary={tradeProfit}
          onSideChange={selectedTrade.kind === "T" ? (side) => {
            if (side !== tradeSide) selectTrade(selectedTrade.id, side);
          } : undefined}
        />}
      </div> : <div className="detail-chart-state replay-chart-unavailable" role="status">
        已揭晓范围内暂无{label}数据。{period !== "daily" && "可切回日线。"}
      </div>}
      {available && <SubChartToolbar active={activeSubCharts} onChange={setActiveSubCharts} />}
      {statisticsRange && <RangeStatisticsDialog
        symbol={session.identity?.symbol ?? symbol} startDate={statisticsRange.startDate} endDate={statisticsRange.endDate}
        loadStatistics={loadStatistics} onClose={() => setStatisticsRange(null)}
        formatDay={numberedDays ? formatReplayDay : undefined} hideMarketContext={independent && !session.identity}
      />}
      {drawing.clearing && <ClearDrawingsDialog
        symbol={independent ? session.identity?.symbol ?? "匿名盲测" : symbol} period={`本局${label}`}
        onCancel={drawing.cancelClear} onConfirm={drawing.confirmClear}
      />}
      {drawing.editing && <DrawingEditDialog
        key={drawing.editing.id} drawing={drawing.editing} period={period} numberedDays={numberedDays} loadPointQuote={drawing.loadPointQuote}
        datePick={drawing.datePick} onDatePick={drawing.setDatePick} prepareConversion={drawing.prepareDrawingConversion}
        onDismiss={drawing.dismissEdit} onSave={drawing.saveDrawingEdit}
      />}
    </section>
  );
}
