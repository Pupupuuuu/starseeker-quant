import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import * as echarts from "echarts/core";
import { LineChart, ScatterChart, type LineSeriesOption, type ScatterSeriesOption } from "echarts/charts";
import { GridComponent, TooltipComponent, type GridComponentOption, type TooltipComponentOption } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import { formatChange, formatNumber } from "../../app/marketFormat";
import { formatReplayDay, formatReplayTimestamp, isReplayDayKey } from "../../app/replayTime";
import type { ReplayOrder, ReplayReport, ReplayReportPoint } from "../../app/replayApi";
import { replayTrendGrid, useReplayTrendViewport } from "./useReplayTrendViewport";

echarts.use([LineChart, ScatterChart, GridComponent, TooltipComponent, CanvasRenderer]);

type TrendOption = echarts.ComposeOption<LineSeriesOption | ScatterSeriesOption | GridComponentOption | TooltipComponentOption>;

const accountColor = "var(--color-accent)";
const marketColor = "#78b8df";
const positionColor = "#b5a2d9";
const tradeColor = "#e9be75";
const trendLines = [
  { id: "account", label: "账户收益率", swatch: "━", color: accountColor, width: 2.5 },
  { id: "market", label: "标的涨跌幅", swatch: "┄", color: marketColor, width: 2 },
  { id: "position", label: "仓位（右轴）", swatch: "━", color: positionColor, width: 1.5 },
] as const;
type TrendId = typeof trendLines[number]["id"];

export function formatReportTime(timestamp: string) {
  return formatReplayTimestamp(timestamp);
}

function reportDayLabel(timestamp: string) {
  return isReplayDayKey(timestamp) ? formatReplayDay(timestamp) : timestamp.slice(5, 10);
}

function reportPointLabel(point: ReplayReportPoint, active: boolean) {
  const suffix = point.kind === "start" ? " · 开局" : point.kind === "end" ? (active ? " · 当前" : " · 结束") : "";
  return `${formatReportTime(point.timestamp)}${suffix}`;
}

function reportTooltip(point: ReplayReportPoint, active: boolean) {
  const count = point.order_indices.length;
  const fields = [
    ["账户资产", `${formatNumber(point.equity)} 元`],
    ["账户收益率", formatChange(point.account_return, "%")],
    ["标的涨跌幅", formatChange(point.market_return, "%")],
    ["仓位", `${formatNumber(point.position_percent, 1)}%`],
    ["区间成交", `${formatNumber(count, 0)} 笔`],
  ];
  return `<div class="replay-analysis-tooltip"><strong>${echarts.format.encodeHTML(reportPointLabel(point, active))}</strong>
    <dl>${fields.map(([label, value]) => `<dt>${label}</dt><dd>${value}</dd>`).join("")}</dl>
    ${count ? '<div class="replay-analysis-tooltip-hint">双击该时点查看区间成交</div>' : ""}</div>`;
}

