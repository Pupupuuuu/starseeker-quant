import type { DetailChartPeriod } from "./chartPanelState.ts";

export type ChartPanel = { id: number; period: DetailChartPeriod };
type SplitAxis = "horizontal" | "vertical";
export type SplitDirection = "left" | "right" | "top" | "bottom";
type SplitNode = { id: number; axis: SplitAxis; ratio: number; first: LayoutNode; second: LayoutNode };
type LayoutNode = ChartPanel | SplitNode;
export type DetailChartLayoutState = { root: LayoutNode; nextId: number };

type Size = { width: number; height: number };
export type ChartArea = Size & { left: number; top: number };
export type ChartSeparator = {
  id: number;
  axis: SplitAxis;
  area: ChartArea;
  available: number;
  position: number;
  min: number;
  max: number;
};

const GAP = 7;
const PANEL_MINIMUM = { width: 280, height: 230 };
export const MAX_DETAIL_CHARTS = 3;
export const DEFAULT_DETAIL_CHART_LAYOUT: DetailChartLayoutState = { root: { id: 0, period: "daily" }, nextId: 1 };

export function chartPanels(node: LayoutNode): ChartPanel[] {
  return "period" in node ? [node] : [...chartPanels(node.first), ...chartPanels(node.second)];
}

function updatePanel(node: LayoutNode, id: number, update: (panel: ChartPanel) => LayoutNode | null): LayoutNode | null {
  if ("period" in node) return node.id === id ? update(node) : node;
  const first = updatePanel(node.first, id, update);
  const second = updatePanel(node.second, id, update);
  if (!first || !second) return first ?? second;
  return { ...node, first, second };
}

export function splitChartPanel(layout: DetailChartLayoutState, id: number, direction: SplitDirection): DetailChartLayoutState {
  const panels = chartPanels(layout.root);
  if (panels.length >= MAX_DETAIL_CHARTS || !panels.some((panel) => panel.id === id)) return layout;
  const newPanel: ChartPanel = { id: layout.nextId, period: panels.length === 1 ? "1min" : "5min" };
  const before = direction === "left" || direction === "top";
  const root = updatePanel(layout.root, id, (panel) => ({
    id: newPanel.id,
    axis: direction === "left" || direction === "right" ? "horizontal" : "vertical",
    ratio: 0.5,
    first: before ? newPanel : panel,
    second: before ? panel : newPanel,
  }));
  return root ? { root, nextId: layout.nextId + 1 } : layout;
}

/** 将已有布局作为整体放到新图的一侧，保留原布局树和其中的面板 ID。 */
export function wrapChartLayout(
  layout: DetailChartLayoutState,
  direction: SplitDirection,
): DetailChartLayoutState {
  const panels = chartPanels(layout.root);
  if (panels.length >= MAX_DETAIL_CHARTS) return layout;
  const newPanel: ChartPanel = { id: layout.nextId, period: panels.length === 1 ? "1min" : "5min" };
  const horizontal = direction === "left" || direction === "right";
  const before = direction === "left" || direction === "top";
  const newRoot: SplitNode = {
    id: newPanel.id,
    axis: horizontal ? "horizontal" : "vertical",
    ratio: 0.5,
    first: before ? newPanel : layout.root,
    second: before ? layout.root : newPanel,
  };
  return { root: newRoot, nextId: layout.nextId + 1 };
}

export function workspaceDropDirection(width: number, height: number, x: number, y: number): SplitDirection | undefined {
  const horizontalEdge = Math.min(48, Math.max(24, width * 0.04));
  const verticalEdge = Math.min(48, Math.max(24, height * 0.04));
  const candidates: Array<{ direction: SplitDirection; distance: number }> = [];
  if (x >= 0 && x <= horizontalEdge) candidates.push({ direction: "left", distance: x });
  if (x >= width - horizontalEdge && x < width) candidates.push({ direction: "right", distance: width - x });
  if (y >= 0 && y <= verticalEdge) candidates.push({ direction: "top", distance: y });
  if (y >= height - verticalEdge && y < height) candidates.push({ direction: "bottom", distance: height - y });
  return candidates.sort((first, second) => first.distance - second.distance)[0]?.direction;
}

export function closeChartPanel(layout: DetailChartLayoutState, id: number): DetailChartLayoutState {
  const root = updatePanel(layout.root, id, () => null);
  return root ? { ...layout, root } : layout;
}

export function resizeChartSplit(layout: DetailChartLayoutState, id: number, ratio: number): DetailChartLayoutState {
  function resize(node: LayoutNode): LayoutNode {
    if ("period" in node) return node;
    if (node.id === id) return { ...node, ratio };
    return { ...node, first: resize(node.first), second: resize(node.second) };
  }
  return { ...layout, root: resize(layout.root) };
}

function minimumSize(node: LayoutNode): Size {
  if ("period" in node) return PANEL_MINIMUM;
  const first = minimumSize(node.first);
  const second = minimumSize(node.second);
  return node.axis === "horizontal"
    ? { width: first.width + second.width + GAP, height: Math.max(first.height, second.height) }
    : { width: Math.max(first.width, second.width), height: first.height + second.height + GAP };
}

export function chartLayoutGeometry(layout: DetailChartLayoutState, viewport: Size) {
  const minimum = minimumSize(layout.root);
  const width = Math.max(viewport.width, minimum.width);
  const height = Math.max(viewport.height, minimum.height);
  const panels: Array<{ panel: ChartPanel; area: ChartArea }> = [];
  const separators: ChartSeparator[] = [];

  function place(node: LayoutNode, area: ChartArea) {
    if ("period" in node) {
      panels.push({ panel: node, area });
      return;
    }
    const horizontal = node.axis === "horizontal";
    const dimension = horizontal ? "width" : "height";
    const offset = horizontal ? "left" : "top";
    const available = area[dimension] - GAP;
    const min = minimumSize(node.first)[dimension];
    const max = available - minimumSize(node.second)[dimension];
    const position = Math.min(max, Math.max(min, Math.round(available * node.ratio)));
    const afterGap = position + GAP;
    separators.push({ id: node.id, axis: node.axis, available, position, min, max,
      area: { ...area, [offset]: area[offset] + position, [dimension]: GAP } });
    place(node.first, { ...area, [dimension]: position });
    place(node.second, { ...area, [offset]: area[offset] + afterGap, [dimension]: available - position });
  }

  place(layout.root, { left: 0, top: 0, width, height });
  return { width, height, panels, separators };
}

export function chartDropDirection(area: ChartArea, x: number, y: number): SplitDirection | undefined {
  const horizontal = (x - area.left) / area.width;
  const vertical = (y - area.top) / area.height;
  if (horizontal < 0 || horizontal >= 1 || vertical < 0 || vertical >= 1) return;
  const xEdge = Math.min(horizontal, 1 - horizontal);
  const yEdge = Math.min(vertical, 1 - vertical);
  if (Math.min(xEdge, yEdge) > 1 / 3) return;
  if (xEdge < yEdge) return horizontal < 0.5 ? "left" : "right";
  return vertical < 0.5 ? "top" : "bottom";
}
