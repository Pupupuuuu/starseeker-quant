import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import {
  chartDropDirection, chartLayoutGeometry, chartPanels, closeChartPanel, MAX_DETAIL_CHARTS, resizeChartSplit, splitChartPanel,
  workspaceDropDirection, wrapChartLayout,
  type ChartPanel, type ChartSeparator, type DetailChartLayoutState, type SplitDirection,
} from "./chartLayoutTree";

type LayoutProps = {
  layout: DetailChartLayoutState;
  onChange: (layout: DetailChartLayoutState) => void;
  onPanelAdded: (panelId: number, targetId: number) => void;
  focusedPanelId: number | null;
  onPanelFocus: (panelId: number) => void;
  renderPanel: (panel: ChartPanel, controls: ReactNode, narrow: boolean, focused: boolean) => ReactNode;
};

type PanelDropTarget = { kind: "panel"; panelId: number; direction: SplitDirection };
type WorkspaceDropTarget = { kind: "workspace"; direction: SplitDirection };
type DropTarget = PanelDropTarget | WorkspaceDropTarget;
type Drag = { pointerId: number; handle: HTMLElement; x: number; y: number; separator?: ChartSeparator };

const arrowDirections = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "top", ArrowDown: "bottom" } as const;

function dragPosition(separator: ChartSeparator, offset: number) {
  return Math.min(separator.max, Math.max(separator.min, separator.position + offset));
}

