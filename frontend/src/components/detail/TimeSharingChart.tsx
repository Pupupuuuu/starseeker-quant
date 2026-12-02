import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import * as echarts from "echarts/core";
import { BarChart, LineChart } from "echarts/charts";
import { GridComponent } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import type { TimeSharingResponse, TimeSharingRow } from "../../app/detailApi";
import { formatChange, formatNumber } from "../../app/marketFormat";
import { detailPlotLayout } from "./detailPlotLayout";
import { nearestPriceLabelCenter, priceAxisConnectorStyle, PRICE_AXIS_LABEL_HEIGHT } from "./priceAxisLabels";
import { formatVolumeHands, OSCILLATOR_SUB_CHARTS, type SubChartDefinition, type SubChartKey } from "./subChartDefinitions";
import { buildTimeSharingSlots, timeSharingLineValues, timeSharingPercent, timeSharingPriceScale } from "./timeSharingData";

echarts.use([BarChart, LineChart, GridComponent, CanvasRenderer]);

const insets = { left: 50, right: 64 };
const colors = {
  price: "#4cc7d9", average: "#f2d14c", up: "#f04b50", down: "#45bf83", muted: "#7e8792", grid: "#292d32",
};

function volumeColor(row: TimeSharingRow | null | undefined) {
  if (row?.price == null || row.open == null) return colors.muted;
  return row.price >= row.open ? colors.up : colors.down;
}

function minuteVolume(row: TimeSharingRow | null | undefined) {
  return row?.volume_shares == null ? "—" : formatVolumeHands(row.volume_shares / 100);
}

const timeSharingSubCharts: readonly SubChartDefinition<TimeSharingRow | null>[] = [
  {
    key: "volume",
    label: "成交量",
    height: 88,
    yAxis: { min: 0 },
    formatAxisLabel: formatVolumeHands,
    buildSeries: (rows) => [{
      type: "bar",
      name: "成交量",
      barWidth: "65%",
      data: rows.map((row) => ({
        value: row?.volume_shares == null ? null : row.volume_shares / 100,
        itemStyle: { color: volumeColor(row) },
      })),
    }],
    buildInfo: (row) => ({
      title: "成交量",
      items: [{ label: "", value: minuteVolume(row), color: volumeColor(row) }],
    }),
  },
  ...OSCILLATOR_SUB_CHARTS,
];

function timeSharingOption(
  slots: Array<TimeSharingRow | null>, baseline: number | null, scale: ReturnType<typeof timeSharingPriceScale>,
  currentPrice: number | null, layout: ReturnType<typeof detailPlotLayout>,
  subCharts: readonly SubChartDefinition<TimeSharingRow | null>[],
) {
  const categories = slots.map((row, index) => row?.date ?? `break-${index}`);
  const grid = [layout.main, ...layout.subs].map(({ top, height }) => ({ ...insets, top, height }));
  const xAxis = grid.map((_, gridIndex) => ({
    gridIndex, type: "category", data: categories, boundaryGap: true,
    axisLine: { lineStyle: { color: colors.grid } }, axisTick: { show: false }, axisLabel: { show: false },
  }));
  const axis = {
    type: "value", axisTick: { show: false }, axisLine: { show: false },
    axisLabel: { color: colors.muted, fontSize: 10, hideOverlap: true },
    splitLine: { lineStyle: { color: colors.grid, type: "dotted" } },
  };
  const labelClearance = (PRICE_AXIS_LABEL_HEIGHT + axis.axisLabel.fontSize) / 2 + 2;
  const priceClearance = labelClearance * (scale.max - scale.min) / Math.max(1, layout.main.height);
  const yAxis = [
    { ...axis, ...scale, gridIndex: 0, position: "left",
      axisLabel: { ...axis.axisLabel, formatter: (value: number) => formatNumber(value) } },
    { ...axis, ...scale, gridIndex: 0, position: "right", splitLine: { show: false },
      axisLabel: { ...axis.axisLabel, show: baseline !== null, formatter: (value: number) => {
        if (currentPrice !== null && Math.abs(value - currentPrice) < priceClearance) return "";
        return formatChange(timeSharingPercent(value, baseline), "%");
      } } },
    ...subCharts.map(({ yAxis, formatAxisLabel }, index) => ({
      ...axis, gridIndex: index + 1, position: "right", splitNumber: layout.compact ? 2 : 4,
      ...yAxis, axisLabel: { ...axis.axisLabel, formatter: formatAxisLabel },
    })),
  ];
  const priceLines = [
    { name: "价格", values: slots.map((row) => row?.price ?? null), color: colors.price },
    { name: "均价", values: slots.map((row) => row?.price == null ? null : row.average), color: colors.average },
  ];
  const series: Array<Record<string, unknown>> = priceLines.map(({ name, values, color }) => ({
    type: "line", name, symbolSize: 3, showAllSymbol: true, connectNulls: false, data: timeSharingLineValues(values),
    lineStyle: { width: 1.25, color }, itemStyle: { color },
  }));
  subCharts.forEach(({ buildSeries }, index) => {
    series.push(...buildSeries(slots).map((item) => ({ ...item, xAxisIndex: index + 1, yAxisIndex: index + 2 })));
  });
  return { animation: false, grid, xAxis, yAxis, series: series.map((item) => ({ ...item, silent: true })) };
}

