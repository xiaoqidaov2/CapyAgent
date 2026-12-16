export type LayoutBreakpoint = 'wide' | 'medium' | 'narrow';

export const RIGHT_RAIL_WIDE_MIN_WIDTH = 1200;
export const LEFT_RAIL_MEDIUM_MIN_WIDTH = 900;

/** 宽度断点与设计规范一致：≥1200 三栏，900–1199 图标条，<900 抽屉。 */
export function layoutForWidth(width: number): LayoutBreakpoint {
  if (width >= RIGHT_RAIL_WIDE_MIN_WIDTH) return 'wide';
  if (width >= LEFT_RAIL_MEDIUM_MIN_WIDTH) return 'medium';
  return 'narrow';
}
