import { z } from 'zod';
import { contentHashSchema } from './common.js';
import { effectPrincipalSchema } from './effect.js';
import { storedScheduleSchema } from './ipc.js';
import { planEvidenceSchema, planStepSchema } from './plan.js';
import { budgetSnapshotSchema } from './run.js';
import { paramValuesSchema, workflowRefSchema } from './workflow.js';

const ruleRecordSchema = z.strictObject({
  ruleId: z.string().min(1),
  principal: effectPrincipalSchema,
  workspaceKey: contentHashSchema,
  bindingKey: contentHashSchema,
  scopeRev: z.int().nonnegative(),
  expiresAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().optional(),
});
export const ruleStateSchema = z.strictObject({
  schemaVersion: z.literal(1),
  revocation: z.int().nonnegative(),
  rules: z.array(ruleRecordSchema),
});
export type RuleState = z.infer<typeof ruleStateSchema>;

export const investigationSchema = z.strictObject({
  assumptions: z.array(z.string().min(1)),
  steps: z.array(planStepSchema).min(1),
});
export const evidenceSchema = z.array(planEvidenceSchema);

export const activityTimestampSchema = z.iso.datetime();

export const activityBudgetSchema = z.object({
  schemaVersion: z.literal(1),
  runId: z.string().optional(),
  startedAt: z.int().nonnegative(),
  snapshot: z.object({
    ...budgetSnapshotSchema.shape,
    attempts: z.int().nonnegative(),
    unknownTokenAttempts: z.int().nonnegative(),
    knownSubtotal: z.number().nonnegative(),
  }),
});
export type ActivityBudget = z.infer<typeof activityBudgetSchema>;

export const scheduleSchema = z.strictObject({
  schedule: storedScheduleSchema.extend({ workflowRef: workflowRefSchema }),
  workspaceRoot: z.string().startsWith('/'),
  workspaceIdentity: z.string().regex(/^\d+:\d+$/),
  target: z.string().startsWith('/'),
  params: paramValuesSchema,
});
export type LocalSchedule = z.infer<typeof scheduleSchema>;
