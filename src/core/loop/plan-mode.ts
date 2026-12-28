import { randomUUID } from 'node:crypto';
import {
  type Effect,
  effectSchema,
  type Grant,
  type RedactedGrant,
} from '../../contracts/effect.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type { Receipt } from '../../contracts/execution.js';
import {
  type Plan,
  type PlanBinding,
  type PlanConfirmation,
  type PlanDraftInput,
  type PlanEvent,
  type PlanEventType,
  type PlanEvidence,
  type PlanRevision,
  type PlanStatus,
  type PlanTarget,
  type PlanTransitionEvent,
  planBindingSchema,
  planDraftInputSchema,
  planEventSchema,
  planRevisionSchema,
  planSchema,
  planTransitionEventSchema,
} from '../../contracts/plan.js';
import { canonicalJson, sha256Hex } from '../compiler/canonical.js';
import { isProducingEffect, isReadOnlyEffect } from './policy.js';
import type { Clock } from './ports.js';

/**
 * Plan mode state machine and dispatch gate (0.2.0, T18).
 *
 * Lifecycle: draft → reviewing → accepted → executing → completed|cancelled.
 * While draft/reviewing the T06 policy is pinned read-only. `accepted` carries an
 * exact confirmation bound to (session, target window, full scope, configRev,
 * rev, hash). Accepting is NOT dispatch authority: every producing effect still
 * calls T06 authorization, and grants are consumed immediately before return.
 * Any scope/config/target/session drift, edit, rejection, denial, timeout or
 * restore drops the confirmation and stops subsequent dispatch.
 */

export type PlanEventSink = {
  emit(event: PlanEvent): void;
};

export type PlanAuthorizationPort = {
  authorize(effect: Effect, signal: AbortSignal): Promise<Receipt<Grant>>;
  consume(grantId: string, effect: Effect): void;
  /** Pin the T06 policy read-only while the plan is unconfirmed/closed. */
  setPlanMode?(enabled: boolean): void;
};

export type PlanModeOptions = {
  readonly context: PlanBinding;
  readonly clock?: Clock;
  readonly authorization?: PlanAuthorizationPort;
  readonly events?: PlanEventSink;
  readonly idFactory?: () => string;
  readonly confirmationIdFactory?: () => string;
  readonly confirmationTimeoutMs?: number;
};

export type PlanConfirmationRequest = {
  readonly plan: Plan;
  readonly binding: PlanBinding;
  readonly expiresAt: string;
};

export type PlanConfirmDecision = 'accept' | 'reject' | 'deny';
export type PlanConfirmer = (
  request: PlanConfirmationRequest,
  signal: AbortSignal,
) => Promise<PlanConfirmDecision>;

export type PlanConfirmationOptions = {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
};

export type PlanDispatchOptions = {
  readonly planId?: string;
  /** Persist the dispatch barrier before the last binding check and one-shot consumption. */
  readonly beforeConsume?: () => Promise<void>;
};

export type PlanDispatchAllowed = {
  readonly allowed: true;
  readonly plan: Plan | undefined;
  readonly grantId: string;
  readonly grant: RedactedGrant;
  readonly started: boolean;
};

export type PlanDispatchDenied = {
  readonly allowed: false;
  readonly code: string;
  readonly reason: string;
  readonly stale: boolean;
  readonly plan: Plan | undefined;
};

export type PlanDispatchResult = PlanDispatchAllowed | PlanDispatchDenied;

const DEFAULT_CONFIRMATION_TIMEOUT_MS = 60_000;

