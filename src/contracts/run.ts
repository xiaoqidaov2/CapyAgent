import { z } from 'zod';
import {
  contentHashSchema,
  evidenceRefSchema,
  frameRefSchema,
  regionSchema,
  runModeSchema,
  sideEffectLevelSchema,
  terminalStateSchema,
} from './common.js';
import {
  captureModeSchema,
  envFingerprintSchema,
  foregroundConsentSchema,
  inputModeSchema,
  probeRecoveryResultSchema,
} from './device.js';
import { authorizationPromptSchema } from './effect.js';
import { errorCodeSchema } from './errors.js';
import { gameProfileRefSchema } from './game.js';
import {
  agentActionSchema,
  cacheObservationSchema,
  tokenEstimateSchema,
  usageSchema,
} from './model.js';
import { workerNodeSchema } from './worker.js';
import { assertionResultSchema, assertionSchema, workflowRefSchema } from './workflow.js';

// Run contract (TRD §3.9, §4.2–§4.7). State machine, events and checkpoints are
// defined here once; loop, app, GUI, CLI and scheduler import them, never copy.

/* ---------------------------------------------------------------- run state */

export const RUN_STATE_VALUES = [
  'Idle',
  'Probing',
  'Observing',
  'Deciding',
  'Guarding',
  'Acting',
  'Verifying',
  'Done',
  'Failed',
  'Aborted',
  'BudgetExhausted',
  'Paused',
  'AwaitingAuthorization',
  'CorrectionPending',
  'PendingSideEffectConfirmation',
] as const;

export const runStateSchema = z.enum(RUN_STATE_VALUES);
export type RunState = z.infer<typeof runStateSchema>;

/* --------------------------------------------------------- pending effect */

/**
 * A sent (or possibly sent) `irreversible` / `dangerous` input that blocks
 * retry and resume until confirmed (TRD §4.3, LY-15).
 */
export const pendingSideEffectSchema = z.strictObject({
  stepId: z.string().min(1),
  actionDigest: z.string().min(1),
  sideEffect: z.enum(['irreversible', 'dangerous']),
  /** Only recorded when the send time can be proven. */
  sentAt: z.iso.datetime().optional(),
  status: z.enum(['possibly_executed', 'unknown']),
  confirmation: z.enum(['pending', 'executed', 'not_executed']),
  recordedAt: z.iso.datetime(),
});

export type PendingSideEffect = z.infer<typeof pendingSideEffectSchema>;

/* ------------------------------------------------------------- state ledger */

/**
 * JSON-compatible ledger value. Ledger fields are structured, never free text
 * (TRD §4.9); unknown fields are written as `'unknown'` by their owner.
 */
export type LedgerValue =
  | string
  | number
  | boolean
  | null
  | LedgerValue[]
  | { [key: string]: LedgerValue };

export const ledgerValueSchema: z.ZodType<LedgerValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(ledgerValueSchema),
    z.record(z.string(), ledgerValueSchema),
  ]),
);

export const LEDGER_ENTRY_SOURCES = ['observation', 'assertion', 'runtime', 'user'] as const;
export const ledgerEntrySourceSchema = z.enum(LEDGER_ENTRY_SOURCES);
export type LedgerEntrySource = z.infer<typeof ledgerEntrySourceSchema>;

export const LEDGER_CONFIDENCE_VALUES = ['confirmed', 'inferred', 'unknown'] as const;
export const ledgerConfidenceSchema = z.enum(LEDGER_CONFIDENCE_VALUES);
export type LedgerConfidence = z.infer<typeof ledgerConfidenceSchema>;

/** One ledger field: value, provenance, evidence, confidence, staleness (TRD §4.9). */
export const ledgerEntrySchema = z.strictObject({
  field: z.string().min(1),
  value: ledgerValueSchema,
  source: ledgerEntrySourceSchema,
  stepId: z.string().min(1).optional(),
  evidence: evidenceRefSchema.optional(),
  confidence: ledgerConfidenceSchema,
  stale: z.boolean(),
  updatedAt: z.iso.datetime(),
});

export type LedgerEntry = z.infer<typeof ledgerEntrySchema>;

