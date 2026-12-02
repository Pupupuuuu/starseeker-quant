import type { ViewportRange } from "./chartViewport";

export const CHART_WINDOW_BUFFER = 50;

export function candleBodyWidth(spacing: number): number {
  return Math.max(1, spacing * 23 / 36 - 1);
}

export function chartDatesWithOpening(dates: string[], openingDate?: string): string[] {
  const lastDate = dates.at(-1);
  return openingDate && (!lastDate || openingDate > lastDate) ? [...dates, openingDate] : dates;
}

export function revealedChartRange(range: ViewportRange, revealedCount: number): ViewportRange {
  const endIndex = Math.min(range.endIndex, revealedCount - 1);
  return endIndex === range.endIndex ? range : { ...range, endIndex, visibleBars: endIndex - range.startIndex + 1 };
}

export type ChartWindow = {
  startIndex: number;
  endIndex: number;
  visibleStart: number;
  visibleEnd: number;
};

export function chartWindow(length: number, range: ViewportRange): ChartWindow {
  const startIndex = Math.max(0, range.startIndex - CHART_WINDOW_BUFFER);
  const endIndex = Math.min(length, range.endIndex + CHART_WINDOW_BUFFER + 1);
  return {
    startIndex,
    endIndex,
    visibleStart: range.startIndex - startIndex,
    visibleEnd: range.endIndex - startIndex,
  };
}

// 所有图形和框选使用全历史下标，不依赖 ECharts 切片后的局部下标。
export function chartIndexAtPixel(x: number, left: number, width: number, range: Pick<ViewportRange, "startIndex" | "endIndex" | "visibleBars">) {
  if (range.visibleBars === 0 || width <= 0) return -1;
  const index = range.startIndex + Math.floor((x - left) * range.visibleBars / width);
  return Math.max(range.startIndex, Math.min(range.endIndex, index));
}
