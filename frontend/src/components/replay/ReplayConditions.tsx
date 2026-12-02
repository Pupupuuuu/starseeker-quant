import { useState } from "react";
import { formatNumber } from "../../app/marketFormat";
import type {
  ReplayCondition, ReplayConditionDirection, ReplayConditionKind, ReplayConditionTerms, ReplayConditionValidity,
  ReplayTradeSide,
} from "../../app/replayApi";

export const replayConditionStatus = {
  waiting: "等待启动", tracking: "已启动", filled: "已成交",
  cancelled: "已撤销", expired: "已到期", rejected: "未成交",
};

const validityLabels: Record<ReplayConditionValidity, string> = {
  today: "本交易日", next_day: "仅下一交易日", session: "本局结束前",
};

const noticeLabels = {
  unconfirmed: "当日触发未确认",
  insufficient_shares: "已触线，可卖股数不足",
  insufficient_cash: "已触线，可用现金不足",
};

export const replayConditionSource = {
  minute: "分钟确认", minute_estimate: "分钟估算", daily_open: "日线开盘",
  daily_close: "日线收盘", daily_estimate: "日线估算",
};

function tracksLow(side: ReplayTradeSide, direction?: ReplayConditionDirection | null) {
  return direction ? direction === "up" : side === "buy";
}

export function replayConditionName(
  kind: ReplayConditionKind, side: ReplayTradeSide, direction?: ReplayConditionDirection | null,
) {
  if (kind === "fixed") return "定价";
  return kind === "stop" ? "跌至指定价" : tracksLow(side, direction) ? "回落后反弹" : "冲高回落";
}

export function isPendingCondition(condition: ReplayCondition) {
  return condition.status === "waiting" || condition.status === "tracking";
}

const formatPrice = (price: number) => price.toLocaleString("zh-CN", {
  minimumFractionDigits: 2, maximumFractionDigits: 4,
});

export { formatPrice as formatReplayConditionPrice };

export function replayConditionDescription(condition: ReplayCondition) {
  if (condition.kind === "fixed" && condition.trigger_price !== null) {
    const trigger = `${formatPrice(condition.trigger_price)} 元`;
    if (condition.reference_price != null && condition.price_offset != null) {
      const movement = condition.direction === "up" ? "涨至" : "跌至";
      return `先到 ${formatPrice(condition.reference_price)} 元，再${movement} ${trigger}`;
    }
    return `到 ${trigger}`;
  }
  if (condition.kind === "stop" && condition.trigger_price !== null) {
    return `跌至 ${formatPrice(condition.trigger_price)} 元`;
  }
  if (condition.activation_price !== null && condition.pullback !== null) {
    const movement = tracksLow(condition.side, condition.direction) ? "反弹" : "回落";
    return `${formatPrice(condition.activation_price)} 元启动 · ${movement} ${formatPrice(condition.pullback)} 元`;
  }
  return replayConditionName(condition.kind, condition.side, condition.direction);
}

