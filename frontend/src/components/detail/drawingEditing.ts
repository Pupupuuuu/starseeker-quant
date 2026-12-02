import type { DrawingLineAppearance } from "./DrawingLineStyleControls";
import { formatDrawingDateInput, parseDrawingDate } from "./drawingDates.ts";
import type { DrawingPeriod } from "./drawingStorage";
import { periodLabel } from "./chartPanelState.ts";
import {
  canPlaceDrawingPoint,
  convertSlopedDrawingPoints,
  supportsDrawingAuxiliaryLines,
  usesRayDirection,
  type DrawingAuxiliaryLines,
  type DrawingDraft,
  type DrawingExtension,
  type DrawingPoint,
  type DrawingRayDirection,
  type DrawingType,
  type SavedDrawing,
} from "./drawingGeometry.ts";

type DrawingEditPoint = { date: string; price: string };
type DrawingEditField = { index: number; label: string; date: boolean; price: boolean };
type DrawingEditAnchor = { date: string; price: number };

export type DrawingEditInput = {
  extension: DrawingExtension;
  rayDirection: DrawingRayDirection;
  appearance: DrawingLineAppearance;
  points: DrawingEditPoint[];
  auxiliaryLines?: DrawingAuxiliaryLines;
};

export type DrawingDatePick = {
  drawing: SavedDrawing;
  input: DrawingEditInput;
  label: string;
  period: DrawingPeriod;
  numberedDays?: boolean;
  saving?: boolean;
  onSelect: (input: DrawingEditInput) => void;
  onCancel: () => void;
} & (
  { mode: "date"; index: number }
  | { mode: "convert"; onPrecise: () => void; preparing?: boolean; source?: SavedDrawing }
);

export function drawingEditFields(type: DrawingType, extension: DrawingExtension, direction?: DrawingRayDirection): DrawingEditField[] {
  const directed = direction !== undefined && usesRayDirection(type, extension);
  const first = { index: 0, label: "定位点 1", date: true, price: true };
  const second = { index: 1, label: "定位点 2", date: true, price: type !== "horizontal" && type !== "box" };
  if (type === "horizontal") return extension === "line" || directed ? [first] : [first, second];
  if (type === "trend") return [first, second];

  // B 只用于设定范围，保持箱体的第二个价位在 C，切换延伸方式时会沿用它。
  if (type === "box" && (extension === "line" || directed)) {
    return [first, { index: 2, label: "定位点 2", date: !directed, price: true }];
  }
  return [first, second, { index: 2, label: "定位点 3", date: type === "channel", price: true }];
}

export function createDrawingEditInput(drawing: SavedDrawing, period: DrawingPeriod = "daily", numberedDays = false): DrawingEditInput {
  const points = Array.from({ length: 3 }, () => ({ date: "", price: "" }));
  drawingEditFields(drawing.type, drawing.extension, drawing.rayDirection).forEach(({ index }, position) => {
    const point = drawing.points[position];
    if (point) points[index] = { date: formatDrawingDateInput(point.date, period, numberedDays), price: String(point.price) };
  });
  const [first, second] = drawing.points;
  const rayDirection = drawing.rayDirection
    ?? (drawing.extension !== "line" && second && second.barOffset < first.barOffset ? "left" : "right");
  return { extension: drawing.extension, rayDirection, appearance: drawing.appearance, points, auxiliaryLines: drawing.auxiliaryLines };
}

function readPrice(value: string, label: string): number {
  if (!value) throw new Error(`请填写${label} 的价格。`);
  const price = Number(value);
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(price)) {
    throw new Error(`${label} 的价格无效。`);
  }
  return price;
}

export function readDrawingEditAnchors(
  type: DrawingType, input: DrawingEditInput, period: DrawingPeriod = "daily", numberedDays = false,
): DrawingEditAnchor[] {
  const anchors: DrawingEditAnchor[] = [];
  for (const field of drawingEditFields(type, input.extension, input.rayDirection)) {
    const raw = input.points[field.index];
    const rawDate = raw?.date.trim() ?? "";
    const rawPrice = raw?.price.trim() ?? "";
    const parsedDate = parseDrawingDate(rawDate, period, numberedDays);
    if (field.date && !parsedDate) {
      const label = numberedDays && period === "daily" ? "日序" : "日期";
      throw new Error(rawDate ? `${field.label} 的${label}无效。` : `请填写${field.label} 的${label}。`);
    }
    const date = parsedDate ?? anchors[0].date;
    const price = field.price ? readPrice(rawPrice, field.label) : anchors[0].price;
    anchors.push({ date, price });
  }
  return anchors;
}

function invalidAnchorMessage(draft: DrawingDraft, point: DrawingPoint): string {
  const { points: [first, second], type, extension } = draft;
  if (type === "box" && (extension === "line" || draft.rayDirection || second)) return "箱体线两条边的价格不能相同。";
  if (!second) return "定位点 1 和定位点 2 需要不同的交易日。";

  const progress = (point.barOffset - first.barOffset) / (second.barOffset - first.barOffset);
  if (extension === "segment" && (progress < 0 || progress > 1)) {
    return "通道线段的定位点 3 必须在前两个定位点的日期范围内。";
  }
  if (extension === "ray" && progress < 0) return "定位点 3 必须在通道射线的延伸方向上。";
  return "通道线的定位点 3 需与第一条边错开。";
}

