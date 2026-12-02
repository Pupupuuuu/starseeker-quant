import { useId, useMemo } from "react";
import { formatChange, formatNumber } from "../../app/marketFormat";
import { previewDrawingDate, type DrawingDatePick } from "./drawingEditing";
import { defaultLineWidth, getDrawingLineDash, type DrawingLineAppearance } from "./DrawingLineStyleControls";
import {
  buildDrawingLines, clipDrawingLine, type DrawingAuxiliaryLineId, type DrawingAuxiliaryLines, type DrawingDraft,
  type DrawingLine, type DrawingPoint, type DrawingPosition, type SavedDrawing,
} from "./drawingGeometry";

export type DrawingArea = { left: number; top: number; width: number; height: number };

export type DrawingPlot = DrawingArea & {
  startIndex: number;
  endIndex: number;
  priceAtTop: number;
  priceAtBottom: number;
  dates: readonly string[];
};

type ProjectedLine = DrawingLine & { edgeIndex: number; startPrice: number };
type AuxiliaryStroke = DrawingLine & { id: DrawingAuxiliaryLineId; appearance: DrawingLineAppearance };
type ProjectedAnchor = DrawingPosition & { index: number };
type ProjectedDrawing = { drawing: SavedDrawing; lines: ProjectedLine[]; auxiliary: AuxiliaryStroke[]; anchors: ProjectedAnchor[] };

export type DrawingHit = { drawing: SavedDrawing } & (
  { kind: "anchor"; anchor: ProjectedAnchor } | { kind: "line"; edgeIndex: number }
);

function toPlotPixels(plot: DrawingPlot, { x, y }: DrawingPosition): DrawingPosition {
  return {
    x: (x - plot.startIndex + 0.5) * plot.width / (plot.endIndex - plot.startIndex + 1),
    y: (plot.priceAtTop - y) * plot.height / (plot.priceAtTop - plot.priceAtBottom),
  };
}

const auxiliaryPositions: readonly { id: DrawingAuxiliaryLineId; ratio: number; edge?: DrawingAuxiliaryLineId }[] = [
  { id: "center", ratio: 0.5 },
  { id: "upperEdge", ratio: 2 },
  { id: "upperCenter", ratio: 1.5, edge: "upperEdge" },
  { id: "lowerEdge", ratio: -1 },
  { id: "lowerCenter", ratio: -0.5, edge: "lowerEdge" },
];

function buildAuxiliaryStrokes([first, second]: readonly DrawingLine[], config: DrawingAuxiliaryLines | undefined): AuxiliaryStroke[] {
  if (!config || !first || !second) return [];
  const [lower, upper] = first.start.y <= second.start.y ? [first, second] : [second, first];
  const width = upper.start.y - lower.start.y;
  if (width === 0) return [];

  // 价格间距按较低的一边计算，与画线顺序、斜率和射线方向无关。
  return auxiliaryPositions.flatMap(({ id, ratio, edge }) => {
    const style = config[id];
    if (!style?.enabled || (edge && !config[edge]?.enabled)) return [];
    const offset = width * ratio;
    return [{ id, appearance: style.appearance,
      start: { ...lower.start, y: lower.start.y + offset },
      end: { ...lower.end, y: lower.end.y + offset },
    }];
  });
}

