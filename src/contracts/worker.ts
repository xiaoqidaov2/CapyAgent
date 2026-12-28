import { z } from 'zod';
import { type EvidenceRef, evidenceRefSchema } from './common.js';
import { effectSchema } from './effect.js';
import { leaseModeSchema, scopeSchema } from './execution.js';

/**
 * Subagent contracts (0.2.0, T19).
 *
 * The parent host owns credentials, devices, authorization and usage accounting.
 * A worker receives only a derived least-privilege grant (intersection of the
 * parent scope and the task declaration) and schema-validated messages.
 * Approvals are never inherited: every producing effect is delegated
 * as a fresh effect and still passes exact-effect authorization in the host.
 */

export const WORKER_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_PARALLEL_WORKERS = 3;
export const DEFAULT_MAX_WORKER_DEPTH = 1;

export const WORKER_ROLES = ['investigate', 'operate', 'verify'] as const;
export const workerRoleSchema = z.enum(WORKER_ROLES);
export type WorkerRole = z.infer<typeof workerRoleSchema>;

/** Non-terminal workers count as active; old terminal labels are for stored records. */
export const WORKER_STATUSES = [
  'running',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'budget_exhausted',
] as const;
export const workerStatusSchema = z.enum(WORKER_STATUSES);
export type WorkerStatus = z.infer<typeof workerStatusSchema>;

export const TERMINAL_WORKER_STATUSES = [
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'budget_exhausted',
] as const;
export const terminalWorkerStatusSchema = z.enum(TERMINAL_WORKER_STATUSES);
export type TerminalWorkerStatus = z.infer<typeof terminalWorkerStatusSchema>;

export function isTerminalWorkerStatus(status: WorkerStatus): status is TerminalWorkerStatus {
  return (TERMINAL_WORKER_STATUSES as readonly WorkerStatus[]).includes(status);
}

/**
 * Window capability delegated to one worker. `read` is shared observation;
 * `write` is exclusive and requires the parent to already hold `write`.
 */
export const workerWindowGrantSchema = z.strictObject({
  windowId: z.string().min(1),
  mode: leaseModeSchema,
});
export type WorkerWindowGrant = z.infer<typeof workerWindowGrantSchema>;

/**
 * Task declaration for `spawnAgent`. Lists are requests, never authority: the
 * pool intersects every dimension with the parent grant. `rev` is advisory and
 * replaced by the parent's committed scope revision.
 */
export const workerRequestScopeSchema = z
  .strictObject({
    workspaceRoots: z.array(z.string().min(1)).default([]),
    appIds: z.array(z.string().min(1)).default([]),
    accountAliases: z.array(z.string().min(1)).default([]),
    effects: z.array(z.string().min(1)).default([]),
    networkOrigins: z.array(z.string().min(1)).default([]),
    tools: z.array(z.string().min(1)).optional(),
    windows: z.array(workerWindowGrantSchema).optional(),
    rev: z.number().int().nonnegative().optional(),
  })
  .strict();
export type WorkerRequestScope = z.infer<typeof workerRequestScopeSchema>;

/** Resolved least-privilege grant handed to the worker process. */
export const workerGrantSchema = z.strictObject({
  agentId: z.string().min(1),
  parentAgentId: z.string().min(1),
  rootAgentId: z.string().min(1),
  runId: z.string().min(1),
  role: workerRoleSchema,
  depth: z.number().int().positive(),
  scope: scopeSchema,
  tools: z.array(z.string().min(1)),
  windows: z.array(workerWindowGrantSchema),
  traceId: z.string().min(1),
  parentTraceId: z.string().min(1),
});
export type WorkerGrant = z.infer<typeof workerGrantSchema>;

export const spawnAgentRequestSchema = z.strictObject({
  goal: z.string().min(1),
  scope: workerRequestScopeSchema,
  role: workerRoleSchema,
});
export type SpawnAgentRequest = z.infer<typeof spawnAgentRequestSchema>;

