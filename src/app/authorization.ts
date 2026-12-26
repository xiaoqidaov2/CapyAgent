import { randomUUID } from 'node:crypto';
import {
  type AuthorizationPrompt,
  authorizationPromptSchema,
  type Effect,
  type EffectDecision,
  type EffectPrincipal,
  type EffectRule,
  effectDecisionSchema,
  effectSchema,
  type Grant,
  grantSchema,
  MAX_APPROVAL_TTL_MS,
  type PolicyAuditEntry,
  type PolicyDecisionSource,
  type PolicyMode,
  policyAuditEntrySchema,
  principalKey,
  type RedactedGrant,
  redactGrant,
} from '../contracts/effect.js';
import { CapyAgentError, ERROR, type ErrorCode } from '../contracts/errors.js';
import type { Receipt, Scope } from '../contracts/execution.js';
import {
  clampApprovalTtl,
  EffectPolicy,
  type EffectRuleStore,
  effectDigest,
  effectiveRisk,
  isRuleEligible,
  isSensitiveRead,
  ruleMatches,
} from '../core/loop/policy.js';
import type {
  AuthorizationDecision,
  AuthorizationGate,
  AuthorizationRequest,
  Clock,
} from '../core/loop/ports.js';

/* -------------------------------------------------------- legacy gate (0.1) */

/**
 * 授权门（TRD §4.10A、PRD §8.2）。
 *
 * 三种策略，按副作用级别选择：
 *   1. `auto_grant` —— `readOnly` / `reversible` 不停顿：观察与可逆动作不需要人。
 *   2. `always_deny` —— 无人值守运行里的 `irreversible` / `dangerous` 一律拒绝；
 *      调度器不能替人点头（PRD §11.2）。
 *   3. `ask` —— 有人值守时由注入的回调决定；没有回调就等于没有人可问，按拒绝处理。
 *
 * 回调抛错按拒绝处理：授权门失败必须落在“不执行”一侧，不能因为异常把危险动作放过去。
 *
 * 0.2.0 exact-effect authorization lives in `EffectAuthorizationService` below;
 * this adapter stays for the loop's step-level gate until the loop is migrated.
 */

export type PolicyAuthorizationOptions = {
  /** 无人值守：危险/不可逆动作直接拒绝，不调用回调。 */
  readonly unattended?: boolean;
  /** 值守时的确认回调；返回 true 才授权。 */
  readonly confirm?: (request: AuthorizationRequest) => Promise<boolean>;
};

/** 不需要人点头的副作用级别。 */
const AUTO_GRANTED: Record<string, true> = { readOnly: true, reversible: true };

export class PolicyAuthorizationGate implements AuthorizationGate {
  private readonly unattended: boolean;
  private readonly confirm: ((request: AuthorizationRequest) => Promise<boolean>) | undefined;
  private sequence = 0;

  constructor(options: PolicyAuthorizationOptions = {}) {
    this.unattended = options.unattended ?? false;
    this.confirm = options.confirm;
  }

  async request(request: AuthorizationRequest): Promise<AuthorizationDecision> {
    this.sequence += 1;
    const authId = `auth-${request.runId}-${request.stepId}-${this.sequence}`;

    if (AUTO_GRANTED[request.sideEffect] === true) {
      return { authId, granted: true, reason: 'auto_grant' };
    }
    if (this.unattended) {
      return { authId, granted: false, reason: 'unattended_dangerous' };
    }
    const confirm = this.confirm;
    if (confirm === undefined) {
      return { authId, granted: false, reason: 'no_confirmation_channel' };
    }
    let granted: boolean;
    try {
      granted = await confirm(request);
    } catch {
      return { authId, granted: false, reason: 'confirmation_failed' };
    }
    return { authId, granted, reason: granted ? 'confirmed' : 'refused' };
  }
}

/* ------------------------------------------- exact-effect authorization (0.2) */

