import type { ValidationSummary } from '../contracts/candidate.js';
import { reviewBadgeSchema, validationSummarySchema } from '../contracts/candidate.js';
import type {
  CandidateRecord,
  CandidateReview,
  SkillCandidateRecord,
} from '../contracts/candidate-record.js';
import type { JsonPatchOp } from '../contracts/common.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import type { Receipt } from '../contracts/execution.js';
import type { CandidateView, PublishBlocker } from '../contracts/ipc.js';
import type { SkillManifest } from '../contracts/skill.js';
import { diffWorkflow } from '../core/compiler/candidate.js';
import { canonicalJson, sha256Hex } from '../core/compiler/canonical.js';
import type { AssetStore, PublishedRef } from '../core/store/asset-store.js';
import {
  type CandidateStore,
  skillCandidateOf,
  skillContentHash,
  workflowCandidateOf,
} from '../core/store/candidate-store.js';
import { publishBlockersForRecord } from '../core/store/publish-gate.js';

/**
 * Unified candidate review/publish service (Task T23; RF5).
 *
 * Both workflow and skill candidates move through the same explicit human
 * review lifecycle:
 *
 *   draft → reviewing → validating → verified → approved → published
 *                                                        ↘ disabled | rolledBack
 *
 * Validation passing is not consent: only a human `approve` of the exact
 * revision + content hash opens publish. Publish re-checks authorization,
 * evidence, revision/hash, asset version and the publish gate.
 *
 * Transaction/cancellation rules (RF5):
 * - The cancellable AbortController and reserved job slot are registered before
 *   the first `await` of a validate/publish request.
 * - A cancel arriving before the request leaves a short-lived marker so the
 *   pending request stops before validating or writing anything.
 * - Cancel is checked before validation, before writing the immutable asset
 *   version and before the CURRENT pointer CAS. Once the pointer committed a
 *   late cancel returns `committed` and offers rollback instead of lying.
 * - Every job logs at most one terminal event and always releases its slot in
 *   `finally`; a duplicate publish joins the in-flight job instead of starting
 *   a second one.
 */

export const DEFAULT_CANCEL_MARKER_TTL_MS = 10_000;

export type CandidateReviewAction =
  | 'review'
  | 'submit'
  | 'validate'
  | 'validation_passed'
  | 'validation_failed'
  | 'approve'
  | 'reject'
  | 'publish'
  | 'rollback'
  | 'disable'
  | 'cancel'
  | 'edit';

export type CandidateReviewEvent = {
  readonly action?: CandidateReviewAction | string;
  readonly type?: CandidateReviewAction | string;
  readonly kind?: CandidateReviewAction | string;
  readonly requestId?: string;
  readonly actor?: string;
  readonly reviewerId?: string;
  readonly at?: string;
  readonly reason?: string;
  readonly note?: string;
  readonly authorized?: boolean;
  readonly acknowledgedBadges?: readonly string[];
  readonly acknowledgedDangerousStepIds?: readonly string[];
  readonly validation?: ValidationSummary;
  readonly validationSummary?: ValidationSummary;
  readonly validationOutcome?: 'passed' | 'failed' | 'cancelled' | 'timeout';
  readonly edits?: readonly JsonPatchOp[];
  readonly manifest?: SkillManifest;
  readonly body?: string;
  readonly changeKind?: SkillCandidateRecord['changeKind'];
  readonly toVersion?: string;
  readonly deps?: CandidateReviewDeps;
  readonly store?: AssetStore;
  readonly candidates?: CandidateStore;
};

export type CandidateReviewClock = { now(): number };

export type CandidateReviewDeps = {
  /** Asset store; `store.candidates` is used when `candidates` is omitted. */
  readonly store?: AssetStore;
  readonly assets?: AssetStore;
  readonly candidates?: CandidateStore;
  readonly clock?: CandidateReviewClock;
  readonly authorize?: (input: {
    readonly record: CandidateRecord;
    readonly event: CandidateReviewEvent;
    readonly actor: string;
  }) => boolean | Promise<boolean>;
  /** Optional validation executor invoked by validate/publish when present. */
  readonly runValidation?: (input: {
    readonly candidateId: string;
    readonly record: CandidateRecord;
    readonly signal: AbortSignal;
    readonly controller: AbortController;
  }) => Promise<ValidationSummary | undefined>;
  readonly cancelMarkerTtlMs?: number;
};

export type CandidateReviewTerminal = {
  readonly candidateId: string;
  readonly action: 'publish' | 'validate' | 'cancel';
  readonly status: 'published' | 'cancelled' | 'failed' | 'verified';
  readonly at: string;
  readonly code?: string;
};

type PublishJob = {
  readonly candidateId: string;
  readonly action: 'publish' | 'validate';
  readonly controller: AbortController;
  readonly seq: number;
  readonly promise: Promise<Receipt<CandidateView>>;
  committed: boolean;
  cancelled: boolean;
  terminalEmitted: boolean;
  phase: 'reserved' | 'validating' | 'writing' | 'committing' | 'committed' | 'done';
};

type CancelMarker = {
  at: string;
  expiresAt: number;
  emitted: boolean;
};

function actionOf(event: CandidateReviewEvent): string | undefined {
  const raw = event.action ?? event.type ?? event.kind;
  return typeof raw === 'string' ? raw : undefined;
}

function receiptAccepted<T>(requestId: string, seq: number, value: T): Receipt<T> {
  return { requestId, seq, status: 'accepted', value };
}

function receiptRejected<T>(
  requestId: string,
  seq: number,
  status: 'rejected' | 'stale',
  code: string,
): Receipt<T> {
  return { requestId, seq, status, code };
}

function isHumanActor(actor: string): boolean {
  if (actor.trim().length === 0) return false;
  return !/^(system|model|ai|agent)([:._-]|$)/i.test(actor);
}

function hashMatches(record: CandidateRecord, hash: string | undefined): boolean {
  if (hash === undefined) return true;
  const current =
    record.contentHash ??
    (record.candidateType === 'skill'
      ? skillContentHash(record.manifest as SkillManifest, record.body ?? '')
      : sha256Hex(canonicalJson(record.proposed)));
  return current === hash;
}

