import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  fetchMarketInstruments,
  fetchMarketNeighbor,
  MarketRequestError,
  type MarketCategory,
  type MarketItem,
  type MarketSymbol,
} from "../app/marketApi";
import {
  getMarketWindow,
  MARKET_INITIAL_PAGE_SIZE,
  MARKET_PAGE_SIZE,
  shouldPrefetchMarketRows,
} from "../app/marketLoading";
import type { DetailContext, DetailListSource } from "../app/detailNavigation";
import MarketQuoteTable, { MarketQuoteCells } from "../components/MarketQuoteTable";
import MarketRowMenu, { type MarketRowMenuAnchor } from "../components/MarketRowMenu";

const defaultSort = "change_percent";
const defaultOrder = "desc";
const categoryOptions: Array<{ id: MarketCategory; label: string }> = [
  { id: "all", label: "沪深京A股" },
  { id: "sh_a", label: "上证A股" },
  { id: "sz_a", label: "深证A股" },
  { id: "bj_a", label: "北证A股" },
  { id: "gem", label: "创业板" },
  { id: "star", label: "科创板" },
  { id: "cdr", label: "CDR" },
  { id: "risk", label: "沪深京风险警示" },
  { id: "b_share", label: "B股" },
  { id: "stock_transfer", label: "股转系统" },
  { id: "etf", label: "ETF基金" },
  { id: "lof", label: "LOF基金" },
  { id: "money_fund", label: "货币基金" },
];

type MarketPageProps = {
  active?: boolean;
  marketRevision: number;
  onOpenDetail: (context: DetailContext) => void;
  watchlistSymbols: ReadonlySet<string>;
  watchlistPendingSymbols: ReadonlySet<string>;
  onSetWatchlist: (item: MarketSymbol, include: boolean) => Promise<void>;
};

type MarketListing = {
  category: MarketCategory;
  rows: MarketItem[];
  cursor: string | null;
  hasMore: boolean;
  asOf: string | null;
  snapshotVersion: string | null;
  totalCount: number;
  loaded: boolean;
};

type MarketLoadError = { message: string; stale: boolean };

function createListing(category: MarketCategory): MarketListing {
  return { category, rows: [], cursor: null, hasMore: true, asOf: null, snapshotVersion: null, totalCount: 0, loaded: false };
}

const MarketRow = memo(function MarketRow({ row, index, menuOpen, onOpen, onMenu }: {
  row: MarketItem;
  index: number;
  menuOpen: boolean;
  onOpen: (row: MarketItem) => void;
  onMenu: (anchor: MarketRowMenuAnchor) => void;
}) {
  return (
    <tr
      aria-label={`打开 ${row.symbol.split(".")[0]} 详情`}
      aria-rowindex={index + 2}
      aria-haspopup="menu"
      aria-expanded={menuOpen}
      className="market-row-clickable"
      onClick={() => onOpen(row)}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu({ item: row, row: event.currentTarget, x: event.clientX, y: event.clientY });
      }}
      onKeyDown={(event) => {
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          event.preventDefault();
          const bounds = event.currentTarget.getBoundingClientRect();
          onMenu({ item: row, row: event.currentTarget, x: bounds.left + 16, y: bounds.bottom });
        } else if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen(row);
        }
      }}
      role="button"
      tabIndex={0}
    >
      <MarketQuoteCells item={row} position={index + 1} quote={row} />
    </tr>
  );
});

function SpacerRow({ height }: { height: number }) {
  return height > 0 ? (
    <tr className="market-table-spacer" aria-hidden="true" style={{ height }}>
      <td colSpan={12} style={{ height }} />
    </tr>
  ) : null;
}