export type ConfirmHandler = (
  prompt: AuthorizationPrompt,
  signal: AbortSignal,
) => Promise<EffectDecision | 'approve_once' | 'deny' | 'stop' | 'create_rule'>;

/** Synchronous pre-dispatch re-check for resources, foreground focus and content. */
export type RecheckHandler = (effect: Effect) => boolean;

export type EffectAuthorizationOptions = {
  readonly policy?: EffectPolicy | undefined;
  readonly mode?: PolicyMode | undefined;
  readonly scope?: Scope | undefined;
  readonly planMode?: boolean | undefined;
  readonly unattended?: boolean | undefined;
  readonly clock?: Clock | undefined;
  readonly rules?: EffectRuleStore | undefined;
  /** Max lifetime of any single approval (clamped to 60 s). */
  readonly approvalTtlMs?: number | undefined;
  /** How long a prompt waits for a decision before stopping with `timeout`. */
  readonly promptTimeoutMs?: number | undefined;
  readonly confirm?: ConfirmHandler | undefined;
  readonly recheck?: RecheckHandler | undefined;
  readonly onStop?: ((effect: Effect) => void) | undefined;
  readonly onRuleCreated?: ((rule: EffectRule) => void) | undefined;
};

export type ConsumeFailure = {
  readonly ok: false;
  readonly code: ErrorCode;
  readonly detail: string;
  readonly source: PolicyDecisionSource;
  readonly stale: boolean;
};

export type ConsumeResult = { readonly ok: true; readonly grant: RedactedGrant } | ConsumeFailure;

type GrantRecord = {
  readonly grant: Grant;
  readonly revocationRev: number;
  consumed: boolean;
};

type PendingPrompt = {
  readonly effect: Effect;
  readonly cancel: (source: PolicyDecisionSource, detail: string) => void;
};

type WaitOutcome =
  | { readonly kind: 'decision'; readonly decision: EffectDecision }
  | {
      readonly kind: 'cancelled';
      readonly source: PolicyDecisionSource;
      readonly code: ErrorCode;
      readonly detail: string;
    };

function sourceOfGrant(decision: Grant['decision']): PolicyDecisionSource {
  if (decision === 'rule') return 'rule';
  if (decision === 'read_only') return 'read_only';
  return 'user_once';
}

function fallbackEffectId(value: unknown): string {
  if (value !== null && typeof value === 'object' && 'id' in value) {
    return typeof value.id === 'string' && value.id.length > 0 ? value.id : 'invalid-effect';
  }
  return 'invalid-effect';
}

export class EffectAuthorizationService {
  readonly policy: EffectPolicy;
  readonly rules: EffectRuleStore;
  private readonly clock: Clock;
  private readonly confirm: ConfirmHandler | undefined;
  private readonly recheck: RecheckHandler | undefined;
  private readonly approvalTtlMs: number | undefined;
  private readonly promptTimeoutMs: number;
  private readonly onStop: ((effect: Effect) => void) | undefined;
  private readonly onRuleCreated: ((rule: EffectRule) => void) | undefined;
  private readonly grants = new Map<string, GrantRecord>();
  private readonly pending = new Set<PendingPrompt>();
  private readonly auditLog: PolicyAuditEntry[] = [];
  private sequence = 0;
  private closed = false;

  constructor(options: EffectAuthorizationOptions = {}) {
    this.clock = options.clock ?? { now: () => Date.now() };
    this.policy =
      options.policy ??
      new EffectPolicy({
        mode: options.mode ?? 'ask',
        scope: options.scope,
        planMode: options.planMode ?? false,
        unattended: options.unattended ?? false,
        now: () => this.clock.now(),
        rules: options.rules,
      });
    this.rules = this.policy.rules;
    this.confirm = options.confirm;
    this.recheck = options.recheck;
    this.approvalTtlMs = options.approvalTtlMs;
    this.promptTimeoutMs = Math.max(1, Math.trunc(options.promptTimeoutMs ?? MAX_APPROVAL_TTL_MS));
    this.onStop = options.onStop;
    this.onRuleCreated = options.onRuleCreated;
  }

