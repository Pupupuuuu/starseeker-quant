import assert from "node:assert/strict";
import test from "node:test";
import { layoutPriceAxisLabels, nearestPriceLabelCenter } from "../src/components/detail/priceAxisLabels.ts";

test("当前价与箱体上下沿靠近时保留当前价位置，十字线使用最近的空位", () => {
  const plot = { top: 10, height: 100 };
  const labels = layoutPriceAxisLabels([{ y: 55 }, { y: 52 }, { y: 57 }], plot);
  assert.deepEqual(labels, [{ y: 52, center: 36 }, { y: 55, center: 55 }, { y: 57, center: 74 }]);
  assert.equal(nearestPriceLabelCenter(56, plot, labels.map(({ center }) => center)), 93);
});

test("标签靠在主图边界时保持可读，越界的价格隐藏", () => {
  const plot = { top: 10, height: 80 };
  assert.deepEqual(layoutPriceAxisLabels([{ y: 10 }, { y: 89 }, { y: 9 }, { y: 91 }], plot), [
    { y: 10, center: 19 }, { y: 89, center: 81 },
  ]);
});

test("极短主图空间耗尽时优先保留静态价位", () => {
  const plot = { top: 0, height: 36 };
  const labels = layoutPriceAxisLabels([{ y: 17 }, { y: 19 }], plot);
  assert.deepEqual(labels, [{ y: 17, center: 17 }]);
  assert.equal(nearestPriceLabelCenter(17, plot, [17]), null);
});
