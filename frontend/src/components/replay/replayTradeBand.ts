import type { DrawingArea, DrawingPlot } from "../detail/DrawingOverlay";
import type { ReplayProfitRow } from "./replayTrades";

export function plotPriceY(plot: DrawingPlot, price: number): number {
  return plot.top + (plot.priceAtTop - price) / (plot.priceAtTop - plot.priceAtBottom) * plot.height;
}

export function plotTradeX(plot: DrawingPlot, index: number): number {
  return plot.left + (index - plot.startIndex + 0.5) * plot.width / (plot.endIndex - plot.startIndex + 1);
}

type TradeBandEndpoints = Pick<ReplayProfitRow, "startDate" | "endDate" | "startPrice" | "sellPrice">;

export function replayTradeBandSpan(plot: DrawingPlot, band: TradeBandEndpoints, indices: ReadonlyMap<string, number>) {
  const firstLoaded = plot.dates[0];
  if (plot.startIndex > plot.endIndex || plot.width <= 0 || !firstLoaded) return null;
  const buyIndex = indices.get(band.startDate);
  const sellIndex = indices.get(band.endDate);
  // 开盘成交可以先显示卖出点，等对应 K 线揭晓后才有色带的右边界。
  if ((sellIndex === undefined && band.endDate >= firstLoaded) || (buyIndex === undefined && band.startDate >= firstLoaded)) {
    return null;
  }

  // 未载入的更早成交保留在视口左侧，阶梯仍能沿用此前卖价。
  return { left: plotTradeX(plot, buyIndex ?? -1), right: plotTradeX(plot, sellIndex ?? -1) };
}

export function replayTradeBandBounds(plot: DrawingPlot, band: TradeBandEndpoints,
  indices: ReadonlyMap<string, number>): DrawingArea | null {
  const span = replayTradeBandSpan(plot, band, indices);
  if (!span) return null;
  const left = Math.max(plot.left, span.left);
  const right = Math.min(plot.left + plot.width, span.right);
  if (right <= left) return null;

  const buyY = plotPriceY(plot, band.startPrice);
  const sellY = plotPriceY(plot, band.sellPrice);
  const plotBottom = plot.top + plot.height;
  const top = Math.max(plot.top, Math.min(buyY, sellY));
  const bottom = Math.min(plotBottom, Math.max(buyY, sellY));
  if (bottom < top) return null;
  if (buyY === sellY) {
    return { left, top: Math.min(top, plotBottom - 1), width: right - left, height: 1 };
  }
  return bottom > top ? { left, top, width: right - left, height: bottom - top } : null;
}
