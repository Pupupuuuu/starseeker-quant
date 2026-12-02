// 当前视图可继续分页。切走后只保留有界的近期数据。
export const DETAIL_CACHED_BAR_LIMIT = 4_000;

export function createDetailPeriodCache<Period, Data>() {
  const entries = new Map<Period, { version: string; data: Data }>();

  return {
    read(period: Period, version: string): Data | undefined {
      const entry = entries.get(period);
      return entry?.version === version ? entry.data : undefined;
    },
    write(period: Period, version: string, data: Data) {
      entries.set(period, { version, data });
    },
    invalidate(period: Period, version: string) {
      if (entries.get(period)?.version === version) entries.delete(period);
    },
  };
}