/** Ledger snapshot carried by checkpoints and the decision package. */
export const stateLedgerSchema = z.strictObject({
  schemaVersion: z.literal(1),
  entries: z.record(z.string(), ledgerEntrySchema),
  pendingSideEffects: z.array(pendingSideEffectSchema),
});

export type StateLedger = z.infer<typeof stateLedgerSchema>;

/** A single observed change between two ledger snapshots (`observe.completed`). */
export const ledgerDiffSchema = z.strictObject({
  field: z.string().min(1),
  /** `null` means the field was absent before the change. */
  before: ledgerValueSchema,
  after: ledgerValueSchema,
});

export type LedgerDiff = z.infer<typeof ledgerDiffSchema>;

/* ------------------------------------------------------------------- guard */

export const GUARD_CHECKS = [
  'tool_whitelist',
  // 通用执行层（TRD §5.13）：路径围栏与命令约束先于坐标与窗口检查。
  'path_fence',
  'command_policy',
  'coordinate_bounds',
  'dangerous_authorization',
  'window_state',
] as const;

export const guardCheckSchema = z.enum(GUARD_CHECKS);
export type GuardCheck = z.infer<typeof guardCheckSchema>;

/* --------------------------------------------------------------- verify */

/** Outcome of one observation step's post-condition assertions (TRD §4.5). */
/**
 * 后置帧的稳定判定（Issue #30）。
 * `stable=false` 表示等到超时也没等到画面稳定，断言是在一幅可能仍在重绘的帧上做的，
 * 调用方不得把它当作可靠证据。
 */
export const frameStabilitySchema = z.strictObject({
  stable: z.boolean(),
  observedChange: z.boolean(),
  polls: z.number().int().nonnegative(),
  elapsedMs: z.number().nonnegative(),
});
export type FrameStability = z.infer<typeof frameStabilitySchema>;

export const verifyResultSchema = z.strictObject({
  passed: z.boolean(),
  assertions: z.array(assertionResultSchema),
  attempt: z.number().int().nonnegative(),
  /** User correction waiting for the next decision, if any. */
  correction: z.string().min(1).optional(),
  /** 仅在动作后重新截帧时出现；`done` 或无需截帧的动作没有。 */
  frameStability: frameStabilitySchema.optional(),
});

export type VerifyResult = z.infer<typeof verifyResultSchema>;

/* --------------------------------------------------------- authorization */

/**
 * One-time authorization for an `irreversible` / `dangerous` step (TRD §4.10A).
 * Bound to run, workflow version, step and action digest; never reusable.
 */
export const authorizationRecordSchema = z.strictObject({
  authId: z.string().min(1),
  runId: z.string().min(1),
  stepId: z.string().min(1),
  actionDigest: z.string().min(1),
  workflowRef: workflowRefSchema.optional(),
  targetRegion: regionSchema.optional(),
  issuedAt: z.iso.datetime(),
  /** Absent means "valid for this run only". */
  expiresAt: z.iso.datetime().optional(),
  status: z.enum(['issued', 'granted', 'refused', 'consumed', 'expired']),
});

export type AuthorizationRecord = z.infer<typeof authorizationRecordSchema>;

/* ------------------------------------------------------------------ budget */

/** Usage only. The historical name is part of the on-disk checkpoint format. */
export const budgetSnapshotSchema = z.strictObject({
  stepsUsed: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  tokensUsed: z.number().int().nonnegative(),
  /** `null` while pricing is unknown; never faked as 0. */
  costUsed: z.number().nonnegative().nullable(),
  /** Only present in historical terminal records. */
  exhaustedBy: z.enum(['steps', 'duration', 'tokens', 'cost']).optional(),
});

export type BudgetSnapshot = z.infer<typeof budgetSnapshotSchema>;

/* ------------------------------------------------------- cancel / correct */

export const cancelStepResultSchema = z.enum([
  'cancelled_before_input',
  'wait_ended',
  'deferred_to_verify_boundary',
  'interrupted_pending_confirmation',
]);

export type CancelStepResult = z.infer<typeof cancelStepResultSchema>;

