import type { ReactNode } from "react";
import type { ReplaySession } from "../../app/replayApi";
import { StockSummaryIdentity, StockSummaryQuote } from "../detail/StockSummaryQuote";

export default function ReplayHeading({ session, name, children }: {
  session: ReplaySession | null;
  name?: string;
  children?: ReactNode;
}) {
  const identity = session?.identity;
  const anonymous = Boolean(session?.test_period && !identity);
  const symbol = session?.test_period ? identity?.symbol : session?.symbol;
  const displayName = anonymous ? "匿名标的" : identity?.name ?? name;
  const previousClose = session?.previous_close ?? 0;
  const change = session && previousClose > 0 ? Math.round((session.price - previousClose) * 100) / 100 : null;

  return (
    <div className="stock-replay-heading">
      <div className="stock-replay-heading-title">
        {!identity && <h1>盲测</h1>}
        {session && <StockSummaryIdentity symbol={symbol} name={displayName} as={identity ? "h1" : "div"} />}
      </div>
      {session && <div className="detail-summary-details stock-replay-context">
        <StockSummaryQuote price={session.price} change={change} changePercent={change === null ? null : change / previousClose * 100}
          priceLabel="现价" />
        {children}
      </div>}
    </div>
  );
}
