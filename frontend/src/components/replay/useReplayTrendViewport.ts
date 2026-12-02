import { useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";

const defaultCount = 30;
const minimumCount = 4;
export const replayTrendGrid = { left: 36, right: 30, top: 12, bottom: 23 };

type TrendViewport = { count: number; end: number | null };

function visibleRange(viewport: TrendViewport, total: number) {
  const count = Math.min(viewport.count, total);
  const end = Math.max(count, Math.min(viewport.end ?? total, total));
  return { start: end - count, end, count };
}

function placeViewport(current: TrendViewport, count: number, end: number, total: number) {
  const boundedEnd = Math.max(count, Math.min(end, total));
  const nextEnd = boundedEnd === total ? null : boundedEnd;
  return current.count === count && current.end === nextEnd ? current : { count, end: nextEnd };
}

function zoom(current: TrendViewport, total: number, direction: "in" | "out", anchor: number) {
  const { start, count } = visibleRange(current, total);
  const scaledCount = Math.round(direction === "in" ? count / 1.5 : count * 1.5);
  const nextCount = Math.min(total, Math.max(minimumCount, scaledCount));
  if (nextCount === count) return current;
  const anchorIndex = start + Math.min(count - 1, Math.floor(anchor * count));
  const nextStart = anchorIndex - Math.min(nextCount - 1, Math.floor(anchor * nextCount));
  return placeViewport(current, nextCount, nextStart + nextCount, total);
}

function plotPosition(node: HTMLDivElement, clientX: number, clientY: number) {
  const bounds = node.getBoundingClientRect();
  const width = bounds.width - replayTrendGrid.left - replayTrendGrid.right;
  const x = clientX - bounds.left - replayTrendGrid.left;
  const y = clientY - bounds.top;
  if (width <= 0 || x < 0 || x > width || y < replayTrendGrid.top || y > bounds.height - replayTrendGrid.bottom) return null;
  return { width, fraction: x / width };
}

export function useReplayTrendViewport(container: RefObject<HTMLDivElement | null>, total: number, compact: boolean, hideTooltip: () => void) {
  const [viewport, setViewport] = useState<TrendViewport>({ count: defaultCount, end: null });
  const drag = useRef<{ pointerId: number; lastX: number; pixelsPerPoint: number } | null>(null);
  const { start, end, count } = compact ? visibleRange(viewport, total) : { start: 0, end: total, count: total };

  useEffect(() => {
    const node = container.current;
    if (!compact || !node || total <= minimumCount) return;
    const handleWheel = (event: WheelEvent) => {
      const position = plotPosition(node, event.clientX, event.clientY);
      if (!position || !event.deltaY) return;
      event.preventDefault();
      event.stopPropagation();
      if (drag.current) return;
      setViewport((current) => zoom(current, total, event.deltaY < 0 ? "in" : "out", position.fraction));
    };
    node.addEventListener("wheel", handleWheel, { passive: false, capture: true });
    return () => node.removeEventListener("wheel", handleWheel, true);
  }, [compact, container, total]);

  const moveBy = (shift: number) => setViewport((current) => {
    const range = visibleRange(current, total);
    return range.count === total ? current : placeViewport(current, range.count, range.end + shift, total);
  });

  const stopDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const pointerHandlers = compact ? {
    onPointerDownCapture(event: PointerEvent<HTMLDivElement>) {
      if (event.button !== 1) return;
      event.preventDefault();
      event.stopPropagation();
      const position = plotPosition(event.currentTarget, event.clientX, event.clientY);
      if (!position || count === total) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { pointerId: event.pointerId, lastX: event.clientX, pixelsPerPoint: position.width / count };
      hideTooltip();
    },
    onPointerMoveCapture(event: PointerEvent<HTMLDivElement>) {
      const current = drag.current;
      if (current?.pointerId !== event.pointerId) return;
      if (!(event.buttons & 4)) {
        stopDrag(event);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const shift = Math.trunc((current.lastX - event.clientX) / current.pixelsPerPoint);
      if (shift === 0) return;
      current.lastX -= shift * current.pixelsPerPoint;
      moveBy(shift);
    },
    onPointerUpCapture: stopDrag,
    onPointerCancel: stopDrag,
    onLostPointerCapture: stopDrag,
  } : undefined;

  const navigateWindow = (key: string, shiftKey: boolean) => {
    if (!compact) return false;
    if (key === "+" || key === "-") {
      setViewport((current) => zoom(current, total, key === "+" ? "in" : "out", 0.5));
    } else if (key === "Home" || key === "End") {
      moveBy(key === "Home" ? -total : total);
    } else if (shiftKey && (key === "ArrowLeft" || key === "ArrowRight")) {
      moveBy(key === "ArrowLeft" ? -1 : 1);
    } else {
      return false;
    }
    return true;
  };

  return { start, end, navigateWindow, pointerHandlers };
}