export const correctionSchema = z.strictObject({
  text: z.string().min(1),
  /** Fixed semantics: never retracts input already sent (TRD §4.3). */
  applyAt: z.literal('nextDecision'),
  refs: z.array(evidenceRefSchema).optional(),
});

export type Correction = z.infer<typeof correctionSchema>;

/* ------------------------------------------------------------- references */

export const reportRefSchema = z.strictObject({
  reportId: z.string().min(1),
  path: z.string().min(1),
});

export type ReportRef = z.infer<typeof reportRefSchema>;

export const traceRefSchema = z.strictObject({
  traceId: z.string().min(1),
  path: z.string().min(1),
});

export type TraceRef = z.infer<typeof traceRefSchema>;

/* --------------------------------------------------------- workspace (work) */

/**
 * The folder a `work` run operates in (TRD §3.9A). It is not part of the
 * request: the composition root builds it from the run's allowed roots, so the
 * path fence and the prompt get the same single source.
 */
export const workspaceContextSchema = z
  .strictObject({
    /** Workspace root: absolute, normalized, one of `allowedRoots`. */
    root: z.string().min(1),
    /** Start point for shell and relative paths; must live inside some root. */
    cwd: z.string().min(1),
    /** The only source of the path fence; at least `root`. */
    allowedRoots: z.array(z.string().min(1)).min(1),
  })
  .refine((workspace) => workspace.allowedRoots.includes(workspace.root), {
    message: 'workspace root must be one of the allowed roots',
  });

export type WorkspaceContext = z.infer<typeof workspaceContextSchema>;

/* ------------------------------------------------------------- RunRequest */

const WINDOW_RUN_MODES = ['explore', 'record', 'rerun', 'replay'] as const;

export const runRequestSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    sessionId: z.string().min(1),
    mode: runModeSchema,
    goal: z.strictObject({
      text: z.string().min(1),
      taskGoalType: z.string().min(1).optional(),
    }),
    /** Required for `rerun`; absent for `explore` / `record` / `work`. */
    workflowRef: workflowRefSchema.optional(),
    /** Window modes require it; absent in `work` (TRD §3.9A). */
    gameProfileRef: gameProfileRefSchema.optional(),
    windowBindingId: z.string().min(1).optional(),
    params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    /** Window modes require ≥1 assertion; absent in `work`. */
    goalAssertions: z.array(assertionSchema).optional(),
    authorizationRefs: z.array(z.string().min(1)),
    /** Local profile id only; never a vendor or model name (TRD §3.11). */
    modelProfileId: z.string().min(1).optional(),
    foregroundConsent: foregroundConsentSchema.optional(),
  })
  .superRefine((request, ctx) => {
    if (
      request.mode !== 'record' &&
      request.mode !== 'work' &&
      request.goal.taskGoalType === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['goal', 'taskGoalType'],
        message: 'taskGoalType is required for explore and rerun requests',
      });
    }
    if (request.mode === 'rerun' && request.workflowRef === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['workflowRef'],
        message: 'workflowRef is required for rerun requests',
      });
    }
    if (
      (request.mode === 'explore' || request.mode === 'work') &&
      request.modelProfileId === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['modelProfileId'],
        message: `modelProfileId is required for ${request.mode} requests`,
      });
    }
    if (request.mode === 'work') {
      // TRD §3.9A rule 1: window fields are rejected, not silently ignored.
      if (request.gameProfileRef !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['gameProfileRef'],
          message: 'work requests must not carry a game profile',
        });
      }
      if (request.windowBindingId !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['windowBindingId'],
          message: 'work requests must not carry a window binding',
        });
      }
      if (request.goalAssertions !== undefined && request.goalAssertions.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['goalAssertions'],
          message: 'work requests must not carry goal assertions',
        });
      }
      if (request.workflowRef !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['workflowRef'],
          message: 'work requests must not carry a workflow reference',
        });
      }
    } else if ((WINDOW_RUN_MODES as readonly string[]).includes(request.mode)) {
      if (request.gameProfileRef === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['gameProfileRef'],
          message: `${request.mode} requests require a game profile`,
        });
      }
      if (request.windowBindingId === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['windowBindingId'],
          message: `${request.mode} requests require a window binding`,
        });
      }
      if (request.goalAssertions === undefined || request.goalAssertions.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['goalAssertions'],
          message: `${request.mode} requests require at least one goal assertion`,
        });
      }
    }
  });