  /* --------------------------------------------------------------- state */

  get mode(): PolicyMode {
    return this.policy.currentMode;
  }

  get revocationRev(): number {
    return this.policy.revocationRev;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  setMode(mode: PolicyMode): void {
    this.policy.setMode(mode);
  }

  setPlanMode(enabled: boolean): void {
    this.policy.setPlanMode(enabled);
  }

  setUnattended(enabled: boolean): void {
    this.policy.setUnattended(enabled);
  }

  setScope(scope: Scope): void {
    this.policy.setScope(scope);
    this.cancelPending('revocation', 'scope_changed');
  }

  revokePrincipal(principal: string | EffectPrincipal): void {
    const key = principalKey(principal);
    this.policy.revokePrincipal(key);
    for (const entry of [...this.pending]) {
      const effectKey = `${entry.effect.runId}/${entry.effect.agentId}`;
      if (effectKey === key) entry.cancel('revocation', 'principal_revoked');
    }
  }

  revokeAll(): void {
    this.policy.revokeAll();
    this.cancelPending('revocation', 'revoked');
  }

  /** Rollback: invalidate grants/rules and drop to read-only observe, never auto-approve. */
  rollback(): void {
    this.policy.rollback();
    this.cancelPending('revocation', 'rollback');
  }

  /** Stop the task: cancel pending prompts and invalidate grants. */
  stop(): void {
    this.policy.bumpRevocation();
    this.cancelPending('abort', 'stopped');
  }

  /** Main-process shutdown/window close: every pending prompt defaults to deny. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.policy.bumpRevocation();
    this.cancelPending('closed', 'window_closed');
  }

  audit(): readonly PolicyAuditEntry[] {
    return [...this.auditLog];
  }

  pendingCount(): number {
    return this.pending.size;
  }

  /* ----------------------------------------------------------- authorize */

  async authorize(effectInput: Effect, signal: AbortSignal): Promise<Receipt<Grant>> {
    const parsed = effectSchema.safeParse(effectInput);
    if (!parsed.success) {
      const fallbackId = fallbackEffectId(effectInput);
      this.recordAudit(fallbackId, 'invalid', 'rejected', 'invalid', ERROR.CONTRACT_PARAM_INVALID);
      return this.reject(fallbackId, 'rejected', ERROR.CONTRACT_PARAM_INVALID);
    }
    const effect = parsed.data;
    if (signal.aborted) {
      this.recordAudit(effect.id, effect.kind, 'rejected', 'abort', ERROR.AUTHORIZATION_REQUIRED);
      return this.reject(effect.id, 'rejected', ERROR.AUTHORIZATION_REQUIRED);
    }
    if (this.closed) {
      this.recordAudit(effect.id, effect.kind, 'rejected', 'closed', ERROR.AUTHORIZATION_REQUIRED);
      return this.reject(effect.id, 'rejected', ERROR.AUTHORIZATION_REQUIRED);
    }

    const now = this.clock.now();
    const decision = this.policy.evaluate(effect, { now });
    if (decision.kind === 'deny') {
      const status = decision.stale ? 'stale' : 'rejected';
      this.recordAudit(effect.id, effect.kind, status, decision.source, decision.code);
      return this.reject(effect.id, status, decision.code);
    }
    if (decision.kind === 'allow') {
      return this.issueGrant(effect, decision.decision, decision.source, decision.ruleId);
    }

    // ask
    if (this.confirm === undefined) {
      this.recordAudit(
        effect.id,
        effect.kind,
        'rejected',
        'unattended',
        ERROR.AUTHORIZATION_REQUIRED,
      );
      return this.reject(effect.id, 'rejected', ERROR.AUTHORIZATION_REQUIRED);
    }
    const prompt = this.buildPrompt(effect);
    if (prompt === undefined) {
      this.recordAudit(effect.id, effect.kind, 'stale', 'timeout', ERROR.AUTHORIZATION_REQUIRED);
      return this.reject(effect.id, 'stale', ERROR.AUTHORIZATION_REQUIRED);
    }

    const revocationAtPrompt = this.policy.revocationRev;
    const outcome = await this.waitForDecision(prompt, effect, signal);
    if (outcome.kind === 'cancelled') {
      const status = outcome.source === 'timeout' ? 'stale' : 'rejected';
      this.recordAudit(effect.id, effect.kind, status, outcome.source, outcome.code);
      return this.reject(effect.id, status, outcome.code);
    }

    const confirmedAt = this.clock.now();
    if (signal.aborted) {
      this.recordAudit(effect.id, effect.kind, 'rejected', 'abort', ERROR.AUTHORIZATION_REQUIRED);
      return this.reject(effect.id, 'rejected', ERROR.AUTHORIZATION_REQUIRED);
    }
    if (this.closed) {
      this.recordAudit(effect.id, effect.kind, 'rejected', 'closed', ERROR.AUTHORIZATION_REQUIRED);
      return this.reject(effect.id, 'rejected', ERROR.AUTHORIZATION_REQUIRED);
    }
    if (this.policy.revocationRev !== revocationAtPrompt) {
      this.recordAudit(
        effect.id,
        effect.kind,
        'rejected',
        'revocation',
        ERROR.AUTHORIZATION_REQUIRED,
      );
      return this.reject(effect.id, 'rejected', ERROR.AUTHORIZATION_REQUIRED);
    }

    const choice = outcome.decision;
    if (choice === 'deny') {
      this.recordAudit(
        effect.id,
        effect.kind,
        'rejected',
        'user_once',
        ERROR.AUTHORIZATION_REQUIRED,
      );
      return this.reject(effect.id, 'rejected', ERROR.AUTHORIZATION_REQUIRED);
    }
    if (choice === 'stop') {
      this.onStop?.(effect);
      this.stop();
      this.recordAudit(effect.id, effect.kind, 'rejected', 'abort', ERROR.AUTHORIZATION_REQUIRED);
      return this.reject(effect.id, 'rejected', ERROR.AUTHORIZATION_REQUIRED);
    }

    const expiresAt = Date.parse(prompt.expiresAt);
    if (!Number.isFinite(expiresAt) || confirmedAt >= expiresAt) {
      this.recordAudit(effect.id, effect.kind, 'stale', 'timeout', ERROR.AUTHORIZATION_REQUIRED);
      return this.reject(effect.id, 'stale', ERROR.AUTHORIZATION_REQUIRED);
    }
    // State can change while a prompt is open: scope, mode, plan mode or revocation revoke it.
    const recheckDecision = this.policy.evaluate(effect, { now: confirmedAt });
    if (recheckDecision.kind === 'deny') {
      const status = recheckDecision.stale ? 'stale' : 'rejected';
      this.recordAudit(
        effect.id,
        effect.kind,
        status,
        recheckDecision.source,
        recheckDecision.code,
      );
      return this.reject(effect.id, status, recheckDecision.code);
    }

    if (choice === 'create_rule') {
      if (!prompt.lowRisk || !isRuleEligible(effect)) {
        this.recordAudit(
          effect.id,
          effect.kind,
          'rejected',
          'invalid',
          ERROR.CONTRACT_PARAM_INVALID,
        );
        return this.reject(effect.id, 'rejected', ERROR.CONTRACT_PARAM_INVALID);
      }
      const rule = this.policy.createRule(effect, { now: confirmedAt });
      this.onRuleCreated?.(rule);
      return this.issueGrant(effect, 'rule', 'rule', rule.ruleId);
    }
    return this.issueGrant(effect, 'user_once', 'user_once');
  }

  /* ------------------------------------------------------------- consume */

  /**
   * One-time consumption by the trusted dispatcher. Any changed field, second
   * consume, expiry, revocation or failed pre-dispatch re-check fails with zero dispatch.
   */
  consume(grantId: string, effectInput: Effect): void {
    const result = this.tryConsume(grantId, effectInput);
    if (!result.ok) {
      throw new CapyAgentError(result.code, result.detail, { detail: result.detail });
    }
  }

  tryConsume(grantId: string, effectInput: Effect): ConsumeResult {
    const parsed = effectSchema.safeParse(effectInput);
    if (!parsed.success) {
      const fallbackId = fallbackEffectId(effectInput);
      this.recordAudit(fallbackId, 'invalid', 'rejected', 'invalid', ERROR.CONTRACT_PARAM_INVALID);
      return {
        ok: false,
        code: ERROR.CONTRACT_PARAM_INVALID,
        detail: 'invalid_effect',
        source: 'invalid',
        stale: false,
      };
    }
    const effect = parsed.data;
    const record = this.grants.get(grantId);
    if (record === undefined) {
      this.recordAudit(effect.id, effect.kind, 'rejected', 'invalid', ERROR.AUTHORIZATION_REQUIRED);
      return {
        ok: false,
        code: ERROR.AUTHORIZATION_REQUIRED,
        detail: 'unknown_grant',
        source: 'invalid',
        stale: false,
      };
    }
    const fail = (
      source: PolicyDecisionSource,
      detail: string,
      stale = false,
      code: ErrorCode = ERROR.AUTHORIZATION_REQUIRED,
    ): ConsumeFailure => {
      this.recordAudit(effect.id, effect.kind, stale ? 'stale' : 'rejected', source, code);
      return { ok: false, code, detail, source, stale };
    };

    if (record.consumed) return fail('invalid', 'grant_already_consumed');
    if (record.revocationRev !== this.policy.revocationRev) {
      return fail('revocation', 'grant_revoked');
    }
    if (
      effect.scopeRev !== record.grant.scopeRev ||
      effect.scopeRev !== this.policy.currentScope.rev
    ) {
      return fail('scope', 'scope_changed', true);
    }
    if (
      record.grant.principal.runId !== effect.runId ||
      record.grant.principal.agentId !== effect.agentId
    ) {
      return fail('invalid', 'principal_mismatch', true);
    }
    if ((record.grant.workspace ?? undefined) !== (effect.workspace ?? undefined)) {
      return fail('invalid', 'workspace_mismatch', true);
    }
    if (record.grant.leaseGeneration !== effect.leaseGeneration) {
      return fail('invalid', 'lease_generation_mismatch', true);
    }
    if (record.grant.effectId !== effect.id || record.grant.effectDigest !== effectDigest(effect)) {
      return fail('invalid', 'effect_changed', true);
    }

    const now = this.clock.now();
    const grantedUntil = Date.parse(record.grant.expiresAt);
    const effectUntil = Date.parse(effect.expiresAt);
    if (
      !Number.isFinite(grantedUntil) ||
      !Number.isFinite(effectUntil) ||
      now >= grantedUntil ||
      now >= effectUntil
    ) {
      return fail('timeout', 'approval_expired', true);
    }

    const current = this.policy.evaluate(effect, { now });
    if (current.kind === 'deny') {
      return fail(current.source, current.detail, current.stale, current.code as ErrorCode);
    }

    if (record.grant.decision === 'rule') {
      const rule =
        record.grant.ruleId === undefined ? undefined : this.policy.rules.get(record.grant.ruleId);
      if (rule === undefined || rule.disabled === true) {
        return fail('revocation', 'rule_revoked', true);
      }
      if (
        !ruleMatches(rule, effect, {
          now,
          scopeRev: this.policy.currentScope.rev,
          unattended: this.policy.isUnattended,
        })
      ) {
        return fail('rule', 'rule_no_longer_matches', true);
      }
    }

    if (this.recheck !== undefined) {
      let ok = false;
      try {
        ok = this.recheck(effect);
      } catch {
        ok = false;
      }
      if (!ok) return fail('invalid', 'recheck_failed');
    }

    record.consumed = true;
    const source = sourceOfGrant(record.grant.decision);
    this.recordAudit(effect.id, effect.kind, 'consumed', source, undefined, record.grant.ruleId);
    return { ok: true, grant: redactGrant(record.grant) };
  }

  /* ------------------------------------------------------------- internal */

  private buildPrompt(effect: Effect): AuthorizationPrompt | undefined {
    const now = this.clock.now();
    const effectExpiry = Date.parse(effect.expiresAt);
    if (!Number.isFinite(effectExpiry) || effectExpiry <= now) return undefined;
    const approvalWindow = now + clampApprovalTtl(this.approvalTtlMs);
    const expiresAt = new Date(Math.min(approvalWindow, effectExpiry)).toISOString();
    const risk = effectiveRisk(effect);
    const command =
      effect.argv !== undefined
        ? effect.argv.join(' ')
        : effect.kind === 'shell' || effect.kind === 'runShell'
          ? effect.resource
          : undefined;
    const action = command === undefined ? effect.kind : `${effect.kind} ${command}`;
    const lowRisk = isRuleEligible(effect);
    const rulePreview = lowRisk ? this.policy.previewRule(effect, { now }) : undefined;
    const prompt: AuthorizationPrompt = {
      authId: `auth-${randomUUID()}`,
      effectId: effect.id,
      requester: { runId: effect.runId, agentId: effect.agentId },
      ...(effect.parent === undefined ? {} : { parent: effect.parent }),
      intent: effect.intent ?? `执行动作 ${effect.kind}`,
      action,
      resource: effect.resource,
      target: effect.target ?? effect.resource,
      argv: effect.argv === undefined ? [] : [...effect.argv],
      cwd: effect.cwdRealPath ?? effect.workspace ?? '(未指定工作目录)',
      ...(effect.diff === undefined ? {} : { diff: effect.diff }),
      ...(effect.preview === undefined ? {} : { preview: effect.preview }),
      risk,
      expiresAt,
      reversible: effect.reversible ?? (risk === 'reversible' || risk === 'readOnly'),
      lowRisk,
      sensitive: isSensitiveRead(effect) || effect.sensitive === true,
      ...(effect.requiresForeground === undefined
        ? {}
        : { requiresForeground: effect.requiresForeground }),
      ...(effect.requiresElevation === undefined
        ? {}
        : { requiresElevation: effect.requiresElevation }),
      ...(rulePreview === undefined ? {} : { rulePreview }),
    };
    return authorizationPromptSchema.parse(prompt);
  }

  private waitForDecision(
    prompt: AuthorizationPrompt,
    effect: Effect,
    signal: AbortSignal,
  ): Promise<WaitOutcome> {
    const confirm = this.confirm;
    if (confirm === undefined) {
      return Promise.resolve({
        kind: 'cancelled',
        source: 'unattended',
        code: ERROR.AUTHORIZATION_REQUIRED,
        detail: 'no_confirmation_channel',
      });
    }
    const controller = new AbortController();
    const { promise, resolve } = Promise.withResolvers<WaitOutcome>();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (outcome: WaitOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      this.pending.delete(entry);
      resolve(outcome);
    };
    const cancel = (source: PolicyDecisionSource, detail: string): void => {
      if (settled) return;
      controller.abort();
      finish({
        kind: 'cancelled',
        source,
        code: ERROR.AUTHORIZATION_REQUIRED,
        detail,
      });
    };
    const entry: PendingPrompt = { effect, cancel };
    const onAbort = (): void => cancel('abort', 'aborted');
    this.pending.add(entry);
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => cancel('timeout', 'prompt_timeout'), this.promptTimeoutMs);

    Promise.resolve()
      .then(() => confirm(prompt, controller.signal))
      .then(
        (decision) => {
          if (settled) return;
          const parsed = effectDecisionSchema.safeParse(decision);
          if (!parsed.success) {
            finish({
              kind: 'cancelled',
              source: 'invalid',
              code: ERROR.CONTRACT_PARAM_INVALID,
              detail: 'invalid_decision',
            });
            return;
          }
          finish({ kind: 'decision', decision: parsed.data });
        },
        () => {
          if (settled) return;
          finish({
            kind: 'cancelled',
            source: 'closed',
            code: ERROR.AUTHORIZATION_REQUIRED,
            detail: 'confirmation_failed',
          });
        },
      );
    return promise;
  }

