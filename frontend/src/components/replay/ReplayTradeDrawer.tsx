import { useId, useRef, useState, type ReactNode } from "react";

export default function ReplayTradeDrawer({ open, onToggle, children }: {
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const id = useId();
  const drawer = useRef<HTMLElement>(null);
  const drag = useRef<{ pointerId: number; y: number; height: number }>(null);
  const [height, setHeight] = useState<number>();
  const toggleLabel = open ? "拖动分隔线调整高度，双击收起交易栏" : "双击分隔线显示交易栏";

  return (
    <>
      <button className="replay-drawer-resize" type="button" aria-label={toggleLabel} title={toggleLabel}
        aria-expanded={open} aria-controls={id}
        onPointerDown={(event) => {
          if (!open || event.button !== 0 || !event.isPrimary || !drawer.current) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { pointerId: event.pointerId, y: event.clientY, height: drawer.current.offsetHeight };
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (start?.pointerId !== event.pointerId) return;
          const delta = start.y - event.clientY;
          if (delta !== 0 || height !== undefined) setHeight(Math.max(0, start.height + delta));
        }}
        onLostPointerCapture={() => { drag.current = null; }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onToggle();
            return;
          }
          if (!open || !drawer.current || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
          event.preventDefault();
          setHeight(Math.max(0, drawer.current.offsetHeight + (event.key === "ArrowUp" ? 24 : -24)));
        }}
        onDoubleClick={onToggle} />
      <section ref={drawer} id={id} className="replay-trade-drawer" aria-label="交易栏"
        hidden={!open} data-resized={height !== undefined || undefined} style={{ blockSize: height }}>
        {children}
      </section>
    </>
  );
}