export type RunRequest = z.infer<typeof runRequestSchema>;

/* ---------------------------------------------------------- RunCheckpoint */

/**
 * Durable continuity metadata (T16): the committed Trace offset/integrity,
 * the configuration revision and asset versions the checkpoint was taken
 * under, plus the confirmed ledger hash. Older checkpoints omit it; recovery
 * falls back to the legacy traceSeq/ledgerHash comparison.
 */
export const runCheckpointContinuitySchema = z.strictObject({
  traceSeq: z.number().int().nonnegative(),
  traceBytes: z.number().int().nonnegative(),
  traceSha256: contentHashSchema,
  configRev: z.number().int().nonnegative(),
  assetVersions: z.record(z.string().min(1), z.string().min(1)),
  confirmedLedgerHash: contentHashSchema,
  /** Highest folded action-journal sequence reflected by this checkpoint. */
  journalSeq: z.number().int().nonnegative().optional(),
});
export type RunCheckpointContinuity = z.infer<typeof runCheckpointContinuitySchema>;

export const runCheckpointSchema = z.strictObject({
  runId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  mode: runModeSchema,
  schemaVersion: z.number().int().positive(),
  workflowRef: workflowRefSchema.optional(),
  workflowState: z.strictObject({
    stepId: z.string().min(1),
    attempt: z.number().int().nonnegative(),
    counters: z.record(z.string(), z.number().int()),
  }),
  ledger: stateLedgerSchema,
  /** sha256 of the canonical ledger; recovery refuses a tampered snapshot (§4.6). */
  ledgerHash: z.string().regex(/^[0-9a-f]{64}$/, 'expected a lowercase hex sha256'),
  pendingSideEffects: z.array(pendingSideEffectSchema),
  budget: budgetSnapshotSchema,
  /** Fingerprint digest; recovery compares it and re-probes on mismatch (§4.6). */
  envFingerprint: z.string().min(1),
  traceSeq: z.number().int().nonnegative(),
  /** T16 durable continuity metadata; optional for legacy checkpoints. */
  continuity: runCheckpointContinuitySchema.optional(),
  createdAt: z.iso.datetime(),
});

export type RunCheckpoint = z.infer<typeof runCheckpointSchema>;

/* ------------------------------------------------------------- RunEvent(s) */

export const CONTEXT_LAYERS = [
  'constraints',
  'goal',
  'skill',
  'ledger',
  'observation',
  'trajectory',
  'history',
] as const;

export const layerTokensSchema = z.strictObject({
  constraints: z.number().int().nonnegative(),
  goal: z.number().int().nonnegative(),
  skill: z.number().int().nonnegative(),
  ledger: z.number().int().nonnegative(),
  observation: z.number().int().nonnegative(),
  trajectory: z.number().int().nonnegative(),
  /** Session history layer; 0 when there are no earlier rounds (TRD §4.9). */
  history: z.number().int().nonnegative(),
});

export type LayerTokens = z.infer<typeof layerTokensSchema>;

/**
 * Common fields required on every run event (TRD §3.9, NFR-06).
 * `stepId` is `''` for run-scope events that happen outside a loop step.
 */
const baseEventFields = {
  runId: z.string().min(1),
  stepId: z.string(),
  state: runStateSchema,
  timestamp: z.iso.datetime(),
  errorCode: errorCodeSchema.optional(),
  durationMs: z.number().int().nonnegative().optional(),
};

const MODEL_CALL_PURPOSES = ['act', 'summarize'] as const;
const MODEL_CALL_OUTCOMES = [
  'ok',
  'parse_failed',
  'timeout',
  'request_failed',
  'auth_failed',
  'capability_unsupported',
  'aborted',
] as const;

