import { z } from 'zod';
import { contentHashSchema, evidenceRefSchema, sideEffectLevelSchema } from './common.js';
import { scopeSchema } from './execution.js';

/**
 * Plan mode contracts (0.2.0, T18).
 *
 * A plan is the user-visible investigation artifact: goal, assumptions, ordered
 * steps with dependencies/expected effects/verification/rollback and
 * evidence. Accepting a plan is an explicit revision/hash/binding decision; it
 * is never dispatch authority. Every producing effect still passes T06 exact
 * effect authorization after the plan is accepted.
 */

export const PLAN_SCHEMA_VERSION = 1;

export const PLAN_STATUSES = [
  'draft',
  'reviewing',
  'accepted',
  'executing',
  'completed',
  'cancelled',
] as const;
export const planStatusSchema = z.enum(PLAN_STATUSES);
export type PlanStatus = z.infer<typeof planStatusSchema>;

/** Exact window identity a plan was drafted/confirmed against. */
export const planTargetSchema = z.strictObject({
  bindingId: z.string().min(1),
  hwndHex: z.string().min(1),
  pid: z.number().int().positive(),
  processStartedAt: z.iso.datetime().optional(),
  windowGeneration: z.number().int().nonnegative().optional(),
  appId: z.string().min(1).optional(),
});
export type PlanTarget = z.infer<typeof planTargetSchema>;

/**
 * Exact confirmation binding: session, target window, full scope and committed
 * configuration revision. Any drift invalidates the old confirmation.
 */
export const planBindingSchema = z.strictObject({
  sessionId: z.string().min(1),
  target: planTargetSchema.nullable(),
  scope: scopeSchema,
  configRev: z.number().int().nonnegative(),
});
export type PlanBinding = z.infer<typeof planBindingSchema>;

export const planStepEffectSchema = z.strictObject({
  kind: z.string().min(1),
  resource: z.string().min(1),
  sideEffect: sideEffectLevelSchema,
});
export type PlanStepEffect = z.infer<typeof planStepEffectSchema>;

export const planStepSchema = z.strictObject({
  id: z.string().min(1),
  dependsOn: z.array(z.string().min(1)),
  effects: z.array(planStepEffectSchema),
  verify: z.string().min(1),
  rollback: z.string().min(1),
});
export type PlanStep = z.infer<typeof planStepSchema>;

/** Investigation evidence saved with the plan (separate from business writes). */
export const planEvidenceSchema = z.strictObject({
  id: z.string().min(1),
  summary: z.string().min(1),
  refs: z.array(evidenceRefSchema).min(1),
});
export type PlanEvidence = z.infer<typeof planEvidenceSchema>;

export const planConfirmationSchema = z.strictObject({
  confirmationId: z.string().min(1),
  planId: z.string().min(1),
  rev: z.number().int().positive(),
  hash: contentHashSchema,
  binding: planBindingSchema,
  confirmedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime().optional(),
});
export type PlanConfirmation = z.infer<typeof planConfirmationSchema>;

function stepGraphIssue(steps: readonly PlanStep[]): string | undefined {
  const ids = new Set<string>();
  for (const step of steps) {
    if (ids.has(step.id)) return `duplicate step id: ${step.id}`;
    ids.add(step.id);
  }
  for (const step of steps) {
    for (const dep of step.dependsOn) {
      if (dep === step.id) return `step ${step.id} depends on itself`;
      if (!ids.has(dep)) return `step ${step.id} depends on missing step ${dep}`;
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const byId = new Map(steps.map((step) => [step.id, step]));
  const visit = (id: string): string | undefined => {
    if (visiting.has(id)) return `dependency cycle at step ${id}`;
    if (visited.has(id)) return undefined;
    visiting.add(id);
    const step = byId.get(id);
    if (step !== undefined) {
      for (const dep of step.dependsOn) {
        const issue = visit(dep);
        if (issue !== undefined) return issue;
      }
    }
    visiting.delete(id);
    visited.add(id);
    return undefined;
  };
  for (const step of steps) {
    const issue = visit(step.id);
    if (issue !== undefined) return issue;
  }
  return undefined;
}

const planBodyShape = {
  schemaVersion: z.literal(PLAN_SCHEMA_VERSION),
  id: z.string().min(1),
  rev: z.number().int().positive(),
  goal: z.string().min(1),
  assumptions: z.array(z.string().min(1)),
  steps: z.array(planStepSchema).min(1),
  evidence: z.array(planEvidenceSchema),
  binding: planBindingSchema,
  status: planStatusSchema,
  confirmation: planConfirmationSchema.optional(),
  hash: contentHashSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
} as const;

export const planSchema = z.strictObject(planBodyShape).superRefine((plan, ctx) => {
  const graph = stepGraphIssue(plan.steps);
  if (graph !== undefined) {
    ctx.addIssue({ code: 'custom', message: graph, path: ['steps'] });
  }
  const needsConfirmation = plan.status === 'accepted' || plan.status === 'executing';
  if (needsConfirmation && plan.confirmation === undefined) {
    ctx.addIssue({
      code: 'custom',
      message: `${plan.status} plan requires an exact confirmation`,
      path: ['confirmation'],
    });
  }
  if ((plan.status === 'draft' || plan.status === 'reviewing') && plan.confirmation !== undefined) {
    ctx.addIssue({
      code: 'custom',
      message: `${plan.status} plan must not carry a confirmation`,
      path: ['confirmation'],
    });
  }
  if (plan.confirmation !== undefined) {
    const confirmation = plan.confirmation;
    if (
      confirmation.planId !== plan.id ||
      confirmation.rev !== plan.rev ||
      confirmation.hash !== plan.hash
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'confirmation must bind the exact plan id, revision and hash',
        path: ['confirmation'],
      });
    }
    if (JSON.stringify(confirmation.binding) !== JSON.stringify(plan.binding)) {
      ctx.addIssue({
        code: 'custom',
        message: 'confirmation binding must equal the plan binding',
        path: ['confirmation'],
      });
    }
  }
});
export type Plan = z.infer<typeof planSchema>;

