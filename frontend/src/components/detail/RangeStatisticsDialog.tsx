import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { fetchRangeStatistics, type RangeStatistics } from "../../app/detailApi";
import { formatChange, formatNumber } from "../../app/marketFormat";
import "../../styles/range-statistics.css";

type RangeStatisticsDialogProps = {
  symbol: string;
  startDate: string;
  endDate: string;
  onClose: () => void;
  loadStatistics?: typeof fetchRangeStatistics;
  formatDay?: (date: string) => string;
  hideMarketContext?: boolean;
};

type DateControlProps = {
  label: string;
  date: string;
  previous: string | null;
  next: string | null;
  onChange: (date: string) => void;
  formatDay?: (date: string) => string;
};

function DateControl({ label, date, previous, next, onChange, formatDay }: DateControlProps) {
  return (
    <div className="range-statistics-date-control">
      <span className="range-statistics-date-label">{label}</span>
      <div className="range-statistics-date-navigation">
        <button type="button" disabled={!previous} aria-label={`${label}前一交易日`} title={`${label}前一交易日`}
          onClick={() => { if (previous) onChange(previous); }}>‹</button>
        <time dateTime={formatDay ? undefined : date}>{formatDay?.(date) ?? date}</time>
        <button type="button" disabled={!next} aria-label={`${label}后一交易日`} title={`${label}后一交易日`}
          onClick={() => { if (next) onChange(next); }}>›</button>
      </div>
    </div>
  );
}

function formatTotal(value: number, suffix = "") {
  const unit = value >= 100_000_000 ? "亿" : value >= 10_000 ? "万" : "";
  const divisor = unit === "亿" ? 100_000_000 : unit === "万" ? 10_000 : 1;
  return `${formatNumber(value / divisor, unit ? 2 : 0)}${unit}${suffix}`;
}

function StatisticsValues({ statistics, hideMarketContext }: { statistics: RangeStatistics; hideMarketContext?: boolean }) {
  const tone = statistics.change_percent ? (statistics.change_percent > 0 ? " is-positive" : " is-negative") : "";
  const values = [
    { label: "起始价", value: formatNumber(statistics.start_price) },
    { label: "最终价", value: formatNumber(statistics.end_price) },
    { label: "平均收盘价", value: formatNumber(statistics.average_close) },
    { label: "最低价", value: formatNumber(statistics.lowest_price) },
    { label: "最高价", value: formatNumber(statistics.highest_price) },
    { label: "涨跌幅", value: formatChange(statistics.change_percent, "%"), tone },
    { label: "振幅", value: statistics.amplitude_percent === null ? "—" : `${formatNumber(statistics.amplitude_percent)}%` },
    ...(hideMarketContext ? [] : [{ label: "板块涨跌幅", value: "—" }, { label: "大盘涨跌幅", value: "—" }]),
    { label: "总手", value: formatTotal(statistics.volume_shares / 100) },
    { label: "成交金额", value: formatTotal(statistics.amount_cny, "元") },
    { label: "换手率", value: "—" },
    { label: "阴线数", value: formatNumber(statistics.bearish_count, 0), tone: " is-negative" },
    { label: "阳线数", value: formatNumber(statistics.bullish_count, 0), tone: " is-positive" },
    { label: "平盘数", value: formatNumber(statistics.flat_count, 0) },
  ];

  return (
    <dl className="range-statistics-grid">
      {values.map((item) => (
        <div className="range-statistics-metric" key={item.label}>
          <dt>{item.label}</dt>
          <dd className={item.tone ?? ""}>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export default function RangeStatisticsDialog({
  symbol, startDate, endDate, onClose, loadStatistics = fetchRangeStatistics, formatDay, hideMarketContext,
}: RangeStatisticsDialogProps) {
  const [range, setRange] = useState({ start: startDate, end: endDate });
  const [statistics, setStatistics] = useState<RangeStatistics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const dialogRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  useEffect(() => {
    setRange((current) => current.start === startDate && current.end === endDate
      ? current : { start: startDate, end: endDate });
  }, [symbol, startDate, endDate]);

  useEffect(() => {
    const previousFocus = document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);

  useEffect(() => {
    setStatistics(null);
    setError(null);
    if (range.start > range.end) {
      setLoading(false);
      setError("起始日期不能晚于结束日期");
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    void loadStatistics(symbol, { ...range, signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setStatistics(result);
      })
      .catch((caught) => {
        if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : "区间统计加载失败");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [symbol, range, retry, loadStatistics]);

  const trapFocus = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Tab") return;
    const controls = [...(dialogRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (!first || !last) return;
    const active = document.activeElement;
    if (event.shiftKey ? active === first || !controls.includes(active as HTMLButtonElement)
      : active === last || !controls.includes(active as HTMLButtonElement)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  };

  const start = statistics?.start_date ?? range.start;
  const end = statistics?.end_date ?? range.end;
  const previousStart = statistics?.previous_start_date ?? null;
  const nextStart = statistics?.next_start_date && statistics.next_start_date <= end ? statistics.next_start_date : null;
  const previousEnd = statistics?.previous_end_date && statistics.previous_end_date >= start ? statistics.previous_end_date : null;
  const nextEnd = statistics?.next_end_date ?? null;

  return (
    <div className="range-statistics-backdrop" data-wheel-scope="local" onClick={onClose}>
      <section ref={dialogRef} className="range-statistics-dialog" role="dialog" aria-modal="true"
        aria-labelledby={titleId} aria-busy={loading} onClick={(event) => event.stopPropagation()} onKeyDown={trapFocus}>
        <header className="range-statistics-header">
          <h2 id={titleId}>区间统计 {!hideMarketContext && <span>{symbol}</span>}</h2>
          <button ref={closeRef} className="range-statistics-close" type="button" aria-label="关闭区间统计" title="关闭" onClick={onClose}>×</button>
        </header>
        <div className="range-statistics-content">
          <div className="range-statistics-dates">
            <DateControl label="起始日期" date={start} previous={previousStart} next={nextStart} formatDay={formatDay}
              onChange={(date) => setRange({ start: date, end })} />
            <DateControl label="最终日期" date={end} previous={previousEnd} next={nextEnd} formatDay={formatDay}
              onChange={(date) => setRange({ start, end: date })} />
          </div>
          {loading ? <div className="range-statistics-state" role="status">正在统计…</div> : error ? (
            <div className="range-statistics-state is-error" role="alert">
              <span>{error}</span>
              <button type="button" onClick={() => setRetry((current) => current + 1)}>重试</button>
            </div>
          ) : statistics ? (
            <>
              <p className="range-statistics-count">共 <strong>{formatNumber(statistics.count, 0)}</strong> 根日 K</p>
              {statistics.count === 0 ? <p className="range-statistics-empty" role="status">所选区间没有日线数据</p> : null}
              <StatisticsValues statistics={statistics} hideMarketContext={hideMarketContext} />
            </>
          ) : null}
        </div>
        <footer className="range-statistics-footer">
          <button className="range-statistics-confirm" type="button" onClick={onClose}>确定</button>
        </footer>
      </section>
    </div>
  );
}
