import { cva } from 'class-variance-authority';
import type { ReactNode } from 'react';
import { cn } from './cn.js';

/** shadcn/ui Badge（CVA + Tailwind）；`data-tone` 保留给测试与既有选择器。 */
export type BadgeTone = 'neutral' | 'accent' | 'warning' | 'danger' | 'info';

const badgeVariants = cva(
  'inline-flex items-center gap-0.5 whitespace-nowrap rounded-[var(--r-badge)] border px-1.5 py-px text-[9.5px] leading-[1.2]',
  {
    variants: {
      tone: {
        neutral: 'border-[var(--border-strong)] bg-[var(--subtle)] text-[var(--text-2)]',
        accent: 'border-[var(--accent-border)] bg-[var(--selected-bg)] text-[var(--text-1)]',
        warning: 'border-[var(--amber-border)] bg-[var(--amber-soft)] text-[var(--amber)]',
        danger: 'border-[var(--red-border)] bg-[var(--red-soft)] text-[var(--red)]',
        info: 'border-[var(--info-border)] bg-[var(--info-soft)] text-[var(--info)]',
      },
    },
    defaultVariants: { tone: 'neutral' },
  },
);

export function Badge(props: {
  children: ReactNode;
  tone?: BadgeTone;
  title?: string | undefined;
  className?: string;
}): ReactNode {
  const tone = props.tone ?? 'neutral';
  return (
    <span
      className={cn(badgeVariants({ tone }), props.className)}
      data-tone={tone}
      title={props.title}
    >
      {props.children}
    </span>
  );
}
