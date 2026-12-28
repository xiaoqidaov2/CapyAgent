import { z } from 'zod';
import { evidenceRefSchema } from './common.js';
import { leaseModeSchema, ownerSchema } from './execution.js';

export { type LeaseMode, leaseModeSchema } from './execution.js';

/**
 * Unified execution-plane context (0.2.0, I-01): observations from any source
 * (window frame / OCR / template / terminal output / file result / assertion)
 * carry a source tag and expiry; window leases model multi-window writers.
 */

/** Frame/input observations are usable for at most two seconds (T12). */
export const FRAME_OBSERVATION_TTL_MS = 2_000;
/** Terminal/file observations stay valid for 30 seconds or until version change. */
export const WORKSPACE_OBSERVATION_TTL_MS = 30_000;
/** The context keeps at most 64 active observations; older ones are trace-only. */
export const MAX_ACTIVE_OBSERVATIONS = 64;

export const OBSERVATION_KINDS = [
  'window_frame',
  'ocr',
  'template',
  'terminal',
  'file',
  'assertion',
  'state',
  'input',
] as const;
export const observationKindSchema = z.enum(OBSERVATION_KINDS);
export type ObservationKind = z.infer<typeof observationKindSchema>;

export const observationSourceSchema = z.strictObject({
  kind: observationKindSchema,
  /** Origin label shown in prompts/traces, e.g. `terminal`, `file:foo.txt`, `window:0x123`. */
  label: z.string().min(1),
});
export type ObservationSource = z.infer<typeof observationSourceSchema>;

/**
 * Server-side scope attached to an observation: which owner/lease produced it,
 * which configuration revision and environment, and which workspace version.
 */
export const observationScopeSchema = z.strictObject({
  owner: ownerSchema,
  leaseId: z.string().min(1).optional(),
  targetId: z.string().min(1).optional(),
  scopeRev: z.number().int().nonnegative(),
  /** File/terminal workspace fingerprint; any version change invalidates it. */
  workspaceVersion: z.string().min(1).optional(),
  /** Environment/frame fingerprint (window generation, client area, modes). */
  envDigest: z.string().min(1).optional(),
});
export type ObservationScope = z.infer<typeof observationScopeSchema>;

export const runObservationSchema = z.strictObject({
  id: z.string().min(1),
  source: observationSourceSchema,
  capturedAt: z.iso.datetime(),
  /** Optional expiry; observations past it are returned as stale. */
  expiresAt: z.iso.datetime().optional(),
  summary: z.string(),
  evidence: evidenceRefSchema.optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  /** Server-generated scope (T12): never assembled from a model claim. */
  scope: observationScopeSchema.optional(),
  /** Window/lease generation the observation belongs to. */
  generation: z.number().int().nonnegative().optional(),
  /** SHA-256 of the evidence bytes this observation was derived from. */
  evidenceHash: z.string().min(1).optional(),
});
export type RunObservation = z.infer<typeof runObservationSchema>;

/**
 * Main-process window identity (T10). Never handed to the model to assemble;
 * the model only sees a short-lived opaque target id. `generation` increments
 * when the window is recreated, the subject changes, or the bound environment
 * changes, so a stale lease or observation cannot dispatch on a new instance.
 */
export const windowKeySchema = z.strictObject({
  desktopId: z.string().min(1),
  pid: z.number().int().positive(),
  processStartedAt: z.string().min(1),
  hwndHex: z.string().min(1),
  generation: z.number().int().nonnegative(),
  accountScope: z.string().min(1),
});
export type WindowKey = z.infer<typeof windowKeySchema>;

