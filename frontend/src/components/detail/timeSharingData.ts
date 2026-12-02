import type { TimeSharingResponse, TimeSharingRow } from "../../app/detailApi.ts";

const sessionDividers = [
  { time: "10:30", label: "10:30", midday: false },
  { time: "13:00", label: "11:30 / 13:00", midday: true },
  { time: "14:00", label: "14:00", midday: false },
] as const;

export function buildTimeSharingSlots(sessions: TimeSharingResponse["sessions"]) {
  const slots: Array<TimeSharingRow | null> = [];
  const segments = sessions.map(({ date, rows }, index) => {
    if (index > 0) slots.push(null);
    const start = slots.length;
    slots.push(...rows);
    const dividers = sessionDividers.flatMap(({ time, label, midday }) => {
      const minuteIndex = rows.findIndex((row) => {
        const clock = row.date.slice(11, 16);
        return midday ? clock >= time : clock === time;
      });
      if (minuteIndex <= 0) return [];
      // 午休线放在早盘末点和午盘首点之间，整点线对齐对应的分钟点。
      return [{ label, midday, position: start + minuteIndex + (midday ? 0 : 0.5) }];
    });
    return { date, start, end: slots.length, dividers };
  });
  return { slots, segments };
}

export function timeSharingPercent(price: number | null, baseline: number | null) {
  if (price === null || baseline === null || baseline <= 0) return null;
  return (price - baseline) / baseline * 100;
}

export function timeSharingPriceScale(slots: Array<TimeSharingRow | null>, baseline: number | null) {
  let low = baseline ?? Infinity;
  let high = baseline ?? -Infinity;
  for (const row of slots) {
    if (!row) continue;
    for (const value of [row.price, row.average]) {
      if (value === null) continue;
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
  }
  if (!Number.isFinite(low) || !Number.isFinite(high)) return { min: 0, max: 1, interval: 0.25 };
  const center = baseline ?? (high + low) / 2;
  const halfSpan = Math.max(high - center, center - low, 0.02);
  const interval = Math.ceil(halfSpan * 1.05 / 2 * 100) / 100;
  return { min: center - 2 * interval, max: center + 2 * interval, interval };
}

export function timeSharingLineValues(values: Array<number | null>) {
  return values.map((value, index) => ({
    value,
    symbol: value !== null && values[index - 1] == null && values[index + 1] == null ? "circle" : "none",
  }));
}