export function finishDrawingEdit(
  drawing: SavedDrawing,
  input: DrawingEditInput,
  anchors: readonly DrawingEditAnchor[],
  referenceDate: string,
  offsets: ReadonlyMap<string, number>,
  period: DrawingPeriod = "daily",
  numberedDays = false,
): SavedDrawing {
  const rayDirection = usesRayDirection(drawing.type, input.extension) ? input.rayDirection : undefined;
  const draft: DrawingDraft = { type: drawing.type, extension: input.extension, rayDirection, appearance: input.appearance, points: [] };
  const fields = drawingEditFields(drawing.type, input.extension, rayDirection);
  if (anchors.length !== fields.length) throw new Error("请填写所用的定位点。");
  anchors.forEach(({ date, price }, index) => {
    const field = fields[index];
    // 箱体有限延伸的第二条边只需要价位。旧的辅助日期不再可用时，跟随第一个定位点。
    const savedDate = !field.date && !offsets.has(date) ? draft.points[0].date : date;
    const barOffset = offsets.get(savedDate);
    if (barOffset === undefined || !Number.isInteger(barOffset)) {
      const time = numberedDays ? formatDrawingDateInput(date, period, true) : date;
      throw new Error(`${field.label} 的时间 ${time} 没有该标的的${periodLabel(period)}行情。`);
    }
    const point = { date: savedDate, price, barOffset };
    if (!canPlaceDrawingPoint(draft, point)) throw new Error(invalidAnchorMessage(draft, point));
    draft.points.push(point);
  });
  return {
    ...draft,
    id: drawing.id,
    referenceDate,
    auxiliaryLines: supportsDrawingAuxiliaryLines(drawing.type) ? input.auxiliaryLines : undefined,
  };
}

function referenceIndex(drawing: SavedDrawing, indices: ReadonlyMap<string, number>) {
  const known = drawing.points.find((point) => indices.has(point.date));
  return indices.get(drawing.referenceDate) ?? (known ? indices.get(known.date)! - known.barOffset : undefined);
}

export function drawingInputAtDate(pick: DrawingDatePick, date: string, indices?: ReadonlyMap<string, number>): DrawingEditInput | null {
  const { drawing, input, period, numberedDays } = pick;
  if (pick.mode === "convert") {
    const start = parseDrawingDate(input.points[0].date, period, numberedDays);
    const { extension } = input;
    if (!start || date === start || extension === "line") return null;
    if (drawing.type === "trend" || drawing.type === "channel") {
      if (!pick.source || !indices) return null;
      const target = indices.get(date);
      const origin = referenceIndex(pick.source, indices);
      if (target === undefined || origin === undefined) return null;
      const converted = convertSlopedDrawingPoints(pick.source, extension, { date, barOffset: target - origin });
      if (!converted) return null;
      return {
        ...input,
        rayDirection: date < start ? "left" : "right",
        points: input.points.map((point, i) => converted[i]
          ? { date: formatDrawingDateInput(converted[i].date, period, numberedDays), price: String(converted[i].price) }
          : point),
      };
    }
    if (input.extension === "ray") {
      return { ...input, rayDirection: date < start ? "left" : "right" };
    }
  }

  const index = pick.mode === "date" ? pick.index : 1;
  const fields = drawingEditFields(drawing.type, input.extension, input.rayDirection);
  const other = index === 0 ? 1 : 0;
  if (index < 2 && fields.some((field) => field.index === other && field.date)
    && parseDrawingDate(input.points[other].date, period, numberedDays) === date) return null;
  return {
    ...input,
    points: input.points.map((point, i) => i === index ? { ...point, date: formatDrawingDateInput(date, period, numberedDays) } : point),
  };
}

export function previewDrawingDate(pick: DrawingDatePick, date: string, indices: ReadonlyMap<string, number>) {
  const input = drawingInputAtDate(pick, date, indices);
  if (!input) return null;
  const { period, numberedDays } = pick;
  const drawing = pick.mode === "convert" ? pick.source ?? pick.drawing : pick.drawing;
  const reference = referenceIndex(drawing, indices);
  const origin = reference ?? indices.get(date);
  if (origin === undefined) return null;
  const firstLoadedDate = indices.keys().next().value;
  const offsets = new Map<string, number>();
  try {
    const anchors = readDrawingEditAnchors(drawing.type, input, period, numberedDays);
    for (const anchor of anchors) {
      const loaded = indices.get(anchor.date);
      const saved = reference === undefined ? undefined : drawing.points.find((point) => point.date === anchor.date);
      // 水平转换只需把未加载的更早起点画在视口外，实际日期仍由保存时校验。
      const offscreen = pick.mode === "convert" && !pick.source && firstLoadedDate
        && anchor.date < firstLoadedDate ? -1 - origin : undefined;
      const offset = loaded === undefined ? saved?.barOffset ?? offscreen : loaded - origin;
      if (offset !== undefined) offsets.set(anchor.date, offset);
    }
    return finishDrawingEdit(drawing, input, anchors, reference === undefined ? date : drawing.referenceDate, offsets, period, numberedDays);
  } catch {
    // 定位点尚未补齐时没有可预览的线形，保存时由编辑框提示具体错误。
    return null;
  }
}