export const runStartedEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('run.started'),
  mode: runModeSchema,
  workflowRef: workflowRefSchema.optional(),
  modelProfileId: z.string().min(1).optional(),
  /** Window modes only; `work` carries `workspace` instead (TRD §3.9A). */
  envFingerprint: envFingerprintSchema.optional(),
  /** Present on a `work` run (TRD §3.9A rule 2). */
  workspace: workspaceContextSchema.optional(),
  /** Present on a run rebuilt from a checkpoint: last committed Trace seq (§4.6). */
  resumedFrom: z.number().int().nonnegative().optional(),
});

/** Probing → Observing, only in `work`: the workspace precheck passed. */
export const workspaceReadyEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('workspace.ready'),
  root: z.string().min(1),
  cwd: z.string().min(1),
  allowedRoots: z.array(z.string().min(1)).min(1),
});

export const runStateEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('run.state'),
  from: runStateSchema,
  to: runStateSchema,
  reason: z.string().min(1),
});

export const WINDOW_READINESS_PHASES = ['started', 'settled', 'timeout'] as const;

export const windowReadinessPhaseSchema = z.enum(WINDOW_READINESS_PHASES);

export type WindowReadinessPhase = z.infer<typeof windowReadinessPhaseSchema>;

/**
 * Cold-start readiness gate (Issue #31). A launched window exists before its
 * menu is rendered; probing it too early fails with no state change. The gate
 * waits for the picture to settle structurally and reports three phases:
 *
 *   - `started`  — the wait began (elapsedMs 0, polls 0);
 *   - `settled`  — the criterion held for `quietMs`; probing may start;
 *   - `timeout`  — the budget ran out. NOT a failure: probing still starts and
 *                  gives the real verdict; the timeout is what gets recorded.
 *
 * A reused window (`launched=false`) emits no event and waits nothing.
 */
export const windowReadinessEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('window.readiness'),
  phase: windowReadinessPhaseSchema,
  elapsedMs: z.number().int().nonnegative(),
  /** Screenshots taken by the gate so far (0 in `started`). */
  polls: z.number().int().nonnegative(),
  /** The gate's own budget; `timeout` means it was spent. */
  timeoutMs: z.number().int().positive(),
});

export const probeCompletedEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('probe.completed'),
  inputMode: inputModeSchema,
  captureMode: captureModeSchema,
  cacheHit: z.boolean(),
  evidenceRefs: z.array(evidenceRefSchema),
  /** 探测后的目标恢复结果；缓存命中时缺省。 */
  recovery: probeRecoveryResultSchema.optional(),
});

export const observeCompletedEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('observe.completed'),
  /** Window modes capture a frame; `work` has none (TRD §3.9A rule 3). */
  frameRef: frameRefSchema.optional(),
  assertions: z.array(assertionResultSchema),
  ledgerDiff: z.array(ledgerDiffSchema),
});

export const decisionReadyEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('decision.ready'),
  source: z.enum(['model', 'workflow', 'human']),
  action: agentActionSchema,
  callId: z.string().min(1).optional(),
  usage: usageSchema.optional(),
  /** Attempt ledger id for the provider send that produced this decision (T08). */
  attemptId: z.string().min(1).optional(),
  /** Provider response id when the endpoint reports one (T08). */
  providerRequestId: z.string().min(1).nullable().optional(),
});

export const guardRejectedEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('guard.rejected'),
  check: guardCheckSchema,
  code: errorCodeSchema,
  detail: z.string().min(1).optional(),
});

export const authorizationRequiredEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('authorization.required'),
  /** Links the event to the GUI confirmation card and `auth:respond` (TRD §3.9). */
  authId: z.string().min(1),
  actionDigest: z.string().min(1),
  sideEffect: sideEffectLevelSchema,
  workflowVersion: z.string().min(1).optional(),
  /** Exact-effect prompt shown by the Radix modal (presentation only; never authority). */
  prompt: authorizationPromptSchema.optional(),
});

export const actionDispatchedEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('action.dispatched'),
  /** Window modes carry the device input mode; `work` has no device input. */
  inputMode: inputModeSchema.optional(),
  sideEffect: sideEffectLevelSchema,
  dispatchMs: z.number().int().nonnegative(),
});

