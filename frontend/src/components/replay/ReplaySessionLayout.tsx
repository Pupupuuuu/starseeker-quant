import { useRef, useState, type CSSProperties, type ReactNode } from "react";

function sidebarWidth(separator: HTMLButtonElement) {
  return separator.nextElementSibling?.getBoundingClientRect().width ?? 0;
}

export default function ReplaySessionLayout({ chart, children, sidebarVisible }: {
  chart: ReactNode;
  children: ReactNode;
  sidebarVisible?: boolean;
}) {
  const [width, setWidth] = useState<number>();
  const drag = useRef<{ id: number; x: number; width: number }>(null);

  return (
    <div className={`stock-replay-body stock-replay-body--session${sidebarVisible === false ? " replay-session-layout--sidebar-hidden" : ""}`}
      style={width === undefined ? undefined : { "--replay-sidebar-width": `${width}px` } as CSSProperties}>
      {chart}
      <button className="replay-sidebar-separator panel-resize-handle" type="button" aria-label="调整图表与统计宽度"
        title="拖动或按左右方向键调整宽度"
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { id: event.pointerId, x: event.clientX, width: sidebarWidth(event.currentTarget) };
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (start?.id === event.pointerId) setWidth(start.width + start.x - event.clientX);
        }}
        onLostPointerCapture={() => { drag.current = null; }}
        onKeyDown={(event) => {
          if (event.code === "Space") event.stopPropagation();
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          setWidth(sidebarWidth(event.currentTarget) + (event.key === "ArrowLeft" ? 24 : -24));
        }} />
      {children}
    </div>
  );
}
