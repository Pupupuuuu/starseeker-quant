import { useEffect, useState } from "react";
import type { DetailContext } from "../app/detailNavigation";
import { fetchWatchlistQuotes, type WatchlistItem, type WatchlistQuote } from "../app/watchlistApi";
import MarketQuoteTable, { MarketQuoteCells } from "../components/MarketQuoteTable";
import "../styles/watchlist.css";

export default function WatchlistPage({ items, loading, error, marketRevision, onRetry, onOpenDetail }: {
  items: readonly WatchlistItem[];
  loading: boolean;
  error: string | null;
  marketRevision: number;
  onRetry: () => void;
  onOpenDetail: (context: DetailContext) => void;
}) {
  const [quotes, setQuotes] = useState<ReadonlyMap<string, WatchlistQuote>>(() => new Map());
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [quoteRetry, setQuoteRetry] = useState(0);

  useEffect(() => {
    if (items.length === 0) {
      setQuotes(new Map());
      setQuoteLoading(false);
      setQuoteError(null);
      return;
    }

    const controller = new AbortController();
    setQuoteLoading(true);
    setQuoteError(null);
    void fetchWatchlistQuotes(controller.signal).then((result) => {
      if (!controller.signal.aborted) setQuotes(new Map(result.items.map((quote) => [quote.symbol, quote])));
    }).catch((caught: unknown) => {
      if (!controller.signal.aborted) {
        setQuotes(new Map());
        setQuoteError(caught instanceof Error ? caught.message : "自选行情加载失败");
      }
    }).finally(() => {
      if (!controller.signal.aborted) setQuoteLoading(false);
    });
    return () => controller.abort();
  }, [items, quoteRetry, marketRevision]);

  return (
    <section className="market-page" aria-label="我的自选">
      <header className="market-toolbar">
        <h1 className="watchlist-heading">自选列表</h1>
      </header>
      <div className="market-table-frame">
        <div className="market-table-scroll">
          <MarketQuoteTable label="自选标的">
            {items.map((item, index) => {
              const quote = quotes.get(item.symbol);
              const name = quote?.name ?? item.name;
              const open = () => onOpenDetail({ symbol: item.symbol, name: name ?? undefined });
              return (
                <tr key={item.symbol} onClick={open} className="market-row-clickable">
                  <MarketQuoteCells item={{ ...item, name }} position={index + 1} quote={quote}
                    codeContent={(
                      <button className="watchlist-symbol market-symbol" type="button"
                        aria-label={`打开 ${item.symbol} ${name ?? ""}详情`} title={item.symbol}
                        onClick={(event) => { event.stopPropagation(); open(); }}>
                        {item.symbol.split(".")[0]}
                      </button>
                    )} />
                </tr>
              );
            })}
          </MarketQuoteTable>
          {loading && items.length === 0 && <p className="market-loading" role="status">正在加载自选…</p>}
          {!loading && !error && items.length === 0 && <p className="market-empty">暂无自选标的</p>}
          {quoteLoading && items.length > 0 && <p className="market-loading" role="status">正在加载自选行情…</p>}
          {error && (
            <div className="market-error" role="alert">
              {error} <button type="button" className="detail-tool-button" onClick={onRetry}>重试</button>
            </div>
          )}
          {quoteError && items.length > 0 && (
            <div className="market-error" role="alert">
              {quoteError} <button type="button" className="detail-tool-button"
                onClick={() => setQuoteRetry((current) => current + 1)}>重试行情</button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
