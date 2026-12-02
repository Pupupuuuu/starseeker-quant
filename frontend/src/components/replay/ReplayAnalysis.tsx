import { Fragment, useState, type ReactNode } from "react";
import { formatChange, formatNumber } from "../../app/marketFormat";
import type { ReplayOrder, ReplayReport, ReplaySession } from "../../app/replayApi";
import ReplayAnalysisChart, { formatReportTime } from "./ReplayAnalysisChart";
import "../../styles/replay-analysis.css";

function tone(value: number | null) {
  if (value === null) return undefined;
  return value > 0 ? "replay-gain" : value < 0 ? "replay-loss" : undefined;
}

export function ReplayRoundTable({ report, session, renderOrders }: {
  report: ReplayReport;
  session: ReplaySession;
  renderOrders: (orders: ReplayOrder[]) => ReactNode;
}) {
  const [expanded, setExpanded] = useState<number | null>(null);
  const { orders } = session;
  const active = session.status === "active";
  const numberedDays = Boolean(session.test_period && !session.identity && !session.show_real_dates);
  const rounds = report.open_round ? [...report.rounds, report.open_round] : report.rounds;
  const best = report.rounds.reduce((value, round) => Math.max(value, round.pnl), 0);
  const worst = report.rounds.reduce((value, round) => Math.min(value, round.pnl), 0);
  return (
    <section className="replay-analysis-rounds">
      <h3>逐轮交易</h3>
      <p className="replay-muted">从首次买入到清仓算一轮。胜率为盈利轮数 ÷ 已完成轮数，盈亏为零也计入分母。</p>
      {(best > 0 || worst < 0) && <div className="replay-analysis-round-extremes">
        {best > 0 && <span>单轮最高盈利 <strong className="replay-gain">{formatChange(best, " 元")}</strong></span>}
        {worst < 0 && <span>单轮最大亏损 <strong className="replay-loss">{formatChange(worst, " 元")}</strong></span>}
      </div>}
      {rounds.length === 0 ? <p className="replay-muted">本局没有成交。</p> : (
        <div className="replay-orders" tabIndex={0} aria-label="逐轮交易表格">
          <table>
            <thead>
              <tr><th>轮次</th><th>首次买入</th><th>清仓时间</th><th>持有（{numberedDays ? "交易日" : "日历天"}）</th><th>费用</th><th>净盈亏</th>
                <th title="本轮净盈亏 ÷ 本轮累计买入成本（含买入费用）">本轮收益率</th>
                <th title="从首次买入到清仓或估值时点的标的价格涨跌幅">同期标的</th><th>成交明细</th></tr>
            </thead>
            <tbody>
              {rounds.map((round, index) => (
                <Fragment key={round.order_indices[0]}>
                  <tr>
                    <td>{round.remaining_shares ? (active ? "进行中" : "尚未清仓") : `第 ${index + 1} 轮`}</td>
                    <td>{formatReportTime(round.start)}</td>
                    <td>{round.remaining_shares ? "—" : formatReportTime(round.end)}</td>
                    <td>{round.calendar_days}</td>
                    <td>{formatNumber(round.fees)} 元</td>
                    <td className={tone(round.pnl)}>{formatChange(round.pnl, " 元")}</td>
                    <td className={tone(round.pnl)}>{formatChange(round.return_percent ?? null, "%")}</td>
                    <td className={tone(round.market_return ?? null)}>{formatChange(round.market_return ?? null, "%")}</td>
                    <td><button type="button" aria-expanded={expanded === index}
                      onClick={() => setExpanded(expanded === index ? null : index)}>
                      {expanded === index ? "收起" : `${round.order_indices.length} 笔`}
                    </button></td>
                  </tr>
                  {expanded === index && <tr><td colSpan={9}>
                    {renderOrders(round.order_indices.map((orderIndex) => orders[orderIndex]).filter(Boolean))}
                  </td></tr>}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {report.open_round && <p className="replay-muted">尚未清仓的一轮按{active ? "当前价" : "结束价"}估值，净盈亏包含已卖出和仍持有部分。</p>}
    </section>
  );
}

export function ReplayAnalysisOverview({ report, session, compact = false, renderOrders, onInspectTrades }: {
  report: ReplayReport;
  session: ReplaySession;
  compact?: boolean;
  renderOrders: (orders: ReplayOrder[]) => ReactNode;
  onInspectTrades?: () => void;
}) {
  const active = session.status === "active";
  const market = report.market;
  const relativeReturn = market ? session.return_percent - market.market_return : null;
  const outcomes = [
    { label: "盈利", count: report.wins, className: "market-positive" },
    { label: "持平", count: report.ties },
    { label: "亏损", count: report.losses, className: "market-negative" },
  ].map(({ label, count, className }) => {
    const value = formatNumber(count, 0);
    return { label, value, title: `${label} ${value} 轮`, className };
  });
  const metrics = [
    { label: "标的区间涨跌幅", value: formatChange(market?.market_return ?? null, "%") },
    { label: "区间振幅", value: market?.amplitude_percent == null ? "—" : `${formatNumber(market.amplitude_percent)}%`,
      title: "区间最高价与最低价之差 ÷ 首个开盘价" },
    { label: "最大回撤", value: market ? `${formatNumber(market.max_drawdown)}%` : "—",
      title: "账户从一个高点跌到之后低点的最大跌幅" },
    { label: "胜率", value: report.win_rate === null ? "—" : `${formatNumber(report.win_rate)}%`,
      outcomes },
    { label: "平均盈亏比", value: formatNumber(report.payoff_ratio), title: "平均盈利金额 ÷ 平均亏损金额的绝对值" },
    { label: "交易费用", value: `${formatNumber(report.total_fees)} 元` },
    { label: "相对标的收益", value: formatChange(relativeReturn, " 个百分点"),
      title: "账户收益率减去标的同期涨跌幅" },
    { label: "已实现盈亏", value: formatChange(report.realized_pnl, " 元"), className: tone(report.realized_pnl) },
    { label: "剩余持仓浮盈亏", value: formatChange(report.unrealized_pnl, " 元"), className: tone(report.unrealized_pnl) },
  ];
  return (
    <div className={`replay-analysis-overview${compact ? " replay-analysis-overview--compact" : ""}`}>
      <dl className="replay-metrics replay-analysis-metrics">
        {metrics.map(({ label, value, outcomes, title, className }) => (
          <div key={label} title={title}>
            <dt>{label}</dt>
            <dd className={outcomes ? "replay-analysis-win-rate" : className}>
              <span>{value}</span>
              {outcomes && (
                <span className="market-counts" role="group" aria-label={outcomes.map(({ title }) => title).join("，")}>
                  {outcomes.map(({ label, value, title, className }) => (
                    <span key={label} title={title} className={className} aria-hidden="true">{value}</span>
                  ))}
                </span>
              )}
            </dd>
          </div>
        ))}
      </dl>
      {market ? <ReplayAnalysisChart market={market} orders={session.orders} active={active} compact={compact}
        renderOrders={renderOrders} onInspectTrades={onInspectTrades} /> :
        <p className="replay-muted" role="status">{report.market_message ?? "没有可用于重建曲线的行情。"}</p>}
      {market && market.amplitude_percent === null && <p className="replay-muted">{active ? "当前交易日" : "结束日"}的盘中高低价不可用，区间振幅暂缺。</p>}
    </div>
  );
}

export default function ReplayAnalysis({ report, session, renderOrders }: {
  report: ReplayReport;
  session: ReplaySession;
  renderOrders: (orders: ReplayOrder[]) => ReactNode;
}) {
  return (
    <div className="replay-analysis">
      <ReplayAnalysisOverview report={report} session={session} renderOrders={renderOrders} />
      <ReplayRoundTable report={report} session={session} renderOrders={renderOrders} />
    </div>
  );
}