function projectDrawing(drawing: DrawingDraft & Pick<SavedDrawing, "auxiliaryLines">, referenceDate: string | undefined,
  plot: DrawingPlot, indices: Map<string, number>) {
  let baseline = referenceDate ? indices.get(referenceDate) : plot.dates.length - 1;
  if (baseline === undefined) {
    // 历史分批加载时，已加载的日期可找回该画线的交易日坐标原点。
    const anchor = drawing.points.find((point) => indices.has(point.date));
    if (anchor) baseline = indices.get(anchor.date)! - anchor.barOffset;
  }
  const hasDateBaseline = baseline !== undefined;
  if (!hasDateBaseline && (drawing.extension !== "line" || (drawing.type !== "horizontal" && drawing.type !== "box"))) {
    return { lines: [], auxiliary: [], anchors: [] };
  }

  const timeMin = plot.startIndex - 0.5;
  const timeMax = plot.endIndex + 0.5;
  const anchorIndex = baseline ?? 0;
  const points = drawing.points.map((point) => ({ x: indices.get(point.date) ?? anchorIndex + point.barOffset, y: point.price }));
  const projectLine = (line: DrawingLine) => {
    const clipped = clipDrawingLine(line, drawing.extension, timeMin, timeMax);
    return clipped && { startPrice: clipped.start.y, start: toPlotPixels(plot, clipped.start), end: toPlotPixels(plot, clipped.end) };
  };
  const edges = buildDrawingLines(drawing.type, drawing.extension, points, drawing.rayDirection);
  const lines = edges.flatMap((line, edgeIndex) => {
    const projected = projectLine(line);
    return projected ? [{ ...projected, edgeIndex }] : [];
  });
  const auxiliary = buildAuxiliaryStrokes(edges, drawing.auxiliaryLines).flatMap(({ id, appearance, ...line }) => {
    const projected = projectLine(line);
    return projected ? [{ ...projected, id, appearance }] : [];
  });

  const anchors = hasDateBaseline ? points.flatMap((point, index) => {
    const horizontalEnd = index === 1 && drawing.extension !== "line" && !drawing.rayDirection
      && (drawing.type === "horizontal" || drawing.type === "box");
    const boxRayEdge = index === 1 && drawing.type === "box" && drawing.rayDirection;
    const position = horizontalEnd ? { ...point, y: points[0].y } : boxRayEdge ? { ...point, x: points[0].x } : point;
    const pixel = toPlotPixels(plot, position);
    if (drawing.type === "box" && drawing.extension !== "line" && index === 2 && lines[1]) {
      // 箱体第三点只定价格，标记放在第二条边当前可见的范围内。
      const { start, end } = lines[1];
      pixel.x = Math.max(Math.min(start.x, end.x), Math.min(Math.max(start.x, end.x), pixel.x));
    }
    return pixel.x >= 0 && pixel.x <= plot.width && pixel.y >= 0 && pixel.y <= plot.height ? [{ ...pixel, index }] : [];
  }) : [];
  return { lines, auxiliary, anchors };
}

function drawingStrokeWidth(appearance: DrawingLineAppearance): number {
  return appearance.pattern === "solid" ? appearance.solidWidth : defaultLineWidth;
}

export function projectDrawings(plot: DrawingPlot, drawings: SavedDrawing[]) {
  const indices = new Map(plot.dates.map((date, index) => [date, index]));
  return drawings.map((drawing) => ({ drawing, ...projectDrawing(drawing, drawing.referenceDate, plot, indices) }));
}

function distanceToVisibleLine(point: DrawingPosition, { start, end }: DrawingLine, height: number): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return Number.POSITIVE_INFINITY;
  if (dy === 0 && (start.y < 0 || start.y > height)) return Number.POSITIVE_INFINITY;
  const top = dy === 0 ? 0 : -start.y / dy;
  const bottom = dy === 0 ? 1 : (height - start.y) / dy;
  const first = Math.max(0, Math.min(top, bottom));
  const last = Math.min(1, Math.max(top, bottom));
  if (first > last) return Number.POSITIVE_INFINITY;
  const projection = ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared;
  const ratio = Math.max(first, Math.min(last, projection));
  return Math.hypot(point.x - start.x - ratio * dx, point.y - start.y - ratio * dy);
}

export function drawingAtPoint(projected: ProjectedDrawing[], plot: DrawingPlot, x: number, y: number, markedId: string | null): DrawingHit | null {
  const point = { x: x - plot.left, y: y - plot.top };
  if (point.x < 0 || point.x > plot.width || point.y < 0 || point.y > plot.height) return null;
  const marked = projected.find(({ drawing }) => drawing.id === markedId);
  if (marked) {
    let nearestAnchor: ProjectedAnchor | null = null;
    let anchorDistance = 6;
    for (const anchor of marked.anchors) {
      const distance = Math.hypot(point.x - anchor.x, point.y - anchor.y);
      if (distance <= anchorDistance) {
        nearestAnchor = anchor;
        anchorDistance = distance;
      }
    }
    if (nearestAnchor) return { kind: "anchor", drawing: marked.drawing, anchor: nearestAnchor };
  }

  let nearest: DrawingHit | null = null;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (let index = projected.length - 1; index >= 0; index--) {
    const { drawing, lines } = projected[index];
    const radius = 5 + drawingStrokeWidth(drawing.appearance) / 2;
    for (const line of lines) {
      const distance = distanceToVisibleLine(point, line, plot.height);
      if (distance <= radius && distance < nearestDistance) {
        nearest = { kind: "line", drawing, edgeIndex: line.edgeIndex };
        nearestDistance = distance;
      }
    }
  }
  return nearest;
}