export default function ReplayAnalysisChart({ market, orders, active, compact = false, renderOrders, onInspectTrades }: {
  market: NonNullable<ReplayReport["market"]>;
  orders: ReplayOrder[];
  active: boolean;
  compact?: boolean;
  renderOrders: (orders: ReplayOrder[]) => ReactNode;
  onInspectTrades?: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | null>(null);
  const tradesPopover = useRef<HTMLDivElement>(null);
  const [tradePoint, setTradePoint] = useState<{ timestamp: string; orders: ReplayOrder[] } | null>(null);
  const [keyboardIndex, setKeyboardIndex] = useState<number | null>(null);
  const [hiddenTrends, setHiddenTrends] = useState<TrendId[]>([]);
  const [hoveredTrend, setHoveredTrend] = useState<TrendId | null>(null);
  const [focusedTrend, setFocusedTrend] = useState<TrendId | null>(null);
  const instructionsId = useId();
  const tradesTitleId = useId();
  const { start, end, navigateWindow, pointerHandlers } = useReplayTrendViewport(
    container, market.points.length, compact, () => chart.current?.dispatchAction({ type: "hideTip" }),
  );
  const points = useMemo(() => compact ? market.points.slice(start, end) : market.points,
    [market.points, compact, start, end]);
  const keyboardPoint = keyboardIndex !== null && keyboardIndex >= start && keyboardIndex < end
    ? market.points[keyboardIndex] : null;
  const inspectPoint = useCallback((point: ReplayReportPoint | undefined) => {
    if (!point?.order_indices.length) return;
    chart.current?.dispatchAction({ type: "hideTip" });
    onInspectTrades?.();
    setTradePoint({ timestamp: point.timestamp, orders: point.order_indices.map((index) => orders[index]).filter(Boolean) });
  }, [onInspectTrades, orders]);

  useEffect(() => {
    const node = container.current;
    if (!node) return;
    const instance = echarts.init(node);
    chart.current = instance;
    const observer = new ResizeObserver(() => instance.resize());
    observer.observe(node);
    return () => {
      observer.disconnect();
      chart.current = null;
      instance.dispose();
    };
  }, []);

  useEffect(() => {
    const node = container.current;
    const instance = chart.current;
    if (!node || !instance) return;
    const styles = getComputedStyle(node);
    const axisColor = styles.getPropertyValue("--color-text-muted").trim();
    const gridColor = styles.getPropertyValue("--color-border").trim();
    const lineColor = styles.getPropertyValue("--color-accent").trim();
    const chartBackground = styles.getPropertyValue("--color-page").trim();
    const axisFont = compact ? 10 : undefined;
    const options: TrendOption = {
      animation: false,
      grid: compact ? replayTrendGrid : { left: 60, right: 66, top: 26, bottom: 34 },
      tooltip: {
        trigger: "axis",
        triggerOn: "mousemove",
        transitionDuration: 0,
        axisPointer: { type: "line", lineStyle: { color: axisColor, type: "dashed" } },
        confine: true,
        backgroundColor: styles.getPropertyValue("--color-panel").trim(),
        borderColor: styles.getPropertyValue("--color-border-strong").trim(),
        textStyle: { color: styles.getPropertyValue("--color-text-primary").trim(), fontSize: 12 },
        position: (cursor, _params, _element, _rect, { contentSize, viewSize }) => [
          cursor[0] + 14 + contentSize[0] <= viewSize[0] ? cursor[0] + 14 : Math.max(0, cursor[0] - 14 - contentSize[0]),
          Math.max(0, Math.min(cursor[1] + 10, viewSize[1] - contentSize[1])),
        ],
        formatter: (params) => {
          const index = Array.isArray(params) ? params[0]?.dataIndex : params.dataIndex;
          const point = index === undefined ? undefined : points[index];
          return point ? reportTooltip(point, active) : "";
        },
      },
      xAxis: {
        type: "category",
        boundaryGap: true,
        data: points.map((_, index) => String(index)),
        axisLine: { lineStyle: { color: gridColor } },
        axisLabel: { color: axisColor, fontSize: axisFont, hideOverlap: true,
          formatter: (value) => {
            const point = points[Number(value)];
            return point ? reportDayLabel(point.timestamp) : "";
          } },
      },
      yAxis: [
        {
          type: "value", position: "left",
          axisLabel: { color: axisColor, fontSize: axisFont, margin: compact ? 4 : undefined, hideOverlap: compact, formatter: "{value}%" },
          splitLine: { lineStyle: { color: gridColor } },
        },
        {
          type: "value", position: "right", min: 0, max: 100, interval: 25,
          axisLabel: { color: positionColor, fontSize: axisFont, margin: compact ? 4 : undefined, formatter: "{value}%" },
          splitLine: { show: false },
        },
      ],
      series: [
        {
          id: "account", type: "line", name: "账户收益率", data: points.map((point) => point.account_return),
          itemStyle: { color: lineColor }, showSymbol: false, z: 3,
        },
        {
          id: "market", type: "line", name: "标的涨跌幅", data: points.map((point) => point.market_return),
          itemStyle: { color: marketColor }, lineStyle: { type: "dashed" }, showSymbol: false,
        },
        {
          id: "position", type: "line", name: "仓位", yAxisIndex: 1, data: points.map((point) => point.position_percent),
          itemStyle: { color: positionColor }, showSymbol: false,
        },
        {
          type: "scatter", name: "有成交", symbol: "diamond", symbolSize: compact ? 7 : 11, z: 5,
          data: points.map((point) => point.order_indices.length ? point.account_return : null),
          itemStyle: { color: tradeColor, opacity: 1, borderColor: chartBackground, borderWidth: 1 },
          tooltip: { show: false },
        },
      ],
    };
    instance.dispatchAction({ type: "updateAxisPointer", currTrigger: "leave" });
    instance.setOption(options);
  }, [active, compact, points]);

  useEffect(() => {
    const instance = chart.current;
    if (!instance) return;
    const renderer = instance.getZr();
    const inspectAt = ({ offsetX, offsetY }: { offsetX: number; offsetY: number }) => {
      if (!instance.containPixel({ gridIndex: 0 }, [offsetX, offsetY])) return;
      const index = instance.convertFromPixel({ xAxisIndex: 0 }, offsetX);
      inspectPoint(points[Math.round(index)]);
    };
    renderer.on("dblclick", inspectAt);
    return () => { renderer.off("dblclick", inspectAt); };
  }, [inspectPoint, points]);

  const highlightedTrend = hoveredTrend ?? focusedTrend;
  useEffect(() => {
    // 保留采样域和轴范围，切换可见性只影响线条绘制。
    chart.current?.setOption<TrendOption>({
      series: trendLines.map(({ id, width }) => {
        const visible = !hiddenTrends.includes(id);
        return {
          id, type: "line",
          silent: !visible,
          emphasis: { disabled: !visible },
          lineStyle: { width: visible && id === highlightedTrend ? width + 2 : width, opacity: visible ? 1 : 0 },
        };
      }),
    });
  }, [highlightedTrend, hiddenTrends]);

  useEffect(() => {
    const popover = tradesPopover.current;
    if (tradePoint && popover && !popover.matches(":popover-open")) {
      popover.showPopover();
      popover.querySelector("button")?.focus({ preventScroll: true });
    }
  }, [tradePoint]);

  const navigateChart = (event: KeyboardEvent<HTMLDivElement>) => {
    const { key } = event;
    if (navigateWindow(key, event.shiftKey)) {
      event.preventDefault();
      return;
    }
    if (!["ArrowLeft", "ArrowRight", "Enter"].includes(key)) return;
    event.preventDefault();
    if (points.length === 0) return;
    const index = keyboardPoint && keyboardIndex !== null ? keyboardIndex - start : points.length - 1;
    if (key === "Enter") {
      inspectPoint(points[index]);
      return;
    }
    const next = Math.max(0, Math.min(points.length - 1, index + (key === "ArrowLeft" ? -1 : 1)));
    setKeyboardIndex(start + next);
    chart.current?.dispatchAction({ type: "showTip", seriesIndex: 0, dataIndex: next });
  };

  const toggleTrend = (id: TrendId) => {
    setHiddenTrends((current) => current.includes(id)
      ? current.filter((hiddenId) => hiddenId !== id)
      : [...current, id]);
  };

  const windowLabel = compact && points.length > 0
    ? `，${reportDayLabel(points[0].timestamp)} 至 ${reportDayLabel(points[points.length - 1].timestamp)}，${points.length} 个采样点`
    : "";

  return (
    <section className="replay-analysis-chart" aria-label="账户走势">
      <div className="replay-analysis-heading">
        <h3>账户走势</h3>
        <div className="replay-analysis-legend" role="group" aria-label="走势显示">
          {trendLines.map(({ id, label, swatch, color }) => (
            <button key={id} type="button" className="replay-analysis-legend-button" style={{ color }}
              aria-pressed={!hiddenTrends.includes(id)} onClick={() => toggleTrend(id)}
              onMouseEnter={() => setHoveredTrend(id)} onMouseLeave={() => setHoveredTrend(null)}
              onFocus={(event) => setFocusedTrend(event.currentTarget.matches(":focus-visible") ? id : null)}
              onBlur={() => setFocusedTrend(null)}>
              <span aria-hidden="true">{swatch} </span>{label}
            </button>
          ))}
          <span style={{ color: tradeColor }}>◆ 有成交</span>
        </div>
      </div>
      <p id={instructionsId} className="replay-muted">
        {compact ? "滚轮缩放，按住中键左右拖动。" : `按每日收盘和${active ? "当前时点" : "结束时点"}采样。`}
        双击有成交的时点查看明细。
      </p>
      <div ref={container} className="replay-analysis-plot" role="group" tabIndex={0} onKeyDown={navigateChart}
        aria-label={`账户收益率、标的涨跌幅与仓位走势${windowLabel}。`}
        aria-description={`左右方向键选择时点，回车查看区间成交。${compact ? "加减键缩放，Shift 加左右方向键平移，Home 和 End 跳到最早或最新走势。" : ""}`}
        aria-describedby={instructionsId} data-wheel-scope={compact ? "local" : undefined}
        {...pointerHandlers} />
      <span className="replay-analysis-chart-announcement" aria-live="polite">
        {keyboardPoint && `${reportPointLabel(keyboardPoint, active)}，账户收益率 ${formatChange(keyboardPoint.account_return, "%")}，区间成交 ${keyboardPoint.order_indices.length} 笔`}
      </span>
      <div ref={tradesPopover} popover="auto" className="replay-analysis-trades-popover" role="region"
        aria-labelledby={tradesTitleId} onToggle={(event) => {
          if (event.newState === "closed") setTradePoint(null);
        }}>
        {tradePoint && <>
          <div className="replay-analysis-trades-heading">
            <h3 id={tradesTitleId}>区间成交 · 截至 {formatReportTime(tradePoint.timestamp)}</h3>
            <button type="button" className="replay-icon-button" aria-label="关闭区间成交"
              onClick={() => tradesPopover.current?.hidePopover()}>×</button>
          </div>
          {renderOrders(tradePoint.orders)}
        </>}
      </div>
    </section>
  );
}
