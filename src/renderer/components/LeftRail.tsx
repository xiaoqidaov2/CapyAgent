import type { ReactNode } from 'react';
import type { SessionSummary } from '../../contracts/ipc.js';
import { formatClock } from '../format.js';
import { fill, T } from '../i18n/zh-CN.js';
import type { WorkflowChoice } from '../state/rerun-workflows.js';
import type { UnknownWorkflow } from '../state/workflow-list.js';
import { filterSessions, filterWorkflows } from '../state/rail-filter.js';
import { Badge, Button, StatusDot } from './ui.js';

/**
 * 左栏（设计规范 §3.1）：搜索同时过滤会话与已发布 Workflow；
 * 底部是资产、版本、日志、设置四个次级入口（PRD §11.1）。
 *
 * Workflow 只来自 `asset:list` 的当前已发布版本，渲染层不补造条目；
 * 读取失败显示错误与重试，空列表就是真实的空列表。
 */

export type RailEntry = 'assets' | 'versions' | 'logs' | 'settings';

export type RailWorkflowState = {
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  readonly choices: readonly WorkflowChoice[];
  /** `asset:versions` 失败、状态未验证的条目；只显示未知与重试，绝不显示旧 published。 */
  readonly unknown: readonly UnknownWorkflow[];
  readonly error: { readonly code: string; readonly message: string } | undefined;
};

export type LeftRailProps = {
  readonly sessions: readonly SessionSummary[];
  readonly currentSessionId: string | undefined;
  readonly workflows: RailWorkflowState;
  readonly selectedWorkflow: WorkflowChoice | undefined;
  readonly retryingWorkflows: readonly string[];
  readonly query: string;
  readonly onQuery: (query: string) => void;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onSelectWorkflow: (choice: WorkflowChoice) => void;
  readonly onRefreshWorkflows: () => void;
  readonly onRetryWorkflow: (assetId: string) => void;
  readonly onOpenEntry: (entry: RailEntry) => void;
  readonly onClose?: (() => void) | undefined;
};

function isSelected(selected: WorkflowChoice | undefined, choice: WorkflowChoice): boolean {
  return (
    selected !== undefined &&
    selected.assetId === choice.assetId &&
    selected.version === choice.version &&
    selected.contentHash === choice.contentHash
  );
}

const ENTRIES: ReadonlyArray<{ id: RailEntry; label: () => string }> = [
  { id: 'assets', label: () => T.app.assets },
  { id: 'versions', label: () => T.app.versions },
  { id: 'logs', label: () => T.app.logs },
  { id: 'settings', label: () => T.app.settings },
];

