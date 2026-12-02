import type { ViewportRange } from "./chartViewport";

export type DateScaleUnit = "day" | "month" | "year";

export type DateScaleLabel = {
  index: number;
  date: string;
  text: string;
  isMajor: boolean;
  left: number;
  width: number;
};

export type DateScale = {
  unit: DateScaleUnit;
  labels: DateScaleLabel[];
  fits: boolean;
  minimumBarSpacing: number | null;
};

type DateScaleOptions = {
  dates: readonly string[];
  range: ViewportRange;
  width: number;
  barSpacing: number;
  measureText: (text: string) => number;
  leftInset?: number;
  labelGap?: number;
  preserveBarSpacing?: boolean;
  formatDay?: (date: string) => string;
};

function createLabels(
  unit: DateScaleUnit,
  { dates, range, width, barSpacing, measureText, leftInset = 20 }: DateScaleOptions,
): DateScaleLabel[] {
  const labels: DateScaleLabel[] = [];
  const spacing = Math.min(barSpacing, width);
  const start = width - range.visibleBars * spacing;

  for (let index = range.startIndex; index <= range.endIndex; index += 1) {
    const date = dates[index];
    const previous = dates[index - 1];
    const isNewYear = previous !== undefined && date.slice(0, 4) !== previous.slice(0, 4);
    const isNewMonth = previous !== undefined && date.slice(0, 7) !== previous.slice(0, 7);
    let text: string;
    let isMajor: boolean;

    if (unit === "year") {
      if (!isNewYear) continue;
      text = date.slice(0, 4);
      isMajor = true;
    } else if (unit === "month") {
      if (!isNewMonth) continue;
      text = isNewYear ? date.slice(0, 4) : date.slice(5, 7);
      isMajor = isNewYear;
    } else {
      text = isNewYear ? date.slice(0, 4) : isNewMonth ? date.slice(5, 7) : date.slice(8, 10);
      isMajor = isNewYear || isNewMonth;
    }

    const labelWidth = measureText(text);
    const center = start + (index - range.startIndex + 0.5) * spacing;
    // 两端向内移动完整标签；碰撞由整档判断，不能因此丢掉某个交易日。
    const left = Math.max(leftInset, Math.min(center - labelWidth / 2, width - labelWidth));
    labels.push({ index, date, text, isMajor, left, width: labelWidth });
  }

  return labels;
}

function labelsFit(labels: DateScaleLabel[], width: number, labelGap: number): boolean {
  return labels.every((label, index) => label.left + label.width <= width
    && (index === 0 || label.left >= labels[index - 1].left + labels[index - 1].width + labelGap));
}

export function buildDateScale(options: DateScaleOptions): DateScale {
  const { range, width, barSpacing, leftInset = 20, labelGap = 3 } = options;
  if (range.visibleBars === 0 || width <= 0) {
    return { unit: "day", labels: [], fits: true, minimumBarSpacing: null };
  }

  if (options.formatDay) {
    const { dates, formatDay, measureText } = options;
    const labels: DateScaleLabel[] = [];
    const spacing = Math.min(barSpacing, width);
    let edge = width + labelGap;
    // 从右向左筛选，最接近回放时点的数字优先保留。
    for (let index = range.endIndex; index >= range.startIndex; index -= 1) {
      const date = dates[index];
      const text = formatDay(date);
      const labelWidth = measureText(text);
      const center = width - (range.endIndex - index + 0.5) * spacing;
      const left = Math.max(leftInset, Math.min(center - labelWidth / 2, width - labelWidth));
      if (left + labelWidth + labelGap > edge) continue;
      labels.push({ index, date, text, isMajor: text === "1", left, width: labelWidth });
      edge = left;
    }
    return { unit: "day", labels: labels.reverse(), fits: true, minimumBarSpacing: null };
  }

  let labels: DateScaleLabel[] = [];
  for (const unit of ["day", "month", "year"] as const) {
    labels = createLabels(unit, options);
    if (labelsFit(labels, width, labelGap)) {
      return { unit, labels, fits: true, minimumBarSpacing: null };
    }
  }

  // 计算缩小下限；需要保留视角时只省略重叠的标签，保留其余年份的位置。
  const totalWidth = labels.reduce((total, label) => total + label.width, 0)
    + Math.max(0, labels.length - 1) * labelGap;
  const spacingRatio = labels.slice(1).reduce((ratio, label, index) => {
    const previous = labels[index];
    const required = (previous.width + label.width) / 2 + labelGap;
    const distance = (label.index - previous.index) * barSpacing;
    return Math.max(ratio, required / distance);
  }, Math.max(1, totalWidth / (width - leftInset)));

  const minimumBarSpacing = width >= leftInset + Math.max(...labels.map((label) => label.width))
    ? barSpacing * spacingRatio * 1.03 : null;
  if (options.preserveBarSpacing) {
    const visible: DateScaleLabel[] = [];
    for (const label of labels) {
      const previous = visible.at(-1);
      if (label.left + label.width <= width && (!previous || label.left >= previous.left + previous.width + labelGap)) {
        visible.push(label);
      }
    }
    return { unit: "year", labels: visible, fits: true, minimumBarSpacing };
  }
  return {
    unit: "year",
    labels,
    fits: false,
    minimumBarSpacing,
  };
}
