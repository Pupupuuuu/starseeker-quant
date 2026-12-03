import type { ReplayOrder, ReplayPeriod } from "../../app/replayApi";
import { INTRADAY_SESSION_OPENINGS } from "../detail/intradayTimeScale.ts";

export type ReplayProfitMode = "fifo" | "average";

export type ReplayTradeFill = ReplayOrder & { action: "buy" | "sell" };

export type ReplayTradeMark = { id: string; date: string } & (
  | { kind: "B"; buy: ReplayTradeFill; sell?: never }
  | { kind: "S"; buy?: never; sell: ReplayTradeFill }
  | { kind: "T"; buy: ReplayTradeFill; sell: ReplayTradeFill }
);

export type ReplayProfitRow = {
  id: string;
  saleId: string;
  buyId?: string;
  startDate: string;
  startPrice: number;
  endDate: string;
  sellPhase: ReplayOrder["phase"];
  shares: number;
  pnl: number;
  buyPrice: number;
  sellPrice: number;
};

export type ReplayProfit = {
  bySellId: Map<string, ReplayProfitRow[]>;
  byBuyId: Map<string, ReplayProfitRow[]>;
  remainingShares: number;
  remainingCost: number | null;
  unrealized: number;
  realized: number;
  total: number;
  roundRealized: number;
  roundTotal: number;
  breakEven: number | null;
};

export type ReplayPosition = {
  remainingShares: number;
  remainingCost: number | null;
  unrealized: number;
};

export function replayFillId({ id, date, phase, timestamp, settlement, condition_source }: Pick<
  ReplayOrder, "id" | "date" | "phase" | "timestamp" | "settlement" | "condition_source"
>): string {
  const kind = condition_source ? `condition-${phase}` : settlement ? "settlement" : phase;
  return id ?? `${timestamp ?? date}-${kind}`;
}

export function replayOrderChartDate(order: ReplayOrder, period: ReplayPeriod): string {
  const { date, phase, timestamp, chart_dates } = order;
  if (period === "daily") return date;
  const mappedDate = chart_dates?.[period];
  if (mappedDate) return mappedDate;
  if (timestamp || period === "weekly" || period === "monthly") return date;
  const time = phase === "close" ? "15:00" : period === "1min" ? "09:31" : INTRADAY_SESSION_OPENINGS[period].morning;
  return `${date}T${time}:00`;
}

export function placeCalendarTrades(
  orders: ReplayOrder[], period: "weekly" | "monthly",
  bars: readonly { date: string; bucket_first_date?: string }[], opening?: string,
): ReplayOrder[] {
  return orders.map((order) => {
    const date = order.date === opening ? opening : bars.find((bar) =>
      bar.bucket_first_date && order.date >= bar.bucket_first_date && order.date <= bar.date)?.date;
    return date ? { ...order, chart_dates: { ...order.chart_dates, [period]: date } } : order;
  });
}

function isTradeFill(order: ReplayOrder): order is ReplayTradeFill {
  return order.status === "filled" && (order.action === "buy" || order.action === "sell") && order.shares > 0;
}

export function buildReplayTradeMarks(orders: ReplayOrder[], period: ReplayPeriod = "daily"): ReplayTradeMark[] {
  const tradingDays = new Map<string, ReplayTradeFill[]>();
  for (const order of orders) {
    if (!isTradeFill(order)) continue;
    const date = replayOrderChartDate(order, period);
    if (period !== "daily" && date === order.date && !order.chart_dates?.[period]) continue;
    const fills = tradingDays.get(date);
    if (fills) fills.push(order);
    else tradingDays.set(date, [order]);
  }

  const marks: ReplayTradeMark[] = [];
  for (const [date, fills] of tradingDays) {
    const buy = fills.find((fill) => fill.action === "buy");
    const sell = fills.find((fill) => fill.action === "sell");
    if (fills.length === 2 && buy && sell) {
      marks.push({ id: `${date}-T`, date, kind: "T", buy, sell });
      continue;
    }
    for (const fill of fills) {
      const id = replayFillId(fill);
      marks.push(fill.action === "buy" ? { id, date, kind: "B", buy: fill } : { id, date, kind: "S", sell: fill });
    }
  }
  return marks;
}

const toCents = (amount: number) => BigInt(Math.round(amount * 100));
const toYuan = (amount: bigint) => Number(amount) / 100;

function orderFees(order: ReplayTradeFill): bigint {
  return toCents(order.commission) + toCents(order.stamp_duty) + toCents(order.transfer_fee);
}

function prorate(amount: bigint, shares: bigint, totalShares: bigint): bigint {
  return (amount * shares + totalShares / 2n) / totalShares;
}

type BuyLot = { id: string; date: string; chartDate: string; buyPrice: number; originalShares: bigint; remainingShares: bigint; cost: bigint };
type FifoInventory = { lots: BuyLot[]; first: number };
type SaleMatch = { buyId?: string; startDate: string; startPrice: number; shares: bigint; cost: bigint; buyPrice: number };