function nowIso(ms: number): string {
  return new Date(ms).toISOString();
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

/** True while a plan status may only investigate read-only. */
export function isInvestigationOnlyStatus(status: PlanStatus): boolean {
  return status === 'draft' || status === 'reviewing';
}

/** Exact content hash: includes revision + binding, excludes status/timestamps/confirmation. */
export function planHashOf(
  plan: Pick<
    Plan,
    'schemaVersion' | 'id' | 'rev' | 'goal' | 'assumptions' | 'steps' | 'evidence' | 'binding'
  >,
): string {
  return sha256Hex(
    canonicalJson({
      schemaVersion: plan.schemaVersion,
      id: plan.id,
      rev: plan.rev,
      goal: plan.goal,
      assumptions: plan.assumptions,
      steps: plan.steps,
      evidence: plan.evidence,
      binding: plan.binding,
    }),
  );
}

export function planHashesMatch(plan: Plan): boolean {
  return planHashOf(plan) === plan.hash;
}

function sameValue(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

export function samePlanBinding(left: PlanBinding, right: PlanBinding): boolean {
  return sameValue(left, right);
}

function denied(
  code: string,
  reason: string,
  plan: Plan | undefined,
  stale = false,
): PlanDispatchDenied {
  return { allowed: false, code, reason, stale, plan };
}

type PlanFields = Omit<Plan, 'hash'>;

export class PlanModeController {
  private readonly clock: Clock;
  private readonly authorization: PlanAuthorizationPort | undefined;
  private readonly eventsSink: PlanEventSink | undefined;
  private readonly idFactory: () => string;
  private readonly confirmationIdFactory: () => string;
  private readonly confirmationTimeoutMs: number;
  private readonly plans = new Map<string, Plan>();
  private readonly log: PlanEvent[] = [];
  private context: PlanBinding;
  private activePlanId: string | undefined;
  private seq = 0;

  constructor(options: PlanModeOptions) {
    this.clock = options.clock ?? { now: () => Date.now() };
    this.context = planBindingSchema.parse(options.context);
    this.authorization = options.authorization;
    this.eventsSink = options.events;
    this.idFactory = options.idFactory ?? (() => `plan-${randomUUID()}`);
    this.confirmationIdFactory =
      options.confirmationIdFactory ?? (() => `plan-confirm-${randomUUID()}`);
    this.confirmationTimeoutMs = Math.max(
      1,
      Math.trunc(options.confirmationTimeoutMs ?? DEFAULT_CONFIRMATION_TIMEOUT_MS),
    );
    this.setPolicyPlanMode(true);
  }

  /* --------------------------------------------------------------- reads */

  get binding(): PlanBinding {
    return clone(this.context);
  }

  get activePlan(): Plan | undefined {
    return this.activePlanId === undefined ? undefined : this.get(this.activePlanId);
  }

  get(planId: string): Plan | undefined {
    const plan = this.plans.get(planId);
    return plan === undefined ? undefined : clone(plan);
  }

  list(): readonly Plan[] {
    return [...this.plans.values()].map((plan) => clone(plan));
  }

  events(): readonly PlanEvent[] {
    return clone(this.log);
  }

  /* ---------------------------------------------------------- context sync */

  setScope(scope: PlanBinding['scope']): void {
    this.updateContext({ ...this.context, scope });
  }

  setConfigRev(configRev: number): void {
    this.updateContext({ ...this.context, configRev });
  }

  setTarget(target: PlanTarget | null): void {
    this.updateContext({ ...this.context, target });
  }

  setSession(sessionId: string): void {
    this.updateContext({ ...this.context, sessionId });
  }

  setBinding(binding: PlanBinding): void {
    this.updateContext(planBindingSchema.parse(binding));
  }

  /* ------------------------------------------------------------- drafting */

  createDraft(input: PlanDraftInput): Plan {
    const parsed = planDraftInputSchema.parse(input);
    const id = parsed.id ?? this.idFactory();
    if (this.plans.has(id)) {
      throw new CapyAgentError(ERROR.RUN_TRANSITION_INVALID, `plan already exists: ${id}`);
    }
    const at = nowIso(this.clock.now());
    const fields: Omit<PlanFields, 'hash'> = {
      schemaVersion: 1,
      id,
      rev: 1,
      goal: parsed.goal,
      assumptions: [...parsed.assumptions],
      steps: clone(parsed.steps),
      evidence: clone(parsed.evidence ?? []),
      binding: clone(this.context),
      status: 'draft',
      createdAt: at,
      updatedAt: at,
    };
    const plan = this.buildPlan(fields);
    this.plans.set(plan.id, plan);
    this.activePlanId = plan.id;
    this.setPolicyPlanMode(true);
    this.emit('draft_created', plan);
    return clone(plan);
  }

  /** Edit/replace draft content. Always a new revision; old confirmation is discarded. */
  async revise(
    planId: string,
    rev: number,
    hash: string,
    patch: PlanRevision,
  ): Promise<Receipt<Plan>> {
    const parsed = planRevisionSchema.safeParse(patch);
    if (!parsed.success) {
      return this.rejected('rejected', ERROR.CONTRACT_PARAM_INVALID);
    }
    const plan = this.plans.get(planId);
    if (plan === undefined) {
      return this.rejected('rejected', ERROR.STORE_VERSION_NOT_FOUND);
    }
    if (plan.rev !== rev || plan.hash !== hash) {
      return this.rejected('stale', ERROR.STORE_CHECKSUM_MISMATCH);
    }
    if (plan.status === 'completed' || plan.status === 'cancelled') {
      return this.rejected('rejected', ERROR.RUN_TRANSITION_INVALID);
    }
    const edited = parsed.data;
    const evidence =
      edited.evidence !== undefined
        ? [...edited.evidence, ...(edited.evidenceAppend ?? [])]
        : [...plan.evidence, ...(edited.evidenceAppend ?? [])];
    const at = nowIso(this.clock.now());
    const next = this.buildPlan({
      schemaVersion: 1,
      id: plan.id,
      rev: plan.rev + 1,
      goal: edited.goal ?? plan.goal,
      assumptions:
        edited.assumptions === undefined ? [...plan.assumptions] : [...edited.assumptions],
      steps: clone(edited.steps ?? plan.steps),
      evidence: clone(evidence),
      binding: clone(this.context),
      status: 'draft',
      createdAt: plan.createdAt,
      updatedAt: at,
    });
    this.plans.set(next.id, next);
    this.activePlanId = next.id;
    this.setPolicyPlanMode(true);
    this.emit('revised', next, {
      reason: plan.confirmation === undefined ? 'edited' : 'edited_confirmation_invalidated',
      previousRev: plan.rev,
      previousHash: plan.hash,
      ...(plan.confirmation === undefined
        ? {}
        : { confirmationId: plan.confirmation.confirmationId }),
    });
    return this.acceptedReceipt(next);
  }

  async addEvidence(
    planId: string,
    rev: number,
    hash: string,
    evidence: readonly PlanEvidence[],
  ): Promise<Receipt<Plan>> {
    return this.revise(planId, rev, hash, { evidenceAppend: [...evidence] });
  }

  /* ----------------------------------------------------------- transitions */

  async transition(
    planId: string,
    rev: number,
    hash: string,
    event: PlanTransitionEvent,
  ): Promise<Receipt<Plan>> {
    const parsed = planTransitionEventSchema.safeParse(event);
    if (!parsed.success) {
      return this.rejected('rejected', ERROR.CONTRACT_PARAM_INVALID);
    }
    return this.applyTransition(planId, rev, hash, parsed.data);
  }

  /** Explicit user confirmation promise (UI/IPC): exact plan, bound to current context. */
  async requestConfirmation(
    planId: string,
    rev: number,
    hash: string,
    confirmer: PlanConfirmer,
    options: PlanConfirmationOptions = {},
  ): Promise<Receipt<Plan>> {
    const plan = this.plans.get(planId);
    if (plan === undefined) {
      return this.rejected('rejected', ERROR.STORE_VERSION_NOT_FOUND);
    }
    if (plan.rev !== rev || plan.hash !== hash) {
      return this.rejected('stale', ERROR.STORE_CHECKSUM_MISMATCH);
    }
    if (plan.status !== 'reviewing') {
      return this.rejected('rejected', ERROR.RUN_TRANSITION_INVALID);
    }
    if (!samePlanBinding(plan.binding, this.context)) {
      this.invalidatePlan(plan, 'binding_drift');
      return this.rejected('stale', ERROR.STORE_CHECKSUM_MISMATCH);
    }
    const timeoutMs = Math.max(1, Math.trunc(options.timeoutMs ?? this.confirmationTimeoutMs));
    const expiresAt = nowIso(this.clock.now() + timeoutMs);
    const request: PlanConfirmationRequest = {
      plan: clone(plan),
      binding: clone(plan.binding),
      expiresAt,
    };
    const controller = new AbortController();
    const external = options.signal;
    const onExternalAbort = (): void => {
      finish({ kind: 'abort' });
      controller.abort();
    };
    type Outcome =
      | { readonly kind: 'decision'; readonly decision: PlanConfirmDecision }
      | { readonly kind: 'deny'; readonly reason: string }
      | { readonly kind: 'timeout' }
      | { readonly kind: 'abort' };
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const { promise: outcomePromise, resolve: resolveOutcome } = Promise.withResolvers<Outcome>();
    const finish = (outcome: Outcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      external?.removeEventListener('abort', onExternalAbort);
      resolveOutcome(outcome);
    };
    timer = setTimeout(() => {
      finish({ kind: 'timeout' });
      controller.abort();
    }, timeoutMs);
    if (external !== undefined) {
      if (external.aborted) {
        finish({ kind: 'abort' });
        controller.abort();
      } else {
        external.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    if (!settled) {
      try {
        void Promise.resolve(confirmer(request, controller.signal)).then(
          (decision) => {
            finish(
              decision === 'accept' || decision === 'reject' || decision === 'deny'
                ? { kind: 'decision', decision }
                : { kind: 'deny', reason: 'invalid_decision' },
            );
          },
          () => finish({ kind: 'deny', reason: 'confirmer_failed' }),
        );
      } catch {
        finish({ kind: 'deny', reason: 'confirmer_failed' });
      }
    }
    const outcome = await outcomePromise;
    if (outcome.kind === 'decision' && outcome.decision === 'accept') {
      // Revalidate after the wait: any drift/edit/cancel wins over the late accept.
      const current = this.plans.get(planId);
      if (
        current === undefined ||
        current.rev !== rev ||
        current.hash !== hash ||
        current.status !== 'reviewing'
      ) {
        return this.rejected('stale', ERROR.STORE_CHECKSUM_MISMATCH);
      }
      if (!samePlanBinding(current.binding, this.context)) {
        this.invalidatePlan(current, 'binding_drift');
        return this.rejected('stale', ERROR.STORE_CHECKSUM_MISMATCH);
      }
      return this.applyTransition(planId, rev, hash, 'accept');
    }
    const current = this.plans.get(planId);
    if (current === undefined || current.rev !== rev || current.hash !== hash) {
      return this.rejected('stale', ERROR.STORE_CHECKSUM_MISMATCH);
    }
    if (current.status === 'completed' || current.status === 'cancelled') {
      return this.rejected('rejected', ERROR.RUN_TRANSITION_INVALID);
    }
    if (outcome.kind === 'timeout') {
      this.cancelPlan(current, 'confirmation_timeout', 'timeout');
      return this.rejected('rejected', ERROR.AUTHORIZATION_REQUIRED);
    }
    if (outcome.kind === 'abort') {
      this.cancelPlan(current, 'confirmation_aborted', 'aborted');
      return this.rejected('rejected', ERROR.AUTHORIZATION_REQUIRED);
    }
    if (outcome.kind === 'decision' && outcome.decision === 'reject') {
      this.cancelPlan(current, 'rejected', 'user_refused');
      return this.rejected('rejected', ERROR.AUTHORIZATION_REQUIRED);
    }
    const reason = outcome.kind === 'deny' ? outcome.reason : 'denied';
    this.cancelPlan(current, 'confirmation_denied', reason);
    return this.rejected('rejected', ERROR.AUTHORIZATION_REQUIRED);
  }

  /** Recovery: keep the draft content/evidence, discard confirmation/grant and re-bind. */
  restore(input: Plan): Plan {
    const parsed = planSchema.parse(input);
    if (this.plans.has(parsed.id)) {
      throw new CapyAgentError(ERROR.RUN_TRANSITION_INVALID, `plan already exists: ${parsed.id}`);
    }
    const at = nowIso(this.clock.now());
    const restored = this.buildPlan({
      schemaVersion: 1,
      id: parsed.id,
      rev: parsed.rev + 1,
      goal: parsed.goal,
      assumptions: [...parsed.assumptions],
      steps: clone(parsed.steps),
      evidence: clone(parsed.evidence),
      binding: clone(this.context),
      status: 'draft',
      createdAt: parsed.createdAt,
      updatedAt: at,
    });
    this.plans.set(restored.id, restored);
    if (this.activePlanId === undefined) this.activePlanId = restored.id;
    this.setPolicyPlanMode(true);
    this.emit('restored', restored, {
      reason: 'recovery_draft_only',
      previousRev: parsed.rev,
      previousHash: parsed.hash,
    });
    return clone(restored);
  }

  /* --------------------------------------------------------------- dispatch */

  /**
   * Gate one effect. Read-only investigation goes straight through T06. A
   * producing effect requires an accepted/executing plan whose exact
   * confirmation still matches current context, then still goes through T06
   * authorization and one-time grant consumption. No T06 grant -> no dispatch.
   */
  async authorizeDispatch(
    effectInput: Effect,
    signal: AbortSignal,
    options: PlanDispatchOptions = {},
  ): Promise<PlanDispatchResult> {
    const parsed = effectSchema.safeParse(effectInput);
    if (!parsed.success) {
      return denied(ERROR.CONTRACT_PARAM_INVALID, 'invalid_effect', undefined);
    }
    const effect = parsed.data;
    if (signal.aborted) {
      return denied(ERROR.AUTHORIZATION_REQUIRED, 'aborted', undefined);
    }
    const authorizer = this.authorization;
    if (authorizer === undefined) {
      return denied(ERROR.AUTHORIZATION_REQUIRED, 'authorization_unavailable', undefined);
    }
    const selected = this.resolvePlan(options.planId);
    if (isReadOnlyEffect(effect) && !isProducingEffect(effect)) {
      return this.authorizeReadOnly(authorizer, effect, signal, selected);
    }
    if (selected === undefined) {
      return denied(ERROR.AUTHORIZATION_REQUIRED, 'no_plan', undefined);
    }
    if (selected.status === 'draft' || selected.status === 'reviewing') {
      this.emitDispatchDenied(selected, 'plan_not_confirmed');
      return denied(ERROR.AUTHORIZATION_REQUIRED, 'plan_not_confirmed', clone(selected));
    }
    if (selected.status === 'cancelled') {
      this.emitDispatchDenied(selected, 'plan_cancelled');
      return denied(ERROR.AUTHORIZATION_REQUIRED, 'plan_cancelled', clone(selected));
    }
    if (selected.status === 'completed') {
      this.emitDispatchDenied(selected, 'plan_completed');
      return denied(ERROR.AUTHORIZATION_REQUIRED, 'plan_completed', clone(selected));
    }
    const valid = this.validateConfirmation(selected);
    if (valid.kind === 'invalid') {
      this.emitDispatchDenied(valid.plan, valid.reason);
      return denied(valid.code, valid.reason, clone(valid.plan), valid.stale);
    }
    const plan = valid.plan;
    this.setPolicyPlanMode(false);
    let receipt: Receipt<Grant>;
    try {
      receipt = await authorizer.authorize(effect, signal);
    } catch (error) {
      const code = error instanceof CapyAgentError ? error.code : ERROR.AUTHORIZATION_REQUIRED;
      this.emitDispatchDenied(plan, 'authorization_error');
      return denied(code, 'authorization_error', clone(plan));
    }
    if (receipt.status !== 'accepted') {
      this.emitDispatchDenied(
        plan,
        receipt.code === 'stale' ? 'authorization_stale' : 'authorization_rejected',
      );
      return denied(
        receipt.code,
        receipt.status === 'stale' ? 'authorization_stale' : 'authorization_rejected',
        clone(plan),
        receipt.status === 'stale',
      );
    }
    if (options.beforeConsume) await options.beforeConsume();
    if (signal.aborted) return denied(ERROR.AUTHORIZATION_REQUIRED, 'aborted', clone(plan));
    // Context/plan may have drifted while the T06 prompt was open.
    const latest = this.plans.get(plan.id);
    if (
      latest === undefined ||
      latest.rev !== plan.rev ||
      latest.hash !== plan.hash ||
      (latest.status !== 'accepted' && latest.status !== 'executing')
    ) {
      return denied(
        ERROR.AUTHORIZATION_REQUIRED,
        'plan_changed_during_authorization',
        clone(latest),
        true,
      );
    }
    const revalidated = this.validateConfirmation(latest);
    if (revalidated.kind === 'invalid') {
      this.emitDispatchDenied(revalidated.plan, revalidated.reason);
      return denied(
        revalidated.code,
        revalidated.reason,
        clone(revalidated.plan),
        revalidated.stale,
      );
    }
    const fresh = revalidated.plan;
    try {
      authorizer.consume(receipt.value.grantId, effect);
    } catch (error) {
      const code = error instanceof CapyAgentError ? error.code : ERROR.AUTHORIZATION_REQUIRED;
      this.emitDispatchDenied(fresh, 'grant_consume_failed');
      return denied(code, 'grant_consume_failed', clone(fresh), true);
    }
    let updated = fresh;
    let started = false;
    if (fresh.status === 'accepted') {
      updated = this.buildPlan({
        schemaVersion: 1,
        id: fresh.id,
        rev: fresh.rev,
        goal: fresh.goal,
        assumptions: [...fresh.assumptions],
        steps: clone(fresh.steps),
        evidence: clone(fresh.evidence),
        binding: clone(fresh.binding),
        status: 'executing',
        ...(fresh.confirmation === undefined ? {} : { confirmation: clone(fresh.confirmation) }),
        createdAt: fresh.createdAt,
        updatedAt: nowIso(this.clock.now()),
      });
      this.plans.set(updated.id, updated);
      this.activePlanId = updated.id;
      started = true;
      this.emit('execution_started', updated, {
        ...(fresh.confirmation === undefined
          ? {}
          : { confirmationId: fresh.confirmation.confirmationId }),
      });
    }
    return {
      allowed: true,
      plan: clone(updated),
      grantId: receipt.value.grantId,
      grant: {
        grantId: receipt.value.grantId,
        effectId: receipt.value.effectId,
        decision: receipt.value.decision,
        expiresAt: receipt.value.expiresAt,
        ...(receipt.value.ruleId === undefined ? {} : { ruleId: receipt.value.ruleId }),
      },
      started,
    };
  }

  /* --------------------------------------------------------------- internals */

  private async authorizeReadOnly(
    authorizer: PlanAuthorizationPort,
    effect: Effect,
    signal: AbortSignal,
    plan: Plan | undefined,
  ): Promise<PlanDispatchResult> {
    let receipt: Receipt<Grant>;
    try {
      receipt = await authorizer.authorize(effect, signal);
    } catch (error) {
      const code = error instanceof CapyAgentError ? error.code : ERROR.AUTHORIZATION_REQUIRED;
      return denied(code, 'authorization_error', plan === undefined ? undefined : clone(plan));
    }
    if (receipt.status !== 'accepted') {
      return denied(
        receipt.code,
        receipt.status === 'stale' ? 'authorization_stale' : 'authorization_rejected',
        plan === undefined ? undefined : clone(plan),
        receipt.status === 'stale',
      );
    }
    try {
      authorizer.consume(receipt.value.grantId, effect);
    } catch (error) {
      const code = error instanceof CapyAgentError ? error.code : ERROR.AUTHORIZATION_REQUIRED;
      return denied(
        code,
        'grant_consume_failed',
        plan === undefined ? undefined : clone(plan),
        true,
      );
    }
    return {
      allowed: true,
      plan: plan === undefined ? undefined : clone(plan),
      grantId: receipt.value.grantId,
      grant: {
        grantId: receipt.value.grantId,
        effectId: receipt.value.effectId,
        decision: receipt.value.decision,
        expiresAt: receipt.value.expiresAt,
        ...(receipt.value.ruleId === undefined ? {} : { ruleId: receipt.value.ruleId }),
      },
      started: false,
    };
  }

  private resolvePlan(planId: string | undefined): Plan | undefined {
    if (planId !== undefined) return this.plans.get(planId);
    if (this.activePlanId !== undefined) return this.plans.get(this.activePlanId);
    return undefined;
  }

  private validateConfirmation(plan: Plan):
    | { readonly kind: 'valid'; readonly plan: Plan }
    | {
        readonly kind: 'invalid';
        readonly plan: Plan;
        readonly code: string;
        readonly reason: string;
        readonly stale: boolean;
      } {
    const confirmation = plan.confirmation;
    if (confirmation === undefined) {
      const invalidated = this.invalidatePlan(plan, 'missing_confirmation');
      return {
        kind: 'invalid',
        plan: invalidated,
        code: ERROR.AUTHORIZATION_REQUIRED,
        reason: 'missing_confirmation',
        stale: true,
      };
    }
    if (!samePlanBinding(plan.binding, this.context)) {
      const invalidated = this.invalidatePlan(plan, 'binding_drift');
      return {
        kind: 'invalid',
        plan: invalidated,
        code: ERROR.AUTHORIZATION_REQUIRED,
        reason: 'binding_drift',
        stale: true,
      };
    }
    if (
      confirmation.planId !== plan.id ||
      confirmation.rev !== plan.rev ||
      confirmation.hash !== plan.hash ||
      !samePlanBinding(confirmation.binding, plan.binding) ||
      !sameValue(confirmation.binding, this.context) ||
      !planHashesMatch(plan)
    ) {
      const invalidated = this.invalidatePlan(plan, 'confirmation_mismatch');
      return {
        kind: 'invalid',
        plan: invalidated,
        code: ERROR.AUTHORIZATION_REQUIRED,
        reason: 'confirmation_mismatch',
        stale: true,
      };
    }
    if (confirmation.expiresAt !== undefined) {
      const expiresAt = Date.parse(confirmation.expiresAt);
      if (!Number.isFinite(expiresAt) || this.clock.now() >= expiresAt) {
        const invalidated = this.invalidatePlan(plan, 'confirmation_expired');
        return {
          kind: 'invalid',
          plan: invalidated,
          code: ERROR.AUTHORIZATION_REQUIRED,
          reason: 'confirmation_expired',
          stale: true,
        };
      }
    }
    return { kind: 'valid', plan };
  }

  private applyTransition(
    planId: string,
    rev: number,
    hash: string,
    event: PlanTransitionEvent,
  ): Receipt<Plan> {
    const plan = this.plans.get(planId);
    if (plan === undefined) {
      return this.rejected('rejected', ERROR.STORE_VERSION_NOT_FOUND);
    }
    if (plan.rev !== rev || plan.hash !== hash) {
      return this.rejected('stale', ERROR.STORE_CHECKSUM_MISMATCH);
    }
    if (plan.status === 'completed' || plan.status === 'cancelled') {
      return this.rejected('rejected', ERROR.RUN_TRANSITION_INVALID);
    }
    if (event === 'reject' || event === 'deny' || event === 'cancel') {
      const type: PlanEventType =
        event === 'reject' ? 'rejected' : event === 'deny' ? 'confirmation_denied' : 'cancelled';
      const reason =
        event === 'reject' ? 'user_refused' : event === 'deny' ? 'user_denied' : 'cancelled';
      const cancelled = this.cancelPlan(plan, type, reason);
      return this.acceptedReceipt(cancelled);
    }
    if (event === 'review') {
      if (plan.status !== 'draft') {
        return this.rejected('rejected', ERROR.RUN_TRANSITION_INVALID);
      }
      if (!samePlanBinding(plan.binding, this.context)) {
        this.invalidatePlan(plan, 'binding_drift');
        return this.rejected('stale', ERROR.STORE_CHECKSUM_MISMATCH);
      }
      const next = this.withStatus(plan, 'reviewing');
      this.setPolicyPlanMode(true);
      this.emit('review_started', next);
      return this.acceptedReceipt(next);
    }
    if (event === 'accept') {
      if (plan.status !== 'reviewing') {
        return this.rejected('rejected', ERROR.RUN_TRANSITION_INVALID);
      }
      if (!samePlanBinding(plan.binding, this.context) || !planHashesMatch(plan)) {
        this.invalidatePlan(plan, 'binding_drift');
        return this.rejected('stale', ERROR.STORE_CHECKSUM_MISMATCH);
      }
      const at = nowIso(this.clock.now());
      const confirmation: PlanConfirmation = {
        confirmationId: this.confirmationIdFactory(),
        planId: plan.id,
        rev: plan.rev,
        hash: plan.hash,
        binding: clone(plan.binding),
        confirmedAt: at,
      };
      const next = this.buildPlan({
        schemaVersion: 1,
        id: plan.id,
        rev: plan.rev,
        goal: plan.goal,
        assumptions: [...plan.assumptions],
        steps: clone(plan.steps),
        evidence: clone(plan.evidence),
        binding: clone(plan.binding),
        status: 'accepted',
        confirmation,
        createdAt: plan.createdAt,
        updatedAt: at,
      });
      this.plans.set(next.id, next);
      this.setPolicyPlanMode(false);
      this.emit('accepted', next, { confirmationId: confirmation.confirmationId });
      return this.acceptedReceipt(next);
    }
    if (event === 'start') {
      if (plan.status !== 'accepted') {
        return this.rejected('rejected', ERROR.RUN_TRANSITION_INVALID);
      }
      const valid = this.validateConfirmation(plan);
      if (valid.kind === 'invalid') {
        return this.rejected('stale', ERROR.STORE_CHECKSUM_MISMATCH);
      }
      const next = this.withStatus(valid.plan, 'executing');
      this.setPolicyPlanMode(false);
      this.emit('execution_started', next, {
        ...(next.confirmation === undefined
          ? {}
          : { confirmationId: next.confirmation.confirmationId }),
      });
      return this.acceptedReceipt(next);
    }
    // complete
    if (plan.status !== 'executing') {
      return this.rejected('rejected', ERROR.RUN_TRANSITION_INVALID);
    }
    const completed = this.withStatus(plan, 'completed');
    this.setPolicyPlanMode(true);
    this.emit('completed', completed);
    return this.acceptedReceipt(completed);
  }

  private cancelPlan(plan: Plan, type: PlanEventType, reason: string): Plan {
    const at = nowIso(this.clock.now());
    const cancelled = this.buildPlan({
      schemaVersion: 1,
      id: plan.id,
      rev: plan.rev,
      goal: plan.goal,
      assumptions: [...plan.assumptions],
      steps: clone(plan.steps),
      evidence: clone(plan.evidence),
      binding: clone(plan.binding),
      status: 'cancelled',
      createdAt: plan.createdAt,
      updatedAt: at,
    });
    this.plans.set(cancelled.id, cancelled);
    this.setPolicyPlanMode(true);
    this.emit(type, cancelled, { reason });
    return cancelled;
  }

  private invalidatePlan(plan: Plan, reason: string): Plan {
    if (plan.status === 'completed' || plan.status === 'cancelled') return plan;
    const at = nowIso(this.clock.now());
    const next = this.buildPlan({
      schemaVersion: 1,
      id: plan.id,
      rev: plan.rev + 1,
      goal: plan.goal,
      assumptions: [...plan.assumptions],
      steps: clone(plan.steps),
      evidence: clone(plan.evidence),
      binding: clone(this.context),
      status: 'draft',
      createdAt: plan.createdAt,
      updatedAt: at,
    });
    this.plans.set(next.id, next);
    this.activePlanId = next.id;
    this.setPolicyPlanMode(true);
    this.emit('invalidated', next, {
      reason,
      previousRev: plan.rev,
      previousHash: plan.hash,
      ...(plan.confirmation === undefined
        ? {}
        : { confirmationId: plan.confirmation.confirmationId }),
    });
    return next;
  }

  private updateContext(nextBinding: PlanBinding): void {
    if (samePlanBinding(nextBinding, this.context)) return;
    this.context = planBindingSchema.parse(nextBinding);
    for (const plan of [...this.plans.values()]) {
      if (plan.status === 'completed' || plan.status === 'cancelled') continue;
      if (!samePlanBinding(plan.binding, this.context)) {
        this.invalidatePlan(plan, 'binding_drift');
      }
    }
  }

  private withStatus(plan: Plan, status: PlanStatus): Plan {
    const next = this.buildPlan({
      schemaVersion: 1,
      id: plan.id,
      rev: plan.rev,
      goal: plan.goal,
      assumptions: [...plan.assumptions],
      steps: clone(plan.steps),
      evidence: clone(plan.evidence),
      binding: clone(plan.binding),
      status,
      ...(plan.confirmation === undefined ? {} : { confirmation: clone(plan.confirmation) }),
      createdAt: plan.createdAt,
      updatedAt: nowIso(this.clock.now()),
    });
    this.plans.set(next.id, next);
    return next;
  }

  private buildPlan(fields: PlanFields): Plan {
    const hash = planHashOf(fields);
    return planSchema.parse({ ...fields, hash });
  }

  private setPolicyPlanMode(enabled: boolean): void {
    this.authorization?.setPlanMode?.(enabled);
  }

  private emit(
    type: PlanEventType,
    plan: Plan,
    extras: {
      readonly reason?: string;
      readonly confirmationId?: string;
      readonly previousRev?: number;
      readonly previousHash?: string;
      readonly binding?: PlanBinding;
    } = {},
  ): void {
    const event = planEventSchema.parse({
      schemaVersion: 1,
      type,
      planId: plan.id,
      rev: plan.rev,
      hash: plan.hash,
      status: plan.status,
      at: nowIso(this.clock.now()),
      binding: clone(extras.binding ?? plan.binding),
      ...(extras.reason === undefined ? {} : { reason: extras.reason }),
      ...(extras.confirmationId === undefined ? {} : { confirmationId: extras.confirmationId }),
      ...(extras.previousRev === undefined ? {} : { previousRev: extras.previousRev }),
      ...(extras.previousHash === undefined ? {} : { previousHash: extras.previousHash }),
    });
    this.log.push(event);
    this.eventsSink?.emit(clone(event));
  }

  private emitDispatchDenied(plan: Plan, reason: string): void {
    this.emit('dispatch_denied', plan, { reason });
  }

  private nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  private acceptedReceipt(plan: Plan): Receipt<Plan> {
    const seq = this.nextSeq();
    return {
      requestId: `plan-${seq}`,
      seq,
      status: 'accepted',
      value: clone(plan),
    };
  }

  private rejected(status: 'rejected' | 'stale', code: string): Receipt<Plan> {
    const seq = this.nextSeq();
    return { requestId: `plan-${seq}`, seq, status, code };
  }
}

/** Serialize one plan event as a JSONL line (acceptance log / audit export). */
export function planEventJsonl(event: PlanEvent): string {
  return `${JSON.stringify(planEventSchema.parse(event))}\n`;
}
