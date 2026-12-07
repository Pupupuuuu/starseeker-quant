import { useCallback, useEffect, useRef, useState } from "react";
import type { DetailDirection, DetailSignalRange, SelectionDetailPeriod } from "../app/detailNavigation";
import type { WatchlistItem } from "../app/watchlistApi";
import DetailChartLayout from "../components/detail/DetailChartLayout";
import DetailChartPanel, { type PanelSummary } from "../components/detail/DetailChartPanel";
import type { DetailChartPeriod, DetailDataRevisions } from "../components/detail/chartPanelState";
import StockDetailSummary from "../components/detail/StockDetailSummary";
import DrawingToolbar, { type DrawingToolbarProps } from "../components/detail/DrawingToolbar";
import { chartPanels, type DetailChartLayoutState } from "../components/detail/chartLayoutTree";

type StockDetailPageProps = {
  symbol?: string;
  name?: string;
  initialAnchor?: string;
  initialPeriod?: SelectionDetailPeriod;
  signalRanges?: DetailSignalRange[];
  dataRevisions: DetailDataRevisions;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  layout: DetailChartLayoutState;
  onLayoutChange: (layout: DetailChartLayoutState) => void;
  onReturnToList?: () => void;
  onOpenReplay: () => void;
  onNavigate?: (direction: DetailDirection) => void;
  navigationLoading?: boolean;
  navigationError?: string | null;
  drawingsHidden: (panelId: number, period: DetailChartPeriod) => boolean;
  onDrawingsHiddenChange: (panelId: number, period: DetailChartPeriod, hidden: boolean) => void;
  inWatchlist: boolean;
  watchlistPending: boolean;
  onSetWatchlist: (item: WatchlistItem, include: boolean) => Promise<void>;
};

