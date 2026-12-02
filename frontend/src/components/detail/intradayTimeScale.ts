import type { IntradayInterval } from "../../app/detailApi";
import type { ViewportRange } from "./chartViewport";

type IntradayTimeLabel = {
  date: string;
  text: string;
  isMajor: boolean;
  left: number;
  width: number;
};

type OpeningLabel = IntradayTimeLabel & { offset: number };

type IntradayTimeScaleOptions = {
  timestamps: readonly string[];
  range: ViewportRange;
  interval: IntradayInterval;
  width: number;
  barSpacing: number;
  measureText: (text: string) => number;
  formatDay?: (date: string) => string;
};

export const INTRADAY_SESSION_OPENINGS = {
  "1min": { morning: "09:30", afternoon: "13:01" },
  "5min": { morning: "09:35", afternoon: "13:05" },
  "15min": { morning: "09:45", afternoon: "13:15" },
  "30min": { morning: "10:00", afternoon: "13:30" },
  "60min": { morning: "10:00", afternoon: "14:00" },
} satisfies Record<IntradayInterval, { morning: string; afternoon: string }>;

const LEFT_INSET = 20;
const LABEL_GAP = 3;

function labelsOverlap(left: IntradayTimeLabel, right: IntradayTimeLabel): boolean {
  return left.left < right.left + right.width + LABEL_GAP
    && right.left < left.left + left.width + LABEL_GAP;
}

export function buildIntradayTimeLabels({
  timestamps, range, interval, width, barSpacing, measureText, formatDay,
}: IntradayTimeScaleOptions): IntradayTimeLabel[] {
  if (width <= LEFT_INSET || range.visibleBars === 0) return [];

  const opening = INTRADAY_SESSION_OPENINGS[interval];
  const spacing = Math.min(barSpacing, width);
  const firstCenter = width - (range.visibleBars - 0.5) * spacing;
  const morningLabels: OpeningLabel[] = [];
  const afternoonLabels: OpeningLabel[] = [];
  const candidates: IntradayTimeLabel[] = [];
  let widestLabel = 0;
  for (let index = range.startIndex; index <= range.endIndex; index += 1) {
    const offset = index - range.startIndex;
    const date = timestamps[index];
    const time = date.slice(11, 16);
    const isFirstMinute = interval === "1min" && time === "09:31"
      && timestamps[index - 1]?.slice(0, 10) !== date.slice(0, 10);
    const isMorning = time === opening.morning || isFirstMinute;
    const isAfternoon = time === opening.afternoon;
    const text = isMorning ? (formatDay?.(date) ?? `${date.slice(5, 7)}/${date.slice(8, 10)}`) : time;
    const labelWidth = measureText(text);
    const center = firstCenter + offset * spacing;
    const left = center - labelWidth / 2;
    const isMajor = isMorning || isAfternoon;
    const label = { date, text, isMajor, left, width: labelWidth };
    candidates.push(label);
    if (labelWidth > width - LEFT_INSET) continue;
    widestLabel = Math.max(widestLabel, labelWidth);
    if (isMajor) {
      const openingLabel = { ...label, offset, left: Math.max(LEFT_INSET, Math.min(left, width - labelWidth)) };
      (isMorning ? morningLabels : afternoonLabels).push(openingLabel);
    }
  }

  const openings: OpeningLabel[] = [];
  for (const label of [...morningLabels, ...afternoonLabels]) {
    if (!openings.some((other) => labelsOverlap(label, other))) openings.push(label);
  }
  openings.sort((left, right) => left.offset - right.offset);

  const stride = Math.max(1, Math.ceil((widestLabel + LABEL_GAP) / spacing));
  const labels: IntradayTimeLabel[] = [...openings];
  const fitsTrack = (label: IntradayTimeLabel) => label.left >= LEFT_INSET && label.left + label.width <= width;
  const addTime = (offset: number, left?: OpeningLabel, right?: OpeningLabel) => {
    const label = candidates[offset];
    if (label.isMajor || !fitsTrack(label) || (left && labelsOverlap(label, left)) || (right && labelsOverlap(label, right))) return;
    labels.push(label);
  };

  const first = openings[0];
  if (!first) {
    const start = candidates.findIndex((label) => !label.isMajor && fitsTrack(label));
    if (start < 0) return [];
    for (let offset = start; offset < candidates.length; offset += stride) addTime(offset);
    return labels;
  }

  for (let offset = first.offset - stride; offset >= 0; offset -= stride) addTime(offset, undefined, first);

  // 两个开盘点之间均分 K 线槽位，余数分散到各段。
  for (let index = 1; index < openings.length; index += 1) {
    const left = openings[index - 1];
    const right = openings[index];
    const bars = right.offset - left.offset;
    const gaps = Math.floor(bars / stride);
    for (let step = 1; step < gaps; step += 1) {
      addTime(left.offset + Math.round(step * bars / gaps), left, right);
    }
  }

  const last = openings[openings.length - 1];
  for (let offset = last.offset + stride; offset < candidates.length; offset += stride) {
    addTime(offset, last);
  }
  return labels.sort((left, right) => left.left - right.left);
}
