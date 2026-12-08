import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { CHART_PERIOD_LABELS } from "../app/detailApi";
import { DETAIL_PERIOD_LABELS } from "../components/detail/chartPanelState";
import { formatChange, formatNumber } from "../app/marketFormat";
import { deleteBlindReplaySession, ReplayRequestError, type BlindReplayPeriod, type ReplayPeriod } from "../app/replayApi";
import { formatReplayTimestamp } from "../app/replayTime";
import {
  createStrategyReplayBatch, deleteStrategyReplayBatch, fetchStrategyReplayAccount, fetchStrategyReplayAccountSessions,
  fetchStrategyReplayBatches, fetchStrategyReplayStrategies, runStrategyReplayV1, type StrategyReplayBatch,
} from "../app/strategyReplayApi";
import {
  fetchTrainingAccount,
  fetchTrainingAccountSessions,
  type TrainingAccount,
  type TrainingAccountSession,
  type TrainingNote,
  type TrainingTrendPoint,
} from "../app/trainingAccountApi";
import { marketExcess, sampleRate, summarizeTrainingOverview, trainingReturnGroups } from "../app/trainingOverview";
import { DETAIL_PERIOD_ORDER } from "../components/detail/chartPanelState";
import { deleteDailyDrawings } from "../components/detail/drawingStorage";
import { ReplayDialog } from "../components/replay/ReplayControls";
import { TrainingReturnChart, TrainingWinRates } from "../components/replay/TrainingResultCharts";
import "../styles/training-account.css";

type Props = {
  active: boolean;
  onOpenReplay: (sessionId: string, note?: TrainingNote, source?: "strategy") => void;
  onStartReplay: (trigger: HTMLButtonElement) => void;
};
type DeleteReplayRequest = (session: TrainingAccountSession, trigger: HTMLButtonElement) => void;
type BatchDialog = { kind: "create" } | { kind: "delete"; batch: StrategyReplayBatch };
type V1Availability = "checking" | "available" | "missing" | "error";

const tabs = [
  { value: "overview", label: "训练总览" },
  { value: "history", label: "训练历史" },
  { value: "notes", label: "操作笔记" },
] as const;
type Tab = (typeof tabs)[number]["value"];

const trainingPeriods: Record<BlindReplayPeriod, string> = {
  month: "1 个月",
  half_year: "半年",
  year: "1 年",
  two_years: "2 年",
  unlimited: "不设期限",
};
const statusLabels = { active: "进行中", completed: "已完成", ended_early: "提前结束" };

const holdingGroups = [
  { value: "short_trades", label: "短持", range: "≤ 5 个交易日" },
  { value: "long_trades", label: "长持", range: "> 5 个交易日" },
] as const;
type HoldingGroup = (typeof holdingGroups)[number]["value"];
type Sample = "all" | (typeof trainingReturnGroups)[number]["value"] | HoldingGroup;

const emptyHistoryFilters = { query: "", from: "", through: "", minimumDays: "" };
type HistoryFilters = typeof emptyHistoryFilters;
const overviewPageSize = 20;
const overviewPrefetchDistance = 220;

function median(values: (number | null)[]) {
  const ordered = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  const value = ordered.length === 0 ? null
    : ordered.length % 2 === 0 ? (ordered[middle - 1] + ordered[middle]) / 2 : ordered[middle];
  return { value, count: ordered.length };
}

function holdingAverage(sessions: TrainingAccountSession[], group: HoldingGroup) {
  let count = 0;
  let totalCount = 0;
  let weightedReturn = 0;
  for (const session of sessions) {
    const stats = session[group];
    totalCount += stats.count;
    if (stats.average_return === null) continue;
    count += stats.count;
    weightedReturn += stats.average_return * stats.count;
  }
  return { value: count > 0 ? weightedReturn / count : null, count, totalCount };
}

function changeClass(value: number | null) {
  if (value === null || value === 0) return undefined;
  return value > 0 ? "is-up" : "is-down";
}

function percent(value: number | null) {
  return value === null ? "—" : `${formatNumber(value)}%`;
}

function requestErrorMessage(caught: unknown, fallback: string) {
  return caught instanceof Error && !(caught instanceof TypeError || caught instanceof SyntaxError)
    ? caught.message || fallback : fallback;
}

function SessionIdentity({ session }: { session: TrainingAccountSession }) {
  const { identity, start_date: from, end_date: through } = session;
  return (
    <>
      <span className="training-account-instrument">
        <strong>{identity?.name || identity?.symbol || (session.status === "active" ? "匿名标的" : "标的资料不可用")}</strong>
        {identity?.name && <span className="training-account-code">{identity.symbol}</span>}
      </span>
      {from && through && (
        <span className="training-account-secondary training-account-dates">{from === through ? from : `${from} 至 ${through}`}</span>
      )}
    </>
  );
}

