import { formatChange, formatNumber } from "../../app/marketFormat";

export function StockSummaryIdentity({ symbol, name, as: Identity = "div" }: {
  symbol?: string;
  name?: string | null;
  as?: "div" | "h1";
}) {
  return (
    <Identity className="detail-summary-identity" title={[symbol, name].filter(Boolean).join(" · ")}>
      {symbol && <span className="detail-summary-symbol">{symbol}</span>}
      {name && <strong className="detail-summary-name">{name}</strong>}
    </Identity>
  );
}

export function StockSummaryQuote({ price, change, changePercent, priceLabel = "收盘价" }: {
  price: number | null;
  change: number | null;
  changePercent: number | null;
  priceLabel?: string;
}) {
  const tone = change ? (change > 0 ? " is-positive" : " is-negative") : "";
  const priceText = formatNumber(price);
  const changeText = formatChange(change);
  const percentText = formatChange(changePercent, "%");

  return (
    <div className={`detail-summary-quote${tone}`}>
      <strong className="detail-summary-price" aria-label={`${priceLabel} ${priceText}`}>{priceText}</strong>
      <span aria-label={`涨跌额 ${changeText}`}>{changeText}</span>
      <span aria-label={`涨跌幅 ${percentText}`}>{percentText}</span>
    </div>
  );
}
