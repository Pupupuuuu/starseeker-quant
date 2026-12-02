import assert from "node:assert/strict";
import test from "node:test";
import {
  chartDropDirection, chartLayoutGeometry, chartPanels, closeChartPanel, DEFAULT_DETAIL_CHART_LAYOUT,
  resizeChartSplit, splitChartPanel, workspaceDropDirection, wrapChartLayout,
} from "../src/components/detail/chartLayoutTree.ts";
import { detailPlotLayout } from "../src/components/detail/detailPlotLayout.ts";
import { buildDateScale } from "../src/components/detail/dateScale.ts";

const viewport = { width: 1200, height: 900 };

test("同一棵分割树支持横排、竖排和混排，第四图不加入", () => {
  const columns = splitChartPanel(DEFAULT_DETAIL_CHART_LAYOUT, 0, "right");
  const rows = splitChartPanel(DEFAULT_DETAIL_CHART_LAYOUT, 0, "bottom");
  const horizontal = splitChartPanel(columns, 1, "left");
  const vertical = splitChartPanel(rows, 1, "bottom");
  const mixed = splitChartPanel(columns, 1, "top");
  assert.deepEqual(chartPanels(horizontal.root).map(({ id }) => id), [0, 2, 1]);
  assert.deepEqual(chartPanels(vertical.root).map(({ period }) => period), ["daily", "1min", "5min"]);
  assert.ok(chartLayoutGeometry(horizontal, viewport).panels.every(({ area }) => area.height === viewport.height));
  assert.ok(chartLayoutGeometry(vertical, viewport).panels.every(({ area }) => area.width === viewport.width));
  const [main, upper, lower] = chartLayoutGeometry(mixed, viewport).panels.map(({ area }) => area);
  assert.equal(main.height, viewport.height);
  assert.equal(upper.left, lower.left);
  assert.ok(upper.top < lower.top);
  assert.equal(splitChartPanel(mixed, 2, "top"), mixed);
});

test("工作区左侧落点把上下两图整体放到右侧", () => {
  const vertical = splitChartPanel(DEFAULT_DETAIL_CHART_LAYOUT, 0, "bottom");
  const wrapped = wrapChartLayout(vertical, "left");
  const geometry = chartLayoutGeometry(wrapped, viewport);
  const panels = geometry.panels;

  assert.deepEqual(chartPanels(wrapped.root).map(({ id }) => id), [2, 0, 1]);
  assert.equal(panels[0].panel.id, 2);
  assert.equal(panels[0].area.left, 0);
  assert.equal(panels[0].area.top, 0);
  assert.equal(panels[0].area.height, viewport.height);
  assert.equal(panels[1].area.left, panels[2].area.left);
  assert.equal(panels[1].area.width, panels[2].area.width);
  assert.equal(panels[1].area.top, 0);
  assert.ok(panels[2].area.top > panels[1].area.top);
  assert.equal(panels[1].panel.id, 0);
  assert.equal(panels[2].panel.id, 1);
});

test("工作区四个外侧方向都能包裹现有布局", () => {
  const horizontal = splitChartPanel(DEFAULT_DETAIL_CHART_LAYOUT, 0, "right");
  const vertical = splitChartPanel(DEFAULT_DETAIL_CHART_LAYOUT, 0, "bottom");
  const top = chartLayoutGeometry(wrapChartLayout(horizontal, "top"), viewport).panels;
  const bottom = chartLayoutGeometry(wrapChartLayout(horizontal, "bottom"), viewport).panels;
  const right = chartLayoutGeometry(wrapChartLayout(vertical, "right"), viewport).panels;

  assert.equal(top[0].panel.id, 2);
  assert.equal(top[0].area.width, viewport.width);
  assert.equal(top[1].area.top, top[2].area.top);
  assert.equal(top[1].area.top > top[0].area.top, true);
  assert.equal(bottom[2].panel.id, 2);
  assert.equal(bottom[2].area.width, viewport.width);
  assert.equal(bottom[0].area.top, bottom[1].area.top);
  assert.equal(bottom[2].area.top > bottom[1].area.top, true);
  assert.equal(right[0].area.left, right[1].area.left);
  assert.equal(right[0].area.top, 0);
  assert.equal(right[0].area.top, right[2].area.top);
  assert.equal(right[1].area.top > right[0].area.top, true);
  assert.equal(right[2].area.left > right[0].area.left, true);
});

test("外层和内层分隔线分别调整左右宽度与右侧上下高度", () => {
  const vertical = splitChartPanel(DEFAULT_DETAIL_CHART_LAYOUT, 0, "bottom");
  const wrapped = wrapChartLayout(vertical, "left");
  const initial = chartLayoutGeometry(wrapped, viewport);
  const outer = initial.separators.find((separator) => separator.axis === "horizontal");
  const inner = initial.separators.find((separator) => separator.axis === "vertical");
  assert.ok(outer && inner);

  const outerResized = chartLayoutGeometry(resizeChartSplit(wrapped, outer.id, 0.65), viewport);
  assert.ok(outerResized.panels[0].area.width > initial.panels[0].area.width);
  assert.equal(outerResized.panels[1].area.height, initial.panels[1].area.height);
  assert.equal(outerResized.panels[2].area.height, initial.panels[2].area.height);

  const innerResized = chartLayoutGeometry(resizeChartSplit(wrapped, inner.id, 0.7), viewport);
  assert.equal(innerResized.panels[0].area.width, initial.panels[0].area.width);
  assert.ok(innerResized.panels[1].area.height > initial.panels[1].area.height);
  assert.ok(innerResized.panels[2].area.height < initial.panels[2].area.height);
});

