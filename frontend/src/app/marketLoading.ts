export const MARKET_INITIAL_PAGE_SIZE = 100;
export const MARKET_PAGE_SIZE = 50;
export const MARKET_PREFETCH_ROWS = 50;
export const MARKET_ROW_HEIGHT = 34;
export const MARKET_HEADER_HEIGHT = 35;
export const MARKET_OVERSCAN_ROWS = 20;

export function shouldPrefetchMarketRows(loadedCount: number, visibleLastRow: number, hasMore: boolean): boolean {
  return hasMore && loadedCount > 0 && visibleLastRow > 0
    && loadedCount - visibleLastRow <= MARKET_PREFETCH_ROWS;
}

export function getMarketWindow(loadedCount: number, scrollTop: number, viewportHeight: number) {
  const dataHeight = Math.max(0, viewportHeight - MARKET_HEADER_HEIGHT);
  const offset = Math.max(0, scrollTop);
  const visibleStart = dataHeight > 0 ? Math.min(loadedCount, Math.floor(offset / MARKET_ROW_HEIGHT)) : 0;
  const visibleEnd = dataHeight > 0
    ? Math.min(loadedCount, Math.ceil((offset + dataHeight) / MARKET_ROW_HEIGHT))
    : 0;
  const renderStart = dataHeight > 0 ? Math.max(0, visibleStart - MARKET_OVERSCAN_ROWS) : 0;
  const renderEnd = dataHeight > 0 ? Math.min(loadedCount, visibleEnd + MARKET_OVERSCAN_ROWS) : 0;
  return {
    visibleStart,
    visibleEnd,
    renderStart,
    renderEnd,
    topSpacerHeight: renderStart * MARKET_ROW_HEIGHT,
    bottomSpacerHeight: (loadedCount - renderEnd) * MARKET_ROW_HEIGHT,
  };
}
