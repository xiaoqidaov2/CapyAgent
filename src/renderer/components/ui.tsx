import type { ReactNode } from 'react';
import { Badge, type BadgeTone } from './ui/badge.js';
import { Button } from './ui/button.js';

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
