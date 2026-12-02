import { useCallback, useEffect, useState } from "react";
import type { DailyBar } from "../../app/detailApi";
import type { DrawingLineAppearance } from "./DrawingLineStyleControls";
import { loadDrawingPointQuote, resolveDrawingDates } from "./drawingDates";
import { finishDrawingEdit, readDrawingEditAnchors, type DrawingDatePick, type DrawingEditInput } from "./drawingEditing";
import {
  canPlaceDrawingPoint, requiredDrawingPoints, type DrawingDraft, type DrawingExtension, type DrawingPoint,
  type DrawingType, type SavedDrawing,
} from "./drawingGeometry";
import {
  deleteDailyDrawings, readAutoSnap, readDailyDrawings, saveAutoSnap, saveDailyDrawing,
  DRAWING_STORAGE_EVENT, drawingScopeKey, type DrawingPeriod, type DrawingScope,
} from "./drawingStorage";

const NO_DRAWINGS: SavedDrawing[] = [];
const DRAWING_DELETE_ERROR = "部分绘图未能删除，请重试";

type MapDate = (date: string) => string | null;
export type DrawingDateMapping = { toChart: MapDate; toStorage: MapDate };

function mapDrawingDates(drawing: SavedDrawing, map: MapDate): SavedDrawing | null {
  const referenceDate = map(drawing.referenceDate);
  if (!referenceDate) return null;
  const points = [];
  for (const point of drawing.points) {
    const date = map(point.date);
    if (!date) return null;
    points.push({ ...point, date });
  }
  return { ...drawing, referenceDate, points };
}

type ChartDrawingOptions = {
  symbol?: string;
  scope?: DrawingScope;
  rows: readonly DailyBar[];
  dates: readonly string[];
  hidden: boolean;
  onHiddenChange: (hidden: boolean) => void;
  period?: DrawingPeriod;
  numberedDays?: boolean;
  dateMapping?: DrawingDateMapping;
  loadHistory?: Parameters<typeof loadDrawingPointQuote>[4];
  loadStatistics?: Parameters<typeof resolveDrawingDates>[4];
};

