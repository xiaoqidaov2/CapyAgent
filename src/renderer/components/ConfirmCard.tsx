import type { ReactNode } from 'react';
import type {
  AuthorizationPrompt,
  EffectDecision,
  RulePreview,
} from '../../contracts/effect.js';
import type { RunEvidenceStep } from '../../contracts/ipc.js';
import { formatDuration } from '../format.js';
import { fill, T } from '../i18n/zh-CN.js';
import type { AuthorizationCardView } from '../state/stores.js';
import { AuthorizationDialog } from './Dialogs.js';
import { Badge, Button } from './ui.js';

/**
 * 危险动作确认卡（设计规范 §5.3、TRD §7.5.3）。
 *
 * 首版只有「允许本次执行」与「拒绝」两种决策（TRD §7.10A），不提供版本内复用。
 * 卡片状态只来自 `AuthorizationCardView.status`；运行结束/版本变化/摘要不匹配由状态层
 * 置为 `invalid`，组件只显示原因，不自行推断。
 *
 * 「查看动作证据」复用 Issue #82 的 `run:evidence`：授权发生在动作执行前，面板展示
 * 该运行此前已完成的工具步骤，而不是伪造本次动作的结果。
 */
export type ConfirmCardProps = {
  view: AuthorizationCardView;
  actionLabel: string;
  anchorLabel: string;
  riskRule: string;
  blockingRun: boolean;
  onApprove: () => void;
  onDeny: () => void;
  /** 该授权所属运行的工具证据（最近 20 步），按需加载。 */
  evidence: readonly RunEvidenceStep[] | undefined;
  evidenceLoading: boolean;
  evidenceError: string | undefined;
  evidenceExpanded: boolean;
  onToggleEvidence: () => void;
  /** Exact-effect prompt; when present the Radix confirmation modal is rendered. */
  prompt?: AuthorizationPrompt | undefined;
  onRespond?:
    | ((decision: EffectDecision, rulePreview?: RulePreview) => Promise<unknown> | unknown)
    | undefined;
  onPromptClose?: (() => void) | undefined;
};

export function ConfirmCard(props: ConfirmCardProps): ReactNode {
  const { view } = props;
  const pending = view.status === 'pending';
  const tone = pending ? 'danger' : view.status === 'approved' ? 'accent' : 'neutral';
  const statusText =
    view.status === 'pending'
      ? T.confirmCard.title
      : view.status === 'approved'
        ? T.confirmCard.approved
        : view.status === 'denied'
          ? T.confirmCard.denied
          : T.confirmCard.invalid;

  return (
    <>
      {props.prompt === undefined || props.onRespond === undefined ? null : (
        <AuthorizationDialog
          prompt={props.prompt}
          onRespond={props.onRespond}
          {...(props.onPromptClose === undefined ? {} : { onClose: props.onPromptClose })}
        />
      )}
    <section
      className="card"
      data-tone={pending ? 'danger' : undefined}
      data-card="authorization"
      data-card-id={view.authId}
      data-status={view.status}
      role="region"
      aria-label={`${T.confirmCard.title} · ${statusText}`}
      aria-live={pending ? 'assertive' : 'polite'}
    >
      <header className="card-head" data-card-focus tabIndex={-1}>
        <Badge tone={tone}>{statusText}</Badge>
        {props.blockingRun && pending ? (
          <Badge tone="danger">{T.confirmCard.blocking}</Badge>
        ) : null}
        <span className="card-head-spacer" />
        <span className="card-meta">
          {view.stepId} · {view.runId} · <code>{view.authId}</code>
        </span>
      </header>

      <div className="action-summary">
        <div>
          <strong>{props.actionLabel}</strong> <Badge tone="danger">{T.sideEffect[view.sideEffect]}</Badge>
        </div>
        <div className="risk-line">{fill('{label}', { label: props.anchorLabel })}</div>
      </div>

      <div className="risk-line">
        {T.confirmCard.scope}：{T.confirmCard.scopeOnce}
      </div>
      <div className="risk-line">
        {T.confirmCard.risk}：<b>{props.riskRule}</b>
        {T.confirmCard.riskIrreversible}，{T.confirmCard.riskImmediate}
      </div>

      {view.status === 'invalid' ? (
        <div className="banner" data-severity="error" role="alert">
          {T.confirmCard.invalid}
          {view.invalidReason === undefined
            ? null
            : `：${T.confirmCard.invalidReason[view.invalidReason]}`}
        </div>
      ) : null}

      {view.recordedAt === undefined ? null : (
        <div className="card-meta">
          {fill(T.confirmCard.approvedAt, {
            time: new Date(view.recordedAt).toLocaleTimeString('zh-CN'),
          })}
        </div>
      )}

      <div className="button-row">
        <Button variant="danger" onClick={props.onApprove} disabled={!pending}>
          {T.confirmCard.allow}
        </Button>
        <Button onClick={props.onDeny} disabled={!pending}>
          {T.confirmCard.deny}
        </Button>
        <span className="card-head-spacer" />
        <span className="card-meta">
          {view.workflowVersion === undefined
            ? T.confirmCard.noAutoTimeout
            : fill(T.confirmCard.boundVersion, { version: view.workflowVersion })}
        </span>
      </div>

      <Button
        variant="quiet"
        className="evidence-toggle"
        aria-expanded={props.evidenceExpanded}
        aria-controls={`auth-evidence-${view.authId}`}
        onClick={props.onToggleEvidence}
      >
        {props.evidenceExpanded ? T.confirmCard.evidenceHide : T.confirmCard.evidence}
      </Button>

      {props.evidenceExpanded ? (
        <div className="evidence" id={`auth-evidence-${view.authId}`}>
          <div className="evidence-heading">{T.confirmCard.evidenceHeading}</div>
          {props.evidenceLoading ? (
            <div role="status">{T.confirmCard.evidenceLoading}</div>
          ) : props.evidenceError !== undefined ? (
            <div className="rail-error" role="alert">
              {fill(T.confirmCard.evidenceFailed, { message: props.evidenceError })}
            </div>
          ) : props.evidence === undefined ? (
            <div role="status">{T.confirmCard.evidenceLoading}</div>
          ) : props.evidence.length === 0 ? (
            <div>{T.confirmCard.evidenceEmpty}</div>
          ) : (
            <ol className="evidence-steps">
              {props.evidence.map((entry) => (
                <li
                  key={`${entry.seq}:${entry.stepId ?? entry.actionKind}`}
                  className="evidence-step"
                  data-status={entry.status}
                  data-current-step={entry.stepId === view.stepId ? 'true' : undefined}
                >
                  <div className="evidence-step-head">
                    <span className="evidence-seq">#{entry.seq}</span>
                    <span className="evidence-kind">
                      {entry.stepId === undefined
                        ? entry.actionKind
                        : `${entry.stepId} · ${entry.actionKind}`}
                    </span>
                    <Badge tone={entry.status === 'success' ? 'accent' : 'warning'}>
                      {T.runCard.evidenceStatus[entry.status]}
                    </Badge>
                    <span className="evidence-meta">
                      {T.sideEffect[entry.sideEffect]} · {formatDuration(entry.durationMs)}
                    </span>
                    {entry.truncated === true ? (
                      <Badge tone="neutral">{T.runCard.evidenceTruncated}</Badge>
                    ) : null}
                  </div>
                  {entry.summary === undefined ? null : (
                    <pre className="evidence-summary">{entry.summary}</pre>
                  )}
                </li>
              ))}
            </ol>
          )}
        </div>
      ) : null}
    </section>
    </>
  );
}
