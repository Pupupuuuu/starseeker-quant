import { Fragment, useId, useMemo } from "react";
import type { DailyBar } from "../../app/detailApi";
import { formatNumber } from "../../app/marketFormat";
import { formatReplayTimestamp, isReplayDayKey } from "../../app/replayTime";
import type { ChartPricePlot } from "../detail/DailyDetailCharts";
import { plotPriceY, plotTradeX } from "./replayTradeBand";
import { replayTradeStairs } from "./replayTradeStairs";
import type { ReplayProfitRow, ReplayTradeFill, ReplayTradeMark } from "./replayTrades";
import "../../styles/replay-trades-overlay.css";

type Point = { x: number; y: number };
type PositionedMark = { mark: ReplayTradeMark; badge: Point; dot: Point | null };

type ReplayTradeOverlayProps = {
  plot: ChartPricePlot;
  enabled: boolean;
  rows: readonly DailyBar[];
  marks: readonly ReplayTradeMark[];
  selectedId: string | null;
  bands: readonly ReplayProfitRow[];
  side: "buy" | "sell";
  onSelect: (id: string | null) => void;
};

const badgeRadius = 8;
const markNames = { B: "买入", S: "卖出", T: "做 T" };
const bandTones = ["gain", "loss", "even"] as const;
const bandDirections = ["up", "down"] as const;

function positionMarkers(plot: ChartPricePlot, rows: readonly DailyBar[], marks: readonly ReplayTradeMark[],
  indices: ReadonlyMap<string, number>): PositionedMark[] {
  const left = plot.left;
  const closedRight = left + plot.width;
  const right = plot.openingX === undefined ? closedRight : plot.openingX * 2 - closedRight;
  const bottom = plot.top + plot.height;
  const countByDate = new Map<string, number>();
  const offsetByDate = new Map<string, number>();
  for (const mark of marks) countByDate.set(mark.date, (countByDate.get(mark.date) ?? 0) + 1);
  const visible: PositionedMark[] = [];
  for (const mark of marks) {
    const index = indices.get(mark.date);
    const openingX = mark.date === plot.openingDate ? plot.openingX : undefined;
    if (openingX === undefined && (index === undefined || index < plot.startIndex || index > plot.endIndex)) continue;
    const candidate = index === undefined ? undefined : rows[index];
    const row = candidate?.date === mark.date ? candidate : undefined;
    const fill = mark.buy ?? mark.sell;
    if (!fill || (mark.kind === "T" && !row)) continue;

    const x = openingX ?? plotTradeX(plot, index ?? plot.endIndex);
    const price = mark.kind === "T" && row ? row.low : fill.price;
    const priceY = plotPriceY(plot, price);
    const dot = mark.kind !== "T" && priceY >= plot.top && priceY <= bottom + 0.01 ? { x, y: priceY } : null;
    const edgeY = row ? plotPriceY(plot, mark.kind === "S" ? row.high : row.low) : priceY;
    const y = mark.kind === "S" ? Math.min(priceY - 17, edgeY - 13) : Math.max(priceY + 17, edgeY + 13);
    const count = countByDate.get(mark.date) ?? 1;
    const offset = offsetByDate.get(mark.date) ?? 0;
    offsetByDate.set(mark.date, offset + 1);
    const spacing = count > 1 ? Math.min(18, Math.max(0, right - left - 2 * badgeRadius) / (count - 1)) : 0;
    const clusterWidth = (count - 1) * spacing;
    const clusterLeft = Math.min(right - badgeRadius - clusterWidth, Math.max(left + badgeRadius, x - clusterWidth / 2));
    const badge = {
      x: clusterLeft + offset * spacing,
      y: Math.min(bottom + (mark.kind === "T" ? 7 : 0), Math.max(badgeRadius, y)),
    };
    visible.push({ mark, badge, dot });
  }
  return visible;
}

function fillLabel(fill: ReplayTradeFill) {
  return `${formatNumber(fill.price)} 元　${fill.action === "buy" ? "买入" : "卖出"} ${formatNumber(fill.shares, 0)} 股`;
}