export function ReplayConditionQueue({ conditions, disabled, onCancel }: {
  conditions: ReplayCondition[];
  disabled: boolean;
  onCancel: (id: string) => void;
}) {
  const pending = conditions.filter(isPendingCondition);
  if (!pending.length) return null;

  return (
    <section className="replay-condition" aria-label="待执行条件单" onKeyDown={(event) => {
      if (event.code === "Space" && event.target instanceof HTMLButtonElement) event.stopPropagation();
    }}>
      <strong aria-live="polite">条件单 · {pending.length} 张待执行</strong>
      <ul className="replay-condition-list" data-wheel-scope="local">
        {pending.map((condition, index) => {
          const trackingLow = tracksLow(condition.side, condition.direction);
          const extreme = trackingLow ? condition.trough : condition.peak;
          const observesPrice = condition.kind === "fixed" && condition.price_offset != null;
          const status = observesPrice ? condition.status === "tracking" ? "已到观察线" : "等待观察线"
            : condition.kind !== "trailing" && condition.status === "waiting"
              ? "待触发" : replayConditionStatus[condition.status];
          return (
            <li key={condition.id}>
              <div className="replay-condition-header">
                <strong className="replay-condition-kind">{condition.side === "buy" ? "条件买入" : "条件卖出"}
                  {" · "}{replayConditionName(condition.kind, condition.side, condition.direction)}{" · "}{status}</strong>
                <button type="button" disabled={disabled} aria-label={`撤销第 ${index + 1} 张条件单`}
                  onClick={() => onCancel(condition.id)}>撤销</button>
              </div>
              <div className="replay-condition-details">
                <span>{replayConditionDescription(condition)}</span>
                <span>{condition.shares === null ? "全部可卖" : `${formatNumber(condition.shares, 0)} 股`}
                  {" · "}{validityLabels[condition.validity]}</span>
                {extreme !== null && (
                  <span>跟踪{trackingLow ? "低点" : "高点"} {formatPrice(extreme)} 元
                    {condition.trigger_price !== null && ` · 触发线 ${formatPrice(condition.trigger_price)} 元`}</span>
                )}
                {condition.notice && <span>{observesPrice && condition.notice === "unconfirmed"
                  ? "本根 K 线内的触发顺序未确认" : noticeLabels[condition.notice]}</span>}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function readReplayCondition(data: FormData, side: ReplayTradeSide, shares: number, currentPrice: number): ReplayConditionTerms {
  const validity = data.get("validity") as ReplayConditionValidity;
  const price = data.get("condition_price");
  const amount = data.get("condition_amount");
  const reference = price ? Number(price) : currentPrice;
  if (!amount) return { side, shares, validity, kind: "fixed", reference_price: reference };
  const direction = data.get("condition_direction") === "up" ? "up" : "down";
  return { side, shares, validity, kind: "trailing", activation_price: reference, pullback: Number(amount), direction };
}

export function ReplayConditionFields({ id, side, currentPrice, disabled, canUseToday }: {
  id: string;
  side: ReplayTradeSide;
  currentPrice: number;
  disabled: boolean;
  canUseToday: boolean;
}) {
  const [validityChoice, setValidity] = useState<ReplayConditionValidity>("next_day");
  const [price, setPrice] = useState("");
  const [amount, setAmount] = useState("");
  const [chosenDirection, setDirection] = useState<ReplayConditionDirection | null>(null);
  const validity = validityChoice === "today" && !canUseToday ? "next_day" : validityChoice;
  const hasDefaultPrice = currentPrice > 0;
  const hasAmplitude = amount !== "";
  const direction = chosenDirection ?? (side === "buy" ? "up" : "down");
  const reference = price === "" ? currentPrice : Number(price);
  const movement = direction === "up" ? "从跟踪低点反弹" : "从跟踪高点回落";
  const operation = side === "buy" ? "买入" : "卖出";
  return (
    <section id={id} className="replay-condition-editor" aria-label="条件参数">
      <input type="hidden" name="validity" value={validity} />
      <input type="hidden" name="condition_direction" value={direction} />
      <div className="replay-condition-options" role="group" aria-label="触发方向">
        <button type="button" aria-pressed={direction === "up"} disabled={disabled} onClick={() => setDirection("up")}>向上触发</button>
        <button type="button" aria-pressed={direction === "down"} disabled={disabled} onClick={() => setDirection("down")}>向下触发</button>
      </div>
      <div className="replay-fields">
        <label>{hasAmplitude ? "启动价（元）" : "指定价（元）"}
          <input className="replay-condition-price" name="condition_price" type="number" inputMode="decimal"
            min="0.0001" step="0.0001" required={!hasDefaultPrice} disabled={disabled}
            placeholder={hasDefaultPrice ? formatPrice(currentPrice) : undefined}
            value={price} onChange={(event) => setPrice(event.target.value)} />
        </label>
        <label>波动幅度（元）
          <input name="condition_amount" type="number" inputMode="decimal" min="0.0001" step="0.0001"
            value={amount} onChange={(event) => setAmount(event.target.value)}
            placeholder="可留空" disabled={disabled} />
        </label>
      </div>
      {reference > 0 && (!hasAmplitude || Number(amount) > 0) && (
        <output className="replay-muted">
          {hasAmplitude
            ? `先到 ${formatPrice(reference)} 元，再${movement} ${formatPrice(Number(amount))} 元触发${operation}`
            : `到 ${formatPrice(reference)} 元触发${operation}`}
        </output>
      )}
      <div className="replay-condition-validity" role="group" aria-label="有效期">
        {(["today", "next_day", "session"] as const).map((value) => (
          <button key={value} type="button" disabled={disabled || (value === "today" && !canUseToday)}
            aria-pressed={validity === value} onClick={() => setValidity(value)}>{validityLabels[value]}</button>
        ))}
      </div>
    </section>
  );
}
