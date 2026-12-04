import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { DETAIL_PERIOD_LABELS } from "../detail/chartPanelState";
import { formatChange, formatNumber } from "../../app/marketFormat";
import {
  fetchReplayOrderQuantities, type ReplayCondition, type ReplayOrder, type ReplayOrderQuantities, type ReplaySession,
} from "../../app/replayApi";
import { formatReplayDay, formatReplayTimestamp } from "../../app/replayTime";
import { DrawingPickerPopover } from "../detail/DrawingLineStyleControls";
import {
  isPendingCondition, readReplayCondition, ReplayConditionFields, ReplayConditionQueue, replayConditionDescription,
  replayConditionName, replayConditionSource, replayConditionStatus,
} from "./ReplayConditions";
import { readReplayOrderPresets, ReplayOrderPresetSettings, writeReplayOrderPresets } from "./ReplayOrderPresets";
import ReplayTradeDrawer from "./ReplayTradeDrawer";
import { stepReplayOrderQuantity } from "./replayOrderQuantity";
import { calculateReplayPosition, replayFillId } from "./replayTrades";
import { useReplayReport, type ReplayReportResource } from "./useReplayReport";
import { type ReplayController } from "./useReplaySession";
import "../../styles/replay.css";

const phaseNames = { ready: "开局", open: "开盘", close: "收盘" };
const statusNames = { active: "进行中", completed: "已完成", ended_early: "提前结束" };
const actionNames = { buy: "买入", sell: "卖出", skip: "跳过" };
const orderStatusNames = { filled: "成交", rejected: "未成交", skipped: "跳过" };
const ReplayAnalysis = lazy(() => import("./ReplayAnalysis"));
const ReplayAnalysisOverview = lazy(() => import("./ReplayAnalysis").then(({ ReplayAnalysisOverview }) => ({ default: ReplayAnalysisOverview })));
const ReplayRoundTable = lazy(() => import("./ReplayAnalysis").then(({ ReplayRoundTable }) => ({ default: ReplayRoundTable })));

function formatReplayTime({ date, timestamp }: Pick<ReplaySession, "date" | "timestamp">) {
  return formatReplayTimestamp(timestamp ?? date);
}

function formatCny(value: number | null) {
  return value === null ? "—" : `${formatNumber(value)} 元`;
}

function formatPrice(value: number | null) {
  return value === null ? "—" : `${value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 4 })} 元`;
}

