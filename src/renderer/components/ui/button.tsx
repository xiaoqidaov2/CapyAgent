import { Slot } from '@radix-ui/react-slot';
import { cva } from 'class-variance-authority';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { cn } from './cn.js';

/**
 * shadcn/ui Button（Radix Slot + CVA + Tailwind）。
 *
 * 保留项目原有 props（variant/ariaLabel/asChild）与 `data-variant`，视觉值继续取自
 * tokens.css；同时转发原生按钮属性，供 Radix Trigger 的 asChild 注入键盘与指针事件。
 */
export type ButtonVariant = 'default' | 'primary' | 'danger' | 'stop' | 'quiet';

const buttonVariants = cva(
  'inline-flex items-center gap-1 rounded-[var(--r-button)] border px-2.5 py-1 text-[11px] leading-[1.45] cursor-pointer transition-colors disabled:cursor-not-allowed disabled:border-[var(--disabled-bg)] disabled:bg-[var(--disabled-bg)] disabled:text-[var(--disabled-fg)]',
  {
    variants: {
      variant: {
        default:
          'border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text-1)] hover:bg-[var(--hover)]',
        primary:
          'border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-fg)] hover:border-[var(--primary-hover)] hover:bg-[var(--primary-hover)]',
        danger:
          'border-[var(--red-border)] bg-[var(--surface)] text-[var(--red)] hover:border-[var(--red)]',
        stop: 'border-[var(--red-border)] bg-[var(--surface)] text-[var(--red)]',
        quiet: 'border-transparent bg-transparent text-[var(--text-2)] hover:bg-[var(--hover)]',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

export type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className'> & {
  children: ReactNode;
  variant?: ButtonVariant;
  ariaLabel?: string | undefined;
  asChild?: boolean;
  className?: string;
};

export function Button(props: ButtonProps): ReactNode {
  const {
    children,
    variant = 'default',
    ariaLabel,
    asChild = false,
    className,
    type = 'button',
    ...rest
  } = props;
  const Comp = asChild ? Slot : 'button';
  return (
    <Comp
      {...(asChild ? {} : { type })}
      className={cn(buttonVariants({ variant }), className)}
      data-variant={variant}
      aria-label={ariaLabel}
      {...rest}
    >
      {children}
    </Comp>
  );
}
