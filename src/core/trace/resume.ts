import type { RunMode } from '../../contracts/common.js';
import type { Frame } from '../../contracts/device.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type {
  BudgetSnapshot,
  PendingSideEffect,
  RunCheckpoint,
  WorkspaceContext,
} from '../../contracts/run.js';
import type { Assertion, AssertionResult, WorkflowRef } from '../../contracts/workflow.js';
import { ledgerDigest, sha256, stableStringify } from '../loop/integrity.js';
import type { AssertionEvaluator, Clock, WorkspaceProbe } from '../loop/ports.js';
import { type ActionJournalEntry, pendingJournalActions } from './checkpoint.js';

/**
 * Run recovery gate (TRD §4.6, §9.3). Recovery is not "continue from the next
 * line": it re-observes the live screen and re-checks the entry assertions
 * first, refuses to move while a side effect is unconfirmed, and hands the
 * caller budget counters that continue from the checkpoint instead of resetting.
 */

const RESUME_SCHEMA_VERSION = 1;

export type CheckpointExpectation = {
  /** The request the caller wants to resume; must match what the checkpoint recorded. */
  mode?: RunMode;
  workflowRef?: WorkflowRef;
  /** Last committed Trace seq in the file being resumed. */
  traceSeq?: number;
  /** Committed Trace prefix (T16): offset and sha256 must match any recorded continuity. */
  traceIntegrity?: {
    seq: number;
    bytes: number;
    sha256: string;
  };
  /** Folded action-journal entries; unresolved external effects block resume. */
  pendingActions?: readonly ActionJournalEntry[];
};

/**
 * Structural gate used by every resume entry (CLI and GUI): version, ledger
 * digest, workflow identity, trace continuity and unconfirmed side effects.
 * It reads no device and writes nothing, so a service can reject a rebuild
 * before it occupies the run slot.
 */
export function assertCheckpointResumable(
  checkpoint: RunCheckpoint,
  expectation: CheckpointExpectation = {},
): void {
  if (checkpoint.schemaVersion !== RESUME_SCHEMA_VERSION) {
    throw new CapyAgentError(
      ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
      `checkpoint schemaVersion ${checkpoint.schemaVersion} is not supported (expected ${RESUME_SCHEMA_VERSION})`,
    );
  }
  if (expectation.mode !== undefined && checkpoint.mode !== expectation.mode) {
    throw new CapyAgentError(
      ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
      `checkpoint mode ${checkpoint.mode} does not match the requested ${expectation.mode}`,
    );
  }
  const expectedRef = expectation.workflowRef;
  const storedRef = checkpoint.workflowRef;
  const sameRef =
    expectedRef === undefined ||
    (storedRef !== undefined &&
      storedRef.id === expectedRef.id &&
      storedRef.version === expectedRef.version &&
      storedRef.contentHash === expectedRef.contentHash);
  if (!sameRef) {
    throw new CapyAgentError(
      ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
      'checkpoint workflow reference does not match the run being resumed',
    );
  }
  if (ledgerDigest(checkpoint.ledger) !== checkpoint.ledgerHash) {
    throw new CapyAgentError(
      ERROR.STORE_CHECKSUM_MISMATCH,
      `checkpoint ${checkpoint.runId}@${checkpoint.seq} ledger does not match its digest`,
    );
  }
  if (expectation.traceSeq !== undefined && checkpoint.traceSeq !== expectation.traceSeq) {
    throw new CapyAgentError(
      ERROR.STORE_CHECKSUM_MISMATCH,
      `checkpoint ${checkpoint.runId}@${checkpoint.seq} records trace seq ${checkpoint.traceSeq}, ` +
        `but the trace has ${expectation.traceSeq}`,
    );
  }
  const continuity = checkpoint.continuity;
  if (continuity !== undefined) {
    if (continuity.confirmedLedgerHash !== checkpoint.ledgerHash) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `checkpoint ${checkpoint.runId}@${checkpoint.seq} continuity ledger hash does not match its ledger`,
      );
    }
    if (continuity.traceSeq !== checkpoint.traceSeq) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `checkpoint ${checkpoint.runId}@${checkpoint.seq} continuity trace seq ${continuity.traceSeq} ` +
          `does not match traceSeq ${checkpoint.traceSeq}`,
      );
    }
  }
  const integrity = expectation.traceIntegrity;
  if (integrity !== undefined) {
    if (integrity.seq !== checkpoint.traceSeq) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `checkpoint ${checkpoint.runId}@${checkpoint.seq} records trace seq ${checkpoint.traceSeq}, ` +
          `but the committed trace has ${integrity.seq}`,
      );
    }
    if (
      continuity !== undefined &&
      (continuity.traceBytes !== integrity.bytes || continuity.traceSha256 !== integrity.sha256)
    ) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `checkpoint ${checkpoint.runId}@${checkpoint.seq} trace offset/integrity does not match the trace file`,
      );
    }
  }
  const pending = pendingSideEffectsOf(checkpoint)[0];
  if (pending !== undefined) {
    throw new CapyAgentError(
      ERROR.RUN_RESUME_BLOCKED,
      `run ${checkpoint.runId} cannot resume: step ${pending.stepId} has an unconfirmed ${pending.sideEffect} side effect (status ${pending.status})`,
      { detail: pending.stepId },
    );
  }
  const pendingActions = pendingJournalActions(expectation.pendingActions ?? []);
  const firstAction = pendingActions[0];
  if (firstAction !== undefined) {
    throw new CapyAgentError(
      ERROR.RUN_RESUME_BLOCKED,
      `run ${checkpoint.runId} cannot resume: action ${firstAction.actionId} at step ${firstAction.stepId} ` +
        `has an unresolved ${firstAction.sideEffect} outcome (${firstAction.status})`,
      { detail: firstAction.actionId },
    );
  }
}

