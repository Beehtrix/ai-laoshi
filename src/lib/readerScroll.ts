// 原文阅读器表格横向定位：固定首列时以首列右缘到表格可视区右缘为实际可用区。
export interface ReaderTableHorizontalMetrics {
  scrollLeft: number;
  maxScrollLeft: number;
  targetCenter: number;
  visibleLeft: number;
  visibleRight: number;
  stickyLeftRight: number | null;
}

export function readerTableAvailableLeft(m: ReaderTableHorizontalMetrics): number {
  if (m.stickyLeftRight === null || !Number.isFinite(m.stickyLeftRight)) {
    return m.visibleLeft;
  }
  return Math.min(Math.max(m.stickyLeftRight, m.visibleLeft), m.visibleRight);
}

export function computeReaderTableScrollLeft(m: ReaderTableHorizontalMetrics): number {
  const availableLeft = readerTableAvailableLeft(m);
  const availableCenter = (availableLeft + m.visibleRight) / 2;
  const desiredLeft = m.scrollLeft + m.targetCenter - availableCenter;
  const maxLeft = Math.max(0, m.maxScrollLeft);
  return Math.min(Math.max(0, desiredLeft), maxLeft);
}
