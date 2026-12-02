import { fetchDailyDetail, fetchRangeStatistics, type DailyBar } from "../../app/detailApi.ts";
import { formatReplayDay, formatReplayTimestamp, replayDayKey } from "../../app/replayTime.ts";
import { isCalendarBarPeriod } from "./chartPanelState.ts";
import type { DrawingPeriod } from "./drawingStorage.ts";

function parseDailyDate(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000-")) return null;
  const time = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(time.getTime()) && time.toISOString().slice(0, 10) === value ? value : null;
}

function parseIntradayTimestamp(value: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?$/.exec(value);
  if (!match || match[1].startsWith("0000-")) return null;
  const seconds = match[2] ?? "00";
  const fraction = match[3] ? `.${match[3]}` : "";
  const canonical = `${match[1]}:${seconds}${fraction}`;
  const time = new Date(`${canonical}Z`);
  if (!Number.isFinite(time.getTime())) return null;
  const iso = time.toISOString();
  return iso.slice(0, 19) === canonical || iso.startsWith(`${canonical}.`) ? canonical : null;
}

export function parseDrawingDate(value: string, period: DrawingPeriod = "daily", numberedDays = false): string | null {
  if (numberedDays) {
    const match = /^(-?\d+)(?: (\d{2}:\d{2}(?::\d{2})?))?$/.exec(value);
    if (!match) return null;
    const key = replayDayKey(Number(match[1]));
    if (!key) return null;
    if (period === "daily") return match[2] ? null : key;
    const timestamp = match[2] && parseIntradayTimestamp(`2000-01-01T${match[2]}`);
    return timestamp ? key + timestamp.slice(10) : null;
  }
  return isCalendarBarPeriod(period) ? parseDailyDate(value) : parseIntradayTimestamp(value);
}

export function formatDrawingDateInput(value: string, period: DrawingPeriod = "daily", numberedDays = false): string {
  if (numberedDays) return formatReplayTimestamp(value);
  return isCalendarBarPeriod(period) ? value : value.slice(0, 16);
}

function nextQuoteCursor(value: string, period: DrawingPeriod, numberedDays: boolean): string | null {
  const daily = isCalendarBarPeriod(period);
  const timestamp = numberedDays ? `2000-01-01${value.slice(10)}` : value;
  const time = new Date(`${timestamp}${daily ? "T00:00:00" : ""}Z`);
  const next = new Date(time.getTime() + (daily ? 86_400_000 : 1000)).toISOString();
  const until = daily ? 10 : 19;
  if (!numberedDays) return next.slice(0, until);
  const key = replayDayKey(Number(formatReplayDay(value)) + Number(next.startsWith("2000-01-02")));
  return key ? key + next.slice(10, until) : null;
}

export type DrawingHistoryLoader = (symbol: string, options: {
  limit: number;
  before: string;
  signal: AbortSignal;
}) => Promise<{ rows: DailyBar[]; has_more?: boolean }>;

export async function loadDrawingPointQuote(
  symbol: string,
  rows: readonly DailyBar[],
  date: string,
  signal: AbortSignal,
  loadHistory: DrawingHistoryLoader = fetchDailyDetail,
  period: DrawingPeriod = "daily",
  numberedDays = false,
): Promise<DailyBar | null> {
  signal.throwIfAborted();
  const parsed = numberedDays ? date : parseDrawingDate(date, period);
  if (!parsed || !rows.length) return null;
  const cached = rows.find((row) => row.date === parsed);
  if (cached || parsed >= rows[0].date) return cached ?? null;

  const before = nextQuoteCursor(parsed, period, numberedDays);
  if (!before) return null;
  const response = await loadHistory(symbol, { limit: 30, before, signal });
  signal.throwIfAborted();
  return response.rows.find((row) => row.date === parsed) ?? null;
}

export async function resolveDrawingDates(
  symbol: string,
  dates: readonly string[],
  anchorDates: readonly string[],
  signal: AbortSignal,
  loadStatistics: typeof fetchRangeStatistics = fetchRangeStatistics,
  period: DrawingPeriod = "daily",
  loadHistory: DrawingHistoryLoader = fetchDailyDetail,
) {
  const referenceDate = dates.at(-1);
  if (!referenceDate) throw new Error("暂无日线数据，无法确定定位点日期");

  const cached = new Map(dates.map((date, index) => [date, index - dates.length + 1]));
  if (period !== "daily") {
    const missing = [...new Set(anchorDates)].filter((date) => !cached.has(date));
    const offsets = new Map(cached);
    let before = dates[0];
    let loaded = [...dates];
    while (missing.some((date) => !offsets.has(date)) && before) {
      const response = await loadHistory(symbol, { limit: 1000, before, signal });
      signal.throwIfAborted();
      const page = response.rows;
      if (!page.length) break;
      loaded = [...page.map((row) => row.date), ...loaded];
      const referenceIndex = loaded.length - 1;
      loaded.forEach((date, index) => offsets.set(date, index - referenceIndex));
      before = page[0].date;
      if (!response.has_more || page.length === 0) break;
    }
    return { referenceDate, offsets };
  }

  const offsets = await Promise.all([...new Set(anchorDates)].map(async (date) => {
    const offset = cached.get(date);
    if (offset !== undefined) return [date, offset] as const;
    if (date >= dates[0]) return null;

    // 用首尾日期与记录数换算交易日间距，无需改变图表视角或加载整段历史 K 线。
    const result = await loadStatistics(symbol, { start: date, end: referenceDate, signal });
    if (result.start_date !== date || result.end_date !== referenceDate || result.count < 1) return null;
    return [date, 1 - result.count] as const;
  }));
  signal.throwIfAborted();
  return { referenceDate, offsets: new Map(offsets.filter((offset) => offset !== null)) };
}