test("局部分隔线只调整同组两图，关闭后同组补位，最后一图保留", () => {
  const columns = splitChartPanel(DEFAULT_DETAIL_CHART_LAYOUT, 0, "right");
  const mixed = splitChartPanel(columns, 1, "bottom");
  const original = chartLayoutGeometry(mixed, viewport);
  const resized = chartLayoutGeometry(resizeChartSplit(mixed, 2, 0.6), viewport);
  assert.deepEqual(resized.panels[0], original.panels[0]);
  assert.ok(resized.panels[1].area.height > original.panels[1].area.height);
  assert.ok(resized.panels[2].area.height < original.panels[2].area.height);
  const closed = closeChartPanel(mixed, 1);
  const remaining = chartLayoutGeometry(closed, viewport).panels;
  assert.deepEqual(remaining[0], original.panels[0]);
  assert.equal(remaining[1].panel.id, 2);
  assert.equal(remaining[1].area.height, viewport.height);
  const single = closeChartPanel(closed, 0);
  assert.equal(closeChartPanel(single, 2), single);
  assert.deepEqual(chartLayoutGeometry(single, viewport).panels[0].area, { left: 0, top: 0, ...viewport });
});

test("窄窗仍保留图表最小尺寸，只有四周边缘是有效落点", () => {
  const three = splitChartPanel(splitChartPanel(DEFAULT_DETAIL_CHART_LAYOUT, 0, "bottom"), 1, "bottom");
  const geometry = chartLayoutGeometry(resizeChartSplit(three, 1, 0.98), { width: 300, height: 540 });
  assert.ok(geometry.height > 540);
  assert.equal(geometry.panels.at(-1)?.area.height, geometry.panels[0].area.height);
  const panel = geometry.panels[0].area;
  assert.equal(chartDropDirection(panel, 150, 120), undefined);
  assert.equal(chartDropDirection(panel, 6, 120), "left");
  assert.equal(chartDropDirection(panel, 294, 120), "right");
  assert.equal(chartDropDirection(panel, 150, 4), "top");
  assert.equal(chartDropDirection(panel, 150, 220), "bottom");
  assert.equal(chartDropDirection(panel, 150, 231), undefined);
});

test("工作区左右外侧独立于叶子图边缘落点", () => {
  assert.equal(workspaceDropDirection(1200, 900, 0, 450), "left");
  assert.equal(workspaceDropDirection(1200, 900, 32, 450), "left");
  assert.equal(workspaceDropDirection(1200, 900, 600, 450), undefined);
  assert.equal(workspaceDropDirection(1200, 900, 1168, 450), "right");
  assert.equal(workspaceDropDirection(1200, 900, 1199, 450), "right");
  assert.equal(workspaceDropDirection(1200, 900, 600, 0), "top");
  assert.equal(workspaceDropDirection(1200, 900, 600, 32), "top");
  assert.equal(workspaceDropDirection(1200, 900, 600, 868), "bottom");
  assert.equal(workspaceDropDirection(1200, 900, 600, 899), "bottom");
  assert.equal(workspaceDropDirection(1200, 900, 1200, 450), undefined);
  assert.equal(workspaceDropDirection(1200, 900, -1, 450), undefined);
});

test("角落同时靠近两个外侧时，选择距离更近的方向", () => {
  assert.equal(workspaceDropDirection(1200, 900, 4, 40), "left");
  assert.equal(workspaceDropDirection(1200, 900, 40, 4), "top");
  assert.equal(workspaceDropDirection(1200, 900, 1196, 896), "right");
});

test("紧凑和常规尺寸都给主图、指标读数和全部副图分配各自的空间", () => {
  for (const height of [140, 184, 580]) {
    for (const number of [0, 2, 4]) {
      const layout = detailPlotLayout(height, number);
      assert.ok(layout.main.height > 0);
      assert.equal(layout.subs.length, number);
      let end = layout.main.top + layout.main.height;
      for (const plot of layout.subs) {
        assert.ok(plot.readoutTop >= end && plot.top >= plot.readoutTop + 14);
        assert.ok(plot.height > 0);
        end = plot.top + plot.height;
      }
      assert.ok(end <= height - 4);
    }
  }
  const compact = detailPlotLayout(165, 2);
  assert.ok(compact.main.height >= 70);
  assert.ok(compact.subs.every((plot) => plot.height >= 24));
});

test("图表宽度不足时可省略重叠刻度并保留缩放间距", () => {
  const options = {
    dates: ["2020-01-02", "2021-01-04", "2022-01-04", "2023-01-03", "2024-01-02"],
    range: { startIndex: 0, endIndex: 4, visibleBars: 5, requestedBars: 5 },
    width: 65, barSpacing: 12, measureText: (text: string) => text.length * 6,
  };
  const original = buildDateScale(options);
  const compact = buildDateScale({ ...options, preserveBarSpacing: true });
  assert.equal(original.fits, false);
  assert.equal(compact.fits, true);
  assert.equal(compact.minimumBarSpacing, original.minimumBarSpacing);
  assert.ok(compact.labels.length > 0 && compact.labels.length < original.labels.length);
  assert.ok(compact.labels.every((label) => original.labels.some((candidate) => candidate.left === label.left && candidate.date === label.date)));
});