  private cancelPending(source: PolicyDecisionSource, detail: string): void {
    for (const entry of [...this.pending]) entry.cancel(source, detail);
  }

  private issueGrant(
    effect: Effect,
    decision: Grant['decision'],
    source: PolicyDecisionSource,
    ruleId?: string,
  ): Receipt<Grant> {
    const now = this.clock.now();
    const effectExpiry = Date.parse(effect.expiresAt);
    if (!Number.isFinite(effectExpiry) || effectExpiry <= now) {
      this.recordAudit(effect.id, effect.kind, 'stale', 'timeout', ERROR.AUTHORIZATION_REQUIRED);
      return this.reject(effect.id, 'stale', ERROR.AUTHORIZATION_REQUIRED);
    }
    let expiryMs = Math.min(now + clampApprovalTtl(this.approvalTtlMs), effectExpiry);
    if (decision === 'rule' && ruleId !== undefined) {
      const rule = this.policy.rules.get(ruleId);
      if (rule === undefined || rule.disabled === true) {
        this.recordAudit(
          effect.id,
          effect.kind,
          'rejected',
          'revocation',
          ERROR.AUTHORIZATION_REQUIRED,
        );
        return this.reject(effect.id, 'rejected', ERROR.AUTHORIZATION_REQUIRED);
      }
      const ruleExpiry = Date.parse(rule.expiresAt);
      if (Number.isFinite(ruleExpiry)) expiryMs = Math.min(expiryMs, ruleExpiry);
    }
    if (expiryMs <= now) {
      this.recordAudit(effect.id, effect.kind, 'stale', 'timeout', ERROR.AUTHORIZATION_REQUIRED);
      return this.reject(effect.id, 'stale', ERROR.AUTHORIZATION_REQUIRED);
    }
    const grant = grantSchema.parse({
      grantId: `grant-${randomUUID()}`,
      effectId: effect.id,
      effectDigest: effectDigest(effect),
      principal: { runId: effect.runId, agentId: effect.agentId },
      ...(effect.workspace === undefined ? {} : { workspace: effect.workspace }),
      scopeRev: effect.scopeRev,
      ...(effect.leaseGeneration === undefined ? {} : { leaseGeneration: effect.leaseGeneration }),
      revocationRev: this.policy.revocationRev,
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(expiryMs).toISOString(),
      decision,
      ...(ruleId === undefined ? {} : { ruleId }),
    });
    this.grants.set(grant.grantId, {
      grant,
      revocationRev: this.policy.revocationRev,
      consumed: false,
    });
    this.recordAudit(effect.id, effect.kind, 'accepted', source, undefined, ruleId);
    this.sequence += 1;
    return {
      requestId: effect.id,
      seq: this.sequence,
      status: 'accepted',
      value: grant,
    };
  }