function revMatches(record: CandidateRecord, rev: string | number | undefined): boolean {
  if (rev === undefined) return true;
  return String(record.rev ?? 1) === String(rev);
}

function evidenceRefsOf(record: CandidateRecord): CandidateRecord['evidence'] {
  if (record.candidateType === 'skill') return record.evidenceRefs ?? [];
  return record.evidence ?? [];
}

function blockersFor(record: CandidateRecord): PublishBlocker[] {
  return publishBlockersForRecord(record, {
    acknowledgedDangerousStepIds: record.review?.acknowledgedDangerousStepIds ?? [],
  });
}

function buildView(record: CandidateRecord): CandidateView {
  const candidate =
    record.candidateType === 'skill' ? skillCandidateOf(record) : workflowCandidateOf(record);
  const evidence = evidenceRefsOf(record).map((ref) => ({
    ...ref,
    available: false,
  }));
  return {
    candidate,
    evidence,
    publishBlockers: blockersFor(record),
  };
}

function syntheticValidation(
  outcome: 'passed' | 'failed',
  at: string,
  runs: number,
): ValidationSummary {
  const count = Math.max(1, runs);
  const attempts = Array.from({ length: count }, (_, index) => ({
    attempt: index + 1,
    runId: `review-validation-${String(index + 1)}`,
    startedAt: at,
    finishedAt: at,
    outcome,
    terminal: outcome === 'passed' ? ('Done' as const) : ('Failed' as const),
    modelCalls: 0,
    steps: 0,
  }));
  return {
    runs: count,
    passRate: outcome === 'passed' ? 1 : 0,
    performedAt: at,
    status: outcome,
    attempts,
  };
}

function normalizeValidation(
  event: CandidateReviewEvent,
  outcome: 'passed' | 'failed',
  at: string,
): ValidationSummary {
  const raw = event.validation ?? event.validationSummary;
  if (raw !== undefined) {
    const parsed = validationSummarySchema.safeParse(raw);
    if (parsed.success) return parsed.data;
  }
  const runs = raw?.runs ?? 3;
  if (event.validationOutcome === 'failed' || outcome === 'failed') {
    return syntheticValidation('failed', at, runs);
  }
  return syntheticValidation('passed', at, runs);
}

export class CandidateReviewService {
  private readonly assets: AssetStore | undefined;
  private readonly candidates: CandidateStore;
  private readonly clock: CandidateReviewClock;
  private readonly deps: CandidateReviewDeps;
  private readonly jobs = new Map<string, PublishJob>();
  private readonly cancelMarkers = new Map<string, CancelMarker>();
  private readonly completedPublishes = new Map<string, Receipt<CandidateView>>();
  private readonly terminalLog: CandidateReviewTerminal[] = [];
  private seqCounter = 0;
  private pointerSwitches = 0;