function strokeTouchesArea({ start, end }: DrawingLine, width: number, area: DrawingArea): boolean {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  if (length === 0) return false;

  // 把笔画视为有宽度的线段，沿横纵轴和笔画方向判断两个矩形是否相接。
  const ux = dx / length;
  const uy = dy / length;
  const halfWidth = area.width / 2;
  const halfHeight = area.height / 2;
  const halfStroke = width / 2;
  const x = area.left + halfWidth - (start.x + end.x) / 2;
  const y = area.top + halfHeight - (start.y + end.y) / 2;
  return Math.abs(x) <= halfWidth + Math.abs(dx) / 2 + Math.abs(uy) * halfStroke
    && Math.abs(y) <= halfHeight + Math.abs(dy) / 2 + Math.abs(ux) * halfStroke
    && Math.abs(x * ux + y * uy) <= length / 2 + halfWidth * Math.abs(ux) + halfHeight * Math.abs(uy)
    && Math.abs(x * uy - y * ux) <= halfStroke + halfWidth * Math.abs(uy) + halfHeight * Math.abs(ux);
}

export function eraseTargets(projected: ProjectedDrawing[], plot: DrawingPlot, area: DrawingArea): string[] {
  const relativeArea = { ...area, left: area.left - plot.left, top: area.top - plot.top };
  return projected.filter(({ drawing, lines }) => (
    lines.some((line) => strokeTouchesArea(line, drawingStrokeWidth(drawing.appearance), relativeArea))
  )).map(({ drawing }) => drawing.id);
}

function paintLine(key: number | DrawingAuxiliaryLineId, { start, end }: DrawingLine, appearance: DrawingLineAppearance,
  eraseHit: boolean, auxiliaryId?: DrawingAuxiliaryLineId) {
  const width = drawingStrokeWidth(appearance);
  return (
    <line key={key} data-drawing-auxiliary-line={auxiliaryId} x1={start.x} y1={start.y} x2={end.x} y2={end.y}
      stroke={eraseHit ? "var(--color-error)" : appearance.color} strokeWidth={eraseHit ? width + 1 : width}
      strokeDasharray={getDrawingLineDash(appearance.pattern)} />
  );
}

function paintLines(drawing: DrawingDraft, lines: ProjectedLine[], eraseHit = false) {
  return lines.map((line) => paintLine(line.edgeIndex, line, drawing.appearance, eraseHit));
}

function labelWidth(text: string): number {
  // 数字等宽，中文单位和全角括号各占一个字宽。
  return Array.from(text).reduce((width, char) => width + (char.charCodeAt(0) < 128 ? 7 : 11), 0);
}

function paintLineLabel(drawing: SavedDrawing, lines: ProjectedLine[], plot: DrawingArea) {
  const [first, second] = lines;
  if (!first) return null;
  let text: string;
  let kind: "gain" | "price";
  let y: number;
  if (drawing.type === "box" && second) {
    const [upper, lower] = second.startPrice > first.startPrice ? [second, first] : [first, second];
    if (upper.start.y < 0 || upper.start.y > plot.height) return null;
    const difference = upper.startPrice - lower.startPrice;
    const percent = lower.startPrice > 0 ? difference / lower.startPrice * 100 : null;
    const priceChange = formatChange(difference, " 元");
    text = percent !== null && Number.isFinite(percent)
      ? `${formatChange(percent, "%")}（${priceChange}）`
      : priceChange;
    kind = "gain";
    y = upper.start.y - 5;
  } else if (drawing.type === "horizontal" && first.start.y >= 0 && first.start.y <= plot.height) {
    text = formatNumber(first.startPrice);
    kind = "price";
    y = first.start.y - 5;
  } else return null;

  const left = Math.min(first.start.x, first.end.x);
  const x = Math.max(4, Math.min(left + 4, plot.width - labelWidth(text) - 4));
  return (
    <text className="detail-drawing-label" data-drawing-label={kind} x={x} y={y}
      fill={kind === "gain" ? drawing.appearance.color : "var(--color-text-primary)"}>{text}</text>
  );
}

