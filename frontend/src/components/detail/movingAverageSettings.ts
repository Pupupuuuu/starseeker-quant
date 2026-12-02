import { DETAIL_PERIOD_LABELS, type DetailCandlePeriod } from "./chartPanelState";

export type MovingAverageSetting = { period: number | null; enabled: boolean };
export type MovingAverageLine = { slot: number; period: number; color: string };
export type MovingAverageInterval = DetailCandlePeriod;

export const MAX_MOVING_AVERAGE_PERIOD = 10000;
export const MOVING_AVERAGE_COLORS = [
  "#f2f3f5", "#f2d14c", "#d35bd8", "#45bf83", "#4cc7d9",
  "#6b9eff", "#f28a24", "#f48fb1", "#b0bec5", "#aed581",
] as const;

const storageKey = (interval: MovingAverageInterval) => `starseeker.movingAverage.v1.${interval}`;
const defaultPeriods = [5, 10, 20, 30, 60, 120, 250, null, null, null];

function isValidPeriod(period: unknown): period is number {
  return typeof period === "number" && Number.isInteger(period)
    && period >= 1 && period <= MAX_MOVING_AVERAGE_PERIOD;
}

function isValidSettings(value: unknown): value is MovingAverageSetting[] {
  if (!Array.isArray(value) || value.length !== MOVING_AVERAGE_COLORS.length) return false;
  const periods = new Set<number>();
  return value.every((entry: unknown) => {
    if (!entry || typeof entry !== "object") return false;
    const { period, enabled } = entry as Partial<MovingAverageSetting>;
    if (typeof enabled !== "boolean") return false;
    if (period === null) return !enabled;
    if (!isValidPeriod(period) || periods.has(period)) return false;
    periods.add(period);
    return true;
  });
}

export function createDefaultMovingAverageSettings(): MovingAverageSetting[] {
  return defaultPeriods.map((period, slot) => ({ period, enabled: slot < 5 }));
}

export function movingAverageIntervalLabel(interval: MovingAverageInterval): string {
  return DETAIL_PERIOD_LABELS[interval];
}

export function movingAveragePeriodUnit(interval: MovingAverageInterval): string {
  switch (interval) {
    case "daily": return "日";
    case "weekly": return "周";
    case "monthly": return "月";
    default: return "根";
  }
}

export function readMovingAverageSettings(interval: MovingAverageInterval = "daily"): MovingAverageSetting[] {
  try {
    const raw = localStorage.getItem(storageKey(interval));
    if (!raw) return createDefaultMovingAverageSettings();
    const settings: unknown = JSON.parse(raw);
    return isValidSettings(settings) ? settings : createDefaultMovingAverageSettings();
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof DOMException)) throw error;
    return createDefaultMovingAverageSettings();
  }
}

export function saveMovingAverageSettings(
  settings: MovingAverageSetting[], interval: MovingAverageInterval = "daily",
): void {
  if (!isValidSettings(settings)) throw new Error("均线设置无效，请重新设置");
  localStorage.setItem(storageKey(interval), JSON.stringify(settings));
}

export function getMovingAverageLines(settings: MovingAverageSetting[]): MovingAverageLine[] {
  return settings.slice(0, MOVING_AVERAGE_COLORS.length).flatMap(({ period, enabled }, slot) => (
    enabled && isValidPeriod(period) ? [{ slot, period, color: MOVING_AVERAGE_COLORS[slot] }] : []
  ));
}

export function getMovingAveragePeriods(settings: MovingAverageSetting[]): number[] {
  return [...new Set(settings.map(({ period }) => period).filter(isValidPeriod))].sort((left, right) => left - right);
}
