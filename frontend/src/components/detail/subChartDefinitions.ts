import type { DailyBar, PriceIndicators } from "../../app/detailApi";

export type SubChartKey = string;

export type SubChartInfo = {
  title: string;
  items: Array<{ label: string; value: string; color: string }>;
};

export type SubChartDefinition<Row = DailyBar> = {
  key: SubChartKey;
  label: string;
  height: number;
  yAxis?: Record<string, unknown>;
  formatAxisLabel?: (value: number) => string;
  buildSeries: (rows: Row[]) => Array<Record<string, unknown>>;
  buildInfo: (
    row: Row | null | undefined,
    previousRow: Row | null | undefined,
  ) => SubChartInfo;
};

const colors = {
  up: "#f04b50",
  down: "#45bf83",
  primary: "#f2d14c",
  secondary: "#4cc7d9",
  tertiary: "#d35bd8",
  dea: "#d9dce1",
};

export function formatVolumeHands(hands: number) {
  if (hands >= 100_000_000) return `${(hands / 100_000_000).toFixed(2)}亿`;
  if (hands >= 10_000) return `${(hands / 10_000).toFixed(2)}万`;
  return hands.toLocaleString("zh-CN", { maximumFractionDigits: 0 });
}

function volumeHands(shares: number | null | undefined) {
  return shares == null ? null : shares / 100;
}

function lineSeries(name: string, data: Array<number | null>, color: string) {
  return {
    name,
    type: "line",
    data,
    symbol: "none",
    connectNulls: false,
    lineStyle: { width: 1, color },
  };
}

function splitColorBars<Row>(
  name: string, rows: Row[], barWidth: string | number,
  valueAt: (row: Row) => number | null, isUp: (row: Row) => boolean,
) {
  const up: Array<[number, number]> = [];
  const down: Array<[number, number]> = [];
  rows.forEach((row, index) => {
    const value = valueAt(row);
    if (value !== null) (isUp(row) ? up : down).push([index, value]);
  });
  // large 不支持堆叠；重叠的两组共用中心，显式日期下标避免缺值后横移。
  return [{ data: up, color: colors.up }, { data: down, color: colors.down }].map(({ data, color }) => ({
    name, type: "bar", data, encode: { x: 0, y: 1 }, barWidth, barMinWidth: 1, barGap: "-100%",
    itemStyle: { color }, large: true, largeThreshold: 1,
    progressive: 500, progressiveThreshold: 1000, progressiveChunkMode: "sequential",
  }));
}

function infoItem(
  label: string,
  current: number | null | undefined,
  previous: number | null | undefined,
  color: string,
  format: (value: number) => string,
) {
  if (current == null) return { label, value: "—", color };
  const direction = previous == null || current === previous ? "" : current > previous ? " ↑" : " ↓";
  return { label, value: `${format(current)}${direction}`, color };
}

function formatMacd(value: number) {
  return value.toFixed(3);
}

function formatOscillator(value: number) {
  return value.toFixed(2);
}

const MACD_SUB_CHART: SubChartDefinition<PriceIndicators | null> = {
  key: "macd",
  label: "MACD",
  height: 96,
  buildSeries: (rows) => [
    lineSeries("DIF", rows.map((row) => row?.macd_dif ?? null), colors.primary),
    lineSeries("DEA", rows.map((row) => row?.macd_dea ?? null), colors.dea),
    ...(rows.length > 1000 ? splitColorBars("MACD", rows, 1, (row) => row?.macd_hist ?? null,
      (row) => (row?.macd_hist ?? 0) >= 0) : [{
      name: "MACD",
      type: "bar",
      large: false,
      progressive: 0,
      data: rows.map((row) => ({
        value: row?.macd_hist ?? null,
        itemStyle: { color: (row?.macd_hist ?? 0) >= 0 ? colors.up : colors.down },
      })),
      barWidth: 1,
    }]),
  ],
  buildInfo: (row, previousRow) => ({
    title: "MACD(12,26,9)",
    items: [
      infoItem("DIF", row?.macd_dif, previousRow?.macd_dif, colors.primary, formatMacd),
      infoItem("DEA", row?.macd_dea, previousRow?.macd_dea, colors.dea, formatMacd),
      infoItem(
        "MACD",
        row?.macd_hist,
        previousRow?.macd_hist,
        (row?.macd_hist ?? 0) >= 0 ? colors.up : colors.down,
        formatMacd,
      ),
    ],
  }),
};