export const verifyCompletedEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('verify.completed'),
  passed: z.boolean(),
  assertions: z.array(assertionResultSchema),
  attempt: z.number().int().nonnegative(),
  frameStability: frameStabilitySchema.optional(),
  /** User correction pending at this boundary; applies at the next decision. */
  correction: z.string().min(1).optional(),
});

export const noProgressDetectedEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('no_progress.detected'),
  windowStepCount: z.number().int().nonnegative(),
  progressFieldsSnapshot: z.record(z.string(), ledgerValueSchema),
  repeatedActionCount: z.number().int().nonnegative(),
});

export const sideEffectInterruptedEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('side_effect.interrupted'),
  boundary: z.enum(['A', 'B', 'C']),
  /**
   * Present only when an `irreversible` / `dangerous` input may have landed.
   * Boundary A/B interrupts and reversible boundary C interrupts have no pending
   * effect; the trace step still records `status: 'interrupted'`.
   */
  pendingSideEffect: pendingSideEffectSchema.optional(),
});

export const checkpointWrittenEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('checkpoint.written'),
  seq: z.number().int().nonnegative(),
  ledgerHash: contentHashSchema,
  budget: budgetSnapshotSchema,
});

export const contextAssembledEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('context.assembled'),
  layerTokens: layerTokensSchema,
  totalTokens: z.number().int().nonnegative(),
  compressed: z.boolean(),
  degraded: z.boolean(),
  /** The selected model's usable context window (for UI used/window display). */
  contextWindowTokens: z.number().int().positive().optional(),
});

export const modelCalledEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('model.called'),
  purpose: z.enum(MODEL_CALL_PURPOSES),
  callId: z.string().min(1),
  latencyMs: z.number().int().nonnegative(),
  usage: usageSchema,
  outcome: z.enum(MODEL_CALL_OUTCOMES),
  /** Prompt-cache evidence for this call (Issue #47). */
  cache: cacheObservationSchema.optional(),
  /** Request-token estimate recorded before the call (Issue #47). */
  estimate: tokenEstimateSchema.optional(),
  /** Attempt ledger id for the provider send that produced this result (T08). */
  attemptId: z.string().min(1).optional(),
  /** Provider response id when the endpoint reports one (T08). */
  providerRequestId: z.string().min(1).nullable().optional(),
});

export const budgetUpdatedEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('budget.updated'),
  stepsUsed: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  tokensUsed: z.number().int().nonnegative(),
  costUsed: z.number().nonnegative().nullable(),
});

export const runEndedEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('run.ended'),
  terminal: terminalStateSchema,
  reason: z.string().min(1).optional(),
  reportRef: reportRefSchema.optional(),
});

export const workerUpdatedEventSchema = z.strictObject({
  ...baseEventFields,
  type: z.literal('worker.updated'),
  worker: workerNodeSchema,
});

/**
 * The 17 events of TRD §4.2. `guard.passed` is not an event here: the guard
 * outcome rides on `guard.rejected` and `action.dispatched`.
 */
export const runEventSchema = z.discriminatedUnion('type', [
  runStartedEventSchema,
  workspaceReadyEventSchema,
  runStateEventSchema,
  windowReadinessEventSchema,
  probeCompletedEventSchema,
  observeCompletedEventSchema,
  decisionReadyEventSchema,
  guardRejectedEventSchema,
  authorizationRequiredEventSchema,
  actionDispatchedEventSchema,
  verifyCompletedEventSchema,
  noProgressDetectedEventSchema,
  sideEffectInterruptedEventSchema,
  checkpointWrittenEventSchema,
  contextAssembledEventSchema,
  modelCalledEventSchema,
  budgetUpdatedEventSchema,
  runEndedEventSchema,
  workerUpdatedEventSchema,
]);

export type RunEvent = z.infer<typeof runEventSchema>;
export type RunEventType = RunEvent['type'];

/* --------------------------------------------------------------- RunReport */

export const runStepCountsSchema = z.strictObject({
  total: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  interrupted: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
});

export type RunStepCounts = z.infer<typeof runStepCountsSchema>;