export function LeftRail(props: LeftRailProps): ReactNode {
  const sessions = filterSessions(props.sessions, props.query);
  const workflows = filterWorkflows(props.workflows.choices, props.query);
  const unknown = filterWorkflows(props.workflows.unknown, props.query);
  const query = props.query.trim();

  return (
    <aside className="rail-left" aria-label={T.app.sessions}>
      <div className="brand">
        <span className="brand-mark" aria-hidden="true">
          {T.app.mark}
        </span>
        <span>
          {T.app.name}{' '}
          <span style={{ color: 'var(--rail-faint)', fontWeight: 400 }}>{T.app.subtitle}</span>
        </span>
        {props.onClose === undefined ? null : (
          <Button
            variant="quiet"
            className="rail-close"
            onClick={props.onClose}
            ariaLabel={T.app.closeNavigation}
            title={T.app.closeNavigation}
          >
            <span aria-hidden="true">×</span>
          </Button>
        )}
      </div>

      <div className="rail-heading">
        <span>{T.app.sessions}</span>
        <span>{sessions.length}</span>
      </div>
      <label className="search">
        <span aria-hidden="true">⌕</span>
        <input
          type="search"
          value={props.query}
          placeholder={T.app.searchPlaceholder}
          aria-label={T.app.searchPlaceholder}
          onChange={(event) => props.onQuery(event.currentTarget.value)}
        />
      </label>

      <div className="list">
        {sessions.length === 0 && query.length > 0 ? (
          <div className="rail-note" role="status">
            {T.rail.searchEmptySessions}
          </div>
        ) : null}
        {sessions.map((entry) => (
          <button
            key={entry.sessionId}
            type="button"
            className="session"
            aria-current={entry.sessionId === props.currentSessionId}
            onClick={() => props.onSelectSession(entry.sessionId)}
          >
            <span className="session-title">{entry.title}</span>
            <span className="session-meta">
              <Badge tone={entry.mode === 'explore' ? 'accent' : 'neutral'}>
                {T.modes[entry.mode]}
              </Badge>
              <StatusDot tone={entry.lastRun?.terminal === undefined ? 'accent' : 'neutral'} />
              <span>
                {entry.lastRun?.terminal === undefined
                  ? T.app.running
                  : T.terminal[entry.lastRun.terminal]}
              </span>
              <span style={{ marginLeft: 'auto' }}>{formatClock(entry.updatedAt)}</span>
            </span>
          </button>
        ))}
      </div>

      <div className="rail-heading">
        <span>{T.app.workflowLibrary}</span>
        <span>{fill(T.rail.workflowCount, { n: workflows.length })}</span>
      </div>
      <div className="workflow-list" data-status={props.workflows.status}>
        {props.workflows.status === 'loading' || props.workflows.status === 'idle' ? (
          <div className="rail-note" role="status">
            {T.rail.workflowLoading}
          </div>
        ) : null}
        {props.workflows.status === 'error' && props.workflows.error !== undefined ? (
          <div className="rail-error" role="alert">
            <span>
              {fill(T.rail.workflowFailed, {
                code: props.workflows.error.code,
              })}
            </span>
            <button type="button" className="ghost-button" onClick={props.onRefreshWorkflows}>
              {T.rail.retry}
            </button>
          </div>
        ) : null}
        {props.workflows.status === 'ready' &&
        props.workflows.choices.length === 0 &&
        props.workflows.unknown.length === 0 ? (
          <div className="rail-note" role="status">
            {T.rail.workflowEmpty}
          </div>
        ) : null}
        {props.workflows.status === 'ready' &&
        (props.workflows.choices.length > 0 || props.workflows.unknown.length > 0) &&
        workflows.length === 0 &&
        unknown.length === 0 ? (
          <div className="rail-note" role="status">
            {T.rail.workflowFilteredEmpty}
          </div>
        ) : null}
        {unknown.map((entry) => {
          const retrying = props.retryingWorkflows.includes(entry.assetId);
          return (
            <div
              key={`${entry.assetId}@unknown`}
              className="workflow-item workflow-item-unknown"
              data-state="unknown"
              role="group"
              aria-label={fill(T.rail.workflowUnknownLabel, { id: entry.assetId })}
            >
              <span className="workflow-item-id">{entry.assetId}</span>
              <Badge tone="warning" title={entry.error.message}>
                {T.rail.workflowUnknown}
              </Badge>
              <button
                type="button"
                className="ghost-button"
                aria-label={fill(T.rail.retryWorkflow, { id: entry.assetId })}
                disabled={retrying}
                onClick={() => props.onRetryWorkflow(entry.assetId)}
              >
                {retrying ? T.rail.retrying : T.rail.retry}
              </button>
            </div>
          );
        })}
        {workflows.map((choice) => {
          const selected = isSelected(props.selectedWorkflow, choice);
          const label = fill(T.rail.selectWorkflow, {
            id: choice.assetId,
            version: choice.version,
          });
          return (
            <button
              key={`${choice.assetId}@${choice.version}`}
              type="button"
              className="workflow-item"
              aria-label={label}
              aria-current={selected}
              title={label}
              onClick={() => props.onSelectWorkflow(choice)}
            >
              <span className="workflow-item-id">{choice.assetId}</span>
              <Badge tone={selected ? 'accent' : 'neutral'}>
                {T.rail.versionPrefix}
                {choice.version}
              </Badge>
            </button>
          );
        })}
      </div>

      {query.length > 0 && sessions.length === 0 && workflows.length === 0 && unknown.length === 0 ? (
        <div className="rail-note" role="status">
          {T.rail.searchEmptyAll}
        </div>
      ) : null}

      <nav className="rail-footer" aria-label={T.rail.entriesLabel}>
        {ENTRIES.map((entry) => {
          const label = entry.label();
          return (
            <button
              key={entry.id}
              type="button"
              className="ghost-button"
              aria-label={fill(T.rail.openEntry, { name: label })}
              onClick={() => props.onOpenEntry(entry.id)}
            >
              {label}
            </button>
          );
        })}
      </nav>
    </aside>
  );
}
