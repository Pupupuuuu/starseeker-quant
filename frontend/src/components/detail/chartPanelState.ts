import type { CalendarBarPeriod, DailyBar, IntradayInterval } from "../../app/detailApi.ts";

export type DetailLinePeriod = "time-sharing" | "multi-day";
export type DetailCandlePeriod = CalendarBarPeriod | IntradayInterval;
export type DetailChartPeriod = DetailCandlePeriod | DetailLinePeriod;
export type DetailDataRevisions = Readonly<Partial<Record<DetailChartPeriod, number>>>;

export const DETAIL_PERIOD_LABELS: Readonly<Record<DetailChartPeriod, string>> = {
  "time-sharing": "分时",
  "multi-day": "5日",
  daily: "日线",
  weekly: "周线",
  monthly: "月线",
  "1min": "1 分钟线",
  "5min": "5 分钟线",
  "15min": "15 分钟线",
  "30min": "30 分钟线",
  "60min": "60 分钟线",
};

export const DETAIL_PERIOD_ORDER: readonly DetailChartPeriod[] = [
  "time-sharing", "multi-day", "1min", "5min", "15min", "30min", "60min", "daily", "weekly", "monthly",
];

export const DETAIL_PERIOD_VISIBILITY_KEY = "starseeker.detailChartPeriods.v2";
const legacyVisibilityKey = "starseeker.detailChartPeriods.v1";
const newPeriods: readonly DetailChartPeriod[] = ["time-sharing", "multi-day", "weekly", "monthly"];

export function isDetailLinePeriod(period: DetailChartPeriod): period is DetailLinePeriod {
  return period === "time-sharing" || period === "multi-day";
}

export function isCalendarBarPeriod(period: DetailChartPeriod): period is CalendarBarPeriod {
  return period === "daily" || period === "weekly" || period === "monthly";
}

export function periodLabel(period: DetailChartPeriod): string {
  return DETAIL_PERIOD_LABELS[period];
}

export function readDetailPeriodVisibility(): DetailChartPeriod[] {
  if (typeof window === "undefined") return [...DETAIL_PERIOD_ORDER];
  try {
    const saved = window.localStorage.getItem(DETAIL_PERIOD_VISIBILITY_KEY);
    const raw = saved ?? window.localStorage.getItem(legacyVisibilityKey);
    if (!raw) return [...DETAIL_PERIOD_ORDER];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DETAIL_PERIOD_ORDER];
    return DETAIL_PERIOD_ORDER.filter((period) => parsed.includes(period) || (saved === null && newPeriods.includes(period)));
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof DOMException)) throw error;
    return [...DETAIL_PERIOD_ORDER];
  }
}

export function saveDetailPeriodVisibility(periods: readonly DetailChartPeriod[]): void {
  if (typeof window === "undefined") return;
  const visible = DETAIL_PERIOD_ORDER.filter((period) => periods.includes(period));
  window.localStorage.setItem(DETAIL_PERIOD_VISIBILITY_KEY, JSON.stringify(visible));
  notifyDetailPeriodVisibilityChange(visible);
}

export function notifyDetailPeriodVisibilityChange(periods: readonly DetailChartPeriod[]): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("starseeker:detail-period-visibility-change", { detail: [...periods] }));
}

export function detailViewKey(symbol: string | undefined, panelId: number, period: DetailChartPeriod): string {
  return `${symbol ?? ""}:${panelId}:${period}`;
}

export type SessionDateRow = Pick<DailyBar, "date"> & {
  session_date?: string | null;
};

/** 新图在首批数据中找目标交易日的最后一根，找不到时沿用默认视角。 */
export function initialPanelEndDate(rows: readonly SessionDateRow[], targetDate?: string): string | null {
  if (!targetDate) return null;
  const targetSession = targetDate.slice(0, 10);
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    const session = row.session_date ?? row.date.slice(0, 10);
    if (session === targetSession) return row.date;
    if (session < targetSession) break;
  }
  return null;
}
