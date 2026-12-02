import { memo, useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import type { IntradayDetailResponse } from "../../app/detailApi";
import type { ViewportRange } from "./chartViewport";
import { buildDateScale } from "./dateScale";
import { buildIntradayTimeLabels } from "./intradayTimeScale";

type TimelineProps = {
  dates: string[];
  range: ViewportRange;
  barSpacing: number;
  locked: boolean;
  onPan: (shiftBars: number) => void;
  onMinimumSpacingChange?: (minimum: number) => void;
  preserveBarSpacing?: boolean;
  intraday?: IntradayDetailResponse["interval"];
  formatDay?: (date: string) => string;
};

type TrackMetrics = {
  width: number;
  font: string;
  context: CanvasRenderingContext2D;
};

type TimelineScale = {
  unit: string;
  labels: Array<{ date: string; text: string; isMajor: boolean; left: number }>;
  fits: boolean;
  minimumBarSpacing: number | null;
};

function TimelineArrow({ forward = false }: { forward?: boolean }) {
  return (
    <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true" style={forward ? { transform: "rotate(180deg)" } : undefined}>
      <path d="M7.5 2.5 3 7l4.5 4.5M12 2.5 7.5 7l4.5 4.5" stroke="currentColor" strokeWidth="1" />
    </svg>
  );
}

function ChartTimeline({ dates, range, barSpacing, locked, onPan, onMinimumSpacingChange, preserveBarSpacing, intraday, formatDay }: TimelineProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; pixelsPerBar: number; movedBars: number } | null>(null);
  const frameRef = useRef<number | null>(null);
  const pendingMoveRef = useRef<{ pointerId: number; clientX: number } | null>(null);
  const propsRef = useRef({ locked, onPan });
  propsRef.current = { locked, onPan };
  const [metrics, setMetrics] = useState<TrackMetrics | null>(null);
  const scale = useMemo<TimelineScale | null>(() => {
    if (!metrics) return null;
    const options = { range, width: metrics.width, barSpacing, formatDay,
      measureText: (text: string) => metrics.context.measureText(text).width };
    if (intraday) {
      return {
        unit: "intraday",
        labels: buildIntradayTimeLabels({ ...options, timestamps: dates, interval: intraday }),
        fits: true,
        minimumBarSpacing: null,
      };
    }
    return buildDateScale({ ...options, dates, preserveBarSpacing });
  }, [dates, intraday, range.startIndex, range.endIndex, range.visibleBars, barSpacing, metrics, preserveBarSpacing, formatDay]);
  const step = Math.max(1, Math.floor(range.visibleBars / 8));
  const rangeLabel = (index: number) => {
    const date = dates[index];
    return date ? formatDay?.(date) ?? date : "";
  };

  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const context = document.createElement("canvas").getContext("2d");
    if (!context) throw new Error("无法测量日期刻度字体");
    let active = true;
    const measureTrack = () => {
      const computed = getComputedStyle(track);
      const font = `${computed.fontStyle} ${computed.fontWeight} ${computed.fontSize} ${computed.fontFamily}`;
      const width = track.getBoundingClientRect().width;
      context.font = font;
      setMetrics((current) => current?.width === width && current.font === font ? current : { width, font, context });
    };
    const observer = new ResizeObserver(measureTrack);
    measureTrack();
    observer.observe(track);
    document.fonts.addEventListener("loadingdone", measureTrack);
    void document.fonts.ready.then(() => { if (active) measureTrack(); });
    return () => {
      active = false;
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      pendingMoveRef.current = null;
      observer.disconnect();
      document.fonts.removeEventListener("loadingdone", measureTrack);
    };
  }, []);

  useEffect(() => {
    if (scale?.minimumBarSpacing) onMinimumSpacingChange?.(scale.minimumBarSpacing);
    else if (preserveBarSpacing) onMinimumSpacingChange?.(0);
  }, [scale?.minimumBarSpacing, onMinimumSpacingChange, preserveBarSpacing]);

  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (locked || event.button !== 0 || range.visibleBars === 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      pixelsPerBar: Math.min(barSpacing, event.currentTarget.clientWidth),
      movedBars: 0,
    };
  };

  const flushMove = () => {
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
    const event = pendingMoveRef.current;
    pendingMoveRef.current = null;
    const drag = dragRef.current;
    if (!event || !drag || drag.pointerId !== event.pointerId || propsRef.current.locked) return;
    const movedBars = Math.round((drag.startX - event.clientX) / drag.pixelsPerBar);
    const shift = movedBars - drag.movedBars;
    if (shift !== 0) {
      drag.movedBars = movedBars;
      propsRef.current.onPan(shift);
    }
  };

  const moveDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || locked) return;
    pendingMoveRef.current = { pointerId: event.pointerId, clientX: event.clientX };
    if (frameRef.current === null) frameRef.current = requestAnimationFrame(flushMove);
  };

  const stopDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    flushMove();
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  return (
    <div className={`detail-timeline${locked ? " is-locked" : ""}`} aria-label="日期带">
      <button className="detail-timeline-previous" type="button" disabled={locked} onClick={() => onPan(-step)} aria-label="查看更早日期" title="查看更早日期">
        <TimelineArrow />
      </button>
      <div
        className="detail-timeline-track"
        data-unit={scale?.unit}
        ref={trackRef}
        tabIndex={locked ? -1 : 0}
        aria-label={`日期范围 ${rangeLabel(range.startIndex)} 至 ${rangeLabel(range.endIndex)}，左右拖动浏览历史`}
        title={locked ? "视角已锁定" : "左右拖动浏览历史，Ctrl+滚轮缩放"}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={stopDrag}
        onPointerCancel={stopDrag}
        onLostPointerCapture={() => { dragRef.current = null; }}
        onKeyDown={(event) => {
          if (locked || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
          event.preventDefault();
          onPan(event.key === "ArrowLeft" ? -step : step);
        }}
      >
        {scale?.fits && scale.labels.map((label) => (
          <span
            className={`detail-timeline-label${label.isMajor ? " is-major" : ""}`}
            style={{ left: label.left }}
            key={label.date}
            data-date={label.date}
          >{label.text}</span>
        ))}
      </div>
      <button className="detail-timeline-next" type="button" disabled={locked || range.endIndex === dates.length - 1} onClick={() => onPan(step)} aria-label="查看更新日期" title="查看更新日期">
        <TimelineArrow forward />
      </button>
    </div>
  );
}

export default memo(ChartTimeline);
