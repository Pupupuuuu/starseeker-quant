import type { DrawingLineAppearance } from "./DrawingLineStyleControls";
import {
  drawingAuxiliaryLineIds,
  drawingExtensions,
  drawingTypes,
  requiredDrawingPoints,
  supportsDrawingAuxiliaryLines,
  usesRayDirection,
  type DrawingAuxiliaryLines,
  type DrawingPoint,
  type SavedDrawing,
} from "./drawingGeometry.ts";
import type { DetailChartPeriod } from "./chartPanelState.ts";

const dateFormat = /^\d{4}-\d{2}-\d{2}$/;
const timestampFormat = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?$/;
const dayKeyFormat = /^\d{10}$/;
const minuteKeyFormat = /^\d{10}T\d{2}:\d{2}:\d{2}$/;
const colorFormat = /^#[0-9a-f]{6}$/i;
const validLinePatterns = ["solid", "dash", "dot", "dash-dot", "dash-dot-dot"];
export type DrawingScope = string | { replayId: string } | { blindReplayId: string; realDates?: boolean };
export type DrawingPeriod = DetailChartPeriod;
export const DRAWING_STORAGE_EVENT = "starseeker:drawing-storage-change";

export function drawingScopeKey(scope: DrawingScope): string {
  if (typeof scope === "string") return `detail:${scope}`;
  return "blindReplayId" in scope ? `blind-replay:${scope.blindReplayId}` : `replay:${scope.replayId}`;
}

export function notifyDrawingStorageChange(scope: DrawingScope, period: DrawingPeriod): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(DRAWING_STORAGE_EVENT, {
    detail: { scope: drawingScopeKey(scope), period },
  }));
}

const drawingPrefix = (scope: DrawingScope, period: DrawingPeriod) => {
  if (typeof scope === "string") {
    // 日线沿用已有键，升级后刷新仍能读到历史绘图。
    return period === "daily"
      ? `starseeker.drawings.v1.daily.${scope}.`
      : `starseeker.drawings.v1.${period}.${scope}.`;
  }
  if ("blindReplayId" in scope) return `starseeker.drawings.v1.blind-replay.${period}.${scope.blindReplayId}.`;
  return period === "daily"
    ? `starseeker.drawings.v1.replay.${scope.replayId}.`
    : `starseeker.drawings.v1.replay.${period}.${scope.replayId}.`;
};
const autoSnapKey = "starseeker.drawing.autoSnap";

export function readAutoSnap(): boolean {
  try {
    return localStorage.getItem(autoSnapKey) !== "off";
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    return true;
  }
}

export function saveAutoSnap(enabled: boolean): boolean {
  try {
    localStorage.setItem(autoSnapKey, enabled ? "on" : "off");
    return true;
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    return false;
  }
}

function isDrawingPoint(value: unknown, datePattern: RegExp): value is DrawingPoint {
  if (!value || typeof value !== "object") return false;
  const point = value as Partial<DrawingPoint>;
  const dateValid = typeof point.date === "string" && datePattern.test(point.date);
  return dateValid
    && Number.isFinite(point.price) && Number.isInteger(point.barOffset);
}

function isDrawingLineAppearance(value: unknown): value is DrawingLineAppearance {
  if (!value || typeof value !== "object") return false;
  const { color, pattern, solidWidth } = value as DrawingLineAppearance;
  return typeof color === "string" && colorFormat.test(color)
    && typeof pattern === "string" && validLinePatterns.includes(pattern)
    && Number.isInteger(solidWidth) && solidWidth >= 1 && solidWidth <= 7;
}

function isDrawingAuxiliaryLines(value: unknown): value is DrawingAuxiliaryLines {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([id, line]) => (
    drawingAuxiliaryLineIds.some((knownId) => knownId === id)
    && line && typeof line === "object" && typeof line.enabled === "boolean"
    && isDrawingLineAppearance(line.appearance)
  ));
}

function isSavedDrawing(value: unknown, datePattern: RegExp): value is SavedDrawing {
  if (!value || typeof value !== "object") return false;
  const drawing = value as Partial<SavedDrawing>;
  const type = drawingTypes.find((item) => item.id === drawing.type)?.id;
  const extension = drawingExtensions.find((item) => item.id === drawing.extension)?.id;
  const auxiliaryLines = drawing.auxiliaryLines;
  const direction = drawing.rayDirection;
  return Boolean(type && extension && typeof drawing.id === "string"
    && typeof drawing.referenceDate === "string"
    && datePattern.test(drawing.referenceDate)
    && (direction === undefined || (usesRayDirection(type, extension) && (direction === "left" || direction === "right")))
    && Array.isArray(drawing.points) && drawing.points.length === requiredDrawingPoints(type, extension, direction)
    && drawing.points.every((point) => isDrawingPoint(point, datePattern))
    && isDrawingLineAppearance(drawing.appearance)
    && (auxiliaryLines === undefined || (supportsDrawingAuxiliaryLines(type) && isDrawingAuxiliaryLines(auxiliaryLines))));
}

export function readDailyDrawings(scope: DrawingScope, period: DrawingPeriod = "daily") {
  const drawings: SavedDrawing[] = [];
  let readFailed = false;
  const numberedDays = typeof scope !== "string" && "blindReplayId" in scope && !scope.realDates;
  const pattern = numberedDays ? (period === "daily" ? dayKeyFormat : minuteKeyFormat)
    : (period === "daily" ? dateFormat : timestampFormat);
  try {
    const prefix = drawingPrefix(scope, period);
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (!key?.startsWith(prefix)) continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      try {
        const drawing: unknown = JSON.parse(raw);
        if (isSavedDrawing(drawing, pattern)) drawings.push(drawing);
        else readFailed = true;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        readFailed = true;
      }
    }
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    readFailed = true;
  }
  return { drawings, readFailed };
}

export function saveDailyDrawing(scope: DrawingScope, drawing: SavedDrawing, period: DrawingPeriod = "daily"): boolean {
  try {
    // 每条绘图单独写入，多个详情窗口新增时不会覆盖彼此的记录。
    localStorage.setItem(drawingPrefix(scope, period) + drawing.id, JSON.stringify(drawing));
    notifyDrawingStorageChange(scope, period);
    return true;
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    return false;
  }
}

export function deleteDailyDrawings(
  scope: DrawingScope,
  targets: readonly string[] | "all",
  period: DrawingPeriod = "daily",
): { deletedIds: string[]; failed: boolean } {
  const prefix = drawingPrefix(scope, period);
  const ids = new Set<string>(targets === "all" ? [] : targets);
  const deletedIds: string[] = [];

  try {
    if (targets === "all") {
      // 先记录匹配项，避免删除导致索引变化而漏掉绘图。
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (key?.startsWith(prefix)) ids.add(key.slice(prefix.length));
      }
    }

    for (const id of ids) {
      localStorage.removeItem(prefix + id);
      deletedIds.push(id);
    }
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    return { deletedIds, failed: true };
  }
  notifyDrawingStorageChange(scope, period);

  return { deletedIds, failed: false };
}