export function ReplayDialog({ title, wide, className, onClose, closeDisabled, children }: {
  title: string;
  wide?: boolean;
  className?: string;
  onClose: () => void;
  closeDisabled?: boolean;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  const dialogClass = ["replay-dialog", wide && "is-wide", className].filter(Boolean).join(" ");

  return createPortal(
    <dialog ref={dialogRef} className={dialogClass} aria-labelledby={titleId}
      data-wheel-scope="local" onCancel={(event) => {
        event.preventDefault();
        if (!closeDisabled) onClose();
      }}>
      <header className="replay-dialog-header">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="replay-icon-button" aria-label="关闭" disabled={closeDisabled} onClick={onClose}>×</button>
      </header>
      <div className="replay-dialog-body">{children}</div>
    </dialog>,
    document.body,
  );
}

function ReplayError({ replay }: { replay: ReplayController }) {
  if (!replay.error) return null;
  return (
    <div className="replay-error" role="alert">
      <span>{replay.error.message}</span>
      {replay.error.conflict ? (
        <button type="button" disabled={Boolean(replay.pending)} onClick={replay.refresh}>重新读取</button>
      ) : (
        <button type="button" aria-label="关闭提示" onClick={replay.dismissError}>×</button>
      )}
    </div>
  );
}

function ReplayTotals({ session, review = false }: { session: ReplaySession; review?: boolean }) {
  const { orders, shares, price } = session;
  const position = useMemo(() => !review && shares > 0 ? calculateReplayPosition(orders, price) : null,
    [review, orders, shares, price]);
  const averagePrice = position?.remainingCost ?? null;
  const profitPercent = position && averagePrice ? position.unrealized / (averagePrice * shares) * 100 : null;
  const profit = review ? session.pnl : (position?.unrealized ?? 0);
  const profitClass = profit > 0 ? "replay-gain" : profit < 0 ? "replay-loss" : undefined;
  const sessionProfitClass = session.pnl > 0 ? "replay-gain" : session.pnl < 0 ? "replay-loss" : undefined;
  const metrics = review ? [
    { label: "初始资金", value: formatCny(session.initial_cash) },
    { label: session.status === "active" ? "当前总资产" : "结束总资产", value: formatCny(session.equity) },
    { label: "盈亏", value: formatChange(session.pnl, " 元"), className: profitClass },
    { label: "收益率", value: formatChange(session.return_percent, "%"), className: profitClass },
    { label: session.status === "active" ? "当前现金" : "剩余现金", value: formatCny(session.cash) },
    { label: session.status === "active" ? "当前持仓" : "剩余持仓", value: `${formatNumber(session.shares, 0)} 股` },
  ] : [
    { label: "本局收益率", value: formatChange(session.return_percent, "%"), className: sessionProfitClass },
    { label: "本局累计盈亏", value: formatChange(session.pnl, " 元"), className: sessionProfitClass },
    { label: "总资产", value: formatCny(session.equity) },
    { label: "可用现金", value: formatCny(session.cash) },
    { label: "持仓", value: `${formatNumber(shares, 0)} 股` },
    { label: "可卖", value: `${formatNumber(session.sellable_shares, 0)} 股` },
    { label: "持仓盈亏", value: formatChange(position?.unrealized ?? null, " 元"), className: profitClass },
    { label: "盈亏比例", value: formatChange(profitPercent, "%"), className: profitClass },
    { label: "初始资金", value: formatCny(session.initial_cash) },
    { label: "买入均价", value: formatPrice(averagePrice), className: profitClass,
      title: "当前持仓的加权平均成本，含买入费用" },
  ];

  return (
    <dl className="replay-metrics">
      {metrics.map(({ label, value, className, title }) => (
        <div key={label} title={title}><dt>{label}</dt><dd className={className}>{value}</dd></div>
      ))}
    </dl>
  );
}

function ReplayOrders({ orders, conditions, onNoteOrder }: {
  orders: ReplayOrder[];
  conditions?: ReplayCondition[];
  onNoteOrder?: (index: number) => void;
}) {
  const conditionById = new Map(conditions?.map((condition) => [condition.id, condition]));
  const recordedIds = new Set(orders.flatMap((order) => order.condition_id ? [order.condition_id] : []));
  const showTrigger = Boolean(conditionById.size || orders.some((order) => order.condition_source));
  const history = conditions?.filter((condition) => {
    if (isPendingCondition(condition) || recordedIds.has(condition.id)) return false;
    return !(condition.id.startsWith("legacy-") && (condition.status === "filled" || condition.status === "rejected")
      && orders.some((order) => order.condition_source && !order.condition_id));
  }) ?? [];
  const rows = [
    ...orders.map((order, index) => ({
      key: replayFillId(order), order, index, condition: undefined,
      timestamp: order.timestamp ?? `${order.date}T${order.phase === "open" ? "09:30:00" : "15:00:00"}`,
      phase: order.phase,
    })),
    ...history.map((condition) => ({
      key: condition.id, order: undefined, index: -1, condition,
      timestamp: condition.closed_at ?? condition.submitted_at,
      phase: condition.closed_phase ?? condition.submitted_phase,
    })),
  ];
  if (history.length) rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp)
    || Number(a.phase === "open") - Number(b.phase === "open"));
  if (!rows.length) return <p className="replay-muted">还没有交易记录。</p>;
  return (
    <div className="replay-orders" tabIndex={0} aria-label="交易记录表格">
      <table>
        <thead>
          <tr><th>时间</th><th>阶段</th><th>操作</th><th>结果</th><th>股数</th>
            {showTrigger && <th>触发价</th>}<th>成交价</th>
            <th>佣金</th><th>印花税</th><th>过户费</th><th>备注</th>{onNoteOrder && <th>笔记</th>}</tr>
        </thead>
        <tbody>
          {rows.map(({ key, order, index, condition, timestamp, phase }) => condition ? (
            <tr key={key} className="replay-condition-history">
              <td>{formatReplayTimestamp(timestamp)}</td><td>{phaseNames[phase]}</td>
              <td className="replay-condition-kind">条件{actionNames[condition.side]}</td>
              <td className="replay-muted">{replayConditionStatus[condition.status]}</td>
              <td>{condition.shares === null ? "全部可卖" : formatNumber(condition.shares, 0)}</td>
              {showTrigger && <td>{formatPrice(condition.trigger_price)}</td>}
              <td>—</td><td>—</td><td>—</td><td>—</td><td>{replayConditionDescription(condition)}</td>
              {onNoteOrder && <td />}
            </tr>
          ) : order && (
            <tr key={key}>
              <td>{formatReplayTime(order)}</td><td>{phaseNames[order.phase]}</td>
              <td className={order.condition_source ? "replay-condition-kind" : undefined}>
                {order.condition_source ? `条件${actionNames[order.action]}` : order.settlement ? "结算卖出" : actionNames[order.action]}
              </td>
              <td>{orderStatusNames[order.status]}</td><td>{formatNumber(order.shares, 0)}</td>
              {showTrigger && <td>{formatPrice(order.condition_trigger_price
                ?? conditionById.get(order.condition_id ?? "")?.trigger_price ?? null)}</td>}
              <td>{formatPrice(order.price)}</td><td>{formatNumber(order.commission)}</td>
              <td>{formatNumber(order.stamp_duty)}</td><td>{formatNumber(order.transfer_fee)}</td>
              <td>{[order.condition_kind && order.action !== "skip"
                && replayConditionName(order.condition_kind, order.action, order.condition_direction),
                order.condition_source && replayConditionSource[order.condition_source], order.reason]
                .filter(Boolean).join(" · ") || "—"}</td>
              {onNoteOrder && <td>{order.status === "filled" && <button type="button" className="detail-tool-button"
                onClick={() => onNoteOrder(index)}>记笔记</button>}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function LimitStatus({ session }: { session: ReplaySession }) {
  return session.limits_verified ? null : <p className="replay-muted">本局涨跌停限制未校验。</p>;
}

function ReplayReview({ session }: { session: ReplaySession }) {
  return (
    <>
      <p className="replay-muted">{formatReplayDay(session.start_date)} 开局 · 截止 {formatReplayTime(session)} {phaseNames[session.phase]} · {statusNames[session.status]}</p>
      <ReplayTotals session={session} review />
    </>
  );
}

function ReplayReportStatus({ resource, onRefresh, playing }: {
  resource: ReplayReportResource;
  onRefresh?: () => void;
  playing?: boolean;
}) {
  const { error, current, snapshot, retry } = resource;
  if (current) return null;
  if (playing) return <p className="replay-muted" role="status">自动推进中，暂停后更新分析。</p>;
  if (error) return (
    <div className="replay-error" role="alert">
      <span>{error.message}{snapshot && " 已保留上次分析。"}</span>
      {(!error.stale || onRefresh) && <button type="button" onClick={error.stale ? onRefresh : retry}>
        {error.stale ? "重新读取场次" : "重试"}
      </button>}
    </div>
  );
  return <p className="replay-muted" role="status">{snapshot ? "正在更新分析…" : "正在生成分析报告…"}</p>;
}

function renderReportOrders(orders: ReplayOrder[]) {
  return <ReplayOrders orders={orders} />;
}

function ReplayOrdersDisclosure(props: ComponentProps<typeof ReplayOrders>) {
  return (
    <details className="replay-analysis-disclosure">
      <summary>全部交易记录</summary>
      <ReplayOrders {...props} />
    </details>
  );
}

function ReplayReportDialog({ session, name, onClose, onRefresh, archived = false, sharedReport }: {
  session: ReplaySession;
  name?: string | null;
  onClose: () => void;
  onRefresh?: () => void;
  archived?: boolean;
  sharedReport?: ReplayReportResource;
}) {
  const fetched = useReplayReport(session, !sharedReport);
  const resource = sharedReport ?? fetched;
  return (
    <ReplayDialog title={`${name || session.symbol} · ${session.status === "active" ? "盲测分析" : "盲测分析报告"}`} wide onClose={onClose}>
      <ReplayReview session={session} />
      <LimitStatus session={session} />
      <ReplayReportStatus resource={resource} onRefresh={onRefresh} />
      {resource.snapshot && <Suspense fallback={<p className="replay-muted" role="status">正在加载报告…</p>}>
        <ReplayAnalysis {...resource.snapshot} renderOrders={renderReportOrders} />
      </Suspense>}
      <ReplayOrdersDisclosure orders={session.orders} conditions={session.conditional_orders} />
      {archived && <div className="replay-actions"><button type="button" onClick={onClose}>返回记录</button></div>}
    </ReplayDialog>
  );
}

function ReplaySetup({ name, replay }: { name: string; replay: ReplayController }) {
  const [dateMode, setDateMode] = useState<"random" | "specific">("random");
  const [initialCash, setInitialCash] = useState("100000");
  const [commissionPercent, setCommissionPercent] = useState("0.03");
  const [archived, setArchived] = useState<ReplaySession | null>(null);
  const active = replay.catalog?.active;
  const history = replay.catalog?.history ?? [];
  const busy = Boolean(replay.pending);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const selectedDate = new FormData(event.currentTarget).get("start_date");
    replay.start({
      start_date: dateMode === "random" ? null : String(selectedDate),
      initial_cash: Number(initialCash),
      commission_rate: Number(commissionPercent) / 100,
      active_id: active?.id ?? null,
      revision: active?.revision ?? null,
    });
  };

  if (archived) {
    return <ReplayReportDialog name={name} session={archived} archived onClose={() => setArchived(null)} />;
  }

  return (
    <ReplayDialog title={`${name} · 日线盲测`} onClose={replay.close}>
      <ReplayError replay={replay} />
      {replay.pending === "load" && !replay.catalog ? <p role="status">正在读取盲测记录…</p> : null}
      {!replay.catalog && replay.error && !replay.error.conflict ? <button type="button" onClick={() => replay.open()}>重试</button> : null}
      {replay.catalog ? (
        <>
          {active ? (
            <div className="replay-resume">
              <div><strong>上次进度</strong><p>{formatReplayTime(active)} {phaseNames[active.phase]}</p></div>
              <button className="replay-primary" type="button" disabled={busy || replay.error?.conflict}
                onClick={() => replay.resume(active)}>继续盲测</button>
            </div>
          ) : null}
          <form className="replay-start-form" onSubmit={submit}>
            <h3>{active ? "重新开始" : "开始新局"}</h3>
            {active ? <p className="replay-muted">新局开始后，上次盲测会结算并保存为提前结束。</p> : null}
            <fieldset disabled={busy || replay.error?.conflict}>
              <legend>开始日期</legend>
              <label className="replay-radio"><input type="radio" name="date-mode" checked={dateMode === "random"}
                onChange={() => setDateMode("random")} />随机日期</label>
              <label className="replay-radio"><input type="radio" name="date-mode" checked={dateMode === "specific"}
                onChange={() => setDateMode("specific")} />指定交易日</label>
              {dateMode === "specific" ? (
                <input type="date" name="start_date" aria-label="指定交易日" required />
              ) : null}
            </fieldset>
            <p className="replay-muted">开局先看到起始日前一个交易日的收盘。</p>
            <div className="replay-fields">
              <label>初始资金（元）<input type="number" min="0.01" max="9999999999999.99" step="0.01" required value={initialCash}
                disabled={busy} onChange={(event) => setInitialCash(event.target.value)} /></label>
              <label>佣金率（%）<input type="number" min="0" max="100" step="0.001" required value={commissionPercent}
                disabled={busy} onChange={(event) => setCommissionPercent(event.target.value)} /></label>
            </div>
            <p className="replay-muted">佣金每笔最低 5 元。卖出印花税 0.05%，过户费双向 0.001%。</p>
            <div className="replay-actions">
              <button className="replay-primary" type="submit" disabled={busy || replay.error?.conflict}>
                {replay.pending === "start" ? "正在开局…" : active ? "确认重新开始" : "开始盲测"}
              </button>
            </div>
          </form>
          {history.length > 0 ? (
            <section className="replay-history" aria-label="该标的历史记录">
              <h3>历史记录</h3>
              <ul>
                {history.map((round) => (
                  <li key={round.id}>
                    <span>{round.start_date} <span className="replay-muted">{statusNames[round.status]}</span></span>
                    <span className={round.pnl > 0 ? "replay-gain" : round.pnl < 0 ? "replay-loss" : undefined}>
                      {formatChange(round.return_percent, "%")}
                    </span>
                    <button type="button" disabled={busy} onClick={() => setArchived(round)}>查看复盘</button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      ) : null}
    </ReplayDialog>
  );
}

function ReplayOrderForm({ replay, session, presets, visible, onEditPresets }: {
  replay: ReplayController;
  session: ReplaySession;
  presets: number[];
  visible: boolean;
  onEditPresets: () => void;
}) {
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [conditional, setConditional] = useState(false);
  const [shares, setShares] = useState("");
  const [selectedPreset, setSelectedPreset] = useState<number | null>(null);
  const [preview, setPreview] = useState<ReplayOrderQuantities | null>(null);
  const [previewError, setPreviewError] = useState(false);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const sharesId = useId();
  const conditionFieldsId = useId();
  const { symbol, id, revision, phase } = session;
  const { period, canDecide } = replay;
  const busy = Boolean(replay.pending || replay.error?.conflict);
  const canSetCondition = phase !== "ready" && !session.awaiting_deadline;
  const blocked = busy || (conditional ? !canSetCondition : !canDecide);
  const canPreview = visible && (conditional ? canSetCondition : canDecide);
  const currentManualOrders = canDecide ? session.orders.filter((order) => {
    if (order.action === "skip" || order.settlement || order.condition_source || order.phase !== phase) return false;
    const timestamp = order.timestamp ?? `${order.date}T${phase === "open" ? "09:30:00" : "15:00:00"}`;
    return session.timestamp ? timestamp === session.timestamp : order.date === session.date;
  }) : [];
  const lastOrder = currentManualOrders.at(-1);
  const lastFill = currentManualOrders.reduce<ReplayOrder | undefined>(
    (fill, order) => order.status === "filled" ? order : fill, undefined,
  );

  useEffect(() => {
    if (!canPreview) return;
    const request = new AbortController();
    setPreview(null);
    setPreviewError(false);
    fetchReplayOrderQuantities(symbol, id, revision, presets, request.signal, period, conditional).then((result) => {
      if (!request.signal.aborted) setPreview(result);
    }).catch(() => {
      if (!request.signal.aborted) setPreviewError(true);
    });
    return () => request.abort();
  }, [symbol, id, revision, period, canPreview, conditional, presets, previewAttempt]);

  const clearQuantity = () => {
    setShares("");
    setSelectedPreset(null);
  };
  const changeSide = (nextSide: typeof side) => {
    if (side === nextSide) return;
    setSide(nextSide);
    clearQuantity();
  };
  const directionButtons = (
    <div className="replay-advance-buttons replay-trade-buttons" aria-label="买卖操作" role="group">
      <button type="button" aria-pressed={side === "buy"} disabled={busy || phase === "ready"}
        onClick={() => changeSide("buy")}>买入</button>
      <button type="button" aria-pressed={side === "sell"} disabled={busy || phase === "ready"}
        onClick={() => changeSide("sell")}>卖出</button>
      <button type="button" aria-expanded={conditional} aria-controls={conditional ? conditionFieldsId : undefined}
        disabled={busy || !canSetCondition} title="条件买卖" onClick={() => setConditional(!conditional)}>条件</button>
    </div>
  );
  const amount = Number(shares);
  const validAmount = Number.isSafeInteger(amount) && amount > 0;
  const sellLimit = conditional ? session.shares : session.sellable_shares;
  const maximum = side === "buy" ? preview?.max_buy : sellLimit;
  const sellingRemainder = side === "sell" && amount === sellLimit;
  const invalidLot = validAmount && preview && !sellingRemainder && (amount < preview.minimum
    || (amount - preview.minimum) % preview.increment !== 0);
  let quantityError: string | null = null;
  if (shares && !validAmount) quantityError = "请输入正整数股数。";
  else if ((!conditional || side === "sell") && maximum !== undefined && amount > maximum) {
    quantityError = `当前最多可${side === "buy" ? "买" : "卖"} ${formatNumber(maximum, 0)} 股。`;
  } else if (invalidLot) quantityError = `申报从 ${preview.minimum} 股起，每档 ${preview.increment} 股。`;

  const stepDisabled = blocked || !preview || maximum === undefined;
  const quantityHint = conditional
    ? side === "buy" ? "快捷比例按当前报价填入固定股数。" : "快捷比例按当前持仓填入固定股数。"
    : side === "buy" ? "快捷比例按扣费后总资产计算目标仓位。" : "快捷比例按可卖股数计算。";
  const stepAmount = (direction: -1 | 1) => {
    if (stepDisabled) return;
    const next = stepReplayOrderQuantity(validAmount ? amount : 0, direction, preview.minimum, preview.increment, maximum);
    setShares(next > 0 ? String(next) : "");
    setSelectedPreset(null);
  };
  const canSubmit = !blocked && validAmount && !quantityError
    && (!conditional || side === "buy" || session.shares > 0);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit) return;
    if (conditional) {
      const condition = readReplayCondition(new FormData(event.currentTarget), side, amount, session.price);
      replay.updateCondition({ action: "set_condition", condition }, () => {
        clearQuantity();
        setConditional(false);
      });
      return;
    }
    replay.decide(side === "buy" ? { action: "buy", shares: amount } : { action: "sell", shares: amount }, (result) => {
      if (result.orders.at(-1)?.status === "filled") clearQuantity();
    });
  };
  const undoTrade = () => {
    if (!lastFill || lastFill.action === "skip") return;
    const { action, shares } = lastFill;
    replay.decide({ action: "undo_trade" }, () => {
      setSide(action);
      setShares(String(shares));
      setSelectedPreset(null);
    });
  };

  return (
    <form className="replay-order-workspace" onSubmit={submit}>
      <div className="replay-order-form" data-side={side} onFocus={replay.pause} onKeyDown={(event) => {
        if (event.code === "Space" && event.target instanceof HTMLButtonElement) event.stopPropagation();
      }}>
        {directionButtons}
        {conditional && <ReplayConditionFields id={conditionFieldsId} side={side} currentPrice={session.price}
          disabled={blocked}
          canUseToday={phase !== "close" || Boolean(session.timestamp && session.timestamp.slice(11, 16) !== "15:00")} />}
        {phase === "ready" ? (
          <p className="replay-muted" role="status">点「推进」或按空格，到首个交易日开盘后可下单。</p>
        ) : (
          <>
            <div className="replay-order-quantity">
              <label htmlFor={sharesId}>{side === "buy" ? "买入股数" : "卖出股数"}</label>
              <div className="replay-order-stepper">
                <input id={sharesId} type="number" inputMode="numeric" min="1" step="1" value={shares}
                  disabled={blocked} aria-invalid={Boolean(quantityError)}
                  aria-describedby={quantityError ? `${sharesId}-error` : `${sharesId}-hint`}
                  onChange={(event) => { setShares(event.target.value); setSelectedPreset(null); }}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                    event.preventDefault();
                    stepAmount(event.key === "ArrowUp" ? 1 : -1);
                  }} />
                <button type="button" aria-label="减少股数" disabled={stepDisabled || !validAmount} onClick={() => stepAmount(-1)}>−</button>
                <button type="button" aria-label="增加股数" disabled={stepDisabled || amount >= (maximum ?? 0)} onClick={() => stepAmount(1)}>+</button>
              </div>
            </div>
            <div className="replay-order-shortcuts">
              <div className="replay-order-percentages" role="group" aria-label="快捷仓位">
                {presets.map((percent) => {
                  const quantity = preview?.quantities.find((entry) => entry.percent === percent)?.[side];
                  return (
                    <button type="button" key={percent} disabled={blocked || !quantity}
                      aria-pressed={selectedPreset === percent && quantity === amount}
                      title={quantity === undefined ? undefined : quantity > 0 ? `${formatNumber(quantity, 0)} 股` : "该比例没有可申报股数"}
                      onClick={() => { if (quantity) { setShares(String(quantity)); setSelectedPreset(percent); } }}>
                      {percent}%
                    </button>
                  );
                })}
              </div>
              <button className="replay-order-shortcuts-settings" type="button" aria-label="快捷仓位设置" title="快捷仓位设置"
                aria-haspopup="dialog" disabled={blocked} onClick={onEditPresets}>⚙︎</button>
            </div>
            <div className="replay-button-group">
              <button type="button" disabled={blocked || !shares} onClick={clearQuantity}>清空</button>
              <button className="replay-primary" type="submit" disabled={!canSubmit}>
                {conditional
                  ? `挂条件${side === "buy" ? "买单" : "卖单"}`
                  : `确认${actionNames[side]}`}
              </button>
            </div>
            {lastOrder && <div className="replay-order-result">
              <div className="replay-condition-header">
                <strong role="status">{actionNames[lastOrder.action]} · {orderStatusNames[lastOrder.status]}
                  {lastOrder.status === "filled" && ` ${formatNumber(lastOrder.shares, 0)} 股 · ${formatPrice(lastOrder.price)}`}
                </strong>
                {lastFill && <button type="button" disabled={busy || !canDecide} onClick={undoTrade}
                  title="在当前判断点撤回最近一笔手动成交，恢复股数和费用">撤回上一笔</button>}
              </div>
              {lastOrder.reason && <span>{lastOrder.reason}</span>}
            </div>}
            <p id={`${sharesId}-hint`} className="replay-muted replay-order-hints">
              {!conditional && !canDecide ? `推进到下一个${DETAIL_PERIOD_LABELS[period]}开盘或收盘后可立即买卖。`
                : <>{quantityHint}{!session.limits_verified && " 涨跌停未校验。"}</>}
            </p>
            {quantityError ? <p id={`${sharesId}-error`} className="replay-order-quantity-error">{quantityError}</p> : null}
            {previewError ? <p className="replay-order-preview-error" role="status">快捷仓位加载失败 <button type="button" disabled={blocked}
              onClick={() => setPreviewAttempt((attempt) => attempt + 1)}>重试</button></p> : null}
            {side === "sell" && (conditional ? !session.shares : !session.sellable_shares) && (
              <p className="replay-muted">{conditional ? "买入后可挂条件卖单。" : "当前没有可卖股份。当天买入的股份下一交易日可卖。"}</p>
            )}
          </>
        )}
      </div>
    </form>
  );
}

function secondsUntil(deadlineMs?: number) {
  return deadlineMs === undefined ? 0 : Math.max(0, (deadlineMs - performance.now()) / 1000);
}

function formatRemainingSeconds(seconds: number) {
  const rounded = Math.ceil(seconds * 10) / 10;
  if (rounded >= 60) {
    const minutes = Math.floor(rounded / 60);
    return `${minutes} 分 ${Number((rounded % 60).toFixed(1))} 秒`;
  }
  return `${Number(rounded.toFixed(1))} 秒`;
}

function ReplayPlaybackStatus({ period, deadlineMs }: { period: string; deadlineMs?: number }) {
  const [seconds, setSeconds] = useState(() => secondsUntil(deadlineMs));
  useEffect(() => {
    const update = () => setSeconds(secondsUntil(deadlineMs));
    update();
    if (deadlineMs === undefined) return;
    const timer = window.setInterval(update, 100);
    return () => window.clearInterval(timer);
  }, [deadlineMs]);

  return <p className="replay-muted replay-playback-status">{period}自动推进 · {seconds > 0 ? `${formatRemainingSeconds(seconds)}后到下一判断点` : "正在推进"}</p>;
}

function formatPlaybackSeconds(seconds: number) {
  return Number(seconds.toFixed(3)).toString();
}

function ReplayPlayback({ replay, session }: { replay: ReplayController; session: ReplaySession }) {
  const [settingsAnchor, setSettingsAnchor] = useState<HTMLButtonElement | null>(null);
  const [draftSteps, setDraftSteps] = useState(String(replay.settings.steps));
  const [draftSeconds, setDraftSeconds] = useState(String(replay.settings.seconds));
  const settingsId = useId();
  const closeSettings = useCallback(() => setSettingsAnchor(null), []);
  const blocked = Boolean(replay.pending || replay.error?.conflict);
  const period = DETAIL_PERIOD_LABELS[replay.period];
  const timing = replay.playbackTiming;
  const openSettings = (button: HTMLButtonElement) => {
    setDraftSteps(String(replay.settings.steps));
    setDraftSeconds(String(replay.settings.seconds));
    setSettingsAnchor(button);
  };
  const commitSteps = () => {
    const value = Number(draftSteps);
    if (Number.isSafeInteger(value) && value >= 1) replay.setSteps(value);
    else setDraftSteps(String(replay.settings.steps));
  };
  const commitSeconds = () => {
    const value = Number(draftSeconds);
    if (Number.isFinite(value) && value >= 0.1) replay.setSeconds(value);
    else setDraftSeconds(String(replay.settings.seconds));
  };

  return (
    <section className="replay-playback" aria-label="行情推进" onKeyDown={(event) => {
      if (event.code === "Space" && event.target instanceof Element &&
          (event.target instanceof HTMLButtonElement || event.target.closest("[role='group']"))) {
        event.stopPropagation();
      }
    }}>
      <div className="replay-advance-buttons">
        <button className="detail-tool-button replay-primary" type="button" disabled={blocked} onClick={replay.advance}
          title="空格" aria-keyshortcuts="Space">推进 · {period}</button>
        <button className="detail-tool-button" type="button" aria-pressed={replay.playing} disabled={blocked && !replay.playing}
          title={replay.playing ? `暂停 · ${period}` : `自动推进 · ${period}，每 ${formatPlaybackSeconds(replay.settings.seconds)} 秒`}
          onClick={replay.togglePlay}>{replay.playing ? "暂停" : "自动"}</button>
        <button type="button" className="detail-tool-button replay-playback-gear" aria-label="推进设置" title="推进设置"
          aria-expanded={Boolean(settingsAnchor)} aria-controls={settingsAnchor ? settingsId : undefined}
          onClick={(event) => settingsAnchor ? setSettingsAnchor(null) : openSettings(event.currentTarget)}>⚙︎</button>
      </div>
      {settingsAnchor ? <DrawingPickerPopover anchor={settingsAnchor} id={settingsId} label="推进设置" onDismiss={closeSettings}>
        <div className="replay-playback-settings">
          <label>步幅 <input type="number" inputMode="numeric" min="1" step="1" value={draftSteps}
            onChange={(event) => setDraftSteps(event.target.value)} onBlur={commitSteps}
            onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} /></label>
          <label>速度 <input type="number" inputMode="decimal" min="0.1" step="0.1" value={draftSeconds}
            onChange={(event) => setDraftSeconds(event.target.value)} onBlur={commitSeconds}
            onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} /></label>
        </div>
      </DrawingPickerPopover> : null}
      <div className="replay-progress" aria-hidden="true">
        {replay.playing && !replay.pending && timing && timing.durationMs > 0 ? (
          <span key={`${session.revision}-${replay.period}-${replay.settings.seconds}`}
            style={{ animationDuration: `${timing.durationMs}ms` }} />
        ) : null}
      </div>
      {replay.playing ? <ReplayPlaybackStatus period={period}
        deadlineMs={replay.pending ? undefined : timing?.deadlineMs} /> : null}
    </section>
  );
}

export type ReplaySessionDialog = "orders" | "finish" | "presets" | "report";

export function ReplayRewindButton({ replay }: { replay: ReplayController }) {
  const { session, pending, error, rewindDay } = replay;
  if (session?.status !== "active") return null;
  const hint = session.phase === "ready" ? "已在本局起点"
    : session.can_rewind_day ? "回到上一交易日收盘，隐藏当天 K 线并撤回当天模拟操作"
      : "上一交易日缺少条件单快照，推进到下一交易日后可回退";
  return <button className="detail-tool-button" type="button" title={hint}
    disabled={Boolean(pending || error?.conflict || !session.can_rewind_day)} onClick={rewindDay}>
    {pending === "rewind" ? "回退中…" : "回退"}
  </button>;
}

export function ReplayHeaderPlayback({ replay, onFinish }: { replay: ReplayController; onFinish: () => void }) {
  const { session } = replay;
  if (session?.status !== "active") return null;
  if (!session.awaiting_deadline) return <ReplayPlayback key={session.id} replay={replay} session={session} />;

  const blocked = Boolean(replay.pending || replay.error?.conflict);
  return (
    <div className="replay-deadline-actions" role="group" aria-label="盲测到期操作" onKeyDown={(event) => {
      if (event.code === "Space") event.stopPropagation();
    }}>
      <button className="detail-tool-button replay-primary" type="button" disabled={blocked} onClick={replay.extend}>
        {replay.pending === "extend" ? "正在延长…" : "延长 1 个月"}
      </button>
      <button className="detail-tool-button" type="button" disabled={blocked} onClick={onFinish}>结束并结算</button>
    </div>
  );
}

type ReplaySessionDialogProps = {
  dialog: ReplaySessionDialog | null;
  onDialogChange: (dialog: ReplaySessionDialog | null) => void;
};

function ReplaySessionPanel({ replay, session, name, dialog, onDialogChange: setDialog, onNoteOrder, statisticsVisible }: ReplaySessionDialogProps & {
  replay: ReplayController;
  session: ReplaySession;
  name?: string | null;
  onNoteOrder?: (index: number) => void;
  statisticsVisible: boolean;
}) {
  const independent = Boolean(session.test_period);
  const [presets, setPresets] = useState(() => readReplayOrderPresets(independent));
  const [drawerOpen, setDrawerOpen] = useState(independent && session.phase === "ready");
  const completed = session.status !== "active";
  const busy = Boolean(replay.pending);
  const conditions = session.conditional_orders ?? [];
  const reportNeeded = statisticsVisible || dialog === "orders" || dialog === "report";
  const report = useReplayReport(session, reportNeeded && !replay.playing && !busy);
  const refreshFromDialog = () => { setDialog(null); replay.refresh(); };

  return (
    <div className={`replay-panel${completed ? "" : " replay-panel--active"}`} data-wheel-scope="local" aria-busy={busy}
      onKeyDown={(event) => {
        if (event.code === "Space" && event.target instanceof HTMLButtonElement) event.stopPropagation();
      }}>
      <div className="replay-panel-content">
        <ReplayError replay={replay} />
        {completed ? (
          <section aria-label="盲测结果">
            <h2>盲测结束</h2>
            <ReplayReview session={session} />
          </section>
        ) : (
          <>
            <ReplayTotals session={session} />
            {session.phase === "ready" ? <LimitStatus session={session} /> : null}
          </>
        )}
        {statisticsVisible && <>
          <ReplayReportStatus resource={report} onRefresh={replay.refresh} playing={replay.playing} />
          {report.snapshot && <Suspense fallback={<p className="replay-muted" role="status">正在加载统计…</p>}>
            <ReplayAnalysisOverview {...report.snapshot} compact renderOrders={renderReportOrders} onInspectTrades={replay.pause} />
          </Suspense>}
        </>}
        {completed && (
          <div className="replay-report-footer">
            <LimitStatus session={session} />
            <button className="replay-primary" type="button" aria-haspopup="dialog"
              onClick={() => setDialog("report")}>查看分析报告</button>
          </div>
        )}
      </div>
      {!completed && (
        <ReplayTradeDrawer open={drawerOpen} onToggle={() => {
          if (!drawerOpen) replay.pause();
          setDrawerOpen(!drawerOpen);
        }}>
          <ReplayOrderForm key={`${session.id}-${session.timestamp ?? session.date}-${session.phase}`} replay={replay} session={session} presets={presets}
            onEditPresets={() => { replay.pause(); setDialog("presets"); }} visible={drawerOpen} />
          <ReplayConditionQueue conditions={conditions} disabled={busy || Boolean(replay.error?.conflict)}
            onCancel={(condition_id) => replay.updateCondition({ action: "cancel_condition", condition_id })} />
        </ReplayTradeDrawer>
      )}
      {dialog === "orders" ? (
        <ReplayDialog title="交易记录" wide onClose={() => setDialog(null)}>
          <div className="replay-trade-history">
            <ReplayReportStatus resource={report} onRefresh={refreshFromDialog} />
            {report.snapshot && <Suspense fallback={<p className="replay-muted" role="status">正在加载逐轮交易…</p>}>
              <ReplayRoundTable {...report.snapshot} renderOrders={renderReportOrders} />
            </Suspense>}
            <ReplayOrdersDisclosure orders={session.orders} conditions={conditions} onNoteOrder={completed ? onNoteOrder : undefined} />
          </div>
        </ReplayDialog>
      ) : null}
      {dialog === "report" && <ReplayReportDialog session={session} name={name} onClose={() => setDialog(null)}
        onRefresh={refreshFromDialog} sharedReport={report} />}
      {dialog === "presets" ? (
        <ReplayDialog title="快捷仓位设置" onClose={() => setDialog(null)}>
          <ReplayOrderPresetSettings values={presets} onCancel={() => setDialog(null)} onSave={(values) => {
            writeReplayOrderPresets(values, independent);
            setPresets(values);
            setDialog(null);
          }} />
        </ReplayDialog>
      ) : null}
      {dialog === "finish" ? (
        <ReplayDialog title="结束本局盲测" onClose={() => setDialog(null)}>
          <p>按 {formatReplayTime(session)} {phaseNames[session.phase]}的可见价格
            {session.sell_on_finish ? "结算" : "估值"}，并保存这次盲测结果。</p>
          {session.sell_on_finish && session.sellable_shares > 0 && <p>
            将卖出 {formatNumber(session.sellable_shares, 0)} 股，并计入交易费用。
          </p>}
          {session.sell_on_finish && session.shares > session.sellable_shares && <p>
            当天买入的 {formatNumber(session.shares - session.sellable_shares, 0)} 股按结算价估值。
          </p>}
          <div className="replay-actions">
            <button type="button" onClick={() => setDialog(null)}>继续盲测</button>
            <button className="replay-primary" type="button"
              onClick={() => { setDialog(null); replay.finish(() => setDialog("report")); }}>结束并复盘</button>
          </div>
        </ReplayDialog>
      ) : null}
    </div>
  );
}

export function ReplayControls({ replay, name, dialog, onDialogChange, entryOnly = false, onSessionEnter, onDismiss, onNoteOrder,
  statisticsVisible = true }: ReplaySessionDialogProps & {
  replay: ReplayController;
  name?: string | null;
  entryOnly?: boolean;
  onSessionEnter?: () => void;
  onDismiss?: () => void;
  onNoteOrder?: (index: number) => void;
  statisticsVisible?: boolean;
}) {
  useEffect(() => {
    if (entryOnly && replay.session) onSessionEnter?.();
  }, [entryOnly, onSessionEnter, replay.session]);
  useEffect(() => {
    if (entryOnly && !replay.session && !replay.modalOpen && !replay.pending) onDismiss?.();
  }, [entryOnly, onDismiss, replay.modalOpen, replay.pending, replay.session]);
  if (entryOnly && replay.session) return null;
  if (replay.session) return <ReplaySessionPanel key={replay.session.id} replay={replay} session={replay.session} name={name}
    dialog={dialog} onDialogChange={onDialogChange} onNoteOrder={onNoteOrder} statisticsVisible={statisticsVisible} />;
  const stock = name && name !== replay.symbol ? `${name} ${replay.symbol}` : replay.symbol;
  return (
    <div className="replay-launcher">
      {!replay.modalOpen ? <button type="button" className="replay-primary" onClick={() => replay.open()}>打开盲测设置</button> : null}
      {replay.modalOpen ? <ReplaySetup name={stock} replay={replay} /> : null}
    </div>
  );
}
