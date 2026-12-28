import type { ReactNode } from 'react';
import type {
  Plan,
  PlanEvent,
  PlanEventType,
  PlanStatus,
  PlanStep,
} from '../../contracts/plan.js';
import { formatDateTime, shortHash } from '../format.js';
import { fill, T } from '../i18n/zh-CN.js';
import { Badge, Button, type Tone } from './ui.js';

/**
 * Plan card (0.2.0, T18).
 *
 * Shows the user-visible draft: goal, assumptions, dependency/effect graph,
 * scope, evidence, verification and rollback. Accepting is an explicit
 * revision/hash decision; the card states that execution still asks for T06
 * exact-effect confirmation. Receipts render the append-only plan events.
 */

const STATUS_TONE: Readonly<Record<PlanStatus, Tone>> = {
  draft: 'neutral',
  reviewing: 'info',
  accepted: 'accent',
  executing: 'accent',
  completed: 'accent',
  cancelled: 'danger',
};

export const STATUS_LABEL: Readonly<Record<PlanStatus, string>> = {
  draft: T.planCard.status.draft,
  reviewing: T.planCard.status.reviewing,
  accepted: T.planCard.status.accepted,
  executing: T.planCard.status.executing,
  completed: T.planCard.status.completed,
  cancelled: T.planCard.status.cancelled,
};

export const EVENT_LABEL: Readonly<Record<PlanEventType, string>> = {
  draft_created: T.planCard.event.draft_created,
  revised: T.planCard.event.revised,
  review_started: T.planCard.event.review_started,
  accepted: T.planCard.event.accepted,
  execution_started: T.planCard.event.execution_started,
  completed: T.planCard.event.completed,
  rejected: T.planCard.event.rejected,
  cancelled: T.planCard.event.cancelled,
  confirmation_denied: T.planCard.event.confirmation_denied,
  confirmation_timeout: T.planCard.event.confirmation_timeout,
  confirmation_aborted: T.planCard.event.confirmation_aborted,
  invalidated: T.planCard.event.invalidated,
  restored: T.planCard.event.restored,
  dispatch_denied: T.planCard.event.dispatch_denied,
};

const SIDE_EFFECT_TONE: Readonly<Record<string, Tone>> = {
  readOnly: 'neutral',
  reversible: 'info',
  irreversible: 'warning',
  dangerous: 'danger',
};

export type PlanCardProps = {
  plan: Plan;
  /** Append-only plan events for visible receipt history. */
  events?: readonly PlanEvent[] | undefined;
  busy?: boolean | undefined;
  onEdit?: (() => void) | undefined;
  onReview?: (() => void) | undefined;
  onAccept?: (() => void) | undefined;
  onReject?: (() => void) | undefined;
  onStart?: (() => void) | undefined;
  onCancel?: (() => void) | undefined;
  onComplete?: (() => void) | undefined;
};

function chips(values: readonly string[], empty: string): ReactNode {
  if (values.length === 0) return <span className="card-meta">{empty}</span>;
  return (
    <span className="scope-chips">
      {values.map((value, index) => (
        <Badge key={`${value}:${index}`} tone="neutral">
          {value}
        </Badge>
      ))}
    </span>
  );
}

function StepRow(props: { step: PlanStep }): ReactNode {
  const { step } = props;
  return (
    <li className="plan-step" data-step-id={step.id}>
      <div className="plan-step-head">
        <strong>{step.id}</strong>
        {step.dependsOn.length === 0 ? (
          <span className="card-meta">{T.planCard.noDependencies}</span>
        ) : (
          <span className="card-meta">
            {fill(T.planCard.dependsOn, { deps: step.dependsOn.join('、') })}
          </span>
        )}
      </div>
      <div className="plan-step-effects">
        {step.effects.length === 0 ? (
          <span className="card-meta">{T.planCard.noEffects}</span>
        ) : (
          step.effects.map((effect, index) => (
            <span key={`${effect.kind}:${effect.resource}:${index}`} className="plan-effect">
              <code>{effect.kind}</code> {effect.resource}{' '}
              <Badge tone={SIDE_EFFECT_TONE[effect.sideEffect] ?? 'neutral'}>
                {T.sideEffect[effect.sideEffect]}
              </Badge>
            </span>
          ))
        )}
      </div>
      <div className="risk-line">{fill(T.planCard.verify, { verify: step.verify })}</div>
      <div className="risk-line">{fill(T.planCard.rollback, { rollback: step.rollback })}</div>
    </li>
  );
}

