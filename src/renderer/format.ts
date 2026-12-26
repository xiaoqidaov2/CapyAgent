/** 展示格式化：时间、时长、百分比、哈希截断。纯函数，便于静态渲染测试断言。 */

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** 本地日期时间（保存回执等需要日期而不只是时钟的场景）。 */
export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate(),
  ).padStart(2, '0')} ${hh}:${mm}`;
}

export function formatPercent(rate: number): string {
  return `${Math.round(rate * 1000) / 10}%`;
}

export function formatCost(costUsd: number | null): string {
  return costUsd === null ? '—' : `$${costUsd.toFixed(2)}`;
}

export function shortHash(hash: string | undefined): string {
  return hash === undefined ? '—' : hash.slice(0, 10);
}

/** 模型上下文占用比例；容量缺失或非法时返回 0。 */
export function ratio(used: number, max: number | undefined): number {
  if (max === undefined || max <= 0) return 0;
  return Math.min(1, Math.max(0, used / max));
}
