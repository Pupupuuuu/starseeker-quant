import { formatReplayDay, replayDayKey } from "../../app/replayTime.ts";

export function createBlindDrawingDates(firstDay: number, dates: readonly string[]) {
  const keys = new Map(dates.map((date, index) => [date, replayDayKey(firstDay + index)]));
  return {
    toChart(value: string) {
      const index = Number(formatReplayDay(value)) - firstDay;
      return dates[index] ? dates[index] + value.slice(10) : null;
    },
    toStorage(value: string) {
      const key = keys.get(value.slice(0, 10));
      return key ? key + value.slice(10) : null;
    },
  };
}
