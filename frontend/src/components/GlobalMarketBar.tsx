import type { MarketSymbol } from "../app/marketApi";
import MarketSearch from "./MarketSearch";
import "../styles/global-market-bar.css";

export default function GlobalMarketBar({ onSelect }: {
  onSelect: (item: MarketSymbol) => void;
}) {
  return (
    <footer className="global-market-bar" aria-label="行情状态栏">
      <MarketSearch onSelect={onSelect} />
    </footer>
  );
}
