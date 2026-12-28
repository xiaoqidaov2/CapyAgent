export type AppPage = 'home' | 'chat' | 'model' | 'data';

export const APP_PAGES: readonly AppPage[] = ['home', 'chat', 'model', 'data'];

export const DEFAULT_PAGE: AppPage = 'chat';

const PAGE_KEY = 'capyagent.page';

export function readSavedPage(): AppPage {
  if (typeof window === 'undefined') return DEFAULT_PAGE;
  try {
    const saved = window.localStorage.getItem(PAGE_KEY);
    return saved !== null && (APP_PAGES as readonly string[]).includes(saved)
      ? (saved as AppPage)
      : DEFAULT_PAGE;
  } catch {
    return DEFAULT_PAGE;
  }
}

export function writeSavedPage(page: AppPage): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PAGE_KEY, page);
  } catch {
    // 存储被禁用时只保留当前会话内的页面状态。
  }
}