export default function DetailChartLayout({ layout, onChange, onPanelAdded, focusedPanelId, onPanelFocus, renderPanel }: LayoutProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const [viewport, setViewport] = useState<{ width: number; height: number } | null>(null);
  const [adding, setAdding] = useState(false);
  const [target, setTarget] = useState<DropTarget>();
  const [resize, setResize] = useState<{ id: number; ratio: number }>();

  useLayoutEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = container;
      setViewport((current) => current?.width === width && current.height === height ? current : { width, height });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    measure();
    return () => observer.disconnect();
  }, []);

  const finishGesture = () => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    if (drag.handle.hasPointerCapture(drag.pointerId)) drag.handle.releasePointerCapture(drag.pointerId);
    setAdding(false);
    setTarget(undefined);
    setResize(undefined);
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && dragRef.current) {
        event.preventDefault();
        event.stopPropagation();
        finishGesture();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", finishGesture);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", finishGesture);
    };
  }, []);

  const draft = resize ? resizeChartSplit(layout, resize.id, resize.ratio) : layout;
  const geometry = viewport && chartLayoutGeometry(draft, viewport);
  const panelCount = geometry?.panels.length ?? 0;
  const previewLayout = target?.kind === "workspace"
    ? wrapChartLayout(layout, target.direction)
    : target?.kind === "panel"
      ? splitChartPanel(layout, target.panelId, target.direction)
      : layout;
  const preview = viewport && target
    ? chartLayoutGeometry(previewLayout, viewport).panels.find(({ panel }) => panel.id === layout.nextId)?.area
    : undefined;
  const scrollTop = scrollRef.current?.scrollTop ?? 0;
  const scrollLeft = scrollRef.current?.scrollLeft ?? 0;
  const previewOffscreen = preview && viewport && (preview.top + preview.height / 2 > scrollTop + viewport.height - 12
    || preview.left + preview.width / 2 > scrollLeft + viewport.width - 12);

  const findTarget = (event: PointerEvent): DropTarget | undefined => {
    const stage = stageRef.current?.getBoundingClientRect();
    const visible = scrollRef.current?.getBoundingClientRect();
    if (!stage || !visible || !geometry || event.clientX < visible.left || event.clientX >= visible.right
      || event.clientY < visible.top || event.clientY >= visible.bottom) return;
    const localX = event.clientX - stage.left;
    const workspaceDirection = workspaceDropDirection(geometry.width, geometry.height, localX, event.clientY - stage.top);
    if (workspaceDirection && geometry.panels.length < MAX_DETAIL_CHARTS) {
      return { kind: "workspace", direction: workspaceDirection };
    }
    for (const { panel, area } of geometry.panels) {
      const direction = chartDropDirection(area, localX, event.clientY - stage.top);
      if (direction) return { kind: "panel", panelId: panel.id, direction };
    }
  };

  const addPanel = (destination: DropTarget) => {
    const next = destination.kind === "workspace"
      ? wrapChartLayout(layout, destination.direction)
      : splitChartPanel(layout, destination.panelId, destination.direction);
    if (next === layout) return;
    const targetId = destination.kind === "workspace"
      ? chartPanels(layout.root)[0].id
      : destination.panelId;
    onPanelAdded(layout.nextId, targetId);
    onChange(next);
  };

  const startGesture = (event: PointerEvent<HTMLElement>, separator?: ChartSeparator) => {
    if (event.button !== 0 || !event.isPrimary || dragRef.current || (separator && separator.min === separator.max)) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { pointerId: event.pointerId, handle: event.currentTarget,
      x: event.clientX, y: event.clientY, separator };
  };

  const updateGesture = (event: PointerEvent<HTMLElement>, done: boolean) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (done) finishGesture();
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (drag.separator) {
      const { id, axis, available, position } = drag.separator;
      const next = dragPosition(drag.separator, axis === "horizontal" ? dx : dy);
      const ratio = next / available;
      if (!done) setResize({ id, ratio });
      else if (next !== position) onChange(resizeChartSplit(layout, id, ratio));
      return;
    }
    const moved = Math.hypot(dx, dy) >= 5;
    const destination = moved ? findTarget(event) : undefined;
    if (done) {
      if (destination) addPanel(destination);
    } else {
      setAdding(moved);
      setTarget((current) => {
        if (!destination || !current || current.kind !== destination.kind) return destination;
        if (current.kind === "workspace" && destination.kind === "workspace") {
          return current.direction === destination.direction ? current : destination;
        }
        if (current.kind === "panel" && destination.kind === "panel"
          && current.panelId === destination.panelId && current.direction === destination.direction) return current;
        return destination;
      });
    }
  };

  const pointerHandlers = {
    onPointerMove: (event: PointerEvent<HTMLElement>) => updateGesture(event, false),
    onPointerUp: (event: PointerEvent<HTMLElement>) => updateGesture(event, true),
    onPointerCancel: finishGesture,
    onLostPointerCapture: finishGesture,
  };

  return (
    <div className="detail-chart-layout" id="detail-chart-layout" ref={scrollRef}
      data-wheel-scope={geometry && viewport && geometry.height > viewport.height ? "local" : undefined}>
      <div className={`detail-chart-workspace${adding ? " is-adding-chart" : ""}${panelCount > 1 ? " has-multiple-panels" : ""}`} ref={stageRef}
        style={geometry ? { width: geometry.width, height: geometry.height } : undefined}>
        {geometry?.panels.map(({ panel, area }) => (
          // 叶子保持为同级元素，拆分或关闭其他图时保留已有实例及视角。
          <div className={`detail-chart-layout-panel${area.width < 490 ? " is-narrow" : ""}${area.height < 325 ? " is-short" : ""}${focusedPanelId === panel.id ? " is-focused" : ""}`}
            data-panel-id={panel.id} data-focused={focusedPanelId === panel.id ? "true" : undefined}
            key={panel.id} style={area} onPointerDown={(event) => {
              if (event.button === 0) onPanelFocus(panel.id);
            }} onFocusCapture={() => onPanelFocus(panel.id)}>
            {renderPanel(panel, <div className="detail-layout-controls">
              {panelCount < MAX_DETAIL_CHARTS && (
                <button className="detail-tool-button detail-add-chart" type="button" aria-label="布局"
                  title="拖到任一图表边缘新增，或聚焦后用方向键拆分当前图"
                  onPointerDown={(event) => startGesture(event)} {...pointerHandlers}
                  onKeyDown={(event) => {
                    const direction = arrowDirections[event.key as keyof typeof arrowDirections];
                    if (!direction) return;
                    event.preventDefault();
                    addPanel({ kind: "panel", panelId: panel.id, direction });
                  }}>布局</button>
              )}
              {panelCount > 1 && (
                <button className="detail-tool-button detail-close-chart" type="button" aria-label="关闭此图表"
                  title="关闭此图表" onClick={() => onChange(closeChartPanel(layout, panel.id))}>×</button>
              )}
            </div>, area.width < 490, focusedPanelId === panel.id)}
          </div>
        ))}
        {geometry?.separators.map((separator) => {
          const sideBySide = separator.axis === "horizontal";
          const movable = separator.min < separator.max;
          return (
            <div key={separator.id} className="detail-chart-separator panel-resize-handle" style={separator.area}
              role="separator" aria-orientation={sideBySide ? "vertical" : "horizontal"}
              aria-label="调整图表分隔线" aria-disabled={!movable} tabIndex={movable ? 0 : -1}
              aria-valuenow={Math.round(separator.position / separator.available * 100)}
              aria-valuemin={Math.round(separator.min / separator.available * 100)}
              aria-valuemax={Math.round(separator.max / separator.available * 100)}
              onPointerDown={(event) => startGesture(event, separator)} {...pointerHandlers}
              onKeyDown={(event) => {
                if (!movable) return;
                const decrease = event.key === (sideBySide ? "ArrowLeft" : "ArrowUp");
                const increase = event.key === (sideBySide ? "ArrowRight" : "ArrowDown");
                if (!decrease && !increase) return;
                event.preventDefault();
                const position = dragPosition(separator, decrease ? -16 : 16);
                onChange(resizeChartSplit(layout, separator.id, position / separator.available));
              }} />
          );
        })}
        {preview && <div className="detail-chart-drop-preview" style={preview} aria-hidden="true">新图</div>}
        {previewOffscreen && viewport && (
          <div className="detail-chart-drop-hint" style={{ left: scrollLeft + viewport.width / 2, top: scrollTop + viewport.height - 8 }}
            aria-hidden="true">{preview.top + preview.height / 2 > scrollTop + viewport.height - 12 ? "↓" : "→"} 新图</div>
        )}
      </div>
    </div>
  );
}
