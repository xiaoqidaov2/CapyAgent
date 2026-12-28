/**
 * 开发者视图总开关：只影响渲染层展示（断言 JSON、窗口句柄/类名、缓存哈希、
 * 配置文件路径与审计说明）。默认关闭；存 localStorage，不改运行配置。
 */
const DEVELOPER_MODE_KEY = 'capyagent.developer-mode';

export function readDeveloperMode(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(DEVELOPER_MODE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeDeveloperMode(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (enabled) window.localStorage.setItem(DEVELOPER_MODE_KEY, '1');
    else window.localStorage.removeItem(DEVELOPER_MODE_KEY);
  } catch {
    // 存储被禁用时退回当前会话状态，不阻止用户继续操作。
  }
}
