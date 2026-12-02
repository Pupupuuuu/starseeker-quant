import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import DrawingLineStyleControls, {
  defaultDrawingLineAppearance, DrawingPickerPopover, type DrawingLineAppearance,
} from "./DrawingLineStyleControls";
import { periodLabel } from "./chartPanelState";
import { drawingTypes, requiredDrawingPoints, type DrawingDraft, type DrawingExtension, type DrawingType } from "./drawingGeometry";
import type { DrawingPeriod } from "./drawingStorage";

type ToolbarPosition = { left: number; top: number; width: number };
type ToolbarDrag = {
  pointerId: number;
  panel: HTMLDivElement;
  offsetX: number;
  offsetY: number;
  width: number;
};

const VIEWPORT_MARGIN = 8;
const keyboardSteps = new Map([
  ["ArrowLeft", [-10, 0]],
  ["ArrowRight", [10, 0]],
  ["ArrowUp", [0, -10]],
  ["ArrowDown", [0, 10]],
]);

function keepToolbarInView(position: ToolbarPosition, panel: HTMLElement): ToolbarPosition {
  const { clientWidth, clientHeight } = document.documentElement;
  const visibleWidth = Math.min(position.width, clientWidth - VIEWPORT_MARGIN * 2);
  return {
    ...position,
    left: Math.max(VIEWPORT_MARGIN, Math.min(position.left, clientWidth - visibleWidth - VIEWPORT_MARGIN)),
    top: Math.max(VIEWPORT_MARGIN, Math.min(position.top, clientHeight - panel.offsetHeight - VIEWPORT_MARGIN)),
  };
}

const drawingIcons: Record<DrawingType, string> = {
  horizontal: "M2 8h12",
  trend: "M3 12.5 13 3.5",
  box: "M2 5h12M2 11h12",
  channel: "M2 9 11 2M5 14l9-7",
};

const showDrawingsIcon = "M1.5 8C3.2 5.7 5.4 4.5 8 4.5s4.8 1.2 6.5 3.5c-1.7 2.3-3.9 3.5-6.5 3.5S3.2 10.3 1.5 8Zm8.25 0a1.75 1.75 0 1 0-3.5 0 1.75 1.75 0 0 0 3.5 0Z";

const tools = [
  { label: "普通鼠标", path: "M3 2.5 12 9H8l-2 4.5L3 2.5Z", action: "pointer" },
  { label: "向上箭头", path: "M8 13V3M4.5 6.5 8 3l3.5 3.5" },
  { label: "向下箭头", path: "M8 3v10m-3.5-3.5L8 13l3.5-3.5" },
  { label: "价格线", path: "M2 8h6m0-3h6v6H8z" },
  { label: "文字", path: "M3 4h10M8 4v9m-2 0h4" },
  { label: "幅度尺", path: "m2 10 8-8 4 4-8 8-4-4Zm3-3 2 2m1-5 2 2", action: "ruler" },
  { label: "橡皮擦", path: "m3 9 6-6 4 4-6 6H6L3 10V9Zm3-3 4 4m-3 3h6", action: "erase" },
  { label: "清空绘图", path: "M3 4h10M6 4V2h4v2M4 4l1 10h6l1-10M7 6v5m2-5v5", action: "clear" },
  { label: "设置", path: "M2 4h12M2 8h12M2 12h12M5 2v4m6 0v4m-4 0v4", action: "settings" },
  { label: "隐藏绘图", path: "m2 2 12 12M2 8a8 8 0 0 1 2.5-2.5M5 5.2a7.5 7.5 0 0 1 9 2.8 8 8 0 0 1-2.4 2.5M2 8c2.1 2.7 5 4 8.2 3", action: "visibility" },
] as const;

export type DrawingToolbarProps = {
  disabled: boolean;
  keepOpenWhenDisabled?: boolean;
  period?: DrawingPeriod;
  draft: DrawingDraft | null;
  eraserActive: boolean;
  rulerActive: boolean;
  hasDrawings: boolean;
  drawingsHidden: boolean;
  autoSnap: boolean;
  onStartDrawing: (type: DrawingType, extension: DrawingExtension, appearance: DrawingLineAppearance) => void;
  onCancelDrawing: () => void;
  onToggleEraser: () => void;
  onToggleRuler: () => void;
  onToggleDrawings: () => void;
  onClearDrawings: () => void;
  onAutoSnapChange: (enabled: boolean) => void;
  onUpdateDrawingStyle: (extension: DrawingExtension, appearance: DrawingLineAppearance) => void;
};

