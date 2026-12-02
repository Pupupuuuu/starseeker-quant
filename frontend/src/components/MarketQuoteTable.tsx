import type { ReactNode } from "react";
import type { MarketItem, MarketOrder, MarketSymbol } from "../app/marketApi";
import { formatChange, formatNumber } from "../app/marketFormat";

const headers = ["序号", "代码", "名称", "收盘", "涨幅%", "涨跌", "成交量", "成交额", "开盘", "最高", "最低", "前收"];
const virtualColumnWidths = [50, 80, 130, 80, 90, 80, 100, 100, 80, 80, 80, 90];

function formatCompact(value: number, unit: number, suffix: string) {
  return `${(value / unit).toLocaleString("zh-CN", { maximumFractionDigits: 2 })}${suffix}`;
}

function formatVolume(value: number | null) {
  if (value === null || Number.isNaN(value)) return "—";
  const hands = value / 100;
  return hands >= 10_000 ? formatCompact(hands, 10_000, "万") : hands.toLocaleString("zh-CN", { maximumFractionDigits: 0 });
}

function formatAmount(value: number | null) {
  if (value === null || Number.isNaN(value)) return "—";
  if (value >= 100_000_000) return formatCompact(value, 100_000_000, "亿");
  if (value >= 10_000) return formatCompact(value, 10_000, "万");
  return value.toLocaleString("zh-CN", { maximumFractionDigits: 0 });
}

function rowTone(value: number | null) {
  if (value === null || value === 0) return "";
  return value > 0 ? "market-positive" : "market-negative";
}

export default function MarketQuoteTable({ label, children, virtual = false, rowCount, changePercentOrder }: {
  label?: string;
  children: ReactNode;
  virtual?: boolean;
  rowCount?: number;
  changePercentOrder?: MarketOrder;
}) {
  return (
    <table className={`market-table${virtual ? " is-virtual" : ""}`} aria-label={label}
      aria-rowcount={rowCount === undefined ? undefined : rowCount + 1}>
      {virtual && <colgroup>{virtualColumnWidths.map((width, index) => <col key={index} style={{ width }} />)}</colgroup>}
      <thead>
        <tr>{headers.map((header, index) => (
          <th key={header} scope="col" aria-sort={index === 4 && changePercentOrder
            ? changePercentOrder === "desc" ? "descending" : "ascending" : undefined}>{header}</th>
        ))}</tr>
      </thead>
      <tbody>{children}</tbody>
    </table>
  );
}

export function MarketQuoteCells({ item, position, quote, codeContent }: {
  item: MarketSymbol;
  position: number;
  quote?: Omit<MarketItem, "symbol" | "name" | "market" | "trade_date">;
  codeContent?: ReactNode;
}) {
  const change = quote?.change ?? null;
  const changePercent = quote?.change_percent ?? null;
  return (
    <>
      <td className="market-index">{position}</td>
      <td className="market-symbol">{codeContent ?? item.symbol.split(".")[0]}</td>
      <td>{item.name ?? "—"}</td>
      <td className={rowTone(change)}>{formatNumber(quote?.close ?? null)}</td>
      <td className={rowTone(changePercent)}>{formatChange(changePercent, "%")}</td>
      <td className={rowTone(change)}>{formatChange(change)}</td>
      <td>{formatVolume(quote?.volume_shares ?? null)}</td>
      <td>{formatAmount(quote?.amount_cny ?? null)}</td>
      <td>{formatNumber(quote?.open ?? null)}</td>
      <td>{formatNumber(quote?.high ?? null)}</td>
      <td>{formatNumber(quote?.low ?? null)}</td>
      <td>{formatNumber(quote?.previous_close ?? null)}</td>
    </>
  );
}
