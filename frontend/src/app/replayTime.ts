const DAY_KEY_BASE = 1_000_000_000;

export function isReplayDayKey(value: string) {
  return /^[0-9]{10}(?:T|$)/.test(value);
}

export function replayDayKey(day: number) {
  const key = DAY_KEY_BASE + day;
  return Number.isInteger(key) && key >= 0 && key <= 9_999_999_999 ? String(key).padStart(10, "0") : null;
}

export function formatReplayDay(value: string) {
  const day = value.slice(0, 10);
  return isReplayDayKey(day) ? String(Number(day) - DAY_KEY_BASE) : day;
}

export function formatReplayTimestamp(value: string) {
  if (!isReplayDayKey(value)) return value.slice(0, 16).replace("T", " ");
  return value.length > 10 ? `${formatReplayDay(value)} ${value.slice(11, 16)}` : formatReplayDay(value);
}
