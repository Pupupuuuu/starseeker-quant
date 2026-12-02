import { drawingEditFields } from "./drawingEditing.ts";
import {
  canPlaceDrawingPoint,
  requiredDrawingPoints,
  type DrawingDraft,
  type DrawingPoint,
  type SavedDrawing,
} from "./drawingGeometry.ts";

function drawingIndices(drawing: SavedDrawing, dates: readonly string[]) {
  const indices = drawing.points.map((point) => dates.indexOf(point.date));
  const reference = dates.indexOf(drawing.referenceDate);
  const knownPoint = indices.findIndex((index) => index >= 0);
  // 基准日期暂未载入时，使用已载入定位点推回原基准所在的交易日序号。
  if (reference < 0 && knownPoint < 0) return null;
  const base = reference >= 0 ? reference : indices[knownPoint] - drawing.points[knownPoint].barOffset;
  return { base, indices: indices.map((index, i) => index >= 0 ? index : base + drawing.points[i].barOffset) };
}

function updateDrawing(drawing: SavedDrawing, points: DrawingPoint[]): SavedDrawing | null {
  if (points.length !== requiredDrawingPoints(drawing.type, drawing.extension, drawing.rayDirection)) return null;

  const fields = drawingEditFields(drawing.type, drawing.extension, drawing.rayDirection);
  const draft: DrawingDraft = { ...drawing, points: [] };
  for (let i = 0; i < points.length; i += 1) {
    const point = fields[i].price ? points[i] : { ...points[i], price: points[0].price };
    if (!Number.isFinite(point.price) || !Number.isSafeInteger(point.barOffset) || !canPlaceDrawingPoint(draft, point)) return null;
    draft.points.push(point);
  }

  return { ...drawing, points: draft.points };
}

function moveDrawingEdge(drawing: SavedDrawing, edgeIndex: number, priceDelta: number): SavedDrawing | null {
  if (edgeIndex !== 0 && edgeIndex !== 1) return null;
  if (priceDelta === 0) return drawing;
  const secondEdgeIndex = drawing.points.length - 1;
  // 双线共用时间范围。平移第一条斜线的两个点时，另一条线仍经过未移动的第三点。
  return updateDrawing(drawing, drawing.points.map((point, index) => {
    const moves = edgeIndex === 0 ? index < secondEdgeIndex : index === secondEdgeIndex;
    return moves ? { ...point, price: point.price + priceDelta } : point;
  }));
}

export function moveDrawing(
  drawing: SavedDrawing,
  dates: readonly string[],
  barDelta: number,
  priceDelta: number,
  edgeIndex = 0,
): SavedDrawing | null {
  if (!Number.isSafeInteger(barDelta) || !Number.isFinite(priceDelta)) return null;
  if (drawing.type === "box" || drawing.type === "channel") return moveDrawingEdge(drawing, edgeIndex, priceDelta);
  if (barDelta === 0) {
    if (priceDelta === 0) return drawing;
    return updateDrawing(drawing, drawing.points.map((point) => ({ ...point, price: point.price + priceDelta })));
  }

  const frame = drawingIndices(drawing, dates);
  if (!frame) return null;
  const points: DrawingPoint[] = [];
  for (const [i, point] of drawing.points.entries()) {
    const index = frame.indices[i] + barDelta;
    const date = dates[index];
    if (!date) return null;
    points.push({ date, price: point.price + priceDelta, barOffset: index - frame.base });
  }
  return updateDrawing(drawing, points);
}

export function moveDrawingAnchor(
  drawing: SavedDrawing,
  dates: readonly string[],
  anchorIndex: number,
  point: DrawingPoint,
): SavedDrawing | null {
  const original = drawing.points[anchorIndex];
  const field = drawingEditFields(drawing.type, drawing.extension, drawing.rayDirection)[anchorIndex];
  if (!original || !field) return null;

  const date = field.date ? point.date : original.date;
  const price = field.price ? point.price : original.price;
  if (date === original.date && price === original.price) return drawing;
  if (date === original.date) {
    const points = drawing.points.map((anchor, index) => index === anchorIndex ? { ...anchor, price } : anchor);
    return updateDrawing(drawing, points);
  }

  const index = dates.indexOf(date);
  const frame = drawingIndices(drawing, dates);
  if (index < 0 || !frame) return null;
  const points = drawing.points.map((anchor, i) => i === anchorIndex
    ? { date, price, barOffset: index - frame.base }
    : { ...anchor, barOffset: frame.indices[i] - frame.base });
  return updateDrawing(drawing, points);
}