export default function StockDetailPage({
  symbol, name, initialAnchor, initialPeriod, signalRanges, dataRevisions, sidebarOpen, onToggleSidebar, layout, onLayoutChange, onReturnToList, onNavigate, navigationLoading, navigationError,
  drawingsHidden, onDrawingsHiddenChange, inWatchlist, watchlistPending, onSetWatchlist, onOpenReplay,
}: StockDetailPageProps) {
  const pageRef = useRef<HTMLElement>(null);
  const [summary, setSummary] = useState<PanelSummary | null>(null);
  const currentSummary = summary?.symbol === symbol ? summary : null;
  const panelAnchors = useRef(new Map<number, string>());
  const newPanelAnchor = useRef<{ id: number; date: string | undefined } | null>(null);
  const primaryId = Math.min(...chartPanels(layout.root).map(({ id }) => id));
  const [focusedPanelId, setFocusedPanelId] = useState(primaryId);
  const focusedPanelRef = useRef(focusedPanelId);
  focusedPanelRef.current = focusedPanelId;
  const drawingToolbarRegistry = useRef(new Map<number, { props: DrawingToolbarProps; stateKey: string }>());
  const [, setDrawingToolbarRevision] = useState(0);
  useEffect(() => {
    if (chartPanels(layout.root).some(({ id }) => id === focusedPanelId)) return;
    setFocusedPanelId(chartPanels(layout.root)[0]?.id ?? primaryId);
  }, [focusedPanelId, layout.root, primaryId]);
  const onAnchorChange = useCallback((id: number, date?: string) => {
    if (date) panelAnchors.current.set(id, date);
    else panelAnchors.current.delete(id);
  }, []);
  const onDrawingToolbarChange = useCallback((id: number, props: DrawingToolbarProps | null, stateKey = "") => {
    const previous = drawingToolbarRegistry.current.get(id);
    if (props) drawingToolbarRegistry.current.set(id, { props, stateKey });
    else drawingToolbarRegistry.current.delete(id);
    if (id === focusedPanelRef.current && previous?.stateKey !== stateKey) {
      setDrawingToolbarRevision((current) => current + 1);
    }
  }, []);
  const focusPanel = useCallback((id: number) => {
    const current = drawingToolbarRegistry.current.get(focusedPanelRef.current)?.props;
    if (current?.draft || current?.eraserActive || current?.rulerActive) return;
    setFocusedPanelId(id);
  }, []);
  const focusedDrawingToolbar = drawingToolbarRegistry.current.get(focusedPanelId)?.props;
  const availableDrawingToolbar = focusedDrawingToolbar ?? drawingToolbarRegistry.current.get(primaryId)?.props;

  useEffect(() => {
    const page = pageRef.current;
    if (!page || !onNavigate) return;
    const handleWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey
        || event.buttons !== 0 || page.querySelector('dialog[open], [aria-modal="true"]')
        || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const target = event.target;
      // 独立滚动区域即使滚到边界，也不把滚轮交给详情切标。
      if (!(target instanceof Element) || target.closest('[data-wheel-scope="local"]')) return;
      event.preventDefault();
      event.stopPropagation();
      onNavigate(event.deltaY > 0 ? "next" : "previous");
    };
    // 在图表库截获滚轮之前处理切标，Ctrl 则留给原有图表缩放。
    page.addEventListener("wheel", handleWheel, { capture: true, passive: false });
    return () => page.removeEventListener("wheel", handleWheel, true);
  }, [onNavigate]);

  return (
    <section className="detail-page" aria-label="个股详情页壳子" ref={pageRef}>
      <StockDetailSummary
        symbol={symbol}
        name={name ?? currentSummary?.name ?? null}
        quote={currentSummary?.quote ?? null}
        status={currentSummary?.status ?? null}
        inWatchlist={inWatchlist}
        watchlistPending={watchlistPending}
        onSetWatchlist={onSetWatchlist}
        onRetry={currentSummary?.retry}
        onReturnToList={onReturnToList}
        onOpenReplay={onOpenReplay}
        drawingToolbar={availableDrawingToolbar ? (
          <DrawingToolbar key={symbol} {...availableDrawingToolbar}
            disabled={!focusedDrawingToolbar || focusedDrawingToolbar.disabled} keepOpenWhenDisabled />
        ) : undefined}
      />
      <div className={`detail-content${sidebarOpen ? "" : " is-sidebar-collapsed"}`}>
        <DetailChartLayout layout={layout} onChange={onLayoutChange} focusedPanelId={focusedPanelId} onPanelFocus={focusPanel}
          onPanelAdded={(id, targetId) => {
            newPanelAnchor.current = { id, date: panelAnchors.current.get(targetId) };
            setFocusedPanelId(id);
          }}
          renderPanel={({ id, period }, controls, _narrow, focused) => (
            <DetailChartPanel id={id} initialPeriod={period} symbol={symbol} dataRevisions={dataRevisions}
              initialAnchor={newPanelAnchor.current?.id === id ? newPanelAnchor.current.date : id === primaryId ? initialAnchor : undefined}
              initialPeriodOverride={id === primaryId ? initialPeriod : undefined}
              signalRanges={id === primaryId ? signalRanges : []}
              onAnchorChange={onAnchorChange} onSummary={id === primaryId ? setSummary : undefined}
              focused={focused}
              onDrawingToolbarChange={onDrawingToolbarChange}
              drawingsHidden={(activePeriod) => drawingsHidden(id, activePeriod)}
              onDrawingsHiddenChange={(activePeriod, hidden) => onDrawingsHiddenChange(id, activePeriod, hidden)}
              layoutControls={controls}>
              {id === primaryId && (navigationLoading ? (
                <span className="detail-navigation-status" role="status">正在切换标的…</span>
              ) : navigationError ? (
                <span className="detail-navigation-status is-error" role="alert" title={navigationError}>
                  切换失败，请再次滚轮重试
                </span>
              ) : null)}
            </DetailChartPanel>
          )} />

        <aside id="detail-sidebar" className="detail-side-column" aria-label="详情侧栏占位" hidden={!sidebarOpen}>
          <section className="detail-panel detail-side-card">
            <div className="detail-placeholder">
              <strong>基本信息</strong>
              <span>{symbol ? `${symbol.split(".")[0]}${name ? ` · ${name}` : ""}` : "占位"}</span>
            </div>
          </section>
          <section className="detail-panel detail-side-card">
            <div className="detail-placeholder">
              <strong>关联板块</strong>
              <span>占位</span>
            </div>
          </section>
        </aside>
      </div>
      <button
        className="detail-sidebar-toggle"
        type="button"
        aria-label={sidebarOpen ? "收起详情侧栏" : "展开详情侧栏"}
        title={sidebarOpen ? "收起详情侧栏" : "展开详情侧栏"}
        aria-expanded={sidebarOpen}
        aria-controls="detail-sidebar"
        onClick={onToggleSidebar}
      >
        <svg viewBox="0 0 6 24" aria-hidden="true">
          <path d={sidebarOpen ? "M1 2 L5 12 L1 22 Z" : "M5 2 L1 12 L5 22 Z"} />
        </svg>
      </button>
    </section>
  );
}