export const OSCILLATOR_SUB_CHARTS: readonly SubChartDefinition<PriceIndicators | null>[] = [
  MACD_SUB_CHART,
  {
    key: "kdj",
    label: "KDJ",
    height: 88,
    buildSeries: (rows) => [
      lineSeries("K", rows.map((row) => row?.kdj_k ?? null), colors.primary),
      lineSeries("D", rows.map((row) => row?.kdj_d ?? null), colors.secondary),
      lineSeries("J", rows.map((row) => row?.kdj_j ?? null), colors.tertiary),
    ],
    buildInfo: (row, previousRow) => ({
      title: "KDJ(9,3,3)",
      items: [
        infoItem("K", row?.kdj_k, previousRow?.kdj_k, colors.primary, formatOscillator),
        infoItem("D", row?.kdj_d, previousRow?.kdj_d, colors.secondary, formatOscillator),
        infoItem("J", row?.kdj_j, previousRow?.kdj_j, colors.tertiary, formatOscillator),
      ],
    }),
  },
  {
    key: "rsi",
    label: "RSI",
    height: 88,
    yAxis: { min: 0, max: 100 },
    buildSeries: (rows) => [
      lineSeries("RSI6", rows.map((row) => row?.rsi_6 ?? null), colors.primary),
      lineSeries("RSI14", rows.map((row) => row?.rsi_14 ?? null), colors.secondary),
      lineSeries("RSI24", rows.map((row) => row?.rsi_24 ?? null), colors.tertiary),
    ],
    buildInfo: (row, previousRow) => ({
      title: "RSI(6,14,24)",
      items: [
        infoItem("RSI6", row?.rsi_6, previousRow?.rsi_6, colors.primary, formatOscillator),
        infoItem("RSI14", row?.rsi_14, previousRow?.rsi_14, colors.secondary, formatOscillator),
        infoItem("RSI24", row?.rsi_24, previousRow?.rsi_24, colors.tertiary, formatOscillator),
      ],
    }),
  },
];

export const SUB_CHART_DEFINITIONS: SubChartDefinition[] = [
  {
    key: "volume",
    label: "成交量",
    height: 88,
    yAxis: { min: 0 },
    formatAxisLabel: formatVolumeHands,
    buildSeries: (rows) => [
      ...(rows.length > 1000 ? splitColorBars("成交量", rows, "60%", (row) => row.volume_shares / 100,
        (row) => row.close >= row.open) : [{
        name: "成交量",
        type: "bar",
        large: false,
        progressive: 0,
        data: rows.map((row) => ({
          value: row.volume_shares / 100,
          itemStyle: { color: row.close >= row.open ? colors.up : colors.down },
        })),
        barWidth: "60%",
      }]),
      lineSeries("MA5", rows.map((row) => volumeHands(row.volume_ma5_shares)), colors.primary),
      lineSeries("MA10", rows.map((row) => volumeHands(row.volume_ma10_shares)), colors.tertiary),
    ],
    buildInfo: (row, previousRow) => ({
      title: "VOL(5,10)",
      items: [
        infoItem(
          "VOLUME",
          volumeHands(row?.volume_shares),
          volumeHands(previousRow?.volume_shares),
          row && row.close >= row.open ? colors.up : colors.down,
          formatVolumeHands,
        ),
        infoItem(
          "MA5",
          volumeHands(row?.volume_ma5_shares),
          volumeHands(previousRow?.volume_ma5_shares),
          colors.primary,
          formatVolumeHands,
        ),
        infoItem(
          "MA10",
          volumeHands(row?.volume_ma10_shares),
          volumeHands(previousRow?.volume_ma10_shares),
          colors.tertiary,
          formatVolumeHands,
        ),
      ],
    }),
  },
  ...OSCILLATOR_SUB_CHARTS,
];
