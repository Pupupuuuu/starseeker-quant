import type { CalendarBarPeriod } from "../../app/detailApi";
import type { DetailSignalRange } from "../../app/detailNavigation";

export function detailSignalBucket(date: string, period?: CalendarBarPeriod): string {
  const day = date.slice(0, 10);
  if (period === "monthly") return day.slice(0, 7);
  if (period !== "weekly") return day;
  const monday = new Date(`${day}T00:00:00Z`);
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  return monday.toISOString().slice(0, 10);
}

function signalBuckets(signal: DetailSignalRange, period?: CalendarBarPeriod) {
  return {
    start: detailSignalBucket(signal.startDate, period),
    end: detailSignalBucket(signal.endDate, period),
  };
}

function bound(buckets: readonly string[], target: string, afterEqual = false): number {
  let start = 0;
  let end = buckets.length;
  while (start < end) {
    const middle = (start + end) >>> 1;
    if (buckets[middle] < target || (afterEqual && buckets[middle] === target)) start = middle + 1;
    else end = middle;
  }
  return start;
}

export function projectDetailSignals(
  rows: readonly { date: string }[],
  signals: readonly DetailSignalRange[],
  period?: CalendarBarPeriod,
) {
  if (!rows.length || !signals.length) return [];
  const buckets = rows.map(({ date }) => detailSignalBucket(date, period));
  return signals.flatMap((signal) => {
    const { start, end } = signalBuckets(signal, period);
    const startIndex = bound(buckets, start);
    const endIndex = bound(buckets, end, true) - 1;
    // 跨过缺失桶时只在真实存在的 K 线上标记。
    return startIndex <= endIndex ? [{ signal, startIndex, endIndex }] : [];
  });
}

export function detailSignalsAtDate(
  signals: readonly DetailSignalRange[],
  date: string,
  period?: CalendarBarPeriod,
): DetailSignalRange[] {
  if (!signals.length) return [];
  const bucket = detailSignalBucket(date, period);
  return signals.filter((signal) => {
    const { start, end } = signalBuckets(signal, period);
    return start <= bucket && bucket <= end;
  });
}