/** Editable draft fields accepted from the model/user; id/status/hash are server-owned. */
export const planDraftInputSchema = z.strictObject({
  id: z.string().min(1).optional(),
  goal: z.string().min(1),
  assumptions: z.array(z.string().min(1)),
  steps: z.array(planStepSchema).min(1),
  evidence: z.array(planEvidenceSchema).optional(),
});
export type PlanDraftInput = z.infer<typeof planDraftInputSchema>;

/** Revision patch. Any edit creates a new revision and invalidates old confirmation. */
export const planRevisionSchema = z
  .strictObject({
    goal: z.string().min(1).optional(),
    assumptions: z.array(z.string().min(1)).optional(),
    steps: z.array(planStepSchema).min(1).optional(),
    evidence: z.array(planEvidenceSchema).optional(),
    evidenceAppend: z.array(planEvidenceSchema).optional(),
  })
  .refine(
    (patch) =>
      patch.goal !== undefined ||
      patch.assumptions !== undefined ||
      patch.steps !== undefined ||
      patch.evidence !== undefined ||
      patch.evidenceAppend !== undefined,
    { message: 'revision must change at least one field' },
  );
export type PlanRevision = z.infer<typeof planRevisionSchema>;

/** State-machine transition requested by trusted callers / IPC. */
export const planTransitionEventSchema = z.enum([
  'review',
  'accept',
  'reject',
  'deny',
  'cancel',
  'start',
  'complete',
]);
export type PlanTransitionEvent = z.infer<typeof planTransitionEventSchema>;

export const PLAN_EVENT_TYPES = [
  'draft_created',
  'revised',
  'review_started',
  'accepted',
  'execution_started',
  'completed',
  'rejected',
  'cancelled',
  'confirmation_denied',
  'confirmation_timeout',
  'confirmation_aborted',
  'invalidated',
  'restored',
  'dispatch_denied',
] as const;
export const planEventTypeSchema = z.enum(PLAN_EVENT_TYPES);
export type PlanEventType = z.infer<typeof planEventTypeSchema>;

/**
 * Append-only plan evidence/receipt record (JSONL-friendly). `accepted` carries
 * the confirmation id and its `at` is the first approval moment for that rev.
 */
export const planEventSchema = z.strictObject({
  schemaVersion: z.literal(PLAN_SCHEMA_VERSION),
  type: planEventTypeSchema,
  planId: z.string().min(1),
  rev: z.number().int().positive(),
  hash: contentHashSchema,
  status: planStatusSchema,
  at: z.iso.datetime(),
  binding: planBindingSchema.optional(),
  confirmationId: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
  previousRev: z.number().int().positive().optional(),
  previousHash: contentHashSchema.optional(),
});
export type PlanEvent = z.infer<typeof planEventSchema>;

/** Future main-process IPC request/handle shapes for `capyagent:plan:*`. */
export const PLAN_IPC_CHANNELS = {
  get: 'capyagent:plan:get',
  revise: 'capyagent:plan:revise',
  accept: 'capyagent:plan:accept',
  reject: 'capyagent:plan:reject',
} as const;

export const planGetRequestSchema = z.strictObject({
  planId: z.string().min(1),
});
export type PlanGetRequest = z.infer<typeof planGetRequestSchema>;

export const planReviseRequestSchema = z.strictObject({
  planId: z.string().min(1),
  rev: z.number().int().positive(),
  hash: contentHashSchema,
  patch: planRevisionSchema,
});
export type PlanReviseRequest = z.infer<typeof planReviseRequestSchema>;

export const planDecisionRequestSchema = z.strictObject({
  planId: z.string().min(1),
  rev: z.number().int().positive(),
  hash: contentHashSchema,
});
export type PlanDecisionRequest = z.infer<typeof planDecisionRequestSchema>;
