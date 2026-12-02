import type { DetailListSource } from "./detailNavigation";
import type { WatchlistItem } from "./watchlistApi";

export function createWatchlistDetailSource(getItems: () => readonly WatchlistItem[]): DetailListSource {
  const initialItems = [...getItems()];
  return {
    id: "watchlist",
    getAdjacent: async (symbol, direction, signal) => {
      signal.throwIfAborted();
      const items = getItems();
      if (items.length === 0) return null;
      const step = direction === "next" ? 1 : -1;
      const index = items.findIndex((item) => item.symbol === symbol);
      let target: WatchlistItem | undefined;
      if (index >= 0) {
        target = items[(index + step + items.length) % items.length];
      } else {
        // 当前自选已删除时，沿进入详情时的顺序寻找仍存在的邻项。
        const initialIndex = initialItems.findIndex((item) => item.symbol === symbol);
        for (let distance = 1; initialIndex >= 0 && distance <= initialItems.length; distance++) {
          const candidate = initialItems[(initialIndex + step * distance + initialItems.length) % initialItems.length];
          target = items.find((item) => item.symbol === candidate.symbol);
          if (target) break;
        }
        target ??= step > 0 ? items[0] : items[items.length - 1];
      }
      return { symbol: target.symbol, name: target.name ?? undefined };
    },
  };
}