export function useChartDrawings({
  symbol, scope = symbol, period = "daily", rows, dates, hidden, onHiddenChange,
  loadHistory, loadStatistics, numberedDays = false, dateMapping,
}: ChartDrawingOptions) {
  const [draft, setDraft] = useState<DrawingDraft | null>(null);
  const [autoSnap, setAutoSnap] = useState(readAutoSnap);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [datePick, setDatePick] = useState<DrawingDatePick | null>(null);
  const [eraserActive, setEraserActive] = useState(false);
  const [rulerActive, setRulerActive] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [drawings, setDrawings] = useState<SavedDrawing[]>(NO_DRAWINGS);
  const [error, setError] = useState<string | null>(null);
  const editing = drawings.find((drawing) => drawing.id === editingId);
  const toolActive = draft !== null || eraserActive || rulerActive;

  const cancelDrawing = useCallback(() => {
    setDraft(null);
    setEraserActive(false);
    setRulerActive(false);
  }, []);

  const dismissEdit = useCallback(() => {
    setEditingId(null);
    setDatePick(null);
  }, []);

  useEffect(() => {
    if (!toolActive || clearing || editingId) return;
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      cancelDrawing();
    };
    // 样式弹框先处理 Esc，第二次 Esc 再退出当前工具。
    window.addEventListener("keydown", cancelOnEscape);
    return () => window.removeEventListener("keydown", cancelOnEscape);
  }, [cancelDrawing, clearing, editingId, toolActive]);

  const reset = useCallback(() => {
    cancelDrawing();
    dismissEdit();
    setClearing(false);
    const stored = scope ? readDailyDrawings(scope, period) : { drawings: NO_DRAWINGS, readFailed: false };
    const visible = dateMapping
      ? stored.drawings.map((drawing) => mapDrawingDates(drawing, dateMapping.toChart)).filter((drawing) => drawing !== null)
      : stored.drawings;
    setDrawings(visible);
    setError(stored.readFailed || visible.length !== stored.drawings.length ? "部分本地绘图无法读取" : null);
  }, [cancelDrawing, dateMapping, dismissEdit, period, scope]);

  useEffect(() => {
    if (!scope || typeof window === "undefined") return;
    const refresh = (event: Event) => {
      const detail = (event as CustomEvent<{ scope?: string; period?: DrawingPeriod }>).detail;
      if (detail?.scope === drawingScopeKey(scope) && detail.period === period) reset();
    };
    window.addEventListener(DRAWING_STORAGE_EVENT, refresh);
    return () => window.removeEventListener(DRAWING_STORAGE_EVENT, refresh);
  }, [period, reset, scope]);

  const cancelDatePick = () => { if (datePick) dismissEdit(); };

  const startDrawing = (type: DrawingType, extension: DrawingExtension, appearance: DrawingLineAppearance) => {
    cancelDatePick();
    if (hidden) onHiddenChange(false);
    setEraserActive(false);
    setRulerActive(false);
    setDraft({ type, extension, appearance, points: [] });
  };

  const toggleEraser = () => {
    cancelDatePick();
    setDraft(null);
    setRulerActive(false);
    setEraserActive((current) => !current);
  };

  const toggleRuler = () => {
    cancelDatePick();
    setDraft(null);
    setEraserActive(false);
    setRulerActive((current) => !current);
  };

  const toggleDrawings = () => {
    cancelDatePick();
    setDraft(null);
    setEraserActive(false);
    onHiddenChange(!hidden);
  };

  const changeAutoSnap = (enabled: boolean) => {
    setAutoSnap(enabled);
    if (!saveAutoSnap(enabled)) setError("无法保存吸附开关，本页设置仍然生效");
  };

  const storeDrawing = (drawing: SavedDrawing) => {
    const stored = dateMapping ? mapDrawingDates(drawing, dateMapping.toStorage) : drawing;
    return Boolean(scope && stored && saveDailyDrawing(scope, stored, period));
  };

  const replaceDrawing = (updated: SavedDrawing) => {
    if (!storeDrawing(updated)) return false;
    setDrawings((current) => current.map((drawing) => drawing.id === updated.id ? updated : drawing));
    return true;
  };

  const saveDrawingMove = (updated: SavedDrawing) => {
    if (!replaceDrawing(updated)) setError("无法保存绘图移动，已恢复原位置");
  };

  const loadPointQuote = (date: string, signal: AbortSignal) => symbol
    ? loadDrawingPointQuote(symbol, rows, date, signal, loadHistory, period, numberedDays)
    : Promise.resolve(null);

  const resolveDrawingEdit = async (input: DrawingEditInput, signal: AbortSignal) => {
    if (!symbol || !editing) throw new Error("找不到要修改的绘图");
    const anchors = readDrawingEditAnchors(editing.type, input, period, numberedDays);
    const { referenceDate, offsets } = await resolveDrawingDates(
      symbol, dates, anchors.map((point) => point.date), signal, loadStatistics, period, loadHistory,
    );
    signal.throwIfAborted();
    return finishDrawingEdit(editing, input, anchors, referenceDate, offsets, period, numberedDays);
  };

  const prepareDrawingConversion = (input: DrawingEditInput, signal: AbortSignal) =>
    resolveDrawingEdit({ ...input, extension: "line" }, signal);

  const saveDrawingEdit = async (input: DrawingEditInput, signal: AbortSignal) => {
    const updated = await resolveDrawingEdit(input, signal);
    signal.throwIfAborted();
    if (!replaceDrawing(updated)) throw new Error("无法保存绘图修改，请重试");
    dismissEdit();
  };

  const deleteDrawings = (targets: readonly string[] | "all") => {
    if (!scope) return;
    const { deletedIds, failed } = deleteDailyDrawings(scope, targets, period);
    if (targets === "all" && !failed) setDrawings(NO_DRAWINGS);
    else {
      const deleted = new Set(deletedIds);
      setDrawings((current) => current.filter((item) => !deleted.has(item.id)));
    }
    if (failed) setError(DRAWING_DELETE_ERROR);
    else {
      setError((current) => targets === "all" || current === DRAWING_DELETE_ERROR ? null : current);
      cancelDrawing();
    }
  };

  const updateDrawingStyle = (extension: DrawingExtension, appearance: DrawingLineAppearance) => {
    setDraft((current) => current && {
      ...current,
      extension,
      appearance,
      points: current.extension === extension ? current.points : [],
    });
  };

  const placeDrawingPoint = (point: DrawingPoint) => {
    if (!draft || !scope || !canPlaceDrawingPoint(draft, point)) return;
    const next = { ...draft, points: [...draft.points, point] };
    if (next.points.length < requiredDrawingPoints(next.type, next.extension)) {
      setDraft(next);
      return;
    }
    const referenceDate = rows.at(-1)?.date;
    if (!referenceDate) return;
    const drawing: SavedDrawing = { ...next, id: crypto.randomUUID(), referenceDate };
    setDrawings((current) => [...current, drawing]);
    if (!storeDrawing(drawing)) setError("无法保存绘图，当前页面仍可查看");
    cancelDrawing();
  };

  const toolbarProps = {
    draft, eraserActive, rulerActive, drawingsHidden: hidden, hasDrawings: drawings.length > 0, autoSnap,
    onStartDrawing: startDrawing, onCancelDrawing: cancelDrawing, onUpdateDrawingStyle: updateDrawingStyle,
    onToggleEraser: toggleEraser, onToggleRuler: toggleRuler, onToggleDrawings: toggleDrawings,
    onClearDrawings: () => { cancelDatePick(); setClearing(true); }, onAutoSnapChange: changeAutoSnap,
  };
  const toolbarStateKey = [
    period, hidden, autoSnap, drawings.length, draft?.type ?? "", draft?.extension ?? "", draft?.points.length ?? 0,
    eraserActive, rulerActive, Boolean(datePick),
  ].join("|");
  const chartProps = {
    drawings: hidden ? NO_DRAWINGS : drawings, drawingDraft: draft, autoSnap,
    onDrawingPoint: placeDrawingPoint, onEditDrawing: setEditingId, onMoveDrawing: saveDrawingMove,
    eraserActive, rulerActive, onEraseDrawings: deleteDrawings, drawingDatePick: datePick,
  };
  return { toolbarProps, toolbarStateKey, chartProps, reset, error, clearing, editing, datePick, setDatePick,
    loadPointQuote, prepareDrawingConversion, saveDrawingEdit,
    dismissEdit, cancelClear: () => setClearing(false), confirmClear: () => {
      setClearing(false);
      deleteDrawings("all");
    } };
}
