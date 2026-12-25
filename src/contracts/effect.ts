import { z } from 'zod';
import { sideEffectLevelSchema } from './common.js';

/**
 * Exact-effect authorization contracts (0.2.0, T06).
 *
 * A model proposal is not authority. The runtime turns each proposed action into
 * an `Effect` with a stable identity and exact binding (principal, workspace,
 * executable real path/hash, argv, cwd, env digest, tool version, scope revision,
 * lease generation, expiry). Authorization returns a server-side `Grant`; only a
 * redacted prompt/receipt is sent to the UI. `consume` is called once by the
 * trusted dispatcher right before dispatch and rejects any changed effect.
 */

export const CAPYAGENT_TOOL_VERSION = '0.2.0';
export const MAX_APPROVAL_TTL_MS = 60_000;
export const DEFAULT_RULE_TTL_MS = 24 * 60 * 60 * 1000;

export const policyModeSchema = z.enum(['observe', 'ask', 'rules']);
export type PolicyMode = z.infer<typeof policyModeSchema>;
export const POLICY_MODES = policyModeSchema.options;

/** Decisions a confirmation prompt can return (UI buttons + trusted host). */
export const effectDecisionSchema = z.enum(['approve_once', 'deny', 'stop', 'create_rule']);
export type EffectDecision = z.infer<typeof effectDecisionSchema>;

export const effectPrincipalSchema = z.strictObject({
  runId: z.string().min(1),
  agentId: z.string().min(1),
});
export type EffectPrincipal = z.infer<typeof effectPrincipalSchema>;

export const effectParentSchema = z.strictObject({
  runId: z.string().min(1),
  agentId: z.string().min(1),
  stepId: z.string().min(1).optional(),
});
export type EffectParent = z.infer<typeof effectParentSchema>;

/** Structured limits for an explicitly bounded background action rule. */
export const backgroundLimitsSchema = z.strictObject({
  maxCalls: z.number().int().positive().optional(),
  maxDurationMs: z.number().int().positive().optional(),
});
export type BackgroundLimits = z.infer<typeof backgroundLimitsSchema>;

export const effectSchema = z.strictObject({
  id: z.string().min(1),
  runId: z.string().min(1),
  agentId: z.string().min(1),
  stepId: z.string().min(1),
  /** Host action kind, plugin call, network send, background action, etc. */
  kind: z.string().min(1),
  /** Canonical target (path, executable, app/window, origin, plugin id). */
  resource: z.string().min(1),
  normalizedArgsHash: z.string().min(1),
  scopeRev: z.number().int().nonnegative(),
  leaseGeneration: z.number().int().nonnegative().optional(),
  risk: sideEffectLevelSchema,
  /** UTC ISO-8601 expiry of this proposed effect. */
  expiresAt: z.string().min(1),

  /* Exact binding used by rule matching and pre-dispatch re-check. */
  workspace: z.string().min(1).optional(),
  exeRealPath: z.string().min(1).optional(),
  exeHash: z.string().min(1).optional(),
  argv: z.array(z.string()).optional(),
  cwdRealPath: z.string().min(1).optional(),
  envDigest: z.string().min(1).optional(),
  toolVersion: z.string().min(1).optional(),
  unattended: z.boolean().optional(),

  /* Bounded background-action binding. */
  appId: z.string().min(1).optional(),
  windowGeneration: z.number().int().nonnegative().optional(),
  actionType: z.string().min(1).optional(),
  region: z.string().min(1).optional(),
  limits: backgroundLimitsSchema.optional(),

  /* Presentation for the modal (never authority). */
  intent: z.string().min(1).optional(),
  target: z.string().min(1).optional(),
  diff: z.string().optional(),
  preview: z.string().optional(),
  reversible: z.boolean().optional(),
  sensitive: z.boolean().optional(),
  requiresForeground: z.boolean().optional(),
  requiresElevation: z.boolean().optional(),
  pluginId: z.string().min(1).optional(),
  pluginVersion: z.string().min(1).optional(),
  parent: effectParentSchema.optional(),

  /*
   * Untrusted claims that MUST be ignored by the policy: a plan approval is not
   * dispatch approval, an old authorizationRef is not authority, and the model
   * cannot lower the risk floor by self-reporting.
   */
  planApproved: z.boolean().optional(),
  authorizationRef: z.string().min(1).optional(),
  modelReportedRisk: sideEffectLevelSchema.optional(),
});
export type Effect = z.infer<typeof effectSchema>;