  private reject(requestId: string, status: 'rejected' | 'stale', code: string): Receipt<Grant> {
    this.sequence += 1;
    return { requestId, seq: this.sequence, status, code };
  }

  private recordAudit(
    effectId: string,
    kind: string,
    decision: PolicyAuditEntry['decision'],
    source: PolicyDecisionSource,
    code?: string,
    ruleId?: string,
  ): void {
    const entry: PolicyAuditEntry = {
      seq: this.auditLog.length,
      at: new Date(this.clock.now()).toISOString(),
      effectId: effectId.length > 0 ? effectId : 'unknown',
      kind: kind.length > 0 ? kind : 'unknown',
      decision,
      source,
      ...(code === undefined ? {} : { code }),
      ...(ruleId === undefined ? {} : { ruleId }),
    };
    this.auditLog.push(policyAuditEntrySchema.parse(entry));
  }
}

/* --------------------------------------- orchestration gate (0.2.0 wiring) */

export type EffectAuthorizationGateOptions = EffectAuthorizationOptions & {
  /**
   * Called when a prompt is about to be shown. Real GUI hosts use this to emit
   * `authorization.required` with the full redacted prompt before waiting.
   */
  readonly onPrompt?:
    | ((prompt: AuthorizationPrompt, signal: AbortSignal, effect: Effect | undefined) => void)
    | undefined;
  /** Legacy step-level confirmation bridge for hosts that still call `request`. */
  readonly legacyConfirm?: ((request: AuthorizationRequest) => Promise<boolean>) | undefined;
};

