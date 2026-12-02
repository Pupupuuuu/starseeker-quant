export const PRICE_AXIS_LABEL_HEIGHT = 18;
const PRICE_AXIS_LABEL_SPACING = PRICE_AXIS_LABEL_HEIGHT + 1;

type PlotHeight = { top: number; height: number };

export function priceAxisConnectorStyle(y: number, center: number) {
  return {
    top: Math.min(y, center),
    height: Math.abs(y - center),
    transform: center < y ? "scaleY(-1)" : "",
  };
}

export function nearestPriceLabelCenter(y: number, { top, height }: PlotHeight, occupied: readonly number[]) {
  const max = top + height - PRICE_AXIS_LABEL_HEIGHT / 2;
  let min = top + PRICE_AXIS_LABEL_HEIGHT / 2;
  let nearest: number | null = null;
  const consider = (end: number) => {
    if (end < min) return;
    const center = Math.max(min, Math.min(y, end));
    if (nearest === null || Math.abs(center - y) < Math.abs(nearest - y)) nearest = center;
  };
  // 已占用的位置按纵坐标排序，依次寻找每段空隙中离实际价位最近的位置。
  for (const center of occupied) {
    consider(Math.min(max, center - PRICE_AXIS_LABEL_SPACING));
    min = Math.max(min, center + PRICE_AXIS_LABEL_SPACING);
  }
  consider(max);
  return nearest;
}

export function layoutPriceAxisLabels<T extends { y: number }>(labels: readonly T[], plot: PlotHeight) {
  const occupied: number[] = [];
  return labels.flatMap((label) => {
    if (label.y < plot.top || label.y > plot.top + plot.height) return [];
    const center = nearestPriceLabelCenter(label.y, plot, occupied);
    if (center === null) return [];
    occupied.push(center);
    occupied.sort((a, b) => a - b);
    return [{ ...label, center }];
  }).sort((a, b) => a.center - b.center);
}