/** Cross-run window lease (T11): server-issued id, owner, generation and TTL. */
export const windowLeaseSchema = z.strictObject({
  leaseId: z.string().min(1),
  owner: ownerSchema,
  windowKey: windowKeySchema,
  mode: leaseModeSchema,
  scopeRev: z.number().int().nonnegative(),
  acquiredAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export type WindowLease = z.infer<typeof windowLeaseSchema>;

export const leaseFailureCodeSchema = z.enum(['busy', 'denied', 'stale', 'cancelled']);
export type LeaseFailureCode = z.infer<typeof leaseFailureCodeSchema>;

export const leaseResultSchema = z.union([
  z.strictObject({ ok: z.literal(true), lease: windowLeaseSchema }),
  z.strictObject({ ok: z.literal(false), code: leaseFailureCodeSchema }),
]);
export type LeaseResult = z.infer<typeof leaseResultSchema>;

/**
 * User intent used to resolve a desktop target (0.2.0, T10).
 *
 * `appHint` is a natural label, not a process path; `accountAlias` is semantic
 * intent authorized by the user, never a model-assembled window handle.
 */
export const intentSchema = z.strictObject({
  goal: z.string().min(1),
  appHint: z.string().min(1).optional(),
  accountAlias: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
});
export type Intent = z.infer<typeof intentSchema>;

export const targetSourceSchema = z.enum(['window', 'shortcut', 'terminal', 'process', 'launcher']);
export type TargetSource = z.infer<typeof targetSourceSchema>;

/** Redacted launch effect preview shown before authorizing a launch (T06). */
export const launchEffectSchema = z.strictObject({
  appLabel: z.string().min(1),
  executableName: z.string().min(1),
  publisher: z.string().min(1).optional(),
  argumentsSummary: z.string().optional(),
  workingDirectoryLabel: z.string().min(1).optional(),
  reason: z.string().min(1),
});
export type LaunchEffect = z.infer<typeof launchEffectSchema>;

export const targetCandidateSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(['window', 'executable']),
  processName: z.string().min(1).optional(),
  className: z.string().min(1).optional(),
  pid: z.number().int().positive().optional(),
  hwndHex: z.string().min(1).optional(),
  title: z.string().optional(),
  executable: z.string().min(1).optional(),
  /** True only when the candidate is within the configured/authorized allow-list. */
  authorized: z.boolean(),
  reason: z.string().min(1).optional(),
  source: targetSourceSchema.optional(),
  accountLabel: z.string().min(1).optional(),
});
export type TargetCandidate = z.infer<typeof targetCandidateSchema>;

export const targetResolutionSchema = z.strictObject({
  status: z.enum(['resolved', 'ambiguous', 'missing']),
  candidates: z.array(targetCandidateSchema),
  selected: targetCandidateSchema.optional(),
  reason: z.string().min(1).optional(),
  /** How the candidate(s) were observed: running window, shortcut, process query, launcher. */
  source: targetSourceSchema.optional(),
  selectionReason: z.string().min(1).optional(),
  /** Redacted launch effect preview for an unstarted target. */
  launchEffect: launchEffectSchema.optional(),
});
export type TargetResolution = z.infer<typeof targetResolutionSchema>;

/* -------------------------------------------- model-visible short-lived refs */

/**
 * Target reference projected from T10's WindowKey. The model sees an opaque
 * `targetId` and a redacted label/preview; PID/HWND/process-start identity never
 * leave the server.
 */
export const targetRefSchema = z.strictObject({
  targetId: z.string().min(1),
  kind: z.enum(['window', 'executable']),
  label: z.string().min(1),
  authorized: z.boolean(),
  source: targetSourceSchema.optional(),
  launchEffect: launchEffectSchema.optional(),
  expiresAt: z.iso.datetime(),
});
export type TargetRef = z.infer<typeof targetRefSchema>;

/** Lease reference projected from T11; authority stays in the coordinator. */
export const leaseRefSchema = z.strictObject({
  leaseId: z.string().min(1),
  targetId: z.string().min(1).optional(),
  mode: leaseModeSchema,
  label: z.string().min(1),
  generation: z.number().int().nonnegative(),
  scopeRev: z.number().int().nonnegative(),
  expiresAt: z.iso.datetime(),
});
export type LeaseRef = z.infer<typeof leaseRefSchema>;

/** Observation reference handed to the model; it is checked again before dispatch. */
export const observationRefSchema = z.strictObject({
  observationId: z.string().min(1),
  kind: observationKindSchema,
  label: z.string().min(1),
  capturedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  evidenceHash: z.string().min(1),
  generation: z.number().int().nonnegative(),
  scopeRev: z.number().int().nonnegative(),
  leaseId: z.string().min(1).optional(),
  targetId: z.string().min(1).optional(),
});
export type ObservationRef = z.infer<typeof observationRefSchema>;

/* ------------------------------------------------------- cross-plane tools */

export const discoverTargetsRequestSchema = z.strictObject({
  kind: z.literal('discoverTargets'),
  intent: intentSchema,
});
export const acquireWindowRequestSchema = z.strictObject({
  kind: z.literal('acquireWindow'),
  targetId: z.string().min(1),
  mode: leaseModeSchema,
});
export const observeRequestSchema = z.strictObject({
  kind: z.literal('observe'),
  leaseId: z.string().min(1),
});
export const switchWindowRequestSchema = z.strictObject({
  kind: z.literal('switchWindow'),
  leaseId: z.string().min(1),
  targetId: z.string().min(1),
  mode: leaseModeSchema,
});
export const releaseWindowRequestSchema = z.strictObject({
  kind: z.literal('releaseWindow'),
  leaseId: z.string().min(1),
});
export const crossPlaneToolRequestSchema = z.discriminatedUnion('kind', [
  discoverTargetsRequestSchema,
  acquireWindowRequestSchema,
  observeRequestSchema,
  switchWindowRequestSchema,
  releaseWindowRequestSchema,
]);
export type CrossPlaneToolRequest = z.infer<typeof crossPlaneToolRequestSchema>;
