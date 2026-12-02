export const DETAIL_INITIAL_PAGE_SIZE = 300;
export const DETAIL_HISTORY_PAGE_SIZE = 300;
export const DETAIL_MAX_PAGE_SIZE = 1000;
export const DETAIL_PREFETCH_THRESHOLD = 150;
export const DETAIL_HISTORY_BUFFER = 300;

export function getDetailHistoryRequestSize({
  hasMore, availableBeforeEnd, requestedBars, pendingPanBars = 0, filling = false,
}: {
  hasMore: boolean;
  availableBeforeEnd: number;
  requestedBars: number;
  pendingPanBars?: number;
  filling?: boolean;
}): number {
  if (!hasMore || availableBeforeEnd <= 0) return 0;
  const remaining = availableBeforeEnd - requestedBars - pendingPanBars;
  if (remaining >= DETAIL_HISTORY_BUFFER || (!filling && remaining > DETAIL_PREFETCH_THRESHOLD)) return 0;
  const missing = DETAIL_HISTORY_BUFFER - remaining;
  return Math.min(DETAIL_MAX_PAGE_SIZE, Math.max(DETAIL_HISTORY_PAGE_SIZE, Math.ceil(missing / 100) * 100));
}

export function mergeDetailRows<T extends { date: string }>(current: readonly T[], prefix: readonly T[]): T[] {
  const merged: T[] = [];
  let currentIndex = 0;
  let prefixIndex = 0;
  while (currentIndex < current.length || prefixIndex < prefix.length) {
    const existing = current[currentIndex];
    const earlier = prefix[prefixIndex];
    let row: T;
    if (!earlier || (existing && existing.date < earlier.date)) {
      row = existing;
      currentIndex += 1;
    } else if (!existing || earlier.date < existing.date) {
      row = earlier;
      prefixIndex += 1;
    } else {
      // 同一快照的重叠日期沿用已有对象，避免无关数据重新绘制。
      row = existing;
      currentIndex += 1;
      prefixIndex += 1;
    }
    if (merged.at(-1)?.date !== row.date) merged.push(row);
  }
  return merged;
}

export function isSameDetailSource(
  requested: { symbol?: string; snapshotVersion: string | null },
  current: { symbol?: string; snapshotVersion: string | null },
): boolean {
  return requested.symbol === current.symbol && requested.snapshotVersion === current.snapshotVersion;
}

export function getMissingMovingAverageRange(
  dates: readonly string[], covered: { start: string; end: string } | null,
) {
  const start = dates[0];
  const end = dates.at(-1);
  if (!start || !end) return null;
  if (!covered) return { start, end };
  if (start < covered.start) {
    const firstCovered = dates.findIndex((date) => date >= covered.start);
    return { start, end: firstCovered < 0 ? end : dates[firstCovered - 1] };
  }
  const suffixStart = dates.find((date) => date > covered.end);
  return suffixStart ? { start: suffixStart, end } : null;
}
