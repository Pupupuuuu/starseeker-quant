export type ZoomDirection = "in" | "out";

export const DEFAULT_BAR_SPACING = 20;
export const MAX_BAR_SPACING = 36;

export type ChartViewport = {
  barSpacing: number;
  endDate: string | null;
};

export type ViewportRange = {
  startIndex: number;
  endIndex: number;
  visibleBars: number;
  requestedBars: number;
};

export function visibleBarsForWidth(width: number, spacing: number): number {
  const bars = width / spacing;
  // 全历史间距再次相除可能略小于整数，仅补偿浮点运算误差。
  const epsilon = Number.EPSILON * Math.max(1, bars) * 4;
  return Math.max(1, Math.floor(bars + epsilon));
}

export function resolveViewport(
  dates: readonly string[],
  viewport: ChartViewport,
  plotWidth: number,
): ViewportRange {
  const requestedBars = visibleBarsForWidth(plotWidth, viewport.barSpacing);
  if (dates.length === 0) return { startIndex: 0, endIndex: -1, visibleBars: 0, requestedBars };

  let endIndex = dates.length - 1;
  if (viewport.endDate !== null) {
    let lower = 0;
    let upper = dates.length;
    while (lower < upper) {
      const middle = Math.floor((lower + upper) / 2);
      if (dates[middle] <= viewport.endDate) lower = middle + 1;
      else upper = middle;
    }
    endIndex = Math.max(0, lower - 1);
  }

  // 历史尚未补齐时保持右端日期，暂时显示已加载的部分。
  const visibleBars = Math.min(requestedBars, endIndex + 1);
  return { startIndex: endIndex - visibleBars + 1, endIndex, visibleBars, requestedBars };
}

export function panViewport(
  dates: readonly string[],
  viewport: ChartViewport,
  shiftBars: number,
  hasMoreHistory: boolean,
  plotWidth: number,
): { viewport: ChartViewport; missingEarlierBars: number } {
  const range = resolveViewport(dates, viewport, plotWidth);
  if (range.visibleBars === 0) return { viewport, missingEarlierBars: 0 };

  const requestedEnd = range.endIndex + Math.trunc(shiftBars);
  const earliestEnd = range.visibleBars - 1;
  const endIndex = Math.max(earliestEnd, Math.min(dates.length - 1, requestedEnd));
  return {
    viewport: {
      barSpacing: viewport.barSpacing,
      endDate: endIndex === dates.length - 1 ? null : dates[endIndex],
    },
    missingEarlierBars: hasMoreHistory ? Math.max(0, earliestEnd - requestedEnd) : 0,
  };
}

export function zoomViewport(
  viewport: ChartViewport,
  direction: ZoomDirection,
  minSpacing = 0,
): ChartViewport {
  // 框选允许更宽的 K 线；达到普通上限后不能反向压回 36px。
  if (direction === "in" && viewport.barSpacing >= MAX_BAR_SPACING) return viewport;
  const barSpacing = direction === "in"
    ? Math.min(MAX_BAR_SPACING, viewport.barSpacing * 1.5)
    : Math.max(minSpacing, viewport.barSpacing / 1.5);
  return { ...viewport, barSpacing };
}

export function frameViewport(
  dates: readonly string[],
  viewport: ChartViewport,
  startDate: string,
  endDate: string,
  plotWidth: number,
): ChartViewport {
  if (plotWidth <= 0 || dates.length < 2) return viewport;
  const firstDate = startDate <= endDate ? startDate : endDate;
  const lastDate = startDate <= endDate ? endDate : startDate;
  const startIndex = dates.findIndex((date) => date >= firstDate);
  if (startIndex < 0) return viewport;
  const afterEnd = dates.findIndex((date) => date > lastDate);
  const endIndex = (afterEnd < 0 ? dates.length : afterEnd) - 1;
  const bars = endIndex - startIndex + 1;
  if (bars < 2) return viewport;
  return { barSpacing: plotWidth / bars, endDate: dates[endIndex] };
}

export function focusViewport(
  dates: readonly string[],
  viewport: ChartViewport,
  focusDate: string,
  hasMoreHistory: boolean,
  plotWidth: number,
): { viewport: ChartViewport; missingEarlierBars: number } {
  if (dates.length === 0) return { viewport, missingEarlierBars: 0 };

  const focusIndex = resolveViewport(dates, { ...viewport, endDate: focusDate }, plotWidth).endIndex;
  const barSpacing = hasMoreHistory
    ? viewport.barSpacing
    : Math.max(viewport.barSpacing, plotWidth / dates.length);
  const requestedBars = visibleBarsForWidth(plotWidth, barSpacing);
  const requestedEnd = Math.min(dates.length - 1, focusIndex + Math.floor(requestedBars / 2));
  // 待加载的历史保留在左侧；确认历史源头后才把整个窗口移回有效数据内。
  const endIndex = hasMoreHistory ? requestedEnd : Math.max(requestedBars - 1, requestedEnd);
  return {
    viewport: {
      barSpacing,
      endDate: endIndex === dates.length - 1 ? null : dates[endIndex],
    },
    missingEarlierBars: hasMoreHistory ? Math.max(0, requestedBars - requestedEnd - 1) : 0,
  };
}
