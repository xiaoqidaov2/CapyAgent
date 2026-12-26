import { isValidElement, type ReactNode } from 'react';
import {
  EMPTY_STATE_ART,
  EMPTY_STATE_KINDS,
  type EmptyStateKind,
} from '../brand-logo.js';
import { EMPTY_STATE_COPY } from './empty-state-copy.js';

export { EMPTY_STATE_COPY, EMPTY_STATE_KINDS };
export type { EmptyStateKind };

export type EmptyStateActionDescriptor = {
  label: string;
  onClick?: () => void;
  disabled?: boolean;
};

export type EmptyStateProps = {
  kind: EmptyStateKind;
  title?: ReactNode;
  body?: ReactNode;
  action?: ReactNode | EmptyStateActionDescriptor;
  onAction?: () => void;
  className?: string;
};

const KNOWN_KINDS: ReadonlySet<string> = new Set(EMPTY_STATE_KINDS);

function isActionDescriptor(
  value: ReactNode | EmptyStateActionDescriptor,
): value is EmptyStateActionDescriptor {
  return (
    typeof value === 'object' &&
    value !== null &&
    !isValidElement(value) &&
    'label' in value &&
    typeof value.label === 'string'
  );
}

/** Empty-state surface with decorative brand art and one actionable control. */
export function EmptyState(props: EmptyStateProps): ReactNode {
  const { kind, title, body, action, onAction, className } = props;
  if (!KNOWN_KINDS.has(kind)) {
    throw new Error(`Unknown empty state kind: ${String(kind)}`);
  }
  const copy = EMPTY_STATE_COPY[kind];
  const resolvedTitle = title ?? copy.title;
  const resolvedBody = body ?? copy.body;
  const actionNode =
    action === undefined
      ? onAction === undefined
        ? null
        : (
            <button type="button" onClick={onAction}>
              {copy.actionLabel}
            </button>
          )
      : isActionDescriptor(action)
        ? (
            <button
              type="button"
              onClick={action.onClick}
              disabled={action.disabled}
            >
              {action.label}
            </button>
          )
        : action;
  return (
    <div
      className={className === undefined ? 'empty-state' : `empty-state ${className}`}
      data-empty-kind={kind}
    >
      <img
        className="empty-state-art"
        src={EMPTY_STATE_ART[kind]}
        alt=""
        aria-hidden="true"
        width={320}
        height={240}
      />
      <h2>{resolvedTitle}</h2>
      <p>{resolvedBody}</p>
      {actionNode === null ? null : (
        <div className="empty-state-actions">{actionNode}</div>
      )}
    </div>
  );
}