export const workerRefSchema = z.strictObject({
  agentId: z.string().min(1),
  runId: z.string().min(1),
  parentAgentId: z.string().min(1),
  rootAgentId: z.string().min(1),
  role: workerRoleSchema,
  depth: z.number().int().positive(),
  status: z.literal('running'),
  createdAt: z.iso.datetime(),
  traceId: z.string().min(1),
  parentTraceId: z.string().min(1),
});
export type WorkerRef = z.infer<typeof workerRefSchema>;

export const workerResultSchema = z.strictObject({
  agentId: z.string().min(1),
  status: terminalWorkerStatusSchema.exclude(['timed_out', 'budget_exhausted']),
  summary: z.string(),
  evidenceRefs: z.array(evidenceRefSchema),
  attemptIds: z.array(z.string().min(1)),
  unresolved: z.array(z.string().min(1)),
});
export type WorkerResult = z.infer<typeof workerResultSchema>;

/** Observed cost of one worker, kept separate from the root and sibling costs. */
export const workerCostSchema = z.strictObject({
  stepsUsed: z.number().int().nonnegative(),
  tokensUsed: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().nullable(),
  durationMs: z.number().int().nonnegative(),
});
export type WorkerCost = z.infer<typeof workerCostSchema>;

/* ---------------------------------------------------------------- messages */

export const workerBootstrapSchema = z.strictObject({
  type: z.literal('worker.bootstrap'),
  schemaVersion: z.literal(WORKER_SCHEMA_VERSION),
  worker: workerRefSchema,
  grant: workerGrantSchema,
  task: z.strictObject({ goal: z.string().min(1) }),
  workspaceDir: z.string().min(1),
});
export type WorkerBootstrap = z.infer<typeof workerBootstrapSchema>;

export const workerCancelSchema = z.strictObject({
  type: z.literal('worker.cancel'),
  reason: z.string().min(1).optional(),
});
export type WorkerCancel = z.infer<typeof workerCancelSchema>;

export const workerHistoryEntrySchema = z.strictObject({
  step: z.number().int().positive(),
  effectId: z.string().min(1).optional(),
  ok: z.boolean(),
  summary: z.string(),
  evidenceRefs: z.array(evidenceRefSchema),
  attemptIds: z.array(z.string().min(1)),
});
export type WorkerHistoryEntry = z.infer<typeof workerHistoryEntrySchema>;

export const workerDecisionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('effect'), effect: effectSchema }),
  z.strictObject({
    kind: z.literal('done'),
    summary: z.string(),
    evidenceRefs: z.array(evidenceRefSchema).default([]),
    unresolved: z.array(z.string().min(1)).default([]),
  }),
]);
export type WorkerDecision = z.infer<typeof workerDecisionSchema>;

export const workerEffectResultSchema = z.strictObject({
  ok: z.boolean(),
  summary: z.string().optional(),
  evidenceRefs: z.array(evidenceRefSchema),
  attemptIds: z.array(z.string().min(1)),
  errorCode: z.string().min(1).optional(),
});
export type WorkerEffectResult = z.infer<typeof workerEffectResultSchema>;

export const taskDecideRequestSchema = z.strictObject({
  method: z.literal('task.decide'),
  payload: z.strictObject({
    step: z.number().int().positive(),
    history: z.array(workerHistoryEntrySchema),
  }),
});
export type TaskDecideRequest = z.infer<typeof taskDecideRequestSchema>;

export const effectExecuteRequestSchema = z.strictObject({
  method: z.literal('effect.execute'),
  payload: z.strictObject({
    step: z.number().int().positive(),
    effect: effectSchema,
  }),
});
export type EffectExecuteRequest = z.infer<typeof effectExecuteRequestSchema>;

export const workerRpcRequestSchema = z.discriminatedUnion('method', [
  z.strictObject({
    type: z.literal('worker.rpc'),
    requestId: z.string().min(1),
    ...taskDecideRequestSchema.shape,
  }),
  z.strictObject({
    type: z.literal('worker.rpc'),
    requestId: z.string().min(1),
    ...effectExecuteRequestSchema.shape,
  }),
]);
export type WorkerRpcRequest = z.infer<typeof workerRpcRequestSchema>;