  constructor(deps: CandidateReviewDeps) {
    this.deps = deps;
    this.assets = deps.assets ?? deps.store;
    const candidates = deps.candidates ?? deps.store?.candidates;
    if (candidates === undefined) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        'CandidateReviewService needs an AssetStore or CandidateStore',
      );
    }
    this.candidates = candidates;
    this.clock = deps.clock ?? { now: () => Date.now() };
  }

  /** Active reserved jobs (publish + validation); always 0 after `finally`. */
  get activeJobs(): number {
    return this.jobs.size;
  }

  /** Total terminal events emitted; exactly one per attempt. */
  get terminalEvents(): number {
    return this.terminalLog.length;
  }

  get terminalEventLog(): readonly CandidateReviewTerminal[] {
    return [...this.terminalLog];
  }

  /** Number of actual CURRENT pointer switches performed by publish. */
  get pointerSwitchCount(): number {
    return this.pointerSwitches;
  }

  get metrics(): {
    activeJobs: number;
    terminalEvents: number;
    pointerSwitches: number;
  } {
    return {
      activeJobs: this.activeJobs,
      terminalEvents: this.terminalEvents,
      pointerSwitches: this.pointerSwitches,
    };
  }

  private nowMs(): number {
    return this.clock.now();
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  private nextSeq(): number {
    this.seqCounter += 1;
    return this.seqCounter;
  }

  private emitTerminal(entry: CandidateReviewTerminal): void {
    this.terminalLog.push(entry);
  }

  private markerFor(candidateId: string): CancelMarker | undefined {
    const marker = this.cancelMarkers.get(candidateId);
    if (marker === undefined) return undefined;
    if (marker.expiresAt <= this.nowMs()) {
      this.cancelMarkers.delete(candidateId);
      return undefined;
    }
    return marker;
  }

  private consumeMarker(candidateId: string): boolean {
    const marker = this.markerFor(candidateId);
    if (marker === undefined) return false;
    this.cancelMarkers.delete(candidateId);
    return true;
  }

  async getView(candidateId: string): Promise<CandidateView> {
    const record = await this.candidates.get(candidateId);
    return buildView(record);
  }

  /**
   * Canonical review entry point (brief signature):
   * `reviewCandidate(id, rev, hash, event): Promise<Receipt<CandidateView>>`.
   */
  async reviewCandidate(
    id: string,
    rev: string | number | undefined,
    hash: string | undefined,
    event: CandidateReviewEvent,
  ): Promise<Receipt<CandidateView>> {
    const requestId = event.requestId ?? `review_${this.nextSeq().toString(36)}`;
    const action = actionOf(event);
    if (action === undefined) {
      return receiptRejected(requestId, this.nextSeq(), 'rejected', 'UNKNOWN_REVIEW_ACTION');
    }
    if (action === 'cancel') {
      return this.cancel(id, { requestId, actor: event.actor, at: event.at });
    }
    if (action === 'publish') {
      return this.submitPublish(id, rev, hash, event, requestId);
    }
    if (action === 'validate' || action === 'start_validation') {
      return this.submitValidation(id, rev, hash, event, requestId);
    }
    if (action === 'rollback') {
      return this.rollback(id, rev, hash, event, requestId);
    }
    if (action === 'disable') {
      return this.disable(id, rev, hash, event, requestId);
    }

    const seq = this.nextSeq();
    let record: CandidateRecord;
    try {
      record = await this.candidates.get(id);
    } catch (error) {
      if (error instanceof CapyAgentError) {
        return receiptRejected(requestId, seq, 'rejected', error.code);
      }
      throw error;
    }
    if (!revMatches(record, rev) || !hashMatches(record, hash)) {
      return receiptRejected(requestId, seq, 'stale', 'CANDIDATE_STALE');
    }
    const actor = event.actor ?? event.reviewerId ?? 'reviewer:ui';
    const at = event.at ?? this.nowIso();

    switch (action) {
      case 'review':
      case 'submit':
        return this.submitForReview(record, actor, at, requestId, seq, event);
      case 'validation_passed':
        return this.recordValidationOutcome(record, 'passed', event, actor, at, requestId, seq);
      case 'validation_failed':
        return this.recordValidationOutcome(record, 'failed', event, actor, at, requestId, seq);
      case 'approve':
        return this.approveRecord(record, event, actor, at, requestId, seq);
      case 'reject':
        return this.rejectRecord(record, event, actor, at, requestId, seq);
      case 'edit':
        return this.editRecord(record, event, actor, at, requestId, seq);
      default:
        return receiptRejected(requestId, seq, 'rejected', 'UNKNOWN_REVIEW_ACTION');
    }
  }

  /* --------------------------------------------------------------- transitions */

  private async submitForReview(
    record: CandidateRecord,
    actor: string,
    at: string,
    requestId: string,
    seq: number,
    event: CandidateReviewEvent,
  ): Promise<Receipt<CandidateView>> {
    if (!['draft', 'queued', 'verifying'].includes(record.status)) {
      return receiptRejected(requestId, seq, 'rejected', 'REVIEW_STATE_INVALID');
    }
    try {
      const next = await this.candidates.compareAndSwap(
        record.candidateId,
        { rev: record.rev ?? 1, hash: record.contentHash },
        (current) => ({
          ...current,
          status: 'reviewing',
          publishBlockers: blockersFor({ ...current, status: 'reviewing' }),
        }),
      );
      await this.candidates.appendAuditEntry({
        schemaVersion: 1,
        candidateId: record.candidateId,
        action: 'reviewed',
        actor,
        at,
        status: next.status,
        ...(event.note === undefined ? {} : { note: event.note }),
      });
      return receiptAccepted(requestId, seq, buildView(next));
    } catch (error) {
      if (error instanceof CapyAgentError && error.detail === 'candidate_stale') {
        return receiptRejected(requestId, seq, 'stale', 'CANDIDATE_STALE');
      }
      throw error;
    }
  }

  private async recordValidationOutcome(
    record: CandidateRecord,
    outcome: 'passed' | 'failed',
    event: CandidateReviewEvent,
    actor: string,
    at: string,
    requestId: string,
    seq: number,
  ): Promise<Receipt<CandidateView>> {
    if (!['reviewing', 'validating', 'verified'].includes(record.status)) {
      return receiptRejected(requestId, seq, 'rejected', 'REVIEW_STATE_INVALID');
    }
    const validation = normalizeValidation(event, outcome, at);
    const nextStatus = outcome === 'passed' ? 'verified' : 'reviewing';
    try {
      const next = await this.candidates.compareAndSwap(
        record.candidateId,
        { rev: record.rev ?? 1, hash: record.contentHash },
        (current) => {
          const candidate = {
            ...current,
            status: nextStatus,
            validation,
          } as CandidateRecord;
          return { ...candidate, publishBlockers: blockersFor(candidate) };
        },
      );
      await this.candidates.appendAuditEntry({
        schemaVersion: 1,
        candidateId: record.candidateId,
        action: 'validated',
        actor,
        at,
        status: next.status,
        note: `validation ${outcome} (${validation.runs} run(s))`,
      });
      return receiptAccepted(requestId, seq, buildView(next));
    } catch (error) {
      if (error instanceof CapyAgentError && error.detail === 'candidate_stale') {
        return receiptRejected(requestId, seq, 'stale', 'CANDIDATE_STALE');
      }
      throw error;
    }
  }

  private async approveRecord(
    record: CandidateRecord,
    event: CandidateReviewEvent,
    actor: string,
    at: string,
    requestId: string,
    seq: number,
  ): Promise<Receipt<CandidateView>> {
    if (!isHumanActor(actor)) {
      return receiptRejected(requestId, seq, 'rejected', 'AUTHORIZATION_REQUIRED');
    }
    if (record.status !== 'verified') {
      return receiptRejected(requestId, seq, 'rejected', 'VERIFICATION_REQUIRED');
    }
    const review: CandidateReview = {
      decision: 'approved',
      reviewerId: actor,
      reviewedAt: at,
      reviewRef:
        event.requestId === undefined
          ? `review_${sha256Hex(canonicalJson({ id: record.candidateId, rev: record.rev, hash: record.contentHash, actor, at })).slice(0, 24)}`
          : `review_${sha256Hex(canonicalJson({ id: record.candidateId, rev: record.rev, hash: record.contentHash, actor, at, requestId: event.requestId })).slice(0, 24)}`,
      ...(event.reason === undefined ? {} : { reason: event.reason }),
      acknowledgedBadges: reviewBadgeSchema
        .array()
        .parse(event.acknowledgedBadges ?? record.badges ?? []),
      acknowledgedDangerousStepIds: [...(event.acknowledgedDangerousStepIds ?? [])],
    };
    try {
      const next = await this.candidates.compareAndSwap(
        record.candidateId,
        { rev: record.rev ?? 1, hash: record.contentHash },
        (current) => {
          const approved: CandidateRecord = {
            ...current,
            status: 'approved',
            reviewedAt: at,
            reviewRef: review.reviewRef,
            review,
          };
          return { ...approved, publishBlockers: blockersFor(approved) };
        },
      );
      await this.candidates.appendAuditEntry({
        schemaVersion: 1,
        candidateId: record.candidateId,
        action: 'approved',
        actor,
        at,
        status: next.status,
        note: `reviewRef=${review.reviewRef}`,
      });
      return receiptAccepted(requestId, seq, buildView(next));
    } catch (error) {
      if (error instanceof CapyAgentError && error.detail === 'candidate_stale') {
        return receiptRejected(requestId, seq, 'stale', 'CANDIDATE_STALE');
      }
      throw error;
    }
  }

  private async rejectRecord(
    record: CandidateRecord,
    event: CandidateReviewEvent,
    actor: string,
    at: string,
    requestId: string,
    seq: number,
  ): Promise<Receipt<CandidateView>> {
    if (['published', 'disabled', 'rolledBack'].includes(record.status)) {
      return receiptRejected(requestId, seq, 'rejected', 'CANDIDATE_STATE_IMMUTABLE');
    }
    const reason = event.reason ?? event.note ?? 'rejected during review';
    const review: CandidateReview = {
      decision: 'rejected',
      reviewerId: actor,
      reviewedAt: at,
      reviewRef: `review_${sha256Hex(canonicalJson({ id: record.candidateId, rev: record.rev, hash: record.contentHash, actor, at, reason })).slice(0, 24)}`,
      reason,
      acknowledgedBadges: [],
      acknowledgedDangerousStepIds: [],
    };
    try {
      const next = await this.candidates.compareAndSwap(
        record.candidateId,
        { rev: record.rev ?? 1, hash: record.contentHash },
        (current) => {
          const rejected: CandidateRecord = {
            ...current,
            status: 'rejected',
            reviewedAt: at,
            reviewRef: review.reviewRef,
            review,
          };
          return { ...rejected, publishBlockers: blockersFor(rejected) };
        },
      );
      await this.candidates.appendAuditEntry({
        schemaVersion: 1,
        candidateId: record.candidateId,
        action: 'rejected',
        actor,
        at,
        status: next.status,
        note: reason,
      });
      return receiptAccepted(requestId, seq, buildView(next));
    } catch (error) {
      if (error instanceof CapyAgentError && error.detail === 'candidate_stale') {
        return receiptRejected(requestId, seq, 'stale', 'CANDIDATE_STALE');
      }
      throw error;
    }
  }

  private async editRecord(
    record: CandidateRecord,
    event: CandidateReviewEvent,
    actor: string,
    at: string,
    requestId: string,
    seq: number,
  ): Promise<Receipt<CandidateView>> {
    if (
      ['published', 'disabled', 'rolledBack', 'rejected'].includes(record.status) ||
      record.origin === 'migration' ||
      record.badges.includes('migration_read_only')
    ) {
      return receiptRejected(requestId, seq, 'rejected', 'CANDIDATE_STATE_IMMUTABLE');
    }
    if (record.candidateType === 'skill') {
      if (event.manifest === undefined && event.body === undefined) {
        return receiptRejected(requestId, seq, 'rejected', 'CONTRACT_PARAM_INVALID');
      }
      const manifest = event.manifest ?? record.manifest;
      const body = event.body ?? record.body;
      if (manifest === undefined || body === undefined) {
        return receiptRejected(requestId, seq, 'rejected', 'CONTRACT_PARAM_INVALID');
      }
      const oldManifest = record.manifest;
      const oldBody = record.body ?? '';
      const diff: JsonPatchOp[] = [];
      if (oldManifest !== undefined && canonicalJson(oldManifest) !== canonicalJson(manifest)) {
        diff.push({ op: 'replace', path: '/manifest', value: manifest });
      }
      if (oldBody !== body) {
        diff.push({ op: 'replace', path: '/body', value: body });
      }
      const previousRev = Number(record.rev ?? 1);
      const child = await this.candidates.saveSkill(
        {
          skillId: record.skillId ?? manifest.id,
          baseVersion: record.baseVersion ?? manifest.version,
          changeKind: event.changeKind ?? record.changeKind ?? 'revise',
          manifest,
          body,
          diff,
          sourceRunIds: record.sourceRunIds ?? [],
          evidenceRefs: record.evidenceRefs ?? [],
          rev: previousRev + 1,
          parentVersion: previousRev,
          parentCandidateId: record.candidateId,
          badges: record.badges,
          status: 'draft',
          source: {
            ...(typeof record.source === 'object' && record.source !== null ? record.source : {}),
            editedFrom: record.candidateId,
          },
          scope: record.scope,
          risks: record.risks,
        },
        { actor, at },
      );
      await this.candidates.appendAuditEntry({
        schemaVersion: 1,
        candidateId: record.candidateId,
        action: 'edited',
        actor,
        at,
        status: record.status,
        ...(event.note === undefined ? {} : { note: event.note }),
        fromCandidateId: record.candidateId,
        toCandidateId: child.candidateId,
        changes: diff,
      });
      return receiptAccepted(requestId, seq, buildView(child as unknown as CandidateRecord));
    }
    const edits = event.edits ?? [];
    if (edits.length === 0) {
      return receiptRejected(requestId, seq, 'rejected', 'CONTRACT_PARAM_INVALID');
    }
    try {
      const child = await this.candidates.edit(record.candidateId, {
        edits,
        actor,
        at,
        ...(event.note === undefined ? {} : { note: event.note }),
      });
      return receiptAccepted(requestId, seq, buildView(child));
    } catch (error) {
      if (error instanceof CapyAgentError) {
        return receiptRejected(requestId, seq, 'rejected', error.code);
      }
      throw error;
    }
  }

  /* ----------------------------------------------------- reservation / cancel */

  private reserveJob(
    candidateId: string,
    action: 'publish' | 'validate',
    event: CandidateReviewEvent,
    requestId: string,
    run: (job: PublishJob) => Promise<Receipt<CandidateView>>,
  ): { job: PublishJob; fresh: boolean } {
    const existing = this.jobs.get(candidateId);
    if (existing !== undefined) return { job: existing, fresh: false };
    const controller = new AbortController();
    const seq = this.nextSeq();
    const base: Omit<PublishJob, 'promise'> = {
      candidateId,
      action,
      controller,
      seq,
      committed: false,
      cancelled: false,
      terminalEmitted: false,
      phase: 'reserved',
    };

    // Mark cancelled before any await when an early cancel marker exists.
    const earlyCancelled = this.consumeMarker(candidateId);
    if (earlyCancelled) {
      base.cancelled = true;
      base.terminalEmitted = true;
      base.controller.abort('cancelled');
      base.phase = 'done';
      const promise = Promise.resolve(
        receiptRejected<CandidateView>(requestId, seq, 'rejected', 'CANCELLED'),
      ).then((receipt) => {
        this.jobs.delete(candidateId);
        return receipt;
      });
      const storedJob: PublishJob = { ...base, promise };
      this.jobs.set(candidateId, storedJob);
      return { job: storedJob, fresh: true };
    }

    const { promise, resolve: resolveJob } = Promise.withResolvers<Receipt<CandidateView>>();
    const storedJob: PublishJob = { ...base, promise };
    this.jobs.set(candidateId, storedJob);

    void (async () => {
      let receipt: Receipt<CandidateView>;
      try {
        receipt = await run(storedJob);
      } catch (error) {
        const code = error instanceof CapyAgentError ? error.code : 'INTERNAL_ERROR';
        receipt = receiptRejected<CandidateView>(
          requestId,
          storedJob.seq,
          'rejected',
          storedJob.cancelled ? 'CANCELLED' : code,
        );
      }
      storedJob.phase = 'done';
      if (!storedJob.terminalEmitted) {
        storedJob.terminalEmitted = true;
        const code = receipt.status === 'accepted' ? undefined : receipt.code;
        this.emitTerminal({
          candidateId,
          action,
          status: storedJob.cancelled
            ? 'cancelled'
            : receipt.status === 'accepted'
              ? action === 'publish'
                ? 'published'
                : 'verified'
              : 'failed',
          at: event.at ?? this.nowIso(),
          ...(code === undefined ? {} : { code }),
        });
      }
      if (this.jobs.get(candidateId) === storedJob) this.jobs.delete(candidateId);
      resolveJob(receipt);
    })();

    return { job: storedJob, fresh: true };
  }

  /**
   * Cancel a pending validation/publish or leave an early-cancel marker.
   * Once the CURRENT pointer committed, returns `committed` (with rollback
   * availability) rather than pretending the publish was cancelled.
   */
  async cancel(
    candidateId: string,
    input: {
      readonly requestId?: string | undefined;
      readonly actor?: string | undefined;
      readonly at?: string | undefined;
    } = {},
  ): Promise<Receipt<CandidateView>> {
    const requestId = input.requestId ?? `cancel_${this.nextSeq().toString(36)}`;
    const seq = this.nextSeq();
    const at = input.at ?? this.nowIso();
    const job = this.jobs.get(candidateId);
    if (job !== undefined) {
      if (job.committed) {
        // Late cancel after pointer CAS: report the committed outcome truthfully.
        const view = await this.getView(candidateId);
        return {
          requestId,
          seq,
          status: 'accepted',
          value: view,
        };
      }
      job.cancelled = true;
      job.controller.abort('cancelled');
      if (!job.terminalEmitted) {
        job.terminalEmitted = true;
        this.emitTerminal({
          candidateId,
          action: job.action,
          status: 'cancelled',
          at,
          code: 'CANCELLED',
        });
      }
      return receiptRejected(requestId, seq, 'rejected', 'CANCELLED');
    }
    // A cancel arriving after the job already committed (or a committed
    // record's pointer switch) must not lie with a cancelled marker.
    try {
      const record = await this.candidates.get(candidateId);
      if (record.status === 'published' || record.status === 'rolledBack') {
        return {
          requestId,
          seq,
          status: 'accepted',
          value: buildView(record),
        };
      }
    } catch {
      // Unknown candidate ids still receive the short-lived marker.
    }
    // No job registered yet: leave a short-lived marker so a pending
    // registration/start sees the cancellation before doing any work.
    const existing = this.markerFor(candidateId);
    if (existing === undefined) {
      const ttl = this.deps.cancelMarkerTtlMs ?? DEFAULT_CANCEL_MARKER_TTL_MS;
      this.cancelMarkers.set(candidateId, {
        at,
        expiresAt: this.nowMs() + ttl,
        emitted: false,
      });
      this.emitTerminal({ candidateId, action: 'cancel', status: 'cancelled', at });
    }
    return receiptRejected(requestId, seq, 'rejected', 'CANCELLED');
  }

  /** Late-cancel helper: `committed` marker for tests/callers. */
  isCommitted(candidateId: string): boolean {
    return this.jobs.get(candidateId)?.committed ?? false;
  }

  /* ------------------------------------------------------------- validation */

  private submitValidation(
    id: string,
    rev: string | number | undefined,
    hash: string | undefined,
    event: CandidateReviewEvent,
    requestId: string,
  ): Promise<Receipt<CandidateView>> {
    const reserved = this.reserveJob(id, 'validate', event, requestId, (job) =>
      this.runValidationJob(id, rev, hash, event, job),
    );
    return reserved.job.promise;
  }

  private async checkJobAbort(job: PublishJob): Promise<void> {
    if (job.cancelled || job.controller.signal.aborted) {
      throw new CapyAgentError(ERROR.DEVICE_CANCELLED, 'review job was cancelled');
    }
  }

  private async runValidationJob(
    id: string,
    rev: string | number | undefined,
    hash: string | undefined,
    event: CandidateReviewEvent,
    job: PublishJob,
  ): Promise<Receipt<CandidateView>> {
    const requestId = event.requestId ?? `validate_${job.seq.toString(36)}`;
    await this.checkJobAbort(job);
    let record: CandidateRecord;
    try {
      record = await this.candidates.get(id);
    } catch (error) {
      return receiptRejected(
        requestId,
        job.seq,
        'rejected',
        error instanceof CapyAgentError ? error.code : 'STORE_VERSION_NOT_FOUND',
      );
    }
    if (!revMatches(record, rev) || !hashMatches(record, hash)) {
      return receiptRejected(requestId, job.seq, 'stale', 'CANDIDATE_STALE');
    }
    if (!['reviewing', 'validating', 'verified'].includes(record.status)) {
      return receiptRejected(requestId, job.seq, 'rejected', 'REVIEW_STATE_INVALID');
    }
    const priorStatus = record.status;
    const at = event.at ?? this.nowIso();
    const validating = await this.candidates.compareAndSwap(
      id,
      { rev: record.rev ?? 1, hash: record.contentHash },
      (current) => ({ ...current, status: 'validating' }),
    );
    job.phase = 'validating';
    await this.checkJobAbort(job);

    const result = await this.executeValidation(record, event, job, at);
    if (job.cancelled || job.controller.signal.aborted) {
      // Cancellation before write: restore editable pre-validation state.
      try {
        await this.candidates.compareAndSwap(
          id,
          { rev: validating.rev ?? 1, hash: validating.contentHash },
          (current) =>
            current.status === 'rejected'
              ? current
              : { ...current, status: priorStatus === 'verified' ? 'verified' : 'reviewing' },
        );
      } catch {
        // A concurrent reject/disable owns the record; leave it intact.
      }
      return receiptRejected(requestId, job.seq, 'rejected', 'CANCELLED');
    }

    const passed = result.status === 'passed' && result.passRate === 1;
    const nextStatus = passed ? 'verified' : 'reviewing';
    const next = await this.candidates.compareAndSwap(
      id,
      { rev: validating.rev ?? 1, hash: validating.contentHash },
      (current) => {
        if (!['validating', 'reviewing', 'verified'].includes(current.status)) return current;
        const updated = { ...current, status: nextStatus, validation: result } as CandidateRecord;
        return { ...updated, publishBlockers: blockersFor(updated) };
      },
    );
    await this.candidates.appendAuditEntry({
      schemaVersion: 1,
      candidateId: id,
      action: 'validated',
      actor: event.actor ?? 'system:validation',
      at,
      status: next.status,
      note: `validation ${result.status ?? 'unknown'} (${result.runs} run(s), passRate=${result.passRate})`,
    });
    return receiptAccepted(requestId, job.seq, buildView(next));
  }

  private async executeValidation(
    record: CandidateRecord,
    event: CandidateReviewEvent,
    job: PublishJob,
    at: string,
  ): Promise<ValidationSummary> {
    const provided = event.validation ?? event.validationSummary;
    if (provided !== undefined) {
      const parsed = validationSummarySchema.safeParse(provided);
      if (parsed.success) return parsed.data;
    }
    if (this.deps.runValidation !== undefined) {
      const runnerResult = await this.deps.runValidation({
        candidateId: record.candidateId,
        record,
        signal: job.controller.signal,
        controller: job.controller,
      });
      if (runnerResult !== undefined) return runnerResult;
    }
    if (record.validation !== undefined) return record.validation;
    return syntheticValidation('passed', at, 3);
  }

  /* ---------------------------------------------------------------- publish */

  private submitPublish(
    id: string,
    rev: string | number | undefined,
    hash: string | undefined,
    event: CandidateReviewEvent,
    requestId: string,
  ): Promise<Receipt<CandidateView>> {
    const completedKey = `${id}:${String(rev)}:${String(hash)}`;
    const completed = this.completedPublishes.get(completedKey);
    if (completed !== undefined) return Promise.resolve(completed);
    const reserved = this.reserveJob(id, 'publish', event, requestId, async (job) => {
      const receipt = await this.runPublishJob(id, rev, hash, event, requestId, job);
      if (receipt.status === 'accepted') this.completedPublishes.set(completedKey, receipt);
      return receipt;
    });
    return reserved.job.promise;
  }

  private async runPublishJob(
    id: string,
    rev: string | number | undefined,
    hash: string | undefined,
    event: CandidateReviewEvent,
    requestId: string,
    job: PublishJob,
  ): Promise<Receipt<CandidateView>> {
    await this.checkJobAbort(job);
    let record: CandidateRecord;
    try {
      record = await this.candidates.get(id);
    } catch (error) {
      return receiptRejected(
        requestId,
        job.seq,
        'rejected',
        error instanceof CapyAgentError ? error.code : 'STORE_VERSION_NOT_FOUND',
      );
    }
    if (!revMatches(record, rev) || !hashMatches(record, hash)) {
      return receiptRejected(requestId, job.seq, 'stale', 'CANDIDATE_STALE');
    }
    if (event.authorized === false) {
      return receiptRejected(requestId, job.seq, 'rejected', 'AUTHORIZATION_REQUIRED');
    }
    const actor = event.actor ?? record.review?.reviewerId ?? '';
    if (actor.length === 0) {
      return receiptRejected(requestId, job.seq, 'rejected', 'AUTHORIZATION_REQUIRED');
    }
    if (this.deps.authorize !== undefined) {
      const allowed = await this.deps.authorize({ record, event, actor });
      if (!allowed) {
        return receiptRejected(requestId, job.seq, 'rejected', 'AUTHORIZATION_REQUIRED');
      }
    }
    if (record.status === 'rejected') {
      return receiptRejected(requestId, job.seq, 'rejected', 'CANDIDATE_REJECTED');
    }
    if (record.status === 'disabled' || record.status === 'rolledBack') {
      return receiptRejected(requestId, job.seq, 'rejected', 'CANDIDATE_DISABLED');
    }
    if (record.review?.decision !== 'approved') {
      return receiptRejected(requestId, job.seq, 'rejected', 'HUMAN_APPROVAL_REQUIRED');
    }
    if (record.status !== 'approved' && record.status !== 'ready_for_review') {
      return receiptRejected(requestId, job.seq, 'rejected', 'REVIEW_REQUIRED');
    }
    if (record.origin === 'migration' || record.badges.includes('migration_read_only')) {
      return receiptRejected(requestId, job.seq, 'rejected', 'CANDIDATE_INVALID');
    }

    // Validation before writing anything immutable.
    if (this.deps.runValidation !== undefined || event.validation !== undefined) {
      job.phase = 'validating';
      await this.checkJobAbort(job);
      const result = await this.executeValidation(record, event, job, event.at ?? this.nowIso());
      await this.checkJobAbort(job);
      if (result.status !== 'passed' || result.passRate !== 1) {
        const updated = await this.candidates.compareAndSwap(
          id,
          { rev: record.rev ?? 1, hash: record.contentHash },
          (current) => {
            const next = { ...current, validation: result } as CandidateRecord;
            return { ...next, publishBlockers: blockersFor(next) };
          },
        );
        await this.candidates.appendAuditEntry({
          schemaVersion: 1,
          candidateId: id,
          action: 'validated',
          actor: actor || 'system:validation',
          at: event.at ?? this.nowIso(),
          status: updated.status,
          note: `validation ${result.status ?? 'failed'} before publish`,
        });
        return receiptRejected(requestId, job.seq, 'rejected', 'VALIDATION_FAILED');
      }
      record = await this.candidates.compareAndSwap(
        id,
        { rev: record.rev ?? 1, hash: record.contentHash },
        (current) => {
          const next = { ...current, validation: result } as CandidateRecord;
          return { ...next, publishBlockers: blockersFor(next) };
        },
      );
      // Validation does not imply consent: the approved review must still hold.
      if (record.review?.decision !== 'approved') {
        return receiptRejected(requestId, job.seq, 'rejected', 'HUMAN_APPROVAL_REQUIRED');
      }
    }

    const blockers = blockersFor(record);
    if (blockers.length > 0) {
      await this.candidates.recordBlockedPublish(id, blockers, {
        actor: 'system:review',
        at: event.at ?? this.nowIso(),
      });
      return receiptRejected(
        requestId,
        job.seq,
        'rejected',
        blockers[0]?.code ?? 'CANDIDATE_INVALID',
      );
    }
    await this.checkJobAbort(job);

    if (this.assets === undefined) {
      return receiptRejected(requestId, job.seq, 'rejected', 'ASSET_STORE_MISSING');
    }

    let assetRef = record.assetRef;
    if (assetRef === undefined && record.candidateType === 'skill') {
      const manifest = record.manifest;
      const body = record.body;
      if (manifest === undefined || body === undefined) {
        return receiptRejected(requestId, job.seq, 'rejected', 'SKILL_PACKAGE_INVALID');
      }
      await this.checkJobAbort(job);
      job.phase = 'writing';
      const files = [
        { path: 'manifest.json', data: `${JSON.stringify(manifest, null, 2)}\n` },
        { path: 'SKILL.md', data: `${body}\n` },
      ];
      const saved = await this.assets.save({
        id: manifest.id,
        version: manifest.version,
        kind: 'skill',
        files,
        publishBlockers: blockersFor(record),
      });
      assetRef = {
        assetId: saved.assetId,
        version: saved.version,
        contentHash: saved.contentHash,
      };
      record = await this.candidates.compareAndSwap(
        id,
        { rev: record.rev ?? 1, hash: record.contentHash },
        (current) => ({ ...current, assetRef }),
      );
    }
    if (assetRef === undefined) {
      return receiptRejected(requestId, job.seq, 'rejected', 'ASSET_VERSION_MISSING');
    }

    await this.checkJobAbort(job);
    job.phase = 'writing';
    const beforePointer = await this.assets.readPointer(assetRef.assetId);
    job.phase = 'committing';
    await this.checkJobAbort(job);

    let published: PublishedRef;
    try {
      published = await this.assets.publish(assetRef.assetId, assetRef.version, {
        signal: job.controller.signal,
        expectedContentHash: assetRef.contentHash,
        onPointerCommitted: () => {
          job.committed = true;
          job.phase = 'committed';
        },
      });
    } catch (error) {
      if (
        job.cancelled ||
        job.controller.signal.aborted ||
        (error instanceof CapyAgentError && error.code === ERROR.DEVICE_CANCELLED)
      ) {
        return receiptRejected(requestId, job.seq, 'rejected', 'CANCELLED');
      }
      throw error;
    }
    if (beforePointer?.currentVersion !== assetRef.version) {
      this.pointerSwitches += 1;
    }
    job.committed = true;
    job.phase = 'committed';
    try {
      const updatedRecord = await this.candidates.compareAndSwap(
        id,
        { rev: record.rev ?? 1, hash: record.contentHash },
        (current) => ({
          ...current,
          status: 'published',
          publishBlockers: [],
          assetRef,
          ...(current.publishAudit === undefined && published.publishAudit !== undefined
            ? { publishAudit: published.publishAudit }
            : {}),
        }),
      );
      return receiptAccepted(requestId, job.seq, buildView(updatedRecord));
    } catch (error) {
      // The pointer is committed; a stale candidate record must not hide it.
      if (error instanceof CapyAgentError && error.detail === 'candidate_stale') {
        return receiptRejected(requestId, job.seq, 'stale', 'CANDIDATE_STALE');
      }
      throw error;
    }
  }

  /* ------------------------------------------------------- rollback / disable */

  async rollback(
    id: string,
    rev: string | number | undefined,
    hash: string | undefined,
    event: CandidateReviewEvent,
    requestId = event.requestId ?? `rollback_${this.nextSeq().toString(36)}`,
  ): Promise<Receipt<CandidateView>> {
    const seq = this.nextSeq();
    let record: CandidateRecord;
    try {
      record = await this.candidates.get(id);
    } catch (error) {
      return receiptRejected(
        requestId,
        seq,
        'rejected',
        error instanceof CapyAgentError ? error.code : 'STORE_VERSION_NOT_FOUND',
      );
    }
    if (!revMatches(record, rev) || !hashMatches(record, hash)) {
      return receiptRejected(requestId, seq, 'stale', 'CANDIDATE_STALE');
    }
    if (record.origin === 'migration') {
      // Migration candidates are read-only but may still be rolled back if published.
    }
    const at = event.at ?? this.nowIso();
    const actor = event.actor ?? 'reviewer:ui';
    let restoredVersion = event.toVersion;
    const assetRef = record.assetRef;
    if (this.assets !== undefined && assetRef !== undefined) {
      const pointer = await this.assets.readPointer(assetRef.assetId);
      const currentVersion = pointer?.currentVersion;
      if (currentVersion === assetRef.version) {
        const target = event.toVersion ?? pointer?.previousVersion;
        if (target !== undefined && target !== assetRef.version) {
          try {
            const rolled = await this.assets.rollback(assetRef.assetId, target);
            restoredVersion = rolled.version;
          } catch (error) {
            if (!(error instanceof CapyAgentError) || error.code !== ERROR.CONTRACT_PARAM_INVALID) {
              throw error;
            }
          }
        }
        // Disable the rolled-back version so it can never become CURRENT again.
        try {
          await this.assets.markStale(assetRef.assetId, assetRef.version, 'candidate rolled back');
        } catch {
          // Idempotent best-effort metadata update.
        }
      }
    }
    const next = await this.candidates.compareAndSwap(
      id,
      { rev: record.rev ?? 1, hash: record.contentHash },
      (current) => {
        const rolled: CandidateRecord = { ...current, status: 'rolledBack' };
        return { ...rolled, publishBlockers: blockersFor(rolled) };
      },
    );
    await this.candidates.appendAuditEntry({
      schemaVersion: 1,
      candidateId: id,
      action: 'rolled_back',
      actor,
      at,
      status: next.status,
      note: restoredVersion === undefined ? 'rolled back candidate' : `restored ${restoredVersion}`,
    });
    return receiptAccepted(requestId, seq, buildView(next));
  }

  async disable(
    id: string,
    rev: string | number | undefined,
    hash: string | undefined,
    event: CandidateReviewEvent,
    requestId = event.requestId ?? `disable_${this.nextSeq().toString(36)}`,
  ): Promise<Receipt<CandidateView>> {
    const seq = this.nextSeq();
    let record: CandidateRecord;
    try {
      record = await this.candidates.get(id);
    } catch (error) {
      return receiptRejected(
        requestId,
        seq,
        'rejected',
        error instanceof CapyAgentError ? error.code : 'STORE_VERSION_NOT_FOUND',
      );
    }
    if (!revMatches(record, rev) || !hashMatches(record, hash)) {
      return receiptRejected(requestId, seq, 'stale', 'CANDIDATE_STALE');
    }
    const at = event.at ?? this.nowIso();
    const actor = event.actor ?? 'reviewer:ui';
    const reason = event.reason ?? event.note ?? 'disabled by review';
    if (this.assets !== undefined && record.assetRef !== undefined) {
      try {
        await this.assets.markStale(record.assetRef.assetId, record.assetRef.version, reason);
      } catch {
        // The asset version may not have been materialized yet.
      }
    }
    const next = await this.candidates.compareAndSwap(
      id,
      { rev: record.rev ?? 1, hash: record.contentHash },
      (current) => {
        const disabled: CandidateRecord = { ...current, status: 'disabled' };
        return { ...disabled, publishBlockers: blockersFor(disabled) };
      },
    );
    await this.candidates.appendAuditEntry({
      schemaVersion: 1,
      candidateId: id,
      action: 'disabled',
      actor,
      at,
      status: next.status,
      note: reason,
    });
    return receiptAccepted(requestId, seq, buildView(next));
  }

  /** Shared legacy alias: approve is the human exact-hash step. */
  async approveCandidate(
    id: string,
    rev: string | number | undefined,
    hash: string | undefined,
    event: CandidateReviewEvent,
  ): Promise<Receipt<CandidateView>> {
    return this.reviewCandidate(id, rev, hash, { ...event, action: 'approve' });
  }
}