export default function DrawingToolbar({
  disabled, keepOpenWhenDisabled = false, period = "daily", draft, eraserActive, rulerActive, hasDrawings, drawingsHidden,
  autoSnap, onStartDrawing, onCancelDrawing,
  onToggleEraser, onToggleRuler, onToggleDrawings, onClearDrawings, onAutoSnapChange, onUpdateDrawingStyle,
}: DrawingToolbarProps) {
  const [open, setOpen] = useState(false);
  const [appearance, setAppearance] = useState(defaultDrawingLineAppearance);
  const [extension, setExtension] = useState<DrawingExtension>("line");
  const [settingsAnchor, setSettingsAnchor] = useState<HTMLButtonElement | null>(null);
  const [position, setPosition] = useState<ToolbarPosition | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<ToolbarDrag | null>(null);
  const panelId = useId();
  const settingsId = useId();
  const expanded = open && (!disabled || keepOpenWhenDisabled);
  const normalMode = !draft && !eraserActive && !rulerActive;
  const visibilityLabel = drawingsHidden ? "显示绘图" : "隐藏绘图";
  const toolActions = {
    pointer: {
      pressed: normalMode,
      disabled: normalMode,
      title: normalMode ? "普通鼠标（当前模式）" : "返回普通鼠标（Esc）",
      onClick: onCancelDrawing,
    },
    erase: {
      pressed: eraserActive,
      disabled: drawingsHidden || (!hasDrawings && !eraserActive),
      title: eraserActive ? "退出橡皮擦（Esc）" : "橡皮擦（拖动框选）",
      onClick: onToggleEraser,
    },
    ruler: {
      pressed: rulerActive,
      disabled: false,
      title: rulerActive ? "退出幅度尺（Esc）" : "幅度尺",
      onClick: onToggleRuler,
    },
    clear: {
      pressed: undefined,
      disabled: !hasDrawings,
      title: `清空当前标的${periodLabel(period)}绘图`,
      onClick: onClearDrawings,
    },
    settings: {
      pressed: undefined,
      disabled: false,
      title: "绘图设置",
      onClick: (event: MouseEvent<HTMLButtonElement>) => {
        const anchor = event.currentTarget;
        setSettingsAnchor((current) => current ? null : anchor);
      },
    },
    visibility: {
      pressed: drawingsHidden,
      disabled: !hasDrawings && !drawingsHidden,
      title: visibilityLabel,
      onClick: onToggleDrawings,
    },
  };

  const closeSettings = useCallback(() => setSettingsAnchor(null), []);

  useEffect(() => {
    if (disabled) closeSettings();
  }, [closeSettings, disabled]);

  const closeToolbar = () => {
    closeSettings();
    setOpen(false);
    if (!disabled && !normalMode) onCancelDrawing();
  };

  const changeStyle = (nextExtension: DrawingExtension, nextAppearance: DrawingLineAppearance) => {
    setExtension(nextExtension);
    setAppearance(nextAppearance);
    onUpdateDrawingStyle(nextExtension, nextAppearance);
  };

  const finishDrag = useCallback(() => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (drag?.panel.hasPointerCapture(drag.pointerId)) {
      drag.panel.releasePointerCapture(drag.pointerId);
    }
  }, []);

  useEffect(() => {
    const panel = panelRef.current;
    if (!expanded || !panel) return;

    const fitPosition = () => setPosition((current) => {
      if (!current) return null;
      const fitted = keepToolbarInView(current, panel);
      return fitted.left === current.left && fitted.top === current.top ? current : fitted;
    });
    const observer = new ResizeObserver(fitPosition);
    observer.observe(panel);
    window.addEventListener("resize", fitPosition);
    window.addEventListener("blur", finishDrag);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fitPosition);
      window.removeEventListener("blur", finishDrag);
      finishDrag();
    };
  }, [expanded, finishDrag]);

  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current || event.button !== 0) return;
    const panel = event.currentTarget;
    const target = event.target;
    if (!(target instanceof Element) || !panel.contains(target) || target.closest("button, input, select, label")) return;
    const bounds = panel.getBoundingClientRect();
    panel.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      panel,
      offsetX: event.clientX - bounds.left,
      offsetY: event.clientY - bounds.top,
      width: bounds.width,
    };
  };

  const moveDrag = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setPosition(keepToolbarInView({
      left: event.clientX - drag.offsetX,
      top: event.clientY - drag.offsetY,
      width: drag.width,
    }, drag.panel));
  };

  const finishPointerDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) finishDrag();
  };

  const moveWithKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = keyboardSteps.get(event.key);
    if (!step || event.target !== event.currentTarget || dragRef.current) return;
    const panel = event.currentTarget;
    event.preventDefault();
    event.stopPropagation();
    const { left, top, width } = panel.getBoundingClientRect();
    const [dx, dy] = step;
    setPosition(keepToolbarInView({ left: left + dx, top: top + dy, width }, panel));
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`detail-tool-button${expanded ? " is-active" : ""}`}
        disabled={disabled && !expanded}
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        onClick={() => { if (expanded) closeToolbar(); else setOpen(true); }}
      >
        绘图
      </button>
      {expanded && (
        <div
          id={panelId}
          ref={panelRef}
          className={`detail-drawing-toolbar${position ? " is-positioned" : ""}`}
          role="group"
          aria-label="绘图工具栏"
          tabIndex={0}
          data-wheel-scope="local"
          style={position ? { insetInlineStart: position.left, insetBlockStart: position.top, width: position.width } : undefined}
          onPointerDown={startDrag}
          onPointerMove={moveDrag}
          onPointerUp={finishPointerDrag}
          onPointerCancel={finishPointerDrag}
          onLostPointerCapture={finishPointerDrag}
          onKeyDown={moveWithKeyboard}
        >
          <div className="detail-drawing-groups">
            <div className="detail-drawing-group" role="group" aria-label="绘图类型">
              <span className="detail-drawing-label" role="status" title={normalMode ? undefined : "按 Esc 返回普通鼠标"}>
                {eraserActive ? "拖动框选" : rulerActive ? "幅度测量"
                  : draft ? `落点 ${draft.points.length + 1}/${requiredDrawingPoints(draft.type, draft.extension)}` : "绘图类型"}
              </span>
              <div className="detail-drawing-controls">
                {drawingTypes.map(({ id, label }) => (
                  <button
                    key={id}
                    type="button"
                    className={`detail-tool-button detail-drawing-icon${draft?.type === id ? " is-active" : ""}`}
                    aria-label={label}
                    aria-pressed={draft?.type === id}
                    title={label}
                    disabled={disabled}
                    onClick={() => onStartDrawing(id, extension, appearance)}
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true"><path d={drawingIcons[id]} /></svg>
                  </button>
                ))}
              </div>
            </div>
            <DrawingLineStyleControls appearance={appearance} extension={extension} disabled={disabled} onChange={changeStyle} />
            <div className="detail-drawing-group" role="group" aria-label="小工具">
              <span className="detail-drawing-label">小工具</span>
              <div className="detail-drawing-controls">
                {tools.map((tool) => {
                  const action = "action" in tool ? toolActions[tool.action] : undefined;
                  const opensSettings = "action" in tool && tool.action === "settings";
                  const togglesDrawings = "action" in tool && tool.action === "visibility";
                  return (
                    <button
                      key={tool.label}
                      type="button"
                      className={`detail-tool-button detail-drawing-icon${action?.pressed || (opensSettings && settingsAnchor) ? " is-active" : ""}`}
                      aria-label={togglesDrawings ? visibilityLabel : tool.label}
                      aria-pressed={action?.pressed}
                      aria-expanded={opensSettings ? Boolean(settingsAnchor) : undefined}
                      aria-controls={opensSettings && settingsAnchor ? settingsId : undefined}
                      title={action?.title ?? `${tool.label}（暂未开放）`}
                      disabled={disabled || (action?.disabled ?? true)}
                      onClick={action?.onClick}
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true"><path d={togglesDrawings && drawingsHidden ? showDrawingsIcon : tool.path} /></svg>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
          {!disabled && settingsAnchor && (
            <DrawingPickerPopover anchor={settingsAnchor} id={settingsId} label="绘图设置" onDismiss={closeSettings}>
              <label className="detail-drawing-snap-setting">
                <input type="checkbox" checked={autoSnap} onChange={(event) => onAutoSnapChange(event.currentTarget.checked)} />
                自动吸附
              </label>
            </DrawingPickerPopover>
          )}
          <button
            type="button"
            className="detail-tool-button detail-drawing-close"
            aria-label="关闭绘图工具栏"
            title="关闭绘图工具栏"
            onClick={() => {
              closeToolbar();
              triggerRef.current?.focus();
            }}
          >
            ×
          </button>
        </div>
      )}
    </>
  );
}