function SessionTrend({ trend }: { trend: TrainingTrendPoint[] | null }) {
  const last = trend?.at(-1);
  if (!trend || !last) return <span className="training-account-secondary">—</span>;
  const values = trend.flatMap(({ market_return, account_return }) => [market_return, account_return]);
  const min = Math.min(-0.02, ...values);
  const max = Math.max(0.02, ...values);
  const y = (value: number) => 3 + 30 * (max - value) / (max - min);
  const line = (field: "market_return" | "account_return") => trend
    .map((point) => `${(2 + 116 * point.progress).toFixed(2)},${y(point[field]).toFixed(2)}`).join(" ");
  const label = `同期累计收益曲线，标的 ${formatChange(last.market_return, "%")}，账户 ${formatChange(last.account_return, "%")}`;

  return (
    <svg className="training-account-trend" role="img" aria-label={label} viewBox="0 0 120 36">
      <title>{`${label}。虚线为 0%，两线共用本场刻度。`}</title>
      <line className="training-account-trend-zero" x1={2} x2={118} y1={y(0)} y2={y(0)} />
      <polyline className="training-account-trend-market" points={line("market_return")} />
      <polyline className="training-account-trend-equity" points={line("account_return")} />
    </svg>
  );
}

function SessionTable({ sessions, holding, onOpenReplay, onDeleteReplay }: {
  sessions: TrainingAccountSession[];
  holding?: HoldingGroup;
  onOpenReplay: Props["onOpenReplay"];
  onDeleteReplay?: DeleteReplayRequest;
}) {
  return (
    <div className="training-account-table-scroll">
      <table className="training-account-table">
        <thead>
          <tr>
            <th scope="col">标的 / 日期</th>
            <th scope="col">训练 / 进度</th>
            <th scope="col">标的涨跌幅</th>
            <th scope="col">账户收益率</th>
            <th scope="col" className="training-account-trend-cell">
              同期走势
              <span className="training-account-trend-key">
                <span className="training-account-trend-market">标的</span>
                <span className="training-account-trend-equity">账户</span>
              </span>
            </th>
            <th scope="col">账户盈亏</th>
            <th scope="col" title="结算现金与按结算价估值的剩余持仓之和">结算总资产</th>
            <th scope="col" title="以从建仓到清仓为一轮，按净盈亏统计">
              平仓<span className="training-account-secondary">盈 / 平 / 亏</span>
            </th>
            <th scope="col">超额（百分点）</th>
            <th scope="col">最大回撤</th>
            {holding && <th scope="col">样本 / 平均收益</th>}
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          {sessions.map((session) => {
            const excess = marketExcess(session);
            const trades = holding && session[holding];
            const { pnl = null, outcomes } = session;
            return (
              <tr key={session.id}>
                <th scope="row"><SessionIdentity session={session} /></th>
                <td>
                  <span>{trainingPeriods[session.period]}</span>
                  <span className={`training-account-progress${session.status === "active" ? " is-active" : ""}`}>
                    {statusLabels[session.status]}</span>
                  <span className="training-account-secondary">
                    {formatNumber(session.trained_days, 0)} 日 · {formatNumber(session.order_count, 0)} 笔成交</span>
                </td>
                <td className={changeClass(session.market_return)}>{formatChange(session.market_return, "%")}</td>
                <td className={changeClass(session.return_percent)}>{formatChange(session.return_percent, "%")}</td>
                <td className="training-account-trend-cell"><SessionTrend trend={session.trend} /></td>
                <td className={changeClass(pnl)}>{formatChange(pnl, " 元")}</td>
                <td>
                  <strong>{session.final_equity == null ? "—" : `${formatNumber(session.final_equity)} 元`}</strong>
                  {session.initial_cash != null && (
                    <span className="training-account-secondary">起始 {formatNumber(session.initial_cash)} 元</span>
                  )}
                </td>
                <td>{outcomes ? (
                  <span className="training-account-outcomes">
                    <span className={outcomes.wins ? "is-up" : undefined}>{outcomes.wins}</span>
                    <span>{outcomes.ties}</span>
                    <span className={outcomes.losses ? "is-down" : undefined}>{outcomes.losses}</span>
                  </span>
                ) : "—"}</td>
                <td className={changeClass(excess)}>{formatChange(excess)}</td>
                <td>{percent(session.max_drawdown)}</td>
                {trades && <td>{formatNumber(trades.count, 0)} 笔 / {formatChange(trades.average_return, "%")}</td>}
                <td>
                  <div className="training-account-row-actions">
                    <button type="button" onClick={() => onOpenReplay(session.id)}>
                      {session.status === "active" ? "继续盲测" : "查看复盘"}
                    </button>
                    {onDeleteReplay && <button className="training-account-delete" type="button" aria-haspopup="dialog"
                      onClick={(event) => onDeleteReplay(session, event.currentTarget)}>删除</button>}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function OverviewSessionList({ sessions, holding, active, scrollRoot, onOpenReplay, batchId }: {
  sessions: TrainingAccountSession[];
  holding?: HoldingGroup;
  active: boolean;
  scrollRoot: RefObject<HTMLElement | null>;
  onOpenReplay: Props["onOpenReplay"];
  batchId: string;
}) {
  // 列表按筛选项与场次版本挂载，按同一份有序标识分批请求。
  const [sessionIds] = useState(() => sessions.map(({ id }) => id));
  const [page, setPage] = useState<{ offset: number; rows: TrainingAccountSession[] }>({ offset: 0, rows: [] });
  const [requestedEnd, setRequestedEnd] = useState(() => Math.min(overviewPageSize, sessionIds.length));
  const [error, setError] = useState<string | null>(null);
  const loading = page.offset < requestedEnd && !error;
  const hasMore = page.offset < sessionIds.length;

  useEffect(() => {
    if (!active || !loading) return;
    const controller = new AbortController();
    const { signal } = controller;
    const batch = sessionIds.slice(page.offset, requestedEnd);
    const request = batchId ? fetchStrategyReplayAccountSessions(batchId, batch, signal)
      : fetchTrainingAccountSessions(batch, signal);
    void request.then(({ sessions: rows }) => {
      if (!signal.aborted) {
        setPage((current) => ({ offset: requestedEnd, rows: [...current.rows, ...rows] }));
      }
    }).catch((reason: unknown) => {
      if (!signal.aborted) setError(reason instanceof Error ? reason.message : "读取已结束场次失败");
    });
    return () => controller.abort();
  }, [active, batchId, loading, page.offset, requestedEnd, sessionIds]);

  useEffect(() => {
    const root = scrollRoot.current;
    if (!active || !root || loading || error || !hasMore) return;
    const prefetch = () => {
      const remaining = root.scrollHeight - root.scrollTop - root.clientHeight;
      if (remaining <= 1 || (root.scrollTop > 0 && remaining <= overviewPrefetchDistance)) {
        setRequestedEnd(Math.min(sessionIds.length, page.offset + overviewPageSize));
      }
    };
    const observer = new ResizeObserver(prefetch);
    observer.observe(root);
    root.addEventListener("scroll", prefetch, { passive: true });
    prefetch();
    return () => {
      observer.disconnect();
      root.removeEventListener("scroll", prefetch);
    };
  }, [active, error, hasMore, loading, page.offset, scrollRoot, sessionIds.length]);

  return (
    <>
      {page.rows.length > 0 && <SessionTable sessions={page.rows} holding={holding} onOpenReplay={onOpenReplay} />}
      {loading && <p className="training-account-inline-empty" role="status">
        {page.offset === 0 ? "正在读取已结束场次…" : "正在加载更多场次…"}
      </p>}
      {error && <div className="training-account-message" role="alert">
        <p>{error}</p>
        <button type="button" onClick={() => setError(null)}>重试</button>
      </div>}
      {!hasMore && page.rows.length === 0 && <p className="training-account-inline-empty">暂无可查看的场次。</p>}
    </>
  );
}

function Overview({ sessions, period, sample, active, scrollRoot, onSelectSample, onOpenReplay, batchId }: {
  sessions: TrainingAccountSession[];
  period: BlindReplayPeriod | "all";
  sample: Sample;
  active: boolean;
  scrollRoot: RefObject<HTMLElement | null>;
  onSelectSample: (sample: Sample) => void;
  onOpenReplay: Props["onOpenReplay"];
  batchId: string;
}) {
  const { ended, returns, sessionOutcomes, roundOutcomes, sessionsByReturn, benchmark, payoffRatios } = summarizeTrainingOverview(sessions);
  const activeSession = sessions.find((session) => session.status === "active");
  if (ended.length === 0) {
    return (
      <div className="training-account-message">
        <strong>{batchId ? "当前周期暂无策略场次" : "当前周期暂无已结束的盲测"}</strong>
        {batchId ? <p>可切换训练周期查看本记录的其他场次。</p>
          : <p>完成或提前结束一局后，可在这里查看收益、回撤和持有期对比。</p>}
        {activeSession && <button type="button" onClick={() => onOpenReplay(activeSession.id)}>继续盲测</button>}
      </div>
    );
  }

  const drawdowns = median(ended.map((session) => session.max_drawdown));
  const excess = median(ended.map(marketExcess));
  const days = ended.reduce((total, session) => total + session.trained_days, 0);
  const orders = ended.reduce((total, session) => total + session.order_count, 0);
  const metrics = [
    { label: "已结束场次", value: formatNumber(ended.length, 0) },
    { label: "累计训练日", value: formatNumber(days, 0) },
    { label: "成交笔数", value: formatNumber(orders, 0) },
    { label: "最大回撤中位数", value: percent(drawdowns.value), count: drawdowns.count },
    { label: "超额收益中位数", value: formatChange(excess.value, " 个百分点"), change: excess.value, count: excess.count },
    {
      label: "跑赢标的比例",
      value: percent(sampleRate(benchmark.wins, benchmark.total)),
      detail: benchmark.total > 0 ? `${benchmark.wins} / ${benchmark.total} 局` : "0 局有同期数据",
      description: "账户收益率高于同期标的涨幅的局数，占有同期数据场次的比例。",
    },
  ];
  const returnSelection = trainingReturnGroups.find((group) => group.value === sample);
  const holdingSelection = holdingGroups.find((group) => group.value === sample);
  const selectedSessions = holdingSelection
    ? ended.filter((session) => session[holdingSelection.value].count > 0)
    : returnSelection ? sessionsByReturn[returnSelection.value] : ended;
  const select = (value: Sample) => onSelectSample(sample === value ? "all" : value);

  return (
    <>
      <dl className="training-account-metrics" aria-label="已结束场次统计">
        {metrics.map((metric) => (
          <div key={metric.label}>
            <dt title={metric.description}>{metric.label}</dt>
            <dd className={changeClass(metric.change ?? null)}>{metric.value}</dd>
            {metric.count !== undefined && <dd className="training-account-secondary">{metric.count} 局有数据</dd>}
            {metric.detail && <dd className="training-account-secondary">{metric.detail}</dd>}
          </div>
        ))}
      </dl>
      <div className="training-account-breakdown">
        <TrainingWinRates sessions={sessionOutcomes} rounds={roundOutcomes} payoffRatios={payoffRatios}
          selected={sample} onSelect={select} />
        <TrainingReturnChart returns={returns} onOpenReplay={onOpenReplay} />
        <section className="training-account-card training-account-holding-card" aria-label="持有期对比">
          <div className="training-account-card-heading">
            <h2>持有期对比</h2>
            <span className="training-account-secondary">已平仓交易 · 按样本加权</span>
          </div>
          <div className="training-account-holdings">
            {holdingGroups.map((group) => {
              const stats = holdingAverage(ended, group.value);
              return (
                <button className="training-account-holding" type="button" key={group.value}
                  aria-pressed={sample === group.value} onClick={() => select(group.value)}>
                  <span>{group.label} <small>{group.range}</small></span>
                  <strong className={changeClass(stats.value)}>{formatChange(stats.value, "%")}</strong>
                  <small>{stats.count === stats.totalCount ? `${stats.count} 笔样本`
                    : `${stats.count} / ${stats.totalCount} 笔有收益数据`}</small>
                </button>
              );
            })}
          </div>
        </section>
      </div>
      <section className="training-account-card">
        <div className="training-account-card-heading">
          <h2 aria-live="polite">
            {holdingSelection ? `${holdingSelection.label}样本场次` : returnSelection ? `${returnSelection.label}场次` : "已结束场次"}
            <small>{selectedSessions.length} 局</small>
          </h2>
          {sample !== "all" && <button type="button" onClick={() => onSelectSample("all")}>查看全部</button>}
        </div>
        {selectedSessions.length > 0
          ? <OverviewSessionList key={JSON.stringify([batchId, period, sample, selectedSessions.map(({ id, revision }) => [id, revision])])}
            sessions={selectedSessions} holding={holdingSelection?.value} active={active} scrollRoot={scrollRoot}
            onOpenReplay={onOpenReplay} batchId={batchId} />
          : <p className="training-account-inline-empty">当前分组暂无样本。</p>}
      </section>
    </>
  );
}

function History({ sessions, filters, onFilter, onOpenReplay, onDeleteReplay }: {
  sessions: TrainingAccountSession[];
  filters: HistoryFilters;
  onFilter: (filters: HistoryFilters) => void;
  onOpenReplay: Props["onOpenReplay"];
  onDeleteReplay?: DeleteReplayRequest;
}) {
  const query = filters.query.trim().toLowerCase();
  const invalidRange = Boolean(filters.from && filters.through && filters.from > filters.through);
  const filtered = invalidRange ? [] : sessions.filter((session) => {
    const { identity, trained_days, start_date: from = "", end_date: through = "" } = session;
    const searchable = identity ? `${identity.symbol} ${identity.name ?? ""}`.toLowerCase() : "";
    return (!query || searchable.includes(query))
      && (!filters.from || through >= filters.from)
      && (!filters.through || Boolean(from && from <= filters.through))
      && trained_days >= Number(filters.minimumDays);
  }).sort((a, b) => Number(b.status === "active") - Number(a.status === "active"));
  const hasFilters = Object.values(filters).some(Boolean);

  return (
    <section className="training-account-card" aria-label="训练记录">
      <div className="training-account-filters">
        <label>
          标的
          <input type="search" placeholder="代码或名称" value={filters.query}
            onChange={(event) => onFilter({ ...filters, query: event.target.value })} />
        </label>
        <fieldset>
          <legend>已练日期区间</legend>
          <input type="date" aria-label="起始日期" value={filters.from} aria-invalid={invalidRange}
            onChange={(event) => onFilter({ ...filters, from: event.target.value })} />
          <span aria-hidden="true">至</span>
          <input type="date" aria-label="结束日期" value={filters.through} aria-invalid={invalidRange}
            onChange={(event) => onFilter({ ...filters, through: event.target.value })} />
        </fieldset>
        <label>
          最少训练天数
          <input type="number" min="0" step="1" placeholder="不限" value={filters.minimumDays}
            onChange={(event) => onFilter({ ...filters, minimumDays: event.target.value })} />
        </label>
        {hasFilters && <button type="button" onClick={() => onFilter(emptyHistoryFilters)}>清除筛选</button>}
        <span className="training-account-secondary training-account-result-count" role="status">{filtered.length} 局</span>
      </div>
      {invalidRange ? <p className="training-account-inline-empty" role="alert">起始日期须早于或等于结束日期。</p>
        : filtered.length > 0 ? <SessionTable sessions={filtered} onOpenReplay={onOpenReplay} onDeleteReplay={onDeleteReplay} />
          : <p className="training-account-inline-empty">
            {hasFilters ? "没有符合筛选条件的训练场次。" : "当前周期暂无训练记录。"}
          </p>}
    </section>
  );
}

function Notes({ notes, sessions, chartPeriod, onChangePeriod, onOpenReplay }: {
  notes: TrainingNote[];
  sessions: Map<string, TrainingAccountSession>;
  chartPeriod: ReplayPeriod | "all";
  onChangePeriod: (period: ReplayPeriod | "all") => void;
  onOpenReplay: Props["onOpenReplay"];
}) {
  const visible = notes.filter((note) => chartPeriod === "all" || note.period === chartPeriod);
  return (
    <section className="training-account-card" aria-label="笔记列表">
      <div className="training-account-card-heading">
        <label className="training-account-period">
          图表周期
          <select value={chartPeriod} onChange={(event) => onChangePeriod(event.target.value as ReplayPeriod | "all")}>
            <option value="all">全部</option>
            {Object.entries(CHART_PERIOD_LABELS).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
          </select>
        </label>
        <span className="training-account-secondary" role="status">{visible.length} 条</span>
      </div>
      {visible.length > 0 ? (
        <ul className="training-account-notes">
          {visible.map((note) => {
            const session = sessions.get(note.session_id);
            return (
              <li key={note.id}>
                <div>
                  <div className="training-account-note-meta">
                    {note.tag && <strong>{note.tag}</strong>}
                    <span>{session?.identity?.name || session?.identity?.symbol || "标的资料不可用"}</span>
                    <span>{formatReplayTimestamp(note.display_date)}</span>
                    <span>{DETAIL_PERIOD_LABELS[note.period]}</span>
                  </div>
                  <p>{note.text}</p>
                </div>
                <button type="button" onClick={() => onOpenReplay(note.session_id, note)}>定位笔记</button>
              </li>
            );
          })}
        </ul>
      ) : <p className="training-account-inline-empty">
        {notes.length > 0 ? "该图表周期暂无笔记。" : "当前训练周期暂无笔记。可在盲测中记录想复盘的操作。"}
      </p>}
    </section>
  );
}

function DeleteTrainingSessionDialog({ session, onClose, onDeleted }: {
  session: TrainingAccountSession;
  onClose: (refresh: boolean) => void;
  onDeleted: (drawingsFailed: boolean) => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const stale = error instanceof ReplayRequestError && error.status === 409;
  const close = () => onClose(stale);

  const remove = async () => {
    if (pending || stale) return;
    setPending(true);
    setError(null);
    try {
      await deleteBlindReplaySession(session.id, session.revision);
    } catch (caught) {
      setError(caught instanceof ReplayRequestError ? caught : new Error("删除盲测记录失败，请重试。"));
      setPending(false);
      return;
    }
    const scope = { blindReplayId: session.id };
    const results = DETAIL_PERIOD_ORDER.map((period) => deleteDailyDrawings(scope, "all", period));
    onDeleted(results.some(({ failed }) => failed));
  };

  return (
    <ReplayDialog title="删除盲测记录" className="training-session-delete" onClose={close} closeDisabled={pending}>
      <div className="training-session-delete-summary">
        <SessionIdentity session={session} />
        <span>{trainingPeriods[session.period]} · {statusLabels[session.status]} · 已练 {session.trained_days} 日</span>
      </div>
      <p>{session.status === "active" && "当前训练进度将被丢弃。"}
        本局交易记录、操作笔记和当前浏览器中的绘图将一并删除。删除后无法恢复。</p>
      {session.trained_days > 0 && <p className="replay-muted">这局练过的行情之后可能再次被抽到。</p>}
      {error && <p className="replay-error" role="alert">{error.message}</p>}
      <div className="replay-actions">
        <button type="button" disabled={pending} onClick={close}>{stale ? "返回并刷新" : "取消"}</button>
        <button className="training-session-delete-confirm" type="button" disabled={pending || stale}
          onClick={() => void remove()}>{pending ? "正在删除…" : "确认删除"}</button>
      </div>
    </ReplayDialog>
  );
}

function StrategyBatchDialog({ dialog, pending, error, onClose, onSubmit }: {
  dialog: BatchDialog;
  pending: boolean;
  error: string;
  onClose: () => void;
  onSubmit: (name: string) => void;
}) {
  const [name, setName] = useState("");
  const deleting = dialog.kind === "delete";
  return (
    <ReplayDialog title={deleting ? "删除策略记录" : "新建记录"} className="training-session-delete"
      onClose={onClose} closeDisabled={pending}>
      <form className="training-batch-form" onSubmit={(event) => {
        event.preventDefault();
        if (deleting || name.trim()) onSubmit(name.trim());
      }}>
        {dialog.kind === "delete"
          ? <p>将删除「{dialog.batch.name}」及其中的 {formatNumber(dialog.batch.session_count, 0)} 局策略场次。删除后无法恢复。</p>
          : <label className="training-batch-name">
            记录名称
            <input value={name} onChange={(event) => setName(event.target.value)}
              required maxLength={60} autoFocus disabled={pending} />
          </label>}
        {error && <p className="replay-error" role="alert">{error}</p>}
        <div className="replay-actions">
          <button type="button" disabled={pending} onClick={onClose}>取消</button>
          <button type="submit" className={deleting ? "training-session-delete-confirm" : undefined}
            disabled={pending || (!deleting && !name.trim())}>
            {deleting ? (pending ? "正在删除…" : "确认删除") : (pending ? "正在创建…" : "创建记录")}
          </button>
        </div>
      </form>
    </ReplayDialog>
  );
}

function StrategyBatchTotals({ sessions }: { sessions: TrainingAccountSession[] }) {
  const settled = sessions.filter((session) => session.status !== "active" && session.trained_days > 0 && session.pnl !== null);
  if (settled.length === 0) return null;
  const pnl = settled.reduce((total, session) => total + Math.round((session.pnl ?? 0) * 100), 0) / 100;
  const capital = settled.reduce((total, session) => total + session.initial_cash, 0);
  const rate = capital > 0 ? pnl / capital * 100 : null;
  return (
    <dl className="training-account-metrics training-batch-totals" aria-label="整批策略收益">
      <div>
        <dt>整批净盈亏</dt>
        <dd className={changeClass(pnl)}>{formatChange(pnl, " 元")}</dd>
      </div>
      <div>
        <dt title="整批净盈亏除以各局初始资金之和">整批收益率</dt>
        <dd className={changeClass(rate)}>{formatChange(rate, "%")}</dd>
      </div>
    </dl>
  );
}

export default function TrainingAccountPage({ active, onOpenReplay, onStartReplay }: Props) {
  const id = useId();
  const [tab, setTab] = useState<Tab>("overview");
  const [period, setPeriod] = useState<BlindReplayPeriod | "all">("all");
  const [chartPeriod, setChartPeriod] = useState<ReplayPeriod | "all">("all");
  const [sample, setSample] = useState<Sample>("all");
  const [filters, setFilters] = useState(emptyHistoryFilters);
  const [loadedAccount, setLoadedAccount] = useState<{ data: TrainingAccount; includeTrends: boolean; batchId: string } | null>(null);
  const [failure, setFailure] = useState<{ message: string; includeTrends: boolean; batchId: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [deleteTarget, setDeleteTarget] = useState<TrainingAccountSession | null>(null);
  const [deleteNotice, setDeleteNotice] = useState("");
  const [batchId, setBatchId] = useState("");
  const [batches, setBatches] = useState<StrategyReplayBatch[] | null>(null);
  const [batchListError, setBatchListError] = useState("");
  const [batchListAttempt, setBatchListAttempt] = useState(0);
  const [batchDialog, setBatchDialog] = useState<BatchDialog | null>(null);
  const [batchPending, setBatchPending] = useState(false);
  const [batchError, setBatchError] = useState("");
  const [batchNotice, setBatchNotice] = useState("");
  const [v1Availability, setV1Availability] = useState<V1Availability>("checking");
  const [v1CheckAttempt, setV1CheckAttempt] = useState(0);
  const accountRequest = useRef<AbortController | null>(null);
  const batchListRequest = useRef<AbortController | null>(null);
  const scrollRoot = useRef<HTMLElement>(null);
  const lastScrollTop = useRef(0);
  const deleteTrigger = useRef<HTMLButtonElement | null>(null);
  const historyTab = useRef<HTMLButtonElement | null>(null);
  const batchSelect = useRef<HTMLSelectElement>(null);
  const restoreBatchFocus = useRef(false);
  const includeTrends = tab === "history";
  const currentBatch = batches?.find(({ id }) => id === batchId);
  const batchSessionCount = currentBatch?.session_count;
  const emptyBatch = batchSessionCount === 0;
  const deleteBatchHint = `${id}-delete-batch-hint`;
  const account = loadedAccount?.batchId === batchId ? loadedAccount.data : null;
  const error = failure?.batchId === batchId && failure.includeTrends === includeTrends ? failure.message : null;

  useLayoutEffect(() => {
    if (active && scrollRoot.current) scrollRoot.current.scrollTop = lastScrollTop.current;
  }, [active]);

  useEffect(() => {
    if (!active || batchPending) return;
    const controller = new AbortController();
    batchListRequest.current = controller;
    void fetchStrategyReplayBatches(controller.signal).then(({ batches: entries }) => {
      if (controller.signal.aborted) return;
      setBatches(entries);
      setBatchId((selected) => entries.some(({ id }) => id === selected) ? selected : "");
      setBatchListError("");
    }).catch((caught: unknown) => {
      if (!controller.signal.aborted) setBatchListError(requestErrorMessage(caught, "读取策略记录失败，请重试。"));
    });
    return () => {
      controller.abort();
      if (batchListRequest.current === controller) batchListRequest.current = null;
    };
  }, [active, batchListAttempt, batchPending]);

  useEffect(() => {
    if (!active || !emptyBatch) return;
    const controller = new AbortController();
    void fetchStrategyReplayStrategies(controller.signal).then(({ v1_available }) => {
      if (!controller.signal.aborted) setV1Availability(v1_available ? "available" : "missing");
    }).catch(() => {
      if (!controller.signal.aborted) setV1Availability("error");
    });
    return () => controller.abort();
  }, [active, batchId, emptyBatch, v1CheckAttempt]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    accountRequest.current = controller;
    const request = batchId ? fetchStrategyReplayAccount(batchId, controller.signal, includeTrends)
      : fetchTrainingAccount(controller.signal, includeTrends);
    void request.then((result) => {
      if (controller.signal.aborted) return;
      setLoadedAccount({ data: result, includeTrends, batchId });
      setFailure(null);
    }).catch((caught: unknown) => {
      if (controller.signal.aborted) return;
      setFailure({ includeTrends, batchId, message: requestErrorMessage(caught, "读取训练账户失败，请重试。") });
    });
    return () => {
      controller.abort();
      if (accountRequest.current === controller) accountRequest.current = null;
    };
  }, [active, attempt, batchId, batchSessionCount, includeTrends]);

  useEffect(() => {
    if (!active || deleteTarget || !deleteTrigger.current) return;
    const target = deleteTrigger.current.isConnected ? deleteTrigger.current : historyTab.current;
    target?.focus({ preventScroll: true });
    deleteTrigger.current = null;
  }, [active, deleteTarget]);

  useEffect(() => {
    if (!active || batchDialog || batchPending || !restoreBatchFocus.current) return;
    batchSelect.current?.focus({ preventScroll: true });
    restoreBatchFocus.current = false;
  }, [active, batchDialog, batchPending]);

  const openDeleteDialog: DeleteReplayRequest = (session, trigger) => {
    deleteTrigger.current = trigger;
    setDeleteNotice("");
    setDeleteTarget(session);
  };

  const applyDeletion = (sessionId: string, drawingsFailed: boolean) => {
    accountRequest.current?.abort();
    setLoadedAccount((current) => current && {
      ...current,
      data: {
        sessions: current.data.sessions.filter((session) => session.id !== sessionId),
        notes: current.data.notes.filter((note) => note.session_id !== sessionId),
      },
    });
    setDeleteTarget(null);
    setDeleteNotice(drawingsFailed ? "场次已删除，浏览器中的绘图清理失败。" : "已删除这局盲测记录。");
    setAttempt((current) => current + 1);
  };

  const scrollToTop = () => {
    lastScrollTop.current = 0;
    if (scrollRoot.current) scrollRoot.current.scrollTop = 0;
  };

  const selectBatch = (next: string) => {
    accountRequest.current?.abort();
    setBatchId(next);
    setBatchError("");
    setBatchNotice("");
    setDeleteNotice("");
    setV1Availability("checking");
    setPeriod("all");
    setChartPeriod("all");
    setSample("all");
    setFilters(emptyHistoryFilters);
    scrollToTop();
  };

  const closeBatchDialog = () => {
    setBatchDialog(null);
    setBatchError("");
  };

  const submitBatch = async (name: string) => {
    if (!batchDialog || batchPending) return;
    batchListRequest.current?.abort();
    setBatchPending(true);
    setBatchError("");
    try {
      if (batchDialog.kind === "create") {
        const created = await createStrategyReplayBatch(name);
        setBatches((current) => [created, ...(current ?? [])]);
        selectBatch(created.id);
        setTab("overview");
        setBatchNotice(`已创建「${created.name}」。`);
      } else {
        const { batch } = batchDialog;
        await deleteStrategyReplayBatch(batch.id);
        setBatches((current) => current?.filter(({ id }) => id !== batch.id) ?? []);
        selectBatch("");
        setBatchNotice(`已删除「${batch.name}」。`);
      }
      restoreBatchFocus.current = true;
      closeBatchDialog();
    } catch (caught: unknown) {
      setBatchError(requestErrorMessage(caught, "操作失败，请重试。"));
    } finally {
      setBatchPending(false);
    }
  };

  const runBatch = async () => {
    if (!currentBatch || !emptyBatch || v1Availability !== "available" || batchPending) return;
    batchListRequest.current?.abort();
    setBatchPending(true);
    setBatchError("");
    setBatchNotice("");
    try {
      const finished = await runStrategyReplayV1(currentBatch.id);
      setBatches((current) => current?.map((batch) => batch.id === finished.id ? finished : batch) ?? []);
      setBatchNotice(`V1 已完成，共 ${formatNumber(finished.session_count, 0)} 局。`);
    } catch (caught: unknown) {
      setBatchError(requestErrorMessage(caught, "运行 V1 失败，请重试。"));
    } finally {
      setBatchPending(false);
    }
  };

  const openReplay: Props["onOpenReplay"] = (sessionId, note) => {
    if (batchId) onOpenReplay(sessionId, note, "strategy");
    else onOpenReplay(sessionId, note);
  };

  const selectTab = (next: Tab) => {
    if (next === "overview" && next !== tab) scrollToTop();
    setTab(next);
  };

  const changeTabByKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = tabs.findIndex((item) => item.value === tab);
    let next: number;
    switch (event.key) {
      case "ArrowLeft": next = (index + tabs.length - 1) % tabs.length; break;
      case "ArrowRight": next = (index + 1) % tabs.length; break;
      case "Home": next = 0; break;
      case "End": next = tabs.length - 1; break;
      default: return;
    }
    event.preventDefault();
    selectTab(tabs[next].value);
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };

  const sessions = account?.sessions.filter((session) => period === "all" || session.period === period) ?? [];
  const sessionsById = new Map(sessions.map((session) => [session.id, session]));
  const notes = account?.notes.filter((note) => period === "all" || sessionsById.has(note.session_id)) ?? [];

  return (
    <section className="training-account" ref={scrollRoot} hidden={!active} aria-label="盲测"
      onScroll={(event) => { if (active) lastScrollTop.current = event.currentTarget.scrollTop; }}>
      <div className="training-account-content">
        <div className="training-batch-toolbar" role="group" aria-label="盲测记录">
          <label className="training-account-period training-batch-select">
            记录
            <select ref={batchSelect} value={batchId} disabled={batchPending} onChange={(event) => selectBatch(event.target.value)}>
              <option value="">人工盲测</option>
              {batches?.map((batch) => <option value={batch.id} key={batch.id}>{batch.name}</option>)}
            </select>
          </label>
          <button className="training-account-delete training-batch-delete" type="button" aria-haspopup="dialog"
            disabled={!currentBatch || batchPending} aria-describedby={batchId ? undefined : deleteBatchHint}
            onClick={() => {
              if (!currentBatch) return;
              setBatchError("");
              setBatchDialog({ kind: "delete", batch: currentBatch });
            }}>删除策略记录</button>
          <button type="button" aria-haspopup="dialog" disabled={!batches || batchPending} onClick={() => {
            setBatchError("");
            setBatchDialog({ kind: "create" });
          }}>新建记录</button>
          {!batchId && <span className="training-account-secondary" id={deleteBatchHint}>选择策略记录后可删除。</span>}
          {emptyBatch && <>
            <button className="training-account-primary" type="button"
              disabled={batchPending || v1Availability !== "available"}
              onClick={() => void runBatch()}>{batchPending && !batchDialog ? "正在运行 V1…" : "运行 V1"}</button>
            {v1Availability === "checking" && <span className="training-account-secondary" role="status">正在检查 V1 脚本…</span>}
            {(v1Availability === "missing" || v1Availability === "error") && <>
              <span className="training-account-secondary" role="status">{v1Availability === "missing"
                ? "用户策略目录中缺少 V1 脚本。" : "无法检查 V1 脚本。"}</span>
              <button type="button" onClick={() => {
                setV1Availability("checking");
                setV1CheckAttempt((current) => current + 1);
              }}>重新检查</button>
            </>}
          </>}
          {batchNotice && <span className="training-account-secondary" role="status">{batchNotice}</span>}
          {batchError && !batchDialog && <span className="training-batch-error" role="alert">{batchError}</span>}
          {batchListError && <span className="training-batch-error" role="alert">{batchListError}</span>}
          {!batchDialog && (batchError || batchListError) && (
            <button type="button" disabled={batchPending} onClick={() => {
              setBatchListError("");
              setBatchListAttempt((current) => current + 1);
            }}>重读记录</button>
          )}
        </div>
        <div className="training-account-toolbar">
          <div className="training-account-tabs" role="tablist" aria-label="盲测统计视图" onKeyDown={changeTabByKey}>
            {tabs.map((item) => (
              <button type="button" key={item.value} role="tab" id={`${id}-${item.value}`}
                aria-selected={tab === item.value} aria-controls={`${id}-${item.value}-panel`}
                ref={item.value === "history" ? historyTab : undefined}
                tabIndex={tab === item.value ? 0 : -1} onClick={() => selectTab(item.value)}>
                {item.label}
              </button>
            ))}
          </div>
          <div className="training-account-toolbar-actions">
            {!batchId && deleteNotice && <span className="training-account-secondary" role="status">{deleteNotice}</span>}
            <label className="training-account-period">
              训练周期
              <select value={period} onChange={(event) => {
                if (tab === "overview") scrollToTop();
                setPeriod(event.target.value as BlindReplayPeriod | "all");
              }}>
                <option value="all">全部</option>
                {Object.entries(trainingPeriods).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
              </select>
            </label>
            {!batchId && <button className="training-account-primary" type="button" aria-haspopup="dialog"
              onClick={(event) => onStartReplay(event.currentTarget)}>开始盲测</button>}
          </div>
        </div>
        {tabs.map((item) => (
          <div className="training-account-tab-panel" key={item.value} role="tabpanel"
            id={`${id}-${item.value}-panel`} aria-labelledby={`${id}-${item.value}`}
            hidden={tab !== item.value} tabIndex={tab === item.value ? 0 : -1}>
            {tab === item.value && (error ? (
              <div className="training-account-message" role="alert">
                <p>{error}</p>
                <button type="button" onClick={() => { setFailure(null); setAttempt((current) => current + 1); }}>重试</button>
              </div>
            ) : !account ? <p className="training-account-message" role="status">正在读取训练账户…</p>
              : batchId && account.sessions.length === 0 ? <div className="training-account-message">
                <strong>这份记录暂无策略场次</strong>
                {v1Availability === "available" && <p>运行 V1 后，可在这里查看策略收益和逐局复盘。</p>}
              </div>
                : tab === "overview" ? <>
                  {batchId && <StrategyBatchTotals sessions={account.sessions} />}
                  <Overview sessions={sessions} period={period} sample={sample} active={active} scrollRoot={scrollRoot}
                    onSelectSample={(next) => { scrollToTop(); setSample(next); }} onOpenReplay={openReplay} batchId={batchId} />
                </>
                : tab === "history" ? <>
                    {!loadedAccount?.includeTrends && <p className="training-account-inline-empty" role="status">正在读取场次走势…</p>}
                    <History sessions={sessions} filters={filters} onFilter={setFilters}
                      onOpenReplay={openReplay} onDeleteReplay={batchId ? undefined : openDeleteDialog} />
                  </>
                  : <Notes notes={notes} sessions={sessionsById} chartPeriod={chartPeriod}
                    onChangePeriod={setChartPeriod} onOpenReplay={openReplay} />)}
          </div>
        ))}
      </div>
      {active && deleteTarget && <DeleteTrainingSessionDialog session={deleteTarget} onClose={(refresh) => {
        setDeleteTarget(null);
        if (refresh) setAttempt((current) => current + 1);
      }} onDeleted={(drawingsFailed) => applyDeletion(deleteTarget.id, drawingsFailed)} />}
      {active && batchDialog && <StrategyBatchDialog dialog={batchDialog} pending={batchPending}
        error={batchError} onClose={closeBatchDialog} onSubmit={(name) => void submitBatch(name)} />}
    </section>
  );
}