export const grantDecisionSchema = z.enum(['user_once', 'rule', 'read_only']);
export type GrantDecision = z.infer<typeof grantDecisionSchema>;

/** Server-side grant. `effectDigest` and principal never leave the main process. */
export const grantSchema = z.strictObject({
  grantId: z.string().min(1),
  effectId: z.string().min(1),
  effectDigest: z.string().min(1),
  principal: effectPrincipalSchema,
  workspace: z.string().min(1).optional(),
  scopeRev: z.number().int().nonnegative(),
  leaseGeneration: z.number().int().nonnegative().optional(),
  /** Server-side revocation marker; any revocation invalidates the grant. */
  revocationRev: z.number().int().nonnegative(),
  issuedAt: z.string().min(1),
  expiresAt: z.string().min(1),
  decision: grantDecisionSchema,
  ruleId: z.string().min(1).optional(),
});
export type Grant = z.infer<typeof grantSchema>;

/** Redacted receipt safe to send to the renderer. */
export const redactedGrantSchema = z.strictObject({
  grantId: z.string().min(1),
  effectId: z.string().min(1),
  decision: grantDecisionSchema,
  expiresAt: z.string().min(1),
  ruleId: z.string().min(1).optional(),
});
export type RedactedGrant = z.infer<typeof redactedGrantSchema>;

export const effectRuleSchema = z.strictObject({
  ruleId: z.string().min(1),
  principal: z.union([z.string().min(1), effectPrincipalSchema]),
  workspace: z.string().min(1),
  exeRealPath: z.string().min(1),
  exeHash: z.string().min(1),
  argv: z.array(z.string()),
  cwdRealPath: z.string().min(1),
  envDigest: z.string().min(1),
  toolVersion: z.string().min(1),
  scopeRev: z.number().int().nonnegative(),
  expiresAt: z.string().min(1),
  unattended: z.boolean(),

  /** Exact effect binding; optional for older persisted rules. */
  kind: z.string().min(1).optional(),
  resource: z.string().min(1).optional(),

  /** Optional binding for explicitly limited background actions. */
  appId: z.string().min(1).optional(),
  windowGeneration: z.number().int().nonnegative().optional(),
  actionType: z.string().min(1).optional(),
  region: z.string().min(1).optional(),
  limits: backgroundLimitsSchema.optional(),

  disabled: z.boolean().optional(),
  createdAt: z.string().min(1).optional(),
  schemaVersion: z.literal(1).optional(),
});
export type EffectRule = z.infer<typeof effectRuleSchema>;

/** Persisted rule record (strict, schemaVersion 1). */
export const persistedEffectRuleSchema = effectRuleSchema.extend({
  schemaVersion: z.literal(1),
});
export type PersistedEffectRule = z.infer<typeof persistedEffectRuleSchema>;

export const persistedEffectRuleEnvelopeSchema = z.strictObject({
  schemaVersion: z.literal(1),
  rules: z.array(persistedEffectRuleSchema),
});
export type PersistedEffectRuleEnvelope = z.infer<typeof persistedEffectRuleEnvelopeSchema>;

/** Strict persisted policy state (`schemaVersion: 1`): mode + exact rules. */
export const persistedPolicyStateSchema = z.strictObject({
  schemaVersion: z.literal(1),
  mode: policyModeSchema,
  rules: z.array(persistedEffectRuleSchema),
});
export type PersistedPolicyState = z.infer<typeof persistedPolicyStateSchema>;

