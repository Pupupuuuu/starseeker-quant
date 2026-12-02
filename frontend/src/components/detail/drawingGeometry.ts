import type { DrawingLineAppearance } from "./DrawingLineStyleControls";

export const drawingTypes = [
  { id: "horizontal", label: "水平线" },
  { id: "trend", label: "趋势线" },
  { id: "box", label: "箱体线" },
  { id: "channel", label: "通道线" },
] as const;

export const drawingExtensions = [
  { id: "segment", label: "线段" },
  { id: "ray", label: "射线" },
  { id: "line", label: "直线" },
] as const;

export type DrawingType = typeof drawingTypes[number]["id"];
export type DrawingExtension = typeof drawingExtensions[number]["id"];
export type DrawingRayDirection = "left" | "right";
export type DrawingPoint = { date: string; price: number; barOffset: number };
export type DrawingPosition = { x: number; y: number };
export type DrawingLine = { start: DrawingPosition; end: DrawingPosition };

export const drawingAuxiliaryLineIds = ["center", "upperEdge", "upperCenter", "lowerEdge", "lowerCenter"] as const;
export type DrawingAuxiliaryLineId = typeof drawingAuxiliaryLineIds[number];
export type DrawingAuxiliaryLines = Partial<Record<DrawingAuxiliaryLineId, {
  enabled: boolean;
  appearance: DrawingLineAppearance;
}>>;

export type DrawingDraft = {
  type: DrawingType;
  extension: DrawingExtension;
  rayDirection?: DrawingRayDirection;
  appearance: DrawingLineAppearance;
  points: DrawingPoint[];
};

export type SavedDrawing = DrawingDraft & {
  id: string;
  referenceDate: string;
  auxiliaryLines?: DrawingAuxiliaryLines;
};

export function supportsDrawingAuxiliaryLines(type: DrawingType): boolean {
  return type === "box" || type === "channel";
}

export function usesRayDirection(type: DrawingType, extension: DrawingExtension) {
  return extension === "ray" && (type === "horizontal" || type === "box");
}

export function requiredDrawingPoints(type: DrawingType, extension: DrawingExtension, direction?: DrawingRayDirection): number {
  const dateFree = extension === "line" || Boolean(direction && usesRayDirection(type, extension));
  if (type === "horizontal") return dateFree ? 1 : 2;
  if (type === "trend") return 2;
  return type === "box" && dateFree ? 2 : 3;
}

export function canPlaceDrawingPoint(draft: DrawingDraft, point: DrawingPoint): boolean {
  const { type, extension, points } = draft;
  const required = requiredDrawingPoints(type, extension, draft.rayDirection);
  if (points.length >= required) return false;

  const [first, second] = points;
  if (!first) return true;
  if (!second) {
    if (type === "box" && required === 2) return point.price !== first.price;
    return point.date !== first.date;
  }
  if (type === "box") return point.price !== first.price;

  const span = second.barOffset - first.barOffset;
  if (span === 0) return false;
  const progress = (point.barOffset - first.barOffset) / span;
  if ((extension === "segment" && (progress < 0 || progress > 1))
    || (extension === "ray" && progress < 0)) return false;

  const priceOnFirst = first.price + (second.price - first.price) * progress;
  const priceTolerance = Number.EPSILON * Math.max(1, Math.abs(point.price), Math.abs(priceOnFirst)) * 4;
  return Math.abs(point.price - priceOnFirst) > priceTolerance;
}

function priceAt(line: DrawingLine, x: number): number {
  return line.start.y + (line.end.y - line.start.y) * ((x - line.start.x) / (line.end.x - line.start.x));
}

export function convertSlopedDrawingPoints(
  drawing: SavedDrawing, extension: "ray" | "segment", target: Pick<DrawingPoint, "date" | "barOffset">,
): DrawingPoint[] | null {
  const [first, second, third] = drawing.points;
  if (!first || !second || first.barOffset === second.barOffset || first.barOffset === target.barOffset) return null;

  const baseline = {
    start: { x: first.barOffset, y: first.price },
    end: { x: second.barOffset, y: second.price },
  };
  const direction = Math.sign(target.barOffset - first.barOffset);
  const keepsSecond = extension === "ray" && direction === Math.sign(second.barOffset - first.barOffset);
  const end = keepsSecond ? second : { ...target, price: priceAt(baseline, target.barOffset) };
  if (!third) return [first, end];

  const distance = (third.barOffset - first.barOffset) * direction;
  const inRange = distance >= 0 && (extension === "ray" || distance <= Math.abs(end.barOffset - first.barOffset));
  // 第三个点只用于确定平行边，越界时改用起点日期并保留两边的价差。
  const offset = third.price - priceAt(baseline, third.barOffset);
  return [first, end, inRange ? third : { ...first, price: first.price + offset }];
}

export function buildDrawingLines(
  type: DrawingType,
  extension: DrawingExtension,
  points: readonly DrawingPosition[],
  direction?: DrawingRayDirection,
): DrawingLine[] {
  const [first, second, third] = points;
  if (!first) return [];

  if (type === "horizontal" || type === "box") {
    const controlledRay = direction && usesRayDirection(type, extension);
    const endX = controlledRay ? first.x + (direction === "left" ? -1 : 1)
      : extension === "line" ? first.x + 1 : second?.x ?? first.x + 1;
    if (endX === first.x) return [];

    const horizontalAt = (y: number) => ({ start: { x: first.x, y }, end: { x: endX, y } });
    const baseline = horizontalAt(first.y);
    const otherEdge = type === "box" ? (extension === "line" || controlledRay ? second : third) : undefined;
    return otherEdge ? [baseline, horizontalAt(otherEdge.y)] : [baseline];
  }

  if (!second || first.x === second.x) return [];
  const baseline = { start: first, end: second };
  if (type === "trend" || !third) return [baseline];

  // 第三个落点只改变平行边的价格偏移，两条边的起止日期保持对齐。
  const offset = third.y - priceAt(baseline, third.x);
  return [baseline, {
    start: { x: first.x, y: first.y + offset },
    end: { x: second.x, y: second.y + offset },
  }];
}

export function clipDrawingLine(line: DrawingLine, extension: DrawingExtension, minX: number, maxX: number): DrawingLine | null {
  const { start, end } = line;
  if (start.x === end.x) return null;
  const forward = start.x < end.x;
  let left = minX;
  let right = maxX;
  if (extension === "segment") {
    left = Math.max(left, Math.min(start.x, end.x));
    right = Math.min(right, Math.max(start.x, end.x));
  } else if (extension === "ray") {
    if (forward) left = Math.max(left, start.x);
    else right = Math.min(right, start.x);
  }
  if (left >= right) return null;

  const startX = forward ? left : right;
  const endX = forward ? right : left;
  return { start: { x: startX, y: priceAt(line, startX) }, end: { x: endX, y: priceAt(line, endX) } };
}