export type ResumeArgs = {
  checkpoint: RunCheckpoint;
  /** Entry assertions of the workflow/goal; the fresh frame must satisfy them. */
  entryAssertions: Assertion[];
  clock: Clock;
  /** Fresh capture through the device layer; never a frame from the checkpoint. */
  capture: (args: { signal: AbortSignal }) => Promise<Frame>;
  assertions: AssertionEvaluator;
  assertionTimeoutMs: number;
  signal: AbortSignal;
  expectation?: CheckpointExpectation;
};

export type ResumedRun = {
  checkpoint: RunCheckpoint;
  frame: Frame;
  entryAssertionResults: AssertionResult[];
  /** Budget already consumed; never reset by recovery. */
  budget: BudgetSnapshot;
  /** Pass as the meter's `startedAt` so duration continues, not restarts. */
  budgetStartedAt: number;
  /** Trace appends continue after this seq (TRD §4.6 step 6). */
  traceSeq: number;
  /** Trace seq the new segment resumes from. */
  resumedFrom: number;
  workflowState: RunCheckpoint['workflowState'];
  /** The next decision round counts as this ordinal (stepsUsed + 1). */
  nextStepOrdinal: number;
  observedAt: number;
};

export async function resumeRun(args: ResumeArgs): Promise<ResumedRun> {
  const { checkpoint } = args;

  assertCheckpointResumable(checkpoint, args.expectation ?? {});

  if (!Number.isInteger(args.assertionTimeoutMs) || args.assertionTimeoutMs <= 0) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      `assertionTimeoutMs must be a positive integer, got ${String(args.assertionTimeoutMs)}`,
    );
  }

  // TRD §9.3 step 4: re-observe, then validate; the screen may have moved on.
  const frame = await args.capture({ signal: args.signal });
  const entryAssertionResults =
    args.entryAssertions.length === 0
      ? []
      : (
          await args.assertions.evaluate({
            assertions: args.entryAssertions,
            frame,
            timeoutMs: args.assertionTimeoutMs,
            signal: args.signal,
          })
        ).results;
  const failed = entryAssertionResults.filter((result) => !result.passed);
  if (failed.length > 0) {
    const reasons = failed
      .map((result) => result.failure?.reason)
      .filter((reason): reason is string => reason !== undefined)
      .join('; ');
    throw new CapyAgentError(
      ERROR.WORKFLOW_ASSERTION_FAILED,
      `entry assertions failed after re-observation (${failed.length}/${entryAssertionResults.length})${reasons.length > 0 ? `: ${reasons}` : ''}`,
      { cause: { passed: false, results: entryAssertionResults } },
    );
  }

  const observedAt = args.clock.now();
  return {
    checkpoint,
    frame,
    entryAssertionResults,
    budget: { ...checkpoint.budget },
    budgetStartedAt: observedAt - checkpoint.budget.durationMs,
    traceSeq: checkpoint.traceSeq,
    resumedFrom: checkpoint.traceSeq,
    workflowState: {
      ...checkpoint.workflowState,
      counters: { ...checkpoint.workflowState.counters },
    },
    nextStepOrdinal: checkpoint.budget.stepsUsed + 1,
    observedAt,
  };
}

