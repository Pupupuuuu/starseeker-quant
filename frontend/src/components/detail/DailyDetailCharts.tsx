import { memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import * as echarts from "echarts/core";
import { BarChart, CandlestickChart, LineChart } from "echarts/charts";
import {
  DataZoomComponent,
  GridComponent,
  MarkAreaComponent,
  MarkPointComponent,
} from "echarts/components";
import type { EChartsCoreOption } from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import type { DetailSignalRange } from "../../app/detailNavigation";
import { formatChange, formatNumber, marketChangeClass } from "../../app/marketFormat";
import type { CalendarBarPeriod, DailyBar, IntradayDetailResponse } from "../../app/detailApi";
import { periodLabel } from "./chartPanelState";
import ChartTimeline from "./ChartTimeline";
import DrawingOverlay, { drawingAtPoint, eraseTargets, projectDrawings, type DrawingArea, type DrawingHit, type DrawingPlot } from "./DrawingOverlay";
import DrawingRulerOverlay, { type DrawingMeasurement } from "./DrawingRulerOverlay";
import { resolveViewport, type ChartViewport, type ViewportRange, type ZoomDirection } from "./chartViewport";
import { candleBodyWidth, chartDatesWithOpening, chartIndexAtPixel, chartWindow, revealedChartRange, type ChartWindow } from "./chartWindow";
import { canPlaceDrawingPoint, type DrawingDraft, type DrawingPoint, type SavedDrawing } from "./drawingGeometry";
import { drawingInputAtDate, type DrawingDatePick } from "./drawingEditing";
import { detailPlotLayout } from "./detailPlotLayout";
import { detailSignalsAtDate, projectDetailSignals } from "./detailSignals";
import { moveDrawing, moveDrawingAnchor } from "./drawingMovement";
import type { MovingAverageLine } from "./movingAverageSettings";
import { layoutPriceAxisLabels, nearestPriceLabelCenter, priceAxisConnectorStyle, PRICE_AXIS_LABEL_HEIGHT } from "./priceAxisLabels";
import {
  SUB_CHART_DEFINITIONS,
  formatVolumeHands,
  type SubChartDefinition,
  type SubChartKey,
} from "./subChartDefinitions";

echarts.use([
  BarChart, CandlestickChart, LineChart, DataZoomComponent, GridComponent, MarkAreaComponent, MarkPointComponent, CanvasRenderer,
]);

type ChartProps = {
  rows: DailyBar[];
  signalRanges?: DetailSignalRange[];
  intraday?: IntradayDetailResponse["interval"];
  calendarPeriod?: CalendarBarPeriod;
  formatDay?: (date: string) => string;
  opening?: { date: string; price: number; color?: string };
  currentPrice?: number | null;
  viewport: ChartViewport;
  plotWidth: number;
  viewLocked: boolean;
  activeSubCharts: SubChartKey[];
  movingAverageLines: MovingAverageLine[];
  movingAverageValues: ReadonlyMap<string, Record<string, number | null>>;
  onInfoDateChange: (date: string | null) => void;
  crosshairEnabled: boolean;
  onCrosshairEnabledChange: (enabled: boolean) => void;
  onFocusDateChange: (date: string | null) => void;
  onZoom: (direction: ZoomDirection, focusDate?: string | null) => void;
  onPan: (shiftBars: number) => void;
  onPlotWidthChange: (width: number) => void;
  onMinimumSpacingChange: (minimum: number) => void;
  preserveBarSpacing?: boolean;
  onFrameRange: (startDate: string, endDate: string) => void;
  onRangeStatistics?: (startDate: string, endDate: string) => void;
  onPickBar?: (date: string) => void;
  renderTradeOverlay?: (plot: ChartPricePlot, enabled: boolean) => ReactNode;
  drawings: SavedDrawing[];
  drawingDraft: DrawingDraft | null;
  drawingDatePick: DrawingDatePick | null;
  autoSnap: boolean;
  onDrawingPoint: (point: DrawingPoint) => void;
  onEditDrawing: (id: string) => void;
  onMoveDrawing: (drawing: SavedDrawing) => void;
  eraserActive: boolean;
  rulerActive: boolean;
  onEraseDrawings: (ids: string[]) => void;
};

type ChartInsets = { left: number; right: number };

type ChartPoint = { offsetX: number; offsetY: number };
type ChartPointerEvent = Pick<ReactPointerEvent<HTMLDivElement>,
  "pointerId" | "isPrimary" | "button" | "buttons" | "clientX" | "clientY" | "currentTarget" | "target" | "preventDefault" | "stopPropagation">;
type PlotBounds = DrawingArea;
type ChartGeometry = { dates: string[]; indices: Map<string, number>; range: ViewportRange };
export type ChartPricePlot = DrawingPlot & { openingDate?: string; openingX?: number };
type CursorPlot = DrawingArea & { gridIndex: number; min: number; max: number; format?: (value: number) => string };
type RangeSelection = PlotBounds & { startDate: string; endDate: string; count: number; finished: boolean };
type RangeDrag = { pointerId: number; start: ChartPoint; active: boolean };
type PanDrag = { pointerId: number; lastX: number; pixelsPerBar: number };
type DrawingPress = { pointerId: number; start: ChartPoint };
type DrawingHoverPoint = { point: DrawingPoint; snapped: boolean };
type EraserDrag = DrawingPress & { plot: DrawingPlot };
type RulerDrag = { pointerId: number; plot: DrawingPlot; start: DrawingPoint };
type DrawingObjectDrag = DrawingPress & { plot: DrawingPlot; hit: DrawingHit; active: boolean };
type DrawingMovePreview = { id: string; drawing: SavedDrawing | null };
type DrawingHoverTarget = { id: string; kind: DrawingHit["kind"] };

const chartColors = {
  grid: "#292d32", text: "#7e8792", up: "#f04b50", down: "#45bf83",
};
const DRAWING_CLICK_DISTANCE = 4;
const DRAWING_SNAP_DISTANCE = 8;

function priceToPlotY(plot: Pick<ChartPricePlot, "top" | "height" | "priceAtTop" | "priceAtBottom">, price: number) {
  const priceRange = plot.priceAtTop - plot.priceAtBottom;
  return priceRange > 0 ? plot.top + (plot.priceAtTop - price) * plot.height / priceRange : null;
}

function OpeningPriceLine({ plot, opening }: { plot: ChartPricePlot | null; opening: ChartProps["opening"] }) {
  if (!plot || !opening || plot.openingX === undefined) return null;
  const top = priceToPlotY(plot, opening.price);
  if (top === null || top < plot.top || top > plot.top + plot.height) return null;
  const spacing = plot.width / Math.max(1, plot.endIndex - plot.startIndex + 1);
  const width = Math.max(8, Math.min(24, spacing * 0.7));
  return (
    <div className="detail-opening-price-line" style={{ left: plot.openingX - width / 2, top, width, background: opening.color }} aria-hidden="true" />
  );
}

function formatChartDate(date: string, { intraday, formatDay }: Pick<ChartProps, "intraday" | "formatDay">) {
  if (!intraday) return formatDay?.(date) ?? date;
  return `${formatDay?.(date) ?? date.slice(0, 10)} ${date.slice(11, 16)}`;
}

function drawingPointAt(
  chart: ReturnType<typeof echarts.init> | null, plot: DrawingPlot | null, point: ChartPoint,
  { rows, autoSnap, drawingDraft }: Pick<ChartProps, "rows" | "autoSnap" | "drawingDraft">,
  drawing = drawingDraft, anchorIndex = drawingDraft?.points.length,
): DrawingHoverPoint | null {
  if (!chart || !plot || point.offsetX > plot.left + plot.width
    || !chart.containPixel({ gridIndex: 0 }, [point.offsetX, point.offsetY])) return null;
  const index = chartIndexAtPixel(point.offsetX, plot.left, plot.width, {
    startIndex: plot.startIndex, endIndex: plot.endIndex, visibleBars: plot.endIndex - plot.startIndex + 1,
  });
  const price = Number(chart.convertFromPixel({ yAxisIndex: 0 }, point.offsetY));
  const date = plot.dates[index];
  if (!date || !Number.isFinite(price)) return null;
  const bar = rows[index];
  let nearest: number | null = null;
  const dateOnly = drawing && drawing.extension !== "line" && anchorIndex === 1
    && (drawing.type === "horizontal" || drawing.type === "box");
  if (autoSnap && !dateOnly && bar?.date === date) {
    const threshold = DRAWING_SNAP_DISTANCE * (plot.priceAtTop - plot.priceAtBottom) / plot.height;
    for (const candidate of [bar.open, bar.close, bar.high, bar.low]) {
      const distance = Math.abs(candidate - price);
      if (distance <= threshold && (nearest === null || distance < Math.abs(nearest - price))) nearest = candidate;
    }
  }
  return { point: { date, price: nearest ?? price, barOffset: index - (plot.dates.length - 1) }, snapped: nearest !== null };
}

function eraseBoxAt({ start, plot }: EraserDrag, end: ChartPoint): DrawingArea | null {
  const endX = Math.max(plot.left, Math.min(plot.left + plot.width, end.offsetX));
  const endY = Math.max(plot.top, Math.min(plot.top + plot.height, end.offsetY));
  const width = Math.abs(endX - start.offsetX);
  const height = Math.abs(endY - start.offsetY);
  if (width < 1 || height < 1 || Math.hypot(width, height) < 4) return null;
  return { left: Math.min(start.offsetX, endX), top: Math.min(start.offsetY, endY), width, height };
}

function activeDefinitions(keys: SubChartKey[]) {
  return keys.map((key) => SUB_CHART_DEFINITIONS.find((definition) => definition.key === key))
    .filter((definition): definition is SubChartDefinition => Boolean(definition));
}

function chartSeries(
  rows: DailyBar[], definitions: SubChartDefinition[],
  movingAverageLines: MovingAverageLine[], movingAverageValues: ChartProps["movingAverageValues"],
  signalRanges: DetailSignalRange[] = [], calendarPeriod?: CalendarBarPeriod,
): Array<Record<string, unknown>> {
  const candles: Record<string, unknown> = {
    id: "daily-candles", name: "日 K", type: "candlestick", xAxisIndex: 0, yAxisIndex: 0,
    data: rows.map((row) => [row.open, row.close, row.low, row.high]),
    itemStyle: { color: chartColors.up, color0: chartColors.down, borderColor: chartColors.up, borderColor0: chartColors.down },
  };
  const bands = [];
  const points = new Map<number, number>();
  for (const { signal, startIndex, endIndex } of projectDetailSignals(rows, signalRanges, calendarPeriod)) {
    // 条件区间只覆盖一根聚合 K 线时，用点标记代替零宽色带。
    if (signal.kind === "marker" || startIndex === endIndex) {
      points.set(startIndex, (points.get(startIndex) ?? 0) + 1);
      continue;
    }
    bands.push([
      {
        name: signal.complete ? "命中区间" : "未结束区间",
        xAxis: rows[startIndex].date,
        itemStyle: {
          color: signal.complete ? "rgba(226, 177, 83, 0.16)" : "rgba(226, 146, 72, 0.16)",
          borderColor: signal.complete ? "rgba(226, 177, 83, 0.44)" : "rgba(226, 146, 72, 0.55)",
          borderType: signal.complete ? "solid" : "dashed",
        },
      },
      { xAxis: rows[endIndex].date },
    ]);
  }
  if (bands.length) candles.markArea = { silent: true, label: { show: false }, data: bands };
  if (points.size) {
    candles.markPoint = {
      silent: true, symbol: "pin", symbolSize: 25, itemStyle: { color: "#e2b153" },
      data: [...points].map(([index, count]) => ({
        name: "触发", coord: [rows[index].date, rows[index].high * 1.025], value: count,
        label: { show: count > 1, fontSize: 9, color: "#171a1e" },
      })),
    };
  }
  const series: Array<Record<string, unknown>> = [candles, ...movingAverageLines.map((line) => ({
    id: `ma-${line.slot}`, name: `MA${line.period}`, type: "line", xAxisIndex: 0, yAxisIndex: 0,
    data: rows.map((row) => movingAverageValues.get(row.date)?.[line.period] ?? null), symbol: "none", connectNulls: false,
    lineStyle: { width: 1, color: line.color },
  }))];
  definitions.forEach((definition, index) => {
    series.push(...definition.buildSeries(rows).map((item, seriesIndex) => ({
      ...item, id: `sub-${definition.key}-${seriesIndex}`, xAxisIndex: index + 1, yAxisIndex: index + 1,
    })));
  });
  // 光标与读数由 DOM 层处理，避免 ECharts 在每次移动时命中和重绘整组数据。
  return series.map((item) => ({ ...item, silent: true, emphasis: { disabled: true } }));
}

const signalHorizons = ["3", "5", "10"] as const;

function appendSignalInfo(tooltip: HTMLElement, signals: DetailSignalRange[]) {
  const compact = signals.length > 1;
  for (const signal of signals) {
    const dates = signal.startDate === signal.endDate ? signal.startDate : `${signal.startDate} 至 ${signal.endDate}`;
    const labels = signal.labels.join("、") || "条件命中";
    const close = signal.signalClose === null ? "—" : signal.signalClose.toFixed(2);
    tooltip.append(
      `\n策略命中 ${dates}${signal.complete ? "" : "（未结束）"}`,
      `\n${labels} · 信号日收盘 ${close}`,
    );
    for (const [index, horizon] of signalHorizons.entries()) {
      tooltip.append(`${compact && index > 0 ? "　" : "\n"}${horizon} 日后 `);
      const result = signal.forwardReturns[horizon];
      if (!result) {
        tooltip.append(compact ? "—" : "暂无完整数据");
        continue;
      }
      const change = document.createElement("span");
      change.className = marketChangeClass(result.return_pct) ?? "";
      change.textContent = formatChange(result.return_pct, "%");
      tooltip.append(change);
      if (!compact) tooltip.append(` · ${result.date} 收 ${result.close.toFixed(2)}`);
    }
  }
}

function chartOption(
  width: number, viewport: ChartViewport, range: ViewportRange, layout: ReturnType<typeof detailPlotLayout>,
  window: ChartWindow, definitions: SubChartDefinition[], insets: ChartInsets,
  data?: { dates: string[]; series: Array<Record<string, unknown>> },
): EChartsCoreOption {
  const plotWidth = Math.max(0, width - insets.left - insets.right);
  const spacing = Math.min(viewport.barSpacing, plotWidth);
  const barWidth = candleBodyWidth(spacing);
  const drawingInsets = { left: width - insets.right - range.visibleBars * spacing, right: insets.right };
  const grids: Array<Record<string, unknown>> = [{ id: "price-grid", ...drawingInsets, ...layout.main }];
  const xAxis = (id: string, gridIndex: number) => ({
    id, type: "category", gridIndex, ...(data ? { data: data.dates } : {}), boundaryGap: true,
    axisLine: { lineStyle: { color: chartColors.grid } }, axisTick: { show: false }, axisLabel: { show: false },
    splitLine: { show: false },
  });
  const xAxes: Array<Record<string, unknown>> = [xAxis("price-x", 0)];
  const yAxes: Array<Record<string, unknown>> = [{
    id: "price-y", gridIndex: 0, position: "right", scale: true, min: null, max: null,
    axisLine: { show: false }, axisTick: { show: false },
    splitNumber: layout.compact ? Math.max(1, Math.floor(layout.main.height / 25)) : 5,
    axisLabel: { color: chartColors.text, fontSize: 10, hideOverlap: layout.compact },
    splitLine: { lineStyle: { color: chartColors.grid, type: "dotted" } },
  }];
  definitions.forEach((definition, index) => {
    const gridIndex = index + 1;
    const { top, height } = layout.subs[index];
    const formatAxisLabel = definition.formatAxisLabel;
    grids.push({ id: `sub-grid-${gridIndex}`, ...drawingInsets, top, height });
    xAxes.push(xAxis(`sub-x-${gridIndex}`, gridIndex));
    yAxes.push({
      id: `sub-y-${gridIndex}`, gridIndex, scale: !definition.yAxis, min: null, max: null, ...(definition.yAxis ?? {}), position: "right",
      axisLine: { show: false }, axisTick: { show: false },
      splitNumber: layout.compact ? Math.max(1, Math.floor(height / 18)) : 5,
      axisLabel: { color: chartColors.text, fontSize: 9, formatter: formatAxisLabel ?? null,
        hideOverlap: layout.compact, showMinLabel: height < 25 ? false : null },
      splitLine: { lineStyle: { color: chartColors.grid, type: "dotted" } },
    });
  });
  // dataZoom 只让可见日期参与坐标轴范围，前后缓冲不会扩大价格或指标轴。
  return {
    animation: false, grid: grids,
    dataZoom: [{
      id: "daily-window", type: "inside", xAxisIndex: xAxes.map((_, index) => index),
      startValue: window.visibleStart, endValue: window.visibleEnd, filterMode: "filter",
      zoomOnMouseWheel: false, moveOnMouseMove: false, moveOnMouseWheel: false, disabled: true,
    }],
    xAxis: xAxes, yAxis: yAxes,
    series: data ? data.series.map((item) => item.id === "daily-candles" ? { ...item, barWidth } : item)
      : [{ id: "daily-candles", barWidth }],
  };
}

function DailyDetailChart(props: ChartProps) {
  const { rows, opening, viewport, plotWidth, viewLocked, onPan } = props;
  const pickingBar = Boolean(props.onPickBar);
  const dates = useMemo(() => rows.map((row) => row.date), [rows]);
  const timelineDates = useMemo(() => chartDatesWithOpening(dates, opening?.date), [dates, opening?.date]);
  const indices = useMemo(() => new Map(dates.map((date, index) => [date, index])), [dates]);
  const range = useMemo(() => resolveViewport(timelineDates, viewport, plotWidth),
    [timelineDates, viewport.barSpacing, viewport.endDate, plotWidth]);
  const revealedRange = revealedChartRange(range, dates.length);
  const geometryRef = useRef<ChartGeometry>({ dates, indices, range: revealedRange });
  const dateDataRef = useRef({ dates, indices, timelineDates });
  dateDataRef.current = { dates, indices, timelineDates };
  const stageRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const readoutsRef = useRef<HTMLDivElement>(null);
  const crosshairRef = useRef<HTMLDivElement>(null);
  const crosshairValueConnectorRef = useRef<SVGSVGElement>(null);
  const cursorPlotsRef = useRef<CursorPlot[]>([]);
  const moveCursorRef = useRef<((point: ChartPoint) => void) | null>(null);
  const doubleClickRef = useRef<((point: ChartPoint) => void) | null>(null);
  const pointerMoveRef = useRef<((event: ChartPointerEvent) => void) | null>(null);
  const pendingPointerRef = useRef<ChartPointerEvent | null>(null);
  const pointerFrameRef = useRef<number | null>(null);
  const flushPointerMoveRef = useRef<(() => void) | null>(null);
  const chartRef = useRef<ReturnType<typeof echarts.init> | null>(null);
  const mainPlotRef = useRef<PlotBounds | null>(null);
  const drawingPlotRef = useRef<ChartPricePlot | null>(null);
  const drawingPointerRef = useRef<ChartPoint | null>(null);
  const drawingPressRef = useRef<DrawingPress | null>(null);
  const drawingDragRef = useRef<DrawingObjectDrag | null>(null);
  const dragRef = useRef<RangeDrag | null>(null);
  const eraserDragRef = useRef<EraserDrag | null>(null);
  const rulerDragRef = useRef<RulerDrag | null>(null);
  const panDragRef = useRef<PanDrag | null>(null);
  const suppressDoubleClickRef = useRef(false);
  const [selection, setSelection] = useState<RangeSelection | null>(null);
  const [pricePlot, setPricePlot] = useState<ChartPricePlot | null>(null);
  const drawingPlot = pricePlot?.width ? pricePlot : null;
  const [drawingHover, setDrawingHover] = useState<DrawingHoverPoint | null>(null);
  const [drawingHoverTarget, setDrawingHoverTarget] = useState<DrawingHoverTarget | null>(null);
  const drawingHoverTargetRef = useRef<DrawingHoverTarget | null>(null);
  const [drawingMove, setDrawingMove] = useState<DrawingMovePreview | null>(null);
  const [eraseBox, setEraseBox] = useState<DrawingArea | null>(null);
  const [measurement, setMeasurement] = useState<DrawingMeasurement | null>(null);
  const projectedDrawings = useMemo(() => drawingPlot ? projectDrawings(drawingPlot, props.drawings) : [], [drawingPlot, props.drawings]);
  const projectedRef = useRef({ plot: drawingPlot, drawings: projectedDrawings });
  projectedRef.current = { plot: drawingPlot, drawings: projectedDrawings };
  const displayedDrawings = useMemo(() => {
    if (!drawingPlot || !drawingMove?.drawing) return projectedDrawings;
    const [preview] = projectDrawings(drawingPlot, [drawingMove.drawing]);
    return projectedDrawings.map((item) => item.drawing.id === drawingMove.id ? preview : item);
  }, [drawingMove, drawingPlot, projectedDrawings]);
  const eraseHits = useMemo(() => new Set(props.eraserActive && eraseBox && drawingPlot
    ? eraseTargets(projectedDrawings, drawingPlot, eraseBox) : []), [drawingPlot, eraseBox, projectedDrawings, props.eraserActive]);
  const currentPrice = props.currentPrice;
  const currentPriceY = pricePlot && currentPrice != null && Number.isFinite(currentPrice)
    ? priceToPlotY(pricePlot, currentPrice) : null;
  const axisLabels = useMemo(() => {
    if (!pricePlot) return [];
    const boxPrices = displayedDrawings.flatMap(({ drawing, lines }) => drawing.type === "box"
      ? lines.map((line) => ({
        id: `${drawing.id}-${line.edgeIndex}`, price: line.startPrice, y: pricePlot.top + line.start.y,
        color: eraseHits.has(drawing.id) ? "var(--color-error)" : drawing.appearance.color,
      })) : []);
    if (currentPriceY !== null && currentPrice != null) {
      boxPrices.unshift({ id: "current", price: currentPrice, y: currentPriceY, color: "var(--detail-current-price)" });
    }
    return layoutPriceAxisLabels(boxPrices, pricePlot);
  }, [currentPrice, currentPriceY, displayedDrawings, eraseHits, pricePlot]);
  const axisLabelCenters = useMemo(() => axisLabels.map(({ center }) => center), [axisLabels]);
  const axisLabelCentersRef = useRef(axisLabelCenters);
  axisLabelCentersRef.current = axisLabelCenters;
  const propsRef = useRef(props);
  const renderRef = useRef<(() => void) | null>(null);
  const resetInfoRef = useRef<(() => void) | null>(null);
  const hoveredDateRef = useRef<string | null>(null);
  const cursorPositionRef = useRef<ChartPoint | null>(null);
  const cursorInsideRef = useRef(false);
  const infoIndexRef = useRef(-1);
  const infoDateRef = useRef<string | null>(null);
  propsRef.current = props;

  const notifyInfoDate = useCallback((date: string | null) => {
    if (date === infoDateRef.current) return;
    infoDateRef.current = date;
    propsRef.current.onInfoDateChange(date);
  }, []);

  const cancelPointerMove = useCallback(() => {
    if (pointerFrameRef.current !== null) cancelAnimationFrame(pointerFrameRef.current);
    pointerFrameRef.current = null;
    pendingPointerRef.current = null;
  }, []);

  const flushPointerMove = useCallback(() => {
    if (pointerFrameRef.current !== null) cancelAnimationFrame(pointerFrameRef.current);
    pointerFrameRef.current = null;
    const event = pendingPointerRef.current;
    pendingPointerRef.current = null;
    if (!event) return;
    const started = performance.now();
    pointerMoveRef.current?.(event);
    const surface = surfaceRef.current;
    if (surface) {
      surface.dataset.pointerUpdateCount = String(Number(surface.dataset.pointerUpdateCount ?? 0) + 1);
      surface.dataset.pointerMs = (performance.now() - started).toFixed(2);
    }
  }, []);
  flushPointerMoveRef.current = flushPointerMove;

  const queuePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.buttons !== 0) { event.preventDefault(); event.stopPropagation(); }
    // React 事件离开回调后会清除 currentTarget，仅保存本帧需要的字段。
    pendingPointerRef.current = {
      pointerId: event.pointerId, isPrimary: event.isPrimary, button: event.button, buttons: event.buttons,
      clientX: event.clientX, clientY: event.clientY, currentTarget: event.currentTarget, target: event.target,
      preventDefault: () => {}, stopPropagation: () => {},
    };
    if (pointerFrameRef.current === null) pointerFrameRef.current = requestAnimationFrame(flushPointerMove);
  };

  const showDrawingAnchors = useCallback((hit: DrawingHit | null) => {
    const current = drawingHoverTargetRef.current;
    if (current?.id === hit?.drawing.id && current?.kind === hit?.kind) return;
    const next = hit ? { id: hit.drawing.id, kind: hit.kind } : null;
    drawingHoverTargetRef.current = next;
    setDrawingHoverTarget(next);
  }, []);

  const drawingUnderPointer = useCallback(({ offsetX, offsetY }: ChartPoint) => {
    const { plot, drawings } = projectedRef.current;
    if (!plot || plot !== drawingPlotRef.current) return null;
    return drawingAtPoint(drawings, plot, offsetX, offsetY, drawingHoverTargetRef.current?.id ?? null);
  }, []);

  const clearSelection = useCallback(() => {
    const pointerId = dragRef.current?.pointerId;
    dragRef.current = null;
    if (pointerId !== undefined && surfaceRef.current?.hasPointerCapture(pointerId)) {
      surfaceRef.current.releasePointerCapture(pointerId);
    }
    setSelection(null);
  }, []);

  const stopPan = useCallback(() => {
    const pointerId = panDragRef.current?.pointerId;
    panDragRef.current = null;
    if (pointerId !== undefined && surfaceRef.current?.hasPointerCapture(pointerId)) {
      surfaceRef.current.releasePointerCapture(pointerId);
    }
  }, []);

  const cancelEraseDrag = useCallback(() => {
    const drag = eraserDragRef.current;
    if (!drag) return;
    eraserDragRef.current = null;
    if (surfaceRef.current?.hasPointerCapture(drag.pointerId)) {
      surfaceRef.current.releasePointerCapture(drag.pointerId);
    }
    setEraseBox(null);
  }, []);

  const cancelDrawingMove = useCallback(() => {
    const drag = drawingDragRef.current;
    if (!drag) return;
    drawingDragRef.current = null;
    if (surfaceRef.current?.hasPointerCapture(drag.pointerId)) {
      surfaceRef.current.releasePointerCapture(drag.pointerId);
    }
    if (drag.active) setDrawingMove(null);
  }, []);

  const cancelRulerDrag = useCallback(() => {
    const drag = rulerDragRef.current;
    if (!drag) return;
    rulerDragRef.current = null;
    if (surfaceRef.current?.hasPointerCapture(drag.pointerId)) {
      surfaceRef.current.releasePointerCapture(drag.pointerId);
    }
    setMeasurement(null);
  }, []);

  const pointerPosition = (event: ChartPointerEvent): ChartPoint => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return { offsetX: event.clientX - bounds.left, offsetY: event.clientY - bounds.top };
  };

  const resetDrawingPointer = useCallback(() => {
    drawingPressRef.current = null;
    drawingPointerRef.current = null;
    setDrawingHover(null);
    showDrawingAnchors(null);
  }, [showDrawingAnchors]);

  const startRuler = (event: ChartPointerEvent) => {
    if (event.button !== 0 || !event.isPrimary || rulerDragRef.current || panDragRef.current) return;
    const plot = drawingPlotRef.current;
    const chart = chartRef.current;
    const point = drawingPointAt(chart, plot, pointerPosition(event), propsRef.current, null)?.point;
    if (!plot || !point) return;
    clearSelection();
    rulerDragRef.current = { pointerId: event.pointerId, plot, start: point };
    resetInfoRef.current?.();
    suppressDoubleClickRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
    event.stopPropagation();
    setMeasurement({ start: point, end: point });
  };

  const moveRuler = (event: ChartPointerEvent) => {
    const drag = rulerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (event.buttons !== 1 || drawingPlotRef.current !== drag.plot) {
      cancelRulerDrag();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const { offsetX, offsetY } = pointerPosition(event);
    const { left, top, width, height } = drag.plot;
    const pointer = {
      offsetX: Math.max(left, Math.min(left + width, offsetX)),
      offsetY: Math.max(top, Math.min(top + height, offsetY)),
    };
    const end = drawingPointAt(chartRef.current, drag.plot, pointer, propsRef.current, null)?.point;
    if (end) setMeasurement({ start: drag.start, end });
  };

  const finishRuler = (event: ChartPointerEvent) => {
    if (rulerDragRef.current?.pointerId !== event.pointerId) return;
    cancelRulerDrag();
    event.preventDefault();
    event.stopPropagation();
  };

  const startDrawingMove = (event: ChartPointerEvent): boolean => {
    if (event.button !== 0 || !event.isPrimary || (event.target as HTMLElement).closest(".detail-range-menu")) return false;
    const plot = drawingPlotRef.current;
    const start = pointerPosition(event);
    const hit = drawingUnderPointer(start);
    if (!plot || !hit) return false;
    clearSelection();
    suppressDoubleClickRef.current = false;
    drawingDragRef.current = { pointerId: event.pointerId, start, plot, hit, active: false };
    return true;
  };

  const drawingMoveAt = ({ start, plot, hit }: DrawingObjectDrag, pointer: ChartPoint): SavedDrawing | null => {
    const current = propsRef.current;
    const chart = chartRef.current;
    if (drawingPlotRef.current !== plot || current.drawingDraft || current.eraserActive || current.rulerActive
      || !current.drawings.includes(hit.drawing)
      || !chart?.containPixel({ gridIndex: 0 }, [pointer.offsetX, pointer.offsetY])) return null;

    const dx = pointer.offsetX - start.offsetX;
    const dy = pointer.offsetY - start.offsetY;
    if (hit.kind === "anchor") {
      // 保留按下位置与锚点中心的距离，拖动时锚点不会跳到鼠标正下方。
      const { anchor } = hit;
      const target = { offsetX: plot.left + anchor.x + dx, offsetY: plot.top + anchor.y + dy };
      const point = drawingPointAt(chart, plot, target, current, hit.drawing, anchor.index)?.point;
      return point ? moveDrawingAnchor(hit.drawing, plot.dates, anchor.index, point) : null;
    }
    const barSpacing = plot.width / (plot.endIndex - plot.startIndex + 1);
    const barDelta = Math.sign(dx) * Math.round(Math.abs(dx) / barSpacing);
    const priceDelta = -dy * (plot.priceAtTop - plot.priceAtBottom) / plot.height;
    return moveDrawing(hit.drawing, plot.dates, barDelta, priceDelta, hit.edgeIndex);
  };

  const moveDrawingObject = (event: ChartPointerEvent) => {
    const drag = drawingDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if ((event.buttons & 1) === 0) {
      cancelDrawingMove();
      return;
    }
    const pointer = pointerPosition(event);
    if (!drag.active) {
      if (Math.hypot(pointer.offsetX - drag.start.offsetX, pointer.offsetY - drag.start.offsetY) < DRAWING_CLICK_DISTANCE) return;
      drag.active = true;
      suppressDoubleClickRef.current = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      resetInfoRef.current?.();
    }
    event.preventDefault();
    event.stopPropagation();
    setDrawingMove({ id: drag.hit.drawing.id, drawing: drawingMoveAt(drag, pointer) });
  };

  const finishDrawingMove = (event: ChartPointerEvent) => {
    const drag = drawingDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId || event.button !== 0) return;
    const drawing = drag.active ? drawingMoveAt(drag, pointerPosition(event)) : null;
    cancelDrawingMove();
    if (!drag.active) return;
    event.preventDefault();
    event.stopPropagation();
    if (drawing?.points.some((point, index) => {
      const original = drag.hit.drawing.points[index];
      return point.date !== original.date || point.price !== original.price;
    })) propsRef.current.onMoveDrawing(drawing);
  };

  const startDrawing = (event: ChartPointerEvent) => {
    if (event.button !== 0 || !event.isPrimary || drawingPressRef.current || propsRef.current.drawingDatePick?.saving) return;
    const start = pointerPosition(event);
    if (!drawingPointAt(chartRef.current, drawingPlotRef.current, start, propsRef.current)) return;
    drawingPressRef.current = { pointerId: event.pointerId, start };
    suppressDoubleClickRef.current = true;
    event.preventDefault();
  };

  const moveDrawingPointer = (event: ChartPointerEvent) => {
    if (!event.isPrimary) return;
    const pointer = pointerPosition(event);
    const press = drawingPressRef.current;
    if (press?.pointerId === event.pointerId
      && Math.hypot(pointer.offsetX - press.start.offsetX, pointer.offsetY - press.start.offsetY) >= DRAWING_CLICK_DISTANCE) {
      drawingPressRef.current = null;
    }
    drawingPointerRef.current = pointer;
    setDrawingHover(drawingPointAt(chartRef.current, drawingPlotRef.current, pointer, propsRef.current));
  };

  const finishDrawingPress = (event: ChartPointerEvent) => {
    const press = drawingPressRef.current;
    if (press?.pointerId !== event.pointerId || event.button !== 0) return;
    drawingPressRef.current = null;
    const pointer = pointerPosition(event);
    if (Math.hypot(pointer.offsetX - press.start.offsetX, pointer.offsetY - press.start.offsetY) >= DRAWING_CLICK_DISTANCE) return;
    const current = propsRef.current;
    const point = drawingPointAt(chartRef.current, drawingPlotRef.current, pointer, current)?.point;
    if (!point) return;
    if (current.onPickBar) {
      resetDrawingPointer();
      current.onPickBar(point.date);
    } else if (current.drawingDatePick) {
      const input = drawingInputAtDate(current.drawingDatePick, point.date, dateDataRef.current.indices);
      if (!input || current.drawingDatePick.saving) return;
      resetDrawingPointer();
      current.drawingDatePick.onSelect(input);
    } else if (current.drawingDraft && canPlaceDrawingPoint(current.drawingDraft, point)) {
      setDrawingHover(null);
      current.onDrawingPoint(point);
    }
  };

  const startErase = (event: ChartPointerEvent) => {
    if (event.button !== 0 || !event.isPrimary || eraserDragRef.current) return;
    const start = pointerPosition(event);
    const plot = drawingPlotRef.current;
    if (!plot || start.offsetX > plot.left + plot.width
      || !chartRef.current?.containPixel({ gridIndex: 0 }, [start.offsetX, start.offsetY])) return;
    eraserDragRef.current = { pointerId: event.pointerId, start, plot };
    resetInfoRef.current?.();
    suppressDoubleClickRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
    event.stopPropagation();
  };

  const moveErase = (event: ChartPointerEvent) => {
    const drag = eraserDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if ((event.buttons & 1) === 0) {
      cancelEraseDrag();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setEraseBox(eraseBoxAt(drag, pointerPosition(event)));
  };

  const finishErase = (event: ChartPointerEvent) => {
    const drag = eraserDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId || event.button !== 0) return;
    const area = drawingPlotRef.current === drag.plot && drawingPlot === drag.plot
      ? eraseBoxAt(drag, pointerPosition(event)) : null;
    cancelEraseDrag();
    event.preventDefault();
    event.stopPropagation();
    if (!area || !propsRef.current.eraserActive) return;
    const ids = eraseTargets(projectedDrawings, drag.plot, area);
    if (ids.length) propsRef.current.onEraseDrawings(ids);
  };

  const selectionAt = (start: ChartPoint, end: ChartPoint, finished: boolean): RangeSelection | null => {
    const chart = chartRef.current;
    const plot = mainPlotRef.current;
    if (!chart || !plot) return null;
    const clampX = (value: number) => Math.max(plot.left, Math.min(plot.left + plot.width - 0.01, value));
    const clampY = (value: number) => Math.max(plot.top, Math.min(plot.top + plot.height, value));
    const current = propsRef.current;
    const currentRange = geometryRef.current.range;
    const dateIndex = (x: number) => chartIndexAtPixel(x, plot.left, plot.width, currentRange);
    const left = Math.min(clampX(start.offsetX), clampX(end.offsetX));
    const right = Math.max(clampX(start.offsetX), clampX(end.offsetX));
    const top = Math.min(clampY(start.offsetY), clampY(end.offsetY));
    const bottom = Math.max(clampY(start.offsetY), clampY(end.offsetY));
    const first = dateIndex(left);
    const last = dateIndex(right);
    if (!current.rows[first] || !current.rows[last]) return null;
    return {
      left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top),
      startDate: current.rows[first].date, endDate: current.rows[last].date,
      count: last - first + 1, finished,
    };
  };
  const startSelection = (event: ChartPointerEvent) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest(".detail-range-menu")) return;
    clearSelection();
    suppressDoubleClickRef.current = false;
    const start = pointerPosition(event);
    const plot = mainPlotRef.current;
    if (!plot || start.offsetX > plot.left + plot.width
      || !chartRef.current?.containPixel({ gridIndex: 0 }, [start.offsetX, start.offsetY])) return;
    dragRef.current = { pointerId: event.pointerId, start, active: false };
  };
  const moveSelection = (event: ChartPointerEvent) => {
    const drag = dragRef.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    if ((event.buttons & 1) === 0) {
      clearSelection();
      return;
    }
    const point = pointerPosition(event);
    if (!drag.active && Math.hypot(point.offsetX - drag.start.offsetX, point.offsetY - drag.start.offsetY) < 4) return;
    drag.active = true;
    suppressDoubleClickRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    resetInfoRef.current?.();
    event.preventDefault();
    event.stopPropagation();
    setSelection(selectionAt(drag.start, point, false));
  };
  const finishSelection = (event: ChartPointerEvent) => {
    const drag = dragRef.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    const next = drag.active ? selectionAt(drag.start, pointerPosition(event), true) : null;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (!drag.active) return;
    event.preventDefault();
    event.stopPropagation();
    resetInfoRef.current?.();
    setSelection(next && next.count >= 2 ? next : null);
  };

  const startPan = (event: ChartPointerEvent) => {
    if (event.button !== 1 || (event.target as HTMLElement).closest(".detail-range-menu")) return;
    // 取消中键的浏览器自动滚屏，锁定视角时也保持页面不动。
    event.preventDefault();
    event.stopPropagation();
    const current = propsRef.current;
    const point = pointerPosition(event);
    if (current.viewLocked || current.plotWidth <= 0
      || !Array.from({ length: current.activeSubCharts.length + 1 }, (_, index) => index)
      .some((index) => chartRef.current?.containPixel({ gridIndex: index }, [point.offsetX, point.offsetY]))) return;
    clearSelection();
    cancelEraseDrag();
    cancelDrawingMove();
    cancelRulerDrag();
    resetDrawingPointer();
    panDragRef.current = {
      pointerId: event.pointerId, lastX: event.clientX,
      pixelsPerBar: Math.min(current.viewport.barSpacing, current.plotWidth),
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    suppressDoubleClickRef.current = true;
    cursorInsideRef.current = false;
    hoveredDateRef.current = null;
    current.onFocusDateChange(null);
    resetInfoRef.current?.();
  };
  const movePan = (event: ChartPointerEvent) => {
    const drag = panDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if ((event.buttons & 4) === 0 || propsRef.current.viewLocked) {
      stopPan();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const shift = Math.trunc((drag.lastX - event.clientX) / drag.pixelsPerBar);
    if (shift !== 0) {
      // 保留不足一根的像素余量；历史前插后继续按原间距拖动。
      drag.lastX -= shift * drag.pixelsPerBar;
      propsRef.current.onPan(shift);
    }
  };
  const finishPan = (event: ChartPointerEvent) => {
    if (panDragRef.current?.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    stopPan();
  };

  pointerMoveRef.current = (event) => {
    const current = propsRef.current;
    if (panDragRef.current) movePan(event);
    else if (current.drawingDatePick) moveDrawingPointer(event);
    else if (current.rulerActive) moveRuler(event);
    else if (current.eraserActive) moveErase(event);
    else if (current.drawingDraft) moveDrawingPointer(event);
    else if (drawingDragRef.current) moveDrawingObject(event);
    else moveSelection(event);
    moveCursorRef.current?.(pointerPosition(event));
  };

  useEffect(() => {
    const container = containerRef.current;
    const stage = stageRef.current;
    const readouts = readoutsRef.current;
    const crosshair = crosshairRef.current;
    const valueConnector = crosshairValueConnectorRef.current;
    if (!container || !stage || !readouts || !crosshair || !valueConnector) return;
    const chart = echarts.init(container, undefined, { renderer: "canvas" });
    chartRef.current = chart;
    const [vertical, horizontal, dateLabel, valueLabel, tooltip] = Array.from(crosshair.children) as HTMLElement[];
    let frame: number | null = null;
    let chartWidth = container.clientWidth;
    let chartHeight = container.clientHeight;
    let chartPlotRight = 0;
    let layoutKey = "";
    let seriesKey = "";
    let lastRows: DailyBar[] | null = null;
    let lastOpeningPrice: number | undefined;
    let lastCurrentPrice: number | null | undefined;
    let lastDates: string[] | null = null;
    let lastValues: ChartProps["movingAverageValues"] | null = null;
    let lastSignalKey = "";
    let lastWindow: ChartWindow | null = null;
    let renderCount = 0;
    let focusDate: string | null = null;
    let infoElements: Array<{ definition: SubChartDefinition; title: HTMLElement; items: HTMLElement[] }> = [];
    const getInsets = () => {
      const styles = getComputedStyle(container);
      return {
        left: parseFloat(styles.getPropertyValue("--detail-chart-left")),
        right: parseFloat(styles.getPropertyValue("--detail-chart-right")),
      };
    };
    const updateInfo = (index: number, force = false) => {
      const current = propsRef.current;
      notifyInfoDate(current.rows[index]?.date ?? null);
      if (!force && index === infoIndexRef.current) return;
      infoIndexRef.current = index;
      for (const { definition, title, items } of infoElements) {
        const info = definition.buildInfo(current.rows[index], current.rows[index - 1]);
        title.textContent = info.title;
        info.items.forEach((item, position) => {
          const element = items[position];
          element.textContent = `${item.label}:${item.value}`;
          element.style.color = item.color;
        });
      }
      const row = current.rows[index];
      tooltip.textContent = row ? [formatChartDate(row.date, current),
        `开 ${row.open.toFixed(2)}　高 ${row.high.toFixed(2)}　低 ${row.low.toFixed(2)}　收 ${row.close.toFixed(2)}`,
        `成交量 ${formatVolumeHands(row.volume_shares / 100)}`,
      ].join("\n") : "";
      if (row && current.signalRanges?.length) {
        appendSignalInfo(tooltip, detailSignalsAtDate(current.signalRanges, row.date, current.calendarPeriod));
      }
    };
    const dateAtPoint = ({ offsetX, offsetY }: ChartPoint) => {
      const plot = cursorPlotsRef.current.find((item) => offsetX >= item.left && offsetX <= item.left + item.width
        && offsetY >= item.top && offsetY <= item.top + item.height);
      if (!plot) return null;
      const { dates, range } = geometryRef.current;
      const index = chartIndexAtPixel(offsetX, plot.left, plot.width, range);
      return dates[index] ? { index, date: dates[index], plot } : null;
    };
    const hidePointer = () => { crosshair.hidden = true; };
    const changeFocusDate = (date: string | null) => {
      if (date === focusDate) return;
      focusDate = date;
      propsRef.current.onFocusDateChange(date);
    };
    const resetInfo = () => {
      cursorInsideRef.current = false;
      hoveredDateRef.current = null;
      showDrawingAnchors(null);
      hidePointer();
      if (!propsRef.current.crosshairEnabled) changeFocusDate(null);
      updateInfo(geometryRef.current.range.endIndex);
    };
    resetInfoRef.current = resetInfo;
    const moveCursor = (event: ChartPoint) => {
      if (dragRef.current?.active || panDragRef.current || eraserDragRef.current
        || drawingDragRef.current?.active || rulerDragRef.current) return null;
      const target = dateAtPoint(event);
      if (!target) {
        resetInfo();
        return null;
      }
      cursorInsideRef.current = true;
      cursorPositionRef.current = event;
      hoveredDateRef.current = target.date;
      const current = propsRef.current;
      changeFocusDate(current.crosshairEnabled && !current.rulerActive ? target.date : null);
      updateInfo(target.index);
      if (current.crosshairEnabled && !current.drawingDraft && !current.drawingDatePick && !current.eraserActive && !current.rulerActive) {
        const { range } = geometryRef.current;
        const { plot } = target;
        const x = plot.left + (target.index - range.startIndex + 0.5) * plot.width / range.visibleBars;
        const value = plot.max - (event.offsetY - plot.top) * (plot.max - plot.min) / plot.height;
        vertical.style.left = `${x}px`;
        horizontal.style.left = `${plot.left}px`;
        horizontal.style.top = `${event.offsetY}px`;
        horizontal.style.width = `${plot.width}px`;
        dateLabel.textContent = formatChartDate(target.date, current);
        const labelInset = dateLabel.offsetWidth / 2;
        dateLabel.style.left = `${Math.max(labelInset, Math.min(chartWidth - labelInset, x))}px`;
        const main = plot.gridIndex === 0;
        const center = main
          ? nearestPriceLabelCenter(event.offsetY, plot, axisLabelCentersRef.current)
          : Math.max(plot.top, Math.min(plot.top + plot.height - PRICE_AXIS_LABEL_HEIGHT,
            event.offsetY - PRICE_AXIS_LABEL_HEIGHT / 2)) + PRICE_AXIS_LABEL_HEIGHT / 2;
        valueLabel.hidden = center === null;
        valueConnector.style.display = main && center !== null && center !== event.offsetY ? "" : "none";
        if (center !== null) {
          valueLabel.textContent = plot.format ? plot.format(value) : value.toFixed(main ? 2 : 3);
          valueLabel.style.top = `${center - PRICE_AXIS_LABEL_HEIGHT / 2}px`;
          const connector = priceAxisConnectorStyle(event.offsetY, center);
          valueConnector.style.top = `${connector.top}px`;
          valueConnector.style.height = `${connector.height}px`;
          valueConnector.style.transform = connector.transform;
        }
        tooltip.style.left = `${Math.max(0, Math.min(chartWidth - 320, event.offsetX + 18))}px`;
        crosshair.hidden = false;
        tooltip.style.top = `${Math.max(0, Math.min(chartHeight - tooltip.offsetHeight, event.offsetY + 18))}px`;
      } else hidePointer();
      return target;
    };
    moveCursorRef.current = (point) => {
      const current = propsRef.current;
      if (!drawingDragRef.current) {
        showDrawingAnchors(current.drawingDraft || current.drawingDatePick || current.eraserActive || current.rulerActive || dragRef.current?.active || panDragRef.current
          ? null : drawingUnderPointer(point));
      }
      moveCursor(point);
    };
    const render = () => {
      frame = null;
      const started = performance.now();
      const current = propsRef.current;
      const { dates, indices, timelineDates } = dateDataRef.current;
      const insets = getInsets();
      const width = Math.max(0, container.clientWidth - insets.left - insets.right);
      if (!Number.isFinite(width)) return;
      current.onPlotWidthChange(width);
      if (width === 0) {
        drawingPlotRef.current = null;
        setPricePlot(null);
        hidePointer();
        notifyInfoDate(null);
        return;
      }
      const range = resolveViewport(timelineDates, current.viewport, width);
      const revealedRange = revealedChartRange(range, dates.length);
      const showsOpening = range !== revealedRange;
      geometryRef.current = { dates, indices, range: revealedRange };
      const window = chartWindow(timelineDates.length, range);
      const definitions = activeDefinitions(current.activeSubCharts);
      const layout = detailPlotLayout(container.clientHeight, definitions.length);
      const definitionKey = current.activeSubCharts.join(",");
      const nextSeriesKey = `${definitionKey}|${current.movingAverageLines.map((line) => `${line.slot}:${line.period}:${line.color}`).join(",")}`;
      const nextSignalKey = JSON.stringify(current.signalRanges ?? []);
      const dataChanged = current.rows !== lastRows || timelineDates !== lastDates || current.opening?.price !== lastOpeningPrice
        || current.currentPrice !== lastCurrentPrice
        || current.movingAverageValues !== lastValues || nextSeriesKey !== seriesKey || nextSignalKey !== lastSignalKey
        || !lastWindow || window.startIndex !== lastWindow.startIndex || window.endIndex !== lastWindow.endIndex;
      const nextLayoutKey = [container.clientWidth, container.clientHeight, insets.left, insets.right,
        range.startIndex, range.endIndex, current.viewport.barSpacing, definitionKey].join("|");
      const layoutChanged = nextLayoutKey !== layoutKey;
      if (dataChanged || layoutChanged) {
        cancelEraseDrag();
        cancelDrawingMove();
        cancelRulerDrag();
        let data: { dates: string[]; series: Array<Record<string, unknown>> } | undefined;
        if (dataChanged) {
          const slice = current.rows.slice(window.startIndex, window.endIndex);
          const series = chartSeries(
            slice, definitions, current.movingAverageLines, current.movingAverageValues,
            current.signalRanges, current.calendarPeriod,
          );
          const windowDates = timelineDates.slice(window.startIndex, window.endIndex);
          if (current.currentPrice !== null && current.currentPrice !== undefined && Number.isFinite(current.currentPrice)) {
            // 让当前价参与主图纵轴范围，实际虚线由 DOM 叠加层绘制，避免干扰鼠标事件和绘图命中。
            series.push({ id: "current-price-scale", type: "line", data: windowDates.map(() => current.currentPrice),
              symbol: "none", lineStyle: { opacity: 0 }, silent: true });
          }
          if (current.opening && window.endIndex > dates.length) {
            // 开盘日只占类别槽。价格参与纵轴范围，开盘短线由 DOM 叠加层绘制。
            series.push({ id: "opening-price", type: "line", data: [...slice.map(() => null), current.opening.price],
              symbol: "none", lineStyle: { opacity: 0 }, silent: true });
          }
          data = { dates: windowDates, series };
        }
        if (container.clientWidth !== chartWidth || container.clientHeight !== chartHeight) {
          chartWidth = container.clientWidth;
          chartHeight = container.clientHeight;
          chart.resize({ width: chartWidth, height: chartHeight });
        }
        chart.setOption(chartOption(chartWidth, current.viewport, range, layout, window, definitions, insets, data),
          dataChanged ? { replaceMerge: ["series", "xAxis", "yAxis", "grid"] } : {});
        lastRows = current.rows;
        lastDates = timelineDates;
        lastOpeningPrice = current.opening?.price;
        lastCurrentPrice = current.currentPrice;
        lastValues = current.movingAverageValues;
        lastSignalKey = nextSignalKey;
        lastWindow = window;
        seriesKey = nextSeriesKey;
        layoutKey = nextLayoutKey;
        renderCount += 1;
        if (surfaceRef.current) {
          surfaceRef.current.dataset.chartBars = String(Math.min(window.endIndex, dates.length) - window.startIndex);
          surfaceRef.current.dataset.chartRenderCount = String(renderCount);
        }
        const spacing = Math.min(current.viewport.barSpacing, width);
        chartPlotRight = chartWidth - insets.right;
        const mainPlot = { left: chartPlotRight - range.visibleBars * spacing,
          width: revealedRange.visibleBars * spacing, ...layout.main };
        mainPlotRef.current = mainPlot.width > 0 ? mainPlot : null;
        cursorPlotsRef.current = [mainPlot, ...layout.subs.map(({ top, height }) => ({ ...mainPlot, top, height }))]
          .map((plot, gridIndex) => ({ ...plot, gridIndex,
          max: Number(chart.convertFromPixel({ yAxisIndex: gridIndex }, plot.top)),
          min: Number(chart.convertFromPixel({ yAxisIndex: gridIndex }, plot.top + plot.height)),
          format: gridIndex > 0 ? definitions[gridIndex - 1].formatAxisLabel : undefined,
        }));
        const pricePlot = cursorPlotsRef.current[0];
        const nextPlot: ChartPricePlot | null = Number.isFinite(pricePlot.max) && Number.isFinite(pricePlot.min) && pricePlot.max > pricePlot.min
          ? { ...mainPlot, startIndex: revealedRange.startIndex, endIndex: revealedRange.endIndex,
            priceAtTop: pricePlot.max, priceAtBottom: pricePlot.min, dates,
            openingDate: showsOpening ? current.opening?.date : undefined,
            openingX: showsOpening ? chartPlotRight - spacing / 2 : undefined }
          : null;
        const previousPlot = drawingPlotRef.current;
        if (!previousPlot || !nextPlot || previousPlot.dates !== dates || Object.keys(nextPlot)
          .some((key) => nextPlot[key as keyof ChartPricePlot] !== previousPlot[key as keyof ChartPricePlot])) {
          drawingPlotRef.current = nextPlot?.width ? nextPlot : null;
          setPricePlot(nextPlot);
        }
        if (layoutChanged) {
          readouts.replaceChildren();
          infoElements = definitions.map((definition, index) => {
            const element = document.createElement("div");
            element.className = "detail-subchart-readout";
            element.style.left = `${insets.left + 2}px`;
            element.style.right = `${insets.right + 2}px`;
            element.style.top = `${layout.subs[index].readoutTop}px`;
            const title = document.createElement("span");
            const items = definition.buildInfo(null, null).items.map(() => document.createElement("span"));
            element.append(title, ...items);
            readouts.append(element);
            return { definition, title, items };
          });
          const lastPlot = cursorPlotsRef.current[cursorPlotsRef.current.length - 1];
          vertical.style.top = `${layout.main.top}px`;
          vertical.style.height = `${lastPlot.top + lastPlot.height - layout.main.top}px`;
          dateLabel.style.top = `${lastPlot.top + lastPlot.height - 20}px`;
        }
        const hoverIndex = cursorInsideRef.current && hoveredDateRef.current ? indices.get(hoveredDateRef.current) ?? -1 : -1;
        const index = hoverIndex >= revealedRange.startIndex && hoverIndex <= revealedRange.endIndex
          ? hoverIndex : revealedRange.endIndex;
        updateInfo(index, true);
        if ((current.drawingDraft || current.drawingDatePick) && drawingPointerRef.current && !panDragRef.current) {
          setDrawingHover(drawingPointAt(chart, drawingPlotRef.current, drawingPointerRef.current, current));
        }
        showDrawingAnchors(null);
      }
      hidePointer();
      if (cursorInsideRef.current && cursorPositionRef.current) moveCursor(cursorPositionRef.current);
      if ((dataChanged || layoutChanged) && surfaceRef.current) {
        surfaceRef.current.dataset.chartRenderMs = (performance.now() - started).toFixed(2);
      }
    };
    const scheduleRender = () => { if (frame === null) frame = requestAnimationFrame(render); };
    renderRef.current = scheduleRender;
    const handleDoubleClick = (event: ChartPoint) => {
      flushPointerMoveRef.current?.();
      if (suppressDoubleClickRef.current || propsRef.current.onPickBar || propsRef.current.drawingDraft || propsRef.current.drawingDatePick
        || propsRef.current.eraserActive || propsRef.current.rulerActive) return;
      const hit = drawingUnderPointer(event);
      if (hit) {
        showDrawingAnchors(null);
        propsRef.current.onEditDrawing(hit.drawing.id);
        return;
      }
      const target = moveCursor(event);
      if (!target) return;
      const current = propsRef.current;
      if (current.crosshairEnabled) changeFocusDate(null);
      current.onCrosshairEnabledChange(!current.crosshairEnabled);
    };
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      if (event.deltaY === 0 || dragRef.current?.active || panDragRef.current) return;
      clearSelection(); cancelEraseDrag(); cancelDrawingMove(); cancelRulerDrag();
      const bounds = container.getBoundingClientRect();
      const target = moveCursor({ offsetX: event.clientX - bounds.left, offsetY: event.clientY - bounds.top });
      if (target) propsRef.current.onZoom(event.deltaY < 0 ? "in" : "out", target.date);
    };
    doubleClickRef.current = handleDoubleClick;
    stage.addEventListener("wheel", handleWheel, { capture: true, passive: false });
    const observer = new ResizeObserver(scheduleRender);
    observer.observe(container);
    scheduleRender();
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      if (pointerFrameRef.current !== null) cancelAnimationFrame(pointerFrameRef.current);
      pointerFrameRef.current = null;
      pendingPointerRef.current = null;
      observer.disconnect();
      stage.removeEventListener("wheel", handleWheel, true);
      chart.dispose();
      readouts.replaceChildren();
      crosshair.hidden = true;
      chartRef.current = null;
      mainPlotRef.current = null;
      drawingPlotRef.current = null;
      cursorPlotsRef.current = [];
      renderRef.current = null;
      resetInfoRef.current = null;
      moveCursorRef.current = null;
      doubleClickRef.current = null;
      notifyInfoDate(null);
    };
  }, [cancelDrawingMove, cancelEraseDrag, cancelRulerDrag, clearSelection, drawingUnderPointer, notifyInfoDate, showDrawingAnchors]);

  useEffect(() => { renderRef.current?.(); }, [rows, opening, viewport, plotWidth, viewLocked, props.activeSubCharts,
    props.crosshairEnabled, props.currentPrice, props.movingAverageLines, props.movingAverageValues, axisLabelCenters, props.drawingDatePick]);
  useEffect(clearSelection, [clearSelection, rows, opening, viewport, plotWidth, props.activeSubCharts]);
  useEffect(() => {
    const current = propsRef.current;
    if (current.drawingDraft && drawingPointerRef.current && !panDragRef.current) {
      setDrawingHover(drawingPointAt(chartRef.current, drawingPlotRef.current, drawingPointerRef.current, current));
    }
  }, [props.autoSnap]);
  useEffect(() => {
    resetDrawingPointer();
    cancelEraseDrag();
    cancelDrawingMove();
    cancelRulerDrag();
    if (!props.drawingDraft?.type && !props.drawingDatePick && !props.eraserActive && !props.rulerActive && !pickingBar) return;
    clearSelection();
  }, [cancelDrawingMove, cancelEraseDrag, cancelRulerDrag, clearSelection, props.drawingDraft?.type, props.drawingDraft?.extension,
    props.drawingDatePick, props.eraserActive, props.rulerActive, pickingBar, resetDrawingPointer]);
  useEffect(() => {
    if (viewLocked) stopPan();
  }, [stopPan, viewLocked]);
  useEffect(() => {
    const onBlur = () => {
      cancelPointerMove();
      stopPan(); resetDrawingPointer(); cancelEraseDrag(); cancelDrawingMove(); cancelRulerDrag();
      resetInfoRef.current?.();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Escape") return;
      const datePick = propsRef.current.drawingDatePick;
      if (datePick) {
        event.preventDefault();
        datePick.onCancel();
        return;
      }
      if (!drawingDragRef.current) return;
      event.preventDefault();
      cancelDrawingMove();
      showDrawingAnchors(null);
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onKeyDown);
      stopPan();
    };
  }, [cancelDrawingMove, cancelEraseDrag, cancelPointerMove, cancelRulerDrag, resetDrawingPointer, showDrawingAnchors, stopPan]);
  useEffect(() => {
    if (!selection?.finished) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !surfaceRef.current?.contains(event.target)) clearSelection();
    };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [clearSelection, selection?.finished]);

  const datePick = props.drawingDatePick;
  const datePickInput = datePick && drawingHover ? drawingInputAtDate(datePick, drawingHover.point.date, indices) : null;
  const pointAllowed = !drawingHover || (datePick ? datePickInput !== null
    : !props.drawingDraft || canPlaceDrawingPoint(props.drawingDraft, drawingHover.point));
  const choosingDirection = datePick?.mode === "convert" && datePick.input.extension === "ray";
  const locatingDrawing = datePick?.mode === "convert" && datePick.preparing;
  const datePickPrompt = choosingDirection ? "单击起点左侧或右侧的 K 线" : `单击 K 线选择${datePick?.label ?? ""}`;
  const datePickFeedback = !pointAllowed ? "请选择与原定位点不同的 K 线"
    : choosingDirection && datePickInput ? (datePickInput.rayDirection === "left" ? "向左延伸" : "向右延伸") : "";
  const drawingEditTarget = !props.drawingDraft && !datePick && !props.eraserActive && !props.rulerActive && !selection ? drawingHoverTarget : null;
  const rangeDate = (index: number) => {
    const date = dates[index];
    return date ? props.formatDay?.(date) ?? date : "";
  };
  const chartModeLabel = props.onPickBar ? "单击 K 线添加笔记" : datePick ? `单击 K 线选择${datePick.label}` : props.rulerActive ? "幅度尺，按住鼠标左键拖动测量"
    : props.eraserActive ? "橡皮擦，拖动框选要删除的绘图" : props.drawingDraft
    ? "绘图中，单击落点" : drawingEditTarget ? "拖动绘图，双击编辑" : props.crosshairEnabled ? "十字线随鼠标移动，双击关闭" : "双击开启十字线";
  const menuLeft = selection ? Math.max(0, Math.min(selection.left + selection.width,
    (containerRef.current?.clientWidth ?? 0) - 132)) : 0;
  const menuTop = selection ? Math.max(0, Math.min(selection.top + selection.height,
    (containerRef.current?.clientHeight ?? 0) - 72)) : 0;
  return (
    <div className="detail-chart-stage" ref={stageRef}>
      <div
        className="detail-chart-surface"
        ref={surfaceRef}
        data-loaded-bars={rows.length}
        data-drawing-point-valid={(props.drawingDraft || datePick) && drawingHover ? pointAllowed : undefined}
        data-drawing-date-pick={datePick ? true : undefined}
        data-eraser-active={props.eraserActive || undefined}
        data-ruler-active={props.rulerActive || undefined}
        data-bar-pick={props.onPickBar ? true : undefined}
        data-drawing-edit-target={drawingEditTarget?.id}
        data-drawing-move-target={drawingEditTarget?.kind}
        data-drawing-dragging={drawingMove ? true : undefined}
        data-drawing-drag-valid={drawingMove ? !!drawingMove.drawing : undefined}
        onPointerDownCapture={(event) => {
          flushPointerMove();
          if ((event.target as Element).closest(".detail-drawing-date-pick")) return;
          if (event.button !== 1 && (event.target as Element).closest("[data-chart-trade-icon]")) {
            clearSelection();
            return;
          }
          if (event.button === 1) startPan(event);
          else if (datePick || props.onPickBar) startDrawing(event);
          else if (props.rulerActive) startRuler(event);
          else if (props.eraserActive) startErase(event);
          else if (props.drawingDraft) startDrawing(event);
          else if (!startDrawingMove(event)) startSelection(event);
        }}
        onPointerMoveCapture={(event) => {
          if ((event.target as Element).closest(".detail-drawing-date-pick")) return;
          if (event.buttons === 0 && (event.target as Element).closest("[data-chart-trade-icon]")) {
            cancelPointerMove();
            resetInfoRef.current?.();
            return;
          }
          queuePointerMove(event);
        }}
        onDoubleClickCapture={(event) => {
          if ((event.target as Element).closest(".detail-range-menu, [data-chart-trade-icon]")) return;
          const bounds = event.currentTarget.getBoundingClientRect();
          doubleClickRef.current?.({ offsetX: event.clientX - bounds.left, offsetY: event.clientY - bounds.top });
        }}
        onPointerUpCapture={(event) => {
          flushPointerMove();
          if (panDragRef.current) finishPan(event);
          else if (datePick || props.onPickBar) finishDrawingPress(event);
          else if (props.rulerActive) finishRuler(event);
          else if (props.eraserActive) finishErase(event);
          else if (props.drawingDraft) finishDrawingPress(event);
          else if (drawingDragRef.current) finishDrawingMove(event);
          else finishSelection(event);
        }}
        onPointerLeave={() => {
          cancelPointerMove();
          if (!drawingDragRef.current?.active) cancelDrawingMove();
          resetDrawingPointer();
          resetInfoRef.current?.();
        }}
        onPointerCancel={() => {
          cancelPointerMove();
          clearSelection(); stopPan(); resetDrawingPointer(); cancelEraseDrag(); cancelDrawingMove(); cancelRulerDrag();
          resetInfoRef.current?.();
        }}
        onLostPointerCapture={(event) => {
          cancelPointerMove();
          if (dragRef.current) clearSelection();
          if (drawingDragRef.current?.pointerId === event.pointerId) cancelDrawingMove();
          if (rulerDragRef.current?.pointerId === event.pointerId) cancelRulerDrag();
          cancelEraseDrag();
          stopPan();
          resetInfoRef.current?.();
        }}
        onAuxClick={(event) => { if (event.button === 1) event.preventDefault(); }}
      >
      <div
        className="detail-echart"
        ref={containerRef}
        role="img"
        aria-label={`${props.intraday ? "分钟图" : `${periodLabel(props.calendarPeriod ?? "daily")}图`}，显示 ${revealedRange.visibleBars} 根，${rangeDate(revealedRange.startIndex)} 至 ${rangeDate(revealedRange.endIndex)}，${chartModeLabel}`}
        data-bar-spacing={viewport.barSpacing}
        data-visible-bars={revealedRange.visibleBars}
        data-crosshair-enabled={props.crosshairEnabled}
      />
      <div className="detail-subchart-readouts" ref={readoutsRef} aria-hidden="true" />
      <div className="detail-chart-crosshair" ref={crosshairRef} hidden aria-hidden="true">
        <div className="detail-chart-crosshair-vertical" />
        <div className="detail-chart-crosshair-horizontal" />
        <div className="detail-chart-crosshair-date" />
        <div className="detail-chart-crosshair-value detail-price-axis-label" />
        <div className="detail-chart-crosshair-tooltip" />
        <svg ref={crosshairValueConnectorRef} className="detail-price-axis-connector" viewBox="0 0 3 1"
          preserveAspectRatio="none" style={{ display: "none" }}>
          <line x1="0" y1="0" x2="3" y2="1" vectorEffect="non-scaling-stroke" />
        </svg>
      </div>
      {drawingPlot && <DrawingOverlay plot={drawingPlot} projected={displayedDrawings} draft={props.drawingDraft}
        pointer={drawingHover?.point ?? null} snapped={drawingHover?.snapped ?? false} pointAllowed={pointAllowed}
        eraseHits={eraseHits} hoveredDrawingId={drawingMove?.id ?? drawingEditTarget?.id ?? null} datePick={datePick} />}
      {pricePlot && currentPriceY !== null && currentPriceY >= pricePlot.top && currentPriceY <= pricePlot.top + pricePlot.height
        && <div className="detail-current-price-line" style={{ left: pricePlot.left, top: currentPriceY }} aria-hidden="true" />}
      {axisLabels.length > 0 && <div className="detail-price-axis-labels" aria-hidden="true">
        {axisLabels.map(({ id, price, y, center, color }) => (
          <div key={id} style={{ color }}>
            {center !== y && <svg className="detail-price-axis-connector" style={priceAxisConnectorStyle(y, center)}
              viewBox="0 0 3 1" preserveAspectRatio="none">
              <line x1="0" y1="0" x2="3" y2="1" vectorEffect="non-scaling-stroke" />
            </svg>}
            <div className="detail-price-axis-label" data-price-axis-label={id === "current" ? "current" : "box"}
              style={{ top: center - PRICE_AXIS_LABEL_HEIGHT / 2 }}>{formatNumber(price)}</div>
          </div>
        ))}
      </div>}
      <OpeningPriceLine plot={pricePlot} opening={props.opening} />
      {pricePlot && props.renderTradeOverlay?.(pricePlot, !props.onPickBar && !props.drawingDraft && !datePick && !props.eraserActive && !props.rulerActive)}
      {datePick && <div className="detail-drawing-date-pick" role="dialog" aria-label={`选择${datePick.label}`}
        aria-busy={datePick.saving || locatingDrawing}>
        <span>{datePick.saving ? "正在保存绘图…" : locatingDrawing ? "正在定位原绘图…" : drawingHover
          ? [formatChartDate(drawingHover.point.date, props), datePickFeedback].filter(Boolean).join(" · ")
          : datePickPrompt}</span>
        {datePick.mode === "convert" && <button type="button" className="detail-tool-button" disabled={datePick.saving}
          onClick={datePick.onPrecise}>精确调整</button>}
        <button type="button" className="detail-tool-button" onClick={datePick.onCancel}>
          {datePick.mode === "convert" ? "取消（Esc）" : "返回编辑（Esc）"}
        </button>
      </div>}
      {props.rulerActive && drawingPlot && measurement && <DrawingRulerOverlay plot={drawingPlot} measurement={measurement} />}
      {props.eraserActive && eraseBox ? (
        <div className="detail-range-selection" data-eraser-selection aria-hidden="true"
          style={{ ...eraseBox, borderColor: "var(--color-error)" }} />
      ) : null}
      {selection ? (
        <div
          className="detail-range-selection"
          aria-hidden="true"
          style={{ left: selection.left, top: selection.top, width: selection.width, height: selection.height }}
        />
      ) : null}
      {selection?.finished ? (
        <div className="detail-range-menu" role="group" aria-label="选区操作" data-wheel-scope="local" style={{ left: menuLeft, top: menuTop }}>
          <button type="button" disabled={viewLocked} onClick={() => {
            props.onFrameRange(selection.startDate, selection.endDate);
            clearSelection();
          }}>局部放大</button>
          {props.onRangeStatistics && <button type="button" onClick={() => {
            props.onRangeStatistics?.(selection.startDate, selection.endDate);
            clearSelection();
          }}>局部统计</button>}
        </div>
      ) : null}
      </div>
      <ChartTimeline
        dates={timelineDates}
        range={range}
        barSpacing={viewport.barSpacing}
        locked={viewLocked}
        onPan={onPan}
        onMinimumSpacingChange={props.onMinimumSpacingChange}
        preserveBarSpacing={props.preserveBarSpacing}
        intraday={props.intraday}
        formatDay={props.formatDay}
      />
    </div>
  );
}

export default memo(DailyDetailChart);