export default function ReplayTradeOverlay({ plot, enabled, rows, marks, selectedId, bands, side, onSelect }: ReplayTradeOverlayProps) {
  const svgId = useId();
  const indices = useMemo(() => new Map(plot.dates.map((date, index) => [date, index])), [plot.dates]);
  const visible = useMemo(() => positionMarkers(plot, rows, marks, indices), [plot, rows, marks, indices]);
  const areas = useMemo(() => replayTradeStairs(plot, bands, side, indices), [plot, bands, side, indices]);

  return (
    <div className="replay-trade-overlay">
      {areas.length > 0 && <svg aria-hidden="true" className="replay-trade-bands">
        <defs>
          <clipPath id={`${svgId}-plot`}>
            <rect x={plot.left} y={plot.top} width={plot.width} height={plot.height} />
          </clipPath>
          {bandTones.flatMap((tone) => bandDirections.map((direction) => (
            <linearGradient key={`${tone}-${direction}`} id={`${svgId}-${tone}-${direction}`}
              data-trade-pnl={tone} x1="0" y1={direction === "up" ? "1" : "0"}
              x2="0" y2={direction === "up" ? "0" : "1"}>
              <stop offset="0%" stopOpacity={0.33} />
              <stop offset="100%" stopOpacity={0.08} />
            </linearGradient>
          )))}
          {areas.map(({ id, clip, tone, direction }, index) => clip && (
            <Fragment key={id}>
              <clipPath id={`${svgId}-area-${index}`}>
                <rect x={clip.left} y={clip.top} width={clip.width} height={clip.height} />
              </clipPath>
              <linearGradient id={`${svgId}-gradient-${index}`} href={`#${svgId}-${tone}-${direction}`}
                data-trade-pnl={tone} gradientUnits="userSpaceOnUse" x1={0} x2={0}
                y1={direction === "up" ? clip.top + clip.height : clip.top}
                y2={direction === "up" ? clip.top : clip.top + clip.height} />
            </Fragment>
          ))}
        </defs>
        <g clipPath={`url(#${svgId}-plot)`}>
          {areas.map(({ id, path, tone, direction, clip }, index) => {
            const gradient = clip ? `${svgId}-gradient-${index}` : `${svgId}-${tone}-${direction}`;
            return <path key={id} className="replay-trade-band" d={path} data-trade-pnl={tone} data-direction={direction}
              fill={`url(#${gradient})`} clipPath={clip && `url(#${svgId}-area-${index})`} />;
          })}
        </g>
      </svg>}
      <svg className="replay-trade-leaders" aria-hidden="true">
        {visible.map(({ mark, badge, dot }) => dot && (
          <g key={mark.id} data-trade-kind={mark.kind}>
            <line x1={dot.x} y1={dot.y} x2={badge.x} y2={badge.y} />
            <circle cx={dot.x} cy={dot.y} r={2.5} />
          </g>
        ))}
      </svg>
      {visible.map(({ mark, badge }) => {
        const buy = mark.buy && fillLabel(mark.buy);
        const sell = mark.sell && fillLabel(mark.sell);
        const selected = mark.id === selectedId;
        return (
          <button key={mark.id} type="button" className="replay-trade-icon" data-chart-trade-icon={mark.id}
            data-trade-kind={mark.kind} data-tooltip-left={badge.x > plot.left + plot.width / 2}
            style={{ left: badge.x, top: badge.y }} disabled={!enabled}
            aria-label={[isReplayDayKey(mark.date) ? formatReplayTimestamp(mark.date) : mark.date,
              markNames[mark.kind], buy, sell].filter(Boolean).join("，")}
            aria-pressed={selected}
            onKeyDown={(event) => { if (event.code === "Space") event.stopPropagation(); }}
            onClick={() => onSelect(selected ? null : mark.id)}>
            {mark.kind}
            <span className="replay-trade-tooltip" aria-hidden="true">
              {buy && <span>{buy}</span>}
              {sell && <span>{sell}</span>}
            </span>
          </button>
        );
      })}
    </div>
  );
}