/**
 * In-flight run state (TRD §4.2, §8.9). The loop publishes it after every
 * committed step, on pause/resume and before the terminal event, so a service
 * can answer `run:snapshot` while the run is still going: it combines these
 * fields with the event stream (`lastSeq`, `recent`) and `traceRef`.
 *
 * v2 makes the window fields conditional: `work` has no game profile or env
 * fingerprint and carries `workspace` instead (TRD §3.9A).
 */
export const runProgressSchema = z
  .strictObject({
    schemaVersion: z.union([z.literal(1), z.literal(2)]),
    runId: z.string().min(1),
    sessionId: z.string().min(1),
    mode: runModeSchema,
    workflowRef: workflowRefSchema.optional(),
    gameProfileRef: gameProfileRefSchema.optional(),
    startedAt: z.iso.datetime(),
    /** Current state, never a fabricated terminal. */
    state: runStateSchema,
    stepId: z.string(),
    modelCalls: z.number().int().nonnegative(),
    steps: runStepCountsSchema,
    budget: budgetSnapshotSchema,
    envFingerprint: envFingerprintSchema.optional(),
    workspace: workspaceContextSchema.optional(),
    pendingSideEffects: z.array(pendingSideEffectSchema),
  })
  .superRefine((progress, ctx) => {
    if (progress.mode === 'work') {
      if (progress.workspace === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['workspace'],
          message: 'work progress requires the workspace context',
        });
      }
      if (progress.gameProfileRef !== undefined || progress.envFingerprint !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['gameProfileRef'],
          message: 'work progress must not carry window fields',
        });
      }
      return;
    }
    if (progress.gameProfileRef === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['gameProfileRef'],
        message: `${progress.mode} progress requires the game profile`,
      });
    }
    if (progress.envFingerprint === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['envFingerprint'],
        message: `${progress.mode} progress requires the environment fingerprint`,
      });
    }
    if (progress.workspace !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['workspace'],
        message: 'window progress must not carry a workspace',
      });
    }
  });

export type RunProgress = z.infer<typeof runProgressSchema>;

export const runReportSchema = z
  .strictObject({
    schemaVersion: z.union([z.literal(1), z.literal(2)]),
    runId: z.string().min(1),
    sessionId: z.string().min(1),
    mode: runModeSchema,
    workflowRef: workflowRefSchema.optional(),
    gameProfileRef: gameProfileRefSchema.optional(),
    startedAt: z.iso.datetime(),
    endedAt: z.iso.datetime().optional(),
    /** Absent while the run is still going; `state` then carries the live phase. */
    terminal: terminalStateSchema.optional(),
    /** Live phase of an unfinished report; optional for finished reports. */
    state: runStateSchema.optional(),
    terminalReason: z.string().min(1).optional(),
    /** Must be 0 for rerun (LY-07). */
    modelCalls: z.number().int().nonnegative(),
    steps: runStepCountsSchema,
    budget: budgetSnapshotSchema,
    envFingerprint: envFingerprintSchema.optional(),
    workspace: workspaceContextSchema.optional(),
    traceRef: traceRefSchema,
    pendingSideEffects: z.array(pendingSideEffectSchema),
    errorCode: errorCodeSchema.optional(),
  })
  .superRefine((report, ctx) => {
    if (report.mode === 'work') {
      if (report.schemaVersion !== 2) {
        ctx.addIssue({
          code: 'custom',
          path: ['schemaVersion'],
          message: 'work runs write RunReport schemaVersion 2',
        });
      }
      if (report.workspace === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['workspace'],
          message: 'work reports require the workspace context',
        });
      }
      if (report.gameProfileRef !== undefined || report.envFingerprint !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['gameProfileRef'],
          message: 'work reports must not carry window fields',
        });
      }
      return;
    }
    if (report.gameProfileRef === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['gameProfileRef'],
        message: `${report.mode} reports require the game profile`,
      });
    }
    if (report.envFingerprint === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['envFingerprint'],
        message: `${report.mode} reports require the environment fingerprint`,
      });
    }
    if (report.workspace !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['workspace'],
        message: 'window reports must not carry a workspace',
      });
    }
  });

export type RunReport = z.infer<typeof runReportSchema>;
