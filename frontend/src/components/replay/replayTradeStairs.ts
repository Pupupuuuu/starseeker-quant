import type { DrawingArea, DrawingPlot } from "../detail/DrawingOverlay";
import type { ReplayProfitRow } from "./replayTrades";
import { plotPriceY, replayTradeBandBounds, replayTradeBandSpan } from "./replayTradeBand.ts";

type TradeTone = "gain" | "loss" | "even";
type TradeDirection = "up" | "down";

export type ReplayTradeStair = {
  id: string;
  path: string;
  tone: TradeTone;
  direction: TradeDirection;
  clip?: DrawingArea;
};

type Match = { row: ReplayProfitRow; left: number; right: number };
type StairGroup = { tone: TradeTone; direction: TradeDirection; matches: Match[] };
type TradePoint = { x: number; y: number };
type BuyPoint = TradePoint & { id: string; tone: TradeTone };

function polygonPath(points: string[]) {
  return `M${points.join(" L")} Z`;
}

function rectanglePath(bounds: DrawingArea | null): string | null {
  if (!bounds) return null;
  const { left, top, width, height } = bounds;
  return polygonPath([`${left},${top}`, `${left + width},${top}`, `${left + width},${top + height}`, `${left},${top + height}`]);
}

function tradeTone(row: ReplayProfitRow): TradeTone {
  return row.pnl > 0 ? "gain" : row.pnl < 0 ? "loss" : "even";
}

function buyStairPath(plot: DrawingPlot, group: StairGroup, indices: ReadonlyMap<string, number>): string | null {
  const { matches, direction } = group;
  const first = matches[0];
  if (matches.length === 1) {
    return rectanglePath(replayTradeBandBounds(plot, first.row, indices));
  }

  const basePrice = direction === "up" ? first.row.startPrice : Math.min(...matches.map(({ row }) => row.sellPrice));
  const plotBottom = plot.top + plot.height;
  const clipY = (y: number) => Math.max(plot.top, Math.min(plotBottom, y));
  const base = clipY(plotPriceY(plot, basePrice));
  const steps = matches.map((match, index) => {
    const previous = matches[index - 1];
    return {
      price: direction === "up" ? match.row.sellPrice : (previous?.row.sellPrice ?? match.row.startPrice),
      left: previous?.right ?? match.left,
      right: match.right,
    };
  });

  const points: string[] = [];
  let firstLeft = 0;
  let lastRight = 0;
  let hasFill = false;

  for (const step of steps) {
    const left = Math.max(plot.left, step.left);
    const right = Math.min(plot.left + plot.width, step.right);
    if (right <= left) continue;
    const top = Math.min(base, clipY(plotPriceY(plot, step.price)));
    hasFill ||= top < base;
    if (!points.length) firstLeft = left;
    points.push(`${left},${top}`, `${right},${top}`);
    lastRight = right;
  }
  if (!hasFill) return null;
  return polygonPath([...points, `${lastRight},${base}`, `${firstLeft},${base}`]);
}

function smoothContour(points: readonly TradePoint[]): string {
  const slopes = points.slice(1).map((end, index) => {
    const start = points[index];
    return start.x === end.x ? 0 : (end.y - start.y) / (end.x - start.x);
  });
  const tangents = points.map((_, index) => {
    if (index === 0) return slopes[0];
    const before = slopes[index - 1];
    const after = slopes[index] ?? 0;
    // 峰谷共用水平切线，其他控制点留在相邻成交价之间。
    return before * after > 0 ? Math.sign(before) * Math.min(Math.abs(before), Math.abs(after)) : 0;
  });
  const segments = points.slice(1).map((end, index) => {
    const start = points[index];
    const third = (end.x - start.x) / 3;
    if (third === 0) return `L${end.x},${end.y}`;
    return `C${start.x + third},${start.y + third * tangents[index]} ${end.x - third},${end.y - third * tangents[index + 1]} ${end.x},${end.y}`;
  });
  return `M${points[0].x},${points[0].y} ${segments.join(" ")}`;
}

function saleColorRuns(buys: readonly BuyPoint[], startX: number, sell: TradePoint, contour: string,
  direction: TradeDirection): ReplayTradeStair[] {
  const first = buys[0];
  if (!first || sell.x <= startX) return [];
  const top = direction === "up" ? sell.y : Math.min(...buys.map(({ y }) => y));
  const bottom = direction === "down" ? sell.y : Math.max(...buys.map(({ y }) => y));
  const flat = top === bottom;
  const base = direction === "down" ? sell.y : first.y;
  const stripeTop = top - 0.5;
  const path = flat
    ? rectanglePath({ left: startX, top: stripeTop, width: sell.x - startX, height: 1 })
    : `${contour} L${sell.x},${base} L${startX},${base} Z`;
  if (!path) return [];
  const areas: ReplayTradeStair[] = [];
  let start = first;
  let left = direction === "up" ? first.x : startX;
  for (const [index, buy] of buys.entries()) {
    const next = buys[index + 1];
    if (next?.tone === buy.tone) continue;
    const right = next ? (buy.x + next.x) / 2 : sell.x;
    if (right > left) {
      areas.push({ id: start.id, path, tone: start.tone, direction,
        clip: { left, top: flat ? stripeTop : top, width: right - left, height: flat ? 1 : bottom - top } });
    }
    if (next) start = next;
    left = right;
  }
  return areas;
}

function saleCurves(plot: DrawingPlot, matches: readonly Match[]): ReplayTradeStair[] {
  const first = matches[0];
  const sell = { x: first.right, y: plotPriceY(plot, first.row.sellPrice) };
  const buys = matches.map(({ row, left: x }) => ({ id: row.id, x, y: plotPriceY(plot, row.startPrice), tone: tradeTone(row) }));
  const contour = smoothContour([...buys, sell]);
  return [
    ...saleColorRuns(buys.filter(({ y }) => y >= sell.y), first.left, sell, contour, "up"),
    ...saleColorRuns(buys.filter(({ y }) => y < sell.y), first.left, sell, contour, "down"),
  ];
}

export function replayTradeStairs(plot: DrawingPlot, rows: readonly ReplayProfitRow[], side: "buy" | "sell",
  indices: ReadonlyMap<string, number>): ReplayTradeStair[] {
  const matches = rows.flatMap((row) => {
    const span = replayTradeBandSpan(plot, row, indices);
    return span ? [{ row, ...span }] : [];
  });
  if (side === "sell" && matches.length > 1) return saleCurves(plot, matches);

  const groups: StairGroup[] = [];
  for (const match of matches) {
    const { row } = match;
    const tone = tradeTone(row);
    const direction = row.sellPrice < row.startPrice ? "down" : "up";
    const current = groups.at(-1);
    if (current?.tone === tone && current.direction === direction) {
      current.matches.push(match);
    } else {
      groups.push({ tone, direction, matches: [match] });
    }
  }

  return groups.flatMap((group) => {
    const path = buyStairPath(plot, group, indices);
    return path ? [{ id: group.matches[0].row.id, path, tone: group.tone, direction: group.direction }] : [];
  });
}