/**
 * Recovery gate for `work` runs (Issue #65, TRD §3.9A rule 6). There is no
 * frame and no entry assertion: re-observing means re-running the filesystem
 * workspace precheck, then comparing the workspace digest recorded in the
 * checkpoint. A mismatch rejects recovery instead of re-probing.
 */
export type WorkResumeArgs = {
  checkpoint: RunCheckpoint;
  /** Workspace this process resolves from its own allowed roots. */
  workspace: WorkspaceContext;
  clock: Clock;
  /** The same filesystem precheck the `Probing` phase runs. */
  probe: WorkspaceProbe;
  signal: AbortSignal;
  /** Last committed Trace seq; the file must stop exactly there. */
  traceSeq?: number;
  /** Committed Trace prefix offset/integrity (T16). */
  traceIntegrity?: CheckpointExpectation['traceIntegrity'];
  /** Folded action-journal entries for this run (T16). */
  pendingActions?: readonly ActionJournalEntry[];
  expectation?: CheckpointExpectation;
};

export type WorkResumedRun = {
  checkpoint: RunCheckpoint;
  /** Pass as the meter's `startedAt` so duration continues, not restarts. */
  budgetStartedAt: number;
  /** Trace seq the new segment resumes from. */
  resumedFrom: number;
  observedAt: number;
};

export async function resumeWorkRun(args: WorkResumeArgs): Promise<WorkResumedRun> {
  const { checkpoint, workspace } = args;
  assertCheckpointResumable(checkpoint, {
    ...(args.expectation ?? {}),
    mode: 'work',
    ...(args.traceSeq === undefined ? {} : { traceSeq: args.traceSeq }),
    ...(args.traceIntegrity === undefined ? {} : { traceIntegrity: args.traceIntegrity }),
    ...(args.pendingActions === undefined ? {} : { pendingActions: args.pendingActions }),
  });

  // TRD §3.9A rule 2: work's re-observation is the workspace precheck.
  await args.probe.run({ workspace, signal: args.signal });
  const digest = sha256(stableStringify(workspace));
  if (checkpoint.envFingerprint !== digest) {
    throw new CapyAgentError(
      ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
      `checkpoint ${checkpoint.runId}@${checkpoint.seq} was recorded for workspace ${checkpoint.envFingerprint}, ` +
        `but this run resolves to ${digest}`,
    );
  }

  const observedAt = args.clock.now();
  return {
    checkpoint,
    budgetStartedAt: observedAt - checkpoint.budget.durationMs,
    resumedFrom: checkpoint.traceSeq,
    observedAt,
  };
}

/**
 * All still-unconfirmed side effects in one deterministic order (checkpoint
 * snapshot first, then ledger-only entries), deduplicated by step + digest.
 * An unconfirmed `irreversible` / `dangerous` input blocks resume whether its
 * status is `possibly_executed` or `unknown`: both mean the harness cannot prove
 * the input did not land (TRD §4.3, §4.6 step 5).
 */
export function pendingSideEffectsOf(checkpoint: RunCheckpoint): PendingSideEffect[] {
  const seen = new Set<string>();
  const pending: PendingSideEffect[] = [];
  for (const effect of [
    ...checkpoint.pendingSideEffects,
    ...checkpoint.ledger.pendingSideEffects,
  ]) {
    if (effect.confirmation !== 'pending') continue;
    const key = `${effect.stepId}\u0000${effect.actionDigest}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pending.push(effect);
  }
  return pending;
}