function slotPosition(index: number, count: number) {
  return `${index / count * 100}%`;
}

type Hover = {
  index: number;
  crosshair: { y: number; labelCenter: number | null; label: string } | null;
};

export default function TimeSharingChart({ data, activeSubCharts, label, formatDay, crosshairEnabled, onCrosshairEnabledChange }: {
  data: Pick<TimeSharingResponse, "baseline" | "sessions">;
  activeSubCharts: SubChartKey[];
  label: string;
  formatDay?: (date: string) => string;
  crosshairEnabled: boolean;
  onCrosshairEnabledChange: (enabled: boolean) => void;
}) {
  const canvas = useRef<HTMLDivElement>(null);
  const chartRef = useRef<ReturnType<typeof echarts.init> | null>(null);
  const [height, setHeight] = useState(0);
  const [hover, setHover] = useState<Hover | null>(null);
  const { slots, segments } = useMemo(() => buildTimeSharingSlots(data.sessions), [data.sessions]);
  const baseline = data.baseline !== null && data.baseline > 0 ? data.baseline : null;
  const scale = useMemo(() => timeSharingPriceScale(slots, baseline), [slots, baseline]);
  const subCharts = useMemo(() => timeSharingSubCharts.filter(({ key }) => activeSubCharts.includes(key)), [activeSubCharts]);
  const layout = useMemo(() => detailPlotLayout(height, subCharts.length), [height, subCharts.length]);
  const latest = useMemo(() => slots.reduce((last, row, index) => row?.price != null ? index : last, -1), [slots]);
  const currentPrice = slots[latest]?.price ?? null;
  const currentPriceY = currentPrice === null || height <= 0 ? null
    : layout.main.top + (scale.max - currentPrice) / (scale.max - scale.min) * layout.main.height;

  useLayoutEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const resize = () => {
      if (element.clientWidth === 0 || element.clientHeight === 0) return;
      if (chartRef.current) chartRef.current.resize();
      else chartRef.current = echarts.init(element);
      setHeight(element.clientHeight);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    return () => {
      observer.disconnect();
      chartRef.current?.dispose();
      chartRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    if (height > 0) {
      chartRef.current?.setOption(timeSharingOption(slots, baseline, scale, currentPrice, layout, subCharts),
        { notMerge: true });
    }
    setHover(null);
  }, [slots, baseline, scale, currentPrice, layout, subCharts, height]);

  const hoverAt = (event: MouseEvent<HTMLDivElement>, withCrosshair: boolean): Hover | null => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const offset = event.clientX - bounds.left - insets.left;
    const plotWidth = bounds.width - insets.left - insets.right;
    if (plotWidth <= 0 || offset < 0 || offset >= plotWidth || slots.length === 0) return null;
    const y = event.clientY - bounds.top;
    const plots = [layout.main, ...layout.subs];
    const gridIndex = plots.findIndex(({ top, height }) => height > 0 && y >= top && y <= top + height);
    if (gridIndex < 0) return null;
    const index = Math.floor(offset / plotWidth * slots.length);
    if (!withCrosshair || !slots[index]) return { index, crosshair: null };

    // 分时主图同时有价格轴和涨跌幅轴，副图的轴下标比网格下标多一。
    const main = gridIndex === 0;
    const value = chartRef.current?.convertFromPixel({ yAxisIndex: main ? 0 : gridIndex + 1 }, y);
    const formatAxisLabel = subCharts[gridIndex - 1]?.formatAxisLabel;
    const occupied = main && currentPriceY !== null ? [currentPriceY] : [];
    const labelCenter = value !== undefined && Number.isFinite(value)
      ? nearestPriceLabelCenter(y, plots[gridIndex], occupied) : null;
    const label = labelCenter === null || value === undefined ? ""
      : formatAxisLabel ? formatAxisLabel(value) : value.toFixed(main ? 2 : 3);
    return { index, crosshair: { y, labelCenter, label } };
  };

  const index = hover?.index ?? latest;
  const row = slots[index];
  const cursorPosition = hover && row ? slotPosition(hover.index + 0.5, slots.length) : null;
  const crosshair = crosshairEnabled ? hover?.crosshair : null;
  const change = timeSharingPercent(row?.price ?? null, baseline);
  const segment = segments.length === 1 ? segments[0] : null;
  const firstDay = data.sessions[0]?.date;
  const lastDay = data.sessions.at(-1)?.date;
  const dayText = (date: string) => formatDay?.(date) ?? date.slice(0, 10);
  const dayRange = firstDay && lastDay
    ? firstDay === lastDay ? dayText(firstDay) : `${dayText(firstDay)}至${dayText(lastDay)}`
    : "";

  return (
    <div className="detail-time-sharing-chart" style={{
      "--time-sharing-left": `${insets.left}px`, "--time-sharing-right": `${insets.right}px`,
    } as CSSProperties}>
      <div className="detail-time-sharing-readout">
        <span style={{ color: colors.price }}>价格 {formatNumber(row?.price ?? null)}</span>
        <span style={{ color: change === null || change === 0 ? undefined : change > 0 ? colors.up : colors.down }}>
          涨跌幅 {formatChange(change, "%")}
        </span>
        <span style={{ color: colors.average }}>均价 {formatNumber(row?.price == null ? null : row.average)}</span>
        <span style={{ color: volumeColor(row) }}>成交量 {minuteVolume(row)}</span>
      </div>
      <div className="detail-time-sharing-surface" data-crosshair-enabled={crosshairEnabled}
        onPointerMove={(event) => {
          const next = hoverAt(event, crosshairEnabled);
          setHover((current) => current?.index === next?.index && current?.crosshair?.y === next?.crosshair?.y
            ? current : next);
        }}
        onPointerLeave={() => setHover(null)}
        onPointerCancel={() => setHover(null)}
        onDoubleClick={(event) => {
          const next = hoverAt(event, !crosshairEnabled);
          if (!next) return;
          setHover(next);
          onCrosshairEnabledChange(!crosshairEnabled);
        }}
        role="img" aria-label={`${label}走势图，${dayRange ? `${dayRange}，` : ""}${
          crosshairEnabled ? "双击关闭十字线" : "双击开启十字线"}`}>
        <div className="detail-time-sharing-canvas" ref={canvas} aria-hidden="true" />
        <div className="detail-time-sharing-plot" aria-hidden="true">
          {segments.slice(1).map(({ date, start }) => (
            <i className="detail-time-sharing-divider" key={date} style={{ left: slotPosition(start - 0.5, slots.length) }} />
          ))}
          {segments.flatMap(({ date, dividers }) => dividers.map(({ label, position }) => (
            <i className="detail-time-sharing-divider is-intraday" key={`${date}-${label}`}
              style={{ left: slotPosition(position, slots.length) }} />
          )))}
          {baseline !== null && (
            <i className="detail-time-sharing-baseline" style={{ top: layout.main.top + layout.main.height / 2 }} />
          )}
          {subCharts.map(({ key, buildInfo }, subIndex) => {
            const readout = buildInfo(row, slots[index - 1]);
            return (
              <div className="detail-subchart-readout" key={key} style={{ top: layout.subs[subIndex].readoutTop }}>
                <span>{readout.title}</span>
                {readout.items.map(({ label: item, value, color }) => <span key={item} style={{ color }}>{item} {value}</span>)}
              </div>
            );
          })}
        </div>
        {currentPriceY !== null && (
          <>
            <i className="detail-current-price-line" style={{ top: currentPriceY }} aria-hidden="true" />
            <div className="detail-price-axis-label detail-time-sharing-current-label" style={{ top: currentPriceY }}
              aria-hidden="true">{formatNumber(currentPrice)}</div>
          </>
        )}
        {cursorPosition && crosshair && (
          <div className="detail-chart-crosshair" aria-hidden="true">
            <div className="detail-time-sharing-crosshair-lines">
              <i className="detail-chart-crosshair-vertical" style={{ left: cursorPosition }} />
              <i className="detail-chart-crosshair-horizontal" style={{ top: crosshair.y }} />
            </div>
            {crosshair.labelCenter !== null && (
              <>
                {crosshair.labelCenter !== crosshair.y && (
                  <svg className="detail-price-axis-connector" style={priceAxisConnectorStyle(crosshair.y, crosshair.labelCenter)}
                    viewBox="0 0 3 1" preserveAspectRatio="none">
                    <line x1="0" y1="0" x2="3" y2="1" vectorEffect="non-scaling-stroke" />
                  </svg>
                )}
                <div className="detail-price-axis-label" style={{ top: crosshair.labelCenter - PRICE_AXIS_LABEL_HEIGHT / 2 }}>
                  {crosshair.label}
                </div>
              </>
            )}
          </div>
        )}
      </div>
      <div className={`detail-time-sharing-timeline${segments.length > 5 ? " is-dense" : ""}`}>
        {segment ? (
          <>
            <span className="is-first">09:30</span>
            {segment.dividers.map(({ label, midday, position }) => (
              <span className={midday ? "is-midday" : "is-hour"} key={label}
                style={{ left: slotPosition(position, slots.length) }}>{label}</span>
            ))}
            <span className="is-last">15:00</span>
          </>
        ) : segments.map(({ date, start, end }) => (
          <span key={date} style={{ left: slotPosition((start + end) / 2, slots.length) }} title={dayText(date)}>
            {formatDay ? dayText(date) : date.slice(5)}
          </span>
        ))}
        {cursorPosition && row && (
          <time className="detail-chart-crosshair-date detail-time-sharing-hover-date" dateTime={formatDay ? undefined : row.date}
            style={{ "--time-sharing-hover-x": cursorPosition } as CSSProperties}>
            {dayText(row.date)} {row.date.slice(11, 16)}
          </time>
        )}
      </div>
    </div>
  );
}