export const rulePreviewSchema = z.strictObject({
  principal: z.union([z.string().min(1), effectPrincipalSchema]),
  workspace: z.string().min(1),
  exeRealPath: z.string().min(1),
  exeHash: z.string().min(1),
  argv: z.array(z.string()),
  cwdRealPath: z.string().min(1),
  envDigest: z.string().min(1),
  toolVersion: z.string().min(1),
  scopeRev: z.number().int().nonnegative(),
  expiresAt: z.string().min(1),
  unattended: z.boolean(),
  kind: z.string().min(1).optional(),
  resource: z.string().min(1).optional(),
  appId: z.string().min(1).optional(),
  windowGeneration: z.number().int().nonnegative().optional(),
  actionType: z.string().min(1).optional(),
  region: z.string().min(1).optional(),
  limits: backgroundLimitsSchema.optional(),
});
export type RulePreview = z.infer<typeof rulePreviewSchema>;

/** Prompt shown by the Radix modal; every field is presentation/audit data. */
export const authorizationPromptSchema = z.strictObject({
  authId: z.string().min(1),
  effectId: z.string().min(1),
  requester: effectPrincipalSchema,
  parent: effectParentSchema.optional(),
  intent: z.string().min(1),
  action: z.string().min(1),
  resource: z.string().min(1),
  target: z.string().min(1),
  argv: z.array(z.string()),
  cwd: z.string().min(1),
  diff: z.string().optional(),
  preview: z.string().optional(),
  risk: sideEffectLevelSchema,
  expiresAt: z.string().min(1),
  reversible: z.boolean(),
  lowRisk: z.boolean(),
  sensitive: z.boolean(),
  requiresForeground: z.boolean().optional(),
  requiresElevation: z.boolean().optional(),
  rulePreview: rulePreviewSchema.optional(),
});
export type AuthorizationPrompt = z.infer<typeof authorizationPromptSchema>;

export const policyDecisionSourceSchema = z.enum([
  'hard_deny',
  'scope',
  'plan',
  'revocation',
  'rule',
  'user_once',
  'read_only',
  'unattended',
  'timeout',
  'abort',
  'closed',
  'invalid',
]);
export type PolicyDecisionSource = z.infer<typeof policyDecisionSourceSchema>;

export const policyAuditEntrySchema = z.strictObject({
  seq: z.number().int().nonnegative(),
  at: z.string().min(1),
  effectId: z.string().min(1),
  kind: z.string().min(1),
  decision: z.enum(['accepted', 'rejected', 'stale', 'consumed']),
  source: policyDecisionSourceSchema,
  code: z.string().min(1).optional(),
  ruleId: z.string().min(1).optional(),
});
export type PolicyAuditEntry = z.infer<typeof policyAuditEntrySchema>;

/** Mode × decision-source × risk effect counts (`policy-matrix.json`). */
export const policyMatrixCellSchema = z.strictObject({
  mode: policyModeSchema,
  source: policyDecisionSourceSchema,
  risk: sideEffectLevelSchema,
  count: z.number().int().nonnegative(),
});
export type PolicyMatrixCell = z.infer<typeof policyMatrixCellSchema>;

export const policyMatrixSchema = z.strictObject({
  schemaVersion: z.literal(1),
  generatedAt: z.string().min(1),
  cells: z.array(policyMatrixCellSchema),
});
export type PolicyMatrix = z.infer<typeof policyMatrixSchema>;

export function principalKey(principal: string | EffectPrincipal): string {
  return typeof principal === 'string' ? principal : `${principal.runId}/${principal.agentId}`;
}

export function redactGrant(grant: Grant): RedactedGrant {
  return {
    grantId: grant.grantId,
    effectId: grant.effectId,
    decision: grant.decision,
    expiresAt: grant.expiresAt,
    ...(grant.ruleId === undefined ? {} : { ruleId: grant.ruleId }),
  };
}