export const workerRpcSuccessSchema = z.discriminatedUnion('method', [
  z.strictObject({
    type: z.literal('worker.rpc.response'),
    requestId: z.string().min(1),
    method: z.literal('task.decide'),
    ok: z.literal(true),
    result: workerDecisionSchema,
  }),
  z.strictObject({
    type: z.literal('worker.rpc.response'),
    requestId: z.string().min(1),
    method: z.literal('effect.execute'),
    ok: z.literal(true),
    result: workerEffectResultSchema,
  }),
]);
export const workerRpcFailureSchema = z.strictObject({
  type: z.literal('worker.rpc.response'),
  requestId: z.string().min(1),
  method: z.enum(['task.decide', 'effect.execute']),
  ok: z.literal(false),
  code: z.string().min(1),
  message: z.string(),
});
export const workerRpcResponseSchema = z.union([workerRpcSuccessSchema, workerRpcFailureSchema]);
export type WorkerRpcResponse = z.infer<typeof workerRpcResponseSchema>;

export const workerParentMessageSchema = z.union([
  workerBootstrapSchema,
  workerCancelSchema,
  workerRpcResponseSchema,
]);
export type WorkerParentMessage = z.infer<typeof workerParentMessageSchema>;

export const workerReadySchema = z.strictObject({
  type: z.literal('worker.ready'),
  agentId: z.string().min(1),
  pid: z.number().int().positive(),
});
export type WorkerReady = z.infer<typeof workerReadySchema>;

export const workerProgressSchema = z.strictObject({
  type: z.literal('worker.progress'),
  agentId: z.string().min(1),
  step: z.number().int().positive(),
  summary: z.string(),
  evidenceRefs: z.array(evidenceRefSchema),
  attemptIds: z.array(z.string().min(1)),
});
export type WorkerProgress = z.infer<typeof workerProgressSchema>;

export const workerResultMessageSchema = z.strictObject({
  type: z.literal('worker.result'),
  result: workerResultSchema,
});
export type WorkerResultMessage = z.infer<typeof workerResultMessageSchema>;

export const workerErrorMessageSchema = z.strictObject({
  type: z.literal('worker.error'),
  agentId: z.string().min(1),
  code: z.string().min(1),
  message: z.string(),
});
export type WorkerErrorMessage = z.infer<typeof workerErrorMessageSchema>;

export const workerChildMessageSchema = z.union([
  workerReadySchema,
  workerRpcRequestSchema,
  workerProgressSchema,
  workerResultMessageSchema,
  workerErrorMessageSchema,
]);
export type WorkerChildMessage = z.infer<typeof workerChildMessageSchema>;

/* ------------------------------------------------------ tree, claims, trace */

export const workerNodeSchema = z.strictObject({
  agentId: z.string().min(1),
  runId: z.string().min(1),
  parentAgentId: z.string().min(1),
  rootAgentId: z.string().min(1),
  role: workerRoleSchema,
  depth: z.number().int().positive(),
  status: workerStatusSchema,
  cost: workerCostSchema,
  evidenceRefs: z.array(evidenceRefSchema),
  attemptIds: z.array(z.string().min(1)),
  unresolved: z.array(z.string().min(1)),
  summary: z.string().nullable(),
  createdAt: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
  traceId: z.string().min(1),
  parentTraceId: z.string().min(1),
  cancelReason: z.string().min(1).optional(),
  errorCode: z.string().min(1).optional(),
});
export type WorkerNode = z.infer<typeof workerNodeSchema>;

/** One worker's proposal for an output slot; never silently overwrites another. */
export const workerOutputClaimSchema = z.strictObject({
  claimId: z.string().min(1),
  runId: z.string().min(1),
  outputKey: z.string().min(1),
  agentId: z.string().min(1),
  summary: z.string(),
  contentHash: z.string().min(1).optional(),
  evidenceRefs: z.array(evidenceRefSchema),
  status: z.enum(['proposed', 'merged', 'conflict']),
  createdAt: z.iso.datetime(),
});
export type WorkerOutputClaim = z.infer<typeof workerOutputClaimSchema>;