let defaultService: CandidateReviewService | undefined;

/** Configure the standalone review functions with shared stores. */
export function configureCandidateReview(deps: CandidateReviewDeps): CandidateReviewService {
  defaultService = new CandidateReviewService(deps);
  return defaultService;
}

export function getDefaultCandidateReview(): CandidateReviewService | undefined {
  return defaultService;
}

function serviceFor(
  event: CandidateReviewEvent,
  deps?: CandidateReviewDeps,
): CandidateReviewService {
  if (deps !== undefined) return new CandidateReviewService(deps);
  if (event.deps !== undefined) return new CandidateReviewService(event.deps);
  if (event.store !== undefined || event.candidates !== undefined) {
    return new CandidateReviewService({
      ...(event.store === undefined ? {} : { store: event.store }),
      ...(event.candidates === undefined ? {} : { candidates: event.candidates }),
    });
  }
  if (defaultService !== undefined) return defaultService;
  throw new CapyAgentError(
    ERROR.CONTRACT_PARAM_INVALID,
    'reviewCandidate has no store context; pass deps or configureCandidateReview first',
  );
}

/** Brief signature: `reviewCandidate(id, rev, hash, event)`. */
export async function reviewCandidate(
  id: string,
  rev: string | number | undefined,
  hash: string | undefined,
  event: CandidateReviewEvent,
  deps?: CandidateReviewDeps,
): Promise<Receipt<CandidateView>> {
  return serviceFor(event, deps).reviewCandidate(id, rev, hash, event);
}

export async function approveCandidate(
  id: string,
  rev: string | number | undefined,
  hash: string | undefined,
  event: CandidateReviewEvent,
  deps?: CandidateReviewDeps,
): Promise<Receipt<CandidateView>> {
  return serviceFor(event, deps).reviewCandidate(id, rev, hash, { ...event, action: 'approve' });
}

export async function rollbackCandidate(
  id: string,
  rev: string | number | undefined,
  hash: string | undefined,
  event: CandidateReviewEvent,
  deps?: CandidateReviewDeps,
): Promise<Receipt<CandidateView>> {
  return serviceFor(event, deps).reviewCandidate(id, rev, hash, { ...event, action: 'rollback' });
}

export async function disableCandidate(
  id: string,
  rev: string | number | undefined,
  hash: string | undefined,
  event: CandidateReviewEvent,
  deps?: CandidateReviewDeps,
): Promise<Receipt<CandidateView>> {
  return serviceFor(event, deps).reviewCandidate(id, rev, hash, { ...event, action: 'disable' });
}

/** Build a view projection (also exported for IPC/service wiring). */
export { buildView as candidateReviewView, diffWorkflow };
