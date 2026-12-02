type PlotHeight = { top: number; height: number };

export function detailPlotLayout(height: number, subChartCount: number) {
  const preferredMinimum = 190 + subChartCount * 74 + Math.max(0, subChartCount - 1) * 6;
  const compact = height < preferredMinimum;
  const top = compact ? 4 : 6;
  const bottom = 4;
  const header = compact ? 14 : 18;
  const gap = compact ? 2 : 6;
  const available = Math.max(0, height - top - bottom);
  const plotSpace = Math.max(0, available - subChartCount * header - Math.max(0, subChartCount - 1) * gap);
  const subHeight = subChartCount === 0 ? 0 : compact
    ? Math.floor(plotSpace / (subChartCount + 2.5))
    : Math.min(100, Math.floor((plotSpace - 180) / subChartCount));
  const main: PlotHeight = { top, height: plotSpace - subChartCount * subHeight };
  const subs = Array.from({ length: subChartCount }, (_, index) => {
    const headerTop = top + main.height + index * (header + subHeight + gap);
    return { top: headerTop + header, height: subHeight, readoutTop: headerTop + (compact ? 0 : 3) };
  });
  return { main, subs, compact };
}