export function PlanCard(props: PlanCardProps): ReactNode {
  const { plan } = props;
  const busy = props.busy === true;
  const events = (props.events ?? []).filter((event) => event.planId === plan.id);
  const statusLabel = STATUS_LABEL[plan.status];
  const scope = plan.binding.scope;

  return (
    <section
      className="card"
      data-card="plan"
      data-card-id={plan.id}
      data-status={plan.status}
      data-plan-rev={plan.rev}
      data-plan-hash={plan.hash}
      role="region"
      aria-label={fill(T.planCard.ariaLabel, { status: statusLabel })}
      aria-live={plan.status === 'reviewing' ? 'assertive' : 'polite'}
    >
      <header className="card-head">
        <Badge tone={STATUS_TONE[plan.status]}>{statusLabel}</Badge>
        <span className="card-head-spacer" />
        <span className="card-meta">
          <code>{plan.id}</code> {fill(T.planCard.metaRev, { rev: plan.rev })} ·{' '}
          <code>{shortHash(plan.hash)}</code>
        </span>
      </header>

      <div className="action-summary">
        <div>
          <strong>{plan.goal}</strong>
        </div>
        <div className="card-meta">
          {fill(T.planCard.session, { id: plan.binding.sessionId })} ·{' '}
          {fill(T.planCard.configRev, { rev: plan.binding.configRev })} ·{' '}
          {fill(T.planCard.scopeRev, { rev: scope.rev })}
        </div>
        <div className="card-meta">
          {T.planCard.targetWindow}
          {plan.binding.target === null
            ? T.planCard.targetNone
            : `${plan.binding.target.appId ?? 'app'} / ${plan.binding.target.hwndHex} / pid ${plan.binding.target.pid} / ${plan.binding.target.bindingId}`}
        </div>
      </div>

      <div className="plan-section">
        <div className="plan-heading">{T.planCard.assumptionsHeading}</div>
        {plan.assumptions.length === 0 ? (
          <div className="card-meta">{T.planCard.noAssumptions}</div>
        ) : (
          <ul className="plan-assumptions">
            {plan.assumptions.map((assumption, index) => (
              <li key={`${assumption}:${index}`}>{assumption}</li>
            ))}
          </ul>
        )}
      </div>

      <div className="plan-section" data-section="scope">
        <div className="plan-heading">{T.planCard.scopeHeading}</div>
        <div className="risk-line">
          {T.planCard.workspaceLabel}
          {chips(scope.workspaceRoots, T.planCard.none)}
        </div>
        <div className="risk-line">
          {T.planCard.appLabel}
          {chips(scope.appIds, T.planCard.none)}
        </div>
        <div className="risk-line">
          {T.planCard.accountLabel}
          {chips(scope.accountAliases, T.planCard.none)}
        </div>
        <div className="risk-line">
          {T.planCard.effectLabel}
          {chips(scope.effects, T.planCard.none)}
        </div>
        <div className="risk-line">
          {T.planCard.networkLabel}
          {chips(scope.networkOrigins, T.planCard.none)}
        </div>
      </div>

      <div className="plan-section" data-section="evidence">
        <div className="plan-heading">{T.planCard.evidenceHeading}</div>
        {plan.evidence.length === 0 ? (
          <div className="card-meta">{T.planCard.noEvidence}</div>
        ) : (
          <ul className="plan-evidence">
            {plan.evidence.map((evidence) => (
              <li key={evidence.id} data-evidence-id={evidence.id}>
                {evidence.summary}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="plan-section" data-section="steps">
        <div className="plan-heading">{T.planCard.stepsHeading}</div>
        <ol className="plan-steps">
          {plan.steps.map((step) => (
            <StepRow key={step.id} step={step} />
          ))}
        </ol>
      </div>

      {plan.confirmation === undefined ? null : (
        <div className="plan-section" data-section="confirmation" data-receipt="confirmation">
          <div className="plan-heading">{T.planCard.confirmationHeading}</div>
          <div className="risk-line">
            {T.planCard.confirmed} <code>{plan.confirmation.confirmationId}</code>{' '}
            {fill(T.planCard.metaRev, { rev: plan.confirmation.rev })} ·{' '}
            {formatDateTime(plan.confirmation.confirmedAt)}
          </div>
          <div className="risk-line">
            {fill(T.planCard.confirmationBinding, {
              hash: plan.confirmation.hash.slice(0, 10),
            })}
          </div>
        </div>
      )}

      {plan.status === 'reviewing' ? (
        <div className="banner" data-severity="warning">
          {fill(T.planCard.reviewNotice, {
            rev: plan.rev,
            hash: shortHash(plan.hash),
          })}
        </div>
      ) : null}

      {events.length === 0 ? null : (
        <div className="plan-section" data-section="receipts">
          <div className="plan-heading">{T.planCard.receiptsHeading}</div>
          <ol className="plan-receipts">
            {events.map((event, index) => (
              <li
                key={`${event.type}:${event.rev}:${event.at}:${index}`}
                data-event-type={event.type}
                data-rev={event.rev}
                data-status={event.status}
              >
                <span>{EVENT_LABEL[event.type]}</span>{' '}
                <span className="card-meta">
                  {fill(T.planCard.receiptMeta, {
                    rev: event.rev,
                    hash: shortHash(event.hash),
                    at: formatDateTime(event.at),
                  })}
                  {event.reason === undefined ? '' : ` · ${event.reason}`}
                  {event.confirmationId === undefined ? '' : ` · ${event.confirmationId}`}
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}

      <div className="button-row">
        {plan.status === 'draft' && props.onEdit !== undefined ? (
          <Button onClick={props.onEdit} disabled={busy}>
            {T.planCard.edit}
          </Button>
        ) : null}
        {plan.status === 'draft' && props.onReview !== undefined ? (
          <Button onClick={props.onReview} disabled={busy}>
            {T.planCard.review}
          </Button>
        ) : null}
        {plan.status === 'reviewing' && props.onEdit !== undefined ? (
          <Button onClick={props.onEdit} disabled={busy}>
            {T.planCard.edit}
          </Button>
        ) : null}
        {plan.status === 'reviewing' && props.onAccept !== undefined ? (
          <Button onClick={props.onAccept} disabled={busy}>
            {fill(T.planCard.acceptVersion, { rev: plan.rev })}
          </Button>
        ) : null}
        {plan.status === 'reviewing' && props.onReject !== undefined ? (
          <Button variant="danger" onClick={props.onReject} disabled={busy}>
            {T.planCard.reject}
          </Button>
        ) : null}
        {plan.status === 'accepted' && props.onStart !== undefined ? (
          <Button onClick={props.onStart} disabled={busy}>
            {T.planCard.start}
          </Button>
        ) : null}
        {(plan.status === 'accepted' || plan.status === 'executing') &&
        props.onCancel !== undefined ? (
          <Button variant="danger" onClick={props.onCancel} disabled={busy}>
            {T.planCard.cancel}
          </Button>
        ) : null}
        {plan.status === 'executing' && props.onComplete !== undefined ? (
          <Button onClick={props.onComplete} disabled={busy}>
            {T.planCard.complete}
          </Button>
        ) : null}
      </div>
    </section>
  );
}
