import type { ReactNode } from 'react';
import { BRAND_LOGO_DATA_URL, V4_ICONS } from '../brand-logo.js';
import { T } from '../i18n/zh-CN.js';
import { Badge, type BadgeTone } from './ui/badge.js';
import { Button } from './ui/button.js';

/** The side profile identifies the app. Only the front-facing mascot accompanies prompts. */
export function BrandMark(props: { size?: number; label?: ReactNode; mascot?: boolean }): ReactNode {
  const size = props.size ?? 24;
  return (
    <span
      className="brand-mark"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: size >= 32 ? 12 : 8,
        flexDirection: size >= 48 ? 'column' : 'row',
      }}
    >
      <img
        src={props.mascot ? V4_ICONS.capybara : BRAND_LOGO_DATA_URL}
        alt={props.mascot ? '' : T.app.name}
        width={size}
        height={size}
        style={{ borderRadius: Math.round(size * 0.18), flex: 'none' }}
      />
      {props.label === undefined ? null : <span>{props.label}</span>}
    </span>
  );
}

/**
 * 设计规范 §4 的基础皮肤。Button/Badge 已是 shadcn/ui 组件
 * （Radix Slot + CVA + Tailwind）；这里只保留项目内的统一导出与状态点。
 */
export type Tone = BadgeTone;

export { Badge, Button };

/** 状态点：颜色之外必须有文字（设计规范 §8「图标 + 文字 + 颜色」）。 */
export function StatusDot(props: { tone: Tone }): ReactNode {
  const color =
    props.tone === 'warning'
      ? 'var(--amber)'
      : props.tone === 'danger'
        ? 'var(--red)'
        : props.tone === 'info'
          ? 'var(--info)'
          : props.tone === 'accent'
            ? 'var(--accent)'
            : 'var(--text-3)';
  return (
    <span
      aria-hidden="true"
      style={{
        width: 6,
        height: 6,
        borderRadius: 3,
        background: color,
        display: 'inline-block',
        flex: 'none',
      }}
    />
  );
}