/**
 * `AuthorizationGate` adapter over `EffectAuthorizationService` for the loop,
 * CLI composition and the real GUI service. The legacy `request` method is kept
 * only for old step-level consumers; the loop uses `authorizeEffect` and
 * `consumeEffect` so grants are bound to the exact effect and consumed once
 * immediately before dispatch.
 */
export class EffectAuthorizationGate implements AuthorizationGate {
  readonly service: EffectAuthorizationService;
  private readonly promptAuthIds = new Set<string>();
  private readonly promptsByEffect = new Map<string, AuthorizationPrompt>();
  private readonly effectsByEffectId = new Map<string, Effect>();
  private readonly legacy: PolicyAuthorizationGate;

  constructor(options: EffectAuthorizationGateOptions = {}) {
    const { onPrompt, legacyConfirm, confirm, ...serviceOptions } = options;
    this.service = new EffectAuthorizationService({
      ...serviceOptions,
      ...(confirm === undefined
        ? {}
        : {
            confirm: async (prompt: AuthorizationPrompt, signal: AbortSignal) => {
              this.promptAuthIds.add(prompt.authId);
              this.promptsByEffect.set(prompt.effectId, prompt);
              onPrompt?.(prompt, signal, this.effectsByEffectId.get(prompt.effectId));
              return await confirm(prompt, signal);
            },
          }),
    });
    this.legacy = new PolicyAuthorizationGate({
      unattended: options.unattended ?? false,
      ...(legacyConfirm === undefined ? {} : { confirm: legacyConfirm }),
    });
  }