export default function MarketPage({
  active = true, marketRevision, onOpenDetail, watchlistSymbols, watchlistPendingSymbols, onSetWatchlist,
}: MarketPageProps) {
  const [listing, setListing] = useState<MarketListing>(() => createListing("all"));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<MarketLoadError | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [rowMenu, setRowMenu] = useState<MarketRowMenuAnchor | null>(null);
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 0 });
  const listingRef = useRef(listing);
  const seenMarketRevision = useRef(marketRevision);
  const requestId = useRef(0);
  const activeController = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollTopRef = useRef(0);
  const scrollLeftRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;

  const commitListing = useCallback((next: MarketListing) => {
    listingRef.current = next;
    setListing(next);
  }, []);
  const dismissRowMenu = useCallback(() => setRowMenu(null), []);
  const openRowMenu = useCallback((anchor: MarketRowMenuAnchor) => setRowMenu(anchor), []);

  const cancelRequest = useCallback(() => {
    requestId.current += 1;
    activeController.current?.abort();
    activeController.current = null;
    setLoading(false);
  }, []);

  const resetScroll = useCallback(() => {
    scrollTopRef.current = 0;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    setViewport((current) => ({ ...current, scrollTop: 0 }));
  }, []);

  const resetListing = useCallback(() => {
    dismissRowMenu();
    commitListing(createListing(listingRef.current.category));
    setError(null);
    resetScroll();
  }, [commitListing, dismissRowMenu, resetScroll]);

  const loadPage = useCallback(async (replace: boolean) => {
    if (!activeRef.current || activeController.current) return;
    const current = listingRef.current;
    if (!replace && (!current.loaded || !current.hasMore || !current.cursor)) return;
    const controller = new AbortController();
    const id = ++requestId.current;
    activeController.current = controller;
    setLoading(true);
    setError(null);
    try {
      const result = await fetchMarketInstruments({
        category: current.category,
        limit: replace ? MARKET_INITIAL_PAGE_SIZE : MARKET_PAGE_SIZE,
        cursor: replace ? null : current.cursor,
        tradeDate: replace ? undefined : current.asOf ?? undefined,
        snapshotVersion: replace ? undefined : current.snapshotVersion ?? undefined,
        sort: defaultSort,
        order: defaultOrder,
        signal: controller.signal,
      });
      if (controller.signal.aborted || id !== requestId.current) return;
      if (!replace && result.snapshot_version !== current.snapshotVersion) {
        throw new MarketRequestError("行情已更新，请重新加载", 409);
      }
      commitListing({
        category: current.category,
        rows: replace ? result.items : [...current.rows, ...result.items],
        cursor: result.next_cursor,
        hasMore: result.has_more,
        asOf: result.as_of,
        snapshotVersion: result.snapshot_version,
        totalCount: result.total_count,
        loaded: true,
      });
    } catch (caught) {
      if (controller.signal.aborted || id !== requestId.current) return;
      setError({
        message: caught instanceof Error ? caught.message : "行情数据加载失败",
        stale: caught instanceof MarketRequestError && caught.status === 409,
      });
    } finally {
      if (id === requestId.current) {
        activeController.current = null;
        setLoading(false);
      }
    }
  }, [commitListing]);

  useEffect(() => {
    if (seenMarketRevision.current !== marketRevision) {
      seenMarketRevision.current = marketRevision;
      resetListing();
    }
    if (active && !listingRef.current.loaded) void loadPage(true);
    return cancelRequest;
  }, [active, listing.category, reloadKey, marketRevision, resetListing, loadPage, cancelRequest]);

  useEffect(() => {
    if (!active) dismissRowMenu();
  }, [active, dismissRowMenu]);

  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!active || !root) return;
    root.scrollTop = scrollTopRef.current;
    root.scrollLeft = scrollLeftRef.current;
    const measure = () => {
      const next = { scrollTop: root.scrollTop, height: root.clientHeight };
      setViewport((current) => current.scrollTop === next.scrollTop && current.height === next.height ? current : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [active]);

  const range = getMarketWindow(listing.rows.length, viewport.scrollTop, viewport.height);
  useEffect(() => {
    if (active && listing.loaded && !loading && !error
      && shouldPrefetchMarketRows(listing.rows.length, range.visibleEnd, listing.hasMore)) {
      void loadPage(false);
    }
  }, [active, listing.loaded, listing.rows.length, listing.hasMore, range.visibleEnd, loading, error, loadPage]);

  const openDetail = useCallback((row: MarketItem) => {
    scrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
    const current = listingRef.current;
    const query = {
      category: current.category,
      tradeDate: current.asOf ?? undefined,
      snapshotVersion: current.snapshotVersion ?? undefined,
      sort: defaultSort,
      order: defaultOrder,
    } as const;
    const source: DetailListSource = {
      id: ["market", query.category, query.tradeDate ?? "latest", query.snapshotVersion, query.sort, query.order].join(":"),
      getAdjacent: async (symbol, direction, signal) => {
        const result = await fetchMarketNeighbor({ ...query, symbol, direction, signal });
        return result.item ? { symbol: result.item.symbol, name: result.item.name ?? undefined } : null;
      },
    };
    onOpenDetail({ symbol: row.symbol, name: row.name ?? undefined, source });
  }, [onOpenDetail]);

  const chooseCategory = (category: MarketCategory) => {
    if (category === listing.category) return;
    cancelRequest();
    dismissRowMenu();
    commitListing(createListing(category));
    setError(null);
    resetScroll();
  };

  const reload = () => {
    cancelRequest();
    resetListing();
    setReloadKey((current) => current + 1);
  };

  return (
    <section className="market-page" aria-label="个股行情列表" hidden={!active} style={active ? undefined : { display: "none" }}>
      <div className="market-toolbar">
        <div className="market-function-tabs" role="tablist" aria-label="行情功能">
          <button className="market-function-tab is-active" type="button">行情列表</button>
        </div>
      </div>

      <div className="market-table-frame">
        <div className="market-table-scroll" ref={scrollRef} onScroll={(event) => {
          if (!activeRef.current) return;
          const root = event.currentTarget;
          scrollTopRef.current = root.scrollTop;
          scrollLeftRef.current = root.scrollLeft;
          setViewport((current) => current.scrollTop === root.scrollTop ? current : { scrollTop: root.scrollTop, height: root.clientHeight });
          dismissRowMenu();
        }}>
          <MarketQuoteTable virtual rowCount={listing.totalCount} changePercentOrder={defaultOrder}>
            <SpacerRow height={range.topSpacerHeight} />
            {listing.rows.slice(range.renderStart, range.renderEnd).map((row, offset) => (
              <MarketRow row={row} index={range.renderStart + offset} key={`${row.symbol}-${row.trade_date}`}
                menuOpen={rowMenu?.item.symbol === row.symbol} onOpen={openDetail} onMenu={openRowMenu} />
            ))}
            <SpacerRow height={range.bottomSpacerHeight} />
          </MarketQuoteTable>
          {!loading && !error && listing.loaded && listing.rows.length === 0
            ? <div className="market-empty">当前分类暂无可用数据</div> : null}
          {loading ? <div className="market-loading" role="status">正在加载行情…</div> : null}
          {error ? (
            <div className="market-error" role="alert">
              {error.message}{" "}
              <button className="detail-tool-button" type="button"
                onClick={error.stale ? reload : () => void loadPage(!listing.loaded)}>
                {error.stale ? "重新加载" : "重试"}
              </button>
            </div>
          ) : null}
          {!listing.hasMore && listing.rows.length > 0 ? <div className="market-end">已加载全部结果</div> : null}
        </div>
      </div>

      <div className="market-footer">
        <div className="market-category-tabs" role="tablist" aria-label="市场分类">
          {categoryOptions.map((option) => (
            <button
              className={`market-category-tab ${listing.category === option.id ? "is-active" : ""}`}
              key={option.id}
              onClick={() => chooseCategory(option.id)}
              type="button"
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>
      {active && rowMenu && (
        <MarketRowMenu
          key={rowMenu.item.symbol}
          anchor={rowMenu}
          inWatchlist={watchlistSymbols.has(rowMenu.item.symbol)}
          onSetMembership={onSetWatchlist}
          pending={watchlistPendingSymbols.has(rowMenu.item.symbol)}
          onDismiss={dismissRowMenu}
        />
      )}
    </section>
  );
}
