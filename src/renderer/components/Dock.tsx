import type { ReactNode } from 'react';
import { V4_ICONS } from '../brand-logo.js';
import { T } from '../i18n/zh-CN.js';
import { APP_PAGES, type AppPage } from '../state/pages.js';
import { Badge } from './ui.js';

export type DockProps = {
  readonly page: AppPage;
  readonly onPage: (page: AppPage) => void;
  readonly onSettings: () => void;
  readonly pendingAuthCount: number;
  readonly running: boolean;
};

const PAGES = {
  home: { label: T.dock.home, icon: V4_ICONS.home },
  chat: { label: T.dock.chat, icon: V4_ICONS.talk },
  model: { label: T.dock.model, icon: V4_ICONS.light },
  data: { label: T.dock.data, icon: V4_ICONS.tasks },
};

/** 底部悬浮坞：四页切换 + 设置入口；待授权与运行中在「聊天」上给轻量徽标。 */
export function Dock(props: DockProps): ReactNode {
  return (
    <nav className="dock" aria-label={T.dock.label}>
      {APP_PAGES.map((id) => (
        <button
          key={id}
          type="button"
          className="dock-button"
          data-page={id}
          aria-current={props.page === id ? 'page' : undefined}
          onClick={() => props.onPage(id)}
        >
          <img className="dock-icon" src={PAGES[id].icon} alt="" />
          <span>{PAGES[id].label}</span>
          {id === 'chat' && props.pendingAuthCount > 0 ? (
            <Badge tone="danger">{props.pendingAuthCount}</Badge>
          ) : null}
          {id === 'chat' && props.running && props.pendingAuthCount === 0 ? (
            <span className="dock-live" aria-hidden="true" />
          ) : null}
        </button>
      ))}
      <span className="dock-divider" aria-hidden="true" />
      <button
        type="button"
        className="dock-button"
        data-page="settings"
        onClick={props.onSettings}
      >
        <img className="dock-icon" src={V4_ICONS.settings} alt="" />
        <span>{T.dock.settings}</span>
      </button>
    </nav>
  );
}