  get scopeRev(): number {
    return this.service.policy.currentScope.rev;
  }

  async request(request: AuthorizationRequest): Promise<AuthorizationDecision> {
    return this.legacy.request(request);
  }

  owns(authId: string): boolean {
    return this.promptAuthIds.has(authId);
  }

  async authorizeEffect(effect: Effect, signal: AbortSignal): Promise<AuthorizationDecision> {
    this.effectsByEffectId.set(effect.id, effect);
    try {
      const receipt = await this.service.authorize(effect, signal);
      const prompt = this.promptsByEffect.get(effect.id);
      this.promptsByEffect.delete(effect.id);
      if (receipt.status === 'accepted') {
        return {
          authId: prompt?.authId ?? receipt.value.grantId,
          granted: true,
          reason: prompt === undefined ? receipt.value.decision : 'confirmed',
          grantId: receipt.value.grantId,
          prompted: prompt !== undefined,
          effect,
        };
      }
      return {
        authId: prompt?.authId ?? `auth-${effect.id}`,
        granted: false,
        reason: receipt.code,
        prompted: prompt !== undefined,
        effect,
      };
    } finally {
      this.effectsByEffectId.delete(effect.id);
    }
  }

  consumeEffect(grantId: string, effect: Effect): void {
    this.service.consume(grantId, effect);
  }
}
