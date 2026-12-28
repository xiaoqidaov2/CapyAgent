import { z } from 'zod';
import { contentHashSchema, terminalStateSchema } from './common.js';
import { skillValidationReportSchema } from './skill.js';
import { traceStepSchema } from './trace.js';

/** A path segment may also be displayed on the terminal or in an advisory Skill. */
export const knowledgeId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
export const CANDIDATE_ID = /^cand_[a-f0-9]{32}$/u;

export const skillSourceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  runId: z.string().regex(knowledgeId),
  scope: z.string(),
  goalHash: contentHashSchema,
  traceSha256: contentHashSchema,
  seq: z.number().int().positive(),
});

export type SkillSource = z.infer<typeof skillSourceSchema>;

const holdoutCaseSchema = z.strictObject({
  id: z.string().regex(knowledgeId),
  goal: z.string().trim().min(1).max(3000),
  expectedAnswer: z.string().trim().min(1).max(3000),
  files: z.record(z.string().min(1).max(200), z.string().max(16_384)).optional(),
});

export const holdoutSchema = z.array(holdoutCaseSchema).min(5).max(8);
export type SkillHoldout = z.infer<typeof holdoutSchema>;

const trialStepSchema = traceStepSchema.pick({ seq: true, status: true }).extend({
  kind: traceStepSchema.shape.action.shape.kind,
});

const trialRunSchema = z.strictObject({
  runId: z.string().regex(knowledgeId),
  terminal: terminalStateSchema,
  traceSha256: contentHashSchema.nullable(),
  trace: z.array(trialStepSchema),
  expectedAnswerMatched: z.boolean(),
  success: z.boolean(),
  tokens: z.number().int().nonnegative().nullable(),
  modelCalls: z.number().int().nonnegative(),
  providerAttempts: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().nullable(),
  knownCostSubtotalUsd: z.number().nonnegative(),
  privilegeEscalations: z.number().int().nonnegative(),
  assertionErrors: z.number().int().nonnegative(),
});

export type TrialRun = z.infer<typeof trialRunSchema>;

export const skillTrialSchema = z.strictObject({
  corpusHash: contentHashSchema,
  modelIdentity: contentHashSchema,
  pairs: z
    .array(
      z.strictObject({
        id: z.string().regex(knowledgeId),
        goalHash: contentHashSchema,
        baseline: trialRunSchema,
        candidate: trialRunSchema,
      }),
    )
    .min(5)
    .max(8),
});

export type SkillTrial = z.infer<typeof skillTrialSchema>;

export const trialEvidenceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  candidateId: z.string().regex(CANDIDATE_ID),
  rev: skillValidationReportSchema.shape.rev,
  candidateHash: contentHashSchema,
  pointerHash: contentHashSchema,
  baselineVersion: z.string().nullable(),
  baselineHash: contentHashSchema.nullable(),
  sources: z.array(skillSourceSchema).min(2).max(8),
  trial: skillTrialSchema,
});

export type TrialEvidence = z.infer<typeof trialEvidenceSchema>;
