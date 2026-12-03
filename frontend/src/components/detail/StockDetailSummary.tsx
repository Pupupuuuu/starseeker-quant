import { useState } from "react";
import type { DailyQuote } from "../../app/detailApi";
import { canonicalDetailSymbol } from "../../app/detailNavigation";
import type { WatchlistItem } from "../../app/watchlistApi";
import type { ReactNode } from "react";
import DataSupplementButton from "../DataSupplementButton";
import { StockSummaryIdentity, StockSummaryQuote } from "./StockSummaryQuote";

type StockDetailSummaryProps = {
  symbol?: string;
  name: string | null;
  quote: DailyQuote | null;
  status: string | null;
  onRetry?: () => void;
  onReturnToList?: () => void;
  onOpenReplay: () => void;
  drawingToolbar?: ReactNode;
  inWatchlist: boolean;
  watchlistPending: boolean;
  onSetWatchlist: (item: WatchlistItem, include: boolean) => Promise<void>;
};

export default function StockDetailSummary({
  symbol, name, quote, status, onRetry, onReturnToList, inWatchlist, watchlistPending, onSetWatchlist,
  onOpenReplay,
  drawingToolbar,
}: StockDetailSummaryProps) {
  const [updating, setUpdating] = useState<"添加" | "删除" | null>(null);
  const [watchlistError, setWatchlistError] = useState<{ include: boolean; message: string } | null>(null);
  const busy = watchlistPending || updating !== null;
  const action = updating ?? (inWatchlist ? "删除" : "添加");
  const canonicalSymbol = canonicalDetailSymbol(symbol);

  const updateMembership = async () => {
    if (!symbol || busy) return;
    const include = !inWatchlist;
    setUpdating(action);
    setWatchlistError(null);
    try {
      await onSetWatchlist({ symbol, name }, include);
    } catch (error) {
      setWatchlistError({
        include,
        message: error instanceof Error ? error.message : `${action}自选失败，请重试`,
      });
    } finally {
      setUpdating(null);
    }
  };

  return (
    <header className="detail-summary" aria-label="标的摘要">
      <StockSummaryIdentity symbol={symbol ?? "—"} name={name} />
      <div className="detail-summary-details">
        <StockSummaryQuote price={quote?.close ?? null} change={quote?.change ?? null}
          changePercent={quote?.change_percent ?? null} />
        <div className="detail-summary-date">
          {quote ? (
            <>
              <span>报价日期</span>
              <time dateTime={quote.trade_date}>{quote.trade_date}</time>
              <span>前复权</span>
            </>
          ) : (
            <>
              <span className="detail-summary-status" title={status ?? "摘要尚未就绪"} role="status">
                {status ?? "摘要尚未就绪"}
              </span>
              {onRetry ? (
                <button className="detail-tool-button" type="button" onClick={onRetry}>重试摘要</button>
              ) : null}
            </>
          )}
        </div>
      </div>
      {(symbol || onReturnToList) && (
        <div className="detail-summary-actions">
          {watchlistError && watchlistError.include !== inWatchlist && (
            <span className="detail-summary-watchlist-error" role="alert" title={watchlistError.message}>
              {watchlistError.message}
            </span>
          )}
          {symbol && (
            <>
              {canonicalSymbol && <DataSupplementButton key={canonicalSymbol} targetLabel={canonicalSymbol}
                target={{ type: "supplement", symbol: canonicalSymbol }} />}
              {drawingToolbar ? <div className="detail-summary-drawing-host">{drawingToolbar}</div> : null}
              <button type="button" onClick={onOpenReplay}>盲测</button>
              <button className="detail-summary-watchlist" type="button" disabled={busy} onClick={() => void updateMembership()}>
                {busy ? `正在${action}…` : `${action}自选`}
              </button>
            </>
          )}
          {onReturnToList && (
            <button className="detail-summary-return" type="button" onClick={onReturnToList}
              title="结束本次详情浏览并返回来源列表">
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7 3 2 8l5 5M2 8h12" /></svg>
              返回列表
            </button>
          )}
        </div>
      )}
    </header>
  );
}