export default function DrawingOverlay({ plot, projected, draft, pointer, pointAllowed, eraseHits, hoveredDrawingId, snapped, datePick }: {
  plot: DrawingPlot;
  projected: ProjectedDrawing[];
  draft: DrawingDraft | null;
  pointer: DrawingPoint | null;
  pointAllowed: boolean;
  eraseHits: ReadonlySet<string>;
  hoveredDrawingId: string | null;
  snapped: boolean;
  datePick: DrawingDatePick | null;
}) {
  const clipId = useId();
  const plotClip = `url(#${clipId})`;
  const indices = useMemo(() => new Map(plot.dates.map((date, index) => [date, index])), [plot.dates]);
  const pickedDrawing = datePick && pointer ? previewDrawingDate(datePick, pointer.date, indices) : null;
  const previewId = pickedDrawing?.id;
  const saved = useMemo(() => projected.map(({ drawing, lines, auxiliary }) => {
    if (drawing.id === previewId) return null;
    const hit = eraseHits.has(drawing.id);
    return (
      <g key={drawing.id} data-drawing-type={drawing.type} data-drawing-extension={drawing.extension} data-eraser-hit={hit || undefined}>
        <g clipPath={plotClip}>
          {auxiliary.map((line) => paintLine(line.id, line, line.appearance, hit, line.id))}
          {paintLines(drawing, lines, hit)}
        </g>
        {paintLineLabel(drawing, lines, plot)}
      </g>
    );
  }), [projected, eraseHits, plot, plotClip, previewId]);
  if (!projected.length && !draft && !datePick) return null;

  const preview = draft && pointer ? { ...draft, points: [...draft.points, pointer] } : draft;
  const hovered = projected.find(({ drawing }) => drawing.id === hoveredDrawingId);
  const snapIndex = pointer && snapped ? indices.get(pointer.date) : undefined;
  const snapPoint = pointer && snapIndex !== undefined ? toPlotPixels(plot, { x: snapIndex, y: pointer.price }) : null;
  const pickedProjection = pickedDrawing && projectDrawing(pickedDrawing, pickedDrawing.referenceDate, plot, indices);
  return (
    <svg className="detail-drawing-overlay" aria-hidden="true" width={plot.width} height={plot.height + plot.top}
      viewBox={`0 ${-plot.top} ${plot.width} ${plot.height + plot.top}`}
      style={{ position: "absolute", left: plot.left, top: 0, overflow: "hidden", pointerEvents: "none", zIndex: 2 }}>
      <defs><clipPath id={clipId}><rect width={plot.width} height={plot.height} /></clipPath></defs>
      {saved}
      {pickedDrawing && pickedProjection && (
        <g clipPath={plotClip} data-drawing-date-preview>
          {pickedProjection.auxiliary.map((line) => paintLine(line.id, line, line.appearance, false, line.id))}
          {paintLines(pickedDrawing, pickedProjection.lines)}
        </g>
      )}
      {preview ? (
        <g data-drawing-preview={preview.type} clipPath={plotClip} opacity={pointAllowed ? 0.85 : 0.55}>
          {paintLines(preview, projectDrawing(preview, undefined, plot, indices).lines)}
          {snapPoint && <circle data-drawing-snap cx={snapPoint.x} cy={snapPoint.y} r={3} fill="var(--color-accent)" />}
        </g>
      ) : null}
      {hovered && (
        <g data-drawing-anchors={hovered.drawing.id} clipPath={plotClip}>
          {hovered.anchors.map(({ x, y, index }) => (
            <circle key={index} data-drawing-anchor data-drawing-anchor-index={index} cx={x} cy={y} r={4}
              fill="var(--color-panel)" stroke="var(--color-accent-text)" strokeWidth={1.5} />
          ))}
        </g>
      )}
    </svg>
  );
}