function matchFifoSale(inventory: FifoInventory, order: ReplayTradeFill): SaleMatch[] {
  let unmatched = BigInt(order.shares);
  const matches: SaleMatch[] = [];
  while (unmatched > 0n) {
    const lot = inventory.lots[inventory.first];
    if (!lot || lot.date >= order.date) throw new Error("盲测成交记录中的卖出股数超过可卖持仓。");

    const shares = unmatched < lot.remainingShares ? unmatched : lot.remainingShares;
    const previouslySold = lot.originalShares - lot.remainingShares;
    const cost = prorate(lot.cost, previouslySold + shares, lot.originalShares)
      - prorate(lot.cost, previouslySold, lot.originalShares);
    matches.push({ buyId: lot.id, startDate: lot.chartDate, startPrice: lot.buyPrice, shares, cost, buyPrice: lot.buyPrice });
    lot.remainingShares -= shares;
    unmatched -= shares;
    if (lot.remainingShares === 0n) inventory.first += 1;
  }
  return matches;
}

export function calculateReplayProfit(orders: ReplayOrder[], mode: ReplayProfitMode, markPrice: number, period: ReplayPeriod = "daily"): ReplayProfit {
  const bySellId = new Map<string, ReplayProfitRow[]>();
  const byBuyId = new Map<string, ReplayProfitRow[]>();
  const inventory: FifoInventory = { lots: [], first: 0 };
  let remainingShares = 0n;
  let remainingCost = 0n;
  let realized = 0n;
  let roundRealized = 0n;
  let roundStartDate = "";
  let roundStartPrice = 0;

  // 场次订单按实际执行顺序返回，开盘成交先于同日收盘成交。
  for (const order of orders) {
    if (!isTradeFill(order)) continue;
    const shares = BigInt(order.shares);
    const price = toCents(order.price);
    const fees = orderFees(order);
    if (order.action === "buy") {
      if (remainingShares === 0n) {
        roundStartDate = replayOrderChartDate(order, period);
        roundStartPrice = order.price;
        roundRealized = 0n;
      }
      const cost = price * shares + fees;
      remainingShares += shares;
      remainingCost += cost;
      if (mode === "fifo") {
        inventory.lots.push({
          id: replayFillId(order), date: order.date, chartDate: replayOrderChartDate(order, period), buyPrice: order.price,
          originalShares: shares, remainingShares: shares, cost,
        });
      }
      continue;
    }

    if (shares > remainingShares) throw new Error("盲测成交记录中的卖出股数超过持仓。");
    const matches: SaleMatch[] = mode === "fifo" ? matchFifoSale(inventory, order) : [{
      startDate: roundStartDate,
      startPrice: roundStartPrice,
      shares,
      cost: prorate(remainingCost, shares, remainingShares),
      buyPrice: toYuan(remainingCost) / Number(remainingShares),
    }];
    const saleId = replayFillId(order);
    let allocatedShares = 0n;
    let allocatedFees = 0n;
    const rows = matches.map((match, index): ReplayProfitRow => {
      allocatedShares += match.shares;
      // 按累计比例分摊，最后一批恰好扣完该笔卖单的费用。
      const totalAllocatedFees = prorate(fees, allocatedShares, shares);
      const pnl = price * match.shares - (totalAllocatedFees - allocatedFees) - match.cost;
      allocatedFees = totalAllocatedFees;
      remainingShares -= match.shares;
      remainingCost -= match.cost;
      realized += pnl;
      roundRealized += pnl;
      const row: ReplayProfitRow = {
        id: `${saleId}-${index}`,
        saleId,
        buyId: match.buyId,
        startDate: match.startDate,
        startPrice: match.startPrice,
        endDate: replayOrderChartDate(order, period),
        sellPhase: order.phase,
        shares: Number(match.shares),
        pnl: toYuan(pnl),
        buyPrice: match.buyPrice,
        sellPrice: order.price,
      };
      if (row.buyId) {
        const buyRows = byBuyId.get(row.buyId);
        if (buyRows) buyRows.push(row);
        else byBuyId.set(row.buyId, [row]);
      }
      return row;
    });
    bySellId.set(saleId, rows);
  }

  const heldShares = Number(remainingShares);
  const unrealized = toCents(markPrice) * remainingShares - remainingCost;
  return {
    bySellId,
    byBuyId,
    remainingShares: heldShares,
    remainingCost: heldShares ? toYuan(remainingCost) / heldShares : null,
    unrealized: toYuan(unrealized),
    realized: toYuan(realized),
    total: toYuan(realized + unrealized),
    roundRealized: toYuan(roundRealized),
    roundTotal: toYuan(roundRealized + unrealized),
    breakEven: heldShares ? toYuan(remainingCost - roundRealized) / heldShares : null,
  };
}

/**
 * 只供持仓摘要使用的轻量版本，不分配盈亏明细和成交映射。
 * 交易记录很多时，推进中的每次重绘只需要剩余持仓成本和浮盈亏。
 */
export function calculateReplayPosition(orders: ReplayOrder[], markPrice: number): ReplayPosition {
  let shares = 0n;
  let cost = 0n;
  for (const order of orders) {
    if (!isTradeFill(order)) continue;
    const quantity = BigInt(order.shares);
    if (order.action === "buy") {
      shares += quantity;
      cost += toCents(order.price) * quantity + orderFees(order);
      continue;
    }
    if (quantity > shares) throw new Error("盲测成交记录中的卖出股数超过持仓。");
    cost -= prorate(cost, quantity, shares);
    shares -= quantity;
  }
  const remainingShares = Number(shares);
  return {
    remainingShares,
    remainingCost: remainingShares ? toYuan(cost) / remainingShares : null,
    unrealized: toYuan(toCents(markPrice) * shares - cost),
  };
}
