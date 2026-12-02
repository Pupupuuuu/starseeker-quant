import { formatChange } from "../../app/marketFormat";
import type { DrawingPlot } from "./DrawingOverlay";
import type { DrawingPoint } from "./drawingGeometry";
import "../../styles/drawing-ruler.css";

export type DrawingMeasurement = { start: DrawingPoint; end: DrawingPoint };

const SUMMARY_WIDTH = 156;
const SUMMARY_HEIGHT = 69;
const SUMMARY_INSET = 4;
const ENDPOINT_GAP = 10;

function endpointAt(plot: DrawingPlot, point: DrawingPoint) {
  const bar = point.barOffset + plot.dates.length - 1;
  return {
    x: (bar - plot.startIndex + 0.5) * plot.width / (plot.endIndex - plot.startIndex + 1),
    y: (plot.priceAtTop - point.price) * plot.height / (plot.priceAtTop - plot.priceAtBottom),
  };
}

export default function DrawingRulerOverlay({ plot, measurement }: { plot: DrawingPlot; measurement: DrawingMeasurement }) {
  const { start, end } = measurement;
  const from = endpointAt(plot, start);
  const to = endpointAt(plot, end);
  const bars = Math.abs(end.barOffset - start.barOffset);
  const change = end.price - start.price;
  const percent = start.price === 0 ? null : change / start.price * 100;
  const direction = change > 0 ? "up" : change < 0 ? "down" : "flat";
  const width = Math.max(0, Math.min(SUMMARY_WIDTH, plot.width - 2 * SUMMARY_INSET));
  const right = plot.width - width - SUMMARY_INSET;
  const preferredLeft = to.x + ENDPOINT_GAP <= right ? to.x + ENDPOINT_GAP : to.x - width - ENDPOINT_GAP;
  const left = Math.max(SUMMARY_INSET, Math.min(right, preferredLeft));
  const top = Math.max(SUMMARY_INSET, Math.min(plot.height - SUMMARY_HEIGHT - SUMMARY_INSET, to.y + ENDPOINT_GAP));

  return (
    <div className="detail-drawing-ruler" data-drawing-ruler
      style={{ left: plot.left, top: plot.top, width: plot.width, height: plot.height }}>
      <svg aria-hidden="true" width={plot.width} height={plot.height}>
        <line x1={from.x} y1={from.y} x2={to.x} y2={to.y} />
        <circle cx={from.x} cy={from.y} r={3.5} className="detail-ruler-start" />
        <circle cx={to.x} cy={to.y} r={3} className="detail-ruler-end" />
      </svg>
      <div className="detail-ruler-summary" data-ruler-summary data-ruler-direction={direction} style={{ left, top, width }}>
        <div className="detail-ruler-distance">相隔 {bars} 根 K 线</div>
        <dl>
          <dt>涨跌</dt><dd>{formatChange(change)}</dd>
          <dt>涨跌幅</dt><dd>{formatChange(percent, "%")}</dd>
        </dl>
      </div>
    </div>
  );
}
