import { useCallback, useId, useState, type KeyboardEvent } from "react";
import { formatChange, formatNumber } from "../../app/marketFormat";
import { formatReplayTimestamp, isReplayDayKey } from "../../app/replayTime";
import { DrawingPickerPopover } from "../detail/DrawingLineStyleControls";
import { formatReplayConditionPrice, replayConditionName, replayConditionSource } from "./ReplayConditions";
import type { ReplayProfitMode, ReplayProfitRow, ReplayTradeFill } from "./replayTrades";
import "../../styles/replay-trades-controls.css";

const profitModes = [
  { value: "fifo", label: "先进先出" },
  { value: "average", label: "加权平均成本" },
] as const;

function stopReplaySpace(event: KeyboardEvent) {
  if (event.code === "Space") event.stopPropagation();
}

function profitTone(value: number) {
  return value > 0 ? "gain" : value < 0 ? "loss" : "flat";
}

function formatPrice(value: number | null) {
  return value === null ? "—" : formatNumber(value) + " 元";
}

export function ReplayTradeModeControl({ mode, onModeChange }: {
  mode: ReplayProfitMode;
  onModeChange: (mode: ReplayProfitMode) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const menuId = useId();
  const close = useCallback(() => setAnchor(null), []);

  return (
    <>
      <button
        type="button" className={`detail-tool-button replay-trade-mode${anchor ? " is-active" : ""}`}
        aria-expanded={Boolean(anchor)} aria-controls={anchor ? menuId : undefined}
        onKeyDown={stopReplaySpace}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
      >
        盈亏色带
      </button>
      {anchor && <DrawingPickerPopover anchor={anchor} id={menuId} label="盈亏色带口径" onDismiss={close}>
        <div className="replay-trade-mode-options">
          {profitModes.map(({ value, label }) => (
            <button
              key={value} type="button" className="detail-tool-button"
              aria-pressed={value === mode} onKeyDown={stopReplaySpace}
              onClick={() => {
                onModeChange(value);
                close();
                anchor.focus({ preventScroll: true });
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </DrawingPickerPopover>}
    </>
  );
}

type ProfitSummary = {
  remainingShares: number;
  remainingCost: number | null;
  unrealized: number;
  roundTotal: number;
  breakEven: number | null;
};

export function ReplayTradeProfitPanel({
  selectedDate, side, mode, fill, rows, activeRow, onActiveRow, onClose, summary, onSideChange,
}: {
  selectedDate: string;
  side: "buy" | "sell";
  mode: ReplayProfitMode;
  fill?: ReplayTradeFill;
  rows: readonly ReplayProfitRow[];
  activeRow: string | null;
  onActiveRow: (id: string | null) => void;
  onClose: () => void;
  summary: ProfitSummary;
  onSideChange?: (side: "buy" | "sell") => void;
}) {
  const titleId = useId();
  const modeLabel = profitModes.find(({ value }) => value === mode)?.label;
  const byBuy = side === "buy";
  const title = byBuy ? "买入盈亏" : "卖出盈亏";
  const multipleRows = rows.length > 1;
  const conditionLabel = fill?.condition_kind
    ? replayConditionName(fill.condition_kind, fill.action, fill.condition_direction) : "条件成交";

  return (
    <section
      className="replay-trade-profit-panel" aria-labelledby={titleId} data-wheel-scope="local"
      onKeyDown={(event) => {
        stopReplaySpace(event);
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="replay-trade-profit-header">
        <div>
          <h2 id={titleId}>{title}</h2>
          <span>{isReplayDayKey(selectedDate) ? formatReplayTimestamp(selectedDate) : selectedDate} · {modeLabel} · 扣费后</span>
        </div>
        <div className="replay-trade-profit-actions">
          {multipleRows && <button type="button" className="detail-tool-button"
            aria-pressed={activeRow === null} onClick={() => onActiveRow(null)}>显示全部</button>}
          <button type="button" className="detail-tool-button" aria-label={`关闭${title}`} onClick={onClose}>×</button>
        </div>
      </header>
      {fill?.condition_source && <p className="replay-trade-profit-condition">
        {conditionLabel}
        {fill.condition_trigger_price != null && ` · 触发 ${formatReplayConditionPrice(fill.condition_trigger_price)} 元`}
        {` · 成交 ${formatReplayConditionPrice(fill.price)} 元 · ${replayConditionSource[fill.condition_source]}`}
      </p>}
      {onSideChange && <div className="replay-trade-profit-sides" role="group" aria-label="同日成交方向">
        <button type="button" className="detail-tool-button"
          aria-pressed={byBuy} onClick={() => onSideChange("buy")}>买入</button>
        <button type="button" className="detail-tool-button"
          aria-pressed={!byBuy} onClick={() => onSideChange("sell")}>卖出</button>
      </div>}

      {rows.length > 0 && <ul className="replay-trade-profit-rows">
        {rows.map((row) => {
          const selected = row.id === activeRow;
          const matchedDate = byBuy ? row.endDate : row.startDate;
          const sellPhase = row.sellPhase === "open" ? " 开盘" : " 收盘";
          const sellPrice = formatNumber(row.sellPrice);
          const costLabel = mode === "average" ? "均摊成本" : "买入价";
          const prices = byBuy ? `卖出价 ${sellPrice} 元 · 买入价 ${formatNumber(row.startPrice)} 元`
            : `${costLabel} ${formatNumber(row.buyPrice)} → ${sellPrice} 元`;
          const detail = (
            <>
              <span>
                <span className="replay-trade-profit-dates">
                  <time dateTime={isReplayDayKey(matchedDate) ? undefined : matchedDate}>
                    {isReplayDayKey(matchedDate) ? formatReplayTimestamp(matchedDate) : matchedDate}
                  </time>{byBuy && sellPhase} · {formatNumber(row.shares, 0)} 股
                </span>
                <span className="replay-trade-profit-prices">{prices}</span>
              </span>
              <strong data-tone={profitTone(row.pnl)}>{formatChange(row.pnl, " 元")}</strong>
            </>
          );
          return (
            <li key={row.id}>
              {multipleRows ? (
                <button type="button" className="replay-trade-profit-row" aria-pressed={selected}
                  onClick={() => onActiveRow(selected ? null : row.id)}>{detail}</button>
              ) : <div className="replay-trade-profit-row">{detail}</div>}
            </li>
          );
        })}
      </ul>}
      {byBuy && rows.length === 0 && <p className="replay-trade-profit-empty">
        这批买入尚未匹配到卖出成交。
      </p>}

      <footer className="replay-trade-profit-summary">
        <h3>当前持仓 · 最近一轮</h3>
        <dl>
          {summary.remainingShares > 0 && <>
            <div><dt>剩余持仓成本</dt><dd>{formatPrice(summary.remainingCost)}</dd></div>
            {mode === "fifo" && <div><dt>摊薄回本价</dt><dd>{formatPrice(summary.breakEven)}</dd></div>}
            <div>
              <dt>浮动盈亏 · {formatNumber(summary.remainingShares, 0)} 股</dt>
              <dd data-tone={profitTone(summary.unrealized)}>{formatChange(summary.unrealized, " 元")}</dd>
            </div>
          </>}
          <div><dt>整轮盈亏</dt><dd data-tone={profitTone(summary.roundTotal)}>{formatChange(summary.roundTotal, " 元")}</dd></div>
        </dl>
      </footer>
    </section>
  );
}