export const outputClaimResultSchema = z.discriminatedUnion('accepted', [
  z.strictObject({
    accepted: z.literal(true),
    claim: workerOutputClaimSchema,
  }),
  z.strictObject({
    accepted: z.literal(false),
    code: z.literal('conflict'),
    conflicts: z.array(workerOutputClaimSchema).min(1),
    requiresParentReview: z.literal(true),
  }),
]);
export type OutputClaimResult = z.infer<typeof outputClaimResultSchema>;

/**
 * Parent agent's merged result claim. It must cite at least one child as source
 * and at least one evidence ref; conflicting output is surfaced, not overwritten.
 */
export const parentSummaryClaimSchema = z.strictObject({
  claimId: z.string().min(1),
  runId: z.string().min(1),
  agentId: z.string().min(1),
  childAgentIds: z.array(z.string().min(1)).min(1),
  traceIds: z.array(z.string().min(1)).min(1),
  evidenceRefs: z.array(evidenceRefSchema).min(1),
  attemptIds: z.array(z.string().min(1)),
  unresolved: z.array(z.string().min(1)),
  statement: z.string().min(1),
  outputKey: z.string().min(1).optional(),
  status: z.enum(['recorded', 'conflict_reviewed']),
  conflicts: z.array(workerOutputClaimSchema),
  createdAt: z.iso.datetime(),
});
export type ParentSummaryClaim = z.infer<typeof parentSummaryClaimSchema>;

export const workerTreeSchema = z.strictObject({
  schemaVersion: z.literal(WORKER_SCHEMA_VERSION),
  runId: z.string().min(1),
  rootAgentId: z.string().min(1),
  maxParallel: z.number().int().positive(),
  maxDepth: z.number().int().nonnegative(),
  generatedAt: z.iso.datetime(),
  activeWorkers: z.number().int().nonnegative(),
  lateEffects: z.number().int().nonnegative(),
  workers: z.array(workerNodeSchema),
  outputClaims: z.array(workerOutputClaimSchema),
  parentSummaryClaims: z.array(parentSummaryClaimSchema),
});
export type WorkerTree = z.infer<typeof workerTreeSchema>;

const workerTraceBase = {
  schemaVersion: z.literal(WORKER_SCHEMA_VERSION),
  seq: z.number().int().positive(),
  at: z.iso.datetime(),
  runId: z.string().min(1),
  agentId: z.string().min(1),
  parentAgentId: z.string().min(1),
  traceId: z.string().min(1),
  parentTraceId: z.string().min(1),
};

export const workerTraceEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...workerTraceBase,
    type: z.literal('worker.spawned'),
    role: workerRoleSchema,
    depth: z.number().int().positive(),
    grant: workerGrantSchema,
  }),
  z.strictObject({
    ...workerTraceBase,
    type: z.literal('worker.effect.delegated'),
    effectId: z.string().min(1),
    kind: z.string().min(1),
    resource: z.string().min(1),
    risk: z.string().min(1),
  }),
  z.strictObject({
    ...workerTraceBase,
    type: z.literal('worker.claim.recorded'),
    claim: z.union([workerOutputClaimSchema, parentSummaryClaimSchema]),
  }),
  z.strictObject({
    ...workerTraceBase,
    type: z.literal('worker.finished'),
    status: terminalWorkerStatusSchema,
    result: workerResultSchema.extend({ status: terminalWorkerStatusSchema }).nullable(),
    cost: workerCostSchema,
  }),
]);
export type WorkerTraceEvent = z.infer<typeof workerTraceEventSchema>;

/** Evidence extracted from a worker result, for parent claims. */
export type WorkerEvidenceSource = {
  readonly agentId: string;
  readonly evidenceRefs: readonly EvidenceRef[];
  readonly attemptIds: readonly string[];
  readonly unresolved: readonly string[];
};
